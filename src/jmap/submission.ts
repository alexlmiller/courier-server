// SPDX-License-Identifier: AGPL-3.0-only
// Identity and EmailSubmission (RFC 8621 sections 6 and 7) on the outbound state machine
// (src/account/outbound.ts).

import { blobFrom, splitPartBlobId } from "../account/blobs";
import { syncIdentities } from "../account/config";
import { singleFrom } from "../account/spam";
import type { Store } from "../account/store";
import {
	type EmailAddress,
	MailcoreError,
	PARSE_VERSION,
	type ParsedEmail,
	parseOutbound,
} from "../mailcore";
import { newToken } from "../tracking";
import type { AiRunFn } from "../triage/digest";
import { newId } from "../util/ids";
import { changesFor, checkIfInState } from "./changes";
import { destroyEmailRow, type MailContext, updateEmail, utf8Length } from "./mail";
import { byParent, ParentReads, tooLarge } from "./parents";
import {
	type Args,
	getIds,
	MethodError,
	own,
	pagedQuery,
	resultMap,
	type SetError,
	sortArgs,
} from "./protocol";

/** Longest FUTURERELEASE hold we accept, in seconds (advertised as maxDelayedSend). */
export const MAX_DELAYED_SEND = 30 * 24 * 3600;

export interface SubmissionContext extends MailContext {
	allowedSenders: string[];
	/** False in shadow mode: EmailSubmission/set create returns forbiddenToSend. */
	sendEnabled: boolean;
	/** Called after a send job is scheduled, to re-arm the alarm. */
	scheduled: () => void;
	/** TRACKING_HMAC_KEY is set: `track: true` is honored (docs/extensions/tracking.md). */
	trackingEnabled?: boolean;
	/** The request's `using` has the tracking capability: `track` and `trackingState` exist. */
	trackingUsing?: boolean;
	/** Optional Workers AI binding for MarketingDigest/generate and contextual split preview. */
	ai?: AiRunFn | undefined;
	/** Optional override for the Workers AI contextual split classification model. */
	triageAiModel?: string | undefined;
}

// ---------------------------------------------------------------------------------------------
// Identity

function identityObject(row: Record<string, string | number | null>): Args {
	return {
		id: row.id,
		name: row.name,
		email: row.email,
		replyTo: row.reply_to ? JSON.parse(row.reply_to as string) : null,
		bcc: row.bcc ? JSON.parse(row.bcc as string) : null,
		textSignature: row.text_signature,
		htmlSignature: row.html_signature,
		mayDelete: true,
	};
}

export function ensureIdentities(store: Store, allowed: string[]): void {
	if (!store.policy.senders && store.one("SELECT 1 AS x FROM identity LIMIT 1")) return;
	syncIdentities(store, allowed);
}

// Identity/get includes historical identities. Only this ordered subset can be used for new mail.
export function senderGet(ctx: SubmissionContext): Args {
	const { store, allowedSenders } = ctx;
	const list = store
		.all("SELECT * FROM identity ORDER BY rowid")
		.filter((row) => allowedSenders.includes(String(row.email).toLowerCase()))
		.map(identityObject);
	return {
		accountId: store.accountId,
		list,
		sendEnabled: ctx.sendEnabled,
		addresses: allowedSenders,
		primary: allowedSenders[0] ?? null,
		granted: store.policy.senders?.() ?? allowedSenders,
	};
}

export function identityGet(ctx: SubmissionContext, args: Args): Args {
	const { store } = ctx;
	const rows = getIds(args, (limit) =>
		store
			.all<{ id: string }>("SELECT id FROM identity ORDER BY rowid LIMIT ?", limit)
			.map((r) => r.id),
	).map((id) => store.one("SELECT * FROM identity WHERE id = ?", id) ?? { id, missing: 1 });
	const list = rows.filter((r) => !r.missing).map(identityObject);
	const notFound = rows.filter((r) => r.missing).map((r) => r.id);
	return { accountId: store.accountId, state: store.state("Identity"), list, notFound };
}

export function identityChanges(ctx: SubmissionContext, args: Args): Args {
	return { accountId: ctx.store.accountId, ...changesFor(ctx.store, "Identity", args) };
}

/** EmailAddress[] or null (RFC 8621 section 4.1.2.3). */
function addressList(v: unknown): boolean {
	return (
		v === null ||
		(Array.isArray(v) &&
			v.every(
				(a) =>
					!!a &&
					typeof a === "object" &&
					typeof (a as Args).email === "string" &&
					((a as Args).name === undefined ||
						(a as Args).name === null ||
						typeof (a as Args).name === "string"),
			))
	);
}

/**
 * Properties of an Identity create or update that are unknown, server-set, immutable (email on
 * update) or of the wrong type (RFC 8621 section 6).
 */
function badIdentityProps(v: Args, create: boolean): string[] {
	if (!v || typeof v !== "object") return ["*"];
	const bad: string[] = [];
	for (const [k, val] of Object.entries(v)) {
		switch (k) {
			case "email":
				if (!create) bad.push(k);
				break;
			case "name":
			case "textSignature":
			case "htmlSignature":
				if (typeof val !== "string") bad.push(k);
				break;
			case "replyTo":
			case "bcc":
				if (!addressList(val)) bad.push(k);
				break;
			default:
				bad.push(k);
		}
	}
	return bad;
}

