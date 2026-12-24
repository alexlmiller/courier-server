// SPDX-License-Identifier: AGPL-3.0-only
// Login code and magic-link detection, authentication and privacy guards,
// mute bypass, 1h / on-use expiry, and structured messageType metadata.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { isProtectedFromAutoRouting } from "../src/account/routing";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { insertEmail, mailboxByRole } from "../src/jmap/mail";
import { CAP_CORE, CAP_MAIL, CAP_TRIAGE } from "../src/jmap/protocol";
import { parseEmail } from "../src/mailcore";
import { alertReason, isCode } from "../src/push/policy";
import {
	detectLogin,
	expireLoginEmail,
	IMPORTANT,
	loginSenderPrior,
	recordTriage,
	runTriage,
	upsertTriage,
} from "../src/triage";
import { classify, keyFacts } from "../src/triage/rules";
import { isEmbeddingEligible } from "../src/triage/semantic";
import { LOGIN_PRIOR_SQL } from "../src/triage/signals";

const enc = new TextEncoder();
const OWN = ["alex@household.test", "alex@second.test"];

function mimeBytes(headers: string[], body: string, contentType = "text/plain; charset=utf-8") {
	return enc.encode(`${[...headers, `Content-Type: ${contentType}`, "", body].join("\r\n")}\r\n`);
}

