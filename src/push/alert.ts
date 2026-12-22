// SPDX-License-Identifier: AGPL-3.0-only
// Job `alert`: sends one visible APNs alert for a new message to every PushDevice. Best effort:
// a failed device is logged, never retried, so no device gets the same alert twice.
import type { Store } from "../account/store";
import { occurrences, sameMeeting } from "../dav/dedup";
import { BOUNDS_VERSION } from "../dav/handler";
import { address, type Comp, param, parseCal, prop, writeCal } from "../dav/ical";
import { household } from "../household/model";
import { normalizeDeviceTokens } from "../jmap/devices";
import { mailboxByRole } from "../jmap/mail";
import { deleteObject } from "../jmap/objects";
import { isJunk, ownAddresses } from "../jmap/spam";
import { icalExpand } from "../mailcore";
import type { KeyFact } from "../triage/rules";
import type { ApnsConfig, ApnsTarget } from "./apns";
import { deliver, relayConfig } from "./envelope";
import { cleanLink } from "./links";

import { type AlertReason, levelAllows, settingList } from "./policy";

export type AlertKind = AlertReason | "snooze" | "invite" | "other";

export function apnsConfig(env: Env): ApnsConfig | null {
	const relay = relayConfig(env);
	if (!relay && !(env.APNS_KEY && env.APNS_KEY_ID && env.APNS_TEAM_ID)) return null;
	return {
		requireEncrypted: household(env),
		key: env.APNS_KEY ?? "",
		keyId: env.APNS_KEY_ID ?? "",
		teamId: env.APNS_TEAM_ID ?? "",
		...(relay ? { relay } : {}),
	};
}

function unreadInbox(store: Store): number {
	const inbox = mailboxByRole(store, "inbox");
	if (!inbox) return 0;
	return (
		store.one<{ n: number }>(
			// mailbox_thread keeps the per-thread unread count (migration 13).
			"SELECT COALESCE(SUM(unread), 0) AS n FROM mailbox_thread WHERE mailbox_id = ?",
			inbox,
		)?.n ?? 0
	);
}

/**
 * Mail alerts after BURST_SIZE within this window arrive silently (passive, no sound). Each keeps
 * its own notification and sender; codes and links are never quieted.
 */
const BURST_WINDOW_MS = 60_000;
const BURST_SIZE = 3;
/** Sound files in the app bundle (docs/extensions/apns.md "Payload"). */
export const MAIL_SOUND = "mail.caf";
export const CALENDAR_SOUND = "calendar.caf";
/** Notification groups shared by every alert of their kind (`thread-id`). */
export const CODES_GROUP = "codes";
export const CALENDAR_GROUP = "calendar";
const MAX_WHY = 90;
const MAX_SENDER = 80;
/** RFC 5321's longest path. */
const MAX_ADDRESS = 254;
const MAX_SUBJECT = 160;
const MAX_PREVIEW = 220;

const compact = (text: string | null | undefined, limit: number): string =>
	(text ?? "").replace(/\s+/g, " ").trim().slice(0, limit);

function senderOf(parsedJson: string, fromAddr: string | null): { name: string; email: string } {
	try {
		const parsed = JSON.parse(parsedJson) as {
			from?: { name?: string | null; email?: string | null }[];
		};
		const first = parsed.from?.[0];
		const name = compact(first?.name, MAX_SENDER);
		// The whole address: the app keys the sender's avatar on it.
		const email = compact(first?.email ?? fromAddr, MAX_ADDRESS).toLowerCase();
		// A display name that looks like another email address shows the real address instead.
		if (name && !name.includes("@")) return { name, email };
		return { name: email.slice(0, MAX_SENDER), email };
	} catch {
		const email = compact(fromAddr, MAX_ADDRESS).toLowerCase();
		return { name: email.slice(0, MAX_SENDER), email };
	}
}

/**
 * One line on why the message alerted, when triage knows (docs/extensions/apns.md "Payload"): the
 * sentence that asks the owner for something, else a tracking number, order or total. Never a
 * label such as "Important".
 */
