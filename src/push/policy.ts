// SPDX-License-Identifier: AGPL-3.0-only
// Alert policy (docs/extensions/apns.md "Alert policy"): which new messages raise a visible
// alert. Fallback importance comes from header facts, the sent history and
// the synced sender overrides.
import { authenticatedFrom } from "../account/spam";
import type { Store } from "../account/store";
import { findObjects } from "../jmap/objects";
import type { ParsedEmail } from "../mailcore";
import { detectLogin } from "../triage/login";

/** Setting key the server reads: `{ "<address or @domain>": "alert" | "quiet" }`. */
export const SENDER_OVERRIDES_KEY = "alerts.senderOverrides";

export type AlertReason = "code" | "link" | "override" | "important" | "contact";

const CODE_WORDS =
	/\b(code|passcode|verification|verify|one[- ]time|otp|sign[- ]?in|log[- ]?in|2fa|security code)\b/i;
/**
 * A code-like token: 3+3 spaced/dashed digits, an alphanumeric code with a digit, or 4-8 digits
 * (never a bare 19xx/20xx year). Every repetition is bounded.
 */
export const CODE_TOKEN =
	/\b\d{3}[- ]\d{3}\b|\b(?=[A-Z0-9-]{0,8}\d)[A-Z0-9]{3,4}-?[A-Z0-9]{3,4}\b|\b(?!(?:19|20)\d\d\b)\d{4,8}\b/;
const CODE_TOKEN_G = new RegExp(CODE_TOKEN.source, "g");
/** Prefix right before a token that marks a masked card or account suffix, not a code. */
const SUFFIX_BEFORE =
	/(?:…|\.{3}|\*+|(?:^|[^a-zA-Z])[xX]+|\bending\s+(?:in|with)(?:\s*(?:…|\.{3}|[*xX-]))?)\s*$/i;

/** Built-in dev-tool sender domains, merged with Setting `triage.devSenders`. */
export const BUILTIN_DEV_SENDERS: readonly string[] = [
	"@github.com",
	"@gitlab.com",
	"@sentry.io",
	"@vercel.com",
];
/** Grafana Cloud's sending domains. */
export const GRAFANA_HOSTS = /^(?:[a-z0-9-]+\.)*grafana\.(?:com|net)$/i;
/** Local parts of self-hosted monitoring/alerting senders. */
export const ALERT_LOCALS = new Set(["grafana", "alertmanager", "prometheus"]);
/** Alert subject prefix (`[FIRING:n]` or `[RESOLVED]`). */
export const GRAFANA_SUBJECT = /^\[(FIRING:\d{1,6}|RESOLVED)\]/;

/** Local parts of automated/role senders (never treated as a human contact or unknown person). */
const ROLE_LOCALS = new Set([
	"noreply",
	"no-reply",
	"no_reply",
	"donotreply",
	"do-not-reply",
	"do_not_reply",
	"notification",
	"notifications",
	"alert",
	"alerts",
	"auto-reply",
	"autoreply",
	"receipt",
	"receipts",
	"order",
	"orders",
	"invoice",
	"invoices",
	"billing",
	"shipment-tracking",
	"shipping",
	"tracking",
	"statement",
	"statements",
	"account",
	"accounts",
	"reservation",
	"reservations",
	"support",
	"customer-service",
	"customerservice",
	"reimbursements",
	"reimbursement",
	"developer",
	"info",
	"hello",
	"reminder",
	"reminders",
	"registration",
	"mailer-daemon",
	"bounce",
	"bounces",
	"postmaster",
	"daily",
]);
const ROLE_PREFIX =
	/^(?:no[._-]?reply|do[._-]?not[._-]?reply|auto[._-]?reply)(?:$|[._-]|alerts?$|accounts?$|notifications?$)/i;

export function localOf(addr: string): string {
	const at = addr.lastIndexOf("@");
	return (at >= 0 ? addr.slice(0, at) : addr).toLowerCase();
}

export function domainOf(addr: string): string {
	const at = addr.lastIndexOf("@");
	return at >= 0 ? addr.slice(at + 1).toLowerCase() : "";
}

/** Whether `sender` matches any entry (exact lowercase address, or `@domain` including subdomains). */
export function senderMatches(sender: string, entries: readonly string[]): boolean {
	const s = sender.toLowerCase();
	const domain = domainOf(s);
	return entries.some((raw) => {
		const entry = raw.trim().toLowerCase();
		if (!entry) return false;
		if (entry.startsWith("@")) {
			const d = entry.slice(1);
			return domain === d || domain.endsWith(`.${d}`);
		}
		return s === entry;
	});
}

/** Whether `sender` is a role/automated address rather than a person. */
export function isRoleSender(sender: string): boolean {
	const local = localOf(sender);
	return ROLE_LOCALS.has(local) || ROLE_PREFIX.test(local);
}

/**
 * Sender is on the account's primary domain or a `triage.machineDomains` `@domain`, and is not
 * one of the owner's own addresses or a pitch address.
 */
