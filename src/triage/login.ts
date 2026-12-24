// SPDX-License-Identifier: AGPL-3.0-only
// A potential credential makes the message sensitive. Only an explicit account
// challenge with one directly bound value can become a sign-in action.
import type { ParsedEmail } from "../mailcore";
import {
	cleanLink,
	hasHtmlBody,
	type LoginAnchor,
	loginAnchors,
	startsLoginHistory,
	visibleLoginText,
} from "../push/links";
import { domainOf } from "../push/policy";
import { isCalendarInvite, noticeKind } from "./notices";

export type LoginTier = "sure" | "probable" | "none";
export type LoginLinkKind = "signIn" | "verify" | "reset" | "subscribe";
type Purpose = Exclude<LoginLinkKind, "subscribe">;

export interface LoginCodeMatch {
	code: string;
	tier: LoginTier;
	score: number;
	purpose: Purpose;
}

export interface LoginLinkMatch {
	url: string;
	kind: LoginLinkKind;
	tier: LoginTier;
	score: number;
}

export interface LoginDetection {
	code: LoginCodeMatch | null;
	links: LoginLinkMatch[];
	tier: LoginTier;
	primaryKind: "code" | LoginLinkKind | null;
	/** Keep possible credentials local, even when no action is shown. */
	sensitive: boolean;
}

export interface LoginDetectOptions {
	/** Authenticated From address, only when DMARC passed. */
	authFrom: string | null;
	raw?: Uint8Array | undefined;
	anchors?: readonly LoginAnchor[] | undefined;
	suppressed?: boolean | undefined;
	/** Accepted for older callers. Sender history cannot establish message purpose. */
	senderPrior?: number | undefined;
}

