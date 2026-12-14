// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { cloudflare } from "./cloudflare.mjs";
import { check } from "./plan.mjs";

// Only commands supported by cf. The Workers APIs and deployment still use
// Wrangler's login. Both tools must be authorized for the selected account.
const cmds = {
	"/access/organizations": ["zero-trust organization get"],
	"/access/apps": ["zero-trust access applications list", "zero-trust access applications create"],
	"/access/policies": ["zero-trust access policies list", "zero-trust access policies create"],
	"/access/service_tokens": [
		"zero-trust access service-tokens list",
		"zero-trust access service-tokens create",
	],
	"/devices/posture": ["zero-trust devices posture rules list"],
	"/dns_records": ["dns records list"],
	"/email/routing": ["email-routing settings get"],
	"/email/routing/rules": ["email-routing rules list-account", "email-routing rules create"],
	"/email/routing/rules/catch_all": ["email-routing rules catch-all get"],
	"/email/sending/subdomains": ["email-sending subdomains list"],
};

function command(exe, args, env, message) {
	const child = spawnSync(exe, args, {
		encoding: "utf8",
		env,
		stdio: ["ignore", "pipe", "ignore"],
		maxBuffer: 16 * 1024 * 1024,
		timeout: 45000,
	});
	check(child.status === 0, message);
	return JSON.parse(child.stdout);
}

export function cliTransport(api, account, invoke) {
	function select(path, create = false) {
		const match = /^\/(accounts|zones)\/([0-9a-f]{32})(\/.*)$/.exec(path);
		if (!match || !Object.hasOwn(cmds, match[3])) return null;
		const [, kind, id, endpoint] = match;
		check(kind === "zones" || id === account, "Selected account differs from the request.");
		const cmd = cmds[endpoint][create ? 1 : 0];
		check(cmd, "Unsupported cf operation.");
		return { args: [...cmd.split(" "), ...(kind === "zones" ? ["--zone", id] : [])], endpoint };
	}
	return {
		async get(path) {
			const spec = select(path);
			return spec ? invoke(spec.args) : api.get(path);
		},
		async list(path) {
			const spec = select(path);
			if (!spec) return api.list(path);
			const out = [];
			const paging = !["/devices/posture", "/email/sending/subdomains"].includes(spec.endpoint);
			for (let page = 1; page <= 500; page++) {
				const rows = await invoke([
					...spec.args,
					...(paging ? ["--per-page", "50", "--page", String(page)] : []),
				]);
				check(Array.isArray(rows), "Expected a JSON list from cf.");
				out.push(...rows);
				if (!paging || rows.length < 50) return out;
			}
			check(false, "Cannot confirm full cf inventory.");
		},
		async create(path, body, method) {
			const spec = select(path, true);
			if (!spec) return api.create(path, body, method);
			check(method === "POST", "Unexpected cf operation.");
			// Confirm cf's resolved target before submitting a write.
			const args = [...spec.args, "--body", JSON.stringify(body)];
			const preview = await invoke([...args, "--dry-run"]);
			check(
				preview.method === method && preview.url === `https://api.cloudflare.com/client/v4${path}`,
				"cf selected another target. Check login, account and zone.",
			);
			return invoke(args);
		},
	};
}

export function login(root, account, useCli) {
	if (!useCli) return cloudflare(process.env.CLOUDFLARE_API_TOKEN);
	check(!process.env.CLOUDFLARE_API_TOKEN, "Unset CLOUDFLARE_API_TOKEN before using --cf.");
	const env = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		CI: "true",
		CLOUDFLARE_ACCOUNT_ID: account,
		WRANGLER_SEND_METRICS: "false",
		WRANGLER_WRITE_LOGS: "false",
	};
	const message = "Run wrangler login for this account or use a scoped API token without --cf.";
	const auth = command(
		process.execPath,
		[join(root, "node_modules/wrangler/bin/wrangler.js"), "auth", "token", "--json"],
		env,
		message,
	);
	check(auth.type === "oauth" && auth.token, message);
	return cliTransport(cloudflare(auth.token), account, (args) =>
		command(
			"cf",
			args,
			env,
			`cf ${args.slice(0, 3).join(" ")} failed. Check cf auth whoami and permissions. Inspect state before resuming.`,
		),
	);
}
