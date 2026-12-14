// SPDX-License-Identifier: AGPL-3.0-only
// Runtime-configurable contextual splits (Setting `server.splits`).
// Single source of truth shared by the server classifier, Courier clients, and `/admin/mail/sorting`.
import type { Store } from "../account/store";
import { findObjects } from "../jmap/objects";
import type { SetError } from "../jmap/protocol";
import type { ParsedEmail } from "../mailcore";
import { domainOf, isBulk, isRoleSender } from "../push/policy";
import { CATEGORIES, type Category, header } from "./rules";

export const SERVER_SPLITS_KEY = "server.splits";
export const LEGACY_LANES_KEY = "courier.lanes";

export const MAX_SPLITS = 25;
export const MAX_ROLLUPS_PER_SPLIT = 25;
export const SPLIT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const RESERVED_CATEGORY_IDS = new Set(["other", "code", "person"]);
const PRESENTATIONS = new Set(["list", "tab", "stack", "hidden"]);
const MAX_RULE_TOKENS = 64;
const MAX_RULE_DEPTH = 16;

export interface SplitRollupDef {
	id: string;
	name: string;
	rule?: string;
	description?: string;
	groupLabel?: string | null;
	enabled: boolean;
}

export interface SplitOverrides {
	always?: string;
	never?: string;
}

export interface SplitDef {
	id: string;
	name: string;
	rule: string;
	kind: "attention" | "category";
	/** Missing in earlier versions and treated as enabled. Hidden is a display preference. */
	enabled?: boolean;
	onlyHere: boolean;
	mac: "list" | "tab" | "stack" | "hidden";
	iPhone: "list" | "tab" | "stack" | "hidden";
	description?: string;
	exclude?: string;
	overrides?: SplitOverrides;
	defaultImportance?: "normal" | "low";
	allowActionRequired?: boolean;
	protectFromRouting?: boolean;
	rollups: SplitRollupDef[];
}

export const STARTER_VERSION = 1;

/** Other is computed from unclaimed threads. Presets are copied only on initial setup or explicit add. */
export function starterPresets(): SplitDef[] {
	return [
		{
			id: "marketing",
			name: "Marketing",
			rule: "(category:marketing or category:bulk) and not fact:reply",
			kind: "category",
			enabled: true,
			onlyHere: true,
			mac: "tab",
			iPhone: "stack",
			description: "Promotions, sales, product announcements and marketing campaigns.",
			exclude: "Personal replies, orders, receipts, delivery notices and editorial newsletters.",
			defaultImportance: "low",
			allowActionRequired: false,
			protectFromRouting: false,
			rollups: [],
		},
		{
			id: "receipts",
			name: "Commerce",
			rule: "category:transactional",
			kind: "category",
			enabled: true,
			onlyHere: true,
			mac: "tab",
			iPhone: "stack",
			description: "Orders, receipts, shipments and delivery notifications.",
			exclude: "Promotions and personal replies.",
			defaultImportance: "normal",
			allowActionRequired: true,
			protectFromRouting: true,
			rollups: [
				{
					id: "shipping-updates",
					name: "Shipping Updates",
					rule: '(subject:shipped or subject:"in transit" or subject:in-transit or subject:"out for delivery" or subject:out-for-delivery or subject:delivered) and not (subject:receipt or subject:"order confirmation" or subject:"order confirmed" or subject:"free shipping" or subject:"not delivered" or subject:"not shipped" or fact:reply)',
					enabled: true,
				},
			],
		},
	];
}

export function starterSplits(): SplitDef[] {
	return [
		{
			id: "important",
			name: "Important",
			rule: "is:important",
			kind: "attention",
			enabled: true,
			onlyHere: false,
			mac: "tab",
			iPhone: "list",
			defaultImportance: "normal",
			allowActionRequired: true,
			protectFromRouting: true,
			rollups: [],
		},
		...starterPresets().map((s) => ({ ...s, enabled: false })),
	];
}

