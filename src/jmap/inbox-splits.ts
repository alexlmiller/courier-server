// SPDX-License-Identifier: AGPL-3.0-only
// Server-assigned Inbox categories. The native clients' local rules are not evaluated here.
import type { Store } from "../account/store";
import { activeSplits, splitCategory } from "../triage/splits";
import type { MailContext } from "./mail";
import { type Args, getIds, MethodError } from "./protocol";

interface InboxSplit {
	id: string;
	name: string;
	categories: string[];
}

function inboxSplits(store: Store): InboxSplit[] {
	const splits: InboxSplit[] = [];
	for (const s of activeSplits(store)) {
		if (s.enabled === false || s.mac !== "tab" || s.id === "other") continue;
		if (s.id === "important") {
			splits.push({ id: s.id, name: s.name, categories: [] });
		} else if (s.kind === "category") {
			// Corrections can use either the split id or its canonical category.
			const category = splitCategory(s);
			const categories = [s.id, category];
			if (category === "dev") categories.push("alert");
			if (category === "marketing") categories.push("bulk");
			splits.push({ id: s.id, name: s.name, categories });
		}
	}
	splits.push({ id: "other", name: "Other", categories: [] });
	return splits;
}

// Match the reader's unread dot. Membership comes from Inbox mail, but an unseen
// non-draft anywhere in the same thread makes the conversation unread. Check once
// per Inbox thread before collecting categories and importance for unread threads.
// Only distinct combinations of categories go back to the Worker.
function unreadSplits(store: Store, tabs: InboxSplit[]): Set<string> {
	const groups = store.all<{ important: number; categories: string }>(
		`SELECT DISTINCT MAX(k.email_id IS NOT NULL) AS important,
				json_group_array(DISTINCT tr.category) FILTER (WHERE tr.category IS NOT NULL) AS categories
			FROM (
			SELECT e.thread_id FROM email_mailbox m JOIN email e ON e.id=m.email_id
			WHERE m.mailbox_id = (SELECT id FROM mailbox WHERE role = 'inbox')
			GROUP BY e.thread_id
			HAVING EXISTS (SELECT 1 FROM email u WHERE u.thread_id = e.thread_id
				AND NOT EXISTS (SELECT 1 FROM email_keyword uk
					WHERE uk.email_id = u.id AND uk.keyword IN ('$seen', '$draft')))
		) AS unread CROSS JOIN email e ON e.thread_id=unread.thread_id
			CROSS JOIN email_mailbox m ON m.email_id=e.id AND m.mailbox_id=(SELECT id FROM mailbox WHERE role='inbox')
			LEFT JOIN email_keyword k ON k.email_id = e.id AND k.keyword = '$important'
			LEFT JOIN triage tr ON tr.email_id = e.id
			GROUP BY e.thread_id`,
	);
	const unread = new Set<string>();
	const important = tabs.some((s) => s.id === "important");
	for (const group of groups) {
		if (important && group.important) {
			unread.add("important");
			continue;
		}
		const categories = new Set<string>(JSON.parse(group.categories));
		const matches = tabs.filter((s) => s.categories.some((c) => categories.has(c)));
		if (!matches.length) unread.add("other");
		for (const split of matches) unread.add(split.id);
	}
	return unread;
}

function splitState(store: Store) {
	return `${store.state("Email")}:${store.maxSeq("Setting")}`;
}

export function inboxSplitGet({ store }: MailContext, args: Args): Args {
	const tabs = inboxSplits(store);
	const splits = new Map(tabs.map(({ id, name }) => [id, { id, name }]));
	const wanted = getIds(args, () => [...splits.keys()]);
	const unread =
		!Array.isArray(args.properties) || args.properties.includes("hasUnread")
			? unreadSplits(store, tabs)
			: undefined;
	const list = [];
	const notFound = [];
	for (const id of wanted) {
		const split = splits.get(id);
		if (split) list.push({ ...split, hasUnread: unread?.has(id) });
		else notFound.push(id);
	}
	return { accountId: store.accountId, state: splitState(store), list, notFound };
}

/** Lazily read the definitions once, including for nested conditions and collapseThreads. */
export class InboxSplitFilter {
	private splits?: InboxSplit[];

	constructor(private readonly ctx: MailContext) {}

	queryState(): string {
		const { store } = this.ctx;
		return this.splits ? splitState(store) : store.state("Email");
	}

	sql(a: string, id: string, params: (string | number)[]): string {
		if (!this.ctx.triageUsing || this.ctx.store.policy.shared)
			throw new MethodError("unsupportedFilter", "inSplit");
		this.splits ??= inboxSplits(this.ctx.store);
		const splits = this.splits;
		const split = splits.find((s) => s.id === id);
		if (!split) throw new MethodError("invalidArguments", "unknown inSplit");

		// Start from Inbox membership even for a rare split. Look only at Inbox messages in
		// the thread, and match all of them so collapse uses the newest, even if untriaged.
		const inbox = "(SELECT id FROM mailbox WHERE role = 'inbox')";
		const member = `${a}.id IN (SELECT email_id FROM email_mailbox WHERE mailbox_id = ${inbox})`;
		const thread = `FROM email t JOIN email_mailbox m ON m.email_id = t.id AND m.mailbox_id = ${inbox}`;
		const important = `EXISTS (SELECT 1 ${thread} JOIN email_keyword k ON k.email_id = t.id
			WHERE t.thread_id = ${a}.thread_id AND k.keyword = '$important')`;
		if (id === "important") return `${member} AND ${important}`;

		const other = id === "other";
		const categories = other ? splits.flatMap((s) => s.categories) : split.categories;
		params.push(JSON.stringify([...new Set(categories)]));
		const match = `EXISTS (SELECT 1 ${thread} JOIN triage tr ON tr.email_id = t.id
			WHERE t.thread_id = ${a}.thread_id AND tr.category IN (SELECT value FROM json_each(?)))`;
		const excludeImportant = splits.some((s) => s.id === "important")
			? ` AND NOT ${important}`
			: "";
		return `${member}${excludeImportant} AND ${other ? "NOT " : ""}${match}`;
	}
}
