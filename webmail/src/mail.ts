// SPDX-License-Identifier: AGPL-3.0-only
// Online JMAP reads and actions. Rows are matching messages, one per thread. Only an
// explicitly opened message requests body values from the server.
import type { Client } from "./client.js";
import type { CollaborationThread, Email, Mailbox, Snippet } from "./types.js";

type Args = Record<string, unknown>;
type List<T> = { list: T[] };
type Query = { ids: string[]; total: number };
type Patch = Record<string, true | null>;

export interface Note {
	id: string;
	body: string;
	updated: string;
}

export type Filter = "all" | "important" | "other" | "unread" | "starred" | "attachments";

export interface PageOptions {
	split?: string;
	mailboxId?: string;
	search?: string;
	filter?: Filter;
	position?: number;
	limit?: number;
}

const filters: Record<Filter, Args> = {
	all: {},
	important: { someInThreadHaveKeyword: "$important" },
	other: { noneInThreadHaveKeyword: "$important" },
	unread: { notKeyword: "$seen" },
	starred: { hasKeyword: "$flagged" },
	attachments: { hasAttachment: true },
};

function term(field: string, value: string): Args | undefined {
	switch (field) {
		case "from":
		case "to":
		case "cc":
		case "bcc":
		case "subject":
		case "body":
			return { [field]: value };
		case "before":
		case "after": {
			if (!/^\d{4}-\d\d-\d\d$/.test(value)) return;
			const midnight = new Date(`${value}T00:00:00`);
			if (Number.isFinite(midnight.getTime())) return { [field]: midnight.toISOString() };
			return;
		}
		case "has":
			if (value.toLowerCase() === "attachment") return filters.attachments;
			return;
		case "is":
			switch (value.toLowerCase()) {
				case "unread":
					return filters.unread;
				case "read":
					return { hasKeyword: "$seen" };
				case "flagged":
				case "starred":
					return filters.starred;
				case "draft":
					return { hasKeyword: "$draft" };
				case "important":
					return { hasKeyword: "$important" };
			}
	}
}

// Keep unknown operators as ordinary text. Separate conditions preserve repeated
// fields and let a quoted value such as subject:"week one" stay in its field.
function searchFilter({ split, mailboxId, search = "", filter = "all" }: PageOptions) {
	const conditions: Args[] = [];
	if (split) conditions.push({ inSplit: split });
	if (mailboxId) conditions.push({ inMailbox: mailboxId });
	if (filter !== "all") conditions.push(filters[filter]);
	const text: string[] = [];
	for (const [raw, field, quoted, word] of search.matchAll(/(?:([a-z]+):)?(?:"([^"]*)"|(\S+))/gi)) {
		const value = quoted ?? word;
		const condition = field && value && term(field.toLowerCase(), value);
		if (condition) conditions.push(condition);
		else text.push(raw);
	}
	if (text.length) conditions.push({ text: text.join(" ") });
	return conditions.length ? { operator: "AND", conditions } : {};
}

// JMAP maxObjectsInGet and maxObjectsInSet for this server. Keep a short
// default page. A single matching thread can still span several batches.
const maxObjects = 500;

export async function mailboxes(client: Client, ids: string[] | null = null): Promise<Mailbox[]> {
	const { list } = await client.call<List<Mailbox>>("Mailbox/get", {
		ids,
		properties: ["id", "name", "parentId", "role", "totalEmails", "unreadThreads"],
	});
	return list;
}

function summaryProperties(client: Client) {
	return [
		"id",
		"threadId",
		"mailboxIds",
		"keywords",
		"from",
		"to",
		"subject",
		"preview",
		"receivedAt",
		"hasAttachment",
		...(client.has("triage") ? ["triage"] : []),
		...(client.has("facts") ? ["duplicateOf"] : []),
	];
}

function normalize(email: Email): Email {
	return {
		...email,
		subject: email.subject ?? "",
		preview: email.preview ?? "",
	};
}

