// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { cloudflare, inventory, paths } from "./cloudflare.mjs";
import { cliTransport } from "./login.mjs";
import { digest, planFor, target } from "./plan.mjs";
import { apply, describe, verify } from "./run.mjs";

const template = JSON.parse(readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8"));
const args = {
	account: "a".repeat(32),
	domain: "example.org",
	address: "me@example.org",
	owner: "ops@example.net",
};
const gateway = "f00d0000-0000-4000-a000-000000000000";
const client = "client.example.org";

async function setup(extra = {}) {
	const t = target({ ...args, ...extra });
	const zone = "b".repeat(32);
	const p = paths(t, zone);
	const resources = Object.fromEntries(Object.values(p).map((k) => [k, []]));
	const team = "example.cloudflareaccess.com";
	const state = {
		ids: {},
		writes: [],
		saved: [],
		dns: [],
		routes: [],
		routing: true,
		private: true,
		flags: true,
		version: "v1",
	};
	const api = {
		async list(path) {
			if (path.startsWith("/zones?"))
				return [{ id: zone, name: t.domain, status: "active", account: { id: t.account } }];
			if (path.endsWith("/dns_records")) return state.dns;
			if (path.endsWith("/workers/routes")) return state.routes;
			if (path.endsWith("/devices/posture")) return [{ id: gateway, type: "gateway" }];
			if (path.endsWith("/email/sending/subdomains")) return [{ enabled: true, name: t.domain }];
			assert.ok(resources[path], path);
			return resources[path];
		},
		async get(path) {
			if (path.endsWith("/access/organizations"))
				return { auth_domain: team, allow_authenticate_via_warp: true };
			if (path.endsWith("/email/routing"))
				return { enabled: state.routing, status: state.routing ? "ready" : "disabled" };
			if (path.endsWith("/catch_all")) return { enabled: false };
			if (path.endsWith("/domains/managed")) return { enabled: !state.private };
			if (path.endsWith("/domains/custom")) return { domains: [] };
			if (path.endsWith("/subdomain")) return { enabled: false, previews_enabled: !state.flags };
			if (path.endsWith("/deployments"))
				return { deployments: [{ versions: [{ percentage: 100, version_id: state.version }] }] };
			if (path.endsWith(`/versions/${state.version}`))
				return { resources: { bindings: state.bindings } };
			if (path.endsWith("/schedules")) return { schedules: [{ cron: "*/5 * * * *" }] };
			if (path === `${p.queues}/${state.ids.ingest.id}`)
				return { consumers: [{ script_name: t.instance, dead_letter_queue: `${t.instance}-dlq` }] };
			assert.fail(path);
		},
		async create(path, body, method) {
			assert.equal(method, path === p.domains ? "PUT" : "POST");
			if (state.fail === path) throw new Error("interrupted");
			const id = String(state.writes.length + 1);
			const row = {
				...body,
				id,
				queue_id: id,
				aud: `aud-${id}`,
				creation_date: "2026-12-13",
				...(path === p.tokens ? { client_secret: "never-persist" } : {}),
			};
			state.writes.push(path);
			resources[path].push(row);
			return row;
		},
	};
	const request = async (url, o) => {
		assert.equal(o.redirect, "manual");
		if (state.exposed) return new Response(null, { status: 200 });
		if (url === state.override?.url) return new Response(null, { status: state.override.status });
		if (t.publicClient && new URL(url).hostname === client)
			return new Response(null, { status: url.endsWith("/.well-known/jmap") ? 401 : 404 });
		return Response.redirect(`https://${team}/cdn-cgi/access/login`, 302);
	};
	const deploy = async (cfg) => {
		state.writes.push(p.scripts);
		state.cfg = cfg;
		resources[p.scripts].push({ id: t.instance });
		state.bindings = [
			{ name: "INSTALL_KEY", type: "secret_text" },
			{ name: "BACKUP_HMAC_KEY", type: "secret_text" },
			{ name: "INSTALL_PLAN_ID", text: cfg.vars.INSTALL_PLAN_ID },
			{ name: "BLOBS", bucket_name: cfg.r2_buckets[0].bucket_name },
			{ name: "OAUTH_KV", namespace_id: cfg.kv_namespaces[0].id },
			{ name: "INGEST_QUEUE", queue_name: cfg.queues.producers[0].queue },
			...cfg.durable_objects.bindings,
			...(cfg.send_email || []),
		];
		if (state.ambiguous) throw new Error("deployment status unknown");
	};
	const plan = planFor(t, await inventory(api, t), { version: "fixture" });
	const approve = digest(plan).slice(0, 24);
	const save = async (ids) => {
		state.saved.push(JSON.stringify(ids));
	};
	const run = (opts = {}) =>
		apply({
			api,
			plan,
			ids: state.ids,
			template,
			options: { approve, ...opts },
			deploy,
			save,
			request,
		});
	const report = () => verify(plan, state.ids, api, request);
	const preview = async () => describe(plan, await inventory(api, t), state.ids);
	return { p, resources, state, preview, run, report };
}

test("requires an independent operator, unique hosts and explicit client policy", () => {
	for (const values of [
		{ owner: args.address },
		{ host: "elsewhere.example.net" },
		{ address: "user@example.net" },
		{ instance: "../alias" },
		{ "client-host": client },
		{ "client-host": "mail.example.org", "public-client": true },
		{ "client-host": client, "public-client": true, "gateway-check": gateway },
	])
		assert.throws(() => target({ ...args, ...values }));
});

test("Access precedes host attachment, private defaults and explicit routing cutover", async () => {
	const { p, state, resources, run, report, preview } = await setup({
		member: ["member@example.com"],
		"client-host": client,
		"gateway-check": gateway,
		devices: true,
		mcp: true,
		route: true,
		send: true,
	});
	assert.equal((await preview()).status, "ready");
	await assert.rejects(run({ approve: "no" }), /approval/);
	await assert.rejects(run({ cutover: args.address }), /separately approved/);
	assert.equal(state.writes.length, 0);
	assert.equal((await run()).status, "pending");
	assert.ok(state.writes.lastIndexOf(p.apps) < state.writes.indexOf(p.scripts));
	assert.ok(state.writes.indexOf(p.scripts) < state.writes.indexOf(p.domains));
	assert.ok(!state.writes.includes(p.rules));
	assert.ok(!state.saved.join("").includes("never-persist"));
	assert.equal(resources[p.tokens].length, 2);
	assert.equal(resources[p.apps].length, 4);
	const admin = resources[p.apps].find((row) => row.domain.endsWith("/admin"));
	assert.deepEqual(admin.policies, [{ id: state.ids.members.id, precedence: 1 }]);
	assert.equal(
		resources[p.policies].find((row) => row.id === state.ids.members.id).include.length,
		2,
	);
	assert.equal(state.cfg.vars.ACCESS_AUD, admin.aud);
	assert.equal(state.cfg.vars.CLIENT_ACCESS_AUD, state.ids.clients.aud);
	assert.equal(state.cfg.vars.SEND_ENABLED, "false");
	assert.equal(state.cfg.send_email[0].name, "EMAIL");
	assert.ok(!state.cfg.routes && !state.cfg.workers_dev && !state.cfg.preview_urls);
	assert.equal((await report()).status, "pending");
	assert.equal((await run({ cutover: args.address })).status, "applied");
	assert.deepEqual(resources[p.rules][0].actions, [{ type: "worker", value: ["courier"] }]);
	assert.equal((await run()).steps.length, 0);
	assert.equal(resources[p.rules].length, 1);
});

test("default plan has only a protected console and root, no mail or token mutations", async () => {
	const { p, state, resources, run } = await setup();
	assert.equal((await run()).status, "applied");
	assert.equal(resources[p.apps].length, 2);
	assert.equal(resources[p.tokens].length, 0);
	assert.equal(resources[p.rules].length, 0);
	assert.equal(state.cfg.send_email, undefined);
	assert.equal(state.cfg.vars.CLIENT_ORIGIN, "");
	assert.equal(state.cfg.vars.ACCESS_MCP_AUD, "");
});

test("only requested device builds get extra enrollment callbacks", async () => {
	for (const bad of [
		"https:",
		"http",
		"*.example",
		"org.one,org.two",
		"org.example:/oauth/callback",
	]) {
		assert.throws(() => target({ ...args, devices: true, "app-id": [bad] }), /--app-id/);
	}
	assert.throws(() => target({ ...args, "app-id": ["org.example.courier"] }), /--devices/);
	const { state, run } = await setup({
		devices: true,
		"app-id": ["org.example.z", "org.example.a", "org.example.z"],
	});
	await run();
	assert.equal(state.cfg.vars.COURIER_CALLBACK_SCHEMES, "org.example.a,org.example.z");
});

test("cannot implicitly expose the optional protocol hostname", async () => {
	const { state, run, report } = await setup({ "client-host": client, "public-client": true });
	await assert.rejects(run(), /--publish/);
	assert.equal(state.writes.length, 0);
	await run({ publish: client });
	assert.equal(state.cfg.vars.CLIENT_ACCESS_AUD, "");
	const result = await report();
	assert.equal(result.status, "pending");
	for (const id of ["edge.client-admin", "edge.client-webmail", "edge.client-webmail-js"]) {
		assert.deepEqual(
			result.steps.find((s) => s.id === id),
			{ id, status: "passed", http: 404 },
		);
	}
});

test("webmail needs Access and must stay off the public client host before cutover", async () => {
	const host = "inbox.example.org";
	const { p, state, resources, run, report } = await setup({
		host,
		"client-host": client,
		"public-client": true,
		route: true,
	});
	await run({ publish: client });
	const initial = await report();
	const guide = initial.steps.find((s) => s.id === "webmail");
	assert.equal(guide.status, "manual");
	assert.ok(guide.next.includes(`https://${host}/webmail/`));
	assert.match(guide.next, /Drafts/);
	for (const [id, path] of [
		["webmail", "/webmail/"],
		["webmail-js", "/webmail/app.js"],
	]) {
		assert.deepEqual(
			initial.steps.find((s) => s.id === `edge.${id}`),
			{
				id: `edge.${id}`,
				status: "passed",
				http: 302,
			},
		);
		for (const [origin, probe, status] of [
			[host, id, 200],
			[client, `client-${id}`, 401],
		]) {
			state.override = { url: `https://${origin}${path}`, status };
			const result = await report();
			assert.equal(result.status, "failed");
			assert.deepEqual(
				result.steps.filter((s) => s.status === "failed").map((s) => s.id),
				[`edge.${probe}`],
			);
			await assert.rejects(run({ publish: client, cutover: args.address }), /edge verification/);
		}
	}
	assert.equal(resources[p.rules].length, 0);
});

test("unowned resources, overlapping routes and changed mail DNS all block mutation", async () => {
	const { p, state, resources, preview, run } = await setup({ route: true });
	resources[p.queues].push({ queue_name: "courier-ingest" });
	resources[p.apps].push({ destinations: [{ uri: "*.example.org/admin/*" }] });
	resources[p.rules].push({ matchers: [{ value: args.address }] });
	state.dns.push({ name: "mail.example.org", type: "CNAME", content: "example.com" });
	state.dns.push({
		name: args.domain,
		type: "TXT",
		content: "v=spf1 include:private.example.net -all",
	});
	state.routes.push({ pattern: "*.example.org/*" });
	const out = await preview();
	assert.equal(out.status, "blocked");
	assert.ok(out.collisions.length >= 6);
	assert.ok(!JSON.stringify(out).includes("private.example.net"));
	await assert.rejects(run(), /overlapping/);
	assert.equal(state.writes.length, 0);
});

test("interrupted creation resumes after last checkpoint and refuses Access drift", async () => {
	const { p, state, resources, run, report } = await setup();
	state.fail = p.apps;
	await assert.rejects(run(), /interrupted/);
	assert.equal(state.saved.length, 5);
	state.fail = null;
	await run();
	assert.equal(resources[p.buckets].length, 1);
	resources[p.policies][0].include.push({ everyone: {} });
	assert.equal((await report()).status, "failed");
	await assert.rejects(run(), /drift of members/);
});

test("retains reviewed member changes only after activation and still checks the recovery login", async () => {
	const { p, state, resources, run, report } = await setup({ member: ["old@example.net"] });
	state.fail = p.domains;
	await assert.rejects(run(), /interrupted/);
	state.fail = null;
	const policy = resources[p.policies][0];
	const original = policy.include;
	const include = [args.owner, "new@example.net"].map((email) => ({ email: { email } }));
	policy.include = include;
	await assert.rejects(run(), /drift of members/);
	policy.include = original;
	await run();
	policy.include = include;
	assert.equal((await run()).steps.length, 0);
	assert.equal((await report()).status, "pending");
	assert.deepEqual(policy.include, include);
	for (const drift of [
		{ include: [include[1]] },
		{ include: [...include, { everyone: {} }] },
		{ include: [include[0], { email: { email: "invalid" } }] },
		{ require: [{ everyone: {} }] },
		{ exclude: [{ everyone: {} }] },
		{ app_count: 3 },
		{ approval_required: true },
		{ id: "different" },
	]) {
		resources[p.policies][0] = { ...policy, ...drift };
		assert.equal((await report()).status, "failed");
	}
});

test("never attaches a public bucket or a Worker with preview URLs", async () => {
	const { p, state, resources, run } = await setup();
	state.private = false;
	await assert.rejects(run(), /r2.dev/);
	assert.equal(resources[p.scripts].length, 0);
	state.private = true;
	state.flags = false;
	await assert.rejects(run(), /preview/);
	assert.equal(resources[p.domains].length, 0);
	state.flags = true;
	await run();
	assert.equal(resources[p.scripts].length, 1);
	state.version = "unreviewed";
	await assert.rejects(run(), /version changed/);
});

test("interrupted release requires a matching plan marker before resume", async () => {
	const { p, state, resources, run } = await setup();
	state.ambiguous = true;
	await assert.rejects(run(), /unknown/);
	const binding = state.bindings.find((b) => b.name === "INSTALL_PLAN_ID");
	binding.text = "other";
	await assert.rejects(run(), /plan marker/);
	assert.equal(resources[p.domains].length, 0);
	binding.text = state.cfg.vars.INSTALL_PLAN_ID;
	await run();
	assert.equal(resources[p.scripts].length, 1);
});

test("anonymous success at the edge always blocks cutover", async () => {
	const { p, state, resources, run, report } = await setup({ route: true });
	await run();
	state.exposed = true;
	assert.equal((await report()).status, "failed");
	await assert.rejects(run({ cutover: args.address }), /edge verification/);
	assert.equal(resources[p.rules].length, 0);
});

test("Cloudflare client paginates without logging API bodies and never follows redirects", async () => {
	const calls = [];
	const api = cloudflare("test", async (url, o) => {
		calls.push(url);
		assert.equal(o.redirect, "error");
		if (calls.length === 1)
			return Response.json({
				success: true,
				result: { buckets: [{ name: "first" }] },
				result_info: { cursor: "next" },
			});
		if (calls.length === 2)
			return Response.json({ success: true, result: { buckets: [{ name: "second" }] } });
		return Response.json(
			{ success: false, errors: [{ code: 123, message: "private" }] },
			{ status: 403 },
		);
	});
	assert.equal((await api.list("/buckets")).length, 2);
	assert.ok(calls[1].endsWith("?cursor=next"));
	await assert.rejects(
		api.get("/test"),
		(e) => /HTTP 403, code 123/.test(e.message) && !e.message.includes("private"),
	);
});

test("cf mode uses the selected zone and checks the resolved Access target before writes", async () => {
	const path = `/accounts/${args.account}/access/apps`;
	const calls = [];
	const api = cliTransport({ get: () => ({ other: true }) }, args.account, async (argv) => {
		calls.push(argv);
		if (argv.includes("--dry-run"))
			return { method: "POST", url: `https://api.cloudflare.com/client/v4${path}` };
		if (argv.includes("--body")) return { id: "app" };
		return argv.at(-1) === "1" ? Array.from({ length: 50 }, (_, i) => i) : [];
	});
	assert.equal((await api.list(`/zones/${"b".repeat(32)}/dns_records`)).length, 50);
	assert.ok(calls[0].includes("b".repeat(32)));
	assert.equal(calls.length, 2);
	assert.deepEqual(await api.create(path, { domain: "mail.example.org" }, "POST"), { id: "app" });
	assert.ok(calls[2].includes("--dry-run"));
	assert.ok(!calls[3].includes("--dry-run"));
	assert.deepEqual(await api.get("/workers"), { other: true });
});

test("cf refuses an implicit account change", async () => {
	let writes = 0;
	const api = cliTransport({}, args.account, async (argv) => {
		if (!argv.includes("--dry-run")) writes++;
		return {
			method: "POST",
			url: "https://api.cloudflare.com/client/v4/accounts/other/access/policies",
		};
	});
	await assert.rejects(
		api.create(`/accounts/${args.account}/access/policies`, {}, "POST"),
		/another target/,
	);
	assert.equal(writes, 0);
});

test("cf does not send pagination options to sending or posture list endpoints", async () => {
	const api = cliTransport({}, args.account, async (argv) => {
		assert.ok(!argv.includes("--page") && !argv.includes("--per-page"));
		return [{ enabled: true }];
	});
	assert.equal((await api.list(`/zones/${"b".repeat(32)}/email/sending/subdomains`)).length, 1);
	assert.equal((await api.list(`/accounts/${args.account}/devices/posture`)).length, 1);
});
