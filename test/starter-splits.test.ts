// SPDX-License-Identifier: AGPL-3.0-only

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { matchRoutingRule, type RoutingRule } from "../src/account/routing";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { acceptMessage } from "../src/ingest/accept";
import { writeObject } from "../src/jmap/objects";
import { CAP_CORE, CAP_MAIL, CAP_SETTINGS, CAP_TRIAGE } from "../src/jmap/protocol";
import { parseEmail } from "../src/mailcore";
import { generateMarketingDigest } from "../src/triage/digest";
import { collectPrivateDomains, matchesPrivateDomain, participants } from "../src/triage/privacy";
import {
	activeSplits,
	classifiableSplits,
	placeThread,
	type RuleEvalContext,
	type SplitDef,
	starterPresets,
	starterSplits,
	validateSplits,
} from "../src/triage/splits";
import { courierAi, DIGEST_MODEL, EMBEDDING_MODEL } from "../src/triage/workers-ai";
import { required } from "../src/util/required";

const sender = "offers@promo.shop.example";
const receiver = "alex@household.test";
function message(subject: string) {
	return new TextEncoder().encode(
		[
			"Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=promo.shop.example; spf=pass",
			`From: ${sender}`,
			`To: ${receiver}`,
			`Subject: ${subject}`,
			"Message-ID: <sample@promo.shop.example>",
			"List-Unsubscribe: <https://promo.shop.example/unsubscribe>",
			"Content-Type: text/plain",
			"",
			"Items available online.",
			"",
		].join("\r\n"),
	);
}
function context(subject: string, category = "transactional"): RuleEvalContext {
	return {
		parsed: parseEmail(message(subject)),
		authFrom: sender,
		own: [receiver],
		rcptTo: [receiver],
		contact: false,
		category,
	};
}
async function deliver(object: string, subject: string) {
	const bytes = message(subject);
	const rec = await acceptMessage({ ...env, ACCOUNT_OBJECT: object } as unknown as Env, bytes, {
		mailFrom: sender,
		rcptTo: receiver,
		authResults: null,
		source: "test",
		forwardTo: null,
	});
	return namedStub(env, object).ingest(rec.receiptId, parseEmail(bytes));
}
async function call(object: string, method: string, args: Record<string, unknown> = {}) {
	const res = await namedStub(env, object).jmap(
		{
			using: [CAP_CORE, CAP_MAIL, CAP_SETTINGS, CAP_TRIAGE],
			methodCalls: [[method, { accountId: "alex", ...args }, "0"]],
		},
		{ kind: "owner" },
	);
	expect(res.status).toBe(200);
	const [name, value] = JSON.parse(res.body).methodResponses[0];
	return { name, ...value };
}

