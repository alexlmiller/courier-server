// SPDX-License-Identifier: AGPL-3.0-only
// Nightly on-server triage training job, 3-day shadow promotion gate, and TriageReport
// (docs/extensions/triage.md).
import { authenticatedFrom } from "../account/spam";
import type { Store } from "../account/store";
import { methodsFor, type TypeDef, utcDate, writeObject } from "../jmap/objects";
import type { ParsedEmail } from "../mailcore";
import {
	ALERT_SENDERS_KEY,
	DEV_SENDERS_KEY,
	isContact,
	listedSender,
	MACHINE_DOMAINS_KEY,
	override,
	PITCH_ADDRESSES_KEY,
	senderCategorySetting,
	settingList,
} from "../push/policy";
import { newId } from "../util/ids";
import {
	type BinaryExample,
	checkPromotionGate,
	DEFAULT_BATCH_SIZE,
	DEFAULT_EPOCHS,
	DEFAULT_L2,
	DEFAULT_LR,
	DEFAULT_SEED,
	deserializeWeights,
	emptyCategoryWeights,
	emptyImportanceWeights,
	evaluateHoldout,
	extractFeatures,
	flushWeights,
	type HoldoutExample,
	LABEL_WEIGHTS,
	MODEL_STRIDE,
	type ModelPair,
	NUM_CATEGORIES,
	serializeWeights,
	shuffledOrder,
	type TrainingExample,
	trainBinaryWeights,
	trainMiniBatch,
	type WeightScales,
} from "./model";
import { CATEGORIES, type Category, classifyDetailed, isCategory, RULES_VERSION } from "./rules";
import { getSenderStats, isAgentActor, SEEN_FAST_MS, senderHasRecentHighSignal } from "./signals";
import { activeSplits, classifiableSplits, isCategorySlug, splitCategory } from "./splits";

export const TRAIN_WINDOW_MS = 180 * 86_400_000;
export const HOLDOUT_WINDOW_MS = 14 * 86_400_000;
export const SHADOW_PERIOD_MS = 3 * 86_400_000;
export const SHADOW_MAX_WAIT_MS = 14 * 86_400_000;
export const MIN_HOLDOUT_EMAILS = 30;
export const MIN_HOLDOUT_IMPORTANT = 5;
export const KEEP_RETIRED_MODELS = 2;
export const TRAIN_DAILY_MS = 86_400_000;
export const TRAIN_BUDGET_MS = 10_000;
export const SHADOW_KEEP_MS = 30 * 86_400_000;
export const MAX_REPORTS = 90;

const CAT_INDEX = new Map<string, number>(CATEGORIES.map((c, i) => [c, i]));

export interface LoadedModel extends ModelPair {
	createdAt: number;
}

type ModelRow = {
	version: number;
	kind: "importance" | "category";
	weights: ArrayBuffer;
	metrics: string;
	state: "shadow" | "live" | "retired";
	created_at: number;
};

/** Loads the latest model pair in `state` (`live` or `shadow`), or null if none is complete. */
export function loadModelPair(store: Store, state: "live" | "shadow"): LoadedModel | null {
	const rows = store.all<ModelRow>(
		"SELECT version, kind, weights, metrics, state, created_at FROM triage_model WHERE state = ? ORDER BY version DESC",
		state,
	);
	if (!rows.length) return null;
	const version = (rows[0] as ModelRow).version;
	const imp = rows.find((r) => r.version === version && r.kind === "importance");
	const cat = rows.find((r) => r.version === version && r.kind === "category");
	if (!imp || !cat) return null;
	if (
		imp.weights.byteLength !== MODEL_STRIDE * 4 ||
		cat.weights.byteLength !== NUM_CATEGORIES * MODEL_STRIDE * 4
	) {
		return null;
	}
	return {
		version,
		importance: deserializeWeights(imp.weights, MODEL_STRIDE),
		category: deserializeWeights(cat.weights, NUM_CATEGORIES * MODEL_STRIDE),
		createdAt: imp.created_at,
	};
}

