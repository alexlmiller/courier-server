// SPDX-License-Identifier: AGPL-3.0-only
// Triage rules: deterministic, first match wins. Pure
// functions over a parsed message, so every rule is tested on fixtures. Bump RULES_VERSION when a
// rule changes what it returns; every stored result and correction records the version.
import type { ParsedEmail } from "../mailcore";
import {
	ALERT_LOCALS,
	BUILTIN_DEV_SENDERS,
	domainOf,
	GRAFANA_HOSTS,
	GRAFANA_SUBJECT,
	isBulk,
	isNotifier,
	isOwnDomainMachine,
	isRoleSender,
	localOf,
	senderMatches,
} from "../push/policy";
import { detectLogin, type LoginDetection, type LoginLinkKind } from "./login";

export const RULES_VERSION = 10;

export type Importance = "high" | "normal" | "low";
/** Built-in baseline categories; runtime splits may introduce additional slugs (`src/triage/splits.ts`). */
export const CATEGORIES = [
	"person",
	"pitch",
	"code",
	"dev",
	"transactional",
	"newsletter",
	"marketing",
	"other",
] as const;
export type BuiltinCategory = (typeof CATEGORIES)[number];
export type Category = string;
const CATEGORY_SET = new Set<string>(CATEGORIES);
export function isCategory(v: unknown): v is BuiltinCategory {
	return typeof v === "string" && CATEGORY_SET.has(v);
}

/** Courier lane for each built-in category; custom slugs map to themselves. */
export const LANE: Record<BuiltinCategory, string> = {
	dev: "dev",
	pitch: "pitches",
	transactional: "commerce",
	newsletter: "newsletters",
	marketing: "marketing",
	person: "other",
	code: "other",
	other: "other",
};

export function laneOf(category: string): string {
	return (LANE as Record<string, string>)[category] ?? category;
}

export interface Verdict {
	importance: Importance;
	reason: string;
	category: Category;
	/** Related messages share it and can be shown as one. */
	rollupKey: string | null;
	/** Optional structured grouping metadata (GitHub, Grafana, future extractors). */
	messageType?: string | null;
	subjectKey?: string | null;
	state?: string | null;
	/** Primary login kind when category === "code" ("code" | "signIn" | "verify" | "reset"). */
	loginKind?: "code" | LoginLinkKind | null;
}

export interface KeyFact {
	kind: "code" | "loginLink" | "tracking" | "order" | "total";
	value: string;
	/** Omitted for `sure` (default, wire-compatible); `"probable"` for copy-chip-only candidates. */
	confidence?: "probable";
	/** Kind of login link when `kind === "loginLink"`. */
	linkKind?: LoginLinkKind;
}

export interface RuleInput {
	parsed: ParsedEmail;
	/** The From address, only when DMARC passed for it (src/account/spam.ts). */
	authFrom: string | null;
	/** The owner has written to the authenticated sender. */
	contact: boolean;
	/** The owner has already sent a message in this email's thread (never a cold pitch). */
	threadParticipant?: boolean;
	/** The synced per-sender override (alerts.senderOverrides). */
	override: "alert" | "quiet" | null;
	/** Per-sender category from Setting `triage.senderCategory`. */
	senderCategory?: Category | null;
	/** The authenticated sender is listed in `triage.alertSenders`. */
	alertSender?: boolean;
	/** The message is from an authenticated sender and carries a sign-in link. */
	loginLink?: boolean;
	/** Envelope recipients for this delivery plus To/Cc, lowercased. */
	rcptTo?: string[];
	/** The owner's addresses (`allowedSenders()`), lowercased. Own domains are their domains. */
	own?: string[];
	/** The account's primary domain (`env.PRIMARY_DOMAIN`), lowercased. */
	primaryDomain?: string;
	/** Extra `@domain`s from Setting `triage.machineDomains` treated as own-domain dev services. */
	machineDomains?: string[];
	/** Addresses from Setting `triage.pitchAddresses`, lowercased. */
	pitchAddresses?: string[];
	/** Extra dev-tool addresses or `@domain`s from Setting `triage.devSenders`. */
	devSenders?: string[];
	/** Precomputed contextual login detection (codes + links across body & HTML). */
	login?: LoginDetection;
}

const MAX_FACT = 64;
const MAX_ROLLUP_KEY = 128;

export function header(parsed: ParsedEmail, name: string): string | null {
	const lower = name.toLowerCase();
	return parsed.headers.find(([n]) => n.toLowerCase() === lower)?.[1]?.trim() ?? null;
}

// GitHub notification reasons (docs.github.com "About notifications", checked 2026-12-06).
const GITHUB_HIGH = new Set([
	"mention",
	"team_mention",
	"review_requested",
	"assign",
	"security_alert",
]);
const GITHUB_LOW = new Set(["ci_activity", "subscribed", "push", "your_activity", "state_change"]);
const GITHUB_CI_SUBJECT = /\b(?:pr\s+)?run\s+(?:failed:|cancelled\b)/i;

/** `owner/repo#n` from GitHub's Message-ID or thread references, e.g. `<o/r/pull/12/c34@github.com>`. */
function githubItem(parsed: ParsedEmail): string | null {
	for (const id of [
		...(parsed.messageId ?? []),
		...(parsed.inReplyTo ?? []),
		...(parsed.references ?? []),
	]) {
		const m = /^([\w.-]+)\/([\w.-]+)\/(?:pull|issues|discussions)\/(\d+)/.exec(id);
		if (m) return `${m[1]}/${m[2]}#${m[3]}`;
	}
	return null;
}

