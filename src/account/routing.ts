// SPDX-License-Identifier: AGPL-3.0-only
// Server-side inbound routing rules (`server.routingRules` Setting): forward matching newsletters
// (e.g. to Readwise Reader) and optionally archive or trash the local copy ONLY after forwarding
// succeeds. Login links, sign-in codes, transactional receipts, and high-importance mail are
// protected by default so they are never forwarded or trashed.
import { mailboxByRole, updateEmail } from "../jmap/mail";
import { findObjects } from "../jmap/objects";
import type { SetError } from "../jmap/protocol";
import { isJunk } from "../jmap/spam";
import { type ParsedEmail, parseEmail, partBodyValue } from "../mailcore";
import { isBulk, senderMatches } from "../push/policy";
import type { TriageResult } from "../triage";
import { inboxCandidate } from "../triage/inbox";
import { detectLogin } from "../triage/login";
import { noticeKind } from "../triage/notices";
import { type Category, header, PURCHASE_STATUS } from "../triage/rules";
import {
	activeSplits,
	findSplitForCategory,
	isCategorySlug,
	type SplitDef,
} from "../triage/splits";
import { readBlob } from "./blobs";
import type { Store } from "./store";

/** Setting key under `server.*`: writable by owner & signed-in devices only, never agents. */
export const ROUTING_RULES_KEY = "server.routingRules";

export type RoutingDispose = "keep" | "archive" | "trash";

export interface RoutingRule {
	id: string;
	name: string;
	enabled: boolean;
	/** Match sender against exact addresses (`a@b.com`) or domains (`@b.com`). */
	from?: string[];
	/** Match envelope rcpt_to or To/Cc against exact addresses (`news@b.com`) or domains (`@b.com`). */
	to?: string[];
	/** Match triage categories (e.g. `["newsletter"]`). */
	categories?: Category[];
	/** Never match these senders (`no-reply@substack.com`, `@example.com`). */
	excludeFrom?: string[];
	/**
	 * When true (default), only route normal newsletter/bulk content — never login links, sign-in
	 * codes, transactional receipts/billing, or high-importance/actionable mail.
	 */
	onlyNewsletters?: boolean;
	/** Optional external destination to forward to (e.g. `archive@example.org`). */
	forwardTo?: string | null;
	/** Local mailbox action AFTER a successful forward (or immediately when `forwardTo` is unset). */
	dispose: RoutingDispose;
}

export interface RouteForwardPayload {
	emailId: string;
	ruleId: string;
	ruleName: string;
	forwardTo: string;
	dispose: RoutingDispose;
	tries?: number;
}

const MAX_RULES = 50;
const MAX_PATTERNS = 50;

