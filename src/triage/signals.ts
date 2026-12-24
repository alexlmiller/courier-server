// SPDX-License-Identifier: AGPL-3.0-only
// Triage behavioral signals, per-sender priors, explicit corrections and suggestions
// (docs/extensions/triage.md). Every write runs inside the caller's AccountDO transaction.

import { applyPostTriageNewsletterRouting } from "../account/routing";
import type { Store } from "../account/store";
import { triageScopes } from "../account/triage-agents";
import type { MailContext } from "../jmap/mail";
import { mailboxByRole } from "../jmap/mail";
import { deleteObject, findObjects, type TypeDef, utcDate, writeObject } from "../jmap/objects";
import type { Args, SetError } from "../jmap/protocol";
import type { ParsedEmail } from "../mailcore";
import { SENDER_CATEGORY_KEY, senderCategorySetting } from "../push/policy";
import { newId } from "../util/ids";
import { enableImportedContext, inboxCandidate, queueInboxTriage } from "./inbox";
import { runTriage } from "./index";
import { loginTemplate } from "./login";
import { type Category, type Importance, type KeyFact, RULES_VERSION } from "./rules";
import {
	activeSplits,
	emailCategoryCorrection,
	findSplitForCategory,
	groupsForCategory,
	isAllowedCategory,
} from "./splits";
import type { MessageCard } from "./treatment";

export const SIGNAL_KEEP_MS = 365 * 86_400_000;
export const IGNORED_AFTER_MS = 7 * 86_400_000;
export const SEEN_FAST_MS = 6 * 3_600_000;
export const SUGGESTION_SUPPRESS_MS = 90 * 86_400_000;
export const RECENT_HIGH_WINDOW_MS = 180 * 86_400_000;
export const LOGIN_EXPIRE_MS = 60 * 60_000;
const TRASHED_STREAK_N = 5;

const IMPORTANT = "$important";
const VALID_IMPORTANCE = new Set<string>(["high", "normal", "low"]);
const VALID_CORRECTION_KINDS = new Set<string>([
	"unsubscribed",
	"code-used",
	"not-a-code",
	"is-a-code",
]);

export type SignalKind =
	| "seen"
	| "flagged"
	| "snoozed"
	| "archived"
	| "trashed"
	| "replied"
	| "junk"
	| "notjunk"
	| "ignored"
	| "code_used"
	| "not_a_code"
	| "is_a_code";

export interface SenderStats {
	address: string;
	received: number;
	seenFast: number;
	trashedUnread: number;
	replied: number;
	correctedTo: Record<string, number>;
	lastRepliedAt: number | null;
	lastImportantAt: number | null;
}

type SenderRow = {
	address: string;
	received: number;
	seen_fast: number;
	trashed_unread: number;
	replied: number;
	corrected_to: string;
	recent_emails: string;
	dismissed: string;
	last_replied_at: number | null;
	last_important_at: number | null;
};

type RecentEntry = [string, 0 | 1];

export function isAgentActor(actor: string | null | undefined): boolean {
	return typeof actor === "string" && actor.startsWith("agent:");
}

/** Lowercased first From address of an email from its stored parsed metadata, or null. */
export function emailSender(store: Store, emailId: string): string | null {
	const row = store.one<{ parsed: string }>("SELECT parsed FROM email WHERE id = ?", emailId);
	if (!row) return null;
	try {
		const parsed = JSON.parse(row.parsed) as { from?: { email?: string }[] | null };
		const addr = parsed.from?.[0]?.email?.trim().toLowerCase();
		return addr || null;
	} catch {
		return null;
	}
}

function readSenderRow(store: Store, address: string): SenderRow {
	const addr = address.trim().toLowerCase();
	return (
		store.one<SenderRow>("SELECT * FROM triage_sender WHERE address = ?", addr) ?? {
			address: addr,
			received: 0,
			seen_fast: 0,
			trashed_unread: 0,
			replied: 0,
			corrected_to: "{}",
			recent_emails: "[]",
			dismissed: "{}",
			last_replied_at: null,
			last_important_at: null,
		}
	);
}

function writeSenderRow(store: Store, row: SenderRow): void {
	store.run(
		`INSERT INTO triage_sender (
			address, received, seen_fast, trashed_unread, replied,
			corrected_to, recent_emails, dismissed, last_replied_at, last_important_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (address) DO UPDATE SET
			received = excluded.received,
			seen_fast = excluded.seen_fast,
			trashed_unread = excluded.trashed_unread,
			replied = excluded.replied,
			corrected_to = excluded.corrected_to,
			recent_emails = excluded.recent_emails,
			dismissed = excluded.dismissed,
			last_replied_at = excluded.last_replied_at,
			last_important_at = excluded.last_important_at`,
		row.address,
		row.received,
		row.seen_fast,
		row.trashed_unread,
		row.replied,
		row.corrected_to,
		row.recent_emails,
		row.dismissed,
		row.last_replied_at,
		row.last_important_at,
	);
}

