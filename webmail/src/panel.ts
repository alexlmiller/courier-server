// SPDX-License-Identifier: AGPL-3.0-only
import type { Client } from "./client.js";
import { avatar, sender } from "./reader.js";
import type { Email, Identity } from "./types.js";
import { button, dateLabel, el } from "./ui.js";

type Open = {
	submissionId: string;
	at: string;
	source: string;
	device?: string;
};
type Submission = { id: string; emailId: string; sentEmailId?: string };
type Item = {
	subject: string | undefined;
	at: string;
	detail: string;
	emailId?: string | undefined;
	threadId?: string | undefined;
};

async function opens(client: Client): Promise<Item[]> {
	const { ids } = await client.call<{ ids: string[] }>("TrackingEvent/query", {
		sort: [{ property: "at", isAscending: false }],
		limit: 100,
	});
	if (!ids.length) return [];
	const { list } = await client.call<{ list: Open[] }>("TrackingEvent/get", {
		ids,
	});
	const events = list.filter((e) => e.source === "client" || e.source === "proxy").slice(0, 15);
	if (!events.length) return [];
	const sent = await client.call<{ list: Submission[] }>("EmailSubmission/get", {
		ids: [...new Set(events.map((e) => e.submissionId))],
		properties: ["id", "emailId", ...(client.has("outbound") ? ["sentEmailId"] : [])],
	});
	const copies = new Map(sent.list.map((s) => [s.id, s.sentEmailId ?? s.emailId]));
	const mail = await client.call<{
		list: Pick<Email, "id" | "threadId" | "subject">[];
	}>("Email/get", {
		ids: [...new Set(copies.values())],
		properties: ["id", "threadId", "subject"],
	});
	const byId = new Map(mail.list.map((e) => [e.id, e]));
	return events.map((e) => {
		const copy = byId.get(copies.get(e.submissionId) ?? "");
		return {
			subject: copy?.subject,
			emailId: copy?.id,
			threadId: copy?.threadId,
			at: e.at,
			detail:
				e.source === "proxy" ? "Image proxy" : e.device ? `Mail app · ${e.device}` : "Mail app",
		};
	});
}

async function recent(client: Client, address: string): Promise<Item[]> {
	const { ids } = await client.call<{ ids: string[] }>("Email/query", {
		filter: {
			operator: "OR",
			conditions: [{ from: address }, { to: address }, { cc: address }],
		},
		collapseThreads: true,
		limit: 15,
	});
	if (!ids.length) return [];
	const { list } = await client.call<{ list: Email[] }>("Email/get", {
		ids,
		properties: ["id", "threadId", "subject", "from", "to", "cc", "receivedAt"],
	});
	// The server's address searches can match prefixes. Only show exact correspondents.
	return list
		.filter((e) =>
			[e.from, e.to, e.cc].some((group) => group?.some((a) => a.email?.toLowerCase() === address)),
		)
		.map((e) => ({
			subject: e.subject,
			emailId: e.id,
			threadId: e.threadId,
			at: e.receivedAt,
			detail: sender(e.from?.[0]),
		}));
}

export function panel(
	client: Client,
	row: Email | undefined,
	senders: Identity[],
	close: () => void,
	search: (query: string) => void,
	openThread?: (emailId: string, threadId: string) => void,
): HTMLElement {
	const title = row ? "Contact" : "Recent opens";
	const view = el(
		"aside",
		"panel",
		el("div", "panel-head", el("h2", "", title), button("Close panel", close, "tiny", "close")),
	);
	view.setAttribute("aria-label", title);
	const results = el("div", "panel-results", "Loading…");
	const find = (field: string, value: string) => {
		search(`${field}:"${value.replaceAll('"', " ")}"`);
	};
	async function load() {
		if (!row) {
			if (!client.has("tracking")) return [];
			view.append(
				el(
					"p",
					"",
					"Image loads suggest a message may have been opened. They can’t tell who read it.",
				),
			);
			return opens(client);
		}
		const mine = new Set(senders.map((s) => s.email.toLowerCase()));
		const contact = [...(row.from ?? []), ...(row.to ?? []), ...(row.cc ?? [])].find(
			(a) => a.email && !mine.has(a.email.toLowerCase()),
		);
		if (!contact) return [];
		const address = contact.email.toLowerCase();
		view.append(
			el(
				"div",
				"panel-person",
				avatar(contact),
				el(
					"div",
					"",
					el("strong", "", sender(contact)),
					...(contact.name ? [el("p", "", contact.email)] : []),
				),
			),
			el(
				"div",
				"panel-actions",
				button("From contact", () => find("from", address), "", "search", "From"),
				button("To contact", () => find("to", address), "", "search", "To"),
			),
			el("h3", "", "Recent mail"),
		);
		return recent(client, address);
	}
	void load()
		.then((items) => {
			results.replaceChildren();
			if (!items.length) results.append(row ? "No recent mail" : "No recent possible opens");
			for (const { subject, at, detail, emailId, threadId } of items) {
				const label = subject || (row ? "(no subject)" : "Tracked message");
				const item =
					emailId && threadId && openThread
						? button(label, () => openThread(emailId, threadId))
						: subject
							? button(subject, () => find("subject", subject))
							: el("div", "", label);
				item.append(el("small", "", el("span", "cut", detail), dateLabel(at)));
				results.append(item);
			}
		})
		.catch(() => {
			results.textContent = "Couldn’t load activity.";
		});
	view.append(results);
	return view;
}
