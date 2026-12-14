// SPDX-License-Identifier: AGPL-3.0-only
// Account configuration kept on the server, so it changes without a deploy. Stored as reserved
// Settings (docs/extensions/settings.md "Server keys"); only the owner and signed-in devices may
// write them by default. Dedicated keys can be granted split edits.

import { findObjects } from "../jmap/objects";
import type { SetError } from "../jmap/protocol";
import { PRIVATE_DOMAINS_KEY } from "../triage/privacy";
import { SERVER_SPLITS_KEY, validateSplits } from "../triage/splits";
import { HOSTED_PROCESSING_KEY } from "../triage/workers-ai";
import { newId } from "../util/ids";
import { HYBRID_KEY } from "./hybrid";
import { ROUTING_RULES_KEY, validateRoutingRules } from "./routing";
import type { SmtpRoute } from "./smtp";
import type { Store } from "./store";
import { TRIAGE_AGENTS_KEY, triageScopes, validTriageGrants } from "./triage-agents";

/** Setting key: minutes before the start for an event without a VALARM. `null` for none. */
export const ALERT_MINUTES_KEY = "server.calendarAlertMinutes";
/** Setting key: collection paths or slugs of calendars that never alert. */
export const MUTED_KEY = "server.calendarMuted";
/** Setting key: the addresses this account may send as. */
export const SEND_AS_KEY = "server.sendAs";
/** Setting key: app bundle ids a PushDevice may register (they become apns-topic). */
export const BUNDLE_IDS_KEY = "server.apnsBundleIds";
/** Setting key: SMTP relays by From address. */
export const SMTP_ROUTES_KEY = "server.smtpRoutes";
/** A route names its relay's secret; only SMTP_* secrets, so a route can't send another secret. */
export const SMTP_SECRET_NAME = /^SMTP_[A-Z0-9_]{1,60}$/;
/** Or an admin-managed SMTP server row (`smtp_server.id`), prefixed so it can't collide with SMTP_*. */
export const SMTP_SERVER_REF = /^server:[a-z0-9]{2,40}$/;
const HOST = /^(?=.{1,253}$)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/;
const BUNDLE_ID = /^[A-Za-z0-9-]{1,63}(\.[A-Za-z0-9-]{1,63}){1,10}$/;
const MAX_SEND_AS = 50;
const ADDRESS = /^[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+$/;

/** Lowercased, deduplicated addresses from a comma-separated list (the ALLOWED_SENDERS default). */
export function parseList(csv: string): string[] {
	return [
		...new Set(
			csv
				.split(",")
				.map((s) => s.trim().toLowerCase())
				.filter(Boolean),
		),
	];
}

/**
 * The send-as addresses: Setting `server.sendAs` when it exists, else `fallback` (the
 * ALLOWED_SENDERS var, the first-run default). The first address is the primary.
 */
export function sendAs(store: Store, fallback: string): string[] {
	const v = findObjects(store, "Setting", "key", SEND_AS_KEY)[0]?.value;
	return Array.isArray(v) ? (v as string[]) : parseList(fallback);
}

/**
 * Allowed app bundle ids: Setting `server.apnsBundleIds` when it exists, else `fallback` (the
 * APNS_BUNDLE_IDS var). Empty allows any well-formed id.
 */
export function bundleIds(store: Store, fallback: string): string[] {
	const v = findObjects(store, "Setting", "key", BUNDLE_IDS_KEY)[0]?.value;
	return Array.isArray(v)
		? (v as string[])
		: fallback
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
}

/**
 * SMTP relays by lowercased From address (Setting `server.smtpRoutes`): the name of the Worker
 * secret that describes the relay. Empty when unset.
 */
export function smtpRoutes(store: Store): Record<string, string> {
	const v = findObjects(store, "Setting", "key", SMTP_ROUTES_KEY)[0]?.value;
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : {};
}

/**
 * Reads an SMTP_* secret: JSON `{host, port: 465|587, username, password}`. The
 * operator sets all four together, so no client can point a stored password at another host.
 * Returns the relay and password, or why the value is unusable (never the value itself).
 */
export function parseSmtpSecret(
	value: string,
): { route: SmtpRoute; password: string } | { error: string } {
	let o: unknown;
	try {
		o = JSON.parse(value);
	} catch {
		return { error: "is not JSON" };
	}
	if (!o || typeof o !== "object" || Array.isArray(o)) return { error: "is not a JSON object" };
	const r = o as Record<string, unknown>;
	const extra = Object.keys(r).filter((k) => !["host", "port", "username", "password"].includes(k));
	if (extra.length) return { error: `has unknown properties ${extra.join(", ")}` };
	if (typeof r.host !== "string" || !HOST.test(r.host)) return { error: "has a bad host" };
	if (r.port !== 465 && r.port !== 587) return { error: "has a port other than 465 or 587" };
	if (
		typeof r.username !== "string" ||
		!r.username ||
		r.username.length > 320 ||
		/[\0\r\n]/.test(r.username)
	)
		return { error: "has a bad username" };
	if (typeof r.password !== "string" || !r.password || /[\0\r\n]/.test(r.password))
		return { error: "has a bad password" };
	return { route: { host: r.host, port: r.port, username: r.username }, password: r.password };
}

/** Refuses a bad value for a `server.*` key, and ungranted agent writes. */
export function checkServerSetting(store: Store, key: string, value: unknown): SetError | null {
	if (!key.startsWith("server.") && key !== PRIVATE_DOMAINS_KEY) return null;
	if (
		store.actor?.startsWith("agent:") &&
		!(key === SERVER_SPLITS_KEY && triageScopes(store).includes("splits"))
	)
		return { type: "forbidden", description: "agents can't change server settings" };
	if (key === PRIVATE_DOMAINS_KEY) {
		const valid =
			Array.isArray(value) &&
			value.every(
				(domain) =>
					typeof domain === "string" && /^@?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.?$/i.test(domain.trim()),
			);
		return valid
			? null
			: {
					type: "invalidProperties",
					properties: ["value"],
					description: "Expected a list of domain names",
				};
	}
	if (key === HOSTED_PROCESSING_KEY || key === HYBRID_KEY)
		return typeof value === "boolean"
			? null
			: { type: "invalidProperties", properties: ["value"], description: "Expected true or false" };
	if (key === TRIAGE_AGENTS_KEY)
		return validTriageGrants(store, value)
			? null
			: {
					type: "invalidProperties",
					properties: ["value"],
					description: "Expected active agent key IDs mapped to triage scopes",
				};
	if (key === BUNDLE_IDS_KEY) {
		const good =
			Array.isArray(value) &&
			value.length <= 20 &&
			value.every((b) => typeof b === "string" && BUNDLE_ID.test(b));
		return good
			? null
			: {
					type: "invalidProperties",
					properties: ["value"],
					description: "up to 20 reverse-DNS bundle ids",
				};
	}
	if (key === SMTP_ROUTES_KEY) {
		const validTarget = (r: unknown): boolean => {
			if (typeof r !== "string") return false;
			if (SMTP_SECRET_NAME.test(r)) return true;
			if (SMTP_SERVER_REF.test(r)) {
				const id = r.slice("server:".length);
				return !!store.one("SELECT 1 AS x FROM smtp_server WHERE id = ?", id);
			}
			return false;
		};
		const good =
			!!value &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			Object.keys(value).length <= MAX_SEND_AS &&
			Object.entries(value).every(([a, r]) => ADDRESS.test(a) && validTarget(r));
		return good
			? null
			: {
					type: "invalidProperties",
					properties: ["value"],
					description:
						"an object of lowercase address -> SMTP_* secret name or server:<id> of an existing SMTP server",
				};
	}
	if (key === ALERT_MINUTES_KEY) {
		const good =
			value === null ||
			(typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 40_320);
		return good
			? null
			: {
					type: "invalidProperties",
					properties: ["value"],
					description: "minutes from 0 to 40320, or null for no default alert",
				};
	}
	if (key === MUTED_KEY) {
		const good =
			Array.isArray(value) &&
			value.length <= 100 &&
			value.every((s) => typeof s === "string" && s.length > 0 && s.length <= 300);
		return good
			? null
			: {
					type: "invalidProperties",
					properties: ["value"],
					description: "up to 100 calendar paths or slugs",
				};
	}
	if (key === ROUTING_RULES_KEY) {
		return validateRoutingRules(value);
	}
	if (key === SERVER_SPLITS_KEY) {
		return validateSplits(value);
	}
	if (key !== SEND_AS_KEY)
		return { type: "invalidProperties", properties: ["key"], description: "unknown server key" };
	const ok =
		Array.isArray(value) &&
		value.length > 0 &&
		value.length <= MAX_SEND_AS &&
		value.every((a) => typeof a === "string" && ADDRESS.test(a)) &&
		new Set(value).size === value.length;
	return ok
		? null
		: {
				type: "invalidProperties",
				properties: ["value"],
				description: `1 to ${MAX_SEND_AS} distinct lowercase addresses`,
			};
}

/** Gives every send-as address an Identity. Identities of removed addresses stay, but can't send. */
export function syncIdentities(store: Store, addresses: string[]): void {
	for (const email of addresses) {
		if (store.one("SELECT 1 AS x FROM identity WHERE email = ?", email)) continue;
		const id = newId("i");
		store.run("INSERT INTO identity (id, email) VALUES (?, ?)", id, email);
		store.change("Identity", id, "c");
	}
}
