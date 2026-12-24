// SPDX-License-Identifier: AGPL-3.0-only
// JMAP Mail (RFC 8621): Mailbox, Thread, Email and SearchSnippet.
import { blobFrom, blobKey, readBlob, splitPartBlobId, writeBlob } from "../account/blobs";
import {
	type AuthResults,
	IMPORT_AUTHSERV_LABEL,
	importedAuthResults,
	singleFrom,
	TRUSTED_AUTHSERV_ID,
	trustedAuthResults,
} from "../account/spam";
import type { Store } from "../account/store";
import { isDraftEdit } from "../household/activity-log";
import {
	hasKeyword,
	initialKeywords,
	memberCounts,
	projectMember,
	seenByAnyone,
	splitMemberUpdate,
	viewingMember,
	visibleMailbox,
} from "../household/member-state";
import {
	buildEmail,
	type DraftAttachment,
	type EmailAddress,
	MailcoreError,
	nestedPartCount,
	type ParsedEmail,
	type ParsedPart,
	parseEmail,
	parseEmailJson,
	partBodyValue,
	partBytes,
	partsBytes,
} from "../mailcore";
import { type LoginAnchor, loginAnchors } from "../push/links";
import {
	clearArchived,
	clearOwedEmail,
	clearReplyOwed,
	IMPORTANT,
	noteImportantChange,
	recordImportedTriage,
	runTriage,
	triageProperty,
} from "../triage";
import { enableImportedContext, inboxCandidate, queueInboxTriage } from "../triage/inbox";
import { type OrderCache, refreshOrderEligibility, saveOrder } from "../triage/orders";
import { captureEmailSnapshot, recordEmailUpdateSignals } from "../triage/signals";
import { base64, newId, ulid } from "../util/ids";
import { splitQuoted } from "../util/quote";
import { changesFor, checkIfInState } from "./changes";
import { InboxSplitFilter } from "./inbox-splits";
import { deleteObject, findObjects } from "./objects";
import { byParent, ParentReads, parentOf, tooLarge } from "./parents";
import {
	type Args,
	applyPatch,
	CORE_LIMITS,
	checkCollation,
	compareCollated,
	intArg,
	MethodError,
	own,
	paged,
	resultMap,
	type SetError,
	sortArgs,
} from "./protocol";
import {
	junkBefore,
	noteJunkChange,
	ownAddresses,
	sampleHamOnRead,
	sampleSharedRead,
} from "./spam";

export interface MailContext {
	triageUsing?: boolean;
	activityUsing?: boolean;
	contextualAIEnabled?: boolean;
	store: Store;
	bucket: R2Bucket;
	domain: string;
	/** Bundle ids a PushDevice may register (APNS_BUNDLE_IDS). Empty allows any well-formed id. */
	apnsBundleIds?: string[];
	requireEncryptedPush?: boolean;
	/** The OAuth grant of a device caller, recorded on the PushDevices it creates. */
	grantId?: string | null;
	/** Set by the household router, never by arguments in a JMAP request. */
	sharedPush?: { accountId: string; epoch: number };
	/** The send-as addresses: junk is never learned for them (spam.ts noteJunkChange). */
	allowedSenders?: string[];
	/**
	 * The `url` values of this request's CalendarFeed/set calls, sealed before it ran (hooks are
	 * synchronous). Absent when FEED_URL_KEY isn't set: feeds are off.
	 */
	feedSeals?: Map<string, string>;
	/** Called when a JMAP method enqueues a background job that needs the DO alarm armed. */
	scheduled?: () => void;
}

// ---------------------------------------------------------------------------------------------
// Shared helpers

export const DEFAULT_MAILBOXES: [string, string | null, number][] = [
	["Inbox", "inbox", 1],
	["Drafts", "drafts", 2],
	["Sent", "sent", 3],
	["Archive", "archive", 4],
	["Junk", "junk", 5],
	["Trash", "trash", 6],
];

export function ensureDefaultMailboxes(store: Store): void {
	if (store.one("SELECT 1 AS x FROM mailbox LIMIT 1")) return;
	for (const [name, role, order] of DEFAULT_MAILBOXES) {
		const id = newId("m");
		store.run(
			"INSERT INTO mailbox (id, name, role, sort_order) VALUES (?, ?, ?, ?)",
			id,
			name,
			role,
			order,
		);
		store.change("Mailbox", id, "c");
	}
}

export function mailboxByRole(store: Store, role: string): string | undefined {
	return store.one<{ id: string }>("SELECT id FROM mailbox WHERE role = ?", role)?.id;
}

function utc(ms: number | null | undefined): string | null {
	return ms === null || ms === undefined
		? null
		: new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function parseUtc(value: unknown): number | null {
	if (typeof value !== "string") return null;
	const t = Date.parse(value);
	return Number.isNaN(t) ? null : t;
}

const UTC_DATE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;

/**
 * A UTCDate (RFC 8620 section 1.4) in ms, or null when it isn't an RFC 3339 date-time in UTC
 * (uppercase `T`, offset `Z`) naming a real day and time. Date.parse rolls Feb 30 over to Mar 2,
 * so each component is checked first.
 */
export function utcDateMs(value: unknown): number | null {
	const m = typeof value === "string" ? UTC_DATE.exec(value) : null;
	if (!m) return null;
	const [y, mo, d, h, mi, sec] = m.slice(1).map(Number) as number[];
	const days = new Date(Date.UTC(y as number, mo as number, 0)).getUTCDate();
	if (!mo || (mo as number) > 12 || !d || (d as number) > days) return null;
	if ((h as number) > 23 || (mi as number) > 59 || (sec as number) > 59) return null;
	return parseUtc(value);
}

/** A create's `receivedAt` in ms: now when absent, null when it isn't a UTCDate (utcDateMs). */
function receivedAtOf(value: unknown): number | null {
	if (value === undefined || value === null) return Date.now();
	return utcDateMs(value);
}

/**
 * Checks an Email/set create's or Email/import's mailboxIds, keywords and receivedAt before any
 * blob is read or written. `$junk` and `$notjunk` together are refused (docs/extensions/spam.md).
 */
function newEmailError(store: Store, value: Args): SetError | null {
	if (!mailboxIdsFrom(store, value.mailboxIds))
		return { type: "invalidProperties", properties: ["mailboxIds"] };
	const keywords = keywordsFrom(value.keywords);
	if (keywords === null) return { type: "invalidProperties", properties: ["keywords"] };
	if (keywords.includes("$junk") && keywords.includes("$notjunk"))
		return {
			type: "invalidProperties",
			properties: ["keywords"],
			description: "$junk and $notjunk can't both be set",
		};
	if (receivedAtOf(value.receivedAt) === null)
		return { type: "invalidProperties", properties: ["receivedAt"] };
	return null;
}

function ids(value: unknown): string[] | null {
	return Array.isArray(value) && value.every((v) => typeof v === "string") ? value : null;
}

const MAX_GET = CORE_LIMITS.maxObjectsInGet;
/** Most message bytes one Email/get reads from R2 for body values and part headers. */
export const MAX_GET_BLOB_BYTES = 32_000_000;
/** Most stored-parse bytes one Email/get with body properties reads (the first message always). */
export const MAX_GET_PARSED_BYTES = 16_000_000;

/** UTF-8 bytes of `s` (what the parse budgets count), without encoding it. */
export function utf8Length(s: string): number {
	let n = 0;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c < 0x80) n += 1;
		else if (c < 0x800) n += 2;
		else if (c >= 0xd800 && c <= 0xdbff && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
			n += 4;
			i++;
		} else n += 3;
	}
	return n;
}

function getIds(store: Store, table: string, args: Args, idCol = "id"): string[] {
	if (args.ids === null || args.ids === undefined) {
		// Without ids every object is asked for, so the same limit applies (RFC 8620 section 5.1).
		const all = store
			.all<{ id: string }>(`SELECT ${idCol} AS id FROM ${table} LIMIT ?`, MAX_GET + 1)
			.map((r) => r.id);
		if (all.length > MAX_GET) throw new MethodError("requestTooLarge");
		return all;
	}
	const list = ids(args.ids);
	if (!list) throw new MethodError("invalidArguments", "ids");
	if (list.length > MAX_GET) throw new MethodError("requestTooLarge");
	return list;
}

function pick(obj: Args, properties: unknown): Args {
	if (!Array.isArray(properties)) return obj;
	const out: Args = { id: obj.id };
	for (const p of properties as string[]) if (p in obj) out[p] = obj[p];
	return out;
}

/** Ids of mailboxes with counts affected by these emails, to log Mailbox updates. */
function touchMailboxes(store: Store, mailboxIds: Iterable<string>): void {
	for (const id of new Set(mailboxIds)) store.change("Mailbox", id, "u");
}

// ---------------------------------------------------------------------------------------------
// Mailbox

function mailboxObject(
	store: Store,
	row: Record<string, string | number | null>,
	properties: unknown,
): Args {
	// Compute counts only when asked. Shared mail needs the requesting member's view.
	const wants = (p: string) => !Array.isArray(properties) || properties.includes(p);
	const counted = ["totalEmails", "unreadEmails", "totalThreads", "unreadThreads"].some(wants);
	const member = viewingMember(store);
	const counts = !counted
		? undefined
		: member
			? memberCounts(store, member, row.id as string, row.role)
			: store.one<{ te: number | null; ue: number | null; tt: number; ut: number | null }>(
					`SELECT SUM(emails) AS te, SUM(unread) AS ue, COUNT(*) AS tt, SUM(unread > 0) AS ut
				FROM mailbox_thread WHERE mailbox_id = ?`,
					row.id as string,
				);
	return {
		id: row.id,
		name: row.name,
		parentId: row.parent_id,
		role: row.role,
		sortOrder: row.sort_order,
		totalEmails: counts?.te ?? 0,
		unreadEmails: counts?.ue ?? 0,
		totalThreads: counts?.tt ?? 0,
		unreadThreads: counts?.ut ?? 0,
		myRights: {
			mayReadItems: true,
			mayAddItems: true,
			mayRemoveItems: true,
			maySetSeen: true,
			maySetKeywords: true,
			mayCreateChild: true,
			mayRename: row.role === null,
			mayDelete: row.role === null,
			maySubmit: true,
		},
		isSubscribed: row.is_subscribed === 1,
	};
}

export function mailboxGet(ctx: MailContext, args: Args): Args {
	const { store } = ctx;
	const wanted = getIds(store, "mailbox", args);
	const list: Args[] = [];
	const notFound: string[] = [];
	for (const id of wanted) {
		const row = store.one("SELECT * FROM mailbox WHERE id = ?", id);
		if (row) list.push(pick(mailboxObject(store, row, args.properties), args.properties));
		else notFound.push(id);
	}
	return { accountId: store.accountId, state: store.state("Mailbox"), list, notFound };
}

export function mailboxChanges(ctx: MailContext, args: Args): Args {
	return {
		accountId: ctx.store.accountId,
		...changesFor(ctx.store, "Mailbox", args),
		updatedProperties: null,
	};
}

export function mailboxQuery(ctx: MailContext, args: Args): Args {
	const { store } = ctx;
	const filter = (args.filter ?? {}) as Args;
	if (typeof filter !== "object" || Array.isArray(filter))
		throw new MethodError("invalidArguments", "filter");
	if ("operator" in filter) throw new MethodError("unsupportedFilter", "operator");
	const where: string[] = [];
	const params: (string | number | null)[] = [];
	const nullableId = (key: "parentId" | "role", column: string) => {
		if (!(key in filter)) return;
		const v = filter[key];
		if (v === null) where.push(`${column} IS NULL`);
		else if (typeof v === "string") {
			where.push(`${column} = ?`);
			params.push(v);
		} else throw new MethodError("invalidArguments", `filter ${key}`);
	};
	for (const key of Object.keys(filter))
		if (!["parentId", "name", "role", "hasAnyRole", "isSubscribed"].includes(key))
			throw new MethodError("unsupportedFilter", key);
	nullableId("parentId", "parent_id");
	if ("name" in filter) {
		if (typeof filter.name !== "string") throw new MethodError("invalidArguments", "filter name");
		where.push("name LIKE ? ESCAPE '\\'");
		params.push(`%${filter.name.replace(/[\\%_]/g, "\\$&")}%`);
	}
	nullableId("role", "role");
	if ("hasAnyRole" in filter) {
		if (typeof filter.hasAnyRole !== "boolean")
			throw new MethodError("invalidArguments", "filter hasAnyRole");
		where.push(filter.hasAnyRole ? "role IS NOT NULL" : "role IS NULL");
	}
	if ("isSubscribed" in filter) {
		if (typeof filter.isSubscribed !== "boolean")
			throw new MethodError("invalidArguments", "filter isSubscribed");
		where.push(filter.isSubscribed ? "is_subscribed = 1" : "is_subscribed = 0");
	}
	const sorts = sortArgs(args, ["sortOrder", "name"]);
	for (const k of ["sortAsTree", "filterAsTree"])
		if (args[k] !== undefined && args[k] !== null && typeof args[k] !== "boolean")
			throw new MethodError("invalidArguments", k);
	type Row = { id: string; parent_id: string | null; sort_order: number; name: string };
	const rows = store.all<Row>("SELECT id, parent_id, sort_order, name FROM mailbox");
	const byId = new Map(rows.map((r) => [r.id, r]));
	const matched = new Set(
		store
			.all<{ id: string }>(
				`SELECT id FROM mailbox ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`,
				...params,
			)
			.map((r) => r.id),
	);
	// filterAsTree: a mailbox matches only when all its ancestors match too (RFC 8621 section 2.3).
	const inTree = (r: Row): boolean => {
		for (let p = r.parent_id, depth = 0; p && depth <= MAX_MAILBOX_DEPTH; depth++) {
			if (!matched.has(p)) return false;
			p = byId.get(p)?.parent_id ?? null;
		}
		return true;
	};
	let result = rows.filter((r) => matched.has(r.id) && (args.filterAsTree !== true || inTree(r)));
	// Default order: sortOrder, then name.
	const comparators = sorts.length
		? sorts
		: [
				{ property: "sortOrder", isAscending: true, collation: null },
				{ property: "name", isAscending: true, collation: null },
			];
	const compare = (a: Row, b: Row): number => {
		for (const c of comparators) {
			let d: number;
			if (c.property === "sortOrder") d = a.sort_order - b.sort_order;
			else d = compareCollated(a.name, b.name, c.collation);
			if (d) return c.isAscending ? d : -d;
		}
		return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
	};
	result.sort(compare);
	if (args.sortAsTree === true) {
		// Each mailbox after its parent, siblings in sort order (RFC 8621 section 2.3). The walk
		// covers the whole tree, so with filterAsTree false a mailbox whose parent didn't match
		// still comes where the tree puts it; only the matched ones are emitted.
		const present = new Set(result.map((r) => r.id));
		const children = new Map<string | null, Row[]>();
		for (const r of [...rows].sort(compare)) {
			const key = r.parent_id && byId.has(r.parent_id) ? r.parent_id : null;
			children.set(key, [...(children.get(key) ?? []), r]);
		}
		const out: Row[] = [];
		const seen = new Set<string>();
		const walk = (parent: string | null, depth: number) => {
			if (depth > MAX_MAILBOX_DEPTH + 1) return;
			for (const r of children.get(parent) ?? []) {
				if (seen.has(r.id)) continue;
				seen.add(r.id);
				if (present.has(r.id)) out.push(r);
				walk(r.id, depth + 1);
			}
		};
		walk(null, 0);
		// A mailbox the walk can't reach (a parent cycle, too deep) still appears, last.
		for (const r of result) if (!seen.has(r.id)) out.push(r);
		result = out;
	}
	const page = paged(
		args,
		result.map((r) => r.id),
	);
	return {
		accountId: store.accountId,
		queryState: store.state("Mailbox"),
		canCalculateChanges: false,
		...page,
	};
}