const ADDRESS = /^[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+$/;
const PATTERN =
	/^(?:@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+|[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+)$/;
const RULE_ID = /^[A-Za-z0-9._-]{1,64}$/;
const DISPOSES = new Set<string>(["keep", "archive", "trash"]);

const AUTH_OR_LOGIN_SUBJECT =
	/\b(?:sign[- ]?in|log[- ]?in|magic\s+link|verify\s+your\s+email|verification\s+code|confirm\s+your\s+(?:email|subscription|account)|reset\s+your\s+password|one[- ]?time\s+(?:code|passcode|password)|activate\s+your\s+account)\b/i;

function badPatternList(v: unknown, field: string): SetError | null {
	if (v === undefined) return null;
	if (!Array.isArray(v) || v.length > MAX_PATTERNS) {
		return {
			type: "invalidProperties",
			properties: ["value"],
			description: `${field} must be an array of up to ${MAX_PATTERNS} addresses or @domains`,
		};
	}
	for (const item of v) {
		if (typeof item !== "string" || !PATTERN.test(item.toLowerCase())) {
			return {
				type: "invalidProperties",
				properties: ["value"],
				description: `${field} entry "${String(item)}" must be an email address or @domain`,
			};
		}
	}
	return null;
}

/** Validates the `server.routingRules` Setting value before storing it. */
export function validateRoutingRules(value: unknown): SetError | null {
	if (!Array.isArray(value) || value.length > MAX_RULES) {
		return {
			type: "invalidProperties",
			properties: ["value"],
			description: `routingRules must be an array of at most ${MAX_RULES} rules`,
		};
	}
	const ids = new Set<string>();
	for (const raw of value) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			return {
				type: "invalidProperties",
				properties: ["value"],
				description: "rule must be an object",
			};
		}
		const r = raw as Record<string, unknown>;
		if (typeof r.id !== "string" || !RULE_ID.test(r.id) || ids.has(r.id)) {
			return {
				type: "invalidProperties",
				properties: ["value"],
				description: "each rule needs a unique id (1-64 [A-Za-z0-9._-])",
			};
		}
		ids.add(r.id);
		if (typeof r.name !== "string" || !r.name.trim() || r.name.length > 120) {
			return {
				type: "invalidProperties",
				properties: ["value"],
				description: "each rule needs a non-empty name (<=120 chars)",
			};
		}
		if (typeof r.enabled !== "boolean") {
			return {
				type: "invalidProperties",
				properties: ["value"],
				description: "enabled must be boolean",
			};
		}
		if (typeof r.dispose !== "string" || !DISPOSES.has(r.dispose)) {
			return {
				type: "invalidProperties",
				properties: ["value"],
				description: "dispose must be keep, archive, or trash",
			};
		}
		if (r.onlyNewsletters !== undefined && typeof r.onlyNewsletters !== "boolean") {
			return {
				type: "invalidProperties",
				properties: ["value"],
				description: "onlyNewsletters must be boolean",
			};
		}
		if (r.forwardTo !== undefined && r.forwardTo !== null && r.forwardTo !== "") {
			if (typeof r.forwardTo !== "string" || !ADDRESS.test(r.forwardTo.toLowerCase())) {
				return {
					type: "invalidProperties",
					properties: ["value"],
					description: "forwardTo must be a valid email address",
				};
			}
		}
		const err =
			badPatternList(r.from, "from") ??
			badPatternList(r.to, "to") ??
			badPatternList(r.excludeFrom, "excludeFrom");
		if (err) return err;
		if (r.categories !== undefined) {
			if (
				!Array.isArray(r.categories) ||
				r.categories.length > 10 ||
				!r.categories.every((c) => isCategorySlug(c))
			) {
				return {
					type: "invalidProperties",
					properties: ["value"],
					description: "categories must be valid triage category names",
				};
			}
		}
		const hasCriteria =
			(Array.isArray(r.from) && r.from.length > 0) ||
			(Array.isArray(r.to) && r.to.length > 0) ||
			(Array.isArray(r.categories) && r.categories.length > 0);
		if (!hasCriteria) {
			return {
				type: "invalidProperties",
				properties: ["value"],
				description: "each rule needs at least one of from, to, or categories",
			};
		}
	}
	return null;
}

/** Reads stored `server.routingRules` from the Setting table. */
export function routingRules(store: Store): RoutingRule[] {
	const v = findObjects(store, "Setting", "key", ROUTING_RULES_KEY)[0]?.value;
	if (!Array.isArray(v)) return [];
	return (v as RoutingRule[]).map((r) => ({
		...r,
		...(r.from ? { from: r.from.map((s) => s.toLowerCase()) } : {}),
		...(r.to ? { to: r.to.map((s) => s.toLowerCase()) } : {}),
		...(r.excludeFrom ? { excludeFrom: r.excludeFrom.map((s) => s.toLowerCase()) } : {}),
		forwardTo: r.forwardTo ? r.forwardTo.trim().toLowerCase() : null,
	}));
}

/**
 * True when an email must NEVER be auto-forwarded or auto-deleted by newsletter routing:
 * sign-in codes, magic login links, high-importance/actionable mail, transactional receipts,
 * or login/verification subjects.
 */
export function isProtectedFromAutoRouting(
	parsed: Pick<ParsedEmail, "subject" | "preview" | "from">,
	triage: Pick<TriageResult, "category" | "importance" | "facts" | "sensitive">,
	splits?: readonly SplitDef[],
): boolean {
	if (triage.sensitive || triage.category === "code" || triage.category === "transactional")
		return true;
	if (triage.importance === "high") return true;
	if (triage.facts.some((f) => f.kind === "code" || f.kind === "loginLink")) return true;
	if (noticeKind(parsed) || AUTH_OR_LOGIN_SUBJECT.test(parsed.subject ?? "")) return true;
	// An explicit split choice can hide the original Commerce category.
	if (
		PURCHASE_STATUS.test(parsed.subject ?? "") ||
		PURCHASE_STATUS.test(parsed.preview.slice(0, 400))
	)
		return true;
	if (splits?.length) {
		const split = findSplitForCategory(splits, triage.category);
		if (
			split &&
			(split.protectFromRouting ?? !["newsletter", "marketing"].includes(triage.category))
		)
			return true;
	}
	return false;
}

