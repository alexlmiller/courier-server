// SPDX-License-Identifier: AGPL-3.0-only
// Server-side scheduling: RFC 6638 implicit scheduling for writes over CalDAV, and iTIP
// (RFC 5546) messages carried as iMIP mail (RFC 6047) in both directions. The server owns this so
// every client and agent gets the same behavior. Pure functions over calendar text;
// the DAV handler stores the results and the AccountDO delivers them.

import { icalBounds, icalExpand } from "../mailcore";
import {
	address,
	type Comp,
	clone,
	MAX_RESOURCE_BYTES,
	type Prop,
	param,
	parseCal,
	prop,
	setParam,
	setProp,
	utcStamp,
	writeCal,
	writeProp,
} from "./ical";

export type Method = "REQUEST" | "CANCEL" | "REPLY";

export interface ItipMessage {
	method: Method;
	/** Our calendar address the message is sent from. */
	from: string;
	recipients: string[];
	uid: string;
	summary: string;
	/** For a REPLY: our new participation status. */
	partstat: string | null;
	ics: string;
}

export interface PutOutcome {
	/** The text to store. Differs from the input when the server raised SEQUENCE. */
	data: string;
	messages: ItipMessage[];
}

const SCHEDULED = new Set(["VEVENT", "VTODO"]);
/** Changes to these properties make an organizer's update significant (RFC 5546 section 2.1.4). */
const SIGNIFICANT = [
	"DTSTART",
	"DTEND",
	"DURATION",
	"DUE",
	"RRULE",
	"RDATE",
	"EXDATE",
	"SUMMARY",
	"LOCATION",
	"DESCRIPTION",
	"STATUS",
];
/** Properties a REPLY keeps (RFC 5546 section 3.2.3). */
const REPLY_KEEP = new Set([
	"UID",
	"SEQUENCE",
	"RECURRENCE-ID",
	"ORGANIZER",
	"DTSTART",
	"DTEND",
	"DURATION",
	"DUE",
	"SUMMARY",
]);
const SCHEDULE_PARAMS = ["SCHEDULE-STATUS", "SCHEDULE-FORCE-SEND", "SCHEDULE-AGENT"];

function items(cal: Comp): Comp[] {
	return cal.children.filter((c) => SCHEDULED.has(c.name));
}

/** Most attendees the server schedules for in one event (CALDAV:max-attendees-per-instance). */
export const MAX_ATTENDEES = 100;
/** Recipients per outgoing iTIP mail, within Email Service's per-message limit. */
export const ITIP_BATCH = 50;

export class TooManyAttendees extends Error {}

const PARTSTATS: Record<string, Set<string>> = {
	VEVENT: new Set(["NEEDS-ACTION", "ACCEPTED", "DECLINED", "TENTATIVE", "DELEGATED"]),
	VTODO: new Set([
		"NEEDS-ACTION",
		"ACCEPTED",
		"DECLINED",
		"TENTATIVE",
		"DELEGATED",
		"COMPLETED",
		"IN-PROCESS",
	]),
};
const UTC_STAMP = /^\d{8}T\d{6}Z$/;
const INTEGER = /^\d{1,9}$/;

/**
 * A RECURRENCE-ID or EXDATE value as a comparable key: UTC for a date-time with TZID, resolved
 * against `cal`'s VTIMEZONEs, so the same instant written in two zones matches. Dates, UTC and
 * floating values compare as written.
 */
function instantKey(cal: Comp, p: Prop): string {
	const v = p.value.trim().toUpperCase();
	if (!v.includes("T") || v.endsWith("Z") || !param(p, "TZID")) return v;
	const at = instant(cal, p);
	return at === null ? v : utcStamp(at);
}

function ridKey(cal: Comp, c: Comp): string {
	const rid = prop(c, "RECURRENCE-ID");
	return rid ? instantKey(cal, rid) : "";
}

/** As instantKey, trying each calendar's VTIMEZONEs in turn: the stored event's, then the message's. */
function keyIn(cals: Comp[], p: Prop): string {
	const v = p.value.trim().toUpperCase();
	if (!v.includes("T") || v.endsWith("Z") || !param(p, "TZID")) return v;
	const at = instantIn(cals, p);
	return at === null ? v : utcStamp(at);
}

function ridKeyIn(cals: Comp[], c: Comp): string {
	const rid = prop(c, "RECURRENCE-ID");
	return rid ? keyIn(cals, rid) : "";
}

/**
 * As instant, in the first calendar that defines the property's TZID. mailcore reads a zone it
 * can't find as UTC, so trying each calendar in turn would stop at the first, defined or not.
 */
function instantIn(cals: Comp[], p: Prop): number | null {
	const tzid = param(p, "TZID");
	const cal = (tzid !== undefined && cals.find((c) => zoneOf(c, tzid))) || cals[0];
	return cal ? instant(cal, p) : null;
}

/** The VTIMEZONE in `cal` that defines `tzid`, if any. */
function zoneOf(cal: Comp, tzid: string): Comp | undefined {
	return cal.children.find((c) => c.name === "VTIMEZONE" && prop(c, "TZID")?.value === tzid);
}

/** Keeps the first VTIMEZONE of each TZID. */
function dedupeZones(cal: Comp): void {
	const seen = new Set<string | undefined>();
	cal.children = cal.children.filter((c) => {
		if (c.name !== "VTIMEZONE") return true;
		const id = prop(c, "TZID")?.value;
		if (seen.has(id)) return false;
		seen.add(id);
		return true;
	});
}

/** Scheduled components by RECURRENCE-ID key, built once per message. */
function groupByKey(cal: Comp): Map<string, Comp[]> {
	const out = new Map<string, Comp[]>();
	for (const c of items(cal)) {
		const k = ridKey(cal, c);
		const list = out.get(k);
		if (list) list.push(c);
		else out.set(k, [c]);
	}
	return out;
}

/**
 * Adds one occurrence, by its key, to the master's EXDATEs unless it is already there: UTC when
 * the key is an instant, a DATE for a date, else as written in `raw`.
 */
function addExdate(cal: Comp, master: Comp, k: string, raw?: Prop): void {
	const have = master.props
		.filter((p) => p.name === "EXDATE")
		.some((p) => p.value.split(",").some((v) => instantKey(cal, { ...p, value: v.trim() }) === k));
	if (have) return;
	const params: [string, string][] = k.endsWith("Z")
		? []
		: !k.includes("T")
			? [["VALUE", "DATE"]]
			: (raw?.params.filter(([n]) => n !== "RANGE") ?? []);
	master.props.push({ name: "EXDATE", params, value: k.endsWith("Z") || !raw ? k : raw.value });
}

/**
 * A master arriving for the first time: occurrence CANCELs remembered before it, and no older
 * than it, become EXDATEs, unless the message overrides that occurrence.
 */
function excludeRemembered(cal: Comp, master: Comp, history: History): void {
	const rev = revision(master);
	const overridden = new Set(items(cal).map((c) => ridKey(cal, c)));
	for (const [k, c] of history.cancels)
		if (k && !older(c, rev) && !overridden.has(k)) addExdate(cal, master, k);
}

/** Most components one incoming iTIP message may carry. */
export const MAX_ITIP_COMPONENTS = 200;
/** Most VTIMEZONEs one incoming iTIP message may carry. */
export const MAX_ITIP_TIMEZONES = 50;

function byKey(cal: Comp): Map<string, Comp> {
	return new Map(items(cal).map((c) => [ridKey(cal, c), c]));
}

