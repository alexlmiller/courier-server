// SPDX-License-Identifier: AGPL-3.0-only
// Calendar sync rules (docs/extensions/calendar.md "Sync rules"): one rule copies the
// busy time of a source calendar onto a destination calendar, one occurrence per copy. A rule is
// a pure function from the source's occurrences and its settings to the wanted copies
// (`decide`); `applyRule` writes the difference between that and what the rule made before.
import type { Store } from "../account/store";
import { enqueueGooglePush } from "./google-sync";
import type { DavHandler } from "./handler";
import { address, type Comp, type Prop, param, parseCal, prop, utcStamp, writeCal } from "./ical";
import {
	COLOR_PROP,
	COPY_UID,
	EVENT_TYPE_PROP,
	OCC_PROP,
	RULE_PROP,
	whileApplying,
} from "./sync-touch";

export type ShowAs = "busy" | "label" | "private" | "full";

export interface RuleSettings {
	showAs: ShowAs;
	/** The title of every copy when `showAs` is `label`. */
	label: string;
	/** Google event color id "1" to "11", or null for the destination's own. */
	color: string | null;
	noReply: "busy" | "free" | "skip";
	allDay: "skip" | "busy" | "all";
	/** Copy only occurrences that start inside these hours, or null for all times. */
	hours: { days: number[]; from: number; to: number; timeZone: string } | null;
	weeks: number;
}

export const DEFAULT_SETTINGS: RuleSettings = {
	showAs: "busy",
	label: "",
	color: null,
	noReply: "busy",
	allDay: "busy",
	hours: null,
	weeks: 12,
};

export const WEEKS = [4, 8, 12, 26];
export const MAX_COPIES = 2000;
/** Copies one run may write; the rest follow in the next run. */
export const WRITES_PER_RUN = 150;
/** Spacing of the writes one run sends to Google. */
export const PUSH_SPACING_MS = 300;
const DAY = 86_400_000;

export { COLOR_PROP, COPY_UID, EVENT_TYPE_PROP, OCC_PROP, RULE_PROP };

