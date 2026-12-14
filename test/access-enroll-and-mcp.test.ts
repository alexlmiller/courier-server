// SPDX-License-Identifier: AGPL-3.0-only
// Tests for /enroll P-256 ECDH sealing, per-device Cloudflare Access Service Token provisioning
// & revocation, and Cloudflare Access Managed OAuth on /mcp.

import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accessHumanIdentity, primeAccessKeys } from "../src/access";
import {
	b64urlEncode,
	mintAndAttachDeviceToken,
	revokeDeviceServiceToken,
	sealEnrollPayload,
	unsealEnrollPayload,
} from "../src/access-provision";
import { namedStub } from "../src/account/stub";
import { authorizeRoutes, type Bindings, handleAccessMcp } from "../src/mcp/oauth";

const TEAM = "test-enroll.cloudflareaccess.com";
const ROOT_AUD = "enroll-root-aud";
const MCP_AUD = "enroll-mcp-aud";

async function signJwt(claims: Record<string, unknown>, kid = "k-enroll-1"): Promise<string> {
	const pair = (await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const pub = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey & {
		kid?: string;
	};
	pub.kid = kid;
	primeAccessKeys(TEAM, [pub]);

	const enc = new TextEncoder();
	const header = b64urlEncode(enc.encode(JSON.stringify({ alg: "RS256", kid })));
	const payload = b64urlEncode(enc.encode(JSON.stringify(claims)));
	const sig = new Uint8Array(
		await crypto.subtle.sign(
			"RSASSA-PKCS1-v1_5",
			pair.privateKey,
			enc.encode(`${header}.${payload}`),
		),
	);
	return `${header}.${payload}.${b64urlEncode(sig)}`;
}

describe("P-256 ECDH enrollment sealing", () => {
	it("seals and unseals credentials bound to state, and rejects tampered state", async () => {
		const devicePair = (await crypto.subtle.generateKey(
			{ name: "ECDH", namedCurve: "P-256" },
			true,
			["deriveBits"],
		)) as CryptoKeyPair;
		const pubRaw = new Uint8Array(
			(await crypto.subtle.exportKey("raw", devicePair.publicKey)) as ArrayBuffer,
		);
		const pubB64 = b64urlEncode(pubRaw);
		const state = "state-1234567890abcdef";
		const payload = {
			code: "auth-code-xyz",
			oauthClientId: "oauth-cid-1",
			tokenEndpoint: "https://mail.household.test/oauth/token",
			accessClientId: "svc-123.access",
			accessClientSecret: "super-secret-abc",
		};

		const sealed = await sealEnrollPayload(pubB64, payload, state);
		const opened = await unsealEnrollPayload(sealed, devicePair.privateKey, state);
		expect(opened).toEqual(payload);

		await expect(
			unsealEnrollPayload(sealed, devicePair.privateKey, "wrong-state-99999999"),
		).rejects.toThrow();
	});
});

describe("Cloudflare Access service-token provisioning, rotation, and cleanup", () => {
	it("mints a token, attaches it to the reusable policy, records/rotates in AccountDO, and revokes cleanly", async () => {
		let policyInclude: { service_token?: { token_id?: string } }[] = [
			{ service_token: { token_id: "existing-export-tok" } },
		];
		const deletedIds: string[] = [];
		const mockFetch: typeof fetch = async (input, init) => {
			expect(new Request(input, init).redirect).toBe("manual");
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.endsWith("/access/service_tokens") && method === "POST") {
				return new Response(
					JSON.stringify({
						success: true,
						result: {
							id: "tok-new-1",
							client_id: "new-cid.access",
							client_secret: "new-secret",
						},
					}),
				);
			}
			if (url.endsWith("/access/policies/pol-1") && method === "GET") {
				return new Response(
					JSON.stringify({
						success: true,
						result: {
							id: "pol-1",
							name: "cf-mail-server courier devices",
							decision: "non_identity",
							include: policyInclude,
							exclude: [],
							require: [],
						},
					}),
				);
			}
			if (url.endsWith("/access/policies/pol-1") && method === "PUT") {
				const body = JSON.parse(String(init?.body ?? "{}")) as {
					include: typeof policyInclude;
				};
				policyInclude = body.include;
				return new Response(JSON.stringify({ success: true, result: body }));
			}
			if (url.includes("/access/service_tokens/") && method === "DELETE") {
				deletedIds.push(url.split("/").pop() ?? "");
				return new Response(JSON.stringify({ success: true, result: {} }));
			}
			return new Response("not found", { status: 404 });
		};

		const provEnv = {
			CF_ACCOUNT_ID: "acct-1",
			CF_ACCESS_DEVICE_POLICY_ID: "pol-1",
			CF_ACCESS_PROVISION_TOKEN: "api-tok",
		};
		const minted = await mintAndAttachDeviceToken(provEnv, "Alex's iPhone", mockFetch);
		expect(minted).toEqual({
			tokenId: "tok-new-1",
			clientId: "new-cid.access",
			clientSecret: "new-secret",
		});
		expect(policyInclude.map((r) => r.service_token?.token_id)).toContain("tok-new-1");

		// Record in AccountDO, rotate, then take on revoke.
		const stub = namedStub(env, "enroll-do-1");
		const prev1 = await stub.recordDeviceAccessToken(
			"oauth-client-1",
			"tok-new-1",
			"new-cid.access",
			"Alex's iPhone",
		);
		expect(prev1).toBeNull();
		const prev2 = await stub.recordDeviceAccessToken(
			"oauth-client-1",
			"tok-new-2",
			"new-cid-2.access",
			"Alex's iPhone",
		);
		expect(prev2).toEqual({ tokenId: "tok-new-1", accessClientId: "new-cid.access" });
		const taken = await stub.takeDeviceAccessToken("oauth-client-1");
		expect(taken).toEqual({ tokenId: "tok-new-2", accessClientId: "new-cid-2.access" });
		expect(await stub.takeDeviceAccessToken("oauth-client-1")).toBeNull();

		expect(await stub.retiredTokens()).toEqual([prev2, taken]);
		await revokeDeviceServiceToken(provEnv, "tok-new-1", mockFetch);
		await stub.confirmTokenDeletion("tok-new-1");
		expect(await stub.retiredTokens()).toEqual([taken]);
		expect(policyInclude.map((r) => r.service_token?.token_id)).not.toContain("tok-new-1");
		expect(deletedIds).toContain("tok-new-1");
	});
});

