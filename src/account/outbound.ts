// SPDX-License-Identifier: AGPL-3.0-only
// Outbound state machine. The attempt is persisted before the
// Email Service or SMTP relay call, and an ambiguous outcome becomes `unknown`, never an automatic resend.

import { destroyEmailRow, insertEmail, mailboxByRole, orphanBlob, updateEmail } from "../jmap/mail";
import {
	type Envelope,
	fromError,
	mailFromError,
	NOT_REBUILDABLE,
	type OutboxRow,
	visibleRecipients,
} from "../jmap/submission";
import {
	buildEmail,
	type EmailAddress,
	type ParsedEmail,
	parseEmail,
	parseOutbound,
	partBodyValue,
	partsBytes,
} from "../mailcore";
import { injectPixel, pixelUrl } from "../tracking";
import { clearAnswered } from "../triage";
import { recordReplySignal } from "../triage/signals";
import { base64, newId } from "../util/ids";
import { readBlob, writeBlob } from "./blobs";
import { parseSmtpSecret, SMTP_SERVER_REF } from "./config";
import { isQuotaReply, type SmtpConnect, SmtpError, type SmtpRoute, smtpSend } from "./smtp";
import type { Store } from "./store";

/** How long a `sending` attempt may run before it is presumed dead and becomes `unknown`. */
export const SEND_LEASE_MS = 2 * 60 * 1000;

function addr(a: EmailAddress): string | { name: string; email: string } {
	return a.name ? { name: a.name, email: a.email } : a.email;
}

/** Errors that say the message was definitely not accepted. Anything else is ambiguous. */
function isDefiniteRejection(message: string): boolean {
	return /^(?:recipient address rejected: invalid|invalid recipient|sender not verified|message too large)$/i.test(
		message.trim(),
	);
}

/** Only an explicit refusal is retryable. A transport exception may follow delivery. */
function isDailyLimit(message: string): boolean {
	return /^daily sending quota exceeded$/i.test(message.trim());
}

/**
 * The cid of a part sent inline, or null for one sent as an attachment. A part is inline when it
 * says so, or when it sits in a multipart/related without saying `attachment` (RFC 2387: the
 * HTML refers to it by `cid:`). Only a cid that can be a Content-ID qualifies.
 */
function inlineCid(
	parsed: Pick<ParsedEmail, "parts">,
	part: { parentId: number | null; disposition: string | null; cid: string | null },
): string | null {
	if (!part.cid || !MSG_ID.test(part.cid)) return null;
	if (part.disposition === "inline") return part.cid;
	if (part.disposition === "attachment" || part.parentId === null) return null;
	const parent = parsed.parts.find((p) => p.partId === part.parentId);
	return parent?.type === "multipart/related" ? part.cid : null;
}

/** The To and Cc addresses that are envelope recipients: what a recipient sees as addressed. */
function projected(parsed: ParsedEmail, envelope: Envelope) {
	const rcpt = new Set(envelope.rcptTo.map((r) => r.email.toLowerCase()));
	const keep = (list: EmailAddress[] | null) =>
		(list ?? []).filter((a) => rcpt.has(a.email.toLowerCase()));
	return { to: keep(parsed.to), cc: keep(parsed.cc) };
}

/** Records who the owner wrote to (contacts, src/push/policy.ts isContact). Inside a transaction. */
function recordCorrespondents(store: Store, envelope: Envelope, at: number): void {
	for (const r of envelope.rcptTo)
		store.run(
			`INSERT INTO correspondent (address, first_at, last_at) VALUES (?, ?, ?)
			ON CONFLICT (address) DO UPDATE SET last_at = excluded.last_at`,
			r.email.toLowerCase(),
			at,
			at,
		);
}

/** iMIP needs the iTIP method on the Content-Type (RFC 6047 section 2.4). */
function calendarType(type: string, content: Uint8Array): string {
	if (type.toLowerCase() !== "text/calendar") return type;
	const method = /^METHOD:([A-Z-]+)\s*$/im.exec(new TextDecoder().decode(content))?.[1];
	return method ? `text/calendar; method=${method.toUpperCase()}; charset=UTF-8` : type;
}

