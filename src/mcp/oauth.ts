// SPDX-License-Identifier: AGPL-3.0-only
// OAuth 2.1 (via @cloudflare/workers-oauth-provider) for two kinds of client:
// - agents on the MCP endpoint (scope `mail`), whose every call is audited
// - mail clients, one grant per device (scope `jmap`), which use the JMAP API
// The consent page asks for a passkey from the selected mailbox (src/passkeys.ts,
// registered on the admin page). Each grant carries the client's ID and name, which
// the change log records as the actor.
import {
	AuthorizationError,
	authorizationErrorRedirect,
	CimdFetchError,
	type ConsentDescription,
	type GrantSummary,
	GrantType,
	getOAuthApi,
	insufficientScope,
	OAuthError,
	type OAuthHelpers,
	OAuthProvider,
	type OAuthProviderOptions,
	type OAuthResourceContext,
	type TokenExchangeCallbackOptions,
	type TokenExchangeCallbackResult,
} from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { Hono } from "hono";
import { AccessUnavailable, accessHumanIdentity, accessIdentity } from "../access";
import {
	b64urlEncode,
	canProvisionAccess,
	isValidP256RawPublicKey,
	mintAndAttachDeviceToken,
	officialAppID,
	revokeAgentToken,
	revokeDeviceServiceToken,
	sealEnrollPayload,
	selfBuildIDs,
} from "../access-provision";
import { accountStub, suspensionStub } from "../account/stub";
import { AUTHORIZE_JS } from "../admin/page";
import { authenticate, grantActive, unauthorized } from "../auth";
import { directory, household } from "../household/model";
import type { AssertionInput } from "../passkeys";
import { readCapped } from "../util/body";
import { type AgentActor, buildServer } from "./tools";

export const MCP_SCOPE = "mail";
export const JMAP_SCOPE = "jmap";
const OFFLINE = "offline_access";

type GrantProps = { revokedBefore?: number | undefined } & (
	| { kind: "agent"; clientId: string; clientName: string }
	| { kind: "device"; clientId: string; clientName: string }
);

/** A request for scope `jmap` is a mail client on a device; anything else is an agent. */
const kindOf = (scope: string[]): GrantProps["kind"] =>
	scope.includes(JMAP_SCOPE) ? "device" : "agent";

export type Bindings = Env & { OAUTH_PROVIDER: OAuthHelpers };

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string, heading = title): string {
	return `<!doctype html>
<html lang="en" data-theme="vellum">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<link rel="icon" href="/webmail/icon.svg">
<link rel="stylesheet" href="/webmail/app.css">
<link rel="stylesheet" href="/webmail/theme.css">
<link rel="stylesheet" href="/webmail/consent.css">
<script type="module" src="/webmail/theme.js"></script>
</head>
<body>
<main id="login" aria-labelledby="welcome">
<img src="/webmail/icon.svg" width="74" height="74" alt="Courier">
<h1 id="welcome">${esc(heading)}</h1>
${body}
</main>
</body>
</html>`;
}

function passkeyForm(
	handle: string,
	passkey: { challenge: string; ids: string[] },
	origin: URL,
	flow: "authorize" | "enroll" | "household-enroll",
): string {
	const resume = flow === "household-enroll";
	const add = resume ? "/admin/#access/sign-ins/enroll" : `${origin.origin}/admin/#access/sign-ins`;
	const help = resume
		? "Add a passkey first. Then approve this device."
		: "Add a passkey under Security, then connect again from the app.";
	const approve = passkey.ids.length
		? '<button type="button" id="approve" class="primary">Allow with passkey</button>'
		: `<a class="primary" href="${esc(add)}">Add a passkey</a>`;
	return `${passkey.ids.length ? "" : `<p class="warn">${help}</p>`}
<form method="post"${flow === "authorize" ? "" : ' action="/enroll"'} id="consent" data-challenge="${esc(passkey.challenge)}" data-ids="${esc(JSON.stringify(passkey.ids))}" data-rp="${esc(origin.hostname)}">
<input type="hidden" name="handle" value="${esc(handle)}">
<input type="hidden" name="assertion" value="">
<input type="hidden" name="decision" value="">
${approve}
<button name="deny" value="1">Deny</button>
</form>
<p id="status" role="status"></p>
<noscript>Enable JavaScript to use a passkey.</noscript>
<script src="/authorize.js"></script>`;
}