/** `[FIRING:n] name (labels)` from an alert sender: the state and the alert name. */
function grafanaAlert(
	input: RuleInput,
	ownDomains: Set<string>,
): { firing: boolean; name: string } | null {
	const { authFrom } = input;
	if (!authFrom) return null;
	const domain = domainOf(authFrom);
	const local = localOf(authFrom);
	const allowed =
		input.alertSender ||
		GRAFANA_HOSTS.test(domain) ||
		ALERT_LOCALS.has(local) ||
		ownDomains.has(domain);
	if (!allowed) return null;
	const subject = input.parsed.subject ?? "";
	const m = GRAFANA_SUBJECT.exec(subject);
	if (!m) return null;
	// No regex over the rest: a lazy match with an optional tail is quadratic on long subjects.
	let name = subject.slice(m[0].length).trim();
	const paren = name.indexOf(" (");
	if (paren >= 0) name = name.slice(0, paren);
	return name ? { firing: m[1] !== "RESOLVED", name } : null;
}

const ROUTING_TEST_SUBJECT = /\[EMAIL-ROUTING-TEST\]/i;
const ROUTING_TEST_LOCAL = /routing[-_]?test/i;

/** First subdomain label (on 3+ label domains) commonly used for marketing/bulk mail. */
const MARKETING_SUBDOMAINS = new Set([
	"s",
	"e",
	"em",
	"email",
	"mail",
	"news",
	"info",
	"send",
	"mkt",
	"marketing",
	"promo",
	"go",
	"t",
]);

export function hasMarketingSubdomain(addr: string): boolean {
	const labels = domainOf(addr).split(".");
	return labels.length >= 3 && MARKETING_SUBDOMAINS.has(labels[0] ?? "");
}

export function isIcloudRelay(addr: string): boolean {
	return domainOf(addr) === "icloud.com" && localOf(addr).includes("_at_");
}

const NEWSLETTER_SUBDOMAINS = /^(?:news|newsletters?|digest|editorial|briefing|daily)\./;
const NEWSLETTER_LOCALS = /^(?:news|newsletters?|digest|editorial|briefing|editors)(?:$|[._-])/;
const NEWSLETTER_DOMAINS = new Set([
	"substack.com",
	"beehiiv.com",
	"ghost.io",
	"buttondown.email",
	"buttondown.com",
	"revue.email",
	"convertkit-mail.com",
	"ck.page",
	"kit.com",
	"morningbrew.com",
	"tldrnewsletter.com",
	"stratechery.com",
	"thegeneralist.com",
	"notboring.co",
	"every.to",
	"axios.com",
	"thereload.com",
	"thedispatch.com",
	"bloomberg.com",
	"nytimes.com",
	"wsj.com",
	"economist.com",
	"ft.com",
	"theinformation.com",
	"semafor.com",
	"puck.news",
	"platformer.news",
	"theverge.com",
	"arstechnica.com",
	"wired.com",
	"theatlantic.com",
	"newyorker.com",
	"techcrunch.com",
	"marginalrevolution.com",
	"worksinprogress.co",
	"diff.co",
]);

function inDomainSet(domain: string, set: Set<string>): boolean {
	if (set.has(domain)) return true;
	const parts = domain.split(".");
	if (parts.length >= 3) {
		const reg = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
		if (set.has(reg)) return true;
	}
	return false;
}

function isNewsletterSender(addr: string): boolean {
	const dom = domainOf(addr);
	return (
		NEWSLETTER_SUBDOMAINS.test(dom) ||
		NEWSLETTER_LOCALS.test(localOf(addr)) ||
		inDomainSet(dom, NEWSLETTER_DOMAINS)
	);
}

/** Consumer mailbox providers whose non-bulk, non-relay mail is treated as from a person. */
const CONSUMER_DOMAINS = new Set([
	"gmail.com",
	"googlemail.com",
	"outlook.com",
	"hotmail.com",
	"live.com",
	"yahoo.com",
	"icloud.com",
	"me.com",
	"aol.com",
	"proton.me",
	"protonmail.com",
	"hey.com",
	"fastmail.com",
]);

function isConsumerHuman(addr: string | null, bulk: boolean): boolean {
	if (!addr || bulk) return false;
	if (isIcloudRelay(addr)) return false;
	return CONSUMER_DOMAINS.has(domainOf(addr));
}

