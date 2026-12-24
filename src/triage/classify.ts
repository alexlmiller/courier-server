// SPDX-License-Identifier: AGPL-3.0-only
// Contextual-first runtime split classifier.
// Classifies inbound mail against the account's live `server.splits` definitions (and enabled
// contextual rollups) using Cloudflare Workers AI ZDR with typed choices, dynamic
// few-shot owner corrections, deterministic overrides/vetoes, and local fallback tiers.
import { readBlob } from "../account/blobs";
import { applyPostTriageNewsletterRouting } from "../account/routing";
import { type AuthOrigin, authenticatedFrom } from "../account/spam";
import type { Store } from "../account/store";
import { recordAudit } from "../jmap/audit";
import { mailboxByRole } from "../jmap/mail";
import { isJunk } from "../jmap/spam";
import { type ParsedEmail, partBodyValue } from "../mailcore";
import {
	type AlertReason,
	isBulk,
	isContact,
	override,
	senderCategorySetting,
} from "../push/policy";
import { ownWords } from "../util/quote";
import { buildQuestions, groupQuestion, parseDecision, readGroup } from "./decisions";
import { type AiRunFn, sanitizeDigestText } from "./digest";
import { ACTIVE_INBOX, ALLOWS_CONTEXT, inboxCandidate } from "./inbox";
import { finishDelivery, personalChoice } from "./learning";
import { extractFeatures, predictSplitModels } from "./model";
import { noticeKind } from "./notices";
import { type Category, header, type Importance, type KeyFact, ownText } from "./rules";
import {
	embedAndStoreEmail,
	type FewShotExample,
	isEmbeddingEligible,
	loadEmailEmbedding,
	predictSemanticCategory,
	retrieveFewShotCorrections,
} from "./semantic";
import { getSenderStats } from "./signals";
import {
	activeSplits,
	classifiableSplits,
	emailCategoryCorrection,
	evaluateSplitRule,
	findSplitForCategory,
	groupsForCategory,
	isCategorySlug,
	matchSplitAlwaysOverride,
	placeThread,
	type RuleEvalContext,
	type SplitDef,
	splitCategory,
	splitsVersion,
	validateSplits,
} from "./splits";
import { loadSplitModels } from "./train";

import {
	DEFAULT_TRIAGE_AI_MODEL,
	GatewayBudgetReached,
	gatewayPaused,
	observeDecision,
	ROLLUP_MODEL,
} from "./workers-ai";

export { DEFAULT_TRIAGE_AI_MODEL, ROLLUP_MODEL } from "./workers-ai";
export const MIN_AI_CONFIDENCE = 0.6;
export const MIN_ACTION_REQUIRED_CONFIDENCE = 0.85;
// Routing may disclose or dispose of mail. Apply a higher bar than for a reversible label.
export const MIN_AUTO_ROUTE_CONFIDENCE = 0.95;
const MAX_BODY_CHARS = 1500;
const MAX_CLASSIFY_TRIES = 2;
const CLASSIFY_RETRY_BACKOFF_MS = [15_000, 60_000];
const IMPORTANT_KW = "$important";

export interface ContextualResult {
	experiment?: {
		baseline: string;
		candidate: string;
		baselineGroup: string | null;
		proposedGroup: string | null;
	};
	category: Category;
	importance: Importance;
	rollupId: string | null;
	reason: string;
	confidence: number | null;
	actionRequired: boolean;
	aiModel: string | null;
	splitsVersion: string;
	source:
		| "corrected"
		| "code"
		| "sender-override"
		| "rule-override"
		| "ai"
		| "semantic-knn"
		| "split-model"
		| "stage0";
	rollupOnly?: boolean;
	budgetLimited?: boolean;
	/** True when an AI call threw a transient runtime error (eligible for job retry). */
	transientError?: boolean;
}

export interface ClassifyOptions {
	own: readonly string[];
	primaryDomain?: string | undefined;
	model?: string | undefined;
	splits?: readonly SplitDef[] | undefined;
	raw?: Uint8Array | null | undefined;
	now?: number | undefined;
	dryRun?: boolean | undefined;
	skipEmbed?: boolean | undefined;
	/** A local-only import may preview rules without loading models or calling hosted services. */
	rulesOnly?: boolean;
	rollupOnly?: boolean | undefined;
	stillCurrent?: () => boolean;
}

export interface TriageClassifyPayload {
	emailId: string;
	deferAlert?: boolean | undefined;
	fallbackKind?: AlertReason | "other" | null | undefined;
	tries?: number | undefined;
	retriage?: boolean | undefined;
	/** Explicit Inbox re-sort, distinct from silent refresh, preview or import. */
	routeNewsletters?: boolean;
	/** Background work must never replay delivery effects. */
	inboxOnly?: boolean;
	rollupOnly?: boolean;
	ifStale?: boolean;
	/** One later retry window after the short retries have all failed. */
	recovery?: boolean;
}

export interface TriageClassifyDeps {
	store: Store;
	ai?: AiRunFn | undefined;
	bucket?: R2Bucket | undefined;
	raw?: Uint8Array | undefined;
	own: readonly string[];
	primaryDomain?: string | undefined;
	model?: string | undefined;
	scheduled?: (() => void) | undefined;
	owned?: (() => boolean) | undefined;
}

export interface PreviewSplitItem {
	placements: ReturnType<typeof placeThread>["placements"];
	matches: string[];
	emailId: string;
	subject: string;
	from: string;
	receivedAt: number;
	currentCategory: string;
	currentImportance: Importance;
	currentRollupId: string | null;
	proposedCategory: string;
	proposedImportance: Importance;
	proposedRollupId: string | null;
	confidence: number | null;
	actionRequired: boolean;
	reason: string;
	source: ContextualResult["source"];
	changed: boolean;
	manuallyCorrected: boolean;
}

export interface PreviewSplitsResult {
	counts: Record<string, number>;
	overlap: number;
	splitsVersion: string;
	model: string;
	items: PreviewSplitItem[];
}

