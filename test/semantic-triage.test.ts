// SPDX-License-Identifier: AGPL-3.0-only
// Tests for Cloudflare Workers AI ZDR decision models:
// 1. Embeddings (`@cf/baai/bge-base-en-v1.5`) + semantic kNN generalization from user corrections
// 2. Fail-closed privacy veto (never embeds second.test or sign-in codes)
// 3. Cross-encoder reranker (`@cf/baai/bge-reranker-base`) scoring for MarketingDigest highlights

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { acceptMessage } from "../src/ingest/accept";
import { CAP_CORE, CAP_MAIL, CAP_SETTINGS, CAP_TRIAGE } from "../src/jmap/protocol";
import { parseEmail } from "../src/mailcore";
import {
	type AiRunFn,
	cosineInt16,
	EMBEDDING_MODEL,
	embedAndStoreEmail,
	generateMarketingDigest,
	isEmbeddingEligible,
	quantizeEmbedding,
	RERANKER_MODEL,
	runTriageEmbed,
} from "../src/triage";
import { recordSignal } from "../src/triage/signals";
import { configuredSettings } from "./starterFixtures";

const enc = (s: string) => new TextEncoder().encode(s);
const USING = [CAP_CORE, CAP_MAIL, CAP_SETTINGS, CAP_TRIAGE];

function pass(domain: string): string {
	return `Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=${domain}; spf=pass`;
}

function mime(headers: string[], body = "Hello there.\r\n"): Uint8Array {
	return enc(`${headers.join("\r\n")}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`);
}