/** A msg-id without brackets: no whitespace, brackets or controls (RFC 5322 section 3.6.4). */
const MSG_ID = /^[^\s<>\p{Cc}]+$/u;

/** Builds the Email Service request from the snapshot MIME. */
export function builderFromSnapshot(
	raw: Uint8Array,
	parsed: ParsedEmail,
	envelope: Envelope,
): EmailMessageBuilder {
	const visible = new Set(
		[...(parsed.to ?? []), ...(parsed.cc ?? [])].map((a) => a.email.toLowerCase()),
	);
	const bcc = envelope.rcptTo.map((r) => r.email).filter((e) => !visible.has(e.toLowerCase()));
	const shown = projected(parsed, envelope);
	const to = shown.to.map(addr);
	const cc = shown.cc.map(addr);
	const from = parsed.from?.[0];
	if (!from) throw new Error("snapshot has no From");

	// Re-parsed values can decode to anything; only plain msg-ids reach a header line.
	const ids = (list: string[] | null | undefined) =>
		(list ?? []).filter((i) => MSG_ID.test(i)).map((i) => `<${i}>`);
	const headers: Record<string, string> = {};
	const inReplyTo = ids(parsed.inReplyTo);
	if (inReplyTo.length) headers["In-Reply-To"] = inReplyTo.join(" ");
	const references = ids(parsed.references);
	if (references.length) headers.References = references.join(" ");

	const text = parsed.textBody.find(
		(id) => parsed.parts.find((p) => p.partId === id)?.type === "text/plain",
	);
	const html = parsed.htmlBody.find(
		(id) => parsed.parts.find((p) => p.partId === id)?.type === "text/html",
	);
	const attachments: EmailAttachment[] = [];
	const contents = partsBytes(raw, parsed, parsed.attachments);
	for (const id of parsed.attachments) {
		const part = parsed.parts.find((p) => p.partId === id);
		const content = contents.get(id);
		if (!part || !content) continue;
		const cid = inlineCid(parsed, part);
		if (cid) {
			attachments.push({
				disposition: "inline",
				contentId: cid,
				filename: part.name ?? "inline",
				type: part.type,
				content,
			});
		} else {
			attachments.push({
				disposition: "attachment",
				filename: part.name ?? "attachment",
				type: calendarType(part.type, content),
				content,
			});
		}
	}

	const message: Record<string, unknown> = {
		from: addr(from),
		subject: parsed.subject ?? "",
		headers,
	};
	if (to.length) message.to = to;
	if (cc.length) message.cc = cc;
	// Bcc only: no To at all, so the message goes to the Bcc recipients and nobody else.
	if (bcc.length) message.bcc = bcc;
	// One at most: a parse with more isn't `rebuildable`, and Email Service carries one.
	if (parsed.replyTo?.[0]) message.replyTo = addr(parsed.replyTo[0]);
	if (text !== undefined) message.text = partBodyValue(raw, parsed, text).value;
	if (html !== undefined) message.html = partBodyValue(raw, parsed, html).value;
	if (attachments.length) message.attachments = attachments;
	return message as unknown as EmailMessageBuilder;
}

/**
 * MIME for a snapshot with a new Message-ID: the Sent copy (with Bcc) or the message given to an
 * SMTP relay (without). With `envelope`, To and Cc keep only envelope recipients, as
 * builderFromSnapshot does for Email Service, and Bcc is every other envelope recipient (its
 * display name from the snapshot's Bcc), so the Sent copy shows who the message went to.
 * `html` replaces the HTML body (the tracking pixel). An inline part without a usable cid goes as
 * an attachment, as builderFromSnapshot sends it.
 */
