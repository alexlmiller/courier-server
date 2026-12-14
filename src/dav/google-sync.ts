// SPDX-License-Identifier: AGPL-3.0-only
// Server-native Google Calendar import & two-way sync (src/dav/google-sync.ts).
// Pulls paginated history (mode: "import-only" | "two-way") and incremental syncToken deltas
// from Google Calendar API v3 into writable CalDAV collections with zero outbound iTIP emails,
// and pushes local CalDAV edits/deletes on "two-way" collections back to Google Calendar.

import type { Store } from "../account/store";
import { sha256Hex } from "../util/ids";
import { backoffMinutes, type Fetcher } from "./feed";
import { DavHandler } from "./handler";
import { type Comp, type Prop, param, parseCal, parseProp, prop, writeCal } from "./ical";
import { COLOR_PROP, COPY_UID, EVENT_TYPE_PROP, OCC_PROP, RULE_PROP } from "./sync-touch";

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_CALENDAR_API = "https://www.googleapis.com/calendar/v3";
export const MIN_GOOGLE_INTERVAL_MINUTES = 1;
export const MAX_GOOGLE_INTERVAL_MINUTES = 1440;
export const DEFAULT_GOOGLE_INTERVAL_MINUTES = 5;
export const PULL_PAGE_SIZE = 250;
export const PAGE_CHAIN_DELAY_MS = 250;
const FETCH_TIMEOUT_MS = 20_000;

/** `import-only` pulls once, `read-only` keeps pulling, `two-way` also pushes local writes. */
export type GoogleSyncMode = "import-only" | "read-only" | "two-way";

export interface GoogleOAuthConfig {
	clientId: string;
	clientSecret: string;
	refreshToken: string;
}

export interface GoogleAccessTokenCache {
	token: string;
	expiresAt: number;
}

export interface GoogleDateTime {
	date?: string;
	dateTime?: string;
	timeZone?: string;
}

export interface GoogleAttendee {
	email?: string;
	displayName?: string;
	responseStatus?: string;
	organizer?: boolean;
	optional?: boolean;
	resource?: boolean;
}

export interface GoogleEvent {
	id: string;
	etag?: string;
	status?: string;
	iCalUID?: string;
	summary?: string;
	description?: string;
	location?: string;
	created?: string;
	updated?: string;
	sequence?: number;
	start?: GoogleDateTime;
	end?: GoogleDateTime;
	recurrence?: string[];
	recurringEventId?: string;
	originalStartTime?: GoogleDateTime;
	transparency?: string;
	organizer?: { email?: string; displayName?: string };
	attendees?: GoogleAttendee[];
	hangoutLink?: string;
	conferenceData?: {
		entryPoints?: { entryPointType?: string; uri?: string }[];
	};
	reminders?: {
		useDefault?: boolean;
		overrides?: { method?: string; minutes?: number }[];
	};
	visibility?: string;
	eventType?: string;
	colorId?: string;
	extendedProperties?: { private?: Record<string, string>; shared?: Record<string, string> };
}

/** Keys of the sync mark in `extendedProperties.private` (Google drops keys over 44 characters). */
export const MARK_RULE = "courierRule";
export const MARK_OCC = "courierOcc";

export type GoogleSyncRow = {
	binding: string;
	collection_id: string;
	google_calendar_id: string;
	/** `cal_account.id`, or null for the account in secret GOOGLE_CALENDAR_OAUTH. */
	account_id: string | null;
	mode: GoogleSyncMode;
	interval_minutes: number;
	sync_token: string | null;
	next_page_token: string | null;
	gen: number;
	wait_minutes: number;
	last_attempt_at: number | null;
	last_success_at: number | null;
	last_error: string | null;
	synced_count: number;
	completed_at: number | null;
};

// "primary" is relative to the connected Google account. Keep its internal unique key off the wire.
export function providerCalendarId(id: string, accountId: string | null): string {
	return accountId && id === `primary:${accountId}` ? "primary" : id;
}

export const calendarZoneKey = (collectionId: string) => `google_calendar_zone:${collectionId}`;

export function parseGoogleOAuthSecret(raw: string | undefined): GoogleOAuthConfig | null {
	if (!raw) return null;
	try {
		const o = JSON.parse(raw) as Record<string, unknown>;
		if (
			typeof o.clientId === "string" &&
			o.clientId &&
			typeof o.clientSecret === "string" &&
			o.clientSecret &&
			typeof o.refreshToken === "string" &&
			o.refreshToken
		) {
			return {
				clientId: o.clientId,
				clientSecret: o.clientSecret,
				refreshToken: o.refreshToken,
			};
		}
	} catch {
		// invalid secret JSON
	}
	return null;
}

/** The OAuth client accounts are connected with: GOOGLE_OAUTH_CLIENT, else the legacy secret's. */
export function googleClient(env: {
	GOOGLE_OAUTH_CLIENT?: string;
	GOOGLE_CALENDAR_OAUTH?: string;
}): { clientId: string; clientSecret: string } | null {
	for (const raw of [env.GOOGLE_OAUTH_CLIENT, env.GOOGLE_CALENDAR_OAUTH]) {
		if (!raw) continue;
		try {
			const o = JSON.parse(raw) as Record<string, unknown>;
			if (
				typeof o.clientId === "string" &&
				o.clientId &&
				typeof o.clientSecret === "string" &&
				o.clientSecret
			)
				return { clientId: o.clientId, clientSecret: o.clientSecret };
		} catch {
			// invalid secret JSON
		}
	}
	return null;
}

export async function getGoogleAccessToken(
	oauth: GoogleOAuthConfig,
	fetcher: Fetcher,
	cache?: { current: GoogleAccessTokenCache | null },
	now = Date.now(),
): Promise<string> {
	if (cache?.current && cache.current.expiresAt > now + 60_000) {
		return cache.current.token;
	}
	const body = new URLSearchParams({
		client_id: oauth.clientId,
		client_secret: oauth.clientSecret,
		refresh_token: oauth.refreshToken,
		grant_type: "refresh_token",
	});
	const res = await fetcher(GOOGLE_TOKEN_URL, {
		method: "POST",
		redirect: "manual",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: body.toString(),
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
	});
	if (!res.ok) {
		throw new Error(`oauth-http-${res.status}`);
	}
	const data = (await res.json()) as { access_token?: string; expires_in?: number };
	if (!data.access_token) throw new Error("oauth-no-token");
	const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 3600;
	if (cache) {
		cache.current = { token: data.access_token, expiresAt: now + expiresIn * 1000 };
	}
	return data.access_token;
}

// ---------------------------------------------------------------------------------------------
// Google Event JSON <-> RFC 5545 iCalendar conversion

function escapeText(v: string): string {
	return v
		.replace(/\\/g, "\\\\")
		.replace(/\r\n|\r|\n/g, "\\n")
		.replace(/;/g, "\\;")
		.replace(/,/g, "\\,");
}

function unescapeText(v: string): string {
	let out = "";
	for (let i = 0; i < v.length; i++) {
		if (v[i] === "\\" && i + 1 < v.length) {
			const next = v[++i];
			if (next === "n" || next === "N") out += "\n";
			else out += next;
		} else {
			out += v[i];
		}
	}
	return out;
}

