// SPDX-License-Identifier: AGPL-3.0-only
// Just enough vCard (RFC 6350) and iCalendar (RFC 5545) reading to store an object: content-line
// unfolding, the component structure and the UID. Full parsing and JSContact/JSCalendar mapping
// belong to mailcore (calcard) when JMAP for contacts and calendars is built.

import { children, NS, type XmlElement } from "./xml";

/** Unfolds content lines (RFC 6350 section 3.2, RFC 5545 section 3.1). */
export function unfold(text: string): string[] {
	return text
		.replace(/\r?\n[ \t]/g, "")
		.split(/\r?\n/)
		.filter((l) => l.length > 0);
}

function value(line: string): string {
	// The value follows the first colon that isn't inside a quoted parameter value.
	let quoted = false;
	for (let i = 0; i < line.length; i++) {
		const c = line[i];
		if (c === '"') quoted = !quoted;
		else if (c === ":" && !quoted) return line.slice(i + 1);
	}
	return "";
}

function propName(line: string): string {
	return (/^([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)?)/.exec(line)?.[1] ?? "")
		.toUpperCase()
		.replace(/^[^.]+\./, "");
}

export interface VCardInfo {
	uid: string;
	fn: string | null;
}

/** Extracts normalized, deduplicated email addresses from a vCard's EMAIL properties. */
export function extractVCardEmails(text: string): string[] {
	const out = new Set<string>();
	let depth = 0;
	for (const line of unfold(text)) {
		const name = propName(line);
		if (name === "BEGIN") depth++;
		else if (name === "END") depth--;
		else if (depth === 1 && name === "EMAIL") {
			const raw = value(line)
				.trim()
				.replace(/^mailto:/i, "")
				.trim()
				.toLowerCase();
			if (raw.includes("@") && !/\s/.test(raw) && raw.length <= 254) out.add(raw);
		}
	}
	return [...out];
}

/** Validates one vCard 3.0 or 4.0 and returns its UID. Returns an error string when invalid. */
export function readVCard(text: string): VCardInfo | string {
	const lines = unfold(text);
	if (lines[0]?.toUpperCase() !== "BEGIN:VCARD") return "not a vCard";
	if (lines.at(-1)?.toUpperCase() !== "END:VCARD") return "vCard is not terminated";
	let depth = 0;
	let uid: string | null = null;
	let fn: string | null = null;
	let version: string | null = null;
	for (const [i, line] of lines.entries()) {
		const name = propName(line);
		if (name === "BEGIN") depth++;
		else if (name === "END") {
			depth--;
			// The first vCard ends before the last line: a second one follows.
			if (depth === 0 && i !== lines.length - 1) return "exactly one vCard per resource";
		} else if (depth === 1 && name === "UID") uid = value(line).trim();
		else if (depth === 1 && name === "FN") fn = value(line);
		else if (depth === 1 && name === "VERSION") version = value(line).trim();
		if (depth < 0 || depth > 1) return "exactly one vCard per resource";
	}
	if (version !== "3.0" && version !== "4.0") return "VERSION must be 3.0 or 4.0";
	if (!uid) return "UID is required";
	return { uid, fn };
}

export interface ICalInfo {
	uid: string;
	/** VEVENT, VTODO or VJOURNAL. */
	component: string;
	/** Bounds for time-range filters in ms UTC, widened for floating and TZID times. Null: unknown. */
	start: number | null;
	end: number | null;
}

const COMPONENTS = new Set(["VEVENT", "VTODO", "VJOURNAL"]);
/** Floating and TZID times are compared as UTC widened by the largest UTC offsets. */
const WIDEN_MS = 14 * 60 * 60_000;
const DAY_MS = 86_400_000;

/** Parses an iCalendar DATE or DATE-TIME. `exact` is false for floating and TZID times. */
export function icalTime(v: string): { ms: number; exact: boolean; date: boolean } | null {
	const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(v.trim());
	if (!m) return null;
	const ms = Date.UTC(
		Number(m[1]),
		Number(m[2]) - 1,
		Number(m[3]),
		Number(m[4] ?? 0),
		Number(m[5] ?? 0),
		Number(m[6] ?? 0),
	);
	return { ms, exact: m[7] === "Z", date: m[4] === undefined };
}

