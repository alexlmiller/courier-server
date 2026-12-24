// SPDX-License-Identifier: AGPL-3.0-only
// Cloudflare Workers AI ZDR decision models:
// 1. Embeddings (`@cf/baai/bge-base-en-v1.5`) stored as quantized int16 vectors in AccountDO for
//    semantic kNN category learning from user corrections & behavioral signals.
// 2. Cross-encoder reranker (`@cf/baai/bge-reranker-base`) for scoring marketing candidates against
//    the owner's sanitized interest profile.
// Always runs behind a fail-closed privacy veto (never sends private domains or sign-in codes).

import { applyPostTriageNewsletterRouting } from "../account/routing";
import type { Store } from "../account/store";
import { recordAudit } from "../jmap/audit";
import { mailboxByRole } from "../jmap/mail";
import { isJunk } from "../jmap/spam";
import type { ParsedEmail } from "../mailcore";
import { domainOf, isBulk, isCode, localOf } from "../push/policy";
import {
	type AiRunFn,
	type DigestCandidate,
	type MarketingInterestProfile,
	sanitizeDigestText,
} from "./digest";
import { collectPrivateDomains, matchesPrivateDomain, participants } from "./privacy";

export { collectPrivateDomains } from "./privacy";

import { ACTIVE_INBOX, ALLOWS_CONTEXT } from "./inbox";
import { noticeKind } from "./notices";
import { type Category, header, type KeyFact, RULES_VERSION } from "./rules";
import { activeSplits, classifiableSplits, isCategorySlug, splitCategory } from "./splits";

import { EMBEDDING_MODEL, RERANKER_MODEL } from "./workers-ai";

export { EMBEDDING_MODEL, RERANKER_MODEL } from "./workers-ai";

const MAX_STORED_EMBEDDINGS = 2_000;
const MAX_LABELED_NEIGHBORS_SCAN = 500;
const KNN_K = 7;
const RERANK_CANDIDATE_K = 8;
const BACKFILL_DOMAIN_LIMIT = 10;
export const SEMANTIC_MIN_SIMILARITY = 0.62;
export const SEMANTIC_RERANK_MIN_SIMILARITY = 0.55;
export const SEMANTIC_CONFIDENCE_THRESHOLD = 0.72;
export const SEMANTIC_RERANK_MIN_SCORE = 0.5;
export const SEMANTIC_RERANK_CONFIDENCE = 0.68;
const MAX_EMBED_PREVIEW_CHARS = 400;

/** Reasons produced by hard rules that semantic kNN must never override. */
const HARD_RULE_REASONS = new Set([
	"corrected",
	"sender rule",
	"sender category",
	"sender alert override",
	"known contact",
	"sign-in code",
	"sign-in link",
	"alert sender",
	"dev sender",
	"github",
	"own-domain service",
	"delivery bounce",
	"pitch address",
	"pitch subject",
]);

/** L2-normalizes a float embedding and quantizes into a compact Int16Array (`[-32767, 32767]`). */
export function quantizeEmbedding(vec: readonly number[]): Int16Array {
	let normSq = 0;
	for (let i = 0; i < vec.length; i++) {
		const v = vec[i] ?? 0;
		normSq += v * v;
	}
	const norm = Math.sqrt(normSq) || 1;
	const out = new Int16Array(vec.length);
	for (let i = 0; i < vec.length; i++) {
		const scaled = Math.max(-1, Math.min(1, (vec[i] ?? 0) / norm));
		out[i] = Math.round(scaled * 32767);
	}
	return out;
}

export function serializeInt16(arr: Int16Array): ArrayBuffer {
	const copy = new Uint8Array(arr.byteLength);
	copy.set(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
	return copy.buffer;
}

export function deserializeInt16(buf: ArrayBuffer | Uint8Array): Int16Array {
	const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
	const aligned = new ArrayBuffer(bytes.byteLength);
	new Uint8Array(aligned).set(bytes);
	return new Int16Array(aligned);
}

/** Cosine similarity of two unit-normalized Int16 quantized embeddings (`[-1, 1]`). */
export function cosineInt16(a: Int16Array, b: Int16Array): number {
	const len = Math.min(a.length, b.length);
	if (len === 0) return 0;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < len; i++) {
		const av = a[i] ?? 0;
		const bv = b[i] ?? 0;
		dot += av * bv;
		normA += av * av;
		normB += bv * bv;
	}
	const denom = Math.sqrt(normA) * Math.sqrt(normB);
	return denom > 0 ? dot / denom : 0;
}