function utcStamp(ms: number): string {
	const d = new Date(ms);
	const p = (n: number, w = 2) => String(n).padStart(w, "0");
	return `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

function formatDateInTimeZone(ms: number, timeZone: string): string | null {
	try {
		const fmt = new Intl.DateTimeFormat("en-US", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23",
		});
		const parts: Record<string, string> = {};
		for (const part of fmt.formatToParts(new Date(ms))) {
			parts[part.type] = part.value;
		}
		const h = parts.hour === "24" ? "00" : parts.hour;
		if (!parts.year || !parts.month || !parts.day || !h || !parts.minute || !parts.second) {
			return null;
		}
		return `${parts.year}${parts.month}${parts.day}T${h}${parts.minute}${parts.second}`;
	} catch {
		return null;
	}
}

function googleTimeToProp(name: string, dt: GoogleDateTime, fallbackTz?: string): Prop | null {
	if (dt.date) {
		const clean = dt.date.replace(/-/g, "");
		if (/^\d{8}$/.test(clean)) {
			return { name, params: [["VALUE", "DATE"]], value: clean };
		}
		return null;
	}
	if (dt.dateTime) {
		const ms = Date.parse(dt.dateTime);
		if (!Number.isFinite(ms)) return null;
		const tz = dt.timeZone || fallbackTz;
		if (tz && tz !== "UTC" && tz !== "Etc/UTC") {
			const local = formatDateInTimeZone(ms, tz);
			if (local) {
				return { name, params: [["TZID", tz]], value: local };
			}
		}
		return { name, params: [], value: utcStamp(ms) };
	}
	return null;
}

function partstatFromGoogle(status?: string): string {
	switch (status) {
		case "accepted":
			return "ACCEPTED";
		case "declined":
			return "DECLINED";
		case "tentative":
			return "TENTATIVE";
		default:
			return "NEEDS-ACTION";
	}
}

function googleStatusFromPartstat(ps?: string): string {
	switch (ps?.toUpperCase()) {
		case "ACCEPTED":
			return "accepted";
		case "DECLINED":
			return "declined";
		case "TENTATIVE":
			return "tentative";
		default:
			return "needsAction";
	}
}

function extractMeetingUrl(ev: GoogleEvent): string | null {
	if (ev.hangoutLink) return ev.hangoutLink;
	const video = ev.conferenceData?.entryPoints?.find(
		(e) => e.entryPointType === "video" && typeof e.uri === "string" && e.uri,
	);
	return video?.uri ?? null;
}

export function uidOfGoogleEvent(ev: GoogleEvent): string {
	// A sync rule's copy is inserted under its own uid as the event id.
	if (COPY_UID.test(ev.id)) return ev.id;
	const raw = ev.iCalUID?.trim();
	return raw || `${ev.id}@google.com`;
}

export function googleEventToVEvent(ev: GoogleEvent, fallbackTz?: string): Comp | null {
	const uid = uidOfGoogleEvent(ev);
	const dtstart = ev.start ? googleTimeToProp("DTSTART", ev.start, fallbackTz) : null;
	if (!dtstart) return null;
	const dtend = ev.end ? googleTimeToProp("DTEND", ev.end, fallbackTz) : null;

	const props: Prop[] = [
		{ name: "UID", params: [], value: uid },
		{
			name: "DTSTAMP",
			params: [],
			value: utcStamp(ev.updated ? Date.parse(ev.updated) || Date.now() : Date.now()),
		},
		dtstart,
	];
	if (dtend) props.push(dtend);

	if (ev.recurringEventId && ev.originalStartTime) {
		const rid = googleTimeToProp("RECURRENCE-ID", ev.originalStartTime, fallbackTz);
		if (rid) props.push(rid);
	}
	if (ev.created) {
		const ms = Date.parse(ev.created);
		if (Number.isFinite(ms)) props.push({ name: "CREATED", params: [], value: utcStamp(ms) });
	}
	if (ev.updated) {
		const ms = Date.parse(ev.updated);
		if (Number.isFinite(ms)) props.push({ name: "LAST-MODIFIED", params: [], value: utcStamp(ms) });
	}
	if (typeof ev.sequence === "number" && Number.isInteger(ev.sequence) && ev.sequence >= 0) {
		props.push({ name: "SEQUENCE", params: [], value: String(ev.sequence) });
	}
	if (ev.summary !== undefined) {
		props.push({ name: "SUMMARY", params: [], value: escapeText(ev.summary) });
	}
	if (ev.description !== undefined && ev.description !== "") {
		props.push({ name: "DESCRIPTION", params: [], value: escapeText(ev.description) });
	}
	if (ev.location !== undefined && ev.location !== "") {
		props.push({ name: "LOCATION", params: [], value: escapeText(ev.location) });
	}
	if (ev.status) {
		const s = ev.status.toUpperCase();
		if (s === "CONFIRMED" || s === "TENTATIVE" || s === "CANCELLED") {
			props.push({ name: "STATUS", params: [], value: s });
		}
	}
	props.push({
		name: "TRANSP",
		params: [],
		value: ev.transparency === "transparent" ? "TRANSPARENT" : "OPAQUE",
	});

	if (ev.visibility === "private" || ev.visibility === "confidential") {
		props.push({ name: "CLASS", params: [], value: "PRIVATE" });
	}
	if (ev.eventType && ev.eventType !== "default" && /^[A-Za-z]{1,40}$/.test(ev.eventType)) {
		props.push({ name: EVENT_TYPE_PROP, params: [], value: ev.eventType });
	}
	if (ev.colorId && /^\d{1,2}$/.test(ev.colorId)) {
		props.push({ name: COLOR_PROP, params: [], value: ev.colorId });
	}
	const mark = ev.extendedProperties?.private;
	if (mark && typeof mark[MARK_RULE] === "string" && mark[MARK_RULE]) {
		props.push({ name: RULE_PROP, params: [], value: escapeText(mark[MARK_RULE]) });
		if (typeof mark[MARK_OCC] === "string")
			props.push({ name: OCC_PROP, params: [], value: escapeText(mark[MARK_OCC]) });
	}

	const meetUrl = extractMeetingUrl(ev);
	if (meetUrl) {
		props.push({ name: "URL", params: [], value: meetUrl });
		props.push({ name: "X-GOOGLE-CONFERENCE", params: [], value: meetUrl });
	}

	if (ev.recurrence?.length) {
		for (const line of ev.recurrence) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			const parsed = parseProp(trimmed);
			if (parsed.name === "RRULE" || parsed.name === "EXDATE" || parsed.name === "RDATE") {
				props.push(parsed);
			}
		}
	}

	if (ev.organizer?.email) {
		const params: [string, string][] = [];
		if (ev.organizer.displayName) params.push(["CN", ev.organizer.displayName]);
		props.push({ name: "ORGANIZER", params, value: `mailto:${ev.organizer.email}` });
	}

	if (ev.attendees?.length) {
		for (const a of ev.attendees) {
			if (!a.email) continue;
			const params: [string, string][] = [
				["PARTSTAT", partstatFromGoogle(a.responseStatus)],
				["ROLE", a.optional ? "OPT-PARTICIPANT" : "REQ-PARTICIPANT"],
			];
			if (a.displayName) params.push(["CN", a.displayName]);
			if (a.resource) params.push(["CUTYPE", "RESOURCE"]);
			props.push({ name: "ATTENDEE", params, value: `mailto:${a.email}` });
		}
	}

	const children: Comp[] = [];
	if (ev.reminders && ev.reminders.useDefault === false && ev.reminders.overrides?.length) {
		for (const rem of ev.reminders.overrides) {
			if (typeof rem.minutes !== "number" || rem.minutes < 0) continue;
			if (rem.method && rem.method !== "popup") continue;
			children.push({
				name: "VALARM",
				props: [
					{ name: "ACTION", params: [], value: "DISPLAY" },
					{ name: "TRIGGER", params: [], value: `-PT${Math.round(rem.minutes)}M` },
					{ name: "DESCRIPTION", params: [], value: "Reminder" },
				],
				children: [],
			});
		}
	}

	return { name: "VEVENT", props, children };
}

function recurrenceIdKey(p: Prop | undefined): string | null {
	if (!p) return null;
	const tz = param(p, "TZID") ?? "";
	const valType = param(p, "VALUE") ?? "";
	return `${valType}|${tz}|${p.value}`;
}

function emptyVCal(): Comp {
	return {
		name: "VCALENDAR",
		props: [
			{ name: "VERSION", params: [], value: "2.0" },
			{ name: "PRODID", params: [], value: "-//courier-server//Google Calendar Sync//EN" },
		],
		children: [],
	};
}

/**
 * Merges a Google event (master or recurrence override or cancelled override) into an existing
 * VCALENDAR for the same UID, handling out-of-order pages during paginated imports.
 * Returns null if the resulting VCALENDAR should be deleted (master cancelled).
 */
export function mergeGoogleEventIntoCal(
	existingIcs: string | null,
	ev: GoogleEvent,
	fallbackTz?: string,
): string | null {
	const isOverride = Boolean(ev.recurringEventId && ev.originalStartTime);

	if (!isOverride && ev.status === "cancelled") {
		return null;
	}

	let cal: Comp;
	try {
		cal = existingIcs ? parseCal(existingIcs) : emptyVCal();
	} catch {
		cal = emptyVCal();
	}

	const events = cal.children.filter((c) => c.name === "VEVENT");
	const others = cal.children.filter((c) => c.name !== "VEVENT");

	if (!isOverride) {
		const master = googleEventToVEvent(ev, fallbackTz);
		if (!master) return existingIcs;
		// Preserve any existing RECURRENCE-ID overrides and merge any deferred cancelled overrides into EXDATE.
		const overrides: Comp[] = [];
		const existingExdates = new Set(
			master.props.filter((p) => p.name === "EXDATE").map((p) => recurrenceIdKey(p)),
		);
		for (const c of events) {
			const rid = prop(c, "RECURRENCE-ID");
			if (!rid) continue;
			if (prop(c, "STATUS")?.value.toUpperCase() === "CANCELLED") {
				const ex: Prop = { name: "EXDATE", params: [...rid.params], value: rid.value };
				const k = recurrenceIdKey(ex);
				if (k && !existingExdates.has(k)) {
					master.props.push(ex);
					existingExdates.add(k);
				}
				continue;
			}
			overrides.push(c);
		}
		cal.children = [...others, master, ...overrides];
		return writeCal(cal);
	}

	// Override (modified or cancelled single instance of a recurring series).
	const ridProp = ev.originalStartTime
		? googleTimeToProp("RECURRENCE-ID", ev.originalStartTime, fallbackTz)
		: null;
	const targetKey = recurrenceIdKey(ridProp ?? undefined);
	if (!ridProp || !targetKey) return existingIcs;

	const master = events.find((c) => !prop(c, "RECURRENCE-ID"));
	const otherOverrides = events.filter(
		(c) => prop(c, "RECURRENCE-ID") && recurrenceIdKey(prop(c, "RECURRENCE-ID")) !== targetKey,
	);

	if (ev.status === "cancelled") {
		if (master) {
			const ex: Prop = { name: "EXDATE", params: [...ridProp.params], value: ridProp.value };
			const hasEx = master.props
				.filter((p) => p.name === "EXDATE")
				.some((p) => recurrenceIdKey(p) === targetKey);
			if (!hasEx) master.props.push(ex);
			cal.children = [...others, master, ...otherOverrides];
			return writeCal(cal);
		}
		// Master hasn't arrived yet (later page): store a placeholder cancelled override until master merges it.
		const placeholder: Comp = {
			name: "VEVENT",
			props: [
				{ name: "UID", params: [], value: uidOfGoogleEvent(ev) },
				{ name: "DTSTAMP", params: [], value: utcStamp(Date.now()) },
				{ name: "DTSTART", params: [...ridProp.params], value: ridProp.value },
				ridProp,
				{ name: "STATUS", params: [], value: "CANCELLED" },
			],
			children: [],
		};
		cal.children = [...others, ...otherOverrides, placeholder];
		return writeCal(cal);
	}

	const overrideComp = googleEventToVEvent(ev, fallbackTz);
	if (!overrideComp) return existingIcs;
	cal.children = [...others, ...(master ? [master] : []), ...otherOverrides, overrideComp];
	return writeCal(cal);
}

// ---------------------------------------------------------------------------------------------
// Local RFC 5545 iCalendar -> Google Event JSON (for two-way push)

function icalTimeToGoogle(p: Prop, defaultTz?: string): GoogleDateTime | null {
	const v = p.value.trim();
	const valType = param(p, "VALUE")?.toUpperCase();
	if (valType === "DATE" || /^\d{8}$/.test(v)) {
		const m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
		if (!m) return null;
		return { date: `${m[1]}-${m[2]}-${m[3]}` };
	}
	const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v);
	if (!m) return null;
	const [, y, mo, d, h, mi, s, z] = m;
	const isoBase = `${y}-${mo}-${d}T${h}:${mi}:${s}`;
	if (z === "Z") {
		return { dateTime: `${isoBase}Z`, timeZone: "UTC" };
	}
	const tz = param(p, "TZID") || defaultTz;
	if (!tz) throw new Error("google-calendar-time-zone-missing");
	// Compute the RFC 3339 offset for the local wall-clock time in `tz`.
	const offset = offsetForWallClock(
		Number(y),
		Number(mo),
		Number(d),
		Number(h),
		Number(mi),
		Number(s),
		tz,
	);
	return { dateTime: `${isoBase}${offset}`, timeZone: tz };
}

function offsetForWallClock(
	y: number,
	mo: number,
	d: number,
	h: number,
	mi: number,
	s: number,
	tz: string,
): string {
	try {
		const approxUtc = Date.UTC(y, mo - 1, d, h, mi, s);
		const fmt = new Intl.DateTimeFormat("en-US", {
			timeZone: tz,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23",
		});
		const parseLocal = (ms: number) => {
			const parts: Record<string, string> = {};
			for (const p of fmt.formatToParts(new Date(ms))) parts[p.type] = p.value;
			const hr = parts.hour === "24" ? 0 : Number(parts.hour);
			return Date.UTC(
				Number(parts.year),
				Number(parts.month) - 1,
				Number(parts.day),
				hr,
				Number(parts.minute),
				Number(parts.second),
			);
		};
		// Refine once across DST boundaries.
		const diff1 = parseLocal(approxUtc) - approxUtc;
		const utc = approxUtc - diff1;
		const diff2 = parseLocal(utc) - utc;
		if (parseLocal(approxUtc - diff2) !== approxUtc) throw new Error("nonexistent-local-time");
		const offsetMin = Math.round(diff2 / 60_000);
		const sign = offsetMin >= 0 ? "+" : "-";
		const abs = Math.abs(offsetMin);
		return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
	} catch {
		throw new Error("google-calendar-invalid-local-time");
	}
}

function parseDurationMinutes(trigger: string): number | null {
	const m = /^-P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(
		trigger.trim(),
	);
	if (!m) return null;
	const weeks = Number(m[1] ?? 0);
	const days = Number(m[2] ?? 0);
	const hours = Number(m[3] ?? 0);
	const mins = Number(m[4] ?? 0);
	const secs = Number(m[5] ?? 0);
	return weeks * 10080 + days * 1440 + hours * 60 + mins + Math.round(secs / 60);
}

export function icalToGoogleEvent(
	ics: string,
	calendarZone?: string,
): Record<string, unknown> | null {
	let cal: Comp;
	try {
		cal = parseCal(ics);
	} catch {
		return null;
	}
	const master =
		cal.children.find((c) => c.name === "VEVENT" && !prop(c, "RECURRENCE-ID")) ??
		cal.children.find((c) => c.name === "VEVENT");
	if (!master) return null;

	const dtstart = prop(master, "DTSTART");
	if (!dtstart) return null;
	const start = icalTimeToGoogle(dtstart, calendarZone);
	if (!start) return null;

	let end: GoogleDateTime | null = null;
	const dtend = prop(master, "DTEND");
	if (dtend) {
		end = icalTimeToGoogle(dtend, calendarZone);
	} else if (start.date) {
		const ms = Date.parse(`${start.date}T00:00:00Z`) + 86_400_000;
		end = { date: new Date(ms).toISOString().slice(0, 10) };
	} else if (start.dateTime) {
		const ms = Date.parse(start.dateTime) + 3_600_000;
		end = {
			dateTime: new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z"),
			timeZone: start.timeZone ?? "UTC",
		};
	}
	if (!end) return null;

	const out: Record<string, unknown> = {
		start,
		end,
		summary: unescapeText(prop(master, "SUMMARY")?.value ?? ""),
	};

	const desc = prop(master, "DESCRIPTION");
	if (desc) out.description = unescapeText(desc.value);
	const loc = prop(master, "LOCATION");
	if (loc) out.location = unescapeText(loc.value);

	const status = prop(master, "STATUS")?.value.toLowerCase();
	if (status === "confirmed" || status === "tentative" || status === "cancelled") {
		out.status = status;
	}
	const transp = prop(master, "TRANSP")?.value.toUpperCase();
	out.transparency = transp === "TRANSPARENT" ? "transparent" : "opaque";
	const klass = prop(master, "CLASS")?.value.toUpperCase();
	if (klass === "PRIVATE" || klass === "CONFIDENTIAL") out.visibility = "private";
	const colorId = prop(master, COLOR_PROP)?.value.trim();
	if (colorId && /^\d{1,2}$/.test(colorId)) out.colorId = colorId;
	const rule = prop(master, RULE_PROP);
	if (rule) {
		out.extendedProperties = {
			private: {
				[MARK_RULE]: unescapeText(rule.value),
				[MARK_OCC]: unescapeText(prop(master, OCC_PROP)?.value ?? ""),
			},
		};
		out.reminders = { useDefault: false, overrides: [] };
	}

	const recurrence: string[] = [];
	for (const p of master.props) {
		if (p.name === "RRULE" || p.name === "EXDATE" || p.name === "RDATE") {
			const params = p.params.map(([k, v]) => `;${k}=${v}`).join("");
			recurrence.push(`${p.name}${params}:${p.value}`);
		}
	}
	if (recurrence.length) out.recurrence = recurrence;

	const attendees: Record<string, unknown>[] = [];
	for (const p of master.props) {
		if (p.name !== "ATTENDEE") continue;
		const email = p.value.replace(/^mailto:/i, "").trim();
		if (!email) continue;
		const a: Record<string, unknown> = {
			email,
			responseStatus: googleStatusFromPartstat(param(p, "PARTSTAT")),
		};
		const cn = param(p, "CN");
		if (cn) a.displayName = cn;
		if (param(p, "ROLE")?.toUpperCase() === "OPT-PARTICIPANT") a.optional = true;
		attendees.push(a);
	}
	if (attendees.length) out.attendees = attendees;

	const alarmOverrides: { method: string; minutes: number }[] = [];
	for (const ch of master.children) {
		if (ch.name !== "VALARM") continue;
		const trig = prop(ch, "TRIGGER")?.value;
		if (!trig) continue;
		const mins = parseDurationMinutes(trig);
		if (mins !== null && mins >= 0 && mins <= 40320) {
			alarmOverrides.push({ method: "popup", minutes: mins });
		}
	}
	if (alarmOverrides.length) {
		out.reminders = { useDefault: false, overrides: alarmOverrides.slice(0, 5) };
	}

	return out;
}

// ---------------------------------------------------------------------------------------------
// Job runners: google-cal-pull & google-cal-push

export interface GoogleSyncDeps {
	store: Store;
	/** Secret GOOGLE_CALENDAR_OAUTH: the account of mirrors with no `account_id`. */
	oauthRaw: string | undefined;
	/** The credentials of a connected account (`cal_account.id`), or null when it has none. */
	oauthFor?: (accountId: string) => Promise<GoogleOAuthConfig | null>;
	fetcher: Fetcher;
	addresses?: string[];
	tokenCache?: { current: GoogleAccessTokenCache | null };
	/** Access token caches of connected accounts, by `cal_account.id`. */
	tokenCaches?: Map<string, { current: GoogleAccessTokenCache | null }>;
	owned?: () => boolean;
}

/** An access token for a mirror's account. Throws `missing-oauth-secret` or an `oauth-` code. */
export async function googleTokenFor(
	deps: Omit<GoogleSyncDeps, "store">,
	accountId: string | null,
	now = Date.now(),
): Promise<string> {
	if (accountId === null) {
		const oauth = parseGoogleOAuthSecret(deps.oauthRaw);
		if (!oauth) throw new Error("missing-oauth-secret");
		return getGoogleAccessToken(oauth, deps.fetcher, deps.tokenCache, now);
	}
	const oauth = (await deps.oauthFor?.(accountId)) ?? null;
	if (!oauth) throw new Error("missing-oauth-secret");
	let cache = deps.tokenCaches?.get(accountId);
	if (!cache && deps.tokenCaches) {
		cache = { current: null };
		deps.tokenCaches.set(accountId, cache);
	}
	return getGoogleAccessToken(oauth, deps.fetcher, cache, now);
}

/** Records on a connected account that Google refused its token, or that it works again. */
export function noteAccount(
	store: Store,
	accountId: string | null,
	error: string | null,
	now: number,
): void {
	if (accountId === null) return;
	if (error === null)
		store.run(
			"UPDATE cal_account SET state = 'ok', last_error = NULL, last_ok_at = ? WHERE id = ? AND (state != 'ok' OR last_ok_at IS NULL OR last_ok_at < ?)",
			now,
			accountId,
			now - 3_600_000,
		);
	else if (
		error === "missing-oauth-secret" ||
		error === "oauth-http-400" ||
		error === "oauth-http-401" ||
		error === "http-401"
	)
		store.run(
			"UPDATE cal_account SET state = 'reconnect', last_error = ? WHERE id = ?",
			error,
			accountId,
		);
}

export function scheduleGooglePull(store: Store, collectionId: string, dueAt: number): void {
	store.run("UPDATE google_cal_sync SET gen = gen + 1 WHERE collection_id = ?", collectionId);
	const row = store.one<{ gen: number; binding: string }>(
		"SELECT gen,binding FROM google_cal_sync WHERE collection_id = ?",
		collectionId,
	);
	if (row)
		store.enqueueJob("google-cal-pull", dueAt, {
			collectionId,
			gen: row.gen,
			binding: row.binding,
		});
}

export function enqueueGooglePush(
	store: Store,
	collectionId: string,
	uid: string,
	seq: number,
	deleted: boolean,
	dueAt = Date.now(),
): void {
	const sync = store.one<{ mode: string; binding: string }>(
		"SELECT mode,binding FROM google_cal_sync WHERE collection_id = ?",
		collectionId,
	);
	if (sync?.mode !== "two-way") return;
	store.enqueueJob("google-cal-push", dueAt, {
		collectionId,
		uid,
		seq,
		deleted,
		binding: sync.binding,
	});
}

// A pull may have already consumed the remote edit while the push was pending.
// Reconcile from a full listing, but never reset a new link or superseding revision.
export function recoverGooglePush(store: Store, jobId: number, now: number): void {
	const job = store.one<{ payload: string }>(
		"SELECT payload FROM job WHERE id=? AND kind='google-cal-push' AND state='dead' AND json_valid(payload)",
		jobId,
	);
	if (!job) return;
	const { collectionId, uid, binding, seq, deleted } = JSON.parse(job.payload) ?? {};
	if (
		typeof collectionId !== "string" ||
		typeof uid !== "string" ||
		!store.one(
			"SELECT 1 FROM google_cal_sync WHERE collection_id=? AND binding=? AND mode='two-way'",
			collectionId,
			binding ?? "",
		)
	)
		return;
	const current = store.one<{ seq: number; data: string }>(
		"SELECT seq,data FROM dav_object WHERE collection_id=? AND uid=?",
		collectionId,
		uid,
	);
	if (current?.seq !== (deleted ? undefined : seq)) return;
	if (
		current &&
		!store.one("SELECT 1 FROM google_cal_item WHERE collection_id=? AND uid=?", collectionId, uid)
	) {
		// A failed insert may have no remote counterpart. Keep it on the calendar too.
		saveConflict(store, collectionId, uid, now, current.data);
	}
	store.run(
		"UPDATE google_cal_sync SET sync_token=NULL,next_page_token=NULL,last_error='google-push-failed' WHERE collection_id=?",
		collectionId,
	);
	scheduleGooglePull(store, collectionId, now);
}

// A changed sequence can be an old edit to a read-only mirror or an abandoned push.
// Only the active job for this exact revision and binding still owns the write.
function pendingPush(
	store: Store,
	collectionId: string,
	binding: string,
	uid: string,
	seq: number | null,
): boolean {
	return !!store.one(
		`SELECT 1 FROM job WHERE kind='google-cal-push' AND state IN ('pending','running')
		AND json_extract(payload,'$.collectionId')=? AND json_extract(payload,'$.uid')=?
		AND COALESCE(json_extract(payload,'$.binding'),'')=?
		AND json_extract(payload,'$.deleted')=? AND (? IS NULL OR json_extract(payload,'$.seq')=?)
		LIMIT 1`,
		collectionId,
		uid,
		binding,
		seq === null ? 1 : 0,
		seq,
		seq,
	);
}

function saveConflict(
	store: Store,
	collectionId: string,
	uid: string,
	now: number,
	local: string | null,
): void {
	store.run(
		"INSERT INTO google_cal_conflict(id,collection_id,uid,at,local_ics) VALUES(?,?,?,?,?)",
		crypto.randomUUID(),
		collectionId,
		uid,
		now,
		local,
	);
}

/**
 * Job `google-cal-pull`: fetches one page (up to 250 events) from Google Calendar API v3,
 * writes changes into the local CalDAV collection with zero iTIP emails, and either chains
 * the next page immediately, stops (import-only complete), or schedules the next 5-min poll.
 */
export async function runGoogleCalPull(
	deps: GoogleSyncDeps,
	payload: { collectionId: string; gen: number; binding?: string },
	now = Date.now(),
): Promise<boolean> {
	const { store } = deps;
	const readSync = () =>
		store.one<GoogleSyncRow>(
			"SELECT * FROM google_cal_sync WHERE collection_id = ?",
			payload.collectionId,
		);
	const before = readSync();
	if (
		!before ||
		before.gen !== payload.gen ||
		(payload.binding !== undefined && before.binding !== payload.binding)
	)
		return false;

	// Snapshot the inventory before any network await. A concurrent push resets its
	// marker and cannot be removed by an older listing. A one-shot import has no mirror.
	if (before.mode !== "import-only" && !before.sync_token && !before.next_page_token) {
		store.tx(() =>
			store.run(
				"UPDATE google_cal_item SET missing=1 WHERE collection_id=? AND missing=0",
				payload.collectionId,
			),
		);
	}
	let accessToken: string;
	try {
		accessToken = await googleTokenFor(deps, before.account_id, now);
	} catch (e) {
		const msg = (e as Error).message || "oauth-failed";
		store.tx(() => {
			const cur = readSync();
			if (!cur || cur.gen !== payload.gen || cur.binding !== before.binding) return;
			noteAccount(store, cur.account_id, msg, now);
			if (msg === "missing-oauth-secret") {
				store.run(
					"UPDATE google_cal_sync SET last_attempt_at = ?, last_error = ? WHERE collection_id = ?",
					now,
					msg,
					payload.collectionId,
				);
				return;
			}
			const wait = backoffMinutes(cur.interval_minutes, cur.wait_minutes);
			store.run(
				"UPDATE google_cal_sync SET last_attempt_at = ?, last_error = ?, wait_minutes = ? WHERE collection_id = ?",
				now,
				msg,
				wait,
				payload.collectionId,
			);
			scheduleGooglePull(store, payload.collectionId, now + wait * 60_000);
		});
		return false;
	}

	const params = new URLSearchParams({
		maxResults: String(PULL_PAGE_SIZE),
		singleEvents: "false",
	});
	if (before.sync_token) {
		params.set("syncToken", before.sync_token);
		params.set("showDeleted", "true");
	} else {
		params.set("showDeleted", "false");
	}
	if (before.next_page_token) {
		params.set("pageToken", before.next_page_token);
	}

	const url = `${GOOGLE_CALENDAR_API}/calendars/${encodeURIComponent(providerCalendarId(before.google_calendar_id, before.account_id))}/events?${params.toString()}`;
	let res: Response;
	try {
		res = await deps.fetcher(url, {
			method: "GET",
			headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
	} catch (e) {
		const msg = (e as Error).name === "TimeoutError" ? "timeout" : "network-error";
		store.tx(() => {
			const cur = readSync();
			if (!cur || cur.gen !== payload.gen || cur.binding !== before.binding) return;
			const wait = backoffMinutes(cur.interval_minutes, cur.wait_minutes);
			store.run(
				"UPDATE google_cal_sync SET last_attempt_at = ?, last_error = ?, wait_minutes = ? WHERE collection_id = ?",
				now,
				msg,
				wait,
				payload.collectionId,
			);
			scheduleGooglePull(store, payload.collectionId, now + wait * 60_000);
		});
		return false;
	}

	// 410 Gone: syncToken expired — clear syncToken and restart clean full pull.
	if (res.status === 410) {
		store.tx(() => {
			const cur = readSync();
			if (!cur || cur.gen !== payload.gen || cur.binding !== before.binding) return;
			store.run(
				"UPDATE google_cal_sync SET sync_token = NULL, next_page_token = NULL, last_attempt_at = ?, last_error = NULL, wait_minutes = 0 WHERE collection_id = ?",
				now,
				payload.collectionId,
			);
			scheduleGooglePull(store, payload.collectionId, now + PAGE_CHAIN_DELAY_MS);
		});
		return false;
	}

	if (!res.ok) {
		const errCode = `http-${res.status}`;
		store.tx(() => {
			const cur = readSync();
			if (!cur || cur.gen !== payload.gen || cur.binding !== before.binding) return;
			noteAccount(store, cur.account_id, errCode, now);
			const wait = backoffMinutes(cur.interval_minutes, cur.wait_minutes);
			store.run(
				"UPDATE google_cal_sync SET last_attempt_at = ?, last_error = ?, wait_minutes = ? WHERE collection_id = ?",
				now,
				errCode,
				wait,
				payload.collectionId,
			);
			scheduleGooglePull(store, payload.collectionId, now + wait * 60_000);
		});
		return false;
	}

	const page = (await res.json()) as {
		items?: GoogleEvent[];
		nextPageToken?: string;
		nextSyncToken?: string;
		timeZone?: string;
	};
	if (
		(page.items !== undefined && !Array.isArray(page.items)) ||
		(!page.nextPageToken && !page.nextSyncToken)
	)
		throw new Error("google-incomplete-inventory");
	const items = page.items ?? [];

	return store.tx(() => {
		if (deps.owned && !deps.owned()) return false;
		const cur = readSync();
		if (!cur || cur.gen !== payload.gen || cur.binding !== before.binding) return false;
		// Keep the provider's calendar zone for floating CalDAV times, even across restarts.
		const zoneKey = calendarZoneKey(payload.collectionId);
		if (typeof page.timeZone === "string" && page.timeZone && page.timeZone !== store.meta(zoneKey))
			store.setMeta(zoneKey, page.timeZone);
		const dav = new DavHandler(store, store.accountId, deps.addresses);
		let changed = 0;

		for (const ev of items) {
			if (!ev?.id) throw new Error("google-invalid-event");
			store.run(
				"UPDATE google_cal_item SET missing=0 WHERE collection_id=? AND google_event_id=? AND missing=1",
				payload.collectionId,
				ev.recurringEventId ?? ev.id,
			);
			const isOverride = Boolean(ev.recurringEventId && ev.originalStartTime);

			// Locate existing mapping by google_event_id first (handles cancelled events lacking iCalUID
			// and locally-created events pushed via events.insert where Google assigned its own iCalUID).
			const byGid = store.one<{ uid: string; google_etag: string | null }>(
				"SELECT uid, google_etag FROM google_cal_item WHERE collection_id = ? AND google_event_id = ?",
				payload.collectionId,
				ev.id,
			);
			const masterByGid =
				isOverride && ev.recurringEventId
					? store.one<{ uid: string }>(
							"SELECT uid FROM google_cal_item WHERE collection_id = ? AND google_event_id = ?",
							payload.collectionId,
							ev.recurringEventId,
						)
					: undefined;
			const uid = byGid?.uid ?? masterByGid?.uid ?? uidOfGoogleEvent(ev);

			const prior = store.one<{ seq: number; last_pushed_seq: number | null }>(
				"SELECT d.seq,g.last_pushed_seq FROM dav_object d JOIN google_cal_item g USING(collection_id,uid) WHERE d.collection_id=? AND d.uid=?",
				payload.collectionId,
				uid,
			);
			const diverged = prior ? prior.seq !== prior.last_pushed_seq : !!byGid;
			if (diverged) {
				if (
					cur.mode === "import-only" ||
					(cur.mode === "two-way" &&
						pendingPush(store, payload.collectionId, cur.binding, uid, prior?.seq ?? null))
				)
					continue;
			} else if (
				!isOverride &&
				byGid?.google_etag &&
				byGid.google_etag === ev.etag &&
				ev.status !== "cancelled"
			) {
				// A matching Google etag suppresses an echo only if our copy is still current.
				continue;
			}
			const existingIcs = dav.getObjectDataByUid(payload.collectionId, uid);
			const nextIcs = mergeGoogleEventIntoCal(existingIcs, { ...ev, iCalUID: uid }, page.timeZone);

			if (nextIcs === null) {
				if (dav.deleteGoogleObject(payload.collectionId, uid)) {
					if (diverged) saveConflict(store, payload.collectionId, uid, now, existingIcs);
					changed++;
				}
				store.run(
					"DELETE FROM google_cal_item WHERE collection_id = ? AND uid = ?",
					payload.collectionId,
					uid,
				);
			} else if (nextIcs !== existingIcs) {
				const written = dav.upsertGoogleObject(payload.collectionId, uid, nextIcs, now);
				if (written) {
					if (diverged) saveConflict(store, payload.collectionId, uid, now, existingIcs);
					changed++;
					if (isOverride)
						store.run(
							"UPDATE google_cal_item SET last_pushed_seq=?,missing=0 WHERE collection_id=? AND uid=?",
							written.seq,
							payload.collectionId,
							uid,
						);
					if (!isOverride) {
						store.run(
							`INSERT INTO google_cal_item (collection_id, uid, google_event_id, google_etag, last_pushed_seq)
							 VALUES (?, ?, ?, ?, ?)
							 ON CONFLICT (collection_id, uid) DO UPDATE SET
								google_event_id = excluded.google_event_id,
								google_etag = excluded.google_etag,
								missing=0,last_pushed_seq = excluded.last_pushed_seq`,
							payload.collectionId,
							uid,
							ev.id,
							ev.etag ?? null,
							written.seq,
						);
					}
				}
			} else if (!isOverride && ev.etag) {
				store.run(
					`INSERT INTO google_cal_item (collection_id, uid, google_event_id, google_etag, last_pushed_seq)
					 VALUES (?, ?, ?, ?, (SELECT seq FROM dav_object WHERE collection_id=? AND uid=?))
					 ON CONFLICT (collection_id, uid) DO UPDATE SET
						google_event_id = excluded.google_event_id,
						google_etag = excluded.google_etag, last_pushed_seq=excluded.last_pushed_seq`,
					payload.collectionId,
					uid,
					ev.id,
					ev.etag,
					payload.collectionId,
					uid,
				);
			}
		}

		if (
			cur.mode !== "import-only" &&
			!cur.sync_token &&
			!page.nextPageToken &&
			page.nextSyncToken
		) {
			changed += sweepMissing(store, dav, cur.collection_id, cur.binding, now);
		}
		const totalStored =
			store.one<{ n: number }>(
				"SELECT COUNT(*) AS n FROM dav_object WHERE collection_id = ?",
				payload.collectionId,
			)?.n ?? 0;

		if (page.nextPageToken) {
			store.run(
				"UPDATE google_cal_sync SET next_page_token = ?, last_attempt_at = ?, last_error = NULL, wait_minutes = 0, synced_count = ? WHERE collection_id = ?",
				page.nextPageToken,
				now,
				totalStored,
				payload.collectionId,
			);
			scheduleGooglePull(store, payload.collectionId, now + PAGE_CHAIN_DELAY_MS);
		} else {
			const nextSyncToken = page.nextSyncToken ?? cur.sync_token;
			const completedAt = cur.mode === "import-only" ? now : null;
			store.run(
				"UPDATE google_cal_sync SET sync_token = ?, next_page_token = NULL, last_attempt_at = ?, last_success_at = ?, last_error = NULL, wait_minutes = 0, synced_count = ?, completed_at = ? WHERE collection_id = ?",
				nextSyncToken,
				now,
				now,
				totalStored,
				completedAt,
				payload.collectionId,
			);
			noteAccount(store, cur.account_id, null, now);
			if (cur.mode !== "import-only") {
				const minutes = Math.max(MIN_GOOGLE_INTERVAL_MINUTES, cur.interval_minutes);
				scheduleGooglePull(store, payload.collectionId, now + minutes * 60_000);
			}
		}

		return changed > 0;
	});
}

/** Google stores moved occurrences separately. Resolve by original start, never by new start. */
export async function pushExceptions(
	ics: string,
	url: string,
	fetcher: Fetcher,
	headers: Record<string, string>,
	current: () => boolean,
	calendarZone?: string,
): Promise<void> {
	const cal = parseCal(ics);
	for (const event of cal.children) {
		if (event.name !== "VEVENT") continue;
		const rid = prop(event, "RECURRENCE-ID");
		if (!rid) continue;
		const original = icalTimeToGoogle(rid, calendarZone);
		const key = original?.dateTime ?? original?.date;
		const body = icalToGoogleEvent(writeCal({ ...cal, children: [event] }), calendarZone);
		if (!key || !body) throw new Error("google-invalid-exception");
		if (!current()) return;
		const response = await fetcher(
			`${url}/instances?originalStart=${encodeURIComponent(key)}&showDeleted=true`,
			{
				method: "GET",
				headers,
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			},
		);
		if (!response.ok) throw new Error(`google-instance-lookup-${response.status}`);
		const { items } = (await response.json()) as { items?: GoogleEvent[] };
		const matches = items?.filter((i) =>
			original?.date
				? i.originalStartTime?.date === key
				: Date.parse(i.originalStartTime?.dateTime ?? "") === Date.parse(key),
		);
		const match = matches?.[0];
		if (matches?.length !== 1 || !match?.id || !match.etag)
			throw new Error("google-instance-missing");
		if (!current()) return;
		const result = await fetcher(
			`${url.slice(0, url.lastIndexOf("/") + 1) + encodeURIComponent(match.id)}?sendUpdates=none`,
			{
				method: "PATCH",
				headers: { ...headers, "If-Match": match.etag },
				body: JSON.stringify({ description: null, location: null, status: "confirmed", ...body }),
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			},
		);
		if (!result.ok) throw new Error(`google-instance-patch-${result.status}`);
	}
}

/** Run only after a complete full listing. Local edits and unlinked collections survive. */
export function sweepMissing(
	store: Store,
	dav: DavHandler,
	id: string,
	binding: string,
	now: number,
): number {
	const batch = store.all<{
		uid: string;
		seq: number | null;
		last_pushed_seq: number | null;
		mode: GoogleSyncMode;
	}>(
		"SELECT g.uid,d.seq,g.last_pushed_seq,s.mode FROM google_cal_item g JOIN google_cal_sync s USING(collection_id) LEFT JOIN dav_object d USING(collection_id,uid) WHERE g.collection_id=? AND s.binding=? AND g.missing=1 LIMIT 100",
		id,
		binding,
	);
	let count = 0;
	for (const row of batch) {
		if (row.seq !== null && row.seq !== row.last_pushed_seq) {
			if (
				row.mode === "import-only" ||
				(row.mode === "two-way" && pendingPush(store, id, binding, row.uid, row.seq))
			) {
				store.run(
					"UPDATE google_cal_item SET missing=0 WHERE collection_id=? AND uid=?",
					id,
					row.uid,
				);
				continue;
			}
			saveConflict(store, id, row.uid, now, dav.getObjectDataByUid(id, row.uid));
		}
		if (dav.deleteGoogleObject(id, row.uid)) count++;
		store.run("DELETE FROM google_cal_item WHERE collection_id=? AND uid=?", id, row.uid);
	}
	if (batch.length === 100) store.enqueueJob("google-cal-sweep", now + 250, { id, binding });
	return count;
}

/**
 * Job `google-cal-push`: pushes a local CalDAV create/update/delete on a `two-way` synced
 * collection back to Google Calendar API v3 so shared Google users
 * see changes immediately, and records the returned etag for echo suppression.
 */
export async function runGoogleCalPush(
	deps: GoogleSyncDeps,
	payload: { collectionId: string; uid: string; seq: number; deleted: boolean; binding?: string },
	now = Date.now(),
): Promise<boolean | "reconnect"> {
	const { store } = deps;
	const sync = store.one<GoogleSyncRow>(
		"SELECT * FROM google_cal_sync WHERE collection_id = ?",
		payload.collectionId,
	);
	if (sync?.mode !== "two-way" || (payload.binding ?? "") !== sync.binding) return false;
	if (
		sync.account_id &&
		!store.one("SELECT 1 FROM cal_account WHERE id=? AND google_can_write=1", sync.account_id)
	)
		return false;
	const attached = () =>
		(!deps.owned || deps.owned()) &&
		!!store.one(
			"SELECT 1 FROM google_cal_sync WHERE collection_id=? AND binding=? AND mode='two-way'",
			payload.collectionId,
			sync.binding,
		);
	const current = () =>
		attached() &&
		store.one<{ seq: number }>(
			"SELECT seq FROM dav_object WHERE collection_id=? AND uid=?",
			payload.collectionId,
			payload.uid,
		)?.seq === (payload.deleted ? undefined : payload.seq);

	const existingItem = store.one<{
		google_event_id: string;
		google_etag: string | null;
		last_pushed_seq: number | null;
		staged_seq: number | null;
	}>(
		"SELECT google_event_id, google_etag, staged_seq,last_pushed_seq FROM google_cal_item WHERE collection_id = ? AND uid = ?",
		payload.collectionId,
		payload.uid,
	);
	const currentObj = store.one<{ data: string; seq: number }>(
		"SELECT data, seq FROM dav_object WHERE collection_id = ? AND uid = ?",
		payload.collectionId,
		payload.uid,
	);

	if (!current()) return false;
	// Skip stale jobs if a newer write or push already superseded this seq.
	if (
		currentObj &&
		existingItem?.last_pushed_seq &&
		existingItem.last_pushed_seq >= currentObj.seq
	) {
		return false;
	}

	let accessToken: string;
	try {
		accessToken = await googleTokenFor(deps, sync.account_id, now);
	} catch (e) {
		const msg = (e as Error).message;
		if (!current()) return false;
		if (msg === "missing-oauth-secret") {
			store.tx(() => {
				noteAccount(store, sync.account_id, msg, now);
				store.run(
					"UPDATE google_cal_sync SET last_attempt_at=?, last_error=? WHERE collection_id=?",
					now,
					msg,
					payload.collectionId,
				);
				store.change("Calendar", payload.collectionId, "u");
			});
			return "reconnect";
		}
		store.tx(() => noteAccount(store, sync.account_id, msg, now));
		throw e;
	}
	if (!current()) return false;
	const isCopy = COPY_UID.test(payload.uid);
	const calUrl = `${GOOGLE_CALENDAR_API}/calendars/${encodeURIComponent(providerCalendarId(sync.google_calendar_id, sync.account_id))}/events`;

	// A competing Google revision wins. Keep the rejected local edit for owner recovery,
	// even if a pull already consumed the remote change while the write was pending.
	const reconcile = async (id: string): Promise<boolean> => {
		if (!current()) return false;
		const found = await deps.fetcher(`${calUrl}/${encodeURIComponent(id)}`, {
			method: "GET",
			headers: { authorization: `Bearer ${accessToken}` },
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		if (!found.ok && found.status !== 404 && found.status !== 410)
			throw new Error("google-conflict-read");
		const remote: GoogleEvent | null = found.ok ? ((await found.json()) as GoogleEvent) : null;
		if (found.ok && !remote) throw new Error("google-invalid-conflict");
		if (
			remote &&
			(remote.id !== id ||
				(remote.status !== "cancelled" && (!remote.etag || !googleEventToVEvent(remote))))
		)
			throw new Error("google-invalid-conflict");
		if (!current()) return false;
		const { collectionId, uid } = payload;
		return store.tx(() => {
			if (
				!store.one(
					"SELECT 1 FROM google_cal_item WHERE collection_id=? AND uid=? AND google_event_id=? AND google_etag IS ?",
					collectionId,
					uid,
					id,
					existingItem?.google_etag ?? null,
				)
			)
				return false;
			const dav = new DavHandler(store, store.accountId, deps.addresses);
			if (currentObj || (remote && remote.status !== "cancelled"))
				saveConflict(store, collectionId, uid, now, currentObj?.data ?? null);
			if (!remote || remote.status === "cancelled") {
				const changed = dav.deleteGoogleObject(collectionId, uid);
				store.run("DELETE FROM google_cal_item WHERE collection_id=? AND uid=?", collectionId, uid);
				return changed;
			}
			const data = mergeGoogleEventIntoCal(currentObj?.data ?? null, { ...remote, iCalUID: uid });
			const saved = data && dav.upsertGoogleObject(collectionId, uid, data, now);
			if (!saved || !remote.etag) throw new Error("google-conflict-write");
			store.run(
				"UPDATE google_cal_item SET google_etag=?,last_pushed_seq=?,staged_seq=NULL,missing=0 WHERE collection_id=? AND uid=?",
				remote.etag,
				saved.seq,
				collectionId,
				uid,
			);
			// A pending edit may have hidden detached instances from incremental pulls.
			if (remote.recurrence?.length) {
				store.run(
					"UPDATE google_cal_sync SET sync_token=NULL,next_page_token=NULL WHERE collection_id=?",
					collectionId,
				);
				scheduleGooglePull(store, collectionId, now);
			}
			return true;
		});
	};

	if (payload.deleted) {
		// A copy's event id is its uid, also when its insert was never recorded here.
		const goneId = existingItem?.google_event_id ?? (isCopy ? payload.uid : null);
		if (!goneId) return false;
		const res = await deps.fetcher(`${calUrl}/${encodeURIComponent(goneId)}?sendUpdates=none`, {
			method: "DELETE",
			headers: {
				authorization: `Bearer ${accessToken}`,
				...(existingItem?.google_etag ? { "If-Match": existingItem.google_etag } : {}),
			},
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		if (res.status === 412) return reconcile(goneId);
		if (!res.ok && res.status !== 404 && res.status !== 410) {
			throw new Error(`google-push-delete-http-${res.status}`);
		}
		if (!current()) return false;
		store.tx(() => {
			store.run(
				"DELETE FROM google_cal_item WHERE collection_id = ? AND uid = ?",
				payload.collectionId,
				payload.uid,
			);
		});
		return false;
	}

	if (!currentObj) return false;
	const calendarZone = store.meta(calendarZoneKey(payload.collectionId));
	const body = icalToGoogleEvent(currentObj.data, calendarZone);
	if (!body) return false;

	const headers = { authorization: `Bearer ${accessToken}`, "content-type": "application/json" };
	const send = (method: string, url: string, json: Record<string, unknown>, etag?: string | null) =>
		deps.fetcher(url, {
			method,
			headers: { ...headers, ...(etag ? { "If-Match": etag } : {}) },
			body: JSON.stringify(json),
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
	let res: Response;
	if (existingItem?.staged_seq === currentObj.seq && existingItem.google_etag) {
		// Resume an interrupted exception upload without rewriting the master.
		res = Response.json({ id: existingItem.google_event_id, etag: existingItem.google_etag });
	} else if (existingItem?.google_etag) {
		res = await send(
			"PUT",
			`${calUrl}/${encodeURIComponent(existingItem.google_event_id)}?sendUpdates=none`,
			body,
			existingItem.google_etag,
		);
	} else {
		const id =
			existingItem?.google_event_id ??
			(isCopy
				? payload.uid
				: await sha256Hex(
						new TextEncoder().encode(
							JSON.stringify([sync.binding, sync.collection_id, payload.uid, payload.seq]),
						),
					));
		if (!current()) return false;
		// Reserve the ID across a lost response and any subsequent edits.
		if (!existingItem)
			store.tx(() =>
				store.run(
					"INSERT INTO google_cal_item(collection_id,uid,google_event_id,staged_seq) VALUES(?,?,?,?)",
					payload.collectionId,
					payload.uid,
					id,
					payload.seq,
				),
			);
		res = await send("POST", `${calUrl}?sendUpdates=none`, { ...body, id });
		if (res.status === 409 && current()) {
			const url = `${calUrl}/${encodeURIComponent(id)}`;
			const found = await deps.fetcher(`${url}?fields=id,etag,status`, {
				method: "GET",
				headers,
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			});
			if (!found.ok) throw new Error("google-create-conflict");
			const remote = (await found.json()) as GoogleEvent;
			if (remote.id !== id || !remote.etag || !current()) throw new Error("google-create-conflict");
			if (
				!isCopy &&
				(remote.status === "cancelled" ||
					existingItem?.staged_seq == null ||
					existingItem.staged_seq > payload.seq)
			)
				return reconcile(id);
			res =
				isCopy || (existingItem?.staged_seq ?? payload.seq) < payload.seq
					? await send(
							"PUT",
							`${url}?sendUpdates=none`,
							isCopy ? { ...body, status: "confirmed" } : body,
							remote.etag,
						)
					: Response.json(remote);
		}
	}
	if (existingItem && [404, 410, 412].includes(res.status))
		return reconcile(existingItem.google_event_id);
	if (!res.ok) {
		throw new Error(`google-push-http-${res.status}`);
	}

	const saved = (await res.json()) as { id?: string; etag?: string };
	const savedId = saved.id;
	const etag = saved.etag;
	if (!savedId || !etag) throw new Error("google-missing-receipt");
	if (!attached()) return false;
	// Persist the master's ETag before applying exceptions. Only acknowledge the
	// full revision when every exception has landed.
	store.tx(() =>
		store.run(
			"UPDATE google_cal_item SET google_event_id=?,google_etag=?,staged_seq=?,missing=0 WHERE collection_id=? AND uid=? AND (staged_seq IS NULL OR staged_seq<=?)",
			savedId,
			etag,
			payload.seq,
			payload.collectionId,
			payload.uid,
			payload.seq,
		),
	);
	if (!current()) return false;
	await pushExceptions(
		currentObj.data,
		`${calUrl}/${encodeURIComponent(savedId)}`,
		deps.fetcher,
		headers,
		current,
		calendarZone,
	);
	if (current())
		store.tx(() =>
			store.run(
				"UPDATE google_cal_item SET last_pushed_seq=?,staged_seq=NULL WHERE collection_id=? AND uid=? AND staged_seq=? AND google_etag=?",
				payload.seq,
				payload.collectionId,
				payload.uid,
				payload.seq,
				etag,
			),
		);
	return false;
}