export interface ClassificationLogEntry {
	emailId: string;
	subject: string;
	from: string;
	receivedAt: number;
	category: string;
	importance: Importance;
	rollupId: string | null;
	reason: string;
	aiModel: string | null;
	aiConfidence: number | null;
	splitsVersion: string | null;
}

// ---------------------------------------------------------------------------------------------
// Decision attempts for display only (`triage_ai_budget`, unjournaled)

function utcDay(now: number): string {
	return new Date(now).toISOString().slice(0, 10);
}

function recordDecisionAttempt(store: Store, now = Date.now()): void {
	store.tx(() => {
		store.run(
			"INSERT INTO triage_ai_budget (day, used) VALUES (?, 1) ON CONFLICT (day) DO UPDATE SET used = used + 1",
			utcDay(now),
		);
		store.run("DELETE FROM triage_ai_budget WHERE day < ?", utcDay(now - 14 * 86_400_000));
	});
}

export function dailyAiBudgetUsed(store: Store, now = Date.now()): number {
	return (
		store.one<{ used: number }>("SELECT used FROM triage_ai_budget WHERE day = ?", utcDay(now))
			?.used ?? 0
	);
}

// ---------------------------------------------------------------------------------------------
// Prompt & schema construction

function stripHtmlBasic(html: string): string {
	return html
		.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
		.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, "\n")
		.replace(/<[^>]+>/g, " ")
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;/gi, "'");
}

function stripControlChars(s: string): string {
	let out = "";
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if ((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || c === 0x7f) {
			out += " ";
		} else {
			out += s[i] as string;
		}
	}
	return out;
}

function cleanUntrustedText(text: string, maxChars: number): string {
	const noUrls = text.replace(/https?:\/\/[^\s)>\]"']+/gi, (url) => {
		try {
			const u = new URL(url);
			return `[link:${u.hostname}]`;
		} catch {
			return "[link]";
		}
	});
	const safe = stripControlChars(noUrls.replace(/<\/?email_content>/gi, "[email_content]"))
		.replace(/[ \t]+/g, " ")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return safe.length > maxChars ? `${safe.slice(0, maxChars - 1)}…` : safe;
}

/** Extracts clean own-message body text capped to 1,500 chars for contextual classification. */
export function extractBodyExcerpt(parsed: ParsedEmail, raw?: Uint8Array | null): string {
	let body = "";
	if (raw && raw.byteLength > 0) {
		const textId = parsed.textBody.find(
			(id) => parsed.parts.find((p) => p.partId === id)?.type === "text/plain",
		);
		if (textId !== undefined) {
			try {
				body = ownWords(partBodyValue(raw, parsed, textId, 16_000).value);
			} catch {
				body = "";
			}
		}
		if (!body.trim()) {
			const htmlId = parsed.htmlBody.find(
				(id) => parsed.parts.find((p) => p.partId === id)?.type === "text/html",
			);
			if (htmlId !== undefined) {
				try {
					body = ownWords(stripHtmlBasic(partBodyValue(raw, parsed, htmlId, 32_000).value));
				} catch {
					body = "";
				}
			}
		}
	}
	if (!body.trim()) {
		body = ownText(parsed) || parsed.preview || "";
	}
	return cleanUntrustedText(body, MAX_BODY_CHARS);
}

export interface PromptEmailContext {
	parsed: ParsedEmail;
	authFrom: string | null;
	rcptTo: readonly string[];
	contact: boolean;
	threadParticipant: boolean;
	bulk: boolean;
	bodyExcerpt: string;
}

export function buildClassifierState(
	email: PromptEmailContext,
	examples: readonly FewShotExample[],
): string {
	const fromObj = email.parsed.from?.[0];
	const fromDisplay = fromObj?.name
		? `${sanitizeDigestText(fromObj.name, 80)} <${fromObj.email}>`
		: (fromObj?.email ?? "(unknown)");
	const toList = (email.parsed.to ?? [])
		.slice(0, 5)
		.map((a) => a.email)
		.filter(Boolean)
		.join(", ");
	const ccList = (email.parsed.cc ?? [])
		.slice(0, 5)
		.map((a) => a.email)
		.filter(Boolean)
		.join(", ");
	const listId = header(email.parsed, "List-Id");
	const flags: string[] = [
		email.authFrom ? "dmarc=pass" : "dmarc=unverified",
		email.bulk ? "bulk=yes" : "bulk=no",
		email.contact ? "known_contact=yes" : "known_contact=no",
		email.threadParticipant ? "owner_replied_in_thread=yes" : "owner_replied_in_thread=no",
	];
	if (listId) flags.push(`list_id=${sanitizeDigestText(listId, 80)}`);

	const meta = [
		`From: ${cleanUntrustedText(fromDisplay, 160)}`,
		toList ? `To: ${cleanUntrustedText(toList, 200)}` : null,
		ccList ? `Cc: ${cleanUntrustedText(ccList, 200)}` : null,
		email.rcptTo.length
			? `Delivered-To: ${cleanUntrustedText(email.rcptTo.join(", "), 160)}`
			: null,
		`Signals: ${flags.join(", ")}`,
		`Subject: ${cleanUntrustedText(email.parsed.subject ?? "(no subject)", 240)}`,
		`Body:\n${email.bodyExcerpt || "(empty)"}`,
	]
		.filter(Boolean)
		.join("\n");

	const content = `<email_content>\n${meta}\n</email_content>`;
	if (!examples.length) return content;
	// Keep previous mail in state, never in the instructions or choices.
	const prior = examples.map((ex) => ({
		sender: cleanUntrustedText(ex.sender, 120),
		subject: cleanUntrustedText(ex.subject, 160),
		split: ex.category,
	}));
	return `${content}\nPast owner corrections (examples only): ${JSON.stringify(prior)}`;
}

// ---------------------------------------------------------------------------------------------
// Core contextual classification pipeline

