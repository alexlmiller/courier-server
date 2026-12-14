// SPDX-License-Identifier: AGPL-3.0-only
// Calendar sync rules and connected Google accounts (docs/extensions/calendar.md "Sync
// rules"): the management layer shared by JMAP (`CalendarSyncRule/*`, `CalendarAccount/*`) and the
// admin page.
import type { Store } from "../account/store";
import { providerCalendarId } from "../dav/google-sync";
import { DavHandler } from "../dav/handler";
import {
	type Planned,
	parseSettings,
	plan,
	type RuleRow,
	type RuleSettings,
	readSettings,
	removeCopies,
} from "../dav/sync-rules";
import { scheduleRule } from "../dav/sync-touch";
import { newId } from "../util/ids";
import { type Args, MethodError } from "./protocol";

const iso = (ms: number | null) =>
	ms === null ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

// ---------------------------------------------------------------------------------------------
// Calendars as rules see them

export interface SyncCalendar {
	id: string;
	slug: string;
	name: string;
	color: string | null;
	/** `server` for a calendar that lives here only, `google` for a mirror, `feed` for a feed. */
	kind: "server" | "google" | "feed";
	/** The connected account of a mirror, or null (a server calendar, or the legacy secret). */
	accountId: string | null;
	googleCalendarId: string | null;
	mode: string | null;
	/** Whether a rule may write copies to it. */
	writable: boolean;
	lastSyncAt: string | null;
	lastError: string | null;
}

type CalRow = {
	id: string;
	slug: string;
	display_name: string;
	color: string | null;
	feed_id: string | null;
	google_calendar_id: string | null;
	account_id: string | null;
	mode: string | null;
	last_success_at: number | null;
	last_error: string | null;
};

export function listSyncCalendars(store: Store): SyncCalendar[] {
	return store
		.all<CalRow>(
			`SELECT c.id, c.slug, c.display_name, c.color, c.feed_id,
				g.google_calendar_id, g.account_id, g.mode, g.last_success_at, g.last_error
			 FROM dav_collection c LEFT JOIN google_cal_sync g ON g.collection_id = c.id
			 WHERE c.kind = 'calendar' ORDER BY c.feed_id IS NOT NULL, c.display_name, c.slug`,
		)
		.map((r) => ({
			id: r.id,
			slug: r.slug,
			name: r.display_name || r.slug,
			color: r.color,
			kind: r.feed_id ? "feed" : r.google_calendar_id ? "google" : "server",
			accountId: r.account_id,
			googleCalendarId: r.google_calendar_id
				? providerCalendarId(r.google_calendar_id, r.account_id)
				: null,
			mode: r.mode,
			writable: !r.feed_id && r.mode !== "read-only",
			lastSyncAt: iso(r.last_success_at),
			lastError: r.last_error,
		}));
}

// ---------------------------------------------------------------------------------------------
// Accounts

export interface CalendarAccountView {
	id: string;
	email: string;
	state: "ok" | "reconnect";
	lastError: string | null;
	lastOkAt: string | null;
	createdAt: string | null;
	/** The mirrors that use it. */
	calendars: number;
}

export function listAccounts(store: Store): CalendarAccountView[] {
	return store
		.all<{
			id: string;
			email: string;
			state: string;
			last_error: string | null;
			last_ok_at: number | null;
			created_at: number;
			n: number;
		}>(
			// No token (after a restore, which doesn't bring tokens back) reads as a sign-in to redo.
			`SELECT a.id, a.email, a.last_error, a.last_ok_at, a.created_at,
				CASE WHEN t.account_id IS NULL THEN 'reconnect' ELSE a.state END AS state,
				(SELECT COUNT(*) FROM google_cal_sync g WHERE g.account_id = a.id) AS n
			 FROM cal_account a LEFT JOIN cal_account_token t ON t.account_id = a.id ORDER BY a.email`,
		)
		.map((r) => ({
			id: r.id,
			email: r.email,
			state: r.state === "reconnect" ? "reconnect" : "ok",
			lastError: r.last_error,
			lastOkAt: iso(r.last_ok_at),
			createdAt: iso(r.created_at),
			calendars: r.n,
		}));
}

/** Stores a connected account and its sealed refresh token. Connecting again replaces the token. */
export function saveAccount(store: Store, email: string, sealed: string, now: number): string {
	const address = email.trim().toLowerCase();
	return store.tx(() => {
		let id = store.one<{ id: string }>("SELECT id FROM cal_account WHERE email = ?", address)?.id;
		if (id)
			store.run(
				"UPDATE cal_account SET state = 'ok', last_error = NULL, last_ok_at = ? WHERE id = ?",
				now,
				id,
			);
		else {
			id = newId("ga");
			store.run(
				"INSERT INTO cal_account (id, email, created_at, last_ok_at) VALUES (?, ?, ?, ?)",
				id,
				address,
				now,
				now,
			);
		}
		store.run(
			"INSERT INTO cal_account_token (account_id, sealed) VALUES (?, ?) ON CONFLICT (account_id) DO UPDATE SET sealed = excluded.sealed",
			id,
			sealed,
		);
		return id;
	});
}

