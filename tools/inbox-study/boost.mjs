// SPDX-License-Identifier: AGPL-3.0-only
// Offline binary classifier. Only the feature dictionary reaches the trees.
// The fitted model stays inside a single evaluation and has no export path.

const sigmoid = (x) => 1 / (1 + Math.exp(-x));
const bins = 32;

// Discretize at training quantiles. Every split is a comparison with an
// actual training value, including for features with only two values.
function column(rows, key) {
	const values = rows.map((r) => r.signals[key]);
	const sorted = values.slice().sort((a, b) => a - b);
	const distinct = [...new Set(sorted)];
	const cuts =
		distinct.length <= bins
			? distinct
			: [
					...new Set(
						Array.from(
							{ length: bins },
							(_, i) => sorted[Math.floor((i * (sorted.length - 1)) / (bins - 1))],
						),
					),
				];
	const indices = values.map((x) => {
		const j = cuts.findIndex((edge) => edge > x);
		return (j < 0 ? cuts.length : j) - 1;
	});
	return { key, cuts, indices };
}

function predict(node, signals) {
	let current = node;
	while (typeof current !== "number")
		current = signals[current.key] < current.cut ? current.left : current.right;
	return current;
}

function fitMember(columns, labels, features, initial, seed) {
	// Each member samples different rows and columns. Fix the PRNG to make
	// runs reproducible and use several depths to cover sparse interactions.
	const depth = 2 + seed,
		minimum = 2 + seed;
	let state = seed;
	function random() {
		state = (Math.imul(1664525, state) + 1013904223) >>> 0;
		return state / 4294967296;
	}
	const rows = labels.map((_, i) => i);
	const logits = rows.map(() => initial);
	const gradient = new Float64Array(rows.length),
		curvature = new Float64Array(rows.length);
	const gradBins = new Float64Array(bins),
		curvBins = new Float64Array(bins),
		size = new Float64Array(bins);
	const quality = (g, h) => (g * g) / (h + 1);
	function grow(indices, level) {
		let g = 0,
			h = 0;
		for (const i of indices) {
			g += gradient[i];
			h += curvature[i];
		}
		const leaf = (0.09 * g) / (h + 1);
		if (level === depth || indices.length < minimum * 2) return leaf;
		let best = null,
			gain = 0;
		for (const col of columns) {
			if (col.cuts.length < 2 || random() > 0.55) continue;
			gradBins.fill(0);
			curvBins.fill(0);
			size.fill(0);
			for (const i of indices) {
				const j = col.indices[i];
				gradBins[j] += gradient[i];
				curvBins[j] += curvature[i];
				size[j]++;
			}
			let gl = 0,
				hl = 0,
				nl = 0;
			for (let j = 0; j < col.cuts.length - 1; j++) {
				gl += gradBins[j];
				hl += curvBins[j];
				nl += size[j];
				if (nl < minimum || indices.length - nl < minimum) continue;
				const delta = quality(gl, hl) + quality(g - gl, h - hl) - quality(g, h);
				if (delta > gain) {
					gain = delta;
					best = { col, bin: j };
				}
			}
		}
		if (!best) return leaf;
		const left = [],
			right = [];
		for (const i of indices) (best.col.indices[i] <= best.bin ? left : right).push(i);
		return {
			key: best.col.key,
			cut: best.col.cuts[best.bin + 1],
			left: grow(left, level + 1),
			right: grow(right, level + 1),
		};
	}
	const trees = [];
	for (let round = 0; round < 145; round++) {
		for (const i of rows) {
			const p = sigmoid(logits[i]);
			gradient[i] = labels[i] - p;
			curvature[i] = p * (1 - p);
		}
		const tree = grow(
			rows.filter(() => random() < 0.85),
			0,
		);
		for (const i of rows) logits[i] += predict(tree, features[i]);
		trees.push(tree);
	}
	return (signals) => sigmoid(trees.reduce((sum, tree) => sum + predict(tree, signals), initial));
}

export function fitBoosted(rows) {
	const positives = rows.filter((r) => r.junk).length;
	if (positives < 5 || rows.length - positives < 15) return null;
	const initial = Math.log((positives + 1) / (rows.length + 1 - positives));
	const columns = Object.keys(rows[0].signals).map((key) => column(rows, key));
	const labels = rows.map((row) => Number(row.junk));
	const features = rows.map((r) => r.signals);
	const classifiers = [1, 2, 3, 4].map((seed) =>
		fitMember(columns, labels, features, initial, seed),
	);
	return (signals) =>
		classifiers.reduce((sum, score) => sum + score(signals), 0) / classifiers.length;
}