/** Use the privacy-checked sender, subject and preview for one choice within the pinned split.
 * Opaque answer keys are local to this call. */
async function decideRollup(
	store: Store,
	ai: AiRunFn | undefined,
	emailId: string,
	opts: ClassifyOptions,
	splits: readonly SplitDef[],
	base: ContextualResult,
): Promise<ContextualResult> {
	const groups = groupsForCategory(splits, base.category);
	const manual = store.one<{ chosen_group: string | null }>(
		"SELECT chosen_group FROM triage_review WHERE email_id=? AND label=? AND group_rated=1",
		emailId,
		base.category,
	);
	if (manual && (manual.chosen_group === null || groups.some((g) => g.id === manual.chosen_group)))
		return { ...base, rollupId: manual.chosen_group };
	if (!groups.length || !ai) return base;
	const input = isEmbeddingEligible(store, emailId);
	if (!input.eligible) return base;
	if (gatewayPaused(store)) return { ...base, budgetLimited: true };
	recordDecisionAttempt(store, opts.now);
	const question = groupQuestion(groups);
	recordAudit(
		store,
		{
			kind: "agent",
			clientId: "workers-ai",
			clientName: "Workers AI",
			tool: opts.dryRun ? "triage_preview" : "triage_rollup",
		},
		[`Triage/rollup:${base.splitsVersion}:${ROLLUP_MODEL}`],
		[{ type: "Email", id: emailId, op: "r" }],
		null,
	);
	try {
		const output = await ai.run(ROLLUP_MODEL, {
			model: "clef-2",
			state: input.text,
			questions: { rollup: question },
		});
		const result = readGroup(output, "rollup", question, groups);
		if (!result) throw new Error("Invalid grouping response");
		observeDecision(store, "grouping", true);
		return {
			...base,
			...result,
			aiModel: ROLLUP_MODEL,
		};
	} catch (error) {
		if (error instanceof GatewayBudgetReached) return { ...base, budgetLimited: true };
		observeDecision(store, "grouping", false);
		return { ...base, transientError: true };
	}
}

function isOwnerThreadParticipant(
	store: Store,
	parsed: Pick<ParsedEmail, "inReplyTo" | "references">,
	emailId: string,
): boolean {
	const sent = mailboxByRole(store, "sent");
	if (!sent) return false;
	const hit = store.one(
		`SELECT 1 AS x FROM email e1
		 JOIN email e2 ON e2.thread_id = e1.thread_id
		 JOIN email_mailbox em ON em.email_id = e2.id AND em.mailbox_id = ?
		 WHERE e1.id = ? LIMIT 1`,
		sent,
		emailId,
	);
	if (hit) return true;
	const refIds = [...(parsed.inReplyTo ?? []), ...(parsed.references ?? [])]
		.map((s) => s.trim())
		.filter(Boolean);
	for (const mid of refIds.slice(-10)) {
		const refHit = store.one(
			`SELECT 1 AS x FROM email e
			 JOIN email_mailbox em ON em.email_id = e.id AND em.mailbox_id = ?
			 WHERE e.message_id = ? LIMIT 1`,
			sent,
			mid,
		);
		if (refHit) return true;
	}
	return false;
}

function importanceForSplit(
	stage0Importance: Importance,
	chosenSplit: SplitDef | undefined,
	senderOverride: "alert" | "quiet" | null,
	promoteActionRequired: boolean,
): Importance {
	if (senderOverride === "quiet") return "low";
	if (stage0Importance === "high") return "high";
	if (promoteActionRequired) return "high";
	if (chosenSplit?.defaultImportance) return chosenSplit.defaultImportance;
	return "normal";
}

/**
 * Classifies an email against `opts.splits ?? activeSplits(store)`:
 * 1. Deterministic Stage 0 overrides (owner correction, login code, senderCategory, split `overrides.always`)
 * 2. Contextual Workers AI ZDR classifier with dynamic few-shot corrections + post-guards (`overrides.never`,
 *    confidence floor, hardened `actionRequired`)
 * 3. Fallbacks: embedding kNN -> per-split one-vs-rest binary models -> Stage 0 verdict.
 *
 * Always runs Workers AI calls outside any SQLite transaction.
 */
