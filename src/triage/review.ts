// SPDX-License-Identifier: AGPL-3.0-only

import { applyPostTriageNewsletterRouting } from "../account/routing";
import type { Store } from "../account/store";
import type { MailContext } from "../jmap/mail";
import { type Args, MethodError } from "../jmap/protocol";
import { categoryKey, dayNumber, promotionGate, reviewVersion, WINDOW } from "./learning";
import { type Importance, type KeyFact, RULES_VERSION } from "./rules";
import { isEmbeddingEligible } from "./semantic";
import {
	activeSplits,
	classifiableSplits,
	contextualRollupsFor,
	emailCategoryCorrection,
	type SplitDef,
	splitCategory,
} from "./splits";

const DAILY = 15;
const EXTRA = 5;
type Row = {
	email_id: string;
	day: number;
	ticket: number;
	label: string | null;
	confidence: number | null;
	answered_at: number | null;
};
function requireHuman(store: Store) {
	if (store.actor !== "owner" && !store.actor?.startsWith("device:"))
		throw new MethodError("forbidden");
}
function options(splits: readonly SplitDef[]) {
	const choices = new Map<
		string,
		{ category: string; name: string; groups: { id: string; name: string }[] }
	>();
	for (const split of classifiableSplits(splits)) {
		const category = splitCategory(split);
		if (!choices.has(category))
			choices.set(category, {
				category,
				name: split.name,
				groups: contextualRollupsFor(split).map((g) => ({ id: g.id, name: g.name })),
			});
	}
	choices.set("other", { category: "other", name: "Other", groups: [] });
	return [...choices.values()];
}

// Draw only after the day closes. Scores, answers and current mailbox membership never
// influence random selection. Missing or skipped items remain in the denominator for coverage.
function daily(store: Store, day: number) {
	const random = store.all<Row>(
		"SELECT email_id,day,ticket,label,confidence,answered_at FROM triage_review WHERE day=? ORDER BY ticket,email_id LIMIT ?",
		day,
		DAILY,
	);
	const edge = random.at(-1);
	const extra =
		edge && random.length === DAILY
			? store.all<Row>(
					`SELECT email_id,day,ticket,label,confidence,answered_at FROM triage_review
 WHERE day=? AND confidence<0.6 AND (ticket,email_id)>(?,?) ORDER BY confidence,ticket,email_id LIMIT ?`,
					day,
					edge.ticket,
					edge.email_id,
					EXTRA,
				)
			: [];
	return { random, extra };
}

function card(store: Store, row: Row, cohort: string, version: string) {
	if (row.answered_at !== null || !isEmbeddingEligible(store, row.email_id).eligible) return null;
	const msg = store.one<{
		subject: string | null;
		preview: string;
		from_addr: string | null;
		received_at: number;
		rev: number;
		cat: string;
		grp: string | null;
		importance: string;
	}>(
		`SELECT e.subject,e.preview,e.from_addr,e.received_at,t.category cat,t.rollup_id grp,t.importance,
 (SELECT COALESCE(MAX(id),0) FROM triage_correction WHERE email_id=e.id) rev
 FROM email e JOIN triage t ON e.id=t.email_id WHERE e.id=? AND e.receipt_id IS NOT NULL`,
		row.email_id,
	);
	if (!msg) return null;
	// Do not disclose the answer as part of the revision.
	const revision = JSON.stringify([version, row.ticket, msg.rev, msg.cat, msg.grp, msg.importance]);
	let hash = 2166136261;
	for (let i = 0; i < revision.length; i++)
		hash = Math.imul(hash ^ revision.charCodeAt(i), 16777619);
	return {
		emailId: row.email_id,
		cohort,
		day: row.day,
		revision: String(hash >>> 0),
		sender: msg.from_addr ?? "",
		subject: (msg.subject ?? "").slice(0, 250),
		preview: msg.preview.slice(0, 400),
		receivedAt: msg.received_at,
	};
}

