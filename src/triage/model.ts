// SPDX-License-Identifier: AGPL-3.0-only
// On-server logistic triage models (docs/extensions/triage.md): zero-dependency
// TypeScript binary importance model and 8-class multinomial category model over 2^14 hashed
// features, trained with deterministic mini-batch SGD + L2 regularization.

import type { ParsedEmail } from "../mailcore";
import { domainOf, isBulk, isRoleSender } from "../push/policy";
import { mailWords } from "../util/mail-words";
import {
	CATEGORIES,
	type Category,
	header,
	type Importance,
	isIcloudRelay,
	laneOf,
	type Verdict,
} from "./rules";
import type { SenderStats } from "./signals";

export const MODEL_BUCKETS = 1 << 14; // 16,384 feature buckets
export const MODEL_STRIDE = MODEL_BUCKETS + 1; // +1 for bias term at index MODEL_BUCKETS
export const NUM_CATEGORIES = CATEGORIES.length;

export const CATEGORY_THRESHOLD = 0.8;
export const IMPORTANCE_LOWER_THRESHOLD = 0.8;
export const IMPORTANCE_RAISE_THRESHOLD = 0.9;

export const DEFAULT_LR = 0.4;
export const DEFAULT_L2 = 1e-3;
export const DEFAULT_BATCH_SIZE = 32;
export const DEFAULT_EPOCHS = 12;
export const DEFAULT_SEED = 0x54524941; // "TRIA"

/** Label weights. */
export const LABEL_WEIGHTS = {
	explicit: 1.0,
	replied: 0.8,
	trashedUnread: 0.6,
	seenFast: 0.3,
	ignored: 0.3,
} as const;

export interface SparseFeature {
	idx: number;
	val: number;
}

export interface ModelPair {
	version: number;
	importance: Float32Array;
	category: Float32Array;
}

export interface FeatureInput {
	parsed: Pick<ParsedEmail, "from" | "to" | "cc" | "subject" | "headers">;
	rcptTo?: readonly string[];
	own?: readonly string[];
	pitchAddresses?: readonly string[];
	ruleReason: string;
	senderStats?: Pick<
		SenderStats,
		"received" | "seenFast" | "trashedUnread" | "replied" | "correctedTo"
	> | null;
}

export interface TrainingExample {
	features: SparseFeature[];
	/** 1 = high, 0 = not high, null = no importance label. */
	impLabel: 0 | 1 | null;
	impWeight: number;
	/** Index into CATEGORIES, or null if no category label. */
	catLabel: number | null;
	catWeight: number;
}

export interface TrainOptions {
	lr?: number;
	l2?: number;
	batchSize?: number;
	epochs?: number;
	seed?: number;
}

export interface AppliedVerdict {
	verdict: Verdict;
	modelVersion: number | null;
	modelProb: number | null;
	impProb: number | null;
	catProb: number | null;
}

export interface EvalMetrics {
	importantPrecision: number;
	importantRecall: number;
	laneAccuracy: number;
	categoryAccuracy: number;
	tp: number;
	fp: number;
	fn: number;
	tn: number;
	laneCorrect: number;
	laneTotal: number;
	catCorrect: number;
	catTotal: number;
	total: number;
	importantCount: number;
}

export interface MissSummary {
	sender: string;
	subject: string;
	predicted: { category: Category; importance: Importance };
	label: { category: Category | null; importance: Importance | null };
	count: number;
}

export interface HoldoutExample {
	emailId: string;
	sender: string;
	subject: string;
	ruleVerdict: Verdict;
	soft: boolean;
	features: SparseFeature[];
	senderEligibleForHigh: boolean;
	labelCategory: Category | null;
	labelCategoryWeight?: number;
	labelImportance: Importance | null;
	labelImportanceWeight?: number;
}

export interface HoldoutEvaluation {
	metrics: EvalMetrics;
	confusion: Record<string, Record<string, number>>;
	topMisses: MissSummary[];
}

export function emptyImportanceWeights(): Float32Array {
	return new Float32Array(MODEL_STRIDE);
}

