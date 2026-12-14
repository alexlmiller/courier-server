// SPDX-License-Identifier: AGPL-3.0-only
// Event alerts (docs/extensions/calendar.md "Event alerts"): one row per calendar object holds
// its next alert, and job `event-alert` sends it and finds the one after.
import { ALERT_MINUTES_KEY, MUTED_KEY } from "../account/config";
import type { Store } from "../account/store";
import { normalTitle, sourceUid } from "../dav/dedup";
import { address, type Comp, param, parseCal, prop } from "../dav/ical";
import { normalizeDeviceTokens } from "../jmap/devices";
import { findObjects } from "../jmap/objects";
import { icalExpand } from "../mailcore";
import { CALENDAR_GROUP, CALENDAR_SOUND, fanOut, placeText } from "./alert";
import type { ApnsConfig, ApnsTarget } from "./apns";
import { cleanLink } from "./links";

export const DEFAULT_ALERT_MINUTES = 2;
/** Bump whenever `DEFAULT_ALERT_MINUTES` or alert scheduling rules change so existing events rebuild. */
export const EVENT_ALERTS_VERSION = 2;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** An alert due within this is scheduled; further out, the object is looked at again. */
const HORIZON = 35 * DAY;
const RECHECK = 30 * DAY;
/** A trigger further from its event than this is cut to it. */
const MAX_LEAD = 28 * DAY;
/** An alert this late is dropped. */
const LATE = 15 * MINUTE;

export function alertMinutes(store: Store): number | null {
	const s = findObjects(store, "Setting", "key", ALERT_MINUTES_KEY)[0];
	if (!s) return DEFAULT_ALERT_MINUTES;
	return typeof s.value === "number" ? s.value : null;
}

function muted(store: Store, slug: string): boolean {
	const v = findObjects(store, "Setting", "key", MUTED_KEY)[0]?.value;
	if (!Array.isArray(v)) return false;
	return v.some(
		(x) => typeof x === "string" && (x === slug || x.replace(/\/$/, "").split("/").pop() === slug),
	);
}

/** An RFC 5545 duration in ms, or null. Weeks and days are 7 and 1 times 24 hours. */
function durationMs(v: string): number | null {
	const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
		v.trim().toUpperCase(),
	);
	if (!m) return null;
	const n = (i: number) => Number(m[i] ?? 0);
	const ms = n(2) * 7 * DAY + n(3) * DAY + n(4) * 60 * MINUTE + n(5) * MINUTE + n(6) * 1000;
	return m[1] === "-" ? -ms : ms;
}

function utcMs(v: string | undefined): number | null {
	const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec((v ?? "").trim());
	if (!m) return null;
	const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [
		number,
		number,
		number,
		number,
		number,
		number,
	];
	return Date.UTC(y, mo - 1, d, h, mi, s);
}

/** Offsets of an instance's alerts from its start and end, in ms. */
function triggers(c: Comp, fallbackMinutes: number | null): { ms: number; fromEnd: boolean }[] {
	const alarms = c.children.filter((a) => a.name === "VALARM");
	if (!alarms.length)
		return fallbackMinutes === null ? [] : [{ ms: -fallbackMinutes * MINUTE, fromEnd: false }];
	const out: { ms: number; fromEnd: boolean }[] = [];
	for (const a of alarms) {
		const action = (prop(a, "ACTION")?.value ?? "").trim().toUpperCase();
		if (action !== "DISPLAY" && action !== "AUDIO") continue;
		const t = prop(a, "TRIGGER");
		// An absolute trigger (VALUE=DATE-TIME) isn't relative to an occurrence: not scheduled.
		if (!t || (param(t, "VALUE") ?? "DURATION").toUpperCase() !== "DURATION") continue;
		const ms = durationMs(t.value);
		if (ms === null) continue;
		out.push({
			ms: Math.max(-MAX_LEAD, Math.min(MAX_LEAD, ms)),
			fromEnd: (param(t, "RELATED") ?? "START").toUpperCase() === "END",
		});
	}
	return out;
}

