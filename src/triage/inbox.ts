// SPDX-License-Identifier: AGPL-3.0-only
// Entry points other than live delivery. Keep the work durable, quiet and scoped to Inbox.
import type { Store } from "../account/store";
import type { MailContext } from "../jmap/mail";
import {
	activeSplits,
	classifiableSplits,
	groupsForCategory,
	SERVER_SPLITS_KEY,
	type SplitDef,
	splitCategory,
	splitsVersion,
} from "./splits";

// These predicates use the same aliases in import, re-sort, preview and refresh queries.
export const ACTIVE_INBOX = `NOT EXISTS (SELECT 1 FROM email_keyword k WHERE k.email_id=em.email_id AND k.keyword IN ('$junk','$draft'))
	AND NOT EXISTS (SELECT 1 FROM email_mailbox x JOIN mailbox b ON b.id=x.mailbox_id
		WHERE x.email_id=em.email_id AND b.role IN ('junk','drafts','trash','archive','sent','snoozed'))`;
export const ALLOWS_CONTEXT = "COALESCE(e.contextual_import, e.imported_by IS NULL) = 1";

export function inboxCandidate(store: Store, emailId: string): boolean {
	return !!store.one(
		`SELECT 1 FROM email_mailbox em JOIN mailbox m ON m.id=em.mailbox_id
		WHERE em.email_id=? AND m.role='inbox' AND ${ACTIVE_INBOX}`,
		emailId,
	);
}

// Only an explicit Inbox move, correction or contextual re-sort opts a local-only import in.
// Called in the transaction that publishes the Email change.
export function enableImportedContext(store: Store, emailId: string): boolean {
	if (!store.one(`SELECT 1 FROM email e WHERE e.id=? AND NOT (${ALLOWS_CONTEXT})`, emailId))
		return false;
	store.run("UPDATE email SET contextual_import=1 WHERE id=?", emailId);
	return true;
}

/** Bound a manual re-sort to the mail present when requested, even for backdated imports. */
export function inboxCutoff(store: Store): number {
	return store.one<{ n: number }>("SELECT COALESCE(MAX(rowid),0) AS n FROM email")?.n ?? 0;
}

/** The caller re-arms the alarm after commit. Moves may need the first rules pass. */
export function queueInboxTriage(store: Store, emailId: string, rollupOnly = false): boolean {
	if (!inboxCandidate(store, emailId)) return false;
	store.enqueueJob("triage-classify", Date.now(), {
		emailId,
		retriage: true,
		inboxOnly: true,
		ifStale: true,
		rollupOnly,
	});
	return true;
}

function definitions(splits: readonly SplitDef[]) {
	return new Map(
		classifiableSplits(splits).map((s) => {
			const category = splitCategory(s);
			return [
				category,
				JSON.stringify(
					groupsForCategory(splits, category).map((r) => [r.id, r.name, r.description]),
				),
			];
		}),
	);
}

/** Changing only a title, the order of tabs or a deterministic client rule needs no AI work. */
export function refreshChangedRollups(ctx: MailContext, key: unknown, before: unknown) {
	// The agent's splits grant is independent from its re-triage grant.
	if (
		!ctx.contextualAIEnabled ||
		key !== SERVER_SPLITS_KEY ||
		ctx.store.actor?.startsWith("agent:")
	)
		return;
	const next = activeSplits(ctx.store);
	const previous = definitions(Array.isArray(before) ? before : []);
	const categories = [...definitions(next)]
		.filter(([cat, defs]) => defs !== (previous.get(cat) ?? "[]"))
		.map(([cat]) => cat);
	if (!categories.length) return;
	ctx.store.enqueueJob("triage-rollups", Date.now() + 5000, { categories, after: "" });
	ctx.scheduled?.();
}

/** Walk only Inbox, a page at a time. The worker always reads the latest definitions. */
export function refreshRollupPage(store: Store, categories: string[], after: string) {
	const page = 64;
	const rows = store.all<{ id: string; category: string; version: string | null }>(
		`SELECT em.email_id AS id,t.category,t.splits_version AS version
        FROM email_mailbox em JOIN triage t ON t.email_id=em.email_id JOIN email e ON e.id=em.email_id
        WHERE em.mailbox_id=(SELECT id FROM mailbox WHERE role='inbox') AND em.email_id>? AND ${ALLOWS_CONTEXT} AND ${ACTIVE_INBOX}
        ORDER BY em.email_id LIMIT ?`,
		after,
		page,
	);
	const version = splitsVersion(activeSplits(store));
	for (const row of rows) {
		if (categories.includes(row.category) && row.version !== version)
			queueInboxTriage(store, row.id, true);
	}
	const last = rows.at(-1);
	if (rows.length === page && last)
		store.enqueueJob("triage-rollups", Date.now() + 1000, {
			categories,
			after: last.id,
		});
}
