// SPDX-License-Identifier: AGPL-3.0-only
// iMIP (RFC 6047): iTIP messages as mail. Outgoing messages queued by the DAV handler become an
// Email in Sent plus an outbox submission, so they follow the outbound state machine.
// Incoming ones are applied to calendars only from authenticated mail.
import { readBlob, writeBlob } from "../account/blobs";
import { authenticatedFrom } from "../account/spam";
import type { Store } from "../account/store";
import { insertEmail, mailboxByRole, orphanBlob } from "../jmap/mail";
import { isJunk } from "../jmap/spam";
import {
	buildEmail,
	MailcoreError,
	PARSE_VERSION,
	type ParsedEmail,
	parseEmail,
	partBytes,
} from "../mailcore";
import { base64, newId } from "../util/ids";
import { DavHandler, MAX_RESOURCE_BYTES } from "./handler";

export const CALENDAR_TYPES = ["text/calendar", "application/ics"];

type ItipRow = {
	id: string;
	method: string;
	uid: string;
	sender: string;
	recipients: string;
	summary: string;
	partstat: string | null;
	ics: string;
	state: string;
};

export interface ItipDeps {
	store: Store;
	bucket: R2Bucket;
	domain: string;
	sendEnabled: boolean;
}

function subject(row: ItipRow): string {
	const what = row.summary || "(no title)";
	switch (row.method) {
		case "REQUEST":
			return `Invitation: ${what}`;
		case "CANCEL":
			return `Canceled: ${what}`;
		default: {
			const word =
				{ ACCEPTED: "Accepted", DECLINED: "Declined", TENTATIVE: "Tentative" }[
					row.partstat ?? ""
				] ?? "Updated";
			return `${word}: ${what}`;
		}
	}
}

function setState(store: Store, id: string, state: string, detail: string | null): void {
	store.run("UPDATE itip_message SET state = ?, detail = ? WHERE id = ?", state, detail, id);
}

/** Job `itip`: turns one queued iTIP message into an Email in Sent and a submission. */
export async function runItipOut(deps: ItipDeps, id: string): Promise<void> {
	const { store } = deps;
	const row = store.one<ItipRow>("SELECT * FROM itip_message WHERE id = ?", id);
	if (row?.state !== "pending") return;
	if (!deps.sendEnabled) {
		setState(store, id, "blocked", "SEND_ENABLED is false");
		return;
	}
	const identity = store.one<{ id: string; name: string }>(
		"SELECT id, name FROM identity WHERE lower(email) = ?",
		row.sender,
	);
	if (!identity) {
		setState(store, id, "failed", `no identity for ${row.sender}`);
		return;
	}
	const recipients = JSON.parse(row.recipients) as string[];
	let mime: Uint8Array;
	try {
		mime = buildEmail({
			messageId: `${newId("m")}@${deps.domain}`,
			from: [{ name: identity.name || null, email: row.sender }],
			to: recipients.map((email) => ({ name: null, email })),
			subject: subject(row),
			sentAt: Math.floor(Date.now() / 1000),
			textBody: `${subject(row)}\n`,
			attachments: [
				{
					type: `text/calendar; method=${row.method}; charset=UTF-8`,
					name: row.method === "REPLY" ? "reply.ics" : "invite.ics",
					data: base64(new TextEncoder().encode(row.ics)),
				},
			],
		});
	} catch (e) {
		// A value mailcore refuses (an address or summary that can't go in a header) fails the
		// same way on every retry.
		if (!(e instanceof MailcoreError)) throw e;
		setState(store, id, "failed", e.message);
		return;
	}
	const blobId = await writeBlob(deps.bucket, mime);
	const now = Date.now();
	try {
		queueItip(store, row, id, identity.id, recipients, blobId, parseEmail(mime), now);
	} catch (e) {
		// Rolled back: no row names the blob, so GC may collect it.
		orphanBlob(store, blobId);
		throw e;
	}
}