export const DEFAULT_SPLITS = starterSplits();

/** Canonical triage category slug stored on `triage.category` for a split. */
export function splitCategory(split: Pick<SplitDef, "id" | "rule" | "kind">): string {
	if (split.kind === "attention") return split.id;
	const rule = (split.rule ?? "").trim().toLowerCase();
	if (rule.startsWith("category:")) {
		const slug = rule.slice("category:".length).split(/[\s)]/, 1)[0] ?? "";
		if (SPLIT_SLUG_RE.test(slug) && !RESERVED_CATEGORY_IDS.has(slug)) return slug;
	}
	if (split.id === "receipts") return "transactional";
	if (split.id === "pitches") return "pitch";
	if (split.id === "newsletters") return "newsletter";
	return split.id;
}

/** Whether `v` is a well-formed open triage category slug (built-in or runtime custom split). */
export function isCategorySlug(v: unknown): v is string {
	return typeof v === "string" && SPLIT_SLUG_RE.test(v);
}

/** True when `v` is valid for a `TriageCorrection` / sender category against current splits. */
export function isAllowedCategory(store: Store, v: unknown): v is string {
	if (!isCategorySlug(v)) return false;
	if ((CATEGORIES as readonly string[]).includes(v)) return true;
	const splits = activeSplits(store);
	return splits.some((s) => s.kind === "category" && (s.id === v || splitCategory(s) === v));
}

/** Read the entire configuration, including disabled entries. An empty list is intentional. */
export function activeSplits(store: Store): SplitDef[] {
	for (const key of [SERVER_SPLITS_KEY, LEGACY_LANES_KEY]) {
		const value = findObjects(store, "Setting", "key", key)[0]?.value;
		if (!Array.isArray(value)) continue;
		// courier.lanes is an untyped legacy setting. Ignore malformed entries.
		const result: SplitDef[] = [];
		for (const raw of value.slice(0, MAX_SPLITS)) {
			if (!raw || typeof raw !== "object") continue;
			const candidate = { ...raw, rollups: raw.rollups ?? [] };
			if (!validateSplits([candidate]) && !result.some((s) => s.id === candidate.id))
				result.push(candidate);
		}
		return result;
	}
	return starterSplits();
}

/** Only enabled categories participate in hosted choices or training. */
export function classifiableSplits(splits: readonly SplitDef[]): SplitDef[] {
	return splits.filter(
		(s) =>
			s.enabled !== false && s.kind === "category" && !RESERVED_CATEGORY_IDS.has(splitCategory(s)),
	);
}

/** Looks up the active split responsible for `category` (by category slug or split id). */
export function findSplitForCategory(
	splits: readonly SplitDef[],
	category: string,
): SplitDef | undefined {
	const lower = category.toLowerCase();
	return splits.find(
		(s) =>
			s.enabled !== false &&
			s.kind === "category" &&
			(splitCategory(s) === lower || s.id === lower),
	);
}

export function contextualRollupsFor(split: SplitDef): SplitRollupDef[] {
	if (split.enabled === false) return [];
	return (split.rollups ?? []).filter(
		(r) => r.enabled && typeof r.description === "string" && r.description.trim().length > 0,
	);
}

/** Only groups belonging to the pinned category can be selected. */
export function groupsForCategory(splits: readonly SplitDef[], category: string): SplitRollupDef[] {
	const split = findSplitForCategory(classifiableSplits(splits), category);
	return split ? contextualRollupsFor(split) : [];
}

/** Deterministic FNV-1a short hash of classification-relevant split definitions. */
export function splitsVersion(splits: readonly SplitDef[]): string {
	const canonical = classifiableSplits(splits).map((s) => ({
		id: s.id,
		cat: splitCategory(s),
		name: s.name,
		d: (s.description ?? "").trim(),
		x: (s.exclude ?? "").trim(),
		a: (s.overrides?.always ?? "").trim(),
		n: (s.overrides?.never ?? "").trim(),
		i: s.defaultImportance ?? "normal",
		ar: s.allowActionRequired !== false,
		r: (s.rollups ?? [])
			.filter((r) => r.enabled && (r.description ?? "").trim().length > 0)
			.map((r) => [r.id, r.name, (r.description ?? "").trim()]),
	}));
	const text = JSON.stringify(canonical);
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return `s${(h >>> 0).toString(36)}`;
}

