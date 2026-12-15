// SPDX-License-Identifier: AGPL-3.0-only

import { createExecutionContext, env, reset, waitOnExecutionContext } from "cloudflare:test";
import { expect, it } from "vitest";
import { primeAccessKeys } from "../src/access";
import { accountStub } from "../src/account/stub";
import { ADMIN_JS } from "../src/admin/app";
import { directory } from "../src/household/model";
import { mailbox } from "../src/household/runtime";
import worker from "../src/index";
import { parseSplitRule } from "../src/triage/splits";
import { authenticator } from "./helpers";

const TEAM = "test.cloudflareaccess.com";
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

async function browser(name = "sam", overrides: Partial<Env> = {}) {
	const token = await makeKeyAndSign({
		aud: ["test-aud"],
		iss: `https://${TEAM}`,
		sub: `${name}-login`,
		email: `${name}@example.org`,
		exp: Math.floor(Date.now() / 1000) + 300,
	});
	return async (path: string, body?: unknown) => {
		const ctx = createExecutionContext();
		const result = await worker.fetch(
			new Request<unknown, IncomingRequestCfProperties<unknown>>(
				`https://mail.test/admin/${path}`,
				{
					headers: {
						"Cf-Access-Jwt-Assertion": token,
						"Content-Type": "application/json",
						origin: "https://mail.test",
					},
					...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
				},
			),
			{ ...env, ...overrides },
			ctx,
		);
		await waitOnExecutionContext(ctx);
		return result;
	};
}

it("distinguishes installed policies from device and agent enrollment readiness", async () => {
	await reset();
	const installed = {
		CF_ACCOUNT_ID: "test",
		CF_ACCESS_DEVICE_POLICY_ID: "device",
		CF_ACCESS_AGENT_POLICY_ID: "agent",
		COURIER_CALLBACK_SCHEMES:
			"org.example.review,org.example.review,invalid,net.alexmiller.courier",
	};
	const read = async (configure: Partial<Env>) => {
		const get = await browser("sam", { ...installed, ...configure });
		return (await get("server/state")).json();
	};
	expect(await read({})).toMatchObject({
		devicePolicy: true,
		agentPolicy: true,
		accessSetup: { policies: ["fixture members", "fixture devices", "fixture agents"] },
		deviceEnrollmentReady: false,
		agentKeysReady: false,
		appIDs: ["org.example.review"],
	});
	const token = { CF_ACCESS_PROVISION_TOKEN: "fixture" };
	expect(await read({ ...token, ACCESS_MCP_AUD: "" })).toMatchObject({
		deviceEnrollmentReady: true,
		agentKeysReady: false,
	});
	expect(await read({ ...token, ACCESS_MCP_AUD: "mcp-aud" })).toMatchObject({
		deviceEnrollmentReady: true,
		agentKeysReady: true,
	});
});

