// SPDX-License-Identifier: AGPL-3.0-only
// Admin-managed SMTP servers: server metadata in `smtp_server`
// (journaled) and AES-256-GCM sealed passwords in `smtp_server_secret` (unjournaled, sealed under
// MAIL_SMTP_KEY). Referenced from `server.smtpRoutes` as `server:<id>`.
import { newId } from "../util/ids";
import { parseSmtpSecret, SMTP_SECRET_NAME, SMTP_SERVER_REF } from "./config";
import type { SmtpRoute } from "./smtp";
import type { Store } from "./store";

export const MAX_SMTP_SERVERS = 50;
export const SMTP_SERVER_PREFIX = "server:";

const HOST_RE = /^(?=.{1,253}$)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/;
const BLOCKED_HOST_RE =
	/(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain|test|invalid|example|onion|arpa)$/;

const iso = (ms: number | null) =>
	ms === null ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

// ---------------------------------------------------------------------------------------------
// Sealing (AES-256-GCM under a domain-separated key derived from MAIL_SMTP_KEY)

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
		new TextEncoder().encode(`cf-mail-server smtp password v1\n${secret}`),
	);
	return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** `v1.<iv>.<ciphertext>`, base64url. */
export async function sealSmtpPassword(secret: string, password: string): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ct = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv },
		await sealKey(secret),
		new TextEncoder().encode(password),
	);
	return `v1.${b64url(iv)}.${b64url(new Uint8Array(ct))}`;
}

