// Regression tests for the round-8 review: backup, restore and AccountDO lifecycle.
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { AccountDO } from "../src/account/AccountDO";
import { compactChanges, expireAudit } from "../src/account/gc";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { latestCheckpoint, writeCheckpoint } from "../src/backup/checkpoint";
import {
	applyJournal,
	getState,
	journaledTable,
	journalKey,
	SHIP_FILES,
	setState,
	shipJournal,
	UnattributedWrite,
} from "../src/backup/journal";
import { pruneBackups } from "../src/backup/retention";
import { Sha256 } from "../src/backup/sha256";
import { acceptMessage } from "../src/ingest/accept";
import { changesFor } from "../src/jmap/changes";
import { parseEmail } from "../src/mailcore";
import { sha256Hex } from "../src/util/ids";
import { accessHeaders } from "./helpers";

type Responses = [string, Record<string, unknown>, string][];
const AUTH = { authorization: "Bearer test-token", "content-type": "application/json" };
const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"urn:ietf:params:jmap:submission",
];
const DAY = 86_400_000;
const HOUR = 3_600_000;

function message(id: string, subject: string): Uint8Array {
	return new TextEncoder().encode(
		[
			"From: Ann <ann@example.com>",
			"To: alex@household.test",
			`Subject: ${subject}`,
			`Message-ID: <${id}@example.com>`,
			"Date: Sat, 05 Dec 2026 10:00:00 +0000",
			"Content-Type: text/plain; charset=utf-8",
			"",
			"body",
			"",
		].join("\r\n"),
	);
}

function accept(bytes: Uint8Array, forwardTo: string | null = null) {
	return acceptMessage(env, bytes, {
		mailFrom: "ann@example.com",
		rcptTo: "alex@household.test",
		source: "test",
		authResults: null,
		forwardTo,
	});
}

async function deliver(id: string, subject: string): Promise<string> {
	const bytes = message(id, subject);
	const rec = await accept(bytes);
	return (await namedStub(env, "alex").ingest(rec.receiptId, parseEmail(bytes))).emailId as string;
}

async function jmap(methodCalls: unknown[]): Promise<Responses> {
	const res = await exports.default.fetch(
		new Request("https://mail.test/jmap/api", {
			method: "POST",
			headers: AUTH,
			body: JSON.stringify({ using: USING, methodCalls }),
		}),
	);
	return ((await res.json()) as { methodResponses: Responses }).methodResponses;
}

function result(responses: Responses, callId: string): Record<string, unknown> {
	const r = responses.find((x) => x[2] === callId);
	if (!r || r[0] === "error") throw new Error(`method error ${JSON.stringify(r)}`);
	return r[1];
}

function admin(path: string, method = "POST") {
	return accessHeaders().then((h) =>
		exports.default.fetch(
			new Request(`https://mail.test${path}`, { method, headers: { ...AUTH, ...h } }),
		),
	);
}

/** Journal lines `[id, stmt, args, txEnd]` writing meta keys, as one R2 file. */
async function putJournal(epoch: string, from: number, to: number, key?: string): Promise<string> {
	const lines = [];
	for (let id = from; id <= to; id++)
		lines.push(
			JSON.stringify([id, "INSERT INTO meta (key, value) VALUES (?, ?)", [`k${id}`, `v${id}`], 1]),
		);
	const bytes = new TextEncoder().encode(`${lines.join("\n")}\n`);
	const objectKey = journalKey(epoch, from, to);
	const { sign } = await import("../src/backup/sign");
	await env.BLOBS.put(objectKey, bytes, {
		customMetadata: { sha256: await sha256Hex(bytes), ...(await sign(key, objectKey, bytes)) },
	});
	return objectKey;
}