function consentPage(
	d: ConsentDescription,
	handle: string,
	passkey: { challenge: string; ids: string[] },
	origin: URL,
): string {
	const device = kindOf(d.scope) === "device";
	const publisher = d.clientDomain
		? `Published by <strong><bdi>${esc(d.clientDomain)}</bdi></strong>.`
		: "This app registered itself, so its name is not verified.";
	return page(
		`Connect ${d.clientName}`,
		`<p>It can read, change, delete and send mail as you. ${device ? "You can sign this device out at any time." : "Everything it does is recorded in the audit log under this app's name."}</p>
<p class="source">${publisher} Access goes to <strong><bdi>${esc(d.redirectHost)}</bdi></strong>.</p>
${d.redirectIsLoopback ? '<p class="warn">This sends access to an app on this computer. Continue only if you just started connecting from it.</p>' : ""}
${passkeyForm(handle, passkey, origin, "authorize")}`,
		device
			? `Sign in to ${d.clientName} on this device?`
			: `Allow ${d.clientName} full access to your mail?`,
	);
}

function html(body: string, headers: Headers = new Headers(), status = 200): Response {
	headers.set("content-type", "text/html; charset=utf-8");
	// The consent page holds a one-time handle and a passkey challenge: never cached, never framed.
	// No form-action: the approval redirects to the app's own URI scheme.
	headers.set("cache-control", "no-store");
	headers.set("x-frame-options", "DENY");
	headers.set("referrer-policy", "no-referrer");
	headers.set("x-content-type-options", "nosniff");
	headers.set(
		"content-security-policy",
		"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'",
	);
	return new Response(body, { status, headers });
}

function authError(e: unknown): Response {
	if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
	if (e instanceof AuthorizationError || e instanceof CimdFetchError) {
		const msg = e instanceof AuthorizationError ? e.description : "This app could not be verified.";
		return html(page("Can't connect", `<p>${esc(msg)}</p>`), undefined, 400);
	}
	throw e;
}

export const authorizeRoutes = new Hono<{ Bindings: Bindings }>();

const COURIER_REDIRECT_URI = `${officialAppID}:/oauth/callback`;
// This is the exact callback negotiated by our native client. Self-builds only vary the
// application ID. The installer records the approved IDs independently of download links.
function enrollmentRedirect(env: Env, requested: string | null): string | null {
	if (requested === null || requested === COURIER_REDIRECT_URI) return COURIER_REDIRECT_URI;
	for (const id of selfBuildIDs(env.COURIER_CALLBACK_SCHEMES)) {
		if (requested === id + ":/oauth/callback") return requested;
	}
	return null;
}

const ENROLL_COOKIE = "courier_enroll";
const ENROLL_TTL_SECONDS = 300;

interface PendingEnroll {
	accountId: string;
	firstPasskey: boolean;
	redirectUri?: string;
	device: string;
	state: string;
	codeChallenge: string;
	pub: string;
}

function cookieValue(req: Request, name: string): string | null {
	const raw = req.headers.get("cookie") ?? "";
	for (const part of raw.split(";")) {
		const eq = part.indexOf("=");
		if (eq < 0) continue;
		if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
	}
	return null;
}

async function pendingEnrollment(env: Env, handle: string | null) {
	if (!handle || !/^[A-Za-z0-9_-]{32}$/.test(handle)) return null;
	const pending = await env.OAUTH_KV.get<PendingEnroll>(`enroll:${handle}`, "json");
	if (!pending || pending.accountId !== env.ACCOUNT_ID) return null;
	return pending;
}

function enrollmentOff(env: Env, headers?: Headers) {
	const help = env.HOUSEHOLD?.operator
		? 'Check the device policy and Access token in <a href="/admin/server/#integrations">Server → Integrations</a>.'
		: "Ask a server admin to enable device enrollment.";
	return html(page("Device enrollment is off", `<p>${help}</p>`), headers, 503);
}

function enrollConsentPage(
	env: Env,
	device: string,
	handle: string,
	passkey: { challenge: string; ids: string[] },
): string {
	const mailbox = env.HOUSEHOLD?.boxes[0]?.address;
	return page(
		`Connect ${device}`,
		`${mailbox ? `<p><strong><bdi>${esc(mailbox)}</bdi></strong></p>` : ""}
<p>This device gets its own Cloudflare Access token. You can sign it out under My account → Security.</p>
${passkeyForm(handle, passkey, new URL(env.PUBLIC_ORIGIN), household(env) ? "household-enroll" : "enroll")}`,
		`Sign in to Courier on ${device}?`,
	);
}

