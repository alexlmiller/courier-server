// SPDX-License-Identifier: AGPL-3.0-only
// Triage in label-only mode (docs/extensions/triage.md): the rules run at ingest, their result is
// stored per email, high importance sets `$important`, and an inferred ask opens a ReplyOwed for
// the thread. Nothing is moved or deleted.
import { type AuthOrigin, authenticatedFrom } from "../account/spam";
import type { Store } from "../account/store";
import type { MailContext } from "../jmap/mail";
import { mailboxByRole } from "../jmap/mail";
import { deleteObject, findObjects, type TypeDef, writeObject } from "../jmap/objects";
import type { Args } from "../jmap/protocol";
import type { ParsedEmail } from "../mailcore";
import { type LoginAnchor, loginAnchors } from "../push/links";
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
import { detectLogin } from "./login";
import { applyModel, extractFeatures } from "./model";
import { noticeKind } from "./notices";
import { extractOrder, type OrderEvidence } from "./order-extract";
import { type OrderCache, orderProperty, saveOrder } from "./orders";
import {
	classifyDetailed,
	type Importance,
	type KeyFact,
	keyFacts,
	RULES_VERSION,
	replyAsk,
	type Verdict,
} from "./rules";
import {
	emailSender,
	getSenderStats,
	isAgentActor,
	recordReplySignal,
	recordSenderImportant,
	recordSenderReceived,
	senderHasRecentHighSignal,
} from "./signals";
import {
	activeSplits,
	classifiableSplits,
	emailCategoryCorrection,
	evaluateSplitRule,
	findSplitForCategory,
	groupsForCategory,
	isAllowedCategory,
	matchSplitAlwaysOverride,
	splitCategory,
} from "./splits";
import { loadModelPair } from "./train";
import {
	dismissedLogin,
	type MessageCard,
	type MessageTreatment,
	messageTreatment,
	visibleFacts,
} from "./treatment";

export {
	buildClassifierState,
	type ClassificationLogEntry,
	type ClassifyOptions,
	type ContextualResult,
	classifyEmailContextually,
	DEFAULT_TRIAGE_AI_MODEL,
	dailyAiBudgetUsed,
	extractBodyExcerpt,
	MIN_ACTION_REQUIRED_CONFIDENCE,
	MIN_AI_CONFIDENCE,
	MIN_AUTO_ROUTE_CONFIDENCE,
	type PreviewSplitItem,
	type PreviewSplitsResult,
	previewSplits,
	recentClassifications,
	runTriageClassify,
	type TriageClassifyDeps,
	type TriageClassifyPayload,
} from "./classify";
export {
	type AiRunFn,
	buildMarketingInterestProfile,
	DEFAULT_DIGEST_WINDOW_HOURS,
	evaluateMarketingDigestEligibility,
	generateMarketingDigest,
	isMarketingDigestDue,
	MARKETING_DIGEST,
	sanitizeDigestText,
} from "./digest";
export { detectLogin, type LoginDetection, type LoginLinkKind, type LoginTier } from "./login";
export {
	cosineInt16,
	disambiguateWithReranker,
	EMBEDDING_MODEL,
	embedAndStoreEmail,
	type FewShotExample,
	isEmbeddingEligible,
	loadEmailEmbedding,
	predictSemanticCategory,
	quantizeEmbedding,
	RERANKER_MODEL,
	rerankMarketingCandidates,
	retrieveFewShotCorrections,
	runTriageEmbed,
	type TriageEmbedPayload,
} from "./semantic";
export {
	expireLoginEmail,
	LOGIN_EXPIRE_MS,
	loginSenderPrior,
	TRIAGE_CORRECTION,
	TRIAGE_SUGGESTION,
} from "./signals";
export {
	activeSplits,
	classifiableSplits,
	DEFAULT_SPLITS,
	evaluateSplitRule,
	findSplitForCategory,
	isAllowedCategory,
	isCategorySlug,
	LEGACY_LANES_KEY,
	matchSplitAlwaysOverride,
	parseSplitRule,
	placeThread,
	type RuleEvalContext,
	SERVER_SPLITS_KEY,
	type SplitDef,
	type SplitOverrides,
	type SplitRollupDef,
	STARTER_VERSION,
	splitCategory,
	splitsVersion,
	starterPresets,
	starterSplits,
	validateSplitRule,
	validateSplits,
} from "./splits";
export { loadSplitModels, TRIAGE_REPORT, trainSplitModels, triageReportMethods } from "./train";

