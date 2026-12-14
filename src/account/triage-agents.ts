// SPDX-License-Identifier: AGPL-3.0-only
import { findObjects } from "../jmap/objects";
import type { Store } from "./store";

export const TRIAGE_AGENTS_KEY = "server.triageAgents";
const scopes = ["splits", "train", "retriage"] as const;
type Scope = (typeof scopes)[number];

function liveKey(store: Store, id: string): boolean {
	return !!store.one("SELECT 1 AS ok FROM agent_key WHERE id = ? AND revoked_at IS NULL", id);
}

export function validTriageGrants(store: Store, value: unknown): boolean {
	return (
		!!value &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.entries(value).every(
			([id, list]) =>
				Array.isArray(list) &&
				list.length > 0 &&
				new Set(list).size === list.length &&
				list.every((s) => scopes.includes(s)) &&
				liveKey(store, id),
		)
	);
}

// Access OAuth shares an actor across clients. Only a dedicated key can hold a grant.
export function triageScopes(store: Store): Scope[] {
	const prefix = "agent:key:";
	if (!store.actor?.startsWith(prefix)) return [];
	const id = store.actor.slice(prefix.length);
	const grants = findObjects(store, "Setting", "key", TRIAGE_AGENTS_KEY)[0]?.value as
		| Record<string, Scope[]>
		| undefined;
	const granted = grants?.[id];
	return Array.isArray(granted) && liveKey(store, id)
		? scopes.filter((s) => granted.includes(s))
		: [];
}
