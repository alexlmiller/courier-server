// SPDX-License-Identifier: AGPL-3.0-only
import { check, digest, InstallError } from "./plan.mjs";

// Keep provider response bodies out of user-facing errors and progress files.
// A service-token create response contains a one-time secret.
export function cloudflare(token, request = fetch) {
	check(token, "Set CLOUDFLARE_API_TOKEN locally. See docs/install.md for scopes.");
	async function call(path, method = "GET", body) {
		let res;
		try {
			res = await request(`https://api.cloudflare.com/client/v4${path}`, {
				method,
				headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
				body: body ? JSON.stringify(body) : undefined,
				redirect: "error",
				signal: AbortSignal.timeout(30_000),
			});
		} catch {
			throw new InstallError(
				"Cloudflare request interrupted during " +
					method +
					" " +
					path.split("?")[0] +
					". Check status before resuming.",
			);
		}
		const json = await res.json().catch(() => null);
		const code = Number(json?.errors?.[0]?.code);
		check(
			res.ok && json?.success === true && json.result != null,
			method +
				" " +
				path.split("?")[0] +
				" failed (HTTP " +
				res.status +
				(code ? `, code ${code}` : "") +
				"). Check account, permissions and provisioning in docs/install.md.",
		);
		return json;
	}
	async function list(path) {
		const out = [];
		const url = new URL(path, "https://api.cloudflare.com");
		for (let page = 1; page <= 500; page++) {
			const { result, result_info } = await call(url.pathname + url.search);
			const info = result_info || {};
			const rows = Array.isArray(result) ? result : result.buckets;
			check(Array.isArray(rows), `Unexpected Cloudflare list format for ${url.pathname}`);
			out.push(...rows);
			const cursor = info.cursor || info.cursors?.after;
			if (cursor) url.searchParams.set("cursor", cursor);
			else if (info.total_pages > page || info.total_count > out.length) {
				check(rows.length, `Incomplete inventory for ${url.pathname}`);
				url.searchParams.set("page", String(page + 1));
			} else return out;
		}
		throw new InstallError(`Cannot confirm the full inventory for ${url.pathname}`);
	}
	return {
		get: async (path) => (await call(path)).result,
		list,
		create: async (path, body, method) => (await call(path, method || "POST", body)).result,
	};
}

export function paths(t, zone) {
	const a = `/accounts/${t.account}`;
	return {
		buckets: `${a}/r2/buckets`,
		queues: `${a}/queues`,
		kv: `${a}/storage/kv/namespaces`,
		tokens: `${a}/access/service_tokens`,
		policies: `${a}/access/policies`,
		apps: `${a}/access/apps`,
		scripts: `${a}/workers/scripts`,
		domains: `${a}/workers/domains`,
		rules: `/zones/${zone}/email/routing/rules`,
	};
}