export interface NextAlert {
	due: number;
	start: number;
	end: number;
	rid: number | null;
}

/**
 * The first alert of an event strictly after `after`: `null` when none is due within the
 * horizon. All-day occurrences, cancelled ones and ones we declined never alert.
 */
export function nextAlert(
	ics: string,
	mine: Set<string>,
	fallbackMinutes: number | null,
	after: number,
): NextAlert | null {
	const x = icalExpand(ics, after - MAX_LEAD, after + HORIZON + MAX_LEAD, true);
	if (!x.ics) return null;
	let best: NextAlert | null = null;
	const instances = [...x.instances];
	for (const c of parseCal(x.ics).children) {
		if (c.name !== "VEVENT") continue;
		const start = utcMs(prop(c, "DTSTART")?.value);
		if (start === null) continue;
		if ((prop(c, "STATUS")?.value ?? "").trim().toUpperCase() === "CANCELLED") continue;
		const me = c.props.find((p) => p.name === "ATTENDEE" && mine.has(address(p.value) ?? ""));
		if (me && (param(me, "PARTSTAT") ?? "").toUpperCase() === "DECLINED") continue;
		const at = instances.findIndex((i) => i.start === start);
		const inst = at < 0 ? null : (instances.splice(at, 1)[0] ?? null);
		const end = inst?.end ?? start;
		for (const t of triggers(c, fallbackMinutes)) {
			const due = (t.fromEnd ? end : start) + t.ms;
			if (due <= after || due > after + HORIZON) continue;
			if (!best || due < best.due) best = { due, start, end, rid: inst?.rid ?? null };
		}
	}
	return best;
}

type AlertRow = {
	object_id: string;
	due_at: number;
	start_at: number | null;
	end_at: number | null;
	rid: number | null;
};

/**
 * Replaces an object's scheduled alert with its first one after `after`, or with a later look
 * when none is due within the horizon. `ics` null removes it. Call inside a tx.
 */
export function scheduleEventAlert(
	store: Store,
	objectId: string,
	ics: string | null,
	mine: Set<string>,
	after: number,
): void {
	store.run("DELETE FROM event_alert WHERE object_id = ?", objectId);
	if (ics === null) return;
	let next: NextAlert | null = null;
	let again = true;
	try {
		next = nextAlert(ics, mine, alertMinutes(store), after);
	} catch {
		// A series mailcore refuses to expand never alerts, and isn't looked at again.
		again = false;
	}
	if (!next && !again) return;
	if (!next) {
		const bounds = store.one<{ end_at: number | null }>(
			"SELECT end_at FROM dav_object WHERE id = ?",
			objectId,
		);
		if (
			bounds?.end_at !== null &&
			bounds?.end_at !== undefined &&
			bounds.end_at + MAX_LEAD <= after
		)
			return;
	}
	const due = next?.due ?? after + RECHECK;
	store.run(
		"INSERT INTO event_alert (object_id, due_at, start_at, end_at, rid) VALUES (?, ?, ?, ?, ?)",
		objectId,
		due,
		next?.start ?? null,
		next?.end ?? null,
		next?.rid ?? null,
	);
	store.enqueueJob("event-alert", due, { objectId, due });
}