// ---------------------------------------------------------------------------------------------
// Rule expression parser & evaluator (shared grammar with Courier `LaneRule`)

type RuleNode =
	| { kind: "always" }
	| { kind: "term"; key: string; value: string }
	| { kind: "not"; inner: RuleNode }
	| { kind: "and"; left: RuleNode; right: RuleNode }
	| { kind: "or"; left: RuleNode; right: RuleNode };

const KNOWN_KEYS: Record<string, Set<string> | null> = {
	in: null,
	keyword: null,
	category: null,
	importance: new Set(["high", "normal", "low"]),
	from: null,
	sender: null,
	to: null,
	cc: null,
	identity: null,
	list: null,
	subject: null,
	reason: null,
	is: new Set(["starred", "flagged", "unread", "read", "triaged", "important"]),
	fact: new Set(["list", "unsubscribe", "bulk", "auto", "reply", "code", "dev"]),
};

function tokenizeRule(input: string): string[] {
	const out: string[] = [];
	let cur = "";
	let inQuotes = false;
	let escaped = false;
	for (const ch of input) {
		if (escaped) {
			cur += ch;
			escaped = false;
			continue;
		}
		if (ch === "\\" && inQuotes) {
			escaped = true;
			continue;
		}
		if (ch === '"') {
			inQuotes = !inQuotes;
			continue;
		}
		if (!inQuotes && (ch === "(" || ch === ")")) {
			if (cur) {
				out.push(cur);
				cur = "";
			}
			out.push(ch);
		} else if (!inQuotes && /\s/.test(ch)) {
			if (cur) {
				out.push(cur);
				cur = "";
			}
		} else {
			cur += ch;
		}
		if (out.length > MAX_RULE_TOKENS) throw new Error("rule has too many terms");
	}
	if (inQuotes) throw new Error("unterminated quote");
	if (cur) out.push(cur);
	if (out.length > MAX_RULE_TOKENS) throw new Error("rule has too many terms");
	return out;
}

export function parseSplitRule(rule: string): RuleNode {
	const tokens = tokenizeRule(rule.trim());
	if (tokens.length === 0) return { kind: "always" };
	let pos = 0;
	let depth = 0;

	const peek = () => tokens[pos];
	const next = () => tokens[pos++];

	const parseOr = (): RuleNode => {
		let left = parseAnd();
		while (peek()?.toLowerCase() === "or") {
			next();
			left = { kind: "or", left, right: parseAnd() };
		}
		return left;
	};

	const parseAnd = (): RuleNode => {
		let left = parseNot();
		while (pos < tokens.length) {
			const t = peek();
			if (!t || t === ")" || t.toLowerCase() === "or") break;
			if (t.toLowerCase() === "and") next();
			left = { kind: "and", left, right: parseNot() };
		}
		return left;
	};

	const parseNot = (): RuleNode => {
		const t = peek();
		if (!t) throw new Error("unexpected end of rule");
		if (t.toLowerCase() === "not") {
			next();
			if (++depth > MAX_RULE_DEPTH) throw new Error("rule nested too deeply");
			const inner = parseNot();
			depth--;
			return { kind: "not", inner };
		}
		if (t.startsWith("-") && t.length > 1) {
			tokens[pos] = t.slice(1);
			if (++depth > MAX_RULE_DEPTH) throw new Error("rule nested too deeply");
			const inner = parseNot();
			depth--;
			return { kind: "not", inner };
		}
		if (t === "-") {
			next();
			if (++depth > MAX_RULE_DEPTH) throw new Error("rule nested too deeply");
			const inner = parseNot();
			depth--;
			return { kind: "not", inner };
		}
		if (t === "(") {
			next();
			if (++depth > MAX_RULE_DEPTH) throw new Error("rule nested too deeply");
			const inner = parseOr();
			if (next() !== ")") throw new Error("unbalanced parenthesis");
			depth--;
			return inner;
		}
		if (t === ")" || t.toLowerCase() === "and" || t.toLowerCase() === "or") {
			throw new Error(`unexpected token: ${t}`);
		}
		next();
		const colon = t.indexOf(":");
		if (colon <= 0 || colon === t.length - 1) throw new Error(`bad term: ${t}`);
		const key = t.slice(0, colon).toLowerCase();
		const rawVal = t.slice(colon + 1);
		const value = key === "in" ? rawVal : rawVal.toLowerCase();
		if (!(key in KNOWN_KEYS)) throw new Error(`unknown key: ${key}`);
		const allowed = KNOWN_KEYS[key];
		if (allowed && !allowed.has(value)) throw new Error(`unknown value for ${key}: ${value}`);
		if (key === "category" && !SPLIT_SLUG_RE.test(value)) {
			throw new Error(`invalid category slug: ${value}`);
		}
		return { kind: "term", key, value };
	};

	const node = parseOr();
	if (pos < tokens.length) throw new Error(`unexpected token: ${tokens[pos]}`);
	return node;
}