function seqOf(c: Comp | undefined): number {
	const v = prop(c ?? { name: "", props: [], children: [] }, "SEQUENCE")?.value.trim() ?? "0";
	return INTEGER.test(v) ? Number(v) : 0;
}

function signature(c: Comp): string {
	return c.props
		.filter((p) => SIGNIFICANT.includes(p.name))
		.map(writeProp)
		.sort()
		.join("\n");
}

/**
 * The organizer of an incoming iTIP message: every component must name the same one, or a
 * second component could carry another organizer past the sender check.
 */
function soleOrganizer(cal: Comp): { addr: string; prop: Prop } | null {
	let out: { addr: string; prop: Prop } | null = null;
	for (const c of items(cal)) {
		const p = prop(c, "ORGANIZER");
		const addr = address(p?.value);
		if (!p || !addr || (out && out.addr !== addr)) return null;
		out ??= { addr, prop: p };
	}
	return out;
}

function organizerOf(cal: Comp): { addr: string; prop: Prop } | null {
	for (const c of items(cal)) {
		const p = prop(c, "ORGANIZER");
		const addr = address(p?.value);
		if (p && addr) return { addr, prop: p };
	}
	return null;
}

/** Attendees the server schedules for: not SCHEDULE-AGENT=CLIENT or NONE (RFC 6638 section 7.1). */
function attendeeProps(c: Comp): { addr: string; prop: Prop }[] {
	const out: { addr: string; prop: Prop }[] = [];
	for (const p of c.props) {
		if (p.name !== "ATTENDEE") continue;
		const addr = address(p.value);
		const agent = (param(p, "SCHEDULE-AGENT") ?? "SERVER").toUpperCase();
		if (addr && agent === "SERVER") out.push({ addr, prop: p });
	}
	return out;
}

/** Every ATTENDEE address, whatever its SCHEDULE-AGENT. */
function listed(cal: Comp): Set<string> {
	const out = new Set<string>();
	for (const c of items(cal))
		for (const p of c.props) {
			const addr = p.name === "ATTENDEE" ? address(p.value) : null;
			if (addr) out.add(addr);
		}
	return out;
}

function others(cal: Comp, mine: Set<string>): Set<string> {
	const out = new Set<string>();
	for (const c of items(cal))
		for (const a of attendeeProps(c)) if (!mine.has(a.addr)) out.add(a.addr);
	return out;
}

function forced(cal: Comp): Set<string> {
	const out = new Set<string>();
	for (const c of items(cal))
		for (const a of attendeeProps(c))
			if ((param(a.prop, "SCHEDULE-FORCE-SEND") ?? "").toUpperCase() === "REQUEST") out.add(a.addr);
	return out;
}

/**
 * True when a component we attend asks for a REPLY whatever changed: SCHEDULE-FORCE-SEND=REPLY on
 * its ORGANIZER (RFC 6638 section 7.2), or on our own ATTENDEE as some clients write it.
 */
function forcedReply(cal: Comp, mine: Set<string>): boolean {
	return items(cal).some((c) => {
		const me = myAttendee(c, mine);
		const org = prop(c, "ORGANIZER");
		return (
			!!me &&
			[org, me].some((p) => (param(p, "SCHEDULE-FORCE-SEND") ?? "").toUpperCase() === "REPLY")
		);
	});
}

/** True when the text asks for a message now with SCHEDULE-FORCE-SEND, so it can't be held. */
export function forcesSend(text: string, mine: Set<string>): boolean {
	try {
		const cal = parseCal(text);
		return forced(cal).size > 0 || forcedReply(cal, mine);
	} catch {
		return false;
	}
}

/** Removes SCHEDULE-FORCE-SEND from every ATTENDEE and ORGANIZER. True when any had it. */
function stripForceSend(cal: Comp): boolean {
	let hit = false;
	for (const c of items(cal))
		for (const p of c.props)
			if ((p.name === "ATTENDEE" || p.name === "ORGANIZER") && param(p, "SCHEDULE-FORCE-SEND")) {
				setParam(p, "SCHEDULE-FORCE-SEND", null);
				hit = true;
			}
	return hit;
}

function myAttendee(c: Comp, mine: Set<string>): Prop | undefined {
	return c.props.find((p) => p.name === "ATTENDEE" && mine.has(address(p.value) ?? ""));
}

function partstat(p: Prop | undefined): string {
	return (param(p, "PARTSTAT") ?? "NEEDS-ACTION").toUpperCase();
}

/**
 * A rule with more BY values than any invitation needs: a BY list over 31 values, or more than
 * 24 times of day (BYHOUR x BYMINUTE x BYSECOND). mailcore refuses rules whose expansion is too
 * large (mailcore/src/cal.rs `check_rules`); this keeps them out of the calendar altogether.
 */
function crowdedRule(rule: string): boolean {
	let times = 1;
	for (const part of rule.split(";")) {
		const eq = part.indexOf("=");
		const name = part.slice(0, eq).trim().toUpperCase();
		if (eq < 0 || !name.startsWith("BY")) continue;
		const n = part.slice(eq + 1).split(",").length;
		if (n > 31) return true;
		if (name === "BYHOUR" || name === "BYMINUTE" || name === "BYSECOND") times *= n;
	}
	return times > 24;
}

function summaryOf(cal: Comp): string {
	const list = items(cal);
	const master = list.find((c) => !prop(c, "RECURRENCE-ID")) ?? list[0];
	return master
		? (prop(master, "SUMMARY")?.value ?? "")
				// One pass, so an escaped backslash before "n" stays a backslash (RFC 5545 3.3.11).
				.replace(/\\([,;\\nN])/g, (_m, c: string) => (c === "n" || c === "N" ? " " : c))
				// It becomes the mail subject: no raw line breaks or NULs.
				.replace(/[\r\n\0]/g, " ")
		: "";
}

function uidOf(cal: Comp): string {
	for (const c of items(cal)) {
		const u = prop(c, "UID")?.value.trim();
		if (u) return u;
	}
	return "";
}

function cleanScheduleParams(c: Comp): void {
	for (const p of c.props)
		if (p.name === "ATTENDEE" || p.name === "ORGANIZER")
			for (const name of SCHEDULE_PARAMS) setParam(p, name, null);
}

/** True for a LINK to a mail message (RFC 9253 with a `mid:` URI, RFC 2392). */
function isMailLink(p: Prop): boolean {
	return p.name === "LINK" && /^mid:/i.test(p.value.trim());
}

/** The Message-IDs an event links to, without angle brackets. */
export function mailLinks(text: string): string[] {
	const out = new Set<string>();
	for (const c of items(parseCal(text)))
		for (const p of c.props)
			if (isMailLink(p)) {
				try {
					out.add(decodeURIComponent(p.value.trim().slice(4)));
				} catch {
					// Not a readable mid: URI.
				}
			}
	return [...out];
}

/**
 * Replaces every mail LINK of an event with links to `messageIds`, on each scheduled component.
 * An incoming message's own mail links are a stranger's pointers into our mail: they go.
 */
export function withMailLinks(text: string, messageIds: string[]): string {
	const cal = parseCal(text);
	// Nothing to add or remove: the text stays byte for byte.
	if (!messageIds.length && !items(cal).some((c) => c.props.some(isMailLink))) return text;
	for (const c of items(cal)) {
		c.props = c.props.filter((p) => !isMailLink(p));
		for (const id of messageIds)
			c.props.push({
				name: "LINK",
				params: [
					["LINKREL", "related"],
					["VALUE", "URI"],
				],
				value: `mid:${encodeURIComponent(id).replace(/%40/g, "@")}`,
			});
	}
	return writeCal(cal);
}

