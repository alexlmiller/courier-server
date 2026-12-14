// Regression tests for the round-14 review: immutable manifest keys, revalidation before journal
// deletes and floor release, bounded inventory reads, budget-sized revalidation, and a whole
// validation pass before the first delete.
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS } from "../src/account/migrations";
import { namedStub } from "../src/account/stub";
import {
	checkpointPrefix,
	latestCheckpoint,
	type Manifest,
	manifestKey,
	writeCheckpoint,
} from "../src/backup/checkpoint";
import { getState, journalKey, setState } from "../src/backup/journal";
import { LISTING_KEY, pruneBackups, type RetentionContext } from "../src/backup/retention";
import { sign } from "../src/backup/sign";
import { sha256Hex } from "../src/util/ids";

const DAY = 86_400_000;

beforeEach(async () => {
	for (;;) {
		const { objects } = await env.BLOBS.list();
		if (!objects.length) return;
		await env.BLOBS.delete(objects.map((o) => o.key));
	}
});

type Page = { table: string; text: string };

/**
 * An unsigned checkpoint whose pages are `pages`, under generation `gen`: with `legacy`, the
 * `manifest.json` an older release wrote, otherwise `manifest.<gen>.json`.
 */
async function putCheckpoint(
	epoch: string,
	id: number,
	createdAt: number,
	pages: Page[],
	gen = "g",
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
	[1, 2, 3].map((i) => ({ table: "meta", text: `["key","value"]\n["${tag}${i}","x"]\n` }));

async function keys(prefix: string): Promise<string[]> {
	return (await env.BLOBS.list({ prefix })).objects.map((o) => o.key);
}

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
	delete?: (keys: string[]) => Promise<void> | void;
}): R2Bucket {
	return new Proxy(env.BLOBS, {
		get(target, prop) {
			if (prop === "list" && hooks.list)
				return async (o: R2ListOptions) => {
					await hooks.list?.(o ?? {});
					return target.list(o);
				};
			if (prop === "delete" && hooks.delete)
				return async (k: string | string[]) => {
					await hooks.delete?.(Array.isArray(k) ? k : [k]);
					return target.delete(k);
				};
			const v = Reflect.get(target, prop);
			return typeof v === "function" ? v.bind(target) : v;
		},
	});
}

