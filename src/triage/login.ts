// SPDX-License-Identifier: AGPL-3.0-only
// Contextual login code & magic-link detector (docs/extensions/triage.md):
// scores each candidate token or link by surrounding evidence, returning three tiers:
//   - "sure": DMARC-authenticated, strong evidence for, no strong evidence against -> alert + Important
//   - "probable": moderate evidence (or unauthenticated / subscribe confirmation) -> copy/open chip only
//   - "none": ignored

import type { ParsedEmail } from "../mailcore";
import { cleanLink, type LoginAnchor, loginAnchors } from "../push/links";
import { domainOf, isBulk } from "../push/policy";
import { isCalendarInvite, noticeKind } from "./notices";

export type LoginTier = "sure" | "probable" | "none";
export type LoginLinkKind = "signIn" | "verify" | "reset" | "subscribe";

export interface LoginCodeMatch {
	code: string;
	tier: LoginTier;
	score: number;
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
}

export interface LoginDetectOptions {
	/** Authenticated From address (only when DMARC passed). Required for `sure`. */
	authFrom: string | null;
	/** Raw MIME bytes when available (used to inspect HTML anchor text for links). */
	raw?: Uint8Array | undefined;
	anchors?: readonly LoginAnchor[] | undefined;
	/** Per-sender prior from historical `code_used` / `is_a_code` / `not_a_code` signals (-3..+3). */
	senderPrior?: number | undefined;
}

const MAX_BODY_CHARS = 8192;
const MAX_LINKS = 2;

const SURE_BAR = 6;
const PROBABLE_BAR = 3;

/** Known identity providers allowed as `sure` link targets for any DMARC-authenticated sender. */
const KNOWN_IDP_DOMAINS = new Set([
	"auth0.com",
	"clerk.com",
	"clerk.accounts.dev",
	"okta.com",
	"stytch.com",
	"workos.com",
	"supabase.co",
	"firebaseapp.com",
	"login.microsoftonline.com",
	"accounts.google.com",
	"github.com",
	"apple.com",
]);

/** Common two-label public suffixes for lightweight org-domain matching. */
const TWO_LABEL_TLDS = new Set([
	"co.uk",
	"org.uk",
	"com.au",
	"co.nz",
	"co.jp",
	"com.br",
	"co.in",
	"com.sg",
]);

export function orgDomain(host: string): string {
	const clean = host.toLowerCase().replace(/\.$/, "");
	const parts = clean.split(".").filter(Boolean);
	if (parts.length <= 2) return clean;
	const tail2 = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
	if (TWO_LABEL_TLDS.has(tail2) && parts.length >= 3) {
		return `${parts[parts.length - 3]}.${tail2}`;
	}
	return tail2;
}

/** Strips quoted replies and signature footers so forwarded/replied old OTPs never re-trigger. */
export function stripQuotedAndFooter(text: string): string {
	const out: string[] = [];
	for (const line of text.slice(0, MAX_BODY_CHARS).split(/\r?\n/)) {
		if (/^\s*>/.test(line)) continue;
		if (/^On .+ wrote:\s*$/.test(line) || /^-- ?$/.test(line)) break;
		if (/^-{2,}\s*(?:Original|Forwarded) Message/i.test(line)) break;
		out.push(line);
	}
	return out.join("\n").trim();
}

// ---------------------------------------------------------------------------------------------
// Code detection

// Plain meeting notices can lose the calendar part when forwarded. Look for
// conference instructions in the unquoted text, not the provider's name alone.
const MEETING_ACCESS =
	/\b(?:meeting|conference|webinar|dial[- ]?in|call[- ]?in)\s+(?:id|number|(?:access\s+|log[- ]?in\s+)?code|passcode|pin)\b|\bphone\s+log[- ]?in\s+code\s*[:#-]\s*\d/i;
const MEETING_JOIN =
	/\b(?:join by phone|join with google meet|join (?:zoom|microsoft teams) meeting|one[ -]tap mobile|(?:dial[- ]?in|call[- ]?in)(?: details)?\s*[:+]|teams\.microsoft\.com\/l\/meetup-join\/|zoom\.us\/j\/|meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3})/i;
