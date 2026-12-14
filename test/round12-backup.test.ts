// Regression tests for the round-12 review: GC races, manifest checks, retention listing and
// verdicts, journal pruning, DAV bounds.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";
import { blobKey } from "../src/account/blobs";
import { runGc } from "../src/account/gc";
import { MIGRATIONS } from "../src/account/migrations";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { checkpointPrefix, loadCheckpoint, type Manifest } from "../src/backup/checkpoint";
import { getState, journalKey, setState } from "../src/backup/journal";
import {
	LISTING_KEY,
	pruneBackups,
	type RetentionContext,
	VERIFIED_KEY,
} from "../src/backup/retention";
import { sign } from "../src/backup/sign";
import { BOUNDS_VERSION, rebuildBounds } from "../src/dav/handler";
import { sha256Hex } from "../src/util/ids";

const DAY = 86_400_000;

type Page = { table: string; text: string; key?: string };

/** A signed-or-unsigned checkpoint whose pages are `pages` (meta with no rows by default). */
async function putCheckpoint(
	epoch: string,
	id: number,
	createdAt: number,
	pages: Page[] = [{ table: "meta", text: '["key","value"]\n' }],
): Promise<Manifest> {
	const prefix = checkpointPrefix(epoch, id);
	const files: Manifest["files"] = [];
	for (const [i, p] of pages.entries()) {
		const key = p.key ?? `${prefix}${p.table}.${String(i).padStart(5, "0")}.g.jsonl`;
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
	const key = `${prefix}manifest.json`;
	const bytes = new TextEncoder().encode(JSON.stringify(m));
	await env.BLOBS.put(key, bytes, { customMetadata: await sign(undefined, key, bytes) });
	return m;
}

async function ckptIds(epoch: string): Promise<number[]> {
	const listed = await env.BLOBS.list({ prefix: `ckpt/${epoch}/`, delimiter: "/" });
	return listed.delimitedPrefixes
		.map((p) => Number(/\/(\d{12})\/$/.exec(p)?.[1]))
		.sort((a, b) => a - b);
}

async function journalKeys(epoch: string): Promise<string[]> {
	return (await env.BLOBS.list({ prefix: `journal/${epoch}/` })).objects.map((o) => o.key);
}

function retentionContext(state: DurableObjectState, sql = state.storage.sql): RetentionContext {
	return {
		sql,
		schemaVersion: MIGRATIONS.length,
		accountId: env.ACCOUNT_ID,
		getState: (k) => getState(state.storage.sql, k),
		setState: (k, v) => setState(state.storage.sql, k, v),
		transactionSync: (fn) => state.storage.transactionSync(fn),
	};
}

/** env.BLOBS with `head` replaced. */
function withHead(head: (key: string) => Promise<R2Object | null>): R2Bucket {
	return new Proxy(env.BLOBS, {
		get(target, prop) {
			if (prop === "head") return head;
			const v = Reflect.get(target, prop);
			return typeof v === "function" ? v.bind(target) : v;
		},
	});
}

const blob = (c: string) => `b${c.repeat(64)}`;

describe("Codex P1-4: GC reads a candidate's current watermark", () => {
	it("a part's removal that moved later during an R2 await reaches its message", async () => {
		await runInDurableObject(namedStub(env, "r12-gc-part"), async (_i, state) => {
			const store = new Store(state.storage, env.ACCOUNT_ID);
			const sql = state.storage.sql;
			const now = Date.now() + 100 * DAY;
			const a = blob("a");
			const b = blob("b");
			await env.BLOBS.put(blobKey(a) as string, "a");
			await env.BLOBS.put(blobKey(b) as string, "b");
			const add = (id: string, since: number, jid: number) =>
				sql.exec("INSERT INTO gc_candidate (blob_id, since, jid) VALUES (?, ?, ?)", id, since, jid);
			add(a, now - 90 * DAY, 5);
			add(`${b}_2`, now - 80 * DAY, 10);
			// While GC waits on a's head, the last legacy row naming b's part goes at journal id 50.
			const bucket = withHead(async (key) => {
				if (key === blobKey(a))
					sql.exec("UPDATE gc_candidate SET jid = 50, since = ? WHERE blob_id = ?", now, `${b}_2`);
				return env.BLOBS.head(key);
			});
			const r = await runGc({ store, bucket, epoch: "r12gc" }, now, { floor: 20 });
			expect(r.deleted).toEqual([a]);
			// The part's current removal is in the window: it waits, and b with it.
			expect(
				sql.exec("SELECT blob_id, since, jid FROM gc_candidate ORDER BY blob_id").toArray(),
			).toEqual([{ blob_id: `${b}_2`, since: now, jid: 50 }]);
			// Checkpoint 20 still names the part: b stays.
			const later = await runGc({ store, bucket: env.BLOBS, epoch: "r12gc" }, now + 40 * DAY, {
				floor: 20,
			});
			expect(later.deleted).toEqual([]);
			expect(await env.BLOBS.head(blobKey(b) as string)).not.toBeNull();
		});
	});

	it("a message checks its parts again after its head", async () => {
		await runInDurableObject(namedStub(env, "r12-gc-recheck"), async (_i, state) => {
			const store = new Store(state.storage, env.ACCOUNT_ID);
			const sql = state.storage.sql;
			const now = Date.now() + 100 * DAY;
			const c = blob("c");
			await env.BLOBS.put(blobKey(c) as string, "c");
			sql.exec(
				"INSERT INTO gc_candidate (blob_id, since, jid) VALUES (?, ?, 5)",
				c,
				now - 90 * DAY,
			);
			const bucket = withHead(async (key) => {
				// A legacy row naming a part of c goes meanwhile, at journal id 50.
				sql.exec(
					"INSERT INTO gc_candidate (blob_id, since, jid) VALUES (?, ?, 50)",
					`${c}_3`,
					now - 89 * DAY,
				);
				return env.BLOBS.head(key);
			});
			const r = await runGc({ store, bucket, epoch: "r12gc" }, now, { floor: 20 });
			expect(r.deleted).toEqual([]);
			expect(await env.BLOBS.head(blobKey(c) as string)).not.toBeNull();
			expect(sql.exec("SELECT blob_id, jid FROM gc_candidate").toArray()).toEqual([
				{ blob_id: c, jid: 50 },
			]);
		});
	});
});

describe("Codex P1-5: manifest and sequence checks match a restore", () => {
	it("a manifest naming a page twice is invalid, so the prior base stays", async () => {
		const now = Date.now() + 100 * DAY;
		const epoch = "r12dup";
		let dup: Manifest | undefined;
		await runInDurableObject(namedStub(env, "r12-dup"), async (_i, state) => {
			await putCheckpoint(epoch, 1, now - 60 * DAY);
			const page = `${checkpointPrefix(epoch, 2)}meta.00000.g.jsonl`;
			const text = '["key","value"]\n["k","1"]\n';
			dup = await putCheckpoint(epoch, 2, now - 50 * DAY, [
				{ table: "meta", text, key: page },
				{ table: "meta", text, key: page },
			]);
			const r = await pruneBackups(
				env.BLOBS,
				epoch,
				now,
				undefined,
				undefined,
				retentionContext(state),
			);
			expect(await ckptIds(epoch)).toEqual([1]);
			expect(r.floor).toBe(1);
		});
		await runInDurableObject(namedStub(env, "r12-dup-load"), async (_i, state) => {
			state.storage.sql.exec("DELETE FROM meta");
			await expect(
				loadCheckpoint(
					state.storage,
					env.BLOBS,
					dup as Manifest,
					MIGRATIONS.length,
					env.ACCOUNT_ID,
				),
			).rejects.toThrow(/listed twice/);
		});
	});

	it("a sequence row the restore can't decode makes the checkpoint unverifiable", async () => {
		const now = Date.now() + 100 * DAY;
		const epoch = "r12seq";
		let bad: Manifest | undefined;
		await runInDurableObject(namedStub(env, "r12-seq"), async (_i, state) => {
			await putCheckpoint(epoch, 1, now - 60 * DAY);
			bad = await putCheckpoint(epoch, 2, now - 50 * DAY, [
				{ table: "meta", text: '["key","value"]\n' },
				{ table: "sqlite_sequence", text: '["name","seq"]\n["job",{"$b":"!!"}]\n' },
			]);
			const r = await pruneBackups(
				env.BLOBS,
				epoch,
				now,
				undefined,
				undefined,
				retentionContext(state),
			);
			// 2 can't be shown to load: 1 stays the anchor.
			expect(await ckptIds(epoch)).toEqual([1, 2]);
			expect(r.floor).toBe(1);
		});
		await runInDurableObject(namedStub(env, "r12-seq-load"), async (_i, state) => {
			state.storage.sql.exec("DELETE FROM meta");
			await expect(
				loadCheckpoint(
					state.storage,
					env.BLOBS,
					bad as Manifest,
					MIGRATIONS.length,
					env.ACCOUNT_ID,
				),
			).rejects.toThrow(/base64/);
		});
	});
});

describe("Antigravity P2-1: journals are pruned to the oldest retained checkpoint", () => {
	it("keeps the journal an unverifiable but retained checkpoint needs", async () => {
		await runInDurableObject(namedStub(env, "r12-journal"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			const epoch = "r12j";
			// 100 has duplicate keys (unverifiable, kept); 200 is valid and recent.
			await putCheckpoint(epoch, 100, now - 10 * DAY, [
				{ table: "meta", text: '["key","value"]\n["k","1"]\n["k","2"]\n' },
			]);
			await putCheckpoint(epoch, 200, now - DAY);
			for (const [from, to] of [
				[1, 100],
				[101, 200],
				[201, 250],
			] as const)
				await env.BLOBS.put(journalKey(epoch, from, to), "");
			const r = await pruneBackups(
				env.BLOBS,
				epoch,
				now,
				undefined,
				undefined,
				retentionContext(state),
			);
			expect(r.floor).toBe(100);
			expect(await ckptIds(epoch)).toEqual([100, 200]);
			expect(await journalKeys(epoch)).toEqual([
				journalKey(epoch, 101, 200),
				journalKey(epoch, 201, 250),
			]);
		});
	});
});

describe("Codex P2 / Antigravity P3-8: listing continues across passes", () => {
	it("a listing longer than one pass's budget resumes from its cursor", async () => {
		await runInDurableObject(namedStub(env, "r12-listing"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			const epoch = "r12l";
			await putCheckpoint(epoch, 10, now - DAY);
			for (let i = 0; i < 6; i++) await env.BLOBS.put(journalKey(epoch, i * 2 + 1, i * 2 + 2), "");
			// Two objects a page, and every list call recorded.
			const calls: string[] = [];
			const bucket = new Proxy(env.BLOBS, {
				get(target, prop) {
					if (prop === "list")
						return (o: R2ListOptions) => {
							calls.push(`${o.prefix}|${o.cursor ? "more" : o.delimiter ? "ids" : "start"}`);
							return target.list({ ...o, limit: 2 });
						};
					const v = Reflect.get(target, prop);
					return typeof v === "function" ? v.bind(target) : v;
				},
			});
			const ctx = retentionContext(state);
			// Room for a few list calls a pass (6, less a reserve of 2).
			const passes: boolean[] = [];
			let r = await pruneBackups(bucket, epoch, now, 6, undefined, ctx);
			passes.push(r.partial);
			for (let i = 0; i < 10 && r.partial; i++) {
				r = await pruneBackups(bucket, epoch, now, 6, undefined, ctx);
				passes.push(r.partial);
			}
			expect(passes.length).toBeGreaterThan(1);
			expect(r).toMatchObject({ partial: false, floor: 10 });
			// Each root starts once: no pass listed from the beginning again. (Lists of one
			// checkpoint's prefix are the check before a delete, delimited lists of a root the check
			// for new epochs before the floor is released.)
			expect(calls.filter((c) => /^(journal|ckpt)\/\|start$/.test(c))).toEqual([
				"journal/|start",
				"ckpt/|start",
			]);
			// A whole pass drops the listing, so the next one lists afresh.
			expect(ctx.getState(LISTING_KEY)).toBeUndefined();
			expect(state.storage.sql.exec("SELECT 1 FROM retention_listing").toArray()).toEqual([]);
		});
	});
});

describe("Codex P2: only a page's own data is cached as unverifiable", () => {
	it("an operational failure stops the pass and caches nothing", async () => {
		await runInDurableObject(namedStub(env, "r12-full"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			const epoch = "r12f";
			await putCheckpoint(epoch, 5, now - 40 * DAY, [
				{ table: "meta", text: '["key","value"]\n["a","1"]\n' },
			]);
			let fail = true;
			const sql = new Proxy(state.storage.sql, {
				get(target, prop) {
					if (prop === "exec")
						return (q: string, ...args: unknown[]) => {
							if (fail && q.startsWith('INSERT INTO "_ckv_'))
								throw new Error("database or disk is full: SQLITE_FULL");
							return target.exec(q, ...(args as []));
						};
					const v = Reflect.get(target, prop);
					return typeof v === "function" ? v.bind(target) : v;
				},
			});
			const failing = retentionContext(state, sql);
			await expect(
				pruneBackups(env.BLOBS, epoch, now, undefined, undefined, failing),
			).rejects.toThrow(/SQLITE_FULL/);
			expect(JSON.parse(getState(state.storage.sql, VERIFIED_KEY) ?? "{}").bad ?? {}).toEqual({});
			fail = false;
			const r = await pruneBackups(
				env.BLOBS,
				epoch,
				now,
				undefined,
				undefined,
				retentionContext(state),
			);
			expect(r.floor).toBe(5);
		});
	});
});

describe("Antigravity P3-6: DAV bounds rebuild", () => {
	const resource = (uid: string, summary: string) =>
		[
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//t//EN",
			"BEGIN:VEVENT",
			`UID:${uid}`,
			"DTSTAMP:20260101T000000Z",
			"DTSTART:20260301T100000Z",
			`SUMMARY:${summary}`,
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		].join("\r\n");

	it("budgets calendar data in bytes", async () => {
		await runInDurableObject(namedStub(env, "r12-bounds-bytes"), async (_i, state) => {
			const sql = state.storage.sql;
			const store = new Store(state.storage, env.ACCOUNT_ID);
			sql.exec(
				"INSERT INTO dav_collection (id, kind, slug, display_name, seq) VALUES ('c1', 'calendar', 'cal', 'Cal', 1)",
			);
			for (const i of [1, 2])
				sql.exec(
					"INSERT INTO dav_object (id, collection_id, name, uid, data, seq, updated, bounds_v) VALUES (?, 'c1', ?, ?, ?, 1, 1, 0)",
					`o${i}`,
					`${i}.ics`,
					`u${i}`,
					resource(`u${i}`, "é".repeat(200)),
				);
			const { chars, bytes } = sql
				.exec<{ chars: number; bytes: number }>(
					"SELECT length(data) AS chars, length(CAST(data AS BLOB)) AS bytes FROM dav_object LIMIT 1",
				)
				.one();
			expect(bytes).toBeGreaterThan(chars);
			// Room for both by characters, for one by bytes.
			rebuildBounds(store, "", 2 * chars);
			expect(
				sql
					.exec<{ id: string }>(`SELECT id FROM dav_object WHERE bounds_v = ${BOUNDS_VERSION}`)
					.toArray()
					.map((r) => r.id),
			).toEqual(["o1"]);
		});
	});

	it("activation ignores contacts when it looks for stale bounds", async () => {
		await runInDurableObject(
			namedStub(env, "r12-bounds-contacts"),
			async (instance: AccountDO, state) => {
				const sql = state.storage.sql;
				setState(sql, "mode", "quarantine");
				setState(sql, "self", "r12-bounds-contacts");
				setState(sql, "finalized", 1);
				sql.exec(
					"INSERT INTO dav_collection (id, kind, slug, display_name, seq) VALUES ('a1', 'addressbook', 'ab', 'AB', 1)",
				);
				sql.exec(
					"INSERT INTO dav_object (id, collection_id, name, uid, data, seq, updated, bounds_v) VALUES ('v1', 'a1', 'v.vcf', 'v', 'BEGIN:VCARD', 1, 1, 0)",
				);
				await instance.activate([]);
				expect(getState(sql, "dav_bounds_pending")).toBeUndefined();
				expect(sql.exec("SELECT 1 FROM job WHERE kind = 'davbounds'").toArray()).toEqual([]);
			},
		);
	});
});
