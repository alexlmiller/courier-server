// SPDX-License-Identifier: AGPL-3.0-only
import { createExecutionContext, env, reset, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, expect, it, vi } from "vitest";
import { accountStub } from "../src/account/stub";
import { type Action, actionScope, directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";
import worker from "../src/index";
import { CAP_APNS, CAP_CORE } from "../src/jmap/protocol";
import {
	type Bindings,
	cleanupSuspension,
	listGrants,
	liveGrantIds,
	reconcileGrants,
} from "../src/mcp/oauth";
import { officialTopic } from "../src/push/envelope";
import { base64 } from "../src/util/ids";
import { accessHeaders, authenticator, ORIGIN } from "./helpers";
import { listen } from "./household-socket";

async function signIn(login = "sam") {
	const session = await directory(env).human(`${login}@example.org`, `${login}-login`);
	if (!session) throw new Error("Missing account");
	return session;
}

async function plan(input: Action, login?: string) {
	const session = await signIn(login);
	return directory(env).plan(session, input, session.version);
}

async function apply(input: Action, login = "sam") {
	const change = await plan(input, login);
	return directory(env).apply(login, change.id);
}

const grant = { op: "role", account: "lee", role: "admin" } as const;
const suspend = { op: "suspend", account: "lee", suspended: true } as const;
const signOut = { op: "signOut" } as const;

beforeEach(async () => {
	await reset();
	await apply({
		op: "account",
		id: "lee",
		login: "lee@example.org",
		address: "lee@household.test",
	});
	await apply({ op: "account", id: "family", address: "family@household.test" });
	await signIn("lee");
});

it("grants server administration independently of mailbox ownership", async () => {
	const d = directory(env);
	const member = await signIn("lee");
	expect(member.operator).toBe(false);
	const before = await d.overview({ ...member, operator: true });
	expect(before).not.toHaveProperty("accounts");
	expect(before).not.toHaveProperty("audit");
	await expect(plan(grant, "lee")).rejects.toThrow();
	await expect(plan(signOut, "lee")).rejects.toThrow();

	await apply(grant);
	const admin = await signIn("lee");
	expect(admin.operator).toBe(true);
	expect(admin.boxes.map((b) => b.id)).toEqual(["lee"]);
	const after = await d.overview(admin);
	expect(after.accounts?.map(({ id, role }) => [id, role])).toEqual([
		["sam", "owner"],
		["lee", "admin"],
		["family", "shared"],
	]);
	for (const row of after.accounts ?? []) {
		expect(row).not.toHaveProperty("subject");
		expect(row).not.toHaveProperty("admin");
	}
	expect(after.audit?.[0]).toMatchObject({ ...grant, by: "sam" });
	await apply(
		{ op: "account", id: "dan", login: "dan@example.org", address: "dan@household.test" },
		"lee",
	);
	await apply({ ...grant, account: "dan" }, "lee");
	expect((await signIn("dan")).operator).toBe(true);
	const stale = await plan(signOut, "lee");
	await apply({ ...grant, role: "member" }, "dan");
	await expect(async () => d.apply("lee", stale.id)).rejects.toThrow();
	const demoted = await d.overview(admin);
	expect(demoted.operator).toBe(false);
	await expect(async () => d.plan(admin, signOut, demoted.version)).rejects.toThrow();
});

it("protects the owner, rejects self changes, and keeps shared and suspended accounts out", async () => {
	await apply(grant);
	for (const account of ["lee", "sam"]) {
		await expect(plan({ ...grant, account, role: "member" }, "lee")).rejects.toThrow();
		await expect(plan({ ...suspend, account }, "lee")).rejects.toThrow();
	}
	await expect(plan({ ...grant, account: "family" })).rejects.toThrow();
	await apply(suspend);
	expect(await directory(env).human("lee@example.org", "lee-login")).toBeNull();
	await expect(plan(grant)).rejects.toThrow();
	await apply({ ...suspend, suspended: false });
	expect((await signIn("lee")).operator).toBe(false);
});

it("limits MCP roles and pending requests and never restores a revoked admin grant", async () => {
	const d = directory(env);
	const agent = "key:settings",
		service = "assistant.access";
	await d.associate(service, "lee", agent);
	const delegate = { op: "delegate", role: "operator", agent } as const;
	await expect(plan(delegate, "lee")).rejects.toThrow();
	await apply(grant);
	await apply({ ...delegate, role: "member" }, "lee");
	const scoped = await d.service(service, true);
	if (!scoped) throw new Error("Missing scoped agent");
	expect(scoped.operator).toBe(false);
	const browser = await plan(signOut, "lee");
	expect((await d.overview(await signIn("lee"))).pending).toContainEqual(browser);
	const view = await d.overview(scoped);
	expect(view.pending).toEqual([]);
	expect(view).not.toHaveProperty("accounts");
	await expect(async () => d.plan(scoped, signOut, scoped.version)).rejects.toThrow();
	await apply(delegate, "lee");
	const elevated = await d.service(service, true);
	if (!elevated) throw new Error("Missing elevated agent");
	expect(elevated.operator).toBe(true);
	const request = await d.plan(elevated, signOut, elevated.version);
	expect((await d.overview(elevated)).pending).toContainEqual(request);
	await expect(async () => d.plan(elevated, delegate, elevated.version)).rejects.toThrow();
	await apply({ ...grant, role: "member" });
	await expect(async () => d.overview(elevated)).rejects.toThrow();
	await apply(grant);
	expect((await d.service(service, true))?.management).toBeUndefined();
	await apply(delegate, "lee");
	await apply(suspend);
	await apply({ ...suspend, suspended: false });
	expect(await d.service(service, true)).toBeNull();
	expect((await d.overview(await signIn("lee"))).delegates).toEqual({});
});

it("separates personal credentials from the server and limits non-management sessions", async () => {
	const d = directory(env);
	const { password } = await apply({ op: "password", name: "Phone", protocols: ["jmap"] });
	if (!password) throw new Error("Missing app password");
	await d.associate("device.access", "sam");
	for (const method of [
		await d.authenticate(password, false),
		await d.service("device.access", false),
	]) {
		if (!method) throw new Error("Missing device session");
		expect(method.operator).toBe(false);
		await expect(async () => d.overview(method)).rejects.toThrow();
	}
	const view = await d.overview(await signIn());
	expect(view.passwords).toHaveLength(1);
	expect(view.audit?.map((item) => item.op)).toEqual(["account", "account"]);
	expect(actionScope("password")).toBe("account");
	expect(actionScope("signOut")).toBe("server");
});

it("holds Access membership changes to the current set of active personal logins", async () => {
	const delta: Action = {
		op: "access",
		add: ["lee@example.org"],
		remove: [],
		revision: "snapshot",
	};
	await expect(plan(delta, "lee")).rejects.toThrow();
	for (const add of [
		[],
		["lee@example.org", "LEE@example.org"],
		["family@household.test"],
		["other@example.org"],
	])
		await expect(plan({ ...delta, add })).rejects.toThrow();
	for (const remove of [
		["sam@example.org"],
		["lee@example.org"],
		["old@example.org", "old@example.org"],
	])
		await expect(plan({ ...delta, remove })).rejects.toThrow();
	const stale = await plan(delta);
	await apply(suspend);
	await expect(async () => directory(env).apply("sam", stale.id)).rejects.toThrow();
	await expect(plan(delta)).rejects.toThrow();
	await apply({ ...delta, add: ["sam@example.org"], remove: ["lee@example.org"] });
});

it("revokes only the requested device and keeps the suspension cutoff on reactivation", async () => {
	const d = directory(env);
	await d.associate("phone", "lee");
	await d.associate("agent", "lee", "key:agent");
	await d.forgetDevice("phone", "sam");
	await d.forgetDevice("agent", "lee");
	expect(await d.service("phone", false)).toMatchObject({ principal: "lee" });
	expect(await d.service("agent", true)).toMatchObject({ agent: "key:agent" });
	await d.forgetDevice("phone", "lee");
	expect(await d.service("phone", false)).toBeNull();
	expect((await d.runtime("lee")).revokedBefore).toBeUndefined();
	await apply(suspend);
	const cutoff = (await d.runtime("lee")).revokedBefore;
	expect(cutoff).toBeGreaterThan(0);
	await apply({ ...suspend, suspended: false });
	expect((await signIn("lee")).revokedBefore).toBe(cutoff);
	expect((await d.runtime("lee")).revokedBefore).toBe(cutoff);
});

it("closes active sockets on suspension and keeps device registrations out after resume", async () => {
	const owner = accountStub(await mailbox(env, "sam"));
	const key = await authenticator();
	const { challenge } = await owner.passkeyChallenge("register");
	await owner.passkeyRegister(await key.register(challenge));
	const d = directory(env);
	await d.associate("phone", "lee");
	const { ws, account, grantId } = await listen("lee");
	const actor = { kind: "device", grantId, clientId: "lee", clientName: "Courier" } as const;
	async function push(method: string, args: Record<string, unknown> = {}) {
		const result = await account.jmap(
			{ using: [CAP_CORE, CAP_APNS], methodCalls: [[method, { accountId: "lee", ...args }, "c"]] },
			actor,
		);
		return JSON.parse(result.body).methodResponses[0][1];
	}
	try {
		const keys = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
			"deriveBits",
		])) as CryptoKeyPair;
		const raw = new Uint8Array(
			(await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer,
		);
		const publicKey = [base64(new Uint8Array(16)), base64(raw)].join(".");
		const devices = await push("PushDevice/set", {
			create: {
				d: { deviceToken: "ab".repeat(32), bundleId: officialTopic, route: "relay", publicKey },
			},
		});
		expect(devices.created?.d?.grantId).toBe(grantId);
		const closed = new Promise<number>((resolve) =>
			ws.addEventListener("close", (e) => resolve(e.code)),
		);
		const change = await plan(suspend);
		const options = await owner.passkeyChallenge(
			"agent-key",
			"household:" + JSON.stringify(change),
		);
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			new Request<unknown, IncomingRequestCfProperties<unknown>>(ORIGIN + "/admin/server/approve", {
				method: "POST",
				headers: {
					...(await accessHeaders({ sub: "sam-login", email: "sam@example.org" })),
					origin: ORIGIN,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ planId: change.id, assertion: await key.assert(options.challenge) }),
			}),
			env,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(200);
		expect(await closed).toBe(1008);
		await apply({ ...suspend, suspended: false });
		expect(await d.service("phone", false)).toBeNull();
		expect((await push("PushDevice/get")).list).toEqual([]);
	} finally {
		ws.close();
	}
});

