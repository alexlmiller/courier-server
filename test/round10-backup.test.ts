// Regression tests for the round-10 review: job ids, retention, checkpoints, handoff, activation.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";
import { MIGRATIONS } from "../src/account/migrations";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import {
	checkpointPrefix,
	latestCheckpoint,
	loadCheckpoint,
	snapshotCheckpoint,
	writeCheckpoint,
} from "../src/backup/checkpoint";
import { applyJournal, getState, setState, shipJournal } from "../src/backup/journal";
import { pruneBackups, type RetentionContext } from "../src/backup/retention";
import { HMAC_SINCE_KEY, recordCutover, sign } from "../src/backup/sign";
import { sha256Hex } from "../src/util/ids";

const DAY = 86_400_000;
const KEY = "round-10-test-key";
const EMPTY_PAGE = "[]\n";
const EMPTY_PAGE_SHA = await sha256Hex(new TextEncoder().encode(EMPTY_PAGE));

type Internals = { env: Env; sending: Map<string, { run: Promise<unknown>; attemptId: string }> };
const internals = (i: AccountDO) => i as unknown as Internals;

/** A checkpoint with one empty page. `page` replaces the page's bytes (a corrupt page). */
async function putCheckpoint(
	epoch: string,
	id: number,
	createdAt: number,
	o: { key?: string; page?: string } = {},
): Promise<void> {
	const prefix = checkpointPrefix(epoch, id);
	const page = `${prefix}meta.00000.g.jsonl`;
	await env.BLOBS.put(page, o.page ?? EMPTY_PAGE);
	const key = `${prefix}manifest.json`;
	const bytes = new TextEncoder().encode(
		JSON.stringify({
			format: 1,
			accountId: env.ACCOUNT_ID,
			epoch,
			schemaVersion: 1,
			journalId: id,
			createdAt: new Date(createdAt).toISOString(),
			files: [{ key: page, table: "meta", rows: 0, sha256: EMPTY_PAGE_SHA }],
		}),
	);
	await env.BLOBS.put(key, bytes, { customMetadata: await sign(o.key, key, bytes) });
}

async function ckptIds(epoch: string): Promise<number[]> {
	const listed = await env.BLOBS.list({ prefix: `ckpt/${epoch}/`, delimiter: "/" });
	return listed.delimitedPrefixes
		.map((p) => Number(/\/(\d{12})\/$/.exec(p)?.[1]))
		.sort((a, b) => a - b);
}

/** env.BLOBS, counting get() calls and optionally failing reads of one key. */
function counting(failKey?: string) {
	const gets: string[] = [];
	const bucket = new Proxy(env.BLOBS, {
		get(target, prop) {
			if (prop === "get")
				return async (key: string, ...rest: unknown[]) => {
					gets.push(key);
					if (key === failKey) throw new Error("R2 timeout");
					return (target.get as (...a: unknown[]) => unknown).call(target, key, ...rest);
				};
			const v = Reflect.get(target, prop);
			return typeof v === "function" ? v.bind(target) : v;
		},
	});
	return { bucket, gets };
}

function retentionContext(state: DurableObjectState): RetentionContext {
	const sql = state.storage.sql;
	return {
		sql,
		schemaVersion: MIGRATIONS.length,
		accountId: env.ACCOUNT_ID,
		getState: (k) => getState(sql, k),
		setState: (k, v) => setState(sql, k, v),
		transactionSync: (fn) => state.storage.transactionSync(fn),
	};
}

