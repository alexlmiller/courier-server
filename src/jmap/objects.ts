// SPDX-License-Identifier: AGPL-3.0-only
// Generic object engine for extension types: /get, /set, /changes and /query for any
// declared type, stored in `x_object` and logged on the shared change log, so state strings, push
// and backups need no per-type code. A type declares its properties and optional hooks.
import type { DataType, Store } from "../account/store";
import { newId } from "../util/ids";
import { changesFor, checkIfInState } from "./changes";
import type { MailContext } from "./mail";
import {
	type Args,
	CORE_LIMITS,
	checkCollation,
	MethodError,
	own,
	pagedQuery,
	resultMap,
	type SetError,
} from "./protocol";

type PropType = "string" | "boolean" | "UTCDate" | "Id" | "any";

export interface PropDef {
	type: PropType;
	/** Client may set it on create but never change it. */
	immutable?: boolean;
	/** Must be given on create. */
	required?: boolean;
	/** Set by the server; clients can't write it. */
	serverSet?: boolean;
	/** Value used when create omits it. */
	default?: unknown;
	/** Most UTF-8 bytes of the JSON value. */
	maxBytes?: number;
}

export interface TypeDef {
	name: DataType;
	properties: Record<string, PropDef>;
	/** A property whose value is unique per account. */
	unique?: string;
	/** Most objects of this type per account. */
	maxObjects?: number;
	/**
	 * Hooks run inside the /set transaction. They may write other data through `store` and
	 * return a SetError to refuse the change.
	 */
	beforeCreate?: (ctx: MailContext, obj: Args) => SetError | null;
	afterCreate?: (ctx: MailContext, obj: Args) => void;
	beforeUpdate?: (ctx: MailContext, obj: Args, patch: Args) => SetError | null;
	afterUpdate?: (ctx: MailContext, obj: Args, before: Args) => void;
	beforeDestroy?: (ctx: MailContext, obj: Args) => SetError | null;
	afterDestroy?: (ctx: MailContext, obj: Args) => void;
}

type ObjectRow = { id: string; data: string; created: number; updated: number };

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

function toObject(row: ObjectRow): Args {
	return { id: row.id, ...JSON.parse(row.data) };
}

export function readObject(store: Store, type: DataType, id: string): Args | null {
	const row = store.one<ObjectRow>(
		"SELECT id, data, created, updated FROM x_object WHERE type = ? AND id = ?",
		type,
		id,
	);
	return row ? toObject(row) : null;
}

export function findObjects(store: Store, type: DataType, prop: string, value: string): Args[] {
	// A literal path, so the expression indexes of migration 18 apply.
	if (!/^\w+$/.test(prop)) throw new Error(`bad property ${prop}`);
	return store
		.all<ObjectRow>(
			`SELECT id, data, created, updated FROM x_object WHERE type = ? AND json_extract(data, '$.${prop}') = ?`,
			type,
			value,
		)
		.map(toObject);
}

/** Writes an object and logs the change. For server-side changes made outside /set. */
export function writeObject(store: Store, type: DataType, obj: Args, op: "c" | "u"): void {
	const { id, ...data } = obj;
	const now = Date.now();
	if (op === "c")
		store.run(
			"INSERT INTO x_object (type, id, data, created, updated) VALUES (?, ?, ?, ?, ?)",
			type,
			id as string,
			JSON.stringify(data),
			now,
			now,
		);
	else
		store.run(
			"UPDATE x_object SET data = ?, updated = ? WHERE type = ? AND id = ?",
			JSON.stringify(data),
			now,
			type,
			id as string,
		);
	store.change(type, id as string, op);
}

export function deleteObject(store: Store, type: DataType, id: string): void {
	store.run("DELETE FROM x_object WHERE type = ? AND id = ?", type, id);
	store.tombstone(type, id, null, store.change(type, id, "d"));
}

function checkValue(def: PropDef, value: unknown): boolean {
	if (value === null) return !def.required;
	const ok =
		def.type === "any" ||
		(def.type === "boolean" && typeof value === "boolean") ||
		((def.type === "string" || def.type === "Id") && typeof value === "string") ||
		(def.type === "UTCDate" && typeof value === "string" && !Number.isNaN(Date.parse(value)));
	if (!ok) return false;
	return !def.maxBytes || new TextEncoder().encode(JSON.stringify(value)).length <= def.maxBytes;
}