export function newCopyUid(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(20));
	return `cs${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Checks and completes settings from a client. Throws with the property at fault. */
export function readSettings(input: unknown, base: RuleSettings = DEFAULT_SETTINGS): RuleSettings {
	const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
	const pick = <T extends string>(key: keyof RuleSettings, allowed: readonly T[]): T => {
		const v = o[key] ?? base[key];
		if (!allowed.includes(v as T)) throw new Error(`${key} must be one of ${allowed.join(", ")}`);
		return v as T;
	};
	const label = o.label ?? base.label;
	if (typeof label !== "string" || label.length > 80)
		throw new Error("label is at most 80 characters");
	const color = o.color === undefined ? base.color : o.color;
	if (color !== null && !(typeof color === "string" && /^([1-9]|1[01])$/.test(color)))
		throw new Error("color is a Google event color id, 1 to 11, or null");
	const weeks = o.weeks ?? base.weeks;
	if (!WEEKS.includes(weeks as number)) throw new Error(`weeks must be one of ${WEEKS.join(", ")}`);
	let hours = base.hours;
	if (o.hours === null) hours = null;
	else if (o.hours !== undefined) {
		const h = o.hours as Record<string, unknown>;
		const days = h.days;
		const minute = (v: unknown) =>
			typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 1440;
		if (
			!Array.isArray(days) ||
			days.length === 0 ||
			!days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6) ||
			!minute(h.from) ||
			!minute(h.to) ||
			(h.from as number) >= (h.to as number) ||
			typeof h.timeZone !== "string" ||
			!validZone(h.timeZone)
		)
			throw new Error("hours needs days (0 to 6), from and to (minutes, from < to) and timeZone");
		hours = {
			days: [...new Set(days as number[])].sort(),
			from: h.from as number,
			to: h.to as number,
			timeZone: h.timeZone,
		};
	}
	const showAs = pick("showAs", ["busy", "label", "private", "full"] as const);
	if (showAs === "label" && !label.trim())
		throw new Error("label is required when showAs is label");
	return {
		showAs,
		label: label.trim(),
		color: color as string | null,
		noReply: pick("noReply", ["busy", "free", "skip"] as const),
		allDay: pick("allDay", ["skip", "busy", "all"] as const),
		hours,
		weeks: weeks as number,
	};
}

function validZone(tz: string): boolean {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: tz });
		return true;
	} catch {
		return false;
	}
}

// -------------------------------------------------------------------------------------------
// Occurrences

export type Reply = "accepted" | "tentative" | "declined" | "none" | "organizer" | "no-guests";

export interface Occ {
	/** Source uid and RECURRENCE-ID: the same for an occurrence however it is moved. */
	key: string;
	uid: string;
	start: number;
	end: number;
	allDay: boolean;
	title: string;
	description: string;
	location: string;
	url: string;
	free: boolean;
	cancelled: boolean;
	isPrivate: boolean;
	reply: Reply;
	isCopy: boolean;
	eventType: string;
	color?: string | null;
}

/** The instant of a date or date-time value. Local time is read in `tz`, or as UTC without one. */
function instant(p: Prop | undefined): number | null {
	const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?$/.exec((p?.value ?? "").trim());
	if (!m || !p) return null;
	const utc = Date.UTC(
		+(m[1] as string),
		+(m[2] as string) - 1,
		+(m[3] as string),
		+(m[4] ?? 0),
		+(m[5] ?? 0),
		+(m[6] ?? 0),
	);
	const tz = param(p, "TZID");
	if (!tz || m[7] === "Z" || m[4] === undefined) return utc;
	// Expanded text is in UTC; this is for an event the expander handed back as stored.
	try {
		const wall = (ms: number) => {
			const parts = new Intl.DateTimeFormat("en-US", {
				timeZone: tz,
				year: "numeric",
				month: "2-digit",
				day: "2-digit",
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
				hourCycle: "h23",
			}).formatToParts(new Date(ms));
			const n = (t: string) => Number(parts.find((x) => x.type === t)?.value ?? 0);
			return Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"));
		};
		const first = utc - (wall(utc) - utc);
		return utc - (wall(first) - first);
	} catch {
		return utc;
	}
}

function text(c: Comp, name: string): string {
	return (prop(c, name)?.value ?? "")
		.replace(/\\n/gi, "\n")
		.replace(/\\([,;\\])/g, "$1")
		.trim();
}

function escapeText(v: string): string {
	return v
		.replace(/\\/g, "\\\\")
		.replace(/;/g, "\\;")
		.replace(/,/g, "\\,")
		.replace(/\r?\n/g, "\\n");
}

function replyOf(c: Comp, me: Set<string>): Reply {
	const guests = c.props.filter((p) => p.name === "ATTENDEE");
	const mine = guests.find((p) => me.has(address(p.value) ?? ""));
	if (mine) {
		const ps = (param(mine, "PARTSTAT") ?? "NEEDS-ACTION").toUpperCase();
		if (ps === "ACCEPTED") return "accepted";
		if (ps === "TENTATIVE") return "tentative";
		if (ps === "DECLINED") return "declined";
		// The organizer's own line often carries no answer.
		return me.has(address(prop(c, "ORGANIZER")?.value) ?? "") ? "organizer" : "none";
	}
	if (me.has(address(prop(c, "ORGANIZER")?.value) ?? "")) return "organizer";
	return "no-guests";
}

/** The occurrences in expanded calendar text (one VEVENT per instance, in UTC). */
export function readOccurrences(expanded: string, me: Set<string>): Occ[] {
	let cal: Comp;
	try {
		cal = parseCal(expanded);
	} catch {
		return [];
	}
	const out: Occ[] = [];
	for (const c of cal.children) {
		if (c.name !== "VEVENT") continue;
		const startProp = prop(c, "DTSTART");
		const start = instant(startProp);
		if (start === null) continue;
		const allDay = !/T/.test(startProp?.value ?? "");
		const end = instant(prop(c, "DTEND")) ?? start + (allDay ? DAY : 0);
		const uid = (prop(c, "UID")?.value ?? "").trim();
		const klass = (prop(c, "CLASS")?.value ?? "").trim().toUpperCase();
		out.push({
			key: `${uid}|${(prop(c, "RECURRENCE-ID")?.value ?? "").trim()}`,
			uid,
			start,
			end,
			allDay,
			title: text(c, "SUMMARY"),
			description: text(c, "DESCRIPTION"),
			location: text(c, "LOCATION"),
			url: (prop(c, "URL")?.value ?? "").trim(),
			free: (prop(c, "TRANSP")?.value ?? "").trim().toUpperCase() === "TRANSPARENT",
			cancelled: (prop(c, "STATUS")?.value ?? "").trim().toUpperCase() === "CANCELLED",
			isPrivate: klass === "PRIVATE" || klass === "CONFIDENTIAL",
			reply: replyOf(c, me),
			isCopy: COPY_UID.test(uid) || !!prop(c, RULE_PROP),
			eventType: (prop(c, EVENT_TYPE_PROP)?.value ?? "").trim(),
			color: prop(c, COLOR_PROP)?.value.trim() || null,
		});
	}
	return out;
}

// -------------------------------------------------------------------------------------------
// The rule as a function

export interface Copy {
	start: number;
	end: number;
	allDay: boolean;
	title: string;
	description: string;
	location: string;
	url: string;
	free: boolean;
	isPrivate: boolean;
}

export type Skip =
	| "copy"
	| "cancelled"
	| "type"
	| "nosync"
	| "declined"
	| "on-destination"
	| "all-day"
	| "free"
	| "no-reply"
	| "hours";

const NOT_COPIED_TYPES = new Set(["workingLocation", "birthday"]);

function inHours(start: number, hours: NonNullable<RuleSettings["hours"]>): boolean {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: hours.timeZone,
		weekday: "short",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(new Date(start));
	const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
	const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
	const minute = Number(get("hour")) * 60 + Number(get("minute"));
	return hours.days.includes(day) && minute >= hours.from && minute < hours.to;
}

/** The copy an occurrence gets under `s`, or why it gets none. */
export function decide(
	o: Occ,
	s: RuleSettings,
	onDestination: (uid: string) => boolean,
): Copy | Skip {
	if (o.isCopy) return "copy";
	if (o.cancelled) return "cancelled";
	if (NOT_COPIED_TYPES.has(o.eventType)) return "type";
	if (/#nosync\b/i.test(o.title) || /#nosync\b/i.test(o.description)) return "nosync";
	if (o.reply === "declined") return "declined";
	if (onDestination(o.uid)) return "on-destination";
	let free = o.free;
	if (o.allDay) {
		if (s.allDay === "skip") return "all-day";
		if (s.allDay === "busy" && free) return "all-day";
	}
	if (free && s.showAs !== "full") return "free";
	if (o.reply === "none") {
		if (s.noReply === "skip") return "no-reply";
		if (s.noReply === "free") free = true;
	}
	if (!o.allDay && s.hours && !inHours(o.start, s.hours)) return "hours";
	// A private source event never shows its details, whatever the rule says.
	const showAs = o.isPrivate ? "busy" : s.showAs;
	const details = showAs === "private" || showAs === "full";
	return {
		start: o.start,
		end: o.end,
		allDay: o.allDay,
		title: details ? o.title || "Busy" : showAs === "label" ? s.label : "Busy",
		description: details ? o.description : "",
		location: details ? o.location : "",
		url: details ? o.url : "",
		free,
		isPrivate: showAs === "private",
	};
}

function stamp(ms: number, allDay: boolean): Prop {
	const s = utcStamp(ms);
	return allDay
		? { name: "", params: [["VALUE", "DATE"]], value: s.slice(0, 8) }
		: { name: "", params: [], value: s };
}

/** The calendar object for one copy. It has no guests and no alarm. */
export function copyIcs(
	ruleId: string,
	uid: string,
	key: string,
	c: Copy,
	color: string | null,
	now: number,
): string {
	const props: Prop[] = [
		{ name: "UID", params: [], value: uid },
		{ name: "DTSTAMP", params: [], value: utcStamp(now) },
		{ ...stamp(c.start, c.allDay), name: "DTSTART" },
		{ ...stamp(c.end, c.allDay), name: "DTEND" },
		{ name: "SUMMARY", params: [], value: escapeText(c.title) },
		{ name: "TRANSP", params: [], value: c.free ? "TRANSPARENT" : "OPAQUE" },
		{ name: RULE_PROP, params: [], value: ruleId },
		{ name: OCC_PROP, params: [], value: escapeText(key).slice(0, 900) },
	];
	if (c.description)
		props.push({ name: "DESCRIPTION", params: [], value: escapeText(c.description) });
	if (c.location) props.push({ name: "LOCATION", params: [], value: escapeText(c.location) });
	if (c.url) props.push({ name: "URL", params: [], value: c.url });
	if (c.isPrivate) props.push({ name: "CLASS", params: [], value: "PRIVATE" });
	if (color) props.push({ name: COLOR_PROP, params: [], value: color });
	return writeCal({
		name: "VCALENDAR",
		props: [
			{ name: "VERSION", params: [], value: "2.0" },
			{ name: "PRODID", params: [], value: "-//Courier//Courier Server sync//EN" },
		],
		children: [{ name: "VEVENT", props, children: [] }],
	});
}

/** Whether the object on the destination still says what the rule wants. */
function sameCopy(have: Occ, want: Copy, color: string | null): boolean {
	return (
		have.start === want.start &&
		have.end === want.end &&
		have.allDay === want.allDay &&
		have.title === want.title &&
		have.free === want.free &&
		have.location === want.location &&
		have.description === want.description &&
		have.url === want.url &&
		have.isPrivate === want.isPrivate &&
		(have.color ?? null) === color
	);
}

// -------------------------------------------------------------------------------------------
// Applying a rule

export type RuleRow = {
	id: string;
	source_id: string;
	dest_id: string;
	settings: string;
	state: string;
	apply_due: number | null;
	last_check_at: number | null;
	last_change_at: number | null;
	last_error: string | null;
	created_at: number;
};

type CopyRow = { occ_key: string; uid: string; start_at: number; end_at: number; state: string };

export function ruleWindow(weeks: number, now: number): { from: number; to: number } {
	const from = Math.floor(now / DAY) * DAY - DAY;
	return { from, to: from + (weeks * 7 + 2) * DAY };
}

export function parseSettings(raw: string): RuleSettings {
	try {
		return readSettings(JSON.parse(raw));
	} catch {
		return DEFAULT_SETTINGS;
	}
}

export interface Planned {
	copies: { key: string; sourceTitle: string; copy: Copy }[];
	skipped: { key: string; title: string; start: number; end: number; reason: Skip }[];
	incomplete: number;
}

/** What a rule from `sourceId` to `destId` with `s` wants, without writing anything. */
export function plan(
	dav: DavHandler,
	sourceId: string,
	destId: string,
	s: RuleSettings,
	me: Set<string>,
	now: number,
	window = ruleWindow(s.weeks, now),
): Planned & { dest: Map<string, Occ> } {
	const dest = new Map<string, Occ>();
	const real = new Set<string>();
	for (const o of dav.collectionEvents(destId, window.from, window.to)) {
		if (o.incomplete) continue;
		for (const occ of readOccurrences(o.ics, me)) {
			if (occ.isCopy) dest.set(occ.uid, occ);
			else real.add(occ.uid);
		}
	}
	const out: Planned & { dest: Map<string, Occ> } = {
		copies: [],
		skipped: [],
		incomplete: 0,
		dest,
	};
	for (const o of dav.collectionEvents(sourceId, window.from, window.to)) {
		if (o.incomplete) {
			out.incomplete++;
			continue;
		}
		for (const occ of readOccurrences(o.ics, me)) {
			if (occ.end <= window.from || occ.start >= window.to) continue;
			const d = decide(occ, s, (uid) => real.has(uid));
			if (typeof d === "string") {
				if (d !== "copy")
					out.skipped.push({
						key: occ.key,
						title: occ.title,
						start: occ.start,
						end: occ.end,
						reason: d,
					});
			} else out.copies.push({ key: occ.key, sourceTitle: occ.title, copy: d });
		}
	}
	out.copies.sort((a, b) => a.copy.start - b.copy.start);
	return out;
}

export interface Applied {
	added: number;
	updated: number;
	removed: number;
	dismissed: number;
	/** More writes are owed than one run makes. */
	more: boolean;
}

function log(store: Store, ruleId: string, now: number, text: string): void {
	store.run("INSERT INTO cal_sync_log (rule_id, at, text) VALUES (?, ?, ?)", ruleId, now, text);
}

/**
 * Makes the destination hold exactly the copies the rule wants. A copy deleted on the destination
 * by hand stays away until its source occurrence moves; one changed by hand is written again.
 * Call inside a tx.
 */
export function applyRule(
	store: Store,
	dav: DavHandler,
	rule: RuleRow,
	me: Set<string>,
	now: number,
): Applied {
	const s = parseSettings(rule.settings);
	const window = ruleWindow(s.weeks, now);
	const res: Applied = { added: 0, updated: 0, removed: 0, dismissed: 0, more: false };
	// The Google link may have changed since this rule was created.
	if (readOnlyDestination(store, rule)) {
		store.run(
			"UPDATE cal_sync_rule SET last_check_at=?,last_error=? WHERE id=?",
			now,
			"Destination calendar is view only.",
			rule.id,
		);
		return res;
	}
	whileApplying(rule.id, () => {
		const planned = plan(dav, rule.source_id, rule.dest_id, s, me, now, window);
		let wanted = planned.copies;
		let error: string | null = planned.incomplete
			? `${planned.incomplete} series too long to copy`
			: null;
		if (wanted.length > MAX_COPIES) {
			wanted = wanted.slice(0, MAX_COPIES);
			error = `over ${MAX_COPIES} copies; later ones are left out`;
		}
		const rows = new Map(
			store
				.all<CopyRow>(
					"SELECT occ_key, uid, start_at, end_at, state FROM cal_sync_copy WHERE rule_id = ?",
					rule.id,
				)
				.map((r) => [r.occ_key, r]),
		);
		let writes = 0;
		const room = () => {
			if (writes < WRITES_PER_RUN) return true;
			res.more = true;
			return false;
		};
		const put = (uid: string, key: string, copy: Copy) => {
			const saved = dav.upsertGoogleObject(
				rule.dest_id,
				uid,
				copyIcs(rule.id, uid, key, copy, s.color, now),
				now,
			);
			if (saved)
				enqueueGooglePush(
					store,
					rule.dest_id,
					uid,
					saved.seq,
					false,
					now + writes * PUSH_SPACING_MS,
				);
			writes++;
		};
		const drop = (uid: string) => {
			if (!dav.getObjectDataByUid(rule.dest_id, uid)) return;
			dav.deleteGoogleObject(rule.dest_id, uid);
			enqueueGooglePush(store, rule.dest_id, uid, 0, true, now + writes * PUSH_SPACING_MS);
			writes++;
		};
		const seen = new Set<string>();
		for (const w of wanted) {
			seen.add(w.key);
			const row = rows.get(w.key);
			if (!row) {
				if (!room()) continue;
				const uid = newCopyUid();
				store.run(
					"INSERT INTO cal_sync_copy (rule_id, occ_key, uid, start_at, end_at) VALUES (?, ?, ?, ?, ?)",
					rule.id,
					w.key,
					uid,
					w.copy.start,
					w.copy.end,
				);
				put(uid, w.key, w.copy);
				res.added++;
				continue;
			}
			const moved = row.start_at !== w.copy.start || row.end_at !== w.copy.end;
			if (row.state === "dismissed") {
				if (!moved || !room()) continue;
				// A new id: Google keeps the deleted event's id taken.
				const uid = newCopyUid();
				store.run(
					"UPDATE cal_sync_copy SET uid = ?, start_at = ?, end_at = ?, state = 'active' WHERE rule_id = ? AND occ_key = ?",
					uid,
					w.copy.start,
					w.copy.end,
					rule.id,
					w.key,
				);
				put(uid, w.key, w.copy);
				res.added++;
				continue;
			}
			const have = planned.dest.get(row.uid);
			if (!have && !dav.getObjectDataByUid(rule.dest_id, row.uid)) {
				store.run(
					"UPDATE cal_sync_copy SET state = 'dismissed', start_at = ?, end_at = ? WHERE rule_id = ? AND occ_key = ?",
					w.copy.start,
					w.copy.end,
					rule.id,
					w.key,
				);
				res.dismissed++;
				continue;
			}
			if (have && sameCopy(have, w.copy, s.color)) continue;
			if (!room()) continue;
			store.run(
				"UPDATE cal_sync_copy SET start_at = ?, end_at = ? WHERE rule_id = ? AND occ_key = ?",
				w.copy.start,
				w.copy.end,
				rule.id,
				w.key,
			);
			put(row.uid, w.key, w.copy);
			res.updated++;
		}
		for (const row of rows.values()) {
			if (seen.has(row.occ_key)) continue;
			// A copy that has ended is history: it stays on the calendar and is forgotten here.
			if (row.end_at > window.from && row.state === "active") {
				if (!room()) continue;
				drop(row.uid);
				res.removed++;
			}
			store.run(
				"DELETE FROM cal_sync_copy WHERE rule_id = ? AND occ_key = ?",
				rule.id,
				row.occ_key,
			);
		}
		const changed = res.added + res.updated + res.removed + res.dismissed > 0;
		if (changed) {
			const parts = [
				res.added && `added ${res.added}`,
				res.updated && `updated ${res.updated}`,
				res.removed && `removed ${res.removed}`,
				res.dismissed && `${res.dismissed} deleted by hand`,
			].filter(Boolean);
			log(store, rule.id, now, parts.join(", "));
		}
		store.run(
			"UPDATE cal_sync_rule SET last_check_at = ?, last_change_at = CASE WHEN ? THEN ? ELSE last_change_at END, last_error = ? WHERE id = ?",
			now,
			changed ? 1 : 0,
			now,
			error,
			rule.id,
		);
	});
	return res;
}

function readOnlyDestination(store: Store, rule: RuleRow): boolean {
	return !!store.one(
		"SELECT 1 FROM google_cal_sync WHERE collection_id=? AND mode='read-only'",
		rule.dest_id,
	);
}

/** Removes every copy a rule made and that hasn't ended, and forgets the rule's copies. */
export function removeCopies(store: Store, dav: DavHandler, rule: RuleRow, now: number): number {
	if (readOnlyDestination(store, rule)) return 0;
	let n = 0;
	whileApplying(rule.id, () => {
		const rows = store.all<CopyRow>(
			"SELECT occ_key, uid, start_at, end_at, state FROM cal_sync_copy WHERE rule_id = ?",
			rule.id,
		);
		for (const row of rows) {
			if (row.state !== "active" || row.end_at <= now) continue;
			if (!dav.getObjectDataByUid(rule.dest_id, row.uid)) continue;
			dav.deleteGoogleObject(rule.dest_id, row.uid);
			enqueueGooglePush(store, rule.dest_id, row.uid, 0, true, now + n * PUSH_SPACING_MS);
			n++;
		}
		store.run("DELETE FROM cal_sync_copy WHERE rule_id = ?", rule.id);
	});
	return n;
}
