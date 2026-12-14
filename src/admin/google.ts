// SPDX-License-Identifier: AGPL-3.0-only
import { type Fetcher, sealUrl, unsealUrl } from "../dav/feed";
import { GOOGLE_TOKEN_URL, googleClient } from "../dav/google-sync";

export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const CONNECT_COOKIE = "gconnect";
const SCOPE = "https://www.googleapis.com/auth/";
const EVENTS = `${SCOPE}calendar.events`;
const LIST = `${SCOPE}calendar.calendarlist.readonly`;
const GMAIL = `${SCOPE}gmail.readonly`;
export const CONNECT_SCOPES = [`${EVENTS}.readonly`, LIST, "openid", "email"];
export const PURPOSES = ["calendar", "calendar-write", "gmail-once", "gmail-sync"] as const;
export type Purpose = (typeof PURPOSES)[number];
export type Consent = { subject: string; purpose: Purpose; clientId: string };
type ConnectEnv = {
	PUBLIC_ORIGIN: string;
	ACCOUNT_ID: string;
	GOOGLE_OAUTH_CLIENT?: string;
	GOOGLE_TOKEN_KEY?: string;
};

const random = (size: number) => b64url(crypto.getRandomValues(new Uint8Array(size)));
const b64url = (b: Uint8Array) =>
	btoa(String.fromCharCode(...b))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
const decode = (s: string) =>
	Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const cookie = (value: string, age: number) =>
	`${CONNECT_COOKIE}=${value}; Path=/admin/google; Max-Age=${age}; HttpOnly; Secure; SameSite=Lax`;
export const failed = (code: string) => `/admin/google/?gerror=${encodeURIComponent(code)}`;
export const redirectUri = (env: ConnectEnv) =>
	new URL("/admin/google/callback", env.PUBLIC_ORIGIN).href;
export const connectEnabled = (env: ConnectEnv) =>
	!!(
		env.GOOGLE_TOKEN_KEY &&
		env.GOOGLE_OAUTH_CLIENT &&
		googleClient({ GOOGLE_OAUTH_CLIENT: env.GOOGLE_OAUTH_CLIENT })
	);

function scopeFor(purpose: Purpose) {
	if (purpose === "calendar") return CONNECT_SCOPES;
	return [...(purpose === "calendar-write" ? [EVENTS, LIST] : [GMAIL]), "openid", "email"];
}

/** Public configuration for the operator and their agent. Use the actual consent requests. */
export function googleSetup(env: ConnectEnv) {
	return {
		redirectUri: redirectUri(env),
		scopes: {
			gmail: scopeFor("gmail-sync"),
			calendar: scopeFor("calendar"),
			calendarWrite: scopeFor("calendar-write"),
		},
	};
}

function stateKey(env: ConnectEnv, member: string, client: string) {
	return JSON.stringify([
		"oauth-state-v1",
		env.ACCOUNT_ID,
		member,
		client,
		redirectUri(env),
		env.GOOGLE_TOKEN_KEY,
	]);
}

export async function startConnect(
	env: ConnectEnv,
	hint: string | undefined,
	member: string,
	purpose: Purpose = "calendar",
): Promise<{ location: string; cookie?: string }> {
	const client = googleClient(env);
	if (!client || !member || !env.ACCOUNT_ID || !connectEnabled(env) || !PURPOSES.includes(purpose))
		return { location: failed("not-configured") };
	const state = random(24),
		verifier = random(48),
		nonce = random(24);
	const challenge = b64url(
		new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
	);
	const q = new URLSearchParams({
		client_id: client.clientId,
		redirect_uri: redirectUri(env),
		response_type: "code",
		scope: scopeFor(purpose).join(" "),
		access_type: "offline",
		prompt: "consent",
		state,
		nonce,
		code_challenge: challenge,
		code_challenge_method: "S256",
	});
	if (hint && /^[^\s@]{1,64}@[^\s@]{1,255}$/.test(hint)) q.set("login_hint", hint);
	const sealed = await sealUrl(
		stateKey(env, member, client.clientId),
		JSON.stringify({ nonce, state, verifier, purpose, expires: Date.now() + 600000 }),
	);
	return { location: `${GOOGLE_AUTH_URL}?${q}`, cookie: cookie(sealed, 600) };
}