export async function classifyEmailContextually(
	store: Store,
	ai: AiRunFn | undefined,
	emailId: string,
	opts: ClassifyOptions,
): Promise<ContextualResult | null> {
	const now = opts.now ?? Date.now();
	const splits = opts.splits ?? activeSplits(store);
	const version = splitsVersion(splits);
	const model = opts.model?.trim() || DEFAULT_TRIAGE_AI_MODEL;

	const row = store.one<{
		id: string;
		parsed: string;
		receipt_id: string | null;
		imported_by: string | null;
		rcpt_to: string | null;
	}>(
		`SELECT e.id, e.parsed, e.receipt_id, e.imported_by, r.rcpt_to
		 FROM email e
		 LEFT JOIN receipt r ON r.id = e.receipt_id
		 WHERE e.id = ?`,
		emailId,
	);
	if (!row) return null;

	let parsed: ParsedEmail;
	try {
		parsed = { ...(JSON.parse(row.parsed) as Omit<ParsedEmail, "searchText">), searchText: "" };
	} catch {
		return null;
	}

	const tr = store.one<{
		importance: Importance;
		category: string;
		reason: string;
		facts: string;
		rollup_id: string | null;
	}>(
		"SELECT importance, category, reason, facts, rollup_id FROM triage WHERE email_id = ?",
		emailId,
	);
	const stage0Category: Category = tr?.category ?? "other";
	const stage0Importance: Importance = tr?.importance ?? "normal";
	const stage0Reason = tr?.reason ?? "stage0";
	let facts: KeyFact[] = [];
	if (tr?.facts) {
		try {
			const f = JSON.parse(tr.facts) as KeyFact[];
			if (Array.isArray(f)) facts = f;
		} catch {
			facts = [];
		}
	}

	const origin: AuthOrigin = {
		ownerImport: row.receipt_id === null && row.imported_by === "owner",
		noReceipt: row.receipt_id === null,
	};
	const auth = authenticatedFrom(parsed, origin);
	const authFrom = "address" in auth ? auth.address : null;
	const fromAddr = (parsed.from?.[0]?.email ?? "").trim().toLowerCase();
	const ownLower = opts.own.map((a) => a.toLowerCase());
	const rcpts = new Set<string>();
	if (row.rcpt_to) rcpts.add(row.rcpt_to.toLowerCase());
	for (const a of parsed.to ?? []) if (a.email) rcpts.add(a.email.toLowerCase());
	for (const a of parsed.cc ?? []) if (a.email) rcpts.add(a.email.toLowerCase());
	const rcptList = [...rcpts];

	const contact = authFrom ? isContact(store, authFrom) : false;
	const threadParticipant = isOwnerThreadParticipant(store, parsed, emailId);
	const senderOverride = authFrom ? override(store, authFrom) : null;
	const bulk = isBulk(parsed);
	const hasCode =
		stage0Category === "code" || facts.some((f) => f.kind === "code" || f.kind === "loginLink");

	// Only confirmed logins pin the category. Legacy guesses still block hosted processing.
	if (stage0Category === "code") {
		return {
			category: stage0Category,
			importance: stage0Importance,
			rollupId: null,
			reason: stage0Reason,
			confidence: 1,
			actionRequired: false,
			aiModel: null,
			splitsVersion: version,
			source: "code",
		};
	}

	// A correction pins the split and importance, not the grouping within it. Preview obeys it too.
	const corrected = emailCategoryCorrection(store, emailId);
	if (corrected !== null || stage0Reason === "corrected" || opts.rollupOnly) {
		const pinned = corrected !== null || stage0Reason === "corrected";
		return decideRollup(store, ai, emailId, opts, splits, {
			category: corrected ?? stage0Category,
			importance: stage0Importance,
			rollupId: null,
			reason: pinned ? "corrected" : stage0Reason,
			confidence: null,
			actionRequired: false,
			aiModel: null,
			splitsVersion: version,
			source: pinned ? "corrected" : "stage0",
			rollupOnly: true,
		});
	}

	const active = classifiableSplits(splits);
	if (active.length === 0)
		return {
			category: stage0Category,
			importance: stage0Importance,
			rollupId: tr?.rollup_id ?? null,
			reason: stage0Reason,
			confidence: null,
			actionRequired: false,
			aiModel: null,
			splitsVersion: version,
			source: "stage0",
		};
	const allowedCategories = new Set(["other", ...active.map((s) => splitCategory(s))]);

	// Stage 0 hard guard 3: explicit `triage.senderCategory` for this sender.
	const rawSenderCat = authFrom ? senderCategorySetting(store, authFrom) : null;
	if (rawSenderCat && isCategorySlug(rawSenderCat) && allowedCategories.has(rawSenderCat)) {
		const chosen = findSplitForCategory(active, rawSenderCat);
		return decideRollup(store, ai, emailId, opts, splits, {
			category: rawSenderCat,
			importance: importanceForSplit(stage0Importance, chosen, senderOverride, false),
			rollupId: null,
			reason: "sender category",
			confidence: 1,
			actionRequired: false,
			aiModel: null,
			splitsVersion: version,
			source: "sender-override",
		});
	}

	// Stage 0 hard guard 4: deterministic split `overrides.always` (respecting `overrides.never`).
	const notice = noticeKind(parsed);
	const evalCtx: RuleEvalContext = {
		parsed,
		authFrom,
		contact,
		rcptTo: row.rcpt_to ? [row.rcpt_to] : [],
		own: ownLower,
		category: stage0Category,
		importance: stage0Importance,
		// A previous override replaces the original reason in storage.
		reason: notice ?? stage0Reason,
		hasCode,
	};
	const forcedSplit = matchSplitAlwaysOverride(splits, evalCtx);
	if (forcedSplit) {
		return decideRollup(store, ai, emailId, opts, splits, {
			category: splitCategory(forcedSplit),
			importance: importanceForSplit(stage0Importance, forcedSplit, senderOverride, false),
			rollupId: null,
			reason: `override: ${forcedSplit.name}`,
			confidence: 1,
			actionRequired: false,
			aiModel: null,
			splitsVersion: version,
			source: "rule-override",
		});
	}

	const excluded = evaluateSplitRule(
		findSplitForCategory(active, stage0Category)?.overrides?.never,
		evalCtx,
	);
	const fallback: ContextualResult = {
		category: excluded ? "other" : stage0Category,
		importance: stage0Importance,
		rollupId: excluded ? null : (tr?.rollup_id ?? null),
		reason: excluded ? "excluded by rule" : stage0Reason,
		confidence: null,
		actionRequired: false,
		aiModel: null,
		splitsVersion: version,
		source: excluded ? "rule-override" : "stage0",
	};
	if (opts.rulesOnly || hasCode || notice === "document signing") return fallback;

	// Privacy opt-out check (`triage.privateDomains` or code tokens).
	const elig = isEmbeddingEligible(store, emailId);

	// Load or compute embedding for few-shot retrieval and semantic fallback.
	let embedding: Int16Array | null = loadEmailEmbedding(store, emailId);
	if (
		!embedding &&
		elig.eligible &&
		ai &&
		model === DEFAULT_TRIAGE_AI_MODEL &&
		!opts.dryRun &&
		!opts.skipEmbed &&
		!gatewayPaused(store)
	) {
		embedding = await embedAndStoreEmail(store, ai, emailId, now);
		if (opts.stillCurrent && !opts.stillCurrent()) return null;
	}

	// Tier 1: Contextual Workers AI ZDR classifier.
	let transientError = false;
	let budgetLimited = false;
	// Only this reviewed, stateless Workers AI model is approved for general classification.
	if (
		ai &&
		elig.eligible &&
		model === DEFAULT_TRIAGE_AI_MODEL &&
		isEmbeddingEligible(store, emailId).eligible
	) {
		budgetLimited = gatewayPaused(store);
		if (!budgetLimited) {
			recordDecisionAttempt(store, now);
			const examples = retrieveFewShotCorrections(
				store,
				embedding,
				fromAddr || null,
				allowedCategories,
				emailId,
			);
			const bodyExcerpt = extractBodyExcerpt(parsed, opts.raw);
			const state = buildClassifierState(
				{
					parsed,
					authFrom,
					rcptTo: rcptList,
					contact,
					threadParticipant,
					bulk,
					bodyExcerpt,
				},
				examples,
			);
			const plan = buildQuestions(splits);

			// Preview leaves classifications untouched but still uses an external service.
			recordAudit(
				store,
				{
					kind: "agent",
					clientId: "workers-ai",
					clientName: "Workers AI",
					tool: opts.dryRun ? "triage_preview" : "triage_classify",
				},
				[`Triage/classify:${version}:${model}`],
				[emailId, ...examples.map((e) => e.emailId)].map((id) => ({
					type: "Email" as const,
					id,
					op: "r",
				})),
				null,
			);

			try {
				const response = await ai.run(model, { model: "clef-2", state, questions: plan.questions });
				const parsedOut = parseDecision(response, plan);
				if (!parsedOut) throw new Error("Invalid classification response");
				observeDecision(store, "classification", true);
				// A weak newsletter guess stays visible for review. Never commit a
				// newsletter decision that would silently miss the routing threshold.
				const accepted =
					parsedOut.confidence >=
					(parsedOut.split === "newsletter" ? MIN_AUTO_ROUTE_CONFIDENCE : MIN_AI_CONFIDENCE);
				let finalCategory: Category = accepted ? parsedOut.split : "other";
				let finalRollup: string | null = accepted ? parsedOut.rollup : null;
				let chosenSplit =
					finalCategory === "other" ? undefined : findSplitForCategory(active, finalCategory);
				let reasonText = `ai: ${parsedOut.split} (${parsedOut.confidence.toFixed(2)})`;

				// Post-guard: enforce `overrides.never` veto on the chosen split.
				const vetoed = evaluateSplitRule(chosenSplit?.overrides?.never, evalCtx);
				if (vetoed) {
					finalCategory = "other";
					finalRollup = null;
					chosenSplit = undefined;
					reasonText = `ai vetoed by never override (${parsedOut.split})`;
				}

				// Preserve Stage 0 `person` category for 1:1 personal mail when AI chooses `other`.
				if (finalCategory === "other" && stage0Category === "person") {
					finalCategory = "person";
				}

				// Hardened `actionRequired` -> Important promotion.
				const allowAction = chosenSplit ? chosenSplit.allowActionRequired !== false : true;
				const promoteAction =
					parsedOut.actionConfidence >= MIN_ACTION_REQUIRED_CONFIDENCE &&
					parsedOut.confidence >= MIN_ACTION_REQUIRED_CONFIDENCE &&
					authFrom !== null &&
					!bulk &&
					senderOverride !== "quiet" &&
					!vetoed &&
					allowAction &&
					!notice;

				const finalImportance = importanceForSplit(
					stage0Importance,
					chosenSplit,
					senderOverride,
					promoteAction,
				);

				return personalChoice(
					store,
					emailId,
					{
						category: finalCategory,
						importance: finalImportance,
						rollupId: finalRollup,
						reason: reasonText.slice(0, 140),
						confidence: parsedOut.confidence,
						actionRequired: promoteAction,
						aiModel: model,
						splitsVersion: version,
						source: "ai",
					},
					parsed,
					authFrom,
					splits,
					(s) => evaluateSplitRule(s.overrides?.never, evalCtx),
				);
			} catch (error) {
				if (error instanceof GatewayBudgetReached) budgetLimited = true;
				else {
					observeDecision(store, "classification", false);
					transientError = true;
				}
			}
		}
	}

	// Tier 2 Fallback: embedding kNN restricted to currently active splits.
	if (embedding) {
		const knn = predictSemanticCategory(store, embedding, emailId, allowedCategories);
		if (knn) {
			const chosen = findSplitForCategory(active, knn.category);
			if (!chosen || !evaluateSplitRule(chosen.overrides?.never, evalCtx)) {
				return {
					category: knn.category,
					importance: importanceForSplit(stage0Importance, chosen, senderOverride, false),
					rollupId: null,
					reason: `semantic: ${knn.category} (${knn.topSimilarity.toFixed(2)})`,
					confidence: knn.confidence,
					actionRequired: false,
					aiModel: null,
					splitsVersion: version,
					source: "semantic-knn",
					transientError,
					budgetLimited,
				};
			}
		}
	}

	// Tier 3 Fallback: per-split one-vs-rest binary logistic models (works fully offline).
	const splitModels = loadSplitModels(store, allowedCategories);
	if (splitModels.size > 0) {
		const features = extractFeatures({
			parsed,
			rcptTo: rcptList,
			own: ownLower,
			ruleReason: stage0Reason,
			senderStats: fromAddr ? getSenderStats(store, fromAddr) : null,
		});
		const pred = predictSplitModels(splitModels, features);
		if (pred) {
			const chosen = findSplitForCategory(active, pred.category);
			if (!chosen || !evaluateSplitRule(chosen.overrides?.never, evalCtx)) {
				return {
					category: pred.category,
					importance: importanceForSplit(stage0Importance, chosen, senderOverride, false),
					rollupId: null,
					reason: `split-model: ${pred.category} (${pred.probability.toFixed(2)})`,
					confidence: pred.probability,
					actionRequired: false,
					aiModel: null,
					splitsVersion: version,
					source: "split-model",
					transientError,
					budgetLimited,
				};
			}
		}
	}

	return { ...fallback, transientError, budgetLimited };
}

