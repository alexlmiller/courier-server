import { env, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { rawKey, receiptKey } from "../src/account/blobs";
import { namedStub } from "../src/account/stub";
import { journaledTable } from "../src/backup/journal";
import { acceptMessage } from "../src/ingest/accept";
import { parseEmail } from "../src/mailcore";
import { ulid } from "../src/util/ids";
import { accessHeaders } from "./helpers";

const AUTH = { authorization: "Bearer test-token", "content-type": "application/json" };
const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"urn:ietf:params:jmap:submission",
	"https://alexmiller.net/jmap/settings",
];
const ACCOUNT = "alex";
type Responses = [string, Record<string, unknown>, string][];

async function jmap(methodCalls: unknown[], object = "alex"): Promise<Responses> {
	const body = { using: USING, methodCalls };
	if (object !== "alex") {
		const r = await namedStub(env, object).jmap(body, { kind: "owner" });
		return (JSON.parse(r.body) as { methodResponses: Responses }).methodResponses;
	}
	const res = await exports.default.fetch(
		new Request("https://mail.test/jmap/api", {
			method: "POST",
			headers: AUTH,
			body: JSON.stringify(body),
		}),
	);
	expect(res.status).toBe(200);
	return ((await res.json()) as { methodResponses: Responses }).methodResponses;
}

function result(responses: Responses, callId: string): Record<string, unknown> {
	const r = responses.find((x) => x[2] === callId);
	if (!r || r[0] === "error") throw new Error(`method error ${JSON.stringify(r)}`);
	return r[1];
}

function message(id: string, subject: string, body: string): Uint8Array {
	return new TextEncoder().encode(
		[
			"From: Ann <ann@example.com>",
			"To: alex@household.test",
			`Subject: ${subject}`,
			`Message-ID: <${id}@example.com>`,
			"Date: Sat, 05 Dec 2026 10:00:00 +0000",
			"Content-Type: text/plain; charset=utf-8",
			"",
			body,
			"",
		].join("\r\n"),
	);
}

/** Accepts a message like email() does, and ingests it without the queue. */
async function deliver(id: string, subject: string, body: string): Promise<string> {
	const raw = message(id, subject, body);
	const rec = await acceptMessage(env, raw, {
		mailFrom: "ann@example.com",
		rcptTo: "alex@household.test",
		source: "test",
		authResults: null,
		forwardTo: null,
	});
	const r = await namedStub(env, "alex").ingest(rec.receiptId, parseEmail(raw));
	return r.emailId as string;
}

async function emailIds(object = "alex"): Promise<string[]> {
	return result(
		await jmap(
			[["Email/query", { accountId: ACCOUNT, sort: [{ property: "receivedAt" }] }, "q"]],
			object,
		),
		"q",
	).ids as string[];
}