describe("Starter inbox", () => {
	it("leaves Marketing and Commerce in Other until enabled on Mac and iPhone", () => {
		const starter = starterSplits();
		expect(validateSplits(starter)).toBeNull();
		expect(classifiableSplits(starter)).toEqual([]);
		const promo = context("Weekend special", "marketing");
		const parcel = context("Your order has shipped");
		for (const msg of [promo, parcel, context("Hello", "")]) {
			expect(placeThread(starter, [msg]).placements.map((p) => p.id)).toEqual(["other"]);
		}
		const splits = starter.map((s) => ({ ...s, enabled: true }));
		expect(validateSplits(splits)).toBeNull();
		expect(classifiableSplits(splits)).toEqual(starterPresets());
		for (const device of ["mac", "iPhone"] as const) {
			expect(placeThread(splits, [promo], device).placements[0]?.id).toBe("marketing");
			expect(placeThread(splits, [parcel], device).placements[0]).toMatchObject({
				id: "receipts",
				rollupId: "shipping-updates",
			});
			expect(placeThread(splits, [context("Hello", "")], device).placements[0]?.id).toBe("other");
		}
		expect(
			placeThread(splits, [context("Re: Weekend special", "marketing")]).placements[0]?.id,
		).toBe("other");
		expect(
			placeThread(splits, [promo, { ...parcel, keywords: ["$important"] }]).placements.map(
				(p) => p.id,
			),
		).toEqual(["important"]);
		const hidden = starterPresets().map((s) => ({ ...s, mac: "hidden" as const }));
		expect(classifiableSplits(hidden)).toHaveLength(2);
		expect(placeThread(hidden, [parcel], "mac").placements[0]?.id).toBe("other");
		expect(placeThread(hidden, [parcel], "iPhone").placements[0]?.id).toBe("receipts");
	});
	it("keeps Important and Other through settings edits and restore", async () => {
		const object = "implicit-layout";
		const live = namedStub(env, object);
		const expected = {
			starterVersion: 1,
			splits: starterSplits(),
			presets: starterPresets(),
		};
		expect(await call(object, "Triage/classifications")).toMatchObject(expected);
		expect(await live.sortingAdmin()).toMatchObject({
			...expected,
			settingId: null,
			hostedSettingId: null,
			aiEnabled: false,
		});
		expect((await call(object, "Setting/get")).list).toEqual([]);
		const choices = async () =>
			(await call(object, "Triage/review")).choices.map((c: { category: string }) => c.category);
		expect(await choices()).toEqual(["other"]);
		const enabled = starterSplits().map((s) => ({ ...s, enabled: true }));
		const created = await call(object, "Setting/set", {
			create: { s: { key: "server.splits", value: enabled } },
		});
		expect(await choices()).toEqual(["marketing", "transactional", "other"]);
		await call(object, "Setting/set", { destroy: [created.created.s.id] });
		expect(await choices()).toEqual(["other"]);
		expect(await call(object, "Triage/classifications")).toMatchObject(expected);

		const { epoch } = await live.backup();
		const self = "restored-layout";
		const restored = namedStub(env, self);
		await restored.restore({ self, epoch });
		await restored.activate();
		expect(await call(self, "Triage/classifications")).toMatchObject(expected);
		expect((await call(self, "Setting/get")).list).toEqual([]);
	});
	it("groups shipping notices only inside Commerce, preserving ordered custom rollups and exclusion overrides", () => {
		const splits = starterPresets();
		const commerce = splits.find((s) => s.id === "receipts") as SplitDef;
		for (const subject of [
			"Your order shipped",
			"In transit",
			"In-transit notice",
			"Out for delivery",
			"Delivered today",
		]) {
			expect(placeThread(splits, [context(subject)]).placements[0]).toMatchObject({
				id: "receipts",
				rollupId: "shipping-updates",
			});
		}
		for (const subject of [
			"Receipt for shipped order",
			"Order confirmation",
			"Order confirmed",
			"Free shipping on delivered goods",
			"Re: delivered",
			"Not delivered",
		]) {
			expect(placeThread(splits, [context(subject)]).placements[0]).toMatchObject({
				id: "receipts",
				rollupId: null,
			});
		}
		const msg = context("Shipped", "other");
		expect(placeThread(splits, [msg]).placements[0]).toMatchObject({ id: "other", rollupId: null });
		commerce.rollups.unshift({
			id: "preferred",
			name: "Preferred",
			rule: "subject:shipped",
			enabled: true,
		});
		commerce.overrides = { always: "from:@shop.example" };
		expect(placeThread(splits, [msg]).placements[0]?.rollupId).toBe("preferred");
		required(commerce.rollups[0]).enabled = false;
		expect(placeThread(splits, [msg]).placements[0]?.rollupId).toBe("shipping-updates");
		commerce.overrides.never = "subject:shipped";
		expect(placeThread(splits, [msg]).placements[0]?.id).toBe("other");
	});
	it("keeps custom groups isolated across two accounts and preserves deletions through reactivation and stale writes", async () => {
		for (const object of ["starter-a", "starter-b"]) {
			const initial = await call(object, "Triage/classifications");
			expect(initial).toMatchObject({
				starterVersion: 1,
				splits: starterSplits(),
				presets: starterPresets(),
			});
			const splits: SplitDef[] = initial.splits;
			const commerce = splits.find((s) => s.id === "receipts") as SplitDef;
			commerce.enabled = true;
			commerce.rollups = [
				{ id: "purchases", name: object, enabled: true, rule: "subject:purchases" },
			];
			const created = await call(object, "Setting/set", {
				create: { s: { key: "server.splits", value: splits } },
			});
			const id = created.created.s.id;
			if (object === "starter-b") continue;
			commerce.enabled = false;
			commerce.rollups = [];
			commerce.name = "My orders";
			const off = await call(object, "Setting/set", {
				ifInState: created.newState,
				update: { [id]: { value: splits } },
			});
			const stale = await call(object, "Setting/set", {
				ifInState: created.newState,
				update: { [id]: { value: starterSplits() } },
			});
			expect(stale.type).toBe("stateMismatch");
			commerce.enabled = true;
			const on = await call(object, "Setting/set", {
				ifInState: off.newState,
				update: { [id]: { value: splits } },
			});
			expect(on.updated).toHaveProperty(id);
		}
		const a = await call("starter-a", "Triage/classifications");
		const b = await call("starter-b", "Triage/classifications");
		expect(a.splits[2]).toMatchObject({ enabled: true, name: "My orders", rollups: [] });
		expect(b.splits[2].rollups).toMatchObject([{ name: "starter-b" }]);
	});
	it("does not restore removed defaults or rollups into legacy lists", async () => {
		const object = "starter-legacy-lanes";
		const legacy = [
			{
				id: "family",
				kind: "category",
				name: "Family",
				rule: "from:@example.org",
				onlyHere: true,
				mac: "list",
				iPhone: "tab",
			},
		];
		await call(object, "Setting/set", { create: { s: { key: "courier.lanes", value: legacy } } });
		expect((await call(object, "Triage/classifications")).splits).toEqual([
			{ ...legacy[0], rollups: [] },
		]);
		await call(object, "Setting/set", { create: { s: { key: "server.splits", value: [] } } });
		expect((await call(object, "Triage/classifications")).splits).toEqual([]);
	});
	it("previews local rules, overlap and device-specific placement without writing settings, moving mail or forwarding", async () => {
		const object = "starter-preview";
		await deliver(object, "Weekend special");
		const before = await call(object, "Email/get", { properties: ["id", "mailboxIds", "triage"] });
		const template = required(starterPresets()[0]);
		const splits = [
			{ ...template, id: "sale", name: "Sale", rule: "subject:special", iPhone: "hidden" },
			{ ...template, id: "deals", name: "Deals", rule: "subject:weekend", onlyHere: false },
		];
		const preview = await call(object, "Triage/previewSplits", { splits });
		expect(preview).toMatchObject({
			overlap: 1,
			counts: { sale: 1 },
			items: [{ matches: ["sale", "deals"], placements: [{ id: "sale" }] }],
		});
		expect(
			(await call(object, "Triage/previewSplits", { splits, device: "iPhone" })).counts,
		).toEqual({ deals: 1 });
		expect(await call(object, "Email/get", { properties: ["id", "mailboxIds", "triage"] })).toEqual(
			before,
		);
		expect((await call(object, "Triage/classifications")).splits).toEqual(starterSplits());
		await runInDurableObject(namedStub(env, object), async (_inst, state) => {
			const store = new Store(state.storage, "alex", "owner");
			expect(store.all("SELECT * FROM route_delivery")).toHaveLength(0);
		});
	});
	it("never routes disabled category matches or digests disabled Marketing and falls back to local digests without consent", async () => {
		const route: RoutingRule = {
			id: "promo",
			name: "Promo",
			enabled: true,
			categories: ["marketing"],
			dispose: "archive",
		};
		const match = (splits: SplitDef[]) =>
			matchRoutingRule(
				[route],
				context("Sale").parsed,
				{ category: "marketing", importance: "low", sensitive: false, facts: [] },
				receiver,
				[receiver],
				splits,
			);
		expect(match(starterSplits())).toBeNull();
		expect(match(starterPresets())?.id).toBe("promo");
		const object = "starter-digest";
		await deliver(object, "Weekend special");
		await runInDurableObject(namedStub(env, object), async (_inst, state) => {
			const store = new Store(state.storage, "alex", "owner");
			let requests = 0;
			const ai = {
				async run() {
					requests++;
					return {};
				},
			};
			expect(await generateMarketingDigest(store, ai, [receiver])).toBeNull();
			store.tx(() =>
				writeObject(
					store,
					"Setting",
					{ id: "splits", key: "server.splits", value: starterPresets() },
					"c",
				),
			);
			expect(activeSplits(store)).toEqual(starterPresets());
			expect(await generateMarketingDigest(store, ai, [receiver])).toMatchObject({
				aiUsed: false,
				totalCount: 1,
				eligibleCount: 1,
			});
			expect(requests).toBe(0);
		});
	});
	it("checks explicit consent for each provider call and covers subdomains and envelope participants", async () => {
		await runInDurableObject(namedStub(env, "starter-privacy"), async (_inst, state) => {
			const store = new Store(state.storage, "alex", "owner");
			let calls = 0;
			const ai = courierAi(store, {
				async fetch() {
					calls++;
					return Response.json({});
				},
			});
			await expect(ai.run(DIGEST_MODEL, {})).rejects.toThrow("disabled");
			const consent = (value: boolean, op: "c" | "u") =>
				store.tx(() =>
					writeObject(
						store,
						"Setting",
						{ id: "consent", key: "server.hostedProcessing", value },
						op,
					),
				);
			consent(true, "c");
			await ai.run(EMBEDDING_MODEL, {});
			consent(false, "u");
			await expect(ai.run(EMBEDDING_MODEL, {})).rejects.toThrow("disabled");
			expect(calls).toBe(1);
			expect(collectPrivateDomains(store).size).toBe(0);
			const domains = collectPrivateDomains(store, ["@Private.example"]);
			const contacts = participants(context("Sale").parsed, {
				mail_from: sender,
				rcpt_to: "member@sub.private.example",
			});
			expect([...contacts].some((addr) => matchesPrivateDomain(addr, domains))).toBe(true);
			expect(matchesPrivateDomain("me@notprivate.example", domains)).toBe(false);
		});
	});
});