/** The password, or null when MAIL_SMTP_KEY is missing or isn't the key that sealed it. */
export async function unsealSmtpPassword(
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
// Validation

export interface SmtpServerInput {
	name: string;
	host: string;
	port: 465 | 587;
	username: string;
	password?: string | undefined;
}

export interface SmtpServerView {
	id: string;
	routeRef: string;
	name: string;
	host: string;
	port: 465 | 587;
	username: string;
	hasPassword: boolean;
	createdAt: string | null;
	updatedAt: string | null;
	lastTestAt: string | null;
	lastTestOk: boolean | null;
	lastTestError: string | null;
	addressesCount: number;
}

export interface EnvSmtpServerView {
	id: string;
	routeRef: string;
	name: string;
	host: string | null;
	port: 465 | 587 | null;
	username: string | null;
	error: string | null;
	addressesCount: number;
}

export function smtpServerRouteRef(id: string): string {
	return `${SMTP_SERVER_PREFIX}${id}`;
}

export function parseSmtpServerRef(ref: string): string | null {
	if (!SMTP_SERVER_REF.test(ref)) return null;
	return ref.slice(SMTP_SERVER_PREFIX.length);
}

/** Validates a public SMTP submission hostname (no IP literals, no local/internal domains). */
export function normalizeSmtpHost(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const host = raw.trim().toLowerCase().replace(/\.$/, "");
	if (!HOST_RE.test(host)) return null;
	const labels = host.split(".");
	// Reject numeric last labels (dotted IPv4 literals).
	if (!/^[a-z][a-z0-9-]*$/.test(labels.at(-1) ?? "")) return null;
	if (BLOCKED_HOST_RE.test(host)) return null;
	return host;
}

export function validateSmtpServerInput(
	raw: Record<string, unknown>,
	opts: { requireName?: boolean; requirePassword?: boolean } = {},
): { value: SmtpServerInput } | { error: string } {
	const name = typeof raw.name === "string" ? raw.name.trim() : "";
	if (opts.requireName !== false) {
		if (!name || name.length > 80 || /[\0\r\n]/.test(name))
			return { error: "name must be 1 to 80 characters" };
	} else if (name.length > 80 || /[\0\r\n]/.test(name)) {
		return { error: "name must be at most 80 characters" };
	}
	const host = normalizeSmtpHost(raw.host);
	if (!host) return { error: "host must be a valid public hostname" };
	const port = Number(raw.port);
	if (port !== 465 && port !== 587) return { error: "port must be 465 or 587" };
	const username = typeof raw.username === "string" ? raw.username.trim() : "";
	if (!username || username.length > 320 || /[\0\r\n]/.test(username))
		return { error: "username is required" };
	const password = typeof raw.password === "string" ? raw.password : "";
	if (opts.requirePassword && !password) return { error: "password is required" };
	if (password && (password.length > 1024 || /[\0\r\n]/.test(password)))
		return { error: "password contains invalid characters or is too long" };
	return {
		value: {
			name,
			host,
			port,
			username,
			...(password ? { password } : {}),
		},
	};
}

// ---------------------------------------------------------------------------------------------
// Store operations

type ServerRow = {
	id: string;
	name: string;
	host: string;
	port: number;
	username: string;
	created_at: number;
	updated_at: number;
	last_test_at: number | null;
	last_test_ok: number | null;
	last_test_error: string | null;
	has_secret: number;
};

function routeCounts(routes: Record<string, string>): Map<string, number> {
	const counts = new Map<string, number>();
	for (const ref of Object.values(routes)) {
		counts.set(ref, (counts.get(ref) ?? 0) + 1);
	}
	return counts;
}

function toView(r: ServerRow, counts: Map<string, number>): SmtpServerView {
	const routeRef = smtpServerRouteRef(r.id);
	return {
		id: r.id,
		routeRef,
		name: r.name,
		host: r.host,
		port: r.port === 587 ? 587 : 465,
		username: r.username,
		hasPassword: r.has_secret === 1,
		createdAt: iso(r.created_at),
		updatedAt: iso(r.updated_at),
		lastTestAt: iso(r.last_test_at),
		lastTestOk: r.last_test_ok === null ? null : r.last_test_ok === 1,
		lastTestError: r.last_test_error,
		addressesCount: counts.get(routeRef) ?? 0,
	};
}

export function listSmtpServers(store: Store, routes: Record<string, string>): SmtpServerView[] {
	const counts = routeCounts(routes);
	return store
		.all<ServerRow>(
			`SELECT s.id, s.name, s.host, s.port, s.username, s.created_at, s.updated_at,
				s.last_test_at, s.last_test_ok, s.last_test_error,
				CASE WHEN k.server_id IS NOT NULL THEN 1 ELSE 0 END AS has_secret
			 FROM smtp_server s
			 LEFT JOIN smtp_server_secret k ON k.server_id = s.id
			 ORDER BY s.name COLLATE NOCASE, s.created_at`,
		)
		.map((r) => toView(r, counts));
}

export function getSmtpServer(
	store: Store,
	id: string,
	routes: Record<string, string>,
): SmtpServerView | null {
	const row = store.one<ServerRow>(
		`SELECT s.id, s.name, s.host, s.port, s.username, s.created_at, s.updated_at,
			s.last_test_at, s.last_test_ok, s.last_test_error,
			CASE WHEN k.server_id IS NOT NULL THEN 1 ELSE 0 END AS has_secret
		 FROM smtp_server s
		 LEFT JOIN smtp_server_secret k ON k.server_id = s.id
		 WHERE s.id = ?`,
		id,
	);
	return row ? toView(row, routeCounts(routes)) : null;
}

export async function createSmtpServer(
	store: Store,
	key: string | undefined,
	raw: Record<string, unknown>,
	routes: Record<string, string>,
	now = Date.now(),
): Promise<SmtpServerView> {
	if (!key) throw new Error("MAIL_SMTP_KEY is not set");
	const checked = validateSmtpServerInput(raw, { requireName: true, requirePassword: true });
	if ("error" in checked) throw new Error(checked.error);
	const count = store.one<{ n: number }>("SELECT COUNT(*) AS n FROM smtp_server")?.n ?? 0;
	if (count >= MAX_SMTP_SERVERS) throw new Error(`at most ${MAX_SMTP_SERVERS} SMTP servers`);
	const sealed = await sealSmtpPassword(key, checked.value.password as string);
	const id = newId("sr");
	store.tx(() => {
		store.run(
			`INSERT INTO smtp_server (id, name, host, port, username, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			id,
			checked.value.name,
			checked.value.host,
			checked.value.port,
			checked.value.username,
			now,
			now,
		);
		store.run("INSERT INTO smtp_server_secret (server_id, sealed) VALUES (?, ?)", id, sealed);
	});
	return getSmtpServer(store, id, routes) as SmtpServerView;
}

export async function updateSmtpServer(
	store: Store,
	key: string | undefined,
	id: string,
	raw: Record<string, unknown>,
	routes: Record<string, string>,
	now = Date.now(),
): Promise<SmtpServerView | null> {
	const existing = store.one<{
		id: string;
		host: string;
		port: number;
		username: string;
		has_secret: number;
	}>(
		`SELECT s.id, s.host, s.port, s.username,
			CASE WHEN k.server_id IS NOT NULL THEN 1 ELSE 0 END AS has_secret
		 FROM smtp_server s
		 LEFT JOIN smtp_server_secret k ON k.server_id = s.id
		 WHERE s.id = ?`,
		id,
	);
	if (!existing) return null;
	const checked = validateSmtpServerInput(raw, { requireName: true, requirePassword: false });
	if ("error" in checked) throw new Error(checked.error);
	const hostChanged = checked.value.host !== existing.host;
	const connChanged =
		hostChanged ||
		checked.value.port !== existing.port ||
		checked.value.username !== existing.username ||
		!!checked.value.password;
	if (!checked.value.password) {
		if (existing.has_secret !== 1) throw new Error("password is required");
		// Never redirect an existing stored password to a different host without re-entering it.
		if (hostChanged) throw new Error("password is required when changing host");
	}
	let sealed: string | null = null;
	if (checked.value.password) {
		if (!key) throw new Error("MAIL_SMTP_KEY is not set");
		sealed = await sealSmtpPassword(key, checked.value.password);
	}
	store.tx(() => {
		if (connChanged) {
			store.run(
				`UPDATE smtp_server
				 SET name = ?, host = ?, port = ?, username = ?, updated_at = ?,
				     last_test_at = NULL, last_test_ok = NULL, last_test_error = NULL
				 WHERE id = ?`,
				checked.value.name,
				checked.value.host,
				checked.value.port,
				checked.value.username,
				now,
				id,
			);
		} else {
			store.run(
				"UPDATE smtp_server SET name = ?, updated_at = ? WHERE id = ?",
				checked.value.name,
				now,
				id,
			);
		}
		if (sealed !== null) {
			store.run(
				`INSERT INTO smtp_server_secret (server_id, sealed) VALUES (?, ?)
				 ON CONFLICT (server_id) DO UPDATE SET sealed = excluded.sealed`,
				id,
				sealed,
			);
		}
	});
	return getSmtpServer(store, id, routes);
}

/** Removes an SMTP server no route uses. Returns why not, or null when it is gone. */
export function deleteSmtpServer(
	store: Store,
	id: string,
	routes: Record<string, string>,
): "notFound" | "inUse" | null {
	const ref = smtpServerRouteRef(id);
	return store.tx(() => {
		if (!store.one("SELECT 1 AS x FROM smtp_server WHERE id = ?", id)) return "notFound";
		if (Object.values(routes).includes(ref)) return "inUse";
		store.run("DELETE FROM smtp_server_secret WHERE server_id = ?", id);
		store.run("DELETE FROM smtp_server WHERE id = ?", id);
		return null;
	});
}

/** Records the outcome of an SMTP verification test on a saved server. */
export function recordSmtpTest(
	store: Store,
	id: string,
	ok: boolean,
	error: string | null,
	now = Date.now(),
): void {
	store.tx(() => {
		store.run(
			"UPDATE smtp_server SET last_test_at = ?, last_test_ok = ?, last_test_error = ? WHERE id = ?",
			now,
			ok ? 1 : 0,
			error ? error.slice(0, 500) : null,
			id,
		);
	});
}

/** Resolves an admin-managed SMTP server id into its connection details and unsealed password. */
export async function resolveSmtpServer(
	store: Store,
	key: string | undefined,
	id: string,
): Promise<{ route: SmtpRoute; password: string; name: string } | { error: string }> {
	const row = store.one<{
		id: string;
		name: string;
		host: string;
		port: number;
		username: string;
		sealed: string | null;
	}>(
		`SELECT s.id, s.name, s.host, s.port, s.username, k.sealed
		 FROM smtp_server s
		 LEFT JOIN smtp_server_secret k ON k.server_id = s.id
		 WHERE s.id = ?`,
		id,
	);
	if (!row) return { error: `SMTP server ${id} was not found` };
	if (!row.sealed)
		return { error: `SMTP server ${row.name} needs its password re-entered in admin` };
	if (!key) return { error: "MAIL_SMTP_KEY is not set" };
	const password = await unsealSmtpPassword(key, row.sealed);
	if (!password)
		return {
			error: `SMTP server ${row.name} password could not be unsealed (MAIL_SMTP_KEY changed)`,
		};
	return {
		name: row.name,
		route: {
			host: row.host,
			port: row.port === 587 ? 587 : 465,
			username: row.username,
		},
		password,
	};
}

/** Lists legacy `SMTP_*` Worker secrets bound on `env` (metadata only, never passwords). */
export function listEnvSmtpSecrets(
	env: Record<string, unknown>,
	routes: Record<string, string>,
): EnvSmtpServerView[] {
	const counts = routeCounts(routes);
	const seen = new Set<string>();
	const names: string[] = [];
	for (const k of Object.keys(env)) {
		if (!SMTP_SECRET_NAME.test(k)) continue;
		if (typeof env[k] !== "string" || !env[k]) continue;
		seen.add(k);
		names.push(k);
	}
	// Also surface any legacy SMTP_* referenced by an active route even if the secret isn't set.
	for (const ref of Object.values(routes)) {
		if (SMTP_SECRET_NAME.test(ref) && !seen.has(ref)) {
			seen.add(ref);
			names.push(ref);
		}
	}
	names.sort();
	return names.map((name) => {
		const raw = env[name];
		if (typeof raw !== "string" || !raw) {
			return {
				id: name,
				routeRef: name,
				name,
				host: null,
				port: null,
				username: null,
				error: "secret not set",
				addressesCount: counts.get(name) ?? 0,
			};
		}
		const parsed = parseSmtpSecret(raw);
		if ("error" in parsed) {
			return {
				id: name,
				routeRef: name,
				name,
				host: null,
				port: null,
				username: null,
				error: parsed.error,
				addressesCount: counts.get(name) ?? 0,
			};
		}
		return {
			id: name,
			routeRef: name,
			name,
			host: parsed.route.host,
			port: parsed.route.port,
			username: parsed.route.username,
			error: null,
			addressesCount: counts.get(name) ?? 0,
		};
	});
}