/**
 * Browser-based device enrollment (`GET/POST /enroll`): runs inside `ASWebAuthenticationSession`
 * behind Cloudflare Access's human `Allow` policy so a brand-new Mac/iPhone needs zero 1Password
 * copy/paste. On Passkey approval, creates an OAuth client + PKCE code, mints a per-device
 * Cloudflare Access Service Token, and seals both to the device's ephemeral P-256 public key.
 */
authorizeRoutes.get("/enroll", async (c) => {
	if (String(c.env.ACCESS_ROOT_AUD ?? "").trim()) {
		try {
			const human = await accessHumanIdentity(c.req.raw, c.env);
			if (!human)
				return html(
					page("Forbidden", "<p>Sign in with Cloudflare Access first.</p>"),
					undefined,
					403,
				);
		} catch (e) {
			if (e instanceof AccessUnavailable) return c.text("Access verification unavailable", 503);
			throw e;
		}
	}
	if (household(c.env) && !canProvisionAccess(c.env)) return enrollmentOff(c.env);
	const url = new URL(c.req.url);
	// The settings page returns to a fixed path. Only this browser's original
	// enrollment cookie identifies the request, and neither lifetime is extended.
	if (household(c.env) && url.search === "?resume") {
		const handle = cookieValue(c.req.raw, ENROLL_COOKIE);
		const pending = await pendingEnrollment(c.env, handle);
		if (!handle || !pending?.firstPasskey)
			return html(
				page(
					"Sign in again",
					"<p>Close this window and choose Sign In in Courier. You can use your saved passkey.</p>",
				),
				undefined,
				400,
			);
		if (!enrollmentRedirect(c.env, pending.redirectUri ?? null))
			return html(
				page("Unrecognized Courier build", "<p>This Courier build is no longer approved.</p>"),
				undefined,
				400,
			);
		const passkey = await accountStub(c.env).passkeyChallenge("authorize", handle);
		return html(enrollConsentPage(c.env, pending.device, handle, passkey));
	}
	const state = (url.searchParams.get("state") ?? "").trim();
	const codeChallenge = (url.searchParams.get("code_challenge") ?? "").trim();
	const pub = (url.searchParams.get("pub") ?? "").trim();
	const redirectUri = enrollmentRedirect(c.env, url.searchParams.get("redirect_uri"));
	if (!redirectUri || url.searchParams.getAll("redirect_uri").length > 1) {
		return html(
			page(
				"Unrecognized Courier build",
				"<p>Ask the server admin to approve your app ID for device enrollment.</p>",
			),
			undefined,
			400,
		);
	}
	const rawDevice = (url.searchParams.get("device") ?? "device").trim();
	const device = rawDevice.replace(/[\r\n\t]+/g, " ").slice(0, 64) || "device";

	if (
		!/^[A-Za-z0-9_-]{16,128}$/.test(state) ||
		!/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge) ||
		!isValidP256RawPublicKey(pub)
	) {
		return html(
			page("Invalid enrollment request", "<p>Missing or invalid enrollment parameters.</p>"),
			undefined,
			400,
		);
	}

	const handle = b64urlEncode(crypto.getRandomValues(new Uint8Array(24)));
	const passkey = await accountStub(c.env).passkeyChallenge("authorize", handle);
	const pending: PendingEnroll = {
		accountId: c.env.ACCOUNT_ID,
		firstPasskey: household(c.env) && !passkey.ids.length,
		device,
		state,
		codeChallenge,
		pub,
		redirectUri,
	};
	await c.env.OAUTH_KV.put(`enroll:${handle}`, JSON.stringify(pending), {
		expirationTtl: ENROLL_TTL_SECONDS,
	});
	const headers = new Headers();
	headers.append(
		"set-cookie",
		`${ENROLL_COOKIE}=${handle}; HttpOnly; Secure; SameSite=Lax; Path=/enroll; Max-Age=${ENROLL_TTL_SECONDS}`,
	);
	return html(enrollConsentPage(c.env, device, handle, passkey), headers);
});