async function summaries(client: Client, ids: string[]): Promise<Email[]> {
	if (!ids.length) return [];
	try {
		const { list } = await client.call<List<Email>>("Email/get", {
			ids,
			properties: summaryProperties(client),
		});
		return list.map(normalize);
	} catch (error) {
		if (
			ids.length < 2 ||
			!(error instanceof Error) ||
			!("type" in error) ||
			error.type !== "requestTooLarge"
		)
			throw error;
		// The parse budget can be reached well before the object limit.
		const mid = Math.floor(ids.length / 2);
		const first = await summaries(client, ids.slice(0, mid));
		return first.concat(await summaries(client, ids.slice(mid)));
	}
}

async function readThreads(client: Client, threadIds: string[], known: Email[]) {
	const result = new Map<string, Email[]>();
	if (!threadIds.length) return result;
	const { list } = await client.call<List<{ id: string; emailIds: string[] }>>("Thread/get", {
		ids: threadIds,
	});
	const byId = new Map(known.map((email) => [email.id, email]));
	const missing = list.flatMap((item) => item.emailIds.filter((id) => !byId.has(id)));
	for (let i = 0; i < missing.length; i += maxObjects) {
		const emails = await summaries(client, missing.slice(i, i + maxObjects));
		for (const email of emails) byId.set(email.id, email);
	}
	for (const item of list) {
		// Preserve Thread/get order and tolerate a message disappearing between calls.
		result.set(
			item.id,
			item.emailIds.flatMap((id) => byId.get(id) ?? []),
		);
	}
	return result;
}

export async function page(client: Client, options: PageOptions = {}) {
	const filter = searchFilter(options);
	const { ids, total } = await client.call<Query>("Email/query", {
		filter,
		sort: [{ property: "receivedAt", isAscending: false }],
		collapseThreads: true,
		position: options.position ?? 0,
		limit: Math.min(options.limit ?? 50, maxObjects),
		calculateTotal: true,
	});
	const emails = await summaries(client, ids);
	const [threads, snippetList] = await Promise.all([
		readThreads(
			client,
			emails.map((e) => e.threadId),
			emails,
		),
		options.search?.trim() && ids.length
			? client
					.call<List<Snippet>>("SearchSnippet/get", { filter, emailIds: ids })
					.then((r) => r.list)
					.catch(() => [] as Snippet[])
			: Promise.resolve([] as Snippet[]),
	]);
	const snippets = new Map(snippetList.map((s) => [s.emailId, s]));
	return { emails, total, threads, snippets };
}

export async function thread(client: Client, threadId: string): Promise<Email[]> {
	return (await readThreads(client, [threadId], [])).get(threadId) ?? [];
}

export async function message(client: Client, emailId: string): Promise<Email> {
	const { list } = await client.call<List<Email>>("Email/get", {
		ids: [emailId],
		properties: [
			...summaryProperties(client),
			...(client.has("facts") ? ["calendarEvent"] : []),
			"cc",
			"bcc",
			"replyTo",
			"messageId",
			"inReplyTo",
			"references",
			"attachments",
			"textBody",
			"htmlBody",
			"bodyValues",
			"header:List-Unsubscribe:asText",
			"header:List-Unsubscribe-Post:asText",
		],
		bodyProperties: ["partId", "blobId", "name", "type", "size", "disposition", "cid"],
		fetchTextBodyValues: true,
		fetchHTMLBodyValues: true,
		maxBodyValueBytes: 2_000_000,
	});
	const email = list[0];
	if (!email) throw new Error("This message is no longer available.");
	return normalize(email);
}

// A successful method response can still contain per-object failures. Never report
// a partial move as complete or blindly repeat a create.
interface Changes {
	created?: Record<string, { id: string }>;
	notUpdated?: Record<string, { type: string }>;
	notCreated?: Record<string, { type: string }>;
	notDestroyed?: Record<string, { type: string }>;
}

async function set(client: Client, method: string, args: Args) {
	const result = await client.call<Changes>(method, args);
	for (const errors of [result.notUpdated, result.notCreated, result.notDestroyed]) {
		const first = Object.values(errors ?? {})[0];
		if (first) throw new Error(`Could not save all changes (${first.type}). Refresh to check.`);
	}
	return result;
}

