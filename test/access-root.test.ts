// SPDX-License-Identifier: AGPL-3.0-only
// Tests for Worker-side Cloudflare Access root defense-in-depth gate (`requireRootAccess`).

import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { primeAccessKeys, requireRootAccess } from "../src/access";
import worker from "../src/index";

const TEAM = "test-root.cloudflareaccess.com";
const ROOT_AUD = "root-aud-123";
const MCP_AUD = "mcp-aud-456";
const ADMIN_AUD = "admin-aud-789";

function b64url(bytes: Uint8Array): string {
	let bin = "";
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function makeKeyAndSign(claims: Record<string, unknown>, kid = "k-root-1"): Promise<string> {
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
	const header = b64url(enc.encode(JSON.stringify({ alg: "RS256", kid })));
	const payload = b64url(enc.encode(JSON.stringify(claims)));
	const sig = new Uint8Array(
		await crypto.subtle.sign(
			"RSASSA-PKCS1-v1_5",
			pair.privateKey,
			enc.encode(`${header}.${payload}`),
		),
	);
	return `${header}.${payload}.${b64url(sig)}`;
}

describe("Cloudflare Access root defense-in-depth gate", () => {
	it("passes through when ACCESS_ROOT_AUD and ACCESS_MCP_AUD are empty", async () => {
		const req = new Request("https://mail.household.test/.well-known/jmap");
		const res = await requireRootAccess(req, {
			ACCESS_TEAM_DOMAIN: TEAM,
			ACCESS_ROOT_AUD: "",
			ACCESS_MCP_AUD: "",
		});
		expect(res).toBeNull();
	});

	it("blocks unauthenticated JMAP/DAV requests and accepts valid service-token JWTs when configured", async () => {
		const envCfg = {
			ACCESS_TEAM_DOMAIN: TEAM,
			ACCESS_ROOT_AUD: ROOT_AUD,
			ACCESS_MCP_AUD: MCP_AUD,
		};
		const denied = await requireRootAccess(
			new Request("https://mail.household.test/.well-known/jmap"),
			envCfg,
		);
		expect(denied?.status).toBe(403);

		const now = Math.floor(Date.now() / 1000);
		const jwt = await makeKeyAndSign({
			aud: [ROOT_AUD],
			iss: `https://${TEAM}`,
			common_name: "courier-mac-service-token.access",
			exp: now + 300,
			nbf: now - 10,
		});
		const allowed = await requireRootAccess(
			new Request("https://mail.example.org/jmap/api", {
				headers: { "Cf-Access-Jwt-Assertion": jwt },
			}),
			envCfg,
		);
		expect(allowed).toBeNull();

		// Wrong AUD (admin AUD) must be rejected on root API paths.
		const wrongAudJwt = await makeKeyAndSign({
			aud: [ADMIN_AUD],
			iss: `https://${TEAM}`,
			email: "alex@household.test",
			exp: now + 300,
		});
		const wrongAud = await requireRootAccess(
			new Request("https://mail.example.org/jmap/api", {
				headers: { "Cf-Access-Jwt-Assertion": wrongAudJwt },
			}),
			envCfg,
		);
		expect(wrongAud?.status).toBe(403);

		// /admin/* is left to requireSettingsLogin (separate ACCESS_AUD), never blocked by root guard.
		const adminPassthrough = await requireRootAccess(
			new Request("https://mail.household.test/admin/"),
			envCfg,
		);
		expect(adminPassthrough).toBeNull();

		// /mcp accepts ACCESS_MCP_AUD.
		const mcpJwt = await makeKeyAndSign({
			aud: [MCP_AUD],
			iss: `https://${TEAM}`,
			email: "alex@household.test",
			exp: now + 300,
		});
		const mcpAllowed = await requireRootAccess(
			new Request("https://mail.household.test/mcp", {
				headers: { "Cf-Access-Jwt-Assertion": mcpJwt },
			}),
			envCfg,
		);
		expect(mcpAllowed).toBeNull();
	});
});

// The normal workerd test profile turns root Access off. Exercise both layers together
// with a local assertion so a working protocol test alone cannot imply Access compatibility.
describe("JMAP and DAV client sign-in at the Worker", () => {
	it("requires Access in addition to ordinary client credentials on the protected host", async () => {
		const now = Math.floor(Date.now() / 1000);
		const assertion = await makeKeyAndSign({
			aud: [ROOT_AUD],
			iss: `https://${TEAM}`,
			common_name: "test-device.access",
			exp: now + 300,
		});
		const protectedEnv = Object.assign({}, env, {
			ACCESS_TEAM_DOMAIN: TEAM,
			ACCESS_ROOT_AUD: ROOT_AUD,
		});
		const bearer = `Bearer ${env.JMAP_TOKEN}`;
		const basic = `Basic ${btoa(`${env.ACCOUNT_ID}:${env.JMAP_TOKEN}`)}`;
		for (const [path, method, auth, status] of [
			["/.well-known/jmap", "GET", bearer, 200],
			["/.well-known/caldav", "GET", basic, 308],
			["/.well-known/carddav", "GET", basic, 308],
			["/dav/", "PROPFIND", basic, 207],
			["/dav/", "PROPFIND", bearer, 207],
		] as const) {
			const request = async (bindings: Env, access: boolean, credentials = true) => {
				const ctx = createExecutionContext();
				const req = new Request<unknown, IncomingRequestCfProperties<unknown>>(
					`https://mail.test${path}`,
					{
						method,
						headers: {
							...(credentials ? { authorization: auth } : {}),
							...(access ? { "Cf-Access-Jwt-Assertion": assertion } : {}),
							...(method === "PROPFIND" ? { depth: "0" } : {}),
						},
						redirect: "manual",
					},
				);
				const response = await worker.fetch(req, bindings, ctx);
				await waitOnExecutionContext(ctx);
				return response.status;
			};
			expect(await request(env, false), path).toBe(status);
			expect(await request(protectedEnv, false), path).toBe(403);
			// DAV discovery only redirects. Its target and the JMAP Session require app auth.
			expect(await request(protectedEnv, true, false), path).toBe(status === 308 ? 308 : 401);
			expect(await request(protectedEnv, true), path).toBe(status);
		}
	});
});