const MEETING_CREDENTIAL = /\b(?:passcode|pin|(?:access|log[- ]?in) code)\b/i;

const LOGIN_PHRASE =
	/\b(?:verification|verify|sign[- ]?in|log[- ]?in|one[- ]time|otp|2fa|two[- ]factor|security|auth(?:entication)?|confirmation|device|access|password[- ]reset)\s+(?:code|pin|passcode|token)\b|\b(?:one[- ]time\s+(?:password|passcode)|passcode|otp|2fa\s+code)\b|\b(?:enter|use|input|type)\s+(?:this|the)\s+(?:verification\s+|security\s+|sign[- ]?in\s+|log[- ]?in\s+|one[- ]time\s+)?(?:code|passcode|pin)\b|\b(?:enter|use|input|type)\s+[A-Z0-9][A-Z0-9 -]{2,11}\s+to\s+(?:sign[- ]?in|log[- ]?in|verify|confirm|authenticate|complete\s+(?:your\s+)?(?:sign[- ]?in|log[- ]?in))\b|\byour\s+(?:[a-z0-9._-]{1,24}\s+)?(?:(?:verification|security|sign[- ]?in|log[- ]?in|one[- ]time|otp|2fa)\s+)?(?:code|passcode|pin)\s*(?:is\b|:)/i;

const CODE_KEYWORD =
	/\b(?:verification|verify|sign[- ]?in|log[- ]?in|one[- ]time|otp|2fa|two[- ]factor|security\s+code|passcode|device\s+code|login\s+code|auth\s+code|password[- ]reset\s+code)\b|\byour\s+(?:[a-z0-9._-]{1,24}\s+)?code\b/i;