describe("Codex P1-1: job ids are the same in every copy", () => {
	it("migration 22 asks for the reindex instead of inserting it, and 25 is empty", () => {
		expect(MIGRATIONS[21]).not.toMatch(/INSERT\s+INTO\s+job/i);
		expect(MIGRATIONS[21]).toMatch(/reindex_pending/);
		expect(MIGRATIONS[24]).toBe("");
	});

	it("replays job inserts with the source's ids after a job the copy never saw", async () => {
		const epoch = "r10jobs";
		const source = await runInDurableObject(
			namedStub(env, "r10-job-src"),
			async (_i, state: DurableObjectState) => {
				const sql = state.storage.sql;
				const store = new Store(state.storage, env.ACCOUNT_ID);
				const m = await snapshotCheckpoint(sql, env.BLOBS, {
					accountId: env.ACCOUNT_ID,
					epoch,
					schemaVersion: MIGRATIONS.length,
					journalId: 0,
				});
				store.enqueueJob("gc", Date.now() + DAY);
				// A job taken outside the journal (what migration 22 used to do), then journaled ones.
				sql.exec(`INSERT INTO job (kind, due_at, payload) VALUES ('reindex', 0, '{}')`);
				store.enqueueJob("send", Date.now(), { submissionId: "s1" });
				store.tx(() => store.enqueueJob("alert", Date.now(), { emailId: "e1" }));
				await shipJournal(state.storage, env.BLOBS, epoch);
				return {
					m,
					jobs: sql
						.exec<{ id: number; kind: string }>(
							"SELECT id, kind FROM job WHERE kind <> 'reindex' ORDER BY id",
						)
						.toArray(),
				};
			},
		);
		await runInDurableObject(namedStub(env, "r10-job-copy"), async (_i, state) => {
			await loadCheckpoint(state.storage, env.BLOBS, source.m, MIGRATIONS.length, env.ACCOUNT_ID);
			await applyJournal(state.storage, env.BLOBS, epoch, 0);
			const jobs = state.storage.sql
				.exec<{ id: number; kind: string }>("SELECT id, kind FROM job ORDER BY id")
				.toArray();
			expect(jobs).toEqual(source.jobs);
			// The copy's next job doesn't reuse an id either.
			new Store(state.storage, env.ACCOUNT_ID).enqueueJob("gc", 0);
			const last = state.storage.sql
				.exec<{ id: number }>("SELECT MAX(id) AS id FROM job")
				.toArray()[0]?.id;
			expect(last).toBe((source.jobs.at(-1)?.id ?? 0) + 1);
		});
	});
});

describe("Codex P1-2, P1-3, agy P1-9: retention", () => {
	it("keeps an unsigned base that the signing cutover of another epoch doesn't cover", async () => {
		// Files are uploaded now; the pass runs as if long after, so all of them are old.
		const now = Date.now() + 100 * DAY;
		await putCheckpoint("r10a", 5, now - 60 * DAY);
		await putCheckpoint("r10a", 9, now - 50 * DAY);
		await recordCutover(env.BLOBS, KEY, "r10b", 3);
		const r = await pruneBackups(env.BLOBS, "r10a", now, undefined, KEY);
		// Unverifiable, not abandoned: neither is deleted, and neither is an anchor.
		expect(await ckptIds("r10a")).toEqual([5, 9]);
		// Neither can show that a restore would load it, so no blob may go.
		expect(r.floor).toBeNull();
		await env.BLOBS.delete(HMAC_SINCE_KEY);
	});

	it("stops before any delete when the signing cutover can't be read", async () => {
		const now = Date.now();
		await putCheckpoint("r10c", 1, now - 60 * DAY, { key: KEY });
		await putCheckpoint("r10c", 2, now - 50 * DAY, { key: KEY });
		const { bucket } = counting(HMAC_SINCE_KEY);
		await expect(pruneBackups(bucket, "r10c", now, undefined, KEY)).rejects.toThrow(/timeout/);
		expect(await ckptIds("r10c")).toEqual([1, 2]);
	});

	it("never anchors on a checkpoint whose page fails its checksum", async () => {
		const now = Date.now() + 100 * DAY;
		await putCheckpoint("r10d", 1, now - 60 * DAY);
		await putCheckpoint("r10d", 2, now - 50 * DAY, { page: '["x"]\n' });
		const r = await pruneBackups(env.BLOBS, "r10d", now);
		// 2 is corrupt and old: it goes, and 1 is the anchor.
		expect(await ckptIds("r10d")).toEqual([1]);
		expect(r.floor).toBe(1);
	});

	it("verifies an anchor once, and continues a verification across passes", async () => {
		await runInDurableObject(namedStub(env, "r10-cache"), async (instance: AccountDO, state) => {
			const ctx = retentionContext(state);
			// A real checkpoint of a bootstrapped object: several tables, a page each.
			await instance.jmap(
				{
					using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
					methodCalls: [["Mailbox/get", { accountId: "alex", ids: null }, "m"]],
				},
				{ kind: "owner" },
			);
			const m = await writeCheckpoint(state.storage.sql, env.BLOBS, {
				accountId: env.ACCOUNT_ID,
				epoch: "r10e",
				schemaVersion: MIGRATIONS.length,
				journalId: 4,
			});
			expect(m.files.length).toBeGreaterThan(3);
			const later = Date.parse(m.createdAt) + 40 * DAY;
			const first = counting();
			// A budget too small to read every page: the pass is partial and deletes nothing.
			const r1 = await pruneBackups(first.bucket, "r10e", later, 9, undefined, ctx);
			expect(r1).toMatchObject({ partial: true, floor: null });
			// Later passes finish it without reading a page twice.
			const rest = counting();
			let r = r1;
			for (let i = 0; i < 20 && r.partial; i++)
				r = await pruneBackups(rest.bucket, "r10e", later, 9, undefined, ctx);
			expect(r.floor).toBe(4);
			const all = [...first.gets, ...rest.gets].filter(
				(k) => !/\/manifest\.([0-9a-z]+\.)?json$/.test(k),
			);
			expect(new Set(all).size).toBe(all.length);
			// The next day's pass reads nothing.
			const next = counting();
			expect(
				(await pruneBackups(next.bucket, "r10e", later + DAY, 300, undefined, ctx)).floor,
			).toBe(4);
			expect(next.gets).toEqual([]);
		});
	});
});

