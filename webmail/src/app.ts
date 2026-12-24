// SPDX-License-Identifier: AGPL-3.0-only
import { lockSession, signOut, start } from "./auth.js";
import { compose, isComposing } from "./compose.js";
import * as mail from "./mail.js";
import { panel } from "./panel.js";
import { avatar, conversation, delivery, hasPendingNotes, sender, statusRow } from "./reader.js";
import type { Mode } from "./send.js";
import { inboxView, loadTabs, type Split } from "./tabs.js";
import { themeActions } from "./theme.js";
import { senders as senderProfile, type WebClient } from "./transport.js";
import type { Email, Identity, Mailbox } from "./types.js";
import {
	type Action,
	button,
	dateLabel,
	el,
	groupLabel,
	icon,
	menu,
	notify,
	palette,
	report,
	required,
	tool,
	undoAction,
} from "./ui.js";

const app = required("app");
const size = 50;
let client: WebClient;
let boxes: Mailbox[] = [];
let senders: Identity[] = [];
let canSend = false;
let switching = false;
let splits: Split[] = [];
let tabsVersion = 0;
let tabsDirty = false;
let view: mail.PageOptions = {};
let results: Awaited<ReturnType<typeof mail.page>> = {
	emails: [],
	threads: new Map(),
	snippets: new Map(),
	total: 0,
};
let position = 0;
let cursor = 0;
let reading = false;
let directThread: { match: Email; emails: Email[]; matchOnly?: boolean } | null = null;
let outbox = false;
let loading = false;
let updating = false;
let generation = 0;
let lastScroll = 0;
let lastLoad = 0;
let showPanel = false;
let stopWatch: (() => void) | null = null;
let wsRefreshTimer = 0;
let msgFocus = -1;

function clearReaderHistory() {
	if (history.state?.reader) history.replaceState(null, "", location.href);
}

async function openThreadById(emailId: string, threadId: string, matchOnly = false) {
	const existing = results.emails.findIndex((e) => e.threadId === threadId);
	if (!matchOnly && existing >= 0) {
		directThread = null;
		open(existing);
		return;
	}
	try {
		const session = client;
		const request = generation;
		const emails = await mail.thread(client, threadId);
		if (session !== client || request !== generation) return;
		if (!emails.length) return notify("Conversation is no longer available.");
		const match = emails.find((e) => e.id === emailId) ?? (matchOnly ? undefined : emails.at(-1));
		if (!match) return notify("Conversation is no longer available.");
		directThread = { match, emails, matchOnly };
		if (!reading) {
			lastScroll = app.scrollTop;
			if (!history.state?.reader) history.pushState({ reader: true }, "");
		}
		reading = true;
		msgFocus = -1;
		render();
		app.scrollTop = 0;
	} catch (error) {
		report(error);
	}
}

function updatePanel() {
	document.querySelector(".panel")?.remove();
	const current = directThread?.match ?? focused();
	if (!showPanel || outbox || (!current && !client.has("tracking"))) return;
	document.body.append(
		panel(
			client,
			current,
			senders,
			togglePanel,
			(search) => {
				if (matchMedia("(max-width:740px)").matches) showPanel = false;
				navigate({ search });
			},
			(emailId, threadId) => {
				if (matchMedia("(max-width:740px)").matches) showPanel = false;
				void openThreadById(emailId, threadId);
			},
		),
	);
}
function togglePanel() {
	const current = directThread?.match ?? focused();
	if (outbox || (!current && !client.has("tracking"))) return;
	showPanel = !showPanel;
	updatePanel();
}
function panelButton() {
	return button("Side panel (I)", togglePanel, "tiny", "sidebar");
}

const selected = new Set<string>();

const box = (role: string) => boxes.find((b) => b.role === role);
const currentBox = () => boxes.find((b) => b.id === view.mailboxId);
const focused = () => (reading && directThread ? directThread.match : results.emails[cursor]);
const members = (row: Email) =>
	reading && directThread && row.threadId === directThread.match.threadId
		? directThread.emails
		: (results.threads.get(row.threadId) ?? [row]);
const targetRows = () => {
	const current = focused();
	if (!current || outbox) return [];
	return selected.size ? results.emails.filter((row) => selected.has(row.threadId)) : [current];
};
const targets = () => targetRows().flatMap(members);
const isInbox = () => !outbox && !!(view.split || currentBox()?.role === "inbox");
const unread = (email: Email) => !email.keywords.$seen && !email.keywords.$draft;
const starred = (email: Email) => !!email.keywords.$flagged;
const title = (b: Mailbox) => (b.role === "archive" ? "Done" : b.role === "junk" ? "Spam" : b.name);
const activeTab = () => view.split ?? `@${client.accountId}`;
const currentTab = () => splits.find((tab) => tab.id === activeTab());
function heading() {
	if (outbox) return "Send activity";
	if (view.search) return `Search for “${view.search}”`;
	const b = currentBox();
	if (b?.role === "inbox" && client.primary !== client.accountId) return client.name;
	if (b) return title(b);
	return (
		(view.split && currentTab()?.name) ??
		(view.filter === "starred" ? "Starred" : view.filter === "unread" ? "Unread" : "All mail")
	);
}

