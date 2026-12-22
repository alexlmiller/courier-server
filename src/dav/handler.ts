// SPDX-License-Identifier: AGPL-3.0-only
// CardDAV (RFC 6352) and CalDAV (RFC 4791) on WebDAV (RFC 4918) with sync-collection
// (RFC 6578), run inside the AccountDO so every write goes through the Store and the change log
// in this mailbox. Implicit scheduling (RFC 6638) runs here too (src/dav/scheduling.ts).
//   /dav/principals/<account>/                       principal
//   /dav/addressbooks/<account>/[<slug>/[<name>]]    address books and vCards
//   /dav/calendars/<account>/[<slug>/[<name>]]       calendars and iCalendar objects
//   /dav/calendars/<account>/inbox/ and outbox/      scheduling inbox and outbox, always empty
import type { DataType, Store } from "../account/store";
import { icalBounds, icalExpand, MailcoreError } from "../mailcore";
import { scheduleEventAlert } from "../push/event";
import { newId } from "../util/ids";
import { matchEvent } from "./free";
import { enqueueGooglePush } from "./google-sync";
import { dropHold, hold, holdFor, queueItip, type SendMode, sendMode } from "./hold";
import {
	address,
	CalendarSyntaxError,
	MAX_RESOURCE_BYTES,
	parseCal,
	prop,
	setParam,
	utcStamp,
	writeCal,
} from "./ical";
import {
	type Applied,
	applyIncoming,
	forcesSend,
	type History,
	type IncomingResult,
	type ItipMessage,
	itipUid,
	MAX_ATTENDEES,
	mailLinks,
	messageRevision,
	older,
	scheduleDelete,
	schedulePut,
	TooManyAttendees,
	withMailLinks,
} from "./scheduling";
import { forgetCalendar, touchSyncRules } from "./sync-touch";
import {
	cardFilter,
	extractVCardEmails,
	icalTime,
	readICal,
	readVCard,
	UnsupportedFilter,
	unfold,
} from "./vcard";
import {
	child,
	children,
	escapeXml,
	key,
	NS,
	parseXml,
	ROOT_NS,
	tag,
	type XmlElement,
	XmlError,
} from "./xml";

export interface DavRequest {
	protocols?: readonly string[] | undefined;
	method: string;
	/** Decoded path, starting with /dav/. */
	path: string;
	headers: Record<string, string>;
	body: string;
}

export interface DavResponse {
	status: number;
	headers: Record<string, string>;
	body: string;
}

export { MAX_RESOURCE_BYTES } from "./ical";
/** A collection slug and an object name: one path segment each, never "." or "..". */
/** Path segments: "." and ".." would name the parent or the collection itself. */
export const SLUG = /^(?!\.\.?$)[A-Za-z0-9._-]{1,64}$/;
export const OBJECT_NAME = /^(?!\.\.?$)[A-Za-z0-9._@+~=-]{1,200}$/;
/** Hrefs one multiget may name. */
const MAX_MULTIGET = 1000;
const MAX_COLLECTIONS = 50;
const SYNC_PREFIX = "https://alexmiller.net/ns/sync/";
const DAV_HEADER = "1, 3, addressbook, calendar-access, calendar-auto-schedule, extended-mkcol";
const SCHEDULE_BOXES = ["inbox", "outbox"] as const;
type ScheduleBox = (typeof SCHEDULE_BOXES)[number];
const FEED_READ_ONLY = "This calendar is a subscribed feed and is read-only.";
const ALLOW = "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MKCALENDAR, REPORT";
const DEFAULT_COMPONENTS = "VEVENT,VTODO";

type Kind = "addressbook" | "calendar";

interface KindSpec {
	segment: string;
	collectionType: DataType;
	objectType: DataType;
	contentTypes: string[];
	contentType: string;
	ns: string;
	resourcetype: string;
	dataProp: string;
	multiget: string;
	query: string;
	descriptionProp: string;
	defaultName: string;
	idPrefix: string;
}

const KINDS: Record<Kind, KindSpec> = {
	addressbook: {
		segment: "addressbooks",
		collectionType: "AddressBook",
		objectType: "ContactCard",
		contentTypes: ["text/vcard", "text/x-vcard"],
		contentType: "text/vcard; charset=utf-8",
		ns: NS.CARDDAV,
		resourcetype: "<card:addressbook/>",
		dataProp: "address-data",
		multiget: "addressbook-multiget",
		query: "addressbook-query",
		descriptionProp: "addressbook-description",
		defaultName: "Contacts",
		idPrefix: "c",
	},
	calendar: {
		segment: "calendars",
		collectionType: "Calendar",
		objectType: "CalendarEvent",
		contentTypes: ["text/calendar"],
		contentType: "text/calendar; charset=utf-8",
		ns: NS.CALDAV,
		resourcetype: "<c:calendar/>",
		dataProp: "calendar-data",
		multiget: "calendar-multiget",
		query: "calendar-query",
		descriptionProp: "calendar-description",
		defaultName: "Calendar",
		idPrefix: "v",
	},
};

type Collection = {
	id: string;
	kind: Kind;
	slug: string;
	display_name: string;
	description: string;
	color: string | null;
	components: string | null;
	seq: number;
	/** The CalendarFeed that fills it (src/dav/feed.ts): content is read-only. */
	feed_id: string | null;
	feed_alerts: number;
	mirror_readonly: number;
};
type DavObject = {
	id: string;
	name: string;
	data: string;
	seq: number;
	updated: number;
	component: string | null;
	start_at: number | null;
	end_at: number | null;
	/** The `BOUNDS_VERSION` that computed start_at and end_at. */
	bounds_v: number;
};

type Target =
	| { type: "root" }
	| { type: "principal" }
	| { type: "home"; kind: Kind }
	| {
			type: "collection";
			kind: Kind;
			slug: string;
			col: Collection | undefined;
	  }
	| {
			type: "object";
			kind: Kind;
			slug: string;
			col: Collection | undefined;
			name: string;
	  }
	| { type: "schedule"; box: ScheduleBox }
	| { type: "unknown" };

const xmlHeaders = { "content-type": 'application/xml; charset="utf-8"' };
const COLS =
	"id, kind, slug, display_name, description, color, components, seq, feed_id, feed_alerts, EXISTS(SELECT 1 FROM google_cal_sync WHERE collection_id=dav_collection.id AND mode='read-only') AS mirror_readonly";
const OBJ = "id, name, data, seq, updated, component, start_at, end_at, bounds_v";

/**
 * Version of the time math behind dav_object start_at and end_at. Rows from an older version
 * aren't trusted to rule an object out of a time-range query; the `davbounds` job recomputes them
 * (`rebuildBounds`). Raise it when mailcore's bounds change: bootstrap sees meta `dav_bounds_v`
 * behind it and enqueues the rebuild from the start.
 */
export const BOUNDS_VERSION = 4;

function respond(status: number, body = "", headers: Record<string, string> = {}): DavResponse {
	return { status, headers, body };
}

function multistatus(responses: string[], extra = ""): DavResponse {
	return {
		status: 207,
		headers: xmlHeaders,
		body: `<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus ${ROOT_NS}>${responses.join("")}${extra}</d:multistatus>`,
	};
}

function davError(status: number, ns: string, name: string, inner = ""): DavResponse {
	return {
		status,
		headers: xmlHeaders,
		body: `<?xml version="1.0" encoding="utf-8"?>\n<d:error ${ROOT_NS}>${tag(key(ns, name), inner || null)}</d:error>`,
	};
}

const href = (path: string) =>
	escapeXml(
		path
			.split("/")
			.map((s) => encodeURIComponent(s))
			.join("/"),
	);

const statusResponse = (h: string, status: string) =>
	`<d:response><d:href>${h}</d:href><d:status>HTTP/1.1 ${status}</d:status></d:response>`;

/**
 * `If-Match` and `If-None-Match` (RFC 9110 section 13.1) against the target's current ETag:
 * undefined when it doesn't exist, null for a collection (it has none). False: answer 412.
 * If-Match compares strongly (a weak tag never matches), If-None-Match weakly (section 8.8.3.2).
 */