/** Removes an account no mirror uses. Returns why not, or null when it is gone. */
export function removeAccount(store: Store, id: string): "notFound" | "inUse" | null {
	return store.tx(() => {
		if (!store.one("SELECT 1 FROM cal_account WHERE id = ?", id)) return "notFound";
		if (store.one("SELECT 1 FROM google_cal_sync WHERE account_id = ?", id)) return "inUse";
		store.run("DELETE FROM cal_account_token WHERE account_id = ?", id);
		store.run("DELETE FROM cal_account WHERE id = ?", id);
		return null;
	});
}

// ---------------------------------------------------------------------------------------------
// Rules

export interface SyncRuleView extends RuleSettings {
	id: string;
	sourceId: string;
	destId: string;
	sourceName: string;
	destName: string;
	state: "on" | "paused";
	/** Copies on the destination now. */
	copies: number;
	/** A check is queued or running. */
	pending: boolean;
	lastCheckAt: string | null;
	lastChangeAt: string | null;
	lastError: string | null;
	log: { at: string | null; text: string }[];
}

const LOG_SHOWN = 20;
const LOG_KEPT = 200;

function names(store: Store): Map<string, string> {
	return new Map(listSyncCalendars(store).map((c) => [c.id, c.name]));
}

function view(store: Store, r: RuleRow, name: Map<string, string>): SyncRuleView {
	return {
		id: r.id,
		sourceId: r.source_id,
		destId: r.dest_id,
		sourceName: name.get(r.source_id) ?? "",
		destName: name.get(r.dest_id) ?? "",
		state: r.state === "paused" ? "paused" : "on",
		...parseSettings(r.settings),
		copies:
			store.one<{ n: number }>(
				"SELECT COUNT(*) AS n FROM cal_sync_copy WHERE rule_id = ? AND state = 'active'",
				r.id,
			)?.n ?? 0,
		pending: r.apply_due !== null,
		lastCheckAt: iso(r.last_check_at),
		lastChangeAt: iso(r.last_change_at),
		lastError: r.last_error,
		log: store
			.all<{ at: number; text: string }>(
				"SELECT at, text FROM cal_sync_log WHERE rule_id = ? ORDER BY id DESC LIMIT ?",
				r.id,
				LOG_SHOWN,
			)
			.map((l) => ({ at: iso(l.at), text: l.text })),
	};
}

export function listRules(store: Store): SyncRuleView[] {
	const name = names(store);
	return store
		.all<RuleRow>("SELECT * FROM cal_sync_rule ORDER BY created_at, id")
		.map((r) => view(store, r, name));
}

function oneRule(store: Store, id: string): SyncRuleView | null {
	const r = store.one<RuleRow>("SELECT * FROM cal_sync_rule WHERE id = ?", id);
	return r ? view(store, r, names(store)) : null;
}

/** Drops all but the newest log lines of every rule. */
export function trimSyncLog(store: Store): void {
	store.run(
		`DELETE FROM cal_sync_log WHERE id IN (
			SELECT id FROM (
				SELECT id, ROW_NUMBER() OVER (PARTITION BY rule_id ORDER BY id DESC) AS n FROM cal_sync_log
			) WHERE n > ?)`,
		LOG_KEPT,
	);
}

function checkPair(store: Store, sourceId: unknown, destId: unknown): void {
	if (typeof sourceId !== "string" || typeof destId !== "string")
		throw new Error("sourceId and destId are required");
	if (sourceId === destId) throw new Error("sourceId and destId are the same calendar");
	const cals = new Map(listSyncCalendars(store).map((c) => [c.id, c]));
	if (!cals.get(sourceId)) throw new Error("sourceId is not a calendar");
	const dest = cals.get(destId);
	if (!dest) throw new Error("destId is not a calendar");
	if (!dest.writable) throw new Error("destId is view only: copies can't be written to it");
}

/**
 * Creates the rule from `sourceId` to `destId`, and with `bothWays` the one back, and queues their
 * first run. Throws with the property at fault.
 */