export function emptyCategoryWeights(): Float32Array {
	return new Float32Array(NUM_CATEGORIES * MODEL_STRIDE);
}

export function emptyModelPair(version = 0): ModelPair {
	return {
		version,
		importance: emptyImportanceWeights(),
		category: emptyCategoryWeights(),
	};
}

export function serializeWeights(w: Float32Array): ArrayBuffer {
	const copy = new Uint8Array(w.byteLength);
	copy.set(new Uint8Array(w.buffer, w.byteOffset, w.byteLength));
	return copy.buffer;
}

export function deserializeWeights(
	buf: ArrayBuffer | Uint8Array,
	expectedLength: number,
): Float32Array {
	const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
	const expectedBytes = expectedLength * 4;
	if (bytes.byteLength !== expectedBytes) {
		throw new Error(`bad model weights length: ${bytes.byteLength} !== ${expectedBytes}`);
	}
	const copy = new ArrayBuffer(expectedBytes);
	new Uint8Array(copy).set(bytes);
	return new Float32Array(copy);
}

/** 32-bit FNV-1a hash, deterministic across platforms. */
function fnv1a(str: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < str.length; i++) {
		h ^= str.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return h >>> 0;
}

/** Common two-label public suffixes for registrable domain extraction (no external PSL dep). */
const TWO_LABEL_TLDS = new Set([
	"co.uk",
	"org.uk",
	"ac.uk",
	"gov.uk",
	"com.au",
	"net.au",
	"org.au",
	"co.nz",
	"co.jp",
	"ne.jp",
	"or.jp",
	"com.br",
	"com.cn",
	"com.hk",
	"com.sg",
	"com.tw",
	"co.in",
	"co.za",
	"co.kr",
	"com.mx",
]);

export function registrableDomain(domain: string): string {
	const d = domain.trim().toLowerCase().replace(/\.$/, "");
	if (!d) return "";
	const parts = d.split(".");
	if (parts.length <= 2) return d;
	const last2 = parts.slice(-2).join(".");
	if (TWO_LABEL_TLDS.has(last2) && parts.length >= 3) return parts.slice(-3).join(".");
	return last2;
}

function countBucket(n: number): string {
	if (n <= 0) return "0";
	if (n === 1) return "1";
	if (n <= 4) return "2-4";
	if (n <= 19) return "5-19";
	return "20+";
}

function rateBucket(num: number, den: number): string {
	if (den <= 0) return "0";
	return String(Math.min(4, Math.max(0, Math.round((num / den) * 4))));
}

/** Tokenizes a subject: lowercased, digit runs collapsed to `#`, capped at 32 tokens. */
export function subjectTokens(subject: string): string[] {
	const tokens: string[] = [];
	for (const word of mailWords(subject, true)) {
		tokens.push(word);
		if (tokens.length === 32) break;
	}
	return tokens;
}

/**
 * Extracts sparse hashed features into `2^14` buckets with signed feature hashing:
 * sender, domain, registrable domain, local-part class, List-Id, bulk flags, subject unigrams &
 * bigrams (lowercased, numbers collapsed), recipient class, rule that fired, and bucketed sender
 * counters.
 */
