// SPDX-License-Identifier: AGPL-3.0-only
// JMAP auth: the account token (secret JMAP_TOKEN), compared in constant time,
// or an OAuth access token from a device grant whose token carries scope `jmap`. Agent tokens
// (MCP) are refused here so that everything an agent does goes through the audited MCP tools.
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { accountStub } from "./account/stub";
import type { Actor } from "./jmap/audit";

type DeviceProps = { revokedBefore?: number; kind: "device"; clientId: string; clientName: string };

/**
 * What a long-lived connection must re-check: the grant behind a device token and its expiry,
 * or, for the account token, which token it was (a rotated token ends the session).
 */
export interface Session {
	grantId: string | null;
	/** Unix ms, or null for the account token. */
	expiresAt: number | null;
	/** Account token only: ownerTokenHash of the token presented. */
	tokenHash?: string;
}

/** Hex SHA-256 of an account token, or null when there is none. */
export async function ownerTokenHash(token: string | undefined): Promise<string | null> {
	if (!token) return null;
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`jmap-token:${token}`)),
	);
	return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface AuthOptions {
	/**
	 * The caller hands the actor to an AccountDO method that refuses a revoked grant itself
	 * (`jmap`, `dav`, the WebSocket), so the extra account call is skipped here.
	 */
	revocationCheckedByAccount?: boolean;
}

/** The caller of a JMAP request, or null when the request isn't authenticated. */
export async function authenticate(
	request: Request,
	env: Env & { OAUTH_PROVIDER?: OAuthHelpers },
	options: AuthOptions = {},
): Promise<Actor | null> {
	return (await authenticateSession(request, env, options))?.actor ?? null;
}

/**
 * Like authenticate, plus the grant and expiry, for WebSocket connections. A device token whose
 * grant the account revoked is refused, even while OAUTH_KV still holds the token.
 */
export async function authenticateSession(
	request: Request,
	env: Env & { OAUTH_PROVIDER?: OAuthHelpers },
	options: AuthOptions = {},
): Promise<{ actor: Actor; session: Session } | null> {
	if (env.HOUSEHOLD?.app)
		return { actor: { kind: "owner" }, session: { grantId: null, expiresAt: null } };
	const header = request.headers.get("authorization") ?? "";
	const presented = /^bearer /i.test(header) ? header.slice(7) : "";
	if (!presented) return null;
	if (await tokenMatches(presented, env)) {
		const session: Session = { grantId: null, expiresAt: null };
		const tokenHash = await ownerTokenHash(presented);
		if (tokenHash) session.tokenHash = tokenHash;
		return { actor: { kind: "owner" }, session };
	}
	if (!env.OAUTH_PROVIDER || presented.split(":").length !== 3) return null;
	const token = await env.OAUTH_PROVIDER.unwrapToken<DeviceProps>(presented);
	// Written so a missing or NaN expiry fails closed.
	if (!token || !(token.expiresAt * 1000 > Date.now())) return null;
	if (env.HOUSEHOLD && token.userId !== env.HOUSEHOLD.principal) return null;
	const props = token.grant.props;
	// Refresh tokens retain the generation of the original authorization.
	if (env.HOUSEHOLD && props?.revokedBefore !== env.HOUSEHOLD.revokedBefore) return null;
	// The token's own scope: a refresh can narrow it below the grant's (RFC 6749 section 6).
	if (
		props?.kind !== "device" ||
		!token.scope.includes("jmap") ||
		!token.grant.scope.includes("jmap")
	)
		return null;
	if (!options.revocationCheckedByAccount && !(await grantActive(env, token.grantId))) return null;
	return {
		actor: {
			kind: "device",
			clientId: props.clientId,
			clientName: props.clientName,
			grantId: token.grantId,
		},
		session: { grantId: token.grantId, expiresAt: token.expiresAt * 1000 },
	};
}

/**
 * False when the account revoked the grant (`revoked_grant`), which it records before the provider
 * deletes the grant's tokens. Every route that accepts an OAuth token asks this.
 */
export async function grantActive(env: Env, grantId: string | undefined): Promise<boolean> {
	if (!grantId) return false;
	return accountStub(env).grantActive(grantId);
}

export async function isAuthorized(request: Request, env: Env): Promise<boolean> {
	const header = request.headers.get("authorization") ?? "";
	return tokenMatches(/^bearer /i.test(header) ? header.slice(7) : "", env);
}

/** Constant-time comparison of a presented token with JMAP_TOKEN. */
export async function tokenMatches(presented: string, env: Env): Promise<boolean> {
	const expected = env.JMAP_TOKEN;
	if (!expected || !presented) return false;
	const enc = new TextEncoder();
	const [a, b] = await Promise.all([
		crypto.subtle.digest("SHA-256", enc.encode(presented)),
		crypto.subtle.digest("SHA-256", enc.encode(expected)),
	]);
	return crypto.subtle.timingSafeEqual(a, b);
}

export function unauthorized(): Response {
	return new Response("Unauthorized", {
		status: 401,
		headers: { "WWW-Authenticate": 'Bearer realm="jmap"' },
	});
}
