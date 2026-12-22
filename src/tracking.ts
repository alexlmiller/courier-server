// SPDX-License-Identifier: AGPL-3.0-only
// Opt-in open tracking (docs/extensions/tracking.md): one signed 1x1 image per tracked
// message, served on `t.<PRIMARY_DOMAIN>`. The edge checks the tag before anything reaches the
// AccountDO, and always answers with the same GIF.
import type { Store } from "./account/store";
import { household, keyFor } from "./household/model";
import { type MailContext, utcDateMs } from "./jmap/mail";
import { methodsFor, type TypeDef, writeObject } from "./jmap/objects";
import { type Args, MethodError, pagedQuery, sortArgs } from "./jmap/protocol";
import { newId } from "./util/ids";

export const TRACKING_RETENTION_MS = 180 * 86_400_000;
export const MAX_EVENTS = 50;
/** Most ids one TrackingEvent/query returns. */
const MAX_QUERY = 1000;
const SCANNER_WINDOW_MS = 30_000;

export type OpenSource = "client" | "proxy" | "apple-privacy" | "scanner";
export type TrackingState = "notTracked" | "noSignal" | "possibleOpen" | "automaticLoad";

/** 1x1 transparent GIF, 43 bytes. */
export const PIXEL = Uint8Array.from(
	atob("R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw=="),
	(c) => c.charCodeAt(0),
);

// Networks by ASN (checked 2026-12-06 on bgp.he.net). Apple Mail Privacy Protection prefetches
// from Apple's network. Outlook.com loads images through Microsoft's.
const APPLE_ASNS = new Set([714, 6185]);
const PROXY_ASNS = new Set([8075]);
const SCANNER_ASNS = new Set([22843, 26211, 30031, 42427]);
const PROXY_UA = /GoogleImageProxy|ggpht\.com|YahooMailProxy/i;

export function trackingHost(env: Pick<Env, "PRIMARY_DOMAIN">): string {
	return `t.${env.PRIMARY_DOMAIN}`;
}

function b64url(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

/** 128 random bits, base64url. */
export function newToken(): string {
	return b64url(crypto.getRandomValues(new Uint8Array(16)));
}

/** The first 128 bits of HMAC-SHA256(key, message), base64url. */
export async function tokenTag(key: string, token: string): Promise<string> {
	const k = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(key),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(token)));
	return b64url(mac.slice(0, 16));
}

/** Per-mailbox tracking key in household mode, or empty string when disabled. */
export async function trackingKey(base: Env, accountId: string): Promise<string> {
	const raw = base.TRACKING_HMAC_KEY?.trim() ?? "";
	if (!raw) return "";
	if (!household(base)) return raw;
	if (!base.INSTALL_KEY) return "";
	return (await keyFor(base.INSTALL_KEY, `${base.INSTANCE_ID}:${accountId}:tracking:${raw}`)) ?? "";
}

/**
 * The image URL: `/o/<token>.<expiry>.<tag>.gif` (single-account) or
 * `/o/<accountId>/<token>.<expiry>.<tag>.gif` (household), where expiry is the last recording day
 * (days since the epoch, base 36) and the tag signs `<token>.<expiry>` (or
 * `<accountId>.<token>.<expiry>`). The edge drops an expired URL without waking the AccountDO.
 */
export async function pixelUrl(
	host: string,
	key: string,
	token: string,
	now = Date.now(),
	accountId?: string,
): Promise<string> {
	const exp = Math.floor((now + TRACKING_RETENTION_MS) / 86_400_000).toString(36);
	if (accountId) {
		const tag = await tokenTag(key, `${accountId}.${token}.${exp}`);
		return `https://${host}/o/${accountId}/${token}.${exp}.${tag}.gif`;
	}
	return `https://${host}/o/${token}.${exp}.${await tokenTag(key, `${token}.${exp}`)}.gif`;
}

/**
 * `html` with comments, raw-text elements (scripts, styles and the like) and start tags blanked
 * to spaces, so a `</body>` inside an attribute value (`data-x="</body>"`) isn't markup. One
 * left-to-right scan: the earliest construct wins, as in a browser.
 */
