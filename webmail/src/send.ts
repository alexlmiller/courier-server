// SPDX-License-Identifier: AGPL-3.0-only
import type { Client } from "./client.js";
import { senders } from "./transport.js";
import type { Address, Attachment, Email, Identity } from "./types.js";

export type Mode = "new" | "reply" | "all" | "forward" | "draft";
export interface Draft {
	identity: Identity;
	to: Address[];
	cc: Address[];
	bcc: Address[];
	subject: string;
	text: string;
	html?: string;
	attachments: Attachment[];
	inReplyTo: string[];
	references: string[];
}

type Mail = Pick<Client, "call" | "has" | "senderAccess" | "sharedDraftKey" | "draftEdits">;
type Failure = { type: string; description?: string };
type Created = { id: string; sendAt: string; undoStatus: string };
type Result = {
	newState: string;
	created?: Record<string, Created>;
	notCreated?: Record<string, Failure>;
	destroyed?: string[];
	updated?: Record<string, unknown>;
	notUpdated?: Record<string, Failure>;
};

// Never interpolate a server-supplied display name into an editable recipient list. An
// address from a header must round-trip as one address, even if that header was malformed.
const path = /^[^\s<>@,;"\\\p{Cc}]{1,64}@[^\s<>@,;"\\\p{Cc}]{1,255}$/u;
export function addresses(list: Address[]): string {
	if (list.some((a) => !path.test(a.email))) throw new Error("A recipient address is invalid.");
	return list.map((a) => a.email).join(", ");
}

export function recipients(raw: string): Address[] {
	const list = [];
	for (const value of raw.split(/[,;]/)) {
		const entry = value.trim();
		if (!entry) continue;
		const named = /^([^<>@]+)<([^<>]+)>$/.exec(entry);
		const email = named?.[2]?.trim() ?? entry;
		if (!path.test(email)) throw new Error("Check the addresses. Separate recipients with commas.");
		list.push({ email, name: named?.[1]?.trim() || null });
	}
	return list;
}

export function prepare(
	mode: Mode,
	identities: Identity[],
	sentId: string,
	email?: Email,
	text = "",
) {
	const from = email?.from ?? [];
	const to = email?.to ?? [];
	const cc = email?.cc ?? [];
	const mine = !!email?.mailboxIds[sentId];
	const edit = mode === "draft";
	const candidates = mine || edit ? from : [...to, ...cc, ...(email?.bcc ?? [])];
	const match = candidates
		.map((a) => identities.find((i) => i.email.toLowerCase() === a.email.toLowerCase()))
		.find(Boolean);
	const identity = match ?? (edit || mine ? undefined : identities[0]);
	const subject = email?.subject ?? "";
	const initial = {
		identity,
		to: [] as Address[],
		cc: [] as Address[],
		bcc: [] as Address[],
		subject: "",
		text: "",
		quote: "",
		inReplyTo: [] as string[],
		references: [] as string[],
		attachments: [] as Attachment[],
	};
	if (mode === "new" || !email) return initial;
	if (edit)
		return {
			...initial,
			to,
			cc,
			bcc: email.bcc ?? [],
			subject,
			text,
			inReplyTo: email.inReplyTo ?? [],
			references: email.references ?? [],
			attachments: email.attachments ?? [],
		};
	const date = new Date(email.receivedAt).toLocaleString();
	if (mode === "forward") {
		const header = [
			"---------- Forwarded message ---------",
			`From: ${addresses(from)}`,
			`Date: ${date}`,
			`Subject: ${subject}`,
			`To: ${addresses(to)}`,
			...(cc.length ? [`Cc: ${addresses(cc)}`] : []),
		];
		return {
			...initial,
			subject: /^fwd:/i.test(subject) ? subject : `Fwd: ${subject}`,
			text: `\n\n${header.join("\n")}\n\n${text}`,
			attachments: email.attachments ?? [],
		};
	}

	const used = new Set(identities.map((i) => i.email.toLowerCase()));
	const others = (a: Address) => !used.has(a.email.toLowerCase());
	const targets = mine ? to : email.replyTo?.length ? email.replyTo : from;
	let reply = targets.filter(others);
	if (!reply.length) reply = mine ? cc.filter(others) : targets;
	if (!reply.length && mine) reply = to.slice(0, 1);
	for (const a of reply) used.add(a.email.toLowerCase());
	const copies = [];
	if (mode === "all") {
		for (const a of [...to, ...cc]) {
			if (!others(a)) continue;
			used.add(a.email.toLowerCase());
			copies.push(a);
		}
	}
	const ids = email.messageId ?? [];
	return {
		...initial,
		to: reply,
		cc: copies,
		subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
		inReplyTo: ids,
		references: [...(email.references ?? []), ...ids],
		quote: text
			? `\n\nOn ${date}, ${from[0]?.email ?? "someone"} wrote:\n> ${text.replaceAll("\n", "\n> ")}`
			: "",
	};
}

