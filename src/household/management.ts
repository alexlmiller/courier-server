// SPDX-License-Identifier: AGPL-3.0-only

import { Hono } from "hono";
import {
	canProvisionAccess,
	canProvisionAgentKeys,
	canRevokeMcpSessions,
	revokeMcpSessions,
	selfBuildIDs,
} from "../access-provision";
import { accountStub, namedStub, suspensionStub } from "../account/stub";
import { googleSetup } from "../admin/google";
import { CAP_CORE, CAP_SETTINGS } from "../jmap/protocol";
import { cleanupSuspension, liveGrantIds } from "../mcp/oauth";
import type { AssertionInput } from "../passkeys";
import { required } from "../util/required";
import { accessMatches, accessPreview, accessSetup, applyAccess } from "./access-members";
import {
	action,
	actionScope,
	activeLogins,
	available,
	type Change,
	directory,
	household,
	id,
	preferences,
	type Session,
	secretKey,
} from "./model";
import { mailbox } from "./runtime";
import { html, script, style } from "./ui";

const secured = {
	"cache-control": "no-store",
	"content-security-policy":
		"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
};
const subject = (c: Change) => `household:${JSON.stringify(c)}`;
function human(env: Env) {
	if (!env.HOUSEHOLD || env.HOUSEHOLD.app || env.HOUSEHOLD.agent || env.HOUSEHOLD.device)
		throw new Error("Sign in first");
	return env.HOUSEHOLD;
}
type Overview = Awaited<ReturnType<ReturnType<typeof directory>["overview"]>>;
type Scope = ReturnType<typeof actionScope>;
function scoped(result: Overview, scope: Scope) {
	return {
		scope,
		principal: result.principal,
		operator: result.operator,
		version: result.version,
		pending: result.pending.filter((c) => actionScope(c.action.op) === scope),
		operations: action.options
			.map((o) => o.shape.op.value)
			.filter((op) => actionScope(op) === scope && available(result, op)),
	};
}

async function accountSettings(env: Env, result: Overview) {
	if (result.principal !== env.ACCOUNT_ID) throw new Error("Wrong mailbox");
	const { boxes, passwords, delegates } = result;
	const switching = await directory(env).transition();
	const state =
		switching?.action.op === "activate" && switching.action.account === result.principal
			? { state: "", items: [], splits: [] }
			: await accountStub(env).mailSettings();
	return {
		...scoped(result, "account"),
		boxes,
		agentShares: result.agentShares,
		passwords,
		delegates,
		mailbox: { ...state, preferences },
		google: `${env.PUBLIC_ORIGIN}/admin/google/`,
		approve: `${env.PUBLIC_ORIGIN}/admin/account/`,
	};
}

function logins(result: Overview) {
	if (!result.operator || !result.accounts) throw new Error("Operation refused");
	return activeLogins(result.accounts);
}

async function serverSettings(env: Env, result: Overview, includeAccess = false) {
	const active = logins(result);
	const switching = await directory(env).transition();
	const {
		accounts,
		aliases,
		protocols,
		catchAll,
		plus,
		sending,
		secrets,
		audit,
		clientOrigin,
		clientMode,
	} = result;
	return {
		...scoped(result, "server"),
		host: new URL(env.PUBLIC_ORIGIN).hostname,
		accounts,
		aliases,
		protocols,
		catchAll,
		plus,
		sending,
		secrets,
		audit,
		clientOrigin,
		clientMode,
		appLinks: result.appLinks,
		secretKeys: secretKey.options,
		googleSetup: googleSetup(env),
		accessSetup: accessSetup(env),
		workerRelay: Boolean(env.PUSH_RELAY_URL && env.PUSH_RELAY_TOKEN),
		deviceEnrollmentReady: canProvisionAccess(env),
		agentKeysReady: !!env.ACCESS_MCP_AUD?.trim() && canProvisionAgentKeys(env),
		appIDs: selfBuildIDs(env.COURIER_CALLBACK_SCHEMES),
		devicePolicy: !!env.CF_ACCESS_DEVICE_POLICY_ID,
		agentPolicy: !!env.CF_ACCESS_AGENT_POLICY_ID,
		emailBound: !!env.EMAIL,
		mcpAppConfigured: !!(env.ACCESS_MCP_AUD?.trim() && env.CF_ACCESS_MCP_APP_ID?.trim()),
		signOutEnabled: !!env.ACCESS_MCP_AUD && canRevokeMcpSessions(env),
		switching: switching?.action ?? null,
		switchId: switching?.id,
		cancelling: !!switching?.abortBy,
		approve: `${env.PUBLIC_ORIGIN}/admin/server/`,
		...(includeAccess ? { access: await accessPreview(env, active) } : {}),
	};
}