export function identitySet(ctx: SubmissionContext, args: Args): Args {
	const { store } = ctx;
	checkIfInState(store, "Identity", args);
	const oldState = store.state("Identity");
	const created: Args = resultMap();
	const notCreated: Record<string, SetError> = resultMap();
	const updated: Args = resultMap();
	const notUpdated: Record<string, SetError> = resultMap();
	const destroyed: string[] = [];
	const notDestroyed: Record<string, SetError> = resultMap();
	const allowed = (email: string) => ctx.allowedSenders.includes(email.toLowerCase());
	store.tx(() => {
		for (const [cid, v] of Object.entries((args.create ?? {}) as Record<string, Args>)) {
			const bad = badIdentityProps(v, true);
			if (bad.length) {
				notCreated[cid] = { type: "invalidProperties", properties: bad };
				continue;
			}
			if (typeof v.email !== "string" || !allowed(v.email)) {
				notCreated[cid] = { type: "forbiddenFrom" };
				continue;
			}
			const id = newId("i");
			store.run(
				"INSERT INTO identity (id, name, email, reply_to, bcc, text_signature, html_signature) VALUES (?, ?, ?, ?, ?, ?, ?)",
				id,
				typeof v.name === "string" ? v.name : "",
				v.email.toLowerCase(),
				v.replyTo ? JSON.stringify(v.replyTo) : null,
				v.bcc ? JSON.stringify(v.bcc) : null,
				typeof v.textSignature === "string" ? v.textSignature : "",
				typeof v.htmlSignature === "string" ? v.htmlSignature : "",
			);
			store.change("Identity", id, "c");
			created[cid] = { id, mayDelete: true };
		}
		for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Args>)) {
			if (!store.one("SELECT 1 AS x FROM identity WHERE id = ?", id)) {
				notUpdated[id] = { type: "notFound" };
				continue;
			}
			const bad = badIdentityProps(patch, false);
			if (bad.length) {
				notUpdated[id] = { type: "invalidProperties", properties: bad };
				continue;
			}
			const cols: Record<string, string> = {
				name: "name",
				textSignature: "text_signature",
				htmlSignature: "html_signature",
			};
			for (const [k, col] of Object.entries(cols)) {
				if (typeof patch[k] === "string")
					store.run(`UPDATE identity SET ${col} = ? WHERE id = ?`, patch[k] as string, id);
			}
			if ("replyTo" in patch)
				store.run(
					"UPDATE identity SET reply_to = ? WHERE id = ?",
					patch.replyTo ? JSON.stringify(patch.replyTo) : null,
					id,
				);
			if ("bcc" in patch)
				store.run(
					"UPDATE identity SET bcc = ? WHERE id = ?",
					patch.bcc ? JSON.stringify(patch.bcc) : null,
					id,
				);
			store.change("Identity", id, "u");
			updated[id] = null;
		}
		for (const id of (args.destroy ?? []) as string[]) {
			if (!store.one("SELECT 1 AS x FROM identity WHERE id = ?", id)) {
				notDestroyed[id] = { type: "notFound" };
				continue;
			}
			store.run("DELETE FROM identity WHERE id = ?", id);
			const seq = store.change("Identity", id, "d");
			store.tombstone("Identity", id, null, seq);
			destroyed.push(id);
		}
	});
	return {
		accountId: store.accountId,
		oldState,
		newState: store.state("Identity"),
		created,
		updated,
		destroyed,
		notCreated,
		notUpdated,
		notDestroyed,
	};
}

// ---------------------------------------------------------------------------------------------
// EmailSubmission

interface Envelope {
	mailFrom: { email: string; parameters: Record<string, string | null> | null };
	rcptTo: { email: string; parameters: Record<string, string | null> | null }[];
}

type OutboxRow = {
	id: string;
	email_id: string;
	identity_id: string;
	blob_id: string;
	envelope: string;
	thread_id: string;
	send_at: number;
	state: string;
	created_at: number;
	cf_message_id: string | null;
	error: string | null;
	sent_copy_id: string | null;
	idempotency_key: string | null;
	track: number;
	tracking_token: string | null;
	tracking_state: string | null;
	hidden: number;
};

function undoStatus(state: string): string {
	if (state === "queued" || state === "held") return "pending";
	if (state === "canceled") return "canceled";
	return "final";
}

function submissionObject(store: Store, row: OutboxRow, tracking = false): Args {
	const recipients = store.all<{ rcpt: string; state: string; smtp_reply: string | null }>(
		"SELECT rcpt, state, smtp_reply FROM recipient_status WHERE submission_id = ?",
		row.id,
	);
	const delivered = (s: string) =>
		s === "delivered"
			? "yes"
			: s === "failed" || s === "bounced"
				? "no"
				: s === "queued"
					? "queued"
					: "unknown";
	return {
		id: row.id,
		identityId: row.identity_id,
		emailId: row.email_id,
		threadId: row.thread_id,
		envelope: JSON.parse(row.envelope),
		sendAt: new Date(row.send_at).toISOString().replace(/\.\d{3}Z$/, "Z"),
		undoStatus: undoStatus(row.state),
		deliveryStatus: Object.fromEntries(
			recipients.map((r) => [
				r.rcpt,
				{ smtpReply: r.smtp_reply ?? "", delivered: delivered(r.state), displayed: "unknown" },
			]),
		),
		dsnBlobIds: [],
		mdnBlobIds: [],
		// Vendor properties (docs/extensions/outbound.md).
		sendState: row.state,
		sendError: row.error,
		sentEmailId: row.sent_copy_id ?? null,
		idempotencyKey: row.idempotency_key ?? null,
		// docs/extensions/tracking.md, only for a request that uses the capability.
		...(tracking
			? {
					track: row.track === 1,
					// A submission whose tracking was stopped keeps the state its events reached.
					trackingState:
						row.track === 1
							? (row.tracking_state ?? "noSignal")
							: (row.tracking_state ?? "notTracked"),
				}
			: {}),
	};
}