export function extractFeatures(input: FeatureInput): SparseFeature[] {
	const { parsed } = input;
	const raw = new Set<string>();
	const add = (f: string) => raw.add(f);

	const fromAddr = (parsed.from?.[0]?.email ?? "").trim().toLowerCase();
	if (fromAddr) {
		add(`from:${fromAddr}`);
		const dom = domainOf(fromAddr);
		if (dom) {
			add(`dom:${dom}`);
			const rdom = registrableDomain(dom);
			if (rdom) add(`rdom:${rdom}`);
		}
		const localClass = isIcloudRelay(fromAddr)
			? "relay"
			: isRoleSender(fromAddr)
				? "role"
				: "human";
		add(`lcls:${localClass}`);
	} else {
		add("lcls:none");
	}

	const asParsed = parsed as ParsedEmail;
	const hasListId = !!header(asParsed, "List-Id");
	add(hasListId ? "listid:1" : "listid:0");

	const bulk = isBulk(asParsed);
	add(bulk ? "bulk:1" : "bulk:0");
	if (header(asParsed, "List-Unsubscribe")) add("unsub:1");
	const prec = header(asParsed, "Precedence")?.toLowerCase();
	if (prec) add(`prec:${prec}`);
	const auto = header(asParsed, "Auto-Submitted")?.toLowerCase();
	if (auto && auto !== "no") add("auto:1");

	const tokens = subjectTokens(parsed.subject ?? "");
	for (let i = 0; i < tokens.length; i++) {
		add(`st:${tokens[i]}`);
		if (i + 1 < tokens.length) add(`sb:${tokens[i]}_${tokens[i + 1]}`);
	}

	const own = (input.own ?? []).map((a) => a.toLowerCase());
	const primary = own[0] ?? "";
	const otherOwn = new Set(own.slice(1));
	const pitchSet = new Set((input.pitchAddresses ?? []).map((a) => a.toLowerCase()));
	const visible = new Set<string>();
	for (const a of parsed.to ?? []) if (a.email) visible.add(a.email.toLowerCase());
	for (const a of parsed.cc ?? []) if (a.email) visible.add(a.email.toLowerCase());
	const allRcpts = new Set<string>(visible);
	for (const a of input.rcptTo ?? []) if (a) allRcpts.add(a.toLowerCase());

	let rcptClass = "bcc";
	if ([...allRcpts].some((r) => pitchSet.has(r))) rcptClass = "pitch";
	else if (primary && visible.has(primary)) rcptClass = "primary";
	else if ([...visible].some((r) => otherOwn.has(r))) rcptClass = "other_own";
	add(`rcpt:${rcptClass}`);
	// Mark Bcc explicitly when envelope recipient is not in visible To/Cc.
	if (rcptClass !== "bcc" && (input.rcptTo ?? []).some((r) => r && !visible.has(r.toLowerCase()))) {
		add("rcpt:bcc");
	}

	add(`rule:${input.ruleReason.toLowerCase()}`);

	const stats = input.senderStats;
	const recv = stats?.received ?? 0;
	const seenFast = stats?.seenFast ?? 0;
	const trashedUnread = stats?.trashedUnread ?? 0;
	const replied = stats?.replied ?? 0;
	add(`sc_recv:${countBucket(recv)}`);
	add(`sc_seen:${countBucket(seenFast)}`);
	add(`sc_trash:${countBucket(trashedUnread)}`);
	add(`sc_reply:${countBucket(replied)}`);
	if (recv > 0) {
		add(`sc_seen_r:${rateBucket(seenFast, recv)}`);
		add(`sc_trash_r:${rateBucket(trashedUnread, recv)}`);
		add(`sc_reply_r:${rateBucket(replied, recv)}`);
	}
	if (stats?.correctedTo) {
		let topCat: string | null = null;
		let topCount = 0;
		for (const [cat, count] of Object.entries(stats.correctedTo)) {
			if (count > topCount) {
				topCount = count;
				topCat = cat;
			}
		}
		if (topCat) add(`sc_corr:${topCat}`);
	}

	// Signed feature hashing into 2^14 buckets.
	const buckets = new Map<number, number>();
	const mask = MODEL_BUCKETS - 1;
	for (const feat of raw) {
		const h = fnv1a(feat);
		const idx = h & mask;
		const sign = (h >>> 14) & 1 ? 1 : -1;
		buckets.set(idx, (buckets.get(idx) ?? 0) + sign);
	}
	const out: SparseFeature[] = [];
	for (const [idx, val] of buckets) {
		if (val !== 0) out.push({ idx, val });
	}
	out.sort((a, b) => a.idx - b.idx);
	return out;
}

function sigmoid(z: number): number {
	if (z >= 0) {
		const e = Math.exp(-z);
		return 1 / (1 + e);
	}
	const e = Math.exp(z);
	return e / (1 + e);
}

/** Binary importance probability P(high | features). */
export function predictImportance(
	weights: Float32Array,
	features: readonly SparseFeature[],
	weightScale = 1,
): number {
	let dot = 0;
	for (let i = 0; i < features.length; i++) {
		const f = features[i] as SparseFeature;
		dot += (weights[f.idx] ?? 0) * f.val;
	}
	return sigmoid((weights[MODEL_BUCKETS] ?? 0) + weightScale * dot);
}

