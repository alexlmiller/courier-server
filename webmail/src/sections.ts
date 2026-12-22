// SPDX-License-Identifier: AGPL-3.0-only
import type { Email } from "./types.js";

// Only the reader folds content. Drafts, forwards and bulk mail keep their complete layout.
export function canFold(
	email: Pick<Email, "subject" | "keywords"> & { triage?: { category: string } | null },
) {
	const category = email.triage?.category;
	return (
		!email.keywords.$draft &&
		(!category || category === "person" || category === "other") &&
		!/^\s*(?:fwd?|wg|tr|rv|enc|i)\s*:/i.test(email.subject)
	);
}

/** True when link text looks like a URL for a different host, or uses punycode (phishing cue). */
export function suspiciousLink(url: URL, text: string): boolean {
	if (url.hostname.toLowerCase().includes("xn--")) return true;
	const trimmed = text.trim();
	const shown = /^https?:\/\/([^/\s]+)/i.exec(trimmed);
	if (shown?.[1]) {
		const shownHost = shown[1].toLowerCase().replace(/:\d+$/, "");
		if (shownHost && shownHost !== url.hostname.toLowerCase()) return true;
	}
	return false;
}

export type Marker = "quote" | "signature" | "attribution" | "outlook" | "blockquote" | "rule";
export interface Line {
	text: string;
	marker?: Marker | undefined;
}

// The marker is an internal hint on a rebuilt element. Never copy the sender's attributes.
export function markerFor(
	tag: string,
	id: string,
	classes: string,
	type: string,
): Marker | undefined {
	if (tag === "hr") return "rule";
	if (!id && !classes && tag !== "blockquote") return;
	const tokens = [id, ...classes.split(/\s+/)].map((s) => s.toLowerCase().replace(/^x_/, ""));
	if (tag === "blockquote")
		return type.toLowerCase() === "cite" || tokens.includes("gmail_quote") ? "quote" : "blockquote";
	if (
		tokens[0] === "signature" ||
		tokens[0] === "ms-outlook-mobile-signature" ||
		tokens.some((s) =>
			/^(?:gmail_signature|moz-signature|applemailsignature|yahoo_signature|protonmail_signature_block)$/.test(
				s,
			),
		)
	)
		return "signature";
	if (tokens.some((s) => /^(?:gmail_quote|yahoo_quoted(?:_\d+)?|protonmail_quote)$/.test(s)))
		return "quote";
	if (tokens.some((s) => s === "gmail_attr" || s === "moz-cite-prefix")) return "attribution";
	if (tokens.includes("divrplyfwdmsg")) return "outlook";
}

const forwarded =
	/^(?:-+\s*(?:forwarded message|weitergeleitete nachricht|message transféré|mensaje reenviado|messaggio inoltrato|mensagem encaminhada|doorgestuurd bericht)|begin forwarded message\b|début du message transféré|subject:\s*fwd?\s*:)/i;
const mobile =
	/^(?:Sent from my (?:iPhone|iPad|iPod|Android(?: phone)?|mobile device)|(?:Get|Sent from) Outlook for (?:iOS|Android)|Sent from Yahoo Mail for (?:iPhone|Android))\.?(?:\s*<https:\/\/[^\s>]+>)?$/i;
const original = /^-{3,}\s*original message\s*-{3,}$/i;

function attribution(line: string) {
	return (
		line.length < 450 &&
		/^(?:On|Am|Le|El|Il|Op|Em|Den)\s/i.test(line) &&
		/(?:\s(?:wrote|a écrit|escribió|ha scritto|escreveu)\s*|\s(?:schrieb|schreef|skrev)\s+.*):$/iu.test(
			line,
		)
	);
}

