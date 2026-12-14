// SPDX-License-Identifier: AGPL-3.0-only
// Tests for the actionability upgrade filter (RULES_VERSION = 4) and inbound/webhook bounce handling.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { failedRecipients, parseInbound } from "../src/account/bounces";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { acceptMessage } from "../src/ingest/accept";
import { CAP_CORE, CAP_MAIL, CAP_SUBMISSION, CAP_TRIAGE } from "../src/jmap/protocol";
import { parseEmail } from "../src/mailcore";
import { classify, RULES_VERSION } from "../src/triage/rules";

const enc = (s: string) => new TextEncoder().encode(s);
const USING = [CAP_CORE, CAP_MAIL, CAP_SUBMISSION, CAP_TRIAGE];

function pass(domain: string): string {
	return `Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=${domain}; spf=pass`;
}

function mime(headers: string[], body: string): Uint8Array {
	return enc(
		`${headers.join("\r\n")}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n`,
	);
}

async function jmap(
	object: string,
	calls: [string, Record<string, unknown>, string][],
): Promise<Map<string, Record<string, unknown>>> {
	const res = await namedStub(env, object).jmap(
		{ using: USING, methodCalls: calls },
		{ kind: "owner" },
	);
	if (res.status !== 200) throw new Error(`jmap ${res.status}: ${res.body}`);
	const body = JSON.parse(res.body) as {
		methodResponses: [string, Record<string, unknown>, string][];
	};
	return new Map(body.methodResponses.map(([name, args, id]) => [id, { _name: name, ...args }]));
}

describe("actionability upgrade filter (RULES_VERSION 4)", () => {
	it("upgrades Spotify payment-failed mail to high importance even with List-Unsubscribe", () => {
		expect(RULES_VERSION).toBeGreaterThanOrEqual(4);
		const parsed = parseEmail(
			mime(
				[
					pass("spotify.com"),
					"From: Spotify <no-reply@spotify.com>",
					"To: alex@household.test",
					"Subject: There's a problem with your payment",
					"List-Unsubscribe: <https://spotify.com/unsub>",
					"Message-ID: <sp-pay-1@spotify.com>",
					"Date: Mon, 07 Dec 2026 10:00:00 +0000",
				],
				"We couldn't charge your credit card for Spotify Premium. Please update your payment method so your account isn't paused.",
			),
		);
		const v = classify({
			parsed,
			authFrom: "no-reply@spotify.com",
			contact: false,
			override: null,
		});
		expect(v).toMatchObject({
			importance: "high",
			category: "transactional",
			reason: "action required: payment failed",
		});
	});

	it("upgrades security notices, flight/delivery disruptions, and urgent actions", () => {
		const cases: [string, string, string, string][] = [
			[
				"security@bank.example",
				"Fraud alert on your card",
				"We noticed an unrecognized transaction on your card ending in 1234.",
				"action required: security notice",
			],
			[
				"updates@airline.example",
				"Flight delayed: UA 412",
				"Your flight has been delayed by 2 hours with a gate change to B14.",
				"action required: travel or delivery disruption",
			],
			[
				"notify@registrar.example",
				"Domain expiring soon",
				"Your domain household.test failed to renew automatically.",
				"action required: urgent notice",
			],
		];
		for (const [from, subject, body, wantReason] of cases) {
			const dom = from.split("@")[1] as string;
			const parsed = parseEmail(
				mime(
					[
						pass(dom),
						`From: Service <${from}>`,
						"To: alex@household.test",
						`Subject: ${subject}`,
						`Message-ID: <act-${dom}@test>`,
						"Date: Mon, 07 Dec 2026 10:00:00 +0000",
					],
					body,
				),
			);
			const v = classify({ parsed, authFrom: from, contact: false, override: null });
			expect(v.importance).toBe("high");
			expect(v.category).toBe("transactional");
			expect(v.reason).toBe(wantReason);
		}
	});

	it("never upgrades unauthenticated spoofs, promo bait, mailing lists, or quiet senders", () => {
		// Unauthenticated spoof
		const spoof = parseEmail(
			mime(
				[
					"From: Spotify <no-reply@spotify.com>",
					"To: alex@household.test",
					"Subject: Payment failed - update your payment method",
					"Message-ID: <spoof-1@test>",
				],
				"Your credit card declined.",
			),
		);
		expect(
			classify({ parsed: spoof, authFrom: null, contact: false, override: null }).importance,
		).not.toBe("high");

		// Promo bait
		const promo = parseEmail(
			mime(
				[
					pass("spotify.com"),
					"From: Spotify <offers@spotify.com>",
					"To: alex@household.test",
					"Subject: Last day! 50% off Premium — update your billing plan",
					"List-Unsubscribe: <https://spotify.com/unsub>",
					"Message-ID: <promo-1@test>",
				],
				"Update your payment method today for 50% off.",
			),
		);
		expect(
			classify({ parsed: promo, authFrom: "offers@spotify.com", contact: false, override: null })
				.importance,
		).toBe("low");

		// Mailing list discussing outages/payments
		const list = parseEmail(
			mime(
				[
					pass("substack.com"),
					"From: Digest <news@substack.com>",
					"To: alex@household.test",
					"Subject: Why credit card declined rates are rising",
					"List-Id: <fintech.substack.com>",
					"Message-ID: <list-1@test>",
				],
				"When a payment failed at checkout...",
			),
		);
		expect(
			classify({ parsed: list, authFrom: "news@substack.com", contact: false, override: null })
				.importance,
		).toBe("low");

		// Quiet override wins
		const quiet = parseEmail(
			mime(
				[
					pass("spotify.com"),
					"From: Spotify <no-reply@spotify.com>",
					"To: alex@household.test",
					"Subject: Payment failed",
					"Message-ID: <quiet-1@test>",
				],
				"We couldn't charge your credit card.",
			),
		);
		expect(
			classify({
				parsed: quiet,
				authFrom: "no-reply@spotify.com",
				contact: false,
				override: "quiet",
			}).importance,
		).toBe("low");
	});
});

