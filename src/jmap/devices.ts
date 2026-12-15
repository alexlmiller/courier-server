// SPDX-License-Identifier: AGPL-3.0-only
// PushDevice (docs/extensions/apns.md): an iPhone or Mac registered for APNs alerts.

import type { Store } from "../account/store";
import { officialTopic, recipientKey } from "../push/envelope";
import { ALERT_LEVELS, type AlertLevel } from "../push/policy";
import type { MailContext } from "./mail";
import { deleteObject, findObjects, methodsFor, type TypeDef, writeObject } from "./objects";
import { type Args, getIds, MethodError } from "./protocol";

/** `grantId` of a PushDevice created with the account token. */
export const OWNER_DEVICE = "owner";

function validRoute(ctx: MailContext, obj: Record<string, unknown>) {
	if (obj.route == null && obj.publicKey == null) return !ctx.requireEncryptedPush;
	if (
		obj.route === "direct" &&
		ctx.apnsBundleIds?.length &&
		!ctx.apnsBundleIds.includes(String(obj.bundleId))
	)
		return false;
	if (typeof obj.publicKey !== "string" || !recipientKey.test(obj.publicKey)) return false;
	return (
		obj.route === "direct" ||
		(obj.route === "relay" && obj.bundleId === officialTopic && obj.environment === "production")
	);
}

export const PUSH_DEVICE = {
	name: "PushDevice",
	properties: {
		route: { type: "string", maxBytes: 8 },
		publicKey: { type: "string", maxBytes: 120 },
		deviceToken: { type: "string", required: true, immutable: true, maxBytes: 210 },
		bundleId: { type: "string", required: true, immutable: true, maxBytes: 160 },
		environment: { type: "string", immutable: true, default: "production" },
		name: { type: "string", maxBytes: 200 },
		alertLevel: { type: "string", default: "important" },
		/** Whether the device gets event alerts (docs/extensions/calendar.md). */
		eventAlerts: { type: "boolean", default: true },
		/**
		 * The OAuth grant (signed-in device or agent) that created it, or OWNER_DEVICE for the
		 * account token. A row without the property is legacy (destroyOrphanDevices()).
		 */
		grantId: { type: "Id", serverSet: true },
	},
	beforeUpdate: (ctx, obj, patch) =>
		!validRoute(ctx, { ...obj, ...patch }) ||
		(obj.publicKey && "publicKey" in patch && !patch.publicKey)
			? { type: "invalidProperties", properties: ["publicKey", "route"] }
			: "alertLevel" in patch && !ALERT_LEVELS.includes(patch.alertLevel as AlertLevel)
				? { type: "invalidProperties", properties: ["alertLevel"] }
				: null,
	beforeCreate: (ctx, obj) => {
		if (!validRoute(ctx, obj))
			return { type: "invalidProperties", properties: ["publicKey", "route"] };
		if (!ALERT_LEVELS.includes(obj.alertLevel as AlertLevel))
			return { type: "invalidProperties", properties: ["alertLevel"] };
		if (!/^[0-9a-f]{64,200}$/i.test(obj.deviceToken as string))
			return { type: "invalidProperties", properties: ["deviceToken"] };
		// Tokens are hex: stored lowercase, so the unique check can't be passed by changing case.
		obj.deviceToken = (obj.deviceToken as string).toLowerCase();
		if (obj.environment !== "production" && obj.environment !== "sandbox")
			return { type: "invalidProperties", properties: ["environment"] };
		// bundleId becomes apns-topic: our own apps only.
		const bundle = obj.bundleId as string;
		const allowed = ctx.apnsBundleIds ?? [];
		if (
			!/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(bundle) ||
			(obj.route !== "relay" && allowed.length && !allowed.includes(bundle))
		)
			return { type: "invalidProperties", properties: ["bundleId"] };
		obj.grantId = ctx.grantId ?? OWNER_DEVICE;
		if (ctx.sharedPush) return null;
		const rows = ctx.store.all<{ id: string; data: string }>(
			"SELECT id,data FROM x_object WHERE type='PushDevice'",
		);
		return replaceRegistration(
			ctx,
			obj,
			"PushDevice",
			rows.map((row) => ({ ...JSON.parse(row.data), id: row.id })),
		);
	},
} satisfies TypeDef;

// A reinstall can retain the APNs token but changes the grant and key. Replace
// only a matching app and environment, after validating the entire new record.
function replaceRegistration(
	ctx: MailContext,
	obj: Args,
	type: "PushDevice" | "SharedPushDevice",
	devices: Args[],
) {
	const prior = devices.find((d) => String(d.deviceToken).toLowerCase() === obj.deviceToken);
	if (!prior) return devices.length >= 20 ? { type: "overQuota" as const } : null;
	if (
		!ctx.grantId ||
		!obj.route ||
		!obj.publicKey ||
		prior.grantId === ctx.grantId ||
		prior.bundleId !== obj.bundleId ||
		prior.environment !== obj.environment
	)
		return { type: "alreadyExists" as const, properties: ["deviceToken"] };
	deleteObject(ctx.store, type, prior.id as string);
	return null;
}

