// SPDX-License-Identifier: AGPL-3.0-only
// Agents on /mcp (docs/run.md): agent keys (Cloudflare Access Service Tokens) created on the admin
// page with a passkey, refused once revoked, and the admin page's agent list and sign-out.
import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { primeAccessKeys } from "../src/access";
import {
	b64urlEncode,
	mintAgentToken,
	revokeAgentToken,
	revokeMcpSessions,
} from "../src/access-provision";
import { namedStub } from "../src/account/stub";
import { adminRoutes } from "../src/admin/routes";
import { handleAccessMcp } from "../src/mcp/oauth";
import { accessHeaders, addPasskey } from "./helpers";

const TEAM = "test-agents.cloudflareaccess.com";
const MCP_AUD = "agents-mcp-aud";
let signer: CryptoKey | null = null;

async function mcpJwt(claims: Record<string, unknown>): Promise<string> {
	if (!signer) {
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
		const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
		primeAccessKeys(TEAM, [{ ...jwk, kid: "a1" }], 3_600_000);
		signer = pair.privateKey;
	}
	const enc = (o: unknown) => b64urlEncode(new TextEncoder().encode(JSON.stringify(o)));
	const now = Math.floor(Date.now() / 1000);
	const body = `${enc({ alg: "RS256", kid: "a1" })}.${enc({
		aud: [MCP_AUD],
		iss: `https://${TEAM}`,
		exp: now + 300,
		...claims,
	})}`;
	const sig = new Uint8Array(
		await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signer, new TextEncoder().encode(body)),
	);
	return `${body}.${b64urlEncode(sig)}`;
}

/** Calls an MCP tool through handleAccessMcp; returns the tool result's text and error flag. */
async function callTool(
	jwt: string,
	e: Env,
	name: string,
	args: Record<string, unknown> = {},
): Promise<{ text: string; isError: boolean }> {
	const res = await handleAccessMcp(
		new Request("https://mail.test/mcp", {
			method: "POST",
			headers: {
				"cf-access-jwt-assertion": jwt,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": "2025-06-18",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: { name, arguments: args },
			}),
		}),
		e,
	);
	const body = await res.text();
	expect(res.status, body).toBe(200);
	const json = body.startsWith("{") ? body : (/^data: (.*)$/m.exec(body)?.[1] as string);
	const r = (JSON.parse(json) as { result: { isError?: boolean; content: { text: string }[] } })
		.result;
	return { text: r.content[0]?.text ?? "", isError: !!r.isError };
}

const initialize = (jwt: string) =>
	new Request("https://mail.test/mcp", {
		method: "POST",
		headers: {
			"cf-access-jwt-assertion": jwt,
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: "test", version: "1" },
			},
		}),
	});

/** A fake Cloudflare API: service tokens, one reusable policy, and the app's revoke_tokens. */
function cloudflare() {
	const state = {
		include: [{ service_token: { token_id: "seed" } }] as {
			service_token?: { token_id?: string };
		}[],
		deleted: [] as string[],
		revokedApps: [] as string[],
		n: 0,
	};
	const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }));
	const fetchFn: typeof fetch = async (input, init) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		if (url.endsWith("/access/service_tokens") && method === "POST") {
			state.n++;
			return ok({ id: `tok-${state.n}`, client_id: `cid-${state.n}.access`, client_secret: "sec" });
		}
		if (url.endsWith("/access/policies/agent-pol") && method === "GET")
			return ok({
				id: "agent-pol",
				name: "agents",
				decision: "non_identity",
				include: state.include,
			});
		if (url.endsWith("/access/policies/agent-pol") && method === "PUT") {
			state.include = (JSON.parse(String(init?.body)) as { include: typeof state.include }).include;
			return ok({});
		}
		if (url.includes("/access/service_tokens/") && method === "DELETE") {
			state.deleted.push(url.split("/").pop() ?? "");
			return ok({});
		}
		const app = /\/access\/apps\/([^/]+)\/revoke_tokens$/.exec(url);
		if (app && method === "POST") {
			state.revokedApps.push(app[1] as string);
			return ok(null);
		}
		return new Response("not found", { status: 404 });
	};
	return { state, fetchFn };
}

const PROV = {
	CF_ACCOUNT_ID: "acct",
	CF_ACCESS_PROVISION_TOKEN: "api",
	CF_ACCESS_AGENT_POLICY_ID: "agent-pol",
	CF_ACCESS_MCP_APP_ID: "mcp-app",
};

afterEach(() => vi.restoreAllMocks());

describe("agent key provisioning", () => {
	it("mints into the agent policy, revokes out of it, and signs out sign-in agents", async () => {
		const cf = cloudflare();
		const minted = await mintAgentToken(PROV, "Codex on laptop", cf.fetchFn);
		expect(minted.clientId).toBe("cid-1.access");
		expect(cf.state.include.map((r) => r.service_token?.token_id)).toEqual(["seed", "tok-1"]);
		await revokeAgentToken(PROV, "tok-1", cf.fetchFn);
		expect(cf.state.include.map((r) => r.service_token?.token_id)).toEqual(["seed"]);
		expect(cf.state.deleted).toEqual(["tok-1"]);
		await revokeMcpSessions(PROV, cf.fetchFn);
		expect(cf.state.revokedApps).toEqual(["mcp-app"]);
		await expect(
			revokeMcpSessions({ ...PROV, CF_ACCESS_MCP_APP_ID: "" }, cf.fetchFn),
		).rejects.toThrow(/CF_ACCESS_MCP_APP_ID/);
	});
});

describe("/mcp behind Cloudflare Access", () => {
	const mcpEnv = (object: string) =>
		({
			...env,
			ACCESS_TEAM_DOMAIN: TEAM,
			ACCESS_MCP_AUD: MCP_AUD,
			ACCOUNT_OBJECT: object,
		}) as unknown as Env;

	it("lets a live agent key in, refuses unknown and revoked keys, and records last use", async () => {
		const e = mcpEnv("agents-mcp-1");
		const stub = namedStub(env, "agents-mcp-1");
		const unknown = await handleAccessMcp(
			initialize(await mcpJwt({ email: "", common_name: "nobody.access" })),
			e,
		);
		expect(unknown.status).toBe(403);

		const id = await stub.agentKeyCreate("Codex", "tok-9", "cid-9.access");
		const keyJwt = await mcpJwt({ email: "", common_name: "cid-9.access" });
		expect((await handleAccessMcp(initialize(keyJwt), e)).status).toBe(200);
		const human = await handleAccessMcp(
			initialize(await mcpJwt({ email: "owner@example.com" })),
			e,
		);
		expect(human.status).toBe(200);

		// Tools run as the agent: no OAuth grant on this path, and no "grant revoked".
		const asKey = await callTool(keyJwt, e, "list_mailboxes");
		expect(asKey.isError, asKey.text).toBe(false);
		expect(asKey.text).toContain("Inbox");
		const humanJwt = await mcpJwt({ email: "owner@example.com" });
		expect((await callTool(humanJwt, e, "list_mailboxes")).isError).toBe(false);

		// The same jmap call sees the dedicated key's scopes only on the key connection.
		await stub.jmap(
			{
				using: ["urn:ietf:params:jmap:core", "https://alexmiller.net/jmap/settings"],
				methodCalls: [
					[
						"Setting/set",
						{
							accountId: "alex",
							create: { g: { key: "server.triageAgents", value: { [id]: ["train"] } } },
						},
						"s",
					],
				],
			},
			{ kind: "owner" },
		);
		const request = { methodCalls: [["Triage/classifications", { accountId: "alex" }, "c"]] };
		expect((await callTool(keyJwt, e, "jmap", request)).text).toMatch(
			/"agentScopes":\s*\[\s*"train"\s*\]/,
		);
		expect((await callTool(humanJwt, e, "jmap", request)).text).toMatch(/"agentScopes":\s*\[\]/);

		const listed = await stub.agents();
		expect(listed.keys).toEqual([
			expect.objectContaining({ id, name: "Codex", lastUsedAt: expect.any(String) }),
		]);
		expect(listed.signIns.map((s) => s.who)).toEqual(["owner@example.com"]);

		expect(await stub.agentKeyRevoke(id)).toBe("tok-9");
		// A call already past /mcp is refused by the account too.
		const late = await stub.jmap(
			{ using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls: [] },
			{
				kind: "agent",
				clientId: `key:${id}`,
				clientName: "Codex",
				grantId: `key:${id}`,
				tool: "jmap",
			},
		);
		expect(late.status).toBe(401);
		expect(await stub.agentKeyRevoke(id)).toBeNull();
		expect((await handleAccessMcp(initialize(keyJwt), e)).status).toBe(403);
		expect((await stub.agents()).keys).toEqual([]);
	});
});

describe("admin page agents", () => {
	const admin = async () => ({
		...(await accessHeaders()),
		origin: "https://mail.test",
		"content-type": "application/json",
	});
	const fetchAdmin = (path: string, init?: RequestInit) =>
		exports.default.fetch(new Request(`https://mail.test${path}`, init));

	it("describes the endpoint and refuses keys while they are not configured", async () => {
		const headers = await admin();
		const res = await fetchAdmin("/admin/api/agents", { headers });
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		const body = (await res.json()) as Record<string, unknown>;
		expect(body).toMatchObject({
			url: "https://mail.test/mcp",
			signIn: "passkey",
			keysEnabled: false,
			keys: [],
		});
		const made = await fetchAdmin("/admin/api/agents", {
			method: "POST",
			headers,
			body: JSON.stringify({ name: "x", assertion: {} }),
		});
		expect(made.status).toBe(501);
		expect((await fetchAdmin("/admin/api/agents/nope", { method: "DELETE", headers })).status).toBe(
			404,
		);
		// No Access JWT, no agents.
		expect((await fetchAdmin("/admin/api/agents")).status).toBe(403);
	});

	it("creates a key only with a passkey check bound to its name, then revokes it", async () => {
		const object = "agents-admin-1";
		const e = {
			...env,
			...PROV,
			ACCESS_TEAM_DOMAIN: TEAM,
			ACCESS_MCP_AUD: MCP_AUD,
			ACCOUNT_OBJECT: object,
		} as unknown as Env;
		const cf = cloudflare();
		vi.spyOn(globalThis, "fetch").mockImplementation(cf.fetchFn);
		const post = (path: string, body: unknown) =>
			adminRoutes.request(
				path,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				},
				e,
			);

		// No passkey yet.
		expect((await post("/admin/api/agents/options", { name: "Codex" })).status).toBe(409);
		const key = await addPasskey(object);

		const opts = (await (await post("/admin/api/agents/options", { name: "Codex" })).json()) as {
			challenge: string;
			ids: string[];
			rpId: string;
		};
		expect(opts.ids).toEqual([key.id]);
		expect(opts.rpId).toBe("mail.test");
		// An assertion for one name doesn't create a key with another.
		const wrong = await post("/admin/api/agents", {
			name: "Something else",
			assertion: await key.assert(opts.challenge),
		});
		expect(wrong.status).toBe(403);
		expect(cf.state.n).toBe(0);
		// A consent challenge (another purpose) doesn't work either.
		const consent = await namedStub(env, object).passkeyChallenge("authorize", "agent-key:Codex");
		expect(
			(
				await post("/admin/api/agents", {
					name: "Codex",
					assertion: await key.assert(consent.challenge),
				})
			).status,
		).toBe(403);

		const fresh = (await (await post("/admin/api/agents/options", { name: "Codex" })).json()) as {
			challenge: string;
		};
		const made = await post("/admin/api/agents", {
			name: "Codex",
			assertion: await key.assert(fresh.challenge),
		});
		expect(made.status).toBe(201);
		const out = (await made.json()) as { id: string; clientId: string; clientSecret: string };
		expect(out).toMatchObject({ clientId: "cid-1.access", clientSecret: "sec" });

		const listed = (await (await adminRoutes.request("/admin/api/agents", {}, e)).json()) as {
			signIn: string;
			keysEnabled: boolean;
			signOutEnabled: boolean;
			keys: { id: string; name: string }[];
		};
		expect(listed).toMatchObject({ signIn: "access", keysEnabled: true, signOutEnabled: true });
		expect(listed.keys.map((k) => k.name)).toEqual(["Codex"]);
		// The secret is never listed.
		expect(JSON.stringify(listed)).not.toContain('sec"');

		const del = await adminRoutes.request(`/admin/api/agents/${out.id}`, { method: "DELETE" }, e);
		expect(del.status).toBe(204);
		expect(cf.state.deleted).toEqual(["tok-1"]);
		const signOut = await adminRoutes.request("/admin/api/agents/sign-out", { method: "POST" }, e);
		expect(signOut.status).toBe(204);
		expect(cf.state.revokedApps).toEqual(["mcp-app"]);
	});
});