authorizeRoutes.post("/enroll", async (c) => {
	if (String(c.env.ACCESS_ROOT_AUD ?? "").trim()) {
		try {
			const human = await accessHumanIdentity(c.req.raw, c.env);
			if (!human)
				return html(
					page("Forbidden", "<p>Sign in with Cloudflare Access first.</p>"),
					undefined,
					403,
				);
		} catch (e) {
			if (e instanceof AccessUnavailable) return c.text("Access verification unavailable", 503);
			throw e;
		}
	}
	if (!/^application\/x-www-form-urlencoded[ \t]*(;|$)/i.test(c.req.header("content-type") ?? "")) {
		return c.text("Bad Request", 400);
	}
	const bytes = await readCapped(c.req.raw, MAX_AUTHORIZE_BODY);
	if (!bytes) return c.text("Payload Too Large", 413);
	const form = new URLSearchParams(new TextDecoder().decode(bytes));
	const handle = String(form.get("handle") ?? "").trim();
	const clearHeaders = new Headers();
	clearHeaders.append(
		"set-cookie",
		`${ENROLL_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/enroll; Max-Age=0`,
	);

	const cookieHandle = cookieValue(c.req.raw, ENROLL_COOKIE);
	if (!handle || !cookieHandle || cookieHandle !== handle) {
		return html(
			page("Session expired", "<p>Start connecting again from the app.</p>"),
			clearHeaders,
			400,
		);
	}
	const pending = await pendingEnrollment(c.env, handle);
	if (!pending) {
		return html(
			page("Session expired", "<p>Start connecting again from the app.</p>"),
			clearHeaders,
			400,
		);
	}
	await c.env.OAUTH_KV.delete(`enroll:${handle}`);
	const redirectUri = enrollmentRedirect(c.env, pending.redirectUri ?? null);
	if (!redirectUri)
		return new Response("This Courier build is no longer approved.", {
			status: 400,
			headers: clearHeaders,
		});

	if (form.get("deny") || form.get("decision") !== "approve") {
		const loc = new URL(redirectUri);
		loc.searchParams.set("state", pending.state);
		loc.searchParams.set("error", "access_denied");
		clearHeaders.set("location", loc.toString());
		return new Response(null, { status: 302, headers: clearHeaders });
	}

	if (household(c.env) && !canProvisionAccess(c.env)) return enrollmentOff(c.env, clearHeaders);

	let failure: string | null = null;
	try {
		const assertion = JSON.parse(String(form.get("assertion") ?? "")) as AssertionInput;
		const checked = await accountStub(c.env).passkeyVerify(assertion, handle);
		if ("error" in checked) failure = checked.error;
	} catch (e) {
		failure = e instanceof SyntaxError ? "no passkey response" : (e as Error).message;
	}
	if (failure !== null) {
		return html(
			page(
				"Can't connect",
				`<p>The passkey check failed (${esc(failure)}). Start connecting again from the app.</p>`,
			),
			clearHeaders,
			403,
		);
	}

	const oauth = c.env.OAUTH_PROVIDER;
	const clientName = `courier on ${pending.device}`;
	const client = await oauth.createClient({
		clientName,
		redirectUris: [redirectUri],
		tokenEndpointAuthMethod: "none",
	});
	const props: GrantProps = {
		revokedBefore: c.env.HOUSEHOLD?.revokedBefore,
		kind: "device",
		clientId: client.clientId,
		clientName,
	};
	const { redirectTo } = await oauth.completeAuthorization({
		request: {
			responseType: "code",
			clientId: client.clientId,
			redirectUri,
			scope: [JMAP_SCOPE, OFFLINE],
			state: pending.state,
			codeChallenge: pending.codeChallenge,
			codeChallengeMethod: "S256",
		},
		userId: c.env.ACCOUNT_ID,
		metadata: { clientName, kind: "device", revokedBefore: props.revokedBefore ?? 0 },
		scope: [JMAP_SCOPE, OFFLINE],
		props,
		revokeExistingGrants: false,
	});
	const code = new URL(redirectTo).searchParams.get("code");
	if (!code) {
		return html(page("Error", "<p>Could not create authorization code.</p>"), clearHeaders, 500);
	}

	let accessClientId: string | undefined;
	let accessClientSecret: string | undefined;
	if (canProvisionAccess(c.env)) {
		const minted = await attachDeviceToken(c.env, client.clientId, pending.device);
		accessClientId = minted.clientId;
		accessClientSecret = minted.clientSecret;
	}

	const sealed = await sealEnrollPayload(
		pending.pub,
		{
			code,
			oauthClientId: client.clientId,
			tokenEndpoint: `${new URL(c.env.PUBLIC_ORIGIN).origin}/oauth/token`,
			...(accessClientId && accessClientSecret ? { accessClientId, accessClientSecret } : {}),
		},
		pending.state,
	);
	const loc = new URL(redirectUri);
	loc.searchParams.set("state", pending.state);
	loc.searchParams.set("sealed", sealed);
	clearHeaders.set("location", loc.toString());
	return new Response(null, { status: 302, headers: clearHeaders });
});

authorizeRoutes.get("/authorize.js", (c) =>
	c.body(AUTHORIZE_JS, 200, {
		"content-type": "text/javascript; charset=utf-8",
		"cache-control": "no-store",
	}),
);