/** Multinomial category prediction (softmax over CATEGORIES). */
export function predictCategory(
	weights: Float32Array,
	features: readonly SparseFeature[],
	weightScale = 1,
): { category: Category; probability: number; probs: number[] } {
	const logits = new Array<number>(NUM_CATEGORIES);
	let maxLogit = -Infinity;
	for (let c = 0; c < NUM_CATEGORIES; c++) {
		const base = c * MODEL_STRIDE;
		let dot = 0;
		for (let i = 0; i < features.length; i++) {
			const f = features[i] as SparseFeature;
			dot += (weights[base + f.idx] ?? 0) * f.val;
		}
		const z = (weights[base + MODEL_BUCKETS] ?? 0) + weightScale * dot;
		logits[c] = z;
		if (z > maxLogit) maxLogit = z;
	}
	let sum = 0;
	const probs = new Array<number>(NUM_CATEGORIES);
	for (let c = 0; c < NUM_CATEGORIES; c++) {
		const e = Math.exp((logits[c] as number) - maxLogit);
		probs[c] = e;
		sum += e;
	}
	let bestIdx = 0;
	let bestProb = -1;
	for (let c = 0; c < NUM_CATEGORIES; c++) {
		const p = (probs[c] as number) / sum;
		probs[c] = p;
		if (p > bestProb) {
			bestProb = p;
			bestIdx = c;
		}
	}
	return {
		category: CATEGORIES[bestIdx] as Category,
		probability: bestProb,
		probs,
	};
}

/**
 * Applies the live model ONLY to verdicts produced by soft rules (transactional / newsletter /
 * marketing / unknown sender / other). Hard verdicts are never modified.
 */
export function applyModel(
	base: { verdict: Verdict; soft: boolean },
	features: readonly SparseFeature[],
	models: ModelPair | null,
	senderEligibleForHigh: boolean,
): AppliedVerdict {
	if (!base.soft || !models) {
		return {
			verdict: base.verdict,
			modelVersion: null,
			modelProb: null,
			impProb: null,
			catProb: null,
		};
	}

	const impProb = predictImportance(models.importance, features);
	const catPred = predictCategory(models.category, features);

	let category: Category = base.verdict.category;
	let importance: Importance = base.verdict.importance;
	let reason = base.verdict.reason;
	let modelVersion: number | null = null;
	let modelProb: number | null = null;

	// Only a detected credential may create a login category or schedule expiry.
	if (
		catPred.category !== "code" &&
		catPred.probability >= CATEGORY_THRESHOLD &&
		catPred.category !== category
	) {
		category = catPred.category;
		reason = `learned: ${category} (${catPred.probability.toFixed(2)})`;
		modelVersion = models.version;
		modelProb = catPred.probability;
		if ((category === "marketing" || category === "newsletter") && importance === "normal") {
			importance = "low";
		}
	}

	// Raise importance to `high` only at >= 0.9 and only for a sender with a replied or important
	// correction in the last 180 days.
	if (impProb >= IMPORTANCE_RAISE_THRESHOLD && senderEligibleForHigh && importance !== "high") {
		importance = "high";
		modelVersion = models.version;
		if (modelProb === null) {
			modelProb = impProb;
			reason = `learned: high (${impProb.toFixed(2)})`;
		}
	} else if (1 - impProb >= IMPORTANCE_LOWER_THRESHOLD && importance !== "low") {
		// Lower importance (normal -> low) when confident not important.
		importance = "low";
		modelVersion = models.version;
		if (modelProb === null) {
			modelProb = 1 - impProb;
			reason = `learned: low (${(1 - impProb).toFixed(2)})`;
		}
	}

	return {
		verdict: { ...base.verdict, category, importance, reason },
		modelVersion,
		modelProb,
		impProb,
		catProb: catPred.probability,
	};
}