function durationMs(v: string): number | null {
	const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
		v.trim(),
	);
	if (!m) return null;
	const n = (i: number) => Number(m[i] ?? 0);
	const ms = (((n(2) * 7 + n(3)) * 24 + n(4)) * 60 + n(5)) * 60_000 + n(6) * 1000;
	return m[1] === "-" ? -ms : ms;
}

/**
 * Validates a calendar object resource (RFC 4791 section 4.1): one VCALENDAR, no METHOD, one
 * component type and one UID across its components (overrides share the UID). Returns an error
 * string when invalid.
 */
export function readICal(text: string): ICalInfo | string {
	const lines = unfold(text);
	if (lines[0]?.toUpperCase() !== "BEGIN:VCALENDAR") return "not an iCalendar object";
	if (lines.at(-1)?.toUpperCase() !== "END:VCALENDAR") return "iCalendar object is not terminated";
	const stack: string[] = [];
	let uid: string | null = null;
	let component: string | null = null;
	let start: number | null = null;
	let end: number | null = null;
	let noStart = false;
	let recurring = false;
	let seen = false;
	let cur: {
		start?: ReturnType<typeof icalTime>;
		end?: ReturnType<typeof icalTime>;
		dur?: number | null;
		rrule?: boolean;
	} | null = null;
	for (const line of lines) {
		const name = propName(line);
		const val = value(line);
		if (name === "BEGIN") {
			const comp = val.trim().toUpperCase();
			if (!stack.length && seen) return "one VCALENDAR per resource";
			seen = true;
			stack.push(comp);
			if (stack.length === 2 && COMPONENTS.has(comp)) {
				if (component && component !== comp) return "one component type per resource";
				component = comp;
				cur = {};
			}
			if (stack.length > 4) return "too deeply nested";
			continue;
		}
		if (name === "END") {
			const comp = stack.pop();
			if (comp !== val.trim().toUpperCase()) return "mismatched END";
			if (stack.length === 1 && cur) {
				const s = cur.start;
				if (!s) noStart = true;
				else {
					let e: number;
					if (cur.end) e = cur.end.ms;
					else if (cur.dur != null) e = s.ms + cur.dur;
					else e = s.date ? s.ms + DAY_MS : s.ms;
					// Each bound is widened by its own value: DTEND or DUE has its own TZID.
					const endExact = cur.end ? cur.end.exact : s.exact;
					start = Math.min(start ?? Number.POSITIVE_INFINITY, s.ms - (s.exact ? 0 : WIDEN_MS));
					end = Math.max(end ?? Number.NEGATIVE_INFINITY, e + (endExact ? 0 : WIDEN_MS));
					if (cur.rrule) recurring = true;
				}
				cur = null;
			}
			continue;
		}
		if (stack.length === 1 && name === "METHOD") return "METHOD is not allowed in stored objects";
		if (stack.length !== 2 || !cur) continue;
		if (name === "UID") {
			const u = val.trim();
			if (uid && uid !== u) return "one UID per resource";
			uid = u;
		} else if (name === "DTSTART") cur.start = icalTime(val);
		else if (name === "DTEND" || name === "DUE") cur.end = icalTime(val);
		else if (name === "DURATION") cur.dur = durationMs(val);
		else if (name === "RRULE" || name === "RDATE") cur.rrule = true;
	}
	if (stack.length) return "unterminated component";
	if (!component) return "no VEVENT, VTODO or VJOURNAL";
	if (!uid) return "UID is required";
	return {
		uid,
		component,
		start: noStart ? null : start,
		end: noStart || recurring ? null : end,
	};
}

// ---------------------------------------------------------------------------------------------
// CARDDAV:filter (RFC 6352 section 10.5)

interface CardProp {
	name: string;
	params: Map<string, string[]>;
	value: string;
}

/** Splits at the delimiter outside double quotes, in one pass. */
function splitUnquoted(s: string, delimiter: string): string[] {
	const out: string[] = [];
	let cur = "";
	let quoted = false;
	for (const ch of s) {
		if (ch === '"') quoted = !quoted;
		if (ch === delimiter && !quoted) {
			out.push(cur);
			cur = "";
		} else cur += ch;
	}
	out.push(cur);
	return out;
}

