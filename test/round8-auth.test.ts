// Round 8 review fixes: passkeys and auth.
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AccessUnavailable, accessIdentity } from "../src/access";
import { Store } from "../src/account/store";
import { namedStub } from "../src/account/stub";
import { AUTHORIZE_JS } from "../src/admin/page";
import { checkpointTables } from "../src/backup/checkpoint";
import { applyJournal, JOURNALED, journalKey } from "../src/backup/journal";
import type { Actor } from "../src/jmap/audit";
import { CAP_SETTINGS } from "../src/jmap/protocol";
import { type Bindings, listGrants } from "../src/mcp/oauth";
import {
	b64url,
	consentDigest,
	deletePasskey,
	MAX_CHALLENGES,
	newChallenge,
	registerPasskey,
	verifyPasskey,
} from "../src/passkeys";
import { sha256Hex } from "../src/util/ids";
import { type Authenticator, accessHeaders, addPasskey, authenticator } from "./helpers";

const ORIGIN = "https://mail.test";
const REDIRECT = "https://agent.example/callback";
const RP = { id: "mail.test", origin: ORIGIN };
type Args = Record<string, unknown>;

let owner: Authenticator;
beforeAll(async () => {
	owner = await addPasskey();
});
afterEach(() => {
	vi.restoreAllMocks();
});

function fetch(path: string, init?: RequestInit): Promise<Response> {
	return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
}

function cookies(res: Response): string {
	return res.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
}

async function register(name = "Round8 Client"): Promise<string> {
	const res = await fetch("/oauth/register", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_name: name,
			redirect_uris: [REDIRECT],
			token_endpoint_auth_method: "none",
		}),
	});
	expect(res.status).toBe(201);
	return ((await res.json()) as { client_id: string }).client_id;
}

interface Consent {
	q: URLSearchParams;
	verifier: string;
	page: Response;
	handle: string;
	challenge: string;
}

/** GET /authorize: the consent page's handle and passkey challenge. */
async function begin(clientId: string, scope: string): Promise<Consent> {
	const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
	const codeChallenge = b64url(
		new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
	);
	const q = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: REDIRECT,
		scope,
		state: "s1",
		code_challenge: codeChallenge,
		code_challenge_method: "S256",
		resource: `${ORIGIN}/mcp`,
	});
	const page = await fetch(`/authorize?${q}`);
	expect(page.status).toBe(200);
	const text = await page.text();
	return {
		q,
		verifier,
		page,
		handle: /name="handle" value="([^"]+)"/.exec(text)?.[1] as string,
		challenge: /data-challenge="([^"]+)"/.exec(text)?.[1] as string,
	};
}

/** POST /authorize with an assertion over `challenge`, then the token exchange. */
async function finish(
	c: Consent,
	clientId: string,
	challenge = c.challenge,
): Promise<{ access: string; refresh: string } | null> {
	const res = await fetch(`/authorize?${c.q}`, {
		method: "POST",
		headers: { cookie: cookies(c.page), "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			handle: c.handle,
			assertion: JSON.stringify(await owner.assert(challenge)),
			decision: "approve",
		}),
	});
	if (res.status !== 302) return null;
	const location = new URL(res.headers.get("location") as string);
	const tok = await fetch("/oauth/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code: location.searchParams.get("code") as string,
			redirect_uri: REDIRECT,
			client_id: clientId,
			code_verifier: c.verifier,
			resource: `${ORIGIN}/mcp`,
		}),
	});
	expect(tok.status).toBe(200);
	const body = (await tok.json()) as { access_token: string; refresh_token: string };
	return { access: body.access_token, refresh: body.refresh_token };
}

async function connect(clientId: string, scope: string) {
	return (await finish(await begin(clientId, scope), clientId)) as {
		access: string;
		refresh: string;
	};
}

const session = (token: string) =>
	fetch("/jmap/session", { headers: { authorization: `Bearer ${token}` } });

async function jmapAs(token: string, methodCalls: unknown[]): Promise<Args> {
	const res = await fetch("/jmap/api", {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify({
			using: [
				"urn:ietf:params:jmap:core",
				"https://alexmiller.net/jmap/apns",
				"urn:ietf:params:jmap:mail",
			],
			methodCalls,
		}),
	});
	expect(res.status).toBe(200);
	const out = ((await res.json()) as { methodResponses: [string, Args, string][] })
		.methodResponses[0];
	return out?.[1] as Args;
}

