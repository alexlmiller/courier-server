// SPDX-License-Identifier: AGPL-3.0-only
// Sign-in links ("magic links") in a new message, for the `loginLink` key fact and the `link`
// alert (docs/extensions/apns.md). Read from the decoded body parts; never fetched (AGENTS.md).
import { htmlBodies, type ParsedEmail } from "../mailcore";

const MAX_LINK = 1024;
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

/** The first item also carries the visible body, even for code-only HTML
 * (an empty href and label). Plain text needs no extra queue payload. */
export type LoginAnchor = {
	href: string;
	text: string;
	context?: string;
	visibleText?: string;
	/** Possible credentials outside the visible body. Privacy veto only. */
	suppressed?: true;
	malformed?: true;
};

const MAX_VISIBLE = 8192;
const MAX_DEPTH = 96;
const VOID = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;
const BLOCK = /^(?:article|aside|br|div|h[1-6]|hr|li|p|pre|section|table|td|th|tr)$/;
const EXCLUDED = /^(?:blockquote|footer|nav|head|noscript|template|svg)$/;
const EXCLUDED_MARKER =
	/(?:^|[\s_-])(?:footer|preheader|signature|quoted?|gmail_attr|moz-cite-prefix|applemailsignature|hidden)(?:[\s_-]|$)/i;
const HIDDEN_STYLE =
	/(?:^|;)(?:display:none|visibility:(?:hidden|collapse)|mso-hide:all|(?:max-height|opacity|font-size):0(?:px|pt|em|%)?)(?:;|!|$)/i;
const SENSITIVE =
	/\b(?:sign[-_ ]?in|log[-_ ]?in|magic[-_ ]?link|otp|auth|verify|reset[-_ ]?password|(?:security|verification|access) code)\b|[?&](?:\w{0,24}_)?(?:token|otp|code)=/i;
/** Textual boundaries can occur even in unstructured HTML. Stop anchors and
 * code extraction at the same line. */
export function startsLoginHistory(line: string): boolean {
	return /^(?:>|On .+ wrote:$|--$|-{2,}\s*(?:Original|Forwarded) Message|Begin forwarded message:|From: .+@|unsubscribe\b|manage (?:your )?(?:preferences|subscription)\b|privacy policy\b|©)/i.test(
		line,
	);
}