export function submissionGet(ctx: SubmissionContext, args: Args): Args {
	const { store } = ctx;
	const wanted = getIds(args, (limit) =>
		store
			.all<{ id: string }>("SELECT id FROM outbox WHERE hidden = 0 ORDER BY rowid LIMIT ?", limit)
			.map((r) => r.id),
	);
	const list: Args[] = [];
	const notFound: string[] = [];
	for (const id of wanted) {
		const row = store.one<OutboxRow>("SELECT * FROM outbox WHERE id = ? AND hidden = 0", id);
		if (row) list.push(submissionObject(store, row, !!ctx.trackingUsing));
		else notFound.push(id);
	}
	return { accountId: store.accountId, state: store.state("EmailSubmission"), list, notFound };
}

export function submissionChanges(ctx: SubmissionContext, args: Args): Args {
	return { accountId: ctx.store.accountId, ...changesFor(ctx.store, "EmailSubmission", args) };
}

/** EmailSubmission/query sort properties (RFC 8621 section 7.3) and their columns. */
const SUBMISSION_SORT: Record<string, string> = {
	emailId: "email_id",
	threadId: "thread_id",
	sentAt: "send_at",
};

const UNDO_STATES: Record<string, string[]> = {
	pending: ["queued", "held"],
	canceled: ["canceled"],
	final: ["sending", "accepted", "failed", "unknown"],
};

const SUBMISSION_FILTERS = new Set([
	"identityIds",
	"emailIds",
	"threadIds",
	"undoStatus",
	"before",
	"after",
]);

export function submissionQuery(ctx: SubmissionContext, args: Args): Args {
	const { store } = ctx;
	const filter = (args.filter ?? {}) as Args;
	const where: string[] = ["hidden = 0"];
	const params: (string | number)[] = [];
	const inList = (column: string, ids: string[]) => {
		where.push(`${column} IN (${ids.map(() => "?").join(",") || "''"})`);
		params.push(...ids);
	};
	// dispatch.ts checkShapes checked the value types (RFC 8621 section 7.3). Every key is checked
	// before a null value is skipped.
	for (const k of Object.keys(filter))
		if (!SUBMISSION_FILTERS.has(k)) throw new MethodError("unsupportedFilter", k);
	for (const [k, v] of Object.entries(filter)) {
		if (v === undefined || v === null) continue;
		switch (k) {
			case "identityIds":
				inList("identity_id", v as string[]);
				break;
			case "emailIds":
				inList("email_id", v as string[]);
				break;
			case "threadIds":
				inList("thread_id", v as string[]);
				break;
			case "undoStatus": {
				const states = own(UNDO_STATES, v as string);
				if (!states) throw new MethodError("invalidArguments", "filter undoStatus");
				inList("state", states);
				break;
			}
			case "before":
			case "after": {
				const t = Date.parse(v as string);
				if (Number.isNaN(t)) throw new MethodError("invalidArguments", `filter ${k}`);
				where.push(k === "before" ? "send_at < ?" : "send_at >= ?");
				params.push(t);
				break;
			}
			default:
				throw new MethodError("unsupportedFilter", k);
		}
	}
	const sorts = sortArgs(args, Object.keys(SUBMISSION_SORT));
	// Newest send time first without a sort.
	const order = sorts.length
		? sorts
				.map((c) => `${SUBMISSION_SORT[c.property]} ${c.isAscending ? "ASC" : "DESC"}`)
				.join(", ")
		: "send_at DESC";
	const cond = where.length ? `WHERE ${where.join(" AND ")}` : "";
	const page = pagedQuery(
		args,
		() => store.one<{ n: number }>(`SELECT COUNT(*) AS n FROM outbox ${cond}`, ...params)?.n ?? 0,
		(limit, offset) =>
			store
				.all<{ id: string }>(
					`SELECT id FROM outbox ${cond} ORDER BY ${order}, id DESC LIMIT ? OFFSET ?`,
					...params,
					limit,
					offset,
				)
				.map((r) => r.id),
	);
	return {
		accountId: store.accountId,
		queryState: store.state("EmailSubmission"),
		canCalculateChanges: false,
		...page,
	};
}

/**
 * Reads FUTURERELEASE parameters (RFC 4865) into a release time. Parameter names are
 * case-insensitive (RFC 5321 section 4.1.2): one HOLDFOR or HOLDUNTIL at most, with a value.
 */
export function releaseTime(envelope: Envelope, now: number): number | SetError {
	const params = envelope.mailFrom.parameters ?? {};
	const hold = Object.entries(params).filter(([k]) => /^hold(for|until)$/i.test(k));
	if (hold.length > 1)
		return {
			type: "invalidProperties",
			properties: ["envelope"],
			description: "one HOLDFOR or HOLDUNTIL",
		};
	const [name, value] = hold[0] ?? [];
	if (name !== undefined && typeof value !== "string")
		return {
			type: "invalidProperties",
			properties: ["envelope"],
			description: `${name.toUpperCase()} needs a value`,
		};
	const holdFor = name?.toUpperCase() === "HOLDFOR" ? value : undefined;
	const holdUntil = name?.toUpperCase() === "HOLDUNTIL" ? value : undefined;
	const has = (v: string | null | undefined) => v !== undefined && v !== null;
	if (has(holdFor)) {
		const s = /^\d{1,10}$/.test(holdFor as string) ? Number(holdFor) : Number.NaN;
		if (!Number.isInteger(s) || s < 0 || s > MAX_DELAYED_SEND)
			return { type: "invalidProperties", properties: ["envelope"], description: "HOLDFOR" };
		return now + s * 1000;
	}
	if (has(holdUntil)) {
		const t = Date.parse(holdUntil as string);
		if (Number.isNaN(t) || t - now > MAX_DELAYED_SEND * 1000)
			return { type: "invalidProperties", properties: ["envelope"], description: "HOLDUNTIL" };
		return Math.max(now, t);
	}
	return now;
}