it("opens server settings through Access and holds routing changes for a passkey", async () => {
	await reset();
	const get = await browser();
	for (const path of [
		"",
		"shell.css",
		"shell.js",
		"server/",
		"server/app.js",
		"account/",
		"account/app.js",
		"account/state",
		"google/",
		"activity/",
		"api/state",
		"api/calendar",
		"api/agents",
		"api/mail",
		"api/sorting",
		"health/",
		"health/support.json",
	]) {
		const res = await get(path);
		expect(res.status, path).toBe(200);
		const content = await res.text();
		if (!path || path.endsWith("/")) {
			expect(content, path).toContain('href="/admin/shell.css"');
			expect(content, path).toContain('src="/admin/shell.js"');
			expect(content, path).toContain('aria-label="Find settings"');
			expect(content, path).toContain('href="/admin/server/"');
			if (path === "server/" || path === "health/") {
				expect(content).toContain("/admin/server/#accounts");
				expect(content).toContain('href="/admin/server/#routing"');
				expect(content).not.toContain("/admin/#mail/sorting");
				expect(content).not.toContain('href="/admin/google/"');
			} else {
				expect(content).toContain('href="/admin/google/"');
				expect(content).toContain('href="/admin/#mail/sorting" hidden');
				expect(content).not.toContain("/admin/server/#accounts");
			}
		}
	}
	const state = await (await get("server/state")).json<{
		operator: boolean;
		version: number;
		principal: string;
		scope: string;
	}>();
	expect(state).toMatchObject({ scope: "server", operator: true, principal: "sam" });
	for (const field of ["mailbox", "google", "boxes", "passwords", "delegates"])
		expect(state).not.toHaveProperty(field);
	const response = await get("server/plan", {
		input: { op: "routing", catchAll: "sam", plus: true },
		version: state.version,
	});
	expect(response.status).toBe(200);
	const { plan, confirmation } = await response.json<{
		plan: { id: string };
		confirmation: boolean;
	}>();
	expect(confirmation).toBe(true);
	const body = { planId: plan.id };
	expect((await get("server/options", body)).status).toBe(409);
	expect((await get("server/approve", body)).ok).toBe(false);
	expect(await (await get("server/state")).json()).toMatchObject({
		version: state.version,
		catchAll: null,
		plus: false,
	});
	const key = await authenticator();
	const registration = await (await get("api/passkeys/options", {})).json<{ challenge: string }>();
	expect((await get("api/passkeys", await key.register(registration.challenge))).status).toBe(201);
	const challenge = await (await get("server/options", body)).json<{ challenge: string }>();
	const approve = { ...body, assertion: await key.assert(challenge.challenge) };
	expect((await get("server/approve", approve)).status).toBe(200);
	expect((await get("server/approve", approve)).ok).toBe(false);
	expect(await (await get("server/state")).json()).toMatchObject({
		version: state.version + 1,
		catchAll: "sam",
		plus: true,
	});
	const checkpoint = await (await get("server/backup", { input: { account: "sam" } })).json<{
		epoch: string;
	}>();
	const restore = await get("server/restore", {
		input: { account: "sam", epoch: checkpoint.epoch, target: "drill" },
	});
	expect(restore.status).toBe(200);
	expect((await directory(env).runtime("sam")).object).toBe("sam");
});

async function familySetup() {
	await reset();
	const d = directory(env);
	const owner = await d.human("sam@example.org", "sam-login");
	if (!owner) throw new Error("Missing owner");
	const kai = await d.plan(
		owner,
		{ op: "account", id: "kai", address: "kai@household.test", login: "kai@example.org" },
		owner.version,
	);
	const { version } = await d.apply("sam", kai.id);
	const input = {
		op: "sharedInbox",
		id: "family",
		address: "family@household.test",
		members: [
			{
				member: "lee",
				role: "organize",
				create: { address: "lee@household.test", login: "lee@example.org" },
			},
			{ member: "kai", role: "read" },
		],
	};
	return { d, owner, version, input, admin: await browser() };
}

it("reviews a new inbox, personal mailbox and explicit grants in one server approval", async () => {
	const { d, admin, input, version } = await familySetup();
	expect((await admin("account/plan", { input, version })).status).toBe(403);
	const response = await admin("server/plan", { input, version });
	const review = await response.json<{ plan: { id: string } }>();
	expect(review).toMatchObject({ confirmation: true, scope: "server", plan: { action: input } });
	const body = { planId: review.plan.id };
	expect((await admin("server/approve", body)).status).toBe(403);
	expect(await d.resolve(input.address)).toBeNull();
	expect(await d.resolve("lee@household.test")).toBeNull();

	const key = await authenticator();
	const reg = await (await admin("api/passkeys/options", {})).json<{ challenge: string }>();
	expect((await admin("api/passkeys", await key.register(reg.challenge))).status).toBe(201);
	const { challenge } = await (await admin("server/options", body)).json<{ challenge: string }>();
	const approve = { ...body, assertion: await key.assert(challenge) };
	expect(await (await admin("server/approve", approve)).json()).toEqual({ version: version + 1 });
	expect((await admin("server/approve", approve)).ok).toBe(false);
	expect(await (await admin("server/state")).json()).toMatchObject({
		version: version + 1,
		pending: [],
		sending: false,
		plus: false,
		catchAll: null,
		audit: [{ op: "sharedInbox" }, { op: "account" }],
	});
	expect(await d.resolve(input.address)).toBe("family");
	expect(await d.resolve("lee@household.test")).toBe("lee");
	expect(await d.sharedAlertMembers("family")).toEqual(
		expect.arrayContaining([
			{ id: "kai", object: "kai", epoch: version + 1 },
			{ id: "lee", object: "lee", epoch: version + 1 },
		]),
	);
	// Creating the inbox doesn't give the operator a copy.
	expect(await (await admin("account/state")).json()).toMatchObject({ boxes: [{ id: "sam" }] });
	expect(await d.human("kai@example.org", "kai-login")).toMatchObject({
		boxes: [{ id: "kai" }, { id: "family", role: "read" }],
	});
	const member = await browser("lee");
	expect(await (await member("api/state")).json()).toMatchObject({
		address: "lee@household.test",
		who: "lee@example.org",
		shared: true,
		passkeys: [],
	});
	expect(await (await member("api/passkeys/options", {})).json()).toMatchObject({
		user: { id: "lee", name: "lee@household.test" },
		exclude: [],
	});
	expect(await (await member("account/state")).json()).toMatchObject({
		operator: false,
		boxes: [
			{ id: "lee", role: "owner" },
			{ id: "family", role: "organize" },
		],
	});
	expect((await member("server/state")).status).toBe(403);
});

