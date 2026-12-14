// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The quoted history under a reply in a plain-text body, so a thread reads as each message's own
 * words. The same rules as courier's `QuotedHistory` (Sources/MailCore/Security/QuotedHistory.swift):
 * - History starts at an "On … wrote:" line (or a translation, possibly wrapped onto two lines)
 *   with quoted lines under it, an "-----Original Message-----" line, or an Outlook header block
 *   ("From:" then "Sent:"/"Date:" and "Subject:"), with any blank lines or underscore rule above it.
 * - A forward is new content: a forward marker before the history, or an Outlook header whose
 *   Subject is FW:/Fwd:, leaves the body whole.
 * - Answers written between quoted lines keep those quotes. Only a quoted run that ends the body
 *   is history.
 * - Nothing is cut when no text of the message's own comes before the history.
 */
export function splitQuoted(text: string): { own: string; quote: string } | null {
	const lines = text.split("\n");
	const start = historyStart(lines);
	if (start === null) return null;
	let cut = start;
	while (cut > 0 && (blank(lines[cut - 1] as string) || rule(lines[cut - 1] as string))) cut--;
	const own = lines.slice(0, cut);
	if (!own.some((l) => !blank(l))) return null;
	return { own: own.join("\n"), quote: `\n${lines.slice(cut).join("\n")}` };
}

/** The body's own words: `text` without its quoted history. */
export function ownWords(text: string): string {
	return splitQuoted(text)?.own ?? text;
}

function historyStart(lines: string[]): number | null {
	for (let i = 0; i < lines.length; i++) {
		const line = (lines[i] as string).trim();
		if (isForward(line)) return null;
		if (line.startsWith("---") && /original message/i.test(line)) return i;
		const end = attributionEnd(lines, i);
		if (end !== null) {
			const rest = lines.slice(end + 1);
			if (rest.some((l) => !blank(l) && !quoted(l))) return trailingQuote(lines);
			return i;
		}
		if (line.startsWith("From:") && outlookHeader(lines, i))
			return forwardSubject(lines, i) ? null : i;
	}
	return trailingQuote(lines);
}

function trailingQuote(lines: string[]): number | null {
	let i = lines.length;
	while (i > 0 && blank(lines[i - 1] as string)) i--;
	let first: number | null = null;
	while (i > 0 && (quoted(lines[i - 1] as string) || blank(lines[i - 1] as string))) {
		i--;
		if (quoted(lines[i] as string)) first = i;
	}
	return first;
}

const blank = (s: string) => s.trim() === "";
const rule = (s: string) => /^_{10,}$/.test(s.trim());
const quoted = (s: string) => /^ *>/.test(s);

/** Gmail's "---------- Forwarded message ---------", Thunderbird's "-------- Forwarded Message --------", Apple Mail's "Begin forwarded message:". */
function isForward(line: string): boolean {
	return (
		(line.startsWith("---") && /forwarded message/i.test(line)) ||
		/^begin forwarded message/i.test(line)
	);
}

const ATTRIBUTION_START = /^(On|Am|Le|El|Il|Op) /;
const ATTRIBUTION_VERB = /(wrote|schrieb|a écrit|escribió|ha scritto|schreef)/;

function attributionEnd(lines: string[], i: number): number | null {
	const first = (lines[i] as string).trim();
	if (!ATTRIBUTION_START.test(first) || first.length >= 300) return null;
	const says = (s: string) => s.endsWith(":") && ATTRIBUTION_VERB.test(s);
	let end: number | null = null;
	if (says(first)) end = i;
	else if (i + 1 < lines.length) {
		const next = (lines[i + 1] as string).trim();
		if (next.length < 150 && !quoted(next) && says(`${first} ${next}`)) end = i + 1;
	}
	if (end === null || !lines.slice(end + 1).some(quoted)) return null;
	return end;
}

function outlookHeader(lines: string[], i: number): boolean {
	const next = lines.slice(i + 1, i + 6).map((l) => l.trim());
	return (
		next.some((l) => l.startsWith("Sent:") || l.startsWith("Date:")) &&
		next.some((l) => l.startsWith("Subject:"))
	);
}

function forwardSubject(lines: string[], i: number): boolean {
	return lines.slice(i + 1, i + 6).some((l) => /^subject:\s*fwd?:/i.test(l.trim()));
}
