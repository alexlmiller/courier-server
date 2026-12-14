// SPDX-License-Identifier: AGPL-3.0-only
// Mailbox-local versions of tools/inbox-study/{kernel,boost}.mjs. Fit only in the
// training job. The Gaussian kernel retains numeric examples, so the entire fit
// must stay inside its mailbox. Neither vote is a calibrated probability.
export const HYBRID_MAX_ROWS = 512;
const MAX_FEATURES = 128;
const BINS = 32;
const ROUNDS = 145;

type Signals = Record<string, number>;
type Example = { signals: Signals; junk: boolean };
type Tree = number | [feature: number, cut: number, left: Tree, right: Tree];
type Scale = [mean: number, scale: number];

export interface HybridFit {
	keys: string[];
	samples: number[][];
	scales: Scale[];
	prior: number;
	weights: number[];
	initial: number;
	trees: Tree[][];
}

function valid(value: unknown): value is number {
	return typeof value === "number" && value >= 0 && value <= 1_000_000;
}

function validKeys(keys: string[]): boolean {
	return (
		keys.length > 0 &&
		keys.length <= MAX_FEATURES &&
		new Set(keys).size === keys.length &&
		keys.every((key) => typeof key === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key))
	);
}

function validTree(node: unknown, features: number, depth: number): boolean {
	if (typeof node === "number") return Number.isFinite(node);
	if (depth === 0 || !Array.isArray(node) || node.length !== 4) return false;
	const [j, cut, left, right] = node;
	return (
		Number.isInteger(j) &&
		j >= 0 &&
		j < features &&
		valid(cut) &&
		validTree(left, features, depth - 1) &&
		validTree(right, features, depth - 1)
	);
}

/** Validate the private JSON snapshot before scoring. The caller checks its feature schema. */
export function isHybridFit(value: unknown): value is HybridFit {
	if (!value || typeof value !== "object") return false;
	const { keys, samples, scales, prior, weights, initial, trees } = value as Partial<HybridFit>;
	if (!Array.isArray(keys) || !validKeys(keys)) return false;
	const width = keys.length;
	return (
		typeof prior === "number" &&
		prior > 0 &&
		prior < 1 &&
		Number.isFinite(initial) &&
		Array.isArray(samples) &&
		samples.length >= 20 &&
		samples.length <= HYBRID_MAX_ROWS &&
		samples.every((row) => Array.isArray(row) && row.length === width && row.every(valid)) &&
		Array.isArray(scales) &&
		scales.length === width &&
		scales.every(
			(s) => Array.isArray(s) && s.length === 2 && valid(s[0]) && valid(s[1]) && s[1] >= 0.25,
		) &&
		Array.isArray(weights) &&
		weights.length === samples.length &&
		weights.every(Number.isFinite) &&
		Array.isArray(trees) &&
		trees.length === 4 &&
		trees.every(
			(member, i) =>
				Array.isArray(member) &&
				member.length === ROUNDS &&
				member.every((node) => validTree(node, width, i + 3)),
		)
	);
}

// Indices are bounded by the length of the corresponding vector in each loop.
function at(a: number[], i: number): number {
	return a[i] as number;
}

function dot(a: ArrayLike<number>, b: ArrayLike<number>) {
	let sum = 0;
	for (let i = 0; i < a.length; i++) sum += (a[i] as number) * (b[i] as number);
	return sum;
}

function standardize(sample: number[], scales: Scale[]) {
	return scales.map(([mean, scale], j) =>
		Math.max(-3, Math.min(3, (Math.log1p(at(sample, j)) - mean) / scale)),
	);
}

function gaussian(a: number[], b: number[]) {
	let distance = 0;
	for (let i = 0; i < a.length; i++) distance += (at(a, i) - at(b, i)) ** 2;
	return Math.exp((-0.5 * distance) / a.length);
}

function fitKernel(samples: number[][], target: number[]) {
	// The symmetric matrix is temporary, bounded at 2 MiB for 512 examples.
	const matrix = samples.map(() => new Float64Array(samples.length));
	for (const [i, row] of matrix.entries()) {
		row[i] = 1.05;
		for (let j = 0; j < i; j++) {
			const similarity = gaussian(samples[i] as number[], samples[j] as number[]);
			row[j] = similarity;
			(matrix[j] as Float64Array)[i] = similarity;
		}
	}

	// Conjugate gradients solve (K + 0.05 I) weights = labels - prior.
	const weights = target.map(() => 0);
	const residual = target.slice();
	const direction = target.slice();
	let norm = dot(residual, residual);
	for (let round = 0; round < 80 && norm > 1e-8; round++) {
		const product = matrix.map((row) => dot(row, direction));
		const step = norm / dot(direction, product);
		for (let i = 0; i < weights.length; i++) {
			weights[i] = at(weights, i) + step * at(direction, i);
			residual[i] = at(residual, i) - step * at(product, i);
		}
		const next = dot(residual, residual);
		for (let i = 0; i < weights.length; i++) {
			direction[i] = at(residual, i) + (next / norm) * at(direction, i);
		}
		norm = next;
	}
	return weights;
}

function column(samples: number[][], feature: number) {
	const values = samples.map((row) => at(row, feature));
	const sorted = values.slice().sort((a, b) => a - b);
	const distinct = [...new Set(sorted)];
	const cuts =
		distinct.length <= BINS
			? distinct
			: [
					...new Set(
						Array.from({ length: BINS }, (_, i) =>
							at(sorted, Math.floor((i * (sorted.length - 1)) / (BINS - 1))),
						),
					),
				];
	const indices = values.map((x) => {
		const j = cuts.findIndex((edge) => edge > x);
		return (j < 0 ? cuts.length : j) - 1;
	});
	return { feature, cuts, indices };
}

