// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { fitHybrid, HYBRID_MAX_ROWS, isHybridFit, predictHybrid } from "../src/account/hybrid-fit";
// @ts-expect-error The offline reference models have no TypeScript declarations.
import { fitBoosted } from "../tools/inbox-study/boost.mjs";
// @ts-expect-error The offline reference models have no TypeScript declarations.
import { fitKernel } from "../tools/inbox-study/kernel.mjs";

function synthetic(n: number) {
	return Array.from({ length: n }, (_, i) => ({
		junk: i % 4 === 0,
		signals: {
			// Exercise constant, binary, continuous and more than 32 distinct values.
			constant: 0,
			alert: Number(i % 8 < 5),
			links: (i * 17) % 79,
			upper: (i % 7) / 7,
			list: Number(i % 3 === 0),
			dmarcFail: Number(i % 4 === 0 && i % 5 !== 0),
		},
	}));
}

describe("mailbox hybrid votes", () => {
	it("matches the offline algorithms for new mail after JSON persistence", () => {
		const rows = synthetic(96);
		const kernel = fitKernel(rows);
		const tree = fitBoosted(rows);
		const fit = fitHybrid(rows);
		expect(fit).not.toBeNull();
		const stored: unknown = JSON.parse(JSON.stringify(fit));
		if (!isHybridFit(stored)) throw Error("Expected valid persisted fit");
		const probes = synthetic(120).slice(96);
		for (const { signals } of probes) {
			const expected = { kernel: kernel(signals), tree: tree(signals) };
			const reordered = Object.fromEntries(Object.entries(signals).reverse());
			expect(predictHybrid(stored, { ...reordered, junk: 1, star: 1, trash: 1 })).toEqual(expected);
			expect(predictHybrid(stored, signals)).toEqual(expected);
		}
	});

	it("rejects corrupt snapshots and trees with invalid feature references", () => {
		const valid = fitHybrid(synthetic(32));
		if (!valid) throw Error("Expected fit");
		for (const invalid of [
			null,
			{},
			{ ...valid, prior: NaN },
			{ ...valid, weights: [] },
			{ ...valid, trees: [] },
			{ ...valid, scales: valid.scales.map(() => [1, 0]) },
			{ ...valid, samples: valid.samples.map(() => [0]) },
			{ ...valid, samples: Array(HYBRID_MAX_ROWS + 1).fill(valid.samples[0]) },
			{
				...valid,
				trees: valid.trees.map((member) => member.map(() => [valid.keys.length, 1, 0, 0])),
			},
			{
				...valid,
				trees: valid.trees.map((member) =>
					member.map(() => [0, 1, 0, [0, 1, 0, [0, 1, 0, [0, 1, 0, 0]]]]),
				),
			},
		])
			expect(isHybridFit(invalid)).toBe(false);
	});

	it("requires five junk and fifteen other examples in the bounded recent window", () => {
		const examples = synthetic(20);
		expect(fitHybrid(examples)).not.toBeNull();
		expect(fitHybrid(examples.slice(1))).toBeNull();
		expect(fitHybrid(examples.slice(0, -1))).toBeNull();
		expect(
			fitHybrid([
				...examples,
				...synthetic(HYBRID_MAX_ROWS).map((row) => ({ ...row, junk: false })),
			]),
		).toBeNull();
	});

	it("rejects incomplete, invalid or oversized input without poisoning a later fit", () => {
		const examples = synthetic(32);
		expect(fitHybrid([...examples, { signals: { alert: 1 }, junk: true }])).toBeNull();
		const tooWide = Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`f${i}`, 0]));
		for (const signals of [{}, tooWide]) {
			expect(fitHybrid(examples.map(({ junk }) => ({ signals, junk })))).toBeNull();
		}
		for (const links of [NaN, Infinity, -1, 1_000_001]) {
			const invalid = examples.map((row) => ({ ...row, signals: { ...row.signals, links } }));
			expect(fitHybrid(invalid)).toBeNull();
		}
		const model = fitHybrid(examples);
		if (!model) throw Error("Expected a model");
		expect(predictHybrid(model, {})).toEqual({ kernel: 0, tree: 0 });
	});

	it("keeps the fit within one mailbox and retains numeric features only", () => {
		const rows = synthetic(40).map((r, i) => ({
			...r,
			junk: i % 2 === 0,
			signals: { alert: i % 2 },
			sender: "synthetic@example.test",
		}));
		const a = fitHybrid(rows);
		const b = fitHybrid(rows.map((row) => ({ ...row, junk: !row.junk })));
		if (!a || !b) throw Error("Expected two models");
		rows.forEach((row) => {
			row.signals.alert = 0;
		});
		expect(JSON.stringify(a)).not.toContain("synthetic");
		const clean = predictHybrid(a, { alert: 1 });
		const junk = predictHybrid(b, { alert: 1 });
		expect(clean.kernel).toBeLessThan(0.5);
		expect(clean.tree).toBeLessThan(0.5);
		expect(junk.kernel).toBeGreaterThan(0.85);
		expect(junk.tree).toBeGreaterThan(0.5);
	});
});