describe("P0: replay resumes inside a file when nothing newer exists", () => {
	it("finishes the file after an interruption, with and without a saved position", async () => {
		await putJournal("midfile", 1, 4);
		const keys = await runInDurableObject(namedStub(env, "r8-mid"), async (_i, state) => {
			// Interrupted after id 2 (upTo stands in for a crash between transactions).
			const first = await applyJournal(state.storage, env.BLOBS, "midfile", 0, 2);
			expect(first).toMatchObject({ applied: 2, midFile: true });
			const second = await applyJournal(state.storage, env.BLOBS, "midfile", first.applied);
			expect(second).toMatchObject({ applied: 4, midFile: false });
			return state.storage.sql
				.exec<{ key: string }>("SELECT key FROM meta WHERE key LIKE 'k%' ORDER BY key")
				.toArray()
				.map((r) => r.key);
		});
		expect(keys).toEqual(["k1", "k2", "k3", "k4"]);

		// A checkpoint loaded at id 2 has no saved position: the whole epoch is listed.
		await runInDurableObject(namedStub(env, "r8-mid-fresh"), async (_i, state) => {
			state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('k1', 'v1'), ('k2', 'v2')");
			const r = await applyJournal(state.storage, env.BLOBS, "midfile", 2);
			expect(r.applied).toBe(4);
		});
	});
});

describe("journal hygiene", () => {
	it("sees writes behind leading comments", () => {
		expect(journaledTable("-- note\nUPDATE email SET x = 1")).toBe(true);
		expect(journaledTable("/* a */ /* b */\nDELETE FROM email WHERE id = ?")).toBe(true);
		expect(() => journaledTable("/* a */ INSERT INTO nowhere (x) VALUES (1)")).toThrow(
			UnattributedWrite,
		);
		expect(() => journaledTable("-- x\nWITH t AS (SELECT 1) DELETE FROM email")).toThrow(
			UnattributedWrite,
		);
		expect(journaledTable("-- x\nSELECT 1")).toBe(false);
	});

	it("ships a backlog a batch at a time", async () => {
		await runInDurableObject(namedStub(env, "r8-ship"), async (_i, state) => {
			const sql = state.storage.sql;
			const rows = 2000 * SHIP_FILES + 10;
			for (let i = 0; i < rows; i++)
				sql.exec(
					"INSERT INTO journal (stmt, args, tx_end) VALUES ('UPDATE meta SET value = 1', '[]', 1)",
				);
			const first = await shipJournal(state.storage, env.BLOBS, "ship");
			expect(first).toMatchObject({ files: SHIP_FILES, more: true });
			const second = await shipJournal(state.storage, env.BLOBS, "ship");
			expect(second).toMatchObject({ files: 1, more: false, shipped: rows });
		});
	});

	it("hashes synchronously like WebCrypto", async () => {
		const data = new TextEncoder().encode("abc".repeat(1000));
		expect(new Sha256().update(data.subarray(0, 70)).update(data.subarray(70)).hex()).toBe(
			await sha256Hex(data),
		);
		expect(new Sha256().hex()).toBe(await sha256Hex(new Uint8Array()));
	});
});