describe("bounce detection and delivery lifecycle events", () => {
	it("matches inbound DSN bounce to recent recipient_status and upgrades bounce email to Important", async () => {
		const object = "bounces-inbound-1";
		const stub = namedStub(env, object);
		const now = Date.now();
		await runInDurableObject(stub, async (_inst, state) => {
			const store = new Store(state.storage, "alex");
			store.tx(() => {
				store.run(
					`INSERT INTO outbox (id, email_id, identity_id, blob_id, envelope, thread_id, send_at, state, created_at)
					 VALUES ('sub-b1', 'e-sent-1', 'id-1', 'b-1', '{}', 't-1', ?, 'accepted', ?)`,
					now,
					now,
				);
				store.run(
					`INSERT INTO recipient_status (submission_id, rcpt, state, smtp_reply, updated_at)
					 VALUES ('sub-b1', 'ghost@nowhere.example', 'accepted', NULL, ?)`,
					now,
				);
			});
		});

		const dsn = mime(
			[
				"From: Mail Delivery Subsystem <mailer-daemon@mx.example>",
				"To: alex@household.test",
				"Subject: Delivery Status Notification (Failure)",
				"Message-ID: <dsn-1@mx.example>",
				"Date: Mon, 07 Dec 2026 11:00:00 +0000",
			],
			[
				"Delivery to the following recipient failed permanently:",
				"Final-Recipient: rfc822; ghost@nowhere.example",
				"Diagnostic-Code: smtp; 550 5.1.1 User unknown",
			].join("\r\n"),
		);
		const rec = await acceptMessage({ ...env, ACCOUNT_OBJECT: object } as unknown as Env, dsn, {
			mailFrom: "",
			rcptTo: "alex@household.test",
			source: "test",
			authResults: null,
			forwardTo: null,
		});
		const out = await stub.ingest(rec.receiptId, parseEmail(dsn));
		const emailId = out.emailId as string;

		const r = await jmap(object, [
			["Email/get", { accountId: "alex", ids: [emailId], properties: ["triage", "keywords"] }, "g"],
		]);
		const email = ((r.get("g")?.list as Record<string, unknown>[] | undefined) ?? [])[0];
		expect(email?.triage).toMatchObject({ importance: "high", reason: "delivery bounce" });
		expect((email?.keywords as Record<string, boolean>)?.$important).toBe(true);

		const status = await runInDurableObject(stub, async (_inst, state) =>
			new Store(state.storage, "alex").one<{ state: string; smtp_reply: string }>(
				"SELECT state, smtp_reply FROM recipient_status WHERE submission_id = 'sub-b1'",
			),
		);
		expect(status?.state).toBe("bounced");
		expect(status?.smtp_reply).toContain("550 5.1.1");
	});

	it("records lifecycle delivery events and creates a high-importance Inbox bounce notice", async () => {
		const object = "bounces-event-1";
		const stub = namedStub(env, object);
		const now = Date.now();
		// Ensure default mailboxes exist
		await jmap(object, [["Mailbox/get", { accountId: "alex" }, "mb"]]);
		await runInDurableObject(stub, async (_inst, state) => {
			const store = new Store(state.storage, "alex");
			store.tx(() => {
				store.run(
					`INSERT INTO outbox (id, email_id, identity_id, blob_id, envelope, thread_id, send_at, state, created_at)
					 VALUES ('sub-b2', 'e-sent-2', 'id-1', 'b-2', '{}', 't-2', ?, 'accepted', ?)`,
					now,
					now,
				);
				store.run(
					`INSERT INTO recipient_status (submission_id, rcpt, state, smtp_reply, updated_at)
					 VALUES ('sub-b2', 'bad@domain.example', 'accepted', NULL, ?)`,
					now,
				);
			});
		});

		const callback = () =>
			stub.recordDeliveryEvent({
				submissionId: "sub-b2",
				recipient: "bad@domain.example",
				event: "bounced",
				detail: "550 mailbox unavailable",
			});
		const results = await Promise.all([callback(), callback()]);
		const notices = results.filter((r) => r.noticeEmailId);
		expect(notices).toHaveLength(1);
		const res = notices[0];
		if (!res) throw Error("No delivery notice");
		expect(res.updated).toBe(true);
		expect(res.noticeEmailId).toBeTruthy();

		const r = await jmap(object, [
			[
				"Email/get",
				{
					accountId: "alex",
					ids: [res.noticeEmailId as string],
					properties: ["subject", "triage", "keywords"],
				},
				"g",
			],
		]);
		const notice = ((r.get("g")?.list as Record<string, unknown>[] | undefined) ?? [])[0];
		expect(notice?.subject).toBe("Delivery bounced: bad@domain.example");
		expect(notice?.triage).toMatchObject({ importance: "high", reason: "delivery bounce" });
		expect((notice?.keywords as Record<string, boolean>)?.$important).toBe(true);
	});
});

