import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { writeBlob } from "../src/account/blobs";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { checkpointPrefix } from "../src/backup/checkpoint";
import { journalKey, maxJournalId } from "../src/backup/journal";
import { pruneBackups, RETENTION_MS } from "../src/backup/retention";

const DAY = 86_400_000;

async function putManifest(epoch: string, journalId: number, createdAt: number): Promise<void> {
	const prefix = checkpointPrefix(epoch, journalId);
	await env.BLOBS.put(`${prefix}meta.00000.jsonl`, "[]\n");
	await env.BLOBS.put(
		`${prefix}manifest.json`,
		JSON.stringify({
			format: 1,
			accountId: env.ACCOUNT_ID,
			epoch,
			schemaVersion: 1,
			journalId,
			createdAt: new Date(createdAt).toISOString(),
			files: [],
		}),
	);
}

async function keys(prefix: string): Promise<string[]> {
	return (await env.BLOBS.list({ prefix })).objects.map((o) => o.key);
}

// Retention looks at every checkpoint in the bucket, and the bucket is shared by this file's tests.
beforeEach(async () => {
	for (const prefix of ["ckpt/", "journal/"]) {
		const listed = await keys(prefix);
		if (listed.length) await env.BLOBS.delete(listed);
	}
});

describe("backup retention", () => {
	it("keeps 35 days of checkpoints, the anchor before them, and the journal they need", async () => {
		const now = Date.now();
		await putManifest("ret-old", 5, now - 40 * DAY);
		await putManifest("ret-cur", 10, now - 40 * DAY);
		await putManifest("ret-cur", 20, now - 36 * DAY);
		await putManifest("ret-cur", 30, now - DAY);
		// Being written: no manifest yet.
		await env.BLOBS.put(`${checkpointPrefix("ret-cur", 40)}meta.00000.jsonl`, "[]\n");
		for (const [from, to] of [
			[1, 10],
			[11, 20],
			[21, 30],
			[31, 35],
		] as const)
			await env.BLOBS.put(journalKey("ret-cur", from, to), "");
		await env.BLOBS.put(journalKey("ret-old", 1, 5), "");

		const r = await pruneBackups(env.BLOBS, "ret-cur", now);
		// 20 is the newest checkpoint older than the window: a restore to its start replays from it.
		// The old epoch still has a recent journal file, so it is kept and blocks GC.
		expect(r).toMatchObject({ floor: 20, otherEpochs: true, deletedCheckpoints: 1 });
		expect(await keys("ckpt/ret-old/")).toHaveLength(2);
		expect(await keys("ckpt/ret-cur/")).toEqual([
			`${checkpointPrefix("ret-cur", 20)}manifest.json`,
			`${checkpointPrefix("ret-cur", 20)}meta.00000.jsonl`,
			`${checkpointPrefix("ret-cur", 30)}manifest.json`,
			`${checkpointPrefix("ret-cur", 30)}meta.00000.jsonl`,
			`${checkpointPrefix("ret-cur", 40)}meta.00000.jsonl`,
		]);
		expect(await keys("journal/ret-cur/")).toEqual([
			journalKey("ret-cur", 21, 30),
			journalKey("ret-cur", 31, 35),
		]);
		// Checkpoint 5 covers it.
		expect(await keys("journal/ret-old/")).toEqual([]);

		// Long after, the old epoch goes whole and the newest checkpoint is the anchor.
		const later = await pruneBackups(env.BLOBS, "ret-cur", now + 100 * DAY);
		expect(later).toMatchObject({ floor: 30, otherEpochs: false });
		expect(await keys("ckpt/ret-old/")).toEqual([]);
		expect(await keys("journal/ret-old/")).toEqual([]);
		expect(await keys(`${checkpointPrefix("ret-cur", 40)}`)).toEqual([]);
	});

	it("treats an unreadable manifest as incomplete and another epoch's recent files as live", async () => {
		const now = Date.now();
		await putManifest("ret-a", 10, now - 40 * DAY);
		const bad = checkpointPrefix("ret-a", 20);
		await env.BLOBS.put(`${bad}manifest.json`, JSON.stringify({ createdAt: "not a date" }));
		await env.BLOBS.put(`${checkpointPrefix("ret-b", 1)}meta.00000.jsonl`, "[]\n");
		const r = await pruneBackups(env.BLOBS, "ret-a", now);
		// The bad manifest neither becomes the floor nor gets deleted while its files are recent.
		expect(r).toMatchObject({ floor: 10, otherEpochs: true });
		expect(await keys(bad)).toHaveLength(1);
	});
});