/** An envelope address: a path SMTP can carry (no brackets, spaces or controls). */
const ENVELOPE_ADDRESS = /^[^\s<>@\p{Cc}]{1,64}@[^\s<>@\p{Cc}]{1,255}$/u;

/**
 * A client envelope with the shape RFC 8621 section 7 gives it, or null. Every address must be
 * a valid path; `rcptTo` keeps the first of addresses that differ only in case.
 */
export function validEnvelope(v: unknown): Envelope | null {
	const obj = (x: unknown): x is Record<string, unknown> =>
		!!x && typeof x === "object" && !Array.isArray(x);
	const params = (p: unknown) =>
		p === undefined ||
		p === null ||
		(obj(p) && Object.values(p).every((x) => x === null || typeof x === "string"));
	const address = (a: unknown) =>
		obj(a) && typeof a.email === "string" && ENVELOPE_ADDRESS.test(a.email) && params(a.parameters);
	if (!obj(v) || !address(v.mailFrom) || !Array.isArray(v.rcptTo) || !v.rcptTo.every(address))
		return null;
	const env = v as unknown as Envelope;
	const seen = new Set<string>();
	const rcptTo = env.rcptTo.filter((r) => {
		const k = r.email.toLowerCase();
		if (seen.has(k)) return false;
		seen.add(k);
		return true;
	});
	return { ...env, rcptTo };
}

/**
 * The From check of a create: one From field with one address (account/spam.ts singleFrom), and
 * a send-as address.
 */
export function fromError(
	parsed: Parameters<typeof singleFrom>[0],
	allowed: string[],
): SetError | null {
	const from = singleFrom(parsed);
	if (!from)
		return {
			type: "invalidEmail",
			properties: ["from"],
			description: "exactly one From field with one address",
		};
	if (!allowed.includes(from)) return { type: "forbiddenFrom" };
	return null;
}

/** Why a message whose parse isn't `rebuildable` can't be sent (outbound.ts rebuilds it). */
export const NOT_REBUILDABLE =
	"the message has a structure, body parts, addresses or a subject sending can't carry whole (a signed or encrypted message, text and HTML bodies that aren't alternatives, more than one Reply-To)";

/** The envelope sender check of a create: a send-as address, and the From address. */
export function mailFromError(
	envelope: Envelope,
	parsed: Pick<ParsedEmail, "from">,
	allowed: string[],
): SetError | null {
	const mailFrom = envelope.mailFrom.email.toLowerCase();
	if (!allowed.includes(mailFrom)) return { type: "forbiddenMailFrom" };
	// The envelope sender is the From address, so bounces and SPF/DMARC alignment match it.
	if (mailFrom !== parsed.from?.[0]?.email?.toLowerCase())
		return {
			type: "forbiddenMailFrom",
			description: "envelope mailFrom must be the From address",
		};
	return null;
}

/**
 * The To and Cc addresses that are also envelope recipients: who sees the message as addressed
 * to them. Empty for a Bcc-only send, which goes out without To and gets no tracking image.
 */
export function visibleRecipients(
	parsed: Pick<ParsedEmail, "to" | "cc">,
	envelope: Envelope,
): EmailAddress[] {
	const rcpt = new Set(envelope.rcptTo.map((r) => r.email.toLowerCase()));
	return [...(parsed.to ?? []), ...(parsed.cc ?? [])].filter((a) =>
		rcpt.has(a.email.toLowerCase()),
	);
}

/**
 * The envelope from the To, Cc and Bcc headers (RFC 8621 section 7), or `invalidRecipients` when
 * an address can't be an SMTP path.
 */
function defaultEnvelope(
	identityEmail: string,
	parsed: Pick<ParsedEmail, "to" | "cc" | "bcc">,
): Envelope | SetError {
	const rcpts = new Map<string, true>();
	for (const a of [...(parsed.to ?? []), ...(parsed.cc ?? []), ...(parsed.bcc ?? [])])
		rcpts.set(a.email.toLowerCase(), true);
	const bad = [...rcpts.keys()].filter((e) => !ENVELOPE_ADDRESS.test(e));
	if (bad.length) return { type: "invalidRecipients", invalidRecipients: bad.slice(0, 50) };
	if (!ENVELOPE_ADDRESS.test(identityEmail))
		return { type: "forbiddenMailFrom", description: "the identity's address isn't a valid path" };
	return {
		mailFrom: { email: identityEmail, parameters: null },
		rcptTo: [...rcpts.keys()].map((email) => ({ email, parameters: null })),
	};
}

/** Idempotency aliases a create may claim with its key (docs/extensions/outbound.md). */
export const MAX_IDEMPOTENCY_ALIASES = 4;