function withMethod(cal: Comp, method: Method): Comp {
	const out = clone(cal);
	// Links to our own mail never leave (docs/extensions/calendar.md).
	for (const c of items(out)) c.props = c.props.filter((p) => !isMailLink(p));
	out.props = out.props.filter((p) => p.name !== "METHOD" && !isMailLink(p));
	const after = out.props.findIndex((p) => p.name === "PRODID");
	out.props.splice(after < 0 ? out.props.length : after + 1, 0, {
		name: "METHOD",
		params: [],
		value: method,
	});
	return out;
}

export function buildRequest(cal: Comp, now: number): string {
	const out = withMethod(cal, "REQUEST");
	for (const c of items(out)) {
		c.children = c.children.filter((ch) => ch.name !== "VALARM");
		cleanScheduleParams(c);
		setProp(c, "DTSTAMP", utcStamp(now));
	}
	return writeCal(out);
}

/**
 * CANCEL (RFC 5546 section 3.2.5). With `only`, the message names just those attendees, for
 * attendees removed from an event that goes on. Without it, the whole event is canceled.
 */
export function buildCancel(cal: Comp, now: number, only: Set<string> | null): string {
	const out = withMethod(cal, "CANCEL");
	for (const c of items(out)) {
		c.children = [];
		cleanScheduleParams(c);
		if (only)
			c.props = c.props.filter((p) => p.name !== "ATTENDEE" || only.has(address(p.value) ?? ""));
		else setProp(c, "SEQUENCE", String(seqOf(c) + 1));
		setProp(c, "STATUS", "CANCELLED");
		setProp(c, "DTSTAMP", utcStamp(now));
	}
	return writeCal(out);
}

/** REPLY (RFC 5546 section 3.2.3) carrying only our ATTENDEE, optionally with a new PARTSTAT. */
export function buildReply(
	cal: Comp,
	mine: Set<string>,
	now: number,
	override: string | null = null,
): string | null {
	const out = withMethod(cal, "REPLY");
	const keep: Comp[] = [];
	for (const c of items(out)) {
		const me = myAttendee(c, mine);
		if (!me) continue;
		const reply: Comp = { name: c.name, props: [], children: [] };
		for (const p of c.props) if (REPLY_KEEP.has(p.name)) reply.props.push(p);
		const att = clone(me);
		for (const name of SCHEDULE_PARAMS) setParam(att, name, null);
		setParam(att, "RSVP", null);
		if (override) setParam(att, "PARTSTAT", override);
		reply.props.push(att);
		setProp(reply, "DTSTAMP", utcStamp(now));
		keep.push(reply);
	}
	if (!keep.length) return null;
	out.children = [...out.children.filter((c) => c.name === "VTIMEZONE"), ...keep];
	return writeCal(out);
}

/**
 * Implicit scheduling for a PUT (RFC 6638 section 3.2). As organizer: REQUEST on create or
 * significant change (to everyone) or to added attendees, CANCEL to removed attendees, and
 * SEQUENCE raised when the client didn't. As attendee: REPLY when our PARTSTAT changed.
 */
export function schedulePut(
	oldText: string | null,
	newText: string,
	mine: Set<string>,
	now: number,
): PutOutcome {
	const cal = parseCal(newText);
	// SCHEDULE-FORCE-SEND asks for one message now; stored, it would ask again on every later
	// write (RFC 6638 section 7.2). The text kept is then the server's, so the PUT gets no ETag.
	const force = forced(cal);
	// Captured before stripping: an attendee's SCHEDULE-FORCE-SEND=REPLY on the ORGANIZER asks
	// for a REPLY even when its PARTSTAT didn't change.
	const forceReply = forcedReply(cal, mine);
	const stripped = stripForceSend(cal);
	const none: PutOutcome = { data: stripped ? writeCal(cal) : newText, messages: [] };
	if (!mine.size) return none;
	const old = oldText ? parseCal(oldText) : null;
	const org = organizerOf(cal);
	if (!org) return none;
	if ((param(org.prop, "SCHEDULE-AGENT") ?? "SERVER").toUpperCase() !== "SERVER") return none;
	const uid = uidOf(cal);
	const summary = summaryOf(cal);

	if (mine.has(org.addr)) {
		const oldOrgMine = old ? mine.has(organizerOf(old)?.addr ?? "") : false;
		const now_ = others(cal, mine);
		if (now_.size > MAX_ATTENDEES) throw new TooManyAttendees();
		const before = oldOrgMine && old ? others(old, mine) : new Set<string>();
		const oldItems = old ? byKey(old) : new Map<string, Comp>();
		const newItems = byKey(cal);
		let changed = !old;
		let raised = false;
		for (const [k, c] of newItems) {
			const prev = oldItems.get(k);
			if (prev && signature(prev) === signature(c)) continue;
			changed = true;
			if (!old) continue;
			const base = prev ?? oldItems.get("");
			if (seqOf(c) <= seqOf(base)) {
				setProp(c, "SEQUENCE", String(seqOf(base) + 1));
				raised = true;
			}
		}
		for (const k of oldItems.keys()) if (!newItems.has(k)) changed = true;
		const messages: ItipMessage[] = [];
		const added = [...now_].filter((a) => !before.has(a));
		const request = changed
			? [...now_]
			: [...new Set([...added, ...force])].filter((a) => now_.has(a));
		if (request.length)
			messages.push({
				method: "REQUEST",
				from: org.addr,
				recipients: request,
				uid,
				summary,
				partstat: null,
				ics: buildRequest(cal, now),
			});
		// Only an attendee gone from the event is removed: one whose SCHEDULE-AGENT changed is
		// still invited, just no longer scheduled by the server (RFC 6638 section 7.1).
		const still = listed(cal);
		const removed = new Set([...before].filter((a) => !still.has(a)));
		if (removed.size && old)
			messages.push({
				method: "CANCEL",
				from: org.addr,
				recipients: [...removed],
				uid,
				summary,
				partstat: null,
				ics: buildCancel(old, now, removed),
			});
		return { data: raised || stripped ? writeCal(cal) : newText, messages };
	}

	// We're an attendee.
	const oldItems = old ? byKey(old) : new Map<string, Comp>();
	let me: string | null = null;
	let changed = false;
	let status: string | null = null;
	for (const [k, c] of byKey(cal)) {
		const att = myAttendee(c, mine);
		if (!att) continue;
		me ??= address(att.value);
		const prev = oldItems.get(k) ?? oldItems.get("");
		const was = prev ? partstat(myAttendee(prev, mine)) : "NEEDS-ACTION";
		if (partstat(att) !== was) {
			changed = true;
			if (!k || status === null) status = partstat(att);
		}
	}
	if (!me || (!changed && !forceReply)) return none;
	// A forced REPLY that changes nothing still states our answer: the master's when we attend it,
	// else an override's.
	if (status === null) {
		const mineNow = byKey(cal);
		const c = [mineNow.get(""), ...mineNow.values()].find((x) => x && myAttendee(x, mine));
		const att = c && myAttendee(c, mine);
		if (att) status = partstat(att);
	}
	const ics = buildReply(cal, mine, now);
	if (!ics) return none;
	return {
		data: none.data,
		messages: [
			{ method: "REPLY", from: me, recipients: [org.addr], uid, summary, partstat: status, ics },
		],
	};
}

