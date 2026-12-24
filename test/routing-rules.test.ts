// SPDX-License-Identifier: AGPL-3.0-only
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { writeBlob } from "../src/account/blobs";
import {
	matchRoutingRule,
	ROUTING_RULES_KEY,
	type RoutingRule,
	runRouteForward,
	validateRoutingRules,
} from "../src/account/routing";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { runRequest } from "../src/jmap/dispatch";
import { ensureDefaultMailboxes, insertEmail, mailboxByRole } from "../src/jmap/mail";
import { parseEmail } from "../src/mailcore";
import { classify } from "../src/triage/rules";

const enc = new TextEncoder();

function msg(headers: string[], body = "Read the latest edition today.") {
	const raw = enc.encode(
		[...headers, "Content-Type: text/plain; charset=utf-8", "", body].join("\r\n"),
	);
	return { raw, parsed: parseEmail(raw) };
}

const OWN = ["alex@household.test", "alex@second.test"];

const READWISE_RULES: RoutingRule[] = [
	{
		id: "readwise-feed-senders",
		name: "Readwise Feed (Newsletters)",
		enabled: true,
		from: ["@reports.example", "@weekly.example", "digest@daily.example", "digest@news.example"],
		onlyNewsletters: true,
		forwardTo: "feed@reader.example",
		dispose: "trash",
	},
	{
		id: "readwise-feed-aliases",
		name: "Readwise Feed (news@ aliases)",
		enabled: true,
		to: ["news@household.test", "newsletters@household.test"],
		onlyNewsletters: true,
		forwardTo: "feed@reader.example",
		dispose: "trash",
	},
	{
		id: "readwise-library-substack",
		name: "Readwise Library (Substack)",
		enabled: true,
		from: ["@letters.example"],
		excludeFrom: ["security@letters.example"],
		onlyNewsletters: true,
		forwardTo: "library@reader.example",
		dispose: "trash",
	},
];