export function createRules(store: Store, spec: Args, now: number): SyncRuleView[] {
	const settings = readSettings(spec);
	const pairs: [unknown, unknown][] = [[spec.sourceId, spec.destId]];
	if (spec.bothWays === true) pairs.push([spec.destId, spec.sourceId]);
	return store.tx(() => {
		const ids: string[] = [];
		for (const [source, dest] of pairs) {
			checkPair(store, source, dest);
			if (
				store.one(
					"SELECT 1 FROM cal_sync_rule WHERE source_id = ? AND dest_id = ?",
					source as string,
					dest as string,
				)
			)
				throw new Error("a rule between these calendars already exists");
			const id = newId("sr");
			store.run(
				"INSERT INTO cal_sync_rule (id, source_id, dest_id, settings, created_at) VALUES (?, ?, ?, ?, ?)",
				id,
				source as string,
				dest as string,
				JSON.stringify(settings),
				now,
			);
			store.run(
				"INSERT INTO cal_sync_log (rule_id, at, text) VALUES (?, ?, 'rule created')",
				id,
				now,
			);
			scheduleRule(store, id, now);
			ids.push(id);
		}
		return ids.map((id) => oneRule(store, id) as SyncRuleView);
	});
}

const SETTING_KEYS = ["showAs", "label", "color", "noReply", "allDay", "hours", "weeks"];

/**
 * Changes a rule: its settings, `state` (`on` or `paused`), or `check: true` to run it now. An
 * agent may only pause, resume and check. Returns null when there is no such rule.
 */
export function updateRule(
	store: Store,
	id: string,
	patch: Args,
	agent: boolean,
	now: number,
): SyncRuleView | null {
	return store.tx(() => {
		const row = store.one<RuleRow>("SELECT * FROM cal_sync_rule WHERE id = ?", id);
		if (!row) return null;
		for (const key of Object.keys(patch)) {
			if (key === "state" || key === "check") continue;
			if (!SETTING_KEYS.includes(key)) throw new Error(`${key} can't be changed`);
			if (agent)
				throw new MethodError("forbidden", "agents can only pause, resume and check a rule");
		}
		if (SETTING_KEYS.some((k) => k in patch)) {
			const next = readSettings(patch, parseSettings(row.settings));
			store.run("UPDATE cal_sync_rule SET settings = ? WHERE id = ?", JSON.stringify(next), id);
			store.run(
				"INSERT INTO cal_sync_log (rule_id, at, text) VALUES (?, ?, 'settings changed')",
				id,
				now,
			);
		}
		if (patch.state !== undefined) {
			if (patch.state !== "on" && patch.state !== "paused")
				throw new Error("state must be on or paused");
			if (patch.state !== row.state) {
				store.run(
					"UPDATE cal_sync_rule SET state = ?, apply_due = NULL WHERE id = ?",
					patch.state,
					id,
				);
				store.run(
					"INSERT INTO cal_sync_log (rule_id, at, text) VALUES (?, ?, ?)",
					id,
					now,
					patch.state === "on" ? "resumed" : "paused",
				);
			}
		}
		// A job from before a pause may still be queued; clearing apply_due lets this one in, and
		// the older job finds nothing left to do.
		if (patch.check === true)
			store.run("UPDATE cal_sync_rule SET apply_due = NULL WHERE id = ?", id);
		scheduleRule(store, id, now);
		return oneRule(store, id);
	});
}

/** Removes a rule and, unless `keepCopies`, the copies it made that haven't ended. */
export function destroyRule(
	store: Store,
	addresses: string[],
	id: string,
	keepCopies: boolean,
	now: number,
): { removed: number } | null {
	return store.tx(() => {
		const row = store.one<RuleRow>("SELECT * FROM cal_sync_rule WHERE id = ?", id);
		if (!row) return null;
		const dav = new DavHandler(store, store.accountId, addresses);
		const removed = keepCopies ? 0 : removeCopies(store, dav, row, now);
		store.run("DELETE FROM cal_sync_copy WHERE rule_id = ?", id);
		store.run("DELETE FROM cal_sync_log WHERE rule_id = ?", id);
		store.run("DELETE FROM cal_sync_rule WHERE id = ?", id);
		return { removed };
	});
}

const PREVIEW_ROWS = 50;

export interface RulePreview {
	total: number;
	copies: {
		start: string | null;
		end: string | null;
		allDay: boolean;
		title: string;
		sourceTitle: string;
		free: boolean;
	}[];
	skippedTotal: number;
	skipped: { start: string | null; title: string; reason: string }[];
	/** Series too long to expand, which get no copies. */
	incomplete: number;
}

