// SPDX-License-Identifier: AGPL-3.0-only
import { household } from "../household/model";
export function objectName(env: Env, accountId: string = env.ACCOUNT_ID): string {
	return accountId === env.ACCOUNT_ID && env.ACCOUNT_OBJECT ? env.ACCOUNT_OBJECT : accountId;
}
export function accountStub(env: Env, accountId?: string) {
	if (household(env) && accountId && accountId !== env.ACCOUNT_ID) throw new Error("Wrong mailbox");
	return namedStub(env, objectName(env, accountId));
}
function householdStub(env: Env, id: string, name: string) {
	if (!household(env)) throw new Error("Households disabled");
	return env.ACCOUNT.getByName(env.INSTANCE_ID + ":" + id + ":" + name);
}

// A suspended writer only needs to close sessions and retire provider IDs.
export function suspensionStub(env: Env, account: { id: string; object: string }) {
	const stub = householdStub(env, account.id, account.object);
	return stub as Pick<typeof stub, "suspensionChanged" | "retiredTokens" | "confirmTokenDeletion">;
}

// A socket can only exist on an already configured mailbox. Waking an offline
// member for a hint must not configure a new mailbox.
export function sendSharedState(
	env: Env,
	member: { id: string; object: string; epoch: number },
	accountId: string,
	states: Record<string, string>,
) {
	return householdStub(env, member.id, member.object).sharedStateChange(
		accountId,
		member.epoch,
		states,
	);
}

export function namedStub(env: Env, name: string) {
	if (!household(env)) return env.ACCOUNT.get(env.ACCOUNT.idFromName(name));
	if (env.ALLOWED_ACCOUNT !== env.ACCOUNT_ID) throw new Error("Missing mailbox context");
	const id = env.ACCOUNT_ID;
	const stub = householdStub(env, id, name);
	// Bind before the first method, even on a newly created replica. The object
	// checks its physical ID and persists the logical ID for subsequent alarms.
	return new Proxy(stub, {
		get(target, method) {
			if (typeof method !== "string" || method === "then" || method === "id" || method === "name")
				return Reflect.get(target, method, target);
			return async (...args: unknown[]) => {
				await target.configureMailbox(id, name);
				return Reflect.apply(Reflect.get(target, method, target), target, args);
			};
		},
	});
}