/** `idempotencyAliases`: absent, or up to MAX_IDEMPOTENCY_ALIASES keys of 1 to 128 characters. */
function aliasesOf(v: unknown): string[] | null {
	if (v === undefined || v === null) return [];
	if (!Array.isArray(v) || v.length > MAX_IDEMPOTENCY_ALIASES) return null;
	return v.every((k) => typeof k === "string" && k.length >= 1 && k.length <= 128)
		? (v as string[])
		: null;
}

export interface SubmissionSetResult {
	response: Args;
	/** The implicit Email/set response for onSuccess* (RFC 8621 section 7.5), if any. */
	emailSet: Args | null;
}

/**
 * True when a stored parse can't answer the create checks whole: the budget cut a list (so
 * recipients, parts or From addresses may be missing), or another mailcore PARSE_VERSION made it
 * (an older one may say `rebuildable` for a structure sending can't carry, or lack `fromCount`).
 */
export function needsFullParse(parsed: ParsedEmail): boolean {
	return (
		parsed.parseVersion !== PARSE_VERSION ||
		parsed.truncated !== false ||
		typeof parsed.rebuildable !== "boolean" ||
		typeof parsed.fromCount !== "number"
	);
}

/** Most message bytes one EmailSubmission/set reads from R2 for the create checks. */
export const MAX_SET_BLOB_BYTES = 32_000_000;

/** Most bytes of create checks (sendChecks) one EmailSubmission/set holds (the first always). */
export const MAX_SET_CHECK_BYTES = 8_000_000;

/**
 * What the create checks read of a parse: the From counts and addresses, the recipients'
 * addresses (no display names), `rebuildable`, and whether an HTML body part is text/html
 * (tracking). Nothing else is kept, so the checks held until the transaction stay small.
 */
export type SendChecks = Pick<
	ParsedEmail,
	| "from"
	| "to"
	| "cc"
	| "bcc"
	| "fromCount"
	| "fromAddresses"
	| "headers"
	| "headersTruncated"
	| "truncated"
	| "rebuildable"
> & { html: boolean };

/** Addresses without their display names, which no create check reads. */
function bare<T extends { email: string }[] | null | undefined>(list: T): T {
	return (list?.map((a) => ({ name: null, email: a.email })) ?? list) as T;
}

/** The create checks of a parse. */
export function sendChecks(p: ParsedEmail): SendChecks {
	return {
		from: bare(p.from),
		to: bare(p.to),
		cc: bare(p.cc),
		bcc: bare(p.bcc),
		fromCount: p.fromCount,
		...(p.fromAddresses === undefined ? {} : { fromAddresses: p.fromAddresses }),
		...(p.truncated === undefined ? {} : { truncated: p.truncated }),
		...(p.rebuildable === undefined ? {} : { rebuildable: p.rebuildable }),
		// singleFrom reads the header fields only without fromCount, which every parse the
		// checks trust has (needsFullParse).
		headers: typeof p.fromCount === "number" ? [] : p.headers,
		headersTruncated: typeof p.fromCount === "number" ? true : p.headersTruncated,
		html: p.htmlBody.some((id) => p.parts.find((x) => x.partId === id)?.type === "text/html"),
	};
}

/** UTF-8 bytes a SendChecks holds, for MAX_SET_CHECK_BYTES. */
function checksBytes(c: SendChecks): number {
	let n = 64;
	for (const list of [c.from, c.to, c.cc, c.bcc])
		for (const a of list ?? []) n += 16 + utf8Length(a.email);
	for (const [k, v] of c.headers) n += utf8Length(k) + utf8Length(v);
	return n;
}

/** The idempotency key or an alias of a create is in the ledger: the create repeats a submission. */
function repeatsSubmission(store: Store, v: Args): boolean {
	if (typeof v.idempotencyKey !== "string") return false;
	const aliases = aliasesOf(v.idempotencyAliases) ?? [];
	return [v.idempotencyKey, ...aliases].some(
		(k) => !!store.one("SELECT 1 AS x FROM idempotency WHERE key = ?", k),
	);
}

/**
 * The checks of each create whose email's stored parse needsFullParse, by blob id: the message
 * read from R2 and parsed whole (parseOutbound), keeping its sendChecks. null when the blob is
 * missing or doesn't parse. Read before the transaction, since R2 is async. Emails that share a
 * blob share one parse, and emails that are parts of one message share one read of it: every
 * message is charged before the first read. A create whose key the ledger holds already repeats a
 * submission and is skipped (the transaction looks it up again).
 */
