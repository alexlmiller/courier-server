// SPDX-License-Identifier: AGPL-3.0-only
// Setting (docs/extensions/settings.md): small synced values. Keys under `server.` are server
// configuration (src/account/config.ts).

import {
	ALERT_MINUTES_KEY,
	checkServerSetting,
	SEND_AS_KEY,
	syncIdentities,
} from "../account/config";
import type { Store } from "../account/store";
import { refreshChangedRollups } from "../triage/inbox";
import type { MailContext } from "./mail";
import type { TypeDef } from "./objects";
import type { SetError } from "./protocol";
import { checkRetentionSetting, RETENTION_KEY } from "./spam";

/** A new default lead time moves every event's alert without a VALARM. */
function rescheduleAlerts(ctx: MailContext, obj: Record<string, unknown>): void {
	if (obj.key !== ALERT_MINUTES_KEY) return;
	ctx.store.run("DELETE FROM job WHERE kind = 'event-alert-rebuild' AND state = 'pending'");
	ctx.store.enqueueJob("event-alert-rebuild", Date.now(), { after: "" });
	ctx.scheduled?.();
}

function permitted(ctx: MailContext, key: unknown, value: unknown): SetError | null {
	const policy = ctx.store.policy;
	if (
		key === SEND_AS_KEY &&
		policy.senders &&
		(!Array.isArray(value) || value.some((v) => !policy.senders?.().includes(v)))
	)
		return { type: "forbidden", description: "Ask the operator to grant this address" };
	return key === RETENTION_KEY
		? agentOnServerKey(ctx.store, { key })
		: checkServerSetting(ctx.store, key as string, value);
}
function agentOnServerKey(store: Store, obj: Record<string, unknown>): SetError | null {
	return (obj.key === RETENTION_KEY ||
		obj.key === "triage.privateDomains" ||
		String(obj.key).startsWith("server.")) &&
		store.actor?.startsWith("agent:")
		? { type: "forbidden", description: "agents can't change server settings" }
		: null;
}

export const SETTING: TypeDef = {
	name: "Setting",
	properties: {
		key: { type: "string", required: true, immutable: true, maxBytes: 130 },
		value: { type: "any", maxBytes: 65_536 },
	},
	unique: "key",
	maxObjects: 1000,
	beforeCreate: (ctx, obj) =>
		permitted(ctx, obj.key, obj.value) ?? checkRetentionSetting(obj.key, obj.value),
	// Empty patches must still respect the server-key restriction.
	beforeUpdate: (ctx, obj, patch) =>
		"value" in patch
			? (permitted(ctx, obj.key, patch.value) ?? checkRetentionSetting(obj.key, patch.value))
			: agentOnServerKey(ctx.store, obj),
	beforeDestroy: (ctx, obj) => agentOnServerKey(ctx.store, obj),
	afterCreate: (ctx, obj) => {
		refreshChangedRollups(ctx, obj.key, []);
		if (obj.key === SEND_AS_KEY) syncIdentities(ctx.store, obj.value as string[]);
		rescheduleAlerts(ctx, obj);
	},
	afterUpdate: (ctx, obj, before) => {
		refreshChangedRollups(ctx, obj.key, before.value);
		if (obj.key === SEND_AS_KEY) syncIdentities(ctx.store, obj.value as string[]);
		rescheduleAlerts(ctx, obj);
	},
	afterDestroy: (ctx, obj) => rescheduleAlerts(ctx, obj),
};
