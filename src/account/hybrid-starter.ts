// SPDX-License-Identifier: AGPL-3.0-only
// The fitted numbers are derived from PhishPLENS v1.0 (CC BY 4.0). See THIRD_PARTY.md.
import type { signalKeys } from "./hybrid-signals";

// Rebuild with tools/inbox-study/build-starter.mjs.
export const STARTER_CUTOFF = 0.760128;
const intercept = 0.119493;
const weights = {
	role: -0.656676,
	automated: -0.97691,
	replyDiff: 0.433302,
	replySubject: -0.251361,
	bulk: -0.224914,
	list: -0.409313,
	click: -0.368012,
	html: 0.535285,
	plain: -0.292639,
	punct: -0.038035,
	upper: 0.448241,
	hello: -0.311704,
	alert: 0.470223,
	promo: 0.265514,
	urgent: 0.635781,
	optOut: -0.178254,
	security: 0.319362,
	pitch: 0.675147,
	support: 0.049044,
	closing: -0.13846,
} satisfies Partial<Record<(typeof signalKeys)[number], number>>;
// End fitted parameters.

const coefficients = Object.entries(weights);

/** Class-balanced logistic warning vote. Its score is not a probability of spam in this inbox. */
export function starterScore(signals: Record<string, number>): number {
	let sum = intercept;
	for (const [key, weight] of coefficients) {
		const x = signals[key] ?? 0;
		if (!Number.isFinite(x) || x < 0 || x > 1) return 0;
		sum += weight * x;
	}
	return 1 / (1 + Math.exp(-sum));
}