// ---------------------------------------------------------------------------------------------
// Durable job handler (`triage-classify`)

// Resume after the UTC budget reset without repeating the delivery's alert or routing.
function deferUntilTomorrow(store: Store, payload: TriageClassifyPayload, recovery = false) {
	const next = (Math.floor(Date.now() / 86400000) + 1) * 86400000;
	store.enqueueJob("triage-classify", next + Math.floor(Math.random() * 3600000), {
		emailId: payload.emailId,
		inboxOnly: true,
		retriage: true,
		rollupOnly: !!payload.rollupOnly,
		ifStale: true,
		routeNewsletters: !!payload.routeNewsletters || (!payload.inboxOnly && !payload.retriage),
		...(recovery || payload.recovery ? { recovery: true } : {}),
	} satisfies TriageClassifyPayload);
}

export async function runTriageClassify(
	deps: TriageClassifyDeps,
	payload: TriageClassifyPayload,
): Promise<boolean> {
	const { store } = deps;
	if (!payload.emailId) return true;

	const emailRow = store.one<{ id: string; blob_id: string }>(
		`SELECT id, blob_id FROM email e WHERE id = ? AND ${ALLOWS_CONTEXT}`,
		payload.emailId,
	);
	if (!emailRow) return true;
	if (
		isJunk(store, payload.emailId) ||
		(payload.inboxOnly && !inboxCandidate(store, payload.emailId))
	)
		return true;
	const initial = store.one<{
		category: string;
		reason: string;
		ai_model: string | null;
		splits_version: string | null;
	}>(
		"SELECT category,reason,ai_model,splits_version FROM triage WHERE email_id=?",
		payload.emailId,
	);
	if (!initial || initial.category === "code") return true;
	if (
		payload.ifStale &&
		initial.splits_version === splitsVersion(activeSplits(store)) &&
		(payload.rollupOnly ||
			initial.reason === "corrected" ||
			initial.ai_model === DEFAULT_TRIAGE_AI_MODEL)
	)
		return true;

	// Fetch raw MIME outside SQLite tx for full plain-text/HTML body excerpt.
	let raw: Uint8Array | null = deps.raw ?? null;
	if (
		!raw &&
		deps.bucket &&
		emailRow.blob_id &&
		!payload.rollupOnly &&
		initial.reason !== "corrected"
	) {
		try {
			raw = await readBlob(deps.bucket, emailRow.blob_id);
		} catch {
			raw = null;
		}
	}

	if (deps.owned && !deps.owned()) return false;
	if (payload.inboxOnly && !inboxCandidate(store, payload.emailId)) return true;
	const result = await classifyEmailContextually(store, deps.ai, payload.emailId, {
		rollupOnly: payload.rollupOnly,
		stillCurrent: () =>
			(!deps.owned || deps.owned()) &&
			(!payload.inboxOnly || inboxCandidate(store, payload.emailId)) &&
			!emailCategoryCorrection(store, payload.emailId),
		own: deps.own,
		primaryDomain: deps.primaryDomain,
		model: deps.model,
		raw,
	});
	if (deps.owned && !deps.owned()) return false;
	if (!result) return true;

	// Transient Workers AI failure: retry up to MAX_CLASSIFY_TRIES before settling on fallback.
	const tries = Number(payload.tries ?? 0);
	if (result.transientError && tries < MAX_CLASSIFY_TRIES) {
		const delay = CLASSIFY_RETRY_BACKOFF_MS[tries] ?? 60_000;
		store.tx(() => {
			store.enqueueJob("triage-classify", Date.now() + delay, {
				...payload,
				tries: tries + 1,
			} satisfies TriageClassifyPayload);
		});
		deps.scheduled?.();
		return true;
	}

	store.tx(() => {
		// Re-check inside tx so a manual correction arriving while AI was in flight is never overwritten.
		if (!store.one("SELECT 1 AS x FROM email WHERE id = ?", payload.emailId)) return;
		if (isJunk(store, payload.emailId)) return;
		if (payload.inboxOnly && !inboxCandidate(store, payload.emailId)) return;
		if (result.splitsVersion !== splitsVersion(activeSplits(store))) {
			store.enqueueJob("triage-classify", Date.now(), { ...payload, tries: 0 });
			deps.scheduled?.();
			return;
		}

		const old = store.one<{
			importance: Importance;
			category: string;
			reason: string;
			facts: string;
			rollup_id: string | null;
			splits_version: string | null;
			ai_model: string | null;
			ai_confidence: number | null;
		}>(
			"SELECT importance, category, reason, facts, rollup_id, splits_version, ai_model, ai_confidence FROM triage WHERE email_id = ?",
			payload.emailId,
		);
		if (
			!old ||
			old.category === "code" ||
			old.category !== initial.category ||
			old.reason !== initial.reason
		)
			return;
		if (result.transientError && !payload.recovery && inboxCandidate(store, payload.emailId)) {
			deferUntilTomorrow(store, payload, true);
			deps.scheduled?.();
		}
		const pinned = emailCategoryCorrection(store, payload.emailId);
		if (result.rollupOnly || payload.rollupOnly) {
			// No other AI result can change a pinned category, an explicit star/importance,
			// the correction reason, routing or alerts. Drop work superseded during inference.
			if (
				!result.rollupOnly ||
				result.category !== old.category ||
				(pinned !== null && pinned !== old.category)
			)
				return;
			if (result.budgetLimited) {
				deferUntilTomorrow(store, payload);
				deps.scheduled?.();
				return;
			}
			if (result.transientError) return;
			// A review can pin a different group while a roll-up decision is in flight,
			// even when the category and correction reason are unchanged.
			const reviewed = store.one<{ chosen_group: string | null }>(
				"SELECT chosen_group FROM triage_review WHERE email_id=? AND label=? AND group_rated=1",
				payload.emailId,
				result.category,
			);
			if (
				reviewed &&
				reviewed.chosen_group !== result.rollupId &&
				(reviewed.chosen_group === null ||
					groupsForCategory(activeSplits(store), result.category).some(
						(g) => g.id === reviewed.chosen_group,
					))
			)
				return;
			if (result.aiModel && !isEmbeddingEligible(store, payload.emailId).eligible) return;
			if (!payload.inboxOnly && !payload.retriage)
				finishDelivery(store, payload.emailId, result, old.importance);
			if (old.rollup_id !== result.rollupId || old.splits_version !== result.splitsVersion) {
				store.run(
					"UPDATE triage SET rollup_id=?, splits_version=? WHERE email_id=?",
					result.rollupId,
					result.splitsVersion,
					payload.emailId,
				);
				store.change("Email", payload.emailId, "u");
			}
			return;
		}
		if (pinned !== null || old.reason === "corrected") return;
		if (result.aiModel && !isEmbeddingEligible(store, payload.emailId).eligible) return;
		if (result.budgetLimited) {
			deferUntilTomorrow(store, payload);
			deps.scheduled?.();
			if (payload.inboxOnly) return;
		}

		const impCorrected = !!store.one(
			"SELECT 1 AS x FROM triage_correction WHERE email_id = ? AND corrected IN ('important', 'not-important') LIMIT 1",
			payload.emailId,
		);
		const finalImportance: Importance = impCorrected ? old.importance : result.importance;
		if (!payload.inboxOnly && !payload.retriage)
			finishDelivery(store, payload.emailId, result, finalImportance);
		const changed =
			old.category !== result.category ||
			old.importance !== finalImportance ||
			old.rollup_id !== result.rollupId ||
			old.reason !== result.reason ||
			old.splits_version !== result.splitsVersion ||
			old.ai_model !== result.aiModel ||
			old.ai_confidence !== result.confidence;

		if (changed) {
			store.run(
				`UPDATE triage
				 SET category = ?, importance = ?, reason = ?, rollup_id = ?, splits_version = ?, ai_model = ?, ai_confidence = ?
				 WHERE email_id = ?`,
				result.category,
				finalImportance,
				result.reason,
				result.rollupId,
				result.splitsVersion,
				result.aiModel,
				result.confidence,
				payload.emailId,
			);
		}

		const hadImportant = !!store.one(
			"SELECT 1 AS x FROM email_keyword WHERE email_id = ? AND keyword = ?",
			payload.emailId,
			IMPORTANT_KW,
		);
		let kwChanged = false;
		if (!impCorrected) {
			if (finalImportance === "high" && !hadImportant) {
				store.run(
					"INSERT OR IGNORE INTO email_keyword (email_id, keyword) VALUES (?, ?)",
					payload.emailId,
					IMPORTANT_KW,
				);
				kwChanged = true;
			} else if (finalImportance !== "high" && hadImportant) {
				store.run(
					"DELETE FROM email_keyword WHERE email_id = ? AND keyword = ?",
					payload.emailId,
					IMPORTANT_KW,
				);
				kwChanged = true;
			}
		}

		if (changed || kwChanged) {
			store.change("Email", payload.emailId, "u");
		}

		// Only delivery or a deliberate re-sort may act on a settled split.
		if (
			(payload.routeNewsletters || (!payload.retriage && !payload.inboxOnly)) &&
			!result.budgetLimited &&
			!result.transientError &&
			result.category === "newsletter" &&
			result.source !== "stage0" &&
			old.category !== "transactional" &&
			old.importance !== "high"
		) {
			let parsedFacts: KeyFact[] = [];
			try {
				const f = JSON.parse(old.facts) as KeyFact[];
				if (Array.isArray(f)) parsedFacts = f;
			} catch {
				parsedFacts = [];
			}
			applyPostTriageNewsletterRouting(
				store,
				payload.emailId,
				{ category: result.category, importance: finalImportance, facts: parsedFacts },
				deps.own,
				{ scheduled: deps.scheduled },
			);
		}

		// Enqueue deferred push alert now that contextual importance is settled.
		if (payload.deferAlert && !payload.inboxOnly) {
			const inboxId = mailboxByRole(store, "inbox");
			const inInbox =
				!!inboxId &&
				!!store.one(
					"SELECT 1 AS x FROM email_mailbox WHERE email_id = ? AND mailbox_id = ?",
					payload.emailId,
					inboxId,
				);
			if (inInbox && !isJunk(store, payload.emailId)) {
				const alertKind: AlertReason | "other" | null =
					finalImportance === "high" ? "important" : (payload.fallbackKind ?? null);
				if (alertKind) {
					store.enqueueJob("alert", Date.now(), { emailId: payload.emailId, kind: alertKind });
					deps.scheduled?.();
				}
			}
		}
	});

	return true;
}

