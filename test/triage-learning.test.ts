// SPDX-License-Identifier: AGPL-3.0-only
// Triage learning loop tests (docs/extensions/triage.md):
// signals, TriageCorrection, sender priors, TriageSuggestion, on-server logistic models,
// chunked deterministic training, 3-day shadow promotion gate, soft-rule limits, and agent exclusion.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { rawKey, receiptKey } from "../src/account/blobs";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import type { Actor } from "../src/jmap/audit";
import { parseEmail } from "../src/mailcore";
import {
	applyModel,
	checkPromotionGate,
	type EvalMetrics,
	evaluateHoldout,
	extractFeatures,
	type HoldoutExample,
	LABEL_WEIGHTS,
	type ModelPair,
	predictCategory,
	predictImportance,
	serializeWeights,
	type TrainingExample,
	trainModels,
} from "../src/triage/model";
import { CATEGORIES, classifyDetailed } from "../src/triage/rules";
import {
	IGNORED_AFTER_MS,
	maybeCreateSuggestion,
	SIGNAL_KEEP_MS,
	SUGGESTION_SUPPRESS_MS,
	sweepIgnored,
} from "../src/triage/signals";
import {
	MIN_HOLDOUT_EMAILS,
	MIN_HOLDOUT_IMPORTANT,
	pruneRetiredModels,
	SHADOW_MAX_WAIT_MS,
	SHADOW_PERIOD_MS,
} from "../src/triage/train";
import { sha256Hex, ulid } from "../src/util/ids";

type Responses = [string, Record<string, unknown>, string][];
const USING = [
	"urn:ietf:params:jmap:core",
	"urn:ietf:params:jmap:mail",
	"urn:ietf:params:jmap:submission",
	"https://alexmiller.net/jmap/settings",
	"https://alexmiller.net/jmap/snooze",
	"https://alexmiller.net/jmap/triage",
];
const OWN = ["alex@household.test", "alex@second.test"];

function mime(headers: string[], body: string): Uint8Array {
	return new TextEncoder().encode(
		`${[...headers, "Content-Type: text/plain; charset=utf-8", "", body].join("\r\n")}\r\n`,
	);
}

function authed(from: string): string {
	const dom = from.split("@")[1] ?? "example.com";
	return `Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=${dom}`;
}

async function jmap(
	object: string,
	methodCalls: unknown[],
	actor: Actor = { kind: "owner" },
): Promise<Responses> {
	const r = await namedStub(env, object).jmap({ using: USING, methodCalls }, actor);
	return (JSON.parse(r.body) as { methodResponses: Responses }).methodResponses;
}

async function deliver(
	object: string,
	from: string,
	headers: string[],
	body: string,
	receivedAt = Date.now(),
): Promise<string> {
	const bytes = mime(
		[authed(from), `From: <${from}>`, "Date: Sat, 05 Dec 2026 10:00:00 +0000", ...headers],
		body,
	);
	const receiptId = ulid();
	const sha256 = await sha256Hex(bytes);
	await env.BLOBS.put(rawKey(receiptId), bytes, { sha256 });
	const record = {
		receiptId,
		accountId: "alex",
		receivedAt,
		mailFrom: from,
		rcptTo: "alex@household.test",
		source: "test",
		rawKey: rawKey(receiptId),
		size: bytes.length,
		sha256,
		authResults: null,
		forwardTo: null,
	};
	await env.BLOBS.put(receiptKey(receiptId), JSON.stringify(record));
	const stub = namedStub(env, object);
	await stub.recordReceipt(record);
	return (await stub.ingest(receiptId, parseEmail(bytes))).emailId as string;
}

async function mailboxIds(object: string): Promise<Record<string, string>> {
	const [, res] = (
		await jmap(object, [["Mailbox/get", { accountId: "alex", ids: null }, "m"]])
	)[0] as Responses[number];
	const out: Record<string, string> = {};
	for (const m of res.list as { id: string; role: string | null }[]) {
		if (m.role) out[m.role] = m.id;
	}
	return out;
}

describe("triage learning loop: signals", () => {
	it("records seen, flagged, snoozed, archived, trashed, replied, junk, notjunk, and ignored signals", async () => {
		const object = "tl-signals";
		const stub = namedStub(env, object);
		const boxes = await mailboxIds(object);

		const e1 = await deliver(
			object,
			"alice@friend.example",
			["To: alex@household.test", "Subject: Coffee?", "Message-ID: <sig-1@friend.example>"],
			"Want to grab coffee?",
		);
		const e2 = await deliver(
			object,
			"promo@store.example",
			["To: alex@household.test", "Subject: Big deal", "Message-ID: <sig-2@store.example>"],
			"Buy now",
		);
		const e3 = await deliver(
			object,
			"spammer@bad.example",
			["To: alex@household.test", "Subject: Free money", "Message-ID: <sig-3@bad.example>"],
			"Click here",
		);
		const e4 = await deliver(
			object,
			"bob@colleague.example",
			["To: alex@household.test", "Subject: Status?", "Message-ID: <sig-4@colleague.example>"],
			"Any status update?",
		);
		const e5 = await deliver(
			object,
			"later@partner.example",
			["To: alex@household.test", "Subject: Next week", "Message-ID: <sig-5@partner.example>"],
			"Let's chat next week",
		);

		// 1. seen + flagged + archived (read) on e1
		await jmap(object, [
			[
				"Email/set",
				{
					accountId: "alex",
					update: {
						[e1]: { "keywords/$seen": true, "keywords/$flagged": true },
					},
				},
				"u1",
			],
			[
				"Email/set",
				{
					accountId: "alex",
					update: {
						[e1]: { mailboxIds: { [boxes.archive as string]: true } },
					},
				},
				"u2",
			],
		]);

		// 2. trashed (unread) on e2
		await jmap(object, [
			[
				"Email/set",
				{
					accountId: "alex",
					update: {
						[e2]: { mailboxIds: { [boxes.trash as string]: true } },
					},
				},
				"u3",
			],
		]);

		// 3. junk then notjunk on e3
		await jmap(object, [
			[
				"Email/set",
				{
					accountId: "alex",
					update: {
						[e3]: {
							"keywords/$junk": true,
							mailboxIds: { [boxes.junk as string]: true },
						},
					},
				},
				"u4",
			],
			[
				"Email/set",
				{
					accountId: "alex",
					update: {
						[e3]: {
							"keywords/$junk": null,
							"keywords/$notjunk": true,
							mailboxIds: { [boxes.inbox as string]: true },
						},
					},
				},
				"u5",
			],
		]);

		// 4. replied on e4 (owner's authenticated reply arrives in the thread)
		await deliver(
			object,
			"alex@household.test",
			[
				"To: bob@colleague.example",
				"Subject: Re: Status?",
				"In-Reply-To: <sig-4@colleague.example>",
				"Message-ID: <sig-4-reply@household.test>",
			],
			"On it!",
		);

		// 5. snoozed on e5
		const [, got5] = (
			await jmap(object, [
				["Email/get", { accountId: "alex", ids: [e5], properties: ["threadId"] }, "g5"],
			])
		)[0] as Responses[number];
		const thread5 = ((got5.list as { threadId: string }[])[0] as { threadId: string }).threadId;
		const until = new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
		await jmap(object, [
			["Snooze/set", { accountId: "alex", create: { s1: { threadId: thread5, until } } }, "sn"],
		]);

		// 6. ignored: email received >7 days ago, never $seen, archived after 7 days -> sweepIgnored writes `ignored`
		const now = Date.now();
		const oldId = await deliver(
			object,
			"ignored@bulk.example",
			["To: alex@household.test", "Subject: Old digest", "Message-ID: <sig-old@bulk.example>"],
			"Digest",
			now - IGNORED_AFTER_MS - 86_400_000,
		);
		await jmap(object, [
			[
				"Email/set",
				{
					accountId: "alex",
					update: { [oldId]: { mailboxIds: { [boxes.archive as string]: true } } },
				},
				"u6",
			],
		]);
		await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, "alex");
			expect(sweepIgnored(store, now)).toBe(1);
			// Running again does not duplicate the ignored signal.
			expect(sweepIgnored(store, now)).toBe(0);
		});

		// Verify every signal kind was recorded accurately.
		const signals = await runInDurableObject(stub, async (_i, state) =>
			state.storage.sql
				.exec<{ email_id: string; kind: string; actor: string | null; value: string | null }>(
					"SELECT email_id, kind, actor, value FROM triage_signal ORDER BY rowid",
				)
				.toArray(),
		);
		const byEmail = (id: string) => signals.filter((s) => s.email_id === id);

		const e1Sigs = byEmail(e1);
		expect(e1Sigs.map((s) => s.kind)).toEqual(["seen", "flagged", "archived"]);
		expect(Number(e1Sigs[0]?.value)).toBeGreaterThanOrEqual(0);
		expect(e1Sigs[2]?.value).toBe("read");
		expect(e1Sigs[0]?.actor).toBe("owner");

		const e2Sigs = byEmail(e2);
		expect(e2Sigs.map((s) => [s.kind, s.value])).toEqual([["trashed", "unread"]]);

		const e3Sigs = byEmail(e3);
		expect(e3Sigs.map((s) => s.kind)).toEqual(["junk", "notjunk"]);

		const e4Sigs = byEmail(e4);
		expect(e4Sigs.map((s) => [s.kind, s.actor])).toEqual([["replied", "owner"]]);

		// Verify triage_sender counters for seen_fast (e1) and replied (e4).
		const stats = await runInDurableObject(stub, async (_i, state) =>
			state.storage.sql
				.exec<{ address: string; received: number; seen_fast: number; replied: number }>(
					"SELECT address, received, seen_fast, replied FROM triage_sender WHERE address IN ('alice@friend.example', 'bob@colleague.example') ORDER BY address",
				)
				.toArray(),
		);
		expect(stats).toEqual([
			{ address: "alice@friend.example", received: 1, seen_fast: 1, replied: 0 },
			{ address: "bob@colleague.example", received: 1, seen_fast: 0, replied: 1 },
		]);

		const e5Sigs = byEmail(e5);
		expect(e5Sigs.map((s) => s.kind)).toEqual(["snoozed"]);

		const oldSigs = byEmail(oldId);
		expect(oldSigs.map((s) => s.kind)).toContain("ignored");

		// Verify 365-day pruning by GC.
		await runInDurableObject(stub, async (_i, state) => {
			state.storage.sql.exec(
				"INSERT INTO triage_signal (email_id, kind, at, actor, value) VALUES (?, 'seen', ?, 'owner', '100')",
				"ancient",
				now - SIGNAL_KEEP_MS - 10_000,
			);
		});
		await stub.gc(now);
		const remainingAncient = await runInDurableObject(
			stub,
			async (_i, state) =>
				state.storage.sql
					.exec<{ n: number }>("SELECT COUNT(*) AS n FROM triage_signal WHERE email_id = 'ancient'")
					.one().n,
		);
		expect(remainingAncient).toBe(0);
	});
});