/** Builds compact, URL/address-stripped plain text for embedding & cross-encoder disambiguation. */
export function buildEmbeddingText(
	parsed: Pick<ParsedEmail, "from" | "subject" | "preview"> & { headers?: ParsedEmail["headers"] },
	subject: string | null,
	preview: string,
): string {
	const from = parsed.from?.[0];
	const fromEmail = (from?.email ?? "").trim().toLowerCase();
	const senderName = sanitizeDigestText(from?.name ?? "", 64);
	const senderDomain = domainOf(fromEmail) || "unknown";
	const senderLocal = localOf(fromEmail)
		.replace(/[^a-z0-9._+-]/g, "")
		.slice(0, 32);
	const senderId = senderLocal ? `${senderLocal}@${senderDomain}` : senderDomain;
	const cleanSubject = sanitizeDigestText(subject ?? parsed.subject ?? "(no subject)", 160);
	const cleanPreview = sanitizeDigestText(preview || parsed.preview || "", MAX_EMBED_PREVIEW_CHARS);
	const parts = [`From: ${senderName ? `${senderName} (${senderId})` : senderId}`];
	if (parsed.headers) {
		const listId = header(parsed as ParsedEmail, "List-Id");
		if (listId) parts.push(`List: ${sanitizeDigestText(listId, 80)}`);
		if (isBulk(parsed as ParsedEmail)) parts.push("Type: bulk");
	}
	parts.push(`Subject: ${cleanSubject}`);
	if (cleanPreview && cleanPreview !== cleanSubject) parts.push(cleanPreview);
	return parts.join("\n");
}

/** Fail-closed privacy check before sending sanitized email text to Workers AI embeddings. */
export function isEmbeddingEligible(
	store: Store,
	emailId: string,
): { eligible: true; text: string } | { eligible: false; reason: string } {
	const row = store.one<{
		id: string;
		from_addr: string | null;
		subject: string | null;
		preview: string;
		parsed: string;
		receipt_id: string | null;
	}>(
		`SELECT id, from_addr, subject, preview, parsed, receipt_id FROM email e WHERE id = ? AND ${ALLOWS_CONTEXT}`,
		emailId,
	);
	if (!row) return { eligible: false, reason: "email not found" };
	if (isJunk(store, emailId)) return { eligible: false, reason: "junk" };

	let parsed: ParsedEmail;
	try {
		parsed = JSON.parse(row.parsed) as ParsedEmail;
	} catch {
		return { eligible: false, reason: "corrupt parsed email" };
	}

	if (isCode(parsed)) return { eligible: false, reason: "sign-in code" };
	// Signing envelopes can contain reusable access codes below the stored preview.
	if (noticeKind(parsed) === "document signing")
		return { eligible: false, reason: "document signing" };

	const tr = store.one<{ category: string; facts: string; sensitive: number }>(
		"SELECT category, facts, sensitive FROM triage WHERE email_id = ?",
		emailId,
	);
	if (tr?.category === "code") return { eligible: false, reason: "code category" };
	if (tr?.sensitive) return { eligible: false, reason: "sensitive message" };
	if (tr?.facts) {
		try {
			const facts = JSON.parse(tr.facts) as { kind?: string }[];
			if (Array.isArray(facts) && facts.some((f) => f.kind === "code" || f.kind === "loginLink")) {
				return { eligible: false, reason: "auth code or login link" };
			}
		} catch {
			return { eligible: false, reason: "corrupt triage facts" };
		}
	}

	const privateDomains = collectPrivateDomains(store);
	const receipt = row.receipt_id
		? store.one<{ mail_from: string; rcpt_to: string }>(
				"SELECT mail_from, rcpt_to FROM receipt WHERE id = ?",
				row.receipt_id,
			)
		: undefined;
	if (row.receipt_id && !receipt) return { eligible: false, reason: "missing receipt" };
	const addrs = participants(parsed, receipt);
	if (row.from_addr) addrs.add(row.from_addr);
	for (const addr of addrs) {
		if (matchesPrivateDomain(addr, privateDomains)) {
			return { eligible: false, reason: "private domain" };
		}
	}

	return {
		eligible: true,
		text: buildEmbeddingText(parsed, row.subject, row.preview),
	};
}

