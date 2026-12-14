// SPDX-License-Identifier: AGPL-3.0-only
// Contextual login code & magic-link scoring, 3-tier outcomes, DMARC/privacy guards,
// mute bypass, 1h / on-use expiry, and structured messageType metadata.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { insertEmail, mailboxByRole } from "../src/jmap/mail";
import { CAP_CORE, CAP_MAIL, CAP_TRIAGE } from "../src/jmap/protocol";
import { parseEmail } from "../src/mailcore";
import { alertReason } from "../src/push/policy";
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

describe("Contextual login code scoring", () => {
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
		// Misaligned domain -> capped at Probable
		expect(detectLogin(parsed, { authFrom: "auth@evil.example" }).tier).toBe("probable");
	});
});

describe("Contextual sign-in link scoring", () => {
	it("detects magic links without a login word in the subject, caps subscribe at Probable, and blocks phish domains from Sure", () => {
		const html = `<html><body><p>Click below to continue.</p><a href="https://app.linear.example/auth/callback?token=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789">Sign in to Linear</a><p>This link expires in 15 minutes.</p></body></html>`;
		const bytes = mimeBytes(
			["From: <login@linear.example>", "Subject: Your link to Linear"],
			html,
			"text/html; charset=utf-8",
		);
		const det = detectLogin(parseEmail(bytes), { authFrom: "login@linear.example", raw: bytes });
		expect(det.tier).toBe("sure");
		expect(det.links[0]?.kind).toBe("signIn");

		// Confirm subscription is always chip-only (Probable, never Sure).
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
		expect(subDet.tier).toBe("probable");
		expect(subDet.links[0]?.kind).toBe("subscribe");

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
		expect(phishDet.tier).not.toBe("sure");

		// Known IdP (auth0.com) IS allowed for Sure.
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
		expect(idpDet.tier).toBe("sure");
	});
});

describe("Login expiry, feedback signals, and Workers AI privacy veto", () => {
	it("clears Important + marks read on code-used / expiry without newsletter routing, and vetoes Probable logins from Workers AI", async () => {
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

			// 2. Probable subscribe link -> stays sorted normally, carries probable fact, vetoed from Workers AI.
			const probHtml = `<html><body><a href="https://news.example.com/confirm?token=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789">Confirm your subscription</a></body></html>`;
			const probBytes = mimeBytes(
				[
					"Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=news.example.com",
					"From: <hello@news.example.com>",
					"To: <alex@household.test>",
					"Subject: Confirm your subscription",
				],
				probHtml,
				"text/html; charset=utf-8",
			);
			const probParsed = parseEmail(probBytes);
			let probId = "";
			store.tx(() => {
				const t = runTriage(
					store,
					probParsed,
					OWN,
					[],
					[],
					"household.test",
					undefined,
					undefined,
					probBytes,
				);
				probId = insertEmail(store, {
					blobId: "b-prob-1",
					receiptId: "r-prob-1",
					parsed: probParsed,
					receivedAt: Date.now(),
					mailboxIds: [inbox],
					keywords: [],
				});
				const th = store.one<{ t: string }>("SELECT thread_id AS t FROM email WHERE id = ?", probId)
					?.t as string;
				recordTriage(store, probId, th, t, true, OWN);
			});

			const probEligible = isEmbeddingEligible(store, probId);
			const probFacts = keyFacts(
				probParsed,
				"hello@news.example.com",
				detectLogin(probParsed, { authFrom: "hello@news.example.com", raw: probBytes }),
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
			expect(store.tx(() => expireLoginEmail(store, probId, true))).toBe(false);
			expect(
				store.one("SELECT keyword FROM email_keyword WHERE email_id=? AND keyword='$seen'", probId),
			).toBeUndefined();

			// Explicit use of a Probable chip still marks it read.
			expect(store.tx(() => expireLoginEmail(store, probId, true, "used"))).toBe(true);
			expect(
				store.one("SELECT keyword FROM email_keyword WHERE email_id=? AND keyword='$seen'", probId),
			).toBeDefined();

			// Alert reason verifies Sure code bypasses mute.
			const reason = alertReason(store, subParsed, { loginCode: true });

			return { sureId, probEligible, probFacts, afterExpire, kws, inInbox, reason };
		});

		expect(result.probEligible.eligible).toBe(false);
		expect(
			result.probFacts.some((f) => f.kind === "loginLink" && f.confidence === "probable"),
		).toBe(true);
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
					"EXPLAIN QUERY PLAN " + LOGIN_PRIOR_SQL,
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