describe("blob GC", () => {
	it("deletes a blob only after 35 days unreferenced and once no retained checkpoint can name it", async () => {
		const stub = namedStub(env, "gc-flow");
		const now = Date.now();
		const bytes = new TextEncoder().encode(`gc blob ${now}`);
		const blobId = await writeBlob(env.BLOBS, bytes);
		const key = `blob/${blobId.slice(1)}`;
		await stub.registerUpload(blobId, "text/plain", bytes.length);
		const { epoch, jid } = await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, env.ACCOUNT_ID);
			store.run("DELETE FROM upload WHERE blob_id = ?", blobId);
			const c = state.storage.sql
				.exec<{ jid: number }>("SELECT jid FROM gc_candidate WHERE blob_id = ?", blobId)
				.toArray()[0];
			expect(c?.jid).toBe(maxJournalId(state.storage.sql) - 1);
			return { epoch: store.epoch(), jid: c?.jid ?? -1 };
		});

		// Too recent.
		expect((await stub.gc(now)).deleted).toEqual([]);
		// Old enough, but the only checkpoint predates the delete.
		await putManifest(epoch, jid, now);
		const blocked = await stub.gc(now + 36 * DAY);
		expect(blocked.retention.floor).toBe(jid);
		expect(blocked.deleted).toEqual([]);
		expect(await env.BLOBS.head(key)).not.toBeNull();

		// A checkpoint after the delete, itself older than the window, becomes the anchor.
		await putManifest(epoch, jid + 1, now + DAY / 2);
		const done = await stub.gc(now + 36 * DAY);
		expect(done.retention.floor).toBe(jid + 1);
		expect(done.deleted).toEqual([blobId]);
		expect(await env.BLOBS.head(key)).toBeNull();
		await runInDurableObject(stub, async (_i, state) => {
			expect(state.storage.sql.exec("SELECT * FROM gc_candidate").toArray()).toEqual([]);
			const next = state.storage.sql
				.exec<{ due_at: number }>(
					"SELECT due_at FROM job WHERE kind = 'gc' AND state = 'pending' ORDER BY due_at DESC LIMIT 1",
				)
				.toArray()[0];
			expect(next?.due_at).toBe(now + 37 * DAY);
		});
	});

	it("keeps blobs referenced again, raw mail an open forward needs, and expires old uploads", async () => {
		const stub = namedStub(env, "gc-keep");
		const now = Date.now();
		const bytes = new TextEncoder().encode(`gc keep ${now}`);
		const blobId = await writeBlob(env.BLOBS, bytes);
		const receipt = "01KGCKEEP00000000000000001";
		const rawId = `r${receipt.toLowerCase()}`;
		await env.BLOBS.put(`raw/${receipt}`, "raw");
		const stale = `b${"0".repeat(64)}`;
		const epoch = await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, env.ACCOUNT_ID);
			store.run(
				"INSERT INTO upload (blob_id, type, size, created_at) VALUES (?, 'text/plain', 1, ?)",
				stale,
				now - 2 * DAY,
			);
			store.run(
				`INSERT INTO receipt (id, received_at, mail_from, rcpt_to, source, size, sha256, status, forward_to, forward_state, updated_at)
				VALUES (?, ?, 'a@x', 'alex@household.test', 'routing', 1, 'h', 'stored', 'me@gmail.com', 'unknown', ?)`,
				receipt,
				now,
				now,
			);
			for (const id of [blobId, rawId])
				state.storage.sql.exec(
					"INSERT INTO gc_candidate (blob_id, since, jid) VALUES (?, ?, 0)",
					id,
					now - 40 * DAY,
				);
			return store.epoch();
		});
		await putManifest(epoch, 1, now);
		// Uploaded again before GC ran.
		await stub.registerUpload(blobId, "text/plain", bytes.length);

		const r = await stub.gc(now);
		expect(r.expiredUploads).toBe(1);
		expect(r.deleted).toEqual([]);
		expect(r.kept).toBe(1);
		expect(await env.BLOBS.head(`blob/${blobId.slice(1)}`)).not.toBeNull();
		expect(await env.BLOBS.head(`raw/${receipt}`)).not.toBeNull();
		await runInDurableObject(stub, async (_i, state) => {
			const rows = state.storage.sql
				.exec<{ blob_id: string }>("SELECT blob_id FROM gc_candidate ORDER BY blob_id")
				.toArray()
				.map((x) => x.blob_id);
			// The re-referenced blob left the list; the raw message and the expired upload wait.
			expect(rows).toEqual([stale, rawId].sort());
		});
		// Once the forward is resolved the raw message can go.
		await stub.recordForward(receipt, "accepted");
		expect((await stub.gc(now + 36 * DAY)).deleted).toEqual([rawId]);
		expect(await env.BLOBS.head(`raw/${receipt}`)).toBeNull();
	});

	it("waits while a checkpoint of another epoch is retained", async () => {
		const stub = namedStub(env, "gc-epochs");
		const now = Date.now();
		await putManifest("gc-other-epoch", 1, now);
		const epoch = await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, env.ACCOUNT_ID);
			state.storage.sql.exec(
				"INSERT INTO gc_candidate (blob_id, since, jid) VALUES (?, ?, 0)",
				`b${"1".repeat(64)}`,
				now - 40 * DAY,
			);
			return store.epoch();
		});
		await putManifest(epoch, 1, now);
		const r = await stub.gc(now);
		expect(r.retention.otherEpochs).toBe(true);
		expect(r.deleted).toEqual([]);
		expect(RETENTION_MS).toBe(35 * DAY);
	});
});

