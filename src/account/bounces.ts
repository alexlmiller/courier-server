// SPDX-License-Identifier: AGPL-3.0-only
// Bounce / DSN detection and delivery lifecycle event tracking.
// Matches inbound Delivery Status Notifications against recent outbound submissions, updates
// `recipient_status`, and surfaces bounces in the Inbox as high-importance notices.
import { insertEmail, mailboxByRole } from "../jmap/mail";
import { type ParsedEmail, parseEmail, partBytes } from "../mailcore";
import { IMPORTANT, recordTriage } from "../triage";
import { RULES_VERSION } from "../triage/rules";
import { writeBlob } from "./blobs";
import type { Store } from "./store";

const BOUNCE_WINDOW_MS = 14 * 86_400_000;

const BOUNCE_SENDER_LOCAL = /^(?:mailer-daemon|postmaster|mail-daemon|bounce|bounces)$/i;
const BOUNCE_SUBJECT =
	/\b(?:undelivered\s+mail|delivery\s+status\s+notification\s*\(?failure\)?|mail\s+delivery\s+failed|delivery\s+(?:incomplete|failure|failed|has\s+failed)|returned\s+mail|address\s+not\s+found|message\s+not\s+delivered|permanent\s+failure)\b/i;

const FINAL_RCPT =
	/^Final-Recipient:[ \t]*(?:rfc822[ \t]*;[ \t]*)?<?([^\s@<>;]+@[^\s@<>;]+)>?[ \t]*$/im;
const DIAGNOSTIC = /^Diagnostic-Code:[ \t]*(?:smtp[ \t]*;[ \t]*)?([^\r\n]{3,200})/im;
type InboundMail = ParsedEmail & { deliveryStatus?: string };

/** Keep machine-readable delivery status separate from human text and returned mail. */
export function parseInbound(raw: Uint8Array): InboundMail {
	const parsed: InboundMail = parseEmail(raw);
	const root = parsed.parts[0];
	if (root?.type !== "multipart/report") return parsed;
	const status = parsed.parts.find(
		(p) => p.parentId === root.partId && p.type === "message/delivery-status",
	);
	if (status && status.size <= 65536 && status.end - status.bodyStart <= 98304) {
		try {
			parsed.deliveryStatus = new TextDecoder().decode(partBytes(raw, status.partId));
		} catch {
			// An unreadable status report must not prevent delivery of the notice itself.
		}
	}
	return parsed;
}

export function failedRecipients(parsed: InboundMail): Map<string, string> {
	const failures = new Map<string, string>();
	const report = parsed.parts[0]?.type === "multipart/report";
	const text = report ? parsed.deliveryStatus : parsed.searchText?.slice(0, 8192);
	if (!text) return failures;
	for (const block of text.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n/)) {
		const action = /^Action:[ \t]*(\S+)/im.exec(block)?.[1]?.toLowerCase();
		if ((report || action) && action !== "failed") continue;
		if (/^Status:[ \t]*[24]\./im.test(block)) continue;
		const recipient = FINAL_RCPT.exec(block)?.[1]?.toLowerCase();
		if (!recipient || recipient.length > 254) continue;
		const diagnostic = DIAGNOSTIC.exec(block)?.[1]?.trim();
		if (!report && !action && !/^5\d\d\b/.test(diagnostic ?? "")) continue;
		failures.set(recipient, (diagnostic || parsed.subject || "Delivery failed").slice(0, 200));
		if (failures.size >= 100) break;
	}
	return failures;
}

export interface BounceMatch {
	matched: boolean;
	submissionIds: string[];
	recipients: string[];
	detail: string;
}