/** Implicit scheduling for a DELETE (RFC 6638 sections 3.2.2.3 and 3.2.2.4). */
export function scheduleDelete(
	oldText: string,
	mine: Set<string>,
	now: number,
	sendReply: boolean,
): ItipMessage[] {
	if (!mine.size) return [];
	const cal = parseCal(oldText);
	const org = organizerOf(cal);
	if (!org || (param(org.prop, "SCHEDULE-AGENT") ?? "SERVER").toUpperCase() !== "SERVER") return [];
	const uid = uidOf(cal);
	const summary = summaryOf(cal);
	if (mine.has(org.addr)) {
		const list = [...others(cal, mine)];
		return list.length
			? [
					{
						method: "CANCEL",
						from: org.addr,
						recipients: list,
						uid,
						summary,
						partstat: null,
						ics: buildCancel(cal, now, null),
					},
				]
			: [];
	}
	if (!sendReply) return [];
	const master = items(cal).find((c) => !prop(c, "RECURRENCE-ID")) ?? items(cal)[0];
	const att = master && myAttendee(master, mine);
	if (!att || partstat(att) === "DECLINED") return [];
	const ics = buildReply(cal, mine, now, "DECLINED");
	return ics
		? [
				{
					method: "REPLY",
					from: address(att.value) ?? "",
					recipients: [org.addr],
					uid,
					summary,
					partstat: "DECLINED",
					ics,
				},
			]
		: [];
}

/** A revision applied to one component, keyed by its RECURRENCE-ID ("" for the master). */
export interface Applied {
	method: "CANCEL" | "REPLY";
	rid: string;
	rev: Revision;
}

export type IncomingResult =
	| { action: "create" | "update"; data: string; detail: string; applied: Applied[] }
	/** Nothing to store, but the revisions are kept: a CANCEL that arrived before its REQUEST. */
	| { action: "remember"; detail: string; applied: Applied[] }
	| { action: "ignore"; detail: string };

/**
 * Revisions already applied for one UID, per RECURRENCE-ID ("" is the master). `cancels` holds
 * CANCELs from the organizer; `replies` holds this sender's REPLYs.
 */
export interface History {
	cancels: Map<string, Revision>;
	replies: Map<string, Revision>;
}

const NO_HISTORY: History = { cancels: new Map(), replies: new Map() };

/** An iTIP revision: SEQUENCE first, then DTSTAMP (RFC 5546 section 2.1.5). */
export interface Revision {
	seq: number;
	dtstamp: string;
}

export function revision(c: Comp): Revision {
	return { seq: seqOf(c), dtstamp: (prop(c, "DTSTAMP")?.value ?? "").trim().toUpperCase() };
}

/** True when `a` is older than `b`. UTC DTSTAMP values compare as strings. */
export function older(a: Revision, b: Revision): boolean {
	return (
		a.seq < b.seq ||
		(a.seq === b.seq && a.dtstamp !== "" && b.dtstamp !== "" && a.dtstamp < b.dtstamp)
	);
}

/** The revision a message carries: its newest component. */
export function messageRevision(text: string): Revision {
	let best: Revision = { seq: 0, dtstamp: "" };
	for (const c of items(parseCal(text))) {
		const r = revision(c);
		if (r.seq > best.seq || (r.seq === best.seq && r.dtstamp > best.dtstamp)) best = r;
	}
	return best;
}

/**
 * A master REQUEST replaces the stored master, and with it the EXDATEs that occurrence CANCELs
 * added. Carries over each one whose CANCEL is no older than the incoming master, unless the
 * merged event has an override for that occurrence (`overridden`), which reinstates it.
 */
function keepCanceledOccurrences(
	cal: Comp,
	prev: Comp,
	next: Comp,
	history: History,
	overridden: Set<string>,
): void {
	const keyOf = (ex: Prop, v: string) => instantKey(cal, { ...ex, value: v });
	const have = new Set(
		next.props
			.filter((p) => p.name === "EXDATE")
			.flatMap((p) => p.value.split(",").map((v) => keyOf(p, v))),
	);
	const rev = revision(next);
	for (const ex of prev.props.filter((p) => p.name === "EXDATE")) {
		const kept = ex.value
			.split(",")
			.map((v) => v.trim())
			.filter((v) => {
				const k = keyOf(ex, v);
				const c = history.cancels.get(k);
				return c && !older(c, rev) && !have.has(k) && !overridden.has(k);
			});
		if (kept.length) next.props.push({ name: "EXDATE", params: ex.params, value: kept.join(",") });
	}
}

/**
 * Removes from a stored master the EXDATEs an occurrence CANCEL added for the occurrences in
 * `revived`: overrides the organizer sent after that CANCEL, so they stand.
 */
function dropCanceledExdates(
	cal: Comp,
	master: Comp,
	revived: Set<string>,
	history: History,
): void {
	const props: Prop[] = [];
	for (const p of master.props) {
		if (p.name !== "EXDATE") {
			props.push(p);
			continue;
		}
		const values = p.value
			.split(",")
			.map((v) => v.trim())
			.filter((v) => {
				const k = instantKey(cal, { ...p, value: v });
				return !(revived.has(k) && history.cancels.has(k));
			});
		if (values.length) props.push({ ...p, value: values.join(",") });
	}
	master.props = props;
}

/**
 * Unix ms of a date or date-time property, resolving its TZID against `cal`'s VTIMEZONE of that
 * name (only that one is copied into the probe).
 */
function instant(cal: Comp, p: Prop): number | null {
	const tzid = param(p, "TZID");
	const zone = tzid === undefined ? undefined : zoneOf(cal, tzid);
	const probe: Comp = {
		name: "VCALENDAR",
		props: [{ name: "VERSION", params: [], value: "2.0" }],
		children: [
			...(zone ? [zone] : []),
			{
				name: "VEVENT",
				props: [
					{ name: "UID", params: [], value: "probe" },
					{ name: "DTSTAMP", params: [], value: "20000101T000000Z" },
					{ name: "DTSTART", params: p.params.filter(([k]) => k !== "RANGE"), value: p.value },
				],
				children: [],
			},
		],
	};
	try {
		return icalBounds(writeCal(probe)).start;
	} catch {
		return null;
	}
}

/**
 * The instant `at` written in the form of `like`: a DATE, UTC, floating (mailcore reads it as
 * UTC), or local to `like`'s TZID when the local time resolves back to `at`, by `cal`'s VTIMEZONE
 * of that name or else the IANA zone mailcore knows by it. Null when it can't be written that way.
 */
function writeAs(
	cal: Comp,
	like: Prop,
	at: number,
): { params: [string, string][]; value: string } | null {
	const v = like.value.trim().toUpperCase();
	if (param(like, "VALUE")?.toUpperCase() === "DATE" || !v.includes("T"))
		return { params: [["VALUE", "DATE"]], value: utcStamp(at).slice(0, 8) };
	if (v.endsWith("Z")) return { params: [], value: utcStamp(at) };
	const tzid = param(like, "TZID");
	if (tzid === undefined) return { params: [], value: utcStamp(at).slice(0, -1) };
	const params: [string, string][] = [["TZID", tzid]];
	// The local time is found from the offsets mailcore resolves: twice covers an offset change
	// between the guess and `at`.
	let guess = at;
	for (let i = 0; i < 3; i++) {
		const value = utcStamp(guess).slice(0, -1);
		const t = instant(cal, { name: "DTSTART", params, value });
		if (t === null) return null;
		if (t === at) return { params, value };
		guess += at - t;
	}
	return null;
}