/** Mulberry32 deterministic PRNG. */
export function createRng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Deterministic Fisher-Yates permutation of `[0, ..., n - 1]` for a given `(seed, epoch)`. */
export function shuffledOrder(n: number, seed: number, epoch: number): number[] {
	const order = Array.from({ length: n }, (_, i) => i);
	const rng = createRng((seed ^ Math.imul(epoch + 1, 0x9e3779b1)) >>> 0);
	for (let i = n - 1; i > 0; i--) {
		const j = Math.floor(rng() * (i + 1));
		const tmp = order[i] as number;
		order[i] = order[j] as number;
		order[j] = tmp;
	}
	return order;
}

/** Lazy L2 scaling factors for sparse mini-batch SGD (true weight = scale * stored). */
export interface WeightScales {
	imp: number;
	cat: number;
}

function flushImportanceWeights(impWeights: Float32Array, scales: WeightScales): void {
	const s = scales.imp;
	if (s === 1) return;
	for (let i = 0; i < MODEL_BUCKETS; i++) {
		const w = impWeights[i] as number;
		if (w !== 0) impWeights[i] = w * s;
	}
	scales.imp = 1;
}

function flushCategoryWeights(catWeights: Float32Array, scales: WeightScales): void {
	const s = scales.cat;
	if (s === 1) return;
	for (let c = 0; c < NUM_CATEGORIES; c++) {
		const base = c * MODEL_STRIDE;
		for (let i = 0; i < MODEL_BUCKETS; i++) {
			const w = catWeights[base + i] as number;
			if (w !== 0) catWeights[base + i] = w * s;
		}
	}
	scales.cat = 1;
}

/** Materializes lazy L2 scaling factors back into the weight arrays before serialization or eval. */
export function flushWeights(
	impWeights: Float32Array,
	catWeights: Float32Array,
	scales: WeightScales,
): void {
	flushImportanceWeights(impWeights, scales);
	flushCategoryWeights(catWeights, scales);
}

/**
 * Runs one mini-batch SGD step with L2 regularization on both models in place.
 * When `scales` is passed, L2 decay is applied lazily in O(1) instead of scanning all 147k weights.
 */