function parseEmbeddingResponse(raw: unknown): number[] | null {
	if (!raw || typeof raw !== "object") return null;
	const obj = raw as Record<string, unknown>;
	if (Array.isArray(obj.data) && Array.isArray(obj.data[0])) {
		const vec = obj.data[0] as unknown[];
		if (vec.length > 0 && vec.every((n) => typeof n === "number" && Number.isFinite(n))) {
			return vec as number[];
		}
	}
	return null;
}

/** Loads a stored quantized embedding for `emailId` if present for the active model. */
export function loadEmailEmbedding(store: Store, emailId: string): Int16Array | null {
	const row = store.one<{ vector: ArrayBuffer; model: string }>(
		"SELECT vector, model FROM email_embedding WHERE email_id = ?",
		emailId,
	);
	if (!row || row.model !== EMBEDDING_MODEL) return null;
	return deserializeInt16(row.vector);
}

/** Computes (if needed) and persists the quantized Workers AI embedding for `emailId`. */
export async function embedAndStoreEmail(
	store: Store,
	ai: AiRunFn,
	emailId: string,
	now = Date.now(),
): Promise<Int16Array | null> {
	const cached = loadEmailEmbedding(store, emailId);
	if (cached) return cached;

	const check = isEmbeddingEligible(store, emailId);
	if (!check.eligible) return null;

	recordAudit(
		store,
		{ kind: "agent", clientId: "workers-ai", clientName: "Workers AI", tool: "triage_embed" },
		[`Triage/embed:v${RULES_VERSION}:${EMBEDDING_MODEL}`],
		[{ type: "Email", id: emailId, op: "r" }],
		null,
	);

	try {
		const raw = await ai.run(EMBEDDING_MODEL, { text: [check.text] });
		const vec = parseEmbeddingResponse(raw);
		if (!vec) return null;
		const q = quantizeEmbedding(vec);
		store.tx(() => {
			store.run(
				`INSERT INTO email_embedding (email_id, model, dims, vector, created_at)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT (email_id) DO UPDATE SET
				   model = excluded.model,
				   dims = excluded.dims,
				   vector = excluded.vector,
				   created_at = excluded.created_at`,
				emailId,
				EMBEDDING_MODEL,
				q.length,
				serializeInt16(q),
				now,
			);
			// Cap stored embeddings to keep AccountDO SQLite lean.
			const excess = store.all<{ email_id: string }>(
				`SELECT email_id FROM email_embedding
				 ORDER BY created_at DESC
				 LIMIT -1 OFFSET ?`,
				MAX_STORED_EMBEDDINGS,
			);
			for (const old of excess) {
				store.run("DELETE FROM email_embedding WHERE email_id = ?", old.email_id);
			}
		});
		return q;
	} catch {
		return null;
	}
}

export interface SemanticPrediction {
	category: Category;
	confidence: number;
	topSimilarity: number;
	neighbors: number;
	method?: "knn" | "rerank";
}

interface ScoredNeighbor {
	emailId: string;
	category: Category;
	sim: number;
	weight: number;
}

function collectLabeledNeighbors(
	store: Store,
	queryVec: Int16Array,
	minSim: number,
	excludeEmailId?: string,
	allowedCategories?: ReadonlySet<string>,
): ScoredNeighbor[] {
	type LabeledRow = {
		email_id: string;
		vector: ArrayBuffer;
		category: string;
		weight: number;
	};
	// Gather latest explicit non-agent category corrections that have stored embeddings.
	const explicitRows = store.all<LabeledRow>(
		`SELECT ee.email_id, ee.vector,
		        CASE WHEN tc.category IS NOT NULL THEN tc.category
		             WHEN tc.corrected = 'unsubscribed' THEN 'marketing'
		             ELSE NULL END AS category,
		        1.0 AS weight
		 FROM email_embedding ee
		 JOIN triage_correction tc ON tc.email_id = ee.email_id
		 WHERE ee.model = ?
		   AND (tc.actor IS NULL OR tc.actor NOT LIKE 'agent:%')
		   AND (tc.category IS NOT NULL OR tc.corrected = 'unsubscribed')
		   AND tc.id = (
		     SELECT MAX(tc2.id) FROM triage_correction tc2
		     WHERE tc2.email_id = ee.email_id
		       AND (tc2.actor IS NULL OR tc2.actor NOT LIKE 'agent:%')
		       AND (tc2.category IS NOT NULL OR tc2.corrected = 'unsubscribed')
		   )
		 ORDER BY ee.created_at DESC
		 LIMIT ?`,
		EMBEDDING_MODEL,
		MAX_LABELED_NEIGHBORS_SCAN,
	);

	const scored: ScoredNeighbor[] = [];
	const seen = new Set<string>();
	if (excludeEmailId) seen.add(excludeEmailId);

	for (const row of explicitRows) {
		if (seen.has(row.email_id) || !isCategorySlug(row.category) || row.category === "code")
			continue;
		if (allowedCategories && !allowedCategories.has(row.category)) continue;
		seen.add(row.email_id);
		const vec = deserializeInt16(row.vector);
		const sim = cosineInt16(queryVec, vec);
		if (sim >= minSim) {
			scored.push({ emailId: row.email_id, category: row.category, sim, weight: row.weight });
		}
	}
	scored.sort((a, b) => b.sim - a.sim);
	return scored;
}