describe("triage learning loop: TriageCorrection and senderCategory rule", () => {
	it("supports email and sender scope, kind unsubscribed, immediate triage update, and senderCategory precedence", async () => {
		const object = "tl-corrections";
		const stub = namedStub(env, object);

		const e1 = await deliver(
			object,
			"updates@saas.example",
			["To: alex@household.test", "Subject: Monthly update", "Message-ID: <corr-1@saas.example>"],
			"Hello",
		);
		const stateBefore = (
			await jmap(object, [["Email/get", { accountId: "alex", ids: [], properties: ["id"] }, "s0"]])
		)[0]?.[1].state as string;

		// Email-scope correction updates category + importance immediately, sets $important, appends Email change.
		const [, setRes] = (
			await jmap(object, [
				[
					"TriageCorrection/set",
					{
						accountId: "alex",
						create: {
							c1: {
								emailId: e1,
								category: "dev",
								importance: "high",
								scope: "email",
							},
						},
					},
					"tc1",
				],
			])
		)[0] as Responses[number];
		const c1Id = ((setRes.created as Record<string, { id: string }>).c1 as { id: string }).id;
		expect(c1Id).toBeTruthy();

		// Create-only: update and destroy are refused.
		const [, mutRes] = (
			await jmap(object, [
				[
					"TriageCorrection/set",
					{
						accountId: "alex",
						update: { [c1Id]: {} },
						destroy: [c1Id],
					},
					"tc-mut",
				],
			])
		)[0] as Responses[number];
		expect((mutRes.notUpdated as Record<string, { type: string }>)[c1Id]?.type).toBe("forbidden");
		expect((mutRes.notDestroyed as Record<string, { type: string }>)[c1Id]?.type).toBe("forbidden");

		const [, got1] = (
			await jmap(object, [
				["Email/get", { accountId: "alex", ids: [e1], properties: ["triage", "keywords"] }, "g1"],
			])
		)[0] as Responses[number];
		const em1 = (
			got1.list as { triage: Record<string, unknown>; keywords: Record<string, boolean> }[]
		)[0];
		expect(em1?.triage).toMatchObject({ category: "dev", importance: "high" });
		expect(em1?.keywords.$important).toBe(true);

		const [, ch] = (
			await jmap(object, [["Email/changes", { accountId: "alex", sinceState: stateBefore }, "ch"]])
		)[0] as Responses[number];
		expect(ch.updated).toContain(e1);

		// Sender-scope correction writes Setting `triage.senderCategory`, which applies before GitHub!
		const ghId = await deliver(
			object,
			"notifications@github.com",
			[
				"To: alex@household.test",
				"Subject: [o/r] Issue #1",
				"X-GitHub-Reason: subscribed",
				"Message-ID: <o/r/issues/1@github.com>",
			],
			"body",
		);
		await jmap(object, [
			[
				"TriageCorrection/set",
				{
					accountId: "alex",
					create: {
						c2: {
							emailId: ghId,
							category: "newsletter",
							scope: "sender",
						},
					},
				},
				"tc2",
			],
		]);

		// Verify Setting `triage.senderCategory` was written.
		const [, settings] = (
			await jmap(object, [["Setting/get", { accountId: "alex", ids: null }, "sg"]])
		)[0] as Responses[number];
		const sc = (settings.list as { key: string; value: Record<string, string> }[]).find(
			(s) => s.key === "triage.senderCategory",
		);
		expect(sc?.value["notifications@github.com"]).toBe("newsletter");

		// A new GitHub email now hits the senderCategory rule (after overrides, before GitHub).
		const ghId2 = await deliver(
			object,
			"notifications@github.com",
			[
				"To: alex@household.test",
				"Subject: [o/r] Issue #2",
				"X-GitHub-Reason: review_requested",
				"Message-ID: <o/r/issues/2@github.com>",
			],
			"body",
		);
		const [, gotGh2] = (
			await jmap(object, [
				["Email/get", { accountId: "alex", ids: [ghId2], properties: ["triage"] }, "ggh2"],
			])
		)[0] as Responses[number];
		expect((gotGh2.list as { triage: Record<string, unknown> }[])[0]?.triage).toMatchObject({
			category: "newsletter",
			importance: "low",
			reason: "sender category",
		});

		// `kind: "unsubscribed"` logs to triage_correction with actor.
		await jmap(object, [
			[
				"TriageCorrection/set",
				{
					accountId: "alex",
					create: { c3: { emailId: e1, kind: "unsubscribed", scope: "email" } },
				},
				"tc3",
			],
		]);
		const rows = await runInDurableObject(stub, async (_i, state) =>
			state.storage.sql
				.exec<{ corrected: string; category: string | null; actor: string | null }>(
					"SELECT corrected, category, actor FROM triage_correction ORDER BY id",
				)
				.toArray(),
		);
		expect(rows).toEqual([
			{ corrected: "important", category: "dev", actor: "owner" },
			{ corrected: "category", category: "newsletter", actor: "owner" },
			{ corrected: "unsubscribed", category: null, actor: "owner" },
		]);
	});
});