export const IMPORTANT = "$important";

export interface ShadowVerdict {
	modelVersion: number;
	importance: Importance;
	category: string;
	impProb: number | null;
	catProb: number | null;
}

export interface TriageResult extends Verdict, MessageTreatment {
	orderEvidence?: OrderEvidence | null;
	facts: KeyFact[];
	replyAsk: string | null;
	/** The authenticated sender is one of the owner's addresses. */
	fromOwner: boolean;
	modelVersion?: number | null;
	modelProb?: number | null;
	shadow?: ShadowVerdict | null;
	rollupId?: string | null;
	splitsVersion?: string | null;
	aiModel?: string | null;
	aiConfidence?: number | null;
	/** True when the category or a rollup within a pinned category needs a decision. */
	needsContextual?: boolean;
	rollupOnly?: boolean;
}

export { emailCategoryCorrection } from "./splits";

/**
 * True when the owner has already sent a message in this email's thread (by thread_id when
 * re-triaging, or by In-Reply-To / References matching a Sent message). Used so replies or new
 * people CC'd onto an active conversation are never misclassified as cold pitches.
 */
export function isThreadParticipant(
	store: Store,
	parsed: Pick<ParsedEmail, "inReplyTo" | "references">,
	emailId?: string,
): boolean {
	const sent = mailboxByRole(store, "sent");
	if (!sent) return false;
	if (emailId) {
		const hit = store.one(
			`SELECT 1 AS x FROM email e1
			 JOIN email e2 ON e2.thread_id = e1.thread_id
			 JOIN email_mailbox em ON em.email_id = e2.id AND em.mailbox_id = ?
			 WHERE e1.id = ? LIMIT 1`,
			sent,
			emailId,
		);
		if (hit) return true;
	}
	const refIds = [...(parsed.inReplyTo ?? []), ...(parsed.references ?? [])]
		.map((s) => s.trim())
		.filter(Boolean);
	for (const mid of refIds.slice(-10)) {
		const hit = store.one(
			`SELECT 1 AS x FROM email e
			 JOIN email_mailbox em ON em.email_id = e.id AND em.mailbox_id = ?
			 WHERE e.message_id = ? LIMIT 1`,
			sent,
			mid,
		);
		if (hit) return true;
	}
	return false;
}

/** The email was made by the owner's Email/import (docs/extensions/facts.md `authResult`). */
export function isOwnerImport(store: Store, emailId: string): boolean {
	return !!store.one(
		"SELECT 1 AS x FROM email WHERE id = ? AND receipt_id IS NULL AND imported_by = 'owner'",
		emailId,
	);
}

/** How an existing email reached the account, for `authenticatedFrom`. */
export function emailOrigin(store: Store, emailId: string): AuthOrigin {
	const r = store.one<{ none: number; owner: number }>(
		"SELECT receipt_id IS NULL AS none, (receipt_id IS NULL AND imported_by IS 'owner') AS owner FROM email WHERE id = ?",
		emailId,
	);
	return { ownerImport: r?.owner === 1, noReceipt: r?.none === 1 };
}