describe("Login code detection", () => {
	it("keeps calendar invites and dial-in credentials out of login actions and alerts", async () => {
		const from = "host@meetings.example";
		const headers = [
			"Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=meetings.example",
			`From: <${from}>`,
			"To: <alex@household.test>",
		];
		const planning = [...headers, "Subject: Planning"];
		const calendar = (type: string) =>
			mimeBytes(
				planning,
				[
					"--parts",
					"Content-Type: text/plain",
					"",
					"Your login code is 482913.",
					"--parts",
					`Content-Type: ${type}`,
					"",
					"BEGIN:VCALENDAR",
					"METHOD:REQUEST",
					"BEGIN:VEVENT",
					"SUMMARY:Planning",
					"END:VEVENT",
					"END:VCALENDAR",
					"--parts--",
				].join("\r\n"),
				'multipart/mixed; boundary="parts"',
			);
		const invitations = [
			calendar("text/calendar; method=REQUEST"),
			calendar("application/ics"),
			calendar("application/octet-stream; name=invite.ics"),
			mimeBytes([...headers, "Subject: Updated invitation: Planning"], "Passcode: 482913"),
			mimeBytes(
				[...headers, "Subject: Invitation: Planning"],
				'<a href="https://meetings.example/auth/callback?token=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789">Sign in to join</a>',
				"text/html",
			),
			mimeBytes(planning, "Join by phone: +1 555-0100. Access code: 482913#"),
			mimeBytes(planning, "Join Zoom Meeting\r\nMeeting ID: 123 456 789\r\nPasscode: 482913"),
			mimeBytes(planning, "Join with Google Meet\r\nPhone login code: 482913"),
			mimeBytes(planning, "Phone login code: 482913"),
			mimeBytes(planning, "https://meet.google.com/abc-defg-hij\r\nPasscode: 482913"),
			mimeBytes(planning, "Dial-in code: 482913. Enter this code to join."),
			mimeBytes(
				planning,
				"<p>Microsoft Teams meeting</p><p>Meeting ID: 123456</p><p>Passcode: 482913</p>",
				"text/html",
			),
		] as const;
		// The independent privacy screen must still suppress sensitive text.
		expect(isCode(parseEmail(invitations[0]))).toBe(true);
		await runInDurableObject(namedStub(env, "login-invites"), (_instance, state) => {
			const store = new Store(state.storage, "alex");
			for (const raw of invitations) {
				const parsed = parseEmail(raw);
				const label = `${parsed.parts.at(-1)?.type} ${parsed.preview}`;
				expect(detectLogin(parsed, { authFrom: from, raw, senderPrior: 3 }), label).toEqual({
					code: null,
					links: [],
					tier: "none",
					primaryKind: null,
					sensitive: true,
				});
				const t = runTriage(store, parsed, OWN, [], [], "", undefined, undefined, raw);
				expect(t.category, label).not.toBe("code");
				expect(
					t.facts.some((f) => f.kind === "code" || f.kind === "loginLink"),
					label,
				).toBe(false);
				expect(alertReason(store, parsed), label).toBeNull();
				expect(isProtectedFromAutoRouting(parsed, t), label).toBe(true);
			}
		});
	});

	it("keeps sign-in codes from meeting providers even with quoted dial-in details", () => {
		const raw = mimeBytes(
			["From: <auth@zoom.example>", "Subject: Your Zoom verification code"],
			"Use this code to sign in to join the meeting: 482913. Do not share it with anyone, even if they call in.\r\n> Join Zoom Meeting\r\n> Passcode: 828282",
		);
		expect(detectLogin(parseEmail(raw), { authFrom: "auth@zoom.example", raw }).code).toMatchObject(
			{
				code: "482913",
				tier: "sure",
			},
		);
	});

	it("shares a labeled portal code across the inbox card and push when instructions follow it", async () => {
		const from = "auth@portal.example";
		const headers = [
			"Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=portal.example",
			`From: <${from}>`,
			"Subject: Example Portal - never give anyone this code",
		];
		const raw = mimeBytes(
			headers,
			"To authenticate with our portal. Code: 482913.\r\nUse this code once. Never share this number.",
		);
		const parsed = parseEmail(raw);
		await runInDurableObject(namedStub(env, "portal-login"), (_instance, state) => {
			const store = new Store(state.storage, "alex");
			const triage = runTriage(store, parsed, OWN, [], [], "", undefined, undefined, raw);
			expect(triage.category).toBe("code");
			expect(triage.facts).toContainEqual({ kind: "code", value: "482913" });
			expect(alertReason(store, parsed)).toBe("code");
		});
		expect(detectLogin(parsed, { authFrom: null, raw }).code?.tier).toBe("probable");
	});

	it.each([
		["Account access", "Use code 482913 to sign in."],
		["Your verification code", "Your verification code is 482913 to complete checkout."],
		["Account access", "Enter code 482913 to log in."],
		["Account access", "Use code 482913\r\nto sign in."],
		["Use code 482913 to sign in", "Expires in five minutes."],
		["Account access", "Reference 295761, use code 482913 to sign in."],
		["Your verification code", "Enter the following code: 482913."],
	])("binds login instructions to their token in %s / %s", (subject, body) => {
		const from = "auth@portal.example";
		const raw = mimeBytes([`From: <${from}>`, `Subject: ${subject}`], body);
		const parsed = parseEmail(raw);
		const login = detectLogin(parsed, { authFrom: from, raw });
		expect(login.code).toMatchObject({ tier: "sure", code: "482913" });
		expect(keyFacts(parsed, from, login)).toContainEqual({ kind: "code", value: "482913" });

		const unverified = detectLogin(parsed, { authFrom: null, raw });
		expect(unverified.tier).toBe("probable");
		expect(keyFacts(parsed, null, unverified)).toEqual([]);
	});

	it.each([
		["Portal", "Code: 482913. Never share this number."],
		["Portal", "Code: 482913. Use this code to redeem."],
		["Portal", "Code: 482913. Use this code at checkout. Never share it."],
		["Gift card", "Code: 482913. Use this code to redeem. Never share it."],
		["Coupon code", "Use code 482913 to sign in."],
		["Your coupon", "Enter code 482913 to log in."],
		["Account access", "Enter code 482913 to log in at checkout."],
		["Your verification code", "Enter the following code: 482913 at checkout."],
		["Your verification code", "Enter code 482913 to redeem your coupon."],
		["You just logged in", "Use code 482913 to sign in."],
		["Meeting PIN", "Enter code 482913 to log in."],
		["Your verification code", "Enter the following code: see instructions. Reference 482913."],
	])("keeps non-login numbers out of login actions in %s / %s", (subject, body) => {
		const from = "auth@portal.example";
		const raw = mimeBytes([`From: <${from}>`, `Subject: ${subject}`], body);
		expect(detectLogin(parseEmail(raw), { authFrom: from, raw, senderPrior: 3 }).code).toBeNull();
	});

	it("rejects promo codes and subscriber counts (zero false positives)", () => {
		const cases: [string, string, string][] = [
			["deals@brand.example", "Use code SAVE20 for 20% off this weekend", "Shop now!"],
			["deals@brand.example", "Spring sale", "Enter code SPRING25 at checkout for 25% off."],
			[
				"news@substack.com",
				"How to sign in to the future",
				"We reached 25000 subscribers this month!",
			],
			["news@substack.com", "Paid subscribers: 12000", "A one-time offer inside for readers."],
			["orders@shop.example", "Order #482913 confirmed", "Your order number 482913 shipped."],
		];
		for (const [from, subject, body] of cases) {
			const bytes = mimeBytes([`From: <${from}>`, `Subject: ${subject}`], body);
			const det = detectLogin(parseEmail(bytes), { authFrom: from, raw: bytes });
			expect(det.tier, subject).toBe("none");
			expect(det.code, subject).toBeNull();
		}
	});

	it("detects Substack 2FA code even with List-Unsubscribe bulk headers", () => {
		const bytes = mimeBytes(
			[
				"From: <no-reply@substack.com>",
				"Subject: Your Substack verification code",
				"List-Unsubscribe: <mailto:unsub@substack.com>",
				"Precedence: bulk",
			],
			"Your code is 482913. This code expires in 10 minutes.",
		);
		const det = detectLogin(parseEmail(bytes), {
			authFrom: "no-reply@substack.com",
			raw: bytes,
		});
		expect(det.tier).toBe("sure");
		expect(det.code?.code).toBe("482913");
	});

	it("detects GitHub device verification codes (no dev-sender exclusion) and keeps structured GitHub metadata", () => {
		const codeBytes = mimeBytes(
			["From: <noreply@github.com>", "Subject: [GitHub] Please verify your device"],
			"Enter this verification code:\n\n849201\n\nIf you didn't request this, ignore it.",
		);
		const parsedCode = parseEmail(codeBytes);
		const det = detectLogin(parsedCode, { authFrom: "noreply@github.com", raw: codeBytes });
		expect(det.tier).toBe("sure");
		expect(det.code?.code).toBe("849201");
		expect(
			classify({
				parsed: parsedCode,
				authFrom: "noreply@github.com",
				contact: false,
				override: null,
				login: det,
			}),
		).toMatchObject({ category: "code", importance: "high", reason: "sign-in code" });

		// Ordinary GitHub PR mention still gets structured messageType / subjectKey / state.
		const prBytes = mimeBytes(
			[
				"From: <notifications@github.com>",
				"Subject: Re: [example-org/courier] Calendar refresh (PR #47)",
				"Message-ID: <example-org/courier/pull/47/c1@github.com>",
				"X-GitHub-Reason: review_requested",
			],
			"Please review this PR.",
		);
		const prVerdict = classify({
			parsed: parseEmail(prBytes),
			authFrom: "notifications@github.com",
			contact: false,
			override: null,
		});
		expect(prVerdict).toMatchObject({
			category: "dev",
			importance: "high",
			messageType: "review_requested",
			subjectKey: "example-org/courier#47",
			state: "open",
		});
	});

	it("finds codes further down the 8 KB body and ignores quoted replies", () => {
		const padding = "Welcome back to Acme Corp. Here is some account information. ".repeat(12);
		const deepBytes = mimeBytes(
			["From: <auth@acme.example>", "Subject: Account notice"],
			`${padding}\n\nYour verification code is 774219.\nThis code expires in 10 minutes.`,
		);
		const deepDet = detectLogin(parseEmail(deepBytes), {
			authFrom: "auth@acme.example",
			raw: deepBytes,
		});
		expect(deepDet.tier).toBe("sure");
		expect(deepDet.code?.code).toBe("774219");

		const quotedBytes = mimeBytes(
			["From: <friend@example.com>", "Subject: Re: Question"],
			"Thanks, that worked!\n\nOn Mon, Dec 7 wrote:\n> Your verification code is 774219.",
		);
		const quotedDet = detectLogin(parseEmail(quotedBytes), {
			authFrom: "friend@example.com",
			raw: quotedBytes,
		});
		expect(quotedDet.tier).toBe("none");
	});

	it("hard-requires DMARC pass for Sure codes including Apple domain-bound format", () => {
		const appleBytes = mimeBytes(
			["From: <auth@bank.example>", "Subject: Verification"],
			"Enter the code below.\n\n@bank.example #592841",
		);
		const parsed = parseEmail(appleBytes);
		// Authenticated & aligned -> Sure
		expect(detectLogin(parsed, { authFrom: "auth@bank.example" }).tier).toBe("sure");
		// Unauthenticated (DMARC failed / missing) -> capped at Probable, never Sure
		expect(detectLogin(parsed, { authFrom: null }).tier).toBe("probable");
		// A mismatched domain may still carry a real credential.
		expect(detectLogin(parsed, { authFrom: "auth@evil.example" })).toMatchObject({
			tier: "none",
			code: null,
			sensitive: true,
		});
	});
});