export function getSenderStats(store: Store, address: string): SenderStats {
	const row = readSenderRow(store, address);
	return {
		address: row.address,
		received: row.received,
		seenFast: row.seen_fast,
		trashedUnread: row.trashed_unread,
		replied: row.replied,
		correctedTo: JSON.parse(row.corrected_to) as Record<string, number>,
		lastRepliedAt: row.last_replied_at,
		lastImportantAt: row.last_important_at,
	};
}

/** Increments `received` and tracks the email in the sender's last-5 window. Inside ingest tx. */
export function recordSenderReceived(store: Store, sender: string, emailId: string): void {
	const addr = sender.trim().toLowerCase();
	if (!addr) return;
	const row = readSenderRow(store, addr);
	const recent = (JSON.parse(row.recent_emails) as RecentEntry[]).filter(([id]) => id !== emailId);
	recent.push([emailId, 0]);
	while (recent.length > TRASHED_STREAK_N) recent.shift();
	row.received += 1;
	row.recent_emails = JSON.stringify(recent);
	writeSenderRow(store, row);
}

/** Updates `last_important_at` for an email's sender when the owner marks it important. */
export function recordSenderImportant(
	store: Store,
	emailId: string,
	now = Date.now(),
	actor: string | null = store.actor,
): void {
	if (isAgentActor(actor)) return;
	const sender = emailSender(store, emailId);
	if (!sender) return;
	const row = readSenderRow(store, sender);
	row.last_important_at = Math.max(row.last_important_at ?? 0, now);
	writeSenderRow(store, row);
}

/** Whether `sender` has a non-agent `replied` signal or `important` correction within 180 days. */
export function senderHasRecentHighSignal(store: Store, sender: string, now = Date.now()): boolean {
	const addr = sender.trim().toLowerCase();
	if (!addr) return false;
	const cutoff = now - RECENT_HIGH_WINDOW_MS;
	const row = store.one<{ last_replied_at: number | null; last_important_at: number | null }>(
		"SELECT last_replied_at, last_important_at FROM triage_sender WHERE address = ?",
		addr,
	);
	return !!(
		row &&
		((row.last_replied_at !== null && row.last_replied_at >= cutoff) ||
			(row.last_important_at !== null && row.last_important_at >= cutoff))
	);
}

function suggestionKey(category: string | null, importance: string | null): string {
	return `${category ?? ""}|${importance ?? ""}`;
}

/** Creates a TriageSuggestion unless already configured, already open, or dismissed within 90 days. */
export function maybeCreateSuggestion(
	store: Store,
	sender: string,
	category: Category | null,
	importance: Importance | null,
	evidence: string,
	now = Date.now(),
): string | null {
	const addr = sender.trim().toLowerCase();
	if (!addr) return null;
	if (category && senderCategorySetting(store, addr) === category) return null;
	const row = readSenderRow(store, addr);
	const dismissed = JSON.parse(row.dismissed) as Record<string, number>;
	const key = suggestionKey(category, importance);
	const dismissedAt = dismissed[key];
	if (typeof dismissedAt === "number" && now - dismissedAt < SUGGESTION_SUPPRESS_MS) return null;

	const existing = findObjects(store, "TriageSuggestion", "sender", addr);
	if (
		existing.some((s) => (s.category ?? null) === category && (s.importance ?? null) === importance)
	) {
		return null;
	}
	const id = newId("g");
	writeObject(
		store,
		"TriageSuggestion",
		{
			id,
			sender: addr,
			category,
			importance,
			evidence,
			createdAt: utcDate(now),
		},
		"c",
	);
	return id;
}

export function recordSignal(
	store: Store,
	emailId: string,
	kind: SignalKind,
	value: string | null = null,
	at = Date.now(),
	actor: string | null = store.actor,
): void {
	store.run(
		"INSERT INTO triage_signal (email_id, kind, at, actor, value) VALUES (?, ?, ?, ?, ?)",
		emailId,
		kind,
		at,
		actor,
		value,
	);
}

export interface EmailSnapshot {
	receivedAt: number;
	inInbox: boolean;
	inTrash: boolean;
	inJunk: boolean;
	inSnoozed: boolean;
	seen: boolean;
	flagged: boolean;
	junkKw: boolean;
	notJunkKw: boolean;
}