export function whyLine(replyAsk: string | null, factsJson: string | null): string | null {
	const ask = compact(replyAsk, 200);
	if (ask) return ask.length > MAX_WHY ? `${ask.slice(0, MAX_WHY - 1).trimEnd()}…` : ask;
	if (!factsJson) return null;
	try {
		const facts = JSON.parse(factsJson) as KeyFact[];
		if (!Array.isArray(facts)) return null;
		for (const f of facts) {
			if (f.confidence === "probable" || typeof f.value !== "string") continue;
			const v = compact(f.value, 60);
			if (!v) continue;
			if (f.kind === "tracking") return `Tracking ${v}`;
			if (f.kind === "order") return `Order ${v}`;
			if (f.kind === "total") return `Total ${v}`;
		}
	} catch {
		return null;
	}
	return null;
}

function normalizeCode(value: string): string {
	const stripped = value.replace(/\s+/g, "");
	const digits = stripped.replace(/-/g, "");
	return digits.length > 0 && /^\d+$/.test(digits) ? digits : stripped;
}

function spaceCode(code: string): string {
	if (code.length !== 6 && code.length !== 8) return code;
	const mid = code.length / 2;
	return `${code.slice(0, mid)} ${code.slice(mid)}`;
}

function readSureFacts(keyFactsJson: string | null): {
	code: string | null;
	link: string | null;
	linkKind: KeyFact["linkKind"];
} {
	if (!keyFactsJson) return { code: null, link: null, linkKind: undefined };
	try {
		const facts = JSON.parse(keyFactsJson) as KeyFact[];
		if (!Array.isArray(facts)) return { code: null, link: null, linkKind: undefined };
		let code: string | null = null;
		let link: string | null = null;
		let linkKind: KeyFact["linkKind"];
		for (const f of facts) {
			if (f.confidence === "probable") continue;
			if (!code && f.kind === "code" && typeof f.value === "string") {
				const norm = normalizeCode(f.value);
				if (norm) code = norm;
			}
			if (!link && f.kind === "loginLink" && typeof f.value === "string") {
				const cleaned = cleanLink(f.value);
				if (cleaned) {
					link = cleaned;
					linkKind = f.linkKind;
				}
			}
		}
		return { code, link, linkKind };
	} catch {
		return { code: null, link: null, linkKind: undefined };
	}
}

function linkHost(url: string | null): string | null {
	if (!url) return null;
	try {
		return new URL(url).hostname || null;
	} catch {
		return null;
	}
}

function emailBody(subject: string, preview: string): string {
	if (!preview || preview.toLowerCase() === subject.toLowerCase()) return subject;
	return `${subject}\n${preview}`;
}

/** An invitation's event, read from the calendar copy the iMIP job applied. */
type InviteInfo = {
	title: string;
	/** The occurrence the invitation is about; null for an all-day or floating time, or none found. */
	start: number | null;
	end: number | null;
	location: string;
	organizer: string;
	conflicts: { title: string; start: number }[];
	/** Whether every event that could overlap was looked at, so "You're free" can be said. */
	complete: boolean;
};

const icsText = (v: string | undefined): string =>
	(v ?? "")
		.replace(/\\n/gi, " ")
		.replace(/\\([,;\\])/g, "$1")
		.replace(/\s+/g, " ")
		.trim();

/** A place to show: a URL in it is cut to its host, so no meeting password reaches the lock screen. */
export function placeText(location: string): string {
	// Only a link (a video call): no place, so the app offers no Directions to a host name.
	if (/^\s*https?:\/\/\S+\s*$/i.test(location)) return "";
	return (
		location
			// The whole URL, up to the next space: `;` and `,` are valid in one (`;pin=1234`).
			.replace(/\bhttps?:\/\/\S+/gi, (u) => linkHost(u) ?? "")
			.replace(/\s+/g, " ")
			.trim()
	);
}