/** Loads per-split one-vs-rest binary models for runtime splits (offline fallback). */
export function loadSplitModels(
	store: Store,
	allowedCategories?: ReadonlySet<string>,
): Map<string, Float32Array> {
	const out = new Map<string, Float32Array>();
	const rows = store.all<{ split_id: string; weights: ArrayBuffer }>(
		"SELECT split_id, weights FROM triage_split_model WHERE state = 'live' ORDER BY version DESC",
	);
	for (const r of rows) {
		if (out.has(r.split_id)) continue;
		if (allowedCategories && !allowedCategories.has(r.split_id)) continue;
		if (r.weights.byteLength !== MODEL_STRIDE * 4) continue;
		out.set(r.split_id, deserializeWeights(r.weights, MODEL_STRIDE));
	}
	return out;
}

/**
 * Keeps weights only for `live`, `shadow`, and the last `KEEP_RETIRED_MODELS` retired versions.
 * Older retired rows are deleted in a transaction (their metrics remain in `TriageReport`).
 */
export function pruneRetiredModels(store: Store): number {
	const oldVersions = store.all<{ version: number }>(
		`SELECT DISTINCT version FROM triage_model
		 WHERE state = 'retired'
		 ORDER BY version DESC
		 LIMIT -1 OFFSET ?`,
		KEEP_RETIRED_MODELS,
	);
	if (!oldVersions.length) return 0;
	store.tx(() => {
		for (const { version } of oldVersions) {
			store.run("DELETE FROM triage_model WHERE state = 'retired' AND version = ?", version);
		}
	});
	return oldVersions.length;
}

export interface TrainPayload {
	resume?: boolean;
	version?: number;
	epoch?: number;
	offset?: number;
	seed?: number;
	now?: number;
	budgetMs?: number;
	epochs?: number;
	batchSize?: number;
	lr?: number;
	l2?: number;
	impScale?: number;
	catScale?: number;
	/** Set false in tests to skip scheduling the next nightly run. */
	reschedule?: boolean;
}

export interface TrainRunResult {
	action: "shadow-waiting" | "promoted" | "retired" | "shadow-started" | "continued" | "no-data";
	liveVersion: number | null;
	shadowVersion: number | null;
	reportId: string | null;
	trainCount: number;
	holdoutCount: number;
}

interface BuiltDatasets {
	train: TrainingExample[];
	holdout: HoldoutExample[];
	/** All open-slug labeled examples (including runtime splits) for per-split one-vs-rest training. */
	splitLabeled: Array<{
		features: TrainingExample["features"];
		category: Category;
		weight: number;
	}>;
}

type StoredParsed = Omit<ParsedEmail, "searchText">;