export function objectGet(def: TypeDef) {
	return (ctx: MailContext, args: Args): Args => {
		const { store } = ctx;
		const wanted =
			args.ids === null || args.ids === undefined
				? store
						.all<{ id: string }>(
							"SELECT id FROM x_object WHERE type = ? LIMIT ?",
							def.name,
							CORE_LIMITS.maxObjectsInGet + 1,
						)
						.map((r) => r.id)
				: (args.ids as string[]);
		if (!Array.isArray(wanted) || wanted.some((i) => typeof i !== "string"))
			throw new MethodError("invalidArguments", "ids");
		if (wanted.length > CORE_LIMITS.maxObjectsInGet) throw new MethodError("requestTooLarge");
		const props = Array.isArray(args.properties) ? new Set(args.properties as string[]) : null;
		const list: Args[] = [];
		const notFound: string[] = [];
		for (const id of wanted) {
			const obj = readObject(store, def.name, id);
			if (!obj) {
				notFound.push(id);
				continue;
			}
			list.push(
				props
					? Object.fromEntries(Object.entries(obj).filter(([k]) => k === "id" || props.has(k)))
					: obj,
			);
		}
		return { accountId: store.accountId, state: store.state(def.name), list, notFound };
	};
}

export function objectChanges(def: TypeDef) {
	return (ctx: MailContext, args: Args): Args => ({
		accountId: ctx.store.accountId,
		...changesFor(ctx.store, def.name, args),
	});
}

/** ORDER BY for an extension /query: `created` (the default) or `updated`, then id. */
function objectSort(sort: unknown): string {
	if (sort !== undefined && sort !== null && !Array.isArray(sort))
		throw new MethodError("invalidArguments", "sort");
	const keys: string[] = [];
	const seen = new Set<string>();
	for (const c of (sort ?? []) as unknown[]) {
		if (!c || typeof c !== "object") throw new MethodError("invalidArguments", "sort");
		const { property, isAscending, collation } = c as Args;
		if (property !== "created" && property !== "updated")
			throw new MethodError("unsupportedSort", String(property));
		checkCollation(collation);
		if (isAscending !== undefined && typeof isAscending !== "boolean")
			throw new MethodError("invalidArguments", "sort isAscending");
		if (seen.has(property)) continue;
		seen.add(property);
		keys.push(`${property} ${isAscending === false ? "DESC" : "ASC"}`);
	}
	if (!keys.length) keys.push("created ASC");
	return [...keys, "id"].join(", ");
}

/**
 * Filter: equality on any declared property (null matches a missing or null value). Sort:
 * `created` or `updated`.
 */
export function objectQuery(def: TypeDef) {
	return (ctx: MailContext, args: Args): Args => {
		const { store } = ctx;
		const filter = (args.filter ?? {}) as Args;
		if (typeof filter !== "object" || Array.isArray(filter))
			throw new MethodError("invalidArguments", "filter");
		const where = ["type = ?"];
		const params: (string | number)[] = [def.name];
		for (const [k, v] of Object.entries(filter)) {
			if (!own(def.properties, k) || !/^\w+$/.test(k))
				throw new MethodError("unsupportedFilter", k);
			// A literal path, so the expression indexes of migration 18 apply. Values bind with
			// their JSON type: json_extract gives SQL NULL, integers, reals and 1/0 for booleans.
			if (v === null) where.push(`json_extract(data, '$.${k}') IS NULL`);
			else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
				where.push(`json_extract(data, '$.${k}') = ?`);
				params.push(typeof v === "boolean" ? Number(v) : v);
			} else throw new MethodError("invalidArguments", `filter ${k}`);
		}
		const order = objectSort(args.sort);
		const cond = where.join(" AND ");
		const page = pagedQuery(
			args,
			() =>
				store.one<{ n: number }>(`SELECT COUNT(*) AS n FROM x_object WHERE ${cond}`, ...params)
					?.n ?? 0,
			(limit, offset) =>
				store
					.all<{ id: string }>(
						`SELECT id FROM x_object WHERE ${cond} ORDER BY ${order} LIMIT ? OFFSET ?`,
						...params,
						limit,
						offset,
					)
					.map((r) => r.id),
		);
		return {
			accountId: store.accountId,
			queryState: store.state(def.name),
			canCalculateChanges: false,
			...page,
		};
	};
}

export function objectQueryChanges(): Args {
	throw new MethodError("cannotCalculateChanges");
}