// ---------------------------------------------------------------------------------------------
// Dry-run split preview & recent classification log

export async function previewSplits(
	store: Store,
	ai: AiRunFn | undefined,
	bucket: R2Bucket | undefined,
	draftSplits: SplitDef[],
	opts: {
		own: readonly string[];
		primaryDomain?: string | undefined;
		model?: string | undefined;
		limit?: number | undefined;
		device?: "mac" | "iPhone";
	},
): Promise<PreviewSplitsResult> {
	const err = validateSplits(draftSplits);
	if (err) throw new Error(err.description ?? "invalid splits");

	const limit = Math.max(1, Math.min(25, Math.floor(opts.limit ?? 15)));
	const model = opts.model?.trim() || DEFAULT_TRIAGE_AI_MODEL;
	const version = splitsVersion(draftSplits);
	const inboxId = mailboxByRole(store, "inbox");
	const counts: Record<string, number> = Object.create(null);
	if (!inboxId) return { splitsVersion: version, model, items: [], counts, overlap: 0 };
	const saved = activeSplits(store);

	const rows = store.all<{
		id: string;
		subject: string | null;
		from_addr: string | null;
		received_at: number;
		blob_id: string;
		parsed: string;
		rcpt_to: string | null;
		contextual: number;
		category: string | null;
		importance: Importance | null;
		rollup_id: string | null;
		reason: string | null;
	}>(
		`SELECT e.id, e.subject, e.from_addr, e.received_at, e.blob_id, e.parsed, r.rcpt_to, (${ALLOWS_CONTEXT}) AS contextual,
		        t.category, t.importance, t.rollup_id, t.reason
		 FROM email e
		 JOIN email_mailbox em ON em.email_id = e.id AND em.mailbox_id = ?
		 LEFT JOIN triage t ON t.email_id = e.id
		 LEFT JOIN receipt r ON r.id = e.receipt_id
		 WHERE ${ACTIVE_INBOX}
		 ORDER BY e.received_at DESC, e.id DESC
		 LIMIT ?`,
		inboxId,
		limit,
	);

	const items: PreviewSplitItem[] = [];
	const BATCH_SIZE = 5;
	for (let i = 0; i < rows.length; i += BATCH_SIZE) {
		const chunk = rows.slice(i, i + BATCH_SIZE);
		const results = await Promise.all(
			chunk.map(async (r) => {
				let raw: Uint8Array | null = null;
				if (ai && r.contextual && bucket && r.blob_id && r.reason !== "corrected") {
					try {
						raw = await readBlob(bucket, r.blob_id);
					} catch {
						raw = null;
					}
				}
				const res = await classifyEmailContextually(store, r.contextual ? ai : undefined, r.id, {
					rulesOnly: !r.contextual,
					own: opts.own,
					primaryDomain: opts.primaryDomain,
					model,
					splits: draftSplits,
					raw,
					dryRun: true,
					skipEmbed: true,
				});
				const curCat = r.category ?? "other";
				const curImp: Importance = r.importance ?? "normal";
				const curRollup = r.rollup_id ?? null;
				const propCat = res?.category ?? curCat;
				const propImp = res?.importance ?? curImp;
				const propRollup = res ? res.rollupId : curRollup;
				const parsed = JSON.parse(r.parsed) as ParsedEmail;
				const address = parsed.from?.[0]?.email?.toLowerCase() ?? null;
				const keywords = store
					.all<{ keyword: string }>("SELECT keyword FROM email_keyword WHERE email_id=?", r.id)
					.map((k) => k.keyword);
				const mailboxes = store
					.all<{ id: string; name: string }>(
						"SELECT m.id,m.name FROM email_mailbox em JOIN mailbox m ON m.id=em.mailbox_id WHERE em.email_id=?",
						r.id,
					)
					.flatMap((m) => [m.id, m.name]);
				const facts: RuleEvalContext = {
					parsed,
					authFrom: address,
					contact: !!address && isContact(store, address),
					rcptTo: r.rcpt_to ? [r.rcpt_to] : [],
					own: opts.own,
					keywords,
					mailboxes,
					category: r.category,
					importance: r.importance,
					reason: r.reason,
					rollupId: curRollup,
					hasCode: curCat === "code",
				};
				const current = placeThread(saved, [facts], opts.device);
				const preview = placeThread(
					draftSplits,
					[
						{
							...facts,
							category: res?.source === "stage0" ? r.category : propCat,
							importance: propImp,
							reason: res?.reason ?? r.reason,
							rollupId: propRollup,
							keywords:
								propImp === curImp
									? keywords
									: propImp === "high"
										? [...keywords, "$important"]
										: keywords.filter((k) => k !== "$important"),
						},
					],
					opts.device,
				);
				const manuallyCorrected =
					r.reason === "corrected" || emailCategoryCorrection(store, r.id) !== null;
				return {
					...preview,
					emailId: r.id,
					subject: r.subject ?? "(no subject)",
					from: r.from_addr ?? "",
					receivedAt: r.received_at,
					currentCategory: curCat,
					currentImportance: curImp,
					currentRollupId: curRollup,
					proposedCategory: propCat,
					proposedImportance: propImp,
					proposedRollupId: propRollup,
					confidence: res?.confidence ?? null,
					actionRequired: res?.actionRequired ?? false,
					reason: res?.reason ?? r.reason ?? "Unclassified",
					source: res?.source ?? "stage0",
					changed:
						propCat !== curCat ||
						propImp !== curImp ||
						propRollup !== curRollup ||
						JSON.stringify(preview.placements) !== JSON.stringify(current.placements),
					manuallyCorrected,
				} satisfies PreviewSplitItem;
			}),
		);
		items.push(...results);
	}

	for (const item of items) for (const p of item.placements) counts[p.id] = (counts[p.id] ?? 0) + 1;
	return {
		splitsVersion: version,
		model,
		items,
		counts,
		overlap: items.filter((i) => i.matches.length > 1).length,
	};
}