function isBounceMessage(parsed: ParsedEmail, mailFrom: string): boolean {
	const ct =
		parsed.headers.find(([n]) => n.toLowerCase() === "content-type")?.[1]?.toLowerCase() ?? "";
	if (ct.includes("multipart/report") && ct.includes("delivery-status")) return true;
	const fromAddr = parsed.from?.[0]?.email?.toLowerCase() ?? "";
	const local = fromAddr.slice(0, Math.max(0, fromAddr.indexOf("@")));
	const envEmpty = mailFrom.trim() === "" || mailFrom.trim() === "<>";
	const subj = parsed.subject ?? "";
	if ((envEmpty || BOUNCE_SENDER_LOCAL.test(local)) && BOUNCE_SUBJECT.test(subj)) return true;
	return false;
}

/**
 * Inspects an incoming non-junk message for a DSN / bounce referencing a recent outbound send.
 * Updates `recipient_status` and logs `EmailSubmission` changes inside the caller's transaction.
 */
export function applyInboundBounce(
	store: Store,
	parsed: ParsedEmail,
	mailFrom: string,
	now: number,
): BounceMatch {
	if (!isBounceMessage(parsed, mailFrom)) {
		return { matched: false, submissionIds: [], recipients: [], detail: "" };
	}
	const failures = failedRecipients(parsed);
	let detail = "";
	const since = now - BOUNCE_WINDOW_MS;

	const matchedSubs = new Set<string>();
	const matchedRcpts = new Set<string>();
	for (const [addr, reason] of failures) {
		const matches = store.all<{ submission_id: string; rcpt: string }>(
			`SELECT r.submission_id, r.rcpt
			 FROM recipient_status r
			 JOIN outbox o ON o.id = r.submission_id
			 WHERE r.rcpt = ? COLLATE NOCASE
			   AND r.updated_at >= ?
			   AND r.state IN ('pending', 'accepted', 'deferred')
			 LIMIT 2`,
			addr,
			since,
		);
		// An address alone cannot choose between two recent submissions.
		const row = matches[0];
		if (!row || matches.length !== 1) continue;
		detail ||= reason;
		store.run(
			"UPDATE recipient_status SET state = 'bounced', smtp_reply = ?, updated_at = ? WHERE submission_id = ? AND rcpt = ?",
			reason,
			now,
			row.submission_id,
			row.rcpt,
		);
		matchedSubs.add(row.submission_id);
		matchedRcpts.add(row.rcpt);
	}

	for (const subId of matchedSubs) {
		store.change("EmailSubmission", subId, "u");
	}
	return {
		matched: matchedSubs.size > 0,
		submissionIds: [...matchedSubs],
		recipients: [...matchedRcpts],
		detail,
	};
}

export type DeliveryEventKind =
	| "delivered"
	| "deferred"
	| "bounced"
	| "failed"
	| "complained"
	| "suppressed";

const VALID_EVENTS = new Set<DeliveryEventKind>([
	"delivered",
	"deferred",
	"bounced",
	"failed",
	"complained",
	"suppressed",
]);

export interface DeliveryEventInput {
	submissionId?: string;
	recipient: string;
	event: DeliveryEventKind;
	detail?: string;
	at?: number;
}

export function isDeliveryEventKind(v: unknown): v is DeliveryEventKind {
	return typeof v === "string" && VALID_EVENTS.has(v as DeliveryEventKind);
}

/**
 * Applies a lifecycle delivery event (`delivered`, `deferred`, `bounced`, `failed`, `complained`,
 * `suppressed`) to `recipient_status`. For `bounced`/`failed`, also places a concise high-importance
 * bounce notice in the Inbox.
 */