/** Runs the rules. Reads only; `recordTriage` or `upsertTriage` stores the result. */
export function runTriage(
	store: Store,
	parsed: ParsedEmail,
	own: string[],
	/** HTML evidence supplied by the ingest queue when raw MIME is unavailable. */
	anchors: readonly LoginAnchor[] = [],
	/** Envelope recipients for this delivery (from `receipt.rcpt_to`). */
	envelopeRcptTo: string[] = [],
	/** The account's primary domain (`env.PRIMARY_DOMAIN`). */
	primaryDomain = "",
	/** Existing email id when re-triaging, so owner/device category corrections win over rules/model. */
	emailId?: string,
	/** How the email reached the account; read from `email.imported_by` when `emailId` is given. */
	origin?: AuthOrigin,
	/** Raw MIME bytes when available (enables HTML anchor scoring for login links without subject gate). */
	raw?: Uint8Array,
	mode: "sort" | "upgrade" = "sort",
): TriageResult {
	const auth = authenticatedFrom(parsed, origin ?? (emailId ? emailOrigin(store, emailId) : {}));
	const authFrom = "address" in auth ? auth.address : null;
	const ownLower = own.map((a) => a.toLowerCase());
	const pitchAddresses = settingList(store, PITCH_ADDRESSES_KEY);
	const devSenders = settingList(store, DEV_SENDERS_KEY);
	const machineDomains = settingList(store, MACHINE_DOMAINS_KEY);
	const rcpts = new Set<string>();
	for (const a of envelopeRcptTo) if (a) rcpts.add(a.toLowerCase());
	for (const a of parsed.to ?? []) if (a.email) rcpts.add(a.email.toLowerCase());
	for (const a of parsed.cc ?? []) if (a.email) rcpts.add(a.email.toLowerCase());
	const contact = authFrom ? isContact(store, authFrom) : false;
	const threadParticipant = isThreadParticipant(store, parsed, emailId);
	const alertSender = authFrom ? listedSender(store, ALERT_SENDERS_KEY, authFrom) : false;
	const rawSenderCat = authFrom ? senderCategorySetting(store, authFrom) : null;
	const suppressed = dismissedLogin(store, parsed, authFrom, emailId);
	const links = raw ? loginAnchors(raw, parsed) : anchors;
	const login = detectLogin(parsed, { authFrom, anchors: links, suppressed });
	const input = {
		parsed,
		authFrom,
		contact,
		threadParticipant,
		override: authFrom ? override(store, authFrom) : null,
		senderCategory: isAllowedCategory(store, rawSenderCat) ? rawSenderCat : null,
		alertSender,
		login,
		rcptTo: [...rcpts],
		own: ownLower,
		primaryDomain: primaryDomain.toLowerCase(),
		machineDomains,
		pitchAddresses,
		devSenders,
	};
	const base = classifyDetailed(input);
	let verdict = base.verdict;
	let modelVersion: number | null = null;
	let modelProb: number | null = null;
	let shadowVerdict: ShadowVerdict | null = null;
	const correctedCategory = emailId ? emailCategoryCorrection(store, emailId) : null;
	const splits = activeSplits(store);
	const senderPinned = !!input.senderCategory && input.override !== "quiet";
	const notice = noticeKind(parsed);
	let retained: Row | undefined;
	let forcedOverride = false;

	if (correctedCategory !== null) {
		verdict = { ...verdict, category: correctedCategory, reason: "corrected" };
	} else if (verdict.category !== "code" && !senderPinned) {
		const evalCtx = {
			parsed,
			authFrom,
			contact,
			rcptTo: envelopeRcptTo,
			own: ownLower,
			category: verdict.category,
			importance: verdict.importance,
			reason: verdict.reason,
			hasCode: login.tier !== "none",
		};
		const forcedSplit = matchSplitAlwaysOverride(splits, evalCtx);
		if (forcedSplit) {
			forcedOverride = true;
			const cat = splitCategory(forcedSplit);
			const imp: Importance =
				input.override === "quiet"
					? "low"
					: verdict.importance === "high"
						? "high"
						: (forcedSplit.defaultImportance ?? "normal");
			verdict = {
				...verdict,
				category: cat,
				importance: imp,
				reason: `override: ${forcedSplit.name}`,
			};
		} else if (base.soft) {
			const live = loadModelPair(store, "live");
			const shadow = loadModelPair(store, "shadow");
			if (live || shadow) {
				const fromAddr = (parsed.from?.[0]?.email ?? "").trim().toLowerCase();
				const features = extractFeatures({
					parsed,
					rcptTo: [...rcpts],
					own: ownLower,
					pitchAddresses,
					ruleReason: base.verdict.reason,
					senderStats: fromAddr ? getSenderStats(store, fromAddr) : null,
				});
				const eligibleForHigh = fromAddr ? senderHasRecentHighSignal(store, fromAddr) : false;
				if (live) {
					const applied = applyModel(base, features, live, eligibleForHigh);
					verdict = applied.verdict;
					modelVersion = applied.modelVersion;
					modelProb = applied.modelProb;
				}
				if (shadow) {
					const sApplied = applyModel(base, features, shadow, eligibleForHigh);
					shadowVerdict = {
						modelVersion: shadow.version,
						importance: sApplied.verdict.importance,
						category: sApplied.verdict.category,
						impProb: sApplied.impProb,
						catProb: sApplied.catProb,
					};
				}
			}
		}
		// A rules upgrade runs locally. Preserve a valid hosted choice for unrelated
		// mail, without spending credits or overriding a new rule, notice or login.
		if (
			mode === "upgrade" &&
			emailId &&
			!forcedSplit &&
			!notice &&
			!input.override &&
			login.tier === "none" &&
			base.verdict.importance !== "high"
		) {
			const previous = store.one<Row>(
				"SELECT * FROM triage WHERE email_id=? AND ai_model IS NOT NULL",
				emailId,
			);
			if (previous) {
				const split = findSplitForCategory(splits, previous.category);
				if (
					(split || previous.category === "other" || previous.category === "person") &&
					!evaluateSplitRule(split?.overrides?.never, evalCtx)
				) {
					retained = previous;
					verdict = {
						...verdict,
						category: previous.category,
						reason: previous.reason,
						importance: previous.importance,
					};
					modelVersion = null;
					modelProb = null;
				}
			}
		}
		// Never applies to the rule engine and local model just as it does to hosted
		// decisions. Keep importance independent from category placement.
		const target = findSplitForCategory(splits, verdict.category);
		if (!forcedSplit && target && evaluateSplitRule(target.overrides?.never, evalCtx)) {
			verdict = {
				...verdict,
				category: "other",
				reason: `excluded: ${target.name}`,
				rollupKey: null,
			};
			modelVersion = null;
			modelProb = null;
		}
	}

	const facts = keyFacts(parsed, authFrom, login);
	const treatment = messageTreatment(parsed, login, facts);
	const orderEvidence =
		store.policy.shared ||
		!authFrom ||
		treatment.sensitive ||
		treatment.cards.some((c) => c.kind === "calendar") ||
		ownLower.includes(authFrom)
			? null
			: extractOrder(parsed, authFrom, links);
	const rollupOnly = correctedCategory !== null || forcedOverride || senderPinned;
	const needsContextual =
		classifiableSplits(splits).length > 0 &&
		verdict.category !== "code" &&
		!treatment.sensitive &&
		notice !== "document signing" &&
		verdict.reason !== "delivery bounce" &&
		(!rollupOnly || groupsForCategory(splits, verdict.category).length > 0);

	return {
		...verdict,
		...treatment,
		...(orderEvidence ? { orderEvidence } : {}),
		facts,
		replyAsk: replyAsk(input, ownLower),
		fromOwner: !!authFrom && ownLower.includes(authFrom),
		modelVersion,
		modelProb,
		shadow: shadowVerdict,
		rollupId:
			retained?.rollup_id &&
			groupsForCategory(splits, retained.category).some((g) => g.id === retained?.rollup_id)
				? retained.rollup_id
				: null,
		splitsVersion: retained?.splits_version ?? null,
		aiModel: retained?.ai_model ?? null,
		aiConfidence: retained?.ai_confidence ?? null,
		needsContextual,
		rollupOnly,
	};
}

