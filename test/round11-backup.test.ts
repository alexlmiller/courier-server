// Regression tests for the round-11 review: retention, checkpoint loading, restore parity.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";
import { MIGRATIONS } from "../src/account/migrations";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import {
	checkpointPrefix,
	loadCheckpoint,
	type Manifest,
	snapshotCheckpoint,
} from "../src/backup/checkpoint";
import {
	applyJournal,
	getState,
	journalKey,
	maxJournalId,
	setState,
	shipJournal,
} from "../src/backup/journal";
import { pruneBackups, type RetentionContext, VERIFIED_KEY } from "../src/backup/retention";
import { HMAC_SINCE_KEY, recordCutover, sign } from "../src/backup/sign";
import { BOUNDS_VERSION, rebuildBounds } from "../src/dav/handler";
import { sha256Hex } from "../src/util/ids";

const DAY = 86_400_000;
const KEY = "round-11-test-key";

type Page = { table: string; text: string; upload?: boolean };

/** A checkpoint whose pages are `pages` (meta with no rows by default). */
async function putCheckpoint(
	epoch: string,
	id: number,
	createdAt: number,
	o: { key?: string; pages?: Page[] } = {},
): Promise<Manifest> {
	const prefix = checkpointPrefix(epoch, id);
	const files: Manifest["files"] = [];
	for (const [i, p] of (o.pages ?? [{ table: "meta", text: '["key","value"]\n' }]).entries()) {
		const key = `${prefix}${p.table}.${String(i).padStart(5, "0")}.g.jsonl`;
		const bytes = new TextEncoder().encode(p.text);
		if (p.upload !== false) await env.BLOBS.put(key, bytes);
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
	await env.BLOBS.put(key, bytes, { customMetadata: await sign(o.key, key, bytes) });
	return m;
}

async function ckptIds(epoch: string): Promise<number[]> {
	const listed = await env.BLOBS.list({ prefix: `ckpt/${epoch}/`, delimiter: "/" });
	return listed.delimitedPrefixes
		.map((p) => Number(/\/(\d{12})\/$/.exec(p)?.[1]))
		.sort((a, b) => a - b);
}

/** env.BLOBS, recording get() calls. */
function counting() {
	const gets: string[] = [];
	const bucket = new Proxy(env.BLOBS, {
		get(target, prop) {
			if (prop === "get")
				return async (key: string, ...rest: unknown[]) => {
					gets.push(key);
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

const scratchTables = (sql: SqlStorage) =>
	sql
		.exec<{ name: string }>(
			"SELECT name FROM sqlite_master WHERE name LIKE '\\_ckv\\_%' ESCAPE '\\'",
		)
		.toArray();

describe("Codex P1-3: a page loading skips needn't exist", () => {
	it("keeps a legacy base whose only missing page is a retired credential table", async () => {
		await runInDurableObject(namedStub(env, "r11-skip"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			await putCheckpoint("r11a", 5, now - 60 * DAY, {
				pages: [
					{ table: "meta", text: '["key","value"]\n["a","1"]\n' },
					{ table: "passkey", text: '["id"]\n["p"]\n', upload: false },
				],
			});
			const r = await pruneBackups(
				env.BLOBS,
				"r11a",
				now,
				undefined,
				undefined,
				retentionContext(state),
			);
			expect(await ckptIds("r11a")).toEqual([5]);
			expect(r.floor).toBe(5);
		});
	});
});

describe("Codex P1-4: only a checkpoint that loads authorizes a delete", () => {
	it("never anchors on a page with duplicate primary keys", async () => {
		const now = Date.now() + 100 * DAY;
		let dup: Manifest | undefined;
		await runInDurableObject(namedStub(env, "r11-dup"), async (_i, state) => {
			await putCheckpoint("r11b", 1, now - 60 * DAY);
			dup = await putCheckpoint("r11b", 2, now - 50 * DAY, {
				pages: [{ table: "meta", text: '["key","value"]\n["k","1"]\n["k","2"]\n' }],
			});
			const ctx = retentionContext(state);
			const r = await pruneBackups(env.BLOBS, "r11b", now, undefined, undefined, ctx);
			// 2 can't be shown to load, so 1 stays the anchor and neither is deleted.
			expect(await ckptIds("r11b")).toEqual([1, 2]);
			expect(r.floor).toBe(1);
			expect(scratchTables(state.storage.sql)).toEqual([]);
			// The verdict is cached: the next pass reads neither checkpoint.
			const again = counting();
			expect((await pruneBackups(again.bucket, "r11b", now, undefined, undefined, ctx)).floor).toBe(
				1,
			);
			expect(again.gets).toEqual([]);
		});
		// A restore of 2 fails the same way.
		await runInDurableObject(namedStub(env, "r11-dup-load"), async (_i, state) => {
			state.storage.sql.exec("DELETE FROM meta");
			await expect(
				loadCheckpoint(
					state.storage,
					env.BLOBS,
					dup as Manifest,
					MIGRATIONS.length,
					env.ACCOUNT_ID,
				),
			).rejects.toThrow(/UNIQUE/);
		});
	});
});

describe("Antigravity P1-4: only valid checkpoints let anything go", () => {
	it("keeps the journal and sets no floor when the only checkpoint is recent and corrupt", async () => {
		const now = Date.now();
		await putCheckpoint("r11c", 10, now - DAY, {
			pages: [{ table: "meta", text: '["key","value"]\n' }],
		});
		// Corrupt the page after the manifest named it.
		await env.BLOBS.put(`${checkpointPrefix("r11c", 10)}meta.00000.g.jsonl`, '["x"]\n');
		await env.BLOBS.put(journalKey("r11c", 1, 10), "");
		const r = await pruneBackups(env.BLOBS, "r11c", now);
		expect(r.floor).toBeNull();
		expect(await ckptIds("r11c")).toEqual([10]);
		expect((await env.BLOBS.list({ prefix: "journal/r11c/" })).objects).toHaveLength(1);
	});
});

describe("Codex P2: retention verdicts and their cache key", () => {
	it("doesn't read unverifiable manifests again", async () => {
		await runInDurableObject(namedStub(env, "r11-unver"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			for (const id of [1, 2, 3])
				await putCheckpoint("r11d", id, now - DAY * (40 - id), { key: "other" });
			const ctx = retentionContext(state);
			const first = await pruneBackups(env.BLOBS, "r11d", now, undefined, KEY, ctx);
			expect(first).toMatchObject({ partial: false, floor: null });
			const again = counting();
			await pruneBackups(again.bucket, "r11d", now, undefined, KEY, ctx);
			expect(again.gets.filter((k) => k.startsWith("ckpt/"))).toEqual([]);
			expect(await ckptIds("r11d")).toEqual([1, 2, 3]);
		});
	});

	it("verifies again when the signing cutover changes", async () => {
		await runInDurableObject(namedStub(env, "r11-cutover"), async (_i, state) => {
			const now = Date.now() + 100 * DAY;
			await putCheckpoint("r11e", 5, now - 40 * DAY);
			await recordCutover(env.BLOBS, KEY, "r11e", 9);
			const ctx = retentionContext(state);
			expect((await pruneBackups(env.BLOBS, "r11e", now, undefined, KEY, ctx)).floor).toBe(5);
			expect(JSON.parse(ctx.getState(VERIFIED_KEY) ?? "{}").ok).not.toEqual({});
			// A cutover that no longer covers the unsigned checkpoint: the cached verdict doesn't apply.
			await env.BLOBS.delete(HMAC_SINCE_KEY);
			await recordCutover(env.BLOBS, KEY, "r11e", 3);
			expect((await pruneBackups(env.BLOBS, "r11e", now, undefined, KEY, ctx)).floor).toBeNull();
			await env.BLOBS.delete(HMAC_SINCE_KEY);
		});
	});
});

describe("Codex P2 / Antigravity P2-1: the correspondent backfill is journaled", () => {
	type Bootable = { bootstrap(): void };
	const rows = (sql: SqlStorage) =>
		sql.exec("SELECT address, first_at, last_at FROM correspondent ORDER BY address").toArray();

	it("a restore from a legacy checkpoint ends with the live object's correspondents", async () => {
		const epoch = "r11corr";
		const source = await runInDurableObject(
			namedStub(env, "r11-corr-src"),
			async (instance, state) => {
				const sql = state.storage.sql;
				(instance as unknown as Bootable).bootstrap();
				const store = new Store(state.storage, env.ACCOUNT_ID);
				// A legacy account: an accepted send and no backfill yet.
				store.tx(() => {
					store.run(
						`INSERT INTO outbox (id, email_id, identity_id, blob_id, envelope, thread_id, send_at, state, created_at, released_at)
					VALUES ('s1', 'e', 'i', 'b', '{}', 't', 1, 'accepted', 1, 7)`,
					);
					store.run(
						"INSERT INTO recipient_status (submission_id, rcpt, state, updated_at) VALUES ('s1', 'Eve@Example.com', 'delivered', 9)",
					);
					store.run("DELETE FROM meta WHERE key = 'correspondents_backfilled'");
				});
				const m = await snapshotCheckpoint(sql, env.BLOBS, {
					accountId: env.ACCOUNT_ID,
					epoch,
					schemaVersion: 25,
					journalId: maxJournalId(sql),
				});
				(instance as unknown as Bootable).bootstrap();
				await shipJournal(state.storage, env.BLOBS, epoch);
				return { m, rows: rows(sql) };
			},
		);
		expect(source.rows).toEqual([{ address: "eve@example.com", first_at: 7, last_at: 7 }]);
		// Checkpoint and journal: the backfill replays.
		await runInDurableObject(namedStub(env, "r11-corr-replay"), async (_i, state) => {
			await loadCheckpoint(state.storage, env.BLOBS, source.m, MIGRATIONS.length, env.ACCOUNT_ID);
			await applyJournal(state.storage, env.BLOBS, epoch, source.m.journalId);
			expect(rows(state.storage.sql)).toEqual(source.rows);
		});
		// The checkpoint alone: activation backfills.
		await runInDurableObject(namedStub(env, "r11-corr-base"), async (instance, state) => {
			await loadCheckpoint(state.storage, env.BLOBS, source.m, MIGRATIONS.length, env.ACCOUNT_ID);
			expect(rows(state.storage.sql)).toEqual([]);
			(instance as unknown as Bootable).bootstrap();
			expect(rows(state.storage.sql)).toEqual(source.rows);
		});
	});
});

describe("Codex P2: DAV bounds rebuild", () => {
	const calendar = (sql: SqlStorage, n: number) => {
		sql.exec(
			"INSERT INTO dav_collection (id, kind, slug, display_name, seq) VALUES ('c1', 'calendar', 'cal', 'Cal', 1)",
		);
		for (let i = 1; i <= n; i++)
			sql.exec(
				"INSERT INTO dav_object (id, collection_id, name, uid, data, seq, updated, bounds_v) VALUES (?, 'c1', ?, ?, ?, 1, 1, 0)",
				`o${i}`,
				`${i}.ics`,
				`u${i}`,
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
				].join("\r\n"),
			);
	};

	it("reads resources one at a time under a byte budget", async () => {
		await runInDurableObject(namedStub(env, "r11-bounds"), async (_i, state) => {
			const sql = state.storage.sql;
			const store = new Store(state.storage, env.ACCOUNT_ID);
			calendar(sql, 3);
			const size = sql
				.exec<{ n: number }>("SELECT length(data) AS n FROM dav_object LIMIT 1")
				.one().n;
			// Room for two resources: the job stops after the second and continues from it.
			rebuildBounds(store, "", size * 2);
			const fresh = () =>
				sql
					.exec<{ id: string }>(
						`SELECT id FROM dav_object WHERE bounds_v = ${BOUNDS_VERSION} ORDER BY id`,
					)
					.toArray()
					.map((r) => r.id);
			expect(fresh()).toEqual(["o1", "o2"]);
			const job = sql
				.exec<{ payload: string }>("SELECT payload FROM job WHERE kind = 'davbounds'")
				.toArray();
			expect(job.map((j) => JSON.parse(j.payload).after)).toEqual(["o2"]);
			// A budget smaller than one resource still makes progress.
			rebuildBounds(store, "o2", 1);
			expect(fresh()).toEqual(["o1", "o2", "o3"]);
		});
	});

	it("activation of a restore enqueues the rebuild for restored rows", async () => {
		await runInDurableObject(
			namedStub(env, "r11-bounds-restore"),
			async (instance: AccountDO, state) => {
				const sql = state.storage.sql;
				setState(sql, "mode", "quarantine");
				setState(sql, "self", "r11-bounds-restore");
				setState(sql, "finalized", 1);
				calendar(sql, 1);
				await instance.activate([]);
				expect(
					sql.exec("SELECT 1 FROM job WHERE kind = 'davbounds' AND state = 'pending'").toArray(),
				).toHaveLength(1);
			},
		);
	});
});