export function trainMiniBatch(
	impWeights: Float32Array,
	catWeights: Float32Array,
	batch: readonly TrainingExample[],
	lr: number,
	l2: number,
	scales?: WeightScales,
): void {
	// Accumulate sparse gradients for importance model.
	const impGrad = new Map<number, number>();
	let impBiasGrad = 0;
	let impCount = 0;

	// Accumulate sparse gradients for category model (key = c * MODEL_STRIDE + idx).
	const catGrad = new Map<number, number>();
	const catBiasGrad = new Float64Array(NUM_CATEGORIES);
	let catCount = 0;
	const impScale = scales?.imp ?? 1;
	const catScale = scales?.cat ?? 1;

	for (let b = 0; b < batch.length; b++) {
		const ex = batch[b] as TrainingExample;
		if (ex.impLabel !== null && ex.impWeight > 0) {
			const p = predictImportance(impWeights, ex.features, impScale);
			const err = (p - ex.impLabel) * ex.impWeight;
			impBiasGrad += err;
			for (let i = 0; i < ex.features.length; i++) {
				const f = ex.features[i] as SparseFeature;
				impGrad.set(f.idx, (impGrad.get(f.idx) ?? 0) + err * f.val);
			}
			impCount++;
		}
		if (ex.catLabel !== null && ex.catWeight > 0) {
			const { probs } = predictCategory(catWeights, ex.features, catScale);
			for (let c = 0; c < NUM_CATEGORIES; c++) {
				const target = c === ex.catLabel ? 1 : 0;
				const err = ((probs[c] as number) - target) * ex.catWeight;
				catBiasGrad[c] = (catBiasGrad[c] as number) + err;
				const base = c * MODEL_STRIDE;
				for (let i = 0; i < ex.features.length; i++) {
					const f = ex.features[i] as SparseFeature;
					const k = base + f.idx;
					catGrad.set(k, (catGrad.get(k) ?? 0) + err * f.val);
				}
			}
			catCount++;
		}
	}

	const decay = Math.max(0, 1 - lr * l2);

	if (impCount > 0) {
		const step = lr / impCount;
		if (scales) {
			if (decay === 0) {
				impWeights.fill(0, 0, MODEL_BUCKETS);
				scales.imp = 1;
			} else {
				scales.imp *= decay;
				if (scales.imp < 1e-4) flushImportanceWeights(impWeights, scales);
			}
			const inv = step / scales.imp;
			for (const [idx, g] of impGrad) {
				impWeights[idx] = (impWeights[idx] as number) - inv * g;
			}
		} else {
			for (let i = 0; i < MODEL_BUCKETS; i++) {
				const w = impWeights[i] as number;
				if (w !== 0) impWeights[i] = w * decay;
			}
			for (const [idx, g] of impGrad) {
				impWeights[idx] = (impWeights[idx] as number) - step * g;
			}
		}
		impWeights[MODEL_BUCKETS] = (impWeights[MODEL_BUCKETS] as number) - step * impBiasGrad;
	}

	if (catCount > 0) {
		const step = lr / catCount;
		if (scales) {
			if (decay === 0) {
				for (let c = 0; c < NUM_CATEGORIES; c++) {
					catWeights.fill(0, c * MODEL_STRIDE, c * MODEL_STRIDE + MODEL_BUCKETS);
				}
				scales.cat = 1;
			} else {
				scales.cat *= decay;
				if (scales.cat < 1e-4) flushCategoryWeights(catWeights, scales);
			}
			const inv = step / scales.cat;
			for (const [k, g] of catGrad) {
				catWeights[k] = (catWeights[k] as number) - inv * g;
			}
		} else {
			for (let c = 0; c < NUM_CATEGORIES; c++) {
				const base = c * MODEL_STRIDE;
				for (let i = 0; i < MODEL_BUCKETS; i++) {
					const w = catWeights[base + i] as number;
					if (w !== 0) catWeights[base + i] = w * decay;
				}
			}
			for (const [k, g] of catGrad) {
				catWeights[k] = (catWeights[k] as number) - step * g;
			}
		}
		for (let c = 0; c < NUM_CATEGORIES; c++) {
			const base = c * MODEL_STRIDE;
			catWeights[base + MODEL_BUCKETS] =
				(catWeights[base + MODEL_BUCKETS] as number) - step * (catBiasGrad[c] as number);
		}
	}
}

/** Deterministic mini-batch SGD training over `examples`. */
export function trainModels(
	examples: readonly TrainingExample[],
	opts: TrainOptions = {},
): { importance: Float32Array; category: Float32Array } {
	const lrBase = opts.lr ?? DEFAULT_LR;
	const l2 = opts.l2 ?? DEFAULT_L2;
	const batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;
	const epochs = opts.epochs ?? DEFAULT_EPOCHS;
	const seed = opts.seed ?? DEFAULT_SEED;

	const importance = emptyImportanceWeights();
	const category = emptyCategoryWeights();
	if (!examples.length) return { importance, category };

	const scales: WeightScales = { imp: 1, cat: 1 };
	for (let epoch = 0; epoch < epochs; epoch++) {
		const order = shuffledOrder(examples.length, seed, epoch);
		const lr = lrBase / (1 + 0.05 * epoch);
		for (let offset = 0; offset < order.length; offset += batchSize) {
			const batch: TrainingExample[] = [];
			const end = Math.min(offset + batchSize, order.length);
			for (let i = offset; i < end; i++)
				batch.push(examples[order[i] as number] as TrainingExample);
			trainMiniBatch(importance, category, batch, lr, l2, scales);
		}
	}
	flushWeights(importance, category, scales);
	return { importance, category };
}

function round6(n: number): number {
	return Math.round(n * 1e6) / 1e6;
}