describe("passkeys stay out of backups", () => {
	it("checkpoints exactly the journaled tables, and passkey writes aren't journaled", async () => {
		const a = await authenticator();
		await runInDurableObject(namedStub(env, "r8-ckpt"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			await registerPasskey(store, RP, await a.register(newChallenge(store, "register")));
			const tables = checkpointTables(state.storage.sql).map((t) => t.name);
			expect(new Set(tables)).toEqual(JOURNALED);
			expect(tables).not.toContain("passkey");
			expect(tables).not.toContain("webauthn_challenge");
			const journaled = state.storage.sql
				.exec<{ n: number }>(
					"SELECT COUNT(*) AS n FROM journal WHERE stmt LIKE '%passkey%' OR stmt LIKE '%webauthn%'",
				)
				.one().n;
			expect(journaled).toBe(0);
		});
	});

	it("replays an older journal without its passkey writes", async () => {
		const stmt =
			"INSERT INTO passkey (id, public_key, alg, sign_count, name, created_at) VALUES (?, ?, ?, ?, ?, ?)";
		const line = JSON.stringify([1, stmt, ["old", "k", -7, 0, "Deleted key", 1], 1]);
		const bytes = new TextEncoder().encode(`${line}\n`);
		await env.BLOBS.put(journalKey("r8-old", 1, 1), bytes, {
			customMetadata: { sha256: await sha256Hex(bytes) },
		});
		const rows = await runInDurableObject(namedStub(env, "r8-replay"), async (_i, state) => {
			await applyJournal(state.storage, env.BLOBS, "r8-old", 0);
			return state.storage.sql.exec("SELECT id FROM passkey").toArray().length;
		});
		expect(rows).toBe(0);
	});
});

describe("passkey assertions", () => {
	it("are bound to their consent request", async () => {
		const clientId = await register();
		const first = await begin(clientId, "jmap");
		const second = await begin(clientId, "jmap");
		// An assertion over the first page's challenge can't approve the second request.
		expect(await finish(second, clientId, first.challenge)).toBeNull();
		// The first request's challenge was consumed by that attempt, so it fails too.
		expect(await finish(first, clientId)).toBeNull();
		const ok = await connect(clientId, "jmap");
		expect((await session(ok.access)).status).toBe(200);

		await runInDurableObject(namedStub(env, "r8-bind"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const a = await authenticator();
			await registerPasskey(store, RP, await a.register(newChallenge(store, "register")));
			const mine = await consentDigest("handle-1");
			const other = await consentDigest("handle-2");
			const assertion = await a.assert(newChallenge(store, "authorize", mine));
			await expect(verifyPasskey(store, RP, assertion, other)).rejects.toThrow(/challenge/);
			expect(() => newChallenge(store, "authorize")).toThrow(/consent/);
		});
	});

	it("re-check the passkey and its counter after the signature check", async () => {
		await runInDurableObject(namedStub(env, "r8-toctou"), async (_i, state) => {
			const store = new Store(state.storage, "alex");
			const a = await authenticator();
			await registerPasskey(store, RP, await a.register(newChallenge(store, "register")));
			const b = await authenticator();
			await registerPasskey(store, RP, await b.register(newChallenge(store, "register")), a.id);
			const consent = await consentDigest("h");
			// Deleted while the signature is being checked (a second passkey keeps the account unlocked).
			const deleted = verifyPasskey(
				store,
				RP,
				await a.assert(newChallenge(store, "authorize", consent)),
				consent,
			);
			deletePasskey(store, a.id);
			await expect(deleted).rejects.toThrow(/unknown passkey/);

			// Another assertion moved the counter on in the meantime.
			const raced = verifyPasskey(
				store,
				RP,
				await b.assert(newChallenge(store, "authorize", consent)),
				consent,
			);
			store.run("UPDATE passkey SET sign_count = 50 WHERE id = ?", b.id);
			await expect(raced).rejects.toThrow(/counter/);
		});
	});

	it("keep at most MAX_CHALLENGES outstanding challenges, found by an expiry index", async () => {
		await runInDurableObject(namedStub(env, "r8-cap"), (_i, state) => {
			const store = new Store(state.storage, "alex");
			const first = newChallenge(store, "register");
			for (let i = 0; i < MAX_CHALLENGES + 20; i++) newChallenge(store, "register");
			const sql = state.storage.sql;
			expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM webauthn_challenge").one().n).toBe(
				MAX_CHALLENGES,
			);
			expect(
				sql.exec("SELECT 1 FROM webauthn_challenge WHERE challenge = ?", first).toArray().length,
			).toBe(0);
			const plan = sql
				.exec<{ detail: string }>(
					"EXPLAIN QUERY PLAN DELETE FROM webauthn_challenge WHERE expires_at < ?",
					Date.now(),
				)
				.toArray()
				.map((r) => r.detail)
				.join(" ");
			expect(plan).toContain("webauthn_challenge_expires");
		});
	});
});

