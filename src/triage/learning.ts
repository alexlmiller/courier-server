// SPDX-License-Identifier: AGPL-3.0-only
// Prospective, per-account evidence. Never learn a prediction from a label received after it.
import { authenticatedFrom } from "../account/spam";
import type { Store } from "../account/store";
import type { ParsedEmail } from "../mailcore";
import type { ContextualResult } from "./classify";
import { RULES_VERSION } from "./rules";
import { isEmbeddingEligible } from "./semantic";
import {
	activeSplits,
	classifiableSplits,
	contextualRollupsFor,
	type SplitDef,
	splitCategory,
	splitsVersion,
} from "./splits";
import { DEFAULT_TRIAGE_AI_MODEL } from "./workers-ai";

export const DAY = 86400000;
export const WINDOW = 21;
export const dayNumber = (at: number) => Math.floor(at / DAY);
export function reviewVersion(splits: readonly SplitDef[]) {
	return ["pattern1", RULES_VERSION, DEFAULT_TRIAGE_AI_MODEL, splitsVersion(splits)].join("/");
}
/** Score only choices a reviewer can make. Hidden splits remain available, disabled ones do not. */
export function categoryKey(category: string, splits: readonly SplitDef[]) {
	const slug = category === "alert" ? "dev" : category;
	return classifiableSplits(splits).some((s) => splitCategory(s) === slug) ? slug : "other";
}
type Initial = {
	category: string;
	importance: string;
	rollupId?: string | null;
	fromOwner?: boolean;
};
export function noteDelivery(
	store: Store,
	emailId: string,
	threadId: string,
	t: Initial,
	pending: boolean,
	now = Date.now(),
) {
	if (t.fromOwner || t.category === "code" || !isEmbeddingEligible(store, emailId).eligible) return;
	const day = dayNumber(now);
	// A repeated conversation must not dominate the audit. A deleted message keeps its slot.
	if (
		store.one(
			"SELECT 1 FROM triage_review WHERE thread_id=? AND day>=? LIMIT 1",
			threadId,
			day - WINDOW,
		)
	)
		return;
	const ticket = crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;
	const splits = activeSplits(store);
	const slug = categoryKey(t.category, splits);
	store.run(
		`INSERT OR IGNORE INTO triage_review(email_id,thread_id,day,ticket,version,pending,original,baseline,candidate,model,important,initial_group)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
		emailId,
		threadId,
		day,
		ticket,
		reviewVersion(splits),
		Number(pending),
		slug,
		slug,
		slug,
		"rules",
		Number(t.importance === "high"),
		t.rollupId ?? null,
	);
}

export type Gate = { total: number; days: number; wins: number; losses: number; active: boolean };
export function promotionGate(store: Store, version: string, at = Date.now(), group = false): Gate {
	const today = dayNumber(at);
	const columns = group
		? "baseline_group AS base, proposed_group AS proposed, chosen_group AS expected"
		: "baseline AS base, candidate AS proposed, label AS expected";
	const subset = group ? "AND group_rated=1 AND label=baseline AND label=candidate" : "";
	const sql =
		"SELECT COUNT(*) total,COUNT(DISTINCT day) days, COUNT(CASE WHEN proposed IS expected AND base IS NOT expected THEN 1 END) wins, COUNT(CASE WHEN base IS expected AND proposed IS NOT expected THEN 1 END) losses FROM (SELECT day," +
		columns +
		" FROM triage_review WHERE version=? AND cohort='random' AND label IS NOT NULL AND answered_at IS NOT NULL AND day>=? AND day<? " +
		subset +
		")";
	const row = store.one<{ total: number; days: number; wins: number; losses: number }>(
		sql,
		version,
		today - WINDOW,
		today,
	) ?? { total: 0, days: 0, wins: 0, losses: 0 };
	// Recompute on each decision. A regression, expiry or definition edit withdraws promotion.
	return { ...row, active: row.total >= 30 && row.days >= 3 && row.wins >= 6 && row.losses === 0 };
}

function signature(subject: string) {
	return subject.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 180);
}

export type Personal = { category: string; group: string | null | undefined; count: number };
// Require an authenticated exact sender, matching subject pattern and independent threads.
// The latest human label wins per message. A conflicting example vetoes the shortcut.
export function patternFor(
	store: Store,
	emailId: string,
	parsed: ParsedEmail,
	authFrom: string | null,
	version: string,
): Personal | null {
	if (!authFrom || !parsed.subject) return null;
	const key = signature(parsed.subject);
	if (key.replace(/[^\p{L}]/gu, "").length < 5) return null;
	const history = store.all<{
		id: string;
		thread: string;
		subject: string;
		category: string;
		chosen_group: string | null;
		rated: number;
		version: string | null;
		label: string | null;
	}>(
		`SELECT e.id,e.thread_id thread,e.subject,c.category,r.chosen_group,r.group_rated rated,r.version,r.label
 FROM (SELECT id,email_id,category FROM triage_correction WHERE category IS NOT NULL AND
 (actor='owner' OR actor LIKE 'device:%') ORDER BY id DESC LIMIT 1500) c
 JOIN email e ON e.id=c.email_id LEFT JOIN triage_review r ON r.email_id=e.id
 WHERE instr(lower(e.from_addr),?)>0 AND e.receipt_id IS NOT NULL AND e.duplicate_of IS NULL AND e.thread_id<>(SELECT thread_id FROM email WHERE id=?)
 AND c.id=(SELECT MAX(id) FROM triage_correction WHERE email_id=e.id AND (category IS NOT NULL OR corrected='unsubscribed')
 AND (actor='owner' OR actor LIKE 'device:%')) ORDER BY c.id DESC LIMIT 48`,
		authFrom,
		emailId,
	);
	const seen = new Set<string>(),
		cats = new Set<string>(),
		groups = new Set<string | null>();
	let rated = 0;
	for (const h of history) {
		if (!h.subject || signature(h.subject) !== key || seen.has(h.thread)) continue;
		if (!isEmbeddingEligible(store, h.id).eligible) continue;
		const source = store.one<{ parsed: string }>("SELECT parsed FROM email WHERE id=?", h.id);
		if (!source) continue;
		const auth = authenticatedFrom(JSON.parse(source.parsed) as ParsedEmail);
		if (!("address" in auth) || auth.address !== authFrom) continue;
		seen.add(h.thread);
		cats.add(h.category);
		if (cats.size > 1) return null;
		if (h.rated && h.label === h.category && h.version === version) {
			groups.add(h.chosen_group);
			rated++;
		}
	}
	const category = Array.from(cats)[0];
	if (!category || seen.size < 3) return null;
	return {
		category,
		group: rated >= 3 && groups.size === 1 ? Array.from(groups)[0] : undefined,
		count: seen.size,
	};
}

export function personalChoice(
	store: Store,
	emailId: string,
	result: ContextualResult,
	parsed: ParsedEmail,
	authFrom: string | null,
	splits: readonly SplitDef[],
	veto: (s: SplitDef) => boolean,
): ContextualResult {
	if (
		result.source !== "ai" ||
		!authFrom ||
		result.actionRequired ||
		result.importance === "high" ||
		["newsletter", "person", "code"].includes(result.category)
	)
		return result;
	const version = reviewVersion(splits);
	const match = patternFor(store, emailId, parsed, authFrom, version);
	if (!match || ["newsletter", "code", "person"].includes(match.category)) return result;
	const target = classifiableSplits(splits).find((s) => splitCategory(s) === match.category);
	if (!target || veto(target)) return result;
	if (
		match.category !== result.category &&
		(target.protectFromRouting ||
			classifiableSplits(splits).some(
				(s) => splitCategory(s) === result.category && s.protectFromRouting,
			))
	)
		return result;
	const group = match.group;
	const candidate = match.category;
	const groupValid = group === null || contextualRollupsFor(target).some((r) => r.id === group);
	const rollupId =
		groupValid && group !== undefined
			? group
			: result.category === candidate
				? result.rollupId
				: null;
	const changeSplit = candidate !== result.category;
	const approved = changeSplit
		? promotionGate(store, version).active
		: groupValid &&
			group !== undefined &&
			group !== result.rollupId &&
			promotionGate(store, version, Date.now(), true).active;
	return {
		...result,
		experiment: {
			baseline: result.category,
			candidate,
			baselineGroup: result.rollupId,
			proposedGroup: rollupId,
		},
		...(approved
			? {
					category: candidate,
					rollupId: changeSplit ? null : rollupId,
					reason: "personal: recurring sender and subject",
				}
			: {}),
	};
}

export function finishDelivery(
	store: Store,
	emailId: string,
	result: ContextualResult,
	importance: string,
) {
	const row = store.one<{ pending: number }>(
		"SELECT pending FROM triage_review WHERE email_id=?",
		emailId,
	);
	if (!row?.pending) return;
	const exp = result.experiment;
	const splits = activeSplits(store);
	store.run(
		`UPDATE triage_review SET pending=0,original=?,baseline=?,candidate=?,model=?,confidence=?,important=?,initial_group=?,baseline_group=?,proposed_group=?,version=?
 WHERE email_id=? AND pending=1 AND answered_at IS NULL`,
		categoryKey(result.category, splits),
		categoryKey(exp?.baseline ?? result.category, splits),
		categoryKey(exp?.candidate ?? result.category, splits),
		result.aiModel ?? result.source,
		result.confidence,
		Number(importance === "high"),
		result.rollupId,
		exp ? exp.baselineGroup : result.rollupId,
		exp ? exp.proposedGroup : result.rollupId,
		reviewVersion(splits),
		emailId,
	);
}