/**
 * Upserts a triage result for an existing email (re-triage job): updates the `triage` row, syncs
 * `$important` unless the owner recorded an importance correction, and appends an Email change
 * only when the triage fields or `$important` actually changed. Never creates ReplyOwed, alerts,
 * moves or deletes. Inside a transaction.
 */
export function upsertTriage(store: Store, emailId: string, t: TriageResult): void {
	const old = store.one<Row>(
		"SELECT importance, reason, category, rollup_key, facts, reply_ask, rules_version, model_version, model_prob, message_type, subject_key, state, rollup_id, splits_version, ai_model, ai_confidence, cards, sensitive FROM triage WHERE email_id = ?",
		emailId,
	);
	const hadImportant = !!store.one(
		"SELECT 1 AS x FROM email_keyword WHERE email_id = ? AND keyword = ?",
		emailId,
		IMPORTANT,
	);
	const correctedCategory = emailCategoryCorrection(store, emailId);
	// Rebuild facts and rules without discarding a current grouping or a manual importance.
	const keepGroup =
		correctedCategory !== null &&
		old?.category === correctedCategory &&
		(!old.rollup_id ||
			groupsForCategory(activeSplits(store), correctedCategory).some(
				(r) => r.id === old.rollup_id,
			));
	const corrected = !!store.one(
		"SELECT 1 AS x FROM triage_correction WHERE email_id = ? AND corrected IN ('important', 'not-important') LIMIT 1",
		emailId,
	);
	// Replaying an expired or already-used code must not put it back in Important.
	const expired =
		old?.category === "code" &&
		old.importance === "normal" &&
		t.category === "code" &&
		t.loginKind !== "reset";
	const importance =
		old && (corrected || correctedCategory !== null || expired) ? old.importance : t.importance;
	const category = correctedCategory ?? t.category;
	const reason = correctedCategory !== null ? "corrected" : t.reason;
	const factsJson = JSON.stringify(t.facts);
	const cards = JSON.stringify(t.cards);
	const sensitive = t.sensitive ? 1 : 0;
	const modelVersion = correctedCategory !== null ? null : (t.modelVersion ?? null);
	const modelProb = correctedCategory !== null ? null : (t.modelProb ?? null);
	const messageType = t.messageType ?? null;
	const subjectKey = t.subjectKey ?? null;
	const state = t.state ?? null;
	const rollupId = keepGroup
		? old.rollup_id
		: correctedCategory !== null
			? null
			: (t.rollupId ?? null);
	const splitsVer = keepGroup
		? old.splits_version
		: correctedCategory !== null
			? null
			: (t.splitsVersion ?? null);
	const aiModel = correctedCategory !== null ? null : (t.aiModel ?? null);
	const aiConfidence = correctedCategory !== null ? null : (t.aiConfidence ?? null);
	const rowChanged =
		!old ||
		old.importance !== importance ||
		old.category !== category ||
		old.reason !== reason ||
		old.facts !== factsJson ||
		old.cards !== cards ||
		old.sensitive !== sensitive ||
		old.rollup_key !== t.rollupKey ||
		old.reply_ask !== t.replyAsk ||
		old.model_version !== modelVersion ||
		old.model_prob !== modelProb ||
		old.message_type !== messageType ||
		old.subject_key !== subjectKey ||
		old.state !== state ||
		old.rollup_id !== rollupId ||
		old.splits_version !== splitsVer ||
		old.ai_model !== aiModel ||
		old.ai_confidence !== aiConfidence;
	if (rowChanged || old.rules_version !== RULES_VERSION) {
		store.run(
			`INSERT INTO triage (email_id, importance, reason, category, rollup_key, facts, reply_ask, rules_version, model_version, model_prob, message_type, subject_key, state, rollup_id, splits_version, ai_model, ai_confidence, cards, sensitive)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (email_id) DO UPDATE SET
				importance = excluded.importance,
				reason = excluded.reason,
				category = excluded.category,
				rollup_key = excluded.rollup_key,
				facts = excluded.facts,
				reply_ask = excluded.reply_ask,
				rules_version = excluded.rules_version,
				model_version = excluded.model_version,
				model_prob = excluded.model_prob,
				message_type = excluded.message_type,
				subject_key = excluded.subject_key,
				state = excluded.state,
				rollup_id = excluded.rollup_id,
				splits_version = excluded.splits_version,
				ai_model = excluded.ai_model,
				ai_confidence = excluded.ai_confidence,
				cards=excluded.cards, sensitive=excluded.sensitive`,
			emailId,
			importance,
			reason,
			category,
			t.rollupKey,
			factsJson,
			t.replyAsk,
			RULES_VERSION,
			modelVersion,
			modelProb,
			messageType,
			subjectKey,
			state,
			rollupId,
			splitsVer,
			aiModel,
			aiConfidence,
			cards,
			sensitive,
		);
	}
	saveOrder(store, emailId, t.orderEvidence ?? null);
	const wantImportant = corrected ? hadImportant : importance === "high";
	if (!corrected) {
		if (wantImportant && !hadImportant)
			store.run(
				"INSERT OR IGNORE INTO email_keyword (email_id, keyword) VALUES (?, ?)",
				emailId,
				IMPORTANT,
			);
		else if (!wantImportant && hadImportant)
			store.run("DELETE FROM email_keyword WHERE email_id = ? AND keyword = ?", emailId, IMPORTANT);
	}
	if (rowChanged || wantImportant !== hadImportant) store.change("Email", emailId, "u");
}