export interface FewShotExample {
	emailId: string;
	sender: string;
	subject: string;
	category: string;
	source: "domain" | "semantic";
	similarity?: number;
}

/**
 * Retrieves up to 5 concrete past owner corrections for dynamic few-shot contextual classification:
 * up to 2 most recent from the same sender domain + up to 3 closest by embedding similarity
 * (filtered strictly to currently active split categories + `"other"`).
 */
export function retrieveFewShotCorrections(
	store: Store,
	queryVec: Int16Array | null,
	fromAddr: string | null,
	allowedCategories: ReadonlySet<string>,
	excludeEmailId?: string,
): FewShotExample[] {
	const out: FewShotExample[] = [];
	const seen = new Set<string>();
	if (excludeEmailId) seen.add(excludeEmailId);

	const dom = fromAddr ? domainOf(fromAddr) : "";
	if (dom) {
		const domRows = store.all<{
			email_id: string;
			from_addr: string | null;
			subject: string | null;
			category: string;
		}>(
			`SELECT e.id AS email_id, e.from_addr, e.subject,
			        CASE WHEN tc.category IS NOT NULL THEN tc.category
			             WHEN tc.corrected = 'unsubscribed' THEN 'marketing'
			             ELSE NULL END AS category
			 FROM triage_correction tc
			 JOIN email e ON e.id = tc.email_id
			 WHERE lower(e.from_addr) LIKE ?
			   AND (tc.actor IS NULL OR tc.actor NOT LIKE 'agent:%')
			   AND (tc.category IS NOT NULL OR tc.corrected = 'unsubscribed')
			   AND tc.id = (
			     SELECT MAX(tc2.id) FROM triage_correction tc2
			     WHERE tc2.email_id = tc.email_id
			       AND (tc2.actor IS NULL OR tc2.actor NOT LIKE 'agent:%')
			       AND (tc2.category IS NOT NULL OR tc2.corrected = 'unsubscribed')
			   )
			 ORDER BY tc.at DESC, tc.id DESC
			 LIMIT 6`,
			`%@${dom}`,
		);
		for (const r of domRows) {
			if (out.length >= 2) break;
			if (seen.has(r.email_id) || !allowedCategories.has(r.category) || r.category === "code")
				continue;
			if (!isEmbeddingEligible(store, r.email_id).eligible) continue;
			seen.add(r.email_id);
			out.push({
				emailId: r.email_id,
				sender: (r.from_addr ?? dom).toLowerCase(),
				subject: sanitizeDigestText(r.subject ?? "(no subject)", 120),
				category: r.category,
				source: "domain",
			});
		}
	}

	if (queryVec) {
		const neighbors = collectLabeledNeighbors(
			store,
			queryVec,
			SEMANTIC_RERANK_MIN_SIMILARITY,
			excludeEmailId,
			allowedCategories,
		);
		let semanticAdded = 0;
		for (const n of neighbors) {
			if (semanticAdded >= 3 || out.length >= 5) break;
			if (seen.has(n.emailId) || !isEmbeddingEligible(store, n.emailId).eligible) continue;
			const row = store.one<{ from_addr: string | null; subject: string | null }>(
				"SELECT from_addr, subject FROM email WHERE id = ?",
				n.emailId,
			);
			if (!row) continue;
			seen.add(n.emailId);
			semanticAdded++;
			out.push({
				emailId: n.emailId,
				sender: (row.from_addr ?? "unknown").toLowerCase(),
				subject: sanitizeDigestText(row.subject ?? "(no subject)", 120),
				category: n.category,
				source: "semantic",
				similarity: n.sim,
			});
		}
	}

	return out;
}