/** Evaluates rules (+ optional model) on a weighted holdout set, computing metrics, lane confusion and top 20 misses. */
export function evaluateHoldout(
	holdout: readonly HoldoutExample[],
	models: ModelPair | null,
): HoldoutEvaluation {
	let tp = 0;
	let fp = 0;
	let fn = 0;
	let tn = 0;
	let laneCorrect = 0;
	let laneTotal = 0;
	let catCorrect = 0;
	let catTotal = 0;
	let importantCount = 0;
	const confusion: Record<string, Record<string, number>> = {};
	const missesBySender = new Map<string, MissSummary>();

	for (const ex of holdout) {
		const applied = applyModel(
			{ verdict: ex.ruleVerdict, soft: ex.soft },
			ex.features,
			models,
			ex.senderEligibleForHigh,
		);
		const pred = applied.verdict;

		let missed = false;
		const impW = ex.labelImportanceWeight ?? 1;
		if (ex.labelImportance !== null && impW > 0) {
			const wantHi = ex.labelImportance === "high";
			const gotHi = pred.importance === "high";
			if (wantHi) importantCount++;
			if (gotHi && wantHi) tp += impW;
			else if (gotHi) fp += impW;
			else if (wantHi) fn += impW;
			else tn += impW;
			if (gotHi !== wantHi) missed = true;
		}
		const catW = ex.labelCategoryWeight ?? 1;
		if (ex.labelCategory !== null && catW > 0) {
			catTotal += catW;
			laneTotal += catW;
			const wantLane = laneOf(ex.labelCategory);
			const gotLane = laneOf(pred.category);
			confusion[wantLane] ??= {};
			(confusion[wantLane] as Record<string, number>)[gotLane] =
				((confusion[wantLane] as Record<string, number>)[gotLane] ?? 0) + 1;
			if (pred.category === ex.labelCategory) catCorrect += catW;
			if (gotLane === wantLane) laneCorrect += catW;
			else missed = true;
		}
		if (missed) {
			const key = ex.sender || "(unknown)";
			const existing = missesBySender.get(key);
			if (existing) {
				existing.count += 1;
				existing.subject = ex.subject.slice(0, 200);
				existing.predicted = { category: pred.category, importance: pred.importance };
				existing.label = { category: ex.labelCategory, importance: ex.labelImportance };
			} else {
				missesBySender.set(key, {
					sender: key,
					subject: ex.subject.slice(0, 200),
					predicted: { category: pred.category, importance: pred.importance },
					label: { category: ex.labelCategory, importance: ex.labelImportance },
					count: 1,
				});
			}
		}
	}

	const topMisses = [...missesBySender.values()]
		.sort((a, b) => b.count - a.count || a.sender.localeCompare(b.sender))
		.slice(0, 20);

	return {
		metrics: {
			importantPrecision: tp + fp > 0 ? tp / (tp + fp) : 1,
			importantRecall: tp + fn > 0 ? tp / (tp + fn) : 1,
			laneAccuracy: laneTotal > 0 ? laneCorrect / laneTotal : 1,
			categoryAccuracy: catTotal > 0 ? catCorrect / catTotal : 1,
			tp: round6(tp),
			fp: round6(fp),
			fn: round6(fn),
			tn: round6(tn),
			laneCorrect: round6(laneCorrect),
			laneTotal: round6(laneTotal),
			catCorrect: round6(catCorrect),
			catTotal: round6(catTotal),
			total: holdout.length,
			importantCount,
		},
		confusion,
		topMisses,
	};
}

/**
 * Promotion gate:
 * - Important precision must not drop (`candidate >= baseline`)
 * - Important recall may drop at most 2 points (`candidate >= baseline - 0.02`)
 * - Lane accuracy must strictly improve (`candidate > baseline`)
 */
export function checkPromotionGate(
	baseline: EvalMetrics,
	candidate: EvalMetrics,
): { promote: boolean; reason: string } {
	const EPS = 1e-9;
	if (candidate.laneTotal <= EPS) {
		return { promote: false, reason: "no holdout lane labels" };
	}
	if (candidate.importantPrecision < baseline.importantPrecision - EPS) {
		return {
			promote: false,
			reason: `Important precision dropped (${(baseline.importantPrecision * 100).toFixed(1)}% -> ${(candidate.importantPrecision * 100).toFixed(1)}%)`,
		};
	}
	if (candidate.importantRecall < baseline.importantRecall - 0.02 - EPS) {
		return {
			promote: false,
			reason: `Important recall dropped more than 2 points (${(baseline.importantRecall * 100).toFixed(1)}% -> ${(candidate.importantRecall * 100).toFixed(1)}%)`,
		};
	}
	if (candidate.laneAccuracy <= baseline.laneAccuracy + EPS) {
		return {
			promote: false,
			reason: `lane accuracy did not improve (${(baseline.laneAccuracy * 100).toFixed(1)}% -> ${(candidate.laneAccuracy * 100).toFixed(1)}%)`,
		};
	}
	return {
		promote: true,
		reason: `lane accuracy improved ${(baseline.laneAccuracy * 100).toFixed(1)}% -> ${(candidate.laneAccuracy * 100).toFixed(1)}%`,
	};
}