function maskInert(html: string): string {
	return html.replace(
		/<!--[\s\S]*?(?:-->|$)|<(script|style|template|textarea|title|xmp|noscript)\b[\s\S]*?(?:<\/\1\s*>|$)|<[A-Za-z](?:[^>"']|"[^"]*(?:"|$)|'[^']*(?:'|$))*>?/gi,
		(m) => " ".repeat(m.length),
	);
}

/**
 * Inserts the image before the last `</body>` that is real markup (not inside a comment or a
 * script), or at the end when there is none.
 */
export function injectPixel(html: string, url: string): string {
	const img = `<img src="${url}" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px">`;
	const masked = maskInert(html);
	let at = -1;
	for (const m of masked.matchAll(/<\/body\s*>/gi)) at = m.index;
	return at < 0 ? `${html}${img}` : `${html.slice(0, at)}${img}${html.slice(at)}`;
}

export function classifyOpen(
	userAgent: string,
	asn: number | null,
	sinceReleaseMs: number,
): OpenSource {
	if (asn !== null && APPLE_ASNS.has(asn)) return "apple-privacy";
	if (sinceReleaseMs < SCANNER_WINDOW_MS || (asn !== null && SCANNER_ASNS.has(asn)))
		return "scanner";
	if (PROXY_UA.test(userAgent) || (asn !== null && PROXY_ASNS.has(asn))) return "proxy";
	return "client";
}

export type OpenDevice = "phone" | "tablet" | "desktop";

/**
 * The reader's kind of device, from the user agent of a `client` event. Null when it names none.
 * Only the class is kept: the user agent is never stored.
 */
export function deviceClass(userAgent: string): OpenDevice | null {
	if (/iPad|Tablet|Android(?!.*Mobile)/i.test(userAgent)) return "tablet";
	if (/iPhone|iPod|Mobile|Android/i.test(userAgent)) return "phone";
	if (/Macintosh|Mac OS X|Windows|X11|Linux|CrOS/i.test(userAgent)) return "desktop";
	return null;
}

/** The state after an event of `source`: a possible open is never downgraded. */
export function nextState(state: TrackingState, source: OpenSource): TrackingState {
	if (state === "possibleOpen" || source === "client" || source === "proxy") return "possibleOpen";
	return "automaticLoad";
}

/** Timing-safe string comparison for the tag. */
function same(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let d = 0;
	for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return d === 0;
}

function gif(head = false): Response {
	return new Response(head ? null : PIXEL, {
		headers: {
			"content-type": "image/gif",
			"content-length": String(PIXEL.length),
			"cache-control": "no-store, max-age=0",
			"referrer-policy": "no-referrer",
			"x-content-type-options": "nosniff",
		},
	});
}

/** Seconds a colo ignores a token after forwarding one of its events. */
const COOLDOWN_S = 60;

/**
 * Serves the tracking host. Only `/o/<token>.<expiry>.<tag>.gif` (single-account / legacy owner)
 * and `/o/<accountId>/<token>.<expiry>.<tag>.gif` (household) exist; a valid tag records an event
 * in the background. Every image request gets the same answer.
 */
export async function trackingFetch(
	req: Request,
	env: Env,
	ctx: ExecutionContext,
	record: (
		token: string,
		userAgent: string,
		asn: number | null,
		accountId?: string,
	) => Promise<unknown>,
): Promise<Response> {
	const url = new URL(req.url);
	const m =
		/^\/o\/(?:([a-z0-9][a-z0-9-]{0,39})\/)?([A-Za-z0-9_-]{22})\.([0-9a-z]{1,6})\.([A-Za-z0-9_-]{22})\.gif$/.exec(
			url.pathname,
		);
	if (!m) return new Response("Not found", { status: 404 });
	if (req.method !== "GET" && req.method !== "HEAD")
		return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
	// A HEAD fetches no image, so it is no open.
	if (req.method === "HEAD") return gif(true);
	const [, accountId, token, exp, tag] = m as unknown as [
		string,
		string | undefined,
		string,
		string,
		string,
	];
	const live = parseInt(exp, 36) * 86_400_000 + 86_400_000 > Date.now();
	const key = accountId
		? household(env)
			? await trackingKey(env, accountId)
			: ""
		: (env.TRACKING_HMAC_KEY?.trim() ?? "");
	const signed = accountId ? `${accountId}.${token}.${exp}` : `${token}.${exp}`;
	if (key && live && same(await tokenTag(key, signed), tag)) {
		// One event per token per colo per minute reaches the single-writer object.
		const cache = typeof caches === "undefined" ? null : caches.default;
		const seen = new Request(
			accountId
				? `https://${url.host}/cooldown/${accountId}/${token}`
				: `https://${url.host}/cooldown/${token}`,
		);
		if (!(await cache?.match(seen))) {
			const cf = (req as Request & { cf?: { asn?: number } }).cf;
			// The cooldown entry is written before recording, so requests that arrive meanwhile
			// find it instead of all reaching the object.
			ctx.waitUntil(
				(async () => {
					await cache?.put(
						seen,
						new Response("", { headers: { "cache-control": `max-age=${COOLDOWN_S}` } }),
					);
					await record(token, req.headers.get("user-agent") ?? "", cf?.asn ?? null, accountId);
				})().catch((e) => console.error("tracking: record failed", (e as Error)?.name)),
			);
		}
	}
	return gif();
}

/** Records one fetch of a token's image. Returns whether `trackingState` changed. */
export function recordOpen(
	store: Store,
	token: string,
	userAgent: string,
	asn: number | null,
	now: number,
): boolean {
	const row = store.one<{ id: string; released_at: number | null; tracking_state: string | null }>(
		"SELECT id, released_at, tracking_state FROM outbox WHERE tracking_token = ? AND track = 1 AND hidden = 0",
		token,
	);
	if (!row || row.released_at === null || now - row.released_at > TRACKING_RETENTION_MS)
		return false;
	const count =
		store.one<{ n: number }>(
			"SELECT COUNT(*) AS n FROM x_object WHERE type = 'TrackingEvent' AND json_extract(data, '$.submissionId') = ?",
			row.id,
		)?.n ?? 0;
	if (count >= MAX_EVENTS) return false;
	const source = classifyOpen(userAgent, asn, now - row.released_at);
	const before = (row.tracking_state ?? "noSignal") as TrackingState;
	const after = nextState(before, source);
	// Hits from several edge locations each pass their own cooldown. Here, in the single writer,
	// an event inside the cooldown of an earlier one is dropped unless it changes trackingState.
	const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
	if (
		after === before &&
		store.one(
			"SELECT 1 AS x FROM x_object WHERE type = 'TrackingEvent' AND json_extract(data, '$.submissionId') = ? AND json_extract(data, '$.at') > ? LIMIT 1",
			row.id,
			iso(now - COOLDOWN_S * 1000),
		)
	)
		return false;
	return store.tx(() => {
		writeObject(
			store,
			"TrackingEvent",
			{
				id: newId("v"),
				submissionId: row.id,
				at: iso(now),
				source,
				device: source === "client" ? deviceClass(userAgent) : null,
			},
			"c",
		);
		if (after === before) return false;
		store.run("UPDATE outbox SET tracking_state = ? WHERE id = ?", after, row.id);
		store.change("EmailSubmission", row.id, "u");
		return true;
	});
}

/** TrackingEvent: read-only, written by the server. */
export const TRACKING_EVENT: TypeDef = {
	name: "TrackingEvent",
	properties: {
		submissionId: { type: "Id", serverSet: true },
		at: { type: "UTCDate", serverSet: true },
		source: { type: "string", serverSet: true },
		device: { type: "string", serverSet: true },
	},
};

/** TrackingEvent/query: filter `submissionId` and `after`, sort `at`. */
export function trackingEventQuery(ctx: MailContext, args: Args): Args {
	const { store } = ctx;
	const filter = (args.filter ?? {}) as Args;
	if (typeof filter !== "object" || Array.isArray(filter))
		throw new MethodError("invalidArguments", "filter");
	const where = ["type = 'TrackingEvent'"];
	const params: string[] = [];
	// The key decides which error: a filter this type has, with a value it can't take, is
	// invalidArguments (RFC 8620 section 5.5), not unsupportedFilter.
	for (const [k, v] of Object.entries(filter)) {
		if (k === "submissionId") {
			if (typeof v !== "string") throw new MethodError("invalidArguments", `filter ${k}`);
			where.push("json_extract(data, '$.submissionId') = ?");
			params.push(v);
		} else if (k === "after") {
			// A UTCDate naming a real day and time: Date.parse would roll Feb 30 over to Mar 2.
			const ms = utcDateMs(v);
			if (ms === null) throw new MethodError("invalidArguments", `filter ${k}`);
			where.push("json_extract(data, '$.at') > ?");
			params.push(new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z"));
		} else throw new MethodError("unsupportedFilter", k);
	}
	// Every comparator is checked; `at` is the only property, so the first decides.
	const sort = sortArgs(args, ["at"])[0];
	const dir = sort?.isAscending === false ? "DESC" : "ASC";
	const sql = `FROM x_object WHERE ${where.join(" AND ")}`;
	const page = pagedQuery(
		args,
		() => store.one<{ n: number }>(`SELECT COUNT(*) AS n ${sql}`, ...params)?.n ?? 0,
		(limit, offset) =>
			store
				.all<{ id: string }>(
					`SELECT id ${sql} ORDER BY json_extract(data, '$.at') ${dir}, created ${dir}, id LIMIT ? OFFSET ?`,
					...params,
					limit,
					offset,
				)
				.map((r) => r.id),
		MAX_QUERY,
	);
	return {
		accountId: store.accountId,
		queryState: store.state("TrackingEvent"),
		canCalculateChanges: false,
		...page,
	};
}

export const trackingEventMethods = methodsFor(TRACKING_EVENT);