// Every pattern below is bounded, so no subject backtracks past a few dozen characters.
const TRANSACTIONAL_SUBJECT = new RegExp(
	[
		"\\breceipts?\\b",
		"\\border\\s*(?:#\\s*[a-z0-9]|(?:is\\s+)?(?:confirmed|received|updated?|shipped|delivered|arriving|cancelled|canceled))",
		"\\bupdate\\s+to\\s+your\\s+order\\b",
		"\\b(?:shipped|shipment|delivered|in[ -]+transit|out[ -]+for[ -]+delivery|expected\\s+delivery|arriving|tracking)\\b",
		"\\bstatement\\s+is\\s+available\\b",
		"\\b(?:your\\s+)?(?:monthly\\s+|billing\\s+|account\\s+|credit\\s+card\\s+)?statement\\b",
		"\\b(?:payment|invoice|refund|merchant\\s+credit|credit\\s+(?:was\\s+)?issued|reservation|confirmation|trip|itinerary|flight|booking|ticket)\\b",
		"\\bmembership\\s+(?:has\\s+been\\s+renewed|renewed|expires|expiring)\\b",
		"\\bsubscription\\s+(?:is\\s+)?(?:confirmed|renewing)\\b",
		"\\b(?:annual|membership)\\s+renewal\\b",
		"\\byour\\s+ride\\s+with\\b",
		"\\bwithdrawal\\s+(?:initiated|request|has\\s+been\\s+initiated)\\b",
		"\\border\\s+was\\s+filled\\b",
		"\\bship\\s+your\\s+return\\b",
		"\\breceived\\s+your\\s+inquiry\\b",
		"\\bticket\\s*#",
		"\\bshared\\s+some\\s+[^\\n]{1,40}\\s+account\\s+data\\b",
		"\\bbenefit\\s+elections\\b",
		"\\bcertificate\\s+of\\s+dissolution\\b",
		"\\baccept\\s+your\\s+certificate\\b",
		"\\byou\\s+received\\s+\\$",
		"\\byou\\s+updated\\b",
		"\\bsecurity\\s+alert\\b",
		"\\bvisit\\s+summary\\b",
		"\\bagreement\\s+signed\\b",
	].join("|"),
	"i",
);

const DAILY_DIGEST = /\bdaily\s+digest\b/i;
const CARRIER_SENDER =
	/(?:^|[.@_-])(?:usps|ups|fedex|dhl|informeddelivery|delivery|postal|shipping|tracking)(?:[.@_-]|$)/i;
const AUTOMATED_REPORT = /\b(?:daily|weekly|monthly)\s+(?:[a-z]{1,20}\s+){0,2}report\b/i;

const PROMO_SUBJECT =
	/\b(?:congrats|rewards?|early\s+access|last\s+day|invitation\s+is\s+waiting|missing\s+out|sale(?!\s+of\b)|free\s+trial|new\s+alerts?|ban(?:ned)?|grab)\b|\d{1,3}%\s*off\b/i;

