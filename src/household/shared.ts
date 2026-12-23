// SPDX-License-Identifier: AGPL-3.0-only

import { accountStub } from "../account/stub";
import type { Actor } from "../jmap/audit";
import { validateRequest } from "../jmap/dispatch";
import {
	CAP_ACTIVITY as ACTIVITY,
	type Args,
	CAP_APNS,
	CAP_COLLABORATION,
	CAP_CORE,
	CAP_MAIL,
	CAP_OUTBOUND,
	CAP_SUBMISSION,
	type Invocation,
	RequestError,
	resolveReferences,
} from "../jmap/protocol";
import { required } from "../util/required";
import { directory, type Role } from "./model";
import { scope } from "./runtime";

export { ACTIVITY };
export function householdSession<
	T extends {
		capabilities: Record<string, unknown>;
		accounts: Record<string, { accountCapabilities: Record<string, unknown> }>;
		primaryAccounts: Record<string, string>;
		state: string;
		username: string;
	},
>(s: T, e: Env) {
	const h = e.HOUSEHOLD;
	if (!h) return s;
	s.state = String(h.version);
	const caps: Record<string, unknown> = s.capabilities;
	const personal = required(s.accounts[h.principal]);
	const accounts: Record<string, unknown> = s.accounts;
	Object.assign(personal, { name: h.boxes[0]?.address });
	personal.accountCapabilities[CAP_OUTBOUND] = { senderAccess: true };
	if (h.app) {
		const allowed = new Set<string>([CAP_CORE, CAP_MAIL, CAP_SUBMISSION, CAP_OUTBOUND]);
		for (const map of [caps, personal.accountCapabilities, s.primaryAccounts]) {
			for (const key of Object.keys(map)) if (!allowed.has(key)) delete map[key];
		}
	}
	for (const b of h.boxes.slice(1)) {
		// Shared extensions are implemented for JMAP app passwords too. Never grant
		// personal settings, notes or push enrollment through that credential.
		caps[ACTIVITY] = {};
		caps[CAP_COLLABORATION] = {};
		accounts[b.id] = {
			name: b.address,
			isPersonal: false,
			isReadOnly: b.role === "read",
			accountCapabilities: {
				...(!h.app && !h.agent && personal.accountCapabilities[CAP_APNS]
					? { [CAP_APNS]: personal.accountCapabilities[CAP_APNS] }
					: {}),
				[CAP_MAIL]: {
					...(personal.accountCapabilities[CAP_MAIL] as Args),
					mayCreateTopLevelMailbox: b.role !== "read",
				},
				...(b.role === "send"
					? { [CAP_SUBMISSION]: personal.accountCapabilities[CAP_SUBMISSION] }
					: {}),
				...(b.role === "read"
					? {}
					: { [CAP_OUTBOUND]: { senderAccess: true, sharedDraftKey: true } }),
				[ACTIVITY]: { draftEdits: b.role !== "read" },
				[CAP_COLLABORATION]: { memberId: h.principal, canPost: b.role !== "read" },
			},
		};
	}
	return s;
}
export async function sharedEnv(env: Env, target: string, write = false) {
	const b = env.HOUSEHOLD?.boxes.find((a) => a.id === target);
	if (!b || (write && b.role === "read")) return null;
	if (b.role === "owner") return env;
	// Always resolve the new scope from the original bucket, never nest prefixes.
	const base = required(env.BASE_ENV);
	const runtime = await directory(base).runtime(target);
	if (!runtime.active || !runtime.shared || runtime.version !== env.HOUSEHOLD?.version) return null;
	return scope(base, runtime);
}
function permits(method: string, role: Role) {
	if (
		/^(Email|Mailbox|Thread|SearchSnippet|Identity|EmailSubmission)\/(get|query|changes|queryChanges|parse)$/.test(
			method,
		)
	)
		return true;
	if (method === "Collaboration/get" || method === "Email/set") return true;
	if (method === "Collaboration/set") return role !== "read";
	if (method === "Sender/get") return role !== "read";
	if (method === "EmailSubmission/set") return role === "send";
	return role !== "read" && ["Mailbox/set", "Email/import"].includes(method);
}
function applyRights(args: Args, role: Role) {
	for (const item of Object.values((args.list ?? []) as Args[])) {
		const rights = item.myRights as Args | undefined;
		if (!rights) continue;
		for (const k of Object.keys(rights))
			if (k !== "mayReadItems" && role === "read") rights[k] = false;
		rights.maySetSeen = true;
		rights.maySubmit = role === "send";
	}
}
// Only an explicitly granted personal key may operate a shared account over MCP.
// Bind a whole batch to one shared mailbox, including all result references.
export async function sharedAgentRequest(
	env: Env,
	actor: Extract<Actor, { kind: "agent" }>,
	id: string,
	methodCalls: Invocation[],
) {
	const h = env.HOUSEHOLD;
	const grant = h?.agentShares?.find(
		(g) => g.account === id && g.member === h.principal && g.agent === actor.clientId,
	);
	const box = h?.boxes.find((b) => b.id === id && b.role !== "owner");
	if (
		!h ||
		!grant ||
		!box ||
		actor.clientId !== h.agent ||
		actor.grantId !== h.agent ||
		(grant.role === "send" && box.role !== "send") ||
		(grant.role === "draft" && box.role === "read")
	)
		throw new Error("Shared inbox access denied");
	const target = await sharedEnv(env, id);
	if (!target) throw new Error("Shared inbox access changed");
	const using = [CAP_CORE, CAP_MAIL, CAP_SUBMISSION, CAP_OUTBOUND];
	if (grant.notes) using.push(CAP_COLLABORATION);
	return accountStub(target).jmap(
		{ using, methodCalls },
		{
			...actor,
			member: h.principal,
			access: {
				personalOnly: grant.role === "read",
				agentRole: grant.role,
				members: grant.notes ? (box.members ?? []) : [],
				canPost: grant.notes && grant.role !== "read",
			},
		},
	);
}