it("rejects an invalid membership without creating any mailboxes or pending approvals", async () => {
	const { d, admin, owner, input, version } = await familySetup();
	const suspend = await d.plan(owner, { op: "suspend", account: "kai", suspended: true }, version);
	await d.apply("sam", suspend.id);
	const before = await (await admin("server/state")).json<{ version: number }>();
	const [lee] = input.members;
	for (const members of [
		[],
		[lee, { member: "lee", role: "send" }],
		[lee, { member: "missing", role: "read" }],
		[lee, { member: "family", role: "organize" }],
		input.members, // Kai is suspended.
		[
			lee,
			{
				member: "jo",
				role: "read",
				create: { address: "jo@household.test", login: "lee@example.org" },
			},
		],
		[
			lee,
			{ member: "jo", role: "read", create: { address: input.address, login: "jo@example.org" } },
		],
	]) {
		const result = await admin("server/plan", {
			input: { ...input, members },
			version: before.version,
		});
		expect(result.status, JSON.stringify(members)).toBe(409);
	}
	expect(await (await admin("server/state")).json()).toEqual(before);
});

it("exposes management over MCP only to the assigned service key and verifies apply authority", async () => {
	await reset();
	const d = directory(env);
	const owner = await d.human("sam@example.org", "sam-login");
	if (!owner) throw new Error("Missing owner");
	const svc = "synthetic-agent.access";
	const scoped = await mailbox(env, "sam", owner);
	const id = await accountStub(scoped).agentKeyCreate("Assistant", "synthetic", svc);
	const agent = `key:${id}`;
	await d.associate(svc, "sam", agent);
	const token = await makeKeyAndSign({
		aud: ["mcp-aud"],
		iss: `https://${TEAM}`,
		common_name: svc,
		exp: Math.floor(Date.now() / 1000) + 300,
	});
	async function call(method: string, name?: string, args?: unknown) {
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			new Request<unknown, IncomingRequestCfProperties<unknown>>("https://mail.test/mcp", {
				method: "POST",
				headers: {
					"cf-access-jwt-assertion": token,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					"mcp-protocol-version": "2025-06-18",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method,
					params: name ? { name, arguments: args ?? {} } : {},
				}),
			}),
			{ ...env, ACCESS_MCP_AUD: "mcp-aud" },
			ctx,
		);
		const raw = await response.text();
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(200);
		const json = JSON.parse(raw.startsWith("{") ? raw : (/^data: (.*)$/m.exec(raw)?.[1] ?? "{}"));
		if (method === "tools/list")
			return json.result.tools.map((tool: { name: string }) => tool.name);
		if (json.result.isError) return false;
		return JSON.parse(json.result.content[0].text);
	}
	expect(await call("tools/list")).not.toContain("settings_list");
	const grant = await d.plan(owner, { op: "delegate", agent, role: "operator" }, owner.version);
	await d.apply("sam", grant.id);
	expect(await call("tools/list")).toContain("settings_plan");
	const listing = await call("tools/call", "settings_list");
	expect(listing.operator).toBe(true);
	expect(listing.server.scope).toBe("server");
	expect(listing.server.googleSetup.redirectUri).toBe("https://mail.test/admin/google/callback");
	expect(listing.server.googleSetup.scopes.gmail).toContain(
		"https://www.googleapis.com/auth/gmail.readonly",
	);
	expect(listing).not.toHaveProperty("googleSetup");
	expect(listing.server.operations).toContain("role");
	expect(listing.operations).not.toContain("role");
	expect(listing.server.operations).not.toContain("setting");
	expect(listing.operations).not.toContain("password");
	const pending = await call("tools/call", "settings_plan", {
		version: listing.version,
		input: { op: "account", id: "group", address: "group@household.test" },
	});
	expect(pending.confirmation).toBe(true);
	expect(pending.url).toBe(`https://mail.test/admin/server/#${pending.plan.id}`);
	expect(await call("tools/call", "settings_apply", { planId: pending.plan.id })).toBe(false);
	expect(await d.resolve("group@household.test")).toBeNull();
	const ordinary = await call("tools/call", "settings_plan", {
		version: listing.version,
		input: {
			op: "setting",
			key: "server.calendarAlertMinutes",
			valueJSON: "5",
			state: listing.mailbox.state,
		},
	});
	expect(ordinary.confirmation).toBe(false);
	expect(
		(await call("tools/call", "settings_apply", { planId: ordinary.plan.id })).undo.reset,
	).toBe(true);
});

