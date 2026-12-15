// SPDX-License-Identifier: AGPL-3.0-only
// CalendarFeed (docs/extensions/calendar.md "Type: CalendarFeed"): an ICS feed the
// owner subscribes to, fetched by job `feed` into a read-only calendar collection.
import type { Store } from "../account/store";
import {
	backoffMinutes,
	type FeedError,
	type Fetcher,
	feedUrl,
	fetchFeed,
	MAX_FEEDS,
	MAX_INTERVAL_MINUTES,
	MIN_INTERVAL_MINUTES,
	sameEvent,
	splitFeed,
	unsealUrl,
} from "../dav/feed";
import { DavHandler } from "../dav/handler";
import type { MailContext } from "./mail";
import { readObject, type TypeDef, writeObject } from "./objects";
import type { Args, SetError } from "./protocol";

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

function agent(store: Store): SetError | null {
	return store.actor?.startsWith("agent:")
		? { type: "forbidden", description: "agents can't change calendar feeds" }
		: null;
}

/** Queues the feed's next fetch. Jobs of an earlier generation do nothing when they run. */
export function scheduleFeed(store: Store, feedId: string, dueAt: number): void {
	store.run("UPDATE feed_fetch SET gen = gen + 1 WHERE feed_id = ?", feedId);
	const gen = store.one<{ gen: number }>("SELECT gen FROM feed_fetch WHERE feed_id = ?", feedId);
	if (gen) store.enqueueJob("feed", dueAt, { feedId, gen: gen.gen });
}

/** The sealed form of a URL in this request, or the reason there is none. */
function sealed(ctx: MailContext, input: unknown): { url: URL; sealed: string } | SetError {
	if (!ctx.feedSeals)
		return { type: "forbidden", description: "feeds are off: FEED_URL_KEY is not set" };
	const url = typeof input === "string" ? feedUrl(input, ctx.domain) : null;
	const seal = url && typeof input === "string" ? ctx.feedSeals.get(input) : undefined;
	if (!url || !seal)
		return {
			type: "invalidProperties",
			properties: ["url"],
			description: "an https address on a public host name",
		};
	return { url, sealed: seal };
}

const interval = (v: unknown) =>
	typeof v === "number" &&
	Number.isInteger(v) &&
	v >= MIN_INTERVAL_MINUTES &&
	v <= MAX_INTERVAL_MINUTES;