/** The written wall time of a date or date-time value in ms (read as UTC), and its form. */
function wallOf(p: Prop): { ms: number; date: boolean; utc: boolean } | null {
	const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?$/.exec(
		p.value.trim().toUpperCase(),
	);
	if (!m) return null;
	const [, y, mo, d, h, mi, sec, z] = m;
	const ms = Date.UTC(
		Number(y),
		Number(mo) - 1,
		Number(d),
		Number(h ?? 0),
		Number(mi ?? 0),
		Number(sec ?? 0),
	);
	return { ms, date: h === undefined, utc: z === "Z" };
}

/**
 * `p` moved by `ms` of wall time in its own form: the same TZID, floating, UTC or DATE, so a local
 * time keeps its zone's rules and a skipped one still resolves as written. Null when a DATE would
 * move by part of a day.
 */
function shiftWall(p: Prop, ms: number): Prop | null {
	const w = wallOf(p);
	if (!w || (w.date && ms % 86_400_000 !== 0)) return null;
	const s = utcStamp(w.ms + ms);
	const value = w.date ? s.slice(0, 8) : w.utc ? s : s.slice(0, -1);
	return { name: p.name, params: p.params.filter(([k]) => k !== "RANGE"), value };
}

/**
 * The wall time a RECURRENCE-ID has against `start`, as mailcore measures a THISANDFUTURE move:
 * as written when it is in the start's zone (or floating or a DATE), else its instant in the
 * start's zone. Null when it doesn't resolve.
 */
function frameWall(cal: Comp, start: Prop, rid: Prop): number | null {
	const w = wallOf(rid);
	const s = wallOf(start);
	if (!w || !s) return null;
	const tzid = param(start, "TZID");
	if (!w.utc && (param(rid, "TZID") ?? tzid) === tzid) return w.ms;
	const t = instant(cal, rid);
	if (t === null) return null;
	if (s.date || s.utc || tzid === undefined) return t;
	const local = writeAs(cal, start, t);
	return local ? (wallOf({ name: "", params: [], value: local.value })?.ms ?? null) : null;
}

/** The property an occurrence of `c` starts from: DTSTART, else a VTODO's DUE. */
function startProp(c: Comp): Prop | undefined {
	return prop(c, "DTSTART") ?? (c.name === "VTODO" ? prop(c, "DUE") : undefined);
}

/**
 * An override for one occurrence of `cal`'s series, copied from the master, so an attendee's
 * answer to just that occurrence has somewhere to go (RFC 5546 section 3.2.3). Null when the
 * RECURRENCE-ID isn't an occurrence of the series, or its start can't be written in the form of
 * the start it comes from: nothing is rewritten in UTC.
 */
function materialize(
	cal: Comp,
	rid: Prop,
	at: number,
	instance: { start: number; end: number },
): Comp | null {
	const master = items(cal).find((c) => !prop(c, "RECURRENCE-ID"));
	if (!master) return null;
	// After a RANGE=THISANDFUTURE override the occurrence is that override's: its properties,
	// and the start and length `instance` already has from it (RFC 5545 section 3.8.4.4).
	const source = rangeBefore(cal, at) ?? master;
	const like = startProp(source);
	const masterStart = startProp(master);
	if (!like || !masterStart) return null;
	// The RECURRENCE-ID as written when the stored calendar resolves it to the same instant in a
	// zone it already uses, else in the form of the master's start: a message's zone isn't
	// brought in without its definition.
	const own: Prop = {
		name: "RECURRENCE-ID",
		params: rid.params.filter(([k]) => k !== "RANGE"),
		value: rid.value,
	};
	const tzid = param(own, "TZID");
	const known = tzid === undefined || !!zoneOf(cal, tzid) || param(masterStart, "TZID") === tzid;
	const ridAs = known && instant(cal, own) === at ? own : writeAs(cal, masterStart, at);
	// The start (moved by a THISANDFUTURE override, if one applies) in the form of the property
	// it comes from, so floating stays floating and a local time stays local.
	const start = writeAs(cal, like, instance.start);
	if (!ridAs || !start) return null;
	const o = clone(source);
	o.props = o.props.filter(
		(p) =>
			![
				"RRULE",
				"RDATE",
				"EXDATE",
				"DTSTART",
				"DTEND",
				"DUE",
				"DURATION",
				"RECURRENCE-ID",
			].includes(p.name),
	);
	o.props.unshift({ name: like.name, params: start.params, value: start.value });
	o.props.unshift({ name: "RECURRENCE-ID", params: [...ridAs.params], value: ridAs.value });
	if (like.name === "DUE") return o;
	// The occurrence's own length as expanded: the exact duration of the master (RFC 5545
	// section 3.8.5.3) or of its RDATE period, with time zones resolved. A DATE start takes a
	// whole-day duration.
	const allDay = start.params.some(([k, v]) => k === "VALUE" && v.toUpperCase() === "DATE");
	const secs = Math.round((instance.end - instance.start) / 1000);
	if (secs > 0)
		o.props.push({
			name: "DURATION",
			params: [],
			value: allDay ? `P${Math.max(1, Math.round(secs / 86400))}D` : `PT${secs}S`,
		});
	return o;
}

/**
 * Splits the RANGE=THISANDFUTURE override `range` of `cal` so its first occurrence can be answered
 * alone (RFC 5546 section 3.2.3): a single-occurrence copy takes the anchor, and the range moves
 * to its next occurrence, with the same shift and its own participation. The range is reanchored
 * in its own forms: the next RECURRENCE-ID in the RECURRENCE-ID's, and the start moved by the
 * same wall time in the start's, so the occurrences after it don't change. Returns the copy,
 * already in `cal`, and the range's new key ("" when it had no later occurrence and was replaced
 * by the copy). Null, with `cal` unchanged, when the next occurrence isn't found within the
 * instance limit or can't be written in those forms; "moved", with `cal` unchanged, when the
 * reanchored range wouldn't give every later occurrence its expanded start and length, or a time
 * zone isn't resolved exactly.
 */