export function mimeFromSnapshot(
	raw: Uint8Array,
	parsed: ParsedEmail,
	opts: { messageId: string; includeBcc: boolean; html?: string; envelope?: Envelope },
): Uint8Array {
	const textId = parsed.textBody.find(
		(id) => parsed.parts.find((p) => p.partId === id)?.type === "text/plain",
	);
	const htmlId = parsed.htmlBody.find(
		(id) => parsed.parts.find((p) => p.partId === id)?.type === "text/html",
	);
	const shown = opts.envelope
		? projected(parsed, opts.envelope)
		: { to: parsed.to ?? [], cc: parsed.cc ?? [] };
	let bcc = parsed.bcc ?? [];
	if (opts.envelope) {
		const seen = new Set([...shown.to, ...shown.cc].map((a) => a.email.toLowerCase()));
		const named = new Map(bcc.map((a) => [a.email.toLowerCase(), a]));
		bcc = opts.envelope.rcptTo.flatMap((r) => {
			const key = r.email.toLowerCase();
			if (seen.has(key)) return [];
			seen.add(key);
			return [named.get(key) ?? { name: null, email: r.email }];
		});
	}
	const contents = partsBytes(raw, parsed, parsed.attachments);
	return buildEmail({
		messageId: opts.messageId,
		from: parsed.from ?? [],
		to: shown.to,
		cc: shown.cc,
		bcc,
		includeBcc: opts.includeBcc,
		replyTo: parsed.replyTo ?? [],
		subject: parsed.subject,
		sentAt: Math.floor(Date.now() / 1000),
		inReplyTo: (parsed.inReplyTo ?? []).filter((i) => MSG_ID.test(i)),
		references: (parsed.references ?? []).filter((i) => MSG_ID.test(i)),
		textBody: textId === undefined ? null : partBodyValue(raw, parsed, textId).value,
		htmlBody: opts.html ?? (htmlId === undefined ? null : partBodyValue(raw, parsed, htmlId).value),
		attachments: parsed.attachments.flatMap((id) => {
			const part = parsed.parts.find((p) => p.partId === id);
			const content = contents.get(id);
			if (!part || !content) return [];
			return [
				{
					type: calendarType(part.type, content),
					name: part.name,
					cid: part.cid && MSG_ID.test(part.cid) ? part.cid : null,
					inline: inlineCid(parsed, part) !== null,
					data: base64(content),
				},
			];
		}),
	});
}

/** SMTP relays. Absent in tests that only use Email Service. */
export interface SmtpDeps {
	connect: SmtpConnect;
	/** The value of a Worker secret named by a route, or undefined when unset. */
	secret(name: string): string | undefined;
	/** Resolves an admin-managed `server:<id>` route ref into its relay and unsealed password. */
	resolve?: (ref: string) => Promise<{ route: SmtpRoute; password: string } | { error: string }>;
	/**
	 * Route targets by lowercased From address (Setting `server.smtpRoutes`): either an `SMTP_*`
	 * Worker secret name or `server:<id>` naming an admin-managed SMTP server.
	 */
	routes: Record<string, string>;
	/** EHLO name. */
	ehlo: string;
}

export interface SendDeps {
	store: Store;
	bucket: R2Bucket;
	email: SendEmail;
	/** SEND_ENABLED, read when the job runs: turning it off also stops sends already queued. */
	sendEnabled: boolean;
	/** Open tracking (src/tracking.ts), when TRACKING_HMAC_KEY is set. */
	tracking?: { key: string; host: string; accountId?: string };
	smtp?: SmtpDeps;
	/**
	 * The current send-as addresses (config.ts sendAs). From and the envelope sender are checked
	 * against them again when the send runs. Tests that don't exercise this may leave it out.
	 */
	allowedSenders?: string[];
	/**
	 * False once the object stopped owning the account, or a fence or rollback ran since the claim
	 * (AccountDO binds it to the handoff generation). Checked right before transport: a claimed
	 * send that hasn't reached it goes back to `queued` while the object is fenced (a rollback
	 * holds it), and is `held` otherwise.
	 */
	owned?: () => boolean;
	/** True when the object is live: a send it no longer owns is then `held`, not `queued`. */
	live?: () => boolean;
}

/** A send stopped before transport because the object no longer owns the account. */
class NotOwned extends Error {}

/**
 * For an attempt that would go back to `queued`: null when the object still owns the account
 * (the caller requeues it). Otherwise the attempt spans a handoff, and the restore holds its own
 * copy and may have sent it. The row goes back to `queued` while fenced (a rollback holds every
 * queued submission) and is `held` once this object is live again, so the owner decides. Returns
 * the job's result. Inside the transaction that moves the row.
 */