/**
 * Weighted kNN category prediction over the owner's explicitly corrected stored embeddings.
 * Returns null unless top similarity >= SEMANTIC_MIN_SIMILARITY and winning share >= SEMANTIC_CONFIDENCE_THRESHOLD.
 */
export function predictSemanticCategory(
	store: Store,
	queryVec: Int16Array,
	excludeEmailId?: string,
	allowedCategories?: ReadonlySet<string>,
): SemanticPrediction | null {
	const scored = collectLabeledNeighbors(
		store,
		queryVec,
		SEMANTIC_MIN_SIMILARITY,
		excludeEmailId,
		allowedCategories,
	);
	if (scored.length === 0) return null;
	const top = scored.slice(0, KNN_K);

	const votes = new Map<Category, number>();
	let totalVote = 0;
	for (const n of top) {
		// Sharpen weights toward closer neighbors so high-similarity matches dominate.
		const w = n.weight * n.sim * n.sim;
		votes.set(n.category, (votes.get(n.category) ?? 0) + w);
		totalVote += w;
	}
	if (totalVote <= 0) return null;

	let bestCat: Category | null = null;
	let bestVote = 0;
	for (const [cat, v] of votes) {
		if (v > bestVote) {
			bestVote = v;
			bestCat = cat;
		}
	}
	if (!bestCat) return null;
	const confidence = bestVote / totalVote;
	const topSimilarity = top[0]?.sim ?? 0;
	if (confidence < SEMANTIC_CONFIDENCE_THRESHOLD) return null;

	return {
		category: bestCat,
		confidence,
		topSimilarity,
		neighbors: top.length,
		method: "knn",
	};
}

/**
 * Cross-encoder disambiguator (`@cf/baai/bge-reranker-base`, ZDR) for mixed senders (e.g. a
 * publisher that sends both newsletters and marketing promos) or moderate-similarity matches.
 */
export async function disambiguateWithReranker(
	store: Store,
	ai: AiRunFn,
	queryText: string,
	queryVec: Int16Array,
	excludeEmailId?: string,
	allowedCategories?: ReadonlySet<string>,
): Promise<SemanticPrediction | null> {
	const candidates = collectLabeledNeighbors(
		store,
		queryVec,
		SEMANTIC_RERANK_MIN_SIMILARITY,
		excludeEmailId,
		allowedCategories,
	).slice(0, RERANK_CANDIDATE_K);
	if (candidates.length === 0) return null;

	const eligibleCandidates: { neighbor: ScoredNeighbor; text: string }[] = [];
	for (const neighbor of candidates) {
		const check = isEmbeddingEligible(store, neighbor.emailId);
		if (check.eligible) eligibleCandidates.push({ neighbor, text: check.text });
	}
	if (eligibleCandidates.length === 0) return null;

	try {
		const raw = await ai.run(RERANKER_MODEL, {
			query: queryText,
			contexts: eligibleCandidates.map((c) => ({ text: c.text })),
			top_k: eligibleCandidates.length,
		});
		const ranked = parseRerankerResponse(raw);
		if (!ranked) return null;

		const votes = new Map<Category, number>();
		let totalVote = 0;
		let topScore = 0;
		let used = 0;
		for (const hit of ranked) {
			const entry = eligibleCandidates[hit.id];
			if (!entry || hit.score < 0.45) continue;
			if (hit.score > topScore) topScore = hit.score;
			const w = entry.neighbor.weight * hit.score * hit.score;
			votes.set(entry.neighbor.category, (votes.get(entry.neighbor.category) ?? 0) + w);
			totalVote += w;
			used += 1;
		}
		if (totalVote <= 0 || topScore < SEMANTIC_RERANK_MIN_SCORE) return null;

		let bestCat: Category | null = null;
		let bestVote = 0;
		for (const [cat, v] of votes) {
			if (v > bestVote) {
				bestVote = v;
				bestCat = cat;
			}
		}
		if (!bestCat) return null;
		const confidence = bestVote / totalVote;
		if (confidence < SEMANTIC_RERANK_CONFIDENCE) return null;

		return {
			category: bestCat,
			confidence,
			topSimilarity: topScore,
			neighbors: used,
			method: "rerank",
		};
	} catch {
		return null;
	}
}

