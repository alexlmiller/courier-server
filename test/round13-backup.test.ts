// Regression tests for the round-13 review: retention against a stale listing, listing freshness
// and batching, empty page headers, DAV bounds version upgrades.
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS } from "../src/account/migrations";
import { namedStub } from "../src/account/stub";
import { checkPage, checkpointPrefix, type Manifest } from "../src/backup/checkpoint";
import { getState, setState } from "../src/backup/journal";
import {
	LISTED_MAX_AGE_MS,
	LISTING_IDLE_MS,
	LISTING_KEY,
	pruneBackups,
	type RetentionContext,
} from "../src/backup/retention";
import { sign } from "../src/backup/sign";
import { BOUNDS_VERSION } from "../src/dav/handler";
import { sha256Hex } from "../src/util/ids";

const DAY = 86_400_000;

// Retention lists the whole bucket: each test starts from an empty one.
beforeEach(async () => {
	for (;;) {
		const { objects } = await env.BLOBS.list();
		if (!objects.length) return;
		await env.BLOBS.delete(objects.map((o) => o.key));
	}
});

type Page = { table: string; text: string; key?: string };

/** An unsigned checkpoint whose pages are `pages`, each under generation `gen`. */
async function putCheckpoint(
	epoch: string,
	id: number,
	createdAt: number,
	pages: Page[],
	gen = "g",
): Promise<Manifest> {
	const prefix = checkpointPrefix(epoch, id);
	const files: Manifest["files"] = [];
	for (const [i, p] of pages.entries()) {
		const key = p.key ?? `${prefix}${p.table}.${String(i).padStart(5, "0")}.${gen}.jsonl`;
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

/** Three meta pages with distinct rows, so they load into one scratch table. */
const metaPages = (tag: string): Page[] =>
	[1, 2, 3].map((i) => ({ table: "meta", text: `["key","value"]\n["${tag}${i}","x"]\n` }));

async function ckptIds(epoch: string): Promise<number[]> {
	const listed = await env.BLOBS.list({ prefix: `ckpt/${epoch}/`, delimiter: "/" });
	return listed.delimitedPrefixes
		.map((p) => Number(/\/(\d{12})\/$/.exec(p)?.[1]))
		.sort((a, b) => a - b);
}

const hasManifest = async (epoch: string, id: number) =>
	!!(await env.BLOBS.head(`${checkpointPrefix(epoch, id)}manifest.json`));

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

/** Runs whole passes until one isn't partial. */
async function settle(epoch: string, now: number, ctx: RetentionContext) {
	let r = await pruneBackups(env.BLOBS, epoch, now, undefined, undefined, ctx);
	for (let i = 0; i < 5 && r.partial; i++)
		r = await pruneBackups(env.BLOBS, epoch, now, undefined, undefined, ctx);
	return r;
}

describe("Codex P1-1: retention revalidates against R2 before deleting", () => {
	it("a page removed after it was verified keeps the fallback checkpoint", async () => {
		await runInDurableObject(namedStub(env, "r13-removed"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			const epoch = "r13r";
			await putCheckpoint(epoch, 10, now - 50 * DAY, metaPages("a"));
			const m20 = await putCheckpoint(epoch, 20, now - 40 * DAY, metaPages("b"));
			const ctx = retentionContext(state);
			// Budget 6: both listing calls, 20's manifest and its first page, then stop.
			const first = await pruneBackups(env.BLOBS, epoch, now, 6, undefined, ctx);
			expect(first).toMatchObject({ partial: true, deletedCheckpoints: 0 });
			await env.BLOBS.delete(m20.files[0]?.key as string);
			// The kept listing and page record still name the page: 20 would pass as the anchor.
			const second = await pruneBackups(env.BLOBS, epoch, now, undefined, undefined, ctx);
			expect(second).toMatchObject({ partial: true, deletedCheckpoints: 0, floor: null });
			expect(await ckptIds(epoch)).toEqual([10, 20]);
			expect(ctx.getState(LISTING_KEY)).toBeUndefined();
			// Listed afresh, 20 is incomplete and goes; 10 is the anchor.
			const r = await settle(epoch, now, ctx);
			expect(r).toMatchObject({ partial: false, floor: 10 });
			expect(await ckptIds(epoch)).toEqual([10]);
		});
	});

	it("a checkpoint written again after the listing is never deleted for the stale listing", async () => {
		await runInDurableObject(namedStub(env, "r13-rewrite"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			const epoch = "r13w";
			await putCheckpoint(epoch, 10, now - 50 * DAY, metaPages("a"));
			await putCheckpoint(epoch, 20, now - 40 * DAY, metaPages("b"));
			const ctx = retentionContext(state);
			// Budget 4: the listing and nothing else.
			expect((await pruneBackups(env.BLOBS, epoch, now, 4, undefined, ctx)).partial).toBe(true);
			// A forced checkpoint at the same journal id: new pages, new manifest.
			await putCheckpoint(epoch, 20, now - 40 * DAY, metaPages("c"), "h");
			const second = await pruneBackups(env.BLOBS, epoch, now, undefined, undefined, ctx);
			expect(second).toMatchObject({ partial: true, deletedCheckpoints: 0 });
			expect(await hasManifest(epoch, 20)).toBe(true);
			expect(await ckptIds(epoch)).toEqual([10, 20]);
			const r = await settle(epoch, now, ctx);
			expect(r).toMatchObject({ partial: false, floor: 20 });
			expect(await ckptIds(epoch)).toEqual([20]);
			expect(await hasManifest(epoch, 20)).toBe(true);
		});
	});

	it("a cached invalid verdict doesn't delete a checkpoint written again since", async () => {
		await runInDurableObject(namedStub(env, "r13-rewrite-bad"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			const epoch = "r13b";
			await putCheckpoint(epoch, 10, now - 50 * DAY, metaPages("a"));
			const m20 = await putCheckpoint(epoch, 20, now - 40 * DAY, metaPages("b"));
			await env.BLOBS.put(m20.files[0]?.key as string, "corrupt");
			const ctx = retentionContext(state);
			// Budget 6: the listing, 20's manifest and corrupt page (invalid), then stop before 10.
			const first = await pruneBackups(env.BLOBS, epoch, now, 6, undefined, ctx);
			expect(first).toMatchObject({ partial: true, deletedCheckpoints: 0 });
			await putCheckpoint(epoch, 20, now - 40 * DAY, metaPages("c"), "h");
			// The kept listing and cached verdict call 20 invalid; R2 says otherwise.
			const second = await pruneBackups(env.BLOBS, epoch, now, undefined, undefined, ctx);
			expect(second).toMatchObject({ partial: true, deletedCheckpoints: 0 });
			expect(await hasManifest(epoch, 20)).toBe(true);
			const r = await settle(epoch, now, ctx);
			expect(r).toMatchObject({ partial: false, floor: 20 });
			expect(await ckptIds(epoch)).toEqual([20]);
		});
	});
});

describe("Codex P2: listing freshness", () => {
	it("a listing in progress expires on idle time, a finished one on its age", async () => {
		await runInDurableObject(namedStub(env, "r13-fresh"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			const epoch = "r13f";
			await putCheckpoint(epoch, 10, now - DAY, metaPages("a"));
			const ctx = retentionContext(state);
			const starts: string[] = [];
			const bucket = new Proxy(env.BLOBS, {
				get(target, prop) {
					if (prop === "list")
						return (o: R2ListOptions) => {
							if (!o.cursor) starts.push(o.prefix ?? "");
							return target.list({ ...o, limit: 1 });
						};
					const v = Reflect.get(target, prop);
					return typeof v === "function" ? v.bind(target) : v;
				},
			});
			// A listing that is in ckpt/ and was extended recently continues there.
			ctx.setState(
				LISTING_KEY,
				JSON.stringify({ at: Date.now() - LISTING_IDLE_MS / 2, root: 1, cursor: null }),
			);
			// Budget 3: two pages a pass, then the listing waits for the next pass.
			await pruneBackups(bucket, epoch, now, 3, undefined, ctx);
			expect(starts).toEqual(["ckpt/"]);
			const kept = JSON.parse(ctx.getState(LISTING_KEY) ?? "null");
			expect(kept).toMatchObject({ root: 1 });
			expect(kept.cursor).toBeTruthy();
			// Idle too long: listed afresh.
			ctx.setState(LISTING_KEY, JSON.stringify({ ...kept, at: Date.now() - LISTING_IDLE_MS - 1 }));
			starts.length = 0;
			await pruneBackups(bucket, epoch, now, 3, undefined, ctx);
			expect(starts[0]).toBe("journal/");
			// A finished listing: reused while young, dropped once LISTED_MAX_AGE_MS old.
			ctx.setState(LISTING_KEY, JSON.stringify({ at: Date.now(), root: 2, cursor: null }));
			starts.length = 0;
			await pruneBackups(bucket, epoch, now, 1, undefined, ctx);
			expect(starts).toEqual([]);
			ctx.setState(
				LISTING_KEY,
				JSON.stringify({ at: Date.now() - LISTED_MAX_AGE_MS - 1, root: 2, cursor: null }),
			);
			await pruneBackups(bucket, epoch, now, 1, undefined, ctx);
			expect(starts).toEqual(["journal/"]);
		});
	});

	it("reads a long listing back in batches, every row once", async () => {
		await runInDurableObject(namedStub(env, "r13-batch"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			const epoch = "r13n";
			await putCheckpoint(epoch, 10, now - DAY, metaPages("a"));
			const ctx = retentionContext(state);
			// 2,500 stale journal files in a finished listing that R2 no longer has.
			ctx.transactionSync(() => {
				for (let i = 0; i < 2500; i++)
					state.storage.sql.exec(
						"INSERT INTO retention_listing (key, etag, uploaded) VALUES (?, 'e', 0)",
						`journal/other/${String(i).padStart(12, "0")}-${String(i).padStart(12, "0")}.jsonl`,
					);
			});
			const ckpt = await env.BLOBS.list({ prefix: "ckpt/r13n/" });
			for (const o of ckpt.objects)
				state.storage.sql.exec(
					"INSERT INTO retention_listing (key, etag, uploaded) VALUES (?, ?, ?)",
					o.key,
					o.etag,
					o.uploaded.getTime(),
				);
			ctx.setState(LISTING_KEY, JSON.stringify({ at: Date.now(), root: 2, cursor: null }));
			const deleted: string[] = [];
			const bucket = new Proxy(env.BLOBS, {
				get(target, prop) {
					if (prop === "delete")
						return (keys: string[]) => {
							deleted.push(...keys);
							return target.delete(keys);
						};
					const v = Reflect.get(target, prop);
					return typeof v === "function" ? v.bind(target) : v;
				},
			});
			const r = await pruneBackups(bucket, epoch, now, undefined, undefined, ctx);
			// Every listed journal file of the old epoch, once each.
			expect(r.deletedJournals).toBe(2500);
			expect(new Set(deleted).size).toBe(2500);
		});
	});
});

describe("Codex P2: a page needs a column header", () => {
	it("rejects an empty header", async () => {
		const text = "[]\n[]\n";
		const bytes = new TextEncoder().encode(text);
		const f = { key: "ckpt/e/000000000001/meta.00000.g.jsonl", table: "meta", rows: 1 };
		const check = await checkPage(bytes, { ...f, sha256: await sha256Hex(bytes) }, null);
		expect(check).toMatchObject({ ok: false, schema: false });
		const blank = new TextEncoder().encode('[""]\n["x"]\n');
		expect(await checkPage(blank, { ...f, sha256: await sha256Hex(blank) }, null)).toMatchObject({
			ok: false,
			schema: false,
		});
	});
});

describe("Codex P2: DAV bounds rebuild after BOUNDS_VERSION moves", () => {
	type Internals = {
		bootstrap(): void;
		runJob(kind: string, payload: Record<string, unknown>): Promise<unknown>;
	};
	const event = (i: number) =>
		[
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//t//EN",
			"BEGIN:VEVENT",
			`UID:u${i}`,
			"DTSTAMP:20260101T000000Z",
			`DTSTART:2026030${i}T100000Z`,
			"DURATION:PT1H",
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		].join("\r\n");

	it("an upgraded store with older-version rows and a restored cursor rebuilds from the start", async () => {
		await runInDurableObject(namedStub(env, "r13-bounds"), async (instance, state) => {
			const sql = state.storage.sql;
			const live = instance as unknown as Internals;
			live.bootstrap();
			// What a schema-27/28 store built by BOUNDS_VERSION 1 holds: rows at v1, no rebuild
			// flag, and a job whose cursor is past o1.
			sql.exec(
				"INSERT INTO dav_collection (id, kind, slug, display_name, seq) VALUES ('c1', 'calendar', 'cal', 'Cal', 1)",
			);
			for (const i of [1, 2, 3])
				sql.exec(
					"INSERT INTO dav_object (id, collection_id, name, uid, data, seq, updated, bounds_v) VALUES (?, 'c1', ?, ?, ?, 1, 1, ?)",
					`o${i}`,
					`${i}.ics`,
					`u${i}`,
					event(i),
					BOUNDS_VERSION - 1,
				);
			sql.exec("DELETE FROM job WHERE kind = 'davbounds'");
			sql.exec(
				"INSERT INTO job (id, kind, due_at, payload) VALUES (9999, 'davbounds', 0, ?)",
				JSON.stringify({ after: "o2" }),
			);
			sql.exec("DELETE FROM meta WHERE key = 'dav_bounds_v'");
			live.bootstrap();
			const jobs = () =>
				sql
					.exec<{ payload: string }>(
						"SELECT payload FROM job WHERE kind = 'davbounds' AND state = 'pending'",
					)
					.toArray()
					.map((j) => JSON.parse(j.payload));
			expect(jobs()).toEqual([{ after: "", v: BOUNDS_VERSION }]);
			expect(
				sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'dav_bounds_v'").one()
					.value,
			).toBe(String(BOUNDS_VERSION));
			// Once recorded, a later start enqueues nothing more.
			live.bootstrap();
			expect(jobs()).toHaveLength(1);
			// A job of another version (restored at activation, say) starts from the beginning too.
			await live.runJob("davbounds", { after: "o2" });
			expect(
				sql
					.exec<{ id: string }>(
						`SELECT id FROM dav_object WHERE bounds_v = ${BOUNDS_VERSION} ORDER BY id`,
					)
					.toArray()
					.map((r) => r.id),
			).toEqual(["o1", "o2", "o3"]);
		});
	});
});
