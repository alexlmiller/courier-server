// SPDX-License-Identifier: AGPL-3.0-only
import { env, reset } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { accountStub } from "../src/account/stub";
import { accessPreview, accessSetup, applyAccess } from "../src/household/access-members";
import { householdRoutes, settings } from "../src/household/management";
import { directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";
import { authenticator } from "./helpers";

const members = "00000000-0000-4000-a000-000000000001";
const devices = "00000000-0000-4000-a000-000000000002";
const agents = "00000000-0000-4000-a000-000000000003";
const target = ["sam@example.org", "lee@example.org"];
const include = (email: string) => ({ email: { email } });

function fixture(mcp = true) {
	const config = {
		...env,
		CF_ACCOUNT_ID: "a".repeat(32),
		CF_ACCESS_PROVISION_TOKEN: "fixture-token",
		CF_ACCESS_DEVICE_POLICY_ID: mcp ? devices : "",
		CF_ACCESS_AGENT_POLICY_ID: mcp ? agents : "",
		ACCESS_MCP_AUD: mcp ? "mcp" : "",
	};
	const app = (name: string, aud: string, service?: string) => {
		const domain = `mail.test${name === "root" ? "" : `/${name}`}`;
		return {
			domain,
			name: `fixture ${name}`,
			type: "self_hosted",
			aud,
			destinations: [{ type: "public", uri: domain }],
			self_hosted_domains: [domain],
			policies: [...(service ? [{ id: service }] : []), { id: members }],
		};
	};
	const apps = new Map([
		[config.ACCESS_AUD, app("admin", config.ACCESS_AUD)],
		[
			config.ACCESS_ROOT_AUD,
			app("root", config.ACCESS_ROOT_AUD, config.CF_ACCESS_DEVICE_POLICY_ID),
		],
		["mcp", app("mcp", "mcp", config.CF_ACCESS_AGENT_POLICY_ID)],
	]);
	const policy = {
		name: "fixture members",
		decision: "allow",
		include: [include("SAM@example.org"), include("old@example.org")],
		require: [],
		exclude: [],
		id: members,
		uid: members,
		reusable: true,
		app_count: mcp ? 3 : 2,
		updated_at: "1",
	};
	const writes: unknown[] = [];
	const status = { fail: false, ambiguous: false, ignored: false };
	const request: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		expect(url.origin).toBe("https://api.cloudflare.com");
		expect(new Request(input, init).redirect).toBe("manual");
		expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fixture-token");
		const base = `/client/v4/accounts/${config.CF_ACCOUNT_ID}/access/`;
		if (status.fail)
			return Response.json({ success: false, errors: [{ message: "private" }] }, { status: 403 });
		if (url.pathname === `${base}apps`) {
			expect(init?.method).toBe("GET");
			return Response.json({
				success: true,
				result: [apps.get(url.searchParams.get("aud") ?? "")],
			});
		}
		expect(url.pathname).toBe(`${base}policies/${members}`);
		if (init?.method === "PUT") {
			const body = JSON.parse(String(init.body));
			writes.push(body);
			if (status.ambiguous) throw new Error("private");
			if (!status.ignored) Object.assign(policy, body, { updated_at: "2" });
		}
		return Response.json({ success: true, result: policy });
	};
	return {
		config,
		apps,
		policy,
		writes,
		status,
		request,
		preview: () => accessPreview(config, target, request),
	};
}

it("preserves the reviewed session duration and detects drift", async () => {
	const { policy, config, preview, writes, request } = fixture();
	Object.assign(policy, { session_duration: "24h" });
	const p = await preview();
	Object.assign(policy, { session_duration: "8h" });
	await expect(applyAccess(config, target, p, request)).rejects.toThrow(/membership changed/);
	expect(writes).toHaveLength(0);
	await applyAccess(config, target, await preview(), request);
	expect(writes[0]).toMatchObject({ session_duration: "8h" });
});
it("prefills account permissions and lists only installed policies for the operator", () => {
	for (const mcp of [false, true]) {
		const { config } = fixture(mcp);
		const { template, policies } = accessSetup(config);
		const url = new URL(template);
		expect(url.origin).toBe("https://dash.cloudflare.com");
		expect(url.searchParams.get("to")).toBe("/:account/api-tokens");
		const groups = JSON.parse(url.searchParams.get("permissionGroupKeys") ?? "[]");
		expect(groups).toEqual([
			{ key: "2dd44e425a914fb98f8d1ddbbcd66915", type: "read" },
			...(mcp ? [{ key: "a1c0fec57cf94af79479a6d827fa518c", type: "edit" }] : []),
		]);
		expect(policies).toEqual(
			mcp ? ["fixture members", "fixture devices", "fixture agents"] : ["fixture members"],
		);
		expect(template).not.toContain(config.CF_ACCESS_PROVISION_TOKEN);
	}
});

it("previews the exact delta and changes only the shared members policy", async () => {
	for (const mcp of [false, true]) {
		const { config, writes, request, preview } = fixture(mcp);
		const p = await preview();
		expect(p).toEqual({
			configured: true,
			current: ["old@example.org", "sam@example.org"],
			add: ["lee@example.org"],
			remove: ["old@example.org"],
			revision: expect.stringMatching(/^[a-f0-9]{64}$/),
		});
		expect(writes).toHaveLength(0);
		await applyAccess(config, target, p, request);
		expect(writes).toEqual([
			{
				name: "fixture members",
				decision: "allow",
				include: [include("lee@example.org"), include("sam@example.org")],
			},
		]);
		expect(await preview()).toMatchObject({ add: [], remove: [] });
		await expect(applyAccess(config, target, p, request)).rejects.toThrow(/membership changed/);
		expect(writes).toHaveLength(1);
	}
});

