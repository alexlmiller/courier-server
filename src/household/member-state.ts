// SPDX-License-Identifier: AGPL-3.0-only
// Inbox and Archive are a per-member view of shared mail. Leave the actual delivery
// in Inbox so a dismissal can't archive it for a sibling or alter sender training.
import type { Store } from "../account/store";
import type { Args } from "../jmap/protocol";

export function viewingMember(store: Store): string | undefined {
	if (!store.policy.shared) return;
	const actor = store.actor;
	if (actor?.startsWith("member:")) return actor.slice(7);
	// Agents have independent cursors. Their identifiers can't collide with directory member IDs.
	if (actor?.startsWith("agent:")) return actor;
}

function folders(store: Store) {
	return Object.fromEntries(
		store
			.all<{ role: string; id: string }>(
				"SELECT role,id FROM mailbox WHERE role IN ('inbox','archive','trash','junk')",
			)
			.map((r) => [r.role, r.id]),
	);
}

export function seenByAnyone(store: Store, emailId: string): boolean {
	return !!store.one(
		"SELECT 1 FROM shared_email_state WHERE email_id=? AND opened=1 LIMIT 1",
		emailId,
	);
}

export function resurfaceThread(store: Store, threadId: string, member: string): void {
	const { inbox, archive } = folders(store);
	if (!inbox || !archive) return;
	const latest = store.one<{ id: string; dismissed: number }>(
		`SELECT e.id,s.dismissed FROM email e
		JOIN email_mailbox m ON m.email_id=e.id AND m.mailbox_id=?
		LEFT JOIN shared_email_state s ON s.email_id=e.id AND s.member=?
		WHERE e.thread_id=? ORDER BY e.received_at DESC,e.id DESC LIMIT 1`,
		inbox,
		member,
		threadId,
	);
	if (!latest?.dismissed) return;
	store.run(
		"UPDATE shared_email_state SET dismissed=0 WHERE email_id=? AND member=?",
		latest.id,
		member,
	);
	store.personalChange("Email", latest.id);
	store.personalChange("Mailbox", inbox);
	store.personalChange("Mailbox", archive);
}

// Apply to /get and the current image used by /set patches. Keep canonical keywords
// as initial values (in particular, the server files accepted messages in Sent as read).
export function projectMember(store: Store, id: string, out: Args) {
	const member = viewingMember(store);
	if (!member || !(out.keywords || out.mailboxIds)) return;
	const row = store.one<{ seen: number; flagged: number; dismissed: number }>(
		"SELECT seen,flagged,dismissed FROM shared_email_state WHERE email_id=? AND member=?",
		id,
		member,
	);
	if (!row) return;
	const keywords = out.keywords as Args | undefined;
	if (keywords) {
		if (row.seen) keywords.$seen = true;
		else delete keywords.$seen;
		if (row.flagged) keywords.$flagged = true;
		else delete keywords.$flagged;
	}
	const boxes = out.mailboxIds as Args | undefined;
	if (row.dismissed && boxes) {
		const { inbox, archive } = folders(store);
		if (inbox && archive && boxes[inbox]) {
			delete boxes[inbox];
			boxes[archive] = true;
		}
	}
}

// Use these same predicates for /query (including collapsed threads) and folder counts.
// Only SQL aliases supplied by the query builder are interpolated. Values remain bound.
export function visibleMailbox(member: string | undefined, params: (string | number)[]): string {
	if (!member) return "m.mailbox_id";
	params.push(member);
	return `CASE WHEN m.mailbox_id=(SELECT id FROM mailbox WHERE role='inbox')
		AND EXISTS (SELECT 1 FROM shared_email_state s WHERE s.email_id=m.email_id AND s.member=? AND s.dismissed=1)
		THEN (SELECT id FROM mailbox WHERE role='archive') ELSE m.mailbox_id END`;
}

export function hasKeyword(
	member: string | undefined,
	params: (string | number)[],
	alias: string,
	key: string,
): string {
	const column = key === "$seen" ? "seen" : key === "$flagged" ? "flagged" : null;
	const fallback = `EXISTS (SELECT 1 FROM email_keyword k WHERE k.email_id=${alias}.id AND k.keyword=?)`;
	if (!member || !column) {
		params.push(key);
		return fallback;
	}
	params.push(member, key);
	return `COALESCE((SELECT s.${column} FROM shared_email_state s WHERE s.email_id=${alias}.id AND s.member=?), ${fallback})`;
}