/** Returns null when `rule` is empty or valid, else a short error string. */
export function validateSplitRule(rule: string): string | null {
	if (!rule.trim()) return null;
	if (rule.length > 2048) return "rule too long";
	try {
		parseSplitRule(rule);
		return null;
	} catch (e) {
		return (e as Error).message;
	}
}

export interface RuleEvalContext {
	parsed: ParsedEmail;
	authFrom: string | null;
	contact: boolean;
	rcptTo: readonly string[];
	own: readonly string[];
	category?: string | null;
	importance?: string | null;
	reason?: string | null;
	hasCode?: boolean;
	keywords?: readonly string[];
	mailboxes?: readonly string[];
	/** Group chosen by contextual classification for this category. */
	rollupId?: string | null;
}

function addressMatches(addr: string, pattern: string): boolean {
	const a = addr.toLowerCase();
	if (pattern.startsWith("@")) {
		const dom = pattern.slice(1);
		const ad = domainOf(a);
		return ad === dom || ad.endsWith(`.${dom}`);
	}
	return a === pattern;
}

function evalNode(node: RuleNode, ctx: RuleEvalContext): boolean {
	switch (node.kind) {
		case "always":
			return true;
		case "not":
			return !evalNode(node.inner, ctx);
		case "and":
			return evalNode(node.left, ctx) && evalNode(node.right, ctx);
		case "or":
			return evalNode(node.left, ctx) || evalNode(node.right, ctx);
		case "term": {
			const { key, value } = node;
			const fromAddr = (ctx.authFrom ?? ctx.parsed.from?.[0]?.email ?? "").toLowerCase();
			if (key === "in")
				return (
					ctx.mailboxes?.some((id) => id === value || id.toLowerCase() === value.toLowerCase()) ??
					false
				);
			if (key === "keyword") return ctx.keywords?.some((k) => k.toLowerCase() === value) ?? false;
			if (key === "sender")
				return (
					fromAddr.includes(value) ||
					(ctx.parsed.from?.[0]?.name ?? "").toLowerCase().includes(value)
				);
			if (key === "from") {
				if (value === "me") return ctx.own.includes(fromAddr);
				if (value === "known") return ctx.contact;
				if (value === "noreply") return !!fromAddr && isRoleSender(fromAddr);
				return !!fromAddr && addressMatches(fromAddr, value);
			}
			if (key === "to") {
				const tos = [...ctx.rcptTo, ...(ctx.parsed.to ?? []).map((a) => a.email.toLowerCase())];
				return tos.some((a) => (value === "me" ? ctx.own.includes(a) : addressMatches(a, value)));
			}
			if (key === "cc") {
				return (ctx.parsed.cc ?? []).some((a) =>
					value === "me"
						? ctx.own.includes(a.email.toLowerCase())
						: addressMatches(a.email.toLowerCase(), value),
				);
			}
			if (key === "identity") {
				const ownSet = new Set(ctx.own.map((a) => a.toLowerCase()));
				const recips = [
					...ctx.rcptTo,
					...(ctx.parsed.to ?? []).map((a) => a.email.toLowerCase()),
					...(ctx.parsed.cc ?? []).map((a) => a.email.toLowerCase()),
				];
				return recips.some((a) => ownSet.has(a) && (a === value || domainOf(a) === value));
			}
			if (key === "list") {
				const listId = header(ctx.parsed, "List-Id")?.toLowerCase() ?? "";
				return listId.includes(value);
			}
			if (key === "subject") {
				return (ctx.parsed.subject ?? "").toLowerCase().includes(value);
			}
			if (key === "reason") {
				return (ctx.reason ?? "").toLowerCase().includes(value);
			}
			if (key === "category") {
				return (ctx.category ?? "").toLowerCase() === value;
			}
			if (key === "importance") {
				return (ctx.importance ?? "").toLowerCase() === value;
			}
			if (key === "is") {
				if (value === "important") {
					if (ctx.keywords?.includes("$important")) return true;
					if (ctx.importance == null && ctx.category == null) return ctx.contact;
					return !ctx.keywords && ctx.importance === "high";
				}
				if (value === "unread") return !ctx.keywords?.includes("$seen");
				if (value === "read") return !!ctx.keywords?.includes("$seen");
				if (value === "starred" || value === "flagged") return !!ctx.keywords?.includes("$flagged");
				if (value === "triaged") return !!ctx.category;
				return false;
			}
			if (key === "fact") {
				if (value === "list") return !!header(ctx.parsed, "List-Id");
				if (value === "unsubscribe") return !!header(ctx.parsed, "List-Unsubscribe");
				if (value === "bulk") return isBulk(ctx.parsed);
				if (value === "auto") {
					const auto = header(ctx.parsed, "Auto-Submitted")?.toLowerCase();
					return !!auto && auto !== "no";
				}
				if (value === "reply") {
					return (
						(ctx.parsed.inReplyTo?.length ?? 0) > 0 ||
						/^re:/i.test((ctx.parsed.subject ?? "").trim())
					);
				}
				if (value === "code") return !!ctx.hasCode;
				if (value === "dev") return ctx.category === "dev";
			}
			return false;
		}
	}
}