async function deliver(
	object: string,
	headers: string[],
	opts: { mailFrom: string; rcptTo?: string; body?: string },
): Promise<string> {
	const bytes = mime(headers, opts.body);
	const rec = await acceptMessage({ ...env, ACCOUNT_OBJECT: object } as unknown as Env, bytes, {
		mailFrom: opts.mailFrom,
		rcptTo: opts.rcptTo ?? "alex@household.test",
		source: "test",
		authResults: null,
		forwardTo: null,
	});
	const out = await namedStub(env, object).ingest(rec.receiptId, parseEmail(bytes));
	return out.emailId as string;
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

describe("ZDR Workers AI decision models (embeddings kNN + cross-encoder reranker)", () => {
	it("quantizes embeddings accurately and computes cosine similarity", () => {
		const a = quantizeEmbedding([1, 0, 0, 0]);
		const b = quantizeEmbedding([0.9, 0.1, 0, 0]);
		const c = quantizeEmbedding([0, 1, 0, 0]);
		expect(cosineInt16(a, a)).toBeCloseTo(1, 3);
		expect(cosineInt16(a, b)).toBeGreaterThan(0.98);
		expect(cosineInt16(a, c)).toBeCloseTo(0, 3);
	});

	it("enforces fail-closed privacy veto on triage.privateDomains and sign-in codes before embedding", async () => {
		const object = "semantic-veto-1";
		const stub = namedStub(env, object);

		await jmap(object, [
			[
				"Setting/set",
				{
					accountId: "alex",
					create: { p1: { key: "triage.privateDomains", value: ["secret.example"] } },
				},
				"set-priv",
			],
		]);

		const privateId = await deliver(
			object,
			[
				pass("founder.example"),
				"From: Founder <alex@founder.example>",
				"To: alex@secret.example",
				"Subject: Q4 confidential update",
				"Message-ID: <priv-sem-1@founder.example>",
				"Date: Mon, 07 Dec 2026 10:00:00 +0000",
			],
			{ mailFrom: "alex@founder.example", rcptTo: "alex@secret.example" },
		);

		const secondaryId = await deliver(
			object,
			[
				pass("founder.example"),
				"From: Founder <alex@founder.example>",
				"To: alex@second.test",
				"Subject: Q4 portfolio update",
				"Message-ID: <secondary-sem-1@founder.example>",
				"Date: Mon, 07 Dec 2026 10:00:30 +0000",
			],
			{ mailFrom: "alex@founder.example", rcptTo: "alex@second.test" },
		);

		const codeId = await deliver(
			object,
			[
				pass("login.app.example"),
				"From: Security <noreply@login.app.example>",
				"To: alex@household.test",
				"Subject: Your login verification code is 492817",
				"Message-ID: <code-sem-1@login.app.example>",
				"Date: Mon, 07 Dec 2026 10:01:00 +0000",
			],
			{
				mailFrom: "noreply@login.app.example",
				body: "Your one-time verification code is 492817.",
			},
		);

		const normalId = await deliver(
			object,
			[
				pass("buildbot.dev.example"),
				"From: BuildBot <ci@buildbot.dev.example>",
				"To: alex@household.test",
				"Subject: Deployment finished for service-api",
				"Message-ID: <norm-sem-1@buildbot.dev.example>",
				"Date: Mon, 07 Dec 2026 10:02:00 +0000",
			],
			{ mailFrom: "ci@buildbot.dev.example", body: "Build #412 succeeded in 18s." },
		);

		const checks = await runInDurableObject(stub, async (_inst, state) => {
			const store = new Store(state.storage, "alex");
			return {
				priv: isEmbeddingEligible(store, privateId),
				secondary: isEmbeddingEligible(store, secondaryId),
				code: isEmbeddingEligible(store, codeId),
				norm: isEmbeddingEligible(store, normalId),
			};
		});

		expect(checks.priv).toMatchObject({ eligible: false, reason: "private domain" });
		expect(checks.secondary.eligible).toBe(true);
		expect(checks.code.eligible).toBe(false);
		expect(checks.norm.eligible).toBe(true);
	});

	it("generalizes a user lane correction semantically to a brand-new sender via kNN", async () => {
		const object = "semantic-knn-1";
		await jmap(object, [
			["Setting/set", { accountId: "alex", create: configuredSettings }, "configure"],
		]);
		const stub = namedStub(env, object);

		// 1. Anchor email that Alex explicitly corrects to `dev`.
		const anchorId = await deliver(
			object,
			[
				pass("pipeline.ci.example"),
				"From: Pipeline <notify@pipeline.ci.example>",
				"To: alex@household.test",
				"Subject: Container image build completed",
				"Message-ID: <sem-anchor-1@pipeline.ci.example>",
				"Date: Mon, 07 Dec 2026 09:00:00 +0000",
			],
			{ mailFrom: "notify@pipeline.ci.example", body: "Image tag v1.4.2 pushed to registry." },
		);
		await jmap(object, [
			[
				"TriageCorrection/set",
				{
					accountId: "alex",
					create: { c1: { emailId: anchorId, category: "dev", scope: "email" } },
				},
				"tc",
			],
		]);

		// 2. Brand-new sender with similar CI/deploy content (initially soft-triaged as other/transactional).
		const newDevId = await deliver(
			object,
			[
				pass("runner.cloud.example"),
				"From: Cloud Runner <bot@runner.cloud.example>",
				"To: alex@household.test",
				"Subject: Staging rollout succeeded",
				"Message-ID: <sem-new-dev@runner.cloud.example>",
				"Date: Mon, 07 Dec 2026 10:00:00 +0000",
			],
			{ mailFrom: "bot@runner.cloud.example", body: "Service container rollout healthy." },
		);

		// 3. Unrelated email (orthogonal vector) should NOT be moved to `dev`.
		const unrelatedId = await deliver(
			object,
			[
				pass("bakery.local.example"),
				"From: Local Bakery <hello@bakery.local.example>",
				"To: alex@household.test",
				"Subject: Sourdough schedule this Saturday",
				"Message-ID: <sem-bakery@bakery.local.example>",
				"Date: Mon, 07 Dec 2026 10:05:00 +0000",
			],
			{ mailFrom: "hello@bakery.local.example", body: "Fresh loaves available at 8am." },
		);

		const mockAi: AiRunFn = {
			async run(model, inputs) {
				expect(model).toBe(EMBEDDING_MODEL);
				const text = ((inputs.text as string[])[0] ?? "").toLowerCase();
				if (text.includes("container") || text.includes("rollout") || text.includes("build")) {
					return { data: [[0.95, 0.25, 0.05, 0.0]] };
				}
				return { data: [[0.0, 0.0, 0.1, 0.99]] };
			},
		};

		const result = await runInDurableObject(stub, async (_inst, state) => {
			const store = new Store(state.storage, "alex");
			const anchorVec = await embedAndStoreEmail(store, mockAi, anchorId);
			const corrCount = store.one<{ n: number }>("SELECT COUNT(*) AS n FROM triage_correction")?.n;
			const embCount = store.one<{ n: number }>("SELECT COUNT(*) AS n FROM email_embedding")?.n;
			// Run triage-embed on the two new emails.
			const updatedDev = await runTriageEmbed(store, mockAi, { emailId: newDevId, apply: true });
			const updatedBakery = await runTriageEmbed(store, mockAi, {
				emailId: unrelatedId,
				apply: true,
			});
			const devTr = store.one<{ category: string; importance: string; reason: string }>(
				"SELECT category, importance, reason FROM triage WHERE email_id = ?",
				newDevId,
			);
			const bakeryTr = store.one<{ category: string; reason: string }>(
				"SELECT category, reason FROM triage WHERE email_id = ?",
				unrelatedId,
			);
			return {
				anchorLen: anchorVec?.length ?? 0,
				corrCount,
				embCount,
				updatedDev,
				updatedBakery,
				devTr,
				bakeryTr,
			};
		});

		expect(result).toMatchObject({
			updatedDev: true,
			updatedBakery: false,
			devTr: { category: "dev" },
		});
		expect(result.devTr?.reason).toMatch(/^semantic: dev/);
		expect(result.bakeryTr?.category).not.toBe("dev");
	});

	it("uses bge-reranker-base to boost topic-relevant marketing highlights even when LLM is unavailable", async () => {
		const object = "semantic-rerank-1";
		await jmap(object, [
			["Setting/set", { accountId: "alex", create: configuredSettings }, "configure"],
		]);
		const stub = namedStub(env, object);

		const pastBikeId = await deliver(
			object,
			[
				pass("promo.bikes.example"),
				"From: Bike Shop <offers@promo.bikes.example>",
				"To: alex@household.test",
				"Subject: Titanium gravel bike review",
				"List-Unsubscribe: <https://promo.bikes.example/unsub>",
				"Message-ID: <rr-past@promo.bikes.example>",
				"Date: Fri, 04 Dec 2026 10:00:00 +0000",
			],
			{ mailFrom: "offers@promo.bikes.example" },
		);

		const newCyclingBrandId = await deliver(
			object,
			[
				pass("promo.newvelo.example"),
				"From: New Velo <offers@promo.newvelo.example>",
				"To: alex@household.test",
				"Subject: Ultralight bikepacking bags launch",
				"List-Unsubscribe: <https://promo.newvelo.example/unsub>",
				"Message-ID: <rr-newvelo@promo.newvelo.example>",
				"Date: Mon, 07 Dec 2026 10:00:00 +0000",
			],
			{ mailFrom: "offers@promo.newvelo.example" },
		);

		const randomPromoId = await deliver(
			object,
			[
				pass("promo.mattress.example"),
				"From: Mattress World <offers@promo.mattress.example>",
				"To: alex@household.test",
				"Subject: Memorial day mattress blowout",
				"List-Unsubscribe: <https://promo.mattress.example/unsub>",
				"Message-ID: <rr-mattress@promo.mattress.example>",
				"Date: Mon, 07 Dec 2026 10:01:00 +0000",
			],
			{ mailFrom: "offers@promo.mattress.example" },
		);

		const mockAi: AiRunFn = {
			async run(model, inputs) {
				if (model === RERANKER_MODEL) {
					const contexts = (inputs.contexts as { text: string }[]) ?? [];
					return {
						response: contexts.map((ctx, id) => ({
							id,
							score: ctx.text.toLowerCase().includes("bikepacking") ? 0.91 : 0.12,
						})),
					};
				}
				// Simulate LLM returning unparseable output so reranker-powered fallback runs.
				return { response: "" };
			},
		};

		const digest = await runInDurableObject(stub, async (_inst, state) => {
			const store = new Store(state.storage, "alex");
			const now = Date.now();
			recordSignal(store, pastBikeId, "seen", "1000", now - 3600_000, "owner");
			return generateMarketingDigest(store, mockAi, ["alex@household.test"], { now });
		});

		const highlights = (digest?.highlights as { emailId: string; reason: string }[]) ?? [];
		expect(highlights.some((h) => h.emailId === newCyclingBrandId)).toBe(true);
		expect(highlights.some((h) => h.emailId === randomPromoId)).toBe(false);
		expect(highlights.find((h) => h.emailId === newCyclingBrandId)?.reason).toContain(
			"Matches topics",
		);
	});

	it("disambiguates mixed senders (Bloomberg newsletter vs promo vs login code) and auto-routes AI-detected newsletters", async () => {
		const object = "semantic-mixed-sender";
		await jmap(object, [
			["Setting/set", { accountId: "alex", create: configuredSettings }, "configure"],
		]);
		const stub = namedStub(env, object);

		// Configure a Readwise newsletter routing rule.
		const srRes = await jmap(object, [
			[
				"Setting/set",
				{
					accountId: "alex",
					create: {
						rr: {
							key: "server.routingRules",
							value: [
								{
									id: "rw-nl",
									name: "Readwise Newsletters",
									enabled: true,
									categories: ["newsletter"],
									onlyNewsletters: true,
									forwardTo: "feed@reader.example",
									dispose: "trash",
								},
							],
						},
					},
				},
				"sr",
			],
		]);
		expect((srRes.get("sr")?.created as Record<string, unknown> | undefined)?.rr).toBeDefined();

		// 1. Train one mixed-sender newsletter (initially landing in Other/Transactional) and one promo from the SAME sender.
		const nlTrainId = await deliver(
			object,
			[
				pass("mixedbrand.example"),
				"From: Mixed Brand <noreply@mixedbrand.example>",
				"To: alex@household.test",
				"Subject: Evening Briefing: Fed holds rates",
				"Message-ID: <bb-nl-train@mixedbrand.example>",
				"Date: Mon, 07 Dec 2026 09:00:00 +0000",
			],
			{ mailFrom: "noreply@mixedbrand.example", body: "Top stories from markets today." },
		);
		const mktTrainId = await deliver(
			object,
			[
				pass("mixedbrand.example"),
				"From: Mixed Brand <noreply@mixedbrand.example>",
				"To: alex@household.test",
				"Subject: Save 50% on Digital today",
				"List-Unsubscribe: <https://mixedbrand.example/unsub>",
				"Message-ID: <bb-mkt-train@mixedbrand.example>",
				"Date: Mon, 07 Dec 2026 09:05:00 +0000",
			],
			{ mailFrom: "noreply@mixedbrand.example", body: "Limited time subscription offer." },
		);

		await jmap(object, [
			[
				"TriageCorrection/set",
				{
					accountId: "alex",
					create: {
						c1: { emailId: nlTrainId, category: "newsletter", scope: "email" },
						c2: { emailId: mktTrainId, category: "marketing", scope: "email" },
					},
				},
				"tc",
			],
		]);

		// Verify explicit newsletter correction keeps the original in Inbox pending a confirmed send.
		const afterTrain = await runInDurableObject(stub, async (_inst, state) => {
			const store = new Store(state.storage, "alex");
			const jobs = store.all<{ kind: string; payload: string }>(
				"SELECT kind, payload FROM job WHERE kind = 'route-forward'",
			);
			const inboxMb = store.one<{ id: string }>("SELECT id FROM mailbox WHERE role = 'inbox'")?.id;
			const trashMb = store.one<{ id: string }>("SELECT id FROM mailbox WHERE role = 'trash'")?.id;
			const mbs = store
				.all<{ mailbox_id: string }>(
					"SELECT mailbox_id FROM email_mailbox WHERE email_id = ?",
					nlTrainId,
				)
				.map((r) => r.mailbox_id);
			return { jobs, inInbox: mbs.includes(inboxMb ?? ""), inTrash: mbs.includes(trashMb ?? "") };
		});
		expect({
			inInbox: afterTrain.inInbox,
			inTrash: afterTrain.inTrash,
			hasTrainFwd: afterTrain.jobs.some((j) => j.payload.includes(nlTrainId)),
		}).toEqual({ inInbox: true, inTrash: false, hasTrainFwd: true });

		// 2. Deliver a brand-new newsletter with a neutral subject (so rules leave it in
		//    transactional/other) AND a login code from the exact same sender.
		const newNlId = await deliver(
			object,
			[
				pass("mixedbrand.example"),
				"From: Mixed Brand <noreply@mixedbrand.example>",
				"To: alex@household.test",
				"Subject: Markets Wrap: Rates and bonds",
				"Message-ID: <bb-nl-new@mixedbrand.example>",
				"Date: Mon, 07 Dec 2026 11:00:00 +0000",
			],
			{ mailFrom: "noreply@mixedbrand.example", body: "Your daily market roundup." },
		);
		const loginCodeId = await deliver(
			object,
			[
				pass("mixedbrand.example"),
				"From: Mixed Brand <noreply@mixedbrand.example>",
				"To: alex@household.test",
				"Subject: Your verification code is 482910",
				"Message-ID: <bb-code@mixedbrand.example>",
				"Date: Mon, 07 Dec 2026 11:01:00 +0000",
			],
			{ mailFrom: "noreply@mixedbrand.example", body: "Use verification code 482910 to sign in." },
		);

		// Mock Workers AI: embeddings give equal similarity to both Bloomberg trained examples
		// (simulating mixed-sender ambiguity), and cross-encoder reranker cleanly picks the briefing.
		const mockAi: AiRunFn = {
			async run(model, inputs) {
				if (model === EMBEDDING_MODEL) {
					return { data: [[0.8, 0.6, 0.0, 0.0]] };
				}
				if (model === RERANKER_MODEL) {
					const contexts = (inputs.contexts as { text: string }[]) ?? [];
					return {
						response: contexts.map((ctx, id) => ({
							id,
							score: ctx.text.toLowerCase().includes("briefing") ? 0.93 : 0.14,
						})),
					};
				}
				return {};
			},
		};

		const outcome = await runInDurableObject(stub, async (_inst, state) => {
			const store = new Store(state.storage, "alex");
			await embedAndStoreEmail(store, mockAi, nlTrainId);
			await embedAndStoreEmail(store, mockAi, mktTrainId);
			const updated = await runTriageEmbed(
				store,
				mockAi,
				{ emailId: newNlId, apply: true },
				{ allowedSenders: ["alex@household.test"] },
			);
			const nlTr = store.one<{ category: string; importance: string; reason: string }>(
				"SELECT category, importance, reason FROM triage WHERE email_id = ?",
				newNlId,
			);
			const codeTr = store.one<{ category: string; importance: string; reason: string }>(
				"SELECT category, importance, reason FROM triage WHERE email_id = ?",
				loginCodeId,
			);
			const fwdJobs = store.all<{ payload: string }>(
				"SELECT payload FROM job WHERE kind = 'route-forward'",
			);
			return { updated, nlTr, codeTr, fwdJobs };
		});

		expect({
			updated: outcome.updated,
			nlTr: outcome.nlTr,
			codeTr: outcome.codeTr,
			hasNewNlFwd: outcome.fwdJobs.some((j) => j.payload.includes(newNlId)),
		}).toMatchObject({
			updated: true,
			nlTr: { category: "newsletter", importance: "low" },
			codeTr: { category: "code", importance: "high" },
			hasNewNlFwd: true,
		});
		expect(outcome.nlTr?.reason).toMatch(/^semantic-rerank: newsletter/);
	});
});
