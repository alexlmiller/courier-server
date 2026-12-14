// SPDX-License-Identifier: AGPL-3.0-only
// Subscribed calendar feeds (docs/extensions/calendar.md "Type: CalendarFeed"): the
// address rules, the sealed URL, the bounded fetch, and the split of a feed into one calendar
// object per UID. Storage is DavHandler.syncFeed; the object and its job are src/jmap/feeds.ts.
import { type Comp, type Prop, param, parseCal, prop, writeCal } from "./ical";

export const MAX_FEEDS = 20;
export const MIN_INTERVAL_MINUTES = 15;
export const MAX_INTERVAL_MINUTES = 1440;
export const MAX_URL_LENGTH = 2000;
export const MAX_FEED_BYTES = 5 * 1024 * 1024;
export const MAX_FEED_COMPONENTS = 20_000;
export const FETCH_TIMEOUT_MS = 20_000;
export const MAX_REDIRECTS = 3;

export type FeedError =
	| `http-${number}`
	| "timeout"
	| "too-large"
	| "too-many-events"
	| "unreadable"
	| "blocked-address"
	| "too-many-redirects"
	| "sealed";

// ---------------------------------------------------------------------------------------------
// Address rules

/**
 * The URL as it will be fetched, or null when the address rules refuse it: `https` on port 443,
 * no credentials, a DNS name with a dot that isn't an IP literal, a local name, or one of this
 * deployment's hosts. `webcal:` is read as `https:`.
 */
export function feedUrl(input: string, ownDomain: string): URL | null {
	if (typeof input !== "string" || input.length > MAX_URL_LENGTH) return null;
	let url: URL;
	try {
		url = new URL(input.trim().replace(/^webcals?:/i, "https:"));
	} catch {
		return null;
	}
	if (url.protocol !== "https:" || url.port !== "" || url.username || url.password) return null;
	const host = url.hostname.toLowerCase().replace(/\.$/, "");
	const own = ownDomain.toLowerCase();
	const labels = host.split(".");
	if (
		labels.length < 2 ||
		// An IP literal: bracketed IPv6, or a last label that isn't a name (dotted, hex or
		// short-form IPv4 all end in a number).
		host.includes(":") ||
		host.startsWith("[") ||
		!/^[a-z][a-z0-9-]*$/.test(labels.at(-1) ?? "") ||
		labels.some((l) => !/^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?$/.test(l)) ||
		/(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain|test|invalid|example|onion|arpa)$/.test(
			host,
		) ||
		(own && (host === own || host.endsWith(`.${own}`))) ||
		host.endsWith(".workers.dev")
	)
		return null;
	url.hash = "";
	return url;
}

// ---------------------------------------------------------------------------------------------
// Sealing (AES-256-GCM under a key derived from the Worker secret FEED_URL_KEY)

function b64url(bytes: Uint8Array): string {
	let s = "";
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(s: string): Uint8Array {
	const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
	return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function sealKey(secret: string): Promise<CryptoKey> {
	const raw = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(`cf-mail-server feed url v1\n${secret}`),
	);
	return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** `v1.<iv>.<ciphertext>`, base64url. */
export async function sealUrl(secret: string, url: string): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ct = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv },
		await sealKey(secret),
		new TextEncoder().encode(url),
	);
	return `v1.${b64url(iv)}.${b64url(new Uint8Array(ct))}`;
}

/** The URL, or null when the secret is missing or isn't the one that sealed it. */
export async function unsealUrl(
	secret: string | undefined,
	sealed: string,
): Promise<string | null> {
	const m = /^v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(sealed);
	if (!secret || !m) return null;
	try {
		const pt = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: unb64url(m[1] as string) },
			await sealKey(secret),
			unb64url(m[2] as string),
		);
		return new TextDecoder().decode(pt);
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------------------------
// Fetching

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export type FetchResult =
	| { kind: "ok"; body: string; etag: string | null; lastModified: string | null }
	| { kind: "not-modified" }
	| { kind: "error"; error: FeedError };

/** Reads at most `max` bytes of a body. Null when it is longer. */
async function readCapped(res: Response, max: number): Promise<Uint8Array | null> {
	const declared = Number(res.headers.get("content-length") ?? "");
	if (Number.isFinite(declared) && declared > max) {
		await res.body?.cancel().catch(() => {});
		return null;
	}
	if (!res.body) return new Uint8Array();
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.length;
		if (size > max) {
			await reader.cancel().catch(() => {});
			return null;
		}
		chunks.push(value);
	}
	const out = new Uint8Array(size);
	let at = 0;
	for (const c of chunks) {
		out.set(c, at);
		at += c.length;
	}
	return out;
}

/**
 * One conditional GET of a feed. Redirects are followed by hand, each target checked against the
 * address rules. No cookies or credentials are sent, and the validators go only to the first URL.
 */