/**
 * Stores the triage result for a newly imported Inbox email (Email/import): writes the `triage`
 * (and optional `triage_shadow`) row and updates `triage_sender.received` for non-agent imports,
 * without touching ReplyOwed, alerts or reply signals. Inside the import transaction.
 */
export function recordImportedTriage(store: Store, emailId: string, t: TriageResult): void {
	store.run(
		`INSERT INTO triage (email_id, importance, reason, category, rollup_key, facts, reply_ask, rules_version, model_version, model_prob, message_type, subject_key, state, rollup_id, splits_version, ai_model, ai_confidence, cards, sensitive)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		emailId,
		t.importance,
		t.reason,
		t.category,
		t.rollupKey,
		JSON.stringify(t.facts),
		t.replyAsk,
		RULES_VERSION,
		t.modelVersion ?? null,
		t.modelProb ?? null,
		t.messageType ?? null,
		t.subjectKey ?? null,
		t.state ?? null,
		t.rollupId ?? null,
		t.splitsVersion ?? null,
		t.aiModel ?? null,
		t.aiConfidence ?? null,
		JSON.stringify(t.cards),
		t.sensitive ? 1 : 0,
	);
	if (t.orderEvidence && !t.fromOwner && !t.sensitive && t.reason !== "delivery bounce")
		saveOrder(store, emailId, t.orderEvidence, "create");
	if (t.shadow) {
		store.run(
			`INSERT OR REPLACE INTO triage_shadow (email_id, model_version, importance, category, imp_prob, cat_prob, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			emailId,
			t.shadow.modelVersion,
			t.shadow.importance,
			t.shadow.category,
			t.shadow.impProb,
			t.shadow.catProb,
			Date.now(),
		);
	}
	if (!t.fromOwner && !isAgentActor(store.actor)) {
		const sender = emailSender(store, emailId);
		if (sender) recordSenderReceived(store, sender, emailId);
	}
}