describe("triage learning loop: per-sender priors and TriageSuggestion", () => {
	it("records trashed-unread priors without auto-nagging structural sender rules, and suppresses explicit suggestions for 90 days on dismiss", async () => {
		const object = "tl-suggest-trash";
		const stub = namedStub(env, object);
		const boxes = await mailboxIds(object);

		const ids: string[] = [];
		for (let i = 0; i < 5; i++) {
			ids.push(
				await deliver(
					object,
					"spammy@brand.example",
					[
						"To: alex@household.test",
						`Subject: Offer ${i}`,
						`Message-ID: <brand-${i}@brand.example>`,
					],
					"Special offer",
				),
			);
		}
		for (const id of ids) {
			await jmap(object, [
				[
					"Email/set",
					{
						accountId: "alex",
						update: { [id]: { mailboxIds: { [boxes.trash as string]: true } } },
					},
					"tr",
				],
			]);
		}

		// Verify triage_sender counters are still tracked for the adaptive model.
		const sender = await runInDurableObject(stub, async (_i, state) =>
			state.storage.sql
				.exec<{ received: number; trashed_unread: number }>(
					"SELECT received, trashed_unread FROM triage_sender WHERE address = 'spammy@brand.example'",
				)
				.one(),
		);
		expect(sender).toEqual({ received: 5, trashed_unread: 5 });

		// No auto-generated structural sender suggestion (adaptive per-message learning handles it).
		const [, autoS] = (
			await jmap(object, [["TriageSuggestion/get", { accountId: "alex", ids: null }, "sg0"]])
		)[0] as Responses[number];
		expect(autoS.list).toEqual([]);

		// Direct maybeCreateSuggestion + dismiss still enforces the 90-day suppression window.
		const createdId = await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, "alex");
			return store.tx(() =>
				maybeCreateSuggestion(
					store,
					"spammy@brand.example",
					"marketing",
					"low",
					"Last 5 trashed unread",
					Date.now(),
				),
			);
		});
		expect(createdId).toBeTruthy();

		const [, dest] = (
			await jmap(object, [
				["TriageSuggestion/set", { accountId: "alex", destroy: [createdId as string] }, "sd"],
			])
		)[0] as Responses[number];
		expect(dest.destroyed).toEqual([createdId]);

		const suppressed = await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, "alex");
			return store.tx(() =>
				maybeCreateSuggestion(
					store,
					"spammy@brand.example",
					"marketing",
					"low",
					"Last 5 trashed unread",
					Date.now(),
				),
			);
		});
		expect(suppressed).toBeNull();

		// After 90 days have passed, the same suggestion may be created again.
		const recreated = await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, "alex");
			return store.tx(() =>
				maybeCreateSuggestion(
					store,
					"spammy@brand.example",
					"marketing",
					"low",
					"Last 5 trashed unread",
					Date.now() + SUGGESTION_SUPPRESS_MS + 1000,
				),
			);
		});
		expect(recreated).toBeTruthy();
	});

	it("learns per-message corrections without auto-nagging sender rules and keeps newsletters without a destination", async () => {
		const object = "tl-suggest-agree";
		const boxes = await mailboxIds(object);
		const ids: string[] = [];
		for (let i = 0; i < 3; i++) {
			ids.push(
				await deliver(
					object,
					"editor@digest.example",
					[
						"To: alex@household.test",
						`Subject: Digest #${i}`,
						`Message-ID: <dig-${i}@digest.example>`,
					],
					"Hello",
				),
			);
		}
		for (const id of ids) {
			await jmap(object, [
				[
					"TriageCorrection/set",
					{
						accountId: "alex",
						create: { c: { emailId: id, category: "newsletter", scope: "email" } },
					},
					"tc",
				],
			]);
		}
		// Adaptive learning does not nag with structural sender-wide rules.
		const [, gotS] = (
			await jmap(object, [["TriageSuggestion/get", { accountId: "alex", ids: null }, "sg"]])
		)[0] as Responses[number];
		expect(gotS.list).toEqual([]);

		// No matching destination: preserve the original.
		const [, gotEmails] = (
			await jmap(object, [
				["Email/get", { accountId: "alex", ids, properties: ["mailboxIds", "triage"] }, "eg"],
			])
		)[0] as Responses[number];
		for (const em of gotEmails.list as {
			mailboxIds: Record<string, boolean>;
			triage: { category: string };
		}[]) {
			expect(em.triage.category).toBe("newsletter");
			expect(em.mailboxIds[boxes.inbox as string]).toBe(true);
			expect(em.mailboxIds[boxes.trash as string]).toBeUndefined();
		}

		// Explicit sender-scope correction still sets triage.senderCategory when requested.
		await jmap(object, [
			[
				"TriageCorrection/set",
				{
					accountId: "alex",
					create: {
						accept: { emailId: ids[2] as string, category: "newsletter", scope: "sender" },
					},
				},
				"acc",
			],
		]);
		const [, afterAccept] = (
			await jmap(object, [["TriageSuggestion/get", { accountId: "alex", ids: null }, "sg2"]])
		)[0] as Responses[number];
		expect(afterAccept.list).toEqual([]);
	});
});

describe("triage learning loop: model training, determinism, and soft-rule limits", () => {
	function makeParsed(from: string, subject: string, extraHeaders: string[] = []) {
		return parseEmail(
			mime(
				[
					authed(from),
					`From: <${from}>`,
					"To: alex@household.test",
					`Subject: ${subject}`,
					"Date: Sat, 05 Dec 2026 10:00:00 +0000",
					...extraHeaders,
				],
				"body",
			),
		);
	}

	it("trains deterministically and learns synthetic labels", () => {
		const mktIdx = CATEGORIES.indexOf("marketing");
		const perIdx = CATEGORIES.indexOf("person");
		const examples: TrainingExample[] = [];
		for (let i = 0; i < 20; i++) {
			const mkt = makeParsed("deals@shop.example", `Exclusive offer ${i} for you`);
			examples.push({
				features: extractFeatures({
					parsed: mkt,
					own: OWN,
					ruleReason: "unknown sender",
				}),
				impLabel: 0,
				impWeight: 1.0,
				catLabel: mktIdx,
				catWeight: 1.0,
			});
			const per = makeParsed("founder@startup.example", `Quick sync about Q${(i % 4) + 1} plan`);
			examples.push({
				features: extractFeatures({
					parsed: per,
					own: OWN,
					ruleReason: "unknown sender",
				}),
				impLabel: 1,
				impWeight: 1.0,
				catLabel: perIdx,
				catWeight: 1.0,
			});
		}

		const run1 = trainModels(examples, { seed: 42, epochs: 15, batchSize: 16 });
		const run2 = trainModels(examples, { seed: 42, epochs: 15, batchSize: 16 });
		expect(run1.importance).toEqual(run2.importance);
		expect(run1.category).toEqual(run2.category);

		// Verify learned predictions on held-out synthetic samples.
		const testMkt = extractFeatures({
			parsed: makeParsed("deals@shop.example", "Exclusive offer 999 for you"),
			own: OWN,
			ruleReason: "unknown sender",
		});
		const testPer = extractFeatures({
			parsed: makeParsed("founder@startup.example", "Quick sync about Q2 plan"),
			own: OWN,
			ruleReason: "unknown sender",
		});

		const mktCat = predictCategory(run1.category, testMkt);
		expect(mktCat.category).toBe("marketing");
		expect(mktCat.probability).toBeGreaterThanOrEqual(0.8);
		expect(predictImportance(run1.importance, testMkt)).toBeLessThanOrEqual(0.2);

		const perCat = predictCategory(run1.category, testPer);
		expect(perCat.category).toBe("person");
		expect(perCat.probability).toBeGreaterThanOrEqual(0.8);
		expect(predictImportance(run1.importance, testPer)).toBeGreaterThanOrEqual(0.9);
	});

	it("never overrides hard rules, and raises to high only at >= 0.9 with a recent reply/important correction", () => {
		// Train a model that strongly predicts marketing/high for test senders.
		const mktIdx = CATEGORIES.indexOf("marketing");
		const ghParsed = makeParsed("notifications@github.com", "[o/r] Fix bug", [
			"X-GitHub-Reason: mention",
		]);
		const softParsed = makeParsed("vip@newcontact.example", "Urgent board note");

		const ghFeatures = extractFeatures({
			parsed: ghParsed,
			own: OWN,
			ruleReason: "GitHub: mention",
		});
		const softFeatures = extractFeatures({
			parsed: softParsed,
			own: OWN,
			ruleReason: "unknown sender",
		});

		const examples: TrainingExample[] = [];
		for (let i = 0; i < 30; i++) {
			examples.push({
				features: ghFeatures,
				impLabel: 0,
				impWeight: 1.0,
				catLabel: mktIdx,
				catWeight: 1.0,
			});
			examples.push({
				features: softFeatures,
				impLabel: 1,
				impWeight: 1.0,
				catLabel: mktIdx,
				catWeight: 1.0,
			});
		}
		const trained = trainModels(examples, { epochs: 20, batchSize: 16 });
		const models: ModelPair = { version: 1, ...trained };

		// Hard rule (GitHub mention): model MUST NOT touch it.
		const ghBase = classifyDetailed({
			parsed: ghParsed,
			authFrom: "notifications@github.com",
			contact: false,
			override: null,
		});
		expect(ghBase.soft).toBe(false);
		const ghApplied = applyModel(ghBase, ghFeatures, models, true);
		expect(ghApplied.verdict).toEqual(ghBase.verdict);
		expect(ghApplied.modelVersion).toBeNull();

		// Hard rule (known contact): model MUST NOT touch it.
		const contactBase = classifyDetailed({
			parsed: softParsed,
			authFrom: "vip@newcontact.example",
			contact: true,
			override: null,
		});
		expect(contactBase.soft).toBe(false);
		expect(applyModel(contactBase, softFeatures, models, true).modelVersion).toBeNull();

		// Hard rule (senderCategory): model MUST NOT touch it.
		const scBase = classifyDetailed({
			parsed: softParsed,
			authFrom: "vip@newcontact.example",
			contact: false,
			override: null,
			senderCategory: "pitch",
		});
		expect(scBase.soft).toBe(false);
		expect(applyModel(scBase, softFeatures, models, true).modelVersion).toBeNull();

		// Soft rule (unknown sender): category changes to marketing (>=0.8),
		// importance raises to high ONLY when senderEligibleForHigh is true!
		const softBase = classifyDetailed({
			parsed: softParsed,
			authFrom: "vip@newcontact.example",
			contact: false,
			override: null,
		});
		expect(softBase.soft).toBe(true);

		const withoutEligibility = applyModel(softBase, softFeatures, models, false);
		expect(withoutEligibility.verdict.category).toBe("marketing");
		expect(withoutEligibility.verdict.importance).toBe("low");
		expect(withoutEligibility.verdict.reason).toMatch(/^learned: marketing \([01]\.\d{2}\)$/);
		expect(withoutEligibility.modelVersion).toBe(1);

		const withEligibility = applyModel(softBase, softFeatures, models, true);
		expect(withEligibility.verdict.importance).toBe("high");
		expect(withEligibility.modelVersion).toBe(1);
	});

	it("evaluates promotion gate rules accurately (promote vs retire)", () => {
		const base: EvalMetrics = {
			importantPrecision: 1.0,
			importantRecall: 0.95,
			laneAccuracy: 0.85,
			categoryAccuracy: 0.8,
			tp: 19,
			fp: 0,
			fn: 1,
			tn: 80,
			laneCorrect: 85,
			laneTotal: 100,
			catCorrect: 80,
			catTotal: 100,
			total: 100,
			importantCount: 20,
		};
		// Precision unchanged, recall drops 1 pt (<= 2), lane accuracy improves -> promote!
		expect(
			checkPromotionGate(base, {
				...base,
				importantRecall: 0.94,
				laneAccuracy: 0.9,
				laneCorrect: 90,
			}).promote,
		).toBe(true);
		// Precision drops -> retire!
		expect(
			checkPromotionGate(base, {
				...base,
				importantPrecision: 0.95,
				laneAccuracy: 0.95,
			}).promote,
		).toBe(false);
		// Recall drops > 2 points -> retire!
		expect(
			checkPromotionGate(base, {
				...base,
				importantRecall: 0.92,
				laneAccuracy: 0.95,
			}).promote,
		).toBe(false);
		// Lane accuracy does not improve -> retire!
		expect(checkPromotionGate(base, { ...base, laneAccuracy: 0.85 }).promote).toBe(false);
	});

	it("computes weighted holdout metrics across explicit and implicit signal weights", () => {
		const mk = (
			id: string,
			ruleCat: "person" | "marketing",
			ruleImp: "high" | "normal" | "low",
			labelCategory: "person" | "marketing" | null,
			labelCategoryWeight: number,
			labelImportance: "high" | "low" | null,
			labelImportanceWeight: number,
		): HoldoutExample => ({
			emailId: id,
			sender: `${id}@example.com`,
			subject: `Subject ${id}`,
			ruleVerdict: {
				category: ruleCat,
				importance: ruleImp,
				reason: "unknown sender",
				rollupKey: null,
			},
			soft: true,
			features: [],
			senderEligibleForHigh: false,
			labelCategory,
			labelCategoryWeight,
			labelImportance,
			labelImportanceWeight,
		});

		const holdout: HoldoutExample[] = [
			// Explicit (1.0): rule predicted person/normal, label marketing/low -> lane miss, TN=1.0
			mk(
				"e1",
				"person",
				"normal",
				"marketing",
				LABEL_WEIGHTS.explicit,
				"low",
				LABEL_WEIGHTS.explicit,
			),
			// Replied (0.8): rule predicted person/high, label person/high -> lane hit (0.8), TP=0.8
			mk("e2", "person", "high", "person", LABEL_WEIGHTS.replied, "high", LABEL_WEIGHTS.replied),
			// Trashed unread (0.6): rule predicted person/high, label low -> FP=0.6
			mk("e3", "person", "high", null, 0, "low", LABEL_WEIGHTS.trashedUnread),
			// Seen fast (0.3): rule predicted person/normal, label high -> FN=0.3
			mk("e4", "person", "normal", null, 0, "high", LABEL_WEIGHTS.seenFast),
			// Ignored (0.3): rule predicted marketing/low, label low -> TN+=0.3
			mk("e5", "marketing", "low", null, 0, "low", LABEL_WEIGHTS.ignored),
		];

		const editorial = evaluateHoldout(
			[
				{
					...mk("editorial", "marketing", "low", "marketing", 1, null, 0),
					labelCategory: "newsletter",
				},
			],
			null,
		);
		expect(editorial.metrics.laneAccuracy).toBe(0);
		expect(editorial.confusion).toEqual({ newsletters: { marketing: 1 } });

		const res = evaluateHoldout(holdout, null);
		expect(res.metrics.total).toBe(5);
		expect(res.metrics.importantCount).toBe(2);
		expect(res.metrics.tp).toBeCloseTo(0.8, 6);
		expect(res.metrics.fp).toBeCloseTo(0.6, 6);
		expect(res.metrics.fn).toBeCloseTo(0.3, 6);
		expect(res.metrics.tn).toBeCloseTo(1.3, 6);
		expect(res.metrics.importantPrecision).toBeCloseTo(0.8 / 1.4, 6);
		expect(res.metrics.importantRecall).toBeCloseTo(0.8 / 1.1, 6);
		expect(res.metrics.laneCorrect).toBeCloseTo(0.8, 6);
		expect(res.metrics.laneTotal).toBeCloseTo(1.8, 6);
		expect(res.metrics.laneAccuracy).toBeCloseTo(0.8 / 1.8, 6);
		expect(res.metrics.categoryAccuracy).toBeCloseTo(0.8 / 1.8, 6);
	});
});

