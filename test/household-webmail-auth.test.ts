// SPDX-License-Identifier: AGPL-3.0-only
import { createExecutionContext, env, reset, waitOnExecutionContext } from "cloudflare:test";
import { expect, it } from "vitest";
import worker from "../src/index";
import { b64url } from "../src/passkeys";
import { accessHeaders, authenticator, ORIGIN } from "./helpers";

const redirect = `${ORIGIN}/webmail/`;
async function request(
	path: string,
	init: RequestInit<IncomingRequestCfProperties<unknown>> = {},
	claims: Record<string, unknown> = {},
	origin = ORIGIN,
) {
	const jwt = await accessHeaders({
		aud: [path.startsWith("/admin/") ? "test-aud" : "root"],
		email: "sam@example.org",
		sub: "sam-login",
		...claims,
	});
	const headers = new Headers(init.headers);
	for (const [key, value] of Object.entries(jwt)) headers.set(key, value);
	const ctx = createExecutionContext();
	const response = await worker.fetch(
		new Request<unknown, IncomingRequestCfProperties<unknown>>(`${origin}${path}`, {
			redirect: "manual",
			...init,
			headers,
		}),
		env,
		ctx,
	);
	await waitOnExecutionContext(ctx);
	return response;
}

it("limits webmail to a human household member on the main Access app", async () => {
	await reset();
	expect((await request("/webmail/")).status).toBe(200);
	expect((await request("/webmail/", {}, {}, env.CLIENT_ORIGIN)).status).toBe(404);
	expect((await request("/webmail/", {}, { aud: ["test-aud"] })).status).toBe(403);
	expect((await request("/webmail/", {}, { email: "someone@example.org" })).status).toBe(403);
	expect(
		(await request("/webmail/app.js", {}, { email: "", common_name: "device-id" })).status,
	).toBe(403);
});

it("uses a passkey behind Access without native device enrollment and revokes the web grant", async () => {
	await reset();
	const owner = await authenticator();
	const enroll = (path: string, data: unknown) =>
		request(`/admin/api/passkeys${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: ORIGIN },
			body: JSON.stringify(data),
		});
	const options = await enroll("/options", {});
	expect(options.status).toBe(200);
	const { challenge: registrationChallenge } = await options.json<{ challenge: string }>();
	expect((await enroll("", await owner.register(registrationChallenge))).status).toBe(201);
	const registration = await request("/oauth/register", {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: ORIGIN },
		body: JSON.stringify({
			client_name: "Courier Webmail",
			redirect_uris: [redirect],
			token_endpoint_auth_method: "none",
		}),
	});
	expect(registration.status).toBe(201);
	const { client_id } = await registration.json<{ client_id: string }>();

	// Match webmail/src/auth.ts. No MCP resource or offline_access scope.
	const state = b64url(crypto.getRandomValues(new Uint8Array(32)));
	const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
	const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	const query = new URLSearchParams({
		response_type: "code",
		client_id,
		redirect_uri: redirect,
		scope: "jmap",
		state,
		code_challenge_method: "S256",
		code_challenge: b64url(new Uint8Array(challenge)),
	});
	const path = `/authorize?${query}`;
	for (const scope of ["mail", ""]) {
		const other = new URLSearchParams(query);
		other.set("scope", scope);
		const denied = await request(`/authorize?${other}`);
		expect(denied.status).toBe(302);
		expect(new URL(denied.headers.get("location") ?? "").searchParams.get("error")).toBe(
			"invalid_scope",
		);
	}
	expect((await request("/mcp/")).status).toBe(404);
	const consent = await request(path);
	expect(consent.status).toBe(200);
	const html = await consent.text();
	expect(html).toContain("Courier Webmail");
	expect(html).toContain("This app registered itself, so its name is not verified.");
	expect(html).toContain("read, change, delete and send mail as you");
	expect(html).toContain("Allow with passkey");
	expect(html).toContain('name="deny"');
	expect(html).toContain('id="status" role="status"');
	expect(html).toContain('src="/authorize.js"');
	expect(html).not.toContain("<style");
	for (const name of ["app.css", "theme.css", "consent.css", "theme.js", "icon.svg"]) {
		expect(html).toContain(`"/webmail/${name}"`);
		expect((await request(`/webmail/${name}`)).status).toBe(200);
	}
	expect(consent.headers.get("cache-control")).toBe("no-store");
	const csp = consent.headers.get("content-security-policy");
	expect(csp).toContain("style-src 'self'");
	expect(csp).toContain("script-src 'self'");
	expect(csp).toContain("img-src 'self'");
	expect(csp).toContain("frame-ancestors 'none'");
	expect(csp).not.toContain("unsafe-inline");
	const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
	const passkeyChallenge = /data-challenge="([^"]+)"/.exec(html)?.[1];
	if (!handle || !passkeyChallenge) throw new Error("Missing passkey challenge or consent handle");
	const cookie = consent.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
	const approval = await request(path, {
		method: "POST",
		headers: { cookie, Origin: ORIGIN },
		body: new URLSearchParams({
			handle,
			assertion: JSON.stringify(await owner.assert(passkeyChallenge)),
			decision: "approve",
		}),
	});
	expect(approval.status).toBe(302);
	const callback = new URL(approval.headers.get("location") ?? "");
	expect(callback.origin + callback.pathname).toBe(redirect);
	expect(callback.searchParams.get("state")).toBe(state);
	const code = callback.searchParams.get("code");
	if (!code) throw new Error("Missing webmail authorization code");
	expect((await request(callback.pathname + callback.search)).status).toBe(200);

	const exchange = await request("/oauth/token", {
		method: "POST",
		headers: { Origin: ORIGIN },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			client_id,
			code,
			code_verifier: verifier,
			redirect_uri: redirect,
		}),
	});
	expect(exchange.status).toBe(200);
	const grant = await exchange.json<{ access_token: string; scope: string; expires_in: number }>();
	expect(grant.scope).toBe("jmap");
	expect(grant.expires_in).toBeGreaterThan(0);
	expect(grant).not.toHaveProperty("refresh_token");

	const session = () =>
		request("/jmap/session", { headers: { Authorization: `Bearer ${grant.access_token}` } });
	const current = await session();
	expect(current.status).toBe(200);
	expect(await current.json()).toMatchObject({
		primaryAccounts: { "urn:ietf:params:jmap:mail": "sam" },
	});
	const revoke = await request("/grants/current/revoke", {
		method: "POST",
		headers: { Origin: ORIGIN, Authorization: `Bearer ${grant.access_token}` },
	});
	expect(revoke.ok).toBe(true);
	expect((await session()).status).toBe(401);
});
