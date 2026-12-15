// SPDX-License-Identifier: AGPL-3.0-only
// Original synthetic fixtures. Keep these out of training and never log real mail here.

import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { authenticatedFrom } from "../src/account/spam";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { ingestVerdict } from "../src/jmap/spam";
import { parseEmail } from "../src/mailcore";
import { runTriage } from "../src/triage";
import { activeSplits, placeThread } from "../src/triage/splits";
import { required } from "../src/util/required";
import examples from "./cold-start.json";
import evaluation from "./cold-start-evaluation.json";

const owner = "casey@household.test";
type Example = {
	id: string;
	from: string;
	name?: string;
	subject: string;
	body?: string;
	auth?: "pass" | "fail" | "none";
	headers?: Record<string, string | undefined>;
	expected: "junk" | "important" | "marketing" | "receipts" | "other";
	newsletter?: boolean;
	shipping?: boolean;
};

function evaluate(store: Store, row: Example) {
	const domain = row.from.split("@")[1];
	const auth = row.auth ?? "pass";
	const bytes = new TextEncoder().encode(
		[
			...(auth === "none"
				? []
				: [
						`Authentication-Results: mx.cloudflare.net; dmarc=${auth} header.from=${domain}; spf=${auth}`,
					]),
			`From: ${row.name ?? ""} <${row.from}>`,
			`To: ${owner}`,
			`Subject: ${row.subject}`,
			...Object.entries(row.headers ?? {}).map(([key, value]) => `${key}: ${value}`),
			"Content-Type: text/plain; charset=utf-8",
			"",
			row.body ?? "",
			"",
		].join("\r\n"),
	);
	const parsed = parseEmail(bytes);
	const spam = ingestVerdict(store, parsed);
	if (spam.junk)
		return {
			starter: "junk",
			split: "junk",
			reason: spam.reason,
			newsletter: false,
			shipping: false,
		};
	const from = authenticatedFrom(parsed);
	const t = runTriage(store, parsed, [owner], [], [owner], "household.test", undefined, {}, bytes);
	const ctx = {
		parsed,
		own: [owner],
		rcptTo: [owner],
		authFrom: "address" in from ? from.address : null,
		contact: false,
		category: t.category,
		importance: t.importance,
		reason: t.reason,
		keywords: t.importance === "high" ? ["$important"] : [],
	};
	const starter = activeSplits(store);
	function placement(splits: typeof starter) {
		const mac = placeThread(splits, [ctx], "mac").placements;
		expect(placeThread(splits, [ctx], "iPhone").placements, row.id).toEqual(mac);
		expect(mac, row.id).toHaveLength(1);
		return required(mac[0]);
	}
	const initial = placement(starter);
	expect(initial.rollupId, row.id).toBeNull();
	const enabled = placement(starter.map((s) => ({ ...s, enabled: true })));
	return {
		starter: initial.id,
		split: enabled.id,
		reason: t.reason,
		newsletter: t.category === "newsletter",
		shipping: enabled.rollupId === "shipping-updates",
	};
}

it("sorts synthetic deliveries before any training or hosted processing", async () => {
	const stub = namedStub(env, "cold-start");
	// Trigger the same first bootstrap as a real account. No test-provided settings or models.
	expect(await stub.sortingAdmin()).toMatchObject({
		starterVersion: 1,
		settingId: null,
		aiEnabled: false,
	});
	await runInDurableObject(stub, (_inst, state) => {
		const store = new Store(state.storage, "alex", "owner");
		for (const row of examples as Example[]) {
			const result = evaluate(store, row);
			const why = `${row.id}: ${result.reason}`;
			const optional = row.expected === "marketing" || row.expected === "receipts";
			expect.soft(result.starter, why).toBe(optional ? "other" : row.expected);
			expect.soft(result.split, why).toBe(row.expected);
			expect.soft(result.shipping, why).toBe(!!row.shipping);
			if (row.newsletter) expect.soft(result.newsletter, why).toBe(true);
		}
		expect(store.meta("spam_bayes_junk")).toBeUndefined();
		expect(store.meta("spam_bayes_ham")).toBeUndefined();
		expect(store.all("SELECT 1 FROM spam_token")).toHaveLength(0);
		expect(store.all("SELECT 1 FROM triage_model")).toHaveLength(0);
	});
});

// Separate from the exact examples above. Keep ambiguous cases and misses in the
// denominator. These are regression floors on synthetic mail, not field estimates.
it("keeps the baseline with both presets enabled without sending legitimate examples to Junk", async () => {
	const stub = namedStub(env, "cold-start-evaluation");
	await stub.sortingAdmin();
	await runInDurableObject(stub, (_inst, state) => {
		const store = new Store(state.storage, "alex", "owner");
		const floors = { junk: 10, important: 8, marketing: 19, receipts: 20, other: 20 };
		const rows = (evaluation as Example[]).map((row) => ({
			id: row.id,
			expected: row.expected,
			actual: evaluate(store, row).split,
		}));
		expect(new Set(rows.map((row) => row.id)).size).toBe(100);
		expect(rows.filter((row) => row.expected !== "junk" && row.actual === "junk")).toEqual([]);
		for (const [split, floor] of Object.entries(floors)) {
			const group = rows.filter((row) => row.expected === split);
			const missed = group.filter((row) => row.actual !== split).map((row) => row.id);
			expect
				.soft(group.length - missed.length, `${split} misses: ${missed.join(", ")}`)
				.toBeGreaterThanOrEqual(floor);
		}
	});
});