function buildDatasets(
	store: Store,
	own: readonly string[],
	primaryDomain: string,
	now: number,
): BuiltDatasets {
	const windowStart = now - TRAIN_WINDOW_MS;
	const holdoutStart = now - HOLDOUT_WINDOW_MS;

	const ownLower = own.map((a) => a.toLowerCase());
	const pitchAddresses = settingList(store, PITCH_ADDRESSES_KEY);
	const devSenders = settingList(store, DEV_SENDERS_KEY);
	const machineDomains = settingList(store, MACHINE_DOMAINS_KEY);

	// 1. Explicit corrections, ordered oldest->newest so the latest correction wins.
	const agentCategories = new Map<string, Category>();
	type CorrRow = {
		train_category: number;
		email_id: string;
		corrected: string;
		category: string | null;
		at: number;
		actor: string | null;
	};
	const corrections = store.all<CorrRow>(
		`SELECT email_id, corrected, category, at, actor, train_category
		 FROM triage_correction
		 WHERE at >= ?
		 ORDER BY at ASC, id ASC`,
		windowStart,
	);

	interface ExplicitLabel {
		imp: 0 | 1 | null;
		cat: Category | null;
	}
	const explicit = new Map<string, ExplicitLabel>();
	const highSignalEmailIds = new Set<string>();
	for (const c of corrections) {
		if (isAgentActor(c.actor)) {
			if (c.train_category === 1 && c.category && isCategorySlug(c.category))
				agentCategories.set(c.email_id, c.category);
			continue;
		}
		const entry = explicit.get(c.email_id) ?? { imp: null, cat: null };
		let touched = false;
		if (c.corrected === "important") {
			entry.imp = 1;
			highSignalEmailIds.add(c.email_id);
			touched = true;
		} else if (c.corrected === "not-important") {
			entry.imp = 0;
			touched = true;
		} else if (c.corrected === "unsubscribed") {
			entry.imp = 0;
			entry.cat = isCategory(c.category) ? c.category : "marketing";
			touched = true;
		}
		if (c.category && isCategorySlug(c.category)) {
			entry.cat = c.category;
			touched = true;
		}
		if (touched) explicit.set(c.email_id, entry);
	}

	// 2. Implicit behavioral signals (non-agent) over the last 180 days.
	type SigRow = {
		email_id: string;
		kind: string;
		at: number;
		actor: string | null;
		value: string | null;
	};
	const signals = store.all<SigRow>(
		`SELECT email_id, kind, at, actor, value
		 FROM triage_signal
		 WHERE at >= ? AND kind IN ('replied', 'trashed', 'seen', 'ignored')
		 ORDER BY at ASC`,
		windowStart,
	);

	interface ImplicitLabel {
		imp: 0 | 1 | null;
		impWeight: number;
		cat: Category | null;
		catWeight: number;
	}
	const implicit = new Map<string, ImplicitLabel>();
	const setImp = (emailId: string, imp: 0 | 1, weight: number) => {
		const cur = implicit.get(emailId) ?? { imp: null, impWeight: 0, cat: null, catWeight: 0 };
		if (weight >= cur.impWeight) {
			cur.imp = imp;
			cur.impWeight = weight;
		}
		implicit.set(emailId, cur);
	};
	const setCat = (emailId: string, cat: Category, weight: number) => {
		const cur = implicit.get(emailId) ?? { imp: null, impWeight: 0, cat: null, catWeight: 0 };
		if (weight >= cur.catWeight) {
			cur.cat = cat;
			cur.catWeight = weight;
		}
		implicit.set(emailId, cur);
	};

	for (const s of signals) {
		if (isAgentActor(s.actor)) continue;
		if (s.kind === "replied") {
			highSignalEmailIds.add(s.email_id);
			setImp(s.email_id, 1, LABEL_WEIGHTS.replied);
			setCat(s.email_id, "person", LABEL_WEIGHTS.replied);
		} else if (s.kind === "trashed" && s.value === "unread") {
			setImp(s.email_id, 0, LABEL_WEIGHTS.trashedUnread);
		} else if (s.kind === "seen") {
			const elapsed = Number(s.value);
			if (!Number.isNaN(elapsed) && elapsed >= 0 && elapsed < SEEN_FAST_MS) {
				setImp(s.email_id, 1, LABEL_WEIGHTS.seenFast);
			}
		} else if (s.kind === "ignored") {
			setImp(s.email_id, 0, LABEL_WEIGHTS.ignored);
		}
	}

	const allEmailIds = [
		...new Set([...explicit.keys(), ...implicit.keys(), ...agentCategories.keys()]),
	].sort();
	const train: TrainingExample[] = [];
	const holdout: HoldoutExample[] = [];
	const splitLabeled: BuiltDatasets["splitLabeled"] = [];

	// Cache sender stats & eligibility within this build pass.
	const statsCache = new Map<string, ReturnType<typeof getSenderStats>>();
	const highCache = new Map<string, boolean>();
	const highSendersFromLabels = new Set<string>();
	const statsFor = (addr: string) => {
		let s = statsCache.get(addr);
		if (!s) {
			s = getSenderStats(store, addr);
			statsCache.set(addr, s);
		}
		return s;
	};
	const eligibleForHigh = (addr: string) => {
		let ok = highCache.get(addr);
		if (ok === undefined) {
			ok = senderHasRecentHighSignal(store, addr, now);
			highCache.set(addr, ok);
		}
		return ok;
	};

	for (const emailId of allEmailIds) {
		const row = store.one<{
			id: string;
			parsed: string;
			received_at: number;
			rcpt_to: string | null;
			owner_import: number;
			no_receipt: number;
		}>(
			`SELECT e.id, e.parsed, e.received_at, r.rcpt_to,
			        (e.receipt_id IS NULL AND e.imported_by IS 'owner') AS owner_import,
			        (e.receipt_id IS NULL) AS no_receipt
			 FROM email e
			 LEFT JOIN receipt r ON r.id = e.receipt_id
			 WHERE e.id = ? AND e.received_at >= ?`,
			emailId,
			windowStart,
		);
		if (!row) continue;

		let stored: StoredParsed;
		try {
			stored = JSON.parse(row.parsed) as StoredParsed;
		} catch {
			continue;
		}
		const parsed: ParsedEmail = { ...stored, searchText: "" };
		const auth = authenticatedFrom(parsed, {
			ownerImport: row.owner_import === 1,
			noReceipt: row.no_receipt === 1,
		});
		const authFrom = "address" in auth ? auth.address : null;
		const fromAddr = (parsed.from?.[0]?.email ?? "").trim().toLowerCase();
		if (fromAddr && highSignalEmailIds.has(emailId)) highSendersFromLabels.add(fromAddr);
		const rcpts = new Set<string>();
		if (row.rcpt_to) rcpts.add(row.rcpt_to.toLowerCase());
		for (const a of parsed.to ?? []) if (a.email) rcpts.add(a.email.toLowerCase());
		for (const a of parsed.cc ?? []) if (a.email) rcpts.add(a.email.toLowerCase());

		const rawSenderCat = authFrom ? senderCategorySetting(store, authFrom) : null;
		const rule = classifyDetailed({
			parsed,
			authFrom,
			contact: authFrom ? isContact(store, authFrom) : false,
			override: authFrom ? override(store, authFrom) : null,
			senderCategory: isCategorySlug(rawSenderCat) ? rawSenderCat : null,
			alertSender: authFrom ? listedSender(store, ALERT_SENDERS_KEY, authFrom) : false,
			loginLink: false,
			rcptTo: [...rcpts],
			own: ownLower,
			primaryDomain: primaryDomain.toLowerCase(),
			machineDomains,
			pitchAddresses,
			devSenders,
		});

		const features = extractFeatures({
			parsed,
			rcptTo: [...rcpts],
			own: ownLower,
			pitchAddresses,
			ruleReason: rule.verdict.reason,
			senderStats: fromAddr ? statsFor(fromAddr) : null,
		});

		// Explicit wins over implicit for the same email, for both training and holdout.
		const exp = explicit.get(emailId);
		const imp = implicit.get(emailId);
		let impLabel: 0 | 1 | null = null;
		let impWeight = 0;
		if (exp && exp.imp !== null) {
			impLabel = exp.imp;
			impWeight = LABEL_WEIGHTS.explicit;
		} else if (imp && imp.imp !== null) {
			impLabel = imp.imp;
			impWeight = imp.impWeight;
		}

		let catName: Category | null = null;
		let catWeight = 0;
		if (exp && exp.cat !== null) {
			catName = exp.cat;
			catWeight = LABEL_WEIGHTS.explicit;
		} else if (imp && imp.cat !== null) {
			catName = imp.cat;
			catWeight = imp.catWeight;
		}

		// Human labels always win. Keep agent feedback out of promotion metrics and importance.
		const agentCat = agentCategories.get(emailId);
		if (catName === null && agentCat && row.received_at < holdoutStart) {
			catName = agentCat;
			catWeight = 0.5;
		}
		if (impLabel === null && catName === null) continue;

		if (catName !== null && catWeight > 0) {
			splitLabeled.push({ features, category: catName, weight: catWeight });
		}

		// Time-split on the last 14 days: emails received within the holdout window are never trained on.
		if (row.received_at >= holdoutStart) {
			holdout.push({
				emailId,
				sender: fromAddr,
				subject: parsed.subject ?? "",
				ruleVerdict: rule.verdict,
				soft: rule.soft,
				features,
				senderEligibleForHigh: fromAddr ? eligibleForHigh(fromAddr) : false,
				labelCategory: isCategory(catName) ? catName : null,
				labelCategoryWeight: isCategory(catName) ? catWeight : 0,
				labelImportance: impLabel === null ? null : impLabel === 1 ? "high" : "low",
				labelImportanceWeight: impWeight,
			});
			continue;
		}

		const catLabel = catName !== null ? (CAT_INDEX.get(catName) ?? null) : null;
		if (impLabel !== null || catLabel !== null) {
			train.push({ features, impLabel, impWeight, catLabel, catWeight });
		}
	}

	for (const h of holdout) {
		if (!h.senderEligibleForHigh && h.sender && highSendersFromLabels.has(h.sender)) {
			h.senderEligibleForHigh = true;
		}
	}

	return { train, holdout, splitLabeled };
}