it("keeps server and account requests separate across role changes on the same Access login", async () => {
	await reset();
	const d = directory(env);
	const owner = await d.human("sam@example.org", "sam-login");
	if (!owner) throw new Error("missing owner");
	const create = await d.plan(
		owner,
		{ op: "account", id: "lee", login: "lee@example.org", address: "lee@household.test" },
		owner.version,
	);
	await d.apply("sam", create.id);
	const unassigned = await browser("outsider");
	expect((await unassigned("")).status).toBe(403);
	let member = await browser("lee");
	const person = await (await member("api/state")).json();
	expect(person).toMatchObject({ operator: false, address: "lee@household.test" });
	expect(person).not.toHaveProperty("secrets");
	for (const path of ["", "google/", "account/", "activity/"]) {
		const page = await (await member(path)).text();
		expect(page, path).toContain('href="/admin/account/"');
		expect(page, path).toContain('href="/admin/#access/agents" hidden');
		expect(page, path).not.toContain("/admin/server/");
		expect(page, path).not.toContain("/admin/health/");
		expect(page, path).not.toContain('data-key="activity"');
	}
	expect((await member("household/")).headers.get("location")).toBe("/admin/account/");
	for (const path of [
		"server/",
		"server/state",
		"server/app.js",
		"server/styles.css",
		"server/compare",
		"server/backup",
	])
		expect(
			(await member(path, path.endsWith("compare") || path.endsWith("backup") ? {} : undefined))
				.status,
			path,
		).toBe(403);
	expect((await member("health/")).status).toBe(404);
	expect((await member("api/agents/sign-out", {})).status).toBe(403);
	expect((await member("backup")).status).toBe(403);
	expect((await member("account/compare", {})).status).toBe(403);
	expect((await member("account/backup", { input: { account: "sam" } })).status).toBe(403);
	const promote = { op: "role", account: "lee", role: "admin" };
	const saved = await (await member("account/state")).json<{ version: number }>();
	expect((await member("account/plan", { input: promote, version: saved.version })).status).toBe(
		403,
	);
	const admin = await browser();
	const account = await (await admin("account/state")).json<{ version: number }>();
	for (const field of [
		"accounts",
		"audit",
		"aliases",
		"secrets",
		"secretKeys",
		"googleSetup",
		"accessSetup",
		"deviceEnrollmentReady",
		"agentKeysReady",
		"appIDs",
		"workerRelay",
		"protocols",
		"clientOrigin",
		"server",
	])
		expect(account).not.toHaveProperty(field);
	expect((await admin("account/plan", { input: promote, version: account.version })).status).toBe(
		403,
	);
	expect(
		(
			await admin("server/plan", {
				input: { op: "password", name: "test", protocols: ["jmap"] },
				version: account.version,
			})
		).status,
	).toBe(403);
	expect((await admin("api/agents/sign-out", {})).status).toBe(404);
	const compare = await admin("server/compare", { version: account.version });
	expect(await compare.json()).toMatchObject({ configured: false });
	const key = await authenticator();
	const reg = await (await admin("api/passkeys/options", {})).json<{ challenge: string }>();
	expect((await admin("api/passkeys", await key.register(reg.challenge))).status).toBe(201);
	const response = await admin("server/plan", { input: promote, version: account.version });
	const { plan, url } = await response.json<{ plan: { id: string }; url: string }>();
	expect(url).toContain("/admin/server/#");
	const body = { planId: plan.id };
	expect((await admin("account/options", body)).status).toBe(403);
	expect((await admin("server/approve", body)).status).toBe(403);
	expect(await (await admin("account/state")).json()).toMatchObject({ pending: [] });
	const { challenge } = await (await admin("server/options", body)).json<{ challenge: string }>();
	const approve = { ...body, assertion: await key.assert(challenge) };
	expect((await admin("account/approve", approve)).status).toBe(403);
	expect((await admin("server/approve", approve)).status).toBe(200);
	member = await browser("lee");
	expect(await (await member("")).text()).toContain('href="/admin/server/"');
	const state = await (await member("server/state")).json<{ version: number }>();
	expect(state).toMatchObject({ scope: "server", operator: true });
	expect(await (await member("account/state")).json()).toMatchObject({
		scope: "account",
		boxes: [{ id: "lee" }],
	});
	const remove = await d.plan(owner, { ...promote, role: "member" }, state.version);
	await d.apply("sam", remove.id);
	expect(await (await member("")).text()).not.toContain("/admin/server/");
	expect((await member("server/state")).status).toBe(403);
	expect((await member("account/state")).status).toBe(200);
});