export async function dismissLogin(client: Client, emailId: string) {
	if (client.readOnly || !client.has("triage")) throw new Error("Corrections are unavailable.");
	const result = await set(client, "TriageCorrection/set", {
		create: { correction: { emailId, scope: "email", kind: "not-a-code" } },
	});
	if (!result.created?.correction?.id)
		throw new Error("Could not confirm correction. Refresh to check.");
}

async function update(client: Client, emails: Email[], patch: (email: Email) => Patch | undefined) {
	const entries: [string, Patch][] = [];
	for (const email of emails) {
		const change = patch(email);
		if (change) entries.push([email.id, change]);
	}
	for (let i = 0; i < entries.length; i += maxObjects) {
		await set(client, "Email/set", {
			update: Object.fromEntries(entries.slice(i, i + maxObjects)),
		});
	}
}

export function keyword(
	client: Client,
	emails: Email[],
	key: "$seen" | "$flagged" | "$important",
	on: boolean,
) {
	// Courier stars the newest message of each thread and clears stars across
	// the whole thread. Thread/get orders the supplied messages oldest first.
	const targets =
		on && key === "$flagged" ? [...new Map(emails.map((e) => [e.threadId, e])).values()] : emails;
	return update(client, targets, (email) => {
		if (key === "$seen" && email.keywords.$draft) return;
		if (Boolean(email.keywords[key]) === on) return;
		return { [`keywords/${key}`]: on ? true : null };
	});
}

export function label(client: Client, emails: Email[], mailboxId: string, on: boolean) {
	return update(client, emails, (email) => {
		if (Boolean(email.mailboxIds[mailboxId]) === on) return;
		if (!on && Object.keys(email.mailboxIds).length === 1)
			throw new Error("Move this message to another mailbox before removing its only label.");
		return { [`mailboxIds/${mailboxId}`]: on ? true : null };
	});
}

export async function move(
	client: Client,
	emails: Email[],
	boxes: Mailbox[],
	role: "archive" | "trash" | "junk",
) {
	const target = boxes.find((box) => box.role === role);
	if (!target) throw new Error(`Missing ${role} mailbox.`);
	const inbox = boxes.find((box) => box.role === "inbox");
	await update(client, emails, (email) => {
		const patch: Patch = {};
		for (const id of Object.keys(email.mailboxIds)) {
			if (id === target.id) continue;
			// Done removes only Inbox. Delete and Spam move the whole message.
			if (role === "archive" && id !== inbox?.id) continue;
			patch[`mailboxIds/${id}`] = null;
		}
		if (!Object.keys(patch).length) return;
		patch[`mailboxIds/${target.id}`] = true;
		return patch;
	});
}

type Membership = Pick<Email, "id" | "mailboxIds" | "keywords">;

// Read only mutable properties and pin each patch to that state. An item moved
// elsewhere since the action was offered must not be brought back by Undo.
async function restore(
	client: Client,
	emails: Email[],
	boxes: Mailbox[],
	patch: (before: Email, current: Membership) => Patch | undefined,
) {
	const inbox = boxes.find((box) => box.role === "inbox");
	if (!inbox) throw new Error("Missing Inbox.");
	let skipped = false;
	for (let i = 0; i < emails.length; i += maxObjects) {
		const batch = emails.slice(i, i + maxObjects);
		const { list, state } = await client.call<List<Membership> & { state: string }>("Email/get", {
			ids: batch.map((e) => e.id),
			properties: ["id", "mailboxIds", "keywords"],
		});
		const byId = new Map(list.map((e) => [e.id, e]));
		const update: Record<string, Patch> = {};
		for (const before of batch) {
			const current = byId.get(before.id);
			const changes = current && patch(before, current);
			if (changes) update[before.id] = { ...changes, [`mailboxIds/${inbox.id}`]: true };
			else skipped = true;
		}
		if (Object.keys(update).length) await set(client, "Email/set", { update, ifInState: state });
	}
	if (skipped) throw new Error("Some messages changed elsewhere and were left alone.");
}

