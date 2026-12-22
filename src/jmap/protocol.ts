// SPDX-License-Identifier: AGPL-3.0-only
// JMAP Core request processing (RFC 8620 section 3): invocations, result references and errors.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Args = Record<string, unknown>;
export type Invocation = [string, Args, string];

export const CAP_CORE = "urn:ietf:params:jmap:core";
export const CAP_MAIL = "urn:ietf:params:jmap:mail";
export const CAP_SUBMISSION = "urn:ietf:params:jmap:submission";
export const CAP_VACATION = "urn:ietf:params:jmap:vacationresponse";
export const CAP_WEBSOCKET = "urn:ietf:params:jmap:websocket";
export const CAP_ACTIVITY = "https://alexmiller.net/jmap/activity";
export const CAP_COLLABORATION = "https://alexmiller.net/jmap/collaboration";
export const CAP_THREAD_NOTES = "https://alexmiller.net/jmap/thread-notes";
export const CAP_OUTBOUND = "https://alexmiller.net/jmap/outbound";
export const CAP_AUDIT = "https://alexmiller.net/jmap/audit";
export const CAP_SETTINGS = "https://alexmiller.net/jmap/settings";
export const CAP_SNOOZE = "https://alexmiller.net/jmap/snooze";
export const CAP_APNS = "https://alexmiller.net/jmap/apns";
export const CAP_FACTS = "https://alexmiller.net/jmap/facts";
/** docs/extensions/calendar.md: guest message hold, event alerts, event and mail links. */
export const CAP_CALENDAR = "https://alexmiller.net/jmap/calendar";
export const CAP_TRIAGE = "https://alexmiller.net/jmap/triage";
export const CAP_SPAM = "https://alexmiller.net/jmap/spam";
export const CAP_UNSUBSCRIBE = "https://alexmiller.net/jmap/unsubscribe";
export const CAP_TRACKING = "https://alexmiller.net/jmap/tracking";

export const CORE_LIMITS = {
	maxSizeUpload: 50_000_000,
	maxConcurrentUpload: 4,
	maxSizeRequest: 10_000_000,
	maxConcurrentRequests: 4,
	maxCallsInRequest: 32,
	maxObjectsInGet: 500,
	maxObjectsInSet: 500,
	// Only collations this server compares exactly as the collation is defined. `i;unicode-casemap`
	// (RFC 5051) needs the Unicode titlecase mapping, which mailcore doesn't carry, so asking for
	// it is unsupportedSort (checkCollation).
	collationAlgorithms: ["i;ascii-casemap"],
};

/** A method-level error (RFC 8620 section 3.6.2). */
export class MethodError extends Error {
	constructor(
		readonly type: string,
		readonly description?: string,
		readonly extra: Args = {},
	) {
		super(description ?? type);
	}
}

/** A request-level error (RFC 8620 section 3.6.1), returned as a problem document. */
export class RequestError extends Error {
	constructor(
		readonly type: string,
		readonly status: number,
		readonly detail: string,
	) {
		super(detail);
	}
}

export interface SetError {
	type: string;
	description?: string;
	properties?: string[];
	[key: string]: unknown;
}

/** Evaluates an RFC 6901 JSON pointer with JMAP's `*` extension (RFC 8620 section 3.7). */
export function evaluatePointer(value: unknown, pointer: string): unknown {
	if (pointer === "") return value;
	if (!pointer.startsWith("/")) throw new MethodError("invalidResultReference", "bad pointer");
	const tokens = pointer
		.slice(1)
		.split("/")
		.map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"));
	const walk = (v: unknown, i: number): unknown => {
		if (i === tokens.length) return v;
		const t = tokens[i] as string;
		if (Array.isArray(v)) {
			if (t === "*") {
				return v.flatMap((item) => {
					const r = walk(item, i + 1);
					return Array.isArray(r) ? r : [r];
				});
			}
			// RFC 6901 section 4: an index is "0" or digits without a leading zero.
			const n = /^(?:0|[1-9]\d*)$/.test(t) ? Number(t) : -1;
			if (n < 0 || n >= v.length) {
				throw new MethodError("invalidResultReference", `no index ${t}`);
			}
			return walk(v[n], i + 1);
		}
		if (v && typeof v === "object" && Object.hasOwn(v, t)) return walk((v as Args)[t], i + 1);
		throw new MethodError("invalidResultReference", `no property ${t}`);
	};
	return walk(value, 0);
}

/** Replaces `#name` arguments with values from earlier responses. */
export function resolveReferences(args: Args, responses: Invocation[]): Args {
	const out: Args = {};
	for (const [key, value] of Object.entries(args)) {
		if (!key.startsWith("#")) {
			setOwn(out, key, value);
			continue;
		}
		const name = key.slice(1);
		if (Object.hasOwn(args, name))
			throw new MethodError("invalidArguments", `both ${name} and #${name}`);
		const ref = value as {
			resultOf?: unknown;
			name?: unknown;
			path?: unknown;
		} | null;
		if (
			!ref ||
			typeof ref !== "object" ||
			typeof ref.resultOf !== "string" ||
			typeof ref.name !== "string" ||
			typeof ref.path !== "string"
		)
			throw new MethodError("invalidResultReference", `#${name} is not a ResultReference`);
		// An error response is never a result (RFC 8620 section 3.7).
		const source =
			ref.name === "error"
				? undefined
				: responses.find((r) => r[2] === ref.resultOf && r[0] === ref.name);
		if (!source) {
			throw new MethodError("invalidResultReference", `no result for ${ref.resultOf}`);
		}
		setOwn(out, name, evaluatePointer(source[1], ref.path));
	}
	return out;
}