export interface BinaryExample {
	features: SparseFeature[];
	label: 0 | 1;
	weight: number;
}

/** Trains a single binary one-vs-rest logistic model (`MODEL_STRIDE` Float32s) for a runtime split. */
export function trainBinaryWeights(
	examples: readonly BinaryExample[],
	opts: TrainOptions = {},
): Float32Array {
	const weights = emptyImportanceWeights();
	if (!examples.length) return weights;
	const lrBase = opts.lr ?? DEFAULT_LR;
	const l2 = opts.l2 ?? DEFAULT_L2;
	const batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;
	const epochs = opts.epochs ?? DEFAULT_EPOCHS;
	const seed = opts.seed ?? DEFAULT_SEED;
	const scales: WeightScales = { imp: 1, cat: 1 };

	for (let epoch = 0; epoch < epochs; epoch++) {
		const order = shuffledOrder(examples.length, seed, epoch);
		const lr = lrBase / (1 + 0.05 * epoch);
		const decay = Math.max(0, 1 - lr * l2);
		for (let offset = 0; offset < order.length; offset += batchSize) {
			const end = Math.min(offset + batchSize, order.length);
			const grad = new Map<number, number>();
			let biasGrad = 0;
			let count = 0;
			for (let i = offset; i < end; i++) {
				const ex = examples[order[i] as number] as BinaryExample;
				if (ex.weight <= 0) continue;
				const p = predictImportance(weights, ex.features, scales.imp);
				const err = (p - ex.label) * ex.weight;
				biasGrad += err;
				for (let j = 0; j < ex.features.length; j++) {
					const f = ex.features[j] as SparseFeature;
					grad.set(f.idx, (grad.get(f.idx) ?? 0) + err * f.val);
				}
				count++;
			}
			if (count === 0) continue;
			const step = lr / count;
			if (decay === 0) {
				weights.fill(0, 0, MODEL_BUCKETS);
				scales.imp = 1;
			} else {
				scales.imp *= decay;
				if (scales.imp < 1e-4) flushImportanceWeights(weights, scales);
			}
			const inv = step / scales.imp;
			for (const [idx, g] of grad) {
				weights[idx] = (weights[idx] as number) - inv * g;
			}
			weights[MODEL_BUCKETS] = (weights[MODEL_BUCKETS] as number) - step * biasGrad;
		}
	}
	flushImportanceWeights(weights, scales);
	return weights;
}

/**
 * Predicts the strongest active runtime split from per-split one-vs-rest binary models.
 * Used as the offline fallback when Workers AI and embedding kNN are unavailable.
 */
export function predictSplitModels(
	models: ReadonlyMap<string, Float32Array>,
	features: readonly SparseFeature[],
	threshold = 0.75,
	minMargin = 0.08,
): { category: Category; probability: number } | null {
	let bestCat: Category | null = null;
	let bestProb = -1;
	let secondProb = -1;
	for (const [cat, weights] of models) {
		if (weights.length !== MODEL_STRIDE) continue;
		const p = predictImportance(weights, features);
		if (p > bestProb) {
			secondProb = bestProb;
			bestProb = p;
			bestCat = cat;
		} else if (p > secondProb) {
			secondProb = p;
		}
	}
	if (!bestCat || bestProb < threshold) return null;
	if (secondProb >= 0 && bestProb - secondProb < minMargin) return null;
	return { category: bestCat, probability: bestProb };
}