async function googleIdentity(idToken: string, nonce: string, clientId: string, fetcher: Fetcher) {
	const parts = idToken.split(".");
	if (parts.length !== 3) return null;
	const [a, b, s] = parts;
	if (!a || !b || !s) return null;
	const header = JSON.parse(new TextDecoder().decode(decode(a)));
	if (header.alg !== "RS256" || typeof header.kid !== "string") return null;
	const res = await fetcher("https://www.googleapis.com/oauth2/v3/certs", {
		redirect: "manual",
		signal: AbortSignal.timeout(15000),
	});
	if (!res.ok) return null;
	const { keys } = (await res.json()) as { keys: (JsonWebKey & { kid: string })[] };
	const jwk = keys.find((k) => k.kid === header.kid && k.kty === "RSA" && k.alg === "RS256");
	if (!jwk) return null;
	const key = await crypto.subtle.importKey(
		"jwk",
		jwk,
		{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
		false,
		["verify"],
	);
	if (
		!(await crypto.subtle.verify(
			"RSASSA-PKCS1-v1_5",
			key,
			decode(s),
			new TextEncoder().encode(`${a}.${b}`),
		))
	)
		return null;
	const c = JSON.parse(new TextDecoder().decode(decode(b)));
	if (
		!["accounts.google.com", "https://accounts.google.com"].includes(c.iss) ||
		c.aud !== clientId ||
		(c.azp && c.azp !== clientId) ||
		!Number.isSafeInteger(c.exp) ||
		c.exp <= Date.now() / 1000 ||
		c.nonce !== nonce ||
		!c.sub ||
		typeof c.sub !== "string" ||
		c.sub.length > 255 ||
		c.email_verified !== true ||
		typeof c.email !== "string" ||
		!c.email.includes("@")
	)
		return null;
	return { subject: String(c.sub), email: String(c.email).toLowerCase() };
}

export async function finishConnect(
	env: ConnectEnv,
	query: { code?: string; state?: string; error?: string },
	cookieHeader: string | undefined,
	fetcher: Fetcher,
	save: (email: string, refreshToken: string, grant: Consent) => Promise<unknown>,
	member: string,
): Promise<{ location: string; cookie: string }> {
	const out = (location: string) => ({ location, cookie: cookie("", 0) });
	const client = googleClient(env);
	if (!client || !member || !env.ACCOUNT_ID || !connectEnabled(env))
		return out(failed("not-configured"));
	const raw = cookieHeader
		?.split(";")
		.map((x) => x.trim())
		.find((x) => x.startsWith(`${CONNECT_COOKIE}=`))
		?.slice(CONNECT_COOKIE.length + 1);
	const clear = raw && (await unsealUrl(stateKey(env, member, client.clientId), raw));
	if (!clear || !query.state) return out(failed("state"));
	const ctx = JSON.parse(clear) as {
		purpose: Purpose;
		nonce: string;
		state: string;
		verifier: string;
		expires: number;
	};
	if (ctx.state !== query.state || ctx.expires <= Date.now() || !PURPOSES.includes(ctx.purpose))
		return out(failed("state"));
	if (query.error || !query.code) return out(failed("denied"));
	try {
		const res = await fetcher(GOOGLE_TOKEN_URL, {
			method: "POST",
			redirect: "manual",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				code: query.code,
				client_id: client.clientId,
				client_secret: client.clientSecret,
				redirect_uri: redirectUri(env),
				grant_type: "authorization_code",
				code_verifier: ctx.verifier,
			}).toString(),
			signal: AbortSignal.timeout(20000),
		});
		if (!res.ok) return out(failed("exchange"));
		const data = (await res.json()) as {
			scope?: string;
			refresh_token?: string;
			id_token?: string;
		};
		if (!data.refresh_token || typeof data.refresh_token !== "string")
			return out(failed("no-refresh-token"));
		const scopes = new Set(data.scope?.split(" "));
		if (
			!scopeFor(ctx.purpose)
				.filter((s) => s.startsWith(SCOPE))
				.every((s) => scopes.has(s))
		)
			return out(failed("scope"));
		const identity =
			data.id_token &&
			(await googleIdentity(data.id_token, ctx.nonce, client.clientId, fetcher).catch(() => null));
		if (!identity) return out(failed("identity"));
		try {
			await save(identity.email, data.refresh_token, {
				subject: identity.subject,
				purpose: ctx.purpose,
				clientId: client.clientId,
			});
		} catch {
			return out(failed("save"));
		}
		return out(ctx.purpose.startsWith("gmail-") ? "/admin/google/" : "/admin/#calendar/accounts");
	} catch {
		return out(failed("exchange"));
	}
}
