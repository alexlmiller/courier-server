// SPDX-License-Identifier: AGPL-3.0-only
// Free time and event search for agents (docs/extensions/calendar.md "Agents"): busy blocks from
// expanded events, the gaps between them, and a text match over stored events.
import { address, type Comp, param, parseCal, prop } from "./ical";
import { unfold } from "./vcard";

export interface Block {
	start: number;
	end: number;
}

function utcMs(v: string | undefined): number | null {
	const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec((v ?? "").trim());
	if (!m) return null;
	const n = (i: number) => Number(m[i]);
	return Date.UTC(n(1), n(2) - 1, n(3), n(4), n(5), n(6));
}

function durationMs(v: string | undefined): number {
	const m = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
		(v ?? "").trim().toUpperCase(),
	);
	if (!m) return 0;
	const n = (i: number) => Number(m[i] ?? 0);
	return ((n(1) * 7 + n(2)) * 86_400 + n(3) * 3600 + n(4) * 60 + n(5)) * 1000;
}

/** Whether an occurrence takes the owner's time. All-day events don't: they have no UTC time. */
function busy(c: Comp, mine: Set<string>): Block | null {
	const start = utcMs(prop(c, "DTSTART")?.value);
	if (start === null) return null;
	const status = (prop(c, "STATUS")?.value ?? "").trim().toUpperCase();
	const transp = (prop(c, "TRANSP")?.value ?? "").trim().toUpperCase();
	if (status === "CANCELLED" || transp === "TRANSPARENT") return null;
	for (const p of c.props)
		if (
			p.name === "ATTENDEE" &&
			mine.has(address(p.value) ?? "") &&
			(param(p, "PARTSTAT") ?? "").toUpperCase() === "DECLINED"
		)
			return null;
	const end = utcMs(prop(c, "DTEND")?.value) ?? start + durationMs(prop(c, "DURATION")?.value);
	return end > start ? { start, end } : null;
}

/** Merged busy blocks of expanded events (one VEVENT per instance, in UTC), cut to the range. */
export function busyBlocks(
	items: { ics: string; incomplete?: true }[],
	mine: Set<string>,
	from: number,
	to: number,
): Block[] {
	const blocks: Block[] = [];
	for (const item of items) {
		if (item.incomplete) continue;
		let cal: Comp;
		try {
			cal = parseCal(item.ics);
		} catch {
			continue;
		}
		for (const c of cal.children) {
			const b = c.name === "VEVENT" ? busy(c, mine) : null;
			if (b && b.end > from && b.start < to)
				blocks.push({ start: Math.max(b.start, from), end: Math.min(b.end, to) });
		}
	}
	blocks.sort((a, b) => a.start - b.start);
	const merged: Block[] = [];
	for (const b of blocks) {
		const last = merged.at(-1);
		if (last && b.start <= last.end) last.end = Math.max(last.end, b.end);
		else merged.push({ ...b });
	}
	return merged;
}

/** The gaps of at least `minMs` between busy blocks inside `[from, to)`. */
export function freeGaps(blocks: Block[], from: number, to: number, minMs: number): Block[] {
	const out: Block[] = [];
	let at = from;
	for (const b of [...blocks, { start: to, end: to }]) {
		if (b.start - at >= minMs && b.start > at) out.push({ start: at, end: b.start });
		at = Math.max(at, b.end);
	}
	return out;
}

const SEARCHED = new Set(["SUMMARY", "LOCATION", "DESCRIPTION", "ATTENDEE", "ORGANIZER"]);

/**
 * What a stored event shows when every word of the query is in its title, place, notes or guests
 * (names and addresses), ignoring case. Null when it doesn't match.
 */
export function matchEvent(
	data: string,
	words: string[],
): { title: string; start: string | null; location: string | null } | null {
	let hay = "";
	let title = "";
	let start: string | null = null;
	let location: string | null = null;
	let inEvent = false;
	let subDepth = 0;
	for (const line of unfold(data)) {
		const colon = line.search(/[:;]/);
		const name = (colon < 0 ? line : line.slice(0, colon)).toUpperCase();
		if (name === "BEGIN" || name === "END") {
			const comp = line
				.slice(line.indexOf(":") + 1)
				.trim()
				.toUpperCase();
			if (comp === "VEVENT") {
				inEvent = name === "BEGIN";
				subDepth = 0;
			} else if (inEvent) {
				subDepth = name === "BEGIN" ? subDepth + 1 : Math.max(0, subDepth - 1);
			}
			continue;
		}
		if (!inEvent || subDepth > 0) continue;
		const value = line.slice(line.indexOf(":", colon) + 1);
		if (name === "DTSTART" && start === null) start = line.slice(colon);
		if (!SEARCHED.has(name)) continue;
		// Guests are matched on the whole line, so a CN counts.
		hay += `\n${name === "ATTENDEE" || name === "ORGANIZER" ? line.slice(colon) : value}`;
		if (name === "SUMMARY" && !title) title = value;
		if (name === "LOCATION" && location === null) location = value;
	}
	const text = hay
		.replace(/\\([,;nN\\])/g, (_, c: string) => (/n/i.test(c) ? " " : c))
		.toLowerCase();
	if (!words.every((w) => text.includes(w))) return null;
	const plain = (v: string) => v.replace(/\\([,;\\])/g, "$1").replace(/\\n/gi, " ");
	return {
		title: plain(title),
		start: start === null ? null : start.replace(/^[;:]/, ""),
		location: location === null ? null : plain(location),
	};
}