/** maxMailboxDepth and maxSizeMailboxName in the session (src/jmap/routes.ts). */
export const MAX_MAILBOX_DEPTH = 10;
export const MAX_MAILBOX_NAME_BYTES = 255;
/** Most emails one Mailbox/set may remove with onDestroyRemoveEmails. */
export const MAX_DESTROY_REMOVE_EMAILS = 10_000;

const MAILBOX_WRITABLE = new Set(["name", "parentId", "sortOrder", "isSubscribed"]);

/** Depth of a mailbox: 1 at the top. Stops counting past the limit, so a cycle can't loop. */
function mailboxDepth(store: Store, id: string): number {
	let depth = 0;
	for (let cur: string | null = id; cur && depth <= MAX_MAILBOX_DEPTH + 1; depth++)
		cur =
			store.one<{ p: string | null }>("SELECT parent_id AS p FROM mailbox WHERE id = ?", cur)?.p ??
			null;
	return depth;
}

/** Levels below a mailbox, 0 for a leaf (bounded like mailboxDepth). */
function subtreeHeight(store: Store, id: string): number {
	return (
		store.one<{ h: number | null }>(
			// A SELECT on the outside: the journal reads a leading WITH as a write.
			`SELECT MAX(h) AS h FROM (WITH RECURSIVE sub(id, h) AS (
				SELECT id, 1 FROM mailbox WHERE parent_id = ?
				UNION ALL SELECT m.id, sub.h + 1 FROM mailbox m JOIN sub ON m.parent_id = sub.id
				WHERE sub.h <= ?
			) SELECT h FROM sub)`,
			id,
			MAX_MAILBOX_DEPTH,
		)?.h ?? 0
	);
}

function isAncestor(store: Store, ancestor: string, of: string): boolean {
	let cur: string | null = of;
	for (let i = 0; cur && i <= MAX_MAILBOX_DEPTH + 1; i++) {
		if (cur === ancestor) return true;
		cur =
			store.one<{ p: string | null }>("SELECT parent_id AS p FROM mailbox WHERE id = ?", cur)?.p ??
			null;
	}
	return false;
}

function nameOk(name: unknown): name is string {
	return (
		typeof name === "string" &&
		name.trim().length > 0 &&
		new TextEncoder().encode(name).length <= MAX_MAILBOX_NAME_BYTES &&
		!/\p{Cc}/u.test(name)
	);
}

/** Properties a Mailbox create or update may not carry (RFC 8621 section 2.5). */
function badMailboxProperties(value: Args, create: boolean): string[] {
	const bad: string[] = [];
	for (const [k, v] of Object.entries(value)) {
		if (MAILBOX_WRITABLE.has(k)) {
			if (k === "sortOrder" && (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0))
				bad.push(k);
			else if (k === "isSubscribed" && typeof v !== "boolean") bad.push(k);
			else if (k === "parentId" && v !== null && typeof v !== "string") bad.push(k);
			else if (k === "name" && !nameOk(v)) bad.push(k);
		} else if (!(create && k === "role" && v === null)) bad.push(k);
	}
	if (create && !("name" in value)) bad.push("name");
	return bad;
}

export function mailboxSet(ctx: MailContext, args: Args): Args {
	const { store } = ctx;
	checkIfInState(store, "Mailbox", args);
	const oldState = store.state("Mailbox");
	const created: Args = resultMap();
	const notCreated: Record<string, SetError> = resultMap();
	const updated: Args = resultMap();
	const notUpdated: Record<string, SetError> = resultMap();
	const destroyed: string[] = [];
	const notDestroyed: Record<string, SetError> = resultMap();
	// Creation ids of this call, so a parentId may name a mailbox created just before it.
	const local = new Map<string, string>();
	const resolve = (v: unknown) =>
		typeof v === "string" && v.startsWith("#") ? (local.get(v.slice(1)) ?? v) : v;
	let removed = 0;

	store.tx(() => {
		for (const [cid, value] of Object.entries((args.create ?? {}) as Record<string, Args>)) {
			const bad = badMailboxProperties(value, true);
			if (bad.length) {
				notCreated[cid] = { type: "invalidProperties", properties: bad };
				continue;
			}
			const parentId = (resolve(value.parentId) as string | null | undefined) ?? null;
			if (parentId !== null) {
				if (!store.one("SELECT 1 AS x FROM mailbox WHERE id = ?", parentId)) {
					notCreated[cid] = { type: "invalidProperties", properties: ["parentId"] };
					continue;
				}
				if (mailboxDepth(store, parentId) + 1 > MAX_MAILBOX_DEPTH) {
					notCreated[cid] = {
						type: "invalidProperties",
						properties: ["parentId"],
						description: `deeper than ${MAX_MAILBOX_DEPTH}`,
					};
					continue;
				}
			}
			const id = newId("m");
			store.run(
				"INSERT INTO mailbox (id, name, parent_id, sort_order, is_subscribed) VALUES (?, ?, ?, ?, ?)",
				id,
				value.name as string,
				parentId,
				typeof value.sortOrder === "number" ? value.sortOrder : 10,
				value.isSubscribed === false ? 0 : 1,
			);
			store.change("Mailbox", id, "c");
			local.set(cid, id);
			created[cid] = {
				id,
				role: null,
				...("sortOrder" in value ? {} : { sortOrder: 10 }),
				...("isSubscribed" in value ? {} : { isSubscribed: true }),
				totalEmails: 0,
				unreadEmails: 0,
				totalThreads: 0,
				unreadThreads: 0,
				myRights: mailboxObject(store, { id, role: null }, ["myRights"]).myRights,
			};
		}
		for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Args>)) {
			const row = store.one("SELECT * FROM mailbox WHERE id = ?", id);
			if (!row) {
				notUpdated[id] = { type: "notFound" };
				continue;
			}
			const bad = badMailboxProperties(patch, false);
			if ("name" in patch && row.role !== null && !bad.includes("name")) bad.push("name");
			if (bad.length) {
				notUpdated[id] = { type: "invalidProperties", properties: bad };
				continue;
			}
			if ("parentId" in patch) {
				const parentId = (resolve(patch.parentId) as string | null) ?? null;
				if (parentId !== null) {
					if (!store.one("SELECT 1 AS x FROM mailbox WHERE id = ?", parentId)) {
						notUpdated[id] = { type: "invalidProperties", properties: ["parentId"] };
						continue;
					}
					if (isAncestor(store, id, parentId)) {
						notUpdated[id] = {
							type: "invalidProperties",
							properties: ["parentId"],
							description: "a mailbox can't be inside itself",
						};
						continue;
					}
					if (mailboxDepth(store, parentId) + 1 + subtreeHeight(store, id) > MAX_MAILBOX_DEPTH) {
						notUpdated[id] = {
							type: "invalidProperties",
							properties: ["parentId"],
							description: `deeper than ${MAX_MAILBOX_DEPTH}`,
						};
						continue;
					}
				}
				store.run("UPDATE mailbox SET parent_id = ? WHERE id = ?", parentId, id);
			}
			if ("name" in patch)
				store.run("UPDATE mailbox SET name = ? WHERE id = ?", patch.name as string, id);
			if (typeof patch.sortOrder === "number")
				store.run("UPDATE mailbox SET sort_order = ? WHERE id = ?", patch.sortOrder, id);
			if (typeof patch.isSubscribed === "boolean")
				store.run(
					"UPDATE mailbox SET is_subscribed = ? WHERE id = ?",
					patch.isSubscribed ? 1 : 0,
					id,
				);
			store.change("Mailbox", id, "u");
			updated[id] = null;
		}
		for (const raw of ids(args.destroy) ?? []) {
			const id = resolve(raw) as string;
			const row = store.one("SELECT * FROM mailbox WHERE id = ?", id);
			if (!row) {
				notDestroyed[raw] = { type: "notFound" };
				continue;
			}
			if (row.role !== null) {
				notDestroyed[raw] = { type: "forbidden", description: "role mailboxes can't be destroyed" };
				continue;
			}
			if (store.one("SELECT 1 AS x FROM mailbox WHERE parent_id = ?", id)) {
				notDestroyed[raw] = { type: "mailboxHasChild" };
				continue;
			}
			// Counted with a bound, so a huge mailbox isn't read to be refused.
			const n =
				store.one<{ n: number }>(
					"SELECT COUNT(*) AS n FROM (SELECT 1 FROM email_mailbox WHERE mailbox_id = ? LIMIT ?)",
					id,
					MAX_DESTROY_REMOVE_EMAILS + 1,
				)?.n ?? 0;
			if (n && args.onDestroyRemoveEmails !== true) {
				notDestroyed[raw] = { type: "mailboxHasEmail" };
				continue;
			}
			if (removed + n > MAX_DESTROY_REMOVE_EMAILS) {
				notDestroyed[raw] = {
					type: "forbidden",
					description: `onDestroyRemoveEmails removes at most ${MAX_DESTROY_REMOVE_EMAILS} emails per call; move or destroy them in batches first`,
				};
				continue;
			}
			removed += n;
			const members = store.all<{ email_id: string }>(
				"SELECT email_id FROM email_mailbox WHERE mailbox_id = ?",
				id,
			);
			for (const { email_id } of members) {
				store.run("DELETE FROM email_mailbox WHERE email_id = ? AND mailbox_id = ?", email_id, id);
				if (!store.one("SELECT 1 AS x FROM email_mailbox WHERE email_id = ?", email_id)) {
					destroyEmailRow(store, email_id);
				} else {
					store.change("Email", email_id, "u");
				}
			}
			store.run("DELETE FROM mailbox WHERE id = ?", id);
			const seq = store.change("Mailbox", id, "d");
			store.tombstone("Mailbox", id, null, seq);
			destroyed.push(id);
		}
	});

	return {
		accountId: store.accountId,
		oldState,
		newState: store.state("Mailbox"),
		created,
		updated,
		destroyed,
		notCreated,
		notUpdated,
		notDestroyed,
	};
}

// ---------------------------------------------------------------------------------------------
// Thread

export function threadGet(ctx: MailContext, args: Args): Args {
	const { store } = ctx;
	const list: Args[] = [];
	const notFound: string[] = [];
	for (const id of getIds(store, "thread", args)) {
		const emails = store
			.all<{ id: string }>("SELECT id FROM email WHERE thread_id = ? ORDER BY received_at, id", id)
			.map((r) => r.id);
		if (emails.length) list.push({ id, emailIds: emails });
		else notFound.push(id);
	}
	return { accountId: store.accountId, state: store.state("Thread"), list, notFound };
}

export function threadChanges(ctx: MailContext, args: Args): Args {
	return { accountId: ctx.store.accountId, ...changesFor(ctx.store, "Thread", args) };
}

/**
 * Assigns a thread from Message-ID, In-Reply-To and References (RFC 8621 section 3). Threads are
 * never merged after assignment, so a late parent starts its own thread.
 */
function assignThread(store: Store, parsed: ParsedEmail): string {
	const own = parsed.messageId?.[0];
	const related = [...(parsed.inReplyTo ?? []), ...(parsed.references ?? [])];
	let threadId: string | undefined;
	for (const key of [own, ...related]) {
		if (!key) continue;
		threadId = store.one<{ thread_id: string }>(
			"SELECT thread_id FROM thread_key WHERE key = ?",
			key,
		)?.thread_id;
		if (threadId) break;
	}
	if (!threadId) {
		threadId = newId("t");
		store.run("INSERT INTO thread (id, created_at) VALUES (?, ?)", threadId, Date.now());
		store.change("Thread", threadId, "c");
	} else {
		store.change("Thread", threadId, "u");
	}
	for (const key of [own, ...related]) {
		if (key)
			store.run("INSERT OR IGNORE INTO thread_key (key, thread_id) VALUES (?, ?)", key, threadId);
	}
	return threadId;
}

// ---------------------------------------------------------------------------------------------
// Email storage

export interface NewEmail {
	blobId: string;
	receiptId: string | null;
	parsed: ParsedEmail;
	receivedAt: number;
	mailboxIds: string[];
	keywords: string[];
	draftReplaces?: string;
	/** Reuse a thread instead of assigning one (the final Sent copy). */
	threadId?: string;
	/** The actor whose Email/import made the email (`email.imported_by`). */
	importedBy?: string | null;
	contextualImport?: boolean;
}

function addrText(list: EmailAddress[] | null): string {
	return (list ?? []).map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)).join(", ");
}

/** MIME part IDs can have gaps. Only index names of real attachments, not inline logos. */
function indexFilenames(
	store: Store,
	rowid: number,
	parsed: Pick<ParsedEmail, "attachments" | "parts">,
): void {
	const ids = new Set(parsed.attachments);
	const names = parsed.parts
		.filter((p) => ids.has(p.partId) && p.disposition !== "inline" && p.name)
		.map((p) => p.name)
		.join("\n");
	if (names)
		store.run(
			"INSERT OR REPLACE INTO email_fts_names (rowid, filename) VALUES (?, ?)",
			rowid,
			names,
		);
}

/** Upgrade existing mail without reading R2 or disturbing the body index. */
export function backfillFilenames(store: Store, after: number): void {
	const batch = 64;
	store.tx(() => {
		const rows = store.all<{ r: number; parsed: string | null }>(
			`SELECT rowid AS r, CASE WHEN has_attachment THEN parsed END AS parsed
			 FROM email WHERE rowid > ? ORDER BY rowid LIMIT ?`,
			after,
			batch,
		);
		for (const row of rows) {
			if (row.parsed) indexFilenames(store, row.r, JSON.parse(row.parsed));
		}
		if (rows.length === batch)
			store.enqueueJob("index-filenames", Date.now(), { after: rows.at(-1)?.r });
	});
}

/**
 * Adds (or replaces) one Email's full-text entry. Each address header has its own column, so a
 * `to` filter never matches the sender. The index isn't journaled.
 */
export function indexEmail(store: Store, rowid: number | null, parsed: ParsedEmail): void {
	store.run(
		`INSERT OR REPLACE INTO email_fts (rowid, subject, body, from_addr, to_addr, cc_addr, bcc_addr)
		VALUES (?, ?, ?, ?, ?, ?, ?)`,
		rowid,
		parsed.subject ?? "",
		parsed.searchText,
		addrText(parsed.from),
		addrText(parsed.to),
		addrText(parsed.cc),
		addrText(parsed.bcc),
	);
	if (rowid !== null && parsed.hasAttachment) indexFilenames(store, rowid, parsed);
}