function utc(ms: number): string {
	return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Job `event-alert`: sends an object's due alert, then schedules its next. */
export async function runEventAlert(
	store: Store,
	cfg: ApnsConfig | null,
	mine: Set<string>,
	payload: { objectId: string; due: number },
	now = Date.now(),
	fetcher?: typeof fetch,
): Promise<{ sent: number; removed: number; failed: number }> {
	const none = { sent: 0, removed: 0, failed: 0 };
	const row = store.one<AlertRow>(
		"SELECT * FROM event_alert WHERE object_id = ?",
		payload.objectId,
	);
	// Rescheduled since this job was queued: the newer job owns the row.
	if (!row || row.due_at !== payload.due) return none;
	const o = target(store, payload.objectId);
	store.tx(() =>
		scheduleEventAlert(store, payload.objectId, o?.data ?? null, mine, Math.max(now, row.due_at)),
	);
	if (!o || row.start_at === null || !cfg) return none;
	if (now - row.due_at > LATE || muted(store, o.slug)) return none;
	if (copyAlerts(store, payload.objectId, o, row.start_at)) return none;
	return send(
		store,
		cfg,
		payload.objectId,
		o,
		row.start_at,
		row.end_at,
		row.rid,
		fetcher,
		mine,
		now,
	);
}

type Target = {
	slug: string;
	name: string;
	uid: string;
	data: string;
	collection_id: string;
	feed_id: string | null;
	start_at: number | null;
	end_at: number | null;
};

function target(store: Store, objectId: string): Target | undefined {
	return store.one<Target>(
		"SELECT c.slug, o.name, o.uid, o.data, o.collection_id, c.feed_id, o.start_at, o.end_at FROM dav_object o JOIN dav_collection c ON c.id = o.collection_id WHERE o.id = ? AND c.kind = 'calendar'",
		objectId,
	);
}

const summary = (ics: string) => normalTitle(/^SUMMARY[^:\r\n]*:(.*)$/im.exec(ics)?.[1] ?? "");

/** The `UID` a sync rule's copy was made from, or null. */
function copyOf(ics: string): string | null {
	try {
		const ev = parseCal(ics).children.find((c) => c.name === "VEVENT");
		return ev ? sourceUid(ev) : null;
	} catch {
		return null;
	}
}

/**
 * Whether a copy of this meeting on another calendar raises the alert instead
 * (docs/extensions/calendar.md "Copies of one meeting"). A copy has the same UID, is a sync rule's
 * copy of it (or its source), or is a single event with the same start, end and title. Of the
 * copies that alert, an original beats a sync rule's copy, then the one on a calendar the owner
 * writes to wins, then the lowest id, so the answer doesn't depend on which job runs first.
 */
function copyAlerts(store: Store, objectId: string, o: Target, start: number): boolean {
	const single = o.start_at === start && !/^RRULE/im.test(o.data);
	const title = summary(o.data);
	const source = copyOf(o.data);
	const rows = store.all<{
		id: string;
		uid: string;
		data: string;
		slug: string;
		feed_id: string | null;
		feed_alerts: number;
		end_at: number | null;
	}>(
		`SELECT o.id, o.uid, o.data, c.slug, c.feed_id, c.feed_alerts, o.end_at FROM dav_object o
		 JOIN dav_collection c ON c.id = o.collection_id
		 WHERE c.kind = 'calendar' AND o.component = 'VEVENT' AND o.collection_id <> ?
		   AND (o.uid = ? OR o.uid = ? OR o.start_at = ?) LIMIT 50`,
		o.collection_id,
		o.uid,
		source ?? o.uid,
		start,
	);
	const rank = (copy: boolean, feed: boolean, id: string) => `${copy ? 1 : 0}${feed ? 1 : 0}${id}`;
	const own = rank(source !== null, !!o.feed_id, objectId);
	return rows.some((r) => {
		const theirs = copyOf(r.data);
		const same =
			r.uid === o.uid ||
			(source !== null && (r.uid === source || theirs === source)) ||
			// Rows found by start alone share this start: a copy of this event is this meeting.
			theirs === o.uid ||
			(single &&
				!!title &&
				r.end_at === o.end_at &&
				!/^RRULE/im.test(r.data) &&
				summary(r.data) === title);
		return (
			same &&
			(!r.feed_id || r.feed_alerts === 1) &&
			!muted(store, r.slug) &&
			rank(theirs !== null, !!r.feed_id, r.id) < own
		);
	});
}

const MEETING_URL =
	/https:\/\/(?:[a-z0-9-]+\.)?(?:zoom\.us\/j\/|meet\.google\.com\/|teams\.microsoft\.com\/l\/meetup-join\/|meet\.jit\.si\/|cal\.com\/video\/|whereby\.com\/)[^\s<>)"']+/i;

function unescapeIcalText(v: string): string {
	return v
		.replace(/\\n/gi, " ")
		.replace(/\\([,;\\])/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}

type EventPreview = {
	title: string;
	location: string;
	guests: string[];
	body: string;
	join: string | null;
};

/** A guest's first name, or the local part of their address. */
function guestName(cn: string | undefined, email: string | null): string {
	let name = unescapeIcalText(cn ?? "")
		.replace(/^"|"$/g, "")
		.trim();
	// "Park, Lee" is Lee.
	const comma = /^([^,]+),\s*(\S.*)$/.exec(name);
	if (comma) name = `${comma[2]} ${comma[1]}`;
	if (name && !name.includes("@")) return (name.split(/\s+/)[0] ?? name).slice(0, 40);
	return ((email ?? "").split("@")[0] ?? "").slice(0, 40);
}

/** "with Lee, Dana and 3 more", or "" with no other guests. */
export function guestsLine(guests: string[]): string {
	if (!guests.length) return "";
	if (guests.length <= 2) return `with ${guests.join(" and ")}`;
	if (guests.length === 3) return `with ${guests[0]}, ${guests[1]} and ${guests[2]}`;
	return `with ${guests[0]}, ${guests[1]} and ${guests.length - 2} more`;
}

/**
 * The alert's details from the occurrence that starts at `start` (an override's own guests, room
 * and link), else from the series.
 */
function eventAlertPreview(
	ics: string,
	mine: Set<string> = new Set(),
	start?: number,
	rid: number | null = null,
): EventPreview {
	let vevent: Comp | undefined;
	if (start !== undefined) {
		try {
			// The occurrence `rid` names when given: another can start at the same time (one moved onto it).
			const x = icalExpand(ics, start, start + 1000, true);
			const at = x.ics ? parseCal(x.ics).children.filter((c) => c.name === "VEVENT") : [];
			vevent =
				(rid !== null
					? at.find((c) => utcMs(prop(c, "RECURRENCE-ID")?.value) === rid)
					: undefined) ??
				at.find(
					(c) =>
						utcMs(prop(c, "DTSTART")?.value) === start &&
						(rid === null || !prop(c, "RECURRENCE-ID")
							? true
							: utcMs(prop(c, "RECURRENCE-ID")?.value) === rid),
				);
		} catch {
			vevent = undefined;
		}
	}
	try {
		vevent ??= parseCal(ics)?.children.find((c) => c.name === "VEVENT");
	} catch {
		vevent = undefined;
	}
	if (!vevent) return { title: "Event", location: "", guests: [], body: "", join: null };
	const title = unescapeIcalText(prop(vevent, "SUMMARY")?.value ?? "").slice(0, 160) || "Event";
	// Whole, so a long meeting link in it is found before the text is cut.
	const fullLocation = unescapeIcalText(prop(vevent, "LOCATION")?.value ?? "");
	const location = fullLocation.slice(0, 160);
	const desc = unescapeIcalText(prop(vevent, "DESCRIPTION")?.value ?? "");
	const candidates = [
		prop(vevent, "CONFERENCE")?.value,
		prop(vevent, "URL")?.value,
		fullLocation.match(MEETING_URL)?.[0],
		desc.match(MEETING_URL)?.[0],
	];
	let join: string | null = null;
	for (const c of candidates) {
		if (!c) continue;
		const cleaned = cleanLink(c);
		if (cleaned) {
			join = cleaned;
			break;
		}
	}
	const people = vevent.props.filter(
		(p) =>
			(p.name === "ATTENDEE" || p.name === "ORGANIZER") &&
			(param(p, "PARTSTAT") ?? "").toUpperCase() !== "DECLINED" &&
			!["ROOM", "RESOURCE"].includes((param(p, "CUTYPE") ?? "").toUpperCase()),
	);
	const guests = people
		.map((p) => {
			const email = address(p.value);
			// The name any of their entries gives (an ORGANIZER without CN, an ATTENDEE with one).
			const named = people.find((q) => address(q.value) === email && param(q, "CN"));
			const cn = param(named ?? p, "CN");
			return { email, cn };
		})
		.filter((g, i, all) => !g.email || all.findIndex((x) => x.email === g.email) === i)
		.filter((g) => !g.email || !mine.has(g.email))
		.map((g) => guestName(g.cn, g.email))
		.filter(Boolean);
	const place = location && location !== join ? placeText(location) : "";
	const body = [place, guestsLine(guests)].filter(Boolean).join(" · ");
	return { title, location: place, guests, body, join };
}

/**
 * "now", "in 1 min", "in 10 min", "in 2 hr", or "started 40 min ago" for a snoozed alert well
 * past the start: how soon an event starts, from the alert's send time.
 */
export function startsIn(start: number, now: number): string {
	const min = Math.round((start - now) / MINUTE);
	if (min <= -5) {
		if (min > -60) return `started ${-min} min ago`;
		const h = Math.floor(-min / 60);
		const rest = -min % 60;
		return rest ? `started ${h} hr ${rest} min ago` : `started ${h} hr ago`;
	}
	if (min <= 0) return "now";
	if (min < 60) return `in ${min} min`;
	const hr = Math.round(min / 60);
	return `in ${hr} hr`;
}

function send(
	store: Store,
	cfg: ApnsConfig,
	objectId: string,
	o: Target,
	start: number,
	end: number | null,
	rid: number | null,
	fetcher?: typeof fetch,
	mine: Set<string> = new Set(),
	now = Date.now(),
): Promise<{ sent: number; removed: number; failed: number }> {
	normalizeDeviceTokens(store);
	const devices = store
		.all<{ id: string; data: string }>("SELECT id, data FROM x_object WHERE type = 'PushDevice'")
		.map((r) => ({ id: r.id, ...(JSON.parse(r.data) as ApnsTarget & { eventAlerts?: boolean }) }))
		.filter((d) => d.eventAlerts !== false);
	const details = eventAlertPreview(o.data, mine, start, rid);
	const color = store.one<{ color: string | null }>(
		"SELECT color FROM dav_collection WHERE id = ?",
		o.collection_id,
	)?.color;
	return fanOut(
		store,
		cfg,
		devices,
		{
			aps: {
				// The subtitle needs no time zone; the app's extension puts the local time before it.
				alert: { title: details.title, subtitle: startsIn(start, now), body: details.body },
				sound: CALENDAR_SOUND,
				"thread-id": CALENDAR_GROUP,
				"mutable-content": 1,
				// Join for a call, Directions for a place, neither for the rest: the Mac, which has no
				// service extension to pick the category, shows the right buttons.
				category: details.join ? "EVENT" : details.location ? "EVENT_PLACE" : "EVENT_PLAIN",
				"interruption-level": "time-sensitive",
			},
			accountId: store.accountId,
			eventHref: `/dav/calendars/${store.accountId}/${o.slug}/${o.name}`,
			uid: o.uid,
			recurrenceId: rid === null ? null : utc(rid),
			start: utc(start),
			...(end !== null && end > start ? { end: utc(end) } : {}),
			kind: "event",
			title: details.title,
			...(details.location ? { location: details.location } : {}),
			...(details.guests.length
				? { guests: details.guests.slice(0, 10), guestCount: details.guests.length }
				: {}),
			...(color ? { calendarColor: color } : {}),
			...(details.join ? { join: details.join } : {}),
		},
		`ev-${objectId}-${start}`.slice(0, 64),
		fetcher,
	);
}

/** Longest snooze of an event alert, in minutes. */
export const MAX_SNOOZE_MINUTES = 120;

/**
 * `EventAlert/snooze`: sends an occurrence's alert again in `minutes`. Returns when, or null when
 * the event isn't found.
 */
export function snoozeEventAlert(
	store: Store,
	href: string,
	start: number,
	rid: number | null,
	minutes: number,
	now = Date.now(),
): number | null {
	const m = /^\/dav\/calendars\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(href);
	if (!m) return null;
	let acct: string;
	let slug: string;
	let name: string;
	try {
		acct = decodeURIComponent(m[1] as string);
		slug = decodeURIComponent(m[2] as string);
		name = decodeURIComponent(m[3] as string);
	} catch {
		return null;
	}
	if (acct !== store.accountId) return null;
	const o = store.one<{ id: string }>(
		"SELECT o.id FROM dav_object o JOIN dav_collection c ON c.id = o.collection_id WHERE c.kind = 'calendar' AND c.slug = ? AND o.name = ?",
		slug,
		name,
	);
	if (!o) return null;
	const at = now + minutes * MINUTE;
	store.enqueueJob("event-alert-snooze", at, { objectId: o.id, start, rid });
	return at;
}

/** Job `event-alert-snooze`: the alert again, unless the occurrence is gone, muted, cancelled, declined, or over. */
export async function runEventSnooze(
	store: Store,
	cfg: ApnsConfig | null,
	payload: { objectId: string; start: number; rid: number | null },
	now = Date.now(),
	fetcher?: typeof fetch,
	mine: Set<string> = new Set(),
): Promise<{ sent: number; removed: number; failed: number }> {
	const none = { sent: 0, removed: 0, failed: 0 };
	const o = target(store, payload.objectId);
	if (!o || !cfg || muted(store, o.slug)) return none;
	let end: number | null = null;
	try {
		const expanded = icalExpand(o.data, payload.start, payload.start + 1000, true);
		const hit = expanded.instances.find((i) => i.start === payload.start);
		end = hit?.end ?? null;
		if (end !== null && expanded.ics) {
			for (const c of parseCal(expanded.ics).children) {
				if (c.name !== "VEVENT") continue;
				if (utcMs(prop(c, "DTSTART")?.value) !== payload.start) continue;
				if ((prop(c, "STATUS")?.value ?? "").trim().toUpperCase() === "CANCELLED") return none;
				const me = c.props.find((p) => p.name === "ATTENDEE" && mine.has(address(p.value) ?? ""));
				if (me && (param(me, "PARTSTAT") ?? "").toUpperCase() === "DECLINED") return none;
			}
		}
	} catch {
		return none;
	}
	// Moved or removed since the snooze, or already over.
	if (end === null || now >= Math.max(end, payload.start + MINUTE)) return none;
	return send(store, cfg, payload.objectId, o, payload.start, end, payload.rid, fetcher, mine, now);
}

/** Job `event-alert-rebuild`: schedules every calendar object again, 100 at a time. */
export function rebuildEventAlerts(
	store: Store,
	mine: Set<string>,
	after: string,
	now = Date.now(),
): string | null {
	const rows = store.all<{ id: string; data: string }>(
		"SELECT o.id, o.data FROM dav_object o JOIN dav_collection c ON c.id = o.collection_id WHERE c.kind = 'calendar' AND (c.feed_id IS NULL OR c.feed_alerts = 1) AND o.component = 'VEVENT' AND o.id > ? ORDER BY o.id LIMIT 100",
		after,
	);
	store.tx(() => {
		for (const r of rows) scheduleEventAlert(store, r.id, r.data, mine, now);
	});
	return rows.length === 100 ? (rows[99]?.id ?? null) : null;
}
