// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";

export class InstallError extends Error {}
export function check(condition, message) {
	if (!condition) throw new InstallError(message);
}

export function digest(value) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const hostname = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const label = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$|^[a-z]$/;

export function target(options) {
	const account = options.account;
	const domain = options.domain?.toLowerCase();
	const host = options.host?.toLowerCase() || `mail.${domain}`;
	const client = options["client-host"]?.toLowerCase() || "";
	const gateway = options["gateway-check"] || "";
	const publicClient = Boolean(options["public-client"]);
	const owner = options.owner?.toLowerCase();
	const address = options.address?.toLowerCase();
	const appIDs = [...new Set(options["app-id"] ?? [])].sort();
	check(
		(!appIDs.length || options.devices) &&
			appIDs.every((id) => id.length <= 130 && /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/.test(id)),
		"Use --devices with --app-id org.example.courier (lowercase, max 130 characters).",
	);
	const instance = options.instance || "courier";
	check(/^[a-f0-9]{32}$/.test(account || ""), "Choose --account <Cloudflare account ID>.");
	check(domain && hostname.test(domain), "Choose --domain <active Cloudflare zone>.");
	check(label.test(instance), "Use a lowercase --instance slug starting with a letter (max 32).");
	check(
		host !== client &&
			[host, client].filter(Boolean).every((h) => hostname.test(h) && h.endsWith(`.${domain}`)),
		"Use distinct hostnames within the selected zone.",
	);
	check(
		client ? publicClient !== Boolean(gateway) : !publicClient && !gateway,
		"Pair --client-host with either --gateway-check ID or --public-client.",
	);
	check(
		!gateway || /^[a-f0-9-]{36}$/i.test(gateway),
		"Choose an existing Gateway posture check UUID.",
	);
	check(
		address?.endsWith(`@${domain}`) &&
			label.test(address.split("@")[0]) &&
			address.split("@").length === 2,
		"Use --address name@domain with a lowercase mailbox slug in the selected zone.",
	);
	const members = [
		...new Set([owner, ...(options.member || []).map((m) => m.toLowerCase())]),
	].sort();
	check(
		members.every(
			(m) =>
				m &&
				/^[a-z0-9._+-]+@/i.test(m) &&
				m.split("@").length === 2 &&
				hostname.test(m.split("@")[1]),
		),
		"Enter --owner and optional repeated --member email addresses.",
	);
	check(
		!owner.endsWith(`@${domain}`) && !owner.endsWith(`.${domain}`),
		"Choose an independent --owner login outside the mail domain for recovery.",
	);
	return {
		account,
		domain,
		instance,
		host,
		owner,
		members,
		address,
		client,
		gateway,
		publicClient,
		mcp: !!options.mcp,
		devices: !!options.devices,
		...(appIDs.length ? { appIDs } : {}),
		send: !!options.send,
		route: !!options.route,
	};
}

export function planFor(t, live, release) {
	return { schema: 1, target: t, zone: live.zone, team: live.team, release, mail: live.mail };
}

