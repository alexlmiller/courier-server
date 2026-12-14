// SPDX-License-Identifier: AGPL-3.0-only
// Imported-mail auth verification (Gmail MX hop + owner-only Email/import + authserv),
// imported_by backfill, and Sent-mail correspondent recording & rebuild.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { backfillImportedBy, rebuildCorrespondents } from "../src/account/AccountDO";
import { writeBlob } from "../src/account/blobs";
import { acceptedAuthResults, authenticatedFrom } from "../src/account/spam";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import type { Actor } from "../src/jmap/audit";
import { insertEmail } from "../src/jmap/mail";
import { CAP_CORE, CAP_MAIL, CAP_TRIAGE } from "../src/jmap/protocol";
import { parseEmail } from "../src/mailcore";
import { isContact } from "../src/push/policy";

type Responses = [string, Record<string, unknown>, string][];
const OWN = ["alex@household.test", "alex@second.test"];
const AGENT: Actor = {
	kind: "agent",
	clientId: "claude",
	clientName: "Claude",
	grantId: "g-agent-1",
	tool: "jmap",
};
const DEVICE: Actor = {
	kind: "device",
	clientId: "mac",
	clientName: "Mac",
	grantId: "g-dev-1",
};
const DAY = 86_400_000;

function mime(headers: string[], body = "Hello there.\r\n"): Uint8Array {
	return new TextEncoder().encode(
		`${[...headers, "Content-Type: text/plain; charset=utf-8", "", body].join("\r\n")}\r\n`,
	);
}

/** Gmail's MX hop and receiving-server field, as they top a message in a Gmail export. */
const HOP =
	"Received: from mail.friend.example (mail.friend.example. [192.0.2.1])\r\n        by mx.google.com with ESMTPS id x1si1;\r\n        Mon, 07 Dec 2026 10:00:00 -0800 (PST)";
function gmail(dmarc: string, headerFrom: string, authserv = "mx.google.com", hop = HOP): string {
	return `${hop}\r\nAuthentication-Results: ${authserv};\r\n       dkim=pass header.i=@${headerFrom};\r\n       spf=pass (google.com: domain of a@${headerFrom} designates 192.0.2.1 as permitted sender) smtp.mailfrom=a@${headerFrom};\r\n       dmarc=${dmarc} (p=NONE sp=NONE dis=NONE) header.from=${headerFrom}`;
}

const from = (headers: string[]) => parseEmail(mime(headers));

