// Regression tests for the round-7 review (PR 21 at 7039fc6).
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { writeBlob } from "../src/account/blobs";
import { runSend } from "../src/account/outbound";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { checkpointPrefix } from "../src/backup/checkpoint";
import { pruneBackups } from "../src/backup/retention";
import { DavHandler } from "../src/dav/handler";
import { acceptMessage } from "../src/ingest/accept";
import { emailChanges, emailGet, ensureDefaultMailboxes, insertEmail } from "../src/jmap/mail";
import type { Args } from "../src/jmap/protocol";
import { parseEmail } from "../src/mailcore";
import { alertReason } from "../src/push/policy";
import { accessHeaders } from "./helpers";

type Responses = [string, Record<string, unknown>, string][];
const AUTH = { authorization: "Bearer test-token", "content-type": "application/json" };
const DAY = 86_400_000;

function raw(lines: string[]): Uint8Array {
	return new TextEncoder().encode(`${lines.join("\r\n")}\r\n`);
}

function message(id: string, subject: string): Uint8Array {
	return raw([
		"From: Ann <ann@example.com>",
		"To: alex@household.test",
		`Subject: ${subject}`,
		`Message-ID: <${id}@example.com>`,
		"Date: Sat, 05 Dec 2026 10:00:00 +0000",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"body",
	]);
}

async function accept(bytes: Uint8Array) {
	return acceptMessage(env, bytes, {
		mailFrom: "ann@example.com",
		rcptTo: "alex@household.test",
		source: "test",
		authResults: null,
		forwardTo: null,
	});
}

async function deliver(id: string, subject: string): Promise<string> {
	const bytes = message(id, subject);
	const rec = await accept(bytes);
	const r = await namedStub(env, "alex").ingest(rec.receiptId, parseEmail(bytes));
	return r.emailId as string;
}

async function jmap(methodCalls: unknown[], object = "alex"): Promise<Responses> {
	const body = {
		using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
		methodCalls,
	};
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
	return ((await res.json()) as { methodResponses: Responses }).methodResponses;
}

function receipts(object: string): Promise<string[]> {
	return runInDurableObject(namedStub(env, object), (_i, state) =>
		state.storage.sql
			.exec<{ id: string }>("SELECT id FROM receipt ORDER BY id")
			.toArray()
			.map((r) => r.id),
	);
}

describe("P1: retention stops on an uncertain manifest read", () => {
	it("keeps the last checkpoint when R2 fails to read it", async () => {
		const now = Date.now();
		const prefix = checkpointPrefix("r7-ep", 7);
		await env.BLOBS.put(`${prefix}meta.00000.jsonl`, "[]\n");
		await env.BLOBS.put(
			`${prefix}manifest.json`,
			JSON.stringify({ epoch: "r7-ep", journalId: 7, createdAt: new Date(now - 36 * DAY) }),
		);
		const flaky = new Proxy(env.BLOBS, {
			get(target, prop) {
				if (prop === "get")
					return async () => {
						throw new Error("R2 timeout");
					};
				const v = Reflect.get(target, prop);
				return typeof v === "function" ? v.bind(target) : v;
			},
		});
		await expect(pruneBackups(flaky, "r7-ep", now)).rejects.toThrow(/timeout/);
		const left = (await env.BLOBS.list({ prefix })).objects.map((o) => o.key);
		expect(left).toHaveLength(2);
	});
});

describe("P1: an imported attached message has its own blob", () => {
	it("survives its parent being destroyed and collected", async () => {
		const inner = [
			"From: Bob <bob@example.com>",
			"To: alex@household.test",
			"Subject: Forwarded original",
			"Message-ID: <inner-r7@example.com>",
			"Date: Fri, 04 Dec 2026 10:00:00 +0000",
			"Content-Type: text/plain",
			"",
			"the original",
		];
		const bytes = raw([
			"From: Ann <ann@example.com>",
			"To: alex@household.test",
			"Subject: Fwd",
			"Message-ID: <outer-r7@example.com>",
			"Date: Sat, 05 Dec 2026 10:00:00 +0000",
			"MIME-Version: 1.0",
			'Content-Type: multipart/mixed; boundary="b"',
			"",
			"--b",
			"Content-Type: text/plain",
			"",
			"see attached",
			"--b",
			"Content-Type: message/rfc822",
			'Content-Disposition: attachment; filename="orig.eml"',
			"",
			...inner,
			"--b--",
		]);
		const rec = await accept(bytes);
		const parent = (await namedStub(env, "alex").ingest(rec.receiptId, parseEmail(bytes)))
			.emailId as string;
		const got = await jmap([
			["Email/get", { accountId: "alex", ids: [parent], properties: ["attachments"] }, "g"],
			["Mailbox/get", { accountId: "alex", ids: null, properties: ["role"] }, "m"],
		]);
		const [g, m] = [got[0] as Responses[number], got[1] as Responses[number]];
		const atts = ((g[1].list as Args[])[0] as Args).attachments as Args[];
		const part = (atts[0] as Args).blobId as string;
		const inbox = (m[1].list as Args[]).find((x) => x.role === "inbox")?.id as string;
		expect(part).toMatch(/_\d+$/);
		const imp = await jmap([
			[
				"Email/import",
				{
					accountId: "alex",
					emails: { i: { blobId: part, mailboxIds: { [inbox]: true }, keywords: {} } },
				},
				"i",
			],
		]);
		const created = ((imp[0] as Responses[number])[1].created as Record<string, Args>).i as Args;
		expect(created.blobId).toMatch(/^b[0-9a-f]{64}$/);
		// The parent's raw message goes away, as GC would delete it.
		await jmap([["Email/set", { accountId: "alex", destroy: [parent] }, "d"]]);
		await env.BLOBS.delete(`raw/${rec.receiptId}`);
		const dl = await exports.default.fetch(
			new Request(`https://mail.test/jmap/download/alex/${created.blobId}/x.eml`, {
				headers: AUTH,
			}),
		);
		expect(dl.status).toBe(200);
		expect(await dl.text()).toContain("the original");
	});
});

