// SPDX-License-Identifier: AGPL-3.0-only
import { mailboxes, type PageOptions } from "./mail.js";
import type { WebClient } from "./transport.js";
import type { Mailbox } from "./types.js";

export type Split = { id: string; name: string; hasUnread: boolean; accountId?: string };

// A removed split (including one removed while signed out) returns to the
// default. Shared inboxes are always queried by mailbox in their own account.
export function inboxView(
	client: WebClient,
	tabs: Split[],
	boxes: Mailbox[],
	requested?: string,
): PageOptions | undefined {
	if (client.accountId === client.primary) {
		const personal = tabs.filter((tab) => !tab.accountId);
		const home =
			personal.find((tab) => tab.id === requested) ??
			personal.find((tab) => tab.id === "important") ??
			personal[0];
		if (home) return { split: home.id };
	}
	const inbox = boxes.find((box) => box.role === "inbox");
	if (inbox) return { mailboxId: inbox.id };
}

// The personal tabs stay put. Each shared inbox is one tab whose views and actions
// use its own account, identities, mailbox IDs and member-specific unread counts.
export async function loadTabs(next: WebClient) {
	const personal = next.select(next.primary);
	const active = mailboxes(next);
	const folders = (id: string) => (id === next.accountId ? active : mailboxes(next.select(id)));
	const unreadInbox = (boxes: Mailbox[]) => !!boxes.find((b) => b.role === "inbox")?.unreadThreads;
	const [boxes, personalTabs, shared] = await Promise.all([
		active,
		personal.inboxSplits
			? personal.call<{ list: Split[] }>("InboxSplit/get", { ids: null })
			: { list: [] },
		Promise.all(
			next.shares.map(async (accountId) => {
				const address = next.select(accountId).name;
				const local = address.split("@")[0] || address;
				const name = local.charAt(0).toUpperCase() + local.slice(1);
				// A transient error in one shared inbox must not block personal mail.
				const hasUnread = await folders(accountId).then(unreadInbox, () => false);
				return { id: `@${accountId}`, accountId, name, hasUnread };
			}),
		),
	]);
	const tabs: Split[] = [...personalTabs.list, ...shared];
	// Without split support, keep a way back to the personal mailbox from a share.
	if (!personalTabs.list.length) {
		tabs.unshift({
			id: `@${next.primary}`,
			accountId: next.primary,
			name: personal.name,
			hasUnread: unreadInbox(await folders(next.primary)),
		});
	}
	for (const tab of shared) {
		if (tabs.some((t) => t.id !== tab.id && t.name.toLowerCase() === tab.name.toLowerCase()))
			tab.name = next.select(tab.accountId).name;
	}
	return { mailboxes: boxes, tabs };
}