async function fullParses(
	ctx: SubmissionContext,
	args: Args,
): Promise<Map<string, SendChecks | null>> {
	const out = new Map<string, SendChecks | null>();
	const creates = args.create && typeof args.create === "object" ? Object.values(args.create) : [];
	const wanted = new Map<string, number>();
	for (const v of creates as Args[]) {
		const emailId = v && typeof v === "object" ? v.emailId : undefined;
		if (typeof emailId !== "string" || repeatsSubmission(ctx.store, v)) continue;
		const row = ctx.store.one<{ blob_id: string; parsed: string; size: number }>(
			"SELECT blob_id, parsed, size FROM email WHERE id = ?",
			emailId,
		);
		if (!row || wanted.has(row.blob_id)) continue;
		if (!needsFullParse(JSON.parse(row.parsed) as ParsedEmail)) continue;
		wanted.set(row.blob_id, row.size);
	}
	// Each message is read whole, so one call reads at most MAX_SET_BLOB_BYTES (the first always).
	// Submit fewer creates per call to send more.
	const reads = new ParentReads(
		ctx.bucket,
		MAX_SET_BLOB_BYTES,
		tooLarge("messages", MAX_SET_BLOB_BYTES, "submit fewer"),
	);
	for (const [blobId, size] of wanted)
		await reads.charge(blobId, splitPartBlobId(blobId) ? undefined : size);
	let held = 0;
	for (const blobId of byParent(wanted.keys(), (b) => b).flat()) {
		const message = await reads.read(blobId);
		let checks: SendChecks | null = null;
		try {
			const raw = message && blobFrom(message, blobId);
			checks = raw ? sendChecks(parseOutbound(raw)) : null;
		} catch (e) {
			if (!(e instanceof MailcoreError)) throw e;
		}
		if (checks) {
			held += checksBytes(checks);
			if (held > MAX_SET_CHECK_BYTES && out.size > 0)
				throw new MethodError(
					"requestTooLarge",
					`message checks over ${MAX_SET_CHECK_BYTES} bytes in one call; submit fewer`,
				);
		}
		out.set(blobId, checks);
	}
	reads.release();
	return out;
}