describe("P1: a failed send goes back to Drafts; Sent holds one copy", () => {
	it("returns a rejected message filed in Sent to Drafts", async () => {
		const bytes = message("r7-out", "out");
		const blobId = await writeBlob(env.BLOBS, bytes);
		await runInDurableObject(namedStub(env, "r7-send"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			ensureDefaultMailboxes(store);
			const role = (r: string) =>
				store.one<{ id: string }>("SELECT id FROM mailbox WHERE role = ?", r)?.id as string;
			const id = insertEmail(store, {
				blobId,
				receiptId: null,
				parsed: parseEmail(bytes),
				receivedAt: Date.now(),
				mailboxIds: [role("sent")],
				keywords: ["$seen"],
			});
			store.run(
				`INSERT INTO outbox (id, email_id, identity_id, blob_id, envelope, thread_id, send_at, state, created_at)
				VALUES ('s1', ?, 'i1', ?, ?, 't1', 0, 'queued', 0)`,
				id,
				blobId,
				JSON.stringify({
					mailFrom: { email: "alex@household.test", parameters: null },
					rcptTo: [{ email: "bob@example.com", parameters: null }],
				}),
			);
			const email = {
				send: async () => {
					throw new Error("recipient address rejected: invalid");
				},
			} as unknown as SendEmail;
			await runSend({ store, bucket: env.BLOBS, email, sendEnabled: true }, "s1");
			expect(store.one<{ state: string }>("SELECT state FROM outbox")?.state).toBe("failed");
			const boxes = store
				.all<{ m: string }>("SELECT mailbox_id AS m FROM email_mailbox WHERE email_id = ?", id)
				.map((r) => r.m);
			expect(boxes).toEqual([role("drafts")]);
			expect(
				store.one("SELECT 1 AS x FROM email_keyword WHERE email_id = ? AND keyword = '$draft'", id),
			).toBeTruthy();
		});
	});
});

describe("P2: Email/get state covers changes made while bodies load", () => {
	it("returns a state older than a flag change that raced the body read", async () => {
		const a = await deliver("r7-g1", "one");
		const b = await deliver("r7-g2", "two");
		await runInDurableObject(namedStub(env, "alex"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			let reads = 0;
			const bucket = new Proxy(env.BLOBS, {
				get(target, prop) {
					if (prop === "get")
						return async (key: string) => {
							// While the first body loads, another request flags the first email.
							if (reads++ === 0)
								store.tx(() => {
									store.run(
										"INSERT INTO email_keyword (email_id, keyword) VALUES (?, '$flagged')",
										a,
									);
									store.change("Email", a, "u");
								});
							return target.get(key);
						};
					const v = Reflect.get(target, prop);
					return typeof v === "function" ? v.bind(target) : v;
				},
			});
			const r = await emailGet(
				{ store, bucket, domain: "household.test" },
				{
					ids: [a, b],
					properties: ["keywords", "bodyValues"],
					fetchTextBodyValues: true,
				},
			);
			const first = (r.list as Args[])[0] as Args;
			expect(first.keywords).toEqual({});
			const ch = emailChanges(
				{ store, bucket, domain: "household.test" },
				{
					sinceState: r.state,
				},
			) as Args;
			expect(ch.updated).toContain(a);
		});
	});
});

describe("P2: a CANCEL that arrives before its invitation", () => {
	const ICS = (method: string, seq: number, org = "org@example.org") =>
		[
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//t//EN",
			`METHOD:${method}`,
			"BEGIN:VEVENT",
			"UID:r7-early",
			`SEQUENCE:${seq}`,
			"DTSTAMP:20261201T000000Z",
			"DTSTART:20261210T170000Z",
			"DTEND:20261210T180000Z",
			`ORGANIZER:mailto:${org}`,
			"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alex@household.test",
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		].join("\r\n");

	it("keeps the meeting canceled, for that organizer only", async () => {
		await runInDurableObject(namedStub(env, "r7-itip"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const h = new DavHandler(store, "alex", ["alex@household.test"]);
			expect(h.applyItip(ICS("CANCEL", 2), "org@example.org", null).detail).toMatch(/before/);
			expect(h.applyItip(ICS("REQUEST", 1), "org@example.org", null).action).toBe("ignore");
			expect(store.one("SELECT 1 AS x FROM dav_object WHERE uid = 'r7-early'")).toBeUndefined();
			// Another organizer reusing the UID isn't blocked by it.
			const other = h.applyItip(ICS("REQUEST", 1, "eve@example.net"), "eve@example.net", null);
			expect(other.action).toBe("create");
		});
	});
});

