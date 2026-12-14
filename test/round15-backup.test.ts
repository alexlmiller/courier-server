// Review round 15, backup: sends requeued across a handoff, GC continuations, checkpoint write
// grouping and order, restore fallback within an id, staged retention deletes.
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";
import { blobKey } from "../src/account/blobs";
import { runGc } from "../src/account/gc";
import { MIGRATIONS } from "../src/account/migrations";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import {
	checkpointPrefix,
	latestCheckpoint,
	loadLatestCheckpoint,
	type Manifest,
	manifestKey,
	wipe,
} from "../src/backup/checkpoint";
import { getState, setState } from "../src/backup/journal";
import { pruneBackups, type RetentionContext } from "../src/backup/retention";
import { sign } from "../src/backup/sign";
import { sha256Hex } from "../src/util/ids";

const DAY = 86_400_000;
type Args = Record<string, unknown>;
type Responses = [string, Args, string][];

beforeEach(async () => {
	for (;;) {
		const { objects } = await env.BLOBS.list();
		if (!objects.length) return;
		await env.BLOBS.delete(objects.map((o) => o.key));
	}
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- sending across a handoff ---

const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"urn:ietf:params:jmap:submission",
];

async function jmap(object: string, methodCalls: unknown[]) {
	const r = await namedStub(env, object).jmap({ using: USING, methodCalls }, {
		kind: "owner",
	} as never);
	return (JSON.parse(r.body) as { methodResponses: Responses }).methodResponses;
}

function pick(r: Responses, id: string): Args {
	const hit = r.find(([n, , c]) => c === id && n !== "error");
	if (!hit) throw new Error(`no ${id}: ${JSON.stringify(r)}`);
	return hit[1];
}

async function submitLater(object: string, key: string): Promise<string> {
	const r = await jmap(object, [
		["Identity/get", { accountId: "alex" }, "i"],
		["Mailbox/get", { accountId: "alex", ids: null }, "m"],
	]);
	const drafts = (pick(r, "m").list as { id: string; role: string | null }[]).find(
		(b) => b.role === "drafts",
	)?.id as string;
	const identityId = (pick(r, "i").list as { id: string; email: string }[]).find(
		(i) => i.email === "alex@household.test",
	)?.id as string;
	const s = await jmap(object, [
		[
			"Email/set",
			{
				accountId: "alex",
				create: {
					a: {
						mailboxIds: { [drafts]: true },
						from: [{ email: "alex@household.test" }],
						to: [{ email: "ann@example.com" }],
						subject: "spans a rollback",
						bodyValues: { b: { value: "Hi" } },
						textBody: [{ partId: "b", type: "text/plain" }],
					},
				},
			},
			"e",
		],
		[
			"EmailSubmission/set",
			{
				accountId: "alex",
				create: {
					s: {
						emailId: "#a",
						identityId,
						idempotencyKey: key,
						envelope: {
							mailFrom: { email: "alex@household.test", parameters: { HOLDFOR: "3600" } },
							rcptTo: [{ email: "ann@example.com" }],
						},
					},
				},
			},
			"s",
		],
	]);
	return ((pick(s, "s").created as Record<string, Args>).s as Args).id as string;
}

async function quarantine(name: string) {
	await runInDurableObject(namedStub(env, name), async (_i: AccountDO, state) => {
		const sql = state.storage.sql;
		setState(sql, "mode", "quarantine");
		setState(sql, "self", name);
		setState(sql, "finalized", 1);
		setState(sql, "redrive_from", Date.now());
		sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('epoch', ?)", `e${name}`);
	});
}

type Internals = { env: Env; runJob(kind: string, payload: Args): Promise<boolean | number> };
const internals = (i: AccountDO) => i as unknown as Internals;

/** A gate: `entered` resolves when the call reaches it, `release` lets it go on. */
function gate() {
	let release = () => {};
	const open = new Promise<void>((r) => {
		release = r;
	});
	let enter = () => {};
	const entered = new Promise<void>((r) => {
		enter = r;
	});
	return { open, release, entered, enter };
}

/**
 * Claims a send, pauses it where `env` pauses, fences to a target and rolls back, then lets it
 * go on: the submission must end `held` (the rollback's state for a send it handed over), with
 * nothing sent.
 */
async function acrossRollback(
	name: string,
	envFor: (g: ReturnType<typeof gate>, sent: unknown[]) => Partial<Env>,
	result: string,
) {
	const to = `${name}-next`;
	await quarantine(to);
	const id = await submitLater(name, `k-${name}`);
	await runInDurableObject(namedStub(env, name), async (instance: AccountDO, state) => {
		const sql = state.storage.sql;
		sql.exec("UPDATE outbox SET send_at = 0 WHERE id = ?", id);
		const g = gate();
		const sent: unknown[] = [];
		internals(instance).env = { ...env, ...envFor(g, sent) };
		const run = internals(instance).runJob("send", { submissionId: id });
		await g.entered;
		await instance.fence(to, 0, 0);
		await instance.unfence(name);
		expect(getState(sql, "mode")).toBeUndefined();
		g.release();
		expect(await run).toBe(true);
		internals(instance).env = env;
		expect(sent).toEqual([]);
		expect(sql.exec("SELECT state FROM outbox WHERE id = ?", id).one()).toEqual({
			state: "held",
		});
		expect(
			sql.exec("SELECT result FROM send_attempt WHERE submission_id = ?", id).toArray(),
		).toEqual([{ result }]);
	});
}

describe("Codex P1-1: every return to queued checks the handoff generation", () => {
	it("a snapshot read that fails after a rollback holds the submission", async () => {
		await acrossRollback(
			"r15-read",
			(g) => ({
				BLOBS: new Proxy(env.BLOBS, {
					get(target, prop) {
						if (prop === "get")
							return async () => {
								g.enter();
								await g.open;
								throw new Error("R2 unavailable");
							};
						const v = Reflect.get(target, prop);
						return typeof v === "function" ? v.bind(target) : v;
					},
				}),
			}),
			"abandoned",
		);
	});

	it("a daily-limit refusal after a rollback holds the submission", async () => {
		await acrossRollback(
			"r15-quota",
			(g) => ({
				EMAIL: {
					send: async () => {
						g.enter();
						await g.open;
						throw new Error("daily sending quota exceeded");
					},
				} as unknown as Env["EMAIL"],
			}),
			"abandoned",
		);
	});
});

// --- checkpoints ---

type Page = { table: string; text: string };

/** An unsigned checkpoint write under `gen` (`legacy`: an older release's `manifest.json`). */
async function putCheckpoint(
	epoch: string,
	id: number,
	createdAt: number,
	pages: Page[],
	gen: string,
	legacy = false,
): Promise<Manifest> {
	const prefix = checkpointPrefix(epoch, id);
	const files: Manifest["files"] = [];
	for (const [i, p] of pages.entries()) {
		const key = `${prefix}${p.table}.${String(i).padStart(5, "0")}.${gen}.jsonl`;
		const bytes = new TextEncoder().encode(p.text);
		await env.BLOBS.put(key, bytes);
		const rows = p.text.split("\n").filter(Boolean).length - 1;
		files.push({ key, table: p.table, rows, sha256: await sha256Hex(bytes) });
	}
	const m: Manifest = {
		format: 1,
		accountId: env.ACCOUNT_ID,
		epoch,
		schemaVersion: 1,
		journalId: id,
		createdAt: new Date(createdAt).toISOString(),
		files,
	};
	const key = legacy ? `${prefix}manifest.json` : manifestKey(prefix, gen);
	const bytes = new TextEncoder().encode(JSON.stringify(m));
	await env.BLOBS.put(key, bytes, { customMetadata: await sign(undefined, key, bytes) });
	return m;
}

const metaPages = (tag: string): Page[] =>
	[1, 2].map((i) => ({ table: "meta", text: `["key","value"]\n["${tag}${i}","x"]\n` }));

const keys = async (prefix: string) =>
	(await env.BLOBS.list({ prefix })).objects.map((o) => o.key).sort();

function retentionContext(state: DurableObjectState): RetentionContext {
	return {
		sql: state.storage.sql,
		schemaVersion: MIGRATIONS.length,
		accountId: env.ACCOUNT_ID,
		getState: (k) => getState(state.storage.sql, k),
		setState: (k, v) => setState(state.storage.sql, k, v),
		transactionSync: (fn) => state.storage.transactionSync(fn),
	};
}

/** env.BLOBS with `hooks` run before the call they name. */
function hooked(hooks: {
	list?: (o: R2ListOptions) => Promise<void> | void;
	get?: (key: string) => Promise<void> | void;
}): R2Bucket {
	return new Proxy(env.BLOBS, {
		get(target, prop) {
			if (prop === "list" && hooks.list)
				return async (o: R2ListOptions) => {
					await hooks.list?.(o ?? {});
					return target.list(o);
				};
			if (prop === "get" && hooks.get)
				return async (k: string) => {
					await hooks.get?.(k);
					return target.get(k);
				};
			const v = Reflect.get(target, prop);
			return typeof v === "function" ? v.bind(target) : v;
		},
	});
}

describe("Codex P1-2: a GC continuation revalidates the floor", () => {
	const blob = (i: number) => `b${i.toString(16).padStart(64, "0")}`;

	for (const publish of ["another epoch", "a checkpoint below the floor"] as const)
		it(`${publish} published between two batches stops the second`, async () => {
			await runInDurableObject(namedStub(env, `r15-gc-${publish.length}`), async (_i, state) => {
				const store = new Store(state.storage, env.ACCOUNT_ID);
				const sql = state.storage.sql;
				const now = Date.now() + 100 * DAY;
				const epoch = "r15gc";
				await putCheckpoint(epoch, 20, now - DAY, metaPages("a"), "g");
				for (let i = 1; i <= 201; i++) {
					await env.BLOBS.put(blobKey(blob(i)) as string, "x");
					sql.exec(
						"INSERT INTO gc_candidate (blob_id, since, jid) VALUES (?, ?, 5)",
						blob(i),
						now - 90 * DAY + i,
					);
				}
				const first = await runGc({ store, bucket: env.BLOBS, epoch }, now, { floor: 20 });
				expect(first.deleted).toHaveLength(200);
				expect(first.more).toBe(true);
				expect(
					sql
						.exec<{ payload: string }>(
							"SELECT payload FROM job WHERE kind = 'gc' AND state = 'pending' ORDER BY due_at LIMIT 1",
						)
						.one().payload,
				).toBe(JSON.stringify({ floor: 20 }));
				// The remaining candidate may be named by what is published now.
				if (publish === "another epoch")
					await putCheckpoint("r15other", 30, now, metaPages("r"), "r");
				else await putCheckpoint(epoch, 4, now - 2 * DAY, metaPages("h"), "h");
				const second = await runGc({ store, bucket: env.BLOBS, epoch }, now, { floor: 20 });
				expect(second.deleted).toEqual([]);
				expect(second.retention).toMatchObject({ floor: null, otherEpochs: true });
				expect(await env.BLOBS.head(blobKey(blob(201)) as string)).not.toBeNull();
				expect(sql.exec("SELECT COUNT(*) AS n FROM gc_candidate").one()).toEqual({ n: 1 });
			});
		});
});

describe("Codex P2: a legacy write takes only the files uploaded before its manifest", () => {
	it("an unfinished write at a legacy id doesn't evict a newer valid generation", async () => {
		await runInDurableObject(namedStub(env, "r15-legacy"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			const epoch = "r15l";
			await putCheckpoint(epoch, 20, now - 40 * DAY, metaPages("o"), "o", true);
			await sleep(5);
			// Yesterday's valid rewrite at the same id.
			const y = await putCheckpoint(epoch, 20, now - DAY, metaPages("y"), "y");
			await sleep(5);
			// Today's forced write, one page uploaded, no manifest yet.
			const page = `${checkpointPrefix(epoch, 20)}meta.00000.t.jsonl`;
			await env.BLOBS.put(page, '["key","value"]\n');
			const r = await pruneBackups(
				env.BLOBS,
				epoch,
				now,
				undefined,
				undefined,
				retentionContext(state),
			);
			expect(r.partial).toBe(false);
			const left = await keys(checkpointPrefix(epoch, 20));
			expect(left).toContain(manifestKey(checkpointPrefix(epoch, 20), "y"));
			for (const f of y.files) expect(left).toContain(f.key);
			expect(left).toContain(`${checkpointPrefix(epoch, 20)}manifest.json`);
		});
	});
});

describe("Codex P2: restore falls back to the write before a damaged one at the same id", () => {
	const rows = (sql: SqlStorage) =>
		sql
			.exec<{ key: string }>("SELECT key FROM meta WHERE key LIKE 'r15%' ORDER BY key")
			.toArray()
			.map((r) => r.key);

	it("a missing page of the newest write loads the one before it", async () => {
		const epoch = "r15f";
		await putCheckpoint(epoch, 20, Date.now(), metaPages("r15a"), "a");
		await sleep(5);
		const b = await putCheckpoint(epoch, 20, Date.now(), metaPages("r15b"), "b");
		await env.BLOBS.delete(b.files[1]?.key as string);
		await runInDurableObject(namedStub(env, "r15-fallback"), async (_i, state) => {
			let resets = 0;
			const m = await loadLatestCheckpoint(
				state.storage,
				env.BLOBS,
				{ epoch, schemaVersion: MIGRATIONS.length, accountId: env.ACCOUNT_ID },
				() => {
					resets++;
					wipe(state.storage);
				},
			);
			expect(m?.files[0]?.key).toContain(".a.jsonl");
			expect(resets).toBe(1);
			expect(rows(state.storage.sql)).toEqual(["r15a1", "r15a2"]);
		});
	});

	it("a failed read propagates instead of falling back", async () => {
		const epoch = "r15t";
		await putCheckpoint(epoch, 20, Date.now(), metaPages("r15a"), "a");
		await sleep(5);
		const b = await putCheckpoint(epoch, 20, Date.now(), metaPages("r15b"), "b");
		const bucket = hooked({
			get: (k) => {
				if (k === b.files[1]?.key) throw new Error("R2 unavailable");
			},
		});
		await runInDurableObject(namedStub(env, "r15-transient"), async (_i, state) => {
			await expect(
				loadLatestCheckpoint(
					state.storage,
					bucket,
					{ epoch, schemaVersion: MIGRATIONS.length, accountId: env.ACCOUNT_ID },
					() => wipe(state.storage),
				),
			).rejects.toThrow("R2 unavailable");
		});
	});

	it("a corrupt write with no other write at its id still fails", async () => {
		const epoch = "r15c";
		await putCheckpoint(epoch, 10, Date.now(), metaPages("r15old"), "o");
		const b = await putCheckpoint(epoch, 20, Date.now(), metaPages("r15b"), "b");
		await env.BLOBS.put(b.files[0]?.key as string, "corrupt");
		await runInDurableObject(namedStub(env, "r15-corrupt"), async (_i, state) => {
			await expect(
				loadLatestCheckpoint(
					state.storage,
					env.BLOBS,
					{ epoch, schemaVersion: MIGRATIONS.length, accountId: env.ACCOUNT_ID },
					() => wipe(state.storage),
				),
			).rejects.toThrow(/checksum/);
		});
	});
});

describe("Codex P3: writes at one id with equal upload times order by manifest key", () => {
	it("restore and retention pick the same write", async () => {
		const epoch = "r15eq";
		const prefix = checkpointPrefix(epoch, 20);
		await putCheckpoint(epoch, 20, Date.now(), metaPages("r15a"), "a");
		await putCheckpoint(epoch, 20, Date.now(), metaPages("r15b"), "b");
		const at = new Date(1_800_000_000_000);
		// Both manifests at one millisecond, listed in key order (a before b).
		const bucket = new Proxy(env.BLOBS, {
			get(target, prop) {
				if (prop === "list")
					return async (o: R2ListOptions) => {
						const r = await target.list(o);
						const objects = r.objects.map((x) =>
							/\/manifest\./.test(x.key) ? { key: x.key, etag: x.etag, uploaded: at } : x,
						);
						return { ...r, objects };
					};
				const v = Reflect.get(target, prop);
				return typeof v === "function" ? v.bind(target) : v;
			},
		});
		expect((await latestCheckpoint(bucket, epoch))?.files[0]?.key).toBe(
			`${prefix}meta.00000.b.jsonl`,
		);
	});
});

describe("Codex P3: an epoch's deletes are staged until every check of it passes", () => {
	it("a changed checkpoint found while revalidating deletes none of the epoch", async () => {
		await runInDurableObject(namedStub(env, "r15-staged"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			const epoch = "r15s";
			await putCheckpoint(epoch, 10, now - 60 * DAY, metaPages("a"), "g");
			await putCheckpoint(epoch, 20, now - 55 * DAY, metaPages("b"), "g");
			const c = await putCheckpoint(epoch, 30, now - 50 * DAY, metaPages("c"), "g");
			await putCheckpoint(epoch, 40, now - DAY, metaPages("d"), "g");
			let touched = false;
			const bucket = hooked({
				list: async (o) => {
					// The fresh listing before any delete: checkpoint 20, about to go, changes.
					if (!touched && o.prefix?.startsWith(`ckpt/${epoch}/`) && !o.delimiter) {
						touched = true;
						await env.BLOBS.put(`${checkpointPrefix(epoch, 20)}meta.00000.g.jsonl`, "new");
					}
				},
			});
			const before = await keys(`ckpt/${epoch}/`);
			const r = await pruneBackups(
				bucket,
				epoch,
				now,
				undefined,
				undefined,
				retentionContext(state),
			);
			expect(touched).toBe(true);
			expect(r).toMatchObject({ deletedCheckpoints: 0, floor: null, partial: true });
			// Checkpoint 10 (older than 20) wasn't deleted ahead of the failed check.
			expect(await keys(`ckpt/${epoch}/`)).toEqual(before);
			expect(c.journalId).toBe(30);
		});
	});

	it("a write published again at an id about to go deletes none of the epoch", async () => {
		await runInDurableObject(namedStub(env, "r15-republished"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			const epoch = "r15p";
			await putCheckpoint(epoch, 10, now - 60 * DAY, metaPages("a"), "g");
			await putCheckpoint(epoch, 30, now - 50 * DAY, metaPages("c"), "g");
			await putCheckpoint(epoch, 40, now - DAY, metaPages("d"), "g");
			let published = false;
			const bucket = hooked({
				list: async (o) => {
					if (!published && o.prefix?.startsWith(`ckpt/${epoch}/`) && !o.delimiter) {
						published = true;
						await putCheckpoint(epoch, 10, now - 60 * DAY, metaPages("n"), "n");
					}
				},
			});
			const r = await pruneBackups(
				bucket,
				epoch,
				now,
				undefined,
				undefined,
				retentionContext(state),
			);
			expect(published).toBe(true);
			expect(r).toMatchObject({ deletedCheckpoints: 0, floor: null });
			expect(await keys(checkpointPrefix(epoch, 10))).toContain(
				manifestKey(checkpointPrefix(epoch, 10), "n"),
			);
		});
	});
});