// Account operations stay at the top level. Admin grants also get server.operations.
export async function settings(env: Env, h: Session, includeAccess = false) {
	const result = await directory(env).overview(h);
	const account = await accountSettings(env, result);
	const server = result.operator ? await serverSettings(env, result, includeAccess) : undefined;
	return {
		...account,
		...(server ? { server } : {}),
	};
}

export async function planChange(env: Env, h: Session, input: unknown, version: number) {
	const op = action.parse(input);
	if (env.ACCOUNT_ID !== h.principal) throw new Error("Wrong mailbox");
	if (op.op === "access") {
		const result = await directory(env).overview(h);
		if (result.version !== version) throw new Error("Settings changed. Refresh first.");
		const preview = await accessPreview(env, logins(result));
		if (!accessMatches(preview, op)) throw new Error("Access changed. Compare logins again.");
	}
	if (op.op === "signOut" && (!env.ACCESS_MCP_AUD || !canRevokeMcpSessions(env)))
		throw new Error("Operation refused");
	let previous: string | null | undefined;
	if (op.op === "setting") {
		const current = await accountStub(env).mailSettings();
		if (current.state !== op.state) throw new Error("Mailbox settings changed");
		previous = current.items.find((x) => x.key === op.key)?.valueJSON ?? null;
		if (op.reset) {
			if (previous === null || op.valueJSON !== "null")
				throw new Error("Setting rejected. Reset an existing key with null.");
		} else {
			const candidate = JSON.parse(op.valueJSON);
			op.valueJSON = JSON.stringify(candidate);
		}
	}
	const plan = await directory(env).plan(h, op, version);
	return {
		plan,
		confirmation: !ordinary(plan),
		deploymentRequired: false,
		previousValueJSON: previous,
		scope: actionScope(op.op),
		url: `${env.PUBLIC_ORIGIN}/admin/${actionScope(op.op)}/#${plan.id}`,
	};
}
export function ordinary(change: Change) {
	return change.action.op === "setting" && preferences[change.action.key].direct;
}
async function applySetting(env: Env, plan: Change) {
	if (plan.action.op !== "setting") throw new Error("Invalid setting");
	const { key, valueJSON, state } = plan.action;
	const value = JSON.parse(valueJSON);
	const current = await accountStub(env).mailSettings();
	if (current.state !== state) throw new Error("Mailbox settings changed");
	const existing = current.items.find((x) => x.key === key);
	if (plan.action.reset && !existing) throw new Error("Mailbox settings changed");
	const patch =
		plan.action.reset && existing
			? { destroy: [existing.id] }
			: existing
				? { update: { [String(existing.id)]: { value } } }
				: { create: { new: { key, value } } };
	const result = await accountStub(env).jmap(
		{
			using: [CAP_CORE, CAP_SETTINGS],
			methodCalls: [
				["Setting/set", { accountId: env.ACCOUNT_ID, ifInState: state, ...patch }, "s"],
			],
		},
		{ kind: "owner" },
	);
	const response = JSON.parse(result.body).methodResponses?.[0];
	if (
		response?.[0] !== "Setting/set" ||
		(!response[1].created?.new &&
			!Object.keys(response[1].updated ?? {}).length &&
			!response[1].destroyed?.length)
	)
		throw new Error("Setting rejected. Refresh and check the value.");
	const nextState = String(response[1].newState);
	return {
		state: nextState,
		undo: {
			op: "setting",
			key,
			state: nextState,
			valueJSON: existing?.valueJSON ?? "null",
			reset: !existing,
		},
	};
}
export async function applyOrdinary(env: Env, h: Session, planId: string) {
	const d = directory(env);
	await d.overview(h);
	const plan = await d.lookup(h.principal, planId);
	if (plan.actor !== h.agent || !ordinary(plan))
		throw new Error("Approval required in the admin page");
	await d.apply(h.principal, plan.id);
	return applySetting(env, plan);
}

