// SPDX-License-Identifier: AGPL-3.0-only
// JMAP VacationResponse (RFC 8621 section 8, urn:ietf:params:jmap:vacationresponse) and safe
// inbound auto-reply delivery (RFC 3834 loop, bulk, bounce, and 7-day per-sender guards).

import { singleFrom } from "../account/spam";
import type { Store } from "../account/store";
import type { ParsedEmail } from "../mailcore";
import { isBulk, isRoleSender } from "../push/policy";
import { header } from "../triage/rules";
import { checkIfInState } from "./changes";
import { utcDateMs, utf8Length } from "./mail";
import { type Args, MethodError, resultMap, type SetError } from "./protocol";
import type { SubmissionContext } from "./submission";

export const VACATION_ID = "singleton";
export const VACATION_META_KEY = "vacation_response";
export const VACATION_DEDUP_MS = 7 * 24 * 60 * 60 * 1000;

const MAX_SUBJECT_BYTES = 500;
const MAX_TEXT_BYTES = 32_768;
const MAX_HTML_BYTES = 65_536;
const MSG_ID = /^[^\s<>\p{Cc}]+$/u;
const ADDRESS = /^[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+$/;

export interface VacationResponse {
	id: "singleton";
	isEnabled: boolean;
	fromDate: string | null;
	toDate: string | null;
	subject: string | null;
	textBody: string | null;
	htmlBody: string | null;
}

export interface VacationReplyPayload {
	to: string;
	from: string;
	subject: string;
	textBody: string | null;
	htmlBody: string | null;
	inReplyTo?: string;
	references?: string;
}

export interface VacationReplyDeps {
	store: Store;
	email?: SendEmail;
	sendEnabled: boolean;
}

const DEFAULT_VACATION: VacationResponse = {
	id: VACATION_ID,
	isEnabled: false,
	fromDate: null,
	toDate: null,
	subject: null,
	textBody: null,
	htmlBody: null,
};

function cleanHeaderValue(s: string): string {
	return s.replace(/[\r\n\0]+/g, " ").trim();
}

function normalizeUtc(iso: string): string {
	const ms = utcDateMs(iso);
	if (ms === null) throw new Error("invalid date");
	return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Reads the mailbox's singleton VacationResponse (RFC 8621 section 8). */
export function getVacationResponse(store: Store): VacationResponse {
	const raw = store.meta(VACATION_META_KEY);
	if (!raw) return { ...DEFAULT_VACATION };
	try {
		const parsed = JSON.parse(raw) as Partial<VacationResponse>;
		return {
			id: VACATION_ID,
			isEnabled: parsed.isEnabled === true,
			fromDate: typeof parsed.fromDate === "string" ? parsed.fromDate : null,
			toDate: typeof parsed.toDate === "string" ? parsed.toDate : null,
			subject: typeof parsed.subject === "string" ? parsed.subject : null,
			textBody: typeof parsed.textBody === "string" ? parsed.textBody : null,
			htmlBody: typeof parsed.htmlBody === "string" ? parsed.htmlBody : null,
		};
	} catch {
		return { ...DEFAULT_VACATION };
	}
}

export function vacationGet(ctx: SubmissionContext, args: Args): Args {
	const { store } = ctx;
	if (store.policy.shared)
		throw new MethodError("forbidden", "vacation response is only available on personal mailboxes");
	const ids = args.ids === null || args.ids === undefined ? [VACATION_ID] : (args.ids as string[]);
	const list: VacationResponse[] = [];
	const notFound: string[] = [];
	for (const id of ids) {
		if (id === VACATION_ID) {
			if (!list.length) list.push(getVacationResponse(store));
		} else {
			notFound.push(id);
		}
	}
	return {
		accountId: store.accountId,
		state: store.state("VacationResponse"),
		list,
		notFound,
	};
}

function validatePatch(
	current: VacationResponse,
	patch: Args,
): { next: VacationResponse } | { error: SetError } {
	const allowed = new Set(["isEnabled", "fromDate", "toDate", "subject", "textBody", "htmlBody"]);
	const bad: string[] = [];
	for (const key of Object.keys(patch)) {
		if (!allowed.has(key)) bad.push(key);
	}
	if (bad.length) return { error: { type: "invalidProperties", properties: bad } };

	const next: VacationResponse = { ...current };
	if ("isEnabled" in patch) {
		if (typeof patch.isEnabled !== "boolean")
			return {
				error: { type: "invalidProperties", properties: ["isEnabled"] },
			};
		next.isEnabled = patch.isEnabled;
	}
	for (const key of ["fromDate", "toDate"] as const) {
		if (key in patch) {
			const val = patch[key];
			if (val === null) {
				next[key] = null;
			} else if (typeof val === "string" && utcDateMs(val) !== null) {
				next[key] = normalizeUtc(val);
			} else {
				return {
					error: {
						type: "invalidProperties",
						properties: [key],
						description: `${key} must be an ISO-8601 UTC date string or null`,
					},
				};
			}
		}
	}
	if (next.fromDate && next.toDate) {
		const fromMs = utcDateMs(next.fromDate) ?? 0;
		const toMs = utcDateMs(next.toDate) ?? 0;
		if (fromMs > toMs) {
			return {
				error: {
					type: "invalidProperties",
					properties: ["fromDate", "toDate"],
					description: "fromDate must be before or equal to toDate",
				},
			};
		}
	}
	if ("subject" in patch) {
		const val = patch.subject;
		if (val !== null && (typeof val !== "string" || utf8Length(val) > MAX_SUBJECT_BYTES)) {
			return {
				error: {
					type: "invalidProperties",
					properties: ["subject"],
					description: `subject must be a string up to ${MAX_SUBJECT_BYTES} bytes or null`,
				},
			};
		}
		next.subject = val;
	}
	if ("textBody" in patch) {
		const val = patch.textBody;
		if (val !== null && (typeof val !== "string" || utf8Length(val) > MAX_TEXT_BYTES)) {
			return {
				error: {
					type: "invalidProperties",
					properties: ["textBody"],
					description: `textBody must be a string up to ${MAX_TEXT_BYTES} bytes or null`,
				},
			};
		}
		next.textBody = val;
	}
	if ("htmlBody" in patch) {
		const val = patch.htmlBody;
		if (val !== null && (typeof val !== "string" || utf8Length(val) > MAX_HTML_BYTES)) {
			return {
				error: {
					type: "invalidProperties",
					properties: ["htmlBody"],
					description: `htmlBody must be a string up to ${MAX_HTML_BYTES} bytes or null`,
				},
			};
		}
		next.htmlBody = val;
	}
	return { next };
}

export function vacationSet(ctx: SubmissionContext, args: Args): Args {
	const { store } = ctx;
	if (store.policy.shared)
		throw new MethodError("forbidden", "vacation response is only available on personal mailboxes");
	if (store.actor?.startsWith("agent:"))
		throw new MethodError("forbidden", "agents can't change vacation response");
	checkIfInState(store, "VacationResponse", args);
	const oldState = store.state("VacationResponse");
	const created: Args = resultMap();
	const notCreated: Record<string, SetError> = resultMap();
	const updated: Args = resultMap();
	const notUpdated: Record<string, SetError> = resultMap();
	const destroyed: string[] = [];
	const notDestroyed: Record<string, SetError> = resultMap();

	for (const cid of Object.keys((args.create ?? {}) as Record<string, Args>)) {
		notCreated[cid] = { type: "singleton" };
	}
	for (const id of (args.destroy ?? []) as string[]) {
		notDestroyed[id] = { type: "singleton" };
	}

	store.tx(() => {
		for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Args>)) {
			if (id !== VACATION_ID) {
				notUpdated[id] = { type: "notFound" };
				continue;
			}
			const current = getVacationResponse(store);
			const checked = validatePatch(current, patch);
			if ("error" in checked) {
				notUpdated[id] = checked.error;
				continue;
			}
			const { next } = checked;
			store.setMeta(VACATION_META_KEY, JSON.stringify(next));
			// Reset per-sender dedup when enabling fresh or changing the scheduled window.
			if (
				(!current.isEnabled && next.isEnabled) ||
				(next.isEnabled && (current.fromDate !== next.fromDate || current.toDate !== next.toDate))
			) {
				store.run("DELETE FROM vacation_sent");
			}
			store.change("VacationResponse", VACATION_ID, "u");
			updated[id] = null;
		}
	});

	return {
		accountId: store.accountId,
		oldState,
		newState: store.state("VacationResponse"),
		created,
		updated,
		destroyed,
		notCreated,
		notUpdated,
		notDestroyed,
	};
}