export async function fetchFeed(
	start: string,
	ownDomain: string,
	validators: { etag: string | null; lastModified: string | null },
	fetcher: Fetcher,
	timeoutMs = FETCH_TIMEOUT_MS,
): Promise<FetchResult> {
	const deadline = AbortSignal.timeout(timeoutMs);
	let target = feedUrl(start, ownDomain);
	try {
		for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
			if (!target) return { kind: "error", error: "blocked-address" };
			const headers: Record<string, string> = {
				accept: "text/calendar",
				"user-agent": "courier-server-feed/1",
			};
			if (hop === 0 && validators.etag) headers["if-none-match"] = validators.etag;
			else if (hop === 0 && validators.lastModified)
				headers["if-modified-since"] = validators.lastModified;
			const res = await fetcher(target.toString(), {
				method: "GET",
				headers,
				redirect: "manual",
				signal: deadline,
			});
			if (res.status >= 300 && res.status < 400 && res.status !== 304) {
				const next = res.headers.get("location");
				await res.body?.cancel().catch(() => {});
				if (!next) return { kind: "error", error: `http-${res.status}` };
				let resolved: string;
				try {
					resolved = new URL(next, target).toString();
				} catch {
					return { kind: "error", error: "blocked-address" };
				}
				target = feedUrl(resolved, ownDomain);
				continue;
			}
			if (res.status === 304) return { kind: "not-modified" };
			if (res.status !== 200) {
				await res.body?.cancel().catch(() => {});
				return { kind: "error", error: `http-${res.status}` };
			}
			const bytes = await readCapped(res, MAX_FEED_BYTES);
			if (!bytes) return { kind: "error", error: "too-large" };
			return {
				kind: "ok",
				body: new TextDecoder().decode(bytes),
				// Validators are kept only from the URL the owner gave.
				etag: hop === 0 ? res.headers.get("etag") : null,
				lastModified: hop === 0 ? res.headers.get("last-modified") : null,
			};
		}
		return { kind: "error", error: "too-many-redirects" };
	} catch (e) {
		const name = (e as Error)?.name;
		return {
			kind: "error",
			error: name === "TimeoutError" || name === "AbortError" ? "timeout" : "http-0",
		};
	}
}

// ---------------------------------------------------------------------------------------------
// Splitting and comparing

const tzid = (p: Prop) => param(p, "TZID");

/**
 * One VCALENDAR per UID from a feed's text: its VEVENTs (master and overrides), without alarms
 * or a METHOD, plus the VTIMEZONEs they name. Null when the text isn't a calendar; an error when
 * it has more components than the cap.
 */
export function splitFeed(
	text: string,
): { uid: string; data: string }[] | "too-many-events" | "unreadable" {
	// Counted before parsing, so an oversized feed costs one scan.
	let components = 0;
	for (const _ of text.matchAll(/^BEGIN:/gim)) if (++components > MAX_FEED_COMPONENTS + 1) break;
	if (components > MAX_FEED_COMPONENTS + 1) return "too-many-events";
	let cal: Comp;
	try {
		cal = parseCal(text);
	} catch {
		return "unreadable";
	}
	if (cal.name !== "VCALENDAR") return "unreadable";
	const zones = new Map<string, Comp>();
	const groups = new Map<string, Comp[]>();
	for (const c of cal.children) {
		if (c.name === "VTIMEZONE") {
			const id = prop(c, "TZID")?.value.trim();
			if (id) zones.set(id, c);
		} else if (c.name === "VEVENT") {
			const uid = prop(c, "UID")?.value.trim();
			if (!uid) continue;
			const list = groups.get(uid) ?? [];
			list.push({
				...c,
				props: c.props.filter((p) => !(p.name === "LINK" && /^mid:/i.test(p.value.trim()))),
				children: c.children.filter((x) => x.name !== "VALARM"),
			});
			groups.set(uid, list);
		}
	}
	const head = cal.props.filter((p) => p.name === "VERSION" || p.name === "CALSCALE");
	if (!head.some((p) => p.name === "VERSION"))
		head.unshift({ name: "VERSION", params: [], value: "2.0" });
	head.push({ name: "PRODID", params: [], value: "-//Courier//Courier Server feed//EN" });
	const out: { uid: string; data: string }[] = [];
	for (const [uid, events] of groups) {
		const named = new Set<string>();
		for (const e of events)
			for (const p of e.props) {
				const id = tzid(p);
				if (id) named.add(id);
			}
		const tz = [...named].map((id) => zones.get(id)).filter((z): z is Comp => !!z);
		out.push({
			uid,
			data: writeCal({ name: "VCALENDAR", props: head, children: [...tz, ...events] }),
		});
	}
	return out;
}

const VOLATILE = new Set(["DTSTAMP", "LAST-MODIFIED", "CREATED", "PRODID"]);

function canonical(c: Comp): string {
	const props = c.props
		.filter((p) => !VOLATILE.has(p.name))
		.map((p) => `${p.name};${[...p.params].sort().join(";")}:${p.value}`)
		.sort();
	const children = c.children.map(canonical).sort();
	return `<${c.name}\n${props.join("\n")}\n${children.join("\n")}>`;
}

/** Whether two calendar objects say the same thing: stamps and property order don't count. */
export function sameEvent(a: string, b: string): boolean {
	if (a === b) return true;
	try {
		return canonical(parseCal(a)) === canonical(parseCal(b));
	} catch {
		return false;
	}
}

/** Minutes until the next attempt after a failure: doubling from the interval to a day. */
export function backoffMinutes(intervalMinutes: number, lastWait: number): number {
	return Math.min(MAX_INTERVAL_MINUTES, Math.max(intervalMinutes, lastWait) * 2);
}