/** Returns the first enabled routing rule matching `parsed` + `triage`, or null. */
export function matchRoutingRule(
	rules: readonly RoutingRule[],
	parsed: ParsedEmail,
	triage: Pick<TriageResult, "category" | "importance" | "facts" | "sensitive">,
	rcptTo: string | null,
	own: readonly string[],
	splits?: readonly SplitDef[],
): RoutingRule | null {
	// Credentials cannot be forwarded or disposed of even by a broad address-only rule.
	if (
		!rules.length ||
		triage.sensitive ||
		triage.category === "code" ||
		triage.facts.some((f) => f.kind === "code" || f.kind === "loginLink")
	)
		return null;
	// Loop guard: never re-route auto-forwarded mail.
	if (header(parsed, "X-Courier-Auto-Forwarded")) return null;
	if (header(parsed, "Auto-Submitted")?.toLowerCase() === "auto-forwarded") return null;

	const ownSet = new Set(own.map((a) => a.toLowerCase()));
	const fromAddr = (parsed.from?.[0]?.email ?? "").trim().toLowerCase();
	const allRcpts = new Set<string>();
	if (rcptTo) allRcpts.add(rcptTo.trim().toLowerCase());
	for (const a of parsed.to ?? []) if (a.email) allRcpts.add(a.email.toLowerCase());
	for (const a of parsed.cc ?? []) if (a.email) allRcpts.add(a.email.toLowerCase());

	const protectedMsg = isProtectedFromAutoRouting(parsed, triage, splits);
	const newsletterLike =
		triage.category === "newsletter" || triage.category === "marketing" || isBulk(parsed);

	for (const rule of rules) {
		if (!rule.enabled) continue;
		const dest = rule.forwardTo?.trim().toLowerCase() || null;
		if (dest && ownSet.has(dest)) continue;
		if (rule.excludeFrom?.length && fromAddr && senderMatches(fromAddr, rule.excludeFrom)) continue;

		const onlyNewsletters = rule.onlyNewsletters !== false;
		if (onlyNewsletters && protectedMsg) continue;

		const fromList = rule.from ?? [];
		const toList = rule.to ?? [];
		const catList = rule.categories ?? [];
		const hasFrom = fromList.length > 0;
		const hasTo = toList.length > 0;
		const hasCat = catList.length > 0;
		if (!hasFrom && !hasTo && !hasCat) continue;

		if (hasFrom && (!fromAddr || !senderMatches(fromAddr, fromList))) continue;
		if (hasTo && ![...allRcpts].some((r) => senderMatches(r, toList))) continue;
		if (hasCat && !catList.includes(triage.category)) continue;
		if (hasCat && splits !== undefined && !findSplitForCategory(splits, triage.category)) continue;

		// For sender-matched rules with `onlyNewsletters` (e.g. `@substack.com` or `@axios.com`),
		// skip non-bulk 1:1 personal emails so personal correspondence from that domain stays in Inbox.
		if (onlyNewsletters && hasFrom && !hasTo && !newsletterLike) continue;

		return { ...rule, forwardTo: dest };
	}
	return null;
}

export interface RouteForwardDeps {
	store: Store;
	bucket: R2Bucket;
	email: SendEmail;
	sendEnabled: boolean;
	allowedSenders: string[];
	owned?: () => boolean;
}

function cleanHeaderValue(v: string): string {
	return v.replace(/[\r\n\0]+/g, " ").trim();
}

/**
 * Executes a queued `route-forward` job: forwards the message via Cloudflare Email Service
 * (`env.EMAIL.send`), and ONLY after confirmed send succeeds applies `dispose` (`archive`/`trash`).
 * A missing acknowledgement leaves the attempt unknown and suppresses automatic replay.
 */