describe("backup and restore drill", () => {
	it("journals writes to checkpointed tables only", () => {
		expect(journaledTable("INSERT OR IGNORE INTO receipt (id) VALUES (?)")).toBe(true);
		expect(journaledTable("\n\t\tUPDATE email SET x = 1")).toBe(true);
		expect(journaledTable("DELETE FROM email_fts WHERE rowid = ?")).toBe(false);
		expect(journaledTable("INSERT INTO journal (stmt, args) VALUES (?, ?)")).toBe(false);
		expect(journaledTable("SELECT * FROM email")).toBe(false);
	});

	it("replicates, checkpoints and restores the exact state", async () => {
		const live = namedStub(env, "alex");
		const replica = namedStub(env, "replica:alex");
		const lunch = await deliver("lunch", "Lunch on Tuesday?", "The new ramen place.");
		const spam = await deliver("promo", "Big sale", "Everything must go.");

		// First run: snapshot checkpoint of the epoch, then the replica loads it.
		const first = await live.backup();
		expect(first.replica).toMatchObject({ epoch: first.epoch });

		await jmap([
			["Email/set", { accountId: ACCOUNT, destroy: [spam] }, "d"],
			[
				"Email/set",
				{ accountId: ACCOUNT, update: { [lunch]: { "keywords/$flagged": true } } },
				"u",
			],
			[
				"Setting/set",
				{ accountId: ACCOUNT, create: { s: { key: "density", value: "compact" } } },
				"s",
			],
		]);
		await live.backup();
		const ckpt = await replica.replicate(first.epoch, true);
		expect(ckpt.checkpoint).toBe(ckpt.applied);

		// A held send that must not be released by a restore.
		const drafts = result(
			await jmap([["Mailbox/query", { accountId: ACCOUNT, filter: { role: "drafts" } }, "m"]]),
			"m",
		).ids as string[];
		const identity = (
			result(await jmap([["Identity/get", { accountId: ACCOUNT }, "i"]]), "i").list as {
				id: string;
			}[]
		)[0]?.id;
		const sub = await jmap([
			[
				"Email/set",
				{
					accountId: ACCOUNT,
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
					accountId: ACCOUNT,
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
		await deliver("dinner", "Dinner Friday", "Tacos?");
		const shipped = await live.backup();
		expect(shipped.replica).toMatchObject({ applied: shipped.shipped });

		// Replica and a state-only restore match the live object table for table.
		const liveDigest = (await live.backupStatus(true)).digest;
		expect((await replica.backupStatus(true)).digest).toEqual(liveDigest);
		const drillA = await namedStub(env, "drill-a").restore({
			self: "drill-a",
			epoch: first.epoch,
			finalize: false,
		});
		expect(drillA.checkpoint).toBe(ckpt.checkpoint);
		expect((await namedStub(env, "drill-a").backupStatus(true)).digest).toEqual(liveDigest);
		const again = await namedStub(env, "drill-a")
			.restore({ self: "drill-a", epoch: first.epoch })
			.catch((e: Error) => e);
		expect(String(again)).toMatch(/new, unused/);
		// A state-only restore never takes traffic: it hasn't held sends or started an epoch.
		expect(
			String(
				await namedStub(env, "drill-a")
					.activate()
					.catch((e: Error) => e),
			),
		).toMatch(/finalized/);

		// An invitation still waiting to become a submission when the backup was taken.
		const put = await exports.default.fetch(
			new Request("https://mail.test/dav/calendars/alex/default/inv.ics", {
				method: "PUT",
				headers: {
					authorization: `Basic ${btoa("alex:test-token")}`,
					"content-type": "text/calendar",
				},
				body: [
					"BEGIN:VCALENDAR",
					"VERSION:2.0",
					"PRODID:-//t//EN",
					"BEGIN:VEVENT",
					"UID:inv-1",
					"DTSTAMP:20261201T000000Z",
					"DTSTART:20261210T170000Z",
					"DTEND:20261210T180000Z",
					"SUMMARY:Review",
					"ORGANIZER:mailto:alex@household.test",
					"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:bob@example.com",
					"END:VEVENT",
					"END:VCALENDAR",
					"",
				].join("\r\n"),
			}),
		);
		expect(put.status).toBe(201);
		await runInDurableObject(live, (_i, state) => {
			state.storage.sql.exec("UPDATE job SET due_at = 9e15 WHERE kind = 'itip'");
		});
		await live.backup();

		// Mail accepted after the last shipment is re-driven from R2 receipts.
		const late = await deliver("late", "Arrived late", "After the last shipment.");
		const drill = namedStub(env, "drill-b");
		const report = await drill.restore({ self: "drill-b", epoch: first.epoch });
		expect(report.epoch).not.toBe(first.epoch);
		expect(report.held).toEqual([sid]);
		expect(report.redriven).toHaveLength(1);

		// Re-driven mail gets a new Email id; everything else keeps its id.
		const restored = await emailIds("drill-b");
		const liveIds = await emailIds();
		expect(restored).toHaveLength(liveIds.length);
		expect(restored).toEqual(expect.arrayContaining(liveIds.filter((id) => id !== late)));
		expect(restored).not.toContain(spam);

		const s = result(
			await jmap([["EmailSubmission/get", { accountId: ACCOUNT, ids: [sid] }, "g"]], "drill-b"),
			"g",
		).list as { undoStatus: string }[];
		expect(s[0]?.undoStatus).toBe("pending");

		// Search works once the quarantined object has rebuilt its index.
		await runDurableObjectAlarm(drill);
		const found = result(
			await jmap(
				[["Email/query", { accountId: ACCOUNT, filter: { text: "ramen" } }, "q"]],
				"drill-b",
			),
			"q",
		).ids;
		expect(found).toEqual([lunch]);

		// The restored object has its own checkpoint, and nothing runs until it is activated.
		const status = await drill.backupStatus();
		expect(status).toMatchObject({ mode: "quarantine", base_epoch: report.epoch });
		expect(String(await drill.backup().catch((e: Error) => e))).toMatch(/live object/);
		expect(await drill.activate()).toEqual({ epoch: report.epoch, redriven: [] });
		const after = await drill.backup();
		expect(after.epoch).toBe(report.epoch);

		// After activation the invitation stays held: no new submission appears.
		await runInDurableObject(drill, async (_i, state) => {
			state.storage.sql.exec("UPDATE job SET due_at = 0 WHERE state = 'pending'");
			await state.storage.setAlarm(Date.now());
		});
		await runDurableObjectAlarm(drill);
		const sends = await runInDurableObject(drill, (_i, state) => ({
			itip: state.storage.sql
				.exec<{ state: string }>("SELECT state FROM itip_message WHERE direction = 'out'")
				.toArray()
				.map((r) => r.state),
			queued: state.storage.sql
				.exec<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE state = 'queued'")
				.one().n,
		}));
		expect(sends.itip).toEqual(["held"]);
		expect(sends.queued).toBe(0);
	});

	it("holds an exact earlier copy of a deleted delivery without dropping the original or other mail", async () => {
		await reset();
		const live = namedStub(env, ACCOUNT);
		const raw = message("redelivery", "Invoice", "Cost 10");
		const commit = await acceptMessage(env, raw, {
			mailFrom: "ann@example.com",
			rcptTo: "alex@household.test",
			source: "routing",
			authResults: null,
			forwardTo: null,
		});
		const { emailId } = await live.ingest(commit.receiptId, parseEmail(raw));
		await jmap([["Email/set", { accountId: ACCOUNT, destroy: [emailId] }, "d"]]);
		const { epoch } = await live.backup();

		// Simulate objects with no ledger row. A matching receipt hash alone
		// cannot suppress changed raw mail or a delivery to another address.
		async function orphan(offset: number, bytes = raw, recipient = commit.rcptTo) {
			const receivedAt = commit.receivedAt + offset;
			const id = ulid(receivedAt);
			await env.BLOBS.put(rawKey(id), bytes);
			await env.BLOBS.put(
				receiptKey(id),
				JSON.stringify({
					...commit,
					receiptId: id,
					receivedAt,
					rcptTo: recipient,
					rawKey: rawKey(id),
				}),
			);
			return id;
		}
		const held = await orphan(-5000);
		const different = await orphan(-4000, message("redelivery", "Invoice", "Cost 11"));
		const other = await orphan(-3000, raw, "other@household.test");
		const later = await orphan(3000);
		const drill = namedStub(env, "drill-duplicate");
		const report = await drill.restore({ self: "drill-duplicate", epoch });
		expect(report.redriven).toEqual([different, other, later]);
		expect(await emailIds("drill-duplicate")).toHaveLength(3);
		expect(await env.BLOBS.head(rawKey(held))).not.toBeNull();
		expect(await env.BLOBS.head(receiptKey(held))).not.toBeNull();
		await drill.activate();
		expect(await drill.ingest(held, parseEmail(raw))).toEqual({ status: "failed", emailId: null });
		expect(await drill.retryReceipt(held)).toBe(true);
		expect((await drill.ingest(held, parseEmail(raw))).status).toBe("stored");
		expect(await emailIds("drill-duplicate")).toHaveLength(4);
	});

	it("requires Cloudflare Access for admin endpoints, not the account token", async () => {
		const res = await exports.default.fetch(
			new Request("https://mail.test/admin/backup", { headers: AUTH }),
		);
		expect(res.status).toBe(403);
		const bad = await exports.default.fetch(
			new Request("https://mail.test/admin/restore", {
				method: "POST",
				headers: { ...AUTH, ...(await accessHeaders()) },
				body: JSON.stringify({ target: "alex", epoch: "x" }),
			}),
		);
		expect(bad.status).toBe(400);
	});
});
