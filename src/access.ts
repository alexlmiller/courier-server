// SPDX-License-Identifier: AGPL-3.0-only
// Cloudflare Access in front of /admin/. Access sends a
// signed JWT in `Cf-Access-Jwt-Assertion`; the Worker checks it too, so a missing or
// misconfigured Access application, or a request that reaches the Worker another way, gets
// nothing. Unconfigured (ACCESS_TEAM_DOMAIN or ACCESS_AUD empty) means every admin request is
// refused. https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/

interface Jwk extends JsonWebKey {
	kid?: string;
}

const KEY_TTL_MS = 10 * 60 * 1000;
/** A forced refresh (unknown kid) happens at most this often, so bad tokens can't flood the endpoint. */
const MIN_REFRESH_MS = 60 * 1000;
/** A certs fetch that takes longer is AccessUnavailable (503). */
const CERTS_TIMEOUT_MS = 10_000;
const keyCache = new Map<string, { keys: Jwk[]; until: number; at: number }>();

/** Sets the signing keys for a team domain; tests use it in place of the certs endpoint. */
export function primeAccessKeys(teamDomain: string, keys: Jwk[], ttlMs = KEY_TTL_MS): void {
	keyCache.set(teamDomain, { keys, until: Date.now() + ttlMs, at: Date.now() });
}

/** The team's signing keys couldn't be fetched: the guard answers 503, not 403. */
export class AccessUnavailable extends Error {}