describe("triage learning loop: end-to-end training, shadow gate, chunking, and agent exclusion", () => {
	it("uses only opted-in agent categories outside the holdout and retains their actor", async () => {
		const object = "tl-agent-labels";
		const stub = namedStub(env, object);
		const id = await stub.agentKeyCreate("Sorter", "token", "cid.access");
		const actor: Actor = {
			kind: "agent",
			clientId: `key:${id}`,
			grantId: `key:${id}`,
			clientName: "Sorter",
			tool: "jmap",
		};
		const now = Date.now();
		const message = (n: number, days: number) =>
			deliver(
				object,
				"sorter@example.com",
				["To: alex@household.test", `Subject: Sort ${n}`, `Message-ID: <sort-${n}@example.com>`],
				"body",
				now - days * 86400000,
			);
		const old = await message(1, 30),
			recent = await message(2, 1),
			ordinary = await message(3, 30);
		const label = (emailId: string, trainCategory = true) => ({
			emailId,
			category: "marketing",
			trainCategory,
		});
		const correct = (create: Record<string, unknown>) =>
			jmap(object, [["TriageCorrection/set", { accountId: "alex", create }, "c"]], actor);
		expect((await correct({ old: label(old) }))[0]?.[1]).toMatchObject({
			notCreated: { old: { type: "forbidden" } },
		});
		await jmap(object, [
			[
				"Setting/set",
				{
					accountId: "alex",
					create: { g: { key: "server.triageAgents", value: { [id]: ["train"] } } },
				},
				"s",
			],
		]);
		expect(
			(
				await correct({ old: label(old), recent: label(recent), ordinary: label(ordinary, false) })
			)[0]?.[1],
		).toMatchObject({
			created: { old: expect.anything(), recent: expect.anything(), ordinary: expect.anything() },
		});
		const rows = await runInDurableObject(stub, async (_i, state) =>
			state.storage.sql
				.exec("SELECT actor,train_category FROM triage_correction WHERE email_id = ?", old)
				.toArray(),
		);
		expect(rows).toEqual([{ actor: `agent:key:${id}`, train_category: 1 }]);
		expect(await stub.trainTriage({ now, reschedule: false })).toMatchObject({
			trainCount: 1,
			holdoutCount: 0,
		});
	});
	it("excludes agent actions from training labels and sender counters", async () => {
		const object = "tl-agent-drop";
		const stub = namedStub(env, object);
		const boxes = await mailboxIds(object);
		const now = Date.now();
		const trainAt = now - 30 * 86_400_000;

		const e1 = await deliver(
			object,
			"agent-target@example.com",
			["To: alex@household.test", "Subject: Test email", "Message-ID: <ag-1@example.com>"],
			"body",
			trainAt,
		);
		const agentActor: Actor = {
			kind: "agent",
			clientId: "claude-test",
			clientName: "Claude",
			tool: "update_emails",
			grantId: "g-tl-agent",
		};
		// Agent marks seen, trashes unread, and creates a TriageCorrection.
		await jmap(
			object,
			[
				[
					"Email/set",
					{
						accountId: "alex",
						update: { [e1]: { mailboxIds: { [boxes.trash as string]: true } } },
					},
					"u1",
				],
				[
					"TriageCorrection/set",
					{
						accountId: "alex",
						create: {
							c1: { emailId: e1, category: "marketing", importance: "low", scope: "email" },
						},
					},
					"tc1",
				],
			],
			agentActor,
		);

		// Signals and corrections ARE recorded with the agent's actor string...
		const sig = await runInDurableObject(stub, async (_i, state) =>
			state.storage.sql
				.exec<{ actor: string }>("SELECT actor FROM triage_signal WHERE email_id = ?", e1)
				.one(),
		);
		expect(sig.actor).toBe("agent:claude-test");

		// ...but triage_sender counters are NOT incremented by agent actions...
		const sender = await runInDurableObject(stub, async (_i, state) =>
			state.storage.sql
				.exec<{ trashed_unread: number; corrected_to: string }>(
					"SELECT trashed_unread, corrected_to FROM triage_sender WHERE address = 'agent-target@example.com'",
				)
				.one(),
		);
		expect(sender.trashed_unread).toBe(0);
		expect(sender.corrected_to).toBe("{}");

		// ...and training sees 0 examples because agent actors are dropped!
		const res = await stub.trainTriage({ now, reschedule: false });
		expect(res.action).toBe("no-data");
		expect(res.trainCount).toBe(0);
	});

	it("trains in shadow, records shadow verdicts, promotes when gate passes, and retires when gate fails", async () => {
		const object = "tl-gate-e2e";
		const stub = namedStub(env, object);
		const now = Date.now();
		const trainTime = now - 30 * 86_400_000; // older than 14d holdout
		const holdoutTime = now - 2 * 86_400_000; // inside 14d holdout (never trained on)

		// Deliver 16 training emails from two unknown senders (soft rule `unknown sender` -> person/normal),
		// explicitly corrected to `marketing` vs `person`.
		for (let i = 0; i < 8; i++) {
			const mktId = await deliver(
				object,
				"updates@stealth-promo.example",
				[
					"To: alex@household.test",
					`Subject: Weekly roundup ${i}`,
					`Message-ID: <tr-m-${i}@stealth-promo.example>`,
				],
				"body",
				trainTime,
			);
			const perId = await deliver(
				object,
				"jane@realperson.example",
				[
					"To: alex@household.test",
					`Subject: Lunch next week ${i}`,
					`Message-ID: <tr-p-${i}@realperson.example>`,
				],
				"body",
				trainTime,
			);
			await runInDurableObject(stub, async (_i, state) => {
				state.storage.sql.exec(
					`INSERT INTO triage_correction (email_id, importance, corrected, category, rules_version, at, actor)
					 VALUES (?, 'normal', 'not-important', 'marketing', 3, ?, 'owner')`,
					mktId,
					trainTime,
				);
				state.storage.sql.exec(
					`INSERT INTO triage_correction (email_id, importance, corrected, category, rules_version, at, actor)
					 VALUES (?, 'normal', 'not-important', 'person', 3, ?, 'owner')`,
					perId,
					trainTime,
				);
			});
		}

		// Deliver a weighted 14-day holdout (>= 30 labeled emails and >= 5 Important, never trained on):
		// - 4 explicit `marketing` corrections (weight 1.0) where rules misclassify as `person` (other lane)
		// - 6 `replied` signals (weight 0.8, person / Important) -> meets >= 5 Important
		// - 10 `trashed` unread signals (weight 0.6, not-important)
		// - 5 `seen` fast signals (weight 0.3, Important)
		// - 5 `ignored` signals (weight 0.3, not-important)
		// Total: 30 labeled emails, 11 Important.
		for (let i = 0; i < 4; i++) {
			const hId = await deliver(
				object,
				"updates@stealth-promo.example",
				[
					"To: alex@household.test",
					`Subject: Weekly roundup holdout ${i}`,
					`Message-ID: <ho-m-${i}@stealth-promo.example>`,
				],
				"body",
				holdoutTime,
			);
			await runInDurableObject(stub, async (_i, state) => {
				state.storage.sql.exec(
					`INSERT INTO triage_correction (email_id, importance, corrected, category, rules_version, at, actor)
					 VALUES (?, 'normal', 'not-important', 'marketing', 3, ?, 'owner')`,
					hId,
					holdoutTime,
				);
			});
		}
		for (let i = 0; i < 6; i++) {
			const hId = await deliver(
				object,
				"jane@realperson.example",
				[
					"To: alex@household.test",
					`Subject: Lunch next week holdout ${i}`,
					`Message-ID: <ho-r-${i}@realperson.example>`,
				],
				"body",
				holdoutTime,
			);
			await runInDurableObject(stub, async (_i, state) => {
				state.storage.sql.exec(
					`INSERT INTO triage_signal (email_id, kind, at, actor, value)
					 VALUES (?, 'replied', ?, 'owner', NULL)`,
					hId,
					holdoutTime + 1000,
				);
			});
		}
		for (let i = 0; i < 10; i++) {
			const hId = await deliver(
				object,
				"updates@stealth-promo.example",
				[
					"To: alex@household.test",
					`Subject: Weekly roundup trashed ${i}`,
					`Message-ID: <ho-t-${i}@stealth-promo.example>`,
				],
				"body",
				holdoutTime,
			);
			await runInDurableObject(stub, async (_i, state) => {
				state.storage.sql.exec(
					`INSERT INTO triage_signal (email_id, kind, at, actor, value)
					 VALUES (?, 'trashed', ?, 'owner', 'unread')`,
					hId,
					holdoutTime + 1000,
				);
			});
		}
		for (let i = 0; i < 5; i++) {
			const hId = await deliver(
				object,
				"jane@realperson.example",
				[
					"To: alex@household.test",
					`Subject: Lunch quick read ${i}`,
					`Message-ID: <ho-s-${i}@realperson.example>`,
				],
				"body",
				holdoutTime,
			);
			await runInDurableObject(stub, async (_i, state) => {
				state.storage.sql.exec(
					`INSERT INTO triage_signal (email_id, kind, at, actor, value)
					 VALUES (?, 'seen', ?, 'owner', '60000')`,
					hId,
					holdoutTime + 60_000,
				);
			});
		}
		for (let i = 0; i < 5; i++) {
			const hId = await deliver(
				object,
				"updates@stealth-promo.example",
				[
					"To: alex@household.test",
					`Subject: Weekly roundup ignored ${i}`,
					`Message-ID: <ho-i-${i}@stealth-promo.example>`,
				],
				"body",
				holdoutTime,
			);
			await runInDurableObject(stub, async (_i, state) => {
				state.storage.sql.exec(
					`INSERT INTO triage_signal (email_id, kind, at, actor, value)
					 VALUES (?, 'ignored', ?, 'owner', NULL)`,
					hId,
					holdoutTime + 1000,
				);
			});
		}

		// 1. Run training with tiny budget to prove chunked continuation via job table works.
		const step1 = await stub.trainTriage({
			now,
			budgetMs: 0,
			epochs: 12,
			batchSize: 8,
			reschedule: false,
		});
		expect(step1.action).toBe("continued");
		// Drain continuation jobs through the DO alarm.
		for (let i = 0; i < 30; i++) {
			const ran = await runDurableObjectAlarm(stub);
			if (!ran) break;
		}

		// Model v1 should now be in `shadow` state!
		const shadowRows = await runInDurableObject(stub, async (_i, state) =>
			state.storage.sql
				.exec<{ version: number; kind: string; state: string; weights: ArrayBuffer }>(
					"SELECT version, kind, state, weights FROM triage_model ORDER BY version, kind",
				)
				.toArray(),
		);
		expect(shadowRows.map(({ version, kind, state }) => ({ version, kind, state }))).toEqual([
			{ version: 1, kind: "category", state: "shadow" },
			{ version: 1, kind: "importance", state: "shadow" },
		]);
		// Verify chunked training produced identical weights to single-pass training with the same seed.
		const singlePassWeights = await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, "alex");
			store.run("DELETE FROM triage_model");
			const { runTriageTrain } = await import("../src/triage/train");
			runTriageTrain(store, OWN, "household.test", {
				now,
				budgetMs: 60_000,
				epochs: 12,
				batchSize: 8,
				reschedule: false,
			});
			return state.storage.sql
				.exec<{ kind: string; weights: ArrayBuffer }>(
					"SELECT kind, weights FROM triage_model ORDER BY kind",
				)
				.toArray();
		});
		expect(new Uint8Array(shadowRows[0]?.weights as ArrayBuffer)).toEqual(
			new Uint8Array(singlePassWeights[0]?.weights as ArrayBuffer),
		);
		expect(new Uint8Array(shadowRows[1]?.weights as ArrayBuffer)).toEqual(
			new Uint8Array(singlePassWeights[1]?.weights as ArrayBuffer),
		);

		// 2. While in shadow (< 3 days), new mail keeps rule verdict AND records a shadow verdict.
		const duringShadow = await deliver(
			object,
			"updates@stealth-promo.example",
			[
				"To: alex@household.test",
				"Subject: Weekly roundup live check",
				"Message-ID: <sh-1@stealth-promo.example>",
			],
			"body",
			now + 3_600_000,
		);
		const [, gotDuring] = (
			await jmap(object, [
				["Email/get", { accountId: "alex", ids: [duringShadow], properties: ["triage"] }, "gd"],
			])
		)[0] as Responses[number];
		expect((gotDuring.list as { triage: Record<string, unknown> }[])[0]?.triage).toMatchObject({
			category: "person",
			reason: "unknown sender",
		});
		const shadowLog = await runInDurableObject(stub, async (_i, state) =>
			state.storage.sql
				.exec<{ model_version: number; category: string }>(
					"SELECT model_version, category FROM triage_shadow WHERE email_id = ?",
					duringShadow,
				)
				.one(),
		);
		expect(shadowLog).toEqual({ model_version: 1, category: "marketing" });

		// Before 3 days, trainTriage keeps waiting in shadow.
		const waiting = await stub.trainTriage({ now: now + 86_400_000, reschedule: false });
		expect(waiting.action).toBe("shadow-waiting");

		// 3. After 3 days, promotion gate runs and promotes v1 to `live`!
		const promoted = await stub.trainTriage({
			now: now + SHADOW_PERIOD_MS + 1000,
			reschedule: false,
		});
		expect(promoted.action).toBe("promoted");
		expect(promoted.liveVersion).toBe(1);
		expect(promoted.reportId).toBeTruthy();

		// New mail from `updates@stealth-promo.example` is now classified as `marketing` by the live model!
		const afterLive = await deliver(
			object,
			"updates@stealth-promo.example",
			[
				"To: alex@household.test",
				"Subject: Weekly roundup after live",
				"Message-ID: <lv-1@stealth-promo.example>",
			],
			"body",
			now + SHADOW_PERIOD_MS + 2000,
		);
		const [, gotLive] = (
			await jmap(object, [
				["Email/get", { accountId: "alex", ids: [afterLive], properties: ["triage"] }, "gl"],
			])
		)[0] as Responses[number];
		const liveTriage = (gotLive.list as { triage: Record<string, unknown> }[])[0]?.triage;
		expect(liveTriage?.category).toBe("marketing");
		expect(liveTriage?.importance).toBe("low");
		expect(liveTriage?.modelVersion).toBe(1);
		expect(Number(liveTriage?.modelProb)).toBeGreaterThanOrEqual(0.8);
		expect(String(liveTriage?.reason)).toMatch(/^learned: marketing \([01]\.\d{2}\)$/);

		// 4. A shadow model that does NOT improve lane accuracy over live is retired!
		const badTime = now + SHADOW_PERIOD_MS + 5000;
		await runInDurableObject(stub, async (_i, state) => {
			// Insert an untrained v2 shadow model (same or worse accuracy than live v1).
			const zImp = serializeWeights(new Float32Array((1 << 14) + 1));
			const zCat = serializeWeights(new Float32Array(CATEGORIES.length * ((1 << 14) + 1)));
			state.storage.sql.exec(
				`INSERT INTO triage_model (version, kind, weights, metrics, state, created_at)
				 VALUES (2, 'importance', ?, '{}', 'shadow', ?), (2, 'category', ?, '{}', 'shadow', ?)`,
				zImp,
				badTime,
				zCat,
				badTime,
			);
		});
		const retired = await stub.trainTriage({
			now: badTime + SHADOW_PERIOD_MS + 1000,
			reschedule: false,
		});
		expect(retired.action).toBe("retired");
		expect(retired.liveVersion).toBe(1);

		// 5. TriageReport is readable via JMAP, includes versions/metrics/confusion/topMisses, and no body text.
		const [, reports] = (
			await jmap(object, [
				[
					"TriageReport/query",
					{ accountId: "alex", sort: [{ property: "created", isAscending: false }], limit: 5 },
					"rq",
				],
				[
					"TriageReport/get",
					{
						accountId: "alex",
						"#ids": { resultOf: "rq", name: "TriageReport/query", path: "/ids" },
					},
					"rg",
				],
			])
		)[1] as Responses[number];
		const repList = reports.list as Record<string, unknown>[];
		expect(repList.length).toBeGreaterThanOrEqual(2);
		const latest = repList[0] as Record<string, unknown>;
		expect(latest.gateDecision).toBe("retired");
		expect(latest.liveVersion).toBe(1);
		expect(latest.evaluatedVersion).toBe(2);
		expect(latest.confusion).toBeTruthy();
		expect(Array.isArray(latest.topMisses)).toBe(true);
		const misses = latest.topMisses as Record<string, unknown>[];
		const miss = misses.find((m) => m.sender === "updates@stealth-promo.example");
		expect(miss).toMatchObject({
			sender: "updates@stealth-promo.example",
			predicted: { category: "person" },
			label: { category: "marketing" },
		});
		for (const m of misses) expect("body" in m).toBe(false);
	});

	it("preserves owner and device per-email category and unsubscribed corrections across re-triage and live model, but not agent corrections", async () => {
		const object = "tl-cat-protect";
		const stub = namedStub(env, object);
		const now = Date.now();

		// Deliver four soft-rule emails from `updates@stealth-promo.example` (rules -> person/normal).
		const eOwner = await deliver(
			object,
			"updates@stealth-promo.example",
			[
				"To: alex@household.test",
				"Subject: Weekly roundup owner",
				"Message-ID: <cp-1@stealth-promo.example>",
			],
			"body",
			now,
		);
		const eMulti = await deliver(
			object,
			"updates@stealth-promo.example",
			[
				"To: alex@household.test",
				"Subject: Weekly roundup multi",
				"Message-ID: <cp-2@stealth-promo.example>",
			],
			"body",
			now,
		);
		const eUnsub = await deliver(
			object,
			"updates@stealth-promo.example",
			[
				"To: alex@household.test",
				"Subject: Weekly roundup unsub",
				"Message-ID: <cp-3@stealth-promo.example>",
			],
			"body",
			now,
		);
		const eAgent = await deliver(
			object,
			"updates@stealth-promo.example",
			[
				"To: alex@household.test",
				"Subject: Weekly roundup agent",
				"Message-ID: <cp-4@stealth-promo.example>",
			],
			"body",
			now,
		);

		const deviceActor: Actor = {
			kind: "device",
			clientId: "courier-mac",
			clientName: "Courier Mac",
			grantId: "g-tl-device",
		};
		const agentActor: Actor = {
			kind: "agent",
			clientId: "claude-test",
			clientName: "Claude",
			tool: "triage_correct",
			grantId: "g-tl-agent",
		};

		// 1. Owner corrects eOwner -> dev; later an agent tries to change it to newsletter.
		await jmap(object, [
			[
				"TriageCorrection/set",
				{ accountId: "alex", create: { c1: { emailId: eOwner, category: "dev", scope: "email" } } },
				"tc1",
			],
		]);
		await jmap(
			object,
			[
				[
					"TriageCorrection/set",
					{
						accountId: "alex",
						create: { c1a: { emailId: eOwner, category: "newsletter", scope: "email" } },
					},
					"tc1a",
				],
			],
			agentActor,
		);

		// 2. Owner corrects eMulti -> dev, then device corrects eMulti -> pitch (latest owner/device wins).
		await jmap(object, [
			[
				"TriageCorrection/set",
				{ accountId: "alex", create: { c2: { emailId: eMulti, category: "dev", scope: "email" } } },
				"tc2",
			],
		]);
		await jmap(
			object,
			[
				[
					"TriageCorrection/set",
					{
						accountId: "alex",
						create: { c2b: { emailId: eMulti, category: "pitch", scope: "email" } },
					},
					"tc2b",
				],
			],
			deviceActor,
		);

		// 3. Device records `kind: "unsubscribed"` on eUnsub (category becomes marketing).
		await jmap(
			object,
			[
				[
					"TriageCorrection/set",
					{
						accountId: "alex",
						create: { c3: { emailId: eUnsub, kind: "unsubscribed", scope: "email" } },
					},
					"tc3",
				],
			],
			deviceActor,
		);

		// 4. Only an agent corrects eAgent -> dev (no protection).
		await jmap(
			object,
			[
				[
					"TriageCorrection/set",
					{
						accountId: "alex",
						create: { c4: { emailId: eAgent, category: "dev", scope: "email" } },
					},
					"tc4",
				],
			],
			agentActor,
		);

		// Install a live model strongly predicting `marketing` for `updates@stealth-promo.example`
		// (and `newsletter` would also be overridden on soft rules).
		const mktIdx = CATEGORIES.indexOf("marketing");
		const parsedPromo = parseEmail(
			mime(
				[
					authed("updates@stealth-promo.example"),
					"From: <updates@stealth-promo.example>",
					"To: alex@household.test",
					"Subject: Weekly roundup live",
					"Date: Sat, 05 Dec 2026 10:00:00 +0000",
				],
				"body",
			),
		);
		const featPromo = extractFeatures({
			parsed: parsedPromo,
			own: OWN,
			ruleReason: "unknown sender",
		});
		const trained = trainModels(
			Array.from({ length: 30 }, () => ({
				features: featPromo,
				impLabel: 0 as const,
				impWeight: 1.0,
				catLabel: mktIdx,
				catWeight: 1.0,
			})),
			{ epochs: 20, batchSize: 16 },
		);
		await runInDurableObject(stub, async (_i, state) => {
			state.storage.sql.exec(
				`INSERT INTO triage_model (version, kind, weights, metrics, state, created_at)
				 VALUES (1, 'importance', ?, '{}', 'live', ?), (1, 'category', ?, '{}', 'live', ?)`,
				serializeWeights(trained.importance),
				now,
				serializeWeights(trained.category),
				now,
			);
			// Also lower rules_version on eOwner so we exercise rules-bump re-triage too.
			state.storage.sql.exec("UPDATE triage SET rules_version = 1 WHERE email_id = ?", eOwner);
		});

		// Forced re-triage runs rules + live model over every Inbox email.
		await stub.startRetriage(true);
		await runDurableObjectAlarm(stub);

		const [, got] = (
			await jmap(object, [
				[
					"Email/get",
					{ accountId: "alex", ids: [eOwner, eMulti, eUnsub, eAgent], properties: ["triage"] },
					"g",
				],
			])
		)[0] as Responses[number];
		const byId = new Map(
			(got.list as { id: string; triage: Record<string, unknown> }[]).map((e) => [e.id, e.triage]),
		);

		// Owner correction wins over live model and over later agent correction; reason stays `corrected`.
		expect(byId.get(eOwner)).toMatchObject({ category: "dev", reason: "corrected" });
		expect(byId.get(eOwner)?.modelVersion).toBeUndefined();

		// Latest owner/device correction (device -> pitch) wins over earlier owner -> dev and live model.
		expect(byId.get(eMulti)).toMatchObject({ category: "pitch", reason: "corrected" });
		expect(byId.get(eMulti)?.modelVersion).toBeUndefined();

		// Unsubscribed (device) keeps category `marketing` and reason `corrected` (not overwritten by rules/model).
		expect(byId.get(eUnsub)).toMatchObject({ category: "marketing", reason: "corrected" });
		expect(byId.get(eUnsub)?.modelVersion).toBeUndefined();

		// Agent-only correction gets NO protection: live model overwrote it to `marketing`.
		expect(byId.get(eAgent)?.category).toBe("marketing");
		expect(byId.get(eAgent)?.modelVersion).toBe(1);
		expect(String(byId.get(eAgent)?.reason)).toMatch(/^learned: marketing \([01]\.\d{2}\)$/);
	});

	it("prunes retired triage_model rows beyond the last 2 retired versions while keeping live, shadow, and TriageReports", async () => {
		const object = "tl-prune-models";
		const stub = namedStub(env, object);
		const now = Date.now();
		const zImp = serializeWeights(new Float32Array((1 << 14) + 1));
		const zCat = serializeWeights(new Float32Array(CATEGORIES.length * ((1 << 14) + 1)));

		// Seed retired v1..v4, live v5, shadow v6, plus TriageReports for v1 and v2.
		await runInDurableObject(stub, async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const { writeObject, utcDate } = await import("../src/jmap/objects");
			store.tx(() => {
				for (const [ver, st] of [
					[1, "retired"],
					[2, "retired"],
					[3, "retired"],
					[4, "retired"],
					[5, "live"],
					[6, "shadow"],
				] as const) {
					store.run(
						`INSERT INTO triage_model (version, kind, weights, metrics, state, created_at)
						 VALUES (?, 'importance', ?, '{}', ?, ?), (?, 'category', ?, '{}', ?, ?)`,
						ver,
						zImp,
						st,
						now + ver * 1000,
						ver,
						zCat,
						st,
						now + ver * 1000,
					);
				}
				for (const ver of [1, 2]) {
					writeObject(
						store,
						"TriageReport",
						{
							id: `rep-v${ver}`,
							createdAt: utcDate(now + ver * 1000),
							rulesVersion: 3,
							liveVersion: null,
							shadowVersion: null,
							evaluatedVersion: ver,
							gateDecision: "retired",
							gateReason: "test",
							trainCount: 10,
							holdoutCount: 30,
							metrics: {},
							confusion: {},
							topMisses: [],
						},
						"c",
					);
				}
			});
		});

		// Run pruning via daily gc (which calls pruneRetiredModels in a transaction).
		await stub.gc(now + 10_000);

		const kept = await runInDurableObject(stub, async (_i, state) =>
			state.storage.sql
				.exec<{ version: number; kind: string; state: string }>(
					"SELECT version, kind, state FROM triage_model ORDER BY version, kind",
				)
				.toArray(),
		);
		// v1 and v2 deleted; v3, v4 (last 2 retired), v5 (live), and v6 (shadow) kept.
		expect(kept).toEqual([
			{ version: 3, kind: "category", state: "retired" },
			{ version: 3, kind: "importance", state: "retired" },
			{ version: 4, kind: "category", state: "retired" },
			{ version: 4, kind: "importance", state: "retired" },
			{ version: 5, kind: "category", state: "live" },
			{ version: 5, kind: "importance", state: "live" },
			{ version: 6, kind: "category", state: "shadow" },
			{ version: 6, kind: "importance", state: "shadow" },
		]);

		// TriageReports for pruned versions v1 and v2 remain intact.
		const [, reps] = (
			await jmap(object, [
				["TriageReport/get", { accountId: "alex", ids: ["rep-v1", "rep-v2"] }, "rg"],
			])
		)[0] as Responses[number];
		expect(
			(reps.list as { evaluatedVersion: number }[]).map((r) => r.evaluatedVersion).sort(),
		).toEqual([1, 2]);

		// Calling pruneRetiredModels directly when already <= 2 retired deletes 0 versions.
		const deletedAgain = await runInDurableObject(stub, async (_i, state) =>
			pruneRetiredModels(new Store(state.storage, "alex")),
		);
		expect(deletedAgain).toBe(0);

		// Verify the deletes were journaled in a closed transaction.
		const journalDeletes = await runInDurableObject(stub, async (_i, state) =>
			state.storage.sql
				.exec<{ stmt: string; tx_end: number }>(
					"SELECT stmt, tx_end FROM journal WHERE stmt LIKE 'DELETE FROM triage_model%' ORDER BY id",
				)
				.toArray(),
		);
		expect(journalDeletes).toHaveLength(2);
		expect(journalDeletes.at(-1)?.tx_end).toBe(1);
	});

	it("keeps shadow waiting nightly when holdout is below minimum (30 labeled / 5 Important) and retires after 14 days", async () => {
		const object = "tl-min-holdout";
		const stub = namedStub(env, object);
		const now = Date.now();
		const trainTime = now - 30 * 86_400_000;
		const holdoutTime = now - 1 * 86_400_000;

		// Seed training emails (>14 days old) so a shadow model trains cleanly.
		for (let i = 0; i < 12; i++) {
			const mId = await deliver(
				object,
				"updates@stealth-promo.example",
				[
					"To: alex@household.test",
					`Subject: Weekly roundup ${i}`,
					`Message-ID: <mh-tr-m-${i}@stealth-promo.example>`,
				],
				"body",
				trainTime,
			);
			const pId = await deliver(
				object,
				"jane@realperson.example",
				[
					"To: alex@household.test",
					`Subject: Quick chat ${i}`,
					`Message-ID: <mh-tr-p-${i}@realperson.example>`,
				],
				"body",
				trainTime,
			);
			await runInDurableObject(stub, async (_i, state) => {
				state.storage.sql.exec(
					`INSERT INTO triage_correction (email_id, importance, corrected, category, rules_version, at, actor)
					 VALUES (?, 'normal', 'not-important', 'marketing', 3, ?, 'owner'),
					        (?, 'normal', 'important', 'person', 3, ?, 'owner')`,
					mId,
					trainTime,
					pId,
					trainTime,
				);
			});
		}

		// Seed only 10 holdout emails (including 4 Important) — fails BOTH >= 30 and >= 5.
		for (let i = 0; i < 4; i++) {
			const hId = await deliver(
				object,
				"jane@realperson.example",
				[
					"To: alex@household.test",
					`Subject: Quick chat ho ${i}`,
					`Message-ID: <mh-ho-r-${i}@realperson.example>`,
				],
				"body",
				holdoutTime,
			);
			await runInDurableObject(stub, async (_i, state) => {
				state.storage.sql.exec(
					"INSERT INTO triage_signal (email_id, kind, at, actor, value) VALUES (?, 'replied', ?, 'owner', NULL)",
					hId,
					holdoutTime + 1000,
				);
			});
		}
		for (let i = 0; i < 6; i++) {
			const hId = await deliver(
				object,
				"updates@stealth-promo.example",
				[
					"To: alex@household.test",
					`Subject: Weekly roundup ho ${i}`,
					`Message-ID: <mh-ho-t-${i}@stealth-promo.example>`,
				],
				"body",
				holdoutTime,
			);
			await runInDurableObject(stub, async (_i, state) => {
				state.storage.sql.exec(
					"INSERT INTO triage_signal (email_id, kind, at, actor, value) VALUES (?, 'trashed', ?, 'owner', 'unread')",
					hId,
					holdoutTime + 1000,
				);
			});
		}

		// Train v1 -> enters shadow at `now`.
		const trained = await stub.trainTriage({ now, reschedule: false });
		expect(trained.action).toBe("shadow-started");
		expect(trained.shadowVersion).toBe(1);
		// Verify the 10 holdout emails were NOT included in training.
		expect(trained.trainCount).toBe(24);
		expect(trained.holdoutCount).toBe(10);

		// Day 4 (>= 3 days, < 14 days): holdout is 10/30, 4/5 -> shadow stays waiting and writes report.
		const day4 = await stub.trainTriage({
			now: now + SHADOW_PERIOD_MS + 86_400_000,
			reschedule: false,
		});
		expect(day4.action).toBe("shadow-waiting");
		expect(day4.shadowVersion).toBe(1);
		expect(day4.reportId).toBeTruthy();

		const [, rep4] = (
			await jmap(object, [["TriageReport/get", { accountId: "alex", ids: [day4.reportId] }, "r4"]])
		)[0] as Responses[number];
		const r4 = (rep4.list as Record<string, unknown>[])[0] as Record<string, unknown>;
		expect(r4.gateDecision).toBe("shadow-waiting");
		expect(String(r4.gateReason)).toContain(`10/${MIN_HOLDOUT_EMAILS}`);
		expect(String(r4.gateReason)).toContain(`4/${MIN_HOLDOUT_IMPORTANT}`);

		// Add 20 more non-Important holdout emails -> total is 30/30, but Important is still 4/5!
		for (let i = 6; i < 26; i++) {
			const hId = await deliver(
				object,
				"updates@stealth-promo.example",
				[
					"To: alex@household.test",
					`Subject: Weekly roundup ho ${i}`,
					`Message-ID: <mh-ho-t-${i}@stealth-promo.example>`,
				],
				"body",
				now + SHADOW_PERIOD_MS + 2 * 86_400_000,
			);
			await runInDurableObject(stub, async (_i, state) => {
				state.storage.sql.exec(
					"INSERT INTO triage_signal (email_id, kind, at, actor, value) VALUES (?, 'trashed', ?, 'owner', 'unread')",
					hId,
					now + SHADOW_PERIOD_MS + 2 * 86_400_000 + 1000,
				);
			});
		}
		const day6 = await stub.trainTriage({
			now: now + SHADOW_PERIOD_MS + 3 * 86_400_000,
			reschedule: false,
		});
		expect(day6.action).toBe("shadow-waiting");
		expect(day6.shadowVersion).toBe(1);
		expect(day6.holdoutCount).toBe(30);

		// Day 14+ (>= SHADOW_MAX_WAIT_MS): minimum still not met -> retires with `retired-insufficient-holdout`.
		const day14 = await stub.trainTriage({
			now: now + SHADOW_MAX_WAIT_MS + 1000,
			reschedule: false,
		});
		expect(day14.action).toBe("retired");
		expect(day14.shadowVersion).toBeNull();
		expect(day14.liveVersion).toBeNull();

		const [, rep14] = (
			await jmap(object, [
				["TriageReport/get", { accountId: "alex", ids: [day14.reportId] }, "r14"],
			])
		)[0] as Responses[number];
		const r14 = (rep14.list as Record<string, unknown>[])[0] as Record<string, unknown>;
		expect(r14.gateDecision).toBe("retired-insufficient-holdout");
		expect(String(r14.gateReason)).toContain("14 days");

		const modelStates = await runInDurableObject(stub, async (_i, state) =>
			state.storage.sql
				.exec<{ version: number; state: string }>(
					"SELECT DISTINCT version, state FROM triage_model ORDER BY version",
				)
				.toArray(),
		);
		expect(modelStates).toEqual([{ version: 1, state: "retired" }]);

		// Now train v2 at day 15: enters shadow, waits at day 18 (< 30), then receives enough
		// weighted labels by day 19 (>= 30 labeled & >= 5 Important) and resolves cleanly!
		const t2 = now + 15 * 86_400_000;
		const tr2 = await stub.trainTriage({ now: t2, reschedule: false });
		expect(tr2.action).toBe("shadow-started");
		expect(tr2.shadowVersion).toBe(2);

		const wait2 = await stub.trainTriage({ now: t2 + SHADOW_PERIOD_MS + 1000, reschedule: false });
		expect(wait2.action).toBe("shadow-waiting");

		const freshHo = t2 + SHADOW_PERIOD_MS + 3_600_000;
		for (let i = 0; i < 6; i++) {
			const hId = await deliver(
				object,
				"jane@realperson.example",
				[
					"To: alex@household.test",
					`Subject: Quick chat fresh ${i}`,
					`Message-ID: <mh-f-r-${i}@realperson.example>`,
				],
				"body",
				freshHo,
			);
			await runInDurableObject(stub, async (_i, state) => {
				state.storage.sql.exec(
					"INSERT INTO triage_signal (email_id, kind, at, actor, value) VALUES (?, 'replied', ?, 'owner', NULL)",
					hId,
					freshHo + 1000,
				);
			});
		}
		for (let i = 0; i < 6; i++) {
			const hId = await deliver(
				object,
				"updates@stealth-promo.example",
				[
					"To: alex@household.test",
					`Subject: Weekly roundup fresh ${i}`,
					`Message-ID: <mh-f-m-${i}@stealth-promo.example>`,
				],
				"body",
				freshHo,
			);
			await runInDurableObject(stub, async (_i, state) => {
				state.storage.sql.exec(
					`INSERT INTO triage_correction (email_id, importance, corrected, category, rules_version, at, actor)
					 VALUES (?, 'normal', 'not-important', 'marketing', 3, ?, 'owner')`,
					hId,
					freshHo + 1000,
				);
			});
		}
		// Combined with the 20 trashed-unread holdout emails from day 5 (within 14d of day 18 + 2h),
		// total is 32 >= 30 and Important is 6 >= 5 -> promotes!
		const resolved = await stub.trainTriage({ now: freshHo + 3_600_000, reschedule: false });
		expect(resolved.action).toBe("promoted");
		expect(resolved.liveVersion).toBe(2);
		expect(resolved.holdoutCount).toBeGreaterThanOrEqual(MIN_HOLDOUT_EMAILS);
	});

	it("moving a high-importance thread to a category split clears $important across the thread", async () => {
		const object = "split-move-demote";
		const stub = namedStub(env, object);
		const id1 = await deliver(
			object,
			"orders@cometeer.example",
			[
				"To: alex@household.test",
				"Subject: Out for delivery!",
				"Message-ID: <m1@cometeer.example>",
			],
			"Your coffee is arriving.",
			1_780_000_000_000,
		);
		const id2 = await deliver(
			object,
			"orders@cometeer.example",
			[
				"To: alex@household.test",
				"Subject: Re: Out for delivery!",
				"Message-ID: <m2@cometeer.example>",
				"In-Reply-To: <m1@cometeer.example>",
			],
			"Delivered at front door.",
			1_780_000_060_000,
		);
		// Force both messages to high importance + $important.
		await runInDurableObject(stub, async (_i, state) => {
			for (const id of [id1, id2]) {
				state.storage.sql.exec("UPDATE triage SET importance = 'high' WHERE email_id = ?", id);
				state.storage.sql.exec(
					"INSERT OR IGNORE INTO email_keyword (email_id, keyword) VALUES (?, '$important')",
					id,
				);
			}
		});
		// Client moves thread to Commerce (`category: "transactional"`, no explicit `importance`).
		await jmap(object, [
			[
				"TriageCorrection/set",
				{
					accountId: "alex",
					create: { c1: { emailId: id2, category: "transactional", scope: "email" } },
				},
				"c",
			],
		]);
		const res = await jmap(object, [
			[
				"Email/get",
				{ accountId: "alex", ids: [id1, id2], properties: ["keywords", "triage"] },
				"g",
			],
		]);
		const [, got] = res[0] as Responses[number];
		const list = (
			got as {
				list: {
					id: string;
					keywords: Record<string, boolean>;
					triage: { importance: string; category: string };
				}[];
			}
		).list;
		const byId = Object.fromEntries(list.map((e) => [e.id, e]));
		expect(byId[id2]?.triage.category).toBe("transactional");
		expect(byId[id2]?.triage.importance).toBe("normal");
		expect(byId[id2]?.keywords.$important).toBeUndefined();
		expect(byId[id1]?.keywords.$important).toBeUndefined();
	});
});
