// SPDX-License-Identifier: AGPL-3.0-only
// Sign-in links ("magic links") in a new message, for the `loginLink` key fact and the `link`
// alert (docs/extensions/apns.md). Read from the decoded body parts; never fetched (AGENTS.md).
import { trustedAuthResults } from "../account/spam";
import { htmlBodies, type ParsedEmail } from "../mailcore";

/** Subject words of a message that may carry a sign-in link (the preview would match newsletters). */
export const LINK_WORDS =
	/\b(sign[- ]?in|log[- ]?in|magic link|verify|verification|confirm|activate|one[- ]time link|access link)\b/i;
/** Words in an anchor's text or a URL's path that mark it as the sign-in link itself. */
const ANCHOR_WORDS =
	/\b(sign[- ]?in|log[- ]?in|magic|verify|confirm|activate|access|continue|open)\b|^\s*(?:click here|here)\s*$/i;
const PATH_WORDS = /(sign[-_]?in|log[-_]?in|magic|verify|confirm|activate|auth|token|session|otp)/i;
const MAX_LINK = 1024;
const MAX_LINKS = 2;
/** HTML scanned per message, across all its HTML parts. */
const MAX_HTML = 256 * 1024;
/** Anchors examined per message. */
const MAX_ANCHORS = 2000;
/** Anchor text kept, in characters. */
const MAX_ANCHOR_TEXT = 500;

/** The character for a numeric entity, or U+FFFD when it names no valid code point. */
function codePoint(n: number): string {
	return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "\uFFFD";
}

/** A link we may show: https, a host, no userinfo, bounded length. Null otherwise. */
export function cleanLink(href: string): string | null {
	const decoded = href
		.trim()
		.replace(/&amp;/gi, "&")
		.replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => codePoint(Number.parseInt(h, 16)))
		.replace(/&#(\d+);/g, (_m, d: string) => codePoint(Number(d)));
	if (decoded.length > MAX_LINK) return null;
	let u: URL;
	try {
		u = new URL(decoded);
	} catch {
		return null;
	}
	if (u.protocol !== "https:" || !u.hostname || u.username || u.password) return null;
	return u.toString();
}

/** The link's path names a sign-in step. The host and query don't count. */
function signInPath(link: string): boolean {
	try {
		return PATH_WORDS.test(new URL(link).pathname);
	} catch {
		return false;
	}
}

/** The quoted or bare `href` value in an `<a` tag's attribute text, or null. */
function hrefOf(attrs: string): string | null {
	const m = /(?:^|\s)href\s*=\s*/i.exec(attrs);
	if (!m) return null;
	const rest = attrs.slice(m.index + m[0].length, m.index + m[0].length + 2050);
	const q = rest[0];
	if (q === '"' || q === "'") {
		const end = rest.indexOf(q, 1);
		return end < 0 ? null : rest.slice(1, end);
	}
	return /^[^\s]{1,2048}/.exec(rest)?.[0] ?? null;
}

/** Text with tags removed and whitespace collapsed, in one pass. */
function stripTags(html: string): string {
	let out = "";
	let inTag = false;
	for (const c of html) {
		if (c === "<") inTag = true;
		else if (c === ">" && inTag) {
			inTag = false;
			out += " ";
		} else if (!inTag) out += c;
	}
	return out.replace(/\s+/g, " ");
}

/**
 * Anchors with an href, found with indexOf only: each search starts past the previous match, so
 * the scan is linear in the HTML whatever its shape (a regex here backtracked quadratically on
 * `<a href="x" ` repeated without `>`).
 */
export function anchors(html: string): { href: string; text: string }[] {
	const out: { href: string; text: string }[] = [];
	const lower = html.toLowerCase();
	// The next `</a` at or after the scan position; -1 once there is none left.
	let closeAt = 0;
	let i = 0;
	// Only `<a` tags count against MAX_ANCHORS: `<article>`, `<aside>` or `<abbr>` don't use it up.
	for (let n = 0; n < MAX_ANCHORS; ) {
		const start = lower.indexOf("<a", i);
		if (start < 0) break;
		const after = lower[start + 2];
		if (after !== undefined && !/[\s>/]/.test(after)) {
			i = start + 2;
			continue;
		}
		n++;
		const gt = html.indexOf(">", start);
		if (gt < 0) break;
		i = gt + 1;
		const href = hrefOf(html.slice(start + 2, gt));
		if (href === null) continue;
		if (closeAt >= 0 && closeAt < i) closeAt = lower.indexOf("</a", i);
		const end = closeAt < 0 ? i : Math.min(closeAt, i + MAX_ANCHOR_TEXT);
		out.push({ href, text: stripTags(html.slice(i, end)) });
	}
	return out;
}

/**
 * Up to two sign-in links, or none when the subject doesn't read like a sign-in message or the
 * message didn't pass DMARC. A hint only: it never throws.
 */
export function loginLinks(raw: Uint8Array, parsed: ParsedEmail): string[] {
	// A hint for alerts only: a bad message must never block ingest.
	try {
		return findLinks(raw, parsed);
	} catch {
		return [];
	}
}

/** Strips punctuation that ends the sentence around a plain-text URL. */
function trimTrailing(url: string): string {
	return url.replace(/[.,;:!?*'"]+$/, "");
}

function findLinks(raw: Uint8Array, parsed: ParsedEmail): string[] {
	if (!LINK_WORDS.test(parsed.subject ?? "")) return [];
	// Only authenticated mail gets a `loginLink` fact; skip the scan for anything else.
	if (trustedAuthResults(parsed)?.dmarc !== "pass") return [];
	const found: string[] = [];
	const add = (href: string) => {
		const link = cleanLink(href);
		if (link && found.length < MAX_LINKS && !found.includes(link)) found.push(link);
	};
	const anchorWords = (a: { href: string; text: string }) => {
		if (ANCHOR_WORDS.test(a.text)) return true;
		const link = cleanLink(a.href);
		return !!link && signInPath(link);
	};
	if (parsed.htmlBody.length) {
		let html: string[] = [];
		try {
			html = htmlBodies(raw, MAX_HTML);
		} catch {
			// No HTML to read; the plain text below still counts.
		}
		for (const h of html) for (const a of anchors(h)) if (anchorWords(a)) add(a.href);
	}
	if (!found.length)
		for (const m of parsed.searchText
			.slice(0, 16_384)
			.matchAll(/https:\/\/[^\s<>"')\]]{1,1024}/g)) {
			const url = trimTrailing(m[0]);
			const link = cleanLink(url);
			if (link && signInPath(link)) add(url);
		}
	return found;
}
