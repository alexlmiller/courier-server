// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";

// The account token template covers account-wide permissions only. The operator
// selects the individual policies in Cloudflare before creating the token.
export function accessSetup(env: Env) {
	const policies = ["members"];
	if (env.CF_ACCESS_DEVICE_POLICY_ID) policies.push("devices");
	if (env.CF_ACCESS_AGENT_POLICY_ID) policies.push("agents");
	const permissions = [{ key: "2dd44e425a914fb98f8d1ddbbcd66915", type: "read" }];
	if (policies.length > 1)
		permissions.push({ key: "a1c0fec57cf94af79479a6d827fa518c", type: "edit" });
	const url = new URL("https://dash.cloudflare.com/?to=/:account/api-tokens");
	url.searchParams.set("permissionGroupKeys", JSON.stringify(permissions));
	url.searchParams.set("name", "Courier");
	return { template: url.href, policies: policies.map((name) => `${env.INSTANCE_ID} ${name}`) };
}

// Only the installer's shared human Allow policy. Never change the WARP,
// device or agent policies, or turn a customized rule set into an email list.
const email = z.email().toLowerCase();
const empty = z.array(z.never()).nullish();
const off = z.literal(false).nullish();
const members = z.strictObject({
	id: z.guid(),
	uid: z.string().optional(),
	name: z.string(),
	account_id: z.string().optional(),
	created_at: z.string().optional(),
	updated_at: z.string(),
	app_count: z.number(),
	reusable: z.literal(true),
	session_duration: z
		.string()
		.regex(/^(?:[0-9]+[hms])+$/)
		.nullish(),
	decision: z.literal("allow"),
	include: z.array(z.strictObject({ email: z.strictObject({ email }) })).min(1),
	require: empty,
	exclude: empty,
	approval_groups: empty,
	approval_required: off,
	isolation_required: off,
	purpose_justification_required: off,
});
const application = z
	.array(
		z.object({
			type: z.literal("self_hosted"),
			aud: z.string(),
			name: z.string(),
			domain: z.string(),
			destinations: z.array(z.object({ type: z.literal("public"), uri: z.string() })).optional(),
			self_hosted_domains: z.array(z.string()).optional(),
			policies: z.array(z.object({ id: z.guid() })),
		}),
	)
	.length(1);

function check(ok: unknown): asserts ok {
	if (!ok)
		throw new Error(
			"Access configuration changed. Review Courier’s apps and members policy in Cloudflare.",
		);
}

