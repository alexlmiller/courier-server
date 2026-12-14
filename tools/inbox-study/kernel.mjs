// SPDX-License-Identifier: AGPL-3.0-only
// A second, distance-based comparator for small mailboxes. Kernel ridge
// regression with a Gaussian kernel, fit by conjugate gradients. Like the
// boosted scores these are ranking signals, not calibrated probabilities.

function dot(a, b) {
	let sum = 0;
	for (let j = 0; j < a.length; j++) sum += a[j] * b[j];
	return sum;
}

function kernel(a, b) {
	let distance = 0;
	for (let j = 0; j < a.length; j++) distance += (a[j] - b[j]) ** 2;
	return Math.exp((-0.5 * distance) / a.length);
}

function solve(matrix, target) {
	const n = target.length;
	const weights = new Float64Array(n);
	const residual = target.slice();
	const direction = target.slice();
	let norm = dot(residual, residual);
	for (let round = 0; round < 80 && norm > 1e-8; round++) {
		const product = matrix.map((row) => dot(row, direction));
		const step = norm / dot(direction, product);
		for (let i = 0; i < n; i++) {
			weights[i] += step * direction[i];
			residual[i] -= step * product[i];
		}
		const next = dot(residual, residual);
		for (let i = 0; i < n; i++) direction[i] = residual[i] + (next / norm) * direction[i];
		norm = next;
	}
	return weights;
}

export function fitKernel(history) {
	// Bound the quadratic matrix at 18 MiB. Earlier rows are least recent.
	const rows = history.slice(-1536);
	const n = rows.length,
		positives = rows.filter((x) => x.junk).length;
	if (positives < 5 || n - positives < 15) return null;
	const prior = positives / n;
	// Compress counts before standardizing. Never center on test mail.
	const columns = Object.keys(rows[0].signals).map((key) => {
		const values = rows.map((r) => Math.log1p(r.signals[key]));
		const mean = values.reduce((a, b) => a + b, 0) / n;
		const variance = values.reduce((s, x) => s + (x - mean) ** 2, 0) / n;
		return { key, mean, scale: Math.max(0.25, Math.sqrt(variance)) };
	});
	function vector(signals) {
		return columns.map(({ key, mean, scale }) =>
			Math.max(-3, Math.min(3, (Math.log1p(signals[key]) - mean) / scale)),
		);
	}
	const samples = rows.map((x) => vector(x.signals));
	const matrix = samples.map((x, i) =>
		Float64Array.from(samples, (y, j) => kernel(x, y) + (i === j ? 0.05 : 0)),
	);
	const weights = solve(
		matrix,
		rows.map((r) => Number(r.junk) - prior),
	);
	return (signals) => {
		const point = vector(signals);
		return (
			prior +
			dot(
				weights,
				samples.map((x) => kernel(point, x)),
			)
		);
	};
}