describe("Codex P1-4: checkpoint pages are never overwritten", () => {
	it("a second checkpoint at the same journal id leaves the first one's pages intact", async () => {
		await runInDurableObject(namedStub(env, "r10-ckpt"), async (_i, state) => {
			const store = new Store(state.storage, env.ACCOUNT_ID);
			store.epoch();
			const info = {
				accountId: env.ACCOUNT_ID,
				epoch: "r10f",
				schemaVersion: MIGRATIONS.length,
				journalId: 7,
			};
			const a = await writeCheckpoint(state.storage.sql, env.BLOBS, info);
			store.setMeta("changed", "1");
			const b = await writeCheckpoint(state.storage.sql, env.BLOBS, info);
			const aKeys = new Set(a.files.map((f) => f.key));
			expect(b.files.some((f) => aKeys.has(f.key))).toBe(false);
			for (const f of a.files) {
				const o = await env.BLOBS.get(f.key);
				expect(await sha256Hex(new Uint8Array(await (o as R2ObjectBody).arrayBuffer()))).toBe(
					f.sha256,
				);
			}
			// The manifest, written last, names the second write.
			expect((await latestCheckpoint(env.BLOBS, "r10f"))?.files).toEqual(b.files);
		});
	});
});

describe("Codex P1-5, P1-6, agy P1-8: handoff", () => {
	it("refuses a JMAP write that resumes after a fence, with a retryable error", async () => {
		const stub = namedStub(env, "r10-moved");
		await runInDurableObject(stub, async (instance: AccountDO, state) => {
			const owner = { kind: "owner" } as const;
			const using = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];
			const boxes = JSON.parse(
				(
					await instance.jmap(
						{ using, methodCalls: [["Mailbox/get", { accountId: "alex", ids: null }, "m"]] },
						owner,
					)
				).body,
			).methodResponses[0][1].list as { id: string; role: string }[];
			const drafts = boxes.find((b) => b.role === "drafts")?.id as string;
			// The object moves while the draft's blob is written to R2. fence() waits for admitted
			// requests (round 11), so the move is written directly: the per-write guard is the
			// safety net behind that wait.
			const sql = state.storage.sql;
			internals(instance).env = {
				...env,
				BLOBS: new Proxy(env.BLOBS, {
					get(target, prop) {
						if (prop === "put")
							return async (...a: unknown[]) => {
								state.storage.transactionSync(() => {
									setState(sql, "mode", "fenced");
									setState(sql, "fenced_to", "r10-moved-next");
									setState(sql, "handoff_gen", Number(getState(sql, "handoff_gen") ?? 0) + 1);
								});
								return (target.put as (...b: unknown[]) => unknown).apply(target, a);
							};
						const v = Reflect.get(target, prop);
						return typeof v === "function" ? v.bind(target) : v;
					},
				}),
			};
			const before = state.storage.sql.exec("SELECT COUNT(*) AS n FROM email").one().n;
			const r = await instance.jmap(
				{
					using,
					methodCalls: [
						[
							"Email/set",
							{
								accountId: "alex",
								create: {
									a: {
										mailboxIds: { [drafts]: true },
										from: [{ email: "alex@household.test" }],
										subject: "after the fence",
										bodyValues: { b: { value: "Hi" } },
										textBody: [{ partId: "b", type: "text/plain" }],
									},
								},
							},
							"s",
						],
					],
				},
				owner,
			);
			expect(r.status).toBe(503);
			expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM email").one().n).toBe(before);
			internals(instance).env = env;
		});
	});

	it("two concurrent rollbacks both return the first one's result", async () => {
		await runInDurableObject(namedStub(env, "r10-unfence"), async (instance: AccountDO, state) => {
			const sql = state.storage.sql;
			setState(sql, "mode", "quarantine");
			setState(sql, "self", "r10-unfence");
			await instance.fence("r10-unfence-to");
			const [a, b] = await Promise.allSettled([
				instance.unfence("r10-unfence"),
				instance.unfence("r10-unfence"),
			]);
			expect([a.status, b.status]).toEqual(["fulfilled", "fulfilled"]);
			// Back to quarantine, never live without activation.
			expect(getState(sql, "mode")).toBe("quarantine");
			// A later repeat returns the same result.
			await instance.unfence("r10-unfence");
			expect(getState(sql, "mode")).toBe("quarantine");
		});
	});

	it("fence() waits for a send in transport, and reports one still there", async () => {
		await runInDurableObject(namedStub(env, "r10-inflight"), async (instance: AccountDO, state) => {
			const sql = state.storage.sql;
			for (const [a, sub] of [
				["a-quick", "s-quick"],
				["a-stuck", "s-stuck"],
			])
				sql.exec(
					"INSERT INTO send_attempt (id, submission_id, started_at) VALUES (?, ?, ?)",
					a,
					sub,
					Date.now(),
				);
			let finish = () => {};
			const done = new Promise<void>((resolve) => {
				finish = resolve;
			});
			const sending = internals(instance).sending;
			sending.set("s-quick", {
				attemptId: "a-quick",
				run: done.then(() => {
					sql.exec(
						"UPDATE send_attempt SET finished_at = 1, result = 'accepted' WHERE id = 'a-quick'",
					);
					sending.delete("s-quick");
				}),
			});
			sending.set("s-stuck", { attemptId: "a-stuck", run: new Promise(() => {}) });
			setTimeout(finish, 20);
			const expected = [
				{ submissionId: "s-quick", attemptId: "a-quick", result: "accepted" },
				{ submissionId: "s-stuck", attemptId: "a-stuck", result: null },
			];
			const sorted = (r: { sending: { submissionId: string }[] }) =>
				[...r.sending].sort((x, y) => x.submissionId.localeCompare(y.submissionId));
			// A send that finished during the wait is reported with its outcome.
			expect(sorted(await instance.fence("r10-inflight-next", 200))).toEqual(expected);
			// A repeated fence to the same target reports the same attempts.
			expect(sorted(await instance.fence("r10-inflight-next", 10))).toEqual(expected);
			sending.clear();
		});
	});
});