/** Evaluates an optional non-empty rule override string against `ctx`. Empty string returns false. */
export function evaluateSplitRule(rule: string | undefined, ctx: RuleEvalContext): boolean {
	const trimmed = (rule ?? "").trim();
	if (!trimmed) return false;
	try {
		return evalNode(parseSplitRule(trimmed), ctx);
	} catch {
		return false;
	}
}

/** Display placement only. No writes, delivery effects or hosted requests. */
export function placeThread(
	splits: readonly SplitDef[],
	messages: readonly RuleEvalContext[],
	device: "mac" | "iPhone" = "mac",
) {
	const matching = splits.filter(
		(s) =>
			s.enabled !== false &&
			s[device] !== "hidden" &&
			messages.some(
				(m) =>
					!evaluateSplitRule(s.overrides?.never, m) &&
					(evaluateSplitRule(s.overrides?.always, m) ||
						!s.rule.trim() ||
						evaluateSplitRule(s.rule, m)),
			),
	);
	const attention = matching.filter((s) => s.kind === "attention");
	const categories = matching.filter((s) => s.kind === "category");
	const claiming = categories.filter((s) => s.onlyHere);
	const important = attention.some((s) => s.id === "important");
	const chosen = [...attention, ...(important ? [] : claiming.length ? claiming : categories)];
	const placements = chosen.map((s) => {
		const group = s.rollups?.find(
			(r) =>
				r.enabled &&
				messages.some(
					(m) =>
						evaluateSplitRule(r.rule, m) ||
						(m.category === splitCategory(s) && r.id === m.rollupId && !!r.description?.trim()),
				),
		);
		return { id: s.id, name: s.name, rollupId: group?.id ?? null, rollup: group?.name ?? null };
	});
	if (messages.length && !important && !categories.length)
		placements.push({ id: "other", name: "Other", rollupId: null, rollup: null });
	return { placements, matches: matching.map((s) => s.id) };
}