/**
 * Stores the result for a new email and updates its thread's ReplyOwed: the owner writing in the
 * thread clears it, an inferred ask opens or moves it. Inside the ingest transaction.
 */
export function recordTriage(
	store: Store,
	emailId: string,
	threadId: string,
	t: TriageResult,
	inferReply: boolean,
	own: readonly string[] = [],
): void {
	store.run(
		`INSERT INTO triage (email_id, importance, reason, category, rollup_key, facts, reply_ask, rules_version, model_version, model_prob, message_type, subject_key, state, rollup_id, splits_version, ai_model, ai_confidence, cards, sensitive)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		emailId,
		t.importance,
		t.reason,
		t.category,
		t.rollupKey,
		JSON.stringify(t.facts),
		t.replyAsk,
		RULES_VERSION,
		t.modelVersion ?? null,
		t.modelProb ?? null,
		t.messageType ?? null,
		t.subjectKey ?? null,
		t.state ?? null,
		t.rollupId ?? null,
		t.splitsVersion ?? null,
		t.aiModel ?? null,
		t.aiConfidence ?? null,
		JSON.stringify(t.cards),
		t.sensitive ? 1 : 0,
	);
	if (t.orderEvidence && !t.fromOwner && !t.sensitive && t.reason !== "delivery bounce")
		saveOrder(store, emailId, t.orderEvidence, "create");
	if (t.shadow) {
		store.run(
			`INSERT OR REPLACE INTO triage_shadow (email_id, model_version, importance, category, imp_prob, cat_prob, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			emailId,
			t.shadow.modelVersion,
			t.shadow.importance,
			t.shadow.category,
			t.shadow.impProb,
			t.shadow.catProb,
			Date.now(),
		);
	}
	if (t.fromOwner) {
		clearReplyOwed(store, threadId);
		recordReplySignal(store, threadId, own, { excludeEmailId: emailId, actor: "owner" });
		return;
	}
	if (inferReply) {
		const sender = emailSender(store, emailId);
		if (sender) recordSenderReceived(store, sender, emailId);
	}
	if (!inferReply || !t.replyAsk) return;
	const existing = findObjects(store, "ReplyOwed", "threadId", threadId)[0];
	const obj = {
		id: existing?.id ?? newId("y"),
		threadId,
		emailId,
		ask: t.replyAsk,
		source: existing?.source ?? "inferred",
		since: existing?.since ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
	};
	writeObject(store, "ReplyOwed", obj, existing ? "u" : "c");
}