describe("P2: addressbook-query filters before the limit", () => {
	const BASIC = `Basic ${btoa("alex:test-token")}`;
	const BOOK = "/dav/addressbooks/alex/default/";
	const dav = (method: string, path: string, body: string, type: string) =>
		exports.default.fetch(
			new Request(`https://mail.test${path}`, {
				method,
				headers: { authorization: BASIC, "content-type": type },
				body,
			}),
		);
	const card = (uid: string, fn: string) =>
		["BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, `FN:${fn}`, "N:;;;;", "END:VCARD", ""].join(
			"\r\n",
		);
	const query = (match: string, attrs = "") =>
		`<?xml version="1.0"?><c:addressbook-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav"><d:prop><d:getetag/></d:prop><c:filter><c:prop-filter name="FN"><c:text-match match-type="equals"${attrs}>${match}</c:text-match></c:prop-filter></c:filter><c:limit><c:nresults>1</c:nresults></c:limit></c:addressbook-query>`;

	it("returns the matching card, not the first one", async () => {
		expect((await dav("PUT", `${BOOK}ann.vcf`, card("ann", "Ann Lee"), "text/vcard")).status).toBe(
			201,
		);
		expect((await dav("PUT", `${BOOK}bob.vcf`, card("bob", "Bob Ray"), "text/vcard")).status).toBe(
			201,
		);
		const r = await dav("REPORT", BOOK, query("bob ray"), "application/xml");
		const text = await r.text();
		expect(r.status).toBe(207);
		expect(text).toContain("bob.vcf");
		expect(text).not.toContain("ann.vcf");
		const bad = await dav("REPORT", BOOK, query("x", ' collation="i;klingon"'), "application/xml");
		expect(bad.status).toBe(403);
	});
});

describe("P3: important mail alerts, bulk or not", () => {
	it("alerts a GitHub review request triage marked high", async () => {
		const parsed = parseEmail(
			raw([
				"From: GitHub <notifications@github.com>",
				"To: alex@household.test",
				"Subject: [acme/app] Review requested",
				"List-Unsubscribe: <mailto:u@github.com>",
				"X-GitHub-Reason: review_requested",
				"Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=github.com",
				"Date: Sat, 05 Dec 2026 10:00:00 +0000",
				"",
				"please review",
			]),
		);
		await runInDurableObject(namedStub(env, "r7-alert"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			expect(alertReason(store, parsed, { important: true })).toBe("important");
			expect(alertReason(store, parsed, {})).toBeNull();
		});
	});
});

// Last: it fences the shared live object (storage isn't reset between this file's tests).
describe("P1: restore promotion fences the live object", () => {
	it("keeps mail accepted after finalize and hands later mail to the target", async () => {
		await deliver("r7-a", "Before the backup");
		const { epoch } = await namedStub(env, "alex").backup();
		await namedStub(env, "r7-target").restore({ self: "r7-target", epoch });

		// Accepted by the old object after the restore was finalized.
		const late = await accept(message("r7-late", "During verification"));
		const res = await exports.default.fetch(
			new Request("https://mail.test/admin/restore/r7-target/activate", {
				method: "POST",
				headers: { ...AUTH, ...(await accessHeaders()) },
			}),
		);
		expect(res.status).toBe(200);
		expect(((await res.json()) as { redriven: string[] }).redriven).toEqual([late.receiptId]);

		// Routing still points at the old object until the deploy: it hands receipts over.
		const after = await accept(message("r7-after", "Before the deploy"));
		expect(await receipts("r7-target")).toEqual(
			expect.arrayContaining([late.receiptId, after.receiptId]),
		);
		expect(await receipts("alex")).not.toContain(after.receiptId);
		const write = await exports.default.fetch(
			new Request("https://mail.test/jmap/api", {
				method: "POST",
				headers: AUTH,
				body: JSON.stringify({
					using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
					methodCalls: [["Mailbox/set", { accountId: "alex", create: { m: { name: "x" } } }, "s"]],
				}),
			}),
		);
		expect(write.status).not.toBe(200);

		// A non-finalized target is refused before anything is fenced.
		const bad = await exports.default.fetch(
			new Request("https://mail.test/admin/restore/r7-unused/activate", {
				method: "POST",
				headers: { ...AUTH, ...(await accessHeaders()) },
			}),
		);
		expect(bad.status).toBe(409);

		// Rollback of the swap makes the old object live again.
		const un = await exports.default.fetch(
			new Request("https://mail.test/admin/restore/alex/unfence", {
				method: "POST",
				headers: { ...AUTH, ...(await accessHeaders()) },
			}),
		);
		expect(un.status).toBe(200);
		await deliver("r7-back", "Live again");
	});
});