describe("Sign-in link detection", () => {
	it("accepts focused magic links and rejects subscription or unrelated targets", () => {
		const html = `<html><body><p>Click below to continue.</p><a href="https://app.linear.example/auth/callback?token=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789">Sign in to Linear</a><p>This link expires in 15 minutes.</p></body></html>`;
		const bytes = mimeBytes(
			["From: <login@linear.example>", "Subject: Your link to Linear"],
			html,
			"text/html; charset=utf-8",
		);
		const det = detectLogin(parseEmail(bytes), { authFrom: "login@linear.example", raw: bytes });
		expect(det.tier).toBe("sure");
		expect(det.links[0]?.kind).toBe("signIn");

		// A subscription request has no login action.
		const subHtml = `<html><body><a href="https://news.example.com/confirm?token=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789">Confirm your subscription</a></body></html>`;
		const subBytes = mimeBytes(
			["From: <hello@news.example.com>", "Subject: Confirm your subscription"],
			subHtml,
			"text/html; charset=utf-8",
		);
		const subDet = detectLogin(parseEmail(subBytes), {
			authFrom: "hello@news.example.com",
			raw: subBytes,
		});
		expect(subDet).toMatchObject({ tier: "none", sensitive: true, links: [] });

		// Unrelated link domain (potential phish) is never Sure.
		const phishHtml = `<html><body><a href="https://evil-phish.example/login?token=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789">Sign in to Bank</a><p>Expires in 10 minutes.</p></body></html>`;
		const phishBytes = mimeBytes(
			["From: <auth@realbank.example>", "Subject: Sign in to Bank"],
			phishHtml,
			"text/html; charset=utf-8",
		);
		const phishDet = detectLogin(parseEmail(phishBytes), {
			authFrom: "auth@realbank.example",
			raw: phishBytes,
		});
		expect(phishDet).toMatchObject({ tier: "none", sensitive: true, links: [] });

		// A matching tenant label alone does not delegate trust.
		const idpHtml = `<html><body><a href="https://acme.auth0.com/login?token=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789">Sign in to Acme</a><p>Expires in 10 minutes.</p></body></html>`;
		const idpBytes = mimeBytes(
			["From: <auth@acme.example>", "Subject: Sign in to Acme"],
			idpHtml,
			"text/html; charset=utf-8",
		);
		const idpDet = detectLogin(parseEmail(idpBytes), {
			authFrom: "auth@acme.example",
			raw: idpBytes,
		});
		expect(idpDet).toMatchObject({ tier: "none", sensitive: true, links: [] });
	});
});