export function clearReplyOwed(store: Store, threadId: string): void {
	for (const r of findObjects(store, "ReplyOwed", "threadId", threadId))
		deleteObject(store, "ReplyOwed", r.id as string);
}

/** Clears the ReplyOwed that names this email (it is being destroyed). */
export function clearOwedEmail(store: Store, emailId: string): void {
	for (const r of findObjects(store, "ReplyOwed", "emailId", emailId))
		deleteObject(store, "ReplyOwed", r.id as string);
}

/**
 * The owner's send into the thread was accepted: clears its ReplyOwed when the owed email arrived
 * no later than the submission was created (a reply can't answer a later message).
 */
export function clearAnswered(store: Store, threadId: string, submittedAt: number): void {
	for (const r of findObjects(store, "ReplyOwed", "threadId", threadId)) {
		const owed = store.one<{ t: number }>(
			"SELECT received_at AS t FROM email WHERE id = ?",
			r.emailId as string,
		);
		if (!owed || owed.t <= submittedAt) deleteObject(store, "ReplyOwed", r.id as string);
	}
}

/** Clears ReplyOwed for each thread that has no email left in the Inbox (an archive). */
export function clearArchived(store: Store, threadIds: Iterable<string>): void {
	const inbox = mailboxByRole(store, "inbox");
	if (!inbox) return;
	for (const threadId of new Set(threadIds)) {
		if (!findObjects(store, "ReplyOwed", "threadId", threadId).length) continue;
		const inInbox = store.one(
			`SELECT 1 AS x FROM email e JOIN email_mailbox m ON m.email_id = e.id
			 WHERE e.thread_id = ? AND m.mailbox_id = ? LIMIT 1`,
			threadId,
			inbox,
		);
		if (!inInbox) clearReplyOwed(store, threadId);
	}
}

type Row = {
	importance: Importance;
	reason: string;
	category: string;
	rollup_key: string | null;
	facts: string;
	cards: string;
	sensitive: number;
	reply_ask: string | null;
	rules_version: number;
	model_version: number | null;
	model_prob: number | null;
	message_type: string | null;
	subject_key: string | null;
	state: string | null;
	rollup_id: string | null;
	splits_version: string | null;
	ai_model: string | null;
	ai_confidence: number | null;
};