export async function multiRequest(env: Env, input: unknown, actor: Actor) {
	const h = required(env.HOUSEHOLD);
	if (actor.kind === "agent" || h.agent) throw new Error("Use the delegated mailbox route");
	let request: ReturnType<typeof validateRequest>;
	try {
		request = validateRequest(input);
	} catch (err) {
		if (err instanceof RequestError)
			return {
				status: err.status,
				body: JSON.stringify({ type: err.type, status: err.status, detail: err.detail }),
			};
		throw err;
	}
	// Let the account process personal requests with their original references,
	// request-wide limits and created IDs. App passwords still use the allowlist.
	if (
		!h.app &&
		request.methodCalls.every(
			([name, args]) =>
				name === "Core/echo" || (args.accountId === h.principal && !("#accountId" in args)),
		)
	) {
		const result = await accountStub(env).jmap(input, actor);
		if (result.status !== 200) return result;
		return {
			status: 200,
			body: JSON.stringify({ ...JSON.parse(result.body), sessionState: String(h.version) }),
		};
	}
	const responses: Invocation[] = [];
	let created = request.createdIds ?? {};
	for (const [name, raw, tag] of request.methodCalls) {
		const reject = (type: string) => responses.push(["error", { type }, tag]);
		let args: Args;
		try {
			args = resolveReferences(raw, responses);
		} catch {
			reject("invalidResultReference");
			continue;
		}
		try {
			const accountId = name === "Core/echo" ? h.principal : args.accountId;
			const b = h.boxes.find((x) => x.id === accountId);
			if (!b) {
				reject("accountNotFound");
				continue;
			}
			const mine = b.role === "owner";
			const target = mine ? env : await sharedEnv(env, b.id);
			if (!target) {
				reject("accountNotFound");
				continue;
			}
			if (name === "Activity/query" && request.using.includes(ACTIVITY) && !mine) {
				const after = args.after ?? 0;
				if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) {
					reject("invalidArguments");
					continue;
				}
				const list = await accountStub(target).sharedActivity(after);
				responses.push([name, { accountId, list }, tag]);
				continue;
			}
			// Devices belong to the signed-in person. Route only the two registration methods
			// through their own grant and store. No shared mailbox can list another member's tokens.
			if (!mine && (name === "PushDevice/get" || name === "PushDevice/set")) {
				if (h.app || h.agent || actor.kind !== "device" || !actor.grantId) {
					reject("forbidden");
					continue;
				}
				const member = await directory(required(env.BASE_ENV)).sharedAlertMember(b.id, h.principal);
				if (!member) {
					reject("accountNotFound");
					continue;
				}
				const result = await accountStub(env).jmap(
					{
						using: request.using,
						methodCalls: [[name, { ...args, accountId: h.principal }, tag]],
						createdIds: created,
					},
					{ ...actor, sharedPush: { accountId: b.id, epoch: member.epoch } },
				);
				if (result.status !== 200) {
					if (!responses.length) return result;
					reject("serverFail");
					continue;
				}
				const decoded = JSON.parse(result.body);
				responses.push(...(decoded.methodResponses as Invocation[]));
				created = decoded.createdIds ?? created;
				continue;
			}
			if (
				!mine &&
				(!permits(name, b.role) ||
					(name === "Email/set" && b.role === "read" && (args.create || args.destroy)))
			) {
				reject("forbidden");
				continue;
			}
			if (
				h.app &&
				((!permits(name, mine ? "send" : b.role) && name !== "Core/echo") ||
					(mine && name.startsWith("Collaboration/")))
			) {
				reject("forbidden");
				continue;
			}
			const member: Actor = mine
				? actor
				: {
						kind: "owner",
						member: h.principal,
						access: {
							personalOnly: b.role === "read",
							members: b.members ?? [],
							canPost: b.role !== "read",
						},
					};
			const result = await accountStub(target).jmap(
				{ using: request.using, methodCalls: [[name, args, tag]], createdIds: created },
				member,
			);
			if (result.status !== 200) {
				if (!responses.length) return result;
				reject("serverFail");
				continue;
			}
			const decoded = JSON.parse(result.body);
			for (const call of decoded.methodResponses as Invocation[]) {
				if (!mine && call[0] === "Mailbox/get") applyRights(call[1], b.role);
				responses.push(call);
			}
			created = decoded.createdIds ?? created;
		} catch {
			// Earlier calls may already have committed. Never turn those successes into a retry of the batch.
			reject("serverFail");
		}
	}
	return {
		status: 200,
		body: JSON.stringify({
			methodResponses: responses,
			createdIds: created,
			sessionState: String(h.version),
		}),
	};
}