function decodeText(text: string): string {
	return text.replace(
		/&(?:#(x[\da-f]{1,8}|\d{1,10})|nbsp|amp|gt|lt|quot|apos);/gi,
		(s, n: string | undefined) => {
			if (n) return codePoint(/^x/i.test(n) ? Number.parseInt(n.slice(1), 16) : Number(n));
			switch (s.toLowerCase()) {
				case "&amp;":
					return "&";
				case "&lt;":
					return "<";
				case "&gt;":
					return ">";
				case "&quot;":
					return '"';
				case "&apos;":
					return "'";
				default:
					return " ";
			}
		},
	);
}

/** One pass per tag. A quoted value can itself contain '>' or an apparent href. */
function tagEnd(html: string, offset: number): number {
	let quote = "";
	for (let i = offset; i < html.length; i++) {
		const c = html.charAt(i);
		if (quote) {
			if (c === quote) quote = "";
		} else if (c === '"' || c === "'") quote = c;
		else if (c === ">") return i;
		else if (c === "<") return -1;
	}
	return -1;
}

function attributes(source: string) {
	let href: string | undefined;
	let excluded = false;
	let history = false;
	const attrs = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/g;
	for (const match of source.matchAll(attrs)) {
		const name = match[1]?.toLowerCase();
		const raw = match[2] ?? match[3] ?? match[4] ?? "";
		if (name === "href") {
			if (href !== undefined) return null;
			href = raw;
		} else if (name === "class" || name === "id" || name === "role") {
			const value = decodeText(raw);
			excluded ||= EXCLUDED_MARKER.test(value) || /^(?:contentinfo|navigation)$/i.test(value);
			history ||= /^(?:x_)?divRplyFwdMsg$/i.test(value);
		} else if (name === "style") {
			excluded ||= HIDDEN_STYLE.test(decodeText(raw).replace(/\s/g, ""));
		} else if (name === "hidden" || (name === "aria-hidden" && /^true$/i.test(raw)))
			excluded = true;
	}
	return { href, excluded, history };
}

type Span = { href: string; start: number; end: number };

/** A bounded, forward-only scan. Keep offsets in visible text so that a CTA gets
 * only nearby blocks, never another link's wording or an unrelated section. */
function scan(html: string): LoginAnchor[] | null {
	const stack: string[] = [];
	const spans: Span[] = [];
	const chunks: string[] = [];
	let excludedDepth = 0;
	let history = false;
	let suppressed = false;
	let length = 0;
	let pending = "";
	let open: Span | undefined;
	let count = 0;
	function append(raw: string) {
		if (!raw) return;
		const value = decodeText(raw).replace(/\s+/g, " ");
		if (excludedDepth || history) {
			suppressed ||= SENSITIVE.test(value);
			return;
		}
		if (!value.trim()) {
			pending ||= " ";
			return;
		}
		if (length) {
			if (value.startsWith(" ")) pending ||= " ";
			chunks.push(pending);
			length += pending.length;
		}
		if (open && open.start < 0) open.start = length;
		pending = value.endsWith(" ") ? " " : "";
		const text = value.trim();
		chunks.push(text);
		length += text.length;
	}
	const tag = /<(\/?)([a-z][\w:-]*)(?=[\s/>])/iy;
	const rawText = {
		style: /<\/style\s*>/gi,
		script: /<\/script\s*>/gi,
		textarea: /<\/textarea\s*>/gi,
		title: /<\/title\s*>/gi,
	};
	let i = 0;
	while (i < html.length) {
		const start = html.indexOf("<", i);
		if (start < 0) {
			append(html.slice(i));
			break;
		}
		append(html.slice(i, start));
		if (html.startsWith("<!--", start)) {
			const end = html.indexOf("-->", start + 4);
			if (end < 0) return null;
			suppressed ||= SENSITIVE.test(html.slice(start, end));
			i = end + 3;
			continue;
		}
		tag.lastIndex = start;
		const match = tag.exec(html);
		if (!match && !/^<[!?]/.test(html.slice(start, start + 2))) {
			append("<");
			i = start + 1;
			continue;
		}
		const end = tagEnd(html, start + 1);
		if (end < 0) return null;
		i = end + 1;
		if (!match?.[2]) continue;
		const name = match[2].toLowerCase();
		if (
			!match[1] &&
			(name === "style" || name === "script" || name === "textarea" || name === "title")
		) {
			// Raw text may contain apparent closing tags and links.
			const close = rawText[name];
			close.lastIndex = i;
			const endTag = close.exec(html);
			if (!endTag) return null;
			suppressed ||= SENSITIVE.test(html.slice(i, endTag.index));
			i = close.lastIndex;
			continue;
		}
		if (match[1]) {
			const index = stack.lastIndexOf(name);
			if (index < 0) continue;
			if (open && name === "a") {
				if (open.start >= 0) spans.push({ ...open, end: length });
				else suppressed ||= SENSITIVE.test(decodeText(open.href));
				open = undefined;
			}
			if (open && stack.indexOf("a", index) >= 0) return null;
			stack.length = index;
			if (stack.length < excludedDepth) excludedDepth = 0;
		} else {
			const attr = attributes(html.slice(tag.lastIndex, end));
			if (!attr) return null;
			history ||= attr.history;
			if (name === "a" && (++count > MAX_ANCHORS || stack.includes("a"))) return null;
			if (!VOID.test(name)) {
				if (stack.length >= MAX_DEPTH) return null;
				stack.push(name);
				if (!excludedDepth && (EXCLUDED.test(name) || attr.excluded)) excludedDepth = stack.length;
			}
			if (name === "a" && attr.href) {
				if (excludedDepth || history || attr.href.length > MAX_LINK)
					suppressed ||= SENSITIVE.test(decodeText(attr.href));
				else open = { href: attr.href, start: -1, end: -1 };
			}
		}
		if (/^(?:article|section|hr)$/.test(name)) pending = "\n\n";
		else if (BLOCK.test(name) && pending.length < 2) pending = "\n";
	}
	if (open || excludedDepth) return null;
	const all = chunks.join("");
	let stop = 0;
	for (const line of all.split("\n")) {
		if (startsLoginHistory(line)) break;
		stop += line.length + 1;
	}
	stop = Math.min(stop, all.length);
	// Never manufacture a shorter code by cutting a token at the text budget.
	if (stop > MAX_VISIBLE) stop = all.lastIndexOf("\n", MAX_VISIBLE);
	const text = all.slice(0, Math.max(0, stop)).trimEnd();
	suppressed ||= SENSITIVE.test(all.slice(text.length));
	const found: LoginAnchor[] = [];
	for (const [index, span] of spans.entries()) {
		if (span.end > text.length || span.end - span.start > MAX_ANCHOR_TEXT) {
			suppressed ||= SENSITIVE.test(decodeText(span.href));
			continue;
		}
		const before = text.slice(Math.max(span.start - 160, spans[index - 1]?.end ?? 0), span.start);
		const after = text.slice(
			span.end,
			Math.min(span.end + 160, spans[index + 1]?.start ?? text.length),
		);
		const left = before.split("\n\n").at(-1)?.split("\n").slice(-2).join(" ") ?? "";
		const right = after.split("\n\n")[0]?.split("\n").slice(0, 2).join(" ") ?? "";
		found.push({
			href: span.href,
			text: text.slice(span.start, span.end).replace(/\s+/g, " "),
			context: `${left} ${right}`.replace(/\s+/g, " ").trim(),
		});
	}
	if (!found.length) found.push({ href: "", text: "" });
	const first = found[0] as LoginAnchor;
	first.visibleText = text;
	if (suppressed) first.suppressed = true;
	return found;
}

export function anchors(html: string): { href: string; text: string }[] {
	if (html.length > MAX_HTML) return [];
	return (scan(html) ?? []).filter((a) => a.href).map(({ href, text }) => ({ href, text }));
}

/** Mailcore also lists text/plain parts in htmlBody when synthesizing the other presentation. */
export function hasHtmlBody(parsed: ParsedEmail): boolean {
	const ids = new Set(parsed.htmlBody);
	return !!parsed.parts?.some((p) => ids.has(p.partId) && p.type === "text/html");
}

/** No fallback to a flattened HTML preview or the other MIME alternative if HTML evidence is missing. */
export function visibleLoginText(parsed: ParsedEmail, links: readonly LoginAnchor[]): string {
	if (hasHtmlBody(parsed)) return links[0]?.visibleText ?? "";
	return parsed.searchText?.trim() ? parsed.searchText : (parsed.preview ?? "");
}

/** Carry bounded HTML evidence across the queue boundary. Only the account
 * decides whether a URL is a login, using the same detector as re-triage. */
export function loginAnchors(raw: Uint8Array, parsed: ParsedEmail): LoginAnchor[] {
	if (!hasHtmlBody(parsed)) return [];
	const malformed: LoginAnchor[] = [{ href: "", text: "", visibleText: "", malformed: true }];
	try {
		// Keep independent presentations apart. Ask for one extra Unicode scalar
		// so we can tell whether the final HTML part exceeded the byte budget.
		const bodies = htmlBodies(raw, MAX_HTML + 4);
		const body = bodies[0];
		if (bodies.length !== 1 || !body || new TextEncoder().encode(body).length > MAX_HTML)
			return malformed;
		return scan(body) ?? malformed;
	} catch {
		return malformed;
	}
}