function queueItip(
	store: Store,
	row: ItipRow,
	id: string,
	identityId: string,
	recipients: string[],
	blobId: string,
	parsed: ParsedEmail,
	now: number,
): void {
	store.tx(() => {
		const current = store.one<{ state: string }>("SELECT state FROM itip_message WHERE id = ?", id);
		if (current?.state !== "pending") {
			// Another run queued it meanwhile: the blob written for this one is nobody's.
			orphanBlob(store, blobId);
			return;
		}
		const sent = mailboxByRole(store, "sent");
		const emailId = insertEmail(store, {
			blobId,
			receiptId: null,
			parsed,
			receivedAt: now,
			mailboxIds: sent ? [sent] : [],
			keywords: ["$seen"],
		});
		const thread = store.one<{ t: string }>(
			"SELECT thread_id AS t FROM email WHERE id = ?",
			emailId,
		);
		const envelope = {
			mailFrom: { email: row.sender, parameters: null },
			rcptTo: recipients.map((email) => ({ email, parameters: null })),
		};
		const submissionId = newId("s");
		store.run(
			`INSERT INTO outbox (id, email_id, identity_id, blob_id, envelope, thread_id, send_at, state, created_at, idempotency_key)
			VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
			submissionId,
			emailId,
			identityId,
			blobId,
			JSON.stringify(envelope),
			thread?.t ?? "",
			now,
			now,
			`itip:${id}`,
		);
		for (const r of recipients)
			store.run(
				"INSERT OR IGNORE INTO recipient_status (submission_id, rcpt, state, updated_at) VALUES (?, ?, 'queued', ?)",
				submissionId,
				r,
				now,
			);
		store.change("EmailSubmission", submissionId, "c");
		store.enqueueJob("send", now, { submissionId });
		store.run(
			"UPDATE itip_message SET state = 'queued', detail = NULL, email_id = ?, submission_id = ? WHERE id = ?",
			emailId,
			submissionId,
			id,
		);
	});
}

/** The first calendar part of a message, if any. */
export function calendarPart(parsed: ParsedEmail): number | null {
	const part = parsed.parts.find((p) => CALENDAR_TYPES.includes(p.type.toLowerCase()));
	return part ? part.partId : null;
}

/**
 * Job `imip`: applies the calendar part of a received Email. Only mail with DMARC pass at our MX
 * is trusted, because the From address decides whose event it may change.
 */
export async function runImipIn(
	deps: { store: Store; bucket: R2Bucket; accountId: string; addresses: string[] },
	emailId: string,
): Promise<string> {
	const { store } = deps;
	const email = store.one<{ blob_id: string; parsed: string }>(
		"SELECT blob_id, parsed FROM email WHERE id = ?",
		emailId,
	);
	if (!email) return "gone";
	let parsed = JSON.parse(email.parsed) as ParsedEmail;
	let raw: Uint8Array | null = null;
	// A parse from an older mailcore may lack the From counts or have clipped a header without
	// saying so, which would fail authentication for good: it is parsed again from the message.
	if (
		(parsed.parseVersion ?? 0) < PARSE_VERSION ||
		parsed.fromCount === undefined ||
		parsed.headersTruncated === undefined
	) {
		raw = await readBlob(deps.bucket, email.blob_id);
		if (!raw) return "blob missing";
		// Destroyed while the blob was read: nothing to record against it.
		if (!store.one("SELECT 1 AS x FROM email WHERE id = ?", emailId)) return "gone";
		try {
			parsed = parseEmail(raw);
		} catch (e) {
			if (e instanceof MailcoreError) return "unparseable";
			throw e;
		}
	}
	const partId = calendarPart(parsed);
	if (partId === null) return "no calendar part";
	const from = authenticatedFrom(parsed);
	const size = parsed.parts.find((p) => p.partId === partId)?.size ?? 0;
	const refused =
		"error" in from
			? from.error
			: size > MAX_RESOURCE_BYTES
				? `calendar part is ${size} bytes, over ${MAX_RESOURCE_BYTES}`
				: null;
	if (refused) {
		// Only a pointer to the mail is kept for an unauthenticated message, not its calendar text.
		store.run(
			"INSERT INTO itip_message (id, direction, method, uid, sender, recipients, ics, state, detail, email_id, created_at) VALUES (?, 'in', ?, '', ?, '[]', '', 'ignored', ?, ?, ?)",
			newId("i"),
			"",
			(parsed.from?.[0]?.email ?? "").toLowerCase().slice(0, 320),
			refused,
			emailId,
			Date.now(),
		);
		return "error" in from ? "unauthenticated" : "too large";
	}
	raw ??= await readBlob(deps.bucket, email.blob_id);
	if (!raw) return "blob missing";
	// Destroyed while the blob was read: nothing left to apply it for.
	if (!store.one("SELECT 1 AS x FROM email WHERE id = ?", emailId)) return "gone";
	// Moved to Junk (or marked junk) since the job was queued: the invitation isn't applied.
	if (isJunk(store, emailId)) return "junk";
	const ics = new TextDecoder().decode(partBytes(raw, partId));
	// The server applies the message, so its changes carry no actor (Store `actor` null).
	const handler = new DavHandler(store, deps.accountId, deps.addresses);
	const sender = (from as { address: string }).address;
	return handler.applyItip(ics, sender, emailId, parsed.messageId?.[0] ?? null).detail;
}