describe("signed backups (BACKUP_HMAC_KEY)", () => {
	it("refuses unsigned or mismatched journal files and manifests once a key is set", async () => {
		await putJournal("signed", 1, 2, "k1");
		await runInDurableObject(namedStub(env, "r8-sig"), async (_i, state) => {
			const ok = await applyJournal(state.storage, env.BLOBS, "signed", 0, undefined, "k1");
			expect(ok.applied).toBe(2);
		});
		await runInDurableObject(namedStub(env, "r8-sig-bad"), async (_i, state) => {
			const wrong = await applyJournal(state.storage, env.BLOBS, "signed", 0, undefined, "k2").then(
				() => "applied",
				(e: Error) => e.message,
			);
			expect(wrong).toMatch(/signature mismatch/);
		});
		await putJournal("unsigned", 1, 1);
		await runInDurableObject(namedStub(env, "r8-sig-none"), async (_i, state) => {
			const none = await applyJournal(
				state.storage,
				env.BLOBS,
				"unsigned",
				0,
				undefined,
				"k1",
			).then(
				() => "applied",
				(e: Error) => e.message,
			);
			expect(none).toMatch(/not signed/);
			// Without a key, unsigned files replay as before.
			expect((await applyJournal(state.storage, env.BLOBS, "unsigned", 0)).applied).toBe(1);

			const info = { accountId: "alex", epoch: "sigck", schemaVersion: 1, journalId: 0 };
			await writeCheckpoint(state.storage.sql, env.BLOBS, info, "k1");
			expect(await latestCheckpoint(env.BLOBS, "sigck", undefined, "k1")).toMatchObject({
				epoch: "sigck",
			});
			const bad = await latestCheckpoint(env.BLOBS, "sigck", undefined, "k2").then(
				() => "loaded",
				(e: Error) => e.message,
			);
			expect(bad).toMatch(/signature mismatch/);
			await writeCheckpoint(state.storage.sql, env.BLOBS, { ...info, epoch: "unsigck" });
			const unsigned = await latestCheckpoint(env.BLOBS, "unsigck", undefined, "k1").then(
				() => "loaded",
				(e: Error) => e.message,
			);
			expect(unsigned).toMatch(/not signed/);
		});
	});
});

describe("change log compaction and audit retention", () => {
	it("compacts old changes, keeps each type's newest row, and expires old audit entries", async () => {
		await runInDurableObject(namedStub(env, "r8-compact"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			for (let i = 0; i < 5; i++) store.change("Email", `e${i}`, "c");
			store.change("Identity", "i1", "c");
			const now = Date.now();
			// A mark from 31 days ago at the current last seq.
			store.setMeta("changes_marks", JSON.stringify([[now - 31 * DAY, store.lastSeq()]]));
			store.change("Email", "e9", "u");
			const to = compactChanges(store, now);
			expect(store.minSeq()).toBe(to);
			const left = store.all<{ type: string; id: string }>(
				"SELECT type, id FROM changes ORDER BY seq",
			);
			expect(left).toEqual([
				{ type: "Identity", id: "i1" },
				{ type: "Email", id: "e9" },
			]);
			// An idle type's state still calculates; an older Email state doesn't.
			const identity = store.state("Identity");
			expect(changesFor(store, "Identity", { sinceState: identity }).created).toEqual([]);
			expect(() => changesFor(store, "Email", { sinceState: `${store.epoch()}-1` })).toThrow();

			store.run(
				"INSERT INTO x_audit (id, at, actor, client_name, tool, methods, changes) VALUES ('a-old', ?, 'agent:x', 'x', 'jmap', '[]', '[]'), ('a-new', ?, 'agent:x', 'x', 'jmap', '[]', '[]')",
				now - 400 * DAY,
				now,
			);
			store.run(
				"INSERT INTO x_audit_object (audit_id, type, object_id) VALUES ('a-old', 'Email', 'e1'), ('a-new', 'Email', 'e1')",
			);
			expect(expireAudit(store, now)).toBe(1);
			expect(store.all("SELECT audit_id FROM x_audit_object")).toEqual([{ audit_id: "a-new" }]);
			expect(store.one("SELECT id FROM changes WHERE type = 'AuditEntry' AND op = 'd'")).toEqual({
				id: "a-old",
			});
		});
	});

	it("stops pruning at its R2 budget and deletes no blobs that run", async () => {
		const files = [];
		for (let i = 1; i <= 5; i++)
			files.push(await putJournal("prune-old", i, i).then(() => journalKey("prune-old", i, i)));
		// Another epoch's old files would all go, but a budget of 1 call allows only listing.
		const r = await pruneBackups(env.BLOBS, "prune-current", Date.now() + 40 * DAY, 1);
		expect(r).toMatchObject({ partial: true, floor: null, deletedJournals: 0 });
		expect(await env.BLOBS.head(files[0] as string)).not.toBeNull();
	});
});