function touches(pattern, host) {
	const name = pattern
		?.replace(/^https?:\/\//, "")
		.split("/")[0]
		?.toLowerCase();
	return (
		name === host ||
		(name?.includes("*") &&
			new RegExp(`^${name.replace(/[.+?^$(){}|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`).test(
				host,
			))
	);
}

export async function inventory(api, t) {
	const a = `/accounts/${t.account}`;
	const zones = await api.list(`/zones?name=${t.domain}&account.id=${t.account}`);
	const zone = zones.find(
		(z) => z.name === t.domain && z.status === "active" && z.account?.id === t.account,
	)?.id;
	check(
		zone,
		"Select an active Cloudflare zone in the specified account. Confirm Zone Read permission.",
	);
	const z = `/zones/${zone}`;
	const org = await api.get(`${a}/access/organizations`);
	check(
		/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(org.auth_domain),
		"Create a Zero Trust team and configure an external login provider.",
	);
	if (t.gateway) {
		check(
			org.allow_authenticate_via_warp,
			"Enable Cloudflare One Client authentication in Zero Trust before selecting --gateway-check.",
		);
		const rules = await api.list(`${a}/devices/posture`);
		check(
			rules.some((r) => r.id === t.gateway && r.type === "gateway"),
			"Choose the Gateway posture check for this Zero Trust team.",
		);
	}
	const hosts = [t.host, t.client].filter(Boolean);
	const pathsByKind = paths(t, zone);
	const resources = {};
	for (const [kind, path] of Object.entries(pathsByKind)) {
		if (kind === "tokens" && !t.devices) resources[kind] = [];
		else if (kind === "rules") resources.rules = [];
		else resources[kind] = await api.list(path);
	}
	// Only emit DNS data relevant to mail. Keep credentials, private routing targets
	// and unrelated TXT records out of the plan.
	const dns = await api.list(`${z}/dns_records`);
	const records = dns.filter(
		(d) =>
			(d.name === t.domain &&
				(d.type === "MX" || (d.type === "TXT" && /^"?v=spf1/i.test(d.content)))) ||
			((d.type === "TXT" || d.type === "CNAME") &&
				(d.name === `_dmarc.${t.domain}` || d.name.endsWith(`._domainkey.${t.domain}`))),
	);
	const routing = await api.get(`${z}/email/routing`);
	let catchall;
	if (routing.enabled) {
		resources.rules = await api.list(pathsByKind.rules);
		catchall = await api.get(`${pathsByKind.rules}/catch_all`);
	}
	let sending = false;
	if (t.send) {
		const senders = await api.list(`${z}/email/sending/subdomains`);
		sending = senders.some((r) => r.enabled && r.name === t.domain);
	}
	const mail = {
		records: records
			.map((d) => [
				d.type,
				d.name,
				d.type === "MX" ? d.content : digest(d.content).slice(0, 12),
				d.priority || 0,
			])
			.sort(),
		routing: routing.enabled && routing.status === "ready",
		catchall: !!catchall?.enabled,
		catchallFingerprint: catchall?.enabled ? digest(catchall.actions) : null,
		catchallActions: catchall?.enabled ? catchall.actions.map((a) => a.type) : [],
		sending,
	};
	const routes = await api.list(`${z}/workers/routes`);
	const collisions = hosts.filter((h) => routes.some((r) => touches(r.pattern, h)));
	const occupied = hosts.filter((h) => dns.some((d) => d.name === h));
	return { zone, team: org.auth_domain, resources, mail, collisions, occupied };
}

function appDomains(row) {
	return [
		...new Set(
			[
				row.domain,
				...(row.self_hosted_domains || []),
				...(row.destinations || []).map((d) => d.uri),
			].filter(Boolean),
		),
	];
}

export function matching(resource, op) {
	switch (op.kind) {
		case "scripts":
			return resource.id === op.name;
		case "buckets":
		case "tokens":
		case "policies":
			return resource.name === op.name;
		case "kv":
			return resource.title === op.name;
		case "queues":
			return resource.queue_name === op.name;
		case "domains":
			return resource.hostname === op.name;
		case "apps":
			return appDomains(resource).includes(op.name);
		case "rules":
			return resource.matchers?.some((m) => m.value?.toLowerCase() === op.name);
		default:
			return false;
	}
}

export function identity(op, row) {
	const id = op.kind === "buckets" ? row.name : op.kind === "queues" ? row.queue_id : row.id;
	check(
		id && typeof id === "string",
		`Cloudflare did not return an ID for ${op.key}. Inspect the resource before retrying.`,
	);
	if (op.kind === "apps") check(row.aud, `Missing Access audience for ${op.key}`);
	return {
		id,
		...(op.kind === "apps" ? { aud: row.aud } : {}),
		...(op.kind === "buckets" ? { created: row.creation_date } : {}),
	};
}

function sameRules(actual, expected, dynamic = false) {
	const canon = (x) =>
		Array.isArray(x)
			? x.map(canon).sort()
			: x && typeof x === "object"
				? Object.entries(x)
						.sort()
						.map(([k, v]) => [k, canon(v)])
				: x;
	if (dynamic && actual?.every((r) => r.service_token?.token_id && Object.keys(r).length === 1)) {
		return expected.every((e) =>
			actual.some((a) => a.service_token.token_id === e.service_token.token_id),
		);
	}
	return digest(canon(actual || [])) === digest(canon(expected || []));
}

// After activation the directory manages the human email list. Never put
// the install plan's initial invitations back, or accept extra selectors.
function managedMembers(row, owner, ids) {
	const includes = row.include;
	return (
		Array.isArray(includes) &&
		includes.length > 0 &&
		includes.every(
			(r) =>
				typeof r?.email?.email === "string" &&
				/^[^\s@]+@[^\s@]+$/.test(r.email.email) &&
				Object.keys(r).length === 1 &&
				Object.keys(r.email).length === 1,
		) &&
		includes.some((r) => r.email.email.toLowerCase() === owner) &&
		(row.app_count === undefined || row.app_count === (ids.mcp ? 3 : 2)) &&
		row.reusable !== false &&
		!row.approval_required &&
		!row.purpose_justification_required &&
		!row.isolation_required &&
		!row.mfa_config
	);
}

export function unchanged(op, row, ids, owner) {
	const saved = ids[op.key];
	const found = identity(op, row);
	if (saved.id !== found.id || saved.aud !== found.aud || saved.created !== found.created)
		return false;
	const desired = op.body?.(ids);
	switch (op.kind) {
		case "apps":
			return (
				row.type === "self_hosted" &&
				appDomains(row).every((d) => d === op.name) &&
				sameRules(
					row.policies?.map((p) => p.id),
					desired.policies.map((p) => p.id),
				) &&
				(!desired.oauth_configuration ||
					(row.oauth_configuration?.enabled === true &&
						sameRules(
							row.oauth_configuration.dynamic_client_registration?.allowed_uris,
							desired.oauth_configuration.dynamic_client_registration.allowed_uris,
						))) &&
				(!desired.allow_authenticate_via_warp || row.allow_authenticate_via_warp === true)
			);
		case "policies":
			return (
				row.decision === desired.decision &&
				(op.key === "members" && ids.origin
					? managedMembers(row, owner, ids)
					: sameRules(
							row.include,
							desired.include,
							row.decision === "non_identity" && !!ids.worker,
						)) &&
				sameRules(row.require, desired.require) &&
				!row.exclude?.length
			);
		case "domains":
			return (
				row.service === desired.service && row.zone_id === desired.zone_id && row.enabled !== false
			);
		case "rules":
			return (
				row.enabled &&
				sameRules(row.actions, desired.actions) &&
				sameRules(row.matchers, desired.matchers)
			);
		default:
			return true;
	}
}

export function inspect(plan, ops, live, ids) {
	const t = plan.target;
	const collisions = [];
	if (plan.team !== live.team || plan.zone !== live.zone || digest(plan.mail) !== digest(live.mail))
		collisions.push("Provider, mail DNS or route prerequisites changed. Review a new plan.");
	if (t.route && !live.mail.routing)
		collisions.push(
			"An exact rule requires Email Routing in ready state. Plan without --route to keep existing MX.",
		);
	if (t.send && !live.mail.sending)
		collisions.push("Complete Email Sending onboarding for the domain, or omit --send.");
	if (live.collisions.length)
		collisions.push(
			`An existing Worker route matches ${live.collisions.join(", ")}. Choose unused hosts.`,
		);
	const reserved = ops.filter((o) => o.kind === "apps").map((o) => o.name);
	for (const row of live.resources.apps)
		for (const d of appDomains(row)) {
			if ([t.host, t.client].filter(Boolean).some((h) => touches(d, h)) && !reserved.includes(d))
				collisions.push("An overlapping Access application exists. Review its destinations.");
		}
	const steps = ops.map((op) => {
		const found = live.resources[op.kind].filter((r) => matching(r, op));
		const taken = op.kind === "domains" && live.occupied.includes(op.name);
		const status = ids[op.key]
			? found.length === 1 && unchanged(op, found[0], ids, t.owner)
				? "retain"
				: "conflict"
			: found.length || taken
				? "conflict"
				: "create";
		if (status === "conflict")
			collisions.push(`Check ownership or drift of ${op.key} (${op.name}). No automatic adoption.`);
		return {
			id: op.key,
			target: op.name,
			status,
			...(ids[op.key] ? { resource: ids[op.key].id } : {}),
		};
	});
	if (
		t.devices &&
		live.resources.tokens.length +
			steps.filter((s) => s.id.endsWith("Seed") && s.status === "create").length >=
			50
	)
		collisions.push("Check service-token quota and reserve room for devices.");
	return { steps, collisions };
}

export async function checkStorage(api, plan) {
	const base = `${paths(plan.target, plan.zone).buckets}/${plan.target.instance}-blobs/domains/`;
	const managed = await api.get(`${base}managed`);
	const custom = await api.get(`${base}custom`);
	check(
		managed.enabled === false && Array.isArray(custom.domains) && custom.domains.length === 0,
		"Disable r2.dev and custom bucket domains before storing mail.",
	);
}

export async function checkWorker(api, plan, ids) {
	const t = plan.target;
	const base = `${paths(t, plan.zone).scripts}/${t.instance}`;
	const flags = await api.get(`${base}/subdomain`);
	check(
		flags.enabled === false && flags.previews_enabled === false,
		"Disable workers.dev and Worker preview URLs before attaching any host.",
	);
	const current = (await api.get(`${base}/deployments`)).deployments?.[0]?.versions;
	check(
		current?.length === 1 && current[0].percentage === 100 && current[0].version_id,
		"Expected one fully deployed Worker version.",
	);
	const version = current[0].version_id;
	const cfg = (await api.get(`${base}/versions/${version}`)).resources;
	const binding = (name) => cfg?.bindings?.find((b) => b.name === name);
	check(
		["INSTALL_KEY", "BACKUP_HMAC_KEY"].every((name) => binding(name)?.type === "secret_text") &&
			binding("INSTALL_PLAN_ID")?.text === digest(plan) &&
			binding("BLOBS")?.bucket_name === ids.blobs.id &&
			binding("OAUTH_KV")?.namespace_id === ids.oauth.id &&
			binding("ACCOUNT")?.class_name === "AccountDO" &&
			binding("DIRECTORY")?.class_name === "DirectoryDO" &&
			binding("INGEST_QUEUE")?.queue_name === `${t.instance}-ingest` &&
			!!binding("EMAIL") === t.send,
		"Verify Worker bindings and the plan marker before attaching a hostname.",
	);
	const { schedules } = await api.get(`${base}/schedules`);
	check(
		schedules?.length === 1 && schedules[0].cron === "*/5 * * * *",
		"Check Worker cron scheduling.",
	);
	const { consumers } = await api.get(`${paths(t, plan.zone).queues}/${ids.ingest.id}`);
	const consumer = consumers?.[0];
	check(
		consumers?.length === 1 &&
			(consumer.script_name || consumer.script || consumer.service) === t.instance &&
			consumer.dead_letter_queue === `${t.instance}-dlq`,
		"Check ingest queue and dead letter consumer settings.",
	);
	return { id: t.instance, version };
}