it("publishes reviewed app links to members without granting server access", async () => {
	await reset();
	const d = directory(env);
	const owner = await d.human("sam@example.org", "sam-login");
	if (!owner) throw new Error("Missing owner");
	const create = await d.plan(
		owner,
		{ op: "account", id: "lee", login: "lee@example.org", address: "lee@household.test" },
		owner.version,
	);
	await d.apply("sam", create.id);
	const links = {
		testFlight: "https://testflight.apple.com/join/Sample01",
		source: "https://github.com/example/courier",
	};
	const official = { ...links, testFlight: "https://blackboxin.com/courier-testflight" };
	const input = { op: "apps", links: official };
	const member = await browser("lee");
	const apps = await (await member("app.js")).text();
	expect(apps).toContain('href: "/webmail/"');
	expect(apps).toContain("https://github.com/alexlmiller/courier-apps#self-builds");
	expect(apps).not.toContain("private repo");
	const defaults = { testFlight: null, source: null };
	expect(await (await member("api/state")).json()).toMatchObject({ appLinks: defaults });
	const { version } = await (await member("account/state")).json<{ version: number }>();
	for (const scope of ["server", "account"])
		expect((await member(`${scope}/plan`, { input, version })).status).toBe(403);
	let admin = await browser();
	const script = await (await admin("server/app.js")).text();
	expect(script).toContain("Use Courier’s invite");
	expect(script).toContain(official.testFlight);
	const change = async (urls: typeof links | typeof defaults, v = version) =>
		admin("server/plan", { version: v, input: { op: "apps", links: urls } });
	for (const invalid of [
		{ ...links, testFlight: "https://example.org/join/Sample01" },
		{ ...links, testFlight: "http://blackboxin.com/courier-testflight" },
		{ ...links, testFlight: "https://blackboxin.com/another-path" },
		{ ...links, testFlight: `${official.testFlight}/other` },
		{ ...links, testFlight: `${official.testFlight}?redirect=other` },
		{ ...links, testFlight: `${official.testFlight}#other` },
		{ ...links, source: "https://github.com/example/courier?token=synthetic" },
		{ ...links, source: "javascript:alert(0)" },
	])
		expect((await change(invalid)).status).toBe(409);
	const key = await authenticator();
	const reg = await (await admin("api/passkeys/options", {})).json<{ challenge: string }>();
	expect((await admin("api/passkeys", await key.register(reg.challenge))).status).toBe(201);
	const approve = async (response: Response) => {
		const { plan, confirmation } = await response.json<{
			plan: { id: string };
			confirmation: boolean;
		}>();
		expect(confirmation).toBe(true);
		const body = { planId: plan.id };
		expect((await admin("server/approve", body)).status).toBe(403);
		const { challenge } = await (await admin("server/options", body)).json<{ challenge: string }>();
		const approved = await admin("server/approve", {
			...body,
			assertion: await key.assert(challenge),
		});
		expect(approved.status).toBe(200);
	};
	await approve(await change(links));
	expect(await (await admin("server/state")).json()).toMatchObject({ appLinks: links });
	const signedIn = await browser("lee");
	expect(await (await signedIn("api/state")).json()).toMatchObject({
		operator: false,
		appLinks: links,
	});
	admin = await browser();
	await approve(await change(official, version + 1));
	const refreshed = await browser("lee");
	expect(await (await refreshed("api/state")).json()).toMatchObject({ appLinks: official });
	admin = await browser();
	await approve(await change(defaults, version + 2));
	expect(await (await admin("api/state")).json()).toMatchObject({ appLinks: defaults });
});