// A receipt can carry a coupon. An offer can mention the customer's next order.
// Prefer evidence of a specific transaction over a sales footer or a generic list header.
const PURCHASE_STATUS = new RegExp(
	[
		String.raw`\b(?:order|invoice|booking|reservation|tracking)\s*(?:#|no\.?\b|number\b|id\b)\s{0,8}(?:is\b|:)?\s{0,8}(?=[a-z0-9-]{0,39}\d)[a-z0-9-]{3,40}\b`,
		String.raw`\b(?:order|payment|refund|booking|reservation|return|shipment|package|parcel)\s+(?:(?:has been|was|is|has)\s+)?(?:confirmed|received|shipped|dispatched|delivered|processed|approved|issued|refunded|cancelled|canceled|on the way|in transit|out for delivery)\b`,
		String.raw`\b(?:(?:order|booking|reservation|payment|shipping)\s+confirmation|(?:received|processed) your (?:order|payment|return)|(?:tickets?|bookings?) .{0,48}\b(?:confirmed|issued)|(?:your|payment|purchase)\s+receipt|thank(?:s| you) for your (?:purchase|order|payment))\b`,
		String.raw`\b(?:ready for (?:pick[- ]?up|collection)|(?:we['’]ve|we have) reserved (?:a |an |your )?(?:room|seat|table)|your (?:stay|room) (?:is |has been )?(?:booked|confirmed))\b`,
		String.raw`\b(?:order total|amount paid|total paid|total charged|payment amount|we (?:have )?charged)\s*:?\s*[$€£¥]\s*\d`,
	].join("|"),
	"i",
);
const OFFER = new RegExp(
	[
		String.raw`\b(?:free shipping|flash sale|presale|special offer|limited[- ]time offer|shop (?:now|the|our)|exclusive (?:deal|offer|discount)|promo code|coupon|clearance)\b`,
		String.raw`\b(?:for the price of one|free trial|subscribe (?:today|now)|(?:book|buy|pre[- ]?order) (?:today|now|by|your)|pre[- ]?orders? (?:are )?open|final hours|lowest price|from \$\d{1,4} (?:one way|round trip))\b`,
		String.raw`\b(?:save (?:up to )?(?:[$€£]\d|\d{1,3}\s*%)|\d{1,3}\s*%\s*off\b)`,
		String.raw`\b(?:(?:buy|order|pre-?order) now|reserve yours|welcome bonus|(?:earn|get) (?:a )?\$\d{1,5} bonus|restart your subscription|buy (?:one|1)[, ]{1,3}get (?:one|1)|upgrade (?:today|now)|first (?:month|year) free|new arrivals|back in stock|(?:left|forgot) (?:something|items)|your cart|complete your purchase)\b`,
	].join("|"),
	"i",
);
const EDITION =
	/\b(?:newsletter|(?:morning|evening|daily|weekly|monthly|weekend|sunday|saturday)\s+(?:digest|roundup|round-up|briefing|edition|recap|reads?|wrap-up)|issue\s*#?\s*\d+|this week in|top stories)\b/i;
const COMMERCIAL_ROLE =
	/^(?:orders?|receipts?|invoices?|billing|statements?|reservations?|shipping|tracking|shipment-tracking|payments?|returns?)$/;
const SERVICE_LOCAL =
	/(?:^|[.+_-])(?:cloud|server|bot|cron|root|system|monitor|grafana|alerts?|backup|postmaster|daemon|automation)(?:$|[.+_-])/;
function softVerdict(category: BuiltinCategory, reason: string, importance: Importance = "normal") {
	return { verdict: { category, reason, importance, rollupKey: null }, soft: true };
}

// Actionability upgrade patterns (docs/extensions/triage.md "Actionability filter"):
// Upgrade DMARC-authenticated transactional/service mail to importance="high" when immediate user
// action is required, even if the sender isn't normally high importance (e.g. Spotify payment failed).
// Every pattern is tightly bounded to prevent regex backtracking and false positives.
const ACTION_PAYMENT_FAILED = new RegExp(
	[
		"\\b(?:payment|charge|card|billing|auto[-\\s]?pay|transaction)\\s+(?:has\\s+)?(?:failed|declined|was\\s+declined|was\\s+unsuccessful|unsuccessful|couldn['’]?t\\s+be\\s+processed|could\\s+not\\s+be\\s+processed|problem|issue)\\b",
		"\\b(?:couldn['’]?t|could\\s+not|unable\\s+to)\\s+(?:process|charge|collect)\\s+(?:your\\s+)?(?:payment|credit\\s+card|debit\\s+card|card|subscription)\\b",
		"\\bproblem\\s+with\\s+your\\s+(?:payment|billing|card)\\b",
		"\\b(?:credit\\s+card|debit\\s+card|card\\s+on\\s+file|payment\\s+method)\\s+(?:has\\s+)?(?:expired|expiring|declined|failed)\\b",
		"\\b(?:update|fix)\\s+your\\s+(?:payment|billing)\\s+(?:method|details|information|info|card)\\b",
		"\\b(?:past\\s+due|payment\\s+(?:is\\s+)?overdue|unpaid\\s+(?:balance|invoice))\\b",
		"\\b(?:subscription|account|service|membership)\\s+(?:is\\s+on\\s+hold|will\\s+be\\s+(?:paused|suspended|canceled|cancelled)|has\\s+been\\s+(?:paused|suspended))\\b",
	].join("|"),
	"i",
);

const ACTION_SECURITY = new RegExp(
	[
		"\\b(?:unauthorized|suspicious|unrecognized|unusual)\\s+(?:sign[-\\s]?in|log[-\\s]?in|activity|access|transaction|charge)\\b",
		"\\b(?:password|passkey|email\\s+address)\\s+(?:was|has\\s+been)\\s+(?:changed|reset|updated)\\b",
		"\\b(?:2fa|mfa|two[-\\s]?factor|multi[-\\s]?factor)\\s+(?:was\\s+|has\\s+been\\s+)?(?:disabled|removed|turned\\s+off)\\b",
		"\\b(?:account|card)\\s+(?:has\\s+been\\s+)?(?:locked|frozen|compromised|restricted)\\b",
		"\\bfraud\\s+alert\\b",
	].join("|"),
	"i",
);

const ACTION_DISRUPTION = new RegExp(
	[
		"\\bflight\\s+(?:is\\s+|has\\s+been\\s+)?(?:canceled|cancelled|delayed|rebooked)\\b",
		"\\bgate\\s+change\\b",
		"\\b(?:delivery\\s+(?:exception|failed|attempt\\s+failed|unsuccessful)|unable\\s+to\\s+deliver|held\\s+at\\s+customs|action\\s+required\\s+to\\s+deliver)\\b",
	].join("|"),
	"i",
);

const ACTION_URGENT = new RegExp(
	[
		"\\bdomain\\s+(?:is\\s+)?(?:expiring|expired|failed\\s+to\\s+renew|in\\s+redemption)\\b",
		"\\b(?:signature\\s+requested|waiting\\s+for\\s+your\\s+signature|please\\s+sign\\s+this|requested\\s+your\\s+signature)\\b",
		"\\b(?:chargeback|dispute\\s+(?:opened|filed|received))\\b",
		"\\bfinal\\s+(?:notice|warning|demand)\\b",
		"\\[action\\s+required\\]|\\baction\\s+required:",
	].join("|"),
	"i",
);

const GROUP_MODERATION_REPORT = /\bmoderator['’]s\s+spam\s+report\b/i;
const CALENDAR_INVITE_SUBJECT =
	/^(?:(?:updated|canceled|cancelled)\s+)?invitation(?:\s+\[[^\]]+\])?:/i;

function isCalendarInvite(parsed: ParsedEmail): boolean {
	if (CALENDAR_INVITE_SUBJECT.test(parsed.subject ?? "")) return true;
	return parsed.parts.some((p) => p.type.toLowerCase() === "text/calendar");
}

/** True when `List-Id` matches a Google Group / mailing list backing a pitch address (`local@domain` -> `<local.domain>`). */
function matchesPitchListId(parsed: ParsedEmail, pitchSet: Set<string>): boolean {
	const listId = header(parsed, "List-Id")?.toLowerCase();
	if (!listId) return false;
	for (const addr of pitchSet) {
		const at = addr.indexOf("@");
		if (at <= 0) continue;
		const listToken = `${addr.slice(0, at)}.${addr.slice(at + 1)}`;
		if (listId.includes(`<${listToken}>`) || listId.includes(listToken)) return true;
	}
	return false;
}

/** True when `List-Id` is a portfolio company / investor-updates group on one of the owner's domains. */
function isPortfolioList(parsed: ParsedEmail, ownDomains: Set<string>): boolean {
	const listId = header(parsed, "List-Id")?.toLowerCase();
	if (!listId) return false;
	for (const dom of ownDomains) {
		if (listId.includes(`<portfolio.${dom}>`) || listId.includes(`portfolio.${dom}`)) return true;
	}
	return false;
}

/**
 * Checks whether a DMARC-authenticated, non-list, non-promo message demands user action (payment
 * failure, security notice, travel/delivery disruption, urgent account/legal action).
 */
export function actionableReason(parsed: ParsedEmail): string | null {
	const subject = parsed.subject ?? "";
	if (PROMO_SUBJECT.test(subject) || OFFER.test(subject)) return null;
	if (header(parsed, "List-Id")) return null;
	const text = `${subject}\n${(parsed.searchText || parsed.preview || "").slice(0, 2000)}`;
	if (ACTION_PAYMENT_FAILED.test(text)) return "action required: payment failed";
	if (
		ACTION_SECURITY.test(text) ||
		(/\bnew (?:sign[- ]?in|log[- ]?in|device)\b/i.test(text) &&
			/\b(?:if (?:this|it) wasn['’]t you|if you (?:do not|don['’]t) recognize|secure your account)\b/i.test(
				text,
			))
	)
		return "action required: security notice";
	if (ACTION_DISRUPTION.test(text)) return "action required: travel or delivery disruption";
	if (
		/\b(?:service interruption|power outage|service outage)\b/i.test(subject) &&
		/\b(?:restor(?:e|ing|ation)|affected|affecting)\b/i.test(text)
	)
		return "action required: service interruption";
	if (
		ACTION_URGENT.test(text) ||
		(/\b(?:tls|ssl|security) certificate\b/i.test(text) &&
			/\b(?:expired|renewal failed|failed to renew|expires tomorrow)\b/i.test(text))
	)
		return "action required: urgent notice";
	return null;
}