describe("Codex P2, agy P2-2: activation", () => {
	it("lists every receipt for a target finalized without a boundary, and drops revoked grants' devices", async () => {
		await runInDurableObject(namedStub(env, "r10-activate"), async (instance: AccountDO, state) => {
			const sql = state.storage.sql;
			setState(sql, "mode", "quarantine");
			setState(sql, "self", "r10-activate");
			setState(sql, "finalized", 1);
			const now = Date.now();
			for (const [id, grant] of [
				["pd-live", "g-live"],
				["pd-gone", "g-gone"],
				["pd-owner", null],
			] as const)
				sql.exec(
					"INSERT INTO x_object (type, id, data, created, updated) VALUES ('PushDevice', ?, ?, ?, ?)",
					id,
					JSON.stringify({ grantId: grant }),
					now,
					now,
				);
			const listed: unknown[] = [];
			internals(instance).env = {
				...env,
				BLOBS: new Proxy(env.BLOBS, {
					get(target, prop) {
						if (prop === "list")
							return async (o: R2ListOptions) => {
								listed.push(o);
								return target.list(o);
							};
						const v = Reflect.get(target, prop);
						return typeof v === "function" ? v.bind(target) : v;
					},
				}),
			};
			await instance.activate(["g-live"]);
			internals(instance).env = env;
			expect(listed[0]).toMatchObject({ prefix: "receipt/", startAfter: "receipt/0000000000" });
			const left = sql
				.exec<{ id: string }>("SELECT id FROM x_object WHERE type = 'PushDevice' ORDER BY id")
				.toArray()
				.map((r) => r.id);
			expect(left).toEqual(["pd-live", "pd-owner"]);
			expect(getState(sql, "mode")).toBeUndefined();
		});
	});
});