/** Inserts an Email. Must run inside a transaction. */
/**
 * The preview (RFC 8621 section 4.1.4) of the message's own words: its text without quoted reply
 * history (`src/util/quote.ts`), whitespace collapsed, at the parser's 256 characters. The parser's
 * preview when there is no history to cut.
 */
export function ownPreview(parsed: ParsedEmail): string {
	const split = parsed.searchText ? splitQuoted(parsed.searchText) : null;
	if (!split) return parsed.preview;
	return [...split.own.replace(/\s+/g, " ").trim()].slice(0, 256).join("");
}

export function insertEmail(store: Store, e: NewEmail): string {
	const id = newId("e");
	let threadId: string;
	if (e.threadId) {
		threadId = e.threadId;
		const exists = store.one("SELECT 1 AS x FROM thread WHERE id = ?", threadId);
		if (!exists)
			store.run("INSERT INTO thread (id, created_at) VALUES (?, ?)", threadId, Date.now());
		store.change("Thread", threadId, exists ? "u" : "c");
	} else {
		threadId = assignThread(store, e.parsed);
	}
	const { searchText: _searchText, ...stored } = e.parsed;
	stored.preview = ownPreview(e.parsed);
	store.run(
		`INSERT INTO email (id, blob_id, receipt_id, thread_id, size, received_at, sent_at, message_id,
			subject, from_addr, preview, has_attachment, parsed, imported_by, contextual_import)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id,
		e.blobId,
		e.receiptId,
		threadId,
		e.parsed.size,
		e.receivedAt,
		e.parsed.sentAt === null ? null : e.parsed.sentAt * 1000,
		e.parsed.messageId?.[0] ?? null,
		e.parsed.subject,
		addrText(e.parsed.from),
		stored.preview,
		e.parsed.hasAttachment ? 1 : 0,
		JSON.stringify(stored),
		e.importedBy ?? null,
		e.contextualImport === undefined ? null : Number(e.contextualImport),
	);
	const rowid = store.one<{ r: number }>("SELECT rowid AS r FROM email WHERE id = ?", id)?.r;
	indexEmail(store, rowid ?? null, e.parsed);
	for (const m of e.mailboxIds)
		store.run("INSERT INTO email_mailbox (email_id, mailbox_id) VALUES (?, ?)", id, m);
	for (const k of initialKeywords(store, id, e.keywords))
		store.run("INSERT INTO email_keyword (email_id, keyword) VALUES (?, ?)", id, k.toLowerCase());
	if (isDraftEdit(store, id, "c", e.draftReplaces)) store.draftEdit(id, "c", e.draftReplaces);
	else store.change("Email", id, "c");
	touchMailboxes(store, e.mailboxIds);
	return id;
}

/** Destroys an Email, writes its tombstone. Must run inside a transaction. */
export function destroyEmailRow(store: Store, id: string, draftReplacedBy?: unknown): boolean {
	const row = store.one<{ thread_id: string; receipt_id: string | null; r: number }>(
		"SELECT thread_id, receipt_id, rowid AS r FROM email WHERE id = ?",
		id,
	);
	if (!row) return false;
	const cleanup = isDraftEdit(store, id, "d", draftReplacedBy);
	const mailboxes = store.all<{ mailbox_id: string }>(
		"SELECT mailbox_id FROM email_mailbox WHERE email_id = ?",
		id,
	);
	store.run("DELETE FROM email_fts WHERE rowid = ?", row.r);
	store.run("DELETE FROM email_fts_names WHERE rowid = ?", row.r);
	store.run("DELETE FROM email_mailbox WHERE email_id = ?", id);
	store.run("DELETE FROM email_keyword WHERE email_id = ?", id);
	if (store.policy.shared) {
		if (
			store.one("SELECT 1 FROM shared_email_state WHERE email_id=? AND dismissed=1 LIMIT 1", id)
		) {
			const archive = mailboxByRole(store, "archive");
			if (archive) store.personalChange("Mailbox", archive);
		}
		store.run("DELETE FROM shared_email_state WHERE email_id=?", id);
	}
	saveOrder(store, id, null, "destroy");
	store.run("DELETE FROM email WHERE id = ?", id);
	store.run("DELETE FROM triage WHERE email_id = ?", id);
	store.run("DELETE FROM triage_shadow WHERE email_id = ?", id);
	clearOwedEmail(store, id);
	const seq = cleanup ? store.draftEdit(id, "d", draftReplacedBy) : store.change("Email", id, "d");
	store.tombstone("Email", id, row.receipt_id, seq);
	if (store.one("SELECT 1 AS x FROM email WHERE thread_id = ?", row.thread_id)) {
		store.change("Thread", row.thread_id, "u");
	} else {
		store.run("DELETE FROM thread WHERE id = ?", row.thread_id);
		store.run("DELETE FROM thread_key WHERE thread_id = ?", row.thread_id);
		store.change("Thread", row.thread_id, "d");
		clearReplyOwed(store, row.thread_id);
		// A Snooze names its thread; with the thread gone it could never return or be recreated.
		for (const s of findObjects(store, "Snooze", "threadId", row.thread_id))
			deleteObject(store, "Snooze", s.id as string);
	}
	touchMailboxes(
		store,
		mailboxes.map((m) => m.mailbox_id),
	);
	return true;
}

// ---------------------------------------------------------------------------------------------
// Email/get

const DEFAULT_EMAIL_PROPERTIES = [
	"id",
	"blobId",
	"threadId",
	"mailboxIds",
	"keywords",
	"size",
	"receivedAt",
	"messageId",
	"inReplyTo",
	"references",
	"sender",
	"from",
	"to",
	"cc",
	"bcc",
	"replyTo",
	"subject",
	"sentAt",
	"hasAttachment",
	"preview",
	"bodyValues",
	"textBody",
	"htmlBody",
	"attachments",
];

const DEFAULT_BODY_PROPERTIES = [
	"partId",
	"blobId",
	"size",
	"name",
	"type",
	"charset",
	"disposition",
	"cid",
	"language",
	"location",
];

/**
 * The blob id of part `partId` of the message stored under `blobId`. When the message is itself a
 * part of another (an imported `message/rfc822`, blob `<base>_<n>`), the part is named in the
 * parent's numbering: mailcore numbers a nested message's parts right after its `message/rfc822`
 * part, so the nested root is `n + 1` and its part k is `n + 1 + k`. Email/get uses that id only
 * for the parts nestedCount verifies, and names any other part k `<base>_<n>_<k>`
 * (src/account/blobs.ts splitPartBlobId).
 */
export function emailPartBlobId(blobId: string, partId: number): string {
	const own = splitPartBlobId(blobId);
	if (!own) return `${blobId}_${partId}`;
	// Capped at the u32 part ids blobs.ts accepts; no blob names that part either.
	return `${own.base}_${Math.min(own.partId + 1 + partId, 0xffffffff)}`;
}

/** A message's parts and each multipart's children, for bodyPart. */
interface PartTree {
	byId: Map<number, ParsedPart>;
	children: Map<number, ParsedPart[]>;
}

function partTree(parts: ParsedPart[]): PartTree {
	const byId = new Map(parts.map((p) => [p.partId, p]));
	const children = new Map<number, ParsedPart[]>();
	for (const p of parts)
		if (p.parentId !== null) children.set(p.parentId, [...(children.get(p.parentId) ?? []), p]);
	return { byId, children };
}

/** The blob id of a part of the email, or null when no blob id names that part alone. */
type PartBlobId = (partId: number) => string | null;

function bodyPart(
	blobId: PartBlobId,
	part: ParsedPart,
	raw: Uint8Array | null,
	properties: string[],
	tree: PartTree,
): Args {
	const out: Args = {};
	for (const p of properties) {
		switch (p) {
			case "partId":
				out.partId = part.isMultipart ? null : String(part.partId);
				break;
			case "blobId":
				out.blobId = part.isMultipart ? null : blobId(part.partId);
				break;
			case "size":
				out.size = part.size;
				break;
			case "name":
			case "type":
			case "charset":
			case "disposition":
			case "cid":
			case "language":
			case "location":
				out[p] = part[p];
				break;
			case "headers":
				out.headers = raw ? partHeaders(raw, part) : [];
				break;
			case "subParts":
				if (part.isMultipart) {
					out.subParts = (tree.children.get(part.partId) ?? []).map((c) =>
						bodyPart(blobId, c, raw, properties, tree),
					);
				}
				break;
			default:
				// header:{name}[:as{Form}][:all] of the part's own header fields (RFC 8621 4.1.4).
				if (p.startsWith("header:")) {
					const fields = raw
						? partHeaders(raw, part).map((h): [string, string] => [
								h.name,
								h.value.replace(/^[ \t]+|[\r\n]+$/g, ""),
							])
						: [];
					out[p] = headerProperty(fields, p);
				}
		}
	}
	return out;
}

function partHeaders(raw: Uint8Array, part: ParsedPart): { name: string; value: string }[] {
	const text = new TextDecoder().decode(raw.subarray(part.headerStart, part.bodyStart));
	const out: { name: string; value: string }[] = [];
	for (const line of text.split(/\r?\n(?![ \t])/)) {
		const i = line.indexOf(":");
		if (i > 0) out.push({ name: line.slice(0, i), value: line.slice(i + 1) });
	}
	return out;
}

type HeaderForm =
	| "Raw"
	| "Text"
	| "Addresses"
	| "GroupedAddresses"
	| "MessageIds"
	| "Date"
	| "URLs";
const HEADER_FORMS = new Set<string>([
	"Raw",
	"Text",
	"Addresses",
	"GroupedAddresses",
	"MessageIds",
	"Date",
	"URLs",
]);

/** header:{name}[:as{Form}][:all] (RFC 8621 section 4.1.3), or null when malformed. */
function headerSpec(property: string): { name: string; form: HeaderForm; all: boolean } | null {
	const parts = property.split(":");
	const name = (parts[1] ?? "").toLowerCase();
	if (!/^[\x21-\x39\x3b-\x7e]+$/.test(name) || parts.length > 4) return null;
	let form: HeaderForm = "Raw";
	let all = false;
	const rest = parts.slice(2);
	for (const [i, p] of rest.entries()) {
		if (p === "all" && i === rest.length - 1) all = true;
		else if (i === 0 && p.startsWith("as") && HEADER_FORMS.has(p.slice(2)))
			form = p.slice(2) as HeaderForm;
		else return null;
	}
	return { name, form, all };
}

type HeaderAddress = { name: string | null; email: string | undefined };

/**
 * `text` without its comments (RFC 5322 section 3.2.2): `(...)` outside quoted strings, nested,
 * with backslash escapes. Quoted strings are kept as they are.
 */
function stripComments(text: string): string {
	let out = "";
	let quoted = false;
	let depth = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i] as string;
		if (depth) {
			if (ch === "\\") i++;
			else if (ch === "(") depth++;
			else if (ch === ")") depth--;
		} else if (quoted) {
			out += ch;
			if (ch === "\\" && i + 1 < text.length) out += text[++i];
			else if (ch === '"') quoted = false;
		} else if (ch === "(") depth = 1;
		else {
			if (ch === '"') quoted = true;
			out += ch;
		}
	}
	return out;
}

/** A display name or group name: comments dropped, then one surrounding quoted string undone. */
function phraseOf(text: string): string {
	return stripComments(text)
		.trim()
		.replace(/^"([\s\S]*)"$/, "$1")
		.replace(/\\(.)/g, "$1")
		.trim();
}

/** One mailbox (RFC 5322 section 3.4): `display-name <addr>` or a bare addr-spec. */
function mailboxOf(text: string): HeaderAddress {
	const t = stripComments(text);
	// The angle-addr starts at the last "<" outside a quoted string.
	let lt = -1;
	let quoted = false;
	for (let i = 0; i < t.length; i++) {
		const ch = t[i];
		if (quoted) {
			if (ch === "\\") i++;
			else if (ch === '"') quoted = false;
		} else if (ch === '"') quoted = true;
		else if (ch === "<") lt = i;
	}
	// It ends at the first ">" after it outside a quoted local part (`<"a>b"@example.org>`).
	let gt = -1;
	quoted = false;
	for (let i = lt + 1; lt !== -1 && i < t.length; i++) {
		const ch = t[i];
		if (quoted) {
			if (ch === "\\") i++;
			else if (ch === '"') quoted = false;
		} else if (ch === '"') quoted = true;
		else if (ch === ">") {
			gt = i;
			break;
		}
	}
	if (gt === -1) return { name: null, email: t.trim() };
	const name = phraseOf(t.slice(0, lt));
	return { name: name || null, email: t.slice(lt + 1, gt).trim() };
}

/**
 * An address-list header split into its groups (RFC 5322 section 3.4): `name: a, b;` is a group;
 * consecutive addresses outside any group form one group with a null name (RFC 8621 section
 * 4.1.2.4). Quoted strings, comments and angle brackets are skipped when looking for `:`, `;` and
 * `,`.
 */
export function groupedAddressesOf(
	folded: string,
): { name: string | null; addresses: HeaderAddress[] }[] {
	// Unfolded first (RFC 5322 section 2.2.3), so no line break reaches a name or an address.
	const v = folded.replace(/\r?\n(?=[ \t])/g, "");
	const out: { name: string | null; addresses: HeaderAddress[] }[] = [];
	let group: { name: string | null; addresses: HeaderAddress[] } | null = null;
	let ungrouped: { name: string | null; addresses: HeaderAddress[] } | null = null;
	let start = 0;
	let quoted = false;
	let comment = 0;
	let angle = false;
	const flush = (end: number) => {
		const text = v.slice(start, end);
		start = end + 1;
		if (!text.trim()) return;
		const addresses = [mailboxOf(text)];
		if (group) group.addresses.push(...addresses);
		else {
			if (!ungrouped) {
				ungrouped = { name: null, addresses: [] };
				out.push(ungrouped);
			}
			ungrouped.addresses.push(...addresses);
		}
	};
	for (let i = 0; i < v.length; i++) {
		const ch = v[i];
		if (quoted) {
			if (ch === "\\") i++;
			else if (ch === '"') quoted = false;
		} else if (comment) {
			if (ch === "\\") i++;
			else if (ch === "(") comment++;
			else if (ch === ")") comment--;
		} else if (ch === '"') quoted = true;
		else if (ch === "(") comment = 1;
		else if (ch === "<") angle = true;
		else if (ch === ">") angle = false;
		else if (!angle && ch === ",") flush(i);
		else if (!angle && ch === ":" && !group) {
			const name = phraseOf(v.slice(start, i));
			group = { name: name || null, addresses: [] };
			out.push(group);
			ungrouped = null;
			start = i + 1;
		} else if (!angle && ch === ";" && group) {
			flush(i);
			group = null;
		}
	}
	flush(v.length);
	return out;
}

/** Bytes of a message rawHeaders reads, and the fields it returns. */
export const MAX_RAW_HEADER_BYTES = 8 * 1024 * 1024;
export const MAX_RAW_HEADER_FIELDS = 10_000;

/**
 * The top-level header fields of a raw message, trimmed as mailcore stores them: for a message
 * whose stored parse doesn't hold them whole (headersWhole). A message that starts with a blank
 * line has none. null when the header block is over MAX_RAW_HEADER_BYTES or
 * MAX_RAW_HEADER_FIELDS fields: a partial list could give a wrong last field.
 */
export function rawHeaders(raw: Uint8Array): [string, string][] | null {
	if (raw[0] === 10 || (raw[0] === 13 && raw[1] === 10)) return [];
	const limit = Math.min(raw.length, MAX_RAW_HEADER_BYTES);
	let end = -1;
	for (let i = 0; i < limit; i++)
		if (raw[i] === 10 && (raw[i + 1] === 10 || (raw[i + 1] === 13 && raw[i + 2] === 10))) {
			end = i;
			break;
		}
	// No blank line: the whole message is the header block, if the limit read all of it.
	if (end === -1) {
		if (raw.length > MAX_RAW_HEADER_BYTES) return null;
		end = raw.length;
	}
	const text = new TextDecoder().decode(raw.subarray(0, end));
	const out: [string, string][] = [];
	for (const line of text.split(/\r?\n(?![ \t])/)) {
		const i = line.indexOf(":");
		if (i <= 0) continue;
		if (out.length >= MAX_RAW_HEADER_FIELDS) return null;
		out.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
	}
	return out;
}

/** mailcore MAX_HEADER_VALUE and MAX_TOKEN: the byte caps of a stored header value and name. */
const STORED_HEADER_VALUE = 16 * 1024;
const STORED_HEADER_NAME = 256;

/**
 * True when the stored parse holds every top-level header field whole. A parse from before
 * PARSE_VERSION 2 may have cut a value or name at its cap without saying so: a value or name
 * within a character of its cap counts as cut. One without `headersTruncated` is never whole.
 */
export function headersWhole(
	parsed: Pick<ParsedEmail, "headers" | "headersTruncated" | "parseVersion">,
): boolean {
	if (parsed.headersTruncated !== false) return false;
	if (typeof parsed.parseVersion === "number") return true;
	const bytes = (s: string, cap: number) =>
		s.length * 3 >= cap - 3 && new TextEncoder().encode(s).length >= cap - 3;
	return !parsed.headers.some(
		([n, v]) => bytes(v, STORED_HEADER_VALUE) || bytes(n, STORED_HEADER_NAME),
	);
}

/** A `header:` property of a message's or a body part's header fields. */
function headerProperty(fields: [string, string][], property: string): unknown {
	const spec = headerSpec(property);
	if (!spec) throw new MethodError("invalidArguments", `unknown property ${property}`);
	const { name, form, all } = spec;
	const values = fields.filter(([n]) => n.toLowerCase() === name).map(([, v]) => v);
	const convert = (v: string): unknown => {
		switch (form) {
			case "Raw":
				return ` ${v}`;
			case "Text":
				return v.replace(/\r?\n[ \t]+/g, " ").trim();
			case "MessageIds":
				return [...v.matchAll(/<([^>]+)>/g)].map((m) => m[1]);
			case "Date": {
				const t = Date.parse(v);
				return Number.isNaN(t) ? null : utc(t);
			}
			case "URLs":
				return [...v.matchAll(/<([^>]+)>/g)].map((m) => m[1]);
			case "Addresses":
				// Group syntax flattens to its members (RFC 8621 section 4.1.2.3).
				return groupedAddressesOf(v).flatMap((g) => g.addresses);
			case "GroupedAddresses":
				return groupedAddressesOf(v);
		}
	};
	if (all) return values.map(convert);
	const last = values[values.length - 1];
	return last === undefined ? null : convert(last);
}

/** What the server did with the calendar part of an Email, from `itip_message` (facts.md). */
function calendarEventProperty(store: Store, emailId: string): Args | null {
	const m = store.one<{ method: string; uid: string; state: string; detail: string | null }>(
		"SELECT method, uid, state, detail FROM itip_message WHERE direction = 'in' AND email_id = ? LIMIT 1",
		emailId,
	);
	if (!m) return null;
	const at = m.uid
		? store.one<{ slug: string; name: string }>(
				"SELECT c.slug, o.name FROM dav_object o JOIN dav_collection c ON c.id = o.collection_id WHERE c.kind = 'calendar' AND c.feed_id IS NULL AND o.uid = ? ORDER BY o.id LIMIT 1",
				m.uid,
			)
		: undefined;
	return {
		uid: m.uid || null,
		method: m.method || null,
		applied: m.state === "applied",
		detail: m.detail,
		calendar: at?.slug ?? null,
		name: at?.name ?? null,
	};
}

/** Email/get properties answered from the email row and side tables, without `parsed`. */
const ROW_PROPERTIES = new Set([
	"id",
	"blobId",
	"threadId",
	"mailboxIds",
	"keywords",
	"size",
	"receivedAt",
	"duplicateOf",
	"calendarEvent",
	"triage",
	"junkReason",
]);
const BODY_PART_PROPERTIES = new Set([...DEFAULT_BODY_PROPERTIES, "headers", "subParts"]);

function stringList(args: Args, name: string): string[] | null {
	const v = args[name];
	if (v === undefined || v === null) return null;
	if (!Array.isArray(v) || !v.every((x) => typeof x === "string"))
		throw new MethodError("invalidArguments", name);
	return v as string[];
}

/** Budget of the parse of a message whose stored parse the budget cut (`truncated`). */
export const REPARSE_BYTES = 4 * 1024 * 1024;

/** How an email reached the account, for its `authResult` (docs/extensions/facts.md). */
type EmailOrigin = "routed" | "ownerImport" | null;

function emailOrigin(receiptId: string | null, importedBy: unknown): EmailOrigin {
	if (receiptId) return "routed";
	return importedBy === "owner" ? "ownerImport" : null;
}

function authResultProperty(auth: AuthResults | null, authserv: string): Args | null {
	return auth ? { ...auth, authserv } : null;
}

/**
 * Sets one Email/get property that comes from the message itself (`parsed`, and `headers` for the
 * header properties). Throws for an unknown property.
 */
function messageProperty(
	out: Args,
	p: string,
	parsed: ParsedEmail,
	headers: [string, string][],
	origin: EmailOrigin,
): void {
	switch (p) {
		case "messageId":
		case "inReplyTo":
		case "references":
		case "sender":
		case "from":
		case "to":
		case "cc":
		case "bcc":
		case "replyTo":
		case "subject":
			out[p] = parsed[p];
			break;
		case "sentAt":
			out.sentAt = parsed.sentAt === null ? null : utc(parsed.sentAt * 1000);
			break;
		case "hasAttachment":
			out.hasAttachment = parsed.hasAttachment;
			break;
		case "preview":
			out.preview = parsed.preview;
			break;
		case "headers":
			out.headers = headers.map(([name, value]) => ({ name, value: ` ${value}` }));
			break;
		// Vendor property (docs/extensions/facts.md).
		case "authResult":
			// Only mail that arrived through Email Routing has a header this server's boundary
			// vouches for; a created or imported message could carry a forged one. The owner's own
			// imports are the exception: Gmail's topmost field, which only its receiving server adds.
			out.authResult =
				origin === "routed"
					? authResultProperty(trustedAuthResults(parsed), TRUSTED_AUTHSERV_ID)
					: origin === "ownerImport"
						? authResultProperty(importedAuthResults(parsed), IMPORT_AUTHSERV_LABEL)
						: null;
			break;
		default:
			if (p.startsWith("header:")) out[p] = headerProperty(headers, p);
			else throw new MethodError("invalidArguments", `unknown property ${p}`);
	}
}

export async function emailGet(ctx: MailContext, args: Args): Promise<Args> {
	const { store } = ctx;
	const wanted = getIds(store, "email", args);
	const properties = [...new Set(stringList(args, "properties") ?? DEFAULT_EMAIL_PROPERTIES)];
	const bodyProperties = [
		...new Set(stringList(args, "bodyProperties") ?? DEFAULT_BODY_PROPERTIES),
	];
	for (const p of bodyProperties)
		if (!BODY_PART_PROPERTIES.has(p) && !(p.startsWith("header:") && headerSpec(p)))
			throw new MethodError("invalidArguments", `unknown body property ${p}`);
	for (const p of properties)
		if (p.startsWith("header:") && !headerSpec(p))
			throw new MethodError("invalidArguments", `unknown property ${p}`);
	const maxBytes = Math.min(intArg(args, "maxBodyValueBytes", 0, 0), 2 ** 31 - 1);
	const needsValues =
		properties.includes("bodyValues") &&
		(args.fetchTextBodyValues === true ||
			args.fetchHTMLBodyValues === true ||
			args.fetchAllBodyValues === true);
	// Part headers come from the blob for any body property that lists parts.
	const needsPartHeaders =
		["bodyStructure", "textBody", "htmlBody", "attachments"].some((p) => properties.includes(p)) &&
		bodyProperties.some((p) => p === "headers" || p.startsWith("header:"));

	const list: Args[] = [];
	const notFound: string[] = [];
	const needsBlob = needsValues || needsPartHeaders;
	const BODY = new Set(["bodyStructure", "textBody", "htmlBody", "attachments", "bodyValues"]);
	const anyBody = properties.some((p) => BODY.has(p));
	// Properties of the message itself (not the row): read from the stored parse in pass 1.
	const MESSAGE_PROPS = properties.filter((p) => !ROW_PROPERTIES.has(p) && !BODY.has(p));
	const HEADER_PROPS = properties.filter((p) => p === "headers" || p.startsWith("header:"));
	// Without message properties the stored parse is read in pass 2, but whether it was cut (so
	// the blob is read to parse again) is known here, so every blob is charged before any read.
	const columns = `id, blob_id, receipt_id, imported_by, thread_id, size, received_at, duplicate_of, junk_reason${MESSAGE_PROPS.length ? ", parsed" : anyBody ? ", json_extract(parsed, '$.truncated') AS truncated" : ""}`;
	// One budget for the parses this call reads (stored, or reparsed from a blob) and one for the
	// blobs. Each parse is charged once and each blob once; the first of each always goes through.
	let parsedBytes = 0;
	let parsesCharged = 0;
	const chargeParsed = (n: number) => {
		parsedBytes += n;
		if (parsedBytes > MAX_GET_PARSED_BYTES && parsesCharged > 0)
			throw new MethodError(
				"requestTooLarge",
				`message structures over ${MAX_GET_PARSED_BYTES} bytes in one call; request fewer ids`,
			);
		parsesCharged++;
	};
	// Pass 1 reads every mutable value and the state token with no await in between, so a change
	// made while bodies load lands after the returned state (RFC 8620 section 5.1). Message
	// properties are immutable: those the stored parse can't answer whole wait for pass 2.
	const later: {
		out: Args;
		id: string;
		blobId: string;
		size: number;
		origin: EmailOrigin;
		/** Message properties pass 2 answers from the blob. */
		deferred: string[];
		/** The stored parse was cut: pass 2 parses the blob again. */
		reparse: boolean;
		/** The stored parse pass 1 read (and charged), if it read one. */
		stored: ParsedEmail | null;
	}[] = [];
	const orderCache: OrderCache = new Map();
	for (const id of wanted) {
		const row = store.one<Record<string, string | number | null>>(
			`SELECT ${columns} FROM email WHERE id = ?`,
			id,
		);
		if (!row) {
			notFound.push(id);
			continue;
		}
		let parsed: ParsedEmail | null = null;
		if (MESSAGE_PROPS.length) {
			const json = row.parsed as string;
			chargeParsed(utf8Length(json));
			parsed = JSON.parse(json) as ParsedEmail;
		}
		const blobId = row.blob_id as string;
		const origin = emailOrigin((row.receipt_id as string | null) ?? null, row.imported_by);
		const out: Args = { id };
		const reparse = parsed ? parsed.truncated === true : row.truncated === 1;
		const deferred = reparse
			? MESSAGE_PROPS
			: parsed && HEADER_PROPS.length && !headersWhole(parsed)
				? HEADER_PROPS
				: [];
		for (const p of properties) {
			if (BODY.has(p) || deferred.includes(p)) continue;
			switch (p) {
				case "id":
					break;
				case "blobId":
					out.blobId = blobId;
					break;
				case "threadId":
					out.threadId = row.thread_id;
					break;
				case "mailboxIds":
					out.mailboxIds = Object.fromEntries(
						store
							.all<{ m: string }>(
								"SELECT mailbox_id AS m FROM email_mailbox WHERE email_id = ?",
								id,
							)
							.map((r) => [r.m, true]),
					);
					break;
				case "keywords":
					out.keywords = Object.fromEntries(
						store
							.all<{ k: string }>("SELECT keyword AS k FROM email_keyword WHERE email_id = ?", id)
							.map((r) => [r.k, true]),
					);
					break;
				case "size":
					out.size = row.size;
					break;
				case "receivedAt":
					out.receivedAt = utc(row.received_at as number);
					break;
				case "duplicateOf":
					out.duplicateOf = row.duplicate_of ?? null;
					break;
				// docs/extensions/facts.md
				case "calendarEvent":
					out.calendarEvent = calendarEventProperty(store, id);
					break;
				// docs/extensions/triage.md
				case "triage":
					out.triage = triageProperty(store, id, orderCache);
					break;
				// docs/extensions/spam.md
				case "junkReason":
					out.junkReason = row.junk_reason ?? null;
					break;
				default:
					messageProperty(out, p, parsed as ParsedEmail, (parsed as ParsedEmail).headers, origin);
			}
		}
		projectMember(store, id, out);
		list.push(out);
		if (anyBody || deferred.length)
			later.push({
				out,
				id,
				blobId,
				size: row.size as number,
				origin,
				deferred,
				reparse,
				stored: parsed,
			});
	}
	const state = store.state("Email");
	// Pass 2: deferred and body properties, one message at a time, so at most one parsed tree and
	// one blob are held. Each message's blob is read once.
	const leafProps = bodyProperties.filter((p) => p !== "subParts");
	const structureProps = [...leafProps, "subParts"];
	const gone = (e: (typeof later)[number]) => {
		list.splice(list.indexOf(e.out), 1);
		notFound.push(e.id);
	};
	// A part blob id of an email that is itself a part (emailPartBlobId) is checked against the
	// message it is in (nestedCount), so it never names a part outside the email.
	const partBlobIds =
		anyBody &&
		bodyProperties.includes("blobId") &&
		properties.some((p) => p !== "bodyValues" && BODY.has(p));
	const readsBlob = (e: (typeof later)[number]) =>
		e.reparse ||
		e.deferred.length > 0 ||
		(anyBody && needsBlob) ||
		(!!splitPartBlobId(e.blobId) && partBlobIds);
	// Every message read is charged before the first is read: what R2 hands over, so an email that
	// is a part of another message counts that message, once however many of its emails are
	// asked for. Messages are read whole, so one call reads at most MAX_GET_BLOB_BYTES (the first
	// always); ask for fewer ids per call to read more.
	const reads = new ParentReads(
		ctx.bucket,
		MAX_GET_BLOB_BYTES,
		tooLarge("messages", MAX_GET_BLOB_BYTES, "request fewer ids"),
	);
	for (const e of later)
		if (readsBlob(e)) await reads.charge(e.blobId, splitPartBlobId(e.blobId) ? undefined : e.size);
	/** The email's bytes, and those of the message they are a part of (the same for one stored whole). */
	const readEmailBlob = async (
		e: (typeof later)[number],
	): Promise<{ raw: Uint8Array | null; message: Uint8Array | null }> => {
		const message = await reads.read(e.blobId);
		return { raw: message && blobFrom(message, e.blobId), message };
	};
	// The emails of one message are answered together, so it is read once and one is held at a
	// time. `list` keeps the requested order.
	for (const e of byParent(later, (x) => x.blobId).flat()) {
		let stored = e.stored;
		if (anyBody && !stored) {
			const json = store.one<{ parsed: string }>(
				"SELECT parsed FROM email WHERE id = ?",
				e.id,
			)?.parsed;
			if (json === undefined) {
				// Destroyed while an earlier body loaded.
				gone(e);
				continue;
			}
			chargeParsed(utf8Length(json));
			stored = JSON.parse(json) as ParsedEmail;
		}
		// A parse cut since pass 1 was charged as if whole: reparsing reads nothing more than
		// the blob, charged here if pass 1 didn't.
		const reparse = e.reparse || stored?.truncated === true;
		const owner = splitPartBlobId(e.blobId);
		let raw: Uint8Array | null = null;
		let message: Uint8Array | null = null;
		if (reparse && !readsBlob(e)) await reads.charge(e.blobId, owner ? undefined : e.size);
		if (reparse || readsBlob(e)) {
			({ raw, message } = await readEmailBlob(e));
			if (!store.one("SELECT 1 AS x FROM email WHERE id = ?", e.id)) {
				// Destroyed while its blob was read.
				gone(e);
				continue;
			}
		}
		let parsed = stored;
		if (reparse && raw) {
			try {
				const json = parseEmailJson(raw, 0, REPARSE_BYTES);
				chargeParsed(utf8Length(json));
				parsed = JSON.parse(json) as ParsedEmail;
			} catch (err) {
				if (!(err instanceof MailcoreError)) throw err;
			}
		}
		// Without the blob (gone), the stored parse is the best answer left.
		if (e.deferred.length && parsed) {
			let headers = parsed.headers;
			// Only a header property is read from the header block: a reparsed message answers
			// the rest, however many fields it has.
			const headerDeferred = e.deferred.some((p) => p === "headers" || p.startsWith("header:"));
			if (raw && headerDeferred && !headersWhole(parsed)) {
				const fields = rawHeaders(raw);
				if (!fields)
					throw new MethodError(
						"requestTooLarge",
						`email ${e.id} has over ${MAX_RAW_HEADER_FIELDS} header fields or ${MAX_RAW_HEADER_BYTES} header bytes; request it without header properties`,
					);
				headers = fields;
			}
			for (const p of e.deferred) messageProperty(e.out, p, parsed, headers, e.origin);
		}
		if (!anyBody || !parsed) continue;
		const tree = partTree(parsed.parts);
		const bodyRaw = needsBlob ? raw : null;
		let blobOf: PartBlobId = (k) => emailPartBlobId(e.blobId, k);
		if (owner && partBlobIds) {
			// A part the message numbers as a part of this email gets that part's id; any other is
			// named within the email's own bytes (`<blobId>_<k>`, blobs.ts splitPartBlobId).
			// The message's id is used only where blobAccess finds this email among the owners it
			// tries (MAX_PART_OWNERS nearest below the id): past emails stored as parts nested in
			// this one, the part is named within the email's own bytes instead.
			const count = message ? nestedCount(message, owner.partId) : 0;
			const reach = count ? ownerReach(store, owner.base, owner.partId) : 0;
			blobOf = (k) =>
				k < count && owner.partId + 1 + k <= reach
					? emailPartBlobId(e.blobId, k)
					: `${e.blobId}_${k}`;
		}
		for (const p of properties) {
			switch (p) {
				case "bodyStructure": {
					const root = tree.byId.get(0);
					e.out.bodyStructure = root ? bodyPart(blobOf, root, bodyRaw, structureProps, tree) : null;
					break;
				}
				case "textBody":
				case "htmlBody":
				case "attachments":
					e.out[p] = parsed[p].map((pid) => {
						const part = tree.byId.get(pid);
						return part ? bodyPart(blobOf, part, bodyRaw, leafProps, tree) : null;
					});
					break;
				case "bodyValues": {
					const values: Args = {};
					if (bodyRaw) {
						const partIds = new Set<number>();
						if (args.fetchTextBodyValues === true) for (const x of parsed.textBody) partIds.add(x);
						if (args.fetchHTMLBodyValues === true) for (const x of parsed.htmlBody) partIds.add(x);
						// Every text/* part in bodyStructure (RFC 8621 section 4.2).
						if (args.fetchAllBodyValues === true)
							for (const part of parsed.parts)
								if (!part.isMultipart && part.type.toLowerCase().startsWith("text/"))
									partIds.add(part.partId);
						for (const pid of partIds) {
							const part = tree.byId.get(pid);
							if (!part || !(part.type.startsWith("text/") || part.type === "message/rfc822"))
								continue;
							try {
								// Decoded from the part's own bytes: the message isn't parsed again per part.
								values[String(pid)] = partBodyValue(bodyRaw, parsed, pid, maxBytes);
							} catch {
								values[String(pid)] = { value: "", isEncodingProblem: true, isTruncated: false };
							}
						}
					}
					e.out.bodyValues = values;
					break;
				}
			}
		}
	}
	return { accountId: store.accountId, state, list, notFound };
}

export function emailChanges(ctx: MailContext, args: Args): Args {
	return { accountId: ctx.store.accountId, ...changesFor(ctx.store, "Email", args) };
}

// ---------------------------------------------------------------------------------------------
// Email/query

/** Turns user text into an FTS5 query of quoted terms, so syntax in the input is never parsed. */
function ftsTerms(text: string): string[] {
	return (
		text
			.split(/\s+/)
			// FTS5 ends a string at NUL, and quotes would end the phrase.
			.map((t) => t.replace(/["\p{Cc}]/gu, ""))
			// unicode61 indexes letters, numbers and private-use characters. A standalone
			// separator in a filename (e.g. "Report - April.pdf") has no tokens to match.
			.filter((t) => /[\p{L}\p{N}\p{Co}]/u.test(t))
			.map((t) => `"${t}"*`)
	);
}

function ftsQuery(text: string, column: string): string {
	const terms = ftsTerms(text);
	return terms.length ? `${column} : (${terms.join(" AND ")})` : '""';
}

/** Match each word in either index. A search can combine a subject word and a filename.
 * Keep the single-term path (including Courier's individual text filters) free of grouping. */
function textMatch(alias: string, text: string, params: (string | number)[]): string {
	const terms = [...new Set(ftsTerms(text))];
	const first = terms[0];
	if (!first) return "0";
	if (terms.length === 1) {
		params.push(first, first);
		return `${alias}.rowid IN (
			SELECT rowid FROM email_fts WHERE email_fts MATCH ?
			UNION ALL SELECT rowid FROM email_fts_names WHERE email_fts_names MATCH ?
		)`;
	}
	// Keep the SQL and bind count fixed even for a pasted phrase. UNION deduplicates
	// (message, term) pairs when both indexes match the same word.
	params.push(JSON.stringify(terms), terms.length);
	return `${alias}.rowid IN (
		WITH terms AS (SELECT key, value FROM json_each(?))
		SELECT id FROM (
			SELECT m.rowid AS id, t.key FROM terms t CROSS JOIN email_fts m WHERE email_fts MATCH t.value
			UNION
			SELECT n.rowid AS id, t.key FROM terms t CROSS JOIN email_fts_names n WHERE email_fts_names MATCH t.value
		) GROUP BY id HAVING COUNT(*) = ?
	)`;
}

/** email_fts columns for the address filters (migration 22). */
const ADDRESS_COLUMNS = {
	to: "to_addr",
	cc: "cc_addr",
	bcc: "bcc_addr",
};

function stringArg(value: unknown, key: string): string {
	if (typeof value !== "string") throw new MethodError("invalidArguments", `filter ${key}`);
	return value;
}

/**
 * A FilterCondition or FilterOperator as SQL over the email row aliased `a`. Thread conditions are
 * correlated subqueries, so a page walks only the rows it returns.
 */
function filterSql(
	splits: InboxSplitFilter,
	member: string | undefined,
	filter: unknown,
	params: (string | number)[],
	a = "e",
): string {
	if (!filter || typeof filter !== "object" || Array.isArray(filter))
		throw new MethodError("invalidArguments", "filter");
	const f = filter as Args;
	if ("operator" in f) {
		if (!Array.isArray(f.conditions)) throw new MethodError("invalidArguments", "conditions");
		const conditions = f.conditions.map((c) => `(${filterSql(splits, member, c, params, a)})`);
		switch (f.operator) {
			case "AND":
				return conditions.length ? conditions.join(" AND ") : "1";
			case "OR":
				return conditions.length ? conditions.join(" OR ") : "0";
			case "NOT":
				return conditions.length ? `NOT (${conditions.join(" OR ")})` : "1";
			default:
				throw new MethodError("unsupportedFilter", `operator ${String(f.operator)}`);
		}
	}
	const where: string[] = [];
	const fts = (q: string) => {
		params.push(q);
		where.push(`${a}.rowid IN (SELECT rowid FROM email_fts WHERE email_fts MATCH ?)`);
	};
	const t = `${a}t`;
	for (const [key, value] of Object.entries(f)) {
		switch (key) {
			case "inSplit":
				where.push(splits.sql(a, stringArg(value, key), params));
				break;
			case "inMailbox":
				// Correlated, so a receivedAt sort walks the received_at index and stops at the page
				// instead of sorting the whole mailbox.
				where.push(
					`EXISTS (SELECT 1 FROM email_mailbox m WHERE m.email_id = ${a}.id AND ${visibleMailbox(member, params)} = ?)`,
				);
				params.push(stringArg(value, key));
				break;
			case "inMailboxOtherThan": {
				const list = ids(value);
				if (!list) throw new MethodError("invalidArguments", `filter ${key}`);
				where.push(
					`EXISTS (SELECT 1 FROM email_mailbox m WHERE m.email_id = ${a}.id AND ${visibleMailbox(member, params)} NOT IN (${list.map(() => "?").join(",") || "''"}))`,
				);
				params.push(...list);
				break;
			}
			case "before":
			case "after": {
				const ms = utcDateMs(value);
				if (ms === null) throw new MethodError("invalidArguments", `filter ${key}`);
				params.push(ms);
				where.push(key === "before" ? `${a}.received_at < ?` : `${a}.received_at >= ?`);
				break;
			}
			case "minSize":
			case "maxSize":
				if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
					throw new MethodError("invalidArguments", `filter ${key}`);
				params.push(value);
				where.push(key === "minSize" ? `${a}.size >= ?` : `${a}.size < ?`);
				break;
			case "hasKeyword":
			case "notKeyword":
				where.push(
					`${key === "notKeyword" ? "NOT " : ""}${hasKeyword(member, params, a, stringArg(value, key).toLowerCase())}`,
				);
				break;
			case "allInThreadHaveKeyword":
			case "someInThreadHaveKeyword":
			case "noneInThreadHaveKeyword": {
				const has = hasKeyword(member, params, t, stringArg(value, key).toLowerCase());
				const test = key === "allInThreadHaveKeyword" ? `NOT ${has}` : has;
				const match = `EXISTS (SELECT 1 FROM email ${t} WHERE ${t}.thread_id=${a}.thread_id AND ${test})`;
				where.push(key === "someInThreadHaveKeyword" ? match : `NOT ${match}`);
				break;
			}
			case "hasAttachment":
				if (typeof value !== "boolean") throw new MethodError("invalidArguments", `filter ${key}`);
				where.push(value ? `${a}.has_attachment = 1` : `${a}.has_attachment = 0`);
				break;
			case "text":
				where.push(textMatch(a, stringArg(value, key), params));
				break;
			case "from": {
				// A literal @ guarantees a token boundary. Narrow by the domain prefix
				// when possible without losing partial local parts or display names.
				const needle = stringArg(value, key);
				const domain = /@([a-z0-9][a-z0-9.-]*)/i.exec(needle)?.[1];
				if (domain) fts(ftsQuery(domain, "from_addr"));
				params.push(`%${needle.replace(/[\\%_]/g, "\\$&")}%`);
				where.push(`${a}.from_addr LIKE ? ESCAPE '\\'`);
				break;
			}
			case "to":
			case "cc":
			case "bcc":
				fts(ftsQuery(stringArg(value, key), ADDRESS_COLUMNS[key]));
				break;
			case "subject":
				fts(ftsQuery(stringArg(value, key), "subject"));
				break;
			case "body":
				fts(ftsQuery(stringArg(value, key), "body"));
				break;
			case "header": {
				// Only an exact Message-ID match, which resolves an event's `mid:` LINK
				// (docs/extensions/calendar.md "Links between events and mail").
				const h = Array.isArray(value) && value.every((x) => typeof x === "string") ? value : [];
				if (h.length !== 2 || (h[0] as string).toLowerCase() !== "message-id")
					throw new MethodError("unsupportedFilter", "header");
				params.push((h[1] as string).trim().replace(/^<|>$/g, ""));
				where.push(`${a}.message_id = ?`);
				break;
			}
			default:
				throw new MethodError("unsupportedFilter", key);
		}
	}
	return where.length ? where.join(" AND ") : "1";
}

interface SortKey {
	column: string;
	asc: boolean;
	nocase: boolean;
	nullable: boolean;
}

const SORT_COLUMNS: Record<string, Omit<SortKey, "asc">> = {
	receivedAt: { column: "received_at", nocase: false, nullable: false },
	sentAt: { column: "sent_at", nocase: false, nullable: true },
	size: { column: "size", nocase: false, nullable: false },
	from: { column: "from_addr", nocase: true, nullable: true },
	subject: { column: "subject", nocase: true, nullable: true },
};

/**
 * The sort as keys, ending with the id tie-breaker. isAscending defaults to true (RFC 8620 section
 * 5.5); with no sort the order is newest first.
 */
function sortKeys(sort: unknown): SortKey[] {
	if (sort !== undefined && sort !== null && !Array.isArray(sort))
		throw new MethodError("invalidArguments", "sort");
	const list =
		Array.isArray(sort) && sort.length
			? (sort as unknown[])
			: [{ property: "receivedAt", isAscending: false }];
	const keys = list.map((s) => {
		if (!s || typeof s !== "object") throw new MethodError("invalidArguments", "sort");
		const c = s as Args;
		if (c.isAscending !== undefined && typeof c.isAscending !== "boolean")
			throw new MethodError("invalidArguments", "sort isAscending");
		const def = own(SORT_COLUMNS, String(c.property));
		if (!def) throw new MethodError("unsupportedSort", String(c.property));
		// Text sorts use SQLite NOCASE, which is i;ascii-casemap (RFC 4790 section 9.2).
		const collation = checkCollation(c.collation);
		if (def.nocase && collation !== null && collation !== "i;ascii-casemap")
			throw new MethodError("unsupportedSort", `collation ${collation} on ${String(c.property)}`);
		return { ...def, asc: c.isAscending !== false };
	});
	// A repeated property never changes the order, so only its first occurrence is kept.
	for (let i = keys.length - 1; i > 0; i--) {
		const col = (keys[i] as SortKey).column;
		if (keys.findIndex((k) => k.column === col) !== i) keys.splice(i, 1);
	}
	// The tie-breaker runs the same way as the first key, so the received_at index serves both.
	keys.push({ column: "id", asc: (keys[0] as SortKey).asc, nocase: false, nullable: false });
	return keys;
}

function keyExpr(a: string, k: SortKey): string {
	return `${a}.${k.column}${k.nocase ? " COLLATE NOCASE" : ""}`;
}

function orderSql(keys: SortKey[], a = "e"): string {
	return keys.map((k) => `${keyExpr(a, k)} ${k.asc ? "ASC" : "DESC"}`).join(", ");
}

/**
 * SQL that is true when row `x` sorts strictly before the row whose key values `y(i)` gives, in
 * SQLite's order (NULL first ascending, last descending). `y` is called in text order, so it may
 * push a bound parameter per call.
 */
function beforeSql(keys: SortKey[], x: (k: SortKey) => string, y: (i: number) => string): string {
	const terms: string[] = [];
	for (let i = 0; i < keys.length; i++) {
		const parts: string[] = [];
		for (let j = 0; j < i; j++) {
			const k = keys[j] as SortKey;
			parts.push(`${x(k)} IS ${y(j)}`);
		}
		const k = keys[i] as SortKey;
		const op = k.asc ? "<" : ">";
		if (!k.nullable) parts.push(`${x(k)} ${op} ${y(i)}`);
		else if (k.asc) {
			const a1 = y(i);
			const xs = x(k);
			parts.push(`(${a1} IS NOT NULL AND (${xs} IS NULL OR ${xs} < ${y(i)}))`);
		} else {
			const xs = x(k);
			parts.push(`(${xs} IS NOT NULL AND (${y(i)} IS NULL OR ${xs} > ${y(i)}))`);
		}
		terms.push(`(${parts.join(" AND ")})`);
	}
	return `(${terms.join(" OR ")})`;
}

/** Most ids one Email/query returns. */
const MAX_QUERY_LIMIT = 1000;

/**
 * Email/query. Paging, collapsing, anchors and counting run in SQLite. With an indexed sort
 * (receivedAt), a page touches about position + limit rows: collapsing keeps a row only when no
 * matching email in its thread sorts before it, one probe of the thread index per row.
 */
export function emailQuery(ctx: MailContext, args: Args): Args {
	const { store } = ctx;
	const filter = args.filter ?? {};
	const keys = sortKeys(args.sort);
	const order = orderSql(keys);
	const collapse = args.collapseThreads === true;
	const limit = Math.min(intArg(args, "limit", MAX_QUERY_LIMIT, 0), MAX_QUERY_LIMIT);
	let position = intArg(args, "position", 0);
	const anchorOffset = intArg(args, "anchorOffset", 0);
	if (args.anchor !== undefined && args.anchor !== null && typeof args.anchor !== "string")
		throw new MethodError("invalidArguments", "anchor");

	// WHERE for the result set, with its parameters in text order.
	const params: (string | number | null)[] = [];
	const member = viewingMember(store);
	const whereParams: (string | number)[] = [];
	// Parenthesized: the collapse and anchor predicates are ANDed onto it, and a top-level OR
	// would otherwise bind tighter than those.
	const splits = new InboxSplitFilter(ctx);
	let where = `(${filterSql(splits, member, filter, whereParams)})`;
	params.push(...whereParams);
	if (collapse) {
		// First email of its thread among the matching ones, in the query's order.
		const innerParams: (string | number)[] = [];
		const inner = filterSql(splits, member, filter, innerParams, "f");
		where += ` AND NOT EXISTS (SELECT 1 FROM email f WHERE f.thread_id = e.thread_id AND f.id <> e.id AND (${inner}) AND ${beforeSql(
			keys,
			(k) => keyExpr("f", k),
			(i) => keyExpr("e", keys[i] as SortKey),
		)})`;
		params.push(...innerParams);
	}

	let total: number | null = null;
	const count = () => {
		total ??=
			store.one<{ n: number }>(`SELECT COUNT(*) AS n FROM email e WHERE ${where}`, ...params)?.n ??
			0;
		return total;
	};

	if (typeof args.anchor === "string") {
		const anchor = store.one<Record<string, string | number | null>>(
			`SELECT ${keys.map((k, i) => `${keyExpr("e", k)} AS k${i}`).join(", ")} FROM email e WHERE e.id = ? AND ${where}`,
			args.anchor,
			...params,
		);
		if (!anchor) throw new MethodError("anchorNotFound");
		const beforeParams: (string | number | null)[] = [];
		const before = beforeSql(
			keys,
			(k) => keyExpr("e", k),
			(i) => {
				beforeParams.push(anchor[`k${i}`] ?? null);
				return "?";
			},
		);
		const index =
			store.one<{ n: number }>(
				`SELECT COUNT(*) AS n FROM email e WHERE ${where} AND ${before}`,
				...params,
				...beforeParams,
			)?.n ?? 0;
		position = Math.max(0, index + anchorOffset);
	} else if (position < 0) {
		position = Math.max(0, count() + position);
	}
	const ids = store
		.all<{ id: string }>(
			`SELECT e.id AS id FROM email e WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`,
			...params,
			limit,
			position,
		)
		.map((r) => r.id);
	const out: Args = {
		accountId: store.accountId,
		queryState: splits.queryState(),
		canCalculateChanges: false,
		position,
		ids,
	};
	if (args.calculateTotal === true) out.total = count();
	if (typeof args.limit === "number" && args.limit > MAX_QUERY_LIMIT) out.limit = MAX_QUERY_LIMIT;
	return out;
}

export function emailQueryChanges(): Args {
	throw new MethodError("cannotCalculateChanges");
}

// ---------------------------------------------------------------------------------------------
// Email/set and Email/import

function keywordsFrom(value: unknown): string[] | null {
	if (value === undefined) return [];
	if (!value || typeof value !== "object") return null;
	const out: string[] = [];
	for (const [k, v] of Object.entries(value)) {
		if (v !== true || !/^[\x21-\x7e]+$/.test(k) || /[(){\]%*"\\]/.test(k)) return null;
		out.push(k.toLowerCase());
	}
	return [...new Set(out)];
}

function mailboxIdsFrom(store: Store, value: unknown): string[] | null {
	if (!value || typeof value !== "object") return null;
	const out: string[] = [];
	for (const [k, v] of Object.entries(value)) {
		if (v !== true) return null;
		if (!store.one("SELECT 1 AS x FROM mailbox WHERE id = ?", k)) return null;
		out.push(k);
	}
	return out.length ? out : null;
}

function addresses(value: unknown): EmailAddress[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((a): a is { name?: string | null; email: string } => !!a && typeof a.email === "string")
		.map((a) => ({ name: a.name ?? null, email: a.email }));
}

/** maxSizeAttachmentsPerEmail in the session (src/jmap/routes.ts). */
export const MAX_ATTACHMENT_BYTES = 25_000_000;
/** Bytes of the messages one Email/set create's attachment parts are read from. */
export const MAX_ATTACHMENT_SOURCE_BYTES = 64_000_000;
/** Most attachments one Email/set create may name. */
export const MAX_ATTACHMENTS = 50;

/**
 * A blob's decoded size without reading it: R2 metadata, or the part's size in the stored parse
 * of the email it is a part of. `owners` (blobAccess) are the emails stored as parts of its
 * message that may hold it; the nearest whose parse lists it gives its size. The size is checked
 * again against the bytes read.
 */
async function blobSize(
	ctx: MailContext,
	blobId: string,
	owners: boolean | number[],
): Promise<number | null> {
	const part = splitPartBlobId(blobId);
	if (!part) {
		const key = blobKey(blobId);
		return key ? ((await ctx.bucket.head(key))?.size ?? null) : null;
	}
	const listed = (emailBlobId: string, partId: number): number | undefined => {
		const row = ctx.store.one<{ parsed: string }>(
			"SELECT parsed FROM email WHERE blob_id = ? LIMIT 1",
			emailBlobId,
		);
		if (!row) return undefined;
		return (JSON.parse(row.parsed) as ParsedEmail).parts.find((p) => p.partId === partId)?.size;
	};
	// `<base>_<n>_<k>`: part k of the email stored as part n.
	let size =
		part.inner !== undefined
			? listed(`${part.base}_${part.partId}`, part.inner)
			: listed(part.base, part.partId);
	if (size === undefined && Array.isArray(owners))
		for (const owner of owners) {
			size = listed(`${part.base}_${owner}`, part.partId - owner - 1);
			if (size !== undefined) break;
		}
	if (size !== undefined) return size;
	// A part of an upload or an outbox message, one the budget cut from the stored parse, or one
	// inside a nested message no owner's parse lists: bounded by the whole message. A part id the
	// message doesn't have is found out when the bytes are read.
	const key = blobKey(part.base);
	return key ? ((await ctx.bucket.head(key))?.size ?? null) : null;
}

/** A parse of a message several parts are read from, or null when only one is (or it fails). */
function parsedOnce(raw: Uint8Array, parts = 0): ParsedEmail | null {
	if (parts < 2) return null;
	try {
		return parseEmail(raw, 0);
	} catch (e) {
		if (e instanceof MailcoreError) return null;
		throw e;
	}
}

/** A part of a message, or null when the message has no such part. */
function partOf(
	raw: Uint8Array,
	partId: number,
	parsed: ParsedEmail | null = null,
): Uint8Array | null {
	try {
		return parsed
			? (partsBytes(raw, parsed, [partId]).get(partId) ?? null)
			: partBytes(raw, partId);
	} catch (e) {
		if (e instanceof MailcoreError) return null;
		throw e;
	}
}

/** Builds MIME for an `Email/set` create from JMAP properties (RFC 8621 section 4.6). */
async function buildFromProperties(ctx: MailContext, value: Args): Promise<Uint8Array> {
	if (value.bodyStructure !== undefined && value.bodyStructure !== null)
		throw new MethodError("invalidArguments", "Use textBody, htmlBody and attachments");
	if (
		value.bodyValues !== undefined &&
		(!value.bodyValues || typeof value.bodyValues !== "object" || Array.isArray(value.bodyValues))
	)
		throw new MethodError("invalidArguments", "bodyValues");
	const bodyValues = (value.bodyValues ?? {}) as Record<string, unknown>;
	const textOf = (list: unknown): string | null => {
		if (list === undefined || list === null) return null;
		if (!Array.isArray(list)) throw new MethodError("invalidArguments", "body part list");
		const first = list[0] as Args | undefined;
		if (!first) return null;
		if (typeof first !== "object" || typeof first.partId !== "string")
			throw new MethodError("invalidArguments", "body part needs partId");
		const bv = own(bodyValues, first.partId) as Args | undefined;
		const v = bv && typeof bv === "object" ? bv.value : undefined;
		if (typeof v !== "string")
			throw new MethodError("invalidArguments", `no bodyValue ${first.partId}`);
		return v;
	};
	const attachments: DraftAttachment[] = [];
	if (
		value.attachments !== undefined &&
		value.attachments !== null &&
		!Array.isArray(value.attachments)
	)
		throw new MethodError("invalidArguments", "attachments");
	const list = (value.attachments ?? []) as Args[];
	if (list.length > MAX_ATTACHMENTS)
		throw new MethodError("tooLarge", `at most ${MAX_ATTACHMENTS} attachments`);
	// Sizes are checked before any blob is read (maxSizeAttachmentsPerEmail). A part is read from
	// its whole message, once per message, and those reads are charged before the first.
	let total = 0;
	const access: (boolean | number[])[] = [];
	for (const a of list) {
		if (!a || typeof a !== "object" || typeof a.blobId !== "string")
			throw new MethodError("invalidArguments", "attachment blobId");
		for (const key of ["type", "name", "cid", "disposition"])
			if (a[key] !== undefined && a[key] !== null && typeof a[key] !== "string")
				throw new MethodError("invalidArguments", `attachment ${key}`);
		const known = blobAccess(ctx.store, a.blobId);
		const size = known === false ? null : await blobSize(ctx, a.blobId, known);
		if (size === null) throw new MethodError("invalidArguments", `blob not found: ${a.blobId}`);
		access.push(known);
		total += size;
	}
	if (total > MAX_ATTACHMENT_BYTES)
		throw new MethodError("tooLarge", `attachments over ${MAX_ATTACHMENT_BYTES} bytes`);
	const reads = new ParentReads(
		ctx.bucket,
		MAX_ATTACHMENT_SOURCE_BYTES,
		() =>
			new MethodError(
				"tooLarge",
				`attachments read from messages over ${MAX_ATTACHMENT_SOURCE_BYTES} bytes`,
			),
		false,
	);
	const items = list.map((a, i) => ({ blobId: a.blobId as string, i }));
	// A whole blob that is also the message of a part named here is read once, with its parts.
	const partParents = new Set(
		items.filter((x) => splitPartBlobId(x.blobId)).map((x) => parentOf(x.blobId)),
	);
	const parts = items.filter((x) => splitPartBlobId(x.blobId) || partParents.has(x.blobId));
	for (const x of parts) await reads.charge(x.blobId);
	// Each message is read once, for the ownership check and the parts. One that gives several
	// parts is parsed once, and each part is decoded from its own bytes (partsBytes) instead of
	// parsing the message again per part.
	const data: (Uint8Array | null)[] = list.map(() => null);
	const fromReads = new Set(parts.map((x) => x.i));
	for (const group of byParent(parts, (x) => x.blobId)) {
		const raw = await reads.read((group[0] as (typeof parts)[number]).blobId);
		const partsIn = group.filter((x) => splitPartBlobId(x.blobId));
		const parsed = raw ? parsedOnce(raw, partsIn.length) : null;
		for (const { blobId, i } of group) {
			const part = splitPartBlobId(blobId);
			if (!raw) continue;
			if (!part) {
				data[i] = raw;
				continue;
			}
			const known = access[i] as boolean | number[];
			if (known !== true && !blobOwned(ctx.store, raw, blobId, known as number[])) continue;
			data[i] = part.inner === undefined ? partOf(raw, part.partId, parsed) : blobFrom(raw, blobId);
		}
	}
	reads.release();
	total = 0;
	for (const [i, a] of list.entries()) {
		const blobId = a.blobId as string;
		const bytes = fromReads.has(i) ? data[i] : await readBlob(ctx.bucket, blobId);
		data[i] = null;
		if (!bytes) throw new MethodError("invalidArguments", `blob not found: ${blobId}`);
		total += bytes.length;
		if (total > MAX_ATTACHMENT_BYTES)
			throw new MethodError("tooLarge", `attachments over ${MAX_ATTACHMENT_BYTES} bytes`);
		attachments.push({
			type: typeof a.type === "string" ? a.type : "application/octet-stream",
			name: typeof a.name === "string" ? a.name : null,
			cid: typeof a.cid === "string" ? a.cid : null,
			inline: a.disposition === "inline",
			data: base64(bytes),
		});
	}
	const messageId = ids(value.messageId)?.[0] ?? `${ulid().toLowerCase()}@${ctx.domain}`;
	const sentAt = parseUtc(value.sentAt) ?? Date.now();
	const sender = addresses(value.sender)[0] ?? null;
	return buildEmail({
		messageId,
		from: addresses(value.from),
		to: addresses(value.to),
		cc: addresses(value.cc),
		bcc: addresses(value.bcc),
		includeBcc: true,
		replyTo: addresses(value.replyTo),
		sender,
		subject: typeof value.subject === "string" ? value.subject : null,
		sentAt: Math.floor(sentAt / 1000),
		inReplyTo: ids(value.inReplyTo) ?? [],
		references: ids(value.references) ?? [],
		textBody: textOf(value.textBody),
		htmlBody: textOf(value.htmlBody),
		attachments,
	});
}

/**
 * Records a blob this request wrote but no row took up as a GC candidate. GC
 * deletes it only if nothing names it when the candidate is due.
 */
export function orphanBlob(store: Store, blobId: string): void {
	store.run(
		`INSERT OR IGNORE INTO gc_candidate (blob_id, since, jid)
		 VALUES (?, ?, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'journal'), 0))`,
		blobId,
		Date.now(),
	);
}

export async function emailSet(ctx: MailContext, args: Args): Promise<Args> {
	const { store } = ctx;
	if (
		store.policy.personalOnly &&
		(args.create != null || args.destroy != null || !viewingMember(store))
	)
		throw new MethodError("forbidden");
	checkIfInState(store, "Email", args);
	let oldState = store.state("Email");
	const created: Args = resultMap();
	const notCreated: Record<string, SetError> = resultMap();
	const updated: Args = resultMap();
	const notUpdated: Record<string, SetError> = resultMap();
	const destroyed: string[] = [];
	const notDestroyed: Record<string, SetError> = resultMap();

	// Build MIME and write blobs before the transaction: R2 calls are async.
	const prepared: { cid: string; value: Args; blobId: string; parsed: ParsedEmail }[] = [];
	for (const [cid, value] of Object.entries((args.create ?? {}) as Record<string, Args>)) {
		try {
			const bad = newEmailError(store, value);
			if (bad) {
				notCreated[cid] = bad;
				continue;
			}
			if (!addresses(value.from).length) {
				notCreated[cid] = { type: "invalidProperties", properties: ["from"] };
				continue;
			}
			const mime = await buildFromProperties(ctx, value);
			// Parsed before the write, so a message that fails to parse leaves no blob behind.
			const parsed = parseEmail(mime);
			const blobId = await writeBlob(ctx.bucket, mime);
			prepared.push({ cid, value, blobId, parsed });
		} catch (e) {
			notCreated[cid] = {
				type: e instanceof MethodError && e.type === "tooLarge" ? "tooLarge" : "invalidProperties",
				description: (e as Error).message,
			};
		}
	}

	try {
		store.tx(() => emailSetTx());
	} catch (e) {
		// No email took up the blobs written above: GC collects them unless something names them.
		for (const { blobId } of prepared) orphanBlob(store, blobId);
		throw e;
	}
	function emailSetTx(): void {
		// Blob writes above awaited R2, so another request may have changed Email since the first
		// check. Checked again where nothing can interleave (RFC 8620 section 5.3), and oldState
		// is read here so it pairs with newState.
		checkIfInState(store, "Email", args);
		oldState = store.state("Email");
		for (const { cid, value, blobId, parsed } of prepared) {
			// A mailbox may have been destroyed while the blob was written.
			const mailboxIds = mailboxIdsFrom(store, value.mailboxIds);
			if (!mailboxIds) {
				notCreated[cid] = { type: "invalidProperties", properties: ["mailboxIds"] };
				orphanBlob(store, blobId);
				continue;
			}
			const id = insertEmail(store, {
				blobId,
				receiptId: null,
				parsed,
				receivedAt: receivedAtOf(value.receivedAt) ?? Date.now(),
				mailboxIds,
				keywords: keywordsFrom(value.keywords) ?? [],
				...(ctx.activityUsing && typeof value.draftReplaces === "string"
					? { draftReplaces: value.draftReplaces }
					: {}),
				contextualImport: false,
			});
			if (queueInboxTriage(store, id)) ctx.scheduled?.();
			const thread = store.one<{ t: string }>("SELECT thread_id AS t FROM email WHERE id = ?", id);
			created[cid] = { id, blobId, threadId: thread?.t, size: parsed.size };
		}
		const touchedThreads: string[] = [];
		const senders = args.update ? ownAddresses(store, ctx.allowedSenders) : new Set<string>();
		for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Args>)) {
			const junk = junkBefore(store, id);
			const wasImportant = !!store.one(
				"SELECT 1 AS x FROM email_keyword WHERE email_id = ? AND keyword = ?",
				id,
				IMPORTANT,
			);
			const before = captureEmailSnapshot(store, id);
			const canSampleShared = store.policy.shared && !junk.junk && !seenByAnyone(store, id);
			const err = applyEmailUpdate(store, id, patch, ctx.scheduled);
			if (canSampleShared && (!err || err === "personal") && seenByAnyone(store, id))
				sampleSharedRead(store, id);
			if (err === "personal") {
				// Personal flags never change the common classification or ReplyOwed.
				updated[id] = null;
				continue;
			}
			if (err) notUpdated[id] = err;
			else {
				noteImportantChange(store, id, wasImportant);
				recordEmailUpdateSignals(store, id, before);
				// Keywords or junkReason the server changed are returned (RFC 8620 section 5.3).
				const changed = noteJunkChange(store, id, junk, senders);
				if (changed) projectMember(store, id, changed);
				updated[id] = changed;
				if (before && !store.policy.shared) sampleHamOnRead(store, id, before.seen, junk.junk);
				// Only a mailbox change can archive; a keyword change leaves ReplyOwed alone.
				const moved = Object.keys(patch).some(
					(k) => k === "mailboxIds" || k.startsWith("mailboxIds/"),
				);
				const t = store.one<{ t: string }>("SELECT thread_id AS t FROM email WHERE id = ?", id);
				if (
					moved ||
					changed?.keywords ||
					Object.keys(patch).some((k) =>
						["keywords", "keywords/$draft", "keywords/$junk"].includes(k),
					)
				)
					refreshOrderEligibility(store, id);
				if (t && moved) touchedThreads.push(t.t);
			}
		}
		clearArchived(store, touchedThreads);
		const replacements =
			ctx.activityUsing && args.draftReplacedBy && typeof args.draftReplacedBy === "object"
				? (args.draftReplacedBy as Args)
				: undefined;
		for (const id of ids(args.destroy) ?? []) {
			if (destroyEmailRow(store, id, replacements && own(replacements, id))) destroyed.push(id);
			else notDestroyed[id] = { type: "notFound" };
		}
	}

	return {
		accountId: store.accountId,
		oldState,
		newState: store.state("Email"),
		created,
		updated,
		destroyed,
		notCreated,
		notUpdated,
		notDestroyed,
	};
}

/** Applies an Email/set update. Only mailboxIds and keywords may change. Inside a transaction. */
export function updateEmail(
	store: Store,
	id: string,
	patch: Args,
	scheduled?: (() => void) | undefined,
): SetError | null {
	const result = applyEmailUpdate(store, id, patch, scheduled);
	return result === "personal" ? null : result;
}

function applyEmailUpdate(
	store: Store,
	id: string,
	patch: Args,
	scheduled?: (() => void) | undefined,
): SetError | "personal" | null {
	if (!store.one("SELECT 1 AS x FROM email WHERE id = ?", id)) return { type: "notFound" };
	const original = {
		mailboxIds: Object.fromEntries(
			store
				.all<{ m: string }>("SELECT mailbox_id AS m FROM email_mailbox WHERE email_id = ?", id)
				.map((r) => [r.m, true]),
		),
		keywords: Object.fromEntries(
			store
				.all<{ k: string }>("SELECT keyword AS k FROM email_keyword WHERE email_id = ?", id)
				.map((r) => [r.k, true]),
		),
	};
	const member = viewingMember(store);
	const current = member ? structuredClone(original) : original;
	projectMember(store, id, current);
	for (const key of Object.keys(patch)) {
		const top = key.split("/")[0];
		if (top !== "mailboxIds" && top !== "keywords")
			return { type: "invalidProperties", properties: [top ?? key] };
	}
	let next: Args;
	try {
		// mailboxIds/<id> and keywords/<keyword> are the only paths (RFC 8621 section 4.6).
		// Keywords are case-insensitive and stored lowercase (RFC 8621 section 4.1.1).
		const normalized = Object.fromEntries(
			Object.entries(patch).map(([k, v]) => [k.startsWith("keywords/") ? k.toLowerCase() : k, v]),
		);
		// keywords/$Seen and keywords/$seen name one keyword: which one wins is undefined.
		if (Object.keys(normalized).length !== Object.keys(patch).length)
			return { type: "invalidPatch" };
		next = applyPatch(current, normalized, 2);
	} catch {
		return { type: "invalidPatch" };
	}
	let mailboxIds = mailboxIdsFrom(store, next.mailboxIds);
	if (!mailboxIds) return { type: "invalidProperties", properties: ["mailboxIds"] };
	let keywords = keywordsFrom(next.keywords);
	if (keywords === null) return { type: "invalidProperties", properties: ["keywords"] };

	if (member) {
		const result = splitMemberUpdate(store, member, id, original, current, mailboxIds, keywords);
		if (result === "forbidden") return { type: "forbidden" };
		if (result === "personal") return result;
		({ mailboxIds, keywords } = result);
	}
	const before = Object.keys(original.mailboxIds);
	const seenChanged = "$seen" in original.keywords !== keywords.includes("$seen");
	const membershipChanged =
		before.length !== mailboxIds.length || before.some((m) => !mailboxIds.includes(m));
	const released = ["$junk", "$draft"].some((k) => k in original.keywords && !keywords.includes(k));
	const entering = (membershipChanged || released) && !inboxCandidate(store, id);
	store.run("DELETE FROM email_mailbox WHERE email_id = ?", id);
	for (const m of mailboxIds)
		store.run("INSERT INTO email_mailbox (email_id, mailbox_id) VALUES (?, ?)", id, m);
	store.run("DELETE FROM email_keyword WHERE email_id = ?", id);
	for (const k of keywords)
		store.run("INSERT INTO email_keyword (email_id, keyword) VALUES (?, ?)", id, k);
	store.change("Email", id, "u");
	const moved = before
		.filter((m) => !mailboxIds.includes(m))
		.concat(mailboxIds.filter((m) => !before.includes(m)));
	touchMailboxes(store, seenChanged ? [...before, ...mailboxIds] : moved);
	if (entering && queueInboxTriage(store, id)) {
		if (store.actor && !store.actor.startsWith("agent:")) enableImportedContext(store, id);
		scheduled?.();
	}
	return null;
}

/** Emails named as a part of one message that a nested part id is resolved against. */
const MAX_PART_OWNERS = 16;

/** An email, an outbox row or an upload names `blobId` itself. */
function names(store: Store, blobId: string): boolean {
	return !!(
		store.one("SELECT 1 AS x FROM email WHERE blob_id = ? LIMIT 1", blobId) ??
		store.one("SELECT 1 AS x FROM outbox WHERE blob_id = ? LIMIT 1", blobId) ??
		(store.canReadUpload(blobId) &&
			store.one("SELECT 1 AS x FROM upload WHERE blob_id = ?", blobId))
	);
}

/**
 * Whether the account names `blobId` (knownBlob), as far as the store says: true when an email,
 * outbox row or upload names it or the message it is a part of, or (for `<base>_<n>_<k>`) the
 * email stored as part n; false when nothing does. Otherwise the part ids of the emails stored as
 * parts of its message (imported before imports copied parts) that may hold it inside their own
 * bytes, nearest first: blobOwned checks those against the message's bytes.
 */
export function blobAccess(store: Store, blobId: string): boolean | number[] {
	const part = splitPartBlobId(blobId);
	if (part === null) return names(store, blobId);
	if (names(store, part.base) || names(store, blobId)) return true;
	if (part.inner !== undefined) return names(store, `${part.base}_${part.partId}`);
	// The message itself is gone, but an email that is one of its parts may hold this part inside
	// it: its own part id maps to this one through emailPartBlobId. The nearest owner under the
	// id holds it, so the owners are tried from there down, at most MAX_PART_OWNERS of them.
	// The range is every `<base>_<digit>...` id, so the blob_id index answers it.
	const owners = partEmails(store, part.base)
		.filter((o) => o < part.partId)
		.reverse()
		.slice(0, MAX_PART_OWNERS);
	return owners.length ? owners : false;
}

/**
 * The part ids of the emails stored as parts of message `base` (`<base>_<n>`), ascending. The
 * range is every `<base>_<digit>...` id, so the blob_id index answers it.
 */
function partEmails(store: Store, base: string): number[] {
	return store
		.all<{ blob_id: string }>(
			"SELECT DISTINCT blob_id FROM email WHERE blob_id >= ? AND blob_id < ?",
			`${base}_0`,
			`${base}_:`,
		)
		.map((r) => splitPartBlobId(r.blob_id))
		.filter((o): o is { base: string; partId: number } => !!o && o.inner === undefined)
		.map((o) => o.partId)
		.sort((x, y) => x - y);
}

/**
 * The highest part id of message `base` that blobAccess still resolves through the email stored
 * as part `owner`: one past it, fewer than MAX_PART_OWNERS emails of the message sit between.
 * Imports no longer store an email as a part (they copy it), so this only grows as emails go.
 */
function ownerReach(store: Store, base: string, owner: number): number {
	const after = partEmails(store, base).filter((o) => o > owner);
	return after[MAX_PART_OWNERS - 1] ?? Number.POSITIVE_INFINITY;
}

const nestedCounts = new WeakMap<Uint8Array, Map<number, number>>();

/**
 * How many part ids after `owner` name parts of the email stored as part `owner` of `message`
 * (mailcore nestedPartCount): a message/rfc822 or message/global part at any depth whose own
 * parse numbers the same parts. 0 for anything else, such as an .eml attached as
 * application/octet-stream, whose following ids name the message's next parts. Computed once per
 * message bytes and owner.
 */
export function nestedCount(message: Uint8Array, owner: number): number {
	let byOwner = nestedCounts.get(message);
	if (!byOwner) {
		byOwner = new Map();
		nestedCounts.set(message, byOwner);
	}
	let n = byOwner.get(owner);
	if (n === undefined) {
		try {
			n = nestedPartCount(message, owner);
		} catch (e) {
			if (!(e instanceof MailcoreError)) throw e;
			n = 0;
		}
		byOwner.set(owner, n);
	}
	return n;
}

/**
 * Whether one of `owners` (blobAccess) still names an email stored as that part of `message`,
 * the bytes of the message `blobId` is a part of, and holds `blobId` inside its own bytes.
 */
export function blobOwned(
	store: Store,
	message: Uint8Array | null,
	blobId: string,
	owners: number[],
): boolean {
	const part = splitPartBlobId(blobId);
	if (!message || !part || part.inner !== undefined) return false;
	for (const owner of owners) {
		// R2 was awaited: the owner must still be there.
		if (!store.one("SELECT 1 AS x FROM email WHERE blob_id = ? LIMIT 1", `${part.base}_${owner}`))
			continue;
		if (part.partId - owner - 1 < nestedCount(message, owner)) return true;
	}
	return false;
}

/**
 * A blob this account names: an email, an outbox row or an upload refers to it (or to the message
 * it is a part of). An email stored with a part id as its blob (imported before imports copied
 * parts) names that part, the parts inside it that nestedCount verifies against the message, and
 * `<blobId>_<k>` for its own part k. Anything else may be mid-GC, so methods that take a blob id
 * refuse it. A method that reads the blob too uses blobAccess and blobOwned with ParentReads, so
 * the message is charged and read once.
 */
export async function knownBlob(store: Store, bucket: R2Bucket, blobId: string): Promise<boolean> {
	const access = blobAccess(store, blobId);
	if (typeof access === "boolean") return access;
	return blobOwned(store, await readBlob(bucket, parentOf(blobId)), blobId, access);
}

type SentParts = Pick<
	ParsedEmail,
	| "from"
	| "fromCount"
	| "fromAddresses"
	| "headers"
	| "headersTruncated"
	| "truncated"
	| "to"
	| "cc"
	| "bcc"
>;

/**
 * The To/Cc/Bcc addresses of a Sent email whose single From address is one of the owner's
 * (`ownSet`), lowercased, without the owner's own addresses. Empty for any other From.
 */
export function sentRecipients(parsed: SentParts, ownSet: Set<string>): string[] {
	const from = singleFrom(parsed);
	if (!from || !ownSet.has(from)) return [];
	const seen = new Set<string>();
	for (const list of [parsed.to, parsed.cc, parsed.bcc]) {
		for (const a of list ?? []) {
			const addr = a.email?.trim().toLowerCase();
			if (!addr?.includes("@") || ownSet.has(addr)) continue;
			seen.add(addr);
		}
	}
	return [...seen];
}

/**
 * Records the recipients of an owner import into Sent (`sentRecipients`) in `correspondent`, so
 * imported Sent history informs `isContact()`. Inside a transaction.
 */
export function recordSentCorrespondents(
	store: Store,
	parsed: SentParts,
	at: number,
	ownSet: Set<string>,
): void {
	for (const addr of sentRecipients(parsed, ownSet))
		store.run(
			`INSERT INTO correspondent (address, first_at, last_at) VALUES (?, ?, ?)
			 ON CONFLICT (address) DO UPDATE SET
				first_at = MIN(first_at, excluded.first_at),
				last_at = MAX(last_at, excluded.last_at)`,
			addr,
			at,
			at,
		);
}

export async function emailImport(ctx: MailContext, args: Args): Promise<Args> {
	const { store } = ctx;
	checkIfInState(store, "Email", args);
	let oldState = store.state("Email");
	const created: Args = resultMap();
	const notCreated: Record<string, SetError> = resultMap();
	const emails = args.emails ?? {};
	if (!emails || typeof emails !== "object" || Array.isArray(emails))
		throw new MethodError("invalidArguments", "emails");
	// Every entry is checked and its message charged before any blob is read or copied. Each is
	// read whole (a part with its message, once however many entries name it), and one call reads
	// at most MAX_GET_BLOB_BYTES, the first always.
	const checked: { cid: string; value: Args; blobId: string; access: true | number[] }[] = [];
	const reads = new ParentReads(
		ctx.bucket,
		MAX_GET_BLOB_BYTES,
		tooLarge("messages", MAX_GET_BLOB_BYTES, "import fewer"),
	);
	for (const [cid, value] of Object.entries(emails as Record<string, Args>)) {
		if (!value || typeof value !== "object") {
			notCreated[cid] = { type: "invalidProperties" };
			continue;
		}
		const access = typeof value.blobId === "string" ? blobAccess(store, value.blobId) : false;
		if (access === false) {
			notCreated[cid] = { type: "blobNotFound", notFound: [value.blobId] };
			continue;
		}
		const bad = newEmailError(store, value);
		if (bad) {
			notCreated[cid] = bad;
			continue;
		}
		checked.push({ cid, value, blobId: value.blobId as string, access });
	}
	for (const c of checked) await reads.charge(c.blobId);
	const order = new Map(checked.map((c, i) => [c.cid, i]));
	const prepared: {
		cid: string;
		value: Args;
		parsed: ParsedEmail;
		blobId: string;
		copied: boolean;
		links: LoginAnchor[];
	}[] = [];
	// Every entry's parse is held until the transaction, so one call holds at most
	// MAX_GET_PARSED_BYTES of them (the first entry always).
	let parsedBytes = 0;
	try {
		for (const { cid, value, blobId: source, access } of byParent(
			checked,
			(c) => c.blobId,
		).flat()) {
			const message = await reads.read(source);
			const owned = access === true || blobOwned(store, message, source, access);
			const bytes = message && owned ? blobFrom(message, source) : null;
			if (!bytes) {
				notCreated[cid] = { type: "blobNotFound", notFound: [source] };
				continue;
			}
			let parsed: ParsedEmail;
			try {
				const json = parseEmailJson(bytes);
				parsedBytes += utf8Length(json);
				if (parsedBytes > MAX_GET_PARSED_BYTES && prepared.length > 0)
					throw new MethodError(
						"requestTooLarge",
						`message structures over ${MAX_GET_PARSED_BYTES} bytes in one call; import fewer`,
					);
				parsed = JSON.parse(json) as ParsedEmail;
			} catch (err) {
				if (err instanceof MethodError) throw err;
				notCreated[cid] = { type: "invalidEmail" };
				continue;
			}
			const links = loginAnchors(bytes, parsed);
			parsedBytes += utf8Length(JSON.stringify(links));
			if (parsedBytes > MAX_GET_PARSED_BYTES && prepared.length > 0)
				throw new MethodError("requestTooLarge", "import fewer messages");
			// A part of another message (an attached .eml) gets its own blob, so the import keeps its
			// bytes after that message is destroyed and collected.
			const copied = !!splitPartBlobId(source);
			const blobId = copied ? await writeBlob(ctx.bucket, bytes) : source;
			prepared.push({ cid, value, parsed, blobId, copied, links });
		}
	} catch (e) {
		for (const p of prepared) if (p.copied) orphanBlob(store, p.blobId);
		throw e;
	}
	reads.release();
	// Created in the order the entries were given.
	prepared.sort((x, y) => (order.get(x.cid) as number) - (order.get(y.cid) as number));
	try {
		store.tx(() => importTx());
	} catch (e) {
		// No email took up the copies written above: GC collects them unless something names them.
		for (const p of prepared) if (p.copied) orphanBlob(store, p.blobId);
		throw e;
	}
	function importTx(): void {
		// Blob reads above awaited R2: check and read the state where nothing can interleave.
		checkIfInState(store, "Email", args);
		oldState = store.state("Email");
		const inboxId = mailboxByRole(store, "inbox");
		const junkId = mailboxByRole(store, "junk");
		const sentId = mailboxByRole(store, "sent");
		const allowed = ctx.allowedSenders ?? [];
		// Send-as addresses and identities: mail from any of them is the owner's.
		const allowedSet = ownAddresses(store, allowed);
		for (const { cid, value, parsed, blobId, copied, links } of prepared) {
			// A mailbox may have been destroyed while the blob was read.
			const bad = newEmailError(store, value);
			const mailboxIds = mailboxIdsFrom(store, value.mailboxIds);
			if (bad || !mailboxIds) {
				notCreated[cid] = bad ?? { type: "invalidProperties", properties: ["mailboxIds"] };
				if (copied) orphanBlob(store, blobId);
				continue;
			}
			const receivedAt = receivedAtOf(value.receivedAt) ?? Date.now();
			const keywords = keywordsFrom(value.keywords) ?? [];
			const inInbox = !!inboxId && mailboxIds.includes(inboxId);
			const isJunkImport = (!!junkId && mailboxIds.includes(junkId)) || keywords.includes("$junk");
			const ownerImport = store.actor === "owner";
			const triage =
				inInbox && !isJunkImport
					? runTriage(store, parsed, allowed, links, [], ctx.domain, undefined, {
							ownerImport,
							noReceipt: true,
						})
					: null;
			if (triage?.importance === "high" && !keywords.includes(IMPORTANT)) {
				keywords.push(IMPORTANT);
			}
			const id = insertEmail(store, {
				blobId,
				receiptId: null,
				parsed,
				receivedAt,
				mailboxIds,
				keywords,
				importedBy: store.actor,
				contextualImport: args.contextual === true && !!ctx.contextualAIEnabled,
			});
			if (!inInbox && !isJunkImport && ownerImport && !store.policy.shared) {
				const order = runTriage(store, parsed, allowed, links, [], ctx.domain, id).orderEvidence;
				if (order) saveOrder(store, id, order, "create");
			}
			if (triage) {
				recordImportedTriage(store, id, triage);
				if (
					args.contextual === true &&
					ctx.contextualAIEnabled &&
					triage.needsContextual &&
					queueInboxTriage(store, id, triage.rollupOnly)
				)
					ctx.scheduled?.();
			}
			if (ownerImport && sentId && mailboxIds.includes(sentId)) {
				recordSentCorrespondents(store, parsed, receivedAt, allowedSet);
			}
			const t = store.one<{ t: string }>("SELECT thread_id AS t FROM email WHERE id = ?", id)?.t;
			created[cid] = { id, blobId, threadId: t, size: parsed.size };
		}
	}
	return {
		accountId: store.accountId,
		oldState,
		newState: store.state("Email"),
		created,
		notCreated,
	};
}

export async function emailParse(ctx: MailContext, args: Args): Promise<Args> {
	const parsed: Args = resultMap();
	const notParsable: string[] = [];
	const notFound: string[] = [];
	const blobIds = ids(args.blobIds);
	if (!blobIds) throw new MethodError("invalidArguments", "blobIds");
	if (blobIds.length > MAX_GET) throw new MethodError("requestTooLarge");
	// Only blobs the account still names: anything else may be mid-GC. A part is read from its
	// whole message, so the message's size counts, once however many of its parts are asked for.
	// As Email/get: every message is charged before the first read, and one call reads at most
	// MAX_GET_BLOB_BYTES, the first always.
	const reads = new ParentReads(
		ctx.bucket,
		MAX_GET_BLOB_BYTES,
		tooLarge("blobs", MAX_GET_BLOB_BYTES, "request fewer ids"),
	);
	const wanted = [...new Set(blobIds)].map((blobId) => ({
		blobId,
		access: blobAccess(ctx.store, blobId),
	}));
	for (const w of wanted) if (w.access !== false) await reads.charge(w.blobId);
	const result = new Map<string, Args | "notFound" | "notParsable">();
	for (const { blobId, access } of byParent(wanted, (w) => w.blobId).flat()) {
		const message = access === false ? null : await reads.read(blobId);
		const owned = access === true || (!!access && blobOwned(ctx.store, message, blobId, access));
		const bytes = message && owned ? blobFrom(message, blobId) : null;
		if (!bytes) {
			result.set(blobId, "notFound");
			continue;
		}
		try {
			const p = parseEmail(bytes);
			result.set(blobId, {
				blobId,
				messageId: p.messageId,
				inReplyTo: p.inReplyTo,
				references: p.references,
				sender: p.sender,
				from: p.from,
				to: p.to,
				cc: p.cc,
				bcc: p.bcc,
				replyTo: p.replyTo,
				subject: p.subject,
				sentAt: p.sentAt === null ? null : utc(p.sentAt * 1000),
				hasAttachment: p.hasAttachment,
				preview: p.preview,
				size: p.size,
			});
		} catch {
			result.set(blobId, "notParsable");
		}
	}
	reads.release();
	for (const { blobId } of wanted) {
		const r = result.get(blobId);
		if (r === "notFound") notFound.push(blobId);
		else if (r === "notParsable") notParsable.push(blobId);
		else parsed[blobId] = r;
	}
	return { accountId: ctx.store.accountId, parsed, notParsable, notFound };
}

// ---------------------------------------------------------------------------------------------
// SearchSnippet/get (RFC 8621 section 5). The index is contentless, so snippets highlight the
// filter's terms in the subject and the stored preview, not in the full body.

function filterTerms(filter: unknown, out: string[] = []): string[] {
	if (!filter || typeof filter !== "object") return out;
	const f = filter as Args;
	if (Array.isArray(f.conditions)) for (const c of f.conditions) filterTerms(c, out);
	for (const key of ["text", "subject", "body"]) {
		if (typeof f[key] === "string")
			out.push(
				...(f[key] as string)
					.split(/\s+/)
					.map((t) => t.replace(/"/g, ""))
					.filter(Boolean),
			);
	}
	return out;
}

const escapeHtml = (s: string) =>
	s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Escapes `text` and wraps prefix matches of `terms` in <mark>. Null when nothing matches. */
export function highlight(text: string | null, terms: string[]): string | null {
	if (!text || !terms.length) return null;
	const pattern = new RegExp(
		`((?:${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})[\\p{L}\\p{N}]*)`,
		"giu",
	);
	if (!pattern.test(text)) return null;
	pattern.lastIndex = 0;
	return text
		.split(pattern)
		.map((part, i) => (i % 2 ? `<mark>${escapeHtml(part)}</mark>` : escapeHtml(part)))
		.join("");
}

export function searchSnippetGet(ctx: MailContext, args: Args): Args {
	const terms = filterTerms(args.filter);
	const list: Args[] = [];
	const notFound: string[] = [];
	const emailIds = ids(args.emailIds);
	if (!emailIds) throw new MethodError("invalidArguments", "emailIds");
	if (emailIds.length > MAX_GET) throw new MethodError("requestTooLarge");
	for (const emailId of emailIds) {
		const row = ctx.store.one<{ subject: string | null; preview: string }>(
			"SELECT subject, preview FROM email WHERE id = ?",
			emailId,
		);
		if (!row) {
			notFound.push(emailId);
			continue;
		}
		list.push({
			emailId,
			subject: highlight(row.subject, terms),
			preview: highlight(row.preview, terms),
		});
	}
	return { accountId: ctx.store.accountId, list, notFound };
}