/** Finds the first active category split whose `overrides.always` matches (and `overrides.never` doesn't). */
export function matchSplitAlwaysOverride(
	splits: readonly SplitDef[],
	ctx: RuleEvalContext,
): SplitDef | null {
	for (const s of classifiableSplits(splits)) {
		if (!s.overrides?.always?.trim()) continue;
		if (evaluateSplitRule(s.overrides.never, ctx)) continue;
		if (evaluateSplitRule(s.overrides.always, ctx)) return s;
	}
	return null;
}

// ---------------------------------------------------------------------------------------------
// Validation for Setting `server.splits`

function bad(description: string): SetError {
	return { type: "invalidProperties", properties: ["value"], description };
}

export function validateSplits(value: unknown): SetError | null {
	if (!Array.isArray(value) || value.length > MAX_SPLITS) {
		return bad(`At most ${MAX_SPLITS} splits allowed`);
	}
	const seenIds = new Set<string>();
	for (let i = 0; i < value.length; i++) {
		const raw = value[i];
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			return bad(`split[${i}] must be an object`);
		}
		const s = raw as Record<string, unknown>;
		if (typeof s.id !== "string" || !SPLIT_SLUG_RE.test(s.id)) {
			return bad(`split[${i}].id must match ${SPLIT_SLUG_RE.source}`);
		}
		if (seenIds.has(s.id)) return bad(`duplicate split id: ${s.id}`);
		seenIds.add(s.id);

		const kind = s.kind === "attention" ? "attention" : s.kind === "category" ? "category" : null;
		if (!kind) return bad(`split[${i}].kind must be attention or category`);
		if (s.id === "other" || (kind === "category" && RESERVED_CATEGORY_IDS.has(s.id))) {
			return bad(`split id '${s.id}' is reserved`);
		}
		if (typeof s.name !== "string" || !s.name.trim() || s.name.length > 80) {
			return bad(`split[${i}].name must be 1..80 chars`);
		}
		if (typeof s.rule !== "string" || s.rule.length > 2048) {
			return bad(`split[${i}].rule must be a string <= 2048 chars`);
		}
		const ruleErr = validateSplitRule(s.rule);
		if (ruleErr) return bad(`split[${i}].rule invalid: ${ruleErr}`);
		if (s.enabled !== undefined && typeof s.enabled !== "boolean")
			return bad("split.enabled must be boolean");
		if (typeof s.onlyHere !== "boolean") return bad(`split[${i}].onlyHere must be boolean`);
		if (typeof s.mac !== "string" || !PRESENTATIONS.has(s.mac)) {
			return bad(`split[${i}].mac must be list, tab, stack, or hidden`);
		}
		if (typeof s.iPhone !== "string" || !PRESENTATIONS.has(s.iPhone)) {
			return bad(`split[${i}].iPhone must be list, tab, stack, or hidden`);
		}
		if (
			s.description !== undefined &&
			(typeof s.description !== "string" || s.description.length > 600)
		) {
			return bad(`split[${i}].description must be string <= 600 chars`);
		}
		if (s.exclude !== undefined && (typeof s.exclude !== "string" || s.exclude.length > 400)) {
			return bad(`split[${i}].exclude must be string <= 400 chars`);
		}
		if (s.overrides !== undefined) {
			if (!s.overrides || typeof s.overrides !== "object" || Array.isArray(s.overrides)) {
				return bad(`split[${i}].overrides must be an object`);
			}
			const ov = s.overrides as Record<string, unknown>;
			for (const k of ["always", "never"] as const) {
				if (ov[k] !== undefined) {
					if (typeof ov[k] !== "string") return bad(`split[${i}].overrides.${k} must be string`);
					const err = validateSplitRule(ov[k] as string);
					if (err) return bad(`split[${i}].overrides.${k} invalid: ${err}`);
				}
			}
		}
		if (
			s.defaultImportance !== undefined &&
			s.defaultImportance !== "normal" &&
			s.defaultImportance !== "low"
		) {
			return bad(`split[${i}].defaultImportance must be normal or low`);
		}
		if (s.allowActionRequired !== undefined && typeof s.allowActionRequired !== "boolean") {
			return bad(`split[${i}].allowActionRequired must be boolean`);
		}
		if (s.protectFromRouting !== undefined && typeof s.protectFromRouting !== "boolean") {
			return bad(`split[${i}].protectFromRouting must be boolean`);
		}
		if (s.rollups !== undefined) {
			if (!Array.isArray(s.rollups) || s.rollups.length > MAX_ROLLUPS_PER_SPLIT) {
				return bad(`split[${i}].rollups must be an array of at most ${MAX_ROLLUPS_PER_SPLIT}`);
			}
			const seenRollups = new Set<string>();
			for (let j = 0; j < s.rollups.length; j++) {
				const rr = s.rollups[j];
				if (!rr || typeof rr !== "object" || Array.isArray(rr)) {
					return bad(`split[${i}].rollups[${j}] must be an object`);
				}
				const r = rr as Record<string, unknown>;
				if (typeof r.id !== "string" || !SPLIT_SLUG_RE.test(r.id)) {
					return bad(`split[${i}].rollups[${j}].id invalid`);
				}
				if (seenRollups.has(r.id)) return bad(`duplicate rollup id: ${r.id}`);
				seenRollups.add(r.id);
				if (typeof r.name !== "string" || !r.name.trim() || r.name.length > 80) {
					return bad(`split[${i}].rollups[${j}].name must be 1..80 chars`);
				}
				if (r.rule !== undefined && typeof r.rule !== "string") {
					return bad(`split[${i}].rollups[${j}].rule must be string`);
				}
				if (typeof r.rule === "string" && r.rule.trim()) {
					const rErr = validateSplitRule(r.rule);
					if (rErr) return bad(`split[${i}].rollups[${j}].rule invalid: ${rErr}`);
				}
				if (
					r.description !== undefined &&
					(typeof r.description !== "string" || r.description.length > 400)
				) {
					return bad(`split[${i}].rollups[${j}].description must be string <= 400 chars`);
				}
				if (
					r.groupLabel !== undefined &&
					r.groupLabel !== null &&
					(typeof r.groupLabel !== "string" || r.groupLabel.length > 60)
				) {
					return bad(`split[${i}].rollups[${j}].groupLabel must be string <= 60 chars or null`);
				}
				if (typeof r.enabled !== "boolean") {
					return bad(`split[${i}].rollups[${j}].enabled must be boolean`);
				}
			}
		}
	}
	return null;
}

/**
 * Latest owner or device per-email category correction (including `unsubscribed`, which implies
 * `marketing`), or null if none exists. Agent corrections do not qualify.
 */
export function emailCategoryCorrection(store: Store, emailId: string): Category | null {
	const row = store.one<{ corrected: string; category: string | null }>(
		`SELECT corrected, category FROM triage_correction
		 WHERE email_id = ?
		   AND (category IS NOT NULL OR corrected = 'unsubscribed')
		   AND (actor = 'owner' OR actor LIKE 'device:%')
		 ORDER BY at DESC, id DESC
		 LIMIT 1`,
		emailId,
	);
	if (!row) return null;
	if (row.category && isCategorySlug(row.category)) return row.category;
	if (row.corrected === "unsubscribed") return "marketing";
	return null;
}