export interface TriageEmbedPayload {
	emailId: string;
	apply?: boolean;
	/** When true on a training correction (`apply: false`), enqueue classification for recent same-domain Inbox emails. */
	backfillDomain?: boolean;
}

export interface TriageEmbedOptions {
	allowedSenders?: readonly string[];
	scheduled?: () => void;
	/** When true, domain backfill enqueues `triage-classify` instead of legacy `triage-embed`. */
	contextual?: boolean;
}

function enqueueDomainInboxBackfill(
	store: Store,
	sourceEmailId: string,
	now: number,
	contextual = false,
): number {
	const src = store.one<{ from_addr: string | null }>(
		"SELECT from_addr FROM email WHERE id = ?",
		sourceEmailId,
	);
	const dom = domainOf(src?.from_addr ?? "");
	if (!dom) return 0;
	const inboxId = mailboxByRole(store, "inbox");
	if (!inboxId) return 0;
	const peers = store.all<{ id: string }>(
		`SELECT e.id
		 FROM email e
		 JOIN email_mailbox em ON em.email_id = e.id AND em.mailbox_id = ?
		 JOIN triage t ON t.email_id = e.id
		 WHERE e.id != ? AND ${ALLOWS_CONTEXT} AND ${ACTIVE_INBOX}
		   AND lower(e.from_addr) LIKE ?
		   AND t.importance != 'high'
		   AND t.category != 'code'
		   AND t.reason != 'corrected'
		   AND NOT EXISTS (
		     SELECT 1 FROM triage_correction tc
		     WHERE tc.email_id = e.id AND (tc.actor IS NULL OR tc.actor NOT LIKE 'agent:%')
		   )
		 ORDER BY e.received_at DESC
		 LIMIT ?`,
		inboxId,
		sourceEmailId,
		`%@${dom}`,
		BACKFILL_DOMAIN_LIMIT,
	);
	if (!peers.length) return 0;
	store.tx(() => {
		for (const p of peers) {
			if (contextual) {
				store.enqueueJob("triage-classify", now, {
					emailId: p.id,
					retriage: true,
					inboxOnly: true,
				});
			} else {
				store.enqueueJob("triage-embed", now, { emailId: p.id, apply: true });
			}
		}
	});
	return peers.length;
}

/**
 * Durable job handler (`triage-embed`): embeds `emailId` via Workers AI ZDR and, when `apply` is
 * true on a soft-triaged email, updates its category using kNN + cross-encoder disambiguation
 * (and runs newsletter routing if newly classified as a newsletter).
 */