/** The OAuth error redirect for a scope set grantedScopes() refuses (RFC 6749 section 4.1.2.1). */
/** `headers`: those of an approved consent (they clear its cookie), kept on the redirect. */
function invalidScope(
	request: { redirectUri: string; state?: string },
	headers?: Headers,
): Response {
	const location = authorizationErrorRedirect(
		request,
		"invalid_scope",
		"scope must be mail or jmap, optionally with offline_access",
	);
	const out = new Headers(headers);
	out.set("location", location);
	return new Response(null, { status: 302, headers: out });
}

authorizeRoutes.get("/authorize", async (c) => {
	const oauth = c.env.OAUTH_PROVIDER;
	try {
		const request = await oauth.parseAuthRequest(c.req.raw);
		if (!grantedScopes(request.scope, c.env)) return invalidScope(request);
		const details = await oauth.describeConsent(request);
		const consent = await oauth.beginConsent(request);
		// The challenge is bound to this consent request: an assertion for it approves nothing else.
		const { challenge, ids } = await accountStub(c.env).passkeyChallenge(
			"authorize",
			consent.handle,
		);
		const origin = new URL(c.env.PUBLIC_ORIGIN);
		return html(consentPage(details, consent.handle, { challenge, ids }, origin), consent.headers);
	} catch (e) {
		return authError(e);
	}
});

/** Largest consent form POST: a handle, a decision and one WebAuthn assertion. */
export const MAX_AUTHORIZE_BODY = 32 * 1024;

/**
 * The scopes a grant gets, or null for a request to refuse with `invalid_scope`:
 * no scope gets the default, `mail offline_access`; otherwise exactly one of `mail` and `jmap`,
 * optionally with `offline_access`.
 */
export function grantedScopes(requested: string[], env?: Env): string[] | null {
	if (env && (household(env) || env.ACCESS_MCP_AUD?.trim()) && !requested.includes(JMAP_SCOPE))
		return null;
	const rest = new Set(requested);
	if (!rest.size) return [MCP_SCOPE, OFFLINE];
	const offline = rest.delete(OFFLINE);
	const [base, ...more] = [...rest];
	if (more.length || (base !== MCP_SCOPE && base !== JMAP_SCOPE)) return null;
	return offline ? [base, OFFLINE] : [base];
}

authorizeRoutes.post("/authorize", async (c) => {
	const oauth = c.env.OAUTH_PROVIDER;
	try {
		if (!/^application\/x-www-form-urlencoded[ \t]*(;|$)/i.test(c.req.header("content-type") ?? ""))
			return c.text("Bad Request", 400);
		const bytes = await readCapped(c.req.raw, MAX_AUTHORIZE_BODY);
		if (!bytes) return c.text("Payload Too Large", 413);
		const form = new URLSearchParams(new TextDecoder().decode(bytes));
		const handle = String(form.get("handle") ?? "");
		if (form.get("deny") || form.get("decision") !== "approve") {
			const denied = await oauth.denyConsent(c.req.raw, handle);
			return new Response(null, { status: 302, headers: denied.headers });
		}
		let failure: string | null = null;
		try {
			const assertion = JSON.parse(String(form.get("assertion") ?? "")) as AssertionInput;
			const checked = await accountStub(c.env).passkeyVerify(assertion, handle);
			if ("error" in checked) failure = checked.error;
		} catch (e) {
			failure = e instanceof SyntaxError ? "no passkey response" : (e as Error).message;
		}
		if (failure !== null) {
			// The handle and the challenge work once, so a failed check means starting again.
			const denied = await oauth.denyConsent(c.req.raw, handle, {
				description: "passkey check failed",
			});
			// denied.headers clears the consent cookie. The page is the answer, not a redirect.
			const headers = new Headers(denied.headers);
			headers.delete("location");
			return html(
				page(
					"Can't connect",
					`<p>The passkey check failed (${esc(failure)}). Start connecting again from the app.</p>`,
				),
				headers,
				403,
			);
		}
		const approved = await oauth.approveConsent(c.req.raw, handle);
		const kind = kindOf(approved.request.scope);
		const scope = grantedScopes(approved.request.scope, c.env);
		if (!scope) return invalidScope(approved.request, approved.headers);
		const client = await oauth.lookupClient(approved.request.clientId);
		const props: GrantProps = {
			revokedBefore: c.env.HOUSEHOLD?.revokedBefore,
			kind,
			clientId: approved.request.clientId,
			clientName: client?.clientName ?? approved.request.clientId,
		};
		const { redirectTo } = await oauth.completeAuthorization({
			request: approved.request,
			userId: c.env.ACCOUNT_ID,
			metadata: { clientName: props.clientName, kind, revokedBefore: props.revokedBefore ?? 0 },
			scope,
			props,
			// Each device and agent keeps its own grant, even with the same client id.
			revokeExistingGrants: false,
		});
		approved.headers.set("location", redirectTo);
		return new Response(null, { status: 302, headers: approved.headers });
	} catch (e) {
		return authError(e);
	}
});