/** True when RFC 3834 headers indicate an automated, list, or bulk message. */
function isAutomatedOrBulk(parsed: ParsedEmail): boolean {
	const autoSubmitted = header(parsed, "Auto-Submitted")?.trim().toLowerCase();
	if (autoSubmitted && autoSubmitted !== "no") return true;
	const precedence = header(parsed, "Precedence")?.trim().toLowerCase();
	if (precedence && /^(bulk|junk|list|auto[_-]?reply)$/.test(precedence)) return true;
	if (header(parsed, "X-Auto-Response-Suppress")) return true;
	if (header(parsed, "Auto-Response-Suppress")) return true;
	if (header(parsed, "List-Id") || header(parsed, "List-Unsubscribe")) return true;
	if (header(parsed, "X-Courier-Auto-Forwarded") || header(parsed, "X-Failed-Recipients"))
		return true;
	return isBulk(parsed);
}

/**
 * Inside the ingest transaction: if VacationResponse is enabled and active, and the incoming
 * message is a direct non-bulk human message from a sender not replied to in 7 days, records
 * the dedup entry and enqueues a `vacation-reply` job. Returns true when a reply was queued.
 */
export function maybeEnqueueVacationReply(
	store: Store,
	parsed: ParsedEmail,
	receipt: { mail_from: string; rcpt_to: string },
	own: readonly string[],
	now = Date.now(),
): boolean {
	if (store.policy.shared) return false;
	const cfg = getVacationResponse(store);
	if (!cfg.isEnabled) return false;
	const hasText = !!cfg.textBody?.trim();
	const hasHtml = !!cfg.htmlBody?.trim();
	if (!hasText && !hasHtml) return false;

	if (cfg.fromDate) {
		const fromMs = utcDateMs(cfg.fromDate);
		if (fromMs !== null && now < fromMs) return false;
	}
	if (cfg.toDate) {
		const toMs = utcDateMs(cfg.toDate);
		if (toMs !== null && now > toMs) return false;
	}

	// RFC 3834 section 2: never auto-reply to null reverse-path (bounces/DSNs).
	if (!receipt.mail_from.trim()) return false;
	if (isAutomatedOrBulk(parsed)) return false;

	const fromAddr = singleFrom(parsed);
	if (!fromAddr || !ADDRESS.test(fromAddr)) return false;

	const ownList = own.map((a) => a.trim().toLowerCase()).filter(Boolean);
	const ownSet = new Set(ownList);
	if (ownSet.has(fromAddr)) return false;
	if (isRoleSender(fromAddr)) return false;

	// Must be directly addressed in To or Cc to one of the mailbox's own addresses or rcpt_to.
	const rcpt = receipt.rcpt_to.trim().toLowerCase();
	const directAddrs = [...(parsed.to ?? []), ...(parsed.cc ?? [])].map((a) =>
		a.email.trim().toLowerCase(),
	);
	const matchedOwn = directAddrs.find((a) => ownSet.has(a));
	const directlyAddressed = !!matchedOwn || (!!rcpt && directAddrs.includes(rcpt));
	if (!directlyAddressed) return false;

	const replyFrom = matchedOwn ?? (ownSet.has(rcpt) ? rcpt : ownList[0]);
	if (!replyFrom) return false;

	// Deduplicate: at most once per sender per 7 days.
	const cutoff = now - VACATION_DEDUP_MS;
	const prev = store.one<{ sent_at: number }>(
		"SELECT sent_at FROM vacation_sent WHERE sender = ?",
		fromAddr,
	);
	if (prev && prev.sent_at > cutoff) return false;

	store.run("DELETE FROM vacation_sent WHERE sent_at <= ?", cutoff);
	store.run("INSERT OR REPLACE INTO vacation_sent (sender, sent_at) VALUES (?, ?)", fromAddr, now);

	const origSubject = cleanHeaderValue(parsed.subject ?? "");
	const subject = cfg.subject?.trim()
		? cleanHeaderValue(cfg.subject).slice(0, MAX_SUBJECT_BYTES)
		: origSubject
			? (/^re:/i.test(origSubject) ? origSubject : `Re: ${origSubject}`).slice(0, MAX_SUBJECT_BYTES)
			: "Out of office";

	const origMsgId = parsed.messageId?.find((m) => MSG_ID.test(m));
	const priorRefs = (parsed.references ?? []).filter((m) => MSG_ID.test(m)).slice(-8);
	const refs = origMsgId ? [...new Set([...priorRefs, origMsgId])] : priorRefs;

	const payload: VacationReplyPayload = {
		to: fromAddr,
		from: replyFrom,
		subject,
		textBody: hasText ? cfg.textBody : null,
		htmlBody: hasHtml ? cfg.htmlBody : null,
		...(origMsgId ? { inReplyTo: `<${origMsgId}>` } : {}),
		...(refs.length ? { references: refs.map((r) => `<${r}>`).join(" ") } : {}),
	};
	store.enqueueJob("vacation-reply", now, payload);
	return true;
}