/** The Email `triage` property, or null for mail triage hasn't seen (junk, or older mail). */
export function triageProperty(store: Store, emailId: string, cache?: OrderCache): Args | null {
	const r = store.one<Row>("SELECT * FROM triage WHERE email_id = ?", emailId);
	const cards: MessageCard[] = r ? JSON.parse(r.cards) : [];
	const order = orderProperty(store, emailId, cache);
	if (order && !cards.some((c) => c.kind === "purchase"))
		cards.push({ kind: "purchase", fields: [] });
	if (!r && order)
		return {
			cards,
			order,
			keyFacts: [],
			importance: "normal",
			category: "transactional",
			reason: "order history",
			rulesVersion: RULES_VERSION,
			rollupKey: null,
			replyAsk: null,
		};
	return r
		? {
				importance: r.importance,
				reason: r.reason,
				category: r.category,
				rollupKey: r.rollup_key,
				keyFacts: visibleFacts(JSON.parse(r.facts), cards),
				...(order ? { order } : {}),
				cards,
				replyAsk: r.reply_ask,
				rulesVersion: r.rules_version,
				...(r.model_version !== null
					? { modelVersion: r.model_version, modelProb: r.model_prob }
					: {}),
				...(r.message_type ? { messageType: r.message_type } : {}),
				...(r.subject_key ? { subjectKey: r.subject_key } : {}),
				...(r.state ? { state: r.state } : {}),
				...(r.rollup_id ? { rollupId: r.rollup_id } : {}),
				...(r.splits_version ? { splitsVersion: r.splits_version } : {}),
				...(r.ai_model ? { aiModel: r.ai_model } : {}),
				...(r.ai_confidence !== null ? { aiConfidence: r.ai_confidence } : {}),
			}
		: null;
}

export function recordCorrection(
	store: Store,
	emailId: string,
	corrected: "important" | "not-important" | "reply-done" | "reply-needed",
): void {
	const t = store.one<{ importance: string; rules_version: number }>(
		"SELECT importance, rules_version FROM triage WHERE email_id = ?",
		emailId,
	);
	// The actor (owner, device:… or agent:…) lets training weigh or drop agent corrections.
	const now = Date.now();
	store.run(
		"INSERT INTO triage_correction (email_id, importance, corrected, rules_version, at, actor) VALUES (?, ?, ?, ?, ?, ?)",
		emailId,
		t?.importance ?? null,
		corrected,
		t?.rules_version ?? null,
		now,
		store.actor,
	);
	if (corrected === "important") recordSenderImportant(store, emailId, now, store.actor);
}

/** Logs a client's `$important` change on an email triage has seen. */
export function noteImportantChange(store: Store, emailId: string, before: boolean): void {
	const after = !!store.one(
		"SELECT 1 AS x FROM email_keyword WHERE email_id = ? AND keyword = ?",
		emailId,
		IMPORTANT,
	);
	if (after === before) return;
	if (!store.one("SELECT 1 AS x FROM triage WHERE email_id = ?", emailId)) return;
	recordCorrection(store, emailId, after ? "important" : "not-important");
}

function latestEmail(store: Store, threadId: string): string | null {
	return (
		store.one<{ id: string }>(
			"SELECT id FROM email WHERE thread_id = ? ORDER BY received_at DESC LIMIT 1",
			threadId,
		)?.id ?? null
	);
}

/**
 * A thread the owner owes a reply on. The server opens one from an inferred ask; a client opens
 * one by hand ("needs reply") and destroys one to mark it done. Both are corrections.
 */
export const REPLY_OWED: TypeDef = {
	name: "ReplyOwed",
	properties: {
		threadId: { type: "Id", required: true, immutable: true },
		emailId: { type: "Id", serverSet: true },
		ask: { type: "string", serverSet: true },
		source: { type: "string", serverSet: true },
		since: { type: "UTCDate", serverSet: true },
	},
	unique: "threadId",
	beforeCreate: (ctx, obj) =>
		ctx.store.one("SELECT 1 AS x FROM thread WHERE id = ?", obj.threadId as string)
			? null
			: { type: "invalidProperties", properties: ["threadId"] },
	afterCreate: (ctx: MailContext, obj) => {
		const emailId = latestEmail(ctx.store, obj.threadId as string);
		obj.emailId = emailId;
		obj.ask = null;
		obj.source = "manual";
		obj.since = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
		writeObject(ctx.store, "ReplyOwed", obj, "u");
		if (emailId) recordCorrection(ctx.store, emailId, "reply-needed");
	},
	afterDestroy: (ctx: MailContext, obj) => {
		const emailId =
			(obj.emailId as string | null) ?? latestEmail(ctx.store, obj.threadId as string);
		if (obj.source === "inferred" && emailId) recordCorrection(ctx.store, emailId, "reply-done");
	},
};