export function memberCounts(store: Store, member: string, box: string, role: unknown) {
	const params: (string | number)[] = [];
	const seen = hasKeyword(member, params, "e", "$seen");
	// Start at the folder index. Only Archive also needs to inspect physical Inbox rows.
	const candidates =
		role === "archive"
			? "m.mailbox_id IN (?, (SELECT id FROM mailbox WHERE role='inbox'))"
			: "m.mailbox_id=?";
	params.push(box);
	const projection =
		role === "archive" || role === "inbox" ? `AND ${visibleMailbox(member, params)}=?` : "";
	if (projection) params.push(box);
	return store.one<{ te: number; ue: number; tt: number; ut: number }>(
		`SELECT COUNT(*) te, COUNT(*) FILTER (WHERE unread) ue,
			COUNT(DISTINCT thread_id) tt, COUNT(DISTINCT thread_id) FILTER (WHERE unread) ut
		FROM (SELECT DISTINCT e.id,e.thread_id,NOT ${seen} unread
			FROM email_mailbox m JOIN email e ON e.id=m.email_id
			WHERE ${candidates} ${projection})`,
		...params,
	);
}

const personal = (k: string) => k === "$seen" || k === "$flagged";

function same(keys: string[], map: Args): boolean {
	return keys.length === Object.keys(map).length && keys.every((k) => Object.hasOwn(map, k));
}

type Metadata = { keywords: Args; mailboxIds: Args };

/** Return only the changes to apply to the canonical mail. Reject a mixed personal/shared
 * patch from a reader before writing any of it. Inside the Email/set transaction. */
export function splitMemberUpdate(
	store: Store,
	member: string,
	id: string,
	original: Metadata,
	current: Metadata,
	boxes: string[],
	flags: string[],
) {
	const { inbox, archive, trash, junk } = folders(store);
	const wasInbox = !!inbox && !!original.mailboxIds[inbox];
	const wasDismissed = wasInbox && !current.mailboxIds[inbox];
	const dismissed = !!(
		wasInbox &&
		archive &&
		!boxes.includes(inbox) &&
		boxes.includes(archive) &&
		!(trash && boxes.includes(trash)) &&
		!(junk && boxes.includes(junk))
	);
	let mailboxIds = boxes;
	if (dismissed) {
		mailboxIds = boxes.filter((m) => m !== archive || original.mailboxIds[m]);
		mailboxIds.push(inbox);
	}
	const keywords = flags
		.filter((k) => !personal(k))
		.concat(Object.keys(original.keywords).filter(personal));
	const global = !same(mailboxIds, original.mailboxIds) || !same(keywords, original.keywords);
	if (global && store.policy.personalOnly) return "forbidden";
	const seen = flags.includes("$seen"),
		flagged = flags.includes("$flagged");
	const readChanged = seen !== !!current.keywords.$seen;
	const moved = dismissed !== wasDismissed;
	if (readChanged || moved || flagged !== !!current.keywords.$flagged) {
		store.run(
			`INSERT INTO shared_email_state(email_id,member,seen,flagged,dismissed,opened) VALUES(?,?,?,?,?,?)
			ON CONFLICT(email_id,member) DO UPDATE SET seen=excluded.seen,flagged=excluded.flagged,
			dismissed=excluded.dismissed,opened=MAX(opened,excluded.opened)`,
			id,
			member,
			Number(seen),
			Number(flagged),
			Number(dismissed),
			Number(seen && readChanged && !member.startsWith("agent:")),
		);
		if (moved && dismissed && !member.startsWith("agent:")) {
			// A partial dismissal cannot clear an @mention if another incoming
			// message remains visible to this member in this thread.
			store.run(
				`DELETE FROM shared_mention WHERE member=? AND thread_id=(SELECT thread_id FROM email WHERE id=?)
				AND NOT EXISTS (SELECT 1 FROM email e JOIN email_mailbox m ON m.email_id=e.id AND m.mailbox_id=?
					WHERE e.thread_id=shared_mention.thread_id AND NOT EXISTS (SELECT 1 FROM shared_email_state s
						WHERE s.email_id=e.id AND s.member=? AND s.dismissed=1))`,
				member,
				id,
				inbox,
				member,
			);
		}
		if (!global) store.personalChange("Email", id);
		if (readChanged || moved)
			for (const box of new Set([...Object.keys(current.mailboxIds), ...boxes]))
				store.personalChange("Mailbox", box);
	}
	if (wasInbox && !mailboxIds.includes(inbox)) {
		store.run("UPDATE shared_email_state SET dismissed=0 WHERE email_id=? AND dismissed=1", id);
		if (archive) store.personalChange("Mailbox", archive);
	}
	return global ? { mailboxIds, keywords } : "personal";
}

/** Email/set create and Email/import seed flags only for the creator. */
export function initialKeywords(store: Store, id: string, keywords: string[]): string[] {
	const member = viewingMember(store);
	if (!member || !keywords.some(personal)) return keywords;
	const seen = keywords.includes("$seen");
	store.run(
		"INSERT INTO shared_email_state(email_id,member,seen,flagged) VALUES(?,?,?,?)",
		id,
		member,
		Number(seen),
		Number(keywords.includes("$flagged")),
	);
	return keywords.filter((k) => !personal(k));
}