describe("Codex P1-2 / Antigravity P2-11: a part's later removal holds its message", () => {
	it("keeps a message while a retained checkpoint may still name one of its parts", async () => {
		const stub = namedStub(env, "gc-part-parent");
		const now = Date.now();
		const bytes = new TextEncoder().encode(`gc parent ${now}`);
		const blobId = await writeBlob(env.BLOBS, bytes);
		const key = `blob/${blobId.slice(1)}`;
		await stub.registerUpload(blobId, "text/plain", bytes.length);
		const { epoch, jid } = await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, env.ACCOUNT_ID);
			store.run("DELETE FROM upload WHERE blob_id = ?", blobId);
			const jid = maxJournalId(state.storage.sql);
			// A legacy email naming part 2 is deleted later, after a checkpoint that holds it.
			state.storage.sql.exec(
				"INSERT INTO gc_candidate (blob_id, since, jid) VALUES (?, ?, ?)",
				`${blobId}_2`,
				now,
				jid + 5,
			);
			return { epoch: store.epoch(), jid };
		});
		await putManifest(epoch, jid + 1, now);
		const held = await stub.gc(now + 36 * DAY);
		expect(held.retention.floor).toBe(jid + 1);
		expect(held.deleted).toEqual([]);
		expect(await env.BLOBS.head(key)).not.toBeNull();
		await runInDurableObject(stub, async (_i, state) => {
			// The part's removal moved onto the message.
			expect(
				state.storage.sql
					.exec<{ blob_id: string; jid: number }>("SELECT blob_id, jid FROM gc_candidate")
					.toArray(),
			).toEqual([{ blob_id: blobId, jid: jid + 5 }]);
		});
		// Once the oldest retained checkpoint follows the part's removal, the message goes.
		await putManifest(epoch, jid + 6, now + DAY / 2);
		const done = await stub.gc(now + 36 * DAY);
		expect(done.retention.floor).toBe(jid + 6);
		expect(done.deleted).toEqual([blobId]);
		expect(await env.BLOBS.head(key)).toBeNull();
	});
});