function handedOff(
	store: Store,
	deps: SendDeps,
	submissionId: string,
	attemptId: string,
	result: string,
	error: string,
): true | number | null {
	if (!deps.owned || deps.owned()) return null;
	const live = deps.live?.() === true;
	if (live)
		store.run(
			"UPDATE outbox SET state = 'held', error = ? WHERE id = ? AND state IN ('sending', 'unknown')",
			"a restore handoff ran during the send attempt; the restored object may have sent it",
			submissionId,
		);
	else
		store.run(
			"UPDATE outbox SET state = 'queued' WHERE id = ? AND state IN ('sending', 'unknown')",
			submissionId,
		);
	store.run(
		"UPDATE send_attempt SET finished_at = ?, result = ?, error = ? WHERE id = ?",
		Date.now(),
		live ? "abandoned" : result,
		live ? `${error}; held: the attempt spanned a handoff` : error,
		attemptId,
	);
	store.change("EmailSubmission", submissionId, "u");
	return live ? true : Date.now();
}

/** Daily-limit deferrals before a submission fails instead of waiting another day. */
export const MAX_DEFERRALS = 7;

/** Retries after the snapshot couldn't be read (an R2 error) before the submission fails. */
export const MAX_REQUEUES = 5;

/** A snapshot read that threw: nothing was sent, and a later try may read it. */
class SnapshotUnreadable extends Error {}

/**
 * When the next try after the `n`th daily-limit deferral (from 1) runs: an hour, doubling, at
 * most a day. These are quota windows, separate from the job's transient-error backoff.
 */
export function deferralDelay(n: number): number {
	return Math.min(24 * 3_600_000, 3_600_000 * 2 ** Math.max(0, n - 1));
}

/**
 * Runs one release job. Returns true if the job is finished (whatever the outcome), or the time
 * at which to run it again (a daily-limit deferral).
 */