/** A UTC instant from an iCalendar `...Z` value, else null. */
function utcValue(v: string | undefined): number | null {
	const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec((v ?? "").trim());
	if (!m) return null;
	const [y, mo, d, h, mi, sec] = m.slice(1).map(Number) as [
		number,
		number,
		number,
		number,
		number,
		number,
	];
	return Date.UTC(y, mo - 1, d, h, mi, sec);
}

/** A time with a known zone (UTC or a TZID), so it is one instant everywhere. All-day and floating times aren't. */
function zoned(c: Comp): boolean {
	const dt = prop(c, "DTSTART");
	if (!dt) return false;
	const v = dt.value.trim();
	if ((param(dt, "VALUE") ?? "").toUpperCase() === "DATE" || /^\d{8}$/.test(v)) return false;
	return v.endsWith("Z") || Boolean(param(dt, "TZID"));
}

const DAY_MS = 24 * 3_600_000;
/** Overrides compared by instant: a series from mail may carry thousands. */
const MAX_OVERRIDES = 100;
/** Occurrences looked at for the next one not cancelled. */
const MAX_TRIES = 20;
/** The longest invitation checked for overlaps: longer ones say neither "free" nor busy. */
const MAX_OVERLAP_SPAN = 7 * DAY_MS;
const CONFLICT_ROWS = 50;

/**
 * The instant a `RECURRENCE-ID` names, in its own zone: the request's override with its
 * `RECURRENCE-ID` as a lone `DTSTART`, expanded with the request's time zones. Null if unreadable.
 */
function recurrenceIdMs(cal: Comp, req: Comp): number | null {
	const rid = prop(req, "RECURRENCE-ID");
	if (!rid) return null;
	const one: Comp = {
		name: "VEVENT",
		props: [
			{ name: "UID", params: [], value: prop(req, "UID")?.value ?? "rid" },
			{ ...rid, name: "DTSTART" },
		],
		children: [],
	};
	const wrap: Comp = {
		...cal,
		children: [...cal.children.filter((c) => c.name === "VTIMEZONE"), one],
	};
	try {
		return icalExpand(writeCal(wrap), 0, Number.MAX_SAFE_INTEGER).instances[0]?.start ?? null;
	} catch {
		return null;
	}
}

const isCancelled = (c: Comp) =>
	(prop(c, "STATUS")?.value ?? "").trim().toUpperCase() === "CANCELLED";

/**
 * The invitation in email `emailId`: its event's title, place and the occurrence it is about (the
 * one its `RECURRENCE-ID` names, else the next one not cancelled), read from that occurrence, from
 * the calendar object the iMIP job wrote, and up to 2 events on the owner's calendars that overlap
 * it, private ones as "Busy". No time when the occurrence can't be found, the series has ended, or
 * the event is all-day or floating. Null when the event isn't on a calendar (yet) or isn't an
 * event, so the alert keeps the mail's own text.
 */