describe("Authentication-Results of owner imports", () => {
	const friend = ["From: Alice <alice@friend.example>", "To: alex@household.test", "Subject: Hi"];

	it("accepts Gmail's topmost field only for an owner import", () => {
		const parsed = from([gmail("pass", "friend.example"), ...friend]);
		expect(authenticatedFrom(parsed, { ownerImport: true })).toEqual({
			address: "alice@friend.example",
		});
		expect("error" in authenticatedFrom(parsed)).toBe(true);
		expect(acceptedAuthResults(parsed, { ownerImport: true })).toMatchObject({
			dmarc: "pass",
			headerFrom: "friend.example",
			authserv: "mx.google.com (import)",
		});
		expect(acceptedAuthResults(parsed)).toBeNull();
	});

	it("never trusts an mx.cloudflare.net field in mail without a receipt", () => {
		const forged = from([
			"Authentication-Results: mx.cloudflare.net; dkim=pass; dmarc=pass header.from=friend.example",
			...friend,
		]);
		// Delivered mail (a receipt) reads Cloudflare's field as before.
		expect(authenticatedFrom(forged)).toEqual({ address: "alice@friend.example" });
		// An import, the owner's or anyone's, never passed Cloudflare: the field is someone else's.
		expect("error" in authenticatedFrom(forged, { noReceipt: true })).toBe(true);
		expect("error" in authenticatedFrom(forged, { ownerImport: true, noReceipt: true })).toBe(true);
	});

	it("ignores a lower or repeated mx.google.com field, another authserv-id and a misaligned From", () => {
		// The topmost field is someone else's: a lower Gmail field is never read.
		const lower = from([
			"Authentication-Results: mx.other.example; dmarc=none",
			gmail("pass", "friend.example"),
			...friend,
		]);
		expect("error" in authenticatedFrom(lower, { ownerImport: true })).toBe(true);
		// Gmail's topmost field fails; a pass below it (which a sender can add) doesn't count.
		const repeated = from([
			gmail("fail", "friend.example"),
			gmail("pass", "friend.example"),
			...friend,
		]);
		expect(authenticatedFrom(repeated, { ownerImport: true })).toEqual({
			error: "not authenticated (dmarc=fail)",
		});
		const lookalike = from([
			gmail("pass", "friend.example", "mx.google.com.evil.example"),
			...friend,
		]);
		expect("error" in authenticatedFrom(lookalike, { ownerImport: true })).toBe(true);
		const misaligned = from([gmail("pass", "other.example"), ...friend]);
		expect("error" in authenticatedFrom(misaligned, { ownerImport: true })).toBe(true);
	});

	it("needs Gmail's MX Received hop right above the field", () => {
		const ok = { dmarc: "pass", headerFrom: "friend.example" };
		expect(
			acceptedAuthResults(from([gmail("pass", "friend.example"), ...friend]), {
				ownerImport: true,
			}),
		).toMatchObject(ok);
		// No Received above it: mail that reached Gmail without passing its MX.
		const bare = gmail("pass", "friend.example").split("\r\n").slice(3).join("\r\n");
		expect(acceptedAuthResults(from([bare, ...friend]), { ownerImport: true })).toBeNull();
		// A POP fetch or another host's hop.
		const pop =
			"Received: from pop.friend.example\r\n        by mx.google.com with POP3 id p1;\r\n        Mon, 07 Dec 2026 10:00:00 -0800";
		expect(
			acceptedAuthResults(
				from([gmail("pass", "friend.example", "mx.google.com", pop), ...friend]),
				{ ownerImport: true },
			),
		).toBeNull();
		const other =
			"Received: from a.example by relay.friend.example with ESMTPS id r1;\r\n        Mon, 07 Dec 2026 10:00:00 -0800";
		expect(
			acceptedAuthResults(
				from([gmail("pass", "friend.example", "mx.google.com", other), ...friend]),
				{ ownerImport: true },
			),
		).toBeNull();
		// Only the nearest Received counts: a Gmail hop farther up doesn't vouch for the field.
		expect(
			acceptedAuthResults(
				from([HOP, gmail("pass", "friend.example", "mx.google.com", other), ...friend]),
				{ ownerImport: true },
			),
		).toBeNull();
	});

	it("keeps Cloudflare's field authoritative for routed mail only", () => {
		const parsed = from([
			"Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=friend.example",
			...friend,
		]);
		expect(acceptedAuthResults(parsed)?.authserv).toBe("mx.cloudflare.net");
		expect(authenticatedFrom(parsed)).toEqual({ address: "alice@friend.example" });
		// An owner import with no Gmail field on top has no accepted result.
		expect(acceptedAuthResults(parsed, { ownerImport: true })).toBeNull();
	});
});

async function jmap(object: string, methodCalls: unknown[], actor: Actor): Promise<Responses> {
	const r = await namedStub(env, object).jmap(
		{ using: [CAP_CORE, CAP_MAIL, CAP_TRIAGE], methodCalls },
		actor,
	);
	if (r.status !== 200) throw new Error(`jmap ${r.status}: ${r.body}`);
	return (JSON.parse(r.body) as { methodResponses: Responses }).methodResponses;
}

async function mailboxes(object: string): Promise<Record<string, string>> {
	const res = await jmap(object, [["Mailbox/get", { accountId: "alex" }, "m"]], { kind: "owner" });
	const list = (res[0]?.[1].list as { id: string; role: string | null }[]) ?? [];
	const out: Record<string, string> = {};
	for (const m of list) if (m.role) out[m.role] = m.id;
	return out;
}

/** Boots the object (bootstrap runs its one-time backfills) before a test writes raw rows. */
async function boot(object: string): Promise<void> {
	await jmap(object, [["Mailbox/get", { accountId: "alex" }, "m"]], { kind: "owner" });
}