export async function runSend(
	deps: SendDeps,
	submissionId: string,
	/** The id the claim records the attempt under (AccountDO.fence() tracks it). */
	attemptId: string = newId("a"),
): Promise<true | number> {
	const { store } = deps;
	const now = Date.now();
	// Claim: queued -> sending, with the attempt recorded before the API call.
	const row = store.tx(() => {
		const r = store.one<OutboxRow>("SELECT * FROM outbox WHERE id = ?", submissionId);
		if (r?.state !== "queued") return null;
		if (!deps.sendEnabled) {
			// The kill switch holds every pending send, including ones released before it was off.
			store.run(
				"UPDATE outbox SET state = 'held', error = 'SEND_ENABLED is false' WHERE id = ?",
				submissionId,
			);
			store.change("EmailSubmission", submissionId, "u");
			return null;
		}
		store.run("UPDATE outbox SET state = 'sending' WHERE id = ?", submissionId);
		store.run(
			"INSERT INTO send_attempt (id, submission_id, started_at) VALUES (?, ?, ?)",
			attemptId,
			submissionId,
			now,
		);
		store.change("EmailSubmission", submissionId, "u");
		store.enqueueJob("reconcile", now + SEND_LEASE_MS, { submissionId, attemptId });
		return r;
	});
	if (!row) return true;

	let messageId: string | null = null;
	let error: string | null = null;
	// Set by an SMTP relay, which knows whether the message can have been accepted.
	let definite = null as boolean | null;
	// A daily-limit answer can only come from the transport, never from a local check.
	let transportCalled = false;
	// For an SMTP refusal: whether its reply codes say quota. Its text is never matched.
	let smtpQuota = null as boolean | null;
	try {
		const raw = await readBlob(deps.bucket, row.blob_id).catch((e: unknown) => {
			throw new SnapshotUnreadable(`snapshot unreadable: ${(e as Error)?.message ?? String(e)}`);
		});
		if (!raw) throw new Error("invalid: snapshot blob missing");
		// The whole structure, not the stored parse's budget: every attachment is sent.
		const snapshot = parseOutbound(raw);
		if (snapshot.rebuildable !== true) {
			definite = true;
			throw new Error(`rejected: ${NOT_REBUILDABLE}`);
		}
		const envelope = JSON.parse(row.envelope) as Envelope;
		const from = snapshot.from?.[0]?.email.toLowerCase() ?? "";
		// The create-time checks again: the send-as list may have changed since the submission
		// was queued, and a submission queued by an older release may not pass them.
		if (deps.allowedSenders) {
			const bad =
				fromError(snapshot, deps.allowedSenders) ??
				mailFromError(envelope, snapshot, deps.allowedSenders);
			if (bad) {
				definite = true;
				throw new Error(
					`rejected: ${bad.type}${bad.description ? ` (${bad.description})` : ""}: the submission no longer passes the send-as checks`,
				);
			}
		}
		// Only the outgoing copy carries the image; the snapshot and the Sent copy don't.
		const htmlId = snapshot.htmlBody.find(
			(id) => snapshot.parts.find((p) => p.partId === id)?.type === "text/html",
		);
		let trackedHtml: string | undefined;
		if (
			visibleRecipients(snapshot, envelope).length > 0 &&
			row.track === 1 &&
			row.tracking_token &&
			deps.tracking &&
			htmlId !== undefined
		)
			trackedHtml = injectPixel(
				partBodyValue(raw, snapshot, htmlId).value,
				await pixelUrl(
					deps.tracking.host,
					deps.tracking.key,
					row.tracking_token,
					Date.now(),
					deps.tracking.accountId,
				),
			);
		const secretName =
			deps.smtp && Object.hasOwn(deps.smtp.routes, from) ? deps.smtp.routes[from] : undefined;
		if (deps.smtp && secretName !== undefined) {
			if (typeof secretName !== "string") {
				definite = true;
				throw new Error(`rejected: the ${from} relay must name an SMTP_* secret or server:<id>`);
			}
			let relay: { route: SmtpRoute; password: string };
			if (SMTP_SERVER_REF.test(secretName)) {
				if (!deps.smtp.resolve) {
					definite = true;
					throw new Error(`rejected: SMTP server ${secretName} for ${from} is not available`);
				}
				const resolved = await deps.smtp.resolve(secretName);
				if ("error" in resolved) {
					definite = true;
					throw new Error(`rejected: ${resolved.error}`);
				}
				relay = resolved;
			} else {
				const value = deps.smtp.secret(secretName);
				if (!value) {
					definite = true;
					throw new Error(`rejected: secret ${secretName} for the ${from} relay is not set`);
				}
				const parsedRelay = parseSmtpSecret(value);
				if ("error" in parsedRelay) {
					definite = true;
					throw new Error(
						`rejected: secret ${secretName} for the ${from} relay ${parsedRelay.error}`,
					);
				}
				relay = parsedRelay;
			}
			const id = `${newId("m")}@${from.split("@")[1]}`;
			const mime = mimeFromSnapshot(raw, snapshot, {
				messageId: id,
				includeBcc: false,
				envelope,
				...(trackedHtml !== undefined ? { html: trackedHtml } : {}),
			});
			if (deps.owned && !deps.owned()) throw new NotOwned();
			try {
				transportCalled = true;
				await smtpSend(
					deps.smtp.connect,
					relay.route,
					relay.password,
					envelope.mailFrom.email,
					envelope.rcptTo.map((r) => r.email),
					mime,
					deps.smtp.ehlo,
				);
			} catch (e) {
				definite = e instanceof SmtpError ? e.definite : false;
				smtpQuota = e instanceof SmtpError && !!e.reply && isQuotaReply(e.reply);
				throw e;
			}
			messageId = `<${id}>`;
		} else {
			if (!deps.email)
				throw new Error("Configure SMTP for this sender or install the Email binding");
			const builder = builderFromSnapshot(raw, snapshot, envelope);
			if (trackedHtml !== undefined) (builder as unknown as { html: string }).html = trackedHtml;
			if (deps.owned && !deps.owned()) throw new NotOwned();
			transportCalled = true;
			const result = await deps.email.send(builder);
			if (typeof result?.messageId !== "string" || !result.messageId.trim())
				throw new Error("No send confirmation");
			messageId = result.messageId;
		}
	} catch (e) {
		if (e instanceof NotOwned) {
			// Nothing was sent here, but the attempt spans a handoff.
			const out = store.tx(() =>
				handedOff(store, deps, submissionId, attemptId, "abandoned", "fenced before transport"),
			);
			return out ?? true;
		}
		error = (e as Error).message || String(e);
		if (e instanceof SnapshotUnreadable) {
			const requeued = store.tx(() => {
				const n =
					store.one<{ n: number }>(
						"SELECT COUNT(*) AS n FROM send_attempt WHERE submission_id = ? AND result = 'requeued'",
						submissionId,
					)?.n ?? 0;
				const state = store.one<{ state: string }>(
					"SELECT state FROM outbox WHERE id = ?",
					submissionId,
				)?.state;
				if (n >= MAX_REQUEUES || (state !== "sending" && state !== "unknown")) return null;
				const off = handedOff(store, deps, submissionId, attemptId, "requeued", error ?? "");
				if (off !== null) return off;
				// Nothing reached the transport: the claim is undone and the job runs again later.
				store.run(
					"UPDATE outbox SET state = 'queued', error = ? WHERE id = ?",
					error,
					submissionId,
				);
				store.run(
					"UPDATE send_attempt SET finished_at = ?, result = 'requeued', error = ? WHERE id = ?",
					Date.now(),
					error,
					attemptId,
				);
				store.change("EmailSubmission", submissionId, "u");
				return Date.now() + Math.min(3_600_000, 60_000 * 2 ** n);
			});
			if (requeued !== null) return requeued;
			error = `${error} (gave up after ${MAX_REQUEUES} retries)`;
		}
		// Before the transport call nothing can have been sent: a failure there is definite.
		if (!transportCalled) definite = true;
	}

	return store.tx(() => {
		const finished = Date.now();
		// The row moves only from this attempt's own states. A lease that ran out made it
		// `unknown`, and a definite answer still replaces that; any other state is left alone.
		const state = store.one<{ state: string }>(
			"SELECT state FROM outbox WHERE id = ?",
			submissionId,
		)?.state;
		if (state !== "sending" && state !== "unknown") {
			store.run(
				"UPDATE send_attempt SET finished_at = ?, result = ?, cf_message_id = ?, error = ? WHERE id = ?",
				finished,
				messageId !== null ? "accepted" : "unknown",
				messageId,
				error,
				attemptId,
			);
			return true;
		}
		const deferrals =
			store.one<{ n: number }>(
				"SELECT COUNT(*) AS n FROM send_attempt WHERE submission_id = ? AND result = 'deferred'",
				submissionId,
			)?.n ?? 0;
		const daily =
			transportCalled && error !== null && definite !== false && (smtpQuota ?? isDailyLimit(error));
		const giveUp = daily && deferrals + 1 >= MAX_DEFERRALS;
		if (giveUp) error = `${error} (gave up after ${MAX_DEFERRALS} deferrals)`;
		if (messageId !== null) {
			store.run(
				"UPDATE outbox SET state = 'accepted', cf_message_id = ?, error = NULL, released_at = ? WHERE id = ?",
				messageId,
				finished,
				submissionId,
			);
			store.run(
				"UPDATE send_attempt SET finished_at = ?, result = 'accepted', cf_message_id = ? WHERE id = ?",
				finished,
				messageId,
				attemptId,
			);
			store.run(
				"UPDATE recipient_status SET state = 'accepted', updated_at = ? WHERE submission_id = ?",
				finished,
				submissionId,
			);
			const sub = store.one<{ thread_id: string | null; created_at: number }>(
				"SELECT thread_id, created_at FROM outbox WHERE id = ?",
				submissionId,
			);
			if (sub?.thread_id) {
				clearAnswered(store, sub.thread_id, sub.created_at);
				const submitActor =
					store.one<{ actor: string | null }>(
						"SELECT actor FROM changes WHERE type = 'EmailSubmission' AND id = ? AND op = 'c' ORDER BY seq DESC LIMIT 1",
						submissionId,
					)?.actor ?? "owner";
				recordReplySignal(store, sub.thread_id, deps.allowedSenders ?? [], {
					beforeOrAt: sub.created_at,
					actor: submitActor,
					now: finished,
				});
			}
			recordCorrespondents(store, JSON.parse(row.envelope) as Envelope, finished);
			store.enqueueJob("sentcopy", finished, { submissionId });
		} else if (daily && !giveUp) {
			const off = handedOff(store, deps, submissionId, attemptId, "deferred", error ?? "");
			if (off !== null) return off;
			store.run("UPDATE outbox SET state = 'queued', error = ? WHERE id = ?", error, submissionId);
			store.run(
				"UPDATE send_attempt SET finished_at = ?, result = 'deferred', error = ? WHERE id = ?",
				finished,
				error,
				attemptId,
			);
			store.change("EmailSubmission", submissionId, "u");
			return finished + deferralDelay(deferrals + 1);
		} else if (error !== null && (giveUp || (definite ?? isDefiniteRejection(error)))) {
			store.run("UPDATE outbox SET state = 'failed', error = ? WHERE id = ?", error, submissionId);
			store.run(
				"UPDATE send_attempt SET finished_at = ?, result = 'failed', error = ? WHERE id = ?",
				finished,
				error,
				attemptId,
			);
			store.run(
				"UPDATE recipient_status SET state = 'failed', smtp_reply = ?, updated_at = ? WHERE submission_id = ?",
				error,
				finished,
				submissionId,
			);
			returnToDrafts(store, submissionId);
		} else {
			store.run("UPDATE outbox SET state = 'unknown', error = ? WHERE id = ?", error, submissionId);
			store.run(
				"UPDATE send_attempt SET finished_at = ?, result = 'unknown', error = ? WHERE id = ?",
				finished,
				error,
				attemptId,
			);
		}
		store.change("EmailSubmission", submissionId, "u");
		return true;
	});
}