const MIN_SPLIT_MODEL_POSITIVES = 3;
const MIN_SPLIT_MODEL_NEGATIVES = 3;

/**
 * Trains one-vs-rest binary models for every active runtime split that has enough labeled examples,
 * persisting them in `triage_split_model` and removing stale deleted splits.
 */
export function trainSplitModelsFromData(
	store: Store,
	splitLabeled: BuiltDatasets["splitLabeled"],
	now: number,
): number {
	const activeCats = new Set(classifiableSplits(activeSplits(store)).map((s) => splitCategory(s)));
	let trained = 0;
	const updates: Array<{ splitId: string; weights: ArrayBuffer; positives: number }> = [];

	for (const cat of activeCats) {
		let positives = 0;
		let negatives = 0;
		const examples: BinaryExample[] = [];
		for (const item of splitLabeled) {
			const isPos = item.category === cat;
			if (isPos) positives++;
			else negatives++;
			examples.push({ features: item.features, label: isPos ? 1 : 0, weight: item.weight });
		}
		if (positives < MIN_SPLIT_MODEL_POSITIVES || negatives < MIN_SPLIT_MODEL_NEGATIVES) continue;
		const w = trainBinaryWeights(examples);
		updates.push({ splitId: cat, weights: serializeWeights(w), positives });
		trained++;
	}

	store.tx(() => {
		for (const u of updates) {
			store.run(
				`INSERT INTO triage_split_model (version, split_id, weights, metrics, state, created_at)
				 VALUES (1, ?, ?, ?, 'live', ?)
				 ON CONFLICT (version, split_id) DO UPDATE SET
					weights = excluded.weights,
					metrics = excluded.metrics,
					state = 'live',
					created_at = excluded.created_at`,
				u.splitId,
				u.weights,
				JSON.stringify({ positives: u.positives }),
				now,
			);
		}
		const existing = store.all<{ split_id: string }>(
			"SELECT DISTINCT split_id FROM triage_split_model",
		);
		for (const row of existing) {
			if (!activeCats.has(row.split_id)) {
				store.run("DELETE FROM triage_split_model WHERE split_id = ?", row.split_id);
			}
		}
	});
	return trained;
}