function predictTree(tree: Tree, sample: number[]) {
	let node = tree;
	while (typeof node !== "number") {
		node = at(sample, node[0]) < node[1] ? node[2] : node[3];
	}
	return node;
}

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const quality = (g: number, h: number) => (g * g) / (h + 1);
type Column = ReturnType<typeof column>;

function fitMember(
	columns: Column[],
	labels: number[],
	samples: number[][],
	initial: number,
	seed: number,
) {
	// Preserve the study's feature order, PRNG calls, tie order and tree depths.
	const depth = 2 + seed;
	const minimum = 2 + seed;
	let state = seed;
	function random() {
		state = (Math.imul(1664525, state) + 1013904223) >>> 0;
		return state / 4294967296;
	}
	const rows = labels.map((_, i) => i);
	const logits = rows.map(() => initial);
	const gradient = new Float64Array(rows.length);
	const curvature = new Float64Array(rows.length);
	const gradBins = new Float64Array(BINS);
	const curvBins = new Float64Array(BINS);
	const size = new Uint16Array(BINS);

	function grow(indices: number[], level: number): Tree {
		let g = 0,
			h = 0;
		for (const i of indices) {
			g += gradient[i] as number;
			h += curvature[i] as number;
		}
		const leaf = (0.09 * g) / (h + 1);
		if (level === depth || indices.length < minimum * 2) return leaf;
		let best: Column | undefined;
		let bin = 0,
			gain = 0;
		for (const col of columns) {
			if (col.cuts.length < 2 || random() > 0.55) continue;
			gradBins.fill(0, 0, col.cuts.length);
			curvBins.fill(0, 0, col.cuts.length);
			size.fill(0, 0, col.cuts.length);
			for (const i of indices) {
				const j = col.indices[i] as number;
				gradBins[j] = (gradBins[j] as number) + (gradient[i] as number);
				curvBins[j] = (curvBins[j] as number) + (curvature[i] as number);
				size[j] = (size[j] as number) + 1;
			}
			let gl = 0,
				hl = 0,
				nl = 0;
			for (let j = 0; j < col.cuts.length - 1; j++) {
				gl += gradBins[j] as number;
				hl += curvBins[j] as number;
				nl += size[j] as number;
				if (nl < minimum || indices.length - nl < minimum) continue;
				const delta = quality(gl, hl) + quality(g - gl, h - hl) - quality(g, h);
				if (delta > gain) {
					gain = delta;
					best = col;
					bin = j;
				}
			}
		}
		if (!best) return leaf;
		const left: number[] = [],
			right: number[] = [];
		for (const i of indices) (at(best.indices, i) <= bin ? left : right).push(i);
		return [best.feature, at(best.cuts, bin + 1), grow(left, level + 1), grow(right, level + 1)];
	}

	const trees: Tree[] = [];
	for (let round = 0; round < ROUNDS; round++) {
		for (const i of rows) {
			const p = sigmoid(at(logits, i));
			gradient[i] = at(labels, i) - p;
			curvature[i] = p * (1 - p);
		}
		const tree = grow(
			rows.filter(() => random() < 0.85),
			0,
		);
		for (const i of rows) logits[i] = at(logits, i) + predictTree(tree, samples[i] as number[]);
		trees.push(tree);
	}
	return trees;
}

/** Chronological rows, oldest first. The first row defines the delivery adapter's feature order. */
export function fitHybrid(history: readonly Example[]): HybridFit | null {
	const rows = history.slice(-HYBRID_MAX_ROWS);
	const n = rows.length;
	const positives = rows.filter((row) => row.junk).length;
	if (positives < 5 || n - positives < 15) return null;
	const keys = Object.keys(rows[0]?.signals ?? {});
	if (!validKeys(keys)) return null;
	const samples: number[][] = [];
	for (const row of rows) {
		if (typeof row.junk !== "boolean" || Object.keys(row.signals).length !== keys.length)
			return null;
		const values = keys.map((key) => row.signals[key]);
		if (!values.every(valid)) return null;
		samples.push(values);
	}
	const labels = rows.map((row) => Number(row.junk));
	const prior = positives / n;
	const scales = keys.map((_, j): Scale => {
		const values = samples.map((row) => Math.log1p(at(row, j)));
		const mean = values.reduce((a, b) => a + b, 0) / n;
		const variance = values.reduce((s, x) => s + (x - mean) ** 2, 0) / n;
		return [mean, Math.max(0.25, Math.sqrt(variance))];
	});
	const weights = fitKernel(
		samples.map((sample) => standardize(sample, scales)),
		labels.map((label) => label - prior),
	);
	if (!weights.every(Number.isFinite)) return null;
	const initial = Math.log((positives + 1) / (n + 1 - positives));
	const columns = keys.map((_, j) => column(samples, j));
	const trees = [1, 2, 3, 4].map((seed) => fitMember(columns, labels, samples, initial, seed));
	// Keep small integer features unscaled at rest. This representation is ASCII.
	const model = { keys, samples, scales, prior, weights, initial, trees };
	return JSON.stringify(model).length < 1_048_576 ? model : null;
}

export function predictHybrid(
	model: HybridFit,
	signals: Signals,
): { kernel: number; tree: number } {
	const sample = model.keys.map((key) => signals[key]);
	if (!sample.every(valid)) return { kernel: 0, tree: 0 };
	const point = standardize(sample, model.scales);
	const kernel =
		model.prior +
		dot(
			model.weights,
			model.samples.map((row) => gaussian(point, standardize(row, model.scales))),
		);
	const tree =
		model.trees.reduce(
			(sum, member) =>
				sum +
				sigmoid(member.reduce<number>((s, node) => s + predictTree(node, sample), model.initial)),
			0,
		) / model.trees.length;
	return { kernel, tree };
}