/** Captures mailbox/keyword membership before an Email/set update so signals record exact transitions. */
export function captureEmailSnapshot(store: Store, emailId: string): EmailSnapshot | null {
	const row = store.one<{ received_at: number }>(
		"SELECT received_at FROM email WHERE id = ?",
		emailId,
	);
	if (!row) return null;
	const mailboxes = new Set(
		store
			.all<{ m: string }>("SELECT mailbox_id AS m FROM email_mailbox WHERE email_id = ?", emailId)
			.map((r) => r.m),
	);
	const keywords = new Set(
		store
			.all<{ k: string }>("SELECT keyword AS k FROM email_keyword WHERE email_id = ?", emailId)
			.map((r) => r.k),
	);
	const inbox = mailboxByRole(store, "inbox");
	const trash = mailboxByRole(store, "trash");
	const junk = mailboxByRole(store, "junk");
	const snoozed = mailboxByRole(store, "snoozed");
	return {
		receivedAt: row.received_at,
		inInbox: !!inbox && mailboxes.has(inbox),
		inTrash: !!trash && mailboxes.has(trash),
		inJunk: !!junk && mailboxes.has(junk),
		inSnoozed: !!snoozed && mailboxes.has(snoozed),
		seen: keywords.has("$seen"),
		flagged: keywords.has("$flagged"),
		junkKw: keywords.has("$junk"),
		notJunkKw: keywords.has("$notjunk"),
	};
}

/** Records behavioral signals and updates `triage_sender` for an Email/set update. Inside tx. */
export function recordEmailUpdateSignals(
	store: Store,
	emailId: string,
	before: EmailSnapshot | null,
	now = Date.now(),
): void {
	if (!before) return;
	const after = captureEmailSnapshot(store, emailId);
	if (!after) return;

	const sender = emailSender(store, emailId);
	const human = !isAgentActor(store.actor);

	if (!before.seen && after.seen && store.actor !== null) {
		const elapsed = Math.max(0, now - before.receivedAt);
		const hadSeen = !!store.one(
			`SELECT 1 AS x FROM triage_signal
			 WHERE email_id = ? AND kind = 'seen' AND (actor IS NULL OR actor NOT LIKE 'agent:%') LIMIT 1`,
			emailId,
		);
		recordSignal(store, emailId, "seen", String(elapsed), now);
		if (human && sender) {
			const row = readSenderRow(store, sender);
			let dirty = false;
			if (!hadSeen && elapsed < SEEN_FAST_MS) {
				row.seen_fast += 1;
				dirty = true;
			}
			const recent = JSON.parse(row.recent_emails) as RecentEntry[];
			const entry = recent.find(([id]) => id === emailId);
			if (entry && entry[1] === 1) {
				entry[1] = 0;
				row.recent_emails = JSON.stringify(recent);
				dirty = true;
			}
			if (dirty) writeSenderRow(store, row);
		}
	}
	if (!before.flagged && after.flagged) {
		recordSignal(store, emailId, "flagged", null, now);
	}
	if ((!before.junkKw && after.junkKw) || (!before.inJunk && after.inJunk)) {
		recordSignal(store, emailId, "junk", null, now);
	}
	if (
		(!before.notJunkKw && after.notJunkKw) ||
		(before.inJunk && !after.inJunk && !after.inTrash)
	) {
		recordSignal(store, emailId, "notjunk", null, now);
	}
	if (before.inInbox && !after.inInbox) {
		const readState = after.seen ? "read" : "unread";
		if (after.inTrash) {
			const hadTrashedUnread = !!store.one(
				`SELECT 1 AS x FROM triage_signal
				 WHERE email_id = ? AND kind = 'trashed' AND value = 'unread'
				   AND (actor IS NULL OR actor NOT LIKE 'agent:%') LIMIT 1`,
				emailId,
			);
			recordSignal(store, emailId, "trashed", readState, now);
			if (human && sender && readState === "unread") {
				const row = readSenderRow(store, sender);
				if (!hadTrashedUnread) row.trashed_unread += 1;
				const recent = JSON.parse(row.recent_emails) as RecentEntry[];
				const existing = recent.find(([id]) => id === emailId);
				if (existing) existing[1] = 1;
				else {
					recent.push([emailId, 1]);
					while (recent.length > TRASHED_STREAK_N) recent.shift();
				}
				row.recent_emails = JSON.stringify(recent);
				writeSenderRow(store, row);
			}
		} else if (!after.inJunk && !after.inSnoozed) {
			recordSignal(store, emailId, "archived", readState, now);
		}
	}
}