export function inviteInfo(store: Store, emailId: string, now = Date.now()): InviteInfo | null {
	const m = store.one<{ uid: string; summary: string; sender: string; ics: string }>(
		"SELECT uid, summary, sender, ics FROM itip_message WHERE direction = 'in' AND email_id = ? ORDER BY created_at DESC LIMIT 1",
		emailId,
	);
	if (!m) return null;
	const o = store.one<{ start_at: number | null; end_at: number | null; data: string }>(
		`SELECT o.start_at, o.end_at, o.data FROM dav_object o JOIN dav_collection c ON c.id = o.collection_id
		 WHERE c.kind = 'calendar' AND o.uid = ? ORDER BY c.feed_id IS NOT NULL, o.id LIMIT 1`,
		m.uid,
	);
	if (!o) return null;
	let stored: Comp[];
	let storedCal: Comp;
	try {
		storedCal = parseCal(o.data);
		stored = storedCal.children.filter((c) => c.name === "VEVENT");
	} catch {
		return null;
	}
	const master = stored.find((c) => !prop(c, "RECURRENCE-ID")) ?? stored[0];
	if (!master) return null;
	let rid: number | null = null;
	let ridRaw: string | null = null;
	try {
		const cal = m.ics ? parseCal(m.ics) : null;
		const req = cal?.children.find((c) => c.name === "VEVENT");
		if (cal && req && prop(req, "RECURRENCE-ID")) {
			ridRaw = prop(req, "RECURRENCE-ID")?.value.trim() ?? null;
			rid = recurrenceIdMs(cal, req);
		}
	} catch {
		// The whole series, then.
	}
	// The stored text of the occurrence: an override's own, else the series'. The same instant may be written
	// another way (UTC in the request, the organizer's zone in the store), so the time decides when the text differs.
	const overrides = stored.filter((c) => prop(c, "RECURRENCE-ID")).slice(0, MAX_OVERRIDES);
	const own =
		(ridRaw && stored.find((c) => prop(c, "RECURRENCE-ID")?.value.trim() === ridRaw)) ||
		(rid !== null && overrides.find((c) => recurrenceIdMs(storedCal, c) === rid)) ||
		master;

	let occ: Comp = own;
	let start: number | null = null;
	let end: number | null = null;
	if (zoned(own) && o.start_at !== null && !(ridRaw && rid === null)) {
		try {
			// Times only (no VEVENT copies), so a long series from mail costs little; then the one
			// occurrence picked is expanded alone.
			const from = rid !== null ? rid - 400 * DAY_MS : now;
			const to = rid !== null ? rid + 400 * DAY_MS : now + 400 * DAY_MS;
			const x = icalExpand(o.data, from, to);
			const one = (at: number) => {
				const y = icalExpand(o.data, at, at + 1000, true);
				return y.ics
					? parseCal(y.ics).children.find(
							(c) => c.name === "VEVENT" && utcValue(prop(c, "DTSTART")?.value) === at,
						)
					: undefined;
			};
			const candidates =
				rid !== null
					? x.instances
							.filter((i) => i.rid === rid || (i.rid === null && i.start === rid))
							.slice(0, 1)
					: x.instances.filter((i) => i.end > now).slice(0, MAX_TRIES);
			for (const hit of candidates) {
				const c = one(hit.start);
				if (c && isCancelled(c)) continue;
				start = hit.start;
				end = Math.max(hit.end, hit.start);
				if (c) occ = c;
				break;
			}
		} catch {
			// No time shown.
		}
	}
	const title =
		compact(icsText(prop(occ, "SUMMARY")?.value), 120) || compact(m.summary, 120) || "Event";
	const location = compact(placeText(icsText(prop(occ, "LOCATION")?.value)), 120);
	const org = prop(occ, "ORGANIZER") ?? prop(master, "ORGANIZER");
	const organizer = compact(org ? (param(org, "CN") ?? address(org.value) ?? "") : "", MAX_SENDER);

	const busy =
		start !== null && end !== null
			? overlaps(store, m.uid, occ, start, end, ownAddresses(store))
			: null;
	return {
		title,
		start,
		end,
		location,
		organizer,
		conflicts: busy?.conflicts ?? [],
		complete: busy?.complete ?? false,
	};
}

/** Hours a floating time's index can be off from the instant it means somewhere. */
const FLOATING_SLACK = 14 * 3_600_000;

/**
 * Events on the owner's calendars that take the time [start, end) of the invitation `invite`, each
 * occurrence of a series expanded. Not counted: cancelled, transparent, declined or zero-length
 * ones, and copies of the invitation itself. `complete` is false when a time couldn't be compared
 * (a floating or unresolved one nearby, too many rows, a failed expansion).
 */