/**
 * A definitely rejected message goes back to Drafts with `$draft`, wherever `onSuccessUpdateEmail`
 * moved it, while the Email is still the message that was submitted (same blob). Inside a
 * transaction.
 */
function returnToDrafts(store: Store, submissionId: string): void {
	const row = store.one<{ email_id: string; blob_id: string }>(
		"SELECT email_id, blob_id FROM outbox WHERE id = ?",
		submissionId,
	);
	const drafts = mailboxByRole(store, "drafts");
	if (!row || !drafts) return;
	const email = store.one<{ blob_id: string }>(
		"SELECT blob_id FROM email WHERE id = ?",
		row.email_id,
	);
	if (email?.blob_id !== row.blob_id) return;
	updateEmail(store, row.email_id, { mailboxIds: { [drafts]: true }, "keywords/$draft": true });
}

/** A `sending` attempt whose lease ran out is `unknown` (the worker died mid-call). */
export function reconcile(store: Store, submissionId: string, attemptId: string): void {
	store.tx(() => {
		const attempt = store.one<{ finished_at: number | null }>(
			"SELECT finished_at FROM send_attempt WHERE id = ?",
			attemptId,
		);
		const row = store.one<{ state: string }>("SELECT state FROM outbox WHERE id = ?", submissionId);
		if (!attempt || attempt.finished_at !== null || row?.state !== "sending") return;
		store.run(
			"UPDATE outbox SET state = 'unknown', error = 'attempt did not finish' WHERE id = ?",
			submissionId,
		);
		store.run(
			"UPDATE send_attempt SET finished_at = ?, result = 'unknown' WHERE id = ?",
			Date.now(),
			attemptId,
		);
		store.change("EmailSubmission", submissionId, "u");
	});
}