export async function runRouteForward(
	deps: RouteForwardDeps,
	payload: RouteForwardPayload,
): Promise<boolean> {
	const { store } = deps;
	const row = store.one<{ id: string; blob_id: string }>(
		"SELECT id, blob_id FROM email WHERE id = ? AND receipt_id IS NOT NULL AND imported_by IS NULL AND duplicate_of IS NULL",
		payload.emailId,
	);
	if (!row) return true;
	const dest = payload.forwardTo.trim().toLowerCase();
	const own = deps.allowedSenders.map((a) => a.toLowerCase());
	const senderEmail = own[0];
	if (
		!deps.email ||
		!deps.sendEnabled ||
		!senderEmail ||
		!ADDRESS.test(dest) ||
		own.includes(dest)
	) {
		return true;
	}

	const raw = await readBlob(deps.bucket, row.blob_id);
	if (!raw) return true;
	let parsed: ParsedEmail;
	try {
		parsed = parseEmail(raw);
	} catch {
		return true;
	}

	// Also cover pending jobs created before the sensitive marker existed.
	if (detectLogin(parsed, { authFrom: null, raw }).sensitive) return true;
	const origFrom = parsed.from?.[0];
	const displayName = cleanHeaderValue(origFrom?.name || origFrom?.email || "Newsletter");
	const textId = parsed.textBody.find(
		(id) => parsed.parts.find((p) => p.partId === id)?.type === "text/plain",
	);
	const htmlId = parsed.htmlBody.find(
		(id) => parsed.parts.find((p) => p.partId === id)?.type === "text/html",
	);
	const text = textId !== undefined ? partBodyValue(raw, parsed, textId, 500_000).value : undefined;
	const html =
		htmlId !== undefined ? partBodyValue(raw, parsed, htmlId, 2_000_000).value : undefined;

	const message: Record<string, unknown> = {
		from: { name: displayName.slice(0, 120), email: senderEmail },
		to: [dest],
		subject: cleanHeaderValue(parsed.subject || "(no subject)").slice(0, 500),
		headers: {
			"Auto-Submitted": "auto-forwarded",
			"X-Courier-Auto-Forwarded": "1",
			"X-Courier-Routing-Rule": cleanHeaderValue(payload.ruleId).slice(0, 64),
		},
	};
	if (origFrom?.email && ADDRESS.test(origFrom.email.toLowerCase())) {
		message.replyTo = origFrom.name
			? { name: cleanHeaderValue(origFrom.name).slice(0, 120), email: origFrom.email }
			: origFrom.email;
	}
	if (html) message.html = html;
	if (text) message.text = text;
	if (!html && !text) message.text = parsed.preview || "(empty message)";

	// R2 reads can yield to rule edits, owner corrections, and message deletion.
	if (deps.owned && !deps.owned()) return false;
	const current = () => {
		const row = store.one<{
			category: Category | null;
			importance: TriageResult["importance"] | null;
			facts: string | null;
			sensitive: number | null;
			rcpt_to: string | null;
		}>(
			"SELECT t.category,t.importance,t.facts,t.sensitive,r.rcpt_to FROM email e LEFT JOIN triage t ON t.email_id=e.id LEFT JOIN receipt r ON r.id=e.receipt_id WHERE e.id=?",
			payload.emailId,
		);
		if (!row || isJunk(store, payload.emailId) || !inboxCandidate(store, payload.emailId))
			return false;
		const rule = matchRoutingRule(
			routingRules(store),
			parsed,
			{
				category: row.category ?? "other",
				importance: row.importance ?? "normal",
				facts: JSON.parse(row.facts ?? "[]"),
				sensitive: row.sensitive === 1,
			},
			row.rcpt_to,
			own,
			activeSplits(store),
		);
		return (
			rule?.id === payload.ruleId &&
			rule.forwardTo === dest &&
			(payload.dispose === "keep" || rule.dispose === payload.dispose)
		);
	};
	// Old retries may already have reached the recipient before this ledger existed.
	if ((payload.tries ?? 0) > 0 || !current()) return true;
	const key = [payload.emailId, payload.ruleId, dest] as const;
	const claimed = store.tx(() => {
		if (store.one("SELECT 1 FROM route_delivery WHERE email_id=?", payload.emailId)) return false;
		store.run(
			"INSERT INTO route_delivery(email_id,rule_id,destination,status,attempted_at) VALUES (?,?,?,'unknown',?)",
			...key,
			Date.now(),
		);
		return true;
	});
	if (!claimed) return true;
	try {
		await deps.email.send(message as unknown as EmailMessageBuilder);
	} catch {
		console.error("route-forward outcome unknown", payload.emailId, payload.ruleId);
		return true;
	}
	if (deps.owned && !deps.owned()) return false;
	store.tx(() => {
		store.run("UPDATE triage_review SET forwarded=1 WHERE email_id=?", payload.emailId);
		store.run(
			"UPDATE route_delivery SET status='sent' WHERE email_id=? AND rule_id=? AND destination=?",
			...key,
		);
	});
	if (!current()) return true;
	if (payload.dispose === "trash" || payload.dispose === "archive") {
		store.tx(() => {
			moveFromInbox(store, payload.emailId, payload.dispose as "trash" | "archive");
		});
	}
	return true;
}