async function api(env: Env, request: typeof fetch, path: string, body?: unknown) {
	const url = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/access/${path}`;
	const resource = path.startsWith("apps?") ? "applications" : "the members policy";
	let response: Response;
	try {
		response = await request(url, {
			method: body ? "PUT" : "GET",
			headers: {
				Authorization: `Bearer ${env.CF_ACCESS_PROVISION_TOKEN?.trim()}`,
				"Content-Type": "application/json",
			},
			...(body ? { body: JSON.stringify(body) } : {}),
			redirect: "manual",
			signal: AbortSignal.timeout(10000),
		});
	} catch {
		throw new Error(
			`Access request failed while contacting Cloudflare for ${resource}. Try again.`,
		);
	}
	// Never follow a redirect or relay a provider message to admin or MCP.
	if (response.status === 401 || response.status === 403)
		throw new Error(
			`Access denied for ${resource}. Check the provisioning token’s permissions and expiry in Cloudflare.`,
		);
	if (!response.ok)
		throw new Error(`Access request failed for ${resource} (HTTP ${response.status}).`);
	const data = await response.json<{ success: boolean; result: unknown }>().catch(() => null);
	if (data?.success !== true)
		throw new Error(`Access returned an invalid response for ${resource}.`);
	return data.result;
}

async function attachedPolicies(env: Env, request: typeof fetch, name: string, aud: string) {
	check(aud);
	const result = application.safeParse(
		await api(env, request, `apps?aud=${encodeURIComponent(aud)}`),
	);
	check(result.success);
	const app = result.data[0];
	check(app);
	const domain = new URL(env.PUBLIC_ORIGIN).host + (name === "root" ? "" : `/${name}`);
	check(
		app.name === `${env.INSTANCE_ID} ${name}` &&
			app.aud === aud &&
			app.domain === domain &&
			!app.destinations?.some((d) => d.uri !== domain) &&
			!app.self_hosted_domains?.some((d) => d !== domain),
	);
	return app.policies.map((p) => p.id);
}

async function compare(env: Env, logins: string[], request: typeof fetch) {
	const desired = z.array(email).safeParse(logins);
	check(desired.success && desired.data.includes(env.INSTALL_OWNER.toLowerCase()));
	const target = [...new Set(desired.data)].sort();
	// Resolve by the existing audience bindings, including on installs predating sync.
	const [admin, root, mcp] = await Promise.all([
		attachedPolicies(env, request, "admin", env.ACCESS_AUD),
		attachedPolicies(env, request, "root", env.ACCESS_ROOT_AUD),
		env.ACCESS_MCP_AUD ? attachedPolicies(env, request, "mcp", env.ACCESS_MCP_AUD) : null,
	]);
	const id = admin[0];
	check(id && admin.length === 1);
	const matches = (ids: string[], service: string) =>
		ids.includes(id) &&
		(service ? service !== id && ids.length === 2 && ids.includes(service) : ids.length === 1);
	check(
		matches(root, env.CF_ACCESS_DEVICE_POLICY_ID) &&
			(!mcp || matches(mcp, env.CF_ACCESS_AGENT_POLICY_ID)),
	);
	const result = members.safeParse(await api(env, request, `policies/${id}`));
	check(result.success);
	const policy = result.data;
	check(
		policy.id === id &&
			policy.name === `${env.INSTANCE_ID} members` &&
			(!policy.account_id || policy.account_id === env.CF_ACCOUNT_ID) &&
			policy.app_count === (mcp ? 3 : 2),
	);
	const current = policy.include.map((rule) => rule.email.email).sort();
	check(new Set(current).size === current.length);
	const version = new TextEncoder().encode(
		JSON.stringify([id, policy.updated_at, policy.session_duration, current]),
	);
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", version));
	const preview = {
		configured: true,
		current,
		add: target.filter((login) => !current.includes(login)),
		remove: current.filter((login) => !target.includes(login)),
		revision: Array.from(hash, (x) => x.toString(16).padStart(2, "0")).join(""),
	};
	return { preview, policy, target };
}

function configured(env: Env) {
	return !!(env.CF_ACCESS_PROVISION_TOKEN?.trim() && /^[a-f0-9]{32}$/i.test(env.CF_ACCOUNT_ID));
}

export async function accessPreview(env: Env, logins: string[], request: typeof fetch = fetch) {
	if (!configured(env))
		return { configured: false, current: [], add: [], remove: [], revision: "" };
	return (await compare(env, logins, request)).preview;
}

type Change = { add: string[]; remove: string[]; revision: string };
export function accessMatches(preview: Awaited<ReturnType<typeof accessPreview>>, change: Change) {
	return (
		preview.configured &&
		preview.revision === change.revision &&
		preview.add.length + preview.remove.length > 0 &&
		JSON.stringify([preview.add, preview.remove]) === JSON.stringify([change.add, change.remove])
	);
}

export async function applyAccess(
	env: Env,
	logins: string[],
	change: Change,
	request: typeof fetch = fetch,
) {
	check(configured(env));
	const { preview, policy, target } = await compare(env, logins, request);
	if (!accessMatches(preview, change))
		throw new Error("Access membership changed. Refresh and review the changes.");
	try {
		await api(env, request, `policies/${policy.id}`, {
			name: policy.name,
			decision: policy.decision,
			...(policy.session_duration ? { session_duration: policy.session_duration } : {}),
			include: target.map((email) => ({ email: { email } })),
		});
		const after = await compare(env, logins, request);
		check(
			after.policy.id === policy.id &&
				after.policy.session_duration === policy.session_duration &&
				!after.preview.add.length &&
				!after.preview.remove.length,
		);
	} catch {
		throw new Error(
			"Access update unconfirmed. Check the members policy in Cloudflare before trying again.",
		);
	}
}