const EXPIRY_SAFETY =
	/\b(?:expires?\s+in|valid\s+for|expiring\s+in|do\s+not\s+share|don'?t\s+share|never\s+share|didn'?t\s+request|did\s+not\s+request|if\s+this\s+wasn'?t\s+you|single[- ]use)\b/i;

const PROMO_BOUND =
	/\b(?:(?:promo|coupon|discount|voucher|referral)\s+code|at\s+checkout|%\s*off|off\s+your\s+order|free\s+shipping)\b/i;
const GENERIC_CODE = /\b(?:use|enter)\s+code\b/i;

const NON_CODE_LABEL =
	/\b(?:order|invoice|tracking|booking|reservation|reference|ref|ticket|issue|pull\s+request|pr|account|routing|policy|claim|case|flight|receipt|confirmation\s+number|member(?:ship)?|customer|shipment|transaction|cve-\d{4}-?|ghsa-|dependency|advisory)\s*(?:#|no\.?|number|id)?\s*:?\s*$/i;

const COUNT_UNIT_AFTER =
	/^\s*(?:subscribers?|members?|users?|followers?|readers?|points?|miles?|stars?|items?|products?|people|customers?|downloads?|views?|posts?|articles?|emails?|messages?|companies?|founders?|investors?|dollars?|usd|eur|gbp|days?|hours?|minutes?|seconds?|months?|years?|%|percent)\b/i;

const COUNT_LABEL_BEFORE =
	/\b(?:paid\s+subscribers?|total\s+subscribers?|subscribers?|followers?|members?|points?|balance|reached|over|more\s+than|up\s+to|save|win|earn|get)\s*:?\s*$/i;

const SUFFIX_BEFORE =
	/(?:…|\.{3}|\*+|(?:^|[^a-zA-Z])[xX]+|\bending\s+(?:in|with)(?:\s*(?:…|\.{3}|[*xX-]))?)\s*$/i;

const CURRENCY_BEFORE = /(?:[$€£¥]|USD|EUR|GBP|CAD|AUD)\s*$/i;

/** Apple domain-bound SMS/email autofill format on the last non-empty line: `@example.com #123456`. */
const APPLE_DOMAIN_BOUND = /^@([a-z0-9.-]+\.[a-z]{2,})\s+#([A-Za-z0-9-]{4,12})(?:\s|$)/i;

/** Candidate token: 3+3 spaced/dashed digits, 4-8 digits (not 19xx/20xx), or 6-10 uppercase alnum with digit+letter. */
const CANDIDATE_RE =
	/\b\d{3}[- ]\d{3}\b|\b(?=[A-Z0-9-]{6,11}\b)(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9]{3,5}-?[A-Z0-9]{3,5}\b|\b(?!(?:19|20)\d\d\b)\d{4,8}\b/g;

const URL_RE = /https?:\/\/[^\s<>"')\]]{1,2048}/gi;

function maskUrls(text: string): string {
	return text.replace(URL_RE, (m) => " ".repeat(m.length));
}

function sentenceAround(text: string, idx: number, len: number): string {
	let start = idx;
	while (start > 0 && idx - start < 160 && !/[.!?\n]/.test(text[start - 1] ?? "")) start--;
	let end = idx + len;
	while (end < text.length && end - (idx + len) < 160 && !/[.!?\n]/.test(text[end] ?? "")) end++;
	return text.slice(start, end);
}

function isStandaloneLine(text: string, idx: number, len: number): boolean {
	const lineStart = text.lastIndexOf("\n", idx - 1) + 1;
	const nextNl = text.indexOf("\n", idx + len);
	const lineEnd = nextNl < 0 ? text.length : nextNl;
	const line = text.slice(lineStart, lineEnd).trim();
	const token = text.slice(idx, idx + len).trim();
	return line === token;
}

function nearbyLines(text: string, idx: number, radiusLines: number): string {
	const lines = text.split("\n");
	let pos = 0;
	let hitLine = 0;
	for (let i = 0; i < lines.length; i++) {
		const len = (lines[i] ?? "").length + 1;
		if (idx < pos + len) {
			hitLine = i;
			break;
		}
		pos += len;
	}
	const lo = Math.max(0, hitLine - radiusLines);
	const hi = Math.min(lines.length, hitLine + radiusLines + 1);
	return lines.slice(lo, hi).join("\n");
}

function countLinks(text: string, rawHtmlLinks: number): number {
	let n = rawHtmlLinks;
	if (n === 0) {
		for (const _m of text.matchAll(URL_RE)) {
			n++;
			if (n > 20) break;
		}
	}
	return n;
}

function detectCode(
	parsed: ParsedEmail,
	bodyText: string,
	linkCount: number,
	authFrom: string | null,
	senderPrior: number,
): LoginCodeMatch | null {
	const subject = (parsed.subject ?? "").trim();
	const combined = subject ? `${subject}\n${bodyText}` : bodyText;
	const nonEmptyLines = combined
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	const lastLine = nonEmptyLines.at(-1) ?? "";

	// Apple domain-bound format (@example.com #123456) on the last non-empty line.
	// Security invariant: still requires DMARC pass + aligned org domain for `sure`.
	const apple = APPLE_DOMAIN_BOUND.exec(lastLine);
	if (apple) {
		const boundDomain = (apple[1] ?? "").toLowerCase();
		const code = (apple[2] ?? "").replace(/[- ]/g, "");
		const aligned = !!authFrom && orgDomain(boundDomain) === orgDomain(domainOf(authFrom));
		return {
			code,
			tier: aligned ? "sure" : "probable",
			score: aligned ? 10 : 5,
		};
	}

	const masked = maskUrls(combined);
	const subjectEnd = subject.length;
	const verificationSubject = /\bverification\s+code\b/i.test(subject);
	const promoSubject = PROMO_BOUND.test(subject) || /\bcoupon\b/i.test(subject);
	const bulk = isBulk(parsed);
	const shortOnePurpose = bodyText.length <= 600 && linkCount <= 3;
	const longManyLinks = bodyText.length > 1500 || linkCount > 8;
	const hasExpirySafety = EXPIRY_SAFETY.test(combined);
	const priorBoost = Math.max(-3, Math.min(3, senderPrior));

	type Scored = {
		code: string;
		score: number;
		hasStrongFor: boolean;
		hasStrongAgainst: boolean;
	};
	const scored: Scored[] = [];
	const seenCodes = new Set<string>();

	CANDIDATE_RE.lastIndex = 0;
	for (const m of masked.matchAll(CANDIDATE_RE)) {
		const rawToken = m[0];
		const idx = m.index ?? 0;

		// Skip masked card/account numbers like XXXXX123, phone segments, currency amounts.
		if (/^X{2,}\d+$/.test(rawToken)) continue;
		const before24 = masked.slice(Math.max(0, idx - 24), idx);
		const after24 = masked.slice(idx + rawToken.length, idx + rawToken.length + 24);
		if (SUFFIX_BEFORE.test(before24) || CURRENCY_BEFORE.test(before24)) continue;
		if (/^\d{3}[- ]\d{3}$/.test(rawToken)) {
			if (/^[- ]\d/.test(after24) || /\d[- ]$/.test(before24)) continue;
		}
		if (/^\d{4}$/.test(rawToken) && /\d{3}[- ]\d{3}[- ]$/.test(before24)) continue;
		if (/^\d{4,8}$/.test(rawToken) && /^[- ]\d{3,4}\b/.test(after24)) continue;
		if (before24.endsWith("#") && NON_CODE_LABEL.test(before24.slice(0, -1))) continue;

		const normalized = /^\d{3}[- ]\d{3}$/.test(rawToken) ? rawToken.replace(/[- ]/g, "") : rawToken;
		if (seenCodes.has(normalized)) continue;
		seenCodes.add(normalized);

		const isMixed = /[A-Z]/.test(normalized) && /\d/.test(normalized);
		const isSixDigits = /^\d{6}$/.test(normalized);
		const inSubject = idx < subjectEnd;
		const sentence = sentenceAround(masked, idx, rawToken.length);
		const near3 = nearbyLines(masked, idx, 3);
		const standalone = !inSubject && isStandaloneLine(masked, idx, rawToken.length);

		let score = 0;
		let hasStrongFor = false;
		let hasStrongAgainst = false;

		// Evidence FOR
		// "Use code" usually signals a promotion. Only exempt the token directly
		// between that instruction and its login purpose.
		const source = inSubject ? subject : bodyText;
		const offset = inSubject || !subject ? idx : idx - subjectEnd - 1;
		const prefix = source.slice(Math.max(0, offset - 40), offset);
		const suffix = source.slice(offset + rawToken.length, offset + rawToken.length + 24);
		const signInInstruction =
			/\b(?:use|enter)\s+code\s*:?\s*$/i.test(prefix) &&
			/^\s+to\s+(?:sign[- ]?in|log[- ]?in)\b/i.test(suffix);
		const verificationInstruction =
			!inSubject &&
			verificationSubject &&
			/\benter\s+the\s+following\s+code\s*:?\s*$/i.test(prefix);
		// Some portals label the digits first, then put the instructions and
		// non-sharing warning in separate sentences. Neither alone identifies an OTP.
		const instructions = source.slice(offset + rawToken.length, offset + rawToken.length + 180);
		const portalInstruction =
			!inSubject &&
			isSixDigits &&
			/\bcode\s*:\s*$/i.test(prefix) &&
			/\b(?:use|enter)\s+(?:this|the)\s+code\b/i.test(instructions) &&
			/\b(?:authenticat\w*|verify|sign[- ]?in|log[- ]?in)\b/i.test(`${prefix} ${instructions}`) &&
			/\b(?:never|do not|don['’]?t)\s+share\b/i.test(instructions) &&
			!PROMO_BOUND.test(instructions);
		const boundSentence =
			signInInstruction ||
			verificationInstruction ||
			portalInstruction ||
			LOGIN_PHRASE.test(sentence) ||
			(isSixDigits &&
				/\b(?:enter|type|use) \d{6} (?:(?:on|in|at) (?:the |your )?(?:sign[- ]?in|log[- ]?in|verification|reset screen)|to (?:finish )?signing in)\b/i.test(
					sentence,
				));
		const subjectBesidePhrase = inSubject && CODE_KEYWORD.test(subject);
		const standaloneNearPhrase = standalone && CODE_KEYWORD.test(near3);

		if (boundSentence || subjectBesidePhrase || standaloneNearPhrase) {
			score += 5;
			hasStrongFor = true;
		} else if (CODE_KEYWORD.test(near3) || CODE_KEYWORD.test(subject)) {
			// Weak/loose login mention nearby (not tightly bound to the token).
			score += 1;
		} else continue; // Numeric IDs, brevity and sender history alone are not code evidence.

		if (hasExpirySafety) score += 2;
		if (isSixDigits) score += 2;
		if (shortOnePurpose) score += 2;
		if (priorBoost > 0) score += Math.min(2, priorBoost);
		if (priorBoost < 0) score += priorBoost;
		if (authFrom) score += 1;

		// Evidence AGAINST
		const before40 = masked.slice(Math.max(0, idx - 40), idx);
		const context = inSubject ? subject : sentence;
		if (
			PROMO_BOUND.test(context) ||
			((signInInstruction || verificationInstruction || portalInstruction) && promoSubject) ||
			(!signInInstruction && GENERIC_CODE.test(context))
		) {
			score -= 6;
			hasStrongAgainst = true;
		}
		if (NON_CODE_LABEL.test(before40)) {
			score -= 6;
			hasStrongAgainst = true;
		}
		if (COUNT_UNIT_AFTER.test(after24) || COUNT_LABEL_BEFORE.test(before40)) {
			score -= 6;
			hasStrongAgainst = true;
		}
		if (isMixed && !boundSentence && !subjectBesidePhrase && !standaloneNearPhrase) {
			score -= 6;
			hasStrongAgainst = true;
		}
		if (bulk || longManyLinks) {
			score -= 2;
		}

		scored.push({ code: normalized, score, hasStrongFor, hasStrongAgainst });
	}

	if (!scored.length) return null;
	scored.sort((a, b) => b.score - a.score);
	const best = scored[0] as Scored;
	const runnerUp = scored[1];
	// Multiple equally good candidates reduce confidence.
	const finalScore =
		runnerUp && runnerUp.score >= best.score - 1 && runnerUp.score >= PROBABLE_BAR
			? best.score - 2
			: best.score;

	if (best.hasStrongAgainst || finalScore < PROBABLE_BAR) return null;
	const sure = !!authFrom && finalScore >= SURE_BAR && best.hasStrongFor;
	return {
		code: best.code,
		tier: sure ? "sure" : "probable",
		score: finalScore,
	};
}

// ---------------------------------------------------------------------------------------------
// Sign-in link detection (no subject gate)

const HOUSEKEEPING_TEXT =
	/\b(?:unsubscribe|email\s+preferences|manage\s+(?:preferences|subscriptions?|notifications?)|opt[- ]?out|view\s+(?:in\s+browser|online)|privacy\s+policy|terms\s+of\s+(?:service|use)|help\s+center|contact\s+support|app\s+store|google\s+play|download\s+the\s+app)\b/i;

const HOUSEKEEPING_PATH =
	/(?:unsubscribe|opt[-_]?out|preferences|privacy|terms|help|support|status|blog|pricing|careers|about)/i;

const SOCIAL_HOSTS = new Set([
	"twitter.com",
	"x.com",
	"facebook.com",
	"instagram.com",
	"linkedin.com",
	"youtube.com",
	"tiktok.com",
	"apps.apple.com",
	"play.google.com",
]);

const SUBSCRIBE_RE =
	/\b(?:confirm\s+(?:your\s+)?subscription|verify\s+(?:your\s+)?subscription|confirm\s+you\s+want\s+to\s+(?:subscribe|receive)|yes,\s*subscribe\s+me|subscribe\s+to\s+(?:our\s+)?newsletter)\b/i;

const RESET_RE =
	/\b(?:reset\s+(?:your\s+)?password|password\s+reset|change\s+(?:your\s+)?password|forgot(?:ten)?\s+password|recover\s+(?:your\s+)?account)\b/i;

const VERIFY_RE =
	/\b(?:verify\s+(?:your\s+)?(?:email|account|address)|confirm\s+(?:your\s+)?(?:email|account|address)|activate\s+(?:your\s+)?account|complete\s+(?:your\s+)?(?:registration|sign[- ]?up))\b/i;

const SIGNIN_ACTION_TEXT =
	/\b(?:sign[- ]?in|log[- ]?in|magic\s+link|approve\s+(?:your\s+)?sign[- ]?in|reset\s+(?:your\s+)?password|access\s+your\s+account)\b/i;

const LINK_PATH =
	/(?:^|\/)(?:sign[-_]?in|log[-_]?in|magic(?:[-_]?link)?|reset[-_]?password|auth\/callback|oauth|sso|otp|login_token|magic_token)(?=$|[/.])/i;

const SUBJECT_LOGIN_PHRASE =
	/\b(?:sign[- ]?in|log[- ]?in|magic\s+link|verification\s+(?:code|link)|one[- ]time\s+link|access\s+link)\b/i;

function hasHighEntropyToken(url: URL): boolean {
	const check = (s: string): boolean => {
		if (s.length < 32) return false;
		let digits = 0;
		let lowers = 0;
		let uppers = 0;
		for (const c of s) {
			if (c >= "0" && c <= "9") digits++;
			else if (c >= "a" && c <= "z") lowers++;
			else if (c >= "A" && c <= "Z") uppers++;
		}
		const classes = (digits > 0 ? 1 : 0) + (lowers > 0 ? 1 : 0) + (uppers > 0 ? 1 : 0);
		return classes >= 2;
	};
	for (const seg of url.pathname.split("/")) {
		if (/^[A-Za-z0-9._~-]{32,}$/.test(seg) && check(seg)) return true;
	}
	for (const [, v] of url.searchParams) {
		if (/^[A-Za-z0-9._~-]{32,}$/.test(v) && check(v)) return true;
	}
	return false;
}

function classifyLinkKind(text: string, subject: string, url: URL, body: string): LoginLinkKind {
	const path = url.pathname.toLowerCase();
	if (SUBSCRIBE_RE.test(text) || SUBSCRIBE_RE.test(subject) || SUBSCRIBE_RE.test(body))
		return "subscribe";
	if (
		RESET_RE.test(text) ||
		RESET_RE.test(subject) ||
		/reset[-_]?pass|password[-_]?reset/.test(path)
	)
		return "reset";
	if (
		VERIFY_RE.test(text) ||
		VERIFY_RE.test(subject) ||
		/\/(?:verify|confirm|activate)\b/.test(path)
	)
		return "verify";
	return "signIn";
}

function trimTrailing(url: string): string {
	return url.replace(/[.,;:!?*'"]+$/, "");
}

function detectLinks(
	parsed: ParsedEmail,
	bodyText: string,
	html: readonly LoginAnchor[],
	authFrom: string | null,
	senderPrior: number,
): { matches: LoginLinkMatch[]; totalLinks: number } {
	const subject = (parsed.subject ?? "").trim();
	const rawCandidates: { url: string; text: string }[] = [];
	const seenUrl = new Set<string>();
	const addCandidate = (href: string, text: string) => {
		const cleaned = cleanLink(href);
		if (!cleaned || seenUrl.has(cleaned)) return;
		seenUrl.add(cleaned);
		rawCandidates.push({ url: cleaned, text: text.trim() });
	};

	for (const a of html) {
		// An in-flight queue invocation during an upgrade can still supply bare URLs.
		if (typeof a === "string") addCandidate(a, "");
		else addCandidate(a.href, a.text);
	}
	for (const m of bodyText.slice(0, 16_384).matchAll(/https:\/\/[^\s<>"')\]]{1,1024}/g)) {
		addCandidate(trimTrailing(m[0]), "");
	}

	const totalLinks = rawCandidates.length;
	if (!totalLinks) return { matches: [], totalLinks: 0 };

	const nonHousekeeping: { url: string; parsedUrl: URL; text: string }[] = [];
	for (const c of rawCandidates) {
		let u: URL;
		try {
			u = new URL(c.url);
		} catch {
			continue;
		}
		const host = u.hostname.toLowerCase();
		if (SOCIAL_HOSTS.has(host) || SOCIAL_HOSTS.has(orgDomain(host))) continue;
		if (HOUSEKEEPING_TEXT.test(c.text) || HOUSEKEEPING_PATH.test(u.pathname)) continue;
		nonHousekeeping.push({ url: c.url, parsedUrl: u, text: c.text });
	}
	if (!nonHousekeeping.length) return { matches: [], totalLinks };

	const bulk = isBulk(parsed);
	const shortOnePurpose = bodyText.length <= 600 && totalLinks <= 3;
	const soleProminent = nonHousekeeping.length === 1 && shortOnePurpose;
	const hasExpirySafety = EXPIRY_SAFETY.test(`${subject}\n${bodyText}`);
	const hasSubjectLogin =
		SUBJECT_LOGIN_PHRASE.test(subject) ||
		VERIFY_RE.test(subject) ||
		RESET_RE.test(subject) ||
		SUBSCRIBE_RE.test(subject);
	const senderOrg = authFrom ? orgDomain(domainOf(authFrom)) : "";
	const priorBoost = Math.max(-3, Math.min(3, senderPrior));

	type ScoredLink = {
		url: string;
		kind: LoginLinkKind;
		score: number;
		hasStrongFor: boolean;
		domainTrusted: boolean;
	};
	const scored: ScoredLink[] = [];

	for (const c of nonHousekeeping) {
		const host = c.parsedUrl.hostname.toLowerCase();
		const linkOrg = orgDomain(host);
		const domainTrusted =
			!!authFrom &&
			(linkOrg === senderOrg || KNOWN_IDP_DOMAINS.has(host) || KNOWN_IDP_DOMAINS.has(linkOrg));

		const actionMatch =
			SIGNIN_ACTION_TEXT.test(c.text) ||
			VERIFY_RE.test(c.text) ||
			SUBSCRIBE_RE.test(c.text) ||
			(hasSubjectLogin &&
				/^(?:click\s+here|here|continue|open|verify|confirm|activate)$/i.test(c.text));
		const pathMatch =
			LINK_PATH.test(c.parsedUrl.pathname) ||
			(hasSubjectLogin &&
				/(?:^|\/)(?:verify|confirm|activate|reset|token|auth)(?:[/.]|$)|[?&](?:token|code|otp|login_token|magic_token)=/i.test(
					c.parsedUrl.pathname + c.parsedUrl.search,
				));
		const highEntropy = hasHighEntropyToken(c.parsedUrl);

		// A footer can offer a static sign-in link even in an ordinary newsletter.
		// For neutral subjects, require a challenge or one focused, tokenized action.
		if (
			!hasSubjectLogin &&
			!VERIFY_RE.test(c.text) &&
			!SUBSCRIBE_RE.test(c.text) &&
			!RESET_RE.test(c.text)
		) {
			const focused =
				soleProminent &&
				!bulk &&
				actionMatch &&
				(highEntropy ||
					(pathMatch &&
						/[?&](?:token|code|otp|login_token|magic_token)=./i.test(c.parsedUrl.search)));
			if (!focused && !hasExpirySafety) continue;
		}

		// Must have at least one link-specific auth signal so random single-link emails aren't flagged.
		if (!actionMatch && !pathMatch && !(highEntropy && hasSubjectLogin)) continue;

		let score = 0;
		let hasStrongFor = false;
		if (actionMatch) {
			score += 5;
			hasStrongFor = true;
		}
		if (pathMatch) {
			score += 5;
			hasStrongFor = true;
		}
		if (highEntropy) score += 2;
		if (soleProminent) score += 2;
		if (hasExpirySafety) score += 2;
		if (hasSubjectLogin) score += 2;
		if (priorBoost > 0) score += Math.min(2, priorBoost);
		if (priorBoost < 0) score += priorBoost;

		if (bulk && (totalLinks > 6 || bodyText.length > 1500)) score -= 2;
		if (!domainTrusted && authFrom) score -= 5;

		const kind = classifyLinkKind(c.text, subject, c.parsedUrl, bodyText);
		scored.push({ url: c.url, kind, score, hasStrongFor, domainTrusted });
	}

	if (!scored.length) return { matches: [], totalLinks };
	scored.sort((a, b) => b.score - a.score);
	const strongCount = scored.filter((s) => s.score >= SURE_BAR).length;
	const penalty = strongCount >= 3 ? 5 : 0;

	const matches: LoginLinkMatch[] = [];
	for (const s of scored) {
		if (matches.length >= MAX_LINKS) break;
		const finalScore = s.score - penalty;
		if (finalScore < PROBABLE_BAR) continue;
		// Decision #2: "subscribe" confirmation links are always chip-only (Probable, never Sure).
		// Security invariant: Sure requires DMARC pass + trusted org/IdP domain + no multi-link penalty.
		const sure =
			s.kind !== "subscribe" &&
			s.domainTrusted &&
			penalty === 0 &&
			finalScore >= SURE_BAR &&
			s.hasStrongFor;
		matches.push({
			url: s.url,
			kind: s.kind,
			tier: sure ? "sure" : "probable",
			score: finalScore,
		});
	}
	return { matches, totalLinks };
}

// ---------------------------------------------------------------------------------------------
// Public entry point

/**
 * Evaluates a message for login codes and sign-in/verify/reset/subscribe links.
 * Never throws: a malformed message returns `{ code: null, links: [], tier: "none", primaryKind: null }`.
 */
export function detectLogin(parsed: ParsedEmail, opts: LoginDetectOptions): LoginDetection {
	try {
		const rawBody = parsed.searchText?.trim() ? parsed.searchText : parsed.preview;
		const bodyText = stripQuotedAndFooter(rawBody);
		const text = `${parsed.subject ?? ""}\n${bodyText}`;
		if (
			noticeKind(parsed) ||
			isCalendarInvite(parsed) ||
			MEETING_ACCESS.test(text) ||
			(MEETING_JOIN.test(text) && MEETING_CREDENTIAL.test(text))
		) {
			return { code: null, links: [], tier: "none", primaryKind: null };
		}
		const prior = opts.senderPrior ?? 0;
		const { matches: links, totalLinks } = detectLinks(
			parsed,
			bodyText,
			opts.raw ? loginAnchors(opts.raw, parsed) : (opts.anchors ?? []),
			opts.authFrom,
			prior,
		);
		const linkCount = countLinks(bodyText, totalLinks);
		const code = detectCode(parsed, bodyText, linkCount, opts.authFrom, prior);

		const bestLink = links[0] ?? null;
		let tier: LoginTier = "none";
		let primaryKind: "code" | LoginLinkKind | null = null;
		if (code?.tier === "sure") {
			tier = "sure";
			primaryKind = "code";
		} else if (bestLink?.tier === "sure") {
			tier = "sure";
			primaryKind = bestLink.kind;
		} else if (code?.tier === "probable") {
			tier = "probable";
			primaryKind = "code";
		} else if (bestLink?.tier === "probable") {
			tier = "probable";
			primaryKind = bestLink.kind;
		}
		return { code, links, tier, primaryKind };
	} catch {
		return { code: null, links: [], tier: "none", primaryKind: null };
	}
}