/** Keys that reach an object's prototype. Never a valid property name or path segment here. */
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** `obj[key]` only when `key` is the object's own property, so a client-supplied key can't reach
 * `Object.prototype` (`"__proto__"`, `"constructor"`, `"toString"`). */
export function own<T>(obj: Record<string, T>, key: string): T | undefined {
	return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/**
 * The ids a /get reads: `args.ids`, or every id when null (read with `listAll(limit)`). More than
 * maxObjectsInGet is `requestTooLarge` (RFC 8620 section 5.1).
 */
export function getIds(args: Args, listAll: (limit: number) => string[]): string[] {
	const max = CORE_LIMITS.maxObjectsInGet;
	const ids = args.ids === null || args.ids === undefined ? listAll(max + 1) : args.ids;
	if (!Array.isArray(ids) || ids.some((i) => typeof i !== "string"))
		throw new MethodError("invalidArguments", "ids");
	if (ids.length > max) throw new MethodError("requestTooLarge");
	return ids as string[];
}

/** A map for /set results: keys like "__proto__" stay ordinary own keys. */
export function resultMap<T = unknown>(): Record<string, T> {
	return Object.create(null) as Record<string, T>;
}

/** `obj[key] = value` as an own property, even for `"__proto__"` (never sets the prototype). */
export function setOwn(obj: object, key: string, value: unknown): void {
	Object.defineProperty(obj, key, {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	});
}

/**
 * Applies a PatchObject (RFC 8620 section 5.3) to a plain object copy. `maxDepth` limits the
 * number of path segments; a segment that names a prototype key is refused.
 */
export function applyPatch(base: Args, patch: Args, maxDepth = Number.POSITIVE_INFINITY): Args {
	const out = structuredClone(base);
	const paths = new Set(Object.keys(patch));
	for (const path of paths) {
		// A path and one of its ancestors in the same patch is invalidPatch (RFC 8620 section 5.3).
		for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1))
			if (paths.has(path.slice(0, i))) throw new MethodError("invalidPatch", path);
	}
	for (const [path, value] of Object.entries(patch)) {
		const parts = path.split("/").map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"));
		if (parts.length > maxDepth || parts.some((p) => p === "" || UNSAFE_KEYS.has(p)))
			throw new MethodError("invalidPatch", path);
		let target: Args = out;
		for (let i = 0; i < parts.length - 1; i++) {
			const key = parts[i] as string;
			const next = own(target, key);
			if (next === null || typeof next !== "object" || Array.isArray(next)) {
				if (i === 0) throw new MethodError("invalidPatch", path);
				target[key] = {};
			}
			target = target[key] as Args;
		}
		const last = parts[parts.length - 1] as string;
		if (value === null) delete target[last];
		else target[last] = value;
	}
	return out;
}

export interface Comparator {
	property: string;
	isAscending: boolean;
	/** One of CORE_LIMITS.collationAlgorithms, or null for the server's default. */
	collation: string | null;
}

/**
 * A Comparator's `collation` (RFC 8620 section 5.5): null when absent, else one of
 * CORE_LIMITS.collationAlgorithms. Anything else is unsupportedSort. A /query that can't compare
 * a property with a listed collation refuses it itself.
 */
export function checkCollation(collation: unknown): string | null {
	if (collation === undefined || collation === null) return null;
	if (typeof collation !== "string" || !CORE_LIMITS.collationAlgorithms.includes(collation))
		throw new MethodError("unsupportedSort", `collation ${String(collation)}`);
	return collation;
}

/** `s` folded for comparison under `collation`: ASCII letters only for i;ascii-casemap. */
export function foldCase(s: string, collation: string | null): string {
	if (collation === "i;ascii-casemap") return s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
	return s.toLowerCase();
}

/**
 * `a` against `b` under `collation`. i;ascii-casemap compares the folded strings octet by octet
 * (RFC 4790 section 9.2), which is code point order in UTF-8, not the UTF-16 code unit order
 * JavaScript's `<` gives (a character above the BMP sorts after U+FFFF, not before U+E000).
 */
export function compareCollated(a: string, b: string, collation: string | null): number {
	const points = (s: string) => [...foldCase(s, collation)].map((c) => c.codePointAt(0) ?? 0);
	const x = points(a);
	const y = points(b);
	for (let i = 0; i < Math.min(x.length, y.length); i++) {
		const d = (x[i] ?? 0) - (y[i] ?? 0);
		if (d) return d < 0 ? -1 : 1;
	}
	return x.length === y.length ? 0 : x.length < y.length ? -1 : 1;
}