export function objectSet(def: TypeDef) {
	return (ctx: MailContext, args: Args): Args => {
		const { store } = ctx;
		checkIfInState(store, def.name, args);
		const oldState = store.state(def.name);
		const created: Args = resultMap();
		const notCreated: Record<string, SetError> = resultMap();
		const updated: Args = resultMap();
		const notUpdated: Record<string, SetError> = resultMap();
		const destroyed: string[] = [];
		const notDestroyed: Record<string, SetError> = resultMap();

		const uniqueTaken = (value: unknown, except?: string) =>
			value != null &&
			def.unique !== undefined &&
			findObjects(store, def.name, def.unique, String(value)).some((o) => o.id !== except);

		store.tx(() => {
			for (const [cid, v] of Object.entries((args.create ?? {}) as Record<string, Args>)) {
				const bad = Object.entries(v)
					.filter(([k, val]) => {
						const p = own(def.properties, k);
						return !p || p.serverSet || !checkValue(p, val);
					})
					.map(([k]) => k);
				for (const [k, p] of Object.entries(def.properties))
					if (p.required && own(v, k) === undefined) bad.push(k);
				if (bad.length) {
					notCreated[cid] = { type: "invalidProperties", properties: bad };
					continue;
				}
				if (def.unique && uniqueTaken(own(v, def.unique))) {
					notCreated[cid] = { type: "alreadyExists", properties: [def.unique] };
					continue;
				}
				if (
					def.maxObjects &&
					(store.one<{ n: number }>("SELECT COUNT(*) AS n FROM x_object WHERE type = ?", def.name)
						?.n ?? 0) >= def.maxObjects
				) {
					notCreated[cid] = { type: "overQuota" };
					continue;
				}
				const obj: Args = { id: newId("x") };
				for (const [k, p] of Object.entries(def.properties))
					if (!p.serverSet) obj[k] = own(v, k) !== undefined ? own(v, k) : (p.default ?? null);
				const refused = def.beforeCreate?.(ctx, obj);
				if (refused) {
					notCreated[cid] = refused;
					continue;
				}
				writeObject(store, def.name, obj, "c");
				def.afterCreate?.(ctx, obj);
				const after = readObject(store, def.name, obj.id as string) ?? obj;
				// Return server-set and defaulted properties, and any the server changed (a
				// PushDevice token stored lowercase) (RFC 8620 section 5.3).
				created[cid] = Object.fromEntries(
					Object.entries(after).filter(
						([k, val]) =>
							k === "id" ||
							own(v, k) === undefined ||
							JSON.stringify(own(v, k)) !== JSON.stringify(val),
					),
				);
			}

			for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Args>)) {
				const before = readObject(store, def.name, id);
				if (!before) {
					notUpdated[id] = { type: "notFound" };
					continue;
				}
				const bad = Object.entries(patch)
					.filter(([k, val]) => {
						const p = own(def.properties, k);
						return !p || p.serverSet || (p.immutable && val !== before[k]) || !checkValue(p, val);
					})
					.map(([k]) => k);
				if (bad.length) {
					notUpdated[id] = { type: "invalidProperties", properties: bad };
					continue;
				}
				if (
					def.unique &&
					own(patch, def.unique) !== undefined &&
					uniqueTaken(own(patch, def.unique), id)
				) {
					notUpdated[id] = { type: "alreadyExists", properties: [def.unique] };
					continue;
				}
				const refused = def.beforeUpdate?.(ctx, before, patch);
				if (refused) {
					notUpdated[id] = refused;
					continue;
				}
				writeObject(store, def.name, { ...before, ...patch }, "u");
				def.afterUpdate?.(ctx, { ...before, ...patch }, before);
				updated[id] = null;
			}

			for (const id of Array.isArray(args.destroy) ? (args.destroy as string[]) : []) {
				const obj = readObject(store, def.name, id);
				if (!obj) {
					notDestroyed[id] = { type: "notFound" };
					continue;
				}
				const refused = def.beforeDestroy?.(ctx, obj);
				if (refused) {
					notDestroyed[id] = refused;
					continue;
				}
				deleteObject(store, def.name, id);
				def.afterDestroy?.(ctx, obj);
				destroyed.push(id);
			}
		});

		return {
			accountId: store.accountId,
			oldState,
			newState: store.state(def.name),
			created,
			updated,
			destroyed,
			notCreated,
			notUpdated,
			notDestroyed,
		};
	};
}

/** The five standard methods of a type, for the dispatch table. */
export function methodsFor(def: TypeDef) {
	return {
		get: objectGet(def),
		changes: objectChanges(def),
		query: objectQuery(def),
		queryChanges: objectQueryChanges,
		set: objectSet(def),
	};
}

export { iso as utcDate };