export async function applyDeliveryEvent(
	store: Store,
	bucket: R2Bucket,
	domain: string,
	own: string[],
	input: DeliveryEventInput,
	checkWriter: () => void,
): Promise<{ updated: boolean; submissionId: string | null; noticeEmailId: string | null }> {
	const now = input.at ?? Date.now();
	const rcpt = input.recipient.trim().toLowerCase();
	const detail = (input.detail ?? input.event).slice(0, 200);
	const row = input.submissionId
		? store.one<{ submission_id: string; rcpt: string; state: string }>(
				"SELECT submission_id, rcpt, state FROM recipient_status WHERE submission_id = ? AND lower(rcpt) = ? LIMIT 1",
				input.submissionId,
				rcpt,
			)
		: store.one<{ submission_id: string; rcpt: string; state: string }>(
				`SELECT submission_id, rcpt, state FROM recipient_status
				 WHERE lower(rcpt) = ? AND updated_at >= ?
				 ORDER BY updated_at DESC LIMIT 1`,
				rcpt,
				now - BOUNCE_WINDOW_MS,
			);
	if (!row) return { updated: false, submissionId: null, noticeEmailId: null };

	const status =
		input.event === "complained" || input.event === "suppressed" ? "failed" : input.event;
	let noticeBlob: { blobId: string; parsed: ParsedEmail } | null = null;
	const needsNotice =
		(status === "bounced" || status === "failed") &&
		row.state !== "bounced" &&
		row.state !== "failed";

	if (needsNotice) {
		const date = new Date(now).toUTCString();
		const msgId = `<bounce-${row.submission_id}-${now}@${domain}>`;
		const body = [
			`Delivery to ${row.rcpt} ${status}.`,
			"",
			`Submission: ${row.submission_id}`,
			`Details: ${detail}`,
		].join("\r\n");
		const raw = new TextEncoder().encode(
			[
				`From: Mail Delivery <postmaster@${domain}>`,
				`To: ${own[0] ?? `postmaster@${domain}`}`,
				`Subject: Delivery ${status}: ${row.rcpt}`,
				`Date: ${date}`,
				`Message-ID: ${msgId}`,
				"Auto-Submitted: auto-replied",
				"Content-Type: text/plain; charset=utf-8",
				"",
				body,
				"",
			].join("\r\n"),
		);
		const blobId = await writeBlob(bucket, raw);
		noticeBlob = { blobId, parsed: parseEmail(raw) };
	}

	checkWriter();
	// The blob upload yields. A concurrent callback may already have filed the notice.
	if (noticeBlob) {
		const current = store.one<{ state: string }>(
			"SELECT state FROM recipient_status WHERE submission_id = ? AND rcpt = ?",
			row.submission_id,
			row.rcpt,
		);
		if (!current || current.state === "bounced" || current.state === "failed")
			return { updated: false, submissionId: row.submission_id, noticeEmailId: null };
	}
	let noticeEmailId: string | null = null;
	store.tx(() => {
		store.run(
			"UPDATE recipient_status SET state = ?, smtp_reply = ?, updated_at = ? WHERE submission_id = ? AND rcpt = ?",
			status,
			detail,
			now,
			row.submission_id,
			row.rcpt,
		);
		store.change("EmailSubmission", row.submission_id, "u");
		if (noticeBlob) {
			const inboxId = mailboxByRole(store, "inbox");
			noticeEmailId = insertEmail(store, {
				blobId: noticeBlob.blobId,
				receiptId: null,
				parsed: noticeBlob.parsed,
				receivedAt: now,
				mailboxIds: inboxId ? [inboxId] : [],
				keywords: [IMPORTANT],
			});
			const thread = store.one<{ t: string }>(
				"SELECT thread_id AS t FROM email WHERE id = ?",
				noticeEmailId,
			);
			if (thread) {
				recordTriage(
					store,
					noticeEmailId,
					thread.t,
					{
						importance: "high",
						reason: "delivery bounce",
						category: "transactional",
						rollupKey: null,
						facts: [],
						cards: [],
						sensitive: true,
						replyAsk: null,
						fromOwner: false,
					},
					false,
					own,
				);
			}
		}
	});
	// Reference RULES_VERSION so static check stays aligned if needed
	void RULES_VERSION;
	return { updated: true, submissionId: row.submission_id, noticeEmailId };
}