it("builds hard sorting rules from fields without treating subject text as rule syntax", () => {
	type Condition = { field: string; value: string };
	type Group = { join: "and" | "or"; rows: Condition[] };
	const { readConditions, conditionRule, conditionError } = new Function(
		`${ADMIN_JS.slice(
			ADMIN_JS.indexOf("const conditionFields ="),
			ADMIN_JS.indexOf("function conditionEditor("),
		)};return { readConditions, conditionRule, conditionError }`,
	)() as {
		readConditions(rule: string): Group;
		conditionRule(group: Group): string;
		conditionError(field: string, value: string): string;
	};

	expect(conditionError("from", "lee@example.org")).toBe("");
	expect(conditionError("domain", "@example.org")).toBe("");
	expect(conditionError("domain", "lee@example.org")).toBeTruthy();
	expect(conditionError("from", "lee")).toBeTruthy();
	expect(conditionError("to", "lee@invalid..example")).toBeTruthy();

	const subject = 'Review (today) "A\\B" or from:@other.example';
	const group: Group = {
		join: "and",
		rows: [
			{ field: "domain", value: "@sign.example" },
			{ field: "subject", value: subject },
			{ field: "from", value: " " },
		],
	};
	const compiled = conditionRule(group);
	expect(parseSplitRule(compiled)).toEqual({
		kind: "and",
		left: { kind: "term", key: "from", value: "@sign.example" },
		right: { kind: "term", key: "subject", value: subject.toLowerCase() },
	});
	expect(readConditions(compiled)).toEqual({
		join: "and",
		rows: [{ field: "domain", value: "sign.example" }, group.rows[1]],
	});
	for (const rule of [
		'from:lee@example.org or sender:"Lee Smith" or list:family.example',
		"to:family@example.org and cc:lee@example.org",
		"",
	]) {
		expect(conditionRule(readConditions(rule))).toBe(rule);
	}
	for (const rule of [
		'list:news.example or ((from:@sign.example or from:@notice.example) and subject:"please sign")',
		"subject:shipping and from:@shop.example or list:updates.example",
		'not subject:"weekly update"',
		'subject:" leading space"',
		"from:known or to:me",
	]) {
		const model = readConditions(rule);
		expect(model.rows).toEqual([{ field: "expression", value: rule }]);
		expect(conditionRule(model)).toBe(rule);
		model.rows.push({ field: "from", value: "lee@example.org" });
		expect(conditionRule(model)).toBe(`(${rule}) or from:lee@example.org`);
	}
});

it("explains rule-based sorting only when contextual AI is off", () => {
	const editor = new Function(
		"M",
		"h",
		"btn",
		`${ADMIN_JS.slice(
			ADMIN_JS.indexOf("function ruleEditor("),
			ADMIN_JS.indexOf("function splitView("),
		)};return ruleEditor({})`,
	);
	const render = (aiEnabled: boolean) =>
		JSON.stringify(
			editor(
				{ aiEnabled },
				(...args: unknown[]) => args,
				() => null,
			),
		);
	expect(render(false)).toContain("Use Match to add a rule");
	expect(render(true)).not.toContain("Contextual AI is off");
});

it("binds a browser settings approval to one mailbox change", async () => {
	await reset();
	const get = await browser();
	const key = await authenticator();
	const registration = await (await get("api/passkeys/options", {})).json<{ challenge: string }>();
	expect((await get("api/passkeys", await key.register(registration.challenge))).status).toBe(201);
	const set = (name: string, approval?: unknown) =>
		get("api/jmap", {
			methodCalls: [["Setting/set", { create: { new: { key: name, value: [] } } }, "0"]],
			approval,
		});
	const options = await set("server.routingRules");
	expect(options.status).toBe(202);
	const { approval } = await options.json<{ approval: { challenge: string } }>();
	expect((await set("server.smtpRoutes", await key.assert(approval.challenge))).status).toBe(403);
	const next = await (await set("server.routingRules")).json<{ approval: { challenge: string } }>();
	const signed = await key.assert(next.approval.challenge);
	expect((await set("server.routingRules", signed)).status).toBe(200);
	expect((await set("server.routingRules", signed)).status).toBe(403);
});