function defaultImportanceForCategory(
	category: Category,
	input: RuleInput,
	authFrom: string,
): Importance {
	if (category === "marketing" || category === "newsletter") return "low";
	if (category === "code") return "high";
	if (category === "person" && input.contact && !isBulk(input.parsed) && !isRoleSender(authFrom))
		return "high";
	return "normal";
}

function classifyBase(input: RuleInput): { verdict: Verdict; soft: boolean } {
	const { parsed } = input;
	const authFrom = input.authFrom ? input.authFrom.toLowerCase() : null;
	const subject = parsed.subject ?? "";
	const own = (input.own ?? []).map((a) => a.toLowerCase());
	const ownDomains = new Set(own.map(domainOf).filter(Boolean));
	const primary = input.primaryDomain?.trim().toLowerCase().replace(/^@/, "");
	if (primary) ownDomains.add(primary);
	const pitchAddresses = (input.pitchAddresses ?? []).map((a) => a.toLowerCase());
	const pitchSet = new Set(pitchAddresses);
	const devSenders = [...BUILTIN_DEV_SENDERS, ...(input.devSenders ?? [])];

	// 1b. Sender-wide category overrides (Sure login codes/links already ran above Mute in classifyDetailed).
	if (authFrom && input.senderCategory) {
		return {
			verdict: {
				importance: defaultImportanceForCategory(input.senderCategory, input, authFrom),
				reason: "sender category",
				category: input.senderCategory,
				rollupKey: null,
			},
			soft: false,
		};
	}

	// 2. Dev, GitHub: any authenticated github.com or *.github.com sender, regardless of List-Id / Precedence.
	if (
		authFrom &&
		(domainOf(authFrom) === "github.com" || domainOf(authFrom).endsWith(".github.com"))
	) {
		const ghReason = header(parsed, "X-GitHub-Reason")?.toLowerCase() ?? null;
		const item = githubItem(parsed);
		const rollupKey = item ? `github:${item}`.slice(0, MAX_ROLLUP_KEY) : null;
		const isCi = ghReason === "ci_activity" || GITHUB_CI_SUBJECT.test(subject);
		const ghState = isCi
			? /\bcancelled\b/i.test(subject)
				? "cancelled"
				: "failing"
			: /\bmerged\b/i.test(subject)
				? "merged"
				: /\bclosed\b/i.test(subject)
					? "closed"
					: "open";
		const meta = {
			messageType: ghReason ?? (isCi ? "ci_run" : "github"),
			...(item ? { subjectKey: item } : {}),
			state: ghState,
		};
		if (ghReason) {
			return {
				verdict: {
					importance: GITHUB_HIGH.has(ghReason)
						? "high"
						: GITHUB_LOW.has(ghReason) || isCi
							? "low"
							: "normal",
					reason: `GitHub: ${ghReason.replace(/_/g, " ")}`,
					category: "dev",
					rollupKey,
					...meta,
				},
				soft: false,
			};
		}
		return {
			verdict: {
				importance: isCi ? "low" : "normal",
				reason: isCi ? "GitHub: Actions run" : "GitHub",
				category: "dev",
				rollupKey,
				...meta,
			},
			soft: false,
		};
	}

	// 3. Dev, alerts: [FIRING:n] / [RESOLVED] from Grafana Cloud, alertSenders, monitoring local, or own domain.
	const grafana = grafanaAlert(input, ownDomains);
	if (grafana) {
		const { firing } = grafana;
		return {
			verdict: {
				importance: firing ? "normal" : "low",
				reason: firing ? "alert firing" : "alert resolved",
				category: "dev",
				rollupKey: `grafana:${grafana.name.toLowerCase()}`.slice(0, MAX_ROLLUP_KEY),
				messageType: firing ? "alert_firing" : "alert_resolved",
				subjectKey: grafana.name.toLowerCase(),
				state: firing ? "firing" : "resolved",
			},
			soft: false,
		};
	}

	// 4. Dev, listed dev-tool senders (built-in list + triage.devSenders).
	if (authFrom && senderMatches(authFrom, devSenders)) {
		return {
			verdict: { importance: "normal", reason: "dev sender", category: "dev", rollupKey: null },
			soft: false,
		};
	}

	// Sharing the mailbox owner's domain does not make a family member a machine.
	// Honor explicitly configured service domains even for unrecognized local parts.
	const isTest =
		ROUTING_TEST_SUBJECT.test(subject) ||
		(!!authFrom && ROUTING_TEST_LOCAL.test(localOf(authFrom)));
	const bulk = isBulk(parsed);
	if (
		authFrom &&
		!input.contact &&
		isOwnDomainMachine(
			authFrom,
			own,
			isTest || bulk || isRoleSender(authFrom) || SERVICE_LOCAL.test(localOf(authFrom))
				? input.primaryDomain
				: undefined,
			input.machineDomains,
			pitchAddresses,
		)
	) {
		return {
			verdict: {
				importance: isTest ? "low" : "normal",
				reason: isTest ? "routing test" : "own-domain service",
				category: "dev",
				rollupKey: null,
			},
			soft: false,
		};
	}

	// 7b. Google Groups spam moderation noise -> low-priority other (never a pitch or newsletter).
	if (GROUP_MODERATION_REPORT.test(subject)) {
		return {
			verdict: {
				importance: "low",
				reason: "group moderation report",
				category: "other",
				rollupKey: null,
			},
			soft: false,
		};
	}

	// 7c. Own-domain portfolio mailing list (e.g. portfolio@example.org: Carta certificates,
	//     investor updates, dissolution notices) -> transactional/normal, never pitch or newsletter.
	if (isPortfolioList(parsed, ownDomains)) {
		return {
			verdict: {
				importance: "normal",
				reason: "portfolio update",
				category: "transactional",
				rollupKey: null,
			},
			soft: false,
		};
	}

	// 8. Pitch: cold inbound mail delivered to a pitch address (or its Google Group List-Id),
	//    NEVER for known contacts, threads the owner already participated in, calendar invites,
	//    or machine/promo/transactional senders.
	if (
		pitchSet.size > 0 &&
		!input.contact &&
		!input.threadParticipant &&
		!isCalendarInvite(parsed)
	) {
		const rcpts = (input.rcptTo ?? []).map((a) => a.toLowerCase());
		const viaPitchList = matchesPitchListId(parsed, pitchSet);
		if (viaPitchList || rcpts.some((r) => pitchSet.has(r))) {
			const fromAddr = authFrom ?? parsed.from?.[0]?.email?.toLowerCase() ?? "";
			const fromPitch = !!fromAddr && pitchSet.has(fromAddr);
			// A pitch Google Group (e.g. team@example.org) adds its own List-Id / List-Unsubscribe /
			// Precedence: list headers; don't let those group headers hide a human founder's cold pitch.
			const externalBulk = viaPitchList ? false : bulk;
			const machinePitch =
				!fromPitch &&
				(externalBulk ||
					TRANSACTIONAL_SUBJECT.test(subject) ||
					PROMO_SUBJECT.test(subject) ||
					(!!fromAddr &&
						(isRoleSender(fromAddr) ||
							hasMarketingSubdomain(fromAddr) ||
							isIcloudRelay(fromAddr))));
			if (!machinePitch) {
				return {
					verdict: {
						importance: "normal",
						reason: "pitch address",
						category: "pitch",
						rollupKey: null,
					},
					soft: false,
				};
			}
		}
	}

	// 9. Known contact (authenticated, not bulk, not a role/no-reply address).
	if (authFrom && input.contact && !bulk && !isRoleSender(authFrom))
		return {
			verdict: { importance: "high", reason: "known contact", category: "person", rollupKey: null },
			soft: false,
		};

	// 9b. Actionability upgrade (DMARC-authenticated, non-notifier, non-list, non-promo):
	// upgrades automated/service notices requiring immediate action (e.g. Spotify credit card charge
	// failing, security alert, flight cancelled, delivery exception) to high importance while
	// keeping the transactional category. Important takes priority in the inbox.
	const role = !!authFrom && isRoleSender(authFrom);
	const threadReply = input.threadParticipant || (parsed.inReplyTo?.length ?? 0) > 0;
	const humanSender = isConsumerHuman(authFrom, bulk) || (threadReply && !role && !bulk);
	const machine =
		!!authFrom &&
		isNotifier(parsed, authFrom, {
			alertSender: input.alertSender,
			devSenders: input.devSenders,
		});
	if (authFrom && !machine && !humanSender) {
		const action = actionableReason(parsed);
		if (action) {
			return {
				verdict: {
					importance: "high",
					reason: action,
					category: "transactional",
					rollupKey: null,
				},
				soft: false,
			};
		}
	}

	// Personal mail may mention a delivery or ask about a sale. Broad topic words
	// and amounts in quoted history are especially misleading in these conversations.
	const reply = threadReply || /^\s*(?:re|fw|fwd):/i.test(subject);
	const preview = (parsed.preview ?? "").slice(0, 400);
	const campaign =
		!!authFrom &&
		/^(?:deals?|offers?|promo(?:tions?)?|sales|marketing)(?:$|[._-])/.test(localOf(authFrom));
	const commercialRole = !!authFrom && COMMERCIAL_ROLE.test(localOf(authFrom));
	const senderHint =
		role || commercialRole || bulk || campaign || (!!authFrom && hasMarketingSubdomain(authFrom));
	const question =
		/^(?:quick question|can (?:we|you)|could (?:we|you)|what about|are (?:we|you))\b/i.test(
			subject,
		);
	const personalNote = /^(?:I(?:['’]|\s)|could you\b|can you\b)/i.test(preview);
	if (
		!bulk &&
		!role &&
		(reply ||
			isCalendarInvite(parsed) ||
			humanSender ||
			(!senderHint && (question || personalNote)))
	)
		return authFrom
			? softVerdict("person", "unknown sender")
			: softVerdict("other", "no rule matched");

	const hasListId = !!header(parsed, "List-Id");
	const editorial = hasListId || (!!authFrom && isNewsletterSender(authFrom));
	const topic = TRANSACTIONAL_SUBJECT.test(subject);
	const promo = PROMO_SUBJECT.test(subject);
	const digest = DAILY_DIGEST.test(subject) && !!authFrom && CARRIER_SENDER.test(authFrom);
	if (!humanSender && (PURCHASE_STATUS.test(subject) || digest))
		return softVerdict("transactional", "transactional subject");
	if (authFrom && !humanSender && !reply && PURCHASE_STATUS.test(preview))
		return softVerdict("transactional", topic ? "transactional subject" : "transaction details");

	const edition = EDITION.test(subject);
	const article =
		/\b(?:this (?:week|month)[’']s (?:\w+ ){0,2}newsletter|in this (?:week[’']s |month[’']s )?(?:edition|issue|newsletter|essay)|top stories|read (?:the )?(?:full )?(?:essay|article|story)|from (?:the|our) newsroom)\b/i.test(
			preview,
		);
	if (bulk && article && (edition || editorial) && !topic)
		return softVerdict("newsletter", "editorial issue", "low");
	if (OFFER.test(subject) || /\bsale\b(?!\s+of\b)/i.test(subject) || (promo && !topic))
		return softVerdict("marketing", "promotional subject", "low");
	if (editorial && edition && !promo && !commercialRole)
		return softVerdict("newsletter", hasListId ? "mailing list" : "newsletter", "low");
	// A pair of commercial cues can identify a campaign even without list headers.
	const invitation = /\b(?:book|pre[- ]?orders?|shop|save|buy|subscribe|reserve|upgrade|redeem)\b/i;
	const incentive =
		/\b(?:free|complimentary|limited time|discount|bonus|special|exclusive|fares?)\b|\$\d{1,5}|\d{1,3}%/i;
	const promotion =
		invitation.test(preview) &&
		incentive.test(`${preview} ${subject}`) &&
		(senderHint ||
			/\b(?:offer|price|sale|fares?|pre[- ]?orders?|discount|subscribe|shop|redeem)\b/i.test(
				preview,
			));
	const cart =
		/\b(?:your (?:cart|basket)|left (?:items?|something) behind)\b/i.test(preview) &&
		/\b(?:check ?out|(?:finish|complete) your (?:order|purchase))\b/i.test(preview);
	if (
		!topic &&
		(campaign ||
			(!reply && ((authFrom && (cart || promotion)) || (senderHint && OFFER.test(preview)))))
	)
		return softVerdict("marketing", "marketing campaign", "low");

	// Transactional subjects with no stronger contradictory evidence.
	if (!humanSender && topic) return softVerdict("transactional", "transactional subject");
	if (!humanSender && AUTOMATED_REPORT.test(subject))
		return softVerdict("transactional", "automated report", "low");
	if (editorial) return softVerdict("newsletter", hasListId ? "mailing list" : "newsletter", "low");

	// Delivery format alone should not turn a schedule or maintenance notice into an ad.
	if (bulk && /\b(?:hours|closure|closing|scheduled maintenance|service update)\b/i.test(subject))
		return softVerdict("other", "service bulletin");
	const prec = header(parsed, "Precedence")?.toLowerCase();
	if (
		header(parsed, "List-Unsubscribe") ||
		prec === "bulk" ||
		prec === "junk" ||
		(authFrom && (hasMarketingSubdomain(authFrom) || isIcloudRelay(authFrom)))
	)
		return softVerdict("marketing", "marketing mail", "low");

	if (commercialRole) return softVerdict("transactional", "automated sender");
	// No-reply, support, and notification addresses alone don't establish a purchase.
	if (authFrom && !role && !bulk) return softVerdict("person", "unknown sender");
	return softVerdict("other", "no rule matched");
}

/** Runs the rules and reports whether the verdict came from a soft rule (eligible for model override). */
export function classifyDetailed(input: RuleInput): { verdict: Verdict; soft: boolean } {
	// 1. Sure login code/link runs ABOVE mute and sender-category overrides (blocked mail already
	//    went to Junk before triage). Probable logins continue down the ladder with a copy chip.
	if (input.authFrom) {
		const login = input.login ?? detectLogin(input.parsed, { authFrom: input.authFrom });
		if (login.tier === "sure") {
			const isCodeMatch = login.primaryKind === "code";
			return {
				verdict: {
					importance: "high",
					reason: isCodeMatch ? "sign-in code" : "sign-in link",
					category: "code",
					rollupKey: null,
					...(login.primaryKind ? { loginKind: login.primaryKind } : {}),
				},
				soft: false,
			};
		}
		if (input.loginLink) {
			return {
				verdict: {
					importance: "high",
					reason: "sign-in link",
					category: "code",
					rollupKey: null,
					loginKind: "signIn",
				},
				soft: false,
			};
		}
	}
	// 2. Sender overrides (need an authenticated sender).
	if (input.authFrom && input.override === "quiet")
		return {
			verdict: { importance: "low", reason: "sender muted", category: "other", rollupKey: null },
			soft: false,
		};
	const base = classifyBase(input);
	if (input.authFrom && input.override === "alert")
		return {
			verdict: { ...base.verdict, importance: "high", reason: "sender marked important" },
			soft: false,
		};
	return base;
}

export function classify(input: RuleInput): Verdict {
	return classifyDetailed(input).verdict;
}

const UPS = /\b1Z[0-9A-Z]{16}\b/g;
const USPS = /\b9[2-5]\d{18,20}\b/g;
const FEDEX = /\b(?:\d{12}|\d{15})\b/g;
// Every repetition is bounded, so no input backtracks past a few dozen characters.
const ORDER = /\border\s{0,3}(?:#|no\.?|number)\s{0,3}:?\s{0,3}([A-Z0-9][A-Z0-9-]{3,39})\b/gi;
const TOTAL =
	/\b(?:order\s{1,3}|grand\s{1,3})?total:?\s{0,3}((?:US)?[$€£]\s?\d[\d,]{0,15}\.\d{2})/gi;
const FACT_TEXT_BYTES = 8192;
const MAX_FACTS = 10;

/**
 * Codes, tracking numbers, order numbers and totals, from the subject and the first 8 KB of text.
 * None for mail whose sender isn't authenticated, so a forged message can't plant a code.
 */
export function keyFacts(
	parsed: ParsedEmail,
	authFrom: string | null,
	links: string[] = [],
	_notifierOpts: Record<string, unknown> = {},
	login?: LoginDetection,
): KeyFact[] {
	if (!authFrom) return [];
	const text = `${parsed.subject ?? ""}\n${parsed.searchText.slice(0, FACT_TEXT_BYTES)}`;
	const out: KeyFact[] = [];
	const add = (kind: KeyFact["kind"], value: string, extra?: Partial<KeyFact>) => {
		const v = value.slice(0, MAX_FACT);
		if (out.length < MAX_FACTS && !out.some((f) => f.kind === kind && f.value === v))
			out.push({ kind, value: v, ...extra });
	};
	const det = login ?? detectLogin(parsed, { authFrom });
	if (det.code && det.code.tier !== "none") {
		add(
			"code",
			det.code.code,
			det.code.tier === "probable" ? { confidence: "probable" } : undefined,
		);
	}
	// A link is kept whole (cleanLink() caps it at 1024 characters); a cut link is useless.
	for (const l of det.links) {
		if (l.tier === "none") continue;
		if (out.length < MAX_FACTS && !out.some((f) => f.value === l.url))
			out.push({
				kind: "loginLink",
				value: l.url,
				...(l.tier === "probable" ? { confidence: "probable" as const } : {}),
				...(l.kind !== "signIn" ? { linkKind: l.kind } : {}),
			});
	}
	for (const l of links)
		if (out.length < MAX_FACTS && !out.some((f) => f.value === l))
			out.push({ kind: "loginLink", value: l });
	for (const m of text.matchAll(UPS)) add("tracking", m[0]);
	for (const m of text.matchAll(USPS)) add("tracking", m[0]);
	if (/\bfedex\b/i.test(text)) for (const m of text.matchAll(FEDEX)) add("tracking", m[0]);
	for (const m of text.matchAll(ORDER)) add("order", m[1] as string);
	for (const m of text.matchAll(TOTAL)) add("total", (m[1] as string).replace(/\s/g, ""));
	return out;
}

const ASK =
	/\?|\b(can you|could you|would you|will you|please|let me know|let us know|thoughts on|any update)\b/i;

/** The message text above the quoted part and the signature. */
export function ownText(parsed: ParsedEmail): string {
	const lines: string[] = [];
	for (const line of parsed.searchText.slice(0, FACT_TEXT_BYTES).split(/\r?\n/)) {
		if (/^\s*>/.test(line)) continue;
		if (/^On .+ wrote:\s*$/.test(line) || /^-- ?$/.test(line)) break;
		if (/^-{2,}\s*(Original|Forwarded) Message/i.test(line)) break;
		lines.push(line);
	}
	return lines.join(" ").replace(/\s+/g, " ").trim();
}

/**
 * The sentence asking the owner for something, when the message is to the owner directly, from
 * an authenticated person, and asks a question or makes a request. Null otherwise.
 */
export function replyAsk(input: RuleInput, own: string[]): string | null {
	const { parsed, authFrom } = input;
	if (!authFrom || own.includes(authFrom) || isBulk(parsed) || isRoleSender(authFrom)) return null;
	if (input.override === "quiet" || input.loginLink || input.login?.tier === "sure") return null;
	if (!input.login && detectLogin(parsed, { authFrom }).tier === "sure") return null;
	const to = (parsed.to ?? []).map((a) => a.email.toLowerCase());
	if (!to.some((a) => own.includes(a))) return null;
	// A "?" inside a URL's query string isn't a question.
	const sentences = ownText(parsed)
		.replace(/\b(?:https?|mailto):\S{0,2048}/gi, " ")
		.split(/(?<=[.?!])\s+/)
		.filter((s) => s.length > 3);
	// A question beats a request; the first of each kind wins.
	const pick = sentences.find((s) => s.includes("?")) ?? sentences.find((s) => ASK.test(s));
	return pick ? pick.slice(0, 300) : null;
}
