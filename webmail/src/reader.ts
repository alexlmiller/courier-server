// SPDX-License-Identifier: AGPL-3.0-only
import { body, suspiciousLink } from "./body.js";
import { readerCards } from "./cards.js";
import type { Client } from "./client.js";
import {
	addCollaborationNote,
	addNote,
	collaboration,
	deleteNote,
	dismissLogin,
	message,
	notes,
	remindIfNoReply,
	unsubscribe,
	updateNote,
} from "./mail.js";
import { orderView } from "./order.js";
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
	openMessage: (emailId: string, threadId: string) => void;
	matchOnly: boolean;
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

function manualUnsubscribeUrl(header: string | null | undefined): string | null {
	if (!header) return null;
	for (const match of header.matchAll(/<([^<>]+)>/g)) {
		const raw = match[1]?.trim();
		if (raw && /^https:\/\//i.test(raw)) return raw;
	}
	return null;
}

function messageCards({ client, refresh, openMessage }: Reader, email: Email) {
	return readerCards(email).map((card) => {
		if (card.kind === "order") return orderView(card.order, email.id, openMessage);
		const item = el("section", "message-card", el("strong", "", card.title));
		if (card.kind !== "authentication") {
			for (const detail of card.details) item.append(el("span", "", detail));
			return item;
		}
		const { code, link } = card;
		if (code) {
			const copy = button(
				"Copy code",
				async () => {
					try {
						await navigator.clipboard.writeText(code);
						notify("Code copied");
					} catch {
						notify("Could not copy the code.");
					}
				},
				"copy-code text",
				undefined,
				code,
			);
			copy.append(el("span", "", "Copy"));
			item.append(copy);
		}
		// Keep the credential out of DOM attributes and browser preload hints.
		if (link) {
			item.append(
				button(
					`Open ${link.host}`,
					() => {
						if (suspiciousLink(link, "") && !confirm(`Open ${link.host} in a new tab?`)) return;
						window.open(link.href, "_blank", "noopener,noreferrer");
					},
					"text",
				),
			);
		}
		if (email.triage?.cards && !client.readOnly && client.has("triage")) {
			const correction = button(
				"Not a login",
				async () => {
					correction.disabled = true;
					try {
						await dismissLogin(client, email.id);
					} catch (error) {
						if (item.isConnected) {
							correction.disabled = false;
							report(error);
						}
						return;
					}
					// Switching inboxes or threads can detach this reader during the write.
					if (!item.isConnected) return;
					item.remove();
					notify("Login card removed");
					refresh();
				},
				"text dismiss-login",
			);
			item.append(correction);
		}
		return item;
	});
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
			else {
				const listUnsub = full["header:List-Unsubscribe:asText"];
				if (listUnsub && reader.client.has("unsubscribe")) {
					const already = !!full.keywords["courier-unsubscribed"];
					const unsubBtn = button(
						already ? "Unsubscribed" : "Unsubscribe",
						async () => {
							unsubBtn.disabled = true;
							try {
								const res = await unsubscribe(reader.client, full.id);
								if (res.status === "accepted") {
									full.keywords["courier-unsubscribed"] = true;
									unsubBtn.textContent = "Unsubscribed";
									notify("Unsubscribed");
									reader.refresh();
								} else if (res.status === "manual") {
									const url = manualUnsubscribeUrl(listUnsub);
									if (url && confirm(`Open sender's unsubscribe page?\n\n${url}`)) {
										window.open(url, "_blank", "noopener,noreferrer");
									} else {
										notify("This sender requires manual unsubscribe.");
									}
									unsubBtn.disabled = false;
								} else {
									notify("One-click unsubscribe unavailable for this message.");
									unsubBtn.disabled = false;
								}
							} catch (err) {
								report(err);
								unsubBtn.disabled = false;
							}
						},
						"text unsub-btn",
					);
					if (already) unsubBtn.disabled = true;
					controls.append(unsubBtn);
				}
				const remindMenu = () => {
					const pick = (days: number, label: string) => () => {
						const until = new Date(Date.now() + days * 86_400_000).toISOString();
						void remindIfNoReply(reader.client, reader.match.threadId, until)
							.then(() => {
								notify(`Will remind if no reply (${label})`);
								reader.refresh();
							})
							.catch(report);
					};
					menu("Remind me if no reply", [
						{ name: "In 2 days", run: pick(2, "in 2 days") },
						{ name: "In 5 days", run: pick(5, "in 5 days") },
						{ name: "In 1 week", run: pick(7, "in 1 week") },
					]);
				};
				controls.append(
					button("Reply", () => reader.write("reply", full), "tiny", "reply"),
					button(
						"More message actions",
						() =>
							menu("Message actions", [
								{ name: "Reply all", run: () => reader.write("all", full) },
								{ name: "Forward", run: () => reader.write("forward", full) },
								...(reader.client.has("snooze")
									? [
											{
												name: "Remind me if no reply…",
												image: "clock" as const,
												run: remindMenu,
											},
										]
									: []),
							]),
						"tiny",
						"more",
					),
				);
			}
			content.replaceChildren(el("div", "details-line", details, controls));
			content.append(...messageCards(reader, full));
			if (full.duplicateOf) content.append(el("p", "hint", "Possible duplicate delivery"));
			content.append(body(full, reader.client), files(reader.client, full));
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
	if (!container.isConnected) return;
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
		...items.map((note) => {
			const card = el("div", "note");
			const bodyNode = el("div", "note-body", note.body);
			const editBtn = button(
				"Edit",
				() => {
					const editArea = el("textarea");
					editArea.value = note.body;
					editArea.rows = 2;
					editArea.setAttribute("aria-label", "Edit private note");
					const saveBtn = button(
						"Save",
						async () => {
							saveBtn.disabled = true;
							try {
								await updateNote(client, note.id, editArea.value);
								await privateNotes(reader, container);
							} catch (err) {
								report(err);
								saveBtn.disabled = false;
							}
						},
						"primary",
					);
					const cancelBtn = button("Cancel", () => void privateNotes(reader, container), "text");
					bodyNode.replaceChildren(editArea, el("div", "note-edit-actions", saveBtn, cancelBtn));
					editArea.focus();
				},
				"text",
			);
			const delBtn = button(
				"Delete",
				async () => {
					if (!confirm("Delete this private note?")) return;
					delBtn.disabled = true;
					try {
						await deleteNote(client, note.id);
						notify("Note deleted");
						await privateNotes(reader, container);
					} catch (err) {
						report(err);
						delBtn.disabled = false;
					}
				},
				"text",
			);
			card.append(
				el(
					"div",
					"note-head",
					el("small", "", `Private note · ${dateLabel(note.updated)}`),
					el("div", "note-actions", editBtn, delBtn),
				),
				bodyNode,
			);
			return card;
		}),
		editor,
	);
}