/** Public helper to train per-split one-vs-rest fallback models directly from account history. */
export function trainSplitModels(
	store: Store,
	own: readonly string[],
	primaryDomain: string,
	now = Date.now(),
): number {
	const { splitLabeled } = buildDatasets(store, own, primaryDomain, now);
	return trainSplitModelsFromData(store, splitLabeled, now);
}

function writeReport(
	store: Store,
	report: {
		now: number;
		liveVersion: number | null;
		shadowVersion: number | null;
		evaluatedVersion: number | null;
		gateDecision: string;
		gateReason: string | null;
		trainCount: number;
		holdoutCount: number;
		metrics: unknown;
		confusion: unknown;
		topMisses: unknown;
	},
): string {
	const id = newId("r");
	writeObject(
		store,
		"TriageReport",
		{
			id,
			createdAt: utcDate(report.now),
			rulesVersion: RULES_VERSION,
			liveVersion: report.liveVersion,
			shadowVersion: report.shadowVersion,
			evaluatedVersion: report.evaluatedVersion,
			gateDecision: report.gateDecision,
			gateReason: report.gateReason,
			trainCount: report.trainCount,
			holdoutCount: report.holdoutCount,
			metrics: report.metrics,
			confusion: report.confusion,
			topMisses: report.topMisses,
		},
		"c",
	);
	return id;
}

/**
 * Runs one step of the nightly `triage-train` job:
 * 1. If a `shadow` model exists and is < 3 days old, keeps waiting in shadow.
 * 2. If a `shadow` model exists and is >= 3 days old, checks the 14-day weighted holdout:
 *    - Requires at least 30 labeled emails and 5 Important labels; if unmet, keeps shadow waiting
 *      and re-checks nightly, retiring it if still unmet after 14 days.
 *    - Once met, runs the weighted promotion gate, promoting or retiring it, pruning older retired
 *      models, and writing a `TriageReport`.
 * 3. Trains a new `shadow` model over the last 180 days (excluding the 14-day holdout) using
 *    deterministic mini-batch SGD with L2, splitting across job continuations if the wall-time
 *    budget is hit.
 */