describe("read-only calls on a non-live object", () => {
	it("doesn't run bootstrap writes, and the admin status validates object names", async () => {
		const stub = namedStub(env, "r8-quiet");
		await runInDurableObject(stub, async (instance: AccountDO, state) => {
			setState(state.storage.sql, "mode", "quarantine");
			expect(await instance.listForwardProblems()).toEqual([]);
			const sql = state.storage.sql;
			expect(sql.exec("SELECT COUNT(*) AS n FROM mailbox").one().n).toBe(0);
			expect(sql.exec("SELECT COUNT(*) AS n FROM journal").one().n).toBe(0);
		});
		const bad = await admin("/admin/backup?object=replica:alex", "GET");
		expect(bad.status).toBe(400);
	});
});

describe("watchdog: replica health and poison receipts", () => {
	it("reports a failing or stale replica as a backup error", async () => {
		await deliver("r8-w1", "Watchdog");
		const live = namedStub(env, "alex");
		await live.backup();
		await runInDurableObject(namedStub(env, "replica:alex"), (_i, state) => {
			setState(state.storage.sql, "mode", "quarantine");
		});
		const r = await live.backup();
		expect(r.replica).toMatchObject({ error: expect.stringMatching(/quarantine/) });
		expect((await runInDurableObject(live, (i: AccountDO) => i.tick())).backupError).toMatch(
			/^replica: /,
		);
		await runInDurableObject(namedStub(env, "replica:alex"), (_i, state) => {
			setState(state.storage.sql, "mode", "replica");
		});
		await live.backup();
		await runInDurableObject(live, async (i: AccountDO, state) => {
			expect(getState(state.storage.sql, "replica_error")).toBeUndefined();
			setState(state.storage.sql, "replica_ok_at", Date.now() - 49 * HOUR);
			// The tick's own replica run finishes after it reads the state.
			expect((await i.tick()).backupError).toMatch(/replica checkpoint is 49 hours behind/);
		});
		// The replica collects no blob garbage of its own.
		await runInDurableObject(namedStub(env, "replica:alex"), (_i, state) => {
			expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM gc_candidate").one().n).toBe(0);
		});
	});

	it("gives up on a receipt that never ingests, alerts once, and can retry it", async () => {
		const live = namedStub(env, "alex");
		const ids = await runInDurableObject(live, (_i, state) => {
			const store = new Store(state.storage, "alex");
			const old = Date.now() - HOUR;
			for (const [id, status] of [
				["01JPOISON00000000000000001", "received"],
				["01JPOISON00000000000000002", "stored"],
			] as const)
				store.run(
					`INSERT INTO receipt (id, received_at, mail_from, rcpt_to, source, size, sha256, status, updated_at)
					VALUES (?, ?, 'a@example.com', 'alex@household.test', 'test', 1, 'x', ?, ?)`,
					id,
					old,
					status,
					old,
				);
			return ["01JPOISON00000000000000001", "01JPOISON00000000000000002"] as const;
		});
		await runInDurableObject(live, async (i: AccountDO, state) => {
			const sql = state.storage.sql;
			for (let n = 1; n <= 6; n++) {
				const t = await i.tick();
				expect(t.requeued).toBeGreaterThanOrEqual(1);
				// The cooldown holds it back until the queue had its chance.
				expect((await i.tick()).requeued).toBe(0);
				sql.exec("UPDATE receipt SET swept_at = 0 WHERE id = ?", ids[0]);
			}
			const t = await i.tick();
			expect(t.receipts.map((p) => p.receiptId)).toEqual([ids[0]]);
			expect(t.receipts[0]?.error).toMatch(/6 re-enqueues/);
			await i.markReceiptsAlerted([ids[0]]);
			expect((await i.tick()).receipts).toEqual([]);
			// A stored receipt never becomes a failure.
			await i.failReceipt(ids[1], "late");
			expect(sql.exec("SELECT status FROM receipt WHERE id = ?", ids[1]).one().status).toBe(
				"stored",
			);
		});
		const retry = await admin(`/admin/receipts/${ids[0]}/retry`);
		expect(retry.status).toBe(204);
		expect((await admin(`/admin/receipts/${ids[0]}/retry`)).status).toBe(404);
	});
});