// Signed-in devices and connected agents, for a signed-in device (courier's device list): list
// grants and revoke one. The admin page does the same behind Cloudflare Access (src/admin/).
// authenticate() refuses a grant the account revoked, so a revoked device can't list or revoke.
authorizeRoutes.use("/grants/*", async (c, next) => {
	const actor = await authenticate(c.req.raw, c.env);
	if (actor?.kind !== "device") return unauthorized();
	await next();
});
authorizeRoutes.get("/grants/", async (c) =>
	c.json(await listGrants(c.env), 200, { "cache-control": "no-store" }),
);
authorizeRoutes.post("/grants/current/revoke", async (c) => {
	const actor = await authenticate(c.req.raw, c.env);
	if (actor?.kind !== "device" || !actor.grantId) return unauthorized();
	return c.body(null, (await revokeGrant(c.env, actor.grantId)) ? 204 : 404);
});
authorizeRoutes.delete("/grants/:grantId", async (c) =>
	c.body(null, (await revokeGrant(c.env, c.req.param("grantId"))) ? 204 : 404),
);
// One-tap Cloudflare Access Service Token provisioning/rotation for an already signed-in device.
authorizeRoutes.post("/grants/access-token", async (c) => {
	const actor = await authenticate(c.req.raw, c.env);
	if (actor?.kind !== "device") return unauthorized();
	if (!canProvisionAccess(c.env)) {
		return c.json(
			{ error: "Cloudflare Access auto-provisioning is not configured on this server" },
			501,
		);
	}
	const minted = await attachDeviceToken(c.env, actor.clientId, actor.clientName || actor.clientId);
	return c.json({ clientId: minted.clientId, clientSecret: minted.clientSecret }, 200, {
		"cache-control": "no-store",
	});
});

async function attachDeviceToken(env: Env, clientId: string, name: string) {
	const minted = await mintAndAttachDeviceToken(env, name);
	let previous: { tokenId: string; accessClientId: string } | null;
	try {
		// Verify the login generation before replacing a device's current mapping.
		if (household(env))
			await directory(env).associate(
				minted.clientId,
				env.ACCOUNT_ID,
				undefined,
				env.HOUSEHOLD?.revokedBefore,
			);
		previous = await accountStub(env).recordDeviceAccessToken(
			clientId,
			minted.tokenId,
			minted.clientId,
			name,
		);
	} catch (error) {
		// A suspension may have landed during the mint. Never return that credential.
		await retireDevice(env, { tokenId: minted.tokenId, accessClientId: minted.clientId });
		throw error;
	}
	if (previous) await retireDevice(env, previous);
	return minted;
}

type CleanupStub = ReturnType<typeof suspensionStub>;

async function retireDevice(
	env: Env,
	previous: { tokenId: string; accessClientId: string },
	stub: CleanupStub = accountStub(env),
) {
	if (household(env)) await directory(env).forgetDevice(previous.accessClientId, env.ACCOUNT_ID);
	try {
		await revokeDeviceServiceToken(env, previous.tokenId);
		await stub.confirmTokenDeletion(previous.tokenId);
	} catch {
		console.warn("Device token cleanup pending", env.ACCOUNT_ID);
	}
}

// A failure must not prevent the remaining tokens from being revoked.
async function retryTokens(env: Env, stub: CleanupStub) {
	for (const token of await stub.retiredTokens()) {
		try {
			if (!token.agent) await retireDevice(env, token, stub);
			else {
				if (household(env)) await directory(env).forgetAgent(env.ACCOUNT_ID, token.agent);
				await revokeAgentToken(env, token.tokenId);
				await stub.confirmTokenDeletion(token.tokenId);
			}
		} catch {
			console.warn("Access token cleanup pending", env.ACCOUNT_ID);
		}
	}
}

/** Every grant of the account, across all pages. */
async function allGrants(env: Bindings): Promise<GrantSummary[]> {
	const out: GrantSummary[] = [];
	let cursor: string | undefined;
	do {
		const page = await env.OAUTH_PROVIDER.listUserGrants(env.ACCOUNT_ID, cursor ? { cursor } : {});
		out.push(...page.items);
		cursor = page.cursor;
	} while (cursor);
	return out;
}