async function switchWriter(env: Env, plan: Change & { abortBy?: string }, abortBy?: string) {
	const act = plan.action;
	if (act.op !== "activate") throw new Error("Invalid target");
	const target = await mailbox(required(env.BASE_ENV), act.account);
	const grants = abortBy || plan.abortBy ? [] : await liveGrantIds(target);
	return accountStub(target).finishSwitch(plan.id, grants, abortBy);
}
const router = new Hono<{ Bindings: Env }>();
export const householdRoutes = router;
router.get("/admin/household/", (c) =>
	household(c.env)
		? c.redirect(c.env.HOUSEHOLD?.operator ? "/admin/server/" : "/admin/account/", 302)
		: c.notFound(),
);

for (const scope of ["account", "server"] as const) {
	const root = `/admin/${scope}/`;
	router.use(`${root}*`, async (c, next) => {
		const h = c.env.HOUSEHOLD;
		if (!household(c.env) || !h || h.agent || h.app || h.device || h.principal !== c.env.ACCOUNT_ID)
			return c.notFound();
		for (const [name, value] of Object.entries(secured)) c.header(name, value);
		if (scope === "server" && !h.operator) return c.text("Server admin required", 403);
		await next();
	});
	router.get(root, (c) => c.html(html(scope, c.env)));
	router.get(`${root}styles.css`, (c) => c.body(style, 200, { "content-type": "text/css" }));
	router.get(`${root}app.js`, (c) =>
		c.body(script(scope), 200, { "content-type": "text/javascript" }),
	);
	router.get(`${root}state`, async (c) => {
		const overview = await directory(c.env).overview(human(c.env));
		if (scope === "account") return c.json(await accountSettings(c.env, overview));
		if (!overview.operator) return c.text("Server admin required", 403);
		return c.json(await serverSettings(c.env, overview));
	});
	if (scope === "server") {
		router.get(`${root}epochs`, async (c) => {
			const overview = await directory(c.env).overview(human(c.env));
			if (!overview.operator || !overview.accounts) return c.text("Server admin required", 403);
			const mailboxes = await Promise.all(
				overview.accounts.map(async (acc) => {
					try {
						const scoped = await mailbox(c.env.BASE_ENV ?? c.env, acc.id);
						const info = await accountStub(scoped).backupEpochs();
						return {
							id: acc.id,
							address: acc.address,
							suspended: acc.suspended,
							...info,
						};
					} catch {
						return {
							id: acc.id,
							address: acc.address,
							suspended: acc.suspended,
							currentEpoch: null,
							lastBackupAt: null,
							epochs: [],
							unavailable: true,
						};
					}
				}),
			);
			return c.json({ mailboxes });
		});
	}
	router.post(`${root}:command`, async (c) => {
		const env = c.env,
			p = human(env),
			d = directory(env),
			stub = accountStub(env);
		const cmd = c.req.param("command") ?? "";
		try {
			const { input, version, planId, assertion, value } = await c.req.json();
			if (cmd === "plan") {
				const parsed = action.parse(input);
				if (actionScope(parsed.op) !== scope) return c.text("Wrong settings page", 403);
				return c.json(await planChange(env, p, parsed, version));
			}
			if (["backup", "restore", "resume", "abort-options", "abort", "compare"].includes(cmd)) {
				if (scope !== "server" || !p.operator) return c.text("Server admin required", 403);
				const result = await d.overview(p);
				if (!result.operator) return c.text("Server admin required", 403);
				if (cmd === "compare") {
					if (version !== result.version) throw new Error("Settings changed. Refresh first.");
					return c.json(await accessPreview(env, logins(result)));
				}
			}
			if (cmd === "backup") {
				const target = await mailbox(required(env.BASE_ENV), id.parse(input.account));
				const result = await accountStub(target).backup();
				return c.json({ epoch: result.epoch, directory: await d.backup() });
			}
			if (cmd === "restore") {
				const target = await mailbox(required(env.BASE_ENV), id.parse(input.account));
				const name = id.parse(input.target);
				if (name === target.ACCOUNT_OBJECT || !/^[a-z0-9]{1,16}$/.test(input.epoch))
					throw new Error("Check restore target");
				return c.json(
					await namedStub(target, name).restore({
						self: name,
						epoch: input.epoch,
					}),
				);
			}
			if (cmd === "resume" || cmd === "abort-options" || cmd === "abort") {
				const change = await d.transition();
				if (!change || change.id !== planId)
					return c.text("No matching restore. Refresh first.", 409);
				if (cmd === "resume") return c.json(await switchWriter(env, change));
				if (cmd === "abort-options") return c.json(await stub.abortConfirmation(change.id));
				if (!assertion || !(await stub.abortConfirmation(change.id, assertion)).verified)
					return c.text("Passkey confirmation failed.", 403);
				return c.json(await switchWriter(env, change, p.principal));
			}
			const plan = await d.lookup(p.principal, planId);
			if (actionScope(plan.action.op) !== scope) return c.text("Wrong settings page", 403);
			if (cmd === "options") {
				const options = await stub.passkeyChallenge("agent-key", subject(plan));
				if (!options.ids.length)
					return c.text("Add a passkey under My account → Security first.", 409);
				return c.json({
					...options,
					rpId: new URL(env.PUBLIC_ORIGIN).hostname,
				});
			}
			if (cmd !== "approve") return c.notFound();
			if (!ordinary(plan)) {
				if (!assertion) return c.text("Passkey required", 403);
				const verified = await stub.passkeyVerify(
					assertion as AssertionInput,
					subject(plan),
					"agent-key",
				);
				if ("error" in verified) return c.text("Passkey confirmation failed.", 403);
			}
			if (plan.action.op === "activate") {
				const box = await mailbox(required(env.BASE_ENV), plan.action.account);
				await namedStub(box, plan.action.target).checkActivatable();
			}
			const changes = await d.apply(
				p.principal,
				planId,
				typeof value === "string" ? value : undefined,
			);
			if (changes.suspended) {
				try {
					await suspensionStub(env, changes.suspended).suspensionChanged();
					c.executionCtx.waitUntil(
						cleanupSuspension(required(env.BASE_ENV), changes.suspended.id).catch(() =>
							console.warn("Suspension cleanup pending", changes.suspended?.id),
						),
					);
				} catch {
					return c.text(
						"Account suspended. Could not confirm device disconnection. Refresh and check the mailbox.",
						502,
					);
				}
			}
			if (plan.action.op === "access") {
				// Consume the exact, approved plan before contacting Cloudflare. Never replay a PUT.
				const current = await d.overview(p);
				if (current.version !== changes.version)
					throw new Error("Settings changed. Compare logins again.");
				await applyAccess(env, logins(current), plan.action);
			}
			if (plan.action.op === "signOut") {
				try {
					await revokeMcpSessions(env);
				} catch {
					return c.text("Could not confirm sign-out. Check Cloudflare Access.", 502);
				}
			}
			if (plan.action.op === "activate") return c.json(await switchWriter(env, plan));
			if (plan.action.op === "setting") return c.json(await applySetting(env, plan));
			return c.json({ version: changes.version, password: changes.password });
		} catch (err) {
			const message = err instanceof Error ? err.message : "";
			return c.text(
				/^(Access |Choose another active personal account|Plan expired|Settings changed|Address already|Account or address|Login already|Use the configured|Choose one of|Install a separate|Cannot suspend|Operation refused|Invalid alias|Only personal|Mailbox settings|Setting rejected|Unknown account|Redirect URL)/.test(
					message,
				)
					? message
					: "Check the values and refresh before retrying.",
				409,
			);
		}
	});
}