describe("server.routingRules validation & matching", () => {
	it("validates rule schemas and blocks agents from modifying server.routingRules", async () => {
		expect(validateRoutingRules(READWISE_RULES)).toBeNull();
		expect(
			validateRoutingRules([{ id: "bad", name: "Empty", enabled: true, dispose: "trash" }]),
		).not.toBeNull();
		expect(
			validateRoutingRules([
				{
					id: "bad",
					name: "Bad dest",
					enabled: true,
					from: ["@letters.example"],
					forwardTo: "not-an-email",
					dispose: "trash",
				},
			]),
		).not.toBeNull();

		const stub = namedStub(env, `routing-acl-${crypto.randomUUID()}`);
		await runInDurableObject(stub, async (_inst, state) => {
			const store = new Store(state.storage, "alex");
			ensureDefaultMailboxes(store);

			// Agent actor is refused from writing server.routingRules.
			const agentStore = store.as("agent:g:test");
			const agentRes = await runRequest(
				{
					store: agentStore,
					bucket: env.BLOBS,
					domain: "household.test",
					allowedSenders: OWN,
					sendEnabled: true,
					scheduled: () => {},
				},
				{
					using: ["urn:ietf:params:jmap:core", "https://alexmiller.net/jmap/settings"],
					methodCalls: [
						[
							"Setting/set",
							{
								accountId: "alex",
								create: { r1: { key: ROUTING_RULES_KEY, value: READWISE_RULES } },
							},
							"s1",
						],
					],
				},
			);
			const agentCalls = agentRes.methodResponses as [string, Record<string, unknown>, string][];
			const notCreated = agentCalls[0]?.[1]?.notCreated as
				| Record<string, { type: string }>
				| undefined;
			expect(notCreated?.r1?.type).toBe("forbidden");

			// Owner / signed-in device succeeds.
			const devRes = await runRequest(
				{
					store: store.as("device:mac"),
					bucket: env.BLOBS,
					domain: "household.test",
					allowedSenders: OWN,
					sendEnabled: true,
					scheduled: () => {},
				},
				{
					using: ["urn:ietf:params:jmap:core", "https://alexmiller.net/jmap/settings"],
					methodCalls: [
						[
							"Setting/set",
							{
								accountId: "alex",
								create: { r1: { key: ROUTING_RULES_KEY, value: READWISE_RULES } },
							},
							"s2",
						],
					],
				},
			);
			const devCalls = devRes.methodResponses as [string, Record<string, unknown>, string][];
			const created = devCalls[0]?.[1]?.created as Record<string, unknown> | undefined;
			expect(created?.r1).toBeDefined();
		});
	});

	it("matches normal newsletters while protecting login links, receipts, payment failures, and 1:1 personal mail", () => {
		const subNewsletter = msg([
			"From: Casey <writer@letters.example>",
			"To: alex@household.test",
			"Subject: Market Digest on Substack",
			"List-Id: <writer.letters.example>",
			"List-Unsubscribe: <https://writer.letters.example/unsub>",
		]);
		const tSub = {
			...classify({
				parsed: subNewsletter.parsed,
				authFrom: "writer@letters.example",
				contact: false,
				override: null,
			}),
			sensitive: false,
			facts: [],
		};
		expect(
			matchRoutingRule(READWISE_RULES, subNewsletter.parsed, tSub, "alex@household.test", OWN)?.id,
		).toBe("readwise-library-substack");

		// Substack magic login link from author/platform -> PROTECTED!
		const subLogin = msg([
			"From: Substack <author@letters.example>",
			"To: alex@household.test",
			"Subject: Sign in to Substack",
		]);
		const tLogin = {
			category: "code" as const,
			importance: "high" as const,
			sensitive: true,
			facts: [{ kind: "loginLink" as const, value: "https://letters.example/sign-in?token=abc" }],
		};
		expect(
			matchRoutingRule(READWISE_RULES, subLogin.parsed, tLogin, "alex@household.test", OWN),
		).toBeNull();

		// Substack login link even if only subject indicates login -> PROTECTED!
		const subLoginSubjOnly = msg([
			"From: Substack <hello@letters.example>",
			"To: alex@household.test",
			"Subject: Your magic link to log in to Substack",
			"List-Unsubscribe: <https://letters.example/unsub>",
		]);
		expect(
			matchRoutingRule(
				READWISE_RULES,
				subLoginSubjOnly.parsed,
				{ category: "newsletter", importance: "low", sensitive: false, facts: [] },
				"alex@household.test",
				OWN,
			),
		).toBeNull();

		// Substack receipt -> PROTECTED!
		const subReceipt = msg([
			"From: Substack <billing@letters.example>",
			"To: alex@household.test",
			"Subject: Your receipt from Substack",
		]);
		const tReceipt = {
			...classify({
				parsed: subReceipt.parsed,
				authFrom: "billing@letters.example",
				contact: false,
				override: null,
			}),
			sensitive: false,
			facts: [],
		};
		expect(
			matchRoutingRule(READWISE_RULES, subReceipt.parsed, tReceipt, "alex@household.test", OWN),
		).toBeNull();

		// Personal 1:1 non-bulk email from editor@reports.example -> PROTECTED!
		const axiosHuman = msg([
			"From: Jordan <editor@reports.example>",
			"To: alex@household.test",
			"Subject: Quick question on your project",
		]);
		expect(
			matchRoutingRule(
				READWISE_RULES,
				axiosHuman.parsed,
				{ category: "person", importance: "normal", sensitive: false, facts: [] },
				"alex@household.test",
				OWN,
			),
		).toBeNull();

		// Normal newsletter -> MATCHES Readwise Feed!
		const axiosNews = msg([
			"From: Jordan <editor@reports.example>",
			"To: alex@household.test",
			"Subject: Newsroom highlights for Monday",
			"List-Unsubscribe: <https://reports.example/unsub>",
		]);
		const tAxios = {
			...classify({
				parsed: axiosNews.parsed,
				authFrom: "editor@reports.example",
				contact: false,
				override: null,
			}),
			sensitive: false,
			facts: [],
		};
		expect(
			matchRoutingRule(READWISE_RULES, axiosNews.parsed, tAxios, "alex@household.test", OWN)?.id,
		).toBe("readwise-feed-senders");

		// Newsletter to news@household.test -> MATCHES alias rule, while login link to news@ is PROTECTED!
		const aliasNews = msg([
			"From: New Pub <editor@brandnewpub.example>",
			"To: news@household.test",
			"Subject: Weekly Issue #12",
		]);
		expect(
			matchRoutingRule(
				READWISE_RULES,
				aliasNews.parsed,
				{ category: "other", importance: "normal", sensitive: false, facts: [] },
				"news@household.test",
				OWN,
			)?.id,
		).toBe("readwise-feed-aliases");

		const aliasConfirm = msg([
			"From: New Pub <editor@brandnewpub.example>",
			"To: news@household.test",
			"Subject: Confirm your subscription to New Pub",
		]);
		expect(
			matchRoutingRule(
				READWISE_RULES,
				aliasConfirm.parsed,
				{ category: "other", importance: "normal", sensitive: false, facts: [] },
				"news@household.test",
				OWN,
			),
		).toBeNull();

		// Loop guard: never re-route auto-forwarded mail.
		const looped = msg([
			"From: Casey <writer@letters.example>",
			"To: alex@household.test",
			"Subject: Market Digest",
			"X-Courier-Auto-Forwarded: 1",
		]);
		expect(
			matchRoutingRule(
				READWISE_RULES,
				looped.parsed,
				{ category: "newsletter", importance: "low", sensitive: false, facts: [] },
				"alex@household.test",
				OWN,
			),
		).toBeNull();
	});

	it("forwards via Email Service and moves to Trash only on success, keeping in Inbox on failure", async () => {
		const stub = namedStub(env, `routing-fwd-${crypto.randomUUID()}`);
		await runInDurableObject(stub, async (_inst, state) => {
			const store = new Store(state.storage, "alex");
			ensureDefaultMailboxes(store);
			const inboxId = mailboxByRole(store, "inbox") ?? "";
			const trashId = mailboxByRole(store, "trash") ?? "";
			expect(inboxId).toBeTruthy();
			expect(trashId).toBeTruthy();

			const { raw, parsed } = msg(
				[
					"From: Market Digest <digest@news.example>",
					"To: alex@household.test",
					"Subject: Today in financial news",
					"List-Unsubscribe: <https://news.example/unsubscribe>",
				],
				"Today in finance...",
			);
			const blobId = await writeBlob(env.BLOBS, raw);
			const emailId = insertEmail(store, {
				blobId,
				receiptId: crypto.randomUUID(),
				parsed,
				receivedAt: Date.now(),
				mailboxIds: [inboxId],
				keywords: [],
			});

			const devRes = await runRequest(
				{
					store: store.as("device:mac"),
					bucket: env.BLOBS,
					domain: "household.test",
					allowedSenders: OWN,
					sendEnabled: true,
					scheduled: () => {},
				},
				{
					using: ["urn:ietf:params:jmap:core", "https://alexmiller.net/jmap/settings"],
					methodCalls: [
						[
							"Setting/set",
							{
								accountId: "alex",
								create: { r1: { key: ROUTING_RULES_KEY, value: READWISE_RULES } },
							},
							"s2",
						],
					],
				},
			);
			const devCalls = devRes.methodResponses as [string, Record<string, unknown>, string][];
			const created = devCalls[0]?.[1]?.created as Record<string, unknown> | undefined;
			expect(created?.r1).toBeDefined();
			const failedId = insertEmail(store, {
				blobId,
				receiptId: crypto.randomUUID(),
				parsed,
				receivedAt: Date.now(),
				mailboxIds: [inboxId],
				keywords: [],
			});
			let attempts = 0;

			const failingEmail = {
				async send() {
					attempts++;
					throw new Error("response lost");
				},
			} as unknown as SendEmail;
			const attempt = () =>
				runRouteForward(
					{ store, bucket: env.BLOBS, email: failingEmail, sendEnabled: true, allowedSenders: OWN },
					{
						emailId: failedId,
						ruleId: "readwise-feed-senders",
						ruleName: "Readwise Feed",
						forwardTo: "feed@reader.example",
						dispose: "trash",
						tries: 0,
					},
				);
			// A stale job must not send a sorted historical import, even if a rule matches.
			const imported = insertEmail(store, {
				blobId,
				receiptId: null,
				importedBy: "owner",
				contextualImport: true,
				parsed,
				receivedAt: Date.now(),
				mailboxIds: [inboxId],
				keywords: [],
			});
			await runRouteForward(
				{ store, bucket: env.BLOBS, email: failingEmail, sendEnabled: true, allowedSenders: OWN },
				{
					emailId: imported,
					ruleId: "readwise-feed-senders",
					ruleName: "Readwise Feed",
					forwardTo: READWISE_RULES[0]?.forwardTo ?? "",
					dispose: "trash",
					tries: 0,
				},
			);
			expect(attempts).toBe(0);
			await attempt();
			await attempt();
			expect(attempts).toBe(1);
			const admin = await _inst.sortingAdmin();
			expect(admin.unknownForwards).toBe(1);
			const row = admin.forwards[0];
			if (!row) throw new Error("missing forward");
			expect(row).toMatchObject({
				emailId: failedId,
				subject: "Today in financial news",
				ruleId: "readwise-feed-senders",
				destination: "feed@reader.example",
			});
			await _inst.dismissForward(row.emailId, row.ruleId, row.destination, row.at);
			expect((await _inst.sortingAdmin()).unknownForwards).toBe(0);
			await attempt();
			expect(attempts).toBe(1);
			expect(store.one("SELECT 1 FROM job WHERE kind='route-forward'")).toBeFalsy();
			const mbsAfterFail = store
				.all<{ mailbox_id: string }>(
					"SELECT mailbox_id FROM email_mailbox WHERE email_id = ?",
					failedId,
				)
				.map((r) => r.mailbox_id);
			expect(mbsAfterFail).toEqual([inboxId]);

			// 2. Successful send -> forwards with author name + loop headers, then moves to Trash!
			const sent: Record<string, unknown>[] = [];
			const okEmail = {
				async send(m: Record<string, unknown>) {
					sent.push(m);
					return { messageId: "<fwd-1@household.test>" };
				},
			} as unknown as SendEmail;
			await runRouteForward(
				{ store, bucket: env.BLOBS, email: okEmail, sendEnabled: true, allowedSenders: OWN },
				{
					emailId,
					ruleId: "readwise-feed-senders",
					ruleName: "Readwise Feed",
					forwardTo: "feed@reader.example",
					dispose: "trash",
					tries: 0,
				},
			);
			expect(sent).toHaveLength(1);
			expect(sent[0]?.to).toEqual(["feed@reader.example"]);
			expect(sent[0]?.from).toEqual({ name: "Market Digest", email: "alex@household.test" });
			const headers = sent[0]?.headers as Record<string, string> | undefined;
			expect(headers?.["X-Courier-Auto-Forwarded"]).toBe("1");

			const mbsAfterOk = store
				.all<{ mailbox_id: string }>(
					"SELECT mailbox_id FROM email_mailbox WHERE email_id = ?",
					emailId,
				)
				.map((r) => r.mailbox_id);
			expect(mbsAfterOk).toEqual([trashId]);
			const ruleId = (created?.r1 as { id: string } | undefined)?.id;
			if (!ruleId) throw new Error("missing rule");
			const removed = await runRequest(
				{
					store: store.as("device:mac"),
					bucket: env.BLOBS,
					domain: "household.test",
					allowedSenders: OWN,
					sendEnabled: true,
					scheduled: () => {},
				},
				{
					using: ["urn:ietf:params:jmap:core", "https://alexmiller.net/jmap/settings"],
					methodCalls: [
						[
							"Setting/set",
							{
								accountId: "alex",
								destroy: [ruleId],
							},
							"s2",
						],
					],
				},
			);

			expect((removed.methodResponses as unknown[][])[0]?.[1]).toMatchObject({
				destroyed: [ruleId],
			});
			const pending = insertEmail(store, {
				blobId,
				receiptId: null,
				parsed,
				receivedAt: Date.now(),
				mailboxIds: [inboxId],
				keywords: [],
			});
			await runRouteForward(
				{ store, bucket: env.BLOBS, email: okEmail, sendEnabled: true, allowedSenders: OWN },
				{
					emailId: pending,
					ruleId: "readwise-feed-senders",
					ruleName: "Feed",
					forwardTo: READWISE_RULES[0]?.forwardTo ?? "",
					dispose: "trash",
				},
			);
			expect(sent).toHaveLength(1);
		});
	});
});