async function importInto(
	object: string,
	bytes: Uint8Array,
	opts: { mailboxIds: Record<string, boolean>; receivedAt?: string; actor?: Actor },
): Promise<string> {
	const stub = namedStub(env, object);
	const blobId = await writeBlob(env.BLOBS, bytes);
	await stub.registerUpload(blobId, "message/rfc822", bytes.length);
	const res = await jmap(
		object,
		[
			[
				"Email/import",
				{
					accountId: "alex",
					emails: {
						e1: {
							blobId,
							mailboxIds: opts.mailboxIds,
							...(opts.receivedAt ? { receivedAt: opts.receivedAt } : {}),
						},
					},
				},
				"i",
			],
		],
		opts.actor ?? { kind: "owner" },
	);
	const id = (res[0]?.[1].created as Record<string, { id: string }> | undefined)?.e1?.id;
	if (!id) throw new Error(`import failed: ${JSON.stringify(res[0]?.[1])}`);
	return id;
}

describe("Email/import and the known-contact rule", () => {
	const message = (id: string) =>
		mime([
			gmail("pass", "friend.example"),
			"From: Alice <alice@friend.example>",
			"To: alex@household.test",
			"Subject: Dinner on Friday?",
			`Message-ID: <${id}@friend.example>`,
			"Date: Mon, 07 Dec 2026 10:00:00 +0000",
		]);

	it("triages an owner import as a known contact and reports Gmail as the authResult source", async () => {
		const object = "import-auth-owner";
		const boxes = await mailboxes(object);
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			store.tx(() =>
				store.run(
					"INSERT INTO correspondent (address, first_at, last_at) VALUES ('alice@friend.example', 1, 1)",
				),
			);
		});
		const id = await importInto(object, message("owner-1"), {
			mailboxIds: { [boxes.inbox as string]: true },
		});
		const row = await runInDurableObject(namedStub(env, object), async (_i, state) =>
			new Store(state.storage, "alex").one<{ reason: string; imported_by: string }>(
				`SELECT t.reason, e.imported_by FROM email e JOIN triage t ON t.email_id = e.id WHERE e.id = ?`,
				id,
			),
		);
		expect(row).toEqual({ reason: "known contact", imported_by: "owner" });
		const got = await jmap(
			object,
			[["Email/get", { accountId: "alex", ids: [id], properties: ["authResult"] }, "g"]],
			{ kind: "owner" },
		);
		expect(
			(got[0]?.[1].list as Record<string, unknown>[] | undefined)?.[0]?.authResult,
		).toMatchObject({
			dmarc: "pass",
			headerFrom: "friend.example",
			authserv: "mx.google.com (import)",
		});
	});

	it("gives an agent import no such trust", async () => {
		const object = "import-auth-agent";
		const boxes = await mailboxes(object);
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			store.tx(() =>
				store.run(
					"INSERT INTO correspondent (address, first_at, last_at) VALUES ('alice@friend.example', 1, 1)",
				),
			);
		});
		const id = await importInto(object, message("agent-1"), {
			mailboxIds: { [boxes.inbox as string]: true },
			actor: AGENT,
		});
		const got = await jmap(
			object,
			[["Email/get", { accountId: "alex", ids: [id], properties: ["authResult"] }, "g"]],
			{ kind: "owner" },
		);
		expect((got[0]?.[1].list as Record<string, unknown>[] | undefined)?.[0]?.authResult).toBeNull();
		const row = await runInDurableObject(namedStub(env, object), async (_i, state) =>
			new Store(state.storage, "alex").one<{ imported_by: string }>(
				"SELECT imported_by FROM email WHERE id = ?",
				id,
			),
		);
		expect(row?.imported_by).toBe("agent:claude");
	});
});