function report(store: Store, today: number) {
	const since = today - WINDOW;
	const summary = store.one(
		`SELECT COUNT(*) AS reviewed,COALESCE(SUM(original=label),0) AS correct,
 COUNT(CASE WHEN important=0 AND important_label=1 THEN 1 END) AS missedImportant,
 COUNT(important_label) AS importanceRated,COUNT(CASE WHEN group_rated=1 THEN 1 END) AS groupsRated,
 COUNT(CASE WHEN group_rated=1 AND initial_group IS NOT chosen_group THEN 1 END) AS wrongGroups,
 COUNT(CASE WHEN original='newsletter' AND label<>'newsletter' THEN 1 END) AS falseNewsletters,
 COUNT(CASE WHEN label<>'newsletter' AND forwarded=1 THEN 1 END) AS wrongForwards,
 COUNT(CASE WHEN label<>'newsletter' AND disposed=1 THEN 1 END) AS wrongDisposals
 FROM triage_review WHERE day>=? AND day<? AND cohort='random' AND label IS NOT NULL`,
		since,
		today,
	);
	const breakdown = (column: "label" | "model" | "e.from_addr") =>
		store.all(
			`SELECT ${column} AS name,COUNT(*) AS total,SUM(r.original=r.label) AS correct
 FROM triage_review r LEFT JOIN email e ON e.id=r.email_id WHERE r.day>=? AND r.day<? AND r.cohort='random' AND r.label IS NOT NULL
 GROUP BY ${column} ORDER BY COUNT(*)-SUM(r.original=r.label) DESC,total DESC,name LIMIT 30`,
			since,
			today,
		);
	return {
		...summary,
		bySplit: breakdown("label"),
		byModel: breakdown("model"),
		bySender: breakdown("e.from_addr"),
	};
}

export function reviewQueue(store: Store, now = Date.now()) {
	requireHuman(store);
	const today = dayNumber(now),
		splits = activeSplits(store),
		version = reviewVersion(splits);
	const items: NonNullable<ReturnType<typeof card>>[] = [];
	let sampled = 0,
		skipped = 0,
		practice = 0;
	for (let day = today - 1; day >= today - WINDOW; day--) {
		const { random, extra } = daily(store, day);
		sampled += random.length;
		skipped += random.filter((r) => r.answered_at !== null && r.label === null).length;
		practice += extra.filter((r) => r.label !== null).length;
		for (const [cohort, rows] of [
			["random", random],
			["practice", extra],
		] as const) {
			for (const row of rows) {
				if (items.length >= DAILY + EXTRA) break;
				const item = card(store, row, cohort, version);
				if (item) items.push(item);
			}
		}
	}
	return {
		accountId: store.accountId,
		version,
		today,
		items,
		choices: options(splits),
		stats: { ...report(store, today), sampled, skipped, practice },
		gate: promotionGate(store, version, now),
		groupGate: promotionGate(store, version, now, true),
	};
}

