// SPDX-License-Identifier: AGPL-3.0-only
// First-release spam rules: trust only the first Authentication-Results field,
// and only when Cloudflare wrote it (or, for an owner's Email/import, Gmail's receiving server).
// Outcomes are $junk and the Junk mailbox, never a reject.
import type { ParsedEmail } from "../mailcore";

export const TRUSTED_AUTHSERV_ID = "mx.cloudflare.net";

export interface AuthResults {
	spf: string | null;
	dkim: string | null;
	dmarc: string | null;
	/** The DMARC policy Cloudflare reported (`header.p`, `policy.dmarc`,
	 * `policy.published-domain-policy`, or `p=` in the result's comment), lowercased. */
	dmarcPolicy: string | null;
	/** The RFC 5322.From domain the DMARC result is for (`header.from`), lowercased. */
	headerFrom: string | null;
}

interface ResInfo {
	method: string;
	result: string;
	props: Map<string, string>;
	comments: string[];
}

type Token = { kind: "word" | "quoted"; value: string } | { kind: "=" };

/**
 * Tokenizes an Authentication-Results value (RFC 8601 section 2.2, RFC 5322 CFWS): words,
 * quoted strings with backslash escapes, nested comments with escapes, `=`, and `;` between parts. Text inside a
 * quoted string or comment never becomes a separator or a key, so `reason="a\" header.p=none"`
 * stays one value. Comments are returned per `;`-separated part. Null for a malformed value (an
 * unmatched `)`, or a comment or quoted string the field ends inside): every branch consumes at least one character, so the scan always ends.
 */