/** Records `snoozed` signals for a thread's Inbox emails (or latest email). Inside Snooze/set tx. */
export function recordSnoozeSignals(
	store: Store,
	threadId: string,
	until: string,
	now = Date.now(),
): void {
	const inbox = mailboxByRole(store, "inbox");
	let ids: string[] = [];
	if (inbox) {
		ids = store
			.all<{ id: string }>(
				`SELECT e.id FROM email e JOIN email_mailbox m ON m.email_id = e.id
				 WHERE e.thread_id = ? AND m.mailbox_id = ?`,
				threadId,
				inbox,
			)
			.map((r) => r.id);
	}
	if (!ids.length) {
		const latest = store.one<{ id: string }>(
			"SELECT id FROM email WHERE thread_id = ? ORDER BY received_at DESC, id DESC LIMIT 1",
			threadId,
		);
		if (latest) ids = [latest.id];
	}
	for (const id of ids) recordSignal(store, id, "snoozed", until, now);
}

/**
 * Records a `replied` signal on the latest email from someone else in `threadId`, and updates
 * `triage_sender.replied` when the actor is not an agent.
 */
export function recordReplySignal(
	store: Store,
	threadId: string,
	own: readonly string[],
	opts: {
		excludeEmailId?: string;
		beforeOrAt?: number;
		actor?: string | null;
		now?: number;
	} = {},
): string | null {
	const ownSet = new Set(own.map((a) => a.toLowerCase()));
	const rows = store.all<{ id: string; parsed: string; received_at: number }>(
		`SELECT id, parsed, received_at FROM email
		 WHERE thread_id = ?
		 ORDER BY received_at DESC, id DESC`,
		threadId,
	);
	let targetId: string | null = null;
	let targetSender: string | null = null;
	for (const r of rows) {
		if (opts.excludeEmailId && r.id === opts.excludeEmailId) continue;
		if (opts.beforeOrAt !== undefined && r.received_at > opts.beforeOrAt) continue;
		let from: string | null = null;
		try {
			const parsed = JSON.parse(r.parsed) as { from?: { email?: string }[] | null };
			from = parsed.from?.[0]?.email?.trim().toLowerCase() ?? null;
		} catch {
			from = null;
		}
		if (from && !ownSet.has(from)) {
			targetId = r.id;
			targetSender = from;
			break;
		}
	}
	if (!targetId) return null;
	const now = opts.now ?? Date.now();
	const actor = opts.actor === undefined ? "owner" : opts.actor;
	const hadReply = !!store.one(
		`SELECT 1 AS x FROM triage_signal
		 WHERE email_id = ? AND kind = 'replied' AND (actor IS NULL OR actor NOT LIKE 'agent:%') LIMIT 1`,
		targetId,
	);
	recordSignal(store, targetId, "replied", null, now, actor);
	if (!isAgentActor(actor) && targetSender) {
		const row = readSenderRow(store, targetSender);
		if (!hadReply) row.replied += 1;
		row.last_replied_at = Math.max(row.last_replied_at ?? 0, now);
		writeSenderRow(store, row);
	}
	return targetId;
}

/**
 * Writes `ignored` signals for triaged Inbox mail that was never `$seen` for at least 7 days
 * and has since left the Inbox. Called by the daily sweep/gc job and `triage-ignored`.
 */
export function sweepIgnored(store: Store, now = Date.now()): number {
	const inbox = mailboxByRole(store, "inbox");
	if (!inbox) return 0;
	const cutoff = now - IGNORED_AFTER_MS;
	const rows = store.all<{ id: string }>(
		`SELECT e.id
		 FROM email e
		 JOIN triage t ON t.email_id = e.id
		 WHERE e.received_at <= ?
		   AND NOT EXISTS (SELECT 1 FROM email_mailbox em WHERE em.email_id = e.id AND em.mailbox_id = ?)
		   AND NOT EXISTS (SELECT 1 FROM email_keyword k WHERE k.email_id = e.id AND k.keyword = '$seen')
		   AND NOT EXISTS (SELECT 1 FROM triage_signal s WHERE s.email_id = e.id AND s.kind = 'seen')
		   AND NOT EXISTS (SELECT 1 FROM triage_signal s WHERE s.email_id = e.id AND s.kind = 'ignored')
		   AND NOT EXISTS (
		       SELECT 1 FROM triage_signal s
		       WHERE s.email_id = e.id AND s.kind IN ('archived', 'trashed') AND s.at - e.received_at < ?
		   )
		 ORDER BY e.received_at ASC
		 LIMIT 500`,
		cutoff,
		inbox,
		IGNORED_AFTER_MS,
	);
	if (!rows.length) return 0;
	store.tx(() => {
		for (const { id } of rows) {
			const leave = store.one<{ actor: string | null }>(
				`SELECT actor FROM triage_signal
				 WHERE email_id = ? AND kind IN ('archived', 'trashed')
				 ORDER BY at DESC LIMIT 1`,
				id,
			);
			recordSignal(store, id, "ignored", null, now, leave ? leave.actor : "owner");
		}
	});
	return rows.length;
}