it("retires only the suspended member’s credentials and retries failed deletions after resume", async () => {
	const d = directory(env);
	const scoped = {
		...env,
		CF_ACCOUNT_ID: "fixture",
		CF_ACCESS_DEVICE_POLICY_ID: "devices",
		CF_ACCESS_AGENT_POLICY_ID: "agents",
		CF_ACCESS_PROVISION_TOKEN: "fixture",
	};
	const lee = accountStub(await mailbox(scoped, "lee"));
	await lee.recordDeviceAccessToken("client", "phone", "phone.access", "Phone");
	await d.associate("phone.access", "lee");
	const key = await lee.agentKeyCreate("Assistant", "assistant", "assistant.access");
	await d.associate("assistant.access", "lee", "key:" + key);
	const owner = accountStub(await mailbox(scoped, "sam"));
	await owner.recordDeviceAccessToken("client", "owner", "owner.access", "Phone");
	await d.associate("owner.access", "sam");

	const grant = {
		id: "old",
		scope: ["jmap"],
		clientId: "client",
		userId: "lee",
		createdAt: 1,
		metadata: { kind: "device" },
	};
	await env.OAUTH_KV.put("grant:lee:old", JSON.stringify(grant));
	await env.OAUTH_KV.put("token:lee:old:session", "fixture");
	await env.OAUTH_KV.put("grant:sam:old", JSON.stringify({ ...grant, userId: "sam" }));

	const deleted: string[] = [];
	let fail = true;
	const mock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const path = new URL(String(input)).pathname;
		if (path.includes("/access/policies/") && init?.method === "GET")
			return Response.json({ success: true, result: { include: [] } });
		if (path.includes("/access/service_tokens/") && init?.method === "DELETE") {
			const id = path.split("/").at(-1) ?? "";
			deleted.push(id);
			if (id === "phone" && fail) return new Response(null, { status: 503 });
			return Response.json({ success: true, result: { id } });
		}
		throw new Error("Unexpected request");
	});
	try {
		await apply(suspend);
		expect(await d.suspendedMembers()).toEqual(["lee"]);
		await cleanupSuspension(scoped, "lee");
		expect(deleted.sort()).toEqual(["assistant", "phone"]);
		expect(await env.OAUTH_KV.get("grant:lee:old")).toBeNull();
		expect(await env.OAUTH_KV.get("token:lee:old:session")).toBeNull();
		expect(await env.OAUTH_KV.get("grant:sam:old")).not.toBeNull();
		expect(await d.service("owner.access", false)).toMatchObject({ principal: "sam" });

		await apply({ ...suspend, suspended: false });
		const session = await signIn("lee");
		await expect(async () => d.associate("stale.access", "lee")).rejects.toThrow();
		expect((await lee.agents()).keys).toEqual([]);
		expect(await lee.agentCheck("assistant.access", false)).toBeNull();
		expect(await d.service("assistant.access", true)).toBeNull();
		expect(await d.service("phone.access", false)).toBeNull();
		expect(await lee.retiredTokens()).toEqual([
			{ tokenId: "phone", accessClientId: "phone.access" },
		]);

		// An old grant can arrive late via KV. Even a new grant issued in the
		// same second as suspension has an unambiguous generation marker.
		const current = {
			...grant,
			id: "new",
			metadata: { kind: "device", revokedBefore: session.revokedBefore },
		};
		const active = await mailbox(scoped, "lee", session);
		const list = (items: unknown[]) =>
			listGrants({
				...active,
				OAUTH_PROVIDER: { listUserGrants: async () => ({ items }) },
			} as unknown as Bindings);
		expect(await list([grant])).toEqual([]);
		expect((await list([grant, current])).map((g) => g.grantId)).toEqual(["new"]);
		await env.OAUTH_KV.put("grant:lee:old", JSON.stringify(grant));
		await env.OAUTH_KV.put("grant:lee:new", JSON.stringify(current));
		expect(await liveGrantIds(active)).toEqual(["new"]);
		await lee.recordDeviceAccessToken("client", "new-phone", "new.access", "Phone");
		await d.associate("new.access", "lee", undefined, session.revokedBefore);
		fail = false;
		await reconcileGrants(active);
		await reconcileGrants(active);
		expect(deleted).toEqual(["assistant", "phone", "phone"]);
		expect(await lee.retiredTokens()).toEqual([]);
		expect(await env.OAUTH_KV.get("grant:lee:old")).toBeNull();
		expect(await env.OAUTH_KV.get("grant:lee:new")).not.toBeNull();
		expect(await d.service("new.access", false)).toMatchObject({ principal: "lee" });
	} finally {
		mock.mockRestore();
	}
});

it("retains a suspended member’s token IDs without a provisioning credential", async () => {
	const lee = accountStub(await mailbox(env, "lee"));
	await lee.recordDeviceAccessToken("one", "token", "one.access", "Phone");
	await apply(suspend);
	await cleanupSuspension(env, "lee");
	await apply({ ...suspend, suspended: false });
	expect(await lee.retiredTokens()).toEqual([{ tokenId: "token", accessClientId: "one.access" }]);
});