export async function runTriageEmbed(
	store: Store,
	ai: AiRunFn | undefined,
	payload: TriageEmbedPayload,
	opts: TriageEmbedOptions = {},
): Promise<boolean> {
	if (!ai || !payload.emailId) return false;
	const vec = await embedAndStoreEmail(store, ai, payload.emailId);
	if (!vec) return false;

	if (!payload.apply) {
		if (payload.backfillDomain) {
			const count = enqueueDomainInboxBackfill(
				store,
				payload.emailId,
				Date.now(),
				opts.contextual === true,
			);
			if (count > 0) opts.scheduled?.();
		}
		return false;
	}

	const tr = store.one<{
		importance: string;
		category: string;
		reason: string;
		facts: string;
	}>("SELECT importance, category, reason, facts FROM triage WHERE email_id = ?", payload.emailId);
	if (!tr) return false;
	// Never override hard rules, explicit corrections, codes, or high-importance mail.
	if (
		tr.importance === "high" ||
		tr.category === "code" ||
		HARD_RULE_REASONS.has(tr.reason) ||
		tr.reason.startsWith("override:") ||
		tr.reason.startsWith("excluded:") ||
		tr.reason.startsWith("learned:")
	) {
		return false;
	}

	// This legacy embedding job has no envelope/rule context. Leave splits with
	// exclusions to the full classifier rather than bypassing the mailbox's veto.
	const categories = () =>
		new Set([
			"other",
			...classifiableSplits(activeSplits(store))
				.filter((s) => !s.overrides?.never?.trim())
				.map(splitCategory),
		]);
	const allowed = categories();
	if (allowed.size === 1) return false;
	let pred = predictSemanticCategory(store, vec, payload.emailId, allowed);
	if (!pred) {
		const check = isEmbeddingEligible(store, payload.emailId);
		if (check.eligible) {
			pred = await disambiguateWithReranker(store, ai, check.text, vec, payload.emailId, allowed);
		}
	}
	if (!pred || pred.category === tr.category || !categories().has(pred.category)) return false;

	const nextImportance: "high" | "normal" | "low" =
		(pred.category === "marketing" || pred.category === "newsletter") && tr.importance === "normal"
			? "low"
			: (tr.importance as "high" | "normal" | "low");
	const prefix = pred.method === "rerank" ? "semantic-rerank" : "semantic";
	const nextReason = `${prefix}: ${pred.category} (${pred.topSimilarity.toFixed(2)})`;

	let parsedFacts: KeyFact[] = [];
	if (tr.facts) {
		try {
			const f = JSON.parse(tr.facts) as KeyFact[];
			if (Array.isArray(f)) parsedFacts = f;
		} catch {
			// Ignore corrupt facts JSON.
		}
	}

	store.tx(() => {
		store.run(
			"UPDATE triage SET category = ?, importance = ?, reason = ? WHERE email_id = ?",
			pred.category,
			nextImportance,
			nextReason,
			payload.emailId,
		);
		store.change("Email", payload.emailId, "u");
		if (pred.category === "newsletter") {
			applyPostTriageNewsletterRouting(
				store,
				payload.emailId,
				{ category: pred.category, importance: nextImportance, facts: parsedFacts },
				opts.allowedSenders ?? [],
				{ scheduled: opts.scheduled },
			);
		}
	});
	return true;
}

function buildInterestQuery(profile: MarketingInterestProfile): string | null {
	const parts: string[] = [];
	if (profile.engagedSenders.length > 0) {
		parts.push(
			`Brands and senders the user reads or stars: ${profile.engagedSenders
				.slice(0, 10)
				.map((s) => s.sender)
				.join(", ")}`,
		);
	}
	if (profile.engagedExamples.length > 0) {
		parts.push(
			`Topics recently opened or starred: ${profile.engagedExamples
				.slice(0, 8)
				.map((e) => `${e.sender}: ${e.subject}`)
				.join("; ")}`,
		);
	}
	return parts.length > 0 ? parts.join(". ") : null;
}

function parseRerankerResponse(raw: unknown): { id: number; score: number }[] | null {
	if (!raw || typeof raw !== "object") return null;
	const obj = raw as Record<string, unknown>;
	const list = Array.isArray(obj.response)
		? obj.response
		: Array.isArray(obj.data)
			? obj.data
			: null;
	if (!list) return null;
	const out: { id: number; score: number }[] = [];
	for (const item of list) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const id = typeof rec.id === "number" ? rec.id : typeof rec.index === "number" ? rec.index : -1;
		const score = typeof rec.score === "number" && Number.isFinite(rec.score) ? rec.score : NaN;
		if (id >= 0 && !Number.isNaN(score)) out.push({ id, score });
	}
	return out.length > 0 ? out : null;
}

/**
 * Scores cleared marketing candidates against the owner's sanitized interest profile using
 * Workers AI cross-encoder `@cf/baai/bge-reranker-base` (ZDR). Returns `emailId -> score` (`[0, 1]`).
 */
export async function rerankMarketingCandidates(
	ai: AiRunFn,
	candidates: readonly DigestCandidate[],
	profile: MarketingInterestProfile,
): Promise<Map<string, number>> {
	const scores = new Map<string, number>();
	if (candidates.length === 0) return scores;
	const query = buildInterestQuery(profile);
	if (!query) return scores;

	const contexts = candidates.map((c) => ({
		text: `${c.sender} (${c.senderDomain}): ${c.subject} — ${c.snippet.slice(0, 240)}`,
	}));
	try {
		const raw = await ai.run(RERANKER_MODEL, {
			query,
			contexts,
			top_k: candidates.length,
		});
		const parsed = parseRerankerResponse(raw);
		if (!parsed) return scores;
		for (const hit of parsed) {
			const c = candidates[hit.id];
			if (c) scores.set(c.emailId, hit.score);
		}
	} catch {
		// Graceful fallback when reranker is unavailable.
	}
	return scores;
}