/**
 * Checks a /query's sort: every entry a Comparator on one of `sortable`, else unsupportedSort.
 * Returns the comparators in order, a repeated property once (its first entry decides).
 */
export function sortArgs(args: Args, sortable: string[]): Comparator[] {
	const sort = args.sort;
	if (sort !== undefined && sort !== null && !Array.isArray(sort))
		throw new MethodError("invalidArguments", "sort");
	const out: Comparator[] = [];
	for (const c of (sort ?? []) as unknown[]) {
		if (!c || typeof c !== "object" || Array.isArray(c))
			throw new MethodError("invalidArguments", "sort");
		const { property, isAscending, collation } = c as Args;
		if (typeof property !== "string" || !sortable.includes(property))
			throw new MethodError("unsupportedSort", String(property));
		if (isAscending !== undefined && typeof isAscending !== "boolean")
			throw new MethodError("invalidArguments", "sort isAscending");
		const checked = checkCollation(collation);
		if (!out.some((o) => o.property === property))
			out.push({
				property,
				isAscending: isAscending !== false,
				collation: checked,
			});
	}
	return out;
}

/**
 * Checks an extension /query's filter (a plain FilterCondition with only `allowed` keys) and sort
 * (Comparators on `sortable` properties). Returns the filter, the first comparator and all of them.
 */
export function queryArgs(
	args: Args,
	allowed: string[],
	sortable: string[],
): { filter: Args; sort: Comparator | null; sorts: Comparator[] } {
	const filter = (args.filter ?? {}) as Args;
	if (typeof filter !== "object" || Array.isArray(filter))
		throw new MethodError("invalidArguments", "filter");
	for (const k of Object.keys(filter)) {
		if (k === "operator") throw new MethodError("unsupportedFilter", "operator");
		if (!allowed.includes(k)) throw new MethodError("unsupportedFilter", k);
	}
	const sorts = sortArgs(args, sortable);
	return { filter, sort: sorts[0] ?? null, sorts };
}

/**
 * The position an `anchor` argument asks for (RFC 8620 section 5.5), or null without one. `ids`
 * is the whole result; an anchor not in it is anchorNotFound.
 */
function anchorPosition(args: Args, ids: () => string[]): number | null {
	const anchor = args.anchor;
	if (anchor === undefined || anchor === null) return null;
	if (typeof anchor !== "string") throw new MethodError("invalidArguments", "anchor");
	const offset = intArg(args, "anchorOffset", 0);
	const index = ids().indexOf(anchor);
	if (index < 0) throw new MethodError("anchorNotFound");
	return Math.max(0, index + offset);
}

export function requireAccount(args: Args, accountId: string): void {
	if (args.accountId !== accountId) throw new MethodError("accountNotFound");
}

/**
 * An Int or UnsignedInt argument (RFC 8620 section 1.3), or `fallback` when it is absent. Anything
 * else (NaN, a fraction, a string, out of range) is invalidArguments.
 */
export function intArg(args: Args, name: string, fallback: number, min = -(2 ** 53 - 1)): number {
	const v = args[name];
	if (v === undefined || v === null) return fallback;
	if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min)
		throw new MethodError("invalidArguments", name);
	return v;
}

/**
 * position and limit for a /query whose ids come from SQL (RFC 8620 section 5.5): `fetch` reads one
 * page, `count` the total, which is computed only for calculateTotal or a negative position.
 */
export function pagedQuery(
	args: Args,
	count: () => number,
	fetch: (limit: number, offset: number) => string[],
	maxLimit = 1000,
	defaultLimit = maxLimit,
): { position: number; ids: string[]; total?: number; limit?: number } {
	let position = intArg(args, "position", 0);
	const asked = intArg(args, "limit", defaultLimit, 0);
	const limit = Math.min(asked, maxLimit);
	let total: number | undefined;
	// An anchor needs the whole ordered result once; these types are small (maxObjects or a
	// bounded log).
	const anchored = anchorPosition(args, () => fetch(Number.MAX_SAFE_INTEGER, 0));
	if (anchored !== null) position = anchored;
	else if (position < 0) {
		total = count();
		position = Math.max(0, total + position);
	}
	const out: {
		position: number;
		ids: string[];
		total?: number;
		limit?: number;
	} = {
		position,
		ids: fetch(limit, position),
	};
	if (args.calculateTotal === true) out.total = total ?? count();
	if (asked > maxLimit) out.limit = maxLimit;
	return out;
}

/** position and limit applied to a full id list (RFC 8620 section 5.5); `total` only when asked. */
export function paged(
	args: Args,
	ids: string[],
	maxLimit = Number.MAX_SAFE_INTEGER,
	defaultLimit = ids.length,
): { position: number; ids: string[]; total?: number } {
	let position = intArg(args, "position", 0);
	const anchored = anchorPosition(args, () => ids);
	if (anchored !== null) position = anchored;
	else if (position < 0) position = Math.max(0, ids.length + position);
	const limit = Math.min(intArg(args, "limit", defaultLimit, 0), maxLimit);
	return {
		position,
		ids: ids.slice(position, position + limit),
		...(args.calculateTotal === true ? { total: ids.length } : {}),
	};
}