function matchHeaders(
	headers: Record<string, string>,
	current: string | null | undefined,
): boolean {
	const opaque = (t: string) => t.replace(/^W\//, "");
	const matches = (h: string, weak: boolean) =>
		h.trim() === "*"
			? current !== undefined
			: current != null &&
				h.split(",").some((s) => {
					const t = s.trim();
					return weak ? opaque(t) === opaque(current) : t === current && !t.startsWith("W/");
				});
	const m = headers["if-match"];
	const n = headers["if-none-match"];
	if (m !== undefined && !matches(m, false)) return false;
	if (n !== undefined && matches(n, true)) return false;
	return true;
}

export class DavHandler {
	private readonly base = "/dav";

	private readonly mine: Set<string>;
	private epochCache: string | undefined;

	/** `addresses` are our calendar user addresses (the sending identities), for scheduling. */
	constructor(
		private readonly store: Store,
		readonly account: string,
		addresses: string[] = [],
		/** A quarantined restore: reads only, and nothing is created on first use. */
		private readonly readOnly = false,
	) {
		this.mine = new Set(addresses.map((a) => a.toLowerCase()));
	}

	private get principal() {
		return `${this.base}/principals/${this.account}/`;
	}
	private home(kind: Kind) {
		return `${this.base}/${KINDS[kind].segment}/${this.account}/`;
	}
	private colPath(col: { kind: Kind; slug: string }) {
		return `${this.home(col.kind)}${col.slug}/`;
	}

	/** The store epoch, read once per handler: ETags and sync tokens carry it. */
	private get epoch(): string {
		this.epochCache ??= this.store.epoch();
		return this.epochCache;
	}

	/**
	 * Strong ETag: the epoch and the change that last wrote the object, so a restore never makes
	 * an old ETag match again.
	 */
	private etag(o: { seq: number }): string {
		return `"${this.epoch}-${o.seq}"`;
	}

	/**
	 * Sync token and CTag of a collection: its immutable id, the epoch and the last change to it or
	 * any of its objects, but never below the compaction floor, so a quiet collection's token stays
	 * valid after compaction.
	 */
	private syncToken(col: Collection): string {
		return `${SYNC_PREFIX}${col.id}/${this.epoch}-${Math.max(col.seq, this.store.minSeq())}`;
	}

	/**
	 * The calendar an incoming invitation goes to: `default`, else the first calendar that holds
	 * `component`. With `create`, a missing `default` is created when no calendar holds it.
	 */
	private inviteCalendar(component: string, create: boolean): Collection | undefined {
		const cals = this.collections("calendar").filter(
			(c) =>
				!c.feed_id &&
				!c.mirror_readonly &&
				(c.components ?? DEFAULT_COMPONENTS).split(",").includes(component),
		);
		const found = cals.find((c) => c.slug === "default") ?? cals[0];
		if (found || !create || this.readOnly || this.collection("calendar", "default")) return found;
		const count = this.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM dav_collection")?.n ?? 0;
		if (count >= MAX_COLLECTIONS) return undefined;
		this.store.tx(() =>
			this.createCollection("calendar", "default", {
				displayName: KINDS.calendar.defaultName,
				components: DEFAULT_COMPONENTS,
			}),
		);
		return this.collection("calendar", "default");
	}

	/** Creates the default address book and calendar on first use. */
	private ensureDefaults(): void {
		if (this.readOnly) return;
		for (const kind of ["addressbook", "calendar"] as Kind[]) {
			// A feed's collection isn't one the owner can write to.
			if (
				this.store.one(
					"SELECT 1 AS x FROM dav_collection WHERE kind = ? AND feed_id IS NULL LIMIT 1",
					kind,
				)
			)
				continue;
			this.store.tx(() =>
				this.createCollection(kind, "default", {
					displayName: KINDS[kind].defaultName,
					...(kind === "calendar" ? { components: DEFAULT_COMPONENTS } : {}),
				}),
			);
		}
	}

	private createCollection(
		kind: Kind,
		slug: string,
		p: {
			displayName: string;
			description?: string;
			color?: string;
			components?: string;
			feedId?: string;
		},
	): void {
		const id = newId(kind === "calendar" ? "k" : "a");
		const seq = this.store.change(KINDS[kind].collectionType, id, "c");
		this.store.run(
			"INSERT INTO dav_collection (id, kind, slug, display_name, description, color, components, seq, feed_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			id,
			kind,
			slug,
			p.displayName.slice(0, 255),
			(p.description ?? "").slice(0, 2000),
			p.color ?? null,
			p.components ?? null,
			seq,
			p.feedId ?? null,
		);
	}

	private collection(kind: Kind, slug: string): Collection | undefined {
		return this.store.one<Collection>(
			`SELECT ${COLS} FROM dav_collection WHERE kind = ? AND slug = ?`,
			kind,
			slug,
		);
	}

	private resolve(path: string): Target {
		const parts = path.split("/").filter(Boolean);
		if (parts[0] !== "dav") return { type: "unknown" };
		if (parts.length === 1) return { type: "root" };
		if (parts[2] !== undefined && parts[2] !== this.account) return { type: "unknown" };
		if (parts[1] === "principals" && parts.length === 3) return { type: "principal" };
		const kind = (Object.keys(KINDS) as Kind[]).find((k) => KINDS[k].segment === parts[1]);
		if (!kind || parts.length < 3) return { type: "unknown" };
		if (parts.length === 3) return { type: "home", kind };
		const slug = parts[3] as string;
		if (kind === "calendar" && (SCHEDULE_BOXES as readonly string[]).includes(slug))
			return parts.length === 4
				? { type: "schedule", box: slug as ScheduleBox }
				: { type: "unknown" };
		const col = this.collection(kind, slug);
		if (parts.length === 4) return { type: "collection", kind, slug, col };
		if (parts.length === 5) return { type: "object", kind, slug, col, name: parts[4] as string };
		return { type: "unknown" };
	}

	private protocols: readonly string[] | undefined;

	handle(req: DavRequest): DavResponse {
		this.protocols = req.protocols;
		this.ensureDefaults();
		try {
			const target = this.resolve(req.path);
			if (target.type === "unknown") return respond(404);
			if (req.method !== "OPTIONS" && req.headers.if !== undefined) {
				const lists = parseIf(req.headers.if);
				if (!lists) return respond(400, "unsupported If header");
				if (!this.ifHolds(lists, req.path)) return respond(412);
			}
			switch (req.method) {
				case "OPTIONS":
					return respond(200, "", { DAV: DAV_HEADER, Allow: ALLOW });
				case "PROPFIND":
					return this.propfind(target, req);
				case "PROPPATCH":
					return this.proppatch(target, req);
				case "MKCOL":
				case "MKCALENDAR":
					return this.mkcol(target, req);
				case "GET":
				case "HEAD":
					return this.get(target, req.method === "HEAD");
				case "PUT":
					return this.put(target, req);
				case "DELETE":
					return this.delete(target, req);
				case "REPORT":
					return this.report(target, req);
				default:
					return respond(405, "", { Allow: ALLOW });
			}
		} catch (e) {
			if (e instanceof XmlError) return respond(400, e.message);
			if (e instanceof IncompleteExpansion)
				return davError(403, NS.CALDAV, "max-instances", escapeXml(e.message));
			throw e;
		}
	}

	// ---------------------------------------------------------------------------------------
	// Properties

	private props(target: Target, obj?: DavObject): Record<string, string | null> {
		const principalHref = `<d:href>${href(this.principal)}</d:href>`;
		// Clients may customize a subscribed calendar, but only the upstream writes its events.
		const viewOnly =
			(target.type === "collection" || target.type === "object") &&
			(target.col?.feed_id || target.col?.mirror_readonly);
		const common = {
			[key(NS.DAV, "current-user-principal")]: principalHref,
			[key(NS.DAV, "owner")]: principalHref,
			[key(NS.DAV, "current-user-privilege-set")]: (viewOnly
				? target.type === "collection"
					? ["read", "write-properties"]
					: ["read"]
				: ["all", "read", "write", "write-properties", "write-content", "bind", "unbind"]
			)
				.map((p) => `<d:privilege><d:${p}/></d:privilege>`)
				.join(""),
		};
		const homeSets = {
			[key(NS.CARDDAV, "addressbook-home-set")]:
				`<d:href>${href(this.home("addressbook"))}</d:href>`,
			[key(NS.CALDAV, "calendar-home-set")]: `<d:href>${href(this.home("calendar"))}</d:href>`,
		};
		switch (target.type) {
			case "root":
				return { ...common, [key(NS.DAV, "resourcetype")]: "<d:collection/>" };
			case "principal":
				return {
					...common,
					...homeSets,
					[key(NS.DAV, "resourcetype")]: "<d:principal/>",
					[key(NS.DAV, "displayname")]: escapeXml(this.account),
					[key(NS.DAV, "principal-URL")]: principalHref,
					[key(NS.CALDAV, "calendar-user-address-set")]: [...this.mine]
						.map((a) => `<d:href>mailto:${escapeXml(a)}</d:href>`)
						.join(""),
					[key(NS.CALDAV, "calendar-user-type")]: "INDIVIDUAL",
					[key(NS.CALDAV, "schedule-inbox-URL")]:
						`<d:href>${href(`${this.home("calendar")}inbox/`)}</d:href>`,
					[key(NS.CALDAV, "schedule-outbox-URL")]:
						`<d:href>${href(`${this.home("calendar")}outbox/`)}</d:href>`,
				};
			case "schedule": {
				const def = target.box === "inbox" ? this.inviteCalendar("VEVENT", false) : undefined;
				return {
					...common,
					[key(NS.DAV, "resourcetype")]: `<d:collection/><c:schedule-${target.box}/>`,
					[key(NS.DAV, "displayname")]: target.box === "inbox" ? "Inbox" : "Outbox",
					[key(NS.DAV, "sync-token")]: `${SYNC_PREFIX}${target.box}`,
					[key(NS.CALDAV, "schedule-default-calendar-URL")]:
						target.box === "inbox" && def ? `<d:href>${href(this.colPath(def))}</d:href>` : null,
				};
			}
			case "home":
				return {
					...common,
					...homeSets,
					[key(NS.DAV, "resourcetype")]: "<d:collection/>",
					[key(NS.DAV, "displayname")]: target.kind === "calendar" ? "Calendars" : "Address books",
				};
			case "collection": {
				const col = target.col as Collection;
				const spec = KINDS[col.kind];
				const p = col.kind === "calendar" ? "c" : "card";
				const token = escapeXml(this.syncToken(col));
				const reports = [
					`<${p}:${spec.multiget}/>`,
					`<${p}:${spec.query}/>`,
					"<d:sync-collection/>",
				]
					.map((r) => `<d:supported-report><d:report>${r}</d:report></d:supported-report>`)
					.join("");
				const out: Record<string, string | null> = {
					...common,
					[key(NS.DAV, "resourcetype")]: `<d:collection/>${spec.resourcetype}`,
					[key(NS.DAV, "displayname")]: escapeXml(col.display_name),
					[key(spec.ns, spec.descriptionProp)]: escapeXml(col.description),
					[key(spec.ns, "max-resource-size")]: String(MAX_RESOURCE_BYTES),
					...(col.kind === "calendar"
						? {
								[key(NS.CALDAV, "max-attendees-per-instance")]: String(MAX_ATTENDEES),
							}
						: {}),
					[key(NS.DAV, "sync-token")]: token,
					[key(NS.CS, "getctag")]: token,
					[key(NS.DAV, "supported-report-set")]: reports,
				};
				if (col.kind === "addressbook")
					out[key(NS.CARDDAV, "supported-address-data")] =
						'<card:address-data-type content-type="text/vcard" version="3.0"/><card:address-data-type content-type="text/vcard" version="4.0"/>';
				else {
					out[key(NS.CALDAV, "supported-calendar-component-set")] = (
						col.components ?? DEFAULT_COMPONENTS
					)
						.split(",")
						.map((c) => `<c:comp name="${escapeXml(c)}"/>`)
						.join("");
					out[key(NS.CALDAV, "supported-calendar-data")] =
						'<c:calendar-data content-type="text/calendar" version="2.0"/>';
					out[key(NS.APPLE, "calendar-color")] = col.color ? escapeXml(col.color) : null;
				}
				return out;
			}
			case "object": {
				const o = obj as DavObject;
				return {
					...common,
					[key(NS.DAV, "resourcetype")]: "",
					[key(NS.DAV, "getetag")]: escapeXml(this.etag(o)),
					[key(NS.DAV, "getcontenttype")]: KINDS[target.kind].contentType,
					[key(NS.DAV, "getcontentlength")]: String(new TextEncoder().encode(o.data).length),
					[key(NS.DAV, "getlastmodified")]: new Date(o.updated).toUTCString(),
				};
			}
			default:
				return {};
		}
	}

	/** Requested property names, or null for allprop and empty bodies. */
	private requested(root: XmlElement | null): string[] | null {
		const prop = child(root ?? undefined, NS.DAV, "prop");
		return prop ? prop.children.map((c) => key(c.ns, c.name)) : null;
	}

	private propResponse(
		path: string,
		values: Record<string, string | null>,
		wanted: string[] | null,
		extra: (k: string) => string | null = () => null,
	): string {
		const ok: string[] = [];
		const missing: string[] = [];
		for (const k of wanted ?? Object.keys(values).filter((k) => values[k] !== null)) {
			// Omit unsupported properties from allprop. An explicit query gets a 404 propstat.
			if (
				this.protocols &&
				((!this.protocols.includes("caldav") && k.startsWith("{" + NS.CALDAV + "}")) ||
					(!this.protocols.includes("carddav") && k.startsWith("{" + NS.CARDDAV + "}")))
			) {
				if (wanted) missing.push(tag(k, null));
				continue;
			}
			const v = k in values ? values[k] : extra(k);
			if (v === undefined || v === null) missing.push(tag(k, null));
			else ok.push(tag(k, v));
		}
		let out = `<d:response><d:href>${href(path)}</d:href>`;
		if (ok.length)
			out += `<d:propstat><d:prop>${ok.join("")}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`;
		if (missing.length)
			out += `<d:propstat><d:prop>${missing.join("")}</d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>`;
		return `${out}</d:response>`;
	}

	private objectResponse(
		col: Collection,
		o: DavObject,
		wanted: string[] | null,
		expand: Range | null = null,
		memo?: ExpandMemo,
	): string {
		const target: Target = {
			type: "object",
			kind: col.kind,
			slug: col.slug,
			col,
			name: o.name,
		};
		const dataKey = key(KINDS[col.kind].ns, KINDS[col.kind].dataProp);
		const path = `${this.colPath(col)}${o.name}`;
		let data = o.data;
		if (expand && wanted?.includes(dataKey) !== false) {
			try {
				data = expandData(o.data, expand, memo);
			} catch (e) {
				if (!(e instanceof IncompleteExpansion)) throw e;
				// One object past the instance limit fails alone (RFC 4918 section 14.24), so an
				// outside invitation can't break every query over its calendar.
				return `<d:response><d:href>${href(path)}</d:href><d:status>HTTP/1.1 403 Forbidden</d:status><d:error><c:max-instances/></d:error><d:responsedescription>${escapeXml(e.message)}</d:responsedescription></d:response>`;
			}
		}
		return this.propResponse(path, this.props(target, o), wanted, (k) =>
			k === dataKey ? escapeXml(data) : null,
		);
	}

	private collections(kind: Kind): Collection[] {
		return this.store.all<Collection>(
			`SELECT ${COLS} FROM dav_collection WHERE kind = ? ORDER BY feed_id IS NOT NULL, slug`,
			kind,
		);
	}

	private objects(col: Collection): DavObject[] {
		return this.store.all<DavObject>(
			`SELECT ${OBJ} FROM dav_object WHERE collection_id = ? ORDER BY name`,
			col.id,
		);
	}

	/**
	 * Objects a calendar filter could match, narrowed in SQL by component and stored bounds, so a
	 * query over one week doesn't load every object's text.
	 */
	private candidates(col: Collection, filter: XmlElement | undefined): DavObject[] {
		const outer = child(filter, NS.CALDAV, "comp-filter");
		if (outer && child(outer, NS.CALDAV, "is-not-defined")) return [];
		const inner = child(outer, NS.CALDAV, "comp-filter");
		const name = (inner?.attrs.name ?? "").toUpperCase();
		const where = ["collection_id = ?"];
		const args: (string | number)[] = [col.id];
		if (inner && child(inner, NS.CALDAV, "is-not-defined")) {
			// Objects without that component (RFC 4791 section 9.7.1); a time-range doesn't apply.
			where.push("component != ?");
			args.push(name);
			return this.store.all<DavObject>(
				`SELECT ${OBJ} FROM dav_object WHERE ${where.join(" AND ")} ORDER BY name`,
				...args,
			);
		}
		const range = readRange(child(inner, NS.CALDAV, "time-range"));
		if (name) {
			where.push("component = ?");
			args.push(name);
		}
		// Conservative: a row whose bounds predate BOUNDS_VERSION, an object ending exactly at the
		// range start (a zero-length instance there matches) and one starting exactly at the range
		// end (a VTODO with only DUE matches there, RFC 4791 section 9.9), pass to calendarFilter.
		if (range?.to != null) {
			where.push("(start_at IS NULL OR start_at <= ? OR bounds_v < ?)");
			args.push(range.to, BOUNDS_VERSION);
		}
		if (range?.from != null) {
			where.push("(end_at IS NULL OR end_at >= ? OR bounds_v < ?)");
			args.push(range.from, BOUNDS_VERSION);
		}
		return this.store.all<DavObject>(
			`SELECT ${OBJ} FROM dav_object WHERE ${where.join(" AND ")} ORDER BY name`,
			...args,
		);
	}

	private object(col: Collection, name: string): DavObject | undefined {
		return this.store.one<DavObject>(
			`SELECT ${OBJ} FROM dav_object WHERE collection_id = ? AND name = ?`,
			col.id,
			name,
		);
	}

	private propfind(target: Target, req: DavRequest): DavResponse {
		const root = req.body.trim() ? parseXml(req.body) : null;
		const wanted = this.requested(root);
		const depth = req.headers.depth ?? "1";
		if (depth !== "0" && depth !== "1") return davError(403, NS.DAV, "propfind-finite-depth");
		const out: string[] = [];
		switch (target.type) {
			case "root":
			case "principal":
				out.push(
					this.propResponse(
						target.type === "root" ? `${this.base}/` : this.principal,
						this.props(target),
						wanted,
					),
				);
				break;
			case "home":
				out.push(this.propResponse(this.home(target.kind), this.props(target), wanted));
				if (depth === "1")
					for (const col of this.collections(target.kind))
						out.push(
							this.propResponse(
								this.colPath(col),
								this.props({
									type: "collection",
									kind: col.kind,
									slug: col.slug,
									col,
								}),
								wanted,
							),
						);
				break;
			case "collection":
				if (!target.col) return respond(404);
				out.push(this.propResponse(this.colPath(target.col), this.props(target), wanted));
				if (depth === "1")
					for (const o of this.objects(target.col))
						out.push(this.objectResponse(target.col, o, wanted));
				break;
			case "object": {
				const o = target.col && this.object(target.col, target.name);
				if (!o || !target.col) return respond(404);
				out.push(this.objectResponse(target.col, o, wanted));
				break;
			}
			case "schedule":
				out.push(
					this.propResponse(`${this.home("calendar")}${target.box}/`, this.props(target), wanted),
				);
				break;
		}
		return multistatus(out);
	}

	private proppatch(target: Target, req: DavRequest): DavResponse {
		if (target.type !== "collection" || !target.col)
			return respond(target.type === "collection" ? 404 : 403);
		if (!matchHeaders(req.headers, null)) return respond(412);
		const col = target.col;
		const spec = KINDS[col.kind];
		const root = parseXml(req.body);
		const results: { k: string; ok: boolean }[] = [];
		const updates: {
			display_name?: string;
			description?: string;
			color?: string | null;
		} = {};
		for (const action of root.children) {
			const remove = action.ns === NS.DAV && action.name === "remove";
			for (const p of child(action, NS.DAV, "prop")?.children ?? []) {
				const k = key(p.ns, p.name);
				if (k === key(NS.DAV, "displayname"))
					updates.display_name = remove ? col.slug : p.text.trim();
				else if (k === key(spec.ns, spec.descriptionProp))
					updates.description = remove ? "" : p.text;
				else if (col.kind === "calendar" && k === key(NS.APPLE, "calendar-color"))
					updates.color = remove ? null : p.text.trim().slice(0, 32);
				else {
					results.push({ k, ok: false });
					continue;
				}
				results.push({ k, ok: true });
			}
		}
		// PROPPATCH is atomic (RFC 4918 section 9.2): one refused property refuses them all.
		const failed = results.some((r) => !r.ok);
		const stats = results
			.map((r) => {
				const status = !r.ok ? "403 Forbidden" : failed ? "424 Failed Dependency" : "200 OK";
				return `<d:propstat><d:prop>${tag(r.k, null)}</d:prop><d:status>HTTP/1.1 ${status}</d:status></d:propstat>`;
			})
			.join("");
		if (!failed && Object.keys(updates).length)
			this.store.tx(() => {
				const seq = this.store.change(spec.collectionType, col.id, "u");
				this.store.run(
					"UPDATE dav_collection SET display_name = ?, description = ?, color = ?, seq = ? WHERE id = ?",
					(updates.display_name ?? col.display_name).slice(0, 255),
					(updates.description ?? col.description).slice(0, 2000),
					updates.color !== undefined ? updates.color : col.color,
					seq,
					col.id,
				);
			});
		return multistatus([
			`<d:response><d:href>${href(this.colPath(col))}</d:href>${stats}</d:response>`,
		]);
	}

	private mkcol(target: Target, req: DavRequest): DavResponse {
		if (target.type !== "collection") return respond(405);
		// Evaluated before the existence check, so If-None-Match: * on an existing collection is
		// a 412, not a 405 (RFC 9110 section 13.2.2).
		if (!matchHeaders(req.headers, target.col ? null : undefined)) return respond(412);
		if (target.col) return respond(405);
		const kind = target.kind;
		const spec = KINDS[kind];
		if (req.method === "MKCALENDAR" && kind !== "calendar") return respond(403);
		if (!SLUG.test(target.slug) || /^\.{1,2}$/.test(target.slug)) return respond(403);
		const count = this.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM dav_collection")?.n ?? 0;
		if (count >= MAX_COLLECTIONS) return respond(507);
		let displayName = target.slug;
		let description = "";
		let color: string | undefined;
		let components = kind === "calendar" ? DEFAULT_COMPONENTS : undefined;
		if (req.body.trim()) {
			const root = parseXml(req.body);
			const prop = child(child(root, NS.DAV, "set"), NS.DAV, "prop");
			const rt = child(prop, NS.DAV, "resourcetype");
			if (req.method === "MKCOL" && !(rt && child(rt, spec.ns, kind)))
				return davError(403, NS.DAV, "valid-resourcetype");
			displayName = child(prop, NS.DAV, "displayname")?.text.trim() || displayName;
			description = child(prop, spec.ns, spec.descriptionProp)?.text ?? "";
			color = child(prop, NS.APPLE, "calendar-color")?.text.trim().slice(0, 32);
			const comps = children(
				child(prop, NS.CALDAV, "supported-calendar-component-set"),
				NS.CALDAV,
				"comp",
			)
				.map((c) => (c.attrs.name ?? "").toUpperCase())
				.filter((c) => ["VEVENT", "VTODO", "VJOURNAL"].includes(c));
			if (comps.length) components = comps.join(",");
		} else if (req.method === "MKCOL") {
			return davError(403, NS.DAV, "valid-resourcetype");
		}
		this.store.tx(() =>
			this.createCollection(kind, target.slug, {
				displayName,
				description,
				...(color ? { color } : {}),
				...(components ? { components } : {}),
			}),
		);
		return respond(201);
	}

	private get(target: Target, head: boolean): DavResponse {
		if (target.type === "collection") return respond(target.col ? 200 : 404);
		if (target.type !== "object") return respond(405);
		const o = target.col && this.object(target.col, target.name);
		if (!o) return respond(404);
		return respond(200, head ? "" : o.data, {
			"content-type": KINDS[target.kind].contentType,
			etag: this.etag(o),
			"last-modified": new Date(o.updated).toUTCString(),
		});
	}

	private put(target: Target, req: DavRequest): DavResponse {
		if (target.type !== "object") return respond(405);
		if (!target.col) return respond(409);
		const col = target.col;
		if (col.feed_id) return respond(403, FEED_READ_ONLY);
		if (col.mirror_readonly) return respond(403, "This Google calendar is view only.");
		const spec = KINDS[col.kind];
		if (!OBJECT_NAME.test(target.name) || /^\.{1,2}$/.test(target.name)) return respond(403);
		if (new TextEncoder().encode(req.body).length > MAX_RESOURCE_BYTES)
			return davError(403, spec.ns, "max-resource-size");
		const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
		const dataError =
			col.kind === "calendar" ? "supported-calendar-data" : "supported-address-data";
		if (!spec.contentTypes.includes(type)) return davError(403, spec.ns, dataError);
		let uid: string;
		let fields: {
			component: string | null;
			start: number | null;
			end: number | null;
		} = {
			component: null,
			start: null,
			end: null,
		};
		if (col.kind === "calendar") {
			const info = readICal(req.body);
			if (typeof info === "string") return davError(403, NS.CALDAV, "valid-calendar-data");
			if (!(col.components ?? DEFAULT_COMPONENTS).split(",").includes(info.component))
				return davError(403, NS.CALDAV, "supported-calendar-component");
			uid = info.uid;
			fields = { ...info, ...exactBounds(req.body, info) };
		} else {
			const info = readVCard(req.body);
			if (typeof info === "string") return davError(403, NS.CARDDAV, "valid-address-data");
			uid = info.uid;
		}
		const existing = this.object(col, target.name);
		if (!matchHeaders(req.headers, existing && this.etag(existing))) return respond(412);
		const clash = this.store.one<{ name: string }>(
			"SELECT name FROM dav_object WHERE collection_id = ? AND uid = ? AND name <> ?",
			col.id,
			uid,
			target.name,
		);
		if (clash)
			return davError(
				403,
				spec.ns,
				"no-uid-conflict",
				`<d:href>${href(this.colPath(col) + clash.name)}</d:href>`,
			);
		const now = Date.now();
		let data = req.body;
		let messages: ItipMessage[] = [];
		// While an event's messages are held, each write is compared with the event as it was
		// before the first held write (docs/extensions/calendar.md "Guest messages").
		const held = col.kind === "calendar" ? holdFor(this.store, uid) : undefined;
		const before = held ? held.base : (existing?.data ?? null);
		let mode: SendMode = "now";
		if (col.kind === "calendar") {
			mode = sendMode(req.headers["schedule-send"]);
			if (mode === "hold" && forcesSend(req.body, this.mine)) mode = "now";
			try {
				({ data, messages } = schedulePut(before, req.body, this.mine, now));
			} catch (e) {
				if (e instanceof TooManyAttendees)
					return davError(403, NS.CALDAV, "max-attendees-per-instance");
				// Unreadable for scheduling: store as sent and schedule nothing.
			}
		}
		const seq = this.store.tx(() => {
			if (mode === "hold") hold(this.store, uid, before, now);
			else {
				if (held) dropHold(this.store, uid);
				if (mode === "now") queueItip(this.store, messages, now);
			}
			const savedSeq = this.saveObject(col, target.name, uid, data, existing, fields, now);
			if (col.kind === "calendar") enqueueGooglePush(this.store, col.id, uid, savedSeq, false, now);
			return savedSeq;
		});
		// RFC 6638 section 3.2.3: no ETag when the stored data differs from what was sent.
		return respond(existing ? 204 : 201, "", data === req.body ? { etag: this.etag({ seq }) } : {});
	}

	/** Inserts or replaces one object and bumps its collection. Call inside a tx. */
	private saveObject(
		col: Collection,
		name: string,
		uid: string,
		data: string,
		existing: DavObject | undefined,
		fields: {
			component: string | null;
			start: number | null;
			end: number | null;
		},
		now: number,
	): number {
		const spec = KINDS[col.kind];
		const id = existing?.id ?? newId(spec.idPrefix);
		const s = this.store.change(spec.objectType, id, existing ? "u" : "c");
		if (existing)
			this.store.run(
				"UPDATE dav_object SET uid = ?, data = ?, seq = ?, updated = ?, component = ?, start_at = ?, end_at = ?, bounds_v = ? WHERE id = ?",
				uid,
				data,
				s,
				now,
				fields.component,
				fields.start,
				fields.end,
				BOUNDS_VERSION,
				id,
			);
		else {
			this.store.run(
				"INSERT INTO dav_object (id, collection_id, name, uid, data, seq, updated, component, start_at, end_at, bounds_v) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				id,
				col.id,
				name,
				uid,
				data,
				s,
				now,
				fields.component,
				fields.start,
				fields.end,
				BOUNDS_VERSION,
			);
			this.store.run("DELETE FROM dav_gone WHERE collection_id = ? AND name = ?", col.id, name);
		}
		if (col.kind === "addressbook") {
			this.store.run("DELETE FROM contact_email WHERE dav_object_id = ?", id);
			for (const addr of extractVCardEmails(data)) {
				this.store.run(
					"INSERT OR IGNORE INTO contact_email (dav_object_id, address) VALUES (?, ?)",
					id,
					addr,
				);
			}
		}
		if (col.kind === "calendar")
			scheduleEventAlert(
				this.store,
				id,
				fields.component === "VEVENT" && (!col.feed_id || col.feed_alerts === 1) ? data : null,
				this.mine,
				now,
			);
		if (col.kind === "calendar") touchSyncRules(this.store, col.id, now);
		this.store.run("UPDATE dav_collection SET seq = ? WHERE id = ?", s, col.id);
		return s;
	}

	private destroyObject(col: Collection, o: DavObject): number {
		const type = KINDS[col.kind].objectType;
		const seq = this.store.change(type, o.id, "d");
		this.store.tombstone(type, o.id, null, seq);
		if (col.kind === "addressbook") {
			this.store.run("DELETE FROM contact_email WHERE dav_object_id = ?", o.id);
		}
		this.store.run("DELETE FROM dav_object WHERE id = ?", o.id);
		this.store.run("DELETE FROM event_alert WHERE object_id = ?", o.id);
		this.store.run(
			"INSERT OR REPLACE INTO dav_gone (collection_id, name, seq) VALUES (?, ?, ?)",
			col.id,
			o.name,
			seq,
		);
		if (col.kind === "calendar") touchSyncRules(this.store, col.id, Date.now());
		return seq;
	}

	/**
	 * Implicit scheduling for a deleted calendar object: queues, holds or skips its messages as
	 * `Schedule-Send` asks. Call inside a tx.
	 */
	private scheduleGone(col: Collection, o: DavObject, req: DavRequest, now: number): void {
		if (col.kind !== "calendar") return;
		const mode = sendMode(req.headers["schedule-send"]);
		const reply = req.headers["schedule-reply"]?.trim().toUpperCase() !== "F";
		const uid = this.store.one<{ uid: string }>(
			"SELECT uid FROM dav_object WHERE id = ?",
			o.id,
		)?.uid;
		if (uid === undefined) return;
		const held = holdFor(this.store, uid);
		const before = held ? held.base : o.data;
		if (mode === "hold") {
			hold(this.store, uid, before, now, reply);
			return;
		}
		if (held) dropHold(this.store, uid);
		if (mode === "none" || before === null) return;
		try {
			queueItip(this.store, scheduleDelete(before, this.mine, now, reply), now);
		} catch {
			// Unreadable for scheduling: nothing to send.
		}
	}

	private delete(target: Target, req: DavRequest): DavResponse {
		if (target.type === "object") {
			const o = target.col && this.object(target.col, target.name);
			if (!o || !target.col) return respond(404);
			if (target.col.feed_id) return respond(403, FEED_READ_ONLY);
			if (target.col.mirror_readonly) return respond(403, "This Google calendar is view only.");
			if (!matchHeaders(req.headers, this.etag(o))) return respond(412);
			const col = target.col;
			const uid = this.store.one<{ uid: string }>(
				"SELECT uid FROM dav_object WHERE id = ?",
				o.id,
			)?.uid;
			this.store.tx(() => {
				this.scheduleGone(col, o, req, Date.now());
				const seq = this.destroyObject(col, o);
				this.store.run("UPDATE dav_collection SET seq = ? WHERE id = ?", seq, col.id);
				if (col.kind === "calendar" && uid) enqueueGooglePush(this.store, col.id, uid, seq, true);
			});
			return respond(204);
		}
		if (target.type === "collection") {
			const col = target.col;
			if (!col) return respond(404);
			if (col.feed_id) return respond(403, "Destroy its CalendarFeed to remove this calendar.");
			if (col.mirror_readonly)
				return respond(403, "Unlink this Google calendar before deleting it.");
			if (!matchHeaders(req.headers, null)) return respond(412);
			this.store.tx(() => {
				for (const o of this.objects(col)) {
					this.scheduleGone(col, o, req, Date.now());
					this.destroyObject(col, o);
				}
				const type = KINDS[col.kind].collectionType;
				const seq = this.store.change(type, col.id, "d");
				this.store.tombstone(type, col.id, null, seq);
				this.store.run("DELETE FROM dav_gone WHERE collection_id = ?", col.id);
				forgetCalendar(this.store, col.id);
				this.store.run("DELETE FROM dav_collection WHERE id = ?", col.id);
			});
			return respond(204);
		}
		return respond(403);
	}

	// ---------------------------------------------------------------------------------------
	// Subscribed feeds (src/dav/feed.ts). Call each inside a tx.

	/** Creates the read-only collection a CalendarFeed fills. Returns its path. */
	createFeedCollection(feedId: string, name: string, color: string | null): string | null {
		const count = this.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM dav_collection")?.n ?? 0;
		if (count >= MAX_COLLECTIONS) return null;
		const slug = `feed-${feedId}`.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64);
		this.createCollection("calendar", slug, {
			displayName: name,
			...(color ? { color } : {}),
			components: "VEVENT",
			feedId,
		});
		return this.colPath({ kind: "calendar", slug });
	}

	private feedCollection(feedId: string): Collection | undefined {
		return this.store.one<Collection>(
			`SELECT ${COLS} FROM dav_collection WHERE feed_id = ?`,
			feedId,
		);
	}

	/** Removes a feed's collection, tombstoning its events. Nothing is sent to anyone. */
	destroyFeedCollection(feedId: string): void {
		const col = this.feedCollection(feedId);
		if (!col) return;
		for (const o of this.objects(col)) this.destroyObject(col, o);
		const seq = this.store.change("Calendar", col.id, "d");
		this.store.tombstone("Calendar", col.id, null, seq);
		this.store.run("DELETE FROM dav_gone WHERE collection_id = ?", col.id);
		forgetCalendar(this.store, col.id);
		this.store.run("DELETE FROM dav_collection WHERE id = ?", col.id);
	}

	/** Whether the feed's events raise alerts. */
	setFeedAlerts(feedId: string, alerts: boolean): void {
		this.store.run(
			"UPDATE dav_collection SET feed_alerts = ? WHERE feed_id = ?",
			alerts ? 1 : 0,
			feedId,
		);
		if (alerts) {
			this.store.run("DELETE FROM job WHERE kind = 'event-alert-rebuild' AND state = 'pending'");
			this.store.enqueueJob("event-alert-rebuild", Date.now(), { after: "" });
		} else
			this.store.run(
				"DELETE FROM event_alert WHERE object_id IN (SELECT o.id FROM dav_object o JOIN dav_collection c ON c.id = o.collection_id WHERE c.feed_id = ?)",
				feedId,
			);
	}

	/**
	 * Makes the feed's collection hold exactly `items` (one object per UID). `same` decides
	 * whether a stored object already says what the fetched one does. Never schedules. Returns
	 * the number of objects written or removed, and the number stored.
	 */
	syncFeed(
		feedId: string,
		items: { uid: string; data: string }[],
		same: (stored: string, fetched: string) => boolean,
		now = Date.now(),
	): { changed: number; count: number } {
		const col = this.feedCollection(feedId);
		if (!col) return { changed: 0, count: 0 };
		const stored = new Map(
			this.store
				.all<DavObject & { uid: string }>(
					`SELECT ${OBJ}, uid FROM dav_object WHERE collection_id = ?`,
					col.id,
				)
				.map((o) => [o.uid, o]),
		);
		let changed = 0;
		let count = 0;
		const seen = new Set<string>();
		for (const item of items) {
			if (seen.has(item.uid)) continue;
			const info = readICal(item.data);
			if (typeof info === "string" || info.component !== "VEVENT" || info.uid !== item.uid)
				continue;
			if (new TextEncoder().encode(item.data).length > MAX_RESOURCE_BYTES) continue;
			seen.add(item.uid);
			count++;
			const existing = stored.get(item.uid);
			if (existing && same(existing.data, item.data)) continue;
			let name = existing?.name ?? objectName(item.uid);
			if (!existing && this.object(col, name)) name = `${newId("v")}.ics`;
			const fields = { ...info, ...exactBounds(item.data, info) };
			this.saveObject(col, name, item.uid, item.data, existing, fields, now);
			changed++;
		}
		for (const [uid, o] of stored)
			if (!seen.has(uid)) {
				const seq = this.destroyObject(col, o);
				this.store.run("UPDATE dav_collection SET seq = ? WHERE id = ?", seq, col.id);
				changed++;
			}
		return { changed, count };
	}

	/**
	 * Creates a plain calendar on this server (admin page). Call inside a tx. Returns its id, or null
	 * at the collection limit.
	 */
	createServerCalendar(name: string, color: string | null): string | null {
		this.ensureDefaults();
		const count = this.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM dav_collection")?.n ?? 0;
		if (count >= MAX_COLLECTIONS) return null;
		const base =
			name
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-+|-+$/g, "")
				.slice(0, 48) || "calendar";
		let slug = base;
		for (let n = 2; this.collection("calendar", slug); n++) slug = `${base}-${n}`;
		this.createCollection("calendar", slug, {
			displayName: name,
			...(color ? { color } : {}),
			components: "VEVENT",
		});
		return this.collection("calendar", slug)?.id ?? null;
	}

	/** Renames or recolors a calendar collection by id (admin page). Call inside a tx. */
	updateServerCalendar(
		id: string,
		patch: { name?: string; color?: string | null },
	): { id: string; name: string; color: string | null } | null {
		this.ensureDefaults();
		const col = this.store.one<Collection>(
			`SELECT ${COLS} FROM dav_collection WHERE id = ? AND kind = 'calendar'`,
			id,
		);
		if (!col) return null;
		const nextName = patch.name !== undefined ? patch.name : col.display_name;
		const nextColor = patch.color !== undefined ? patch.color : col.color;
		const seq = this.store.change("Calendar", col.id, "u");
		this.store.run(
			"UPDATE dav_collection SET display_name = ?, color = ?, seq = ? WHERE id = ?",
			nextName,
			nextColor,
			seq,
			col.id,
		);
		return { id: col.id, name: nextName, color: nextColor };
	}

	/**
	 * Deletes a plain server calendar by id (admin page). Refuses feeds, Google mirrors, and the
	 * last remaining plain server calendar. Call inside a tx.
	 */
	deleteServerCalendar(id: string): "deleted" | "notFound" | "managed" | "last" {
		this.ensureDefaults();
		const col = this.store.one<Collection>(
			`SELECT ${COLS} FROM dav_collection WHERE id = ? AND kind = 'calendar'`,
			id,
		);
		if (!col) return "notFound";
		if (
			col.feed_id ||
			col.mirror_readonly ||
			this.store.one("SELECT 1 AS x FROM google_cal_sync WHERE collection_id = ?", col.id)
		) {
			return "managed";
		}
		const serverCount =
			this.store.one<{ n: number }>(
				`SELECT COUNT(*) AS n FROM dav_collection c
				 WHERE c.kind = 'calendar' AND c.feed_id IS NULL
				   AND NOT EXISTS (SELECT 1 FROM google_cal_sync g WHERE g.collection_id = c.id)`,
			)?.n ?? 0;
		if (serverCount <= 1) return "last";
		for (const o of this.objects(col)) this.destroyObject(col, o);
		const seq = this.store.change("Calendar", col.id, "d");
		this.store.tombstone("Calendar", col.id, null, seq);
		this.store.run("DELETE FROM dav_gone WHERE collection_id = ?", col.id);
		forgetCalendar(this.store, col.id);
		this.store.run("DELETE FROM dav_collection WHERE id = ?", col.id);
		return "deleted";
	}

	// ---------------------------------------------------------------------------------------
	// Google Calendar sync helpers (src/dav/google-sync.ts). Call each inside a tx.

	/**
	 * Ensures a writable calendar collection exists for `slug`, updating its display name and color
	 */
	ensureGoogleCollection(slug: string, name: string, color: string | null): Collection | null {
		this.ensureDefaults();
		const existing = this.store.one<Collection>(
			`SELECT ${COLS} FROM dav_collection WHERE kind = 'calendar' AND slug = ?`,
			slug,
		);
		if (existing) {
			if (existing.feed_id) return null;
			const seq = this.store.change("Calendar", existing.id, "u");
			this.store.run(
				"UPDATE dav_collection SET display_name = ?, color = COALESCE(?, color), seq = ? WHERE id = ?",
				name,
				color,
				seq,
				existing.id,
			);
			return {
				...existing,
				display_name: name,
				color: color ?? existing.color,
				seq,
			};
		}
		const count = this.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM dav_collection")?.n ?? 0;
		if (count >= MAX_COLLECTIONS) return null;
		this.createCollection("calendar", slug, {
			displayName: name,
			...(color ? { color } : {}),
			components: "VEVENT",
		});
		return (
			this.store.one<Collection>(
				`SELECT ${COLS} FROM dav_collection WHERE kind = 'calendar' AND slug = ?`,
				slug,
			) ?? null
		);
	}

	/** Current stored ICS for `(collectionId, uid)`, or null. */
	getObjectDataByUid(collectionId: string, uid: string): string | null {
		return (
			this.store.one<{ data: string }>(
				"SELECT data FROM dav_object WHERE collection_id = ? AND uid = ?",
				collectionId,
				uid,
			)?.data ?? null
		);
	}

	/**
	 * One calendar's objects with an instance in `[from, to)`, expanded to UTC instances. A series
	 * past the instance limit comes back unexpanded and marked.
	 */
	collectionEvents(
		collectionId: string,
		from: number,
		to: number,
	): { name: string; ics: string; incomplete?: true }[] {
		const col = this.store.one<Collection>(
			`SELECT ${COLS} FROM dav_collection WHERE id = ? AND kind = 'calendar'`,
			collectionId,
		);
		if (!col) return [];
		const range = { from, to };
		const memo: ExpandMemo = new Map();
		const xml = parseXml(
			`<c:filter xmlns:c="${NS.CALDAV}"><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${utcIcal(from)}" end="${utcIcal(to)}"/></c:comp-filter></c:comp-filter></c:filter>`,
		);
		const filter = calendarFilter(xml, memo);
		const out: ReturnType<DavHandler["collectionEvents"]> = [];
		for (const o of this.candidates(col, xml).filter(filter)) {
			const item = { name: o.name };
			try {
				out.push({ ...item, ics: expandData(o.data, range, memo) });
			} catch (e) {
				if (!(e instanceof IncompleteExpansion)) throw e;
				out.push({ ...item, ics: o.data, incomplete: true });
			}
		}
		return out;
	}

	/**
	 * Stores one Google-synced VEVENT resource into `collectionId` without running iTIP scheduling
	 * (zero outbound guest emails, no 100-attendee cap rejection on legacy conference invites).
	 */
	upsertGoogleObject(
		collectionId: string,
		uid: string,
		data: string,
		now = Date.now(),
	): { seq: number; objectId: string } | null {
		const col = this.store.one<Collection>(
			`SELECT ${COLS} FROM dav_collection WHERE id = ? AND kind = 'calendar'`,
			collectionId,
		);
		if (!col || col.feed_id) return null;
		if (new TextEncoder().encode(data).length > MAX_RESOURCE_BYTES) return null;
		const info = readICal(data);
		if (typeof info === "string" || info.component !== "VEVENT") return null;
		const existing = this.store.one<DavObject>(
			`SELECT ${OBJ} FROM dav_object WHERE collection_id = ? AND uid = ?`,
			col.id,
			uid,
		);
		let name = existing?.name ?? objectName(uid);
		if (!existing && this.object(col, name)) name = `${newId("v")}.ics`;
		const fields = { ...info, ...exactBounds(data, info) };
		const seq = this.saveObject(col, name, uid, data, existing, fields, now);
		const saved = this.store.one<{ id: string }>(
			"SELECT id FROM dav_object WHERE collection_id = ? AND uid = ?",
			col.id,
			uid,
		);
		return saved ? { seq, objectId: saved.id } : null;
	}

	/** Tombstones a Google-synced event deleted on Google Calendar without sending iTIP. */
	deleteGoogleObject(collectionId: string, uid: string): boolean {
		const col = this.store.one<Collection>(
			`SELECT ${COLS} FROM dav_collection WHERE id = ? AND kind = 'calendar'`,
			collectionId,
		);
		if (!col || col.feed_id) return false;
		const existing = this.store.one<DavObject>(
			`SELECT ${OBJ} FROM dav_object WHERE collection_id = ? AND uid = ?`,
			col.id,
			uid,
		);
		if (!existing) return false;
		const seq = this.destroyObject(col, existing);
		this.store.run("UPDATE dav_collection SET seq = ? WHERE id = ?", seq, col.id);
		return true;
	}

	// ---------------------------------------------------------------------------------------
	// Agent helpers (MCP tools): the same rules as the DAV methods, without XML.

	/** Calendar objects with an instance in `[from, to)`, expanded to UTC instances. */
	events(
		from: number,
		to: number,
	): {
		calendar: string;
		name: string;
		etag: string;
		recurring: boolean;
		ics: string;
		incomplete?: true;
	}[] {
		this.ensureDefaults();
		const range = { from, to };
		const memo: ExpandMemo = new Map();
		const xml = parseXml(
			`<c:filter xmlns:c="${NS.CALDAV}"><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${utcIcal(from)}" end="${utcIcal(to)}"/></c:comp-filter></c:comp-filter></c:filter>`,
		);
		const filter = calendarFilter(xml, memo);
		const out: ReturnType<DavHandler["events"]> = [];
		for (const col of this.collections("calendar"))
			for (const o of this.candidates(col, xml).filter(filter)) {
				const recurring = recurs(o.data);
				const item = {
					calendar: col.slug,
					name: o.name,
					etag: this.etag(o),
					recurring,
				};
				try {
					out.push({ ...item, ics: expandData(o.data, range, memo) });
				} catch (e) {
					if (!(e instanceof IncompleteExpansion)) throw e;
					// Past the instance limit: the series comes back unexpanded and marked, alone.
					out.push({ ...item, ics: o.data, incomplete: true });
				}
			}
		return out;
	}

	/**
	 * Stored events whose title, place, notes or guests hold every word of `query`, with a start
	 * inside `[from, to)` when given (a recurring event by its first and last instance). Newest
	 * start first. Looks at 20,000 events at most.
	 */
	search(
		query: string,
		from: number | null,
		to: number | null,
		limit: number,
	): {
		calendar: string;
		name: string;
		uid: string;
		title: string;
		start: string | null;
		location: string | null;
		recurring: boolean;
	}[] {
		const words = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 10);
		if (!words.length) return [];
		const rows = this.store.all<{
			slug: string;
			name: string;
			uid: string;
			data: string;
		}>(
			`SELECT c.slug, o.name, o.uid, o.data FROM dav_object o
			 JOIN dav_collection c ON c.id = o.collection_id
			 WHERE c.kind = 'calendar' AND o.component = 'VEVENT'
			   AND (? IS NULL OR o.end_at IS NULL OR o.end_at > ?)
			   AND (? IS NULL OR o.start_at IS NULL OR o.start_at < ?)
			 ORDER BY o.start_at DESC, o.id LIMIT 20000`,
			from,
			from,
			to,
			to,
		);
		const out: ReturnType<DavHandler["search"]> = [];
		for (const r of rows) {
			const hit = matchEvent(r.data, words);
			if (!hit) continue;
			out.push({
				calendar: r.slug,
				name: r.name,
				uid: r.uid,
				...hit,
				recurring: recurs(r.data),
			});
			if (out.length >= limit) break;
		}
		return out;
	}

	/** Our calendar user addresses, lowercase. */
	get addresses(): Set<string> {
		return this.mine;
	}

	/** Sets our PARTSTAT on the event with this UID, which sends a REPLY (RFC 6638). */
	respond(uid: string, status: string): DavResponse {
		this.ensureDefaults();
		const found = this.store.one<{
			slug: string;
			name: string;
			data: string;
			seq: number;
		}>(
			"SELECT c.slug, o.name, o.data, o.seq FROM dav_object o JOIN dav_collection c ON c.id = o.collection_id WHERE c.kind = 'calendar' AND c.feed_id IS NULL AND o.uid = ? AND NOT EXISTS(SELECT 1 FROM google_cal_sync WHERE collection_id=c.id AND mode='read-only') LIMIT 1",
			uid,
		);
		if (!found) return respond(404, "no event with that UID on a calendar that can be written");
		const cal = parseCal(found.data);
		let hit = false;
		for (const c of cal.children)
			for (const p of c.props)
				if (p.name === "ATTENDEE" && this.mine.has(address(p.value) ?? "")) {
					setParam(p, "PARTSTAT", status);
					setParam(p, "RSVP", null);
					hit = true;
				}
		if (!hit) return respond(409, "none of our addresses is an attendee");
		return this.handle({
			method: "PUT",
			path: `${this.home("calendar")}${found.slug}/${found.name}`,
			headers: {
				"content-type": "text/calendar",
				"if-match": this.etag(found),
			},
			body: writeCal(cal),
		});
	}

	// ---------------------------------------------------------------------------------------
	// Incoming iMIP (RFC 6047)

	/**
	 * Applies an iTIP message that arrived by mail to our calendars and records it. `sender` must
	 * be an authenticated From address. Writes skip implicit scheduling: applying a message never
	 * sends one.
	 */
	applyItip(
		ics: string,
		sender: string,
		emailId: string | null,
		/** The Message-ID of that Email, linked from the event it creates or updates. */
		messageId: string | null = null,
	): { action: string; detail: string } {
		this.ensureDefaults();
		// A retried job finds the message it recorded the first time: the object, the revisions
		// and the record are written in one transaction, so applying twice is applying once.
		if (emailId) {
			const seen = this.store.one<{ state: string; detail: string }>(
				"SELECT state, detail FROM itip_message WHERE direction = 'in' AND email_id = ? LIMIT 1",
				emailId,
			);
			if (seen)
				return {
					action: seen.state === "ignored" ? "ignore" : "applied",
					detail: seen.detail,
				};
		}
		const now = Date.now();
		let uid = "";
		let method = "";
		let result: { action: string; detail: string } | null = null;
		let rev: { seq: number; dtstamp: string } | null = null;
		// Only bad calendar data ends here; a storage error propagates, so the job retries.
		const unreadable = (e: unknown): { action: "ignore"; detail: string } => {
			if (
				e instanceof CalendarSyntaxError ||
				e instanceof MailcoreError ||
				e instanceof TooManyAttendees
			)
				return { action: "ignore", detail: `unreadable: ${e.message}` };
			throw e;
		};
		try {
			// Unfolded and at the VCALENDAR level: a folded METHOD line still names the method.
			method = (prop(parseCal(ics), "METHOD")?.value ?? "").trim().toUpperCase();
			uid = itipUid(ics);
			rev = messageRevision(ics);
		} catch (e) {
			result = unreadable(e);
		}
		let write: (() => void) | null = null;
		if (!result) {
			const found = uid
				? this.store.one<DavObject & { collection_id: string }>(
						`SELECT o.${OBJ.split(", ").join(", o.")}, o.collection_id FROM dav_object o JOIN dav_collection c ON c.id = o.collection_id WHERE c.kind = 'calendar' AND c.feed_id IS NULL AND o.uid = ? ORDER BY EXISTS(SELECT 1 FROM google_cal_sync WHERE collection_id=c.id AND mode='read-only') LIMIT 1`,
						uid,
					)
				: undefined;
			const history = this.itipHistory(uid, sender.toLowerCase());
			let r: IncomingResult;
			try {
				r = applyIncoming(ics, sender.toLowerCase(), this.mine, found?.data ?? null, history);
			} catch (e) {
				r = unreadable(e);
			}
			result = r;
			if (r.action === "remember") write = () => this.keepRevisions(uid, sender, r.applied);
			else if (r.action !== "ignore") {
				// The event keeps the mail links it had, or gets one to the message that made it.
				const links = found ? mailLinks(found.data) : [];
				const data = withMailLinks(r.data, links.length || !messageId ? links : [messageId]);
				const info = readICal(data);
				if (typeof info === "string") result = { action: "ignore", detail: info };
				else {
					// A new event goes to `default`, or to the first calendar for its component when
					// `default` was deleted.
					const col = found
						? this.store.one<Collection>(
								`SELECT ${COLS} FROM dav_collection WHERE id = ?`,
								found.collection_id,
							)
						: this.inviteCalendar(info.component, true);
					if (!col) result = { action: "ignore", detail: "no calendar" };
					else if (col.mirror_readonly)
						result = { action: "ignore", detail: "view-only Google calendar" };
					else {
						let name = found?.name ?? objectName(uid);
						// Another object already has the name (a client chose it): never collide.
						if (!found && this.object(col, name)) name = `${newId("v")}.ics`;
						if (!found) result = { ...r, detail: `${r.detail} in ${col.slug}` };
						const fields = { ...info, ...exactBounds(data, info) };
						write = () => {
							const seq = this.saveObject(col, name, info.uid, data, found, fields, now);
							enqueueGooglePush(this.store, col.id, info.uid, seq, false, now);
							this.keepRevisions(uid, sender, r.applied);
						};
					}
				}
			}
		}
		const done = result;
		this.store.tx(() => {
			write?.();
			this.store.run(
				"INSERT INTO itip_message (id, direction, method, uid, sender, recipients, ics, state, detail, email_id, created_at, sequence, dtstamp) VALUES (?, 'in', ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?)",
				newId("i"),
				method,
				uid,
				sender.toLowerCase(),
				// An ignored message keeps only a pointer to its mail, not its calendar text.
				done.action === "ignore" ? "" : ics,
				done.action === "ignore" ? "ignored" : "applied",
				done.detail,
				emailId,
				now,
				rev?.seq ?? null,
				rev?.dtstamp ?? null,
			);
			// `calendarEvent` of that Email now has a value (docs/extensions/facts.md).
			if (emailId && this.store.one("SELECT 1 AS x FROM email WHERE id = ?", emailId))
				this.store.change("Email", emailId, "u");
		});
		return done;
	}

	/**
	 * Records applied CANCEL and REPLY revisions. A CANCEL is kept under its organizer (the sender),
	 * so one organizer's CANCEL never blocks another's invitation with the same UID.
	 */
	private keepRevisions(uid: string, sender: string, applied: Applied[]): void {
		for (const x of applied)
			this.store.run(
				`INSERT INTO itip_revision (uid, method, sender, rid, sequence, dtstamp) VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT (uid, method, sender, rid) DO UPDATE SET sequence = excluded.sequence, dtstamp = excluded.dtstamp
				WHERE excluded.sequence > sequence OR (excluded.sequence = sequence AND excluded.dtstamp > dtstamp)`,
				uid,
				x.method,
				sender.toLowerCase(),
				x.rid,
				x.rev.seq,
				x.rev.dtstamp,
			);
	}

	/** This organizer's CANCELs and this sender's REPLYs already applied to `uid`, per RECURRENCE-ID. */
	private itipHistory(uid: string, sender: string): History {
		const h: History = { cancels: new Map(), replies: new Map() };
		// CANCEL rows with an empty sender predate per-organizer rows; they still count.
		for (const r of this.store.all<{
			method: string;
			rid: string;
			seq: number;
			dtstamp: string;
		}>(
			"SELECT method, rid, sequence AS seq, dtstamp FROM itip_revision WHERE uid = ? AND (sender = ? OR (method = 'CANCEL' AND sender = '')) ORDER BY sender, rid",
			uid,
			sender,
		)) {
			// A legacy row and a per-organizer row may both name one RECURRENCE-ID: the newest wins.
			const map = r.method === "CANCEL" ? h.cancels : h.replies;
			const rev = { seq: r.seq, dtstamp: r.dtstamp };
			const have = map.get(r.rid);
			if (!have || older(have, rev)) map.set(r.rid, rev);
		}
		return h;
	}

	// ---------------------------------------------------------------------------------------
	// REPORT

	private report(target: Target, req: DavRequest): DavResponse {
		const root = parseXml(req.body);
		// Incoming invitations are applied to calendars directly, so the inbox stays empty.
		if (target.type === "schedule")
			return multistatus(
				[],
				root.name === "sync-collection"
					? `<d:sync-token>${SYNC_PREFIX}${target.box}</d:sync-token>`
					: "",
			);
		if (target.type !== "collection" || !target.col)
			return respond(target.type === "collection" ? 404 : 403);
		const col = target.col;
		const spec = KINDS[col.kind];
		const wanted = this.requested(root);
		if (root.ns === NS.DAV && root.name === "sync-collection")
			return this.syncCollection(col, root, wanted);
		if (root.ns !== spec.ns) return davError(403, NS.DAV, "supported-report");
		const data = child(child(root, NS.DAV, "prop"), spec.ns, spec.dataProp);
		if (child(data, NS.CALDAV, "limit-recurrence-set"))
			return respond(501, "CALDAV:limit-recurrence-set is not supported. Use CALDAV:expand.");
		const expandEl = child(data, NS.CALDAV, "expand");
		let expand: Range | null = null;
		if (expandEl) {
			expand = readRange(expandEl);
			if (!expand || expand.from === null || expand.to === null)
				return davError(403, NS.CALDAV, "valid-filter");
		}
		if (root.name === spec.multiget) {
			const prefix = this.colPath(col);
			const out: string[] = [];
			const hrefs = [...new Set(children(root, NS.DAV, "href").map((h) => h.text.trim()))];
			if (hrefs.length > MAX_MULTIGET) return respond(403, `at most ${MAX_MULTIGET} hrefs`);
			for (const text of hrefs) {
				const h = { text };
				let path = "";
				try {
					path = decodeURIComponent(h.text.replace(/^https?:\/\/[^/]+/, ""));
				} catch {
					// A malformed escape names nothing.
				}
				const name = path.startsWith(prefix) ? path.slice(prefix.length) : null;
				const o = name ? this.object(col, name) : undefined;
				out.push(
					o
						? this.objectResponse(col, o, wanted, expand)
						: statusResponse(escapeXml(h.text.trim()), "404 Not Found"),
				);
			}
			return multistatus(out);
		}
		if (root.name === spec.query) {
			const filter = child(root, spec.ns, "filter");
			let list = col.kind === "calendar" ? this.candidates(col, filter) : this.objects(col);
			// Keep the filter's expansions only when the response expands them too.
			const memo: ExpandMemo | undefined = expand ? new Map() : undefined;
			// The filter runs before the limit, so a limited answer holds only matches.
			if (col.kind === "calendar") list = list.filter(calendarFilter(filter, memo));
			else {
				try {
					const match = cardFilter(filter);
					list = list.filter((o) => match(o.data));
				} catch (e) {
					if (!(e instanceof UnsupportedFilter)) throw e;
					// RFC 6352 sections 8.3 and 10.5: an unsupported filter is refused, never ignored.
					return davError(
						403,
						NS.CARDDAV,
						/collation/.test(e.message) ? "supported-collation" : "supported-filter",
					);
				}
			}
			const limit = Number(child(child(root, spec.ns, "limit"), spec.ns, "nresults")?.text ?? 0);
			if (limit > 0) list = list.slice(0, limit);
			return multistatus(list.map((o) => this.objectResponse(col, o, wanted, expand, memo)));
		}
		return davError(403, NS.DAV, "supported-report");
	}

	/**
	 * RFC 4918 section 10.4: true when any list holds. An untagged list applies to the request
	 * URI, a tagged one to its resource. ETag conditions compare strongly; no lock is ever held,
	 * so a state token never matches.
	 */
	private ifHolds(lists: IfList[], requestPath: string): boolean {
		const etags = new Map<string, string | null>();
		const current = (resource: string | null): string | null => {
			let path = requestPath;
			if (resource !== null) {
				try {
					path = decodeURIComponent(new URL(resource, "http://x").pathname);
				} catch {
					return null;
				}
			}
			if (!etags.has(path)) {
				const t = this.resolve(path);
				const o = t.type === "object" && t.col ? this.object(t.col, t.name) : undefined;
				etags.set(path, o ? this.etag(o) : null);
			}
			return etags.get(path) ?? null;
		};
		return lists.some((l) =>
			l.conditions.every((c) => {
				const hit = c.etag !== undefined && c.etag === current(l.resource);
				return c.not ? !hit : hit;
			}),
		);
	}

	private syncCollection(col: Collection, root: XmlElement, wanted: string[] | null): DavResponse {
		const tokenText = child(root, NS.DAV, "sync-token")?.text.trim() ?? "";
		let since = 0;
		if (tokenText) {
			// <prefix><collection id>/<epoch>-<seq>: a token from a deleted collection, another
			// collection or epoch, or one this collection never issued is refused. dav_object and
			// dav_gone keep every seq, so change-log compaction loses nothing here.
			const rest = tokenText.startsWith(SYNC_PREFIX) ? tokenText.slice(SYNC_PREFIX.length) : "";
			const slash = rest.lastIndexOf("/");
			const seq =
				slash > 0 && rest.slice(0, slash) === col.id
					? this.store.parseState(rest.slice(slash + 1))
					: null;
			if (seq === null || seq > Math.max(col.seq, this.store.minSeq()))
				return davError(403, NS.DAV, "valid-sync-token");
			since = seq;
		}
		const out: string[] = [];
		for (const o of this.store.all<DavObject>(
			`SELECT ${OBJ} FROM dav_object WHERE collection_id = ? AND seq > ? ORDER BY seq`,
			col.id,
			since,
		))
			out.push(this.objectResponse(col, o, wanted));
		if (since > 0)
			for (const g of this.store.all<{ name: string }>(
				"SELECT name FROM dav_gone WHERE collection_id = ? AND seq > ?",
				col.id,
				since,
			))
				out.push(statusResponse(href(this.colPath(col) + g.name), "404 Not Found"));
		return multistatus(out, `<d:sync-token>${escapeXml(this.syncToken(col))}</d:sync-token>`);
	}
}

