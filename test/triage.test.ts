import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { acceptMessage } from "../src/ingest/accept";
import { writeObject } from "../src/jmap/objects";
import { parseEmail } from "../src/mailcore";
import { alertReason, extractCode, isCode } from "../src/push/policy";
import { upsertTriage } from "../src/triage";
import {
	classify,
	classifyDetailed,
	keyFacts,
	RULES_VERSION,
	type RuleInput,
	replyAsk,
} from "../src/triage/rules";
import { accessHeaders } from "./helpers";

type Responses = [string, Record<string, unknown>, string][];
const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"https://alexmiller.net/jmap/triage",
];
const OWN = ["alex@household.test", "alex@second.test"];
const PRIMARY_DOMAIN = "household.test";

function mime(headers: string[], body: string): Uint8Array {
	return new TextEncoder().encode(
		`${[...headers, "Content-Type: text/plain; charset=utf-8", "", body].join("\r\n")}\r\n`,
	);
}

function authed(from: string): string {
	return `Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=${from.split("@")[1]}`;
}

function input(
	headers: string[],
	body: string,
	o: Partial<Omit<RuleInput, "parsed">> = {},
): RuleInput {
	return {
		parsed: parseEmail(mime(headers, body)),
		authFrom: null,
		contact: false,
		override: null,
		...o,
	};
}

async function jmap(object: string, methodCalls: unknown[]): Promise<Responses> {
	const r = await namedStub(env, object).jmap({ using: USING, methodCalls }, { kind: "owner" });
	return (JSON.parse(r.body) as { methodResponses: Responses }).methodResponses;
}

async function deliver(object: string, from: string, headers: string[], body: string) {
	const bytes = mime(
		[authed(from), `From: <${from}>`, "Date: Sat, 05 Dec 2026 10:00:00 +0000", ...headers],
		body,
	);
	const rec = await acceptMessage(env, bytes, {
		mailFrom: from,
		rcptTo: "alex@household.test",
		source: "test",
		authResults: null,
		forwardTo: null,
	});
	return (await namedStub(env, object).ingest(rec.receiptId, parseEmail(bytes))).emailId as string;
}