export function reviewAnswer(ctx: MailContext, args: Args, now = Date.now()) {
	const { store } = ctx;
	requireHuman(store);
	const { emailId, day, revision, answerId, category, groupId, important } = args;
	const today = dayNumber(now);
	if (
		typeof emailId !== "string" ||
		typeof day !== "number" ||
		!Number.isInteger(day) ||
		typeof revision !== "string" ||
		typeof answerId !== "string" ||
		!/^[a-zA-Z0-9-]{8,64}$/.test(answerId)
	)
		throw new MethodError("invalidArguments");
	const ack = { accountId: store.accountId, accepted: true, emailId };
	return store.tx(() => {
		const existing = store.one<{
			answer_id: string | null;
			label: string | null;
			chosen_group: string | null;
			group_rated: number;
			important_label: number | null;
		}>(
			"SELECT answer_id,label,chosen_group,group_rated,important_label FROM triage_review WHERE email_id=?",
			emailId,
		);
		if (
			existing?.answer_id === answerId &&
			existing.label === category &&
			existing.chosen_group === (groupId ?? null) &&
			existing.group_rated === Number(groupId !== undefined) &&
			existing.important_label === (important === undefined ? null : Number(important))
		)
			return ack;
		if (day < today - WINDOW || day >= today) throw new MethodError("stateMismatch");
		const { random, extra } = daily(store, day);
		const row = [...random, ...extra].find((r) => r.email_id === emailId);
		const cohort = random.some((r) => r.email_id === emailId) ? "random" : "practice";
		const splits = activeSplits(store);
		const version = reviewVersion(splits);
		if (!row || card(store, row, cohort, version)?.revision !== revision)
			throw new MethodError("stateMismatch");
		const target = options(splits).find((t) => t.category === category);
		if (category !== null && (!target || typeof category !== "string"))
			throw new MethodError("invalidArguments", "category");
		if (important !== undefined && (typeof important !== "boolean" || category === null))
			throw new MethodError("invalidArguments", "important");
		if (
			groupId !== undefined &&
			(!target?.groups.length || (groupId !== null && !target.groups.some((g) => g.id === groupId)))
		)
			throw new MethodError("invalidArguments", "groupId");
		store.run(
			`UPDATE triage_review SET answered_at=?,label=?,chosen_group=?,group_rated=?,important_label=?,cohort=?,answer_id=?,pending=0 WHERE email_id=?`,
			now,
			category as string | null,
			(groupId as string) ?? null,
			Number(groupId !== undefined),
			important === undefined ? null : Number(important),
			cohort,
			answerId,
			emailId,
		);
		if (typeof category === "string") {
			const old = store.one<{
				category: string;
				importance: Importance;
				rollup_id: string | null;
				facts: string;
			}>("SELECT category,importance,rollup_id,facts FROM triage WHERE email_id=?", emailId);
			if (!old) throw new MethodError("stateMismatch");
			const moving = categoryKey(old.category, splits) !== category;
			// Confirming the fallback is evidence about placement, not a request to erase a finer label.
			const keepLabel = !moving && category === "other" && old.category !== "other";
			if (keepLabel && important === undefined) return ack;
			const addLabel = !keepLabel && emailCategoryCorrection(store, emailId) !== category;
			if (addLabel)
				store.run(
					`INSERT INTO triage_correction(email_id,importance,corrected,category,rules_version,at,actor,train_category)
 VALUES(?,?,'category',?,?,?,?,0)`,
					emailId,
					old.importance,
					category,
					RULES_VERSION,
					now,
					store.actor,
				);
			const group =
				groupId === undefined ? (moving ? null : old.rollup_id) : (groupId as string | null);
			const importance =
				important === undefined
					? old.importance
					: important
						? "high"
						: old.importance === "high"
							? "normal"
							: old.importance;
			if (keepLabel) {
				store.run("UPDATE triage SET importance=? WHERE email_id=?", importance, emailId);
			} else {
				store.run(
					"UPDATE triage SET category=?,reason='corrected',importance=?,rollup_id=?,ai_model=NULL,ai_confidence=NULL,model_version=NULL,model_prob=NULL WHERE email_id=?",
					category,
					importance,
					group,
					emailId,
				);
			}
			if (important !== undefined) {
				store.run(
					"INSERT INTO triage_correction(email_id,importance,corrected,rules_version,at,actor) VALUES(?,?,?,?,?,?)",
					emailId,
					old.importance,
					important ? "important" : "not-important",
					RULES_VERSION,
					now,
					store.actor,
				);
				if (important)
					store.run(
						"INSERT OR IGNORE INTO email_keyword(email_id,keyword) VALUES(?,'$important')",
						emailId,
					);
				else
					store.run("DELETE FROM email_keyword WHERE email_id=? AND keyword='$important'", emailId);
			}
			if (
				moving &&
				category === "newsletter" &&
				old.category !== "transactional" &&
				old.importance !== "high"
			)
				applyPostTriageNewsletterRouting(
					store,
					emailId,
					{ category, importance, facts: JSON.parse(old.facts) as KeyFact[] },
					ctx.allowedSenders ?? [],
					{ scheduled: ctx.scheduled },
				);
			if (ctx.contextualAIEnabled && addLabel) {
				store.enqueueJob("triage-embed", now, { emailId, apply: false, backfillDomain: false });
				ctx.scheduled?.();
			}
			store.change("Email", emailId, "u");
		}
		return ack;
	});
}