/** Upserts an entry into Setting `triage.senderCategory`. Inside a transaction. */
export function setSenderCategory(store: Store, sender: string, category: Category): void {
	const key = sender.trim().toLowerCase();
	if (!key) return;
	const existing = findObjects(store, "Setting", "key", SENDER_CATEGORY_KEY)[0];
	const current =
		existing?.value && typeof existing.value === "object" && !Array.isArray(existing.value)
			? (existing.value as Record<string, string>)
			: {};
	const next = { ...current, [key]: category };
	const obj: Args = existing
		? { ...existing, value: next }
		: { id: newId("x"), key: SENDER_CATEGORY_KEY, value: next };
	writeObject(store, "Setting", obj, existing ? "u" : "c");
}

function defaultImportance(category: Category, store?: Store): Importance {
	if (category === "code") return "high";
	if (store) {
		const split = findSplitForCategory(activeSplits(store), category);
		if (split?.defaultImportance) return split.defaultImportance;
	}
	if (category === "marketing" || category === "newsletter") return "low";
	return "normal";
}

// from_addr includes display names and every From address. Use FTS to find
// candidates, then check the first mailbox exactly before applying its history.
export const LOGIN_PRIOR_SQL = `SELECT ts.kind, COUNT(*) AS n
	FROM triage_signal ts INDEXED BY triage_signal_email
	WHERE ts.email_id IN (
		SELECT e.id FROM email e
		WHERE e.rowid IN (SELECT rowid FROM email_fts WHERE email_fts MATCH ?)
		AND lower(json_extract(e.parsed, '$.from[0].email')) = ?
	) AND ts.kind IN ('code_used', 'is_a_code', 'not_a_code')
	GROUP BY ts.kind`;

/**
 * Per-sender login detection prior from recent `code_used` / `is_a_code` (+1) and `not_a_code` (-2)
 * signals, clamped to `[-3, +3]`.
 */
export function loginSenderPrior(store: Store, sender: string): number {
	const s = sender.trim().toLowerCase();
	if (!s) return 0;
	const rows = store.all<{ kind: string; n: number }>(
		LOGIN_PRIOR_SQL,
		`from_addr : "${s.replaceAll('"', '""')}"`,
		s,
	);
	let score = 0;
	for (const r of rows) {
		if (r.kind === "code_used" || r.kind === "is_a_code") score += r.n;
		else if (r.kind === "not_a_code") score -= r.n * 2;
	}
	return Math.max(-3, Math.min(3, score));
}

/**
 * Clears a login email from Important once its code is copied / link opened or after 1 hour.
 * Keeps `category = 'code'` so expired mixed-sender codes (e.g. Substack) never trigger
 * newsletter/Readwise auto-routing. Optionally marks `$seen`. Inside a transaction.
 */
export function expireLoginEmail(
	store: Store,
	emailId: string,
	markRead = true,
	source: "timeout" | "used" = "timeout",
): boolean {
	if (!store.one("SELECT 1 AS x FROM email WHERE id = ?", emailId)) return false;
	// Respect explicit user pin to Important.
	if (
		store.one(
			"SELECT 1 AS x FROM triage_correction WHERE email_id = ? AND corrected = 'important' LIMIT 1",
			emailId,
		)
	)
		return false;
	const tr = store.one<{ importance: Importance; category: string; cards: string }>(
		"SELECT importance, category, cards FROM triage WHERE email_id = ?",
		emailId,
	);
	// A correction or a stale client must not mark unrelated mail read.
	if (tr?.category !== "code") return false;
	const card = (JSON.parse(tr.cards) as MessageCard[]).find((c) => c.kind === "authentication");
	if (!card || (source === "timeout" && card.purpose === "reset")) return false;
	let changed = false;
	const hadImportant = !!store.one(
		"SELECT 1 AS x FROM email_keyword WHERE email_id = ? AND keyword = ?",
		emailId,
		IMPORTANT,
	);
	if (hadImportant) {
		store.run("DELETE FROM email_keyword WHERE email_id = ? AND keyword = ?", emailId, IMPORTANT);
		changed = true;
	}
	if (tr?.category === "code" && tr.importance === "high") {
		store.run("UPDATE triage SET importance = 'normal' WHERE email_id = ?", emailId);
		changed = true;
	}
	if (markRead) {
		const hadSeen = !!store.one(
			"SELECT 1 AS x FROM email_keyword WHERE email_id = ? AND keyword = '$seen'",
			emailId,
		);
		if (!hadSeen) {
			store.run(
				"INSERT OR IGNORE INTO email_keyword (email_id, keyword) VALUES (?, '$seen')",
				emailId,
			);
			changed = true;
		}
	}
	if (changed) store.change("Email", emailId, "u");
	return changed;
}