export async function undoArchive(client: Client, emails: Email[], boxes: Mailbox[]) {
	const archive = boxes.find((b) => b.role === "archive");
	const inbox = boxes.find((b) => b.role === "inbox");
	if (!inbox || !archive) throw new Error("Missing Inbox or Archive.");
	await restore(
		client,
		emails.filter((e) => e.mailboxIds[inbox.id]),
		boxes,
		(before, current) => {
			if (!current.mailboxIds[archive.id] || current.mailboxIds[inbox.id]) return;
			const moved = boxes.some(
				(b) =>
					b.role && b.id !== archive.id && current.mailboxIds[b.id] && !before.mailboxIds[b.id],
			);
			if (moved) return;
			// Undo only the membership we added, preserving existing and new labels.
			return before.mailboxIds[archive.id] ? {} : { [`mailboxIds/${archive.id}`]: null };
		},
	);
}

export async function undoMove(
	client: Client,
	emails: Email[],
	boxes: Mailbox[],
	targetRole: "trash" | "junk",
) {
	const target = boxes.find((b) => b.role === targetRole);
	if (!target) throw new Error(`Missing ${targetRole} mailbox.`);
	let skipped = false;
	for (let i = 0; i < emails.length; i += maxObjects) {
		const batch = emails.slice(i, i + maxObjects);
		const { list, state } = await client.call<List<Membership> & { state: string }>("Email/get", {
			ids: batch.map((e) => e.id),
			properties: ["id", "mailboxIds", "keywords"],
		});
		const byId = new Map(list.map((e) => [e.id, e]));
		const updates: Record<string, Record<string, unknown>> = {};
		for (const before of batch) {
			const current = byId.get(before.id);
			if (!current?.mailboxIds[target.id]) {
				skipped = true;
				continue;
			}
			const restoredIds: Record<string, true> = { ...before.mailboxIds };
			if (!Object.keys(restoredIds).length) {
				skipped = true;
				continue;
			}
			updates[before.id] = { mailboxIds: restoredIds };
		}
		if (Object.keys(updates).length)
			await set(client, "Email/set", { update: updates, ifInState: state });
	}
	if (skipped) throw new Error("Some messages changed elsewhere and were left alone.");
}

// A custom folder is a label. Preserve it, and only remove Archive when
// returning that message to Inbox. Spam corrections require an explicit
// Junk view or a matching message there, never a sibling in a label view.
function source(row: Membership, boxes: Mailbox[], from?: Mailbox): Mailbox | undefined {
	if (row.keywords.$draft || (from && !row.mailboxIds[from.id])) return;
	const memberships = boxes.filter((b) => row.mailboxIds[b.id]);
	const roles = memberships.filter((b) => b.role);
	if (!roles.length) return from ?? memberships[0];
	if (roles.length !== 1) return;
	const box = roles[0];
	if (box?.role === "archive") return box;
	if (box?.role === "junk" || box?.role === "trash")
		return !from || from.id === box.id ? box : undefined;
	// Unsnoozing always affects the entire thread, so only offer it in Snoozed.
	if (box?.role === "snoozed" && from?.id === box.id) return box;
}

export function canRestore(row: Email, boxes: Mailbox[], from?: Mailbox): boolean {
	return boxes.some((b) => b.role === "inbox") && !!source(row, boxes, from);
}

export async function restoreToInbox(
	client: Client,
	rows: Email[],
	threads: Map<string, Email[]>,
	boxes: Mailbox[],
	from?: Mailbox,
) {
	const matches = rows.filter((row) => canRestore(row, boxes, from));
	if (!matches.length) throw new Error("No messages to return to Inbox.");
	if (from?.role === "snoozed") {
		for (const row of matches) await unsnooze(client, row.threadId);
		return;
	}
	// Search, Starred and other virtual views have no source mailbox. There
	// only the matching row may move, never unrelated Trash or Spam siblings.
	const items = from
		? matches
				.flatMap((row) => threads.get(row.threadId) ?? [row])
				.filter((e) => canRestore(e, boxes, from))
		: matches;
	await restore(client, items, boxes, (before, current) => {
		const old = source(before, boxes, from);
		if (!old || source(current, boxes, from)?.id !== old.id) return;
		return old.role ? { [`mailboxIds/${old.id}`]: null } : {};
	});
}