// Match Courier for iPhone and Mac. Versions of one shared draft keep the same
// family in Message-ID so members editing different copies cannot both send.
async function familyKey(id: string, messageId: string | undefined) {
	const match = /^courier\.([a-f0-9]{32})\.[a-f0-9]{12}\.[0-9]+@[^@]+$/.exec(messageId ?? "");
	if (match?.[1]) return match[1];
	const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id));
	return Array.from(new Uint8Array(hash, 0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

const randomId = () => crypto.randomUUID().replaceAll("-", "");

// A different tab or device can submit a draft while it is open here. Check both states.
// Courier uses the EmailSubmission state for its queryState.
async function checkDraft(client: Mail, id: string, draftsId: string) {
	const { list, state } = await client.call<{ list: Email[]; state: string }>("Email/get", {
		ids: [id],
		properties: ["mailboxIds", "keywords", "messageId"],
	});
	if (!list[0]?.keywords.$draft || !list[0].mailboxIds[draftsId])
		throw new Error("This draft moved or was sent elsewhere. Check Sent and Drafts.");
	const { ids, queryState } = await client.call<{
		ids: string[];
		queryState: string;
	}>("EmailSubmission/query", {
		filter: { emailIds: [id] },
		limit: 50,
	});
	if (ids.length) {
		const { list } = await client.call<{ list: { sendState: string }[] }>("EmailSubmission/get", {
			ids,
		});
		if (
			ids.length === 50 ||
			list.length !== ids.length ||
			list.some((s) => !["failed", "canceled"].includes(s.sendState))
		)
			throw new Error("This draft may already have been sent. Check Sent before trying again.");
	}
	return {
		state,
		queryState,
		sharedDraftKey: client.sharedDraftKey ? await familyKey(id, list[0].messageId?.[0]) : undefined,
	};
}

async function remove(client: Mail, id: string, state: string, replacement?: string) {
	const result = await client.call<Result>("Email/set", {
		ifInState: state,
		destroy: [id],
		...(client.draftEdits && replacement ? { draftReplacedBy: { [id]: replacement } } : {}),
	});
	if (!result.destroyed?.includes(id))
		throw new Error("Couldn't remove the old draft. Check Drafts.");
}

export async function discard(client: Mail, id: string, draftsId: string) {
	const { state } = await checkDraft(client, id, draftsId);
	await remove(client, id, state);
}

type SavedDraft = { id: string; files: Attachment[] };

// A state mismatch definitively rejected this one mutation. Recheck the old draft
// before retrying. Never replay a request with an unknown outcome or a submission.
async function retryDraftWrite<T>(
	write: (state?: Awaited<ReturnType<typeof checkDraft>>) => Promise<T>,
	client: Mail,
	draftsId: string,
	previous?: string,
	initial?: Awaited<ReturnType<typeof checkDraft>>,
): Promise<T> {
	let checked = initial;
	for (let attempt = 0; ; attempt++) {
		try {
			return await write(checked);
		} catch (e) {
			if (!previous || attempt >= 2 || (e as Failure)?.type !== "stateMismatch") throw e;
			checked = await checkDraft(client, previous, draftsId);
		}
	}
}

export async function saveDraft(
	client: Mail,
	draftsId: string,
	draft: Draft,
	previous?: string,
	adopt?: (saved: SavedDraft) => void,
) {
	const old = previous ? await checkDraft(client, previous, draftsId) : undefined;
	const { identity, to, cc, bcc, subject, text, html, attachments, inReplyTo, references } = draft;
	const hasHtml = typeof html === "string" && html.trim().length > 0;
	const domain = identity.email.split("@").at(-1);
	const saved = await retryDraftWrite(
		(checked) =>
			client.call<Result>("Email/set", {
				ifInState: checked?.state,
				create: {
					draft: {
						...(client.draftEdits && previous ? { draftReplaces: previous } : {}),
						...(client.sharedDraftKey
							? {
									messageId: [
										`courier.${checked?.sharedDraftKey ?? randomId()}.${randomId().slice(0, 12)}.${Date.now()}@${domain}`,
									],
								}
							: {}),
						mailboxIds: { [draftsId]: true },
						keywords: { $seen: true, $draft: true },
						from: [{ name: identity.name, email: identity.email }],
						to,
						cc,
						bcc,
						subject,
						inReplyTo,
						references,
						textBody: [{ partId: "text", type: "text/plain" }],
						...(hasHtml ? { htmlBody: [{ partId: "html", type: "text/html" }] } : {}),
						bodyValues: hasHtml
							? { text: { value: text }, html: { value: html } }
							: { text: { value: text } },
						attachments: attachments.map(({ blobId, name, type }) => ({
							blobId,
							name,
							type,
							disposition: "attachment",
						})),
					},
				},
			}),
		client,
		draftsId,
		previous,
		old,
	);
	const id = saved.created?.draft?.id;
	if (!id)
		throw new Error(
			saved.notCreated?.draft?.description ??
				saved.notCreated?.draft?.type ??
				"Couldn't save draft.",
		);
	// Each MIME revision owns its part blobIds. Keep the new references before dropping
	// the previous version, so a reopened draft with attachments can be edited again.
	const result = { id, files: attachments };
	try {
		if (attachments.length) {
			const { list } = await client.call<{ list: Email[] }>("Email/get", {
				ids: [id],
				properties: ["attachments"],
			});
			const parts = list[0]?.attachments;
			if (parts?.length !== attachments.length)
				throw new Error("Check the saved attachments in Drafts.");
			result.files = parts;
		}
	} finally {
		// The create committed, even if checking the new attachments failed. Keep the
		// previous MIME revision alive on that path so its blob IDs still work.
		adopt?.(result);
	}
	// JMAP /set can succeed for a destroy and fail for a create in the same request.
	if (previous && old)
		await retryDraftWrite(
			(checked) => remove(client, previous, checked?.state ?? saved.newState, id),
			client,
			draftsId,
			previous,
		);
	return result;
}

export class UnknownSend extends Error {
	constructor() {
		super("This message may or may not have been sent. Check Sent before sending again.");
	}
}

export async function submit(
	client: Mail,
	id: string,
	draftsId: string,
	sentId: string,
	draft: Draft,
	later?: string,
) {
	const rcptTo = [...draft.to, ...draft.cc, ...draft.bcc].map(({ email }) => ({
		email,
	}));
	if (!rcptTo.length) throw new Error("Add a recipient.");
	if (!client.has("submission"))
		throw new Error("You can save drafts but cannot send from this inbox.");
	if (client.senderAccess) {
		const profile = await senders(client);
		if (
			!profile.canSend ||
			!profile.identities.some(
				(i) => i.id === draft.identity.id && i.email === draft.identity.email,
			)
		)
			throw new Error("This sending address is no longer available. Check Drafts.");
	}
	const { queryState, sharedDraftKey } = await checkDraft(client, id, draftsId);
	// A slow upload must not silently turn a scheduled send into immediate delivery.
	if (later !== undefined && !(Date.parse(later) > Date.now()))
		throw new Error("Choose a future date and time.");
	const parameters = later ? { HOLDUNTIL: later } : { HOLDFOR: "10" };
	const send = {
		emailId: id,
		identityId: draft.identity.id,
		...(sharedDraftKey ? { sharedDraftKey } : {}),
		...(client.has("outbound") ? { idempotencyKey: crypto.randomUUID() } : {}),
		envelope: { mailFrom: { email: draft.identity.email, parameters }, rcptTo },
	};
	let result: Result;
	try {
		result = await client.call<Result>("EmailSubmission/set", {
			ifInState: queryState,
			create: { send },
			onSuccessUpdateEmail: {
				"#send": {
					[`mailboxIds/${draftsId}`]: null,
					[`mailboxIds/${sentId}`]: true,
					"keywords/$draft": null,
				},
			},
		});
	} catch (e) {
		const type = (e as Failure)?.type;
		if (type === "stateMismatch") throw new Error("Mail changed. Review the draft before sending.");
		if (
			["invalidArguments", "requestTooLarge", "accountReadOnly", "forbidden", "rateLimit"].includes(
				type,
			)
		)
			throw e;
		throw new UnknownSend();
	}
	if (result.created?.send?.id) return result.created.send;
	const reason = result.notCreated?.send;
	if (!reason || ["serverFail", "serverPartialFail", "serverUnavailable"].includes(reason.type))
		throw new UnknownSend();
	throw new Error(`Saved to Drafts. ${reason.description ?? reason.type}`);
}

export async function cancelSend(client: Mail, id: string, draftsId: string) {
	const result = await client.call<Result>("EmailSubmission/set", {
		update: { [id]: { undoStatus: "canceled" } },
		onSuccessUpdateEmail: {
			[id]: { mailboxIds: { [draftsId]: true }, "keywords/$draft": true },
		},
	});
	if (!Object.hasOwn(result.updated ?? {}, id)) {
		const reason = result.notUpdated?.[id];
		throw new Error(
			reason?.type === "cannotUnsend"
				? "Too late to undo. Check Sent."
				: "Couldn't confirm cancellation. Check Sent.",
		);
	}
}