/**
 * TriageCorrection (capability `https://alexmiller.net/jmap/triage`), create-only:
 * `{ emailId, category?, importance?, scope: "email" | "sender", kind?: "unsubscribed" | "code-used" | "not-a-code" | "is-a-code" }`.
 */
export const TRIAGE_CORRECTION: TypeDef = {
	name: "TriageCorrection",
	properties: {
		trainCategory: { type: "boolean", immutable: true, default: false },
		emailId: { type: "Id", required: true, immutable: true },
		category: { type: "string", immutable: true },
		importance: { type: "string", immutable: true },
		scope: { type: "string", immutable: true, default: "email" },
		kind: { type: "string", immutable: true },
		createdAt: { type: "UTCDate", serverSet: true },
	},
	beforeCreate: (ctx: MailContext, obj: Args): SetError | null => {
		const emailId = obj.emailId as string;
		if (!ctx.store.one("SELECT 1 AS x FROM email WHERE id = ?", emailId))
			return { type: "invalidProperties", properties: ["emailId"] };
		if (obj.trainCategory === true) {
			if (!triageScopes(ctx.store).includes("train"))
				return { type: "forbidden", description: "Requires the train grant" };
			if (!obj.category || obj.kind !== null)
				return { type: "invalidProperties", properties: ["category", "kind"] };
		}
		const scope = obj.scope;
		if (scope !== "email" && scope !== "sender")
			return { type: "invalidProperties", properties: ["scope"] };
		if (obj.category !== null && !isAllowedCategory(ctx.store, obj.category))
			return { type: "invalidProperties", properties: ["category"] };
		if (obj.importance !== null && !VALID_IMPORTANCE.has(String(obj.importance)))
			return { type: "invalidProperties", properties: ["importance"] };
		if (obj.kind !== null && !VALID_CORRECTION_KINDS.has(String(obj.kind)))
			return { type: "invalidProperties", properties: ["kind"] };
		if (obj.category === null && obj.importance === null && obj.kind === null)
			return {
				type: "invalidProperties",
				properties: ["category", "importance", "kind"],
				description: "must provide category, importance, or kind",
			};
		if (scope === "sender" && obj.category !== null && !emailSender(ctx.store, emailId))
			return {
				type: "invalidProperties",
				properties: ["scope"],
				description: "email has no sender address",
			};
		obj.createdAt = utcDate(Date.now());
		return null;
	},
	afterCreate: (ctx: MailContext, obj: Args): void => {
		const { store } = ctx;
		const emailId = obj.emailId as string;
		const category = obj.category as Category | null;
		const importance = obj.importance as Importance | null;
		const scope = obj.scope as "email" | "sender";
		const kind = obj.kind as "unsubscribed" | "code-used" | "not-a-code" | "is-a-code" | null;
		const now = Date.now();

		// Login feedback actions: handled without overwriting ordinary category/routing history.
		if (kind === "code-used") {
			if (!isAgentActor(store.actor)) {
				store.run(
					"INSERT INTO triage_signal (email_id, kind, at, actor, value) VALUES (?, 'code_used', ?, ?, NULL)",
					emailId,
					now,
					store.actor,
				);
			}
			expireLoginEmail(store, emailId, true, "used");
			return;
		}
		if (kind === "is-a-code") {
			if (!isAgentActor(store.actor)) {
				store.run(
					"INSERT INTO triage_signal (email_id, kind, at, actor, value) VALUES (?, 'is_a_code', ?, ?, NULL)",
					emailId,
					now,
					store.actor,
				);
			}
			return;
		}
		if (kind === "not-a-code") {
			const row = store.one<{
				parsed: string;
				facts: string;
				cards: string;
				category: string;
				importance: Importance;
				rcpt_to: string | null;
			}>(
				`SELECT e.parsed,t.facts,t.cards,t.category,t.importance,r.rcpt_to FROM email e
				JOIN triage t ON t.email_id=e.id LEFT JOIN receipt r ON r.id=e.receipt_id WHERE e.id=?`,
				emailId,
			);
			if (!row) return;
			const parsed = JSON.parse(row.parsed) as ParsedEmail;
			const facts = JSON.parse(row.facts) as KeyFact[];
			const kept = facts.filter((f) => f.kind !== "code" && f.kind !== "loginLink");
			if (kept.length === facts.length) return;
			const cards = (JSON.parse(row.cards) as MessageCard[]).filter(
				(c) => c.kind !== "authentication",
			);
			if (!isAgentActor(store.actor)) {
				store.run(
					"INSERT INTO triage_signal (email_id, kind, at, actor, value) VALUES (?, 'not_a_code', ?, ?, ?)",
					emailId,
					now,
					store.actor,
					loginTemplate(parsed),
				);
			}
			// Re-run local placement from the retained preview only. Keep unrelated facts,
			// existing non-login placement and manual priority. No routing or replay of delivery.
			store.run(
				"UPDATE triage SET auth_dismissed=1, sensitive=1, facts=?, cards=? WHERE email_id=?",
				JSON.stringify(kept),
				JSON.stringify(cards),
				emailId,
			);
			const fallback =
				row.category === "code"
					? runTriage(
							store,
							{ ...parsed, searchText: parsed.preview },
							ctx.allowedSenders ?? [],
							[],
							row.rcpt_to ? [row.rcpt_to] : [],
							ctx.domain,
							emailId,
						)
					: row;
			const nextCat = category ?? fallback.category;
			const pin = store.one<{ corrected: string }>(
				"SELECT corrected FROM triage_correction WHERE email_id=? AND corrected IN ('important','not-important') ORDER BY id DESC LIMIT 1",
				emailId,
			);
			const nextImp = pin
				? pin.corrected === "important"
					? "high"
					: "normal"
				: (importance ?? fallback.importance);
			if (row.category === "code" || category || importance) {
				store.run(
					"UPDATE triage SET importance=?, category=?, reason='corrected', model_version=NULL, model_prob=NULL, rollup_id=NULL, ai_model=NULL, ai_confidence=NULL WHERE email_id=?",
					nextImp,
					nextCat,
					emailId,
				);
				if (nextImp === "high")
					store.run(
						"INSERT OR IGNORE INTO email_keyword (email_id,keyword) VALUES (?,?)",
						emailId,
						IMPORTANT,
					);
				else
					store.run("DELETE FROM email_keyword WHERE email_id=? AND keyword=?", emailId, IMPORTANT);
			}
			store.change("Email", emailId, "u");
			return;
		}

		const existing = store.one<{
			importance: Importance;
			reason: string;
			category: Category;
			rollup_key: string | null;
			facts: string;
			reply_ask: string | null;
			rules_version: number;
		}>("SELECT * FROM triage WHERE email_id = ?", emailId);

		const corrected =
			kind === "unsubscribed"
				? "unsubscribed"
				: importance === "high"
					? "important"
					: importance !== null
						? "not-important"
						: "category";
		store.run(
			`INSERT INTO triage_correction (email_id, importance, corrected, category, rules_version, at, actor, train_category)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			emailId,
			existing?.importance ?? null,
			corrected,
			category,
			existing?.rules_version ?? RULES_VERSION,
			now,
			store.actor,
			Number(obj.trainCategory === true),
		);

		const nextCategory: Category =
			category ?? (kind === "unsubscribed" ? "marketing" : (existing?.category ?? "other"));
		const demoteForCategory =
			importance === null &&
			category !== null &&
			existing?.importance === "high" &&
			defaultImportance(nextCategory, store) !== "high";
		const nextImportance: Importance =
			importance ??
			(demoteForCategory
				? defaultImportance(nextCategory, store)
				: (existing?.importance ??
					(kind === "unsubscribed" ? "low" : defaultImportance(nextCategory, store))));
		const nextReason = "corrected";

		if (existing) {
			store.run(
				"UPDATE triage SET importance = ?, category = ?, reason = ?, model_version = NULL, model_prob = NULL, rollup_id = NULL, splits_version = NULL, ai_model = NULL, ai_confidence = NULL WHERE email_id = ?",
				nextImportance,
				nextCategory,
				nextReason,
				emailId,
			);
		} else {
			store.run(
				`INSERT INTO triage (email_id, importance, reason, category, rollup_key, facts, reply_ask, rules_version, model_version, model_prob)
				 VALUES (?, ?, ?, ?, NULL, '[]', NULL, ?, NULL, NULL)`,
				emailId,
				nextImportance,
				nextReason,
				nextCategory,
				RULES_VERSION,
			);
		}

		if (nextImportance === "high") {
			if (importance === "high") {
				store.run(
					"INSERT OR IGNORE INTO email_keyword (email_id, keyword) VALUES (?, ?)",
					emailId,
					IMPORTANT,
				);
			}
		} else if (importance !== null || demoteForCategory || kind === "unsubscribed") {
			// Clear $important on this email AND any sibling inbox messages in the same thread so moving
			// a multi-message thread out of Important to a category split actually leaves Important.
			const threadRow = store.one<{ thread_id: string }>(
				"SELECT thread_id FROM email WHERE id = ?",
				emailId,
			);
			const siblings = threadRow
				? store
						.all<{ email_id: string }>(
							`SELECT k.email_id FROM email_keyword k
							 JOIN email e ON e.id = k.email_id
							 WHERE e.thread_id = ? AND k.keyword = ?`,
							threadRow.thread_id,
							IMPORTANT,
						)
						.map((r) => r.email_id)
				: [emailId];
			for (const id of new Set([emailId, ...siblings])) {
				store.run("DELETE FROM email_keyword WHERE email_id = ? AND keyword = ?", id, IMPORTANT);
				if (id !== emailId) {
					store.run(
						"UPDATE triage SET importance = ? WHERE email_id = ? AND importance = 'high'",
						nextImportance,
						id,
					);
					store.change("Email", id, "u");
				}
			}
		}
		store.change("Email", emailId, "u");

		if (
			ctx.contextualAIEnabled &&
			category !== null &&
			!isAgentActor(store.actor) &&
			inboxCandidate(store, emailId)
		)
			enableImportedContext(store, emailId);
		if (
			ctx.contextualAIEnabled &&
			groupsForCategory(activeSplits(store), nextCategory).length &&
			queueInboxTriage(store, emailId, true)
		)
			ctx.scheduled?.();

		if (!isAgentActor(store.actor) && (category !== null || kind === "unsubscribed")) {
			store.enqueueJob("triage-embed", now, { emailId, apply: false, backfillDomain: true });
			ctx.scheduled?.();
		}

		if (
			category === "newsletter" &&
			existing?.category !== "code" &&
			(!isAgentActor(store.actor) ||
				(existing?.category !== "transactional" && !emailCategoryCorrection(store, emailId))) &&
			existing?.importance !== "high"
		) {
			let existingFacts: KeyFact[] = [];
			if (existing?.facts) {
				try {
					const parsedFacts = JSON.parse(existing.facts) as KeyFact[];
					if (Array.isArray(parsedFacts)) existingFacts = parsedFacts;
				} catch {
					// Ignore corrupt facts JSON.
				}
			}
			applyPostTriageNewsletterRouting(
				store,
				emailId,
				{ category: nextCategory, importance: nextImportance, facts: existingFacts },
				ctx.allowedSenders ?? [],
				{ scheduled: ctx.scheduled },
			);
		}

		const sender = emailSender(store, emailId);
		if (sender && !isAgentActor(store.actor)) {
			const row = readSenderRow(store, sender);
			let dirty = false;
			if (importance === "high") {
				row.last_important_at = Math.max(row.last_important_at ?? 0, now);
				dirty = true;
			}
			if (category !== null) {
				const counts = JSON.parse(row.corrected_to) as Record<string, number>;
				counts[category] = (counts[category] ?? 0) + 1;
				row.corrected_to = JSON.stringify(counts);
				dirty = true;
			}
			if (dirty) writeSenderRow(store, row);
		}

		if (scope === "sender" && sender) {
			if (category !== null) setSenderCategory(store, sender, category);
			// Accepting a suggestion resolves matching pending suggestions without marking dismissed.
			for (const s of findObjects(store, "TriageSuggestion", "sender", sender)) {
				if (category === null || s.category === category || s.category === null)
					deleteObject(store, "TriageSuggestion", s.id as string);
			}
		}
	},
	beforeUpdate: () => ({ type: "forbidden", description: "TriageCorrection is create-only" }),
	beforeDestroy: () => ({ type: "forbidden", description: "TriageCorrection is create-only" }),
};

/**
 * TriageSuggestion (capability `https://alexmiller.net/jmap/triage`), server-created,
 * readable and destroyable by clients. Destroying dismisses the suggestion for 90 days.
 */
export const TRIAGE_SUGGESTION: TypeDef = {
	name: "TriageSuggestion",
	properties: {
		sender: { type: "string", serverSet: true },
		category: { type: "string", serverSet: true },
		importance: { type: "string", serverSet: true },
		evidence: { type: "string", serverSet: true },
		createdAt: { type: "UTCDate", serverSet: true },
	},
	beforeCreate: () => ({ type: "forbidden", description: "TriageSuggestion is server-created" }),
	beforeUpdate: () => ({ type: "forbidden", description: "TriageSuggestion cannot be updated" }),
	afterDestroy: (ctx: MailContext, obj: Args): void => {
		const sender = typeof obj.sender === "string" ? obj.sender.trim().toLowerCase() : "";
		if (!sender) return;
		const row = readSenderRow(ctx.store, sender);
		const dismissed = JSON.parse(row.dismissed) as Record<string, number>;
		dismissed[
			suggestionKey(
				(obj.category as string | null) ?? null,
				(obj.importance as string | null) ?? null,
			)
		] = Date.now();
		row.dismissed = JSON.stringify(dismissed);
		writeSenderRow(ctx.store, row);
	},
};