function splitRange(cal: Comp, range: Comp): { single: Comp; next: string } | "moved" | null {
	const rid = prop(range, "RECURRENCE-ID");
	const start = startProp(range);
	const at = rid ? instant(cal, rid) : null;
	if (!rid || !start || at === null) return null;
	const single = clone(range);
	const own = prop(single, "RECURRENCE-ID");
	if (own) own.params = own.params.filter(([k]) => k !== "RANGE");
	// Occurrences answered alone, and the anchors of other ranges, aren't this range's.
	const taken = new Set<number>();
	const anchors: number[] = [];
	for (const c of items(cal)) {
		const r = c === range ? undefined : prop(c, "RECURRENCE-ID");
		const t = r ? instant(cal, r) : null;
		if (t === null) continue;
		if (thisAndFuture(c)) anchors.push(t);
		else taken.add(t);
	}
	// Found by RECURRENCE-ID over the whole series, however far the range moves its starts.
	const x = icalExpand(writeCal(seriesOf(cal)), EARLIEST, Number.MAX_SAFE_INTEGER);
	let next: number | undefined;
	for (const i of x.instances)
		if (i.rid !== null && i.rid > at && !taken.has(i.rid) && (next === undefined || i.rid < next))
			next = i.rid;
	if (next === undefined && !x.complete) return null;
	// Another range's anchor first: this one has nothing after its own.
	if (next !== undefined && anchors.some((t) => t > at && t <= (next ?? 0))) next = undefined;
	if (next === undefined) {
		cal.children[cal.children.indexOf(range)] = single;
		return { single, next: "" };
	}
	const anchor = { ...rid, params: rid.params.filter(([k]) => k !== "RANGE") };
	const written = writeAs(cal, anchor, next);
	if (!written) return null;
	const nextRid: Prop = { name: "RECURRENCE-ID", params: written.params, value: written.value };
	const from = frameWall(cal, start, anchor);
	const to = frameWall(cal, start, nextRid);
	if (from === null || to === null) return null;
	const delta = to - from;
	const moved = shiftWall(start, delta);
	if (!moved) return null;
	// An end keeps the range's exact length (RFC 5545 section 3.8.5.3), in its own form; moved by
	// the same wall time when that can't be resolved.
	const startAt = instant(cal, start);
	const movedAt = instant(cal, moved);
	const endOf = (p: Prop): Prop | null => {
		const endAt = instant(cal, p);
		const exact =
			startAt !== null && movedAt !== null && endAt !== null
				? writeAs(cal, p, movedAt + endAt - startAt)
				: null;
		return exact ? { name: p.name, ...exact } : shiftWall(p, delta);
	};
	const props: Prop[] = [];
	for (const p of range.props) {
		if (p.name === "RECURRENCE-ID")
			props.push({ ...nextRid, params: [...nextRid.params, ["RANGE", "THISANDFUTURE"]] });
		else if (p === start) props.push(moved);
		else if (p.name === "DTSTART" || p.name === "DTEND" || p.name === "DUE") {
			const e = endOf(p);
			if (!e) return null;
			props.push(e);
		} else props.push(p);
	}
	// The occurrences from the new anchor on keep the starts and lengths they had: a form that
	// can't hold them across an offset change declines the split.
	const after = clone(cal);
	const i = cal.children.indexOf(range);
	after.children[i] = { ...clone(range), props };
	if (!sameLater(cal, x.instances, after, at, taken)) return "moved";
	range.props = props;
	cal.children.splice(i, 0, single);
	return { single, next: ridKey(cal, range) };
}

/** `cal` without its single-occurrence overrides: the series and its THISANDFUTURE ranges. */
function seriesOf(cal: Comp): Comp {
	const series = clone(cal);
	series.children = series.children.filter(
		(c) => !SCHEDULED.has(c.name) || !prop(c, "RECURRENCE-ID") || thisAndFuture(c),
	);
	return series;
}

/**
 * True when `after` expands to the same occurrences after `at` as `before` (the expansion of
 * `cal`), and both resolve their time zones exactly. Occurrences in `taken` are single
 * overrides' and left out.
 */
function sameLater(
	cal: Comp,
	before: { start: number; end: number; rid: number | null }[],
	after: Comp,
	at: number,
	taken: Set<number>,
): boolean {
	const later = (list: typeof before) =>
		new Map(
			list.flatMap((i) =>
				i.rid !== null && i.rid > at && !taken.has(i.rid) ? [[i.rid, i] as const] : [],
			),
		);
	const ics = writeCal(seriesOf(after));
	const was = later(before);
	const now = later(icalExpand(ics, EARLIEST, Number.MAX_SAFE_INTEGER).instances);
	if (was.size !== now.size) return false;
	let first = Number.MAX_SAFE_INTEGER;
	for (const [rid, i] of was) {
		const j = now.get(rid);
		if (!j || j.start !== i.start || j.end !== i.end) return false;
		first = Math.min(first, Math.max(rid, i.end));
	}
	// A zone mailcore can't follow leaves every expansion provisional, so one bound tells.
	const t = was.size ? first : at;
	return exactUntil(writeCal(seriesOf(cal)), t) && exactUntil(ics, t);
}

/**
 * True when mailcore resolves every time zone of `ics` exactly and reached `t`: an expansion with
 * a zone it can't follow, or one stopped by the instance limit before `t`, is provisional.
 */
function exactUntil(ics: string, t: number): boolean {
	return icalExpand(ics, EARLIEST, t + 1000).complete;
}

/** Earliest instant handed to mailcore: expansion covers the whole series. */
const EARLIEST = -8.64e15;

/** The series' occurrences at the instants `ats`, from one expansion of `cal`. */
function occurrences(cal: Comp, ats: number[]): Map<number, { start: number; end: number }> {
	const out = new Map<number, { start: number; end: number }>();
	const master = items(cal).find((c) => !prop(c, "RECURRENCE-ID"));
	if (!ats.length || !master?.props.some((p) => p.name === "RRULE" || p.name === "RDATE"))
		return out;
	// Single overrides are left out, so their occurrences come back as the series has them;
	// THISANDFUTURE ones stay, since they change the occurrences after them.
	const ics = writeCal(seriesOf(cal));
	const want = new Set(ats);
	// Found by RECURRENCE-ID over the whole series, however far a THISANDFUTURE override moves
	// the starts after it.
	let last = Math.max(...ats);
	for (const i of icalExpand(ics, EARLIEST, Number.MAX_SAFE_INTEGER).instances)
		if (i.rid !== null && want.has(i.rid)) {
			out.set(i.rid, i);
			last = Math.max(last, i.end);
		}
	// A provisional expansion (a zone mailcore can't follow) gives no occurrence to materialize.
	if (out.size && !exactUntil(ics, last)) out.clear();
	return out;
}

function thisAndFuture(c: Comp): boolean {
	return (param(prop(c, "RECURRENCE-ID"), "RANGE") ?? "").toUpperCase() === "THISANDFUTURE";
}

/** The latest RANGE=THISANDFUTURE override of `cal` before the occurrence at `at`, if any. */
function rangeBefore(cal: Comp, at: number): Comp | undefined {
	let best: { c: Comp; t: number } | undefined;
	for (const c of items(cal)) {
		const rid = prop(c, "RECURRENCE-ID");
		if (!rid || !thisAndFuture(c)) continue;
		const t = instant(cal, rid);
		if (t !== null && t < at && (!best || t > best.t)) best = { c, t };
	}
	return best?.c;
}

/**
 * Applies an iTIP message received as mail (RFC 6047) to the stored object with the same UID.
 * `sender` is the authenticated From address; it must be the organizer for REQUEST and CANCEL (a
 * SENT-BY delegate is not trusted), or the replying attendee for REPLY.
 */
export function applyIncoming(
	text: string,
	sender: string,
	mine: Set<string>,
	stored: string | null,
	history: History = NO_HISTORY,
): IncomingResult {
	const r = applyMessage(text, sender, mine, stored, history);
	// Merging never grows the stored object past what a client may PUT.
	if (
		(r.action === "create" || r.action === "update") &&
		new TextEncoder().encode(r.data).length > MAX_RESOURCE_BYTES
	)
		return { action: "ignore", detail: `result would exceed ${MAX_RESOURCE_BYTES} bytes` };
	return r;
}

/**
 * Drops the VTIMEZONEs among `from` that no property of the calendar's other components names:
 * a message's spare zones aren't kept.
 */
function pruneZones(cal: Comp, from: Set<Comp>): void {
	const named = new Set<string>();
	const walk = (c: Comp) => {
		for (const p of c.props) {
			const tzid = param(p, "TZID");
			if (tzid !== undefined) named.add(tzid);
		}
		for (const ch of c.children) walk(ch);
	};
	for (const c of cal.children) if (c.name !== "VTIMEZONE") walk(c);
	cal.children = cal.children.filter(
		(c) => c.name !== "VTIMEZONE" || !from.has(c) || named.has(prop(c, "TZID")?.value ?? ""),
	);
}