const MAX_BODY = 8192;
const URL_PATTERN = /https?:\/\/[^\s<>"')\]]+/gi;

/** Compare templates only within one authenticated sender. Normalize variable
 * fields before fingerprinting, including codes, IDs, addresses and URLs.
 * The key is used solely to suppress a repeated false positive. */
export function loginTemplate(parsed: ParsedEmail): string {
	function normalize(text: string) {
		return text
			.slice(0, 512)
			.replace(URL_PATTERN, " ")
			.replace(/\S{1,80}@\S{1,255}/g, " ")
			.toLowerCase()
			.split(/[^\p{L}\p{N}_-]+/u)
			.filter((word) => word && !/\p{N}/u.test(word))
			.slice(0, 24)
			.join(" ");
	}
	// The stored parse retains the preview, but not the full text.
	const shape = `${normalize(parsed.subject ?? "")}\n${normalize(parsed.preview ?? "")}`;
	let hash = 0x811c9dc5;
	for (let i = 0; i < shape.length; i++) {
		hash = Math.imul(hash ^ shape.charCodeAt(i), 0x01000193);
	}
	return `v1-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export function stripQuotedAndFooter(text: string): string {
	const lines: string[] = [];
	// Cutting across the budget can make a longer ID look like a code.
	const limit =
		text.length > MAX_BODY ? Math.max(0, text.lastIndexOf("\n", MAX_BODY)) : text.length;
	for (const line of text.slice(0, limit).split(/\r?\n/)) {
		const s = line.trim().replace(/\s+/g, " ");
		if (startsLoginHistory(s)) break;
		if (s) lines.push(s);
	}
	return lines.join("\n");
}

// Privacy looks at the original text as well as the visible body. A quoted
// challenge, meeting credential or secondary document password still matters.
const PRIVATE_TEXT =
	/\b(?:otp|2fa|mfa|passcode|one[- ]time (?:password|code|link)|(?:sign[- ]?in|log[- ]?in|verification|security|authentication|access|device|confirmation|password[- ]reset) (?:code|link|pin|token)|magic link|password reset|reset (?:your )?password|(?:verify|confirm) (?:your )?(?:email|account|identity)|your code is|alternate signing method|(?:use|enter) (?:this |the )?code (?:to sign in|to log in)|code[: ]+\d{4,8})\b|@[\w.-]+\s+#[\w-]{4,}/i;
const PRIVATE_URL =
	/[?&#](?:token|code|otp|ticket|login_token|magic_token|oobcode|token_hash)=|\/(?:magic|verify|auth\/callback|reset[-_]?password|signing)(?:[/?#.]|$)/i;
const MEETING =
	/\b(?:meeting|conference|webinar|dial[- ]?in|call[- ]?in)\s+(?:id|number|(?:access\s+|log[- ]?in\s+)?code|passcode|pin)\b|\bphone\s+log[- ]?in\s+code\b|\b(?:join by phone|join with google meet|join (?:zoom|microsoft teams) meeting|one[ -]tap mobile|teams\.microsoft\.com\/l\/meetup-join\/|zoom\.us\/j\/|meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3})/i;
const SUBSCRIPTION =
	/\b(?:(?:confirm|verify) (?:your )?(?:subscription|newsletter)|confirm you want to (?:subscribe|receive)|yes,? subscribe me|subscribe to (?:our )?newsletter)\b/i;
const DELIVERY_REPORT =
	/\b(?:delivery status notification|undelivered mail|mail delivery failed|delivery (?:incomplete|failure|failed|has failed)|returned mail|message not delivered)\b/i;
const OTHER_SUBJECT =
	/^(?:re|fw|fwd):|\b(?:how to (?:sign|log) in|invoices?|receipts?|statements?|(?:automatic )?payment (?:due|received|confirmation|reminder|scheduled|declined|failed)|bill (?:is )?(?:due|ready)|billing (?:notice|summary)|order (?:confirmation|received|shipped)|reservation|booking|itinerary|tracking|shipment|delivery|pickup|gift card|coupon|promo code|newsletter|digest|news|signature (?:requested|required)|(?:review|sign) (?:your |the |this )?(?:agreement|document|envelope)|password (?:was |has been )?(?:changed|updated)|security alert)\b/i;
const OTHER_TASK =
	/\b(?:alternate signing method|access documents|security code (?:to|for) (?:your |the )?(?:envelope|documents?)|(?:view|pay|download) (?:your |this |the )?(?:invoice|statement|bill)|(?:invoice|order) (?:id|number)|(?:review|sign) (?:your |this |the )?(?:document|envelope|agreement)|(?:discount|promo|coupon|voucher|referral) code|at checkout|redeem (?:this |your )?(?:coupon|code)|free shipping|off your (?:order|next))\b/i;
const RESET =
	/\b(?:reset (?:your |my )?password|password[- ]reset|recover (?:your )?account|account recovery|forgot(?:ten)? (?:your )?password)\b/i;
const VERIFY =
	/\b(?:(?:verify|confirm) (?:your |my |this |the )?(?:new )?(?:email|account|identity|device)|activate (?:your )?account|(?:device|email|account|identity) verification|complete (?:your )?(?:registration|sign[- ]?up))\b/i;
const SIGN_IN =
	/\b(?:sign[- ]?in|log[- ]?in|signing in|logging in|authenticate|magic link|one[- ]time link)\b/i;
const CODE_LABEL =
	/\b(?:(?:verification|sign[- ]?in|log[- ]?in|one[- ]time|otp|2fa|mfa|two[- ]factor|authentication|auth|password[- ]reset) (?:code|pin|passcode|token)|one[- ]time password|otp)\b/i;

function purpose(text: string): Purpose | null {
	if (RESET.test(text)) return "reset";
	if (VERIFY.test(text)) return "verify";
	if (SIGN_IN.test(text)) return "signIn";
	return null;
}

// A candidate must be a whole token. No fragments of compound identifiers,
// phone numbers, masked card numbers, URLs, monetary amounts or year fields.
const TOKEN = /\b(?:\d{3}[- ]\d{3}|\d{4,8}|[A-Z0-9]{3,5}-?[A-Z0-9]{3,5})\b/g;
const DIRECT_LABEL = new RegExp(`${CODE_LABEL.source}$`, "i");
const REVERSE_LABEL = new RegExp(
	`^ is (?:your |the )?(?:[\\w.-]{1,24} )?${CODE_LABEL.source}`,
	"i",
);
const SUBJECT_LABEL = /^(?:your (?:[\w.-]{1,24} )?)?(?:security code|passcode)(?: is|:|$)/i;
const GENERIC_LABEL =
	/(?:^|[.!?] )(?:code|passcode|pin)$|\b(?:your|this|the|security|access|following|enter|use|type|input) (?:code|passcode|pin)$/i;
const AFTER_TOKEN =
	/^ (?:to (?:finish |complete |continue )?(?:your )?(?:sign[- ]?in|log[- ]?in|signing in|logging in|authenticate|verify (?:your )?(?:email|identity|account|device)|reset (?:your )?password)|(?:on|in|at) (?:the |your )?(?:sign[- ]?in|log[- ]?in|verification|reset) screen)\b/i;
const DOMAIN_BOUND = /^@([a-z0-9.-]+\.[a-z]{2,})\s+#([a-z0-9-]{4,12})$/i;

function boundCode(
	prefix: string,
	suffix: string,
	subject: string,
	firstBlock: boolean,
): Purpose | null {
	const lead = prefix.replace(/(?: is)? *[:#-]? *$/i, "");
	const kind = purpose([subject, prefix, suffix].join(" "));
	// Allow a short account or sign-in modifier, never an arbitrary gap
	// between the label and value.
	const label = lead.replace(
		/ (?:for (?:your |the )?(?:[\w.-]{1,24} ){0,3}(?:account|device)|to (?:sign[- ]?in|log[- ]?in|verify (?:your )?(?:account|device|email)))$/i,
		"",
	);
	if (DIRECT_LABEL.test(label) || REVERSE_LABEL.test(suffix)) return kind ?? "signIn";

	// "Enter 123456 to sign in" and "Use this code to sign in: 123456".
	if (
		(/\b(?:enter|use|type|input)(?: (?:the |this |your )?(?:code|pin|passcode))?$/i.test(lead) &&
			AFTER_TOKEN.test(suffix)) ||
		/\b(?:enter|use|type|input) (?:this |the |your )?(?:verification |security )?(?:code|pin|passcode) to (?:sign[- ]?in|log[- ]?in|authenticate)(?: to join the meeting)?$/i.test(
			lead,
		)
	)
		return kind ?? "signIn";

	// A generic label needs an independent challenge. A subject may bind
	// a code presented as the first block, never any later standalone ID.
	const explicit = CODE_LABEL.test(subject) || SUBJECT_LABEL.test(subject);
	if (
		explicit &&
		(firstBlock || (SUBJECT_LABEL.test(lead) && /\b(?:security code|passcode)$/i.test(lead)))
	)
		return kind ?? "signIn";
	if (!GENERIC_LABEL.test(lead)) return null;
	if (explicit || purpose(subject)) return kind ?? "signIn";

	// Some portals put authentication instructions before "Code:" and
	// safety language after it, others identify the device challenge last.
	if (
		kind &&
		/\b(?:use|enter|type) (?:it|(?:the |this )?code)\b/i.test(suffix) &&
		(/\b(?:never|do not|don[’']?t) share\b/i.test(suffix) || /\bsecurity code$/i.test(lead))
	)
		return kind;
	return null;
}

function codes(subject: string, body: string, authFrom: string | null) {
	const found = new Map<string, Purpose>();
	const last = body.split("\n").at(-1) ?? "";
	const bound = DOMAIN_BOUND.exec(last);
	if (bound) {
		const [, host, token] = bound;
		if (
			!host ||
			!token ||
			!/\d/.test(token) ||
			(authFrom && !aligned(host, authFrom)) ||
			!(
				CODE_LABEL.test(subject) ||
				purpose(subject) ||
				/\b(?:use|enter|type) (?:the |this |your )?code\b/i.test(body)
			)
		)
			return null;
		found.set(token.replaceAll("-", ""), purpose(subject) ?? "signIn");
	}
	for (const source of [subject, body]) {
		const text = source.replace(URL_PATTERN, " ");
		for (const m of text.matchAll(TOKEN)) {
			const raw = m[0];
			if (
				!/\d/.test(raw) ||
				/^(?:19|20)\d\d$|^X{2,}\d+$/.test(raw) ||
				(!/[A-Z]/.test(raw) && !/^(?:\d{4,8}|\d{3}[- ]\d{3})$/.test(raw))
			)
				continue;
			const before = text.slice(Math.max(0, m.index - 144), m.index);
			const after = text.slice(m.index + raw.length, m.index + raw.length + 180);
			if (/[-/.$€£¥*…]$|\d $/.test(before) || /^[-/]|^\.\d|^ \d{3,}\b/.test(after)) continue;
			const firstBlock =
				source === body && m.index === 0 && (after === "" || after.startsWith("\n"));
			const kind = boundCode(
				before.replace(/\s+/g, " "),
				after.replace(/\s+/g, " "),
				subject,
				firstBlock,
			);
			// "123456 or 654321" cannot be resolved by picking the first.
			if (kind && /^(?:\s*(?:or|and|,|\/)\s*|\n)\b[A-Z0-9-]{4,11}\b/.test(after)) return null;
			if (kind) found.set(/^\d{3}[- ]\d{3}$/.test(raw) ? raw.replace(/[ -]/g, "") : raw, kind);
		}
	}
	if (found.size > 1) return null;
	const [single] = found;
	return single ? { code: single[0], purpose: single[1] } : undefined;
}

function aligned(host: string, authFrom: string): boolean {
	const sender = domainOf(authFrom);
	const target = host.toLowerCase();
	return !!sender && (target === sender || target.endsWith(`.${sender}`));
}

const LINK_PATH =
	/\/(?:sign[-_]?in|log[-_]?in|magic(?:[-_]?link)?|reset[-_]?password|auth\/callback|verify|confirm|activate|otp|reset)(?:[/.]|$)/i;
const NON_LOGIN_LINK =
	/\b(?:unsubscribe|preferences|support|privacy|terms|billing|invoice|agreement|document|signing|order|activity|newsletter|subscription|promo|coupon|payment|tracking|download|article|purchase|manage|view)\b/i;
const CTA =
	/^(?:(?:please |click (?:here )?to )?(?:sign[- ]?in|log[- ]?in|use (?:the |your )?magic link|approve (?:your |this |new )?sign[- ]?in|complete (?:your )?login)|(?:verify|confirm) (?:your |my )?(?:account|email|identity|device)|activate (?:your )?account|reset (?:my |your )?password|recover (?:your )?account)\b/i;
const GENERIC_BUTTON = /^(?:click here|here|continue|open|verify|confirm|activate|go)$/i;

function hasToken(url: URL): boolean {
	for (const [name, value] of url.searchParams) {
		if (
			/^(?:token|t|code|otp|ticket|login_token|magic_token|oobcode|token_hash)$/i.test(name) &&
			value.trim()
		)
			return true;
	}
	return url.pathname.split("/").some((part) => /^[\w.~-]{24,}$/.test(part) && /\d/.test(part));
}

function links(
	subject: string,
	body: string,
	anchors: readonly LoginAnchor[],
	html: boolean,
	authFrom: string | null,
) {
	const candidates = new Map<string, Purpose>();
	const subjectKind = purpose(subject);
	const explicit = subjectKind || /\bverification link\b/i.test(subject);
	const shortChallenge =
		body.length <= 600 &&
		(/^(?:your (?:\w+ )?link\b|welcome back\b)/i.test(subject) ||
			/\b(?:link expires|link is valid for|expires in \d+ minutes|one[- ]time link|single[- ]use link|didn[’']t request)\b/i.test(
				body,
			));
	const add = (href: string, label: string, context: string) => {
		const clean = cleanLink(href);
		if (!clean) return;
		const url = new URL(clean);
		if (url.port || !hasToken(url) || NON_LOGIN_LINK.test(`${label} ${url.pathname}`)) return;
		const path = LINK_PATH.test(url.pathname);
		const direct = CTA.test(label);
		const nearby = purpose(context.replace(URL_PATTERN, " "));
		// A challenge URL alone cannot identify what the recipient was
		// asked to do. Require an explicit button or bound instruction.
		if (direct) {
			if (!explicit && (!path || !(shortChallenge || nearby))) return;
		} else if (html) {
			if (!(GENERIC_BUTTON.test(label) && path && (explicit || nearby))) return;
		} else if (!(path && (explicit || nearby))) return;
		const kind = purpose(label) ?? subjectKind ?? nearby ?? "verify";
		candidates.set(clean, kind);
	};
	if (html) {
		for (const a of anchors) {
			if (a.href) add(a.href, a.text.trim().replace(/\s+/g, " "), a.context ?? "");
		}
	} else {
		for (const m of body.matchAll(URL_PATTERN)) {
			const context =
				body
					.slice(Math.max(0, m.index - 125), m.index)
					.trimEnd()
					.split("\n")
					.at(-1) ?? "";
			add(m[0].replace(/[.,;:!?*]+$/, ""), "", context);
		}
	}
	if (candidates.size > 1) return null;
	const [single] = candidates;
	if (!single) return undefined;
	if (authFrom && !aligned(new URL(single[0]).hostname, authFrom)) return null;
	return { url: single[0], kind: single[1] };
}

function empty(sensitive: boolean): LoginDetection {
	return { code: null, links: [], tier: "none", primaryKind: null, sensitive };
}

export function detectLogin(parsed: ParsedEmail, opts: LoginDetectOptions): LoginDetection {
	try {
		const subject = (parsed.subject ?? "").trim().replace(/\s+/g, " ");
		const anchors = opts.raw ? loginAnchors(opts.raw, parsed) : (opts.anchors ?? []);
		const evidence = anchors[0];
		const html = hasHtmlBody(parsed);
		if (
			opts.suppressed ||
			evidence?.malformed ||
			parsed.truncated ||
			subject.length > 1024 ||
			(html && evidence?.visibleText === undefined)
		)
			return empty(true);
		const body = stripQuotedAndFooter(visibleLoginText(parsed, anchors));
		const text = `${subject}\n${body}`;
		const original = (parsed.searchText || parsed.preview || "").slice(0, MAX_BODY);
		const privateText = `${text}\n${original}`;
		const notice = noticeKind(parsed);
		if (
			notice === "document signing" ||
			isCalendarInvite(parsed) ||
			MEETING.test(text) ||
			parsed.parts?.[0]?.type === "multipart/report" ||
			DELIVERY_REPORT.test(subject)
		)
			return empty(true);
		const sensitive =
			!!evidence?.suppressed ||
			PRIVATE_TEXT.test(privateText) ||
			PRIVATE_URL.test(privateText) ||
			anchors.some((a) => PRIVATE_URL.test(a.href) || PRIVATE_TEXT.test(a.text));
		if (notice || OTHER_SUBJECT.test(subject) || OTHER_TASK.test(text) || SUBSCRIPTION.test(text))
			return empty(sensitive);
		const token = codes(subject, body, opts.authFrom);
		const link = links(subject, body, anchors, html, opts.authFrom);
		if (token === null || link === null || (token && link && token.purpose !== link.kind))
			return empty(true);
		if (!token && !link) return empty(sensitive);
		// Probable remains internal to unauthenticated detection. No key
		// facts or actions are exposed for these messages.
		const tier = opts.authFrom ? "sure" : "probable";
		const score = opts.authFrom ? 10 : 5;
		return {
			tier,
			primaryKind: token ? "code" : (link?.kind ?? null),
			code: token ? { ...token, tier, score } : null,
			links: link ? [{ ...link, tier, score }] : [],
			sensitive: true,
		};
	} catch {
		return empty(true);
	}
}