function navigate(next: mail.PageOptions = {}, activity = false, offset = 0) {
	view = next;
	outbox = activity;
	cursor = 0;
	position = offset;
	reading = false;
	directThread = null;
	msgFocus = -1;
	clearReaderHistory();
	selected.clear();
	lastScroll = 0;
	void reload(true);
}
function folder(role: string) {
	if (role === "inbox") return inbox();
	const target = box(role);
	if (target) navigate({ mailboxId: target.id });
	else notify("That mailbox is unavailable.");
}
function showInbox(requested?: string) {
	const next = inboxView(client, splits, boxes, requested);
	if (next) navigate(next);
	else notify("That mailbox is unavailable.");
}
function inbox() {
	showInbox();
}
function resume(home: boolean) {
	if (home || (isInbox() && !currentTab())) inbox();
	else void reload();
}

async function reload(reset = false) {
	const id = ++generation;
	const focus = reset ? undefined : focused()?.threadId;
	const top = reset ? 0 : app.scrollTop;
	loading = true;
	if (reset) {
		document.querySelector(".panel")?.remove();
		results = { emails: [], threads: new Map(), snippets: new Map(), total: 0 };
		app.replaceChildren(el("div", "empty", "Loading…"));
	}
	try {
		if (outbox) {
			const list = await delivery(client);
			if (id !== generation) return;
			const content = el(
				"section",
				"conversation",
				el("h1", "", "Send activity"),
				el("p", "hint", "Latest 50 submissions by send time"),
			);
			if (!list.length) content.append(el("p", "empty", "No recent submissions"));
			for (const s of list) content.append(statusRow(s, client, box("drafts")?.id ?? "", refresh));
			app.replaceChildren(backHeader(inbox), content, homeBar());
		} else {
			const data = await mail.page(client, { ...view, position, limit: size });
			if (id !== generation) return;
			if (!data.emails.length && position > 0) {
				navigate(view, false, Math.max(0, position - size));
				return;
			}
			results = data;
			const index = data.emails.findIndex((e) => e.threadId === focus);
			if (index >= 0) {
				cursor = index;
			} else if (reading && !directThread) {
				// Auto-advance to the next thread when triaging from reader; leave only when list is empty.
				if (data.emails.length) {
					cursor = Math.max(0, Math.min(cursor, data.emails.length - 1));
					msgFocus = -1;
				} else {
					reading = false;
					clearReaderHistory();
					cursor = 0;
				}
			} else {
				cursor = Math.max(0, Math.min(cursor, data.emails.length - 1));
			}
			for (const tid of selected) if (!data.threads.has(tid)) selected.delete(tid);
			render();
		}
		app.scrollTop = top;
		lastLoad = Date.now();
	} catch (error) {
		if (id !== generation) return;
		if (reset)
			app.replaceChildren(
				backHeader(inbox),
				el(
					"div",
					"empty",
					el("p", "", error instanceof Error ? error.message : "Could not load mail."),
					button("Try again", () => void reload(true), "primary"),
				),
				homeBar(),
			);
		else report(error);
	} finally {
		if (id === generation) loading = false;
	}
}

function refresh() {
	if (switching) return;
	const before = client;
	const version = ++tabsVersion;
	void before
		.discover()
		.then(async (next) => {
			if (version !== tabsVersion) return;
			const removed = before.accountId !== next.primary && !next.shares.includes(before.accountId);
			if (removed && isComposing()) return;
			if (!(await configure(removed ? next : next.select(before.accountId), version))) return;
			resume(removed);
		})
		.catch(report);
}
function backHeader(back: () => void) {
	return el("header", "back-header", button("Back", back, "tiny", "back"));
}