describe("Correspondents from imported Sent mail", () => {
	it("records To/Cc/Bcc for owner Sent imports with owner From, and ignores other mailboxes, non-owner From, device and agent imports", async () => {
		const object = "import-sent-correspondents";
		const boxes = await mailboxes(object);
		const sentAt = "2026-11-20T12:00:00Z";
		const sentAtMs = Date.parse(sentAt);

		// Owner imports Sent email from own address with To, Cc, and Bcc.
		await importInto(
			object,
			mime([
				"From: Alex <alex@household.test>",
				"To: Alice <Alice@Friend.Example>, Alex <alex@second.test>",
				"Cc: Bob <bob@partner.example>",
				"Bcc: Secret <secret@advisor.example>",
				"Subject: Catch up",
				"Message-ID: <sent-corr-1@household.test>",
			]),
			{ mailboxIds: { [boxes.sent as string]: true }, receivedAt: sentAt },
		);

		// Owner imports into Archive (not Sent) -> must NOT add correspondents.
		await importInto(
			object,
			mime([
				"From: Alex <alex@household.test>",
				"To: NotSent <notsent@other.example>",
				"Subject: Archived",
				"Message-ID: <sent-corr-2@household.test>",
			]),
			{ mailboxIds: { [boxes.archive as string]: true }, receivedAt: sentAt },
		);

		// Owner imports into Sent with non-owner From -> must NOT add correspondents.
		await importInto(
			object,
			mime([
				"From: Spoof <spoof@evil.example>",
				"To: Victim <victim@other.example>",
				"Subject: Spoofed",
				"Message-ID: <sent-corr-3@evil.example>",
			]),
			{ mailboxIds: { [boxes.sent as string]: true }, receivedAt: sentAt },
		);

		// Agent actor imports into Sent with owner From -> must NOT add correspondents.
		await importInto(
			object,
			mime([
				"From: Alex <alex@household.test>",
				"To: NopeAgent <nopeagent@other.example>",
				"Subject: Agent import",
				"Message-ID: <sent-corr-4@household.test>",
			]),
			{ mailboxIds: { [boxes.sent as string]: true }, receivedAt: sentAt, actor: AGENT },
		);

		// Device actor imports into Sent with owner From -> must NOT add correspondents.
		await importInto(
			object,
			mime([
				"From: Alex <alex@household.test>",
				"To: NopeDevice <nopedevice@other.example>",
				"Subject: Device import",
				"Message-ID: <sent-corr-5@household.test>",
			]),
			{ mailboxIds: { [boxes.sent as string]: true }, receivedAt: sentAt, actor: DEVICE },
		);

		const rows = await runInDurableObject(namedStub(env, object), async (_inst, state) => {
			const store = new Store(state.storage, "alex");
			return {
				correspondents: store.all<{ address: string; first_at: number; last_at: number }>(
					"SELECT address, first_at, last_at FROM correspondent ORDER BY address",
				),
				bccIsContact: isContact(store, "secret@advisor.example"),
			};
		});

		expect(rows.correspondents).toEqual([
			{ address: "alice@friend.example", first_at: sentAtMs, last_at: sentAtMs },
			{ address: "bob@partner.example", first_at: sentAtMs, last_at: sentAtMs },
			{ address: "secret@advisor.example", first_at: sentAtMs, last_at: sentAtMs },
		]);
		expect(rows.bccIsContact).toBe(true);
	});

	it("counts Sent mail from an identity address as the owner's", async () => {
		const object = "import-sent-identity";
		const boxes = await mailboxes(object);
		await runInDurableObject(namedStub(env, object), async (_inst, state) => {
			new Store(state.storage, "alex").run(
				"INSERT INTO identity (id, email) VALUES (?, ?)",
				"id-gmail",
				"Alex.Owner@gmail.example",
			);
		});
		await importInto(
			object,
			mime([
				"From: Alex <alex.owner@gmail.example>",
				"To: Carol <carol@friend.example>",
				"Subject: From the old address",
				"Message-ID: <sent-identity-1@gmail.example>",
				"Date: Fri, 20 Nov 2026 12:00:00 +0000",
			]),
			{ mailboxIds: { [boxes.sent as string]: true }, receivedAt: "2026-11-20T12:00:00Z" },
		);
		const contact = await runInDurableObject(namedStub(env, object), async (_inst, state) =>
			isContact(new Store(state.storage, "alex"), "carol@friend.example"),
		);
		expect(contact).toBe(true);
	});
});