describe("triage rules", () => {
	it("ranks GitHub notifications by reason and rolls them up per pull request", () => {
		const gh = (reason: string) =>
			classify(
				input(
					[
						"From: <notifications@github.com>",
						"Subject: Re: [o/r] Fix it (PR #12)",
						"Message-ID: <o/r/pull/12/c345@github.com>",
						`X-GitHub-Reason: ${reason}`,
						"List-Id: o/r <r.o.github.com>",
					],
					"x",
					{ authFrom: "notifications@github.com" },
				),
			);
		expect(gh("review_requested")).toEqual({
			importance: "high",
			reason: "GitHub: review requested",
			category: "dev",
			rollupKey: "github:o/r#12",
			messageType: "review_requested",
			subjectKey: "o/r#12",
			state: "open",
		});
		expect(gh("ci_activity").importance).toBe("low");
		expect(gh("author").importance).toBe("normal");
		// The header alone, without an authenticated github.com sender, decides nothing.
		const forged = classify(
			input(["From: <x@evil.example>", "Subject: s", "X-GitHub-Reason: mention"], "x"),
		);
		expect(forged.category).toBe("other");
	});

	it("pairs Grafana firing and resolved alerts", () => {
		const firing = classify(
			input(["From: <alerts@grafana.net>", "Subject: [FIRING:2] HighCPU (docker-vm)"], "x", {
				authFrom: "alerts@grafana.net",
			}),
		);
		const resolved = classify(
			input(["From: <alerts@grafana.net>", "Subject: [RESOLVED] HighCPU (docker-vm)"], "x", {
				authFrom: "alerts@grafana.net",
			}),
		);
		expect(firing).toMatchObject({
			importance: "normal",
			category: "dev",
			reason: "alert firing",
			rollupKey: "grafana:highcpu",
		});
		expect(resolved).toMatchObject({
			importance: "low",
			category: "dev",
			reason: "alert resolved",
			rollupKey: "grafana:highcpu",
		});
	});

	it("puts overrides and codes first, then contacts, then bulk", () => {
		const news = ["From: <news@shop.example>", "Subject: Sale", "List-Unsubscribe: <mailto:u@x>"];
		expect(classify(input(news, "x")).importance).toBe("low");
		expect(
			classify(input(news, "x", { authFrom: "news@shop.example", contact: true })).importance,
		).toBe("low");
		expect(
			classify(
				input(["From: <ann@example.com>", "Subject: lunch"], "x", {
					authFrom: "ann@example.com",
					contact: true,
				}),
			),
		).toMatchObject({ importance: "high", reason: "known contact", category: "person" });
		expect(
			classify(
				input(["From: <a@bank.example>", "Subject: Your login code is 552211"], "x", {
					authFrom: "a@bank.example",
				}),
			),
		).toMatchObject({ importance: "high", category: "code" });
		// Sure login codes bypass mute; ordinary mail from a muted sender stays low.
		expect(
			classify(
				input(["From: <a@bank.example>", "Subject: Your login code is 552211"], "x", {
					authFrom: "a@bank.example",
					override: "quiet",
				}),
			).importance,
		).toBe("high");
		expect(
			classify(
				input(["From: <a@bank.example>", "Subject: Monthly statement"], "x", {
					authFrom: "a@bank.example",
					override: "quiet",
				}),
			).importance,
		).toBe("low");
		// Alert override raises importance to high while keeping the category from the remaining rules.
		expect(
			classify(
				input(["From: <shipment-tracking@amazon.com>", "Subject: Shipped 1 item"], "x", {
					authFrom: "shipment-tracking@amazon.com",
					override: "alert",
				}),
			),
		).toMatchObject({
			importance: "high",
			category: "transactional",
			reason: "sender marked important",
		});
	});

	it("handles v3 categories, sign-in codes, card suffixes, dev mail and pitches", () => {
		// Chase digital wallet update with (…4242) and "security" is transactional, not a code.
		const chase = input(
			["From: <no.reply.alerts@chase.com>", "Subject: You updated your digital wallet"],
			"Chase Sapphire Preferred Visa (…4242)\nFor added security, your card number is not stored.",
			{ authFrom: "no.reply.alerts@chase.com" },
		);
		expect(classify(chase)).toMatchObject({ category: "transactional", importance: "normal" });
		expect(isCode(chase.parsed)).toBe(false);

		// Card/account suffixes right after …, ..., x, *, ending in/with or inside (…NNNN) are never codes.
		for (const body of [
			"Verify card (…4242)",
			"Verify card ...4242",
			"Verify card x4242",
			"Verify card x 4242",
			"Verify card *4242",
			"Verify card ending in 4242",
			"Verify card ending with 4242",
			"Verify MileagePlus # XXXXX123",
		]) {
			expect(isCode(parseEmail(mime(["Subject: Verify your account"], body))), body).toBe(false);
		}
		// A real code next to a card suffix still extracts the real code.
		expect(
			extractCode(
				parseEmail(
					mime(["Subject: Verify card (…4242)"], "Your code is 482913 for card ending in 4242."),
				),
			),
		).toBe("482913");

		// Self-hosted Grafana UniFi Security Alerts from grafana@household.test -> dev, never code.
		const grafanaFiring = input(
			[
				"From: <grafana@household.test>",
				"Subject: [FIRING:1] UniFi Threat Blocked Alerts/Security Alerts (test-router unifi-ids warning)",
			],
			"Infrastructure Alert 1 FIRING\n1234 blocked",
			{ authFrom: "grafana@household.test", own: OWN },
		);
		expect(classify(grafanaFiring)).toMatchObject({
			category: "dev",
			importance: "normal",
			reason: "alert firing",
			rollupKey: "grafana:unifi threat blocked alerts/security alerts",
		});
		expect(isCode(grafanaFiring.parsed)).toBe(false);

		// 3+3 spaced and dashed login codes extract the 6-digit fact without the separator.
		const spaced = input(
			["From: <alex@second.test>", "Subject: Your Example Login Code"],
			"Your Example Login Code is 246 810\n",
			{ authFrom: "alex@second.test", own: OWN },
		);
		expect(classify(spaced)).toMatchObject({ category: "code", importance: "high" });
		expect(keyFacts(spaced.parsed, "alex@second.test")).toContainEqual({
			kind: "code",
			value: "246810",
		});
		const dashed = parseEmail(
			mime(["From: <auth@example.com>", "Subject: Sign-in code"], "Enter 246-810 to sign in."),
		);
		expect(keyFacts(dashed, "auth@example.com")).toContainEqual({ kind: "code", value: "246810" });

		// GitHub Actions mail with List-Id and Precedence: list -> dev/low, never bulk/newsletter.
		const actions = input(
			[
				"From: <notifications@github.com>",
				"Subject: [example-org/courier-server] PR run failed: ci - fix (bce429a)",
				"List-Id: example-org/courier-server <cf-mail-server.example-org.github.com>",
				"Precedence: list",
			],
			"Workflow failed",
			{ authFrom: "notifications@github.com" },
		);
		expect(classify(actions)).toMatchObject({ category: "dev", importance: "low" });

		// noreply@github.com without X-GitHub-Reason -> dev/normal.
		const ghBilling = input(
			["From: <noreply@github.com>", "Subject: [GitHub] You have used 90% of the Actions minutes"],
			"Your usage will reset in 26 days.",
			{ authFrom: "noreply@github.com" },
		);
		expect(classify(ghBilling)).toMatchObject({ category: "dev", importance: "normal" });

		// Amazon shipped -> transactional/normal.
		const amazon = input(
			["From: <shipment-tracking@amazon.com>", "Subject: Shipped 1 item: Phone Accessories"],
			"Your package was shipped.",
			{ authFrom: "shipment-tracking@amazon.com" },
		);
		expect(classify(amazon)).toMatchObject({ category: "transactional", importance: "normal" });

		// Experian "new alerts" on marketing subdomain -> marketing/low.
		const experian = input(
			[
				"From: <support@s.usa.experian.com>",
				"Subject: Heads up Jordan! You have new alerts on your Experian credit file",
			],
			"View your alerts.",
			{ authFrom: "support@s.usa.experian.com" },
		);
		expect(classify(experian)).toMatchObject({ category: "marketing", importance: "low" });

		// Bcc pitch to team@second.test (empty To, envelope rcptTo has team@) -> pitch/normal.
		const pitch = input(
			["From: <founder@startup.example>", "Subject: Seed deck"],
			"Sharing our deck.",
			{
				authFrom: "founder@startup.example",
				rcptTo: ["team@second.test"],
				pitchAddresses: ["team@second.test"],
				own: OWN,
				primaryDomain: PRIMARY_DOMAIN,
			},
		);
		expect(classify(pitch)).toMatchObject({
			category: "pitch",
			importance: "normal",
			reason: "pitch address",
		});
	});

	it("scopes own-domain dev rule to primaryDomain + machineDomains, never pitch addresses", () => {
		// Secondary send-as domain (second.test) is NOT a machine domain by default.
		const carta = input(
			[
				"From: <portfolio@second.test>",
				"Subject: Accept your Certificate from Example Widgets Inc.",
			],
			"You have a certificate waiting on Carta.",
			{ authFrom: "portfolio@second.test", own: OWN, primaryDomain: PRIMARY_DOMAIN },
		);
		expect(classify(carta).category).not.toBe("dev");

		// Login code from a secondary send-as domain is classified as code and extracts the code fact.
		const secondaryCode = input(
			["From: <noreply@second.test>", "Subject: Your login code is 123 456"],
			"Enter 123 456 to continue.",
			{ authFrom: "noreply@second.test", own: OWN, primaryDomain: PRIMARY_DOMAIN },
		);
		expect(classify(secondaryCode)).toMatchObject({
			category: "code",
			importance: "high",
			reason: "sign-in code",
		});
		expect(keyFacts(secondaryCode.parsed, "noreply@second.test")).toContainEqual({
			kind: "code",
			value: "123456",
		});

		// Primary domain service (cloud@household.test Coolify) stays dev.
		const coolify = input(
			[
				"From: <cloud@household.test>",
				"Subject: Coolify: [ACTION REQUIRED] 24 server patches available on demo-vm1",
			],
			"24 package updates are available for your server demo-vm1.",
			{ authFrom: "cloud@household.test", own: OWN, primaryDomain: PRIMARY_DOMAIN },
		);
		expect(classify(coolify)).toMatchObject({
			category: "dev",
			importance: "normal",
			reason: "own-domain service",
		});

		// Extra @domain in triage.machineDomains counts as dev, but never for a pitch address.
		const extraMachine = input(["From: <bot@ops.example>", "Subject: Nightly backup ok"], "ok", {
			authFrom: "bot@ops.example",
			own: OWN,
			primaryDomain: PRIMARY_DOMAIN,
			machineDomains: ["@ops.example"],
		});
		expect(classify(extraMachine)).toMatchObject({
			category: "dev",
			importance: "normal",
			reason: "own-domain service",
		});
		const pitchOnPrimary = input(
			["From: <pitch@household.test>", "Subject: Pre-seed deck"],
			"Deck attached.",
			{
				authFrom: "pitch@household.test",
				rcptTo: ["pitch@household.test"],
				own: OWN,
				primaryDomain: PRIMARY_DOMAIN,
				pitchAddresses: ["pitch@household.test"],
			},
		);
		expect(classify(pitchOnPrimary)).toMatchObject({
			category: "pitch",
			importance: "normal",
			reason: "pitch address",
		});
	});

	it("does not suppress sign-in codes or links for own-domain senders", () => {
		const ownCode = input(
			["From: <cloud@household.test>", "Subject: Your login code is 123 456"],
			"Use 123 456 to sign in.",
			{ authFrom: "cloud@household.test", own: OWN, primaryDomain: PRIMARY_DOMAIN },
		);
		expect(classify(ownCode)).toMatchObject({
			category: "code",
			importance: "high",
			reason: "sign-in code",
		});
		expect(keyFacts(ownCode.parsed, "cloud@household.test")).toContainEqual({
			kind: "code",
			value: "123456",
		});

		const ownLink = input(
			["From: <cloud@household.test>", "Subject: Sign in to Coolify"],
			"Click to sign in: https://cloud.household.test/login?token=abc",
			{
				authFrom: "cloud@household.test",
				own: OWN,
				primaryDomain: PRIMARY_DOMAIN,
			},
		);
		expect(classify(ownLink)).toMatchObject({
			category: "code",
			importance: "high",
			reason: "sign-in link",
		});

		// Dev senders (like Vercel/GitHub) now go through the same contextual login detector.
		const devCode = input(
			["From: <noreply@vercel.com>", "Subject: Your verification code is 654321"],
			"654321",
			{ authFrom: "noreply@vercel.com", own: OWN, primaryDomain: PRIMARY_DOMAIN },
		);
		expect(classify(devCode)).toMatchObject({
			category: "code",
			importance: "high",
			reason: "sign-in code",
		});
		expect(keyFacts(devCode.parsed, "noreply@vercel.com")).toContainEqual({
			kind: "code",
			value: "654321",
		});
	});

	it("allows same-domain family mail to learn and protects personal replies from commerce", () => {
		for (const subject of ["Dinner tomorrow?", "Re: our next trip", "Question about my invoice"]) {
			const note = input(
				["From: lee@household.test", `Subject: ${subject}`],
				"Can you give me a call?",
				{
					authFrom: "lee@household.test",
					own: OWN,
					primaryDomain: PRIMARY_DOMAIN,
				},
			);
			expect(classifyDetailed(note)).toMatchObject({
				soft: true,
				verdict: { category: "person", importance: "normal" },
			});
		}
	});

	it("keeps a receipt in Commerce even when it includes a promotion", () => {
		const receipt = input(
			[
				"From: orders@shop.example",
				"Subject: Your receipt and a 20% off coupon",
				"List-Unsubscribe: <mailto:leave@shop.example>",
			],
			"Order #TZ9342. Save on your next order.",
			{ authFrom: "orders@shop.example" },
		);
		expect(classifyDetailed(receipt)).toMatchObject({
			soft: true,
			verdict: { category: "transactional", importance: "normal" },
		});
		expect(classify({ ...receipt, senderCategory: "marketing" })).toMatchObject({
			category: "marketing",
			reason: "sender category",
		});
	});

	it("skips transactional-subject matching for non-bulk consumer human senders", () => {
		// Human senders at consumer providers with transactional-looking subjects fall to person.
		for (const [from, subject] of [
			["alice@gmail.com", "Invoice for December"],
			["bob@proton.me", "Flight to Austin?"],
			["pat@icloud.com", "Invoice for December"],
			["sam@fastmail.com", "Your reservation at 7pm"],
		] as const) {
			const v = classify(
				input([`From: <${from}>`, `Subject: ${subject}`], "Hi Alex.", { authFrom: from }),
			);
			expect(v, `${from}: ${subject}`).toEqual({
				importance: "normal",
				reason: "unknown sender",
				category: "person",
				rollupKey: null,
			});
		}

		// Non-consumer sender, bulk consumer mail, and iCloud Hide My Email relay still match transactional.
		expect(
			classify(
				input(["From: <billing@vendor.example>", "Subject: Invoice for December"], "Amount due.", {
					authFrom: "billing@vendor.example",
				}),
			),
		).toMatchObject({
			category: "transactional",
			importance: "normal",
			reason: "transactional subject",
		});
		expect(
			classify(
				input(
					["From: <alice@gmail.com>", "Subject: Invoice for December", "Precedence: bulk"],
					"Amount due.",
					{ authFrom: "alice@gmail.com" },
				),
			),
		).toMatchObject({
			category: "transactional",
			importance: "normal",
			reason: "transactional subject",
		});
		expect(
			classify(
				input(
					["From: <billing_at_vendor_com_abc123@icloud.com>", "Subject: Invoice for December"],
					"Amount due.",
					{ authFrom: "billing_at_vendor_com_abc123@icloud.com" },
				),
			),
		).toMatchObject({
			category: "transactional",
			importance: "normal",
			reason: "transactional subject",
		});
	});

	it("extracts codes, tracking numbers, orders and totals", () => {
		const p = parseEmail(
			mime(
				["From: <s@shop.example>", "Subject: Order #A1B2-99 shipped"],
				"Your UPS tracking number is 1Z999AA10123456784.\nOrder total: $1,234.50\n",
			),
		);
		expect(keyFacts(p, "shop@example.com")).toEqual([
			{ kind: "tracking", value: "1Z999AA10123456784" },
			{ kind: "order", value: "A1B2-99" },
			{ kind: "total", value: "$1,234.50" },
		]);
		const code = parseEmail(mime(["From: <a@x.example>", "Subject: Your sign-in code"], "123456"));
		expect(keyFacts(code, "auth@example.com")).toEqual([{ kind: "code", value: "123456" }]);
	});

	it("finds the asking sentence above the quote, only for direct mail from a person", () => {
		const ask = (headers: string[], body: string, authFrom: string | null = "ann@example.com") =>
			replyAsk(input(headers, body, { authFrom }), OWN);
		const direct = ["From: <ann@example.com>", "To: alex@household.test", "Subject: Q4"];
		expect(
			ask(
				direct,
				"Hi Alex. Thanks for the deck. Can you send the Q4 numbers by Friday? Cheers.\n\nOn Mon, Ann wrote:\n> Is this a question?",
			),
		).toBe("Can you send the Q4 numbers by Friday?");
		expect(ask(direct, "Please sign the form. Thanks.")).toBe("Please sign the form.");
		expect(ask(direct, "FYI, it shipped.")).toBeNull();
		expect(ask(direct, "Any thoughts?", null)).toBeNull();
		expect(ask(["From: <ann@example.com>", "To: team@x.example"], "Can you help?")).toBeNull();
		expect(ask([...direct, "List-Id: <l.example>"], "Can you help?")).toBeNull();
	});
});