describe("Login expiry, feedback signals, and Workers AI privacy veto", () => {
	it("expires login codes and protects tokenized subscriptions without creating a login action", async () => {
		const stub = namedStub(env, "login-v2-do");
		await stub.jmap(
			{
				using: [CAP_CORE, CAP_MAIL, CAP_TRIAGE],
				methodCalls: [["Mailbox/get", { accountId: "alex" }, "m"]],
			},
			{ kind: "owner" },
		);

		const result = await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const inbox = mailboxByRole(store, "inbox") as string;

			// 1. Sure Substack code -> expires cleanly on code-used without moving to Trash/newsletter.
			const subBytes = mimeBytes(
				[
					"Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=substack.com",
					"From: <no-reply@substack.com>",
					"To: <alex@household.test>",
					"Subject: Your Substack verification code",
					"List-Unsubscribe: <mailto:unsub@substack.com>",
				],
				"Your verification code is 482913. Expires in 10 minutes.",
			);
			const subParsed = parseEmail(subBytes);
			let sureId = "";
			store.tx(() => {
				const t = runTriage(
					store,
					subParsed,
					OWN,
					[],
					[],
					"household.test",
					undefined,
					undefined,
					subBytes,
				);
				sureId = insertEmail(store, {
					blobId: "b-sure-1",
					receiptId: "r-sure-1",
					parsed: subParsed,
					receivedAt: Date.now(),
					mailboxIds: [inbox],
					keywords: t.importance === "high" ? [IMPORTANT] : [],
				});
				const th = store.one<{ t: string }>("SELECT thread_id AS t FROM email WHERE id = ?", sureId)
					?.t as string;
				recordTriage(store, sureId, th, t, true, OWN);
			});

			// 2. Subscription link -> private, but no sign-in action or expiry.
			const subscriptionHtml = `<html><body><a href="https://news.example.com/confirm?token=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789">Confirm your subscription</a></body></html>`;
			const subscriptionBytes = mimeBytes(
				[
					"Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=news.example.com",
					"From: <hello@news.example.com>",
					"To: <alex@household.test>",
					"Subject: Confirm your subscription",
				],
				subscriptionHtml,
				"text/html; charset=utf-8",
			);
			const subscriptionParsed = parseEmail(subscriptionBytes);
			let subscriptionId = "";
			store.tx(() => {
				const t = runTriage(
					store,
					subscriptionParsed,
					OWN,
					[],
					[],
					"household.test",
					undefined,
					undefined,
					subscriptionBytes,
				);
				subscriptionId = insertEmail(store, {
					blobId: "b-prob-1",
					receiptId: "r-prob-1",
					parsed: subscriptionParsed,
					receivedAt: Date.now(),
					mailboxIds: [inbox],
					keywords: [],
				});
				const th = store.one<{ t: string }>(
					"SELECT thread_id AS t FROM email WHERE id = ?",
					subscriptionId,
				)?.t as string;
				recordTriage(store, subscriptionId, th, t, true, OWN);
			});

			const subscriptionEligible = isEmbeddingEligible(store, subscriptionId);
			const subscriptionFacts = keyFacts(
				subscriptionParsed,
				"hello@news.example.com",
				detectLogin(subscriptionParsed, {
					authFrom: "hello@news.example.com",
					raw: subscriptionBytes,
				}),
			);

			// Expire the Sure login email.
			store.tx(() => expireLoginEmail(store, sureId, true));
			store.tx(() =>
				upsertTriage(
					store,
					sureId,
					runTriage(store, subParsed, OWN, [], [], "", sureId, undefined, subBytes),
				),
			);
			const afterExpire = store.one<{ importance: string; category: string }>(
				"SELECT importance, category FROM triage WHERE email_id = ?",
				sureId,
			);
			const kws = store
				.all<{ keyword: string }>("SELECT keyword FROM email_keyword WHERE email_id = ?", sureId)
				.map((r) => r.keyword);
			const inInbox = !!store.one(
				"SELECT 1 AS x FROM email_mailbox WHERE email_id = ? AND mailbox_id = ?",
				sureId,
				inbox,
			);

			// A stale expiry from an earlier classification must never mark ordinary mail read.
			expect(store.tx(() => expireLoginEmail(store, subscriptionId, true))).toBe(false);
			expect(
				store.one(
					"SELECT keyword FROM email_keyword WHERE email_id=? AND keyword='$seen'",
					subscriptionId,
				),
			).toBeUndefined();

			// A stale client action also cannot mark the subscription read.
			expect(store.tx(() => expireLoginEmail(store, subscriptionId, true, "used"))).toBe(false);
			expect(
				store.one(
					"SELECT keyword FROM email_keyword WHERE email_id=? AND keyword='$seen'",
					subscriptionId,
				),
			).toBeUndefined();

			// Alert reason verifies Sure code bypasses mute.
			const reason = alertReason(store, subParsed, { loginCode: true });

			return { sureId, subscriptionEligible, subscriptionFacts, afterExpire, kws, inInbox, reason };
		});

		expect(result.subscriptionEligible.eligible).toBe(false);
		expect(result.subscriptionFacts.some((f) => f.kind === "loginLink")).toBe(false);
		expect(result.afterExpire).toEqual({ importance: "normal", category: "code" });
		expect(result.kws).toEqual(["$seen"]);
		expect(result.inInbox).toBe(true);
		expect(result.reason).toBe("code");

		// Test JMAP TriageCorrection/set with kind: "code-used" updates loginSenderPrior.
		const res = await stub.jmap(
			{
				using: [CAP_CORE, CAP_MAIL, CAP_TRIAGE],
				methodCalls: [
					[
						"TriageCorrection/set",
						{
							accountId: "alex",
							create: { c1: { emailId: result.sureId, kind: "code-used" } },
						},
						"c",
					],
				],
			},
			{ kind: "owner" },
		);
		expect(res.status).toBe(200);
		const prior = await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const plan = store
				.all<{ detail: string }>(
					`EXPLAIN QUERY PLAN ${LOGIN_PRIOR_SQL}`,
					'from_addr : "no-reply@substack.com"',
					"no-reply@substack.com",
				)
				.map((row) => row.detail)
				.join("\n");
			expect(plan).toMatch(/SEARCH ts USING INDEX triage_signal_email/);
			expect(plan).toContain("email_fts");
			expect(loginSenderPrior(store, "reply@substack.com")).toBe(0);
			return loginSenderPrior(store, "no-reply@substack.com");
		});
		expect(prior).toBe(1);
	});
});