function overlaps(
	store: Store,
	uid: string,
	invite: Comp,
	start: number,
	end: number,
	mine: Set<string>,
): { conflicts: { title: string; start: number }[]; complete: boolean } {
	if (end - start > MAX_OVERLAP_SPAN) return { conflicts: [], complete: false };
	// Events that end, nearest first, and open-ended series apart, so old series (birthdays) can't
	// crowd out today's appointments.
	const query = (open: boolean) =>
		store.all<{ data: string; start_at: number }>(
			`SELECT o.data, o.start_at FROM dav_object o JOIN dav_collection c ON c.id = o.collection_id
			 WHERE c.kind = 'calendar' AND o.component = 'VEVENT' AND o.uid <> ? AND o.start_at IS NOT NULL
			   AND o.start_at < ? AND ${open ? "o.end_at IS NULL" : "o.end_at > ?"}
			 ORDER BY o.start_at DESC LIMIT ?`,
			...(open
				? [uid, end + FLOATING_SLACK, CONFLICT_ROWS]
				: [uid, end + FLOATING_SLACK, start - FLOATING_SLACK, CONFLICT_ROWS]),
		);
	const bounded = query(false);
	const open = query(true);
	const rows = [...bounded, ...open];
	let complete = bounded.length < CONFLICT_ROWS && open.length < CONFLICT_ROWS;
	// Bounds from an older indexer may be wrong until the rebuild runs.
	if (
		store.one(
			`SELECT 1 AS x FROM dav_object o JOIN dav_collection c ON c.id = o.collection_id
			 WHERE c.kind = 'calendar' AND o.bounds_v < ? LIMIT 1`,
			BOUNDS_VERSION,
		)
	)
		complete = false;

	// An event whose time couldn't be read (an unknown time zone) might be in the way.
	if (
		store.one(
			`SELECT 1 FROM dav_object o JOIN dav_collection c ON c.id = o.collection_id
			 WHERE c.kind = 'calendar' AND o.component = 'VEVENT' AND o.start_at IS NULL
			   AND o.data NOT LIKE '%VALUE=DATE:%' LIMIT 1`,
		)
	)
		complete = false;
	let me: ReturnType<typeof occurrences>[number] | undefined;
	try {
		me = occurrences(writeCal({ name: "VCALENDAR", props: [], children: [invite] })).find(
			(x) => x.start === start,
		);
	} catch {
		me = undefined;
	}
	const found: { title: string; start: number }[] = [];
	for (const r of rows) {
		try {
			const floating = parseCal(r.data).children.some((c) => {
				if (c.name !== "VEVENT") return false;
				const dt = prop(c, "DTSTART");
				const allDay =
					(param(dt, "VALUE") ?? "").toUpperCase() === "DATE" ||
					/^\d{8}$/.test(dt?.value.trim() ?? "");
				return !allDay && !zoned(c);
			});
			if (floating) {
				// Floating: its index is its wall time read as UTC, so it can't be compared here.
				complete = false;
				continue;
			}
			// Expanded, a series gives one VEVENT per occurrence in the window, its DTSTART in UTC.
			const x = icalExpand(r.data, start, end, true);
			if (!x.complete) complete = false;
			if (!x.ics) continue;
			const spans = new Map(x.instances.map((i) => [i.start, i]));
			const copies = occurrences(x.ics);
			for (const c of parseCal(x.ics).children) {
				if (c.name !== "VEVENT") continue;
				const at = utcValue(prop(c, "DTSTART")?.value);
				const inst = at === null ? undefined : spans.get(at);
				if (at === null || !inst || inst.end <= inst.start) continue;
				if (!(inst.start < end && inst.end > start)) continue;
				if (isCancelled(c)) continue;
				if ((prop(c, "TRANSP")?.value ?? "").trim().toUpperCase() === "TRANSPARENT") continue;
				const declined = c.props.some(
					(p) =>
						p.name === "ATTENDEE" &&
						mine.has(address(p.value) ?? "") &&
						(param(p, "PARTSTAT") ?? "").toUpperCase() === "DECLINED",
				);
				if (declined) continue;
				// A copy of the invitation itself (another calendar's import, a sync rule's copy).
				const cuid = prop(c, "UID")?.value;
				if (
					me &&
					copies.some(
						(x) => x.start === at && x.uid === cuid && sameMeeting(me as NonNullable<typeof me>, x),
					)
				)
					continue;
				const name = compact(icsText(prop(c, "SUMMARY")?.value), 60) || "Event";
				const cls = (prop(c, "CLASS")?.value ?? "").trim().toUpperCase();
				found.push({
					title: cls === "PRIVATE" || cls === "CONFIDENTIAL" ? "Busy" : name,
					start: at,
				});
			}
		} catch {
			complete = false;
		}
	}
	const conflicts = found
		.sort((a, b) => a.start - b.start)
		.filter((c, i, all) => all.findIndex((x) => x.title === c.title && x.start === c.start) === i)
		.slice(0, 2);
	return { conflicts, complete };
}