describe("triage at ingest", () => {
	it("stores the result, marks high importance, and keeps a ReplyOwed until the thread is archived", async () => {
		const object = "alex";
		const id = await deliver(
			object,
			"ann@example.com",
			["To: alex@household.test", "Subject: Q4", "Message-ID: <q4@example.com>"],
			"Could you send the Q4 numbers? Order total: $10.00",
		);
		const [, got] = (
			await jmap(object, [
				[
					"Email/get",
					{ accountId: "alex", ids: [id], properties: ["keywords", "triage", "threadId"] },
					"g",
				],
			])
		)[0] as Responses[number];
		const email = (got.list as Record<string, unknown>[])[0] as {
			keywords: Record<string, boolean>;
			triage: Record<string, unknown>;
			threadId: string;
		};
		expect(email.triage).toEqual({
			importance: "normal",
			reason: "unknown sender",
			category: "person",
			rollupKey: null,
			keyFacts: [{ kind: "total", value: "$10.00" }],
			cards: [{ kind: "purchase", fields: ["total"] }],
			replyAsk: "Could you send the Q4 numbers?",
			rulesVersion: RULES_VERSION,
		});
		expect(email.keywords).toEqual({});

		const owed = await jmap(object, [["ReplyOwed/get", { accountId: "alex", ids: null }, "o"]]);
		expect(owed[0]?.[1].list).toEqual([
			expect.objectContaining({
				threadId: email.threadId,
				emailId: id,
				ask: "Could you send the Q4 numbers?",
				source: "inferred",
			}),
		]);

		// Marking it important is a correction; archiving the thread clears what's owed.
		const inbox = await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const sql = state.storage.sql;
			return {
				inbox: sql.exec<{ id: string }>("SELECT id FROM mailbox WHERE role = 'inbox'").one().id,
				archive: sql.exec<{ id: string }>("SELECT id FROM mailbox WHERE role = 'archive'").one().id,
			};
		});
		await jmap(object, [
			[
				"Email/set",
				{
					accountId: "alex",
					update: {
						[id]: {
							"keywords/$important": true,
							[`mailboxIds/${inbox.inbox}`]: null,
							[`mailboxIds/${inbox.archive}`]: true,
						},
					},
				},
				"s",
			],
		]);
		const after = await jmap(object, [["ReplyOwed/get", { accountId: "alex", ids: null }, "o"]]);
		expect(after[0]?.[1].list).toEqual([]);
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const rows = state.storage.sql
				.exec("SELECT email_id, importance, corrected, rules_version FROM triage_correction")
				.toArray();
			expect(rows).toEqual([
				{
					email_id: id,
					importance: "normal",
					corrected: "important",
					rules_version: RULES_VERSION,
				},
			]);
		});
	});

	it("sets $important for high importance, clears on the owner's reply, and logs a manual done", async () => {
		const object = "alex";
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			// Alex has written to Bob before: a known contact.
			new Store(state.storage, "alex").run(
				"INSERT OR IGNORE INTO correspondent (address, first_at, last_at) VALUES ('bob@example.com', 1, 1)",
			);
		});
		const first = await deliver(
			object,
			"bob@example.com",
			["To: alex@household.test", "Subject: Dinner", "Message-ID: <d1@example.com>"],
			"Are you free Thursday?",
		);
		const [, got] = (
			await jmap(object, [
				["Email/get", { accountId: "alex", ids: [first], properties: ["keywords", "triage"] }, "g"],
			])
		)[0] as Responses[number];
		const e = (got.list as { keywords: Record<string, boolean>; triage: { reason: string } }[])[0];
		expect(e?.keywords).toEqual({ $important: true });
		expect(e?.triage.reason).toBe("known contact");

		// Alex's own reply arrives in the thread (a Bcc to himself): nothing is owed any more.
		await deliver(
			object,
			"alex@household.test",
			[
				"To: bob@example.com",
				"Subject: Re: Dinner",
				"Message-ID: <d2@household.test>",
				"In-Reply-To: <d1@example.com>",
			],
			"Yes!",
		);
		expect(
			(await jmap(object, [["ReplyOwed/get", { accountId: "alex", ids: null }, "o"]]))[0]?.[1].list,
		).toEqual([]);

		// A new ask opens it again; the owner marks it done by hand.
		await deliver(
			object,
			"bob@example.com",
			[
				"To: alex@household.test",
				"Subject: Re: Dinner",
				"Message-ID: <d3@example.com>",
				"In-Reply-To: <d2@household.test>",
			],
			"Great. Can you book the table?",
		);
		const open = (
			await jmap(object, [["ReplyOwed/get", { accountId: "alex", ids: null }, "o"]])
		)[0]?.[1].list as { id: string }[];
		expect(open).toHaveLength(1);
		const done = await jmap(object, [
			["ReplyOwed/set", { accountId: "alex", destroy: [open[0]?.id] }, "d"],
		]);
		expect(done[0]?.[1].destroyed).toEqual([open[0]?.id]);
		await runInDurableObject(namedStub(env, object), async (_i, state) => {
			const last = state.storage.sql
				.exec("SELECT corrected FROM triage_correction ORDER BY id DESC LIMIT 1")
				.toArray();
			expect(last).toEqual([{ corrected: "reply-done" }]);
		});
	});

	it("re-triages Inbox mail with null or stale triage, preserves corrections, and advances Email state", async () => {
		const object = "alex";
		const stub = namedStub(env, object);

		// 1. A login code email (will become high / code) and a Chase wallet update (was wrongly
		//    marked high under v2, should clear $important unless corrected).
		const codeId = await deliver(
			object,
			"alex@second.test",
			[
				"To: alex@household.test",
				"Subject: Your Example Login Code",
				"Message-ID: <rt-1@second.test>",
			],
			"Your Example Login Code is 246 810",
		);
		const staleId = await deliver(
			object,
			"no.reply.alerts@chase.com",
			[
				"To: alex@household.test",
				"Subject: You updated your digital wallet",
				"Message-ID: <rt-2@chase.com>",
			],
			"Chase Sapphire Preferred Visa (…4242)\nFor added security, your card is tokenized.",
		);
		const correctedId = await deliver(
			object,
			"shipment-tracking@amazon.com",
			[
				"To: alex@household.test",
				"Subject: Shipped 1 item: Phone Accessories",
				"Message-ID: <rt-3@amazon.com>",
			],
			"Your package was shipped.",
		);
		// Also verify alertReason stays consistent with triage for Grafana Security Alerts and
		// allows own-domain login codes.
		await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const grafana = parseEmail(
				mime(
					[
						authed("grafana@household.test"),
						"From: <grafana@household.test>",
						"Subject: [FIRING:1] UniFi Threat Blocked Alerts/Security Alerts (test-router)",
					],
					"1234 blocked",
				),
			);
			expect(alertReason(store, grafana)).toBeNull();
			const ownCode = parseEmail(
				mime(
					[
						authed("cloud@household.test"),
						"From: <cloud@household.test>",
						"Subject: Your login code is 123 456",
					],
					"Use 123 456 to sign in.",
				),
			);
			expect(alertReason(store, ownCode)).toBe("code");
		});

		// Simulate pre-triage state (null triage on codeId), stale v2 false-high on staleId,
		// and an owner correction keeping $important on correctedId.
		await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, "alex");
			store.tx(() => {
				store.run("DELETE FROM triage WHERE email_id = ?", codeId);
				store.run(
					"DELETE FROM email_keyword WHERE email_id = ? AND keyword = '$important'",
					codeId,
				);
				store.run(
					"UPDATE triage SET importance = 'high', category = 'code', reason = 'sign-in code', rules_version = 2 WHERE email_id = ?",
					staleId,
				);
				store.run(
					"INSERT OR IGNORE INTO email_keyword (email_id, keyword) VALUES (?, '$important')",
					staleId,
				);
				store.run("UPDATE triage SET rules_version = 2 WHERE email_id = ?", correctedId);
				// Clear any alert jobs from initial deliver so we verify re-triage creates none.
				store.run("DELETE FROM job WHERE kind = 'alert'");
				// Lower recorded rules version so the automatic check sees an upgrade.
				store.setMeta("triage_rules_version", "2");
			});
		});

		// Owner marks correctedId as $important (creates a triage_correction row).
		await jmap(object, [
			[
				"Email/set",
				{ accountId: "alex", update: { [correctedId]: { "keywords/$important": true } } },
				"c",
			],
		]);

		const stateBefore = (
			await jmap(object, [["Email/get", { accountId: "alex", ids: [], properties: ["id"] }, "s"]])
		)[0]?.[1].state as string;

		// Watchdog sees meta version 2 < RULES_VERSION and enqueues retriage; alarm runs it.
		await stub.tick();
		await runDurableObjectAlarm(stub);

		const [, got] = (
			await jmap(object, [
				[
					"Email/get",
					{
						accountId: "alex",
						ids: [codeId, staleId, correctedId],
						properties: ["keywords", "triage"],
					},
					"g",
				],
			])
		)[0] as Responses[number];
		const stateAfter = got.state as string;
		expect(stateAfter).not.toBe(stateBefore);

		const byId = new Map(
			(
				got.list as {
					id: string;
					keywords: Record<string, boolean>;
					triage: Record<string, unknown>;
				}[]
			).map((e) => [e.id, e]),
		);
		expect(byId.get(codeId)?.triage).toMatchObject({
			importance: "high",
			category: "code",
			rulesVersion: RULES_VERSION,
			keyFacts: [{ kind: "code", value: "246810" }],
		});
		expect(byId.get(codeId)?.keywords).toEqual({ $important: true });

		expect(byId.get(staleId)?.triage).toMatchObject({
			importance: "normal",
			category: "transactional",
			rulesVersion: RULES_VERSION,
		});
		expect(byId.get(staleId)?.keywords).toEqual({});

		expect(byId.get(correctedId)?.triage).toMatchObject({
			importance: "normal",
			category: "transactional",
			rulesVersion: RULES_VERSION,
		});
		// Owner's correction wins: $important stays set.
		expect(byId.get(correctedId)?.keywords).toEqual({ $important: true });

		// Email/changes reports only emails whose triage fields or $important changed;
		// correctedId had only rules_version bumped and stays out of changes.updated.
		const [, changes] = (
			await jmap(object, [["Email/changes", { accountId: "alex", sinceState: stateBefore }, "ch"]])
		)[0] as Responses[number];
		expect(changes.updated).toEqual(expect.arrayContaining([codeId, staleId]));
		expect(changes.updated).not.toContain(correctedId);

		// No push alerts or ReplyOwed created, and meta records the finished version.
		await runInDurableObject(stub, async (_i, state) => {
			const alerts = state.storage.sql.exec("SELECT 1 FROM job WHERE kind = 'alert'").toArray();
			expect(alerts).toEqual([]);
			const meta = state.storage.sql
				.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'triage_rules_version'")
				.one();
			expect(meta.value).toBe(String(RULES_VERSION));
		});

		// Manual startRetriage(true) re-triages Inbox mail after a Setting change (pitchAddresses).
		await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, "alex");
			store.tx(() =>
				writeObject(
					store,
					"Setting",
					{ id: "set-pitch", key: "triage.pitchAddresses", value: ["team@second.test"] },
					"c",
				),
			);
		});
		const bccPitchBytes = mime(
			[
				authed("founder@startup.example"),
				"From: <founder@startup.example>",
				"Subject: Seed round",
				"Date: Sat, 05 Dec 2026 10:00:00 +0000",
				"Message-ID: <rt-4@startup.example>",
			],
			"Sharing our deck.",
		);
		const bccRec = await acceptMessage(env, bccPitchBytes, {
			mailFrom: "founder@startup.example",
			rcptTo: "team@second.test",
			source: "test",
			authResults: null,
			forwardTo: null,
		});
		const bccId = (await stub.ingest(bccRec.receiptId, parseEmail(bccPitchBytes)))
			.emailId as string;
		// Even if pitchAddresses were added after ingest, POST /admin/triage/retriage picks it up via receipt.rcpt_to.
		await runInDurableObject(stub, async (_i, state) => {
			new Store(state.storage, "alex").run(
				"UPDATE triage SET category = 'person', reason = 'unknown sender' WHERE email_id = ?",
				bccId,
			);
		});
		const trigger = await exports.default.fetch(
			new Request("https://mail.example/admin/triage/retriage", {
				method: "POST",
				headers: { ...(await accessHeaders()) },
			}),
		);
		expect(trigger.status).toBe(202);
		expect(await trigger.json()).toEqual({ queued: true, rulesVersion: RULES_VERSION });
		// A second trigger while one is pending doesn't double-queue.
		const dup = await exports.default.fetch(
			new Request("https://mail.example/admin/triage/retriage", {
				method: "POST",
				headers: { ...(await accessHeaders()) },
			}),
		);
		expect(await dup.json()).toEqual({ queued: false, rulesVersion: RULES_VERSION });
		await runDurableObjectAlarm(stub);
		const [, gotPitch] = (
			await jmap(object, [
				["Email/get", { accountId: "alex", ids: [bccId], properties: ["triage"] }, "gp"],
			])
		)[0] as Responses[number];
		expect((gotPitch.list as { triage: Record<string, unknown> }[])[0]?.triage).toMatchObject({
			category: "pitch",
			importance: "normal",
			reason: "pitch address",
			rulesVersion: RULES_VERSION,
		});
	});

	it("upsertTriage skips Email changes when nothing changed, while keeping rules_version current", async () => {
		const object = "alex";
		const stub = namedStub(env, object);
		const id = await deliver(
			object,
			"shipment-tracking@amazon.com",
			[
				"To: alex@household.test",
				"Subject: Shipped 1 item: Cables",
				"Message-ID: <upsert-1@amazon.com>",
			],
			"Your package was shipped.",
		);

		const state0 = (
			await jmap(object, [["Email/get", { accountId: "alex", ids: [], properties: ["id"] }, "s0"]])
		)[0]?.[1].state as string;

		// Lower rules_version only, then upsert the exact same result: rules_version updates, no Email change.
		await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, "alex");
			store.tx(() => {
				store.run("UPDATE triage SET rules_version = 1 WHERE email_id = ?", id);
				upsertTriage(store, id, {
					importance: "normal",
					reason: "transactional subject",
					category: "transactional",
					rollupKey: null,
					facts: [],
					cards: [],
					sensitive: false,
					replyAsk: null,
					fromOwner: false,
				});
			});
			const row = store.one<{ rules_version: number }>(
				"SELECT rules_version FROM triage WHERE email_id = ?",
				id,
			);
			expect(row?.rules_version).toBe(RULES_VERSION);
		});

		const state1 = (
			await jmap(object, [["Email/get", { accountId: "alex", ids: [], properties: ["id"] }, "s1"]])
		)[0]?.[1].state as string;
		expect(state1).toBe(state0);

		// A forced re-triage with no rule changes also leaves Email state untouched.
		const trigger = await exports.default.fetch(
			new Request("https://mail.example/admin/triage/retriage", {
				method: "POST",
				headers: { ...(await accessHeaders()) },
			}),
		);
		expect(trigger.status).toBe(202);
		await runDurableObjectAlarm(stub);
		const state2 = (
			await jmap(object, [["Email/get", { accountId: "alex", ids: [], properties: ["id"] }, "s2"]])
		)[0]?.[1].state as string;
		expect(state2).toBe(state0);

		// When a field changes (e.g. facts or $important), upsertTriage appends an Email change.
		await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, "alex");
			store.tx(() => {
				upsertTriage(store, id, {
					importance: "high",
					reason: "sender marked important",
					category: "transactional",
					rollupKey: null,
					facts: [{ kind: "order", value: "A1234" }],
					cards: [{ kind: "purchase", fields: ["order"] }],
					sensitive: false,
					replyAsk: null,
					fromOwner: false,
				});
			});
		});
		const [, changes] = (
			await jmap(object, [["Email/changes", { accountId: "alex", sinceState: state0 }, "ch"]])
		)[0] as Responses[number];
		expect(changes.updated).toEqual([id]);

		// Setting triage.machineDomains wires through AccountDO ingest alongside PRIMARY_DOMAIN.
		await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, "alex");
			store.tx(() =>
				writeObject(
					store,
					"Setting",
					{ id: "set-machine", key: "triage.machineDomains", value: ["@ops.example"] },
					"c",
				),
			);
		});
		const opsId = await deliver(
			object,
			"bot@ops.example",
			["To: alex@household.test", "Subject: Backup ok", "Message-ID: <ops-1@ops.example>"],
			"ok",
		);
		const [, gotOps] = (
			await jmap(object, [
				["Email/get", { accountId: "alex", ids: [opsId], properties: ["triage"] }, "go"],
			])
		)[0] as Responses[number];
		expect((gotOps.list as { triage: Record<string, unknown> }[])[0]?.triage).toMatchObject({
			category: "dev",
			importance: "normal",
			reason: "own-domain service",
		});
	});
});