describe("imported_by backfill and correspondent rebuild", () => {
	it("fills imported_by from the change log and bumps owner imports whose authResult appears", async () => {
		const object = "imported-by-backfill";
		await boot(object);
		const res = await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const base = new Store(state.storage, "alex");
			const inbox = base.one<{ id: string }>("SELECT id FROM mailbox WHERE role = 'inbox'")
				?.id as string;
			const make = (store: Store, n: number, extra: string[], keywords: string[] = []) =>
				store.tx(() =>
					insertEmail(store, {
						blobId: `b-bf-${n}`,
						receiptId: null,
						parsed: parseEmail(
							mime([
								...extra,
								"From: Alice <alice@friend.example>",
								"To: alex@household.test",
								`Subject: Backfill ${n}`,
							]),
						),
						receivedAt: Date.now() - DAY,
						mailboxIds: [inbox],
						keywords,
					}),
				);
			const ownerGmail = make(base.as("owner"), 1, [gmail("pass", "friend.example")]);
			const ownerPlain = make(base.as("owner"), 2, []);
			const agent = make(base.as("agent:c1"), 3, [gmail("pass", "friend.example")]);
			const server = make(base, 4, [gmail("pass", "friend.example")]);
			const draft = make(base.as("owner"), 5, [], ["$draft"]);
			const seq = base.lastSeq();
			base.tx(() => backfillImportedBy(base));
			const by = (id: string) =>
				base.one<{ b: string | null }>("SELECT imported_by AS b FROM email WHERE id = ?", id)?.b;
			return {
				by: [ownerGmail, ownerPlain, agent, server, draft].map(by),
				bumped: base
					.all<{ id: string }>(
						"SELECT id FROM changes WHERE type = 'Email' AND op = 'u' AND seq > ?",
						seq,
					)
					.map((r) => r.id),
				ownerGmail,
			};
		});
		expect(res.by).toEqual(["owner", "owner", "agent:c1", null, null]);
		expect(res.bumped).toEqual([res.ownerGmail]);
	});

	it("keeps only correspondents a submission or a non-agent Sent message from the owner justifies", async () => {
		const object = "correspondent-rebuild";
		await boot(object);
		const rows = await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const sent = store.one<{ id: string }>("SELECT id FROM mailbox WHERE role = 'sent'")
				?.id as string;
			const sentMail = (n: number, fromAddr: string, to: string, at: number, by: string | null) =>
				insertEmail(store, {
					blobId: `b-cr-${n}`,
					receiptId: null,
					parsed: parseEmail(mime([`From: <${fromAddr}>`, `To: <${to}>`, `Subject: Sent ${n}`])),
					receivedAt: at,
					mailboxIds: [sent],
					keywords: ["$seen"],
					importedBy: by,
				});
			store.tx(() => {
				store.run(
					`INSERT INTO outbox (id, email_id, identity_id, blob_id, envelope, thread_id, send_at, state, created_at, released_at)
					 VALUES ('s1', 'e-x', 'i1', 'b-x', '{}', 't-x', 0, 'accepted', 0, 1000)`,
				);
				store.run(
					"INSERT INTO recipient_status (submission_id, rcpt, state, updated_at) VALUES ('s1', 'Sub@Dest.example', 'delivered', 1500)",
				);
				sentMail(1, "alex@household.test", "real@x.example", 2000, "owner");
				sentMail(2, "alex@household.test", "agentonly@x.example", 2000, "agent:c1");
				sentMail(3, "someone@else.example", "spoof@x.example", 2000, "owner");
				sentMail(4, "alex@second.test", "copy@x.example", 3000, null);
				sentMail(5, "alex@household.test", "real@x.example", 4000, "owner");
				for (const [a, f, l] of [
					["stale@x.example", 1, 1],
					["agentonly@x.example", 2000, 2000],
					["spoof@x.example", 2000, 2000],
					["real@x.example", 500, 9999],
					["sub@dest.example", 1000, 1000],
				] as const)
					store.run(
						"INSERT INTO correspondent (address, first_at, last_at) VALUES (?, ?, ?)",
						a,
						f,
						l,
					);
				rebuildCorrespondents(store, OWN);
			});
			return store.all<{ address: string; first_at: number; last_at: number }>(
				"SELECT address, first_at, last_at FROM correspondent ORDER BY address",
			);
		});
		expect(rows).toEqual([
			{ address: "copy@x.example", first_at: 3000, last_at: 3000 },
			{ address: "real@x.example", first_at: 2000, last_at: 4000 },
			{ address: "sub@dest.example", first_at: 1000, last_at: 1000 },
		]);
	});
});