it("retries an uncertain delete and accepts a provider-confirmed missing token", async () => {
	const config = {
		CF_ACCOUNT_ID: "acct",
		CF_ACCESS_DEVICE_POLICY_ID: "devices",
		CF_ACCESS_PROVISION_TOKEN: "test",
	};
	const mock =
		(reply: Response): typeof fetch =>
		async (_, init) =>
			init?.method === "GET" ? Response.json({ success: true, result: { include: [] } }) : reply;
	await expect(
		revokeDeviceServiceToken(config, "token", mock(new Response(null, { status: 404 }))),
	).rejects.toThrow();
	await expect(
		revokeDeviceServiceToken(
			config,
			"token",
			mock(Response.json({ success: false }, { status: 404 })),
		),
	).resolves.toBeUndefined();
	await expect(
		revokeDeviceServiceToken(config, "../bad-token", mock(new Response())),
	).rejects.toThrow("Invalid service token ID");
});

describe("Human Access JWT enforcement for /enroll and Managed OAuth for /mcp", () => {
	it("distinguishes human Access sessions from Service Tokens", async () => {
		const now = Math.floor(Date.now() / 1000);
		const cfg = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_ROOT_AUD: ROOT_AUD };
		const humanJwt = await signJwt({
			aud: [ROOT_AUD],
			iss: `https://${TEAM}`,
			email: "alex@household.test",
			exp: now + 300,
		});
		const human = await accessHumanIdentity(
			new Request("https://mail.household.test/enroll", {
				headers: { "Cf-Access-Jwt-Assertion": humanJwt },
			}),
			cfg,
		);
		expect(human).toEqual({ who: "alex@household.test", isHuman: true });

		// A Service Token JWT must NOT satisfy accessHumanIdentity.
		const svcJwt = await signJwt({
			aud: [ROOT_AUD],
			iss: `https://${TEAM}`,
			common_name: "courier-mac.access",
			exp: now + 300,
		});
		const svc = await accessHumanIdentity(
			new Request("https://mail.household.test/enroll", {
				headers: { "Cf-Access-Jwt-Assertion": svcJwt },
			}),
			cfg,
		);
		expect(svc).toBeNull();
	});

	it("renders GET /enroll consent page with valid P-256 key and rejects malformed params", async () => {
		const bad = await SELF.fetch("https://mail.test/enroll?state=short");
		expect(bad.status).toBe(400);
		const error = await bad.text();
		expect(error).toContain('href="/webmail/consent.css"');
		expect(error).toContain("Invalid enrollment request");
		expect(error).not.toContain('id="consent"');

		const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
			"deriveBits",
		])) as CryptoKeyPair;
		const pubB64 = b64urlEncode(
			new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer),
		);
		const ok = await SELF.fetch(
			`https://mail.test/enroll?device=MacBook%3Ctest%3E&state=state-1234567890abcdef&code_challenge=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&pub=${pubB64}`,
		);
		expect(ok.status).toBe(200);
		expect(ok.headers.get("set-cookie")).toContain("courier_enroll=");
		const html = await ok.text();
		expect(html).toContain('action="/enroll"');
		expect(html).toContain("MacBook&#60;test&#62;");
		expect(html).not.toContain("<test>");
		expect(html).toContain('href="/webmail/consent.css"');
		expect(html).toContain('src="/webmail/theme.js"');
		expect(html).toContain("Cloudflare Access token");
		expect(html).toContain('name="deny"');
	});

	it("keeps the approved enrollment callback through consent", async () => {
		const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
			"deriveBits",
		])) as CryptoKeyPair;
		const url = new URL("https://mail.test/enroll");
		url.searchParams.set("state", "state-1234567890abcdef");
		url.searchParams.set("code_challenge", "a".repeat(43));
		url.searchParams.set(
			"pub",
			b64urlEncode(
				new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer),
			),
		);
		const approved = "org.example.courier:/oauth/callback";
		const bindings = { ...env, COURIER_CALLBACK_SCHEMES: "org.example.courier" } as Bindings;
		for (const uri of [
			"org.other.courier:/oauth/callback",
			approved + "?extra",
			"https://example.org/",
		]) {
			url.searchParams.set("redirect_uri", uri);
			expect((await authorizeRoutes.request(url.href, {}, bindings)).status).toBe(400);
		}
		url.searchParams.set("redirect_uri", approved);
		const challenge = await authorizeRoutes.request(url.href, {}, bindings);
		expect(challenge.status).toBe(200);
		const cookie = challenge.headers.get("set-cookie")?.split(";")[0] ?? "";
		const deny = await authorizeRoutes.request(
			"https://mail.test/enroll",
			{
				method: "POST",
				headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					handle: cookie.split("=")[1] ?? "",
					deny: "1",
					redirect_uri: "org.other:/oauth/callback",
				}),
			},
			bindings,
		);
		expect(deny.status).toBe(302);
		expect(deny.headers.get("location")).toBe(
			approved + "?state=state-1234567890abcdef&error=access_denied",
		);
	});

	it("authenticates /mcp via Cloudflare Access Managed OAuth JWT when ACCESS_MCP_AUD is set", async () => {
		const mcpEnv = {
			...env,
			ACCESS_TEAM_DOMAIN: TEAM,
			ACCESS_MCP_AUD: MCP_AUD,
		} as unknown as Env;

		// Missing JWT -> 401
		const unauth = await handleAccessMcp(
			new Request("https://mail.test/mcp", { method: "POST" }),
			mcpEnv,
		);
		expect(unauth.status).toBe(401);

		// Valid ACCESS_MCP_AUD JWT -> reaches MCP handler cleanly
		const now = Math.floor(Date.now() / 1000);
		const jwt = await signJwt({
			aud: [MCP_AUD],
			iss: `https://${TEAM}`,
			email: "alex@household.test",
			exp: now + 300,
		});
		const initRes = await handleAccessMcp(
			new Request("https://mail.test/mcp", {
				method: "POST",
				headers: {
					"Cf-Access-Jwt-Assertion": jwt,
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: {
						protocolVersion: "2025-03-26",
						capabilities: {},
						clientInfo: { name: "claude-web", version: "1.0" },
					},
				}),
			}),
			mcpEnv,
		);
		expect(initRes.status).toBe(200);
		const body = await initRes.text();
		expect(body).toContain("courier-server");
	});
});