export function runTriageTrain(
	store: Store,
	own: readonly string[],
	primaryDomain: string,
	payload: TrainPayload = {},
): TrainRunResult {
	const started = Date.now();
	const now = payload.now ?? started;
	const budgetMs = payload.budgetMs ?? TRAIN_BUDGET_MS;
	const epochs = payload.epochs ?? DEFAULT_EPOCHS;
	const batchSize = payload.batchSize ?? DEFAULT_BATCH_SIZE;
	const lrBase = payload.lr ?? DEFAULT_LR;
	const l2 = payload.l2 ?? DEFAULT_L2;
	const seed = payload.seed ?? DEFAULT_SEED;
	const reschedule = payload.reschedule !== false;

	const scheduleNext = () => {
		if (reschedule) store.enqueueJob("triage-train", now + TRAIN_DAILY_MS, {});
	};

	let live = loadModelPair(store, "live");
	const shadow = loadModelPair(store, "shadow");

	// Phase 1: check any active shadow model (skip when resuming an in-progress training run).
	if (!payload.resume && shadow) {
		const shadowAge = now - shadow.createdAt;
		if (shadowAge < SHADOW_PERIOD_MS) {
			scheduleNext();
			return {
				action: "shadow-waiting",
				liveVersion: live?.version ?? null,
				shadowVersion: shadow.version,
				reportId: null,
				trainCount: 0,
				holdoutCount: 0,
			};
		}

		const { train, holdout } = buildDatasets(store, own, primaryDomain, now);
		const baselineEval = evaluateHoldout(holdout, live);
		const candidateEval = evaluateHoldout(holdout, shadow);
		const importantCount = candidateEval.metrics.importantCount;
		const minHoldoutMet =
			holdout.length >= MIN_HOLDOUT_EMAILS && importantCount >= MIN_HOLDOUT_IMPORTANT;

		if (!minHoldoutMet) {
			if (shadowAge < SHADOW_MAX_WAIT_MS) {
				const reason = `holdout below minimum (${holdout.length}/${MIN_HOLDOUT_EMAILS} labeled emails, ${importantCount}/${MIN_HOLDOUT_IMPORTANT} Important); keeping shadow to re-check nightly`;
				let reportId = "";
				store.tx(() => {
					reportId = writeReport(store, {
						now,
						liveVersion: live?.version ?? null,
						shadowVersion: shadow.version,
						evaluatedVersion: shadow.version,
						gateDecision: "shadow-waiting",
						gateReason: reason,
						trainCount: train.length,
						holdoutCount: holdout.length,
						metrics: { baseline: baselineEval.metrics, candidate: candidateEval.metrics },
						confusion: candidateEval.confusion,
						topMisses: candidateEval.topMisses,
					});
					scheduleNext();
				});
				return {
					action: "shadow-waiting",
					liveVersion: live?.version ?? null,
					shadowVersion: shadow.version,
					reportId,
					trainCount: train.length,
					holdoutCount: holdout.length,
				};
			}

			const reason = `holdout still below minimum after 14 days (${holdout.length}/${MIN_HOLDOUT_EMAILS} labeled emails, ${importantCount}/${MIN_HOLDOUT_IMPORTANT} Important)`;
			const metricsJson = JSON.stringify({
				baseline: baselineEval.metrics,
				candidate: candidateEval.metrics,
				gate: { promote: false, reason },
			});
			let reportId = "";
			store.tx(() => {
				store.run(
					"UPDATE triage_model SET state = 'retired', metrics = ? WHERE version = ?",
					metricsJson,
					shadow.version,
				);
				pruneRetiredModels(store);
				reportId = writeReport(store, {
					now,
					liveVersion: live?.version ?? null,
					shadowVersion: null,
					evaluatedVersion: shadow.version,
					gateDecision: "retired-insufficient-holdout",
					gateReason: reason,
					trainCount: train.length,
					holdoutCount: holdout.length,
					metrics: { baseline: baselineEval.metrics, candidate: candidateEval.metrics },
					confusion: candidateEval.confusion,
					topMisses: candidateEval.topMisses,
				});
				scheduleNext();
			});
			return {
				action: "retired",
				liveVersion: live?.version ?? null,
				shadowVersion: null,
				reportId,
				trainCount: train.length,
				holdoutCount: holdout.length,
			};
		}

		const gate = checkPromotionGate(baselineEval.metrics, candidateEval.metrics);

		const metricsJson = JSON.stringify({
			baseline: baselineEval.metrics,
			candidate: candidateEval.metrics,
			gate,
		});

		let reportId = "";
		store.tx(() => {
			if (gate.promote) {
				store.run("UPDATE triage_model SET state = 'retired' WHERE state = 'live'");
				store.run(
					"UPDATE triage_model SET state = 'live', metrics = ? WHERE version = ?",
					metricsJson,
					shadow.version,
				);
				live = shadow;
			} else {
				store.run(
					"UPDATE triage_model SET state = 'retired', metrics = ? WHERE version = ?",
					metricsJson,
					shadow.version,
				);
			}
			pruneRetiredModels(store);
			reportId = writeReport(store, {
				now,
				liveVersion: live?.version ?? null,
				shadowVersion: null,
				evaluatedVersion: shadow.version,
				gateDecision: gate.promote ? "promoted" : "retired",
				gateReason: gate.reason,
				trainCount: train.length,
				holdoutCount: holdout.length,
				metrics: { baseline: baselineEval.metrics, candidate: candidateEval.metrics },
				confusion: candidateEval.confusion,
				topMisses: candidateEval.topMisses,
			});
			scheduleNext();
		});

		return {
			action: gate.promote ? "promoted" : "retired",
			liveVersion: live?.version ?? null,
			shadowVersion: null,
			reportId,
			trainCount: train.length,
			holdoutCount: holdout.length,
		};
	}

	// Phase 2: train a new shadow candidate model, chunked by wall-time budget.
	const { train, holdout, splitLabeled } = buildDatasets(store, own, primaryDomain, now);
	if (!payload.resume && splitLabeled.length > 0) {
		trainSplitModelsFromData(store, splitLabeled, now);
	}
	if (!train.length) {
		const baselineEval = evaluateHoldout(holdout, live);
		let reportId = "";
		store.tx(() => {
			store.run("DELETE FROM triage_train_state");
			reportId = writeReport(store, {
				now,
				liveVersion: live?.version ?? null,
				shadowVersion: null,
				evaluatedVersion: null,
				gateDecision: "no-data",
				gateReason: "no training examples in the last 180 days",
				trainCount: 0,
				holdoutCount: holdout.length,
				metrics: { baseline: baselineEval.metrics, candidate: baselineEval.metrics },
				confusion: baselineEval.confusion,
				topMisses: baselineEval.topMisses,
			});
			scheduleNext();
		});
		return {
			action: "no-data",
			liveVersion: live?.version ?? null,
			shadowVersion: null,
			reportId,
			trainCount: 0,
			holdoutCount: holdout.length,
		};
	}

	let version = payload.version ?? 0;
	let startEpoch = payload.epoch ?? 0;
	let startOffset = payload.offset ?? 0;
	let impWeights = emptyImportanceWeights();
	let catWeights = emptyCategoryWeights();

	const scales: WeightScales = { imp: 1, cat: 1 };
	if (payload.resume) {
		const saved = store.one<{ imp_weights: ArrayBuffer; cat_weights: ArrayBuffer }>(
			"SELECT imp_weights, cat_weights FROM triage_train_state WHERE id = 1",
		);
		if (
			saved &&
			saved.imp_weights.byteLength === MODEL_STRIDE * 4 &&
			saved.cat_weights.byteLength === NUM_CATEGORIES * MODEL_STRIDE * 4
		) {
			impWeights = deserializeWeights(saved.imp_weights, MODEL_STRIDE);
			catWeights = deserializeWeights(saved.cat_weights, NUM_CATEGORIES * MODEL_STRIDE);
			if (typeof payload.impScale === "number") scales.imp = payload.impScale;
			if (typeof payload.catScale === "number") scales.cat = payload.catScale;
		} else {
			startEpoch = 0;
			startOffset = 0;
		}
	}
	if (!version) {
		const maxV =
			store.one<{ v: number | null }>("SELECT MAX(version) AS v FROM triage_model")?.v ?? 0;
		version = maxV + 1;
	}

	for (let epoch = startEpoch; epoch < epochs; epoch++) {
		const order = shuffledOrder(train.length, seed, epoch);
		const lr = lrBase / (1 + 0.05 * epoch);
		const from = epoch === startEpoch ? startOffset : 0;
		for (let offset = from; offset < order.length; offset += batchSize) {
			const end = Math.min(offset + batchSize, order.length);
			const batch: TrainingExample[] = [];
			for (let i = offset; i < end; i++) batch.push(train[order[i] as number] as TrainingExample);
			trainMiniBatch(impWeights, catWeights, batch, lr, l2, scales);

			const nextOffset = end < order.length ? end : 0;
			const nextEpoch = end < order.length ? epoch : epoch + 1;
			if (nextEpoch < epochs && Date.now() - started >= budgetMs) {
				store.tx(() => {
					store.run(
						`INSERT INTO triage_train_state (id, payload, imp_weights, cat_weights)
						 VALUES (1, ?, ?, ?)
						 ON CONFLICT (id) DO UPDATE SET
							payload = excluded.payload,
							imp_weights = excluded.imp_weights,
							cat_weights = excluded.cat_weights`,
						JSON.stringify({
							version,
							epoch: nextEpoch,
							offset: nextOffset,
							seed,
							impScale: scales.imp,
							catScale: scales.cat,
						}),
						serializeWeights(impWeights),
						serializeWeights(catWeights),
					);
					store.enqueueJob("triage-train", Date.now(), {
						resume: true,
						version,
						epoch: nextEpoch,
						offset: nextOffset,
						seed,
						now,
						budgetMs,
						epochs,
						batchSize,
						lr: lrBase,
						l2,
						impScale: scales.imp,
						catScale: scales.cat,
						reschedule,
					} satisfies TrainPayload);
				});
				return {
					action: "continued",
					liveVersion: live?.version ?? null,
					shadowVersion: null,
					reportId: null,
					trainCount: train.length,
					holdoutCount: holdout.length,
				};
			}
		}
	}

	// All epochs complete: materialize lazy L2 scaling, evaluate on holdout, persist shadow models and TriageReport.
	flushWeights(impWeights, catWeights, scales);
	const candidatePair: ModelPair = { version, importance: impWeights, category: catWeights };
	const baselineEval = evaluateHoldout(holdout, live);
	const candidateEval = evaluateHoldout(holdout, candidatePair);
	const metricsJson = JSON.stringify({
		baseline: baselineEval.metrics,
		candidate: candidateEval.metrics,
		trainCount: train.length,
		holdoutCount: holdout.length,
	});

	let reportId = "";
	store.tx(() => {
		store.run("DELETE FROM triage_train_state");
		store.run(
			`INSERT INTO triage_model (version, kind, weights, metrics, state, created_at)
			 VALUES (?, 'importance', ?, ?, 'shadow', ?)`,
			version,
			serializeWeights(impWeights),
			metricsJson,
			now,
		);
		store.run(
			`INSERT INTO triage_model (version, kind, weights, metrics, state, created_at)
			 VALUES (?, 'category', ?, ?, 'shadow', ?)`,
			version,
			serializeWeights(catWeights),
			metricsJson,
			now,
		);
		reportId = writeReport(store, {
			now,
			liveVersion: live?.version ?? null,
			shadowVersion: version,
			evaluatedVersion: version,
			gateDecision: "shadow-started",
			gateReason: `trained on ${train.length} examples; entering 3-day shadow period`,
			trainCount: train.length,
			holdoutCount: holdout.length,
			metrics: { baseline: baselineEval.metrics, candidate: candidateEval.metrics },
			confusion: candidateEval.confusion,
			topMisses: candidateEval.topMisses,
		});
		scheduleNext();
	});

	return {
		action: "shadow-started",
		liveVersion: live?.version ?? null,
		shadowVersion: version,
		reportId,
		trainCount: train.length,
		holdoutCount: holdout.length,
	};
}

/** TriageReport: read-only JMAP object, one per training/gate run. */
export const TRIAGE_REPORT: TypeDef = {
	name: "TriageReport",
	properties: {
		createdAt: { type: "UTCDate", serverSet: true },
		rulesVersion: { type: "any", serverSet: true },
		liveVersion: { type: "any", serverSet: true },
		shadowVersion: { type: "any", serverSet: true },
		evaluatedVersion: { type: "any", serverSet: true },
		gateDecision: { type: "string", serverSet: true },
		gateReason: { type: "string", serverSet: true },
		trainCount: { type: "any", serverSet: true },
		holdoutCount: { type: "any", serverSet: true },
		metrics: { type: "any", serverSet: true },
		confusion: { type: "any", serverSet: true },
		topMisses: { type: "any", serverSet: true },
	},
};

export const triageReportMethods = methodsFor(TRIAGE_REPORT);