describe("Codex P1-1: every checkpoint write has its own manifest key", () => {
	it("writes manifest.<token>.json, and a restore reads the newest write at an id", async () => {
		await runInDurableObject(namedStub(env, "r14-keys"), async (instance, state) => {
			(instance as unknown as { bootstrap(): void }).bootstrap();
			const info = {
				accountId: env.ACCOUNT_ID,
				epoch: "r14k",
				schemaVersion: MIGRATIONS.length,
				journalId: 7,
			};
			// An older release's checkpoint at the same id.
			await putCheckpoint("r14k", 7, Date.now() - DAY, metaPages("old"), "o", true);
			const a = await writeCheckpoint(state.storage.sql, env.BLOBS, info);
			const b = await writeCheckpoint(state.storage.sql, env.BLOBS, info);
			const prefix = checkpointPrefix("r14k", 7);
			const manifests = (await keys(prefix)).filter((k) => /\/manifest\./.test(k));
			expect(manifests).toHaveLength(3);
			expect(manifests).toContain(`${prefix}manifest.json`);
			expect(a.createdAt <= b.createdAt).toBe(true);
			// The write uploaded last wins; deleting it falls back to the one before.
			const latest = await latestCheckpoint(env.BLOBS, "r14k");
			expect(latest?.files.map((f) => f.key)).toEqual(b.files.map((f) => f.key));
			const bManifest = manifests.find((k) => b.files[0]?.key.includes(k.split(".")[1] as string));
			expect(bManifest).toBeDefined();
			await env.BLOBS.delete(bManifest as string);
			expect((await latestCheckpoint(env.BLOBS, "r14k"))?.files.map((f) => f.key)).toEqual(
				a.files.map((f) => f.key),
			);
		});
	});

	for (const legacy of [false, true])
		it(`a rewrite published while retention deletes a damaged ${legacy ? "legacy " : ""}checkpoint survives`, async () => {
			await runInDurableObject(namedStub(env, `r14-race-${legacy}`), async (_i, state) => {
				const now = Date.now() + 100 * DAY;
				const epoch = `r14r${legacy ? "l" : ""}`;
				await putCheckpoint(epoch, 10, now - 50 * DAY, metaPages("a"));
				const damaged = await putCheckpoint(epoch, 20, now - 40 * DAY, metaPages("b"), "d", legacy);
				// The rewritten page needs a later R2 timestamp than the legacy manifest.
				if (legacy) await scheduler.wait(5);
				await env.BLOBS.put(damaged.files[0]?.key as string, "corrupt");
				let rewritten: Manifest | null = null;
				// The replica's forced rewrite lands after the final listing, before the delete.
				const bucket = hooked({
					delete: async () => {
						rewritten ??= await putCheckpoint(epoch, 20, now - 40 * DAY, metaPages("c"), "n");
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
				// A legacy page rewritten after its manifest counts as a write of its own (unpublished).
				expect(r.deletedCheckpoints).toBe(legacy ? 2 : 1);
				const prefix = checkpointPrefix(epoch, 20);
				// The damaged write is gone; every key of the new one is still there.
				expect((await keys(prefix)).sort()).toEqual(
					[
						manifestKey(prefix, "n"),
						...(rewritten as unknown as Manifest).files.map((f) => f.key),
					].sort(),
				);
				expect((await latestCheckpoint(env.BLOBS, epoch))?.journalId).toBe(20);
			});
		});

	it("retention treats two writes at one id as two checkpoints", async () => {
		await runInDurableObject(namedStub(env, "r14-two"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			const epoch = "r14t";
			await putCheckpoint(epoch, 20, now - 41 * DAY, metaPages("a"), "a");
			await putCheckpoint(epoch, 20, now - 40 * DAY, metaPages("b"), "b");
			const r = await pruneBackups(
				env.BLOBS,
				epoch,
				now,
				undefined,
				undefined,
				retentionContext(state),
			);
			// The later write is the anchor; the earlier one is older and goes.
			expect(r).toMatchObject({ partial: false, floor: 20, deletedCheckpoints: 1 });
			const prefix = checkpointPrefix(epoch, 20);
			expect(await keys(prefix)).toContain(manifestKey(prefix, "b"));
			expect(await keys(prefix)).not.toContain(manifestKey(prefix, "a"));
		});
	});
});

describe("Codex P1-2: journals and the floor rest on checkpoints listed afresh", () => {
	it("a page of the sole checkpoint removed after verification keeps the journal", async () => {
		await runInDurableObject(namedStub(env, "r14-sole"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			const epoch = "r14s";
			const m = await putCheckpoint(epoch, 20, now - DAY, metaPages("a"));
			for (const [from, to] of [
				[1, 10],
				[11, 20],
				[21, 25],
			] as const)
				await env.BLOBS.put(journalKey(epoch, from, to), "");
			let removed = false;
			const bucket = hooked({
				list: async (o) => {
					// The fresh listing before any delete: the page goes just before it.
					if (!removed && o.prefix?.startsWith(`ckpt/${epoch}/`)) {
						removed = true;
						await env.BLOBS.delete(m.files[1]?.key as string);
					}
				},
			});
			const ctx = retentionContext(state);
			const r = await pruneBackups(bucket, epoch, now, undefined, undefined, ctx);
			expect(removed).toBe(true);
			expect(r).toMatchObject({ partial: true, floor: null, deletedJournals: 0 });
			expect(await keys(`journal/${epoch}/`)).toHaveLength(3);
			// Listed afresh, the checkpoint is incomplete: nothing lets the journal go.
			const again = await pruneBackups(env.BLOBS, epoch, now, undefined, undefined, ctx);
			expect(again).toMatchObject({ partial: false, floor: null, deletedJournals: 0 });
			expect(await keys(`journal/${epoch}/`)).toHaveLength(3);
		});
	});

	it("a restore epoch published after the listing blocks blob GC", async () => {
		await runInDurableObject(namedStub(env, "r14-epoch"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			const epoch = "r14e";
			await putCheckpoint(epoch, 20, now - DAY, metaPages("a"));
			let published = false;
			const bucket = hooked({
				list: async (o) => {
					if (!published && o.prefix === "ckpt/" && o.delimiter === "/") {
						published = true;
						await putCheckpoint("r14new", 30, now, metaPages("r"));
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
			expect(r).toMatchObject({ floor: 20, otherEpochs: true });
		});
	});
});

describe("Codex P2: retention reads its inventory a bounded part at a time", () => {
	it("no query of the kept listing returns more than one batch", async () => {
		await runInDurableObject(namedStub(env, "r14-bounded"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			const epoch = "r14b";
			await putCheckpoint(epoch, 3000, now - DAY, metaPages("a"));
			const sql = state.storage.sql;
			const ctx = retentionContext(state);
			// 2,500 covered journal files of this epoch and 1,500 old ones of a dead epoch, in a
			// finished listing.
			ctx.transactionSync(() => {
				const add = (e: string, i: number) =>
					sql.exec(
						"INSERT INTO retention_listing (key, etag, uploaded) VALUES (?, 'e', 0)",
						journalKey(e, i, i),
					);
				for (let i = 1; i <= 2500; i++) add(epoch, i);
				for (let i = 1; i <= 1500; i++) add("r14dead", i);
				// Not covered: id 3001 is after the checkpoint.
				add(epoch, 3001);
			});
			for (const o of (await env.BLOBS.list({ prefix: `ckpt/${epoch}/` })).objects)
				sql.exec(
					"INSERT INTO retention_listing (key, etag, uploaded) VALUES (?, ?, ?)",
					o.key,
					o.etag,
					o.uploaded.getTime(),
				);
			ctx.setState(LISTING_KEY, JSON.stringify({ at: Date.now(), root: 2, cursor: null }));
			let most = 0;
			const counted = new Proxy(sql, {
				get(target, prop) {
					if (prop === "exec")
						return (query: string, ...args: unknown[]) => {
							const cursor = target.exec(query, ...(args as SqlStorageValue[]));
							if (!/retention_listing/.test(query)) return cursor;
							const rows = cursor.toArray();
							most = Math.max(most, rows.length);
							return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() };
						};
					const v = Reflect.get(target, prop);
					return typeof v === "function" ? v.bind(target) : v;
				},
			});
			const batches: number[] = [];
			const bucket = hooked({ delete: (k) => void batches.push(k.length) });
			const r = await pruneBackups(bucket, epoch, now, undefined, undefined, {
				...ctx,
				sql: counted,
			});
			expect(r).toMatchObject({ partial: false, floor: 3000, deletedJournals: 4000 });
			expect(most).toBeLessThanOrEqual(1000);
			expect(Math.max(...batches)).toBeLessThanOrEqual(1000);
			expect(sql.exec("SELECT key FROM retention_listing").toArray()).toEqual([]);
		});
	});
});

describe("Codex P2: revalidation is sized to the budget left", () => {
	it("a pass lists and deletes the oldest checkpoints it can, and the next continues", async () => {
		await runInDurableObject(namedStub(env, "r14-sized"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			const epoch = "r14z";
			const cur = "r14cur";
			for (const id of [10, 20, 30, 40, 50])
				await putCheckpoint(epoch, id, now - (60 - id / 10) * DAY, metaPages(`d${id}`));
			await putCheckpoint(epoch, 60, now - 40 * DAY, metaPages("anchor"));
			await putCheckpoint(epoch, 70, now - DAY, metaPages("recent"));
			const ctx = retentionContext(state);
			// 3,000 more files of 70 in a finished listing: the epoch takes 4 list calls whole.
			const sql = state.storage.sql;
			ctx.transactionSync(() => {
				for (let i = 0; i < 3000; i++)
					sql.exec(
						"INSERT INTO retention_listing (key, etag, uploaded) VALUES (?, 'e', ?)",
						`${checkpointPrefix(epoch, 70)}extra.${String(i).padStart(5, "0")}`,
						now - DAY,
					);
			});
			for (const o of (await env.BLOBS.list({ prefix: "ckpt/" })).objects)
				sql.exec(
					"INSERT INTO retention_listing (key, etag, uploaded) VALUES (?, ?, ?)",
					o.key,
					o.etag,
					o.uploaded.getTime(),
				);
			ctx.setState(LISTING_KEY, JSON.stringify({ at: Date.now(), root: 2, cursor: null }));
			// Verifying 70 and 60 takes 8 reads; 6 calls are left: not enough for the whole
			// epoch (4) and five deletes, enough for two by checkpoint.
			const r1 = await pruneBackups(env.BLOBS, cur, now, 14, undefined, ctx);
			expect(r1).toMatchObject({ partial: true, deletedCheckpoints: 2 });
			expect(r1.ops).toBeLessThanOrEqual(14);
			const ids = async () =>
				(await env.BLOBS.list({ prefix: `ckpt/${epoch}/`, delimiter: "/" })).delimitedPrefixes.map(
					(p) => Number(/\/(\d{12})\/$/.exec(p)?.[1]),
				);
			expect(await ids()).toEqual([30, 40, 50, 60, 70]);
			// Verdicts are cached: the next pass has room for the rest.
			const r2 = await pruneBackups(env.BLOBS, cur, now, 14, undefined, ctx);
			expect(r2).toMatchObject({ deletedCheckpoints: 3 });
			expect(r2.ops).toBeLessThanOrEqual(14);
			expect(await ids()).toEqual([60, 70]);
		});
	});
});

describe("Codex P2: every check is made before the first delete", () => {
	it("a failed fresh listing of a later epoch deletes nothing of an earlier one", async () => {
		await runInDurableObject(namedStub(env, "r14-whole"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			for (const e of ["r14a", "r14b"]) {
				await putCheckpoint(e, 10, now - 50 * DAY, metaPages(`${e}x`));
				await putCheckpoint(e, 20, now - 40 * DAY, metaPages(`${e}y`));
				await putCheckpoint(e, 30, now - DAY, metaPages(`${e}z`));
			}
			const before = await keys("ckpt/");
			const deletes: string[] = [];
			const bucket = hooked({
				list: (o) => {
					if (o.prefix?.startsWith("ckpt/r14b/")) throw new Error("R2 timeout");
				},
				delete: (k) => void deletes.push(...k),
			});
			await expect(
				pruneBackups(bucket, "r14a", now, undefined, undefined, retentionContext(state)),
			).rejects.toThrow("R2 timeout");
			expect(deletes).toEqual([]);
			expect(await keys("ckpt/")).toEqual(before);
		});
	});
});
