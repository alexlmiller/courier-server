// SPDX-License-Identifier: AGPL-3.0-only
import type { Store } from "../account/store";

type Snapshot = {
	keywords?: string[];
	draftReplaces?: string;
	mailboxes?: string[];
	state?: string;
	email_id?: string;
} | null;
type Row = {
	seq: number;
	actor: string;
	requestedBy: string | null;
	at: number;
	kind: string;
	item: string;
	op: string;
	detail: string;
};
export type Activity = Omit<Row, "detail"> & {
	detail: Snapshot;
	previous?: Snapshot;
	title?: string | null;
	added?: string[];
	removed?: string[];
};
export const PAGE_SIZE = 50;

// Only explicit revision links between drafts in this account can combine activity.
function inDrafts(store: Store, id: string): boolean {
	return !!store.one(
		`SELECT 1 FROM email_keyword k
		 JOIN email_mailbox m ON m.email_id=k.email_id JOIN mailbox b ON b.id=m.mailbox_id
		 WHERE k.email_id=? AND k.keyword='$draft' AND b.role='drafts'`,
		id,
	);
}

export function isDraftEdit(
	store: Store,
	id: string,
	op: "c" | "d",
	other: unknown,
): other is string {
	if (
		!store.policy.shared ||
		!store.actor?.startsWith("member:") ||
		typeof other !== "string" ||
		other === id ||
		!inDrafts(store, id)
	)
		return false;
	if (op === "c") return inDrafts(store, other);

	// Cleanup can be retried after the replacement was edited again. Match its original
	// creation, even across activity pages. A later change to the old draft breaks the link.
	return !!store.one(
		`SELECT 1 FROM household_activity a
		 WHERE a.kind='Email' AND a.item=? AND a.op='c' AND a.actor=?
		 AND json_extract(a.detail,'$.draftReplaces')=?
		 AND NOT EXISTS (SELECT 1 FROM household_activity b
		                 WHERE b.kind='Email' AND b.item=? AND b.seq>a.seq)`,
		other,
		store.actor,
		id,
		id,
	);
}

// A send can finish long after the client's cursor has passed the creation row.
const requestedBy = `CASE WHEN a.kind='EmailSubmission' THEN
	(SELECT b.actor FROM household_activity b
	 WHERE b.kind=a.kind AND b.item=a.item AND b.op='c' AND b.seq<=a.seq
	 ORDER BY b.seq LIMIT 1) END requestedBy`;

export function readActivity(store: Store, after: number, before?: number): Activity[] {
	if (
		!Number.isSafeInteger(after) ||
		after < 0 ||
		(before !== undefined && (!Number.isSafeInteger(before) || before < 1))
	)
		throw new Error("Invalid activity cursor");
	if (before === undefined) {
		return store
			.all<Row>(
				`SELECT a.*, ${requestedBy} FROM household_activity a WHERE a.seq>? ORDER BY a.seq LIMIT 200`,
				after,
			)
			.map((row) => ({ ...row, detail: JSON.parse(row.detail) }));
	}

	// Compare against the previous snapshot of this item, including at a page boundary.
	// Resolve names from live objects so the log need not retain subjects or folder names.
	const rows = store.all<Row & { prior: string | null; title: string | null }>(
		`
		SELECT a.*,
			(SELECT b.detail FROM household_activity b
			 WHERE b.kind=a.kind AND b.item=a.item AND b.seq<a.seq ORDER BY b.seq DESC LIMIT 1) prior,
			CASE WHEN a.kind='Mailbox' THEN (SELECT name FROM mailbox WHERE id=a.item)
			 ELSE (SELECT substr(subject,1,240) FROM email WHERE id=CASE WHEN a.kind='Email'
			  THEN a.item ELSE json_extract(a.detail,'$.email_id') END) END title,
			${requestedBy}
		FROM household_activity a WHERE a.seq>? AND a.seq<? ORDER BY a.seq DESC LIMIT ?`,
		after,
		before,
		PAGE_SIZE,
	);
	const folders = new Map(
		store
			.all<{ id: string; name: string }>("SELECT id,name FROM mailbox")
			.map((m) => [m.id, m.name]),
	);
	const changes = (next: string[] = [], prev: string[] = []) =>
		next.filter((id) => !prev.includes(id)).map((id) => folders.get(id) ?? id);
	return rows.map(({ prior, ...row }) => {
		const detail: Snapshot = JSON.parse(row.detail);
		const previous: Snapshot = prior ? JSON.parse(prior) : null;
		return {
			...row,
			detail,
			previous,
			added: changes(detail?.mailboxes, previous?.mailboxes),
			removed: changes(previous?.mailboxes, detail?.mailboxes),
		};
	});
}