it("never replaces a different or customized policy, or an unreviewed delta", async () => {
	const { config, apps, policy, request, writes, preview } = fixture();
	const p = await preview();
	await expect(applyAccess(config, target, { ...p, remove: [] }, request)).rejects.toThrow(
		/membership changed/,
	);
	await expect(applyAccess(config, ["lee@example.org"], p, request)).rejects.toThrow(/Access/);
	await expect(applyAccess(config, [...target, "new@example.org"], p, request)).rejects.toThrow(
		/membership changed/,
	);
	const copy = structuredClone(policy);
	for (const drift of [
		{ updated_at: "2" },
		{ name: "some other members" },
		{ app_count: 4 },
		{ decision: "bypass" },
		{ reusable: false },
		{ include: [include("sam@example.org"), { everyone: {} }] },
		{ require: [{ everyone: {} }] },
		{ exclude: [include("old@example.org")] },
		{ approval_required: true },
		{ mfa_config: {} },
		{ session_duration: "12h" },
		{ id: devices },
		{ future_selector: true },
	]) {
		Object.assign(policy, drift);
		await expect(applyAccess(config, target, p, request)).rejects.toThrow(/Access/);
		for (const key of Object.keys(drift)) Reflect.deleteProperty(policy, key);
		Object.assign(policy, copy);
	}
	for (const aud of [config.ACCESS_AUD, config.ACCESS_ROOT_AUD, config.ACCESS_MCP_AUD]) {
		const app = apps.get(aud);
		if (!app) throw new Error("Missing fixture");
		for (const drift of [
			{ aud: "other" },
			{ domain: "other.test" },
			{ destinations: [{ uri: "other.test", type: "public" }] },
			{ policies: [{ id: agents }] },
		]) {
			apps.set(aud, { ...app, ...drift });
			await expect(applyAccess(config, target, p, request)).rejects.toThrow(/Access/);
		}
		apps.set(aud, app);
	}
	expect(writes).toHaveLength(0);
});

it("keeps provider errors private and never retries ambiguous or unverified writes", async () => {
	for (const field of ["ignored", "ambiguous"] as const) {
		const { config, status, writes, request, preview } = fixture();
		const p = await preview();
		status[field] = true;
		await expect(applyAccess(config, target, p, request)).rejects.toThrow(
			/^Access update unconfirmed/,
		);
		expect(writes).toHaveLength(1);
		status.fail = true;
		await expect(preview()).rejects.toThrow(/^Access denied for applications\..*Cloudflare\.$/);
		config.CF_ACCESS_PROVISION_TOKEN = "";
		expect(await preview()).toEqual({
			configured: false,
			current: [],
			add: [],
			remove: [],
			revision: "",
		});
	}
});

it("rejects redirects and reports only the failed operation", async () => {
	const { config, request } = fixture();
	for (const status of [302, 403, 503]) {
		const failed: typeof fetch = async (input, init) => {
			if (!String(input).includes("/policies/")) return request(input, init);
			return Response.json(
				{ success: true, result: "private" },
				{ status, headers: { Location: "https://private.test/" } },
			);
		};
		await expect(accessPreview(config, target, failed)).rejects.toThrow(
			status === 403
				? /^Access denied for the members policy\. Check the provisioning token’s permissions and expiry in Cloudflare\.$/
				: new Error(`Access request failed for the members policy (HTTP ${status}).`),
		);
	}
	await expect(
		accessPreview(config, target, async () => {
			throw new Error("private");
		}),
	).rejects.toThrow(
		/^Access request failed while contacting Cloudflare for applications\. Try again\.$/,
	);
});

it("requires a server passkey for the exact Access sync preview and consumes it once", async () => {
	await reset();
	const { config, request, writes } = fixture(false);
	const d = directory(config);
	const owner = await d.human("sam@example.org", "sam-login");
	if (!owner) throw new Error("missing owner");
	const member = await d.plan(
		owner,
		{ op: "account", id: "lee", address: "lee@household.test", login: "lee@example.org" },
		owner.version,
	);
	const { version } = await d.apply("sam", member.id);
	const scoped = await mailbox(config, "sam", owner);
	const stub = accountStub(scoped);
	const key = await authenticator();
	const reg = await stub.passkeyChallenge("register");
	await stub.passkeyRegister(await key.register(reg.challenge));
	const post = (url: string, body: unknown) =>
		householdRoutes.request(
			`/admin/${url}`,
			{ method: "POST", body: JSON.stringify(body) },
			scoped,
		);
	vi.stubGlobal("fetch", request);
	try {
		const delta = await (await post("server/compare", { version })).json<{
			add: string[];
			remove: string[];
			revision: string;
		}>();
		expect(delta.add).toEqual(["lee@example.org"]);
		expect((await settings(scoped, owner, true)).server?.access).toEqual(delta);
		const { add, remove, revision } = delta;
		const input = { op: "access", add, remove, revision };
		expect((await post("server/plan", { version, input: { ...input, remove: [] } })).status).toBe(
			409,
		);
		const { plan } = await (await post("server/plan", { version, input })).json<{
			plan: { id: string };
		}>();
		const body = { planId: plan.id };
		expect((await post("server/approve", body)).status).toBe(403);
		const { challenge } = await (await post("server/options", body)).json<{ challenge: string }>();
		const approval = { ...body, assertion: await key.assert(challenge) };
		expect((await post("account/approve", approval)).status).toBe(403);
		expect(writes).toHaveLength(0);
		expect((await post("server/approve", approval)).status).toBe(200);
		expect((await post("server/approve", approval)).status).toBe(409);
		expect(writes).toHaveLength(1);
	} finally {
		vi.unstubAllGlobals();
	}
});