export async function notes(client: Client, threadId: string): Promise<Note[]> {
	if (!client.has("thread-notes")) return [];
	const result: Note[] = [];
	let position = 0;
	for (;;) {
		const { ids, total } = await client.call<Query>("ThreadNote/query", {
			filter: { threadId },
			limit: 100,
			position,
			calculateTotal: true,
		});
		if (!ids.length) break;
		const { list } = await client.call<List<Note>>("ThreadNote/get", { ids });
		result.push(...list);
		position += ids.length;
		if (position >= total) break;
	}
	return result;
}

export async function addNote(client: Client, threadId: string, body: string) {
	if (!client.has("thread-notes")) throw new Error("Notes are unavailable.");
	if (!body.trim()) throw new Error("Enter a note.");
	await set(client, "ThreadNote/set", { create: { note: { threadId, body } } });
}

export async function updateNote(client: Client, noteId: string, body: string) {
	if (!client.has("thread-notes")) throw new Error("Notes are unavailable.");
	if (!body.trim()) throw new Error("Enter a note.");
	await set(client, "ThreadNote/set", { update: { [noteId]: { body } } });
}

export async function deleteNote(client: Client, noteId: string) {
	if (!client.has("thread-notes")) throw new Error("Notes are unavailable.");
	await set(client, "ThreadNote/set", { destroy: [noteId] });
}

export async function unsubscribe(client: Client, emailId: string) {
	if (!client.has("unsubscribe")) throw new Error("One-click unsubscribe is unavailable.");
	return client.call<{ status: string }>("Email/unsubscribe", { emailId });
}

export async function collaboration(client: Client, threadId: string) {
	if (!client.has("collaboration")) return null;
	const res = await client.call<{
		memberId: string;
		members: string[];
		canPost: boolean;
		list: CollaborationThread[];
	}>("Collaboration/get", { ids: [threadId] });
	const item = res.list[0];
	if (!item) return null;
	return {
		memberId: res.memberId,
		members: res.members,
		canPost: res.canPost,
		thread: item,
	};
}

export async function addCollaborationNote(
	client: Client,
	threadId: string,
	body: string,
	mentions: string[] = [],
) {
	if (!client.has("collaboration")) throw new Error("Shared notes are unavailable.");
	if (!body.trim()) throw new Error("Enter a note.");
	await set(client, "Collaboration/set", {
		create: {
			n: {
				threadId,
				clientId: crypto.randomUUID(),
				body: body.trim(),
				mentions,
			},
		},
	});
}

async function snoozeId(client: Client, threadId: string) {
	if (!client.has("snooze")) throw new Error("Snooze is unavailable.");
	const { ids } = await client.call<Query>("Snooze/query", {
		filter: { threadId },
		limit: 1,
	});
	return ids[0];
}

export async function snooze(client: Client, threadId: string, until: string) {
	const id = await snoozeId(client, threadId);
	await set(
		client,
		"Snooze/set",
		id ? { update: { [id]: { until } } } : { create: { snooze: { threadId, until } } },
	);
}

export async function remindIfNoReply(client: Client, threadId: string, until: string) {
	const id = await snoozeId(client, threadId);
	await set(
		client,
		"Snooze/set",
		id
			? { update: { [id]: { until, returnOnReply: true, followUp: true } } }
			: {
					create: {
						snooze: { threadId, until, returnOnReply: true, followUp: true },
					},
				},
	);
}

export async function unsnooze(client: Client, threadId: string) {
	const id = await snoozeId(client, threadId);
	if (id) await set(client, "Snooze/set", { destroy: [id] });
}