it("only takes explicit failed recipients from a delivery report", () => {
	const raw = enc(
		[
			"From: postmaster@mx.example",
			"Subject: Delivery failed",
			'Content-Type: multipart/report; report-type=delivery-status; boundary="fail"',
			"",
			"--fail",
			"Content-Type: text/plain",
			"",
			"Cc: other@example.org",
			"Final-Recipient: rfc822; misleading@example.org",
			"Action: failed",
			"",
			"--fail",
			"Content-Type: message/delivery-status",
			"",
			"Reporting-MTA: dns; mx.example",
			"",
			"Final-Recipient: rfc822; failed@example.org",
			"Action: failed",
			"Status: 5.1.1",
			"Diagnostic-Code: smtp; 550 unknown",
			"",
			"Final-Recipient: rfc822; pending@example.org",
			"Action: delayed",
			"Status: 4.1.1",
			"",
			"--fail",
			"Content-Type: text/rfc822-headers",
			"",
			"Cc: quoted@example.org",
			"--fail--",
			"",
		].join("\r\n"),
	);
	expect([...failedRecipients(parseInbound(raw))]).toEqual([["failed@example.org", "550 unknown"]]);
	expect([
		...failedRecipients(parseInbound(mime(["Subject: Delivery failed"], "Cc: quoted@example.org"))),
	]).toEqual([]);
});