/** Moves `emailId` from Inbox to `targetRole` (`trash` or `archive`) when currently in Inbox. */
function moveFromInbox(store: Store, emailId: string, targetRole: "trash" | "archive"): boolean {
	const inboxId = mailboxByRole(store, "inbox");
	const targetId = mailboxByRole(store, targetRole);
	if (!inboxId || !targetId) return false;
	const current = store
		.all<{ mailbox_id: string }>("SELECT mailbox_id FROM email_mailbox WHERE email_id = ?", emailId)
		.map((r) => r.mailbox_id);
	if (!current.includes(inboxId)) return false;
	const next: Record<string, boolean> = {};
	for (const mb of current) {
		if (mb !== inboxId) next[mb] = true;
	}
	next[targetId] = true;
	updateEmail(store, emailId, { mailboxIds: next });
	store.run("UPDATE triage_review SET disposed=1 WHERE email_id=?", emailId);
	return true;
}

/** Only live, active Inbox deliveries may leave the account. Opting into
 * historical classification never opts a message into forwarding or disposal. */
export function applyPostTriageNewsletterRouting(
	store: Store,
	emailId: string,
	triage: Pick<TriageResult, "category" | "importance" | "facts">,
	own: readonly string[],
	opts: { scheduled?: (() => void) | undefined },
): boolean {
	if (triage.category !== "newsletter") return false;
	if (isJunk(store, emailId)) return false;
	if (!inboxCandidate(store, emailId)) return false;
	// Always re-read the policy at the point of use, including after a correction.
	const row = store.one<{ parsed: string; receipt_id: string; sensitive: number }>(
		`SELECT e.parsed, e.receipt_id, t.sensitive FROM email e JOIN triage t ON t.email_id=e.id
		 WHERE e.id=? AND e.receipt_id IS NOT NULL AND e.imported_by IS NULL AND e.duplicate_of IS NULL`,
		emailId,
	);
	if (!row) return false;
	let parsed: ParsedEmail;
	try {
		parsed = JSON.parse(row.parsed) as ParsedEmail;
	} catch {
		return false;
	}
	const rcptTo = row.receipt_id
		? (store.one<{ rcpt_to: string }>("SELECT rcpt_to FROM receipt WHERE id = ?", row.receipt_id)
				?.rcpt_to ?? null)
		: null;

	const matchedRule = matchRoutingRule(
		routingRules(store),
		parsed,
		{ ...triage, sensitive: row.sensitive !== 0 },
		rcptTo,
		own,
		activeSplits(store),
	);
	if (matchedRule) {
		if (matchedRule.forwardTo) {
			// One attempt per delivery, even when a later re-sort selects a different rule.
			if (
				store.one("SELECT 1 FROM route_delivery WHERE email_id=?", emailId) ||
				store.one(
					"SELECT 1 FROM job WHERE kind='route-forward' AND state IN ('pending','running') AND json_extract(payload,'$.emailId')=? AND json_extract(payload,'$.ruleId')=? AND json_extract(payload,'$.forwardTo')=?",
					emailId,
					matchedRule.id,
					matchedRule.forwardTo,
				)
			)
				return false;
			store.enqueueJob("route-forward", Date.now(), {
				emailId,
				ruleId: matchedRule.id,
				ruleName: matchedRule.name,
				forwardTo: matchedRule.forwardTo,
				dispose: matchedRule.dispose,
				tries: 0,
			});
			opts.scheduled?.();
			return true;
		}
		if (matchedRule.dispose === "trash" || matchedRule.dispose === "archive") {
			return moveFromInbox(store, emailId, matchedRule.dispose);
		}
	}

	return false;
}