// The provider exposes metadata, not the encrypted authorization props.
// Legacy summaries only have a creation time in seconds. Never delete a
// newer generation if a member resumes and reconnects during a sweep.
function stale(g: GrantSummary, cutoff = 0) {
	if (!cutoff) return false;
	const generation = (g.metadata as { revokedBefore?: number } | null)?.revokedBefore;
	return (generation ?? g.createdAt * 1000) < cutoff;
}

async function providerGrants(env: Env, cutoff?: number, cleanup = false) {
	const helpers = getOAuthApi(
		providerOptions(env, { fetch: () => new Response(null, { status: 404 }) }),
		env,
	);
	const grants = await allGrants({ ...env, OAUTH_PROVIDER: helpers });
	if (cleanup) {
		for (const g of grants) {
			if (g.userId !== env.ACCOUNT_ID || !stale(g, cutoff)) continue;
			try {
				await helpers.revokeGrant(g.id, env.ACCOUNT_ID);
			} catch {
				console.warn("OAuth grant cleanup pending", env.ACCOUNT_ID);
			}
		}
	}
	return grants.filter((g) => !stale(g, cutoff)).map((g) => g.id);
}

/** Restore activation must never revive registrations invalidated by suspension. */
export async function liveGrantIds(env: Env): Promise<string[]> {
	const runtime = household(env) ? await directory(env).runtime(env.ACCOUNT_ID) : null;
	return providerGrants(env, runtime?.revokedBefore);
}

/** Only security cleanup runs on a suspended account. The watchdog retries it
 * even if the original suspension request was interrupted. */
export async function cleanupSuspension(base: Env, id: string) {
	const runtime = await directory(base).runtime(id);
	if (runtime.active || runtime.shared || !runtime.revokedBefore) return;
	const stub = suspensionStub(base, runtime);
	await stub.suspensionChanged();
	const env = { ...base, ...runtime.secrets, ACCOUNT_ID: id };
	await retryTokens(env, stub);
	await providerGrants(env, runtime.revokedBefore, true);
}

/** Signed-in devices and connected agents. */
export async function listGrants(env: Bindings): Promise<GrantInfo[]> {
	return (await allGrants(env))
		.filter((g) => !stale(g, env.HOUSEHOLD?.revokedBefore))
		.map((g) => ({
			grantId: g.id,
			clientId: g.clientId,
			kind: (g.metadata as { kind?: string } | null)?.kind ?? "agent",
			clientName: (g.metadata as { clientName?: string } | null)?.clientName ?? null,
			createdAt: new Date(g.createdAt * 1000).toISOString(),
		}));
}

export interface GrantInfo {
	grantId: string;
	clientId: string;
	kind: string;
	clientName: string | null;
	createdAt: string;
}

/** Revokes a grant and all its tokens, closes its sockets, and deletes its Cloudflare Access Service Token if any. */
export async function revokeGrant(env: Bindings, grantId: string): Promise<boolean> {
	// Only grants that exist: anything else would fill revoked_grant with junk.
	const grants = (await allGrants(env)).filter((g) => !stale(g, env.HOUSEHOLD?.revokedBefore));
	const target = grants.find((g) => g.id === grantId);
	if (!target) return false;
	// Recorded first, so a socket can't outlive the grant even if the revoke below fails midway.
	await accountStub(env).revokeGrant(grantId);
	// Only delete the device's Access Service Token if no other live grant shares its clientId.
	const otherGrantForClient = grants.some(
		(g) => g.id !== grantId && g.clientId === target.clientId,
	);
	if (!otherGrantForClient) {
		const tokenId = await accountStub(env).takeDeviceAccessToken(target.clientId);
		if (tokenId) await retireDevice(env, tokenId);
	}
	await env.OAUTH_PROVIDER.revokeGrant(grantId, env.ACCOUNT_ID);
	return true;
}

/**
 * Serves `/mcp` when Cloudflare Access Managed OAuth (`ACCESS_MCP_AUD`) is active: verifies `Cf-Access-Jwt-Assertion` instead of `workers-oauth-provider`'s
 * Bearer token (which Cloudflare Access replaces with its own opaque `oauth:...` token).
 */
