// SPDX-License-Identifier: AGPL-3.0-only
// Copies of one meeting on several calendars (docs/extensions/calendar.md "Copies of one
// meeting"): `list_events` returns a meeting once and names the calendars that hold it.
import { address, type Comp, parseCal, prop } from "./ical";
import { COPY_UID, OCC_PROP, RULE_PROP } from "./sync-touch";

interface Occurrence {
	start: number;
	end: number;
	uid: string;
	title: string;
	people: Set<string>;
	cancelled: boolean;
	/** For a sync rule's copy, the `UID` of the event it copies. */
	source: string | null;
	/** Guests, then notes, place and link: what an event shows beyond its time and title. */
	detail: number;
}

const DAY = 86_400_000;

function instant(v: string | undefined): number | null {
	const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/.exec((v ?? "").trim());
	if (!m) return null;
	return Date.UTC(
		Number(m[1]),
		Number(m[2]) - 1,
		Number(m[3]),
		Number(m[4] ?? 0),
		Number(m[5] ?? 0),
		Number(m[6] ?? 0),
	);
}

function durationMs(v: string | undefined): number | null {
	const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
		(v ?? "").trim().toUpperCase(),
	);
	if (!m) return null;
	const n = (i: number) => Number(m[i] ?? 0);
	return n(2) * 7 * DAY + n(3) * DAY + n(4) * 3_600_000 + n(5) * 60_000 + n(6) * 1000;
}

/** A title as compared: case, spacing and the prefixes mail and invitations add don't count. */
export function normalTitle(s: string): string {
	let t = s.toLowerCase().replace(/\s+/g, " ").trim();
	for (;;) {
		const next = t.replace(/^(re|fwd?|invitation|updated invitation)\s*:\s*/, "");
		if (next === t) return t;
		t = next;
	}
}

/** The `UID` a sync rule's copy was made from, or null for an event that isn't a copy. */
export function sourceUid(c: Comp): string | null {
	const uid = (prop(c, "UID")?.value ?? "").trim();
	if (!prop(c, RULE_PROP) && !COPY_UID.test(uid)) return null;
	// The mark holds the source occurrence's key, `UID|RECURRENCE-ID`, as escaped text.
	const key = (prop(c, OCC_PROP)?.value ?? "").replace(/\\([,;\\])/g, "$1");
	const bar = key.lastIndexOf("|");
	return (bar < 0 ? key : key.slice(0, bar)).trim() || null;
}

function detail(c: Comp): number {
	const has = (name: string) => !!(prop(c, name)?.value ?? "").trim();
	return (
		(c.props.some((p) => p.name === "ATTENDEE") ? 8 : 0) +
		(has("DESCRIPTION") ? 4 : 0) +
		(has("LOCATION") ? 2 : 0) +
		(has("URL") ? 1 : 0)
	);
}

function occurrence(c: Comp): Occurrence | null {
	const startProp = prop(c, "DTSTART");
	const start = instant(startProp?.value);
	if (start === null) return null;
	const allDay = !/T/.test(startProp?.value ?? "");
	const end =
		instant(prop(c, "DTEND")?.value) ??
		start + (durationMs(prop(c, "DURATION")?.value) ?? (allDay ? DAY : 0));
	const people = new Set<string>();
	for (const p of c.props)
		if (p.name === "ATTENDEE" || p.name === "ORGANIZER") {
			const a = address(p.value);
			if (a) people.add(a);
		}
	return {
		start,
		end,
		uid: (prop(c, "UID")?.value ?? "").trim(),
		title: normalTitle(prop(c, "SUMMARY")?.value ?? ""),
		people,
		cancelled: (prop(c, "STATUS")?.value ?? "").trim().toUpperCase() === "CANCELLED",
		source: sourceUid(c),
		detail: detail(c),
	};
}

/** The occurrences in expanded calendar text (one VEVENT per instance, in UTC). */
export function occurrences(ics: string): Occurrence[] {
	try {
		return parseCal(ics)
			.children.filter((c) => c.name === "VEVENT")
			.map(occurrence)
			.filter((o): o is Occurrence => o !== null);
	} catch {
		return [];
	}
}

/** Whether two occurrences on different calendars are the same meeting. */
export function sameMeeting(a: Occurrence, b: Occurrence): boolean {
	if (a.start !== b.start) return false;
	if (a.uid && a.uid === b.uid) return true;
	// A sync rule's copy is its source's meeting, whatever its title says.
	if (a.source && (a.source === b.uid || a.source === b.source)) return true;
	if (b.source && b.source === a.uid) return true;
	if (a.cancelled || b.cancelled || a.end !== b.end) return false;
	if (!a.title || !b.title) return false;
	if (a.title === b.title) return true;
	if (!a.title.includes(b.title) && !b.title.includes(a.title)) return false;
	for (const p of a.people) if (b.people.has(p)) return true;
	return false;
}

export interface Listed {
	calendar: string;
	name: string;
	ics: string;
	incomplete?: true;
}

/**
 * Drops each object whose every occurrence is a copy of one in another object on another
 * calendar, and names its calendar on that object (`calendars`, its own first). The object kept
 * is the original over a sync rule's copy, then the one with more detail, then the one listed
 * first; the result keeps the listed order. An object only partly copied stays whole.
 * Unexpanded (`incomplete`) objects are never compared.
 */
export function withoutCopies<T extends Listed>(items: T[]): (T & { calendars: string[] })[] {
	const read = items.map((item, index) => {
		const occ = item.incomplete ? [] : occurrences(item.ics);
		const copy = occ.length > 0 && occ.every((o) => o.source !== null);
		const detail = Math.max(0, ...occ.map((o) => o.detail));
		return { item, index, occ, copy, detail };
	});
	const order = [...read].sort(
		(a, b) => +a.copy - +b.copy || b.detail - a.detail || a.index - b.index,
	);
	const kept: { item: T & { calendars: string[] }; index: number; occ: Occurrence[] }[] = [];
	for (const { item, index, occ } of order) {
		const holders = new Set<(typeof kept)[number]>();
		const all =
			occ.length > 0 &&
			occ.every((o) => {
				const hit = kept.find(
					(k) => k.item.calendar !== item.calendar && k.occ.some((x) => sameMeeting(x, o)),
				);
				if (hit) holders.add(hit);
				return !!hit;
			});
		if (all) {
			for (const h of holders)
				if (!h.item.calendars.includes(item.calendar)) h.item.calendars.push(item.calendar);
			continue;
		}
		kept.push({ item: { ...item, calendars: [item.calendar] }, index, occ });
	}
	return kept.sort((a, b) => a.index - b.index).map((k) => k.item);
}