async function keysFor(teamDomain: string, refresh: boolean): Promise<Jwk[]> {
	const hit = keyCache.get(teamDomain);
	if (hit && hit.until > Date.now() && (!refresh || Date.now() - hit.at < MIN_REFRESH_MS))
		return hit.keys;
	let keys: unknown;
	try {
		const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`, {
			signal: AbortSignal.timeout(CERTS_TIMEOUT_MS),
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		keys = ((await res.json()) as { keys?: unknown } | null)?.keys;
	} catch (e) {
		throw new AccessUnavailable(`Access certs: ${(e as Error).message}`);
	}
	if (!Array.isArray(keys)) throw new AccessUnavailable("Access certs: no keys");
	const valid = keys.filter((k): k is Jwk => typeof k === "object" && k !== null);
	primeAccessKeys(teamDomain, valid);
	return valid;
}

/** base64url to bytes; null when it isn't base64url. */
function bytes(s: string): Uint8Array | null {
	if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
	try {
		const bin = atob(
			s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4),
		);
		return Uint8Array.from(bin, (c) => c.charCodeAt(0));
	} catch {
		return null;
	}
}

/** A JWT part as a JSON object; null for anything else. */
function decodePart(s: string): Record<string, unknown> | null {
	const raw = bytes(s);
	if (!raw) return null;
	try {
		const v = JSON.parse(new TextDecoder().decode(raw)) as unknown;
		return typeof v === "object" && v !== null && !Array.isArray(v)
			? (v as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

/** Checks the RS256 signature; false for a key or signature WebCrypto rejects. */
async function verifies(jwk: Jwk, sig: Uint8Array, signed: string): Promise<boolean> {
	try {
		const key = await crypto.subtle.importKey(
			"jwk",
			jwk,
			{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
			false,
			["verify"],
		);
		return await crypto.subtle.verify(
			"RSASSA-PKCS1-v1_5",
			key,
			sig,
			new TextEncoder().encode(signed),
		);
	} catch {
		return false;
	}
}

export interface AccessIdentity {
	/** The signed-in person's email, or the service token's client id. */
	who: string;
	/** True for a human browser Access login (`email` claim present), false for a Service Token. */
	isHuman: boolean;
	subject?: string;
}

/**
 * Validates the Access JWT on a request. Null when absent, malformed, invalid, or Access isn't
 * configured. Throws AccessUnavailable when the team's keys can't be fetched.
 */
export async function accessIdentity(
	request: Request,
	env: { ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string },
	allowedAuds?: readonly string[],
): Promise<AccessIdentity | null> {
	const team = String(env.ACCESS_TEAM_DOMAIN ?? "").trim();
	const expectedAuds = (
		allowedAuds && allowedAuds.length > 0 ? allowedAuds : [String(env.ACCESS_AUD ?? "").trim()]
	)
		.map((a) => a.trim())
		.filter(Boolean);
	const jwt = request.headers.get("cf-access-jwt-assertion") ?? "";
	if (!team || expectedAuds.length === 0 || !jwt) return null;
	const parts = jwt.split(".");
	if (parts.length !== 3) return null;
	const [h, p, s] = parts as [string, string, string];
	const header = decodePart(h);
	const claims = decodePart(p);
	const sig = bytes(s);
	if (!header || !claims || !sig?.length) return null;
	if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) return null;
	const now = Date.now() / 1000;
	const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
	if (!expectedAuds.some((a) => auds.includes(a))) return null;
	if (claims.iss !== `https://${team}`) return null;
	if (typeof claims.exp !== "number" || claims.exp < now) return null;
	if (typeof claims.nbf === "number" && claims.nbf > now + 60) return null;
	// A service token's JWT has an empty email and its client id in common_name.
	const hasEmail = typeof claims.email === "string" && claims.email.length > 0;
	const who = hasEmail ? (claims.email as string) : claims.common_name;
	if (typeof who !== "string" || !who) return null;

	for (const refresh of [false, true]) {
		const jwk = (await keysFor(team, refresh)).find((k) => k.kid === header.kid);
		if (!jwk) continue;
		return (await verifies(jwk, sig, `${h}.${p}`))
			? {
					who,
					isHuman: hasEmail,
					...(typeof claims.sub === "string" ? { subject: claims.sub } : {}),
				}
			: null;
	}
	return null;
}

/**
 * Validates a human browser Cloudflare Access session (rejects Service Tokens) against `ACCESS_ROOT_AUD`
 * (or `ACCESS_AUD`). Used by `/enroll` so a compromised Service Token can never mint a new device token.
 */
export async function accessHumanIdentity(
	request: Request,
	env: { ACCESS_TEAM_DOMAIN?: string; ACCESS_ROOT_AUD?: string; ACCESS_AUD?: string },
): Promise<AccessIdentity | null> {
	const auds = [
		String(env.ACCESS_ROOT_AUD ?? "").trim(),
		String(env.ACCESS_AUD ?? "").trim(),
	].filter(Boolean);
	if (auds.length === 0) return null;
	const id = await accessIdentity(request, env, auds);
	return id?.isHuman ? id : null;
}

/**
 * Worker-side defense-in-depth gate for `mail.example.org` when `ACCESS_ROOT_AUD` is set.
 * Returns null when allowed (or when `ACCESS_ROOT_AUD` is unset during rollout), or a 403/503
 * Response when denied. `/admin/*` uses `requireSettingsLogin` (`ACCESS_AUD`).
 */
export async function requireRootAccess(
	request: Request,
	env: { ACCESS_TEAM_DOMAIN?: string; ACCESS_ROOT_AUD?: string; ACCESS_MCP_AUD?: string },
): Promise<Response | null> {
	const rootAud = String(env.ACCESS_ROOT_AUD ?? "").trim();
	const mcpAud = String(env.ACCESS_MCP_AUD ?? "").trim();
	if (!rootAud && !mcpAud) return null;

	const path = new URL(request.url).pathname;
	// /admin/* has its own Access app (`ACCESS_AUD`) enforced by requireSettingsLogin.
	if (path === "/admin" || path.startsWith("/admin/")) return null;

	const isMcp = path === "/mcp" || path.startsWith("/.well-known/oauth-protected-resource/mcp");
	const allowed = isMcp ? [mcpAud, rootAud].filter(Boolean) : [rootAud].filter(Boolean);
	if (allowed.length === 0) return null;

	try {
		const id = await accessIdentity(request, env, allowed);
		if (id) return null;
		return new Response("Forbidden", { status: 403 });
	} catch (e) {
		if (e instanceof AccessUnavailable) {
			return new Response("Access verification unavailable", { status: 503 });
		}
		throw e;
	}
}