interface IfList {
	/** The tagged resource, or null for the request URI. */
	resource: string | null;
	/** All must hold. `etag` is unset for a state token. */
	conditions: { not: boolean; etag?: string }[];
}

const MAX_IF_LENGTH = 8192;

/**
 * Parses an `If` header (RFC 4918 section 10.4): untagged lists or tagged lists, of ETag and
 * state-token conditions. Null when malformed.
 */
export function parseIf(h: string): IfList[] | null {
	if (h.length > MAX_IF_LENGTH) return null;
	const out: IfList[] = [];
	let i = 0;
	let tagged: boolean | null = null;
	let resource: string | null = null;
	const ws = () => {
		while (h[i] === " " || h[i] === "\t") i++;
	};
	// A resource tag is an absolute URI or path, a state token an absolute URI (RFC 4918 sections
	// 10.4.2 and 10.4.3, RFC 3986 section 4.3), between angle brackets with nothing else: `<>`, or
	// one with whitespace inside, is malformed.
	const angle = (tag: boolean): string | null => {
		const end = h.indexOf(">", i);
		if (end < 0) return null;
		const v = h.slice(i + 1, end);
		i = end + 1;
		if (!/^[^\s\p{Cc}<>"{}|\\^`]+$/u.test(v)) return null;
		return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(v) || (tag && v.startsWith("/")) ? v : null;
	};
	ws();
	while (i < h.length) {
		if (h[i] === "<") {
			if (tagged === false) return null;
			tagged = true;
			resource = angle(true);
			if (resource === null) return null;
			ws();
			if (h[i] !== "(") return null;
			continue;
		}
		if (h[i] !== "(") return null;
		tagged ??= false;
		i++;
		const conditions: IfList["conditions"] = [];
		for (;;) {
			ws();
			if (h[i] === ")") {
				i++;
				break;
			}
			let not = false;
			if (/^not\b/i.test(h.slice(i, i + 4))) {
				not = true;
				i += 3;
				ws();
			}
			if (h[i] === "[") {
				const m = /^\[\s*((?:W\/)?"[^"]*")\s*\]/.exec(h.slice(i));
				if (!m) return null;
				conditions.push({ not, etag: m[1] as string });
				i += m[0].length;
			} else if (h[i] === "<") {
				if (angle(false) === null) return null;
				conditions.push({ not });
			} else return null;
		}
		if (!conditions.length) return null;
		out.push({ resource: tagged ? resource : null, conditions });
		ws();
	}
	return out.length ? out : null;
}

function utcIcal(ms: number): string {
	// Years 0000 to 9999: the range iCalendar text can hold.
	return utcStamp(Math.max(-62167219200000, Math.min(ms, 253402300799000)));
}

/**
 * A resource name for an event that arrived by mail. When the UID had to be changed to fit, a hash
 * of the full UID keeps two UIDs that clean up the same way apart.
 */
function objectName(uid: string): string {
	const safe = uid.replace(/[^A-Za-z0-9._@+~=-]/g, "_").slice(0, 150);
	if (!safe) return `${newId("v")}.ics`;
	if (safe === uid) return `${safe}.ics`;
	let h = 0x811c9dc5;
	for (let i = 0; i < uid.length; i++) h = Math.imul(h ^ uid.charCodeAt(i), 0x01000193) >>> 0;
	return `${safe.slice(0, 140)}-${h.toString(16).padStart(8, "0")}.ics`;
}

/** The bounds stored for calendar data, as saveObject computes them. Null when unreadable. */
function storedBounds(data: string): {
	start: number | null;
	end: number | null;
} {
	const info = readICal(data);
	return typeof info === "string" ? { start: null, end: null } : exactBounds(data, info);
}

/** Calendar rows one `davbounds` job looks at, the calendar data it may read, and its wall time. */
const REBUILD_BATCH = 200;
const REBUILD_BYTES = 8 * 1024 * 1024;
const REBUILD_MS = 5_000;

/**
 * Job `davbounds`: recomputes start_at and end_at of calendar rows older than BOUNDS_VERSION, in
 * id order after `after`, through the journaled store, and continues in a new job (payload
 * `{ after, v: BOUNDS_VERSION }`; a job of another `v` starts from the beginning) until none is
 * left. It lists ids first and reads one resource at a time, stopping at REBUILD_BYTES or
 * REBUILD_MS (after at least one). Until then calendar queries don't trust those rows' bounds
 * (candidates, calendarFilter).
 */
export function rebuildBounds(store: Store, after: string, budget = REBUILD_BYTES): void {
	const started = Date.now();
	const rows = store.all<{ id: string; n: number }>(
		`SELECT o.id, length(CAST(o.data AS BLOB)) AS n FROM dav_object o JOIN dav_collection c ON c.id = o.collection_id
		WHERE c.kind = 'calendar' AND o.bounds_v < ? AND o.id > ? ORDER BY o.id LIMIT ?`,
		BOUNDS_VERSION,
		after,
		REBUILD_BATCH,
	);
	let last = after;
	let bytes = 0;
	const done: { id: string; start: number | null; end: number | null }[] = [];
	for (const r of rows) {
		if (last !== after && (bytes + r.n > budget || Date.now() - started > REBUILD_MS)) break;
		bytes += r.n;
		last = r.id;
		const data = store.one<{ data: string }>(
			"SELECT data FROM dav_object WHERE id = ?",
			r.id,
		)?.data;
		if (data !== undefined) done.push({ id: r.id, ...storedBounds(data) });
	}
	store.tx(() => {
		for (const d of done)
			store.run(
				"UPDATE dav_object SET start_at = ?, end_at = ?, bounds_v = ? WHERE id = ? AND bounds_v < ?",
				d.start,
				d.end,
				BOUNDS_VERSION,
				d.id,
				BOUNDS_VERSION,
			);
		if (last !== after)
			store.enqueueJob("davbounds", Date.now(), {
				after: last,
				v: BOUNDS_VERSION,
			});
	});
}

/**
 * Time-zone-exact bounds from mailcore, falling back to the widened ones from readICal only when
 * mailcore can't read the object. An unknown bound from mailcore (a zone it can't follow, a series
 * it didn't reach the start of) stays unknown, so no query rules the object out. readICal leaves a
 * VTODO without DTSTART unbounded; mailcore bounds it by its DUE when every VTODO has DTSTART or
 * DUE (RFC 4791 section 9.9: one with neither, or only CREATED, can match any range).
 */
function exactBounds(
	data: string,
	rough: { start: number | null; end: number | null },
): { start: number | null; end: number | null } {
	if (rough.start === null && !todosTimed(data)) return rough;
	try {
		return icalBounds(data);
	} catch {
		return rough;
	}
}

/** True when the object has VTODOs and each has a DTSTART or a DUE. */
function todosTimed(data: string): boolean {
	let depth = 0;
	let inTodo = false;
	let timed = false;
	let todos = 0;
	for (const line of unfold(data)) {
		const u = line.toUpperCase();
		if (u.startsWith("BEGIN:")) {
			depth++;
			if (depth === 2) {
				inTodo = u.slice(6).trim() === "VTODO";
				timed = false;
			}
		} else if (u.startsWith("END:")) {
			if (depth === 2 && inTodo) {
				if (!timed) return false;
				todos++;
			}
			if (depth === 2) inTodo = false;
			depth--;
		} else if (depth === 2 && inTodo && /^(DTSTART|DUE)[;:]/.test(u)) timed = true;
	}
	return todos > 0;
}

interface Range {
	from: number | null;
	to: number | null;
}

function readRange(el: XmlElement | undefined): Range | null {
	if (!el) return null;
	const from = el.attrs.start ? (icalTime(el.attrs.start)?.ms ?? null) : null;
	const to = el.attrs.end ? (icalTime(el.attrs.end)?.ms ?? null) : null;
	if ((el.attrs.start && from === null) || (el.attrs.end && to === null)) return null;
	return { from, to };
}

/** The instance limit ended expansion inside the requested range. */
export class IncompleteExpansion extends Error {}

/**
 * CALDAV:expand (RFC 4791 section 9.6.5): one component per instance, in UTC. Throws
 * IncompleteExpansion rather than return a silently shortened series.
 */
function expandData(data: string, range: Range, memo?: ExpandMemo): string {
	let out: ReturnType<typeof icalExpand>;
	try {
		out =
			memo?.get(memoKey(data, range)) ??
			icalExpand(data, range.from ?? EARLIEST, range.to ?? Number.MAX_SAFE_INTEGER, true);
	} catch (e) {
		// A series mailcore refuses (a rule too costly to expand) isn't expanded: the master text
		// would read as a single instance. A single event is already its own expansion.
		if (recurs(data))
			throw new IncompleteExpansion(
				`recurrence can't be expanded: ${e instanceof Error ? e.message : String(e)}`,
			);
		return data;
	}
	if (!out.complete) throw new IncompleteExpansion("recurrence too long to expand in this range");
	return out.ics ?? data;
}

const RECURRING_ITEMS = new Set(["VEVENT", "VTODO", "VJOURNAL"]);

/** True when a VEVENT, VTODO or VJOURNAL has an RRULE or RDATE (a VTIMEZONE's don't count). */
export function recurs(data: string): boolean {
	if (!/RRULE|RDATE/i.test(data)) return false;
	let depth = 0;
	let inItem = false;
	for (const line of unfold(data)) {
		const u = line.toUpperCase();
		if (u.startsWith("BEGIN:")) {
			depth++;
			if (depth === 2) inItem = RECURRING_ITEMS.has(u.slice(6).trim());
		} else if (u.startsWith("END:")) {
			if (depth === 2) inItem = false;
			depth--;
		} else if (depth === 2 && inItem && /^(RRULE|RDATE)[;:]/.test(u)) return true;
	}
	return false;
}
/**
 * The VEVENTs, VTODOs and VJOURNALs of an object: how many, whether any has an EXDATE, and whether
 * any is a VTODO with DUE and no DTSTART.
 */
function itemShape(data: string): {
	items: number;
	exdate: boolean;
	dueOnly: boolean;
} {
	let depth = 0;
	let kind = "";
	let items = 0;
	let exdate = false;
	let dueOnly = false;
	let start = false;
	let due = false;
	for (const line of unfold(data)) {
		const u = line.toUpperCase();
		if (u.startsWith("BEGIN:")) {
			depth++;
			if (depth === 2) {
				kind = u.slice(6).trim();
				start = false;
				due = false;
			}
		} else if (u.startsWith("END:")) {
			if (depth === 2 && RECURRING_ITEMS.has(kind)) {
				items++;
				if (kind === "VTODO" && due && !start) dueOnly = true;
			}
			if (depth === 2) kind = "";
			depth--;
		} else if (depth === 2 && RECURRING_ITEMS.has(kind)) {
			if (/^EXDATE[;:]/.test(u)) exdate = true;
			else if (/^DTSTART[;:]/.test(u)) start = true;
			else if (/^DUE[;:]/.test(u)) due = true;
		}
	}
	return { items, exdate, dueOnly };
}

/** An open-ended range starts at the earliest time JS dates hold, not at 1970. */
const EARLIEST = -8_640_000_000_000_000;

/**
 * Expansions a filter already computed, with their text, so an expand over the same range reuses
 * them instead of expanding the series a second time. Per request.
 */
type ExpandMemo = Map<string, ReturnType<typeof icalExpand>>;

function memoKey(data: string, range: Range): string {
	return `${range.from ?? ""}|${range.to ?? ""}|${data}`;
}

/**
 * CALDAV:filter (RFC 4791 section 9.7): the component name and an optional time-range. Stored
 * bounds rule an object out cheaply; a recurring object that passes is expanded (section 9.9).
 * prop-filter and param-filter aren't evaluated, so the match is wider.
 */
function calendarFilter(
	filter: XmlElement | undefined,
	memo?: ExpandMemo,
): (o: DavObject) => boolean {
	const outer = child(filter, NS.CALDAV, "comp-filter");
	if (outer && child(outer, NS.CALDAV, "is-not-defined")) return () => false;
	const inner = child(outer, NS.CALDAV, "comp-filter");
	if (!inner) return () => true;
	const name = (inner.attrs.name ?? "").toUpperCase();
	// is-not-defined matches the objects without the component (RFC 4791 section 9.7.1).
	if (child(inner, NS.CALDAV, "is-not-defined")) return (o) => o.component !== name;
	const range = readRange(child(inner, NS.CALDAV, "time-range"));
	const from = range?.from ?? null;
	const to = range?.to ?? null;
	return (o) => {
		if (name && o.component !== name) return false;
		if (from === null && to === null) return true;
		const shape = itemShape(o.data);
		const b =
			o.bounds_v < BOUNDS_VERSION ? storedBounds(o.data) : { start: o.start_at, end: o.end_at };
		// A VTODO with only DUE matches a range ending at its DUE (RFC 4791 section 9.9).
		if (to !== null && b.start !== null && (shape.dueOnly ? b.start > to : b.start >= to))
			return false;
		if (from !== null && b.end !== null && b.end < from) return false;
		// An object ending at the range start matches only through a zero-length instance there
		// (RFC 4791 section 9.9): a single event that is one, or any component of a series or of
		// a set of overrides, so those are expanded.
		const edge = from !== null && b.end === from && b.start !== b.end;
		// Bounds alone decide only for one plain component: a series, overrides, an EXDATE (of a
		// single event's own DTSTART too) or a VTODO matched by its DUE are expanded.
		const plain = !recurs(o.data) && shape.items === 1 && !shape.exdate && !shape.dueOnly;
		if (plain && !edge) return true;
		try {
			const x = icalExpand(o.data, from ?? EARLIEST, to ?? Number.MAX_SAFE_INTEGER, !!memo);
			memo?.set(memoKey(o.data, { from, to }), x);
			// Past the instance limit the answer is unknown, so match (a wider result is allowed).
			return !x.complete || x.instances.length > 0;
		} catch {
			return true;
		}
	};
}
