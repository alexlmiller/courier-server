// SPDX-License-Identifier: AGPL-3.0-only
import { body } from "./body.js";
import type { Client } from "./client.js";
import { addNote, message, notes } from "./mail.js";
import { cancelSend, type Mode } from "./send.js";
import type { Address, Email } from "./types.js";
import { button, dateLabel, el, menu, notify, report } from "./ui.js";

export function sender(address?: Address) {
	return address?.name?.trim() || address?.email || "Unknown sender";
}

export function avatar(address?: Address) {
	const name = sender(address);
	const initials = name
		.split(/\s+/)
		.slice(0, 2)
		.map((s) => s[0])
		.join("")
		.toUpperCase();
	const color = Array.from(address?.email ?? name).reduce((n, s) => n + s.charCodeAt(0), 0) % 6;
	return el("span", `avatar color${color}`, initials);
}

interface Reader {
	client: Client;
	emails: Email[];
	match: Email;
	draftsId: string;
	refresh: () => void;
	write: (mode: Mode, email: Email) => void;
	seen: (email: Email) => void;
}

function addresses(email: Email) {
	const info = el("details", "addresses");
	info.append(
		el("summary", "", `to ${email.to?.map(sender).join(", ") || "undisclosed recipients"}`),
	);
	for (const [header, list] of Object.entries({
		From: email.from,
		To: email.to,
		Cc: email.cc,
		Bcc: email.bcc,
		"Reply to": email.replyTo,
	})) {
		if (list?.length)
			info.append(
				el(
					"div",
					"",
					el("strong", "", `${header} `),
					list.map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)).join(", "),
				),
			);
	}
	info.append(el("div", "", new Date(email.receivedAt).toLocaleString()));
	return info;
}

function files(client: Client, email: Email) {
	const container = el("div", "attachments");
	for (const part of email.attachments ?? []) {
		if (!part?.blobId) continue;
		const name = part.name || "attachment";
		const size =
			part.size >= 1000000
				? `${(part.size / 1000000).toFixed(1)} MB`
				: `${Math.ceil(part.size / 1000)} KB`;
		const item = button(
			`Download ${name}`,
			() => void client.download(part.blobId, name).catch(report),
			"file",
			"download",
			name,
		);
		item.append(el("small", "", size));
		container.append(item);
	}
	return container;
}

function renderMessage(reader: Reader, email: Email, open: boolean) {
	const from = email.from?.[0];
	const item = el("details", "message");
	const title = el(
		"div",
		"person",
		el("strong", "cut", sender(from)),
		el("span", "cut", email.preview),
	);
	const header = el(
		"summary",
		"",
		avatar(from),
		title,
		el("time", "", dateLabel(email.receivedAt)),
	);
	header.title = from?.email ?? "";
	const content = el("div", "content");
	item.append(header, content);
	let loaded = false;
	let loading = false;
	async function expand() {
		if (!item.open || !item.isConnected) return;
		if (loaded) {
			reader.seen(email);
			return;
		}
		if (loading) return;
		loading = true;
		content.replaceChildren(el("p", "hint", "Loading…"));
		try {
			const full = await message(reader.client, email.id);
			if (!item.isConnected) return;
			const details = addresses(full);
			const controls = el("div", "message-actions");
			if (reader.client.readOnly) controls.hidden = true;
			else if (full.keywords.$draft)
				controls.append(button("Edit draft", () => reader.write("draft", full), "text"));
			else
				controls.append(
					button("Reply", () => reader.write("reply", full), "tiny", "reply"),
					button(
						"More message actions",
						() =>
							menu("Message actions", [
								{ name: "Reply all", run: () => reader.write("all", full) },
								{ name: "Forward", run: () => reader.write("forward", full) },
							]),
						"tiny",
						"more",
					),
				);
			content.replaceChildren(el("div", "details-line", details, controls));
			for (const fact of full.triage?.keyFacts ?? []) {
				if (fact.kind === "code") {
					const copy = button(
						"Copy code",
						() =>
							void navigator.clipboard
								.writeText(fact.value)
								.then(() => notify("Code copied"), report),
						"code",
						undefined,
						fact.value,
					);
					content.append(el("div", "code-row", "Sign-in code", copy));
				}
			}
			if (full.duplicateOf) content.append(el("p", "hint", "Possible duplicate delivery"));
			content.append(body(full), files(reader.client, full));
			loaded = true;
			if (item.open) reader.seen(email);
		} catch (error) {
			loading = false;
			content.replaceChildren(
				el("p", "warning", error instanceof Error ? error.message : "Could not read message."),
				button("Try again", () => void expand(), "text"),
			);
		}
	}
	item.ontoggle = () => void expand();
	item.open = open;
	return item;
}