export async function handleAccessMcp(request: Request, env: Env): Promise<Response> {
	const mcpAud = String(env.ACCESS_MCP_AUD ?? "").trim();
	if (!mcpAud) return new Response("Not configured", { status: 500 });
	try {
		const id = await accessIdentity(request, env, [mcpAud]);
		if (!id) {
			return new Response("Unauthorized", {
				status: 401,
				headers: { "www-authenticate": 'Bearer realm="mcp"' },
			});
		}
		// A Service Token must be a live agent key (docs/run.md); the account refuses anything
		// else, such as a device's token if a policy ever let one through.
		const agent = await accountStub(env).agentCheck(id.who, id.isHuman);
		if (!agent) return new Response("Forbidden: unknown or revoked agent key", { status: 403 });
		const actor: AgentActor = { kind: "agent", ...agent };
		return createMcpHandler(() => buildServer(env, actor)).fetch(request);
	} catch (e) {
		if (e instanceof AccessUnavailable) {
			return new Response("Access verification unavailable", { status: 503 });
		}
		throw e;
	}
}

const mcpApi = {
	async fetch(request: Request, env: Env, execCtx: ExecutionContext): Promise<Response> {
		if (household(env) || env.ACCESS_MCP_AUD?.trim()) return unauthorized();
		const ctx = execCtx as unknown as OAuthResourceContext<GrantProps>;
		const props = ctx.props;
		// Device grants use JMAP; agents go through the audited tools only. The token's own scope
		// must include `mail`: a refresh can narrow it below the grant's.
		if (props.kind !== "agent") return new Response("Forbidden", { status: 403 });
		if (!ctx.auth.scope.includes(MCP_SCOPE)) return insufficientScope(ctx.auth, [MCP_SCOPE]);
		// Tokens are `userId:grantId:secret` (workers-oauth-provider). A grant the account revoked
		// is refused here, and the account refuses it again on every call the tools make.
		const [userId, grantId] = ctx.auth.token.split(":");
		if (userId !== env.ACCOUNT_ID) return unauthorized();
		if (!grantId || !(await grantActive(env, grantId))) return unauthorized();
		const actor: AgentActor = {
			kind: "agent",
			clientId: props.clientId,
			clientName: props.clientName,
			grantId,
		};
		return createMcpHandler(() => buildServer(env, actor)).fetch(request);
	},
};

/**
 * A refresh token only for a grant with offline_access. The provider applies
 * refreshTokenTTL at the code exchange only, so a refresh token issued before that rule, for a
 * grant without offline_access, is refused (`invalid_grant`, which also revokes the grant).
 */
export function tokenExchange(
	o: Pick<TokenExchangeCallbackOptions, "grantType" | "scope">,
): TokenExchangeCallbackResult | undefined {
	if (o.scope.includes(OFFLINE)) return undefined;
	if (o.grantType === GrantType.AUTHORIZATION_CODE) return { refreshTokenTTL: 0 };
	if (o.grantType === GrantType.REFRESH_TOKEN)
		throw new OAuthError("invalid_grant", {
			description: "this grant has no offline_access; sign in again",
		});
	return undefined;
}

const providers = new Map<string, OAuthProvider<Env>>();

function providerOptions(env: Env, app: ExportedHandler<Env>): OAuthProviderOptions<Env> {
	const origin = env.PUBLIC_ORIGIN;
	return {
		apiRoute: "/mcp",
		apiHandler: mcpApi,
		defaultHandler: app,
		authorizeEndpoint: "/authorize",
		tokenEndpoint: "/oauth/token",
		clientRegistrationEndpoint: "/oauth/register",
		scopesSupported: [MCP_SCOPE, JMAP_SCOPE, OFFLINE],
		tokenExchangeCallback: tokenExchange,
		// Native mail clients sign in with a private-use redirect URI (RFC 8252).
		allowPrivateUseRedirectUris: true,
		resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin] },
		clientIdMetadataDocumentEnabled: true,
	};
}

/** The OAuth provider for this deployment: `/mcp` is protected, everything else goes to `app`. */
export function oauthProvider(env: Env, app: ExportedHandler<Env>): OAuthProvider<Env> {
	let provider = providers.get(env.PUBLIC_ORIGIN);
	if (!provider) {
		provider = new OAuthProvider<Env>(providerOptions(env, app));
		providers.set(env.PUBLIC_ORIGIN, provider);
	}
	return provider;
}

/**
 * Watchdog step: hands the grants that exist to the account object, which closes
 * sockets and destroys PushDevices of grants the provider revoked on its own.
 */
export async function reconcileGrants(env: Env): Promise<{ sockets: number; devices: number }> {
	const account = accountStub(env);
	await retryTokens(env, account);
	const runtime = household(env) ? await directory(env).runtime(env.ACCOUNT_ID) : null;
	return account.reconcileGrants(await providerGrants(env, runtime?.revokedBefore, true));
}