/** A personal grant's mail-only subscriptions. Internal scope is never a JMAP property. */
const SHARED_DEVICE: TypeDef = {
	name: "SharedPushDevice",
	properties: PUSH_DEVICE.properties,
	beforeCreate(ctx, obj) {
		const scope = ctx.sharedPush;
		if (!scope || !ctx.grantId) return { type: "forbidden" };
		if (!obj.route || !obj.publicKey)
			return { type: "invalidProperties", properties: ["publicKey", "route"] };
		const error = PUSH_DEVICE.beforeCreate(ctx, obj);
		if (error) return error;
		const devices = findObjects(ctx.store, "SharedPushDevice", "mailbox", scope.accountId);
		// A removed, re-added member has a fresh epoch. Do not let a late request
		// from an earlier membership replace a current registration.
		if (devices.some((d) => Number(d.membership) > scope.epoch)) return { type: "forbidden" };
		for (const stale of devices.filter((d) => d.membership !== scope.epoch))
			deleteObject(ctx.store, "SharedPushDevice", stale.id as string);
		const current = devices.filter((d) => d.membership === scope.epoch);
		const duplicate = replaceRegistration(ctx, obj, "SharedPushDevice", current);
		if (duplicate) return duplicate;
		obj.mailbox = scope.accountId;
		obj.membership = scope.epoch;
		obj.eventAlerts = false;
		return null;
	},
	beforeUpdate(ctx, obj, patch) {
		if (patch.eventAlerts) return { type: "invalidProperties", properties: ["eventAlerts"] };
		return PUSH_DEVICE.beforeUpdate(ctx, obj, patch);
	},
};

export function scopedPushDevice(ctx: MailContext, method: string, args: Args): Args {
	const scope = ctx.sharedPush;
	if (!ctx.grantId) throw new MethodError("forbidden");
	const def = scope ? SHARED_DEVICE : PUSH_DEVICE;
	const methods = methodsFor(def);
	const mine = new Set(
		findObjects(ctx.store, def.name, "grantId", ctx.grantId)
			.filter((d) => !scope || (d.mailbox === scope.accountId && d.membership === scope.epoch))
			.map((d) => d.id as string),
	);
	const accountId = scope?.accountId ?? ctx.store.accountId;
	if (method === "PushDevice/get") {
		const ids = getIds(args, () => [...mine]);
		const props = (args.properties ?? Object.keys(def.properties)) as string[];
		const result = methods.get(ctx, {
			ids: ids.filter((id) => mine.has(id)),
			properties: props.filter((key) => Object.hasOwn(def.properties, key)),
		});
		return { ...result, accountId, notFound: ids.filter((id) => !mine.has(id)) };
	}
	if (method !== "PushDevice/set") throw new MethodError("forbidden");
	const update = Object.entries((args.update ?? {}) as Args);
	const destroy = (args.destroy ?? []) as string[];
	const result = methods.set(ctx, {
		...args,
		update: Object.fromEntries(update.filter(([id]) => mine.has(id))),
		destroy: destroy.filter((id) => mine.has(id)),
	});
	for (const [id] of update)
		if (!mine.has(id)) (result.notUpdated as Args)[id] = { type: "notFound" };
	for (const id of destroy)
		if (!mine.has(id)) (result.notDestroyed as Args)[id] = { type: "notFound" };
	for (const row of Object.values(result.created as Record<string, Args>)) {
		delete row.mailbox;
		delete row.membership;
	}
	return { ...result, accountId };
}

/** Destroys the PushDevices a grant created: signing a device out stops its alerts. */
export function destroyGrantDevices(store: Store, grantId: string): number {
	return store.tx(() => {
		let count = 0;
		for (const type of ["PushDevice", "SharedPushDevice"] as const) {
			const devices = findObjects(store, type, "grantId", grantId);
			for (const d of devices) deleteObject(store, type, d.id as string);
			count += devices.length;
		}
		return count;
	});
}

/**
 * Lowercases tokens registered before they were stored lowercase, keeping the oldest PushDevice
 * of each token whatever its case and destroying the others. Runs before an alert fans out, so a
 * device registered twice in different cases gets one alert. There are at most 20 devices.
 */
export function normalizeDeviceTokens(store: Store): void {
	const rows = store.all<{ id: string; data: string; t: string }>(
		`SELECT id, data, json_extract(data, '$.deviceToken') AS t FROM x_object
			WHERE type = 'PushDevice' ORDER BY created, id`,
	);
	const seen = new Set<string>();
	const work: (() => void)[] = [];
	for (const row of rows) {
		const token = String(row.t).toLowerCase();
		if (seen.has(token)) {
			work.push(() => deleteObject(store, "PushDevice", row.id));
			continue;
		}
		seen.add(token);
		if (row.t !== token) {
			const data = JSON.parse(row.data) as Record<string, unknown>;
			work.push(() =>
				writeObject(store, "PushDevice", { id: row.id, ...data, deviceToken: token }, "u"),
			);
		}
	}
	if (!work.length) return;
	store.tx(() => {
		for (const w of work) w();
	});
}

/**
 * Destroys PushDevices created by a grant not in `live`, if created before `before` (Unix ms).
 * One made with the account token (`grantId` OWNER_DEVICE, or `null` from releases before the
 * marker) stays. One with no `grantId` property was registered before grants were recorded, so
 * nothing says which grant it belongs to: it is destroyed too, and its app registers again
 * (docs/extensions/apns.md "Grant revocation").
 */
export function destroyOrphanDevices(store: Store, live: Set<string>, before: number): number {
	return store.tx(() => {
		const rows = store.all<{
			id: string;
			kind: string | null;
			type: "PushDevice" | "SharedPushDevice";
			grant: string | null;
			created: number;
		}>(
			`SELECT type, id, json_type(data, '$.grantId') AS kind, json_extract(data, '$.grantId') AS grant,
				created FROM x_object WHERE type IN ('PushDevice', 'SharedPushDevice')`,
		);
		let n = 0;
		for (const r of rows) {
			if (r.created > before) continue;
			const legacy = r.kind === null;
			const owner = r.type === "PushDevice" && (r.kind === "null" || r.grant === OWNER_DEVICE);
			if (!legacy && (owner || (r.grant && live.has(r.grant)))) continue;
			deleteObject(store, r.type, r.id);
			n++;
		}
		return n;
	});
}