function tokenize(value: string): { tokens: Token[]; comments: string[] }[] | null {
	const parts: { tokens: Token[]; comments: string[] }[] = [{ tokens: [], comments: [] }];
	let part = parts[0] as { tokens: Token[]; comments: string[] };
	let i = 0;
	while (i < value.length) {
		const c = value[i] as string;
		if (c === " " || c === "\t" || c === "\r" || c === "\n") {
			i++;
		} else if (c === "(") {
			let depth = 0;
			let text = "";
			let closed = false;
			for (; i < value.length; i++) {
				const d = value[i] as string;
				if (d === "\\") {
					if (i + 1 >= value.length) break;
					text += value[++i];
					continue;
				}
				if (d === "(" && depth++ === 0) continue;
				if (d === ")" && --depth === 0) {
					i++;
					closed = true;
					break;
				}
				text += d;
			}
			// A field cut inside a comment yields nothing: what follows was never there to read.
			if (!closed) return null;
			part.comments.push(text);
		} else if (c === '"') {
			let text = "";
			let closed = false;
			for (i++; i < value.length; i++) {
				const d = value[i] as string;
				if (d === "\\") {
					if (i + 1 >= value.length) break;
					text += value[++i];
				} else if (d === '"') {
					closed = true;
					break;
				} else text += d;
			}
			if (!closed) return null;
			i++;
			part.tokens.push({ kind: "quoted", value: text });
		} else if (c === ";") {
			part = { tokens: [], comments: [] };
			parts.push(part);
			i++;
		} else if (c === "=") {
			part.tokens.push({ kind: "=" });
			i++;
		} else {
			const at = i;
			while (i < value.length && !/[\s()";=]/.test(value[i] as string)) i++;
			// Only an unmatched ")" stops a word before its first character.
			if (i === at) return null;
			part.tokens.push({ kind: "word", value: value.slice(at, i) });
		}
	}
	return parts;
}

function text(t: Token | undefined): string | null {
	return t && (t.kind === "word" || t.kind === "quoted") ? t.value : null;
}

/**
 * `method[/version]=result`, then `key=value` pairs (RFC 8601 section 2.2). The pairs are read in
 * strict sequence: at the first token out of place (an unquoted `=` inside a value) the rest of
 * the part is ignored, so a value can't resynchronize the scan onto a key of its own.
 */
function parseResInfo(part: { tokens: Token[]; comments: string[] }): ResInfo | null {
	const t = part.tokens;
	const method = t[0]?.kind === "word" ? t[0].value.split("/")[0]?.toLowerCase() : undefined;
	const result = t[1]?.kind === "=" ? text(t[2]) : null;
	if (!method || result === null) return null;
	const props = new Map<string, string>();
	for (let i = 3; i < t.length; i += 3) {
		const k = t[i];
		const v = text(t[i + 2]);
		if (k?.kind !== "word" || t[i + 1]?.kind !== "=" || v === null || t[i + 3]?.kind === "=") break;
		const key = k.value.toLowerCase();
		if (key.includes(".") && !props.has(key)) props.set(key, v);
	}
	return { method, result: result.toLowerCase(), props, comments: part.comments };
}

/**
 * Only after acceptedAuthResults has authenticated the first field's origin. Match the
 * receiver's actual passing signature, never the h= list of an unrelated signature.
 */
export function signedListHeaders(parsed: Pick<ParsedEmail, "headers">): boolean {
	const auth = parsed.headers.find(([n]) => n.toLowerCase() === "authentication-results");
	if (!auth) return false;
	const results = tokenize(auth[1])?.slice(1).map(parseResInfo) ?? [];
	const signatures: Map<string, string>[] = [];
	for (const [n, v] of parsed.headers) {
		if (n.toLowerCase() !== "dkim-signature") continue;
		const tags = new Map<string, string>();
		for (const tag of v.split(";")) {
			if (!tag.trim()) continue;
			const eq = tag.indexOf("=");
			const name = tag.slice(0, eq).trim();
			if (eq < 1 || tags.has(name)) return false;
			tags.set(name, tag.slice(eq + 1).replace(/[ \t\r\n]/g, ""));
		}
		signatures.push(tags);
	}
	return results.some((r) => {
		if (r?.method !== "dkim" || r.result !== "pass") return false;
		const d = (
			r.props.get("header.d") ?? r.props.get("header.i")?.split("@").at(-1)
		)?.toLowerCase();
		const s = r.props.get("header.s")?.toLowerCase();
		const b = r.props.get("header.b");
		if (!d || !b || b.length < 8) return false;
		const matching = signatures.filter(
			(tags) =>
				tags.get("d")?.toLowerCase() === d &&
				(!s || tags.get("s")?.toLowerCase() === s) &&
				tags.get("b")?.startsWith(b),
		);
		if (matching.length !== 1) return false;
		const signed = matching[0]?.get("h")?.toLowerCase().split(":") ?? [];
		return signed.includes("list-unsubscribe") && signed.includes("list-unsubscribe-post");
	});
}

/**
 * Authserv-id of the receiving server whose result is accepted for mail the owner imported
 * (`email.imported_by = 'owner'`, no receipt): Gmail's, for a mailbox history moved over with
 * Email/import.
 */
export const IMPORT_AUTHSERV_ID = "mx.google.com";

/** `authResult.authserv` for a result read from an owner import's Gmail field. */
export const IMPORT_AUTHSERV_LABEL = `${IMPORT_AUTHSERV_ID} (import)`;

/**
 * Parses the first Authentication-Results field (RFC 8601) when `authserv` wrote it, or null.
 * A stored parse always holds the first one (mailcore keeps it ahead of every other list), which
 * is the topmost field, added by the last server that handled the message. Comments and quoted
 * strings are tokenized, so `smtp.mailfrom="a; dmarc=pass"` or `(…; dmarc=pass)` can't stand in
 * for the real result.
 */
function firstAuthResults(
	parsed: Pick<ParsedEmail, "headers">,
	authserv: string,
): AuthResults | null {
	const first = parsed.headers.find(([name]) => name.toLowerCase() === "authentication-results");
	if (!first) return null;
	const parts = tokenize(first[1]);
	if (!parts) return null;
	const [head, ...rest] = parts;
	if (text(head?.tokens[0])?.toLowerCase() !== authserv) return null;
	const results = rest.map(parseResInfo).filter((r): r is ResInfo => r !== null);
	const result = (method: string) => results.find((r) => r.method === method) ?? null;
	const dmarc = result("dmarc");
	// A message signed more than once passes DKIM when any signature verifies.
	const dkim = results.find((r) => r.method === "dkim" && r.result === "pass") ?? result("dkim");
	const policy =
		dmarc?.props.get("header.p") ??
		dmarc?.props.get("policy.dmarc") ??
		dmarc?.props.get("policy.published-domain-policy") ??
		dmarc?.comments.map((c) => /\bp=(\w+)/i.exec(c)?.[1]).find(Boolean) ??
		null;
	return {
		spf: result("spf")?.result ?? null,
		dkim: dkim?.result ?? null,
		dmarc: dmarc?.result ?? null,
		dmarcPolicy: policy?.toLowerCase() ?? null,
		headerFrom: dmarc?.props.get("header.from")?.toLowerCase() ?? null,
	};
}

/**
 * Parses the first Authentication-Results field (RFC 8601). Returns null if it isn't Cloudflare's.
 */
export function trustedAuthResults(parsed: Pick<ParsedEmail, "headers">): AuthResults | null {
	return firstAuthResults(parsed, TRUSTED_AUTHSERV_ID);
}

/**
 * The result read from the first Authentication-Results field when Gmail's receiving server
 * (`mx.google.com`) wrote it, or null. Only for mail the owner imported: a lower or repeated
 * `mx.google.com` field is never read, since a sender can add those.
 */
export function importedAuthResults(parsed: Pick<ParsedEmail, "headers">): AuthResults | null {
	// Gmail writes its Authentication-Results right under the Received field of its own MX hop.
	// Mail that reached Gmail another way (POP fetch, Gmail's import, the owner's own sends) has
	// no such hop, and a sender-written mx.google.com field there could be the topmost one.
	const at = parsed.headers.findIndex(([n]) => n.toLowerCase() === "authentication-results");
	if (at < 0) return null;
	let received: string | null = null;
	for (let i = at - 1; i >= 0; i--) {
		const [name, value] = parsed.headers[i] as [string, string];
		if (name.toLowerCase() === "received") {
			received = value;
			break;
		}
	}
	// Bounded: Received values are capped by mailcore, and the pattern has no nested repeats.
	if (!received || !GMAIL_MX_HOP.test(received)) return null;
	return firstAuthResults(parsed, IMPORT_AUTHSERV_ID);
}

/** `... by mx.google.com with ESMTP(S)/SMTP ...`: Gmail's MX accepting the message over SMTP. */
const GMAIL_MX_HOP = /\bby\s{1,8}mx\.google\.com\s{1,8}with\s{1,8}(?:e?smtps?a?)\b/i;

/** Where an email came from, for which Authentication-Results field it may be judged by. */
export interface AuthOrigin {
	/** The email was made by the owner's Email/import (`email.imported_by = 'owner'`, no receipt). */
	ownerImport?: boolean;
	/**
	 * The email has no receipt (imported or built here), so it never passed Cloudflare: an
	 * mx.cloudflare.net field in it was written by someone else and is not trusted.
	 */
	noReceipt?: boolean;
}

/**
 * The Authentication-Results this server accepts for an email: Cloudflare's first field, or for an
 * owner import whose first field isn't Cloudflare's, Gmail's first field. `authserv` names the
 * source.
 */
export function acceptedAuthResults(
	parsed: Pick<ParsedEmail, "headers">,
	origin: AuthOrigin = {},
): (AuthResults & { authserv: string }) | null {
	const trusted = origin.noReceipt || origin.ownerImport ? null : trustedAuthResults(parsed);
	if (trusted) return { ...trusted, authserv: TRUSTED_AUTHSERV_ID };
	if (!origin.ownerImport) return null;
	const imported = importedAuthResults(parsed);
	return imported ? { ...imported, authserv: IMPORT_AUTHSERV_LABEL } : null;
}

/**
 * From fields in the whole header block: `fromCount`, or for a parse stored before it existed the
 * fields in a header list known to be whole. -1 when it can't be known.
 */
function fromFields(
	parsed: Pick<ParsedEmail, "fromCount" | "headers" | "headersTruncated">,
): number {
	if (typeof parsed.fromCount === "number") return parsed.fromCount;
	if (parsed.headersTruncated !== false || !Array.isArray(parsed.headers)) return -1;
	return parsed.headers.filter(([n]) => n.toLowerCase() === "from").length;
}

type FromParts = Pick<
	ParsedEmail,
	"from" | "fromCount" | "fromAddresses" | "headers" | "headersTruncated" | "truncated"
>;

/**
 * Mailboxes in the From field: `fromAddresses`, or for a parse stored before it existed the
 * length of `from` when the budget cut no list. -1 when it can't be known.
 */
function fromMailboxes(parsed: FromParts): number {
	if (typeof parsed.fromAddresses === "number") return parsed.fromAddresses;
	return parsed.truncated === true ? -1 : (parsed.from?.length ?? 0);
}

/**
 * The address of the only mailbox in the only From field, lowercased, or null (RFC 5322 section
 * 3.6.2 allows one From field). The counts cover the whole header block and the whole field, so
 * a long header block or a From list the budget cut is judged like any other; a legacy parse
 * whose header list was cut fails closed.
 */
export function singleFrom(parsed: FromParts): string | null {
	if (parsed.from?.length !== 1 || fromMailboxes(parsed) !== 1 || fromFields(parsed) !== 1)
		return null;
	const address = (parsed.from[0]?.email ?? "").toLowerCase();
	return address.includes("@") ? address : null;
}

/**
 * The single authenticated From address of a message, or why there isn't one. DMARC must pass
 * for the domain of the only address in the only From field (RFC 7489 section 3.1), in a result
 * `acceptedAuthResults` takes for the email's origin.
 */
export function authenticatedFrom(
	parsed: FromParts,
	origin: AuthOrigin = {},
): { address: string } | { error: string } {
	const auth = acceptedAuthResults(parsed, origin);
	if (auth?.dmarc !== "pass")
		return { error: `not authenticated (dmarc=${auth?.dmarc ?? "none"})` };
	if (fromFields(parsed) !== 1) return { error: "not exactly one From field" };
	if (parsed.from?.length !== 1 || fromMailboxes(parsed) !== 1)
		return { error: "not exactly one From address" };
	const address = (parsed.from[0]?.email ?? "").toLowerCase();
	const at = address.lastIndexOf("@");
	const domain = at < 0 ? "" : address.slice(at + 1);
	if (!auth.headerFrom || domain !== auth.headerFrom)
		return {
			error: `From domain ${domain || "none"} isn't the DMARC domain ${auth.headerFrom ?? "none"}`,
		};
	return { address };
}

export function spamVerdict(parsed: Pick<ParsedEmail, "headers">): {
	junk: boolean;
	reason: string | null;
} {
	const auth = trustedAuthResults(parsed);
	if (
		auth?.dmarc === "fail" &&
		(auth.dmarcPolicy === "reject" || auth.dmarcPolicy === "quarantine")
	) {
		return { junk: true, reason: `dmarc=fail p=${auth.dmarcPolicy}` };
	}
	return { junk: false, reason: null };
}