// Only named, explicitly planned resources. No update or delete operations.
export function operations(plan) {
	const t = plan.target;
	const n = t.instance;
	const result = [];
	const add = (key, kind, name, body) => result.push({ key, kind, name, body });
	add("blobs", "buckets", `${n}-blobs`, () => ({ name: `${n}-blobs` }));
	for (const key of ["dlq", "ingest"])
		add(key, "queues", `${n}-${key}`, () => ({ queue_name: `${n}-${key}` }));
	add("oauth", "kv", `${n}-oauth`, () => ({ title: `${n}-oauth` }));
	const humans = t.members.map((email) => ({ email: { email } }));
	const policy = (key, body) => {
		const name = `${n} ${key}`;
		add(key, "policies", name, (s) => ({ name, ...body(s) }));
	};
	policy("members", () => ({ decision: "allow", include: humans }));
	if (t.gateway)
		policy("enrolled", () => ({
			decision: "allow",
			include: humans,
			require: [{ device_posture: { integration_uid: t.gateway } }],
		}));
	if (t.devices)
		for (const key of t.mcp ? ["devices", "agents"] : ["devices"]) {
			const name = `${n} ${key} unused seed`;
			// Access requires a nonempty include list. Never retain or distribute this seed secret.
			add(`${key}Seed`, "tokens", name, () => ({ name, duration: "8760h" }));
			policy(key, (s) => ({
				decision: "non_identity",
				include: [{ service_token: { token_id: s[`${key}Seed`].id } }],
			}));
		}
	const app = (key, domain, policies, extra = {}) => {
		add(key, "apps", domain, (s) => ({
			name: `${n} ${key}`,
			domain,
			type: "self_hosted",
			destinations: [{ type: "public", uri: domain }],
			policies: policies.map((p, i) => ({ id: s[p].id, precedence: i + 1 })),
			session_duration: "24h",
			...extra,
		}));
	};
	app("root", t.host, t.devices ? ["devices", "members"] : ["members"]);
	app("admin", `${t.host}/admin`, ["members"]);
	if (t.mcp)
		app("mcp", `${t.host}/mcp`, t.devices ? ["agents", "members"] : ["members"], {
			oauth_configuration: {
				enabled: true,
				dynamic_client_registration: {
					enabled: true,
					allow_any_on_localhost: true,
					allow_any_on_loopback: true,
					allowed_uris: [
						"https://claude.ai/api/mcp/auth_callback",
						"https://claude.com/api/mcp/auth_callback",
						"https://chatgpt.com/connector_platform_oauth_redirect",
					],
				},
			},
		});
	if (t.gateway) app("clients", t.client, ["enrolled"], { allow_authenticate_via_warp: true });
	add("worker", "scripts", n);
	for (const [key, host] of [
		["origin", t.host],
		["protocols", t.client],
	])
		if (host) {
			add(key, "domains", host, () => ({
				hostname: host,
				service: n,
				environment: "production",
				zone_id: plan.zone,
			}));
		}
	if (t.route)
		add("mailbox", "rules", t.address, () => ({
			name: `${n} mailbox`,
			enabled: true,
			matchers: [{ field: "to", type: "literal", value: t.address }],
			actions: [{ type: "worker", value: [n] }],
		}));
	return result;
}

export function configuration(template, plan, ids) {
	const t = plan.target;
	const cfg = structuredClone(template);
	check(
		cfg.main === "src/index.ts" &&
			!cfg.routes &&
			!cfg.route &&
			!cfg.addresses &&
			!cfg.services &&
			!cfg.ai &&
			!cfg.send_email,
		"Restore the neutral Wrangler template before installing.",
	);
	cfg.name = t.instance;
	cfg.main = "../src/index.ts";
	cfg.$schema = "../node_modules/wrangler/config-schema.json";
	cfg.account_id = t.account;
	cfg.workers_dev = false;
	cfg.preview_urls = false;
	cfg.kv_namespaces = [{ binding: "OAUTH_KV", id: ids.oauth.id }];
	cfg.r2_buckets = [{ binding: "BLOBS", bucket_name: ids.blobs.id }];
	cfg.queues.producers[0].queue = `${t.instance}-ingest`;
	cfg.queues.consumers[0].queue = `${t.instance}-ingest`;
	cfg.queues.consumers[0].dead_letter_queue = `${t.instance}-dlq`;
	if (t.send) cfg.send_email = [{ name: "EMAIL" }];
	Object.assign(cfg.vars, {
		INSTANCE_ID: t.instance,
		INSTALL_OWNER: t.owner,
		INSTALL_PLAN_ID: digest(plan),
		OPERATING_MODE: "household",
		PRIMARY_DOMAIN: t.domain,
		ACCOUNT_ID: t.address.split("@")[0],
		PUBLIC_ORIGIN: `https://${t.host}`,
		CLIENT_ORIGIN: t.client ? `https://${t.client}` : "",
		CLIENT_ACCESS_AUD: ids.clients?.aud || "",
		ACCESS_TEAM_DOMAIN: plan.team,
		ACCESS_AUD: ids.admin.aud,
		ACCESS_ROOT_AUD: ids.root.aud,
		ACCESS_MCP_AUD: ids.mcp?.aud || "",
		CF_ACCOUNT_ID: t.account,
		CF_ACCESS_DEVICE_POLICY_ID: ids.devices?.id || "",
		...(t.appIDs?.length ? { COURIER_CALLBACK_SCHEMES: t.appIDs.join(",") } : {}),
		CF_ACCESS_AGENT_POLICY_ID: ids.agents?.id || "",
		CF_ACCESS_MCP_APP_ID: ids.mcp?.id || "",
		ALLOWED_SENDERS: t.address,
		SEND_ENABLED: "false",
		SEMANTIC_AI_ENABLED: "false",
		SHADOW_FORWARD_TO: "",
		FEEDBACK_REPO: "",
	});
	return cfg;
}