export function isOwnDomainMachine(
	sender: string,
	own: readonly string[],
	primaryDomain?: string,
	machineDomains: readonly string[] = [],
	pitchAddresses: readonly string[] = [],
): boolean {
	const s = sender.toLowerCase();
	const domain = domainOf(s);
	if (!domain) return false;
	if (own.some((a) => a.toLowerCase() === s)) return false;
	if (pitchAddresses.some((a) => a.toLowerCase() === s)) return false;
	const entries: string[] = [];
	const primary = primaryDomain?.trim().toLowerCase().replace(/^@/, "");
	if (primary) entries.push(`@${primary}`);
	for (const raw of machineDomains) {
		const e = raw.trim().toLowerCase();
		if (!e) continue;
		if (e.startsWith("@")) {
			if (e.length > 1) entries.push(e);
		} else if (!e.includes("@")) {
			entries.push(`@${e}`);
		}
	}
	return senderMatches(s, entries);
}

function header(parsed: ParsedEmail, name: string): string | null {
	const lower = name.toLowerCase();
	return parsed.headers.find(([n]) => n.toLowerCase() === lower)?.[1]?.trim() ?? null;
}

/** Mailing lists, newsletters and automated mail (RFC 2369, RFC 2919, RFC 3834). */
export function isBulk(parsed: ParsedEmail): boolean {
	if (header(parsed, "List-Id") || header(parsed, "List-Unsubscribe")) return true;
	const precedence = header(parsed, "Precedence")?.toLowerCase();
	if (precedence === "bulk" || precedence === "list" || precedence === "junk") return true;
	const auto = header(parsed, "Auto-Submitted")?.toLowerCase();
	return !!auto && auto !== "no";
}

/**
 * Extracts a sign-in or verification code from the subject or preview, or null. Rejects card and
 * account suffixes (`…0123`, `...0123`, `x0123`, `*0123`, `ending in 0123`, `(…0123)`, `XXXXX123`)
 * and phone-number segments; strips the separator from `NNN NNN` / `NNN-NNN` codes.
 */
export function extractCode(parsed: ParsedEmail): string | null {
	const text = `${parsed.subject ?? ""}\n${parsed.preview}`;
	if (!CODE_WORDS.test(text)) return null;
	CODE_TOKEN_G.lastIndex = 0;
	for (const m of text.matchAll(CODE_TOKEN_G)) {
		const token = m[0];
		const idx = m.index ?? 0;
		// Masked account numbers like XXXXX123 or XX0123 are never codes.
		if (/^X{2,}\d+$/.test(token)) continue;
		const before = text.slice(Math.max(0, idx - 24), idx);
		if (SUFFIX_BEFORE.test(before)) continue;
		// Skip segments of a phone number like 800-555-1234.
		if (/^\d{3}[- ]\d{3}$/.test(token)) {
			const after = text.slice(idx + token.length, idx + token.length + 2);
			if (/^[- ]\d/.test(after) || /\d[- ]$/.test(before)) continue;
			return token.replace(/[- ]/g, "");
		}
		if (/^\d{4}$/.test(token) && /\d{3}[- ]\d{3}[- ]$/.test(before)) continue;
		return token;
	}
	return null;
}

/** A sign-in or verification code: a code word and a valid code token in the subject or preview. */
export function isCode(parsed: ParsedEmail): boolean {
	return extractCode(parsed) !== null;
}

/** Setting key: addresses or `@domain`s whose `[FIRING]`/`[RESOLVED]` mail is an alert. */
export const ALERT_SENDERS_KEY = "triage.alertSenders";
/** Setting key: addresses that receive inbound pitches (e.g. `team@example.org`). */
export const PITCH_ADDRESSES_KEY = "triage.pitchAddresses";
/** Setting key: extra dev-tool addresses or `@domain`s, merged with `BUILTIN_DEV_SENDERS`. */
export const DEV_SENDERS_KEY = "triage.devSenders";
/** Setting key: extra `@domain`s whose non-owner, non-contact senders count as own-domain dev services. */
export const MACHINE_DOMAINS_KEY = "triage.machineDomains";
/** Setting key: per-sender category overrides `{ "<address or @domain>": "<category>" }`. */
export const SENDER_CATEGORY_KEY = "triage.senderCategory";

/** Reads a Setting whose value is a list of strings, lowercased and trimmed. */
export function settingList(store: Store, key: string): string[] {
	const list = findObjects(store, "Setting", "key", key)[0]?.value;
	if (!Array.isArray(list)) return [];
	return list
		.filter((v): v is string => typeof v === "string")
		.map((v) => v.trim().toLowerCase())
		.filter(Boolean);
}

/** The sender, or its `@domain`, is listed in the Setting `key` (an array of strings). */
export function listedSender(store: Store, key: string, sender: string): boolean {
	return senderMatches(sender, settingList(store, key));
}