function knownContacts(): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	const push = (email?: string | null, name?: string | null) => {
		const clean = email?.trim();
		if (!clean?.includes("@")) return;
		const key = clean.toLowerCase();
		if (seen.has(key)) return;
		seen.add(key);
		const label = name?.trim();
		out.push(label && !/[<>@,"]/.test(label) ? `${label} <${clean}>` : clean);
	};
	for (const e of results.emails) {
		for (const list of [e.from, e.to, e.cc]) for (const a of list ?? []) push(a.email, a.name);
	}
	for (const group of results.threads.values()) {
		for (const e of group) {
			for (const list of [e.from, e.to, e.cc]) for (const a of list ?? []) push(a.email, a.name);
		}
	}
	for (const s of senders) push(s.email, s.name);
	return out;
}

function write(mode: Mode = "new", email?: Email) {
	if (client.readOnly || switching) return;
	const inboxId = box("inbox")?.id;
	const canDone =
		(mode === "reply" || mode === "all") &&
		!!email &&
		!!inboxId &&
		members(email).some((e) => e.mailboxIds[inboxId]);
	const owner = client;
	const targetList = email ? members(email) : [];
	const snapBoxes = boxes;
	compose({
		client,
		canSend,
		identities: senders,
		mailboxes: boxes,
		mode,
		email,
		contacts: knownContacts(),
		onSendDone: canDone
			? async () => {
					if (owner.accountId !== client.accountId) return;
					await mail.move(owner, targetList, snapBoxes, "archive");
					tabsDirty = true;
				}
			: undefined,
		notify,
		refresh,
	});
}
async function respond(mode: Mode) {
	const row = focused();
	if (!row) return;
	if (mode !== "draft" && row.keywords.$draft) return;
	try {
		const before = client;
		const full = await mail.message(before, row.id);
		if (client === before && focused()?.id === row.id) write(mode, full);
	} catch (error) {
		report(error);
	}
}

function open(index: number) {
	const row = results.emails[index];
	if (!row || loading || updating) return;
	cursor = index;
	if (selected.size) {
		toggle(index);
		return;
	}
	if (row.keywords.$draft && !client.readOnly) {
		void respond("draft");
		return;
	}
	if (!reading) {
		lastScroll = app.scrollTop;
		// Keep search terms, addresses and message ids out of the URL and browser history.
		if (!history.state?.reader) history.pushState({ reader: true }, "");
	}
	directThread = null;
	reading = true;
	msgFocus = -1;
	render();
	app.scrollTop = 0;
}

function stepMessage(delta: number) {
	const items = Array.from(app.querySelectorAll<HTMLDetailsElement>(".conversation > .message"));
	if (!items.length) return;
	if (msgFocus < 0 || msgFocus >= items.length) {
		msgFocus = delta > 0 ? 0 : items.length - 1;
	} else {
		msgFocus = Math.max(0, Math.min(items.length - 1, msgFocus + delta));
	}
	const target = items[msgFocus];
	if (!target) return;
	target.open = true;
	target.scrollIntoView({ block: "nearest", behavior: "smooth" });
	target.querySelector("summary")?.focus();
}

window.addEventListener("popstate", () => {
	if (!history.state?.reader && reading) back();
});
function back() {
	if (reading) {
		if (history.state?.reader) history.back();
		reading = false;
		directThread = null;
		msgFocus = -1;
		render();
		app.scrollTop = lastScroll;
		scrollFocus();
		if (view.filter === "unread" || view.search || Date.now() - lastLoad > 30000) void reload();
	} else if (selected.size) {
		selected.clear();
		render();
	} else if (!isInbox() || view.split !== inboxView(client, splits, boxes)?.split) inbox();
}
function scrollFocus() {
	app.querySelector(".row.focus")?.scrollIntoView({ block: "nearest" });
}
function focus(index: number) {
	if (!results.emails[index]) return;
	if (reading) {
		open(index);
		return;
	}
	cursor = index;
	app.querySelector(".row.focus")?.classList.remove("focus");
	app.querySelectorAll(".row")[index]?.classList.add("focus");
	scrollFocus();
	if (showPanel) updatePanel();
}
function toggle(index: number) {
	if (reading || loading || updating) return;
	const row = results.emails[index];
	if (!row) return;
	cursor = index;
	if (!selected.delete(row.threadId)) selected.add(row.threadId);
	render();
}

function seen(email: Email) {
	if (!unread(email)) return;
	const accountId = client.accountId;
	void mail
		.keyword(client, [email], "$seen", true)
		.then(() => {
			if (accountId !== client.accountId) return;
			email.keywords.$seen = true;
			tabsDirty = true;
			// The user may already have returned to the list while Email/set was running.
			if (!reading && !outbox) {
				const index = results.emails.findIndex((row) => row.threadId === email.threadId);
				const row = results.emails[index];
				if (row)
					app
						.querySelectorAll(".row")
						[index]?.classList.toggle("unread", members(row).some(unread));
				refreshUnread();
			}
		})
		.catch(report);
}

async function change(
	action: () => Promise<void>,
	message: string,
	leave = false,
	undo?: () => void,
) {
	if (switching || updating || loading) return;
	updating = true;
	const id = generation;
	try {
		await action();
		tabsDirty = true;
		if (id !== generation) {
			refreshUnread();
			return;
		}
		selected.clear();
		if (leave && reading && directThread) {
			reading = false;
			directThread = null;
			clearReaderHistory();
			app.scrollTop = lastScroll;
		}
		await reload();
		notify(message, undo ? "Undo" : undefined, undo);
	} catch (error) {
		report(error);
		tabsDirty = true;
		if (id === generation) await reload();
	} finally {
		updating = false;
	}
}
function move(role: "archive" | "trash" | "junk" | "inbox") {
	const emails = targets();
	if (!emails.length) return;
	if (role === "inbox") {
		const rows = targetRows();
		if (!rows.every((row) => mail.canRestore(row, boxes, currentBox()))) return;
		void change(
			() => mail.restoreToInbox(client, rows, results.threads, boxes, currentBox()),
			"Returned to Inbox",
			true,
		);
		return;
	}
	const message = {
		archive: "Marked done",
		junk: "Moved to Spam",
		trash: "Moved to Trash",
	}[role];
	const owner = client,
		source = boxes;
	const snapshots = emails.map((e) => ({
		...e,
		mailboxIds: { ...e.mailboxIds },
	}));
	const undo = () => {
		if (owner.accountId !== client.accountId) return;
		if (role === "archive") {
			void change(() => mail.undoArchive(owner, snapshots, source), "Returned to Inbox");
		} else {
			void change(() => mail.undoMove(owner, snapshots, source, role), "Restored");
		}
	};
	void change(() => mail.move(client, emails, boxes, role), message, true, undo);
}

function flag(key: "$seen" | "$flagged" | "$important") {
	const emails = targets();
	if (!emails.length) return;
	const on = key === "$seen" ? emails.some(unread) : !emails.some((e) => e.keywords[key]);
	const message =
		key === "$seen"
			? on
				? "Marked read"
				: "Marked unread"
			: key === "$important"
				? on
					? "Marked important"
					: "Marked unimportant"
				: on
					? "Starred"
					: "Unstarred";
	const owner = client;
	const prev = emails.map((e) => ({ email: e, had: Boolean(e.keywords[key]) }));
	const undo = () => {
		if (owner.accountId !== client.accountId) return;
		void change(async () => {
			const toAdd = prev.filter((p) => p.had).map((p) => p.email);
			const toRemove = prev.filter((p) => !p.had).map((p) => p.email);
			if (toAdd.length) await mail.keyword(owner, toAdd, key, true);
			if (toRemove.length) await mail.keyword(owner, toRemove, key, false);
		}, "Undid change");
	};
	void change(() => mail.keyword(client, emails, key, on), message, key === "$seen" && !on, undo);
}
function label() {
	const emails = targets();
	const owner = client;
	const actions = boxes
		.filter((b) => !b.role)
		.map((b) => {
			const on = !emails.every((e) => e.mailboxIds[b.id]);
			const affected = emails.filter((e) => Boolean(e.mailboxIds[b.id]) !== on);
			return {
				name: `${on ? "Add" : "Remove"} ${b.name}`,
				run: () =>
					void change(
						() => mail.label(client, emails, b.id, on),
						on ? "Label added" : "Label removed",
						false,
						affected.length
							? () => {
									if (owner.accountId !== client.accountId) return;
									void change(
										() => mail.label(owner, affected, b.id, !on),
										on ? "Label removed" : "Label restored",
									);
								}
							: undefined,
					),
			};
		});
	if (!actions.length) return notify("No custom mailboxes to use as labels.");
	menu("Choose a label", actions);
}
function snooze() {
	const tids = new Set(targets().map((e) => e.threadId));
	if (!tids.size || !client.has("snooze")) return;
	const later = new Date(Date.now() + 3600000);
	const tomorrow = new Date();
	tomorrow.setDate(tomorrow.getDate() + 1);
	tomorrow.setHours(9, 0, 0, 0);
	const monday = new Date(tomorrow);
	monday.setDate(monday.getDate() + ((8 - monday.getDay()) % 7));
	const owner = client;
	function until(date: Date) {
		const list = [...tids];
		void change(
			async () => {
				for (const tid of list) await mail.snooze(client, tid, date.toISOString());
				boxes = await mail.mailboxes(client);
			},
			`Snoozed until ${date.toLocaleString()}`,
			true,
			() => {
				if (owner.accountId !== client.accountId) return;
				void change(async () => {
					for (const tid of list) await mail.unsnooze(owner, tid);
				}, "Snooze undone");
			},
		);
	}
	menu("Snooze until", [
		{ name: "In one hour", run: () => until(later) },
		{ name: "Tomorrow at 9 AM", run: () => until(tomorrow) },
		{ name: "Monday at 9 AM", run: () => until(monday) },
		{
			name: "Choose date and time",
			run: () => {
				const input = el("input");
				input.type = "datetime-local";
				input.required = true;
				const pad = (n: number) => String(n).padStart(2, "0");
				const minDate = new Date(Date.now() + 60_000);
				input.min = `${minDate.getFullYear()}-${pad(minDate.getMonth() + 1)}-${pad(minDate.getDate())}T${pad(minDate.getHours())}:${pad(minDate.getMinutes())}`;
				input.setAttribute("aria-label", "Snooze until");
				const submitSnooze = () => {
					const d = new Date(input.value);
					if (!(d > new Date())) {
						input.setCustomValidity("Choose a future date.");
						input.reportValidity();
						return;
					}
					palette.close();
					until(d);
				};
				palette.replaceChildren(
					el(
						"div",
						"field",
						input,
						button("Snooze", submitSnooze, "primary"),
						button("Close", () => palette.close(), "tiny", "close"),
					),
				);
				input.oninput = () => input.setCustomValidity("");
				input.onkeydown = (e) => {
					if (e.key === "Enter") {
						e.preventDefault();
						submitSnooze();
					}
				};
				palette.showModal();
				input.focus();
			},
		},
	]);
}

const done: Action = {
	name: "Done",
	image: "check",
	key: "E",
	run: () => move("archive"),
};
const restore: Action = {
	name: "Move to Inbox",
	image: "inbox",
	key: "⇧E",
	run: () => move("inbox"),
};
const trash: Action = {
	name: "Delete",
	image: "trash",
	key: "#",
	run: () => move("trash"),
};
const labels: Action = { name: "Label", image: "label", key: "L", run: label };
const later: Action = { name: "Snooze", image: "clock", key: "H", run: snooze };
const reply: Action = {
	name: "Reply",
	image: "reply",
	key: "R",
	run: () => void respond("reply"),
};
const more: Action = { name: "More", image: "more", run: () => commands(true) };
function star(): Action {
	return {
		name: targets().some(starred) ? "Unstar" : "Star",
		image: "star",
		key: "S",
		run: () => flag("$flagged"),
	};
}
function primary(rows = targetRows()) {
	if (
		rows.length &&
		rows.every(
			(row) =>
				mail.canRestore(row, boxes, currentBox()) &&
				(!client.readOnly || row.mailboxIds[box("archive")?.id ?? ""]),
		)
	)
		return restore;
	const id = box("inbox")?.id;
	if (id && rows.some((row) => row.mailboxIds[id])) return done;
}
function rowCommands(): Action[] {
	if (!targets().length) return [];
	const single = !selected.size;
	const draft = focused()?.keywords.$draft;
	const action = primary();
	return [
		...(action ? [action] : []),
		star(),
		{
			name: targets().some(unread) ? "Mark read" : "Mark unread",
			key: "U",
			run: () => flag("$seen"),
		},
		...(client.readOnly
			? []
			: [
					{
						name: targets().some((e) => e.keywords.$important)
							? "Mark unimportant"
							: "Mark important",
						run: () => flag("$important"),
					},
					...(client.has("snooze") ? [later] : []),
					...(boxes.some((b) => !b.role) ? [labels] : []),
					...(single && draft ? [{ name: "Edit draft", run: () => void respond("draft") }] : []),
					...(single && !draft
						? [
								reply,
								{ name: "Reply all", key: "A", run: () => void respond("all") },
								{
									name: "Forward",
									key: "F",
									run: () => void respond("forward"),
								},
							]
						: []),
					{ name: "Move to Spam", key: "!", run: () => move("junk") },
					trash,
				]),
	];
}
const goKeys: Record<string, string> = {
	i: "inbox",
	t: "sent",
	e: "archive",
	d: "drafts",
	h: "snoozed",
	"!": "junk",
	"#": "trash",
};
function destinations(): Action[] {
	return [
		...boxes
			.filter((b) => b.role)
			.map((b) => {
				const k = Object.keys(goKeys).find((k) => goKeys[k] === b.role);
				return {
					name: title(b),
					run: b.role === "inbox" ? inbox : () => navigate({ mailboxId: b.id }),
					...(k ? { key: `G ${k.toUpperCase()}` } : {}),
				};
			}),
		{ name: "Starred", key: "G S", run: () => navigate({ filter: "starred" }) },
		{ name: "Unread", run: () => navigate({ filter: "unread" }) },
		{ name: "All mail", run: () => navigate() },
		...(client.has("submission") && client.has("outbound")
			? [{ name: "Send activity", run: () => navigate({}, true) }]
			: []),
		...boxes
			.filter((b) => !b.role)
			.map((b) => ({ name: b.name, run: () => navigate({ mailboxId: b.id }) })),
	];
}
window.addEventListener("beforeunload", (event) => {
	if (hasPendingNotes() && !leaving) {
		event.preventDefault();
		event.returnValue = true;
	}
});
let leaving = false;
function logout() {
	if (isComposing()) return notify("Close your draft before signing out.");
	if (hasPendingNotes() && !confirm("Sign out and discard unsaved private notes?")) return;
	stopWatch?.();
	stopWatch = null;
	leaving = true;
	void signOut();
}
function lockTab() {
	if (isComposing()) return notify("Close your draft before locking this tab.");
	if (hasPendingNotes() && !confirm("Lock this tab and discard unsaved notes?")) return;
	stopWatch?.();
	stopWatch = null;
	lockSession();
}
function account() {
	menu(client.name, [
		...destinations(),
		{
			name: "My account",
			run: () => window.open("/admin/", "_blank", "noopener"),
		},
		...(client.shares.length
			? [
					{
						name: "Shared inbox activity",
						run: () => window.open("/admin/activity/", "_blank", "noopener"),
					},
				]
			: []),
		...themeActions(),
		{ name: "Lock tab", run: lockTab },
		{ name: "Sign out", run: logout },
	]);
}
function commands(context = false) {
	menu(context ? "Message actions" : "Type a command", [
		...rowCommands(),
		...(client.readOnly
			? []
			: [
					{
						name: "Compose",
						image: "compose" as const,
						key: "C",
						run: () => write(),
					},
				]),
		{ name: "Search mail", image: "search", key: "/", run: search },
		...destinations(),
		...splits.map((s) => ({ name: s.name, run: () => void selectTab(s) })),
		{ name: "Refresh", image: "refresh", run: refresh },
		...(!outbox && (focused() || client.has("tracking"))
			? [
					{
						name: showPanel ? "Hide side panel" : "Show side panel",
						key: "I",
						image: "sidebar" as const,
						run: togglePanel,
					},
				]
			: []),
		{ name: "Keyboard shortcuts", key: "?", run: help },
		...themeActions(),
		{ name: "Lock tab", run: lockTab },
		{ name: "Sign out", run: logout },
	]);
}
function help() {
	menu("Keyboard shortcuts", [
		{ name: "Next conversation", key: "J", run: () => focus(cursor + 1) },
		{ name: "Previous conversation", key: "K", run: () => focus(cursor - 1) },
		{ name: "Next message in thread", key: "N", run: () => stepMessage(1) },
		{
			name: "Previous message in thread",
			key: "P",
			run: () => stepMessage(-1),
		},
		{ name: "Open conversation", key: "↵", run: () => open(cursor) },
		{ name: "Select conversation", key: "X", run: () => toggle(cursor) },
		{ name: "Back", key: "Esc", run: back },
		{ name: "Undo", key: "Z", run: undoAction },
		...rowCommands(),
		...destinations(),
	]);
}
function search() {
	menu(
		"Search all mail",
		["is:unread", "is:starred", "has:attachment", "is:draft"].map((q) => ({
			name: q,
			run: () => navigate({ search: q }),
		})),
		(q) => navigate({ search: q }),
		view.search,
	);
}

function homeBar() {
	const user = button("Mailboxes and account", account, "account");
	user.replaceChildren(avatar(senders[0] ?? { email: client.name }));
	return el(
		"footer",
		"dock",
		el(
			"div",
			"capsule home",
			user,
			tool({ name: "Search", image: "search", key: "/", run: search }),
			el("span", "divider"),
			tool({
				name: "Commands",
				image: "command",
				key: "⌘K",
				run: () => commands(),
			}),
			...(client.readOnly ? [] : [button("Compose", () => write(), "round primary", "compose")]),
		),
	);
}
function actionBar() {
	const tools = el("div", selected.size ? "capsule bulk" : "capsule");
	if (selected.size)
		tools.append(
			button(
				"Clear selection",
				() => {
					selected.clear();
					render();
				},
				"count",
				"close",
				String(selected.size),
			),
		);
	const action = primary();
	if (action) tools.append(tool(action));
	tools.append(tool(star(), targets().some(starred) ? "starred" : ""));
	if (!client.readOnly && boxes.some((b) => !b.role)) tools.append(tool(labels));
	if (client.has("snooze")) tools.append(tool(later));
	if (!client.readOnly) tools.append(tool(trash));
	tools.append(tool(more));
	const bar = el("footer", "dock", tools);
	if (reading && !client.readOnly && !focused()?.keywords.$draft)
		bar.append(tool(reply, "capsule primary reply-button"));
	return bar;
}
/** Safely renders SearchSnippet/get output containing only escaped text and <mark> tags. */
function snippetNodes(snippet: string | null | undefined, fallback: string): (Node | string)[] {
	if (!snippet) return [fallback];
	const parts: (Node | string)[] = [];
	const decode = (s: string) =>
		s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
	let pos = 0;
	for (const m of snippet.matchAll(/<mark>([\s\S]*?)<\/mark>/g)) {
		const idx = m.index ?? 0;
		if (idx > pos) parts.push(decode(snippet.slice(pos, idx)));
		parts.push(el("mark", "", decode(m[1] ?? "")));
		pos = idx + m[0].length;
	}
	if (pos < snippet.length) parts.push(decode(snippet.slice(pos)));
	return parts.length ? parts : [fallback];
}

function rowNode(row: Email, index: number) {
	const emails = members(row);
	const isSelected = selected.has(row.threadId);
	const isUnread = emails.some(unread);
	const item = el(
		"div",
		`row${cursor === index ? " focus" : ""}${isSelected ? " selected" : ""}${isUnread ? " unread" : ""}`,
	);
	const mark = button("Select conversation", () => toggle(index), "select");
	mark.setAttribute("aria-pressed", String(isSelected));
	if (isSelected) mark.append(icon("check"));
	const sent = currentBox()?.role === "sent" || currentBox()?.role === "drafts";
	const from = el(
		"span",
		"from",
		el(
			"span",
			"cut",
			sent ? row.to?.map(sender).join(", ") || "No recipients" : sender(row.from?.[0]),
		),
	);
	if (emails.length > 1) from.append(el("small", "", String(emails.length)));
	const snip = view.search ? results.snippets?.get(row.id) : undefined;
	const subject = el(
		"span",
		"cut subject",
		el("span", "", ...snippetNodes(snip?.subject, row.subject || "(No subject)")),
		el("span", "preview", ...snippetNodes(snip?.preview, row.preview)),
	);
	const main = el("button", "summary", from, subject);
	main.type = "button";
	main.onclick = () => open(index);
	const tags = el("div", "tags");
	if (emails.some((e) => e.hasAttachment)) tags.append(icon("clip"));
	const favorite = emails.some(starred);
	if (favorite) tags.append(icon("star"));
	if (emails.some((e) => e.keywords.$draft) && !sent)
		tags.append(el("small", "draft-tag", "Draft"));
	const time = el("time", "", dateLabel(row.receivedAt));
	time.title = new Date(row.receivedAt).toLocaleString();
	function use(run: () => void) {
		selected.clear();
		cursor = index;
		render();
		run();
	}
	const action = primary([row]);
	const actions = el("div", "quick");
	if (action) actions.append(button(action.name, () => use(action.run), "tiny", action.image));
	actions.append(button("More actions", () => use(() => commands(true)), "tiny", "more"));
	item.append(mark, main, tags, time, actions);
	return item;
}
function tabWeights() {
	const unreadIds = new Set(splits.filter((s) => s.hasUnread).map((s) => s.id));
	for (const item of app.querySelectorAll<HTMLButtonElement>(".tab")) {
		const hasUnread = unreadIds.has(item.dataset.split ?? "");
		item.classList.toggle("has-unread", hasUnread);
		if (hasUnread) item.setAttribute("aria-description", "Unread mail");
		else item.removeAttribute("aria-description");
	}
}

// Coalesce automatic reads while the thread is open. Update just the labels on
// return, keeping the user's scroll position, keyboard focus and selection.
function refreshUnread() {
	if (!tabsDirty || reading || !isInbox()) return;
	if (switching) return;
	const version = ++tabsVersion;
	void loadTabs(client)
		.then((data) => {
			if (version !== tabsVersion || reading || !isInbox()) return;
			const changed =
				splits.length !== data.tabs.length ||
				splits.some((s, i) => s.id !== data.tabs[i]?.id || s.name !== data.tabs[i]?.name);
			splits = data.tabs;
			tabsDirty = false;
			if (!changed) tabWeights();
			else if (currentTab()) render();
			else inbox();
		})
		.catch(report);
}

function list() {
	const head = el("header", "tabs");
	if (isInbox()) {
		for (const tab of splits) {
			const item = button(tab.name, () => void selectTab(tab), "tab");
			item.dataset.label = tab.name;
			if (tab.accountId) item.title = client.select(tab.accountId).name;
			item.dataset.split = tab.id;
			if (tab.id === activeTab()) item.setAttribute("aria-current", "page");
			head.append(item);
		}
	} else {
		head.append(button("Inbox", inbox, "tiny", "back"), el("h1", "cut", heading()));
		if (view.search) head.append(button("Edit search", search, "tiny", "search"));
	}
	const utilities = el("div", "utilities", button("Refresh", refresh, "tiny", "refresh"));
	if (results.emails.length || client.has("tracking")) utilities.append(panelButton());
	head.append(el("div", "spacer"), utilities);
	const rows = el("section", "rows");
	rows.setAttribute("aria-label", heading());
	let group = "";
	results.emails.forEach((row, index) => {
		const next = groupLabel(row.receivedAt);
		if (!view.search && next !== group) {
			group = next;
			rows.append(el("h2", "date", group));
		}
		rows.append(rowNode(row, index));
	});
	if (!results.emails.length)
		rows.append(
			el(
				"div",
				isInbox() ? "empty done" : "empty",
				view.search ? "No results" : isInbox() ? "All done" : "No messages",
			),
		);
	if (position || results.total > size) {
		const page = (p: number) => navigate(view, false, p);
		const prev = button("Newer", () => page(position - size), "text");
		const next = button("Older", () => page(position + size), "text");
		prev.disabled = !position;
		next.disabled = position + size >= results.total;
		rows.append(
			el(
				"div",
				"paging",
				prev,
				`${position + 1}–${position + results.emails.length} of ${results.total}`,
				next,
			),
		);
	}
	app.replaceChildren(head, rows, selected.size ? actionBar() : homeBar());
	tabWeights();
	refreshUnread();
	head.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}
function render() {
	const top = app.scrollTop;
	const row = focused();
	document.title = `${heading()} · Courier`;
	if (!reading || !row) list();
	else {
		const head = backHeader(back);
		const prev = button("Previous conversation", () => focus(cursor - 1), "tiny", "up");
		const next = button("Next conversation", () => focus(cursor + 1), "tiny", "down");
		prev.disabled = !cursor;
		next.disabled = cursor >= results.emails.length - 1;
		head.append(
			el("span", "cut", heading()),
			el("div", "spacer"),
			`${position + cursor + 1} of ${results.total}`,
			prev,
			next,
			panelButton(),
		);
		const thread = conversation({
			client,
			emails: members(row),
			match: row,
			openMessage: (id, thread) => void openThreadById(id, thread, true),
			matchOnly: !!directThread?.matchOnly,
			draftsId: box("drafts")?.id ?? "",
			refresh,
			write,
			seen,
		});
		app.replaceChildren(head, thread, actionBar());
	}
	app.scrollTop = top;
	updatePanel();
}

let goUntil = 0;
document.addEventListener("keydown", (event) => {
	if (
		!client ||
		switching ||
		event.defaultPrevented ||
		event.isComposing ||
		event.altKey ||
		document.querySelector("dialog[open]:not(.composer)") ||
		(event.target instanceof Element &&
			event.target.closest("input,select,textarea,.composer,[contenteditable]"))
	)
		return;
	const key = event.key;
	if (
		document.querySelector("aside.panel") &&
		matchMedia("(max-width:740px)").matches &&
		!["i", "Escape"].includes(key)
	)
		return;
	if (event.metaKey || event.ctrlKey) {
		if (key.toLowerCase() === "k") {
			event.preventDefault();
			commands();
		}
		return;
	}
	if (key === "Shift") return;
	if (Date.now() < goUntil) {
		goUntil = 0;
		const role = Object.hasOwn(goKeys, key) ? goKeys[key] : undefined;
		if (role) folder(role);
		else if (key === "s") navigate({ filter: "starred" });
		else if (key === "l") account();
		return;
	}
	if (
		(key === "Enter" || key === " ") &&
		event.target instanceof Element &&
		event.target.closest("button,summary")
	)
		return;
	const keys: Record<string, () => void> = {
		g: () => {
			goUntil = Date.now() + 1400;
		},
		Escape: () => {
			if (
				showPanel &&
				document.querySelector("aside.panel") &&
				matchMedia("(max-width: 740px)").matches
			)
				togglePanel();
			else back();
		},
		i: togglePanel,
		"/": search,
		"?": help,
		c: () => write(),
		z: undoAction,
	};
	if (!outbox && focused() && !loading && !updating) {
		const down = () => focus(cursor + 1),
			up = () => focus(cursor - 1);
		Object.assign(keys, { j: down, k: up, Enter: () => open(cursor) });
		if (!reading)
			Object.assign(keys, {
				x: () => toggle(cursor),
				" ": () => toggle(cursor),
				ArrowDown: down,
				ArrowUp: up,
			});
		else
			Object.assign(keys, {
				n: () => stepMessage(1),
				p: () => stepMessage(-1),
			});
		for (const action of rowCommands()) if (action.key) keys[action.key.toLowerCase()] = action.run;
		if (keys["#"]) keys.Backspace = keys["#"];
		if (primary() === restore) keys.E = restore.run;
	}
	const run = Object.hasOwn(keys, key) ? keys[key] : undefined;
	if (run) {
		event.preventDefault();
		if (!event.repeat || ["j", "k", "ArrowUp", "ArrowDown"].includes(key)) run();
	}
});

async function configure(next: WebClient, version = ++tabsVersion) {
	const [profile, data] = await Promise.all([senderProfile(next), loadTabs(next)]);
	if (version !== tabsVersion) return false;
	senders = profile.identities;
	canSend = profile.canSend;
	boxes = data.mailboxes;
	splits = data.tabs;
	tabsDirty = false;
	client = next;
	return true;
}
async function selectTab(tab: Split) {
	if (switching || updating || isComposing()) return;
	const target = tab.accountId ?? client.primary;
	if (target !== client.accountId) {
		switching = true;
		app.inert = true;
		try {
			if (!(await configure(client.select(target)))) return;
		} catch (error) {
			report(error);
			return;
		} finally {
			switching = false;
			app.inert = false;
		}
	}
	showInbox(tab.id);
}
start(async (next) => {
	const first = !client;
	const current = client?.accountId;
	const removed = current && current !== next.primary && !next.shares.includes(current);
	if (removed && isComposing())
		throw new Error("You no longer have access to this draft. Reload to open your own inbox.");
	if (!(await configure(current && !removed ? next.select(current) : next)))
		throw new Error("Sign in again to continue.");
	stopWatch?.();
	stopWatch = next.watch
		? next.watch((changed) => {
				tabsDirty = true;
				const relevant =
					Object.hasOwn(changed, client.accountId) ||
					Object.keys(changed).some((id) => id === client.primary || client.shares.includes(id));
				if (!relevant) return;
				clearTimeout(wsRefreshTimer);
				wsRefreshTimer = window.setTimeout(() => {
					if (
						document.hidden ||
						loading ||
						updating ||
						switching ||
						isComposing() ||
						selected.size ||
						document.querySelector("dialog[open]")
					)
						return;
					if (reading) {
						refreshUnread();
						return;
					}
					void reload();
				}, 400);
			})
		: null;
	resume(first || !!removed);
});
function reconcile() {
	if (
		client &&
		!document.hidden &&
		!reading &&
		!selected.size &&
		!loading &&
		!updating &&
		!isComposing() &&
		!document.querySelector("dialog[open]") &&
		Date.now() - lastLoad > 30000
	)
		refresh();
}
window.setInterval(reconcile, 45000);
document.addEventListener("visibilitychange", reconcile);