/** The most a push may carry (APNs: 4 KB), less room for `deviceId`. */
const PAYLOAD_LIMIT = 3_900;
const utf8 = new TextEncoder();

/**
 * The payload cut to fit APNs: optional details go first (guests, conflicts), then the alert's
 * lines are shortened. The ids and the alert itself always stay, so the push is still delivered.
 */
export function fitPayload(
	payload: Record<string, unknown>,
	limit = PAYLOAD_LIMIT,
): Record<string, unknown> {
	const size = (p: Record<string, unknown>) => utf8.encode(JSON.stringify(p)).length;
	if (size(payload) <= limit) return payload;
	const p: Record<string, unknown> = { ...payload };
	const aps = { ...(p.aps as Record<string, unknown>) };
	const alert = { ...((aps.alert as Record<string, string>) ?? {}) };
	aps.alert = alert;
	p.aps = aps;
	const steps: (() => void)[] = [
		() => delete p.guests,
		() => delete p.conflicts,
		() => delete p.location,
		() => {
			if (alert.body) alert.body = alert.body.slice(0, 120);
		},
		() => {
			if (alert.body) alert.body = alert.body.slice(0, 40);
			if (alert.subtitle) alert.subtitle = alert.subtitle.slice(0, 60);
			if (alert.title) alert.title = alert.title.slice(0, 60);
			if (typeof p.title === "string") p.title = p.title.slice(0, 60);
			if (typeof p.fromName === "string") p.fromName = p.fromName.slice(0, 40);
		},
		// Last, ids too long to carry (a 4 KB UID): the app can't place the alert, so it says only
		// that something came, with no buttons. `mutable-content` stays, so the app's extension
		// still decides whether to show it.
		() => {
			for (const k of Object.keys(p))
				if (k !== "aps" && k !== "accountId" && k !== "kind") delete p[k];
			delete aps.category;
			aps.alert = { title: "courier", body: "Something new. Open courier to see it." };
		},
	];
	for (const step of steps) {
		step();
		if (size(p) <= limit) break;
	}
	return p;
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * The APNs payload (docs/extensions/apns.md "Payload"). The server writes the text, so an alert
 * reads the same on the iPhone, the Watch and a Mac with courier closed; the app's extension adds
 * the avatar and the local time. It carries any sure login code or link for one-tap Copy Code and
 * Open Link even when an OAuth access token has expired.
 */
export function alertPayload(
	store: Store,
	emailId: string,
	kind: AlertKind,
	recent = 0,
): { payload: Record<string, unknown>; threadId: string; collapseId: string } | null {
	const row = store.one<{
		thread_id: string;
		subject: string | null;
		from_addr: string | null;
		preview: string;
		parsed: string;
		facts: string | null;
		reply_ask: string | null;
	}>(
		`SELECT e.thread_id, e.subject, e.from_addr, e.preview, e.parsed, t.facts, t.reply_ask
		 FROM email e LEFT JOIN triage t ON t.email_id = e.id
		 WHERE e.id = ?`,
		emailId,
	);
	if (!row) return null;
	const signIn = kind === "code" || kind === "link";
	const from = senderOf(row.parsed, row.from_addr);
	// Only authenticated sender overrides qualify. Keep normal mail actions and grouping.
	const timeSensitive =
		signIn ||
		(kind === "override" && settingList(store, "alerts.timeSensitiveSenders").includes(from.email));
	const quiet = kind === "other" || (recent >= BURST_SIZE && !timeSensitive && kind !== "invite");
	const sender = from.name;
	const rawSubject = compact(row.subject, MAX_SUBJECT);
	const subject = rawSubject || "(no subject)";
	const preview = compact(row.preview, MAX_PREVIEW);
	const { code, link, linkKind } = readSureFacts(row.facts);
	const invite = kind === "invite" ? inviteInfo(store, emailId) : null;

	const alert: { title: string; subtitle?: string; body: string } = (() => {
		if (kind === "code") {
			if (code)
				return {
					title: spaceCode(code),
					subtitle: sender ? `${sender} · sign-in code` : "Sign-in code",
					body: subject,
				};
			return {
				title: sender || "Sign-in code",
				subtitle: "Sign-in code",
				body: emailBody(subject, preview),
			};
		}
		if (kind === "link") {
			const service = sender || linkHost(link) || "your account";
			const title =
				linkKind === "reset"
					? `Reset your ${service} password`
					: linkKind === "verify"
						? `Verify your ${service} email`
						: `Sign in to ${service}`;
			const host = linkHost(link);
			return { title, ...(host ? { subtitle: host } : {}), body: subject };
		}
		if (kind === "invite") {
			const who = invite?.organizer || sender;
			const lines: string[] = [];
			if (invite) {
				const c = invite.conflicts[0];
				if (c) lines.push(`Overlaps ${c.title}`);
				// Only when every event that could be in the way was looked at.
				else if (invite.complete) lines.push("You're free");
				if (invite.location) lines.push(invite.location);
			}
			if (!lines.length) lines.push(preview || subject);
			return {
				title: who ? `${who} invited you` : "Invitation",
				subtitle: invite?.title ?? subject,
				body: lines.join("\n"),
			};
		}
		const shown = preview && preview.toLowerCase() !== subject.toLowerCase() ? preview : "";
		const ask = whyLine(row.reply_ask, row.facts);
		// The preview already reads as the ask: say it once.
		const said = (t: string) =>
			t.toLowerCase().includes((ask ?? "").replace(/…$/, "").toLowerCase());
		const why = ask && !said(shown) && !said(subject) ? ask : null;
		const text = [why, shown].filter(Boolean).join("\n");
		if (text) return { title: sender || "New mail", subtitle: subject, body: text };
		return { title: sender || "New mail", body: subject };
	})();

	const hasDetails = Boolean(sender || rawSubject || preview || code || link);
	const group = signIn ? CODES_GROUP : kind === "invite" ? CALENDAR_GROUP : row.thread_id;

	return {
		threadId: row.thread_id,
		collapseId: emailId,
		payload: {
			aps: {
				alert,
				...(quiet ? {} : { sound: kind === "invite" ? CALENDAR_SOUND : MAIL_SOUND }),
				badge: unreadInbox(store),
				"thread-id": group,
				"mutable-content": 1,
				// The app registers actions per category: copy the code, open the link.
				category:
					kind === "code"
						? "SIGN_IN_CODE"
						: kind === "link"
							? "SIGN_IN_LINK"
							: kind === "invite"
								? "INVITATION"
								: "MAIL",
				"interruption-level": timeSensitive ? "time-sensitive" : quiet ? "passive" : "active",
			},
			accountId: store.accountId,
			emailId,
			threadId: row.thread_id,
			kind,
			...(from.email ? { from: from.email } : {}),
			// A real display name only: an address isn't one, and the app's monogram would read it as initials.
			...(sender && sender !== from.email.slice(0, MAX_SENDER) ? { fromName: sender } : {}),
			...(code ? { code } : {}),
			...(link ? { link } : {}),
			...(invite && invite.start !== null && invite.end !== null
				? {
						start: iso(invite.start),
						end: iso(invite.end),
						conflicts: invite.conflicts.map((c) => ({ title: c.title, start: iso(c.start) })),
					}
				: {}),
			...(hasDetails ? { enriched: "1" } : {}),
		},
	};
}

export type SharedAlert = { payload: Record<string, unknown>; collapseId: string; kind: AlertKind };
export type AlertResult = { sent: number; removed: number; failed: number };

export async function runAlert(
	store: Store,
	cfg: ApnsConfig | null,
	payload: { emailId: string; kind: AlertKind },
	fetcher?: typeof fetch,
	notifyMembers?: (message: SharedAlert) => Promise<AlertResult>,
): Promise<AlertResult> {
	const out = { sent: 0, removed: 0, failed: 0 };
	if (!cfg) return out;
	// Moved to Junk (or marked junk) since the alert was queued: no alert.
	if (isJunk(store, payload.emailId)) return out;
	// Alerts delivered to a device in the window (kind other aside): skipped ones don't count.
	const now = Date.now();
	const recent = recentSends(store, now);
	const built = alertPayload(store, payload.emailId, payload.kind, recent);
	if (!built) return out;
	let result: AlertResult;
	if (store.policy.shared) {
		if (!notifyMembers) return out;
		result = await notifyMembers({
			payload: built.payload,
			collapseId: built.collapseId,
			kind: payload.kind,
		});
	} else {
		normalizeDeviceTokens(store);
		const devices = store
			.all<{ id: string; data: string }>("SELECT id, data FROM x_object WHERE type = 'PushDevice'")
			.map((r) => ({ id: r.id, ...(JSON.parse(r.data) as ApnsTarget & { alertLevel?: string }) }))
			.filter((d) => levelAllows(d.alertLevel, payload.kind));
		result = await fanOut(store, cfg, devices, built.payload, built.collapseId, fetcher);
	}
	// Only mail that made a sound counts: quiet ones don't keep the burst going.
	const loud =
		(built.payload.aps as { "interruption-level"?: string })["interruption-level"] === "active";
	if (result.sent > 0 && loud && !["code", "link", "invite", "other"].includes(payload.kind))
		recordAlertSent(store, Date.now());
	return result;
}

/**
 * When the account's last loud mail alerts went out, held in memory: losing it on eviction just
 * lets the next alert ring, and the backup journal isn't touched on every alert.
 */
const sentAt = new Map<string, number[]>();
export function recordAlertSent(store: Store, at: number): void {
	sentAt.set(store.accountId, [...(sentAt.get(store.accountId) ?? []), at].slice(-BURST_SIZE * 2));
}
function recentSends(store: Store, now: number): number {
	return (sentAt.get(store.accountId) ?? []).filter((t) => t > now - BURST_WINDOW_MS).length;
}

/**
 * Sends one payload to each device, with its `deviceId` added. A device APNs calls gone is
 * destroyed; any other failure is logged and never retried.
 */
export async function fanOut(
	store: Store,
	cfg: ApnsConfig,
	devices: (ApnsTarget & { id: string })[],
	payload: Record<string, unknown>,
	collapseId: string,
	fetcher?: typeof fetch,
	deviceType: "PushDevice" | "SharedPushDevice" = "PushDevice",
): Promise<{ sent: number; removed: number; failed: number }> {
	const out = { sent: 0, removed: 0, failed: 0 };
	const fitted = fitPayload(payload);
	const compact = fitPayload(payload, 2580);
	// In parallel, each request with its own timeout (sendApns), so one slow device can't hold up
	// the others or the job.
	const results = await Promise.allSettled(
		devices.map((d) =>
			deliver(
				cfg,
				d,
				{ ...(d.publicKey ? compact : fitted), deviceId: d.id },
				{
					collapseId,
					...(fetcher ? { fetcher } : {}),
				},
			),
		),
	);
	results.forEach((r, i) => {
		const d = devices[i] as (typeof devices)[number];
		const res =
			r.status === "fulfilled"
				? r.value
				: { ok: false as const, status: 0, reason: String(r.reason), gone: false };
		if (res.ok) out.sent++;
		else if (res.gone) {
			store.tx(() => deleteObject(store, deviceType, d.id));
			out.removed++;
		} else {
			out.failed++;
			console.error("apns failed", d.id, res.status, res.reason);
		}
	});
	return out;
}