function cardProps(text: string): CardProp[] {
	return unfold(text).map((line) => {
		const v = value(line);
		const head = line.slice(0, line.length - v.length - 1);
		const [, ...rawParams] = splitUnquoted(head, ";");
		const params = new Map<string, string[]>();
		for (const p of rawParams) {
			const eq = p.indexOf("=");
			const k = (eq < 0 ? p : p.slice(0, eq)).toUpperCase();
			const vals =
				eq < 0 ? [] : splitUnquoted(p.slice(eq + 1), ",").map((x) => x.replace(/^"|"$/g, ""));
			params.set(k, [...(params.get(k) ?? []), ...vals]);
		}
		return { name: propName(line), params, value: v };
	});
}

/** Thrown for a filter the server doesn't evaluate; the caller answers 400/403 per RFC 6352. */
export class UnsupportedFilter extends Error {}

const COLLATIONS = new Set(["i;unicode-casemap", "i;ascii-casemap", "i;octet"]);
const MATCH_TYPES = new Set(["equals", "contains", "starts-with", "ends-with"]);

/** Refuses a filter with a collation or match type the server doesn't evaluate, before any card. */
function checkTextMatches(el: XmlElement): void {
	for (const c of el.children) {
		if (c.ns === NS.CARDDAV && c.name === "text-match") {
			const collation = c.attrs.collation ?? "i;unicode-casemap";
			if (!COLLATIONS.has(collation)) throw new UnsupportedFilter(`collation ${collation}`);
			const type = c.attrs["match-type"] ?? "contains";
			if (!MATCH_TYPES.has(type)) throw new UnsupportedFilter(`match-type ${type}`);
		}
		checkTextMatches(c);
	}
}

function textMatch(el: XmlElement, values: string[]): boolean {
	const collation = el.attrs.collation ?? "i;unicode-casemap";
	const fold = (s: string) => (collation === "i;octet" ? s : s.toLowerCase());
	const needle = fold(el.text);
	const type = el.attrs["match-type"] ?? "contains";
	const hit = values.some((raw) => {
		const v = fold(raw);
		if (type === "equals") return v === needle;
		if (type === "starts-with") return v.startsWith(needle);
		if (type === "ends-with") return v.endsWith(needle);
		return v.includes(needle);
	});
	return el.attrs["negate-condition"] === "yes" ? !hit : hit;
}

function combine(test: string | undefined, results: boolean[]): boolean {
	if (!results.length) return true;
	return test === "allof" ? results.every(Boolean) : results.some(Boolean);
}

function propMatches(el: XmlElement, props: CardProp[]): boolean {
	const name = (el.attrs.name ?? "").toUpperCase();
	const found = props.filter((p) => p.name === name);
	if (children(el, NS.CARDDAV, "is-not-defined").length) return found.length === 0;
	const textMatches = children(el, NS.CARDDAV, "text-match");
	const paramFilters = children(el, NS.CARDDAV, "param-filter");
	// RFC 6352 section 10.5.1: the tests apply to one property instance at a time, so a TEL that
	// matches the text and another TEL with the parameter don't make a match together.
	return found.some((p) =>
		combine(el.attrs.test, [
			...textMatches.map((t) => textMatch(t, [p.value])),
			...paramFilters.map((pf) => {
				const pname = (pf.attrs.name ?? "").toUpperCase();
				if (children(pf, NS.CARDDAV, "is-not-defined").length) return !p.params.has(pname);
				// The parameter must exist before its text is tested, negated or not (RFC 6352
				// section 10.5.2).
				const values = p.params.get(pname);
				if (!values) return false;
				const tm = children(pf, NS.CARDDAV, "text-match")[0];
				return tm ? textMatch(tm, values) : true;
			}),
		]),
	);
}

/** A predicate for CARDDAV:filter. No filter, or one with no prop-filter, matches every card. */
export function cardFilter(filter: XmlElement | undefined): (vcard: string) => boolean {
	const propFilters = children(filter, NS.CARDDAV, "prop-filter");
	if (!filter || !propFilters.length) return () => true;
	checkTextMatches(filter);
	return (vcard) => {
		const props = cardProps(vcard);
		return combine(
			filter.attrs.test,
			propFilters.map((pf) => propMatches(pf, props)),
		);
	};
}