/** Recent classified messages for `/admin/mail/sorting` and `Triage/classifications`. */
export function recentClassifications(store: Store, limit = 50): ClassificationLogEntry[] {
	const cap = Math.max(1, Math.min(200, Math.floor(limit)));
	const rows = store.all<{
		id: string;
		subject: string | null;
		from_addr: string | null;
		received_at: number;
		category: string;
		importance: Importance;
		rollup_id: string | null;
		reason: string;
		ai_model: string | null;
		ai_confidence: number | null;
		splits_version: string | null;
	}>(
		`SELECT e.id, e.subject, e.from_addr, e.received_at,
		        t.category, t.importance, t.rollup_id, t.reason,
		        t.ai_model, t.ai_confidence, t.splits_version
		 FROM email e
		 JOIN triage t ON t.email_id = e.id
		 ORDER BY e.received_at DESC
		 LIMIT ?`,
		cap,
	);
	return rows.map((r) => ({
		emailId: r.id,
		subject: r.subject ?? "(no subject)",
		from: r.from_addr ?? "",
		receivedAt: r.received_at,
		category: r.category,
		importance: r.importance,
		rollupId: r.rollup_id,
		reason: r.reason,
		aiModel: r.ai_model,
		aiConfidence: r.ai_confidence,
		splitsVersion: r.splits_version,
	}));
}