/**
 * Final Sent copy: a new Email with the Message-ID that was
 * sent (Cloudflare's, or the one given to an SMTP relay).
 * If the client's own copy still exists unchanged, it is replaced; it keeps its mailboxes.
 */
export async function runSentCopy(deps: SendDeps, submissionId: string): Promise<void> {
	const { store } = deps;
	const row = store.one<OutboxRow>("SELECT * FROM outbox WHERE id = ?", submissionId);
	if (row?.state !== "accepted" || row.sent_copy_id || !row.cf_message_id) return;
	const raw = await readBlob(deps.bucket, row.blob_id);
	// The job retries and then goes dead. The row keeps its inputs and its blob until the copy
	// is written or the operator discards it (AccountDO sentCopyProblems).
	if (!raw) throw new Error(`snapshot blob ${row.blob_id} missing for the Sent copy`);
	const parsed = parseOutbound(raw);
	const messageId = row.cf_message_id.replace(/^<|>$/g, "");
	// What was delivered: the envelope's recipients, as the transport was given them.
	const mime = mimeFromSnapshot(raw, parsed, {
		messageId,
		includeBcc: true,
		envelope: JSON.parse(row.envelope) as Envelope,
	});
	const finalParsed = parseEmail(mime);
	const blobId = await writeBlob(deps.bucket, mime);
	try {
		writeSentCopy(store, row, submissionId, blobId, finalParsed);
	} catch (e) {
		orphanBlob(store, blobId);
		throw e;
	}
}