export async function submissionSet(
	ctx: SubmissionContext,
	args: Args,
): Promise<SubmissionSetResult> {
	const { store } = ctx;
	checkIfInState(store, "EmailSubmission", args);
	const full = await fullParses(ctx, args);
	// R2 reads may have let other requests run: the state is checked again in the transaction.
	let oldState = store.state("EmailSubmission");
	let oldEmailState = store.state("Email");
	const created: Args = resultMap();
	const notCreated: Record<string, SetError> = resultMap();
	const updated: Args = resultMap();
	const notUpdated: Record<string, SetError> = resultMap();
	const destroyed: string[] = [];
	const notDestroyed: Record<string, SetError> = resultMap();
	const createdIds = new Map<string, string>();
	const repeated = new Set<string>();
	/** Submissions this request created: a second create with the same key repeats them. */
	const fresh = new Set<string>();
	const emailUpdated: Args = {};
	const emailNotUpdated: Record<string, SetError> = {};
	const emailDestroyed: string[] = [];
	const emailNotDestroyed: Record<string, SetError> = {};
	let anyOnSuccess = false;
	const now = Date.now();

	store.tx(() => {
		checkIfInState(store, "EmailSubmission", args);
		oldState = store.state("EmailSubmission");
		oldEmailState = store.state("Email");
		for (const [cid, v] of Object.entries((args.create ?? {}) as Record<string, Args>)) {
			const key = v.idempotencyKey;
			const aliases = aliasesOf(v.idempotencyAliases);
			if (aliases === null || (aliases.length && typeof key !== "string")) {
				notCreated[cid] = { type: "invalidProperties", properties: ["idempotencyAliases"] };
				continue;
			}
			if (key !== undefined && key !== null) {
				if (typeof key !== "string" || key.length < 1 || key.length > 128) {
					notCreated[cid] = { type: "invalidProperties", properties: ["idempotencyKey"] };
					continue;
				}
				// A repeat returns the original submission and sends nothing. It also skips
				// onSuccess*, which ran with the original.
				// The ledger outlives the submission: a destroyed submission's key still matches.
				// An alias matches like the key, in this transaction, so two creates whose alias
				// sets overlap can't both send.
				let prior: { submission_id: string; thread_id: string; send_at: number } | undefined;
				for (const k of [key, ...aliases]) {
					prior = store.one<{ submission_id: string; thread_id: string; send_at: number }>(
						"SELECT submission_id, thread_id, send_at FROM idempotency WHERE key = ?",
						k,
					);
					if (prior) break;
				}
				if (prior) {
					// A destroyed submission (deleted, or hidden while its Sent copy is written) is
					// reported as destroyed.
					const row = store.one<Pick<OutboxRow, "state" | "track" | "tracking_state">>(
						"SELECT state, track, tracking_state FROM outbox WHERE id = ? AND hidden = 0",
						prior.submission_id,
					);
					createdIds.set(`#${cid}`, prior.submission_id);
					// The create that won the key in this request still runs its onSuccess*.
					if (!fresh.has(prior.submission_id)) repeated.add(prior.submission_id);
					const track = row?.track === 1;
					created[cid] = {
						id: prior.submission_id,
						sendAt: new Date(prior.send_at).toISOString().replace(/\.\d{3}Z$/, "Z"),
						// A destroyed submission was terminal when it was destroyed.
						undoStatus: row ? undoStatus(row.state) : "final",
						threadId: prior.thread_id,
						// A destroyed submission has no events left: it reports notTracked.
						...(ctx.trackingUsing
							? {
									track,
									trackingState: track ? (row?.tracking_state ?? "noSignal") : "notTracked",
								}
							: {}),
					};
					continue;
				}
			}
			if (v.track !== undefined && (typeof v.track !== "boolean" || !ctx.trackingUsing)) {
				notCreated[cid] = { type: "invalidProperties", properties: ["track"] };
				continue;
			}
			if (!ctx.sendEnabled) {
				notCreated[cid] = { type: "forbiddenToSend", description: "Sending is off (SEND_ENABLED)" };
				continue;
			}
			// A shared draft can fork into two Email IDs on different devices. An intent's
			// own idempotency key replays above. A competing intent must never look successful.
			let claim: string | undefined;
			if (store.policy.shared && v.sharedDraftKey !== undefined) {
				if (typeof v.sharedDraftKey !== "string" || !/^[a-f0-9]{32}$/.test(v.sharedDraftKey)) {
					notCreated[cid] = { type: "invalidProperties", properties: ["sharedDraftKey"] };
					continue;
				}
				// Outside the 128-character namespace of client keys. The ledger survives
				// submission deletion, so a missing submission is still a completed claim.
				claim = "shared-draft:".padEnd(128, ":") + v.sharedDraftKey;
				const prior = store.one<{ state: string | null }>(
					"SELECT o.state FROM idempotency i LEFT JOIN outbox o ON o.id=i.submission_id WHERE i.key=?",
					claim,
				);
				if (prior && prior.state !== "failed" && prior.state !== "canceled") {
					notCreated[cid] = {
						type: "invalidEmail",
						description: "Another member submitted a version of this shared draft",
					};
					continue;
				}
			}
			if (
				store.policy.shared &&
				typeof v.emailId === "string" &&
				store.one(
					"SELECT id FROM outbox WHERE email_id=? AND state NOT IN ('failed','canceled') LIMIT 1",
					v.emailId,
				)
			) {
				notCreated[cid] = {
					type: "invalidEmail",
					description: "This shared draft already has a submission",
				};
				continue;
			}
			const identity =
				typeof v.identityId === "string"
					? store.one<{ email: string }>("SELECT email FROM identity WHERE id = ?", v.identityId)
					: null;
			if (!identity) {
				notCreated[cid] = { type: "invalidProperties", properties: ["identityId"] };
				continue;
			}
			const email =
				typeof v.emailId === "string"
					? store.one<{ blob_id: string; thread_id: string; parsed: string }>(
							"SELECT blob_id, thread_id, parsed FROM email WHERE id = ?",
							v.emailId,
						)
					: null;
			if (!email) {
				notCreated[cid] = { type: "invalidProperties", properties: ["emailId"] };
				continue;
			}
			// Every check below reads a whole parse: the stored one, or the message parsed again
			// (fullParses) when the stored one was cut or is too old to say.
			const stored = JSON.parse(email.parsed) as ParsedEmail;
			let parsed: SendChecks;
			if (needsFullParse(stored)) {
				const whole = full.get(email.blob_id);
				if (!whole) {
					notCreated[cid] = { type: "invalidEmail", description: "the message can't be read" };
					continue;
				}
				parsed = whole;
			} else parsed = sendChecks(stored);
			const badFrom = fromError(parsed, ctx.allowedSenders);
			if (badFrom) {
				notCreated[cid] = badFrom;
				continue;
			}
			// Refused before it is queued and before onSuccess* runs, so the draft stays.
			if (parsed.rebuildable !== true) {
				notCreated[cid] = { type: "invalidEmail", description: NOT_REBUILDABLE };
				continue;
			}
			const given =
				v.envelope === undefined || v.envelope === null ? null : validEnvelope(v.envelope);
			if (v.envelope !== undefined && v.envelope !== null && !given) {
				notCreated[cid] = { type: "invalidProperties", properties: ["envelope"] };
				continue;
			}
			const envelope = given ?? defaultEnvelope(identity.email, parsed);
			if ("type" in envelope) {
				notCreated[cid] = envelope;
				continue;
			}
			if (!envelope.rcptTo.length) {
				notCreated[cid] = { type: "noRecipients" };
				continue;
			}
			if (envelope.rcptTo.length > 50) {
				notCreated[cid] = { type: "tooManyRecipients", maxRecipients: 50 };
				continue;
			}
			const badMailFrom = mailFromError(envelope, parsed, ctx.allowedSenders);
			if (badMailFrom) {
				notCreated[cid] = badMailFrom;
				continue;
			}
			const sendAt = releaseTime(envelope, now);
			if (typeof sendAt !== "number") {
				notCreated[cid] = sendAt;
				continue;
			}
			const id = newId("s");
			// Only an HTML message with a visible recipient carries the image (outbound.ts runSend);
			// anything else stays untracked.
			const track =
				v.track === true &&
				!!ctx.trackingEnabled &&
				visibleRecipients(parsed, envelope).length > 0 &&
				parsed.html;
			// Snapshot: the immutable MIME blob, envelope and identity.
			store.run(
				`INSERT INTO outbox (id, email_id, identity_id, blob_id, envelope, thread_id, send_at, state, created_at, idempotency_key, track, tracking_token)
				VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
				id,
				v.emailId as string,
				v.identityId as string,
				email.blob_id,
				JSON.stringify(envelope),
				email.thread_id,
				sendAt,
				now,
				typeof key === "string" ? key : null,
				track ? 1 : 0,
				track ? newToken() : null,
			);
			for (const r of envelope.rcptTo) {
				store.run(
					"INSERT OR IGNORE INTO recipient_status (submission_id, rcpt, state, updated_at) VALUES (?, ?, 'queued', ?)",
					id,
					r.email.toLowerCase(),
					now,
				);
			}
			// The outbox_idempotency trigger records the key in the ledger (migration 12); the
			// aliases are claimed with it.
			if (claim) {
				store.run("DELETE FROM idempotency WHERE key = ?", claim);
				aliases.push(claim);
			}
			for (const alias of aliases)
				store.run(
					"INSERT OR IGNORE INTO idempotency (key, submission_id, thread_id, send_at, created_at) VALUES (?, ?, ?, ?, ?)",
					alias,
					id,
					email.thread_id,
					sendAt,
					now,
				);
			store.change("EmailSubmission", id, "c");
			store.enqueueJob("send", sendAt, { submissionId: id });
			createdIds.set(`#${cid}`, id);
			fresh.add(id);
			created[cid] = {
				id,
				sendAt: new Date(sendAt).toISOString().replace(/\.\d{3}Z$/, "Z"),
				undoStatus: "pending",
				threadId: email.thread_id,
				...(ctx.trackingUsing ? { track, trackingState: track ? "noSignal" : "notTracked" } : {}),
			};
		}

		for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Args>)) {
			const row = store.one<OutboxRow>("SELECT * FROM outbox WHERE id = ? AND hidden = 0", id);
			if (!row) {
				notUpdated[id] = { type: "notFound" };
				continue;
			}
			// `track: false` alone stops recording opens (docs/extensions/tracking.md). The token
			// goes, so a queued message is sent without the image and later fetches match nothing.
			if (ctx.trackingUsing && patch.track === false && Object.keys(patch).length === 1) {
				if (row.track === 1) {
					store.run("UPDATE outbox SET track = 0, tracking_token = NULL WHERE id = ?", id);
					store.change("EmailSubmission", id, "u");
				}
				updated[id] = null;
				continue;
			}
			if (patch.undoStatus !== "canceled" || Object.keys(patch).length !== 1) {
				notUpdated[id] = { type: "invalidProperties", properties: Object.keys(patch) };
				continue;
			}
			// The release job claims and the cancel both run in this single-writer object, so
			// whichever runs first wins.
			if (row.state !== "queued" && row.state !== "held") {
				notUpdated[id] = { type: "cannotUnsend" };
				continue;
			}
			store.run("UPDATE outbox SET state = 'canceled' WHERE id = ?", id);
			store.run(
				"UPDATE job SET state = 'done' WHERE kind = 'send' AND state = 'pending' AND json_extract(payload, '$.submissionId') = ?",
				id,
			);
			store.change("EmailSubmission", id, "u");
			updated[id] = null;
		}

		for (const id of (args.destroy ?? []) as string[]) {
			const row = store.one<Pick<OutboxRow, "state" | "sent_copy_id">>(
				"SELECT state, sent_copy_id FROM outbox WHERE id = ? AND hidden = 0",
				id,
			);
			if (!row) {
				notDestroyed[id] = { type: "notFound" };
				continue;
			}
			if (row.state === "queued" || row.state === "sending" || row.state === "held") {
				notDestroyed[id] = {
					type: "forbidden",
					description: "cancel or wait for the send to finish first",
				};
				continue;
			}
			// The Sent copy job still needs the row and its blob: hide it until that job is done
			// (outbound.ts runSentCopy deletes it).
			if (row.state === "accepted" && !row.sent_copy_id)
				store.run("UPDATE outbox SET hidden = 1 WHERE id = ?", id);
			else {
				store.run("DELETE FROM outbox WHERE id = ?", id);
				store.run("DELETE FROM recipient_status WHERE submission_id = ?", id);
			}
			const seq = store.change("EmailSubmission", id, "d");
			store.tombstone("EmailSubmission", id, null, seq);
			destroyed.push(id);
		}

		// onSuccess* runs now, inside this /set, not when Cloudflare accepts the message (RFC 8621
		// section 7.5). Changing the Email never affects the snapshot that will be sent.
		const resolve = (key: string) => createdIds.get(key) ?? (key.startsWith("#") ? undefined : key);
		const emailOf = (submissionId: string) =>
			store.one<{ e: string }>("SELECT email_id AS e FROM outbox WHERE id = ?", submissionId)?.e;
		const succeeded = new Set(
			[...createdIds.values(), ...Object.keys(updated)].filter((id) => !repeated.has(id)),
		);
		// Two creation ids for one submission (a key repeated in this request) act once.
		const updatedFor = new Set<string>();
		const destroyedFor = new Set<string>();
		for (const [key, patch] of Object.entries(
			(args.onSuccessUpdateEmail ?? {}) as Record<string, Args>,
		)) {
			anyOnSuccess = true;
			const sid = resolve(key);
			if (!sid || !succeeded.has(sid) || updatedFor.has(sid)) continue;
			updatedFor.add(sid);
			const emailId = emailOf(sid);
			if (!emailId) continue;
			const err = updateEmail(store, emailId, patch);
			if (err) emailNotUpdated[emailId] = err;
			else emailUpdated[emailId] = null;
		}
		for (const key of (args.onSuccessDestroyEmail ?? []) as string[]) {
			anyOnSuccess = true;
			const sid = resolve(key);
			if (!sid || !succeeded.has(sid) || destroyedFor.has(sid)) continue;
			destroyedFor.add(sid);
			const emailId = emailOf(sid);
			if (!emailId) continue;
			if (destroyEmailRow(store, emailId)) emailDestroyed.push(emailId);
			else emailNotDestroyed[emailId] = { type: "notFound" };
		}
	});

	if (Object.keys(created).length) ctx.scheduled();
	const response = {
		accountId: store.accountId,
		oldState,
		newState: store.state("EmailSubmission"),
		created,
		updated,
		destroyed,
		notCreated,
		notUpdated,
		notDestroyed,
	};
	const emailSet = anyOnSuccess
		? {
				accountId: store.accountId,
				oldState: oldEmailState,
				newState: store.state("Email"),
				created: {},
				updated: emailUpdated,
				destroyed: emailDestroyed,
				notCreated: {},
				notUpdated: emailNotUpdated,
				notDestroyed: emailNotDestroyed,
			}
		: null;
	return { response, emailSet };
}

export type { EmailAddress, Envelope, OutboxRow };