// A keyword edit or changing threads can rebuild the view while a note is open.
const pendingNotes = new Map<string, string>();
export function hasPendingNotes() {
	return pendingNotes.size > 0;
}
async function privateNotes(reader: Reader, container: HTMLElement) {
	const { client, match } = reader;
	const items = await notes(client, match.threadId);
	const area = el("textarea");
	area.placeholder = "Add a private note…";
	area.setAttribute("aria-label", "Private note");
	area.rows = 2;
	area.value = pendingNotes.get(match.threadId) ?? "";
	area.oninput = () => {
		if (area.value) pendingNotes.set(match.threadId, area.value);
		else pendingNotes.delete(match.threadId);
	};
	const submit = button(
		"Save note",
		async () => {
			submit.disabled = true;
			area.disabled = true;
			try {
				await addNote(client, match.threadId, area.value);
				pendingNotes.delete(match.threadId);
				area.value = "";
				await privateNotes(reader, container);
			} catch (error) {
				report(error);
			} finally {
				submit.disabled = false;
				area.disabled = false;
			}
		},
		"primary",
	);
	const editor = el("details", "note-editor", el("summary", "", "Add private note"), area, submit);
	editor.open = !!area.value;
	container.replaceChildren(
		...items.map((note) =>
			el(
				"div",
				"note",
				el("small", "", `Private note · ${dateLabel(note.updated)}`),
				el("div", "", note.body),
			),
		),
		editor,
	);
}

interface Submission {
	id: string;
	sendState: string;
	sendAt: string;
	sendError: string | null;
	deliveryStatus: Record<string, { delivered: string; smtpReply: string }>;
	trackingState?: string;
}
const states: Record<string, string> = {
	unknown: "Delivery unknown. This may have been sent. Check before resending.",
	held: "Held after a restore. Check delivery before resending.",
	failed: "Sending failed",
	queued: "Queued",
	accepted: "Accepted",
	sending: "Sending",
};
export async function delivery(client: Client, threadId?: string) {
	const { ids } = await client.call<{ ids: string[] }>("EmailSubmission/query", {
		filter: threadId ? { threadIds: [threadId] } : {},
		limit: 50,
	});
	if (!ids.length) return [];
	const { list } = await client.call<{ list: Submission[] }>("EmailSubmission/get", { ids });
	return list;
}

export function statusRow(s: Submission, client: Client, draftsId: string, refresh: () => void) {
	const line = el("div", "delivery");
	if (["unknown", "held", "failed"].includes(s.sendState)) line.classList.add("warning");
	const desc = el("details");
	const recipients = Object.entries(s.deliveryStatus ?? {});
	const name = recipients.map(([address]) => address).join(", ");
	const opened = s.trackingState === "possibleOpen" ? " · Possible open" : "";
	desc.append(
		el(
			"summary",
			"",
			`${states[s.sendState] ?? s.sendState} · ${new Date(s.sendAt).toLocaleString()}${opened}`,
			el("span", "cut", name),
		),
	);
	for (const [address, status] of recipients) {
		desc.append(el("div", "", `${address} · Delivery ${status.delivered} ${status.smtpReply}`));
	}
	if (s.sendError) desc.append(el("div", "", s.sendError));
	line.append(desc);
	if (s.sendState === "queued" && draftsId) {
		const cancel = button(
			"Undo send",
			async () => {
				cancel.disabled = true;
				try {
					await cancelSend(client, s.id, draftsId);
					notify("Send canceled. See Drafts.");
					line.remove();
					refresh();
				} catch (error) {
					report(error);
				}
			},
			"text",
		);
		line.append(cancel);
	}
	return line;
}

export function conversation(reader: Reader) {
	const { client, match, emails, draftsId, refresh } = reader;
	const note = el("section", "notes");
	const status = el("div", "statuses");
	const result = el(
		"section",
		"conversation",
		el("h1", "", match.subject || "(No subject)"),
		note,
		status,
	);
	if (client.has("thread-notes")) void privateNotes(reader, note).catch(report);
	if (client.has("outbound") && client.has("submission"))
		void delivery(client, match.threadId)
			.then((rows) => {
				if (status.isConnected)
					for (const s of rows)
						if (s.sendState !== "canceled") status.append(statusRow(s, client, draftsId, refresh));
			})
			.catch(report);
	// Bound eager message reads. Older messages load on expansion.
	const recent = new Set(emails.slice(-3));
	for (const email of emails)
		result.append(
			renderMessage(
				reader,
				email,
				email === emails.at(-1) ||
					email.id === match.id ||
					(recent.has(email) && !email.keywords.$seen && !email.duplicateOf),
			),
		);
	return result;
}