function writeSentCopy(
	store: Store,
	row: OutboxRow,
	submissionId: string,
	blobId: string,
	finalParsed: ParsedEmail,
): void {
	store.tx(() => {
		// Another run of this job may have finished (or the operator discarded it) meanwhile: the
		// blob written above is then nobody's, and GC collects it.
		const current = store.one<Pick<OutboxRow, "sent_copy_id" | "hidden">>(
			"SELECT sent_copy_id, hidden FROM outbox WHERE id = ?",
			submissionId,
		);
		if (!current || current.sent_copy_id) {
			orphanBlob(store, blobId);
			return;
		}
		const original = store.one<{ blob_id: string }>(
			"SELECT blob_id FROM email WHERE id = ?",
			row.email_id,
		);
		const sent = mailboxByRole(store, "sent");
		let mailboxIds = sent ? [sent] : [];
		let keywords = ["$seen"];
		// The client's copy (still a draft, or moved to Sent by onSuccessUpdateEmail) is replaced
		// while it is still the message that was sent, so Sent holds one copy.
		if (original && original.blob_id === row.blob_id) {
			const kept = store
				.all<{ m: string }>(
					"SELECT mailbox_id AS m FROM email_mailbox WHERE email_id = ?",
					row.email_id,
				)
				.map((r) => r.m);
			const drafts = mailboxByRole(store, "drafts");
			mailboxIds = kept.filter((m) => m !== drafts);
			if (!mailboxIds.length && sent) mailboxIds = [sent];
			keywords = store
				.all<{ k: string }>(
					"SELECT keyword AS k FROM email_keyword WHERE email_id = ?",
					row.email_id,
				)
				.map((r) => r.k)
				.filter((k) => k !== "$draft");
			if (!keywords.includes("$seen")) keywords.push("$seen");
		}
		// Inserted before the client's copy goes, so the thread never empties: emptying it would
		// delete it with its Snooze and ReplyOwed (destroyEmailRow).
		const id = insertEmail(store, {
			blobId,
			receiptId: null,
			parsed: finalParsed,
			receivedAt: Date.now(),
			mailboxIds,
			keywords,
			threadId: row.thread_id,
		});
		if (original && original.blob_id === row.blob_id) destroyEmailRow(store, row.email_id);
		for (const key of finalParsed.messageId ?? []) {
			store.run(
				"INSERT OR IGNORE INTO thread_key (key, thread_id) VALUES (?, ?)",
				key,
				row.thread_id,
			);
		}
		// A submission destroyed before now was only hidden, to keep these inputs (submission.ts).
		if (current.hidden) {
			store.run("DELETE FROM outbox WHERE id = ?", submissionId);
			store.run("DELETE FROM recipient_status WHERE submission_id = ?", submissionId);
		} else {
			store.run("UPDATE outbox SET sent_copy_id = ? WHERE id = ?", id, submissionId);
			store.change("EmailSubmission", submissionId, "u");
		}
	});
}