async function sharedNotes(reader: Reader, container: HTMLElement) {
	const { client, match } = reader;
	const data = await collaboration(client, match.threadId);
	if (!data || !container.isConnected) return;
	const { members, canPost, thread } = data;
	const wrap = el("div", "collab");
	const badges: HTMLElement[] = [];
	if (thread.needsYou) badges.push(el("span", "collab-badge mention", "Mentioned you"));
	if (thread.replyBy)
		badges.push(el("span", "collab-badge", `Replied by ${thread.replyBy.replace(/^.*:/, "")}`));
	if (thread.draftBy)
		badges.push(el("span", "collab-badge", `Draft by ${thread.draftBy.replace(/^.*:/, "")}`));
	if (badges.length) wrap.append(el("div", "collab-meta", ...badges));

	for (const n of thread.notes) {
		const who = n.author.replace(/^.*:/, "");
		const noteEl = el(
			"div",
			"note shared-note",
			el(
				"div",
				"note-head",
				el("small", "", `${who} · ${dateLabel(new Date(n.at).toISOString())}`),
				n.mentions.length
					? el("small", "mention-list", n.mentions.map((m) => `@${m}`).join(" "))
					: el("span"),
			),
			el("div", "note-body", n.body),
		);
		wrap.append(noteEl);
	}

	if (canPost) {
		const chosen = new Set<string>();
		const area = el("textarea");
		area.placeholder = "Add a team note (visible to shared inbox members)…";
		area.setAttribute("aria-label", "Team note");
		area.rows = 2;
		const key = `collab:${match.threadId}`;
		area.value = pendingNotes.get(key) ?? "";
		area.oninput = () => {
			if (area.value) pendingNotes.set(key, area.value);
			else pendingNotes.delete(key);
		};
		const chips = el("div", "mention-chips");
		for (const m of members) {
			const chip = button(
				`@${m}`,
				() => {
					if (chosen.has(m)) {
						chosen.delete(m);
						chip.setAttribute("aria-pressed", "false");
					} else {
						chosen.add(m);
						chip.setAttribute("aria-pressed", "true");
						if (!area.value.includes(`@${m}`)) {
							area.value = `${area.value}${area.value && !area.value.endsWith(" ") ? " " : ""}@${m} `;
							pendingNotes.set(key, area.value);
						}
						area.focus();
					}
				},
				"mention-chip",
			);
			chip.setAttribute("aria-pressed", "false");
			chips.append(chip);
		}
		const submit = button(
			"Post team note",
			async () => {
				submit.disabled = true;
				area.disabled = true;
				try {
					const mentions = members.filter(
						(m) => chosen.has(m) || new RegExp(`@${m}\\b`, "i").test(area.value),
					);
					await addCollaborationNote(client, match.threadId, area.value, mentions);
					pendingNotes.delete(key);
					area.value = "";
					await sharedNotes(reader, container);
				} catch (err) {
					report(err);
				} finally {
					submit.disabled = false;
					area.disabled = false;
				}
			},
			"primary",
		);
		const editor = el(
			"details",
			"note-editor",
			el("summary", "", thread.notes.length ? "Add team note" : "Start team discussion"),
			...(members.length ? [chips] : []),
			area,
			submit,
		);
		editor.open = !!area.value;
		wrap.append(editor);
	}
	container.replaceChildren(wrap);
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
	const collab = el("section", "notes");
	const status = el("div", "statuses");
	const result = el(
		"section",
		"conversation",
		el("h1", "", match.subject || "(No subject)"),
		note,
		collab,
		status,
	);
	if (client.has("thread-notes")) void privateNotes(reader, note).catch(report);
	if (client.has("collaboration")) void sharedNotes(reader, collab).catch(report);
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
				email.id === match.id ||
					(!reader.matchOnly &&
						(email === emails.at(-1) ||
							(recent.has(email) && !email.keywords.$seen && !email.duplicateOf))),
			),
		);
	return result;
}