function htmlToPlainText(html: string): string {
	return html
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|li|tr)>/gi, "\n")
		.replace(/<[^>]+>/g, "")
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** Sends a queued vacation auto-reply once. Never retries on transport error to prevent loops. */
export async function runVacationReply(
	deps: VacationReplyDeps,
	payload: VacationReplyPayload,
): Promise<boolean> {
	if (!deps.sendEnabled || !deps.email) return true;
	const to = payload.to?.trim().toLowerCase();
	const fromEmail = payload.from?.trim().toLowerCase();
	if (!to || !fromEmail || !ADDRESS.test(to) || !ADDRESS.test(fromEmail)) return true;

	const identity = deps.store.one<{ name: string }>(
		"SELECT name FROM identity WHERE lower(email) = ? ORDER BY rowid LIMIT 1",
		fromEmail,
	);
	const displayName = identity?.name ? cleanHeaderValue(identity.name).slice(0, 120) : "";
	const headers: Record<string, string> = {
		"Auto-Submitted": "auto-replied",
		Precedence: "auto_reply",
		"X-Auto-Response-Suppress": "All",
	};
	if (payload.inReplyTo) headers["In-Reply-To"] = cleanHeaderValue(payload.inReplyTo);
	if (payload.references) headers.References = cleanHeaderValue(payload.references);

	const text =
		payload.textBody?.trim() || (payload.htmlBody ? htmlToPlainText(payload.htmlBody) : "");
	if (!text && !payload.htmlBody?.trim()) return true;

	const message: Record<string, unknown> = {
		from: displayName ? { name: displayName, email: fromEmail } : fromEmail,
		to: [to],
		subject: cleanHeaderValue(payload.subject || "Out of office").slice(0, MAX_SUBJECT_BYTES),
		headers,
	};
	if (text) message.text = text;
	if (payload.htmlBody?.trim()) message.html = payload.htmlBody;

	try {
		await deps.email.send(message as unknown as EmailMessageBuilder);
	} catch (e) {
		console.warn("vacation auto-reply failed", (e as Error).message);
	}
	return true;
}