function historyStart(lines: Line[], reply: boolean) {
	// Only the final run can fold. Even an Outlook header must not swallow an
	// answer written below or between quoted lines.
	const quoted = (l: Line) =>
		l.marker === "quote" || l.marker === "blockquote" || /^>(?!=)/.test(l.text);
	const start = lines.findLastIndex((l) => !quoted(l)) + 1;
	// Outlook marks the start, but not the end. Require an actual reply and a header
	// block with a message underneath it. An isolated rule or From label isn't enough.
	if (reply) {
		const from = lines.findIndex((l) => /^from:\s*\S/i.test(l.text));
		if (from > 0 && from < start && !lines.slice(0, start).some(quoted)) {
			const headers = lines.slice(from, from + 6);
			const subject = headers.findIndex((l) => /^subject:/i.test(l.text));
			if (
				subject > 0 &&
				from + subject + 1 < lines.length &&
				(lines[from]?.marker === "outlook" ||
					headers.slice(1, subject).some((l) => /^(?:sent|date):/i.test(l.text)))
			) {
				const prev = lines[from - 1];
				return prev &&
					(prev.marker === "rule" || /^_{10,}$/.test(prev.text) || original.test(prev.text))
					? from - 1
					: from;
			}
		}
	}
	if (!start || start === lines.length) return;
	const before = lines[start - 1];
	if (!before) return;
	if (before.marker === "attribution" || attribution(before.text)) return start - 1;
	if (start > 1 && attribution([lines[start - 2]?.text, before.text].join(" "))) return start - 2;
	if (
		lines[start]?.marker === "quote" ||
		(reply && /^>\s*[^\s=\d$]/.test(lines[start]?.text ?? ""))
	)
		return start;
}

function signatureStart(lines: (Line & { index: number })[], input: Line[]) {
	let start = lines.length;
	while (start > 0 && lines[start - 1]?.marker === "signature") start--;
	if (start < lines.length) return start;
	if (mobile.test(lines[start - 1]?.text ?? "")) start--;
	// A short conventional signature only. A bare separator with no trailing space
	// needs contact information. A new paragraph after a signature can be a postscript.
	let contact = false;
	for (let i = start - 1; i >= Math.max(0, start - 9); i--) {
		const line = lines[i];
		if (!line) break;
		const { text, marker } = line;
		const next = lines[i + 1];
		if (next && next.index > line.index + 1) break;
		if (text === "--" && next && (contact || input[line.index]?.text === "-- ")) return i;
		if (marker || text.length > 120 || /^(?:>|p\.?s\.?\b)|\?/i.test(text)) break;
		if (
			/^(?:\S+@\S+|https?:\/\/\S+)$|^(?:(?:tel|mobile|office)[:. ]+)?[+\d ().-]*\d{3}[- .]\d{4}$/i.test(
				text,
			)
		)
			contact = true;
		else if (
			!text
				.split(/\s+/)
				.every((word) => /^(?:\p{Lu}\.|[\p{Lu}\p{Lt}\p{Lo}][\p{L}\p{M}'’-]*)$/u.test(word))
		)
			break;
	}
	return start < lines.length ? start : undefined;
}

// Return offsets into the original lines. Callers retain all text and markup.
export function sections(
	input: Line[],
	email: Pick<Email, "subject" | "inReplyTo" | "references">,
) {
	const lines = input
		.map((l, index) => ({ ...l, text: l.text.trim(), index }))
		.filter((l) => l.text || l.marker === "rule");
	if (
		lines.some(
			(l) =>
				forwarded.test(l.text) ||
				/\b(?:unsubscribe|manage (?:email )?preferences|view in browser)\b/i.test(l.text),
		)
	)
		return {};
	const reply = !!(
		email.inReplyTo?.length ||
		email.references?.length ||
		/^\s*(?:re|aw|sv):/i.test(email.subject)
	);
	const history = historyStart(lines, reply);
	const signature = signatureStart(lines.slice(0, history), input);
	const own = lines.slice(0, signature ?? history);
	if (!own.some((l) => l.marker !== "rule" && !/^(?:>+|--|_{10,})$/.test(l.text))) return {};
	return {
		signature: signature === undefined ? undefined : lines[signature]?.index,
		history: history === undefined ? undefined : lines[history]?.index,
	};
}