function applyMessage(
	text: string,
	sender: string,
	mine: Set<string>,
	stored: string | null,
	history: History,
): IncomingResult {
	const msg = parseCal(text);
	const method = (prop(msg, "METHOD")?.value ?? "").trim().toUpperCase();
	if (items(msg).length > MAX_ITIP_COMPONENTS)
		return { action: "ignore", detail: `more than ${MAX_ITIP_COMPONENTS} components` };
	if (msg.children.filter((c) => c.name === "VTIMEZONE").length > MAX_ITIP_TIMEZONES)
		return { action: "ignore", detail: `more than ${MAX_ITIP_TIMEZONES} VTIMEZONEs` };
	if (msg.children.length > MAX_ITIP_COMPONENTS + MAX_ITIP_TIMEZONES)
		return { action: "ignore", detail: "too many components" };
	dedupeZones(msg);
	const org = soleOrganizer(msg);
	if (!org) return { action: "ignore", detail: "no single ORGANIZER" };
	const uid = uidOf(msg);
	// The UID finds the stored event and keys the revisions kept (RFC 5545 section 3.8.4.7).
	if (!uid) return { action: "ignore", detail: "no UID" };
	if (items(msg).some((c) => prop(c, "UID")?.value.trim() !== uid))
		return { action: "ignore", detail: "components disagree on UID" };
	// Revisions order updates (RFC 5546 section 2.1.5), so both must be well formed: a missing
	// DTSTAMP would tie with anything, and SEQUENCE is an integer.
	for (const c of items(msg)) {
		if (!UTC_STAMP.test(prop(c, "DTSTAMP")?.value.trim() ?? ""))
			return { action: "ignore", detail: "missing or non-UTC DTSTAMP" };
		const seq = prop(c, "SEQUENCE")?.value.trim();
		if (seq !== undefined && !INTEGER.test(seq))
			return { action: "ignore", detail: "SEQUENCE is not an integer" };
	}
	// Applying a range to a series needs rule rewriting this server doesn't do; refuse it openly
	// rather than change only one instance.
	if (items(msg).some(thisAndFuture))
		return { action: "ignore", detail: "RANGE=THISANDFUTURE is not supported" };
	// SENT-BY inside the message is the sender's own claim, so it grants nothing: only the
	// organizer's own authenticated address may change or cancel the event.
	const fromOrganizer = sender === org.addr;
	const cal = stored ? parseCal(stored) : null;

	// ADD is not supported: it falls through to "not handled" rather than replace the master.
	if (method === "REQUEST") {
		if (!fromOrganizer) return { action: "ignore", detail: "sender is not the organizer" };
		if (mine.has(org.addr)) return { action: "ignore", detail: "we are the organizer" };
		if (!items(msg).some((c) => myAttendee(c, mine)))
			return { action: "ignore", detail: "none of our addresses is an attendee" };
		// A rule this fast reaches the instance limit within hours; nobody invites to that.
		if (
			items(msg).some((c) =>
				c.props.some((p) => p.name === "RRULE" && /FREQ=(SECONDLY|MINUTELY)/i.test(p.value)),
			)
		)
			return { action: "ignore", detail: "FREQ=SECONDLY and MINUTELY are not accepted by mail" };
		if (items(msg).some((c) => c.props.some((p) => p.name === "RRULE" && crowdedRule(p.value))))
			return { action: "ignore", detail: "RRULE has too many BY values" };
		const incoming = clone(msg);
		incoming.props = incoming.props.filter((p) => p.name !== "METHOD");
		// The organizer's alarms and scheduling hints are theirs, not ours, and our answer is ours
		// to give: a new invitation starts at NEEDS-ACTION whatever the organizer wrote.
		for (const c of items(incoming)) {
			c.children = c.children.filter((ch) => ch.name !== "VALARM");
			cleanScheduleParams(c);
			const me = myAttendee(c, mine);
			if (me) setParam(me, "PARTSTAT", "NEEDS-ACTION");
		}
		if (cal && organizerOf(cal)?.addr !== org.addr)
			return { action: "ignore", detail: "stored event has another organizer" };
		// The zones the result keeps: the stored event's, then the message's for TZIDs it lacks. A
		// message that redefines a stored TZID doesn't change what it means, so every key below
		// (CANCEL history, revision comparison, insertion) resolves against this one set.
		const out = cal ? clone(cal) : incoming;
		const known = new Set(
			(cal ? out.children : [])
				.filter((c) => c.name === "VTIMEZONE")
				.map((c) => prop(c, "TZID")?.value),
		);
		const added = incoming.children.filter(
			(c) => c.name === "VTIMEZONE" && !known.has(prop(c, "TZID")?.value),
		);
		if (cal) out.children = [...added, ...out.children];
		// A component no newer than a CANCEL already applied to it, or to the whole event, stays
		// canceled: a delayed REQUEST must not bring the meeting back.
		const canceled = (c: Comp) =>
			[history.cancels.get(ridKey(out, c)), history.cancels.get("")].some(
				(x) => x && !older(x, revision(c)),
			);
		const dropped = items(incoming).filter(canceled);
		incoming.children = incoming.children.filter((c) => !dropped.includes(c));
		if (!items(incoming).length) return { action: "ignore", detail: "older than a CANCEL" };
		if (!cal) {
			const master = items(incoming).find((c) => !prop(c, "RECURRENCE-ID"));
			if (master) excludeRemembered(incoming, master, history);
			pruneZones(incoming, new Set(incoming.children));
			return { action: "create", data: writeCal(incoming), detail: "created", applied: [] };
		}
		let applied = 0;
		// A new master's remembered CANCELs become EXDATEs once every incoming override is in, so
		// none excludes an occurrence the message itself supplies.
		let fresh: Comp | null = null;
		// A replaced master's canceled occurrences are carried over once every override is in.
		let replaced: { prev: Comp; next: Comp } | null = null;
		// Overrides this message applied: each is newer than any CANCEL of its occurrence.
		const revived = new Set<string>();
		const index = new Map<string, number>();
		out.children.forEach((c, i) => {
			const k = SCHEDULED.has(c.name) ? ridKey(out, c) : null;
			if (k !== null && !index.has(k)) index.set(k, i);
		});
		for (const inc of items(incoming)) {
			// Keyed against the merged zones, as the index is.
			const k = ridKey(out, inc);
			const at = index.get(k) ?? -1;
			const prev = at >= 0 ? out.children[at] : undefined;
			if (prev && older(revision(inc), revision(prev))) continue;
			const next = clone(inc);
			if (prev && !k) replaced = { prev, next };
			if (!prev && !k) fresh = next;
			if (k) revived.add(k);
			if (prev) {
				const alarms = prev.children.filter((c) => c.name === "VALARM");
				next.children = [...next.children.filter((c) => c.name !== "VALARM"), ...alarms];
				// Same sequence: our answer still stands (RFC 5546 section 2.1.5).
				const ours = myAttendee(prev, mine);
				const theirs = myAttendee(next, mine);
				if (ours && theirs && seqOf(inc) === seqOf(prev))
					setParam(theirs, "PARTSTAT", partstat(ours));
				out.children[at] = next;
			} else {
				index.set(k, out.children.length);
				out.children.push(next);
			}
			applied++;
		}
		if (!applied) return { action: "ignore", detail: "older than the stored event" };
		if (replaced) {
			const overridden = new Set(items(out).map((c) => ridKey(out, c)));
			keepCanceledOccurrences(out, replaced.prev, replaced.next, history, overridden);
		} else {
			const master = items(out).find((c) => !prop(c, "RECURRENCE-ID"));
			if (master && revived.size) dropCanceledExdates(out, master, revived, history);
		}
		if (fresh) excludeRemembered(out, fresh, history);
		pruneZones(out, new Set(added));
		return { action: "update", data: writeCal(out), detail: `updated ${applied}`, applied: [] };
	}

	if (method === "CANCEL") {
		if (!fromOrganizer) return { action: "ignore", detail: "sender is not the organizer" };
		if (mine.has(org.addr)) return { action: "ignore", detail: "we are the organizer" };
		if (!cal) {
			// Kept per organizer, UID and RECURRENCE-ID, so the delayed REQUEST stays canceled.
			const early = items(msg).map((inc) => ({
				method: "CANCEL" as const,
				rid: ridKey(msg, inc),
				rev: revision(inc),
			}));
			if (!early.length) return { action: "ignore", detail: "no stored event" };
			return {
				action: "remember",
				detail: "canceled before the invitation arrived",
				applied: early,
			};
		}
		if (organizerOf(cal)?.addr !== org.addr)
			return { action: "ignore", detail: "stored event has another organizer" };
		const out = clone(cal);
		const done: Applied[] = [];
		const byKey = groupByKey(out);
		const master = byKey.get("")?.[0];
		// Updated per component applied, so two components for one RECURRENCE-ID in one message
		// are ordered by revision too.
		const cancels = new Map(history.cancels);
		for (const inc of items(msg)) {
			const k = ridKeyIn([out, msg], inc);
			const base = byKey.get(k)?.[0] ?? master;
			const rev = revision(inc);
			if (base && older(rev, revision(base))) continue;
			const last = cancels.get(k);
			if (last && older(rev, last)) continue;
			// A whole-event CANCEL reaches each component it is no older than: an override the
			// organizer revised after it stands (RFC 5546 section 2.1.5).
			const targets = k ? (byKey.get(k) ?? []) : items(out).filter((c) => !older(rev, revision(c)));
			// Without a master, a whole-event CANCEL older than every override changes nothing.
			if (!k && !targets.length) continue;
			done.push({ method: "CANCEL", rid: k, rev });
			cancels.set(k, rev);
			for (const c of targets) {
				setProp(c, "STATUS", "CANCELLED");
				// The stored revision moves with the CANCEL, so an older REQUEST can't undo it, and
				// never back: an override newer than a whole-event CANCEL keeps its own.
				const cur = revision(c);
				if (rev.seq > cur.seq) {
					setProp(c, "SEQUENCE", String(rev.seq));
					setProp(c, "DTSTAMP", rev.dtstamp);
				} else if (rev.seq === cur.seq && rev.dtstamp > cur.dtstamp)
					setProp(c, "DTSTAMP", rev.dtstamp);
			}
			const rid = prop(inc, "RECURRENCE-ID");
			// An occurrence without an override becomes an EXDATE, in UTC when its zone resolves,
			// so it never names a VTIMEZONE the stored event lacks.
			if (k && !targets.length && master && rid) addExdate(out, master, k, rid);
		}
		if (!done.length) return { action: "ignore", detail: "older than the stored event" };
		return { action: "update", data: writeCal(out), detail: "canceled", applied: done };
	}

	if (method === "REPLY") {
		if (!cal) return { action: "ignore", detail: "no stored event" };
		const ourOrg = organizerOf(cal);
		if (!ourOrg || !mine.has(ourOrg.addr))
			return { action: "ignore", detail: "we are not the organizer" };
		const out = clone(cal);
		const done: Applied[] = [];
		let stale = 0;
		let superseded = 0;
		let unresolved = 0;
		let moved = 0;
		const zones = [out, msg];
		const byKey = groupByKey(out);
		const answers = items(msg).flatMap((inc) => {
			const att = inc.props.find((p) => p.name === "ATTENDEE" && address(p.value) === sender);
			if (!att || !PARTSTATS[inc.name]?.has(partstat(att))) return [];
			const rid = prop(inc, "RECURRENCE-ID");
			return [{ inc, att, rid, k: ridKeyIn(zones, inc), at: rid ? instantIn(zones, rid) : null }];
		});
		// Occurrences without an override, from one expansion for the whole message.
		let series: Map<number, { start: number; end: number }> | null = null;
		const occurrence = (at: number) => {
			series ??= occurrences(
				out,
				answers.flatMap((a) => (a.at !== null && !byKey.has(a.k) ? [a.at] : [])),
			);
			return series.get(at);
		};
		// Updated per component applied, so of two answers for one occurrence in one message the
		// older can't overwrite the newer.
		const replies = new Map(history.replies);
		for (const { inc, att, rid, k, at } of answers) {
			// Each occurrence has its own reply clock: a newer answer for one instance says
			// nothing about another.
			const last = replies.get(k);
			if (last && older(revision(inc), last)) {
				superseded++;
				continue;
			}
			let target = byKey.get(k)?.[0];
			let made = false;
			// An answer to the anchor of a THISANDFUTURE override is for that occurrence alone: the
			// later ones keep the range's participation. When the occurrence can't be resolved, the
			// answer is left out rather than applied to the whole range.
			if (target && rid && thisAndFuture(target)) {
				if (seqOf(inc) < seqOf(target)) {
					stale++;
					continue;
				}
				if (!target.props.some((p) => p.name === "ATTENDEE" && address(p.value) === sender))
					continue;
				const split = at === null ? null : splitRange(out, target);
				if (split === "moved") {
					moved++;
					continue;
				}
				if (!split) {
					unresolved++;
					continue;
				}
				if (split.next) byKey.set(split.next, [target]);
				target = split.single;
				byKey.set(k, [target]);
			}
			if (!target && rid) {
				const instance = at === null ? undefined : occurrence(at);
				const o = at !== null && instance && materialize(out, rid, at, instance);
				if (!o) {
					unresolved++;
					continue;
				}
				target = o;
				made = true;
			}
			// A reply to an earlier SEQUENCE answers a version that no longer exists.
			if (target && seqOf(inc) < seqOf(target)) {
				stale++;
				continue;
			}
			const line = target?.props.find((p) => p.name === "ATTENDEE" && address(p.value) === sender);
			if (!target || !line) continue;
			// The override is kept only once the reply is known to apply to it.
			if (made) {
				out.children.push(target);
				byKey.set(k, [target]);
			}
			setParam(line, "PARTSTAT", partstat(att));
			setParam(line, "SCHEDULE-STATUS", "2.0");
			done.push({ method: "REPLY", rid: k, rev: revision(inc) });
			replies.set(k, revision(inc));
		}
		if (!done.length)
			return {
				action: "ignore",
				detail: superseded
					? "older than a reply already applied"
					: stale
						? "reply to an older SEQUENCE"
						: unresolved
							? "occurrence could not be resolved"
							: moved
								? "occurrence can't be answered without moving later ones"
								: "sender is not an attendee",
			};
		return { action: "update", data: writeCal(out), detail: `reply ${done.length}`, applied: done };
	}

	return { action: "ignore", detail: `method ${method || "missing"} not handled` };
}

/** The UID of an iTIP message, for finding the stored object. */
export function itipUid(text: string): string {
	return uidOf(parseCal(text));
}