describe("OAuth grants", () => {
	it("refuse a refreshed token narrowed below jmap or mail", async () => {
		const refresh = async (clientId: string, token: string) => {
			const res = await fetch("/oauth/token", {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "refresh_token",
					refresh_token: token,
					client_id: clientId,
					scope: "offline_access",
				}),
			});
			expect(res.status).toBe(200);
			const body = (await res.json()) as { access_token: string; scope: string };
			expect(body.scope).toBe("offline_access");
			return body.access_token;
		};
		const deviceClient = await register();
		const device = await connect(deviceClient, "jmap offline_access");
		expect((await session(device.access)).status).toBe(200);
		expect((await session(await refresh(deviceClient, device.refresh))).status).toBe(401);

		const agentClient = await register();
		const agent = await connect(agentClient, "mail offline_access");
		const narrowed = await refresh(agentClient, agent.refresh);
		const res = await fetch("/mcp", {
			method: "POST",
			headers: {
				authorization: `Bearer ${narrowed}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
		});
		expect(res.status).toBe(403);
		expect(res.headers.get("www-authenticate")).toContain("insufficient_scope");
	});

	it("keep one grant per sign-in, even for the same client id", async () => {
		const clientId = await register();
		const one = await connect(clientId, "jmap");
		const two = await connect(clientId, "jmap");
		expect((await session(one.access)).status).toBe(200);
		expect((await session(two.access)).status).toBe(200);
		const grants = (await (
			await fetch("/grants/", { headers: { authorization: `Bearer ${two.access}` } })
		).json()) as { clientId: string }[];
		expect(grants.filter((g) => g.clientId === clientId)).toHaveLength(2);
	});

	it("are listed across every page", async () => {
		const grant = (id: string) => ({
			id,
			clientId: "c",
			userId: "alex",
			scope: ["jmap"],
			metadata: { kind: "device", clientName: id },
			createdAt: 0,
		});
		const pages: Record<string, { items: ReturnType<typeof grant>[]; cursor?: string }> = {
			"": { items: [grant("g1")], cursor: "p2" },
			p2: { items: [grant("g2")], cursor: "p3" },
			p3: { items: [grant("g3")] },
		};
		const fake = {
			ACCOUNT_ID: "alex",
			OAUTH_PROVIDER: {
				listUserGrants: async (_u: string, o?: { cursor?: string }) => pages[o?.cursor ?? ""],
			},
		} as unknown as Bindings;
		expect((await listGrants(fake)).map((g) => g.grantId)).toEqual(["g1", "g2", "g3"]);
	});

	it("signing a device out destroys the PushDevices it registered", async () => {
		const device = await connect(await register(), "jmap");
		const created = await jmapAs(device.access, [
			[
				"PushDevice/set",
				{
					accountId: "alex",
					create: { p: { deviceToken: "ab".repeat(32), bundleId: "net.alexmiller.courier" } },
				},
				"p",
			],
		]);
		const pd = (created.created as Record<string, { id: string; grantId: string }>).p;
		expect(pd?.grantId).toMatch(/.+/);
		// grantId is server-set.
		const refused = await jmapAs(device.access, [
			[
				"PushDevice/set",
				{ accountId: "alex", update: { [pd?.id as string]: { grantId: "x" } } },
				"u",
			],
		]);
		expect(Object.keys(refused.notUpdated as Args)).toEqual([pd?.id]);

		const admin = await accessHeaders();
		const del = await fetch(`/admin/api/grants/${pd?.grantId}`, {
			method: "DELETE",
			headers: admin,
		});
		expect(del.status).toBe(204);
		const left = await runInDurableObject(namedStub(env, "alex"), (_i, state) =>
			state.storage.sql
				.exec("SELECT id FROM x_object WHERE type = 'PushDevice' AND id = ?", pd?.id as string)
				.toArray(),
		);
		expect(left).toHaveLength(0);
	});
});

describe("Cloudflare Access JWT", () => {
	const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));
	const now = () => Math.floor(Date.now() / 1000);
	const claims = (extra: Args = {}) => ({
		aud: ["test-aud"],
		iss: "https://test.cloudflareaccess.com",
		exp: now() + 300,
		email: "owner@example.com",
		...extra,
	});

	it("answers 403, not 500, for malformed tokens", async () => {
		const header = enc({ alg: "RS256", kid: "k1" });
		await accessHeaders(); // primes the test keys
		for (const jwt of [
			"a.b.c",
			`${enc(null)}.${enc(claims())}.AAAA`,
			`${enc("x")}.${enc(claims())}.AAAA`,
			`${header}.${enc(null)}.AAAA`,
			`${header}.${enc(claims())}.!!!`,
			`${header}.${enc(claims())}.`,
			`${header}.${enc(claims({ email: 5 }))}.AAAA`,
			`${header}.${enc(claims({ aud: null }))}.AAAA`,
			`${enc({ alg: "RS256", kid: 7 })}.${enc(claims())}.AAAA`,
			`%%%.${enc(claims())}.AAAA`,
		]) {
			const res = await fetch("/admin/api/state", { headers: { "cf-access-jwt-assertion": jwt } });
			expect(res.status, jwt).toBe(403);
		}
	});

	it("refuses a key WebCrypto can't import, and reports unreachable certs as unavailable", async () => {
		const team = "r8.cloudflareaccess.com";
		const cfg = { ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: "test-aud" };
		const jwt = `${enc({ alg: "RS256", kid: "bad" })}.${enc(claims({ iss: `https://${team}` }))}.AAAA`;
		const req = () =>
			new Request(`${ORIGIN}/admin/`, { headers: { "cf-access-jwt-assertion": jwt } });
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("down", { status: 502 }));
		await expect(accessIdentity(req(), cfg)).rejects.toBeInstanceOf(AccessUnavailable);
		vi.restoreAllMocks();
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({ keys: [{ kty: "RSA", kid: "bad", n: "!!", e: "AQAB" }] }),
		);
		expect(await accessIdentity(req(), cfg)).toBeNull();
	});
});

describe("admin and consent pages", () => {
	it("guard the approve button and use a 16px input", async () => {
		expect(AUTHORIZE_JS).toContain("if (approve)");
		// 16px on a phone, where a smaller input makes iOS zoom the page.
		const headers = await accessHeaders();
		const page = await (await fetch("/admin/", { headers })).text();
		expect(page).toContain('href="/admin/shell.css"');
		const css = await (await fetch("/admin/shell.css", { headers })).text();
		expect(css).toMatch(/input[^{}]*,select,textarea\{[^}]*font-size:16px/);
	});
});

describe("server settings", () => {
	it("refuse any agent update of a server key, even an empty one", async () => {
		const stub = namedStub(env, "r8-settings");
		const using = ["urn:ietf:params:jmap:core", CAP_SETTINGS];
		const call = async (methodCalls: unknown[], actor: Actor) =>
			(
				JSON.parse((await stub.jmap({ using, methodCalls }, actor)).body) as {
					methodResponses: [string, Args, string][];
				}
			).methodResponses[0]?.[1] as Args;
		const made = await call(
			[
				[
					"Setting/set",
					{
						accountId: "alex",
						create: { s: { key: "server.apnsBundleIds", value: ["net.alexmiller.courier"] } },
					},
					"s",
				],
			],
			{ kind: "owner" },
		);
		const id = (made.created as Record<string, { id: string }>).s?.id as string;
		const agent: Actor = {
			kind: "agent",
			clientId: "a1",
			clientName: "A",
			tool: "jmap",
			grantId: "g-a1",
		};
		const res = await call(
			[["Setting/set", { accountId: "alex", update: { [id]: {} } }, "u"]],
			agent,
		);
		expect((res.notUpdated as Record<string, { type: string }>)[id]?.type).toBe("forbidden");
	});
});

describe("account token WebSockets", () => {
	it("close when JMAP_TOKEN no longer matches the token they were opened with", async () => {
		const res = await fetch("/jmap/ws", {
			headers: { authorization: "Bearer test-token", upgrade: "websocket" },
		});
		expect(res.status).toBe(101);
		const ws = res.webSocket as WebSocket;
		ws.accept();
		const messages: string[] = [];
		let closed: number | null = null;
		ws.addEventListener("message", (e) => {
			messages.push(String(e.data));
		});
		ws.addEventListener("close", (e) => {
			closed = e.code;
		});
		const ask = async () => {
			ws.send(
				JSON.stringify({
					"@type": "Request",
					id: "r",
					using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
					methodCalls: [["Mailbox/get", { accountId: "alex", ids: [] }, "m"]],
				}),
			);
			for (let i = 0; i < 50 && !messages.length && closed === null; i++)
				await new Promise((r) => setTimeout(r, 10));
		};
		await ask();
		expect(messages[0]).toContain('"@type":"Response"');
		// A rotated token: the object now holds another token's hash.
		await runInDurableObject(namedStub(env, "alex"), (instance) => {
			(instance as unknown as { ownerHash: string }).ownerHash = "rotated";
		});
		messages.length = 0;
		await ask();
		expect(messages).toHaveLength(0);
		expect(closed).toBe(1008);
	});
});