/** What a rule with these settings would copy, without writing anything. */
export function previewRule(
	store: Store,
	addresses: string[],
	spec: Args,
	now: number,
): RulePreview {
	checkPair(store, spec.sourceId, spec.destId);
	const settings = readSettings(spec);
	const dav = new DavHandler(store, store.accountId, addresses);
	const me = new Set(addresses.map((a) => a.toLowerCase()));
	const p: Planned = plan(dav, spec.sourceId as string, spec.destId as string, settings, me, now);
	return {
		total: p.copies.length,
		copies: p.copies.slice(0, PREVIEW_ROWS).map((c) => ({
			start: iso(c.copy.start),
			end: iso(c.copy.end),
			allDay: c.copy.allDay,
			title: c.copy.title,
			sourceTitle: c.sourceTitle,
			free: c.copy.free,
		})),
		skippedTotal: p.skipped.length,
		skipped: p.skipped
			.sort((a, b) => a.start - b.start)
			.slice(0, PREVIEW_ROWS)
			.map((s) => ({ start: iso(s.start), title: s.title, reason: s.reason })),
		incomplete: p.incomplete,
	};
}

// ---------------------------------------------------------------------------------------------
// JMAP methods

type SetError = { type: string; description?: string };

function setError(e: unknown): SetError {
	if (e instanceof MethodError) throw e;
	return { type: "invalidProperties", description: (e as Error).message };
}

function setResponse(accountId: string, parts: Record<string, Record<string, unknown> | string[]>) {
	const out: Record<string, unknown> = { accountId };
	for (const [k, v] of Object.entries(parts))
		if (!k.startsWith("not") || (Array.isArray(v) ? v.length : Object.keys(v).length)) out[k] = v;
	return out;
}

export interface SyncContext {
	store: Store;
	allowedSenders?: string[];
	scheduled?: () => void;
}

export const syncRuleMethods = {
	get: (ctx: SyncContext) => ({ accountId: ctx.store.accountId, list: listRules(ctx.store) }),

	set: (ctx: SyncContext, args: Args) => {
		const agent = !!ctx.store.actor?.startsWith("agent:");
		const now = Date.now();
		const created: Record<string, unknown> = {};
		const notCreated: Record<string, unknown> = {};
		const updated: Record<string, unknown> = {};
		const notUpdated: Record<string, unknown> = {};
		const destroyed: string[] = [];
		const notDestroyed: Record<string, unknown> = {};
		if (args.create && typeof args.create === "object") {
			if (agent) throw new MethodError("forbidden", "agents can't create sync rules");
			for (const [cid, spec] of Object.entries(args.create as Record<string, Args>)) {
				try {
					const made = createRules(ctx.store, spec ?? {}, now);
					created[cid] = made[0];
					if (made[1]) created[`${cid}-back`] = made[1];
				} catch (e) {
					notCreated[cid] = setError(e);
				}
			}
		}
		if (args.update && typeof args.update === "object") {
			for (const [id, patch] of Object.entries(args.update as Record<string, Args>)) {
				try {
					const res = updateRule(ctx.store, id, patch ?? {}, agent, now);
					if (res) updated[id] = res;
					else notUpdated[id] = { type: "notFound" };
				} catch (e) {
					notUpdated[id] = setError(e);
				}
			}
		}
		if (Array.isArray(args.destroy)) {
			if (agent) throw new MethodError("forbidden", "agents can't delete sync rules");
			for (const id of args.destroy as string[]) {
				if (destroyRule(ctx.store, ctx.allowedSenders ?? [], id, args.keepCopies === true, now))
					destroyed.push(id);
				else notDestroyed[id] = { type: "notFound" };
			}
		}
		ctx.scheduled?.();
		return setResponse(ctx.store.accountId, {
			created,
			updated,
			destroyed,
			notCreated,
			notUpdated,
			notDestroyed,
		});
	},

	preview: (ctx: SyncContext, args: Args) => {
		try {
			return {
				accountId: ctx.store.accountId,
				...previewRule(ctx.store, ctx.allowedSenders ?? [], args, Date.now()),
			};
		} catch (e) {
			throw new MethodError("invalidArguments", (e as Error).message);
		}
	},
};

export const calendarAccountMethods = {
	get: (ctx: SyncContext) => ({
		accountId: ctx.store.accountId,
		list: listAccounts(ctx.store),
		calendars: listSyncCalendars(ctx.store),
	}),

	set: (ctx: SyncContext, args: Args) => {
		if (ctx.store.actor?.startsWith("agent:"))
			throw new MethodError("forbidden", "agents can't change connected accounts");
		const destroyed: string[] = [];
		const notDestroyed: Record<string, unknown> = {};
		const notCreated: Record<string, unknown> = {};
		for (const cid of Object.keys((args.create as object) ?? {}))
			notCreated[cid] = { type: "forbidden", description: "connect an account on the admin page" };
		for (const id of Array.isArray(args.destroy) ? (args.destroy as string[]) : []) {
			const why = removeAccount(ctx.store, id);
			if (!why) destroyed.push(id);
			else
				notDestroyed[id] =
					why === "inUse"
						? { type: "forbidden", description: "calendars still use this account" }
						: { type: "notFound" };
		}
		return setResponse(ctx.store.accountId, { destroyed, notCreated, notDestroyed });
	},
};