export const CALENDAR_FEED: TypeDef = {
	name: "CalendarFeed",
	unique: "creationId",
	properties: {
		creationId: { type: "Id", immutable: true, maxBytes: 66 },
		/** Write-only: stored sealed in feed_fetch, and null here. */
		url: { type: "string", required: true, maxBytes: 2100 },
		urlHost: { type: "string", serverSet: true },
		name: { type: "string", required: true, immutable: true, maxBytes: 300 },
		color: { type: "string", immutable: true, maxBytes: 20 },
		calendarHref: { type: "string", serverSet: true },
		intervalMinutes: { type: "any", default: MIN_INTERVAL_MINUTES },
		alerts: { type: "boolean", default: false },
		lastAttemptAt: { type: "UTCDate", serverSet: true },
		lastSuccessAt: { type: "UTCDate", serverSet: true },
		failingSince: { type: "UTCDate", serverSet: true },
		lastError: { type: "string", serverSet: true },
		eventCount: { type: "any", serverSet: true },
	},
	maxObjects: MAX_FEEDS,
	beforeCreate: (ctx, obj) => {
		const refused = agent(ctx.store);
		if (refused) return refused;
		if (
			obj.creationId != null &&
			!/^new-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(String(obj.creationId))
		)
			return { type: "invalidProperties", properties: ["creationId"] };
		if (!interval(obj.intervalMinutes))
			return { type: "invalidProperties", properties: ["intervalMinutes"] };
		if (obj.color !== null && !/^#[0-9A-Fa-f]{6}$/.test(String(obj.color)))
			return { type: "invalidProperties", properties: ["color"] };
		if (!String(obj.name).trim()) return { type: "invalidProperties", properties: ["name"] };
		const s = sealed(ctx, obj.url);
		if ("type" in s) return s;
		const dav = new DavHandler(ctx.store, ctx.store.accountId);
		const href = dav.createFeedCollection(
			obj.id as string,
			String(obj.name),
			(obj.color as string | null) ?? null,
		);
		if (!href) return { type: "overQuota", description: "too many calendars" };
		if (obj.alerts === true) dav.setFeedAlerts(obj.id as string, true);
		ctx.store.run(
			"INSERT INTO feed_fetch (feed_id, sealed_url) VALUES (?, ?)",
			obj.id as string,
			s.sealed,
		);
		Object.assign(obj, {
			url: null,
			urlHost: s.url.hostname,
			calendarHref: href,
			lastAttemptAt: null,
			lastSuccessAt: null,
			failingSince: null,
			lastError: null,
			eventCount: 0,
		});
		return null;
	},
	afterCreate: (ctx, obj) => {
		scheduleFeed(ctx.store, obj.id as string, Date.now());
		ctx.scheduled?.();
	},
	beforeUpdate: (ctx, obj, patch) => {
		const refused = agent(ctx.store);
		if (refused) return refused;
		if ("intervalMinutes" in patch && !interval(patch.intervalMinutes))
			return { type: "invalidProperties", properties: ["intervalMinutes"] };
		// The stored value is always null: writing null back changes nothing.
		if ("url" in patch && patch.url !== null) {
			const s = sealed(ctx, patch.url);
			if ("type" in s) return s;
			ctx.store.run(
				"UPDATE feed_fetch SET sealed_url = ?, etag = NULL, last_modified = NULL, wait_minutes = 0 WHERE feed_id = ?",
				s.sealed,
				obj.id as string,
			);
			Object.assign(patch, { url: null, urlHost: s.url.hostname });
			scheduleFeed(ctx.store, obj.id as string, Date.now());
			ctx.scheduled?.();
		}
		return null;
	},
	afterUpdate: (ctx, obj, before) => {
		const id = obj.id as string;
		if (obj.alerts !== before.alerts) {
			new DavHandler(ctx.store, ctx.store.accountId, ctx.allowedSenders).setFeedAlerts(
				id,
				obj.alerts === true,
			);
			ctx.scheduled?.();
		}
		if (obj.intervalMinutes !== before.intervalMinutes) {
			scheduleFeed(ctx.store, id, Date.now());
			ctx.scheduled?.();
		}
	},
	beforeDestroy: (ctx) => agent(ctx.store),
	afterDestroy: (ctx, obj) => {
		new DavHandler(ctx.store, ctx.store.accountId).destroyFeedCollection(obj.id as string);
		ctx.store.run("DELETE FROM feed_fetch WHERE feed_id = ?", obj.id as string);
	},
};

/** The `url` values of a request's CalendarFeed/set calls, which are sealed before it runs. */
export function feedUrlsIn(body: unknown): string[] {
	const out = new Set<string>();
	const calls = (body as Args | null)?.methodCalls;
	if (!Array.isArray(calls)) return [];
	for (const c of calls) {
		if (!Array.isArray(c) || c[0] !== "CalendarFeed/set") continue;
		const args = (c[1] ?? {}) as Args;
		for (const part of [args.create, args.update])
			if (part && typeof part === "object")
				for (const v of Object.values(part as Record<string, Args>))
					if (v && typeof v.url === "string" && out.size < 100) out.add(v.url);
	}
	return [...out];
}

export interface FeedDeps {
	store: Store;
	/** FEED_URL_KEY. */
	secret: string | undefined;
	domain: string;
	fetcher: Fetcher;
	/** Owner addresses so declined feed events don't schedule alerts. */
	addresses?: string[];
	/** Returns false if the DO was fenced/handed off while the network fetch ran. */
	owned?: () => boolean;
}

/**
 * Job `feed`: one fetch of one feed, then its next job. The fetch runs outside any transaction;
 * what it found is stored in one. Returns whether anything a client shows changed.
 */
export async function runFeed(
	deps: FeedDeps,
	payload: { feedId: string; gen: number },
	now = Date.now(),
): Promise<boolean> {
	const { store } = deps;
	const row = () =>
		store.one<{
			sealed_url: string;
			etag: string | null;
			last_modified: string | null;
			gen: number;
			wait_minutes: number;
		}>("SELECT * FROM feed_fetch WHERE feed_id = ?", payload.feedId);
	const before = row();
	if (!before || before.gen !== payload.gen || !readObject(store, "CalendarFeed", payload.feedId))
		return false;

	const url = await unsealUrl(deps.secret, before.sealed_url);
	let result: Awaited<ReturnType<typeof fetchFeed>> | { kind: "error"; error: FeedError } = url
		? await fetchFeed(
				url,
				deps.domain,
				{ etag: before.etag, lastModified: before.last_modified },
				deps.fetcher,
			)
		: { kind: "error", error: "sealed" };
	let items: { uid: string; data: string }[] = [];
	if (result.kind === "ok") {
		const split = splitFeed(result.body);
		if (typeof split === "string") result = { kind: "error", error: split };
		else items = split;
	}

	return store.tx(() => {
		if (deps.owned && !deps.owned()) return false;
		// The feed was changed or destroyed while the fetch ran: that change queued its own job.
		const current = row();
		const feed = readObject(store, "CalendarFeed", payload.feedId);
		if (!current || !feed || current.gen !== payload.gen) return false;
		const minutes = Number(feed.intervalMinutes) || MIN_INTERVAL_MINUTES;
		const next: Args = { ...feed, lastAttemptAt: iso(now) };
		let stored = 0;
		let wait = minutes;
		if (result.kind === "error") {
			next.lastError = result.error;
			next.failingSince = feed.failingSince ?? iso(now);
			wait = backoffMinutes(minutes, current.wait_minutes);
			store.run("UPDATE feed_fetch SET wait_minutes = ? WHERE feed_id = ?", wait, payload.feedId);
		} else {
			if (result.kind === "ok") {
				const synced = new DavHandler(store, store.accountId, deps.addresses).syncFeed(
					payload.feedId,
					items,
					sameEvent,
					now,
				);
				stored = synced.changed;
				next.eventCount = synced.count;
				store.run(
					"UPDATE feed_fetch SET etag = ?, last_modified = ? WHERE feed_id = ?",
					result.etag,
					result.lastModified,
					payload.feedId,
				);
			}
			next.lastSuccessAt = iso(now);
			next.lastError = null;
			next.failingSince = null;
			store.run("UPDATE feed_fetch SET wait_minutes = 0 WHERE feed_id = ?", payload.feedId);
		}
		const shown =
			stored > 0 ||
			next.lastError !== feed.lastError ||
			next.failingSince !== feed.failingSince ||
			next.eventCount !== feed.eventCount;
		// Attempt times alone don't make a change: a client reading the feed still gets them.
		if (shown) writeObject(store, "CalendarFeed", next, "u");
		else {
			const { id: _, ...data } = next;
			store.run(
				"UPDATE x_object SET data = ? WHERE type = 'CalendarFeed' AND id = ?",
				JSON.stringify(data),
				payload.feedId,
			);
		}
		scheduleFeed(store, payload.feedId, now + wait * 60_000);
		return shown;
	});
}