// Last: these fence the shared live object (storage isn't reset between this file's tests).
describe("P0: a fenced object runs nothing", () => {
	it("never sends a held submission after activation, hands writes over, and unfences safely", async () => {
		await deliver("r8-f1", "Before the restore");
		const drafts = result(
			await jmap([["Mailbox/query", { accountId: "alex", filter: { role: "drafts" } }, "m"]]),
			"m",
		).ids as string[];
		const identity = (
			result(await jmap([["Identity/get", { accountId: "alex" }, "i"]]), "i").list as {
				id: string;
			}[]
		)[0]?.id;
		const sub = await jmap([
			[
				"Email/set",
				{
					accountId: "alex",
					create: {
						d: {
							mailboxIds: { [drafts[0] as string]: true },
							from: [{ email: "alex@household.test" }],
							to: [{ email: "bob@example.com" }],
							subject: "later",
							bodyValues: { t: { value: "x" } },
							textBody: [{ partId: "t" }],
						},
					},
				},
				"d",
			],
			[
				"EmailSubmission/set",
				{
					accountId: "alex",
					create: {
						s: {
							identityId: identity,
							emailId: "#d",
							envelope: {
								mailFrom: { email: "alex@household.test", parameters: { HOLDFOR: "3600" } },
								rcptTo: [{ email: "bob@example.com", parameters: null }],
							},
						},
					},
				},
				"s",
			],
		]);
		const sid = (result(sub, "s").created as Record<string, { id: string }>).s?.id as string;
		const live = namedStub(env, "alex");
		const { epoch } = await live.backup();
		await namedStub(env, "r8-target").restore({ self: "r8-target", epoch });
		const act = await admin("/admin/restore/r8-target/activate");
		expect(act.status).toBe(200);

		// The send comes due on the old object: its alarm runs nothing and isn't re-armed.
		await runInDurableObject(live, async (i: AccountDO, state) => {
			const sql = state.storage.sql;
			expect(await state.storage.getAlarm()).toBeNull();
			const jobs = () => sql.exec("SELECT id, state, attempts FROM job ORDER BY id").toArray();
			const before = jobs();
			expect(
				sql.exec("SELECT COUNT(*) AS n FROM job WHERE kind = 'send' AND state = 'pending'").one().n,
			).toBe(1);
			sql.exec("UPDATE job SET due_at = 0 WHERE state = 'pending'");
			setState(sql, "next_ship", 1);
			i.armAlarm();
			expect(await state.storage.getAlarm()).toBeNull();
			await i.alarm();
			expect(sql.exec("SELECT state FROM outbox WHERE id = ?", sid).one().state).toBe("queued");
			expect(sql.exec("SELECT COUNT(*) AS n FROM send_attempt").one().n).toBe(0);
			expect(jobs()).toEqual(before);
		});

		// A forward outcome reaches the object that now holds the receipt.
		const fwd = await accept(message("r8-f2", "Forwarded"), "gmail@example.com");
		await live.recordForward(fwd.receiptId, "accepted");
		const target = namedStub(env, "r8-target");
		await runInDurableObject(target, (_i, state) => {
			expect(
				state.storage.sql
					.exec("SELECT forward_state FROM receipt WHERE id = ?", fwd.receiptId)
					.one().forward_state,
			).toBe("accepted");
		});

		// Rollback: the target is fenced back to the old object before that goes live.
		const un = await admin("/admin/restore/alex/unfence");
		expect(un.status).toBe(200);
		expect(await target.backupStatus()).toMatchObject({ mode: "fenced", fenced_to: "alex" });
		await deliver("r8-f3", "Live again");
	});
});