export function override(store: Store, sender: string): "alert" | "quiet" | null {
	const setting = findObjects(store, "Setting", "key", SENDER_OVERRIDES_KEY)[0];
	const map = (setting?.value ?? null) as Record<string, unknown> | null;
	if (!map || typeof map !== "object" || Array.isArray(map)) return null;
	// Addresses are case-insensitive, so keys are compared lowercased. An exact address beats its
	// domain.
	const s = sender.toLowerCase();
	const domain = `@${s.slice(s.lastIndexOf("@") + 1)}`;
	let byAddress: unknown;
	let byDomain: unknown;
	for (const [k, v] of Object.entries(map)) {
		const key = k.toLowerCase();
		if (key === s && byAddress === undefined) byAddress = v;
		else if (key === domain && byDomain === undefined) byDomain = v;
	}
	const v = byAddress ?? byDomain;
	return v === "alert" || v === "quiet" ? v : null;
}

/** Looks up `triage.senderCategory` for `sender`; exact address beats `@domain`. */
export function senderCategorySetting(store: Store, sender: string): string | null {
	const setting = findObjects(store, "Setting", "key", SENDER_CATEGORY_KEY)[0];
	const map = (setting?.value ?? null) as Record<string, unknown> | null;
	if (!map || typeof map !== "object" || Array.isArray(map)) return null;
	const s = sender.toLowerCase();
	const domain = `@${s.slice(s.lastIndexOf("@") + 1)}`;
	let byAddress: unknown;
	let byDomain: unknown;
	for (const [k, v] of Object.entries(map)) {
		const key = k.trim().toLowerCase();
		if (key === s && byAddress === undefined) byAddress = v;
		else if (key === domain && byDomain === undefined) byDomain = v;
	}
	const v = byAddress ?? byDomain;
	return typeof v === "string" ? v : null;
}

/**
 * True when the address is a known contact: either an accepted outbound send / imported Sent
 * recipient (`correspondent`) or an address in the user's CardDAV address book (`contact_email`).
 */
export function isContact(store: Store, sender: string): boolean {
	const addr = sender.toLowerCase();
	return !!store.one(
		`SELECT 1 AS x FROM correspondent WHERE address = ?
		 UNION ALL
		 SELECT 1 AS x FROM contact_email WHERE address = ?
		 LIMIT 1`,
		addr,
		addr,
	);
}

/** GitHub, alert and dev-tool senders whose mail must never match sign-in codes or links. */
export function isNotifier(
	parsed: ParsedEmail,
	sender: string,
	opts: {
		alertSender?: boolean | undefined;
		devSenders?: readonly string[] | undefined;
	} = {},
): boolean {
	const s = sender.toLowerCase();
	const domain = domainOf(s);
	const local = localOf(s);
	if (domain === "github.com") return true;
	if (senderMatches(s, BUILTIN_DEV_SENDERS)) return true;
	if (opts.devSenders?.length && senderMatches(s, opts.devSenders)) return true;
	if (opts.alertSender || GRAFANA_HOSTS.test(domain) || ALERT_LOCALS.has(local)) return true;
	if (GRAFANA_SUBJECT.test(parsed.subject ?? "")) return true;
	return false;
}

/**
 * Why a new Inbox message should alert, or null for no alert. Only mail whose From passes DMARC
 * alerts, so a forged sender can't borrow a contact's standing or push a fake code through Focus.
 * A Sure login code/link beats "quiet" (mute); blocked senders already went to Junk before this.
 */
export function alertReason(
	store: Store,
	parsed: ParsedEmail,
	/** From triage: importance high and Sure login code/link flags. */
	t: { important?: boolean; loginLink?: boolean; loginCode?: boolean } = {},
): AlertReason | null {
	const auth = authenticatedFrom(parsed);
	if (!("address" in auth)) return null;
	const sender = auth.address.toLowerCase();
	// Sure login code/link runs above Mute and applies to all senders (including dev tools).
	const det =
		t.loginCode !== undefined || t.loginLink !== undefined
			? null
			: detectLogin(parsed, { authFrom: sender });
	if (t.loginCode || det?.code?.tier === "sure") return "code";
	if (t.loginLink || det?.links.some((l) => l.tier === "sure")) return "link";
	const o = override(store, sender);
	if (o === "quiet") return null;
	if (o === "alert") return "override";
	if (!isBulk(parsed) && !isRoleSender(sender) && isContact(store, sender)) return "contact";
	// Triage judged this message important (docs/extensions/triage.md), bulk or not.
	return t.important ? "important" : null;
}

/** Alert levels a PushDevice can choose (docs/extensions/apns.md). */
export type AlertLevel = "codes" | "important" | "all";
export const ALERT_LEVELS: readonly AlertLevel[] = ["codes", "important", "all"];

/** Whether a device at `level` gets an alert of `kind`. */
export function levelAllows(level: unknown, kind: string): boolean {
	if (kind === "code" || kind === "link") return true;
	if (level === "codes") return false;
	if (level === "all") return true;
	return kind !== "other";
}

/** Some device takes every new message (level `all`). */
export function wantsEveryAlert(store: Store): boolean {
	return !!store.one(
		"SELECT 1 AS x FROM x_object WHERE type = 'PushDevice' AND json_extract(data, '$.alertLevel') = 'all' LIMIT 1",
	);
}

/** The first From address, lowercased, for the quiet override on level `all`. */
export function senderOf(parsed: ParsedEmail): string {
	return (parsed.from?.[0]?.email ?? "").toLowerCase();
}
