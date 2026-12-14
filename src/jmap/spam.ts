// SPDX-License-Identifier: AGPL-3.0-only
// Spam rules and learning (docs/extensions/spam.md): per-sender SpamRule objects, learned from
// moves into and out of Junk or set by hand, the ingest verdict, and Junk retention.
import { hybridVerdict } from "../account/hybrid";
import { scamDemand } from "../account/scam";
import { authenticatedFrom, singleFrom, spamVerdict, trustedAuthResults } from "../account/spam";
import { learnSpamBayes, scoreSpamBayes } from "../account/spam-bayes";
import type { Store } from "../account/store";
import type { ParsedEmail } from "../mailcore";
import { isContact } from "../push/policy";
import { CONSUMER_DOMAINS } from "../util/consumer-domains";
import { newId } from "../util/ids";
import { destroyEmailRow, mailboxByRole } from "./mail";
import { deleteObject, findObjects, type TypeDef, writeObject } from "./objects";
import type { Args, SetError } from "./protocol";

export const JUNK = "$junk";
export const NOTJUNK = "$notjunk";
export const MAX_SPAM_RULES = 10_000;
/** Setting key: days an email only in Junk is kept. 0 keeps it. */
export const RETENTION_KEY = "spam.retentionDays";
export const DEFAULT_RETENTION_DAYS = 30;
/** Junk emails one gc run destroys. */
const RETENTION_BATCH = 500;
/** Heuristic score at which ingest files mail as Junk. */
export const JUNK_SCORE = 3;

type Verdict = "junk" | "notjunk";

const ADDRESS = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const DOMAIN = /^@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** A lowercased address or `@domain`. */
export function validSender(s: unknown): boolean {
	return typeof s === "string" && s.length <= 254 && (ADDRESS.test(s) || DOMAIN.test(s));
}

function domainOf(address: string): string {
	return address.slice(address.lastIndexOf("@") + 1);
}

function checkRule(obj: Args): SetError | null {
	const bad: string[] = [];
	if (!validSender(obj.sender)) bad.push("sender");
	if (obj.verdict !== "junk" && obj.verdict !== "notjunk") bad.push("verdict");
	if (obj.source !== "manual" && obj.source !== "learned") bad.push("source");
	return bad.length ? { type: "invalidProperties", properties: bad } : null;
}

export const SPAM_RULE: TypeDef = {
	name: "SpamRule",
	properties: {
		sender: { type: "string", required: true, immutable: true, maxBytes: 256 },
		verdict: { type: "string", required: true },
		source: { type: "string", default: "manual" },
	},
	unique: "sender",
	maxObjects: MAX_SPAM_RULES,
	beforeCreate: (_ctx, obj) => checkRule(obj),
	beforeUpdate: (_ctx, obj, patch) => checkRule({ ...obj, ...patch }),
};

function ruleFor(store: Store, sender: string): Args | undefined {
	return findObjects(store, "SpamRule", "sender", sender)[0];
}

/** The verdict of the most specific rule for an address: the address's own, else its `@domain`'s. */
export function ruleVerdict(store: Store, address: string): Verdict | null {
	const a = address.toLowerCase();
	const rule = ruleFor(store, a) ?? ruleFor(store, `@${domainOf(a)}`);
	return rule?.verdict === "junk" || rule?.verdict === "notjunk" ? rule.verdict : null;
}

/**
 * Creates or updates the rule for `sender` through the object engine, so it is a JMAP change. A
 * learned write never replaces a manual rule. Returns false when it wrote nothing.
 */
export function upsertRule(
	store: Store,
	sender: string,
	verdict: Verdict,
	source: "manual" | "learned",
): boolean {
	if (!validSender(sender)) return false;
	const existing = ruleFor(store, sender);
	if (existing) {
		if (source === "learned" && existing.source === "manual") return false;
		if (existing.verdict === verdict && existing.source === source) return false;
		writeObject(store, "SpamRule", { ...existing, verdict, source }, "u");
		return true;
	}
	const n =
		store.one<{ n: number }>("SELECT COUNT(*) AS n FROM x_object WHERE type = 'SpamRule'")?.n ?? 0;
	if (n >= MAX_SPAM_RULES) return false;
	writeObject(store, "SpamRule", { id: newId("x"), sender, verdict, source }, "c");
	return true;
}

const BRANDS = [
	"paypal",
	"apple",
	"amazon",
	"microsoft",
	"chase",
	"wells fargo",
	"bank of america",
	"netflix",
	"docusign",
	"usps",
	"fedex",
	"ups",
	"dhl",
	"coinbase",
];
const BRAND = new RegExp(`\\b(${BRANDS.map((b) => b.replace(/ /g, "\\s*")).join("|")})\\b`, "gi");
const NAME_ADDRESS = /[^\s<>"'(),;:@]+@([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi;

/** Freemail & shared ESP domains: never auto-blocked at the `@domain` level. */
const SHARED_DOMAINS = new Set([
	...CONSUMER_DOMAINS,
	"substack.com",
	"mailchimp.com",
	"sendgrid.net",
	"amazonses.com",
	"hubspot.com",
	"intercom-mail.com",
	"constantcontact.com",
	"klaviyo.com",
	"beehiiv.com",
	"convertkit.com",
	"mailgun.org",
	"postmarkapp.com",
	"sparkpostmail.com",
	"github.com",
	"google.com",
	"apple.com",
	"microsoft.com",
	"amazon.com",
]);

const HIGH_ABUSE_TLDS = new Set([
	"xyz",
	"top",
	"click",
	"loan",
	"work",
	"gq",
	"ml",
	"cf",
	"tk",
	"ga",
	"buzz",
	"monster",
	"icu",
	"rest",
	"bar",
	"cam",
	"cyou",
	"cfd",
	"sbs",
	"autos",
	"boats",
	"quest",
	"hair",
	"beauty",
	"skin",
	"mom",
]);

const SCAM_SUBJECT =
	/\b(?:viagra|cialis|casino|jackpot|free\s+spins|bitcoin\s+(?:giveaway|profit|doubler)|crypto\s+(?:airdrop|giveaway)|claim\s+your\s+(?:(?:free\s+|cash\s+)?prize|winnings|btc)|unclaimed\s+(?:funds|inheritance|parcel)|wire\s+transfer|verify\s+your\s+(?:wallet|seed\s+phrase|account\s+immediately)|account\s+(?:will\s+be\s+(?:suspended|closed|deactivated)|has\s+been\s+suspended))\b/i;

const COLD_SPAM_SUBJECT =
	/\b(?:guest\s+post|link\s+exchange|backlinks?|seo\s+(?:services?|audit|agency|ranking)|first\s+page\s+of\s+google|b2b\s+leads|verified\s+leads|email\s+list\s+of|dedicated\s+developers?|offshore\s+(?:team|developers?)|boost\s+your\s+(?:traffic|sales|rankings?)|quick\s+question\s+about\s+your\s+website)\b/i;

const SHORTENER_OR_IP_URL =
	/https?:\/\/(?:\d{1,3}(?:\.\d{1,3}){3}\b|(?:bit\.ly|tinyurl\.com|cutt\.ly|rb\.gy|shorturl\.at|tiny\.cc)\/)/i;

const MATH_OBFUSCATION = /[\u{1D400}-\u{1D7FF}]/gu;

function hasListHeader(parsed: Pick<ParsedEmail, "headers">): boolean {
	return parsed.headers.some(([n]) => {
		const l = n.toLowerCase();
		return l === "list-id" || l === "list-unsubscribe";
	});
}

/**
 * True when `domain` is the brand's own: a label of its registrable part (the last two labels, or
 * three under a two-letter country code with a short second level such as co.uk) equals the
 * brand. `paypal.com` and `mail.paypal.co.uk` are; `paypal-verify.example` and `paypal.evil.com`
 * aren't.
 */
function brandDomain(domain: string | null, brand: string): boolean {
	if (!domain) return false;
	const labels = domain.split(".");
	const tld = labels.at(-1) ?? "";
	const second = labels.at(-2) ?? "";
	const n = tld.length === 2 && labels.length > 2 && second.length <= 3 ? 3 : 2;
	return labels.slice(-n, -1).includes(brand);
}

// A name like Chase Kim or Apple Orchard Club is weak evidence unless the sender also
// presents itself as a service. Exact brand names and service claims keep their full weight.
function ambiguousBrand(brand: string, name: string, subject: string): boolean {
	if (name.length > 80 || (brand !== "chase" && brand !== "apple" && brand !== "amazon"))
		return false;
	if (
		/\b(?:bank|account|alerts?|card|support|billing|verify|security|services?|payments?|online|store|id|wallet|orders?|prime|login|sign[- ]in|password|fraud|rewards?|notifications?|banking|credit)\b/i.test(
			`${name} ${subject.slice(0, 256)}`,
		)
	)
		return false;
	return (
		/\b(?:club|orchard|society|association|growers|league)\b/i.test(name) ||
		(brand === "chase" && /^[A-Z][a-z'-]+ [A-Z][a-z'-]+$/.test(name))
	);
}

/**
 * The conservative score (docs/extensions/spam.md "Ingest"): authentication failures, display-name
 * spoofing, brand impersonation, high-abuse TLDs, freemail Reply-To mismatch, scam/cold-spam
 * subjects, direct scam demands, Unicode math-symbol obfuscation, and unauthenticated shortener/IP links.
 */
export function spamScore(parsed: ParsedEmail): { score: number; reasons: string[] } {
	const auth = trustedAuthResults(parsed);
	const reasons: string[] = [];
	let score = 0;
	if (auth?.dmarc === "fail") {
		score += 2;
		reasons.push("dmarc=fail");
	}
	if (auth?.spf === "fail") {
		score += 1;
		reasons.push("spf=fail");
	}
	if (
		auth &&
		auth.dmarc !== "pass" &&
		auth.dmarc !== "fail" &&
		auth.dkim !== "pass" &&
		auth.spf !== "pass" &&
		auth.spf !== "fail"
	) {
		score += 1;
		reasons.push("unauthenticated");
	}
	// Every From address counts: a second one can't hide the display-name tricks.
	const froms = parsed.from ?? [];
	const named = froms.some((f) => {
		const fromDomain = domainOf(f.email.toLowerCase());
		return [...(f.name ?? "").matchAll(NAME_ADDRESS)].some(
			(m) => (m[1] as string).toLowerCase() !== fromDomain,
		);
	});
	if (named) {
		score += 2;
		reasons.push("display name names another domain");
	}
	const authed = authenticatedFrom(parsed);
	const authDomain = "address" in authed ? domainOf(authed.address) : null;
	const brands = froms
		.flatMap((f) => {
			const name = f.name ?? "";
			return [...name.matchAll(BRAND)].map((m) => ({
				brand: (m[1] as string).toLowerCase().replace(/\s+/g, ""),
				name,
			}));
		})
		.filter(({ brand }) => !brandDomain(authDomain, brand));
	const strong = brands.find(
		({ brand, name }) => !ambiguousBrand(brand, name, parsed.subject ?? ""),
	);
	const spoofed = (strong ?? brands[0])?.brand;
	if (spoofed && authDomain === null) {
		score += strong ? 3 : 1;
		reasons.push(`brand ${spoofed} not authenticated`);
	} else if (spoofed) {
		score += 1;
		reasons.push(`brand ${spoofed} from ${authDomain}`);
	}

	const primaryDomain = froms[0]?.email ? domainOf(froms[0].email.toLowerCase()) : "";
	const tld = primaryDomain.split(".").at(-1) ?? "";
	if (tld && HIGH_ABUSE_TLDS.has(tld)) {
		const pts = authDomain === null ? 2 : 1;
		score += pts;
		reasons.push(`high-abuse tld .${tld}`);
	}

	const isList = hasListHeader(parsed);
	const replyToDomain = parsed.replyTo?.[0]?.email
		? domainOf(parsed.replyTo[0].email.toLowerCase())
		: "";
	if (
		!isList &&
		primaryDomain &&
		replyToDomain &&
		replyToDomain !== primaryDomain &&
		!CONSUMER_DOMAINS.has(primaryDomain) &&
		CONSUMER_DOMAINS.has(replyToDomain)
	) {
		score += 2;
		reasons.push(`freemail reply-to ${replyToDomain}`);
	}

	const subject = parsed.subject ?? "";
	const demand = scamDemand(parsed);
	if (demand) {
		score += 3;
		reasons.push(demand);
	} else if (SCAM_SUBJECT.test(subject)) {
		score += 2;
		reasons.push("scam subject");
	} else if (!isList && COLD_SPAM_SUBJECT.test(subject)) {
		score += 2;
		reasons.push("cold-outreach subject");
	}

	const mathChars = subject.match(MATH_OBFUSCATION);
	if (mathChars && mathChars.length >= 4) {
		score += 2;
		reasons.push("obfuscated subject");
	}

	if (
		authDomain === null &&
		!isList &&
		parsed.searchText &&
		SHORTENER_OR_IP_URL.test(parsed.searchText.slice(0, 4000))
	) {
		score += 1;
		reasons.push("suspicious link");
	}

	return { score, reasons };
}

/**
 * Where ingest files a message (docs/extensions/spam.md "Ingest"): a notjunk rule for the
 * authenticated sender, the DMARC policy check, a junk rule for any From address, known contacts,
 * then the heuristic, Naive Bayes and hybrid scores.
 */
export function ingestVerdict(
	store: Store,
	parsed: ParsedEmail,
): { junk: boolean; reason: string | null } {
	const auth = authenticatedFrom(parsed);
	const authFrom = "address" in auth ? auth.address : null;
	if (authFrom && ruleVerdict(store, authFrom) === "notjunk") return { junk: false, reason: null };
	const dmarc = spamVerdict(parsed);
	if (dmarc.junk) return dmarc;
	const senders = authFrom ? [authFrom] : (parsed.from ?? []).map((a) => a.email.toLowerCase());
	if (senders.some((s) => s.includes("@") && ruleVerdict(store, s) === "junk"))
		return { junk: true, reason: "blocked sender" };
	if (authFrom && isContact(store, authFrom)) return { junk: false, reason: null };
	const { score, reasons } = spamScore(parsed);
	const bayes = scoreSpamBayes(store, parsed);
	const total = score + bayes.points;
	const allReasons = bayes.reason ? [...reasons, bayes.reason] : reasons;
	if (total >= JUNK_SCORE)
		return { junk: true, reason: `score ${total}: ${allReasons.join(", ")}` };
	const reason = hybridVerdict(store, parsed, authFrom, score);
	return { junk: reason !== null, reason };
}

/**
 * The address of an email's only From mailbox in its only From field, lowercased (account/spam.ts
 * singleFrom). Reads the row, not R2.
 */
export function fromAddress(store: Store, emailId: string): string | null {
	const row = store.one<{ parsed: string }>("SELECT parsed FROM email WHERE id = ?", emailId);
	if (!row) return null;
	try {
		return singleFrom(JSON.parse(row.parsed) as ParsedEmail);
	} catch {
		return null;
	}
}

/**
 * The owner's own addresses: every Identity's, and `extra` (the send-as list). Junk is never
 * learned or blocked for them, so forged mail "from" the owner can't block the owner's mail.
 */
export function ownAddresses(store: Store, extra: string[] = []): Set<string> {
	const out = new Set(extra.map((a) => a.toLowerCase()));
	for (const r of store.all<{ email: string }>("SELECT email FROM identity"))
		out.add(r.email.toLowerCase());
	return out;
}

/** Junk: in the junk-role mailbox or keyword `$junk`. */
export function isJunk(store: Store, emailId: string): boolean {
	return !!store.one(
		`SELECT 1 AS x FROM email_keyword WHERE email_id = ? AND keyword = ?
		UNION ALL SELECT 1 FROM email_mailbox m JOIN mailbox b ON b.id = m.mailbox_id
			WHERE m.email_id = ? AND b.role = 'junk' LIMIT 1`,
		emailId,
		JUNK,
		emailId,
	);
}

export interface JunkBefore {
	junk: boolean;
	inJunkBox: boolean;
	/** The email had `$junk` / `$notjunk` before the update. */
	junkKeyword: boolean;
	notjunkKeyword: boolean;
}

function hasKeyword(store: Store, emailId: string, keyword: string): boolean {
	return !!store.one(
		"SELECT 1 AS x FROM email_keyword WHERE email_id = ? AND keyword = ?",
		emailId,
		keyword,
	);
}

function keywordList(store: Store, emailId: string): string[] {
	return store
		.all<{ k: string }>(
			"SELECT keyword AS k FROM email_keyword WHERE email_id = ? ORDER BY keyword",
			emailId,
		)
		.map((r) => r.k);
}

export function junkBefore(store: Store, emailId: string): JunkBefore {
	const box = mailboxByRole(store, "junk");
	return {
		junk: isJunk(store, emailId),
		junkKeyword: hasKeyword(store, emailId, JUNK),
		notjunkKeyword: hasKeyword(store, emailId, NOTJUNK),
		inJunkBox:
			!!box &&
			!!store.one(
				"SELECT 1 AS x FROM email_mailbox WHERE email_id = ? AND mailbox_id = ?",
				emailId,
				box,
			),
	};
}

function inMailbox(store: Store, emailId: string, mailbox: string | undefined): boolean {
	return (
		!!mailbox &&
		!!store.one(
			"SELECT 1 AS x FROM email_mailbox WHERE email_id = ? AND mailbox_id = ?",
			emailId,
			mailbox,
		)
	);
}

function setKeywords(store: Store, emailId: string, add: string, remove: string): void {
	store.run("INSERT OR IGNORE INTO email_keyword (email_id, keyword) VALUES (?, ?)", emailId, add);
	store.run("DELETE FROM email_keyword WHERE email_id = ? AND keyword = ?", emailId, remove);
}

/**
 * After an Email/set update, inside its transaction: a move into Junk sets `$junk`, a move from
 * Junk into the Inbox sets `$notjunk`, and a move from Junk anywhere else without `$notjunk` is
 * disposal: the email keeps `$junk` and nothing is learned. `$junk` and `$notjunk` never stay
 * together: the one this update added wins, and of a pair the email already had `$junk` stays. A change of junk state is a correction that teaches a
 * learned rule for the sender, except a junk rule for a contact or one of `own` addresses.
 * updateEmail already logged the Email change. Returns the properties the server changed beyond
 * the patch, for `updated[id]` (RFC 8620 section 5.3), or null.
 */
export function noteJunkChange(
	store: Store,
	emailId: string,
	before: JunkBefore,
	own: Set<string> = ownAddresses(store),
): Args | null {
	const requested = keywordList(store, emailId).join(" ");
	const junkBox = mailboxByRole(store, "junk");
	const nowInJunk = inMailbox(store, emailId, junkBox);
	let disposal = false;
	if (!before.inJunkBox && nowInJunk) setKeywords(store, emailId, JUNK, NOTJUNK);
	else if (before.inJunkBox && !nowInJunk) {
		if (inMailbox(store, emailId, mailboxByRole(store, "inbox")))
			setKeywords(store, emailId, NOTJUNK, JUNK);
		else if (!hasKeyword(store, emailId, NOTJUNK)) {
			setKeywords(store, emailId, JUNK, NOTJUNK);
			disposal = true;
		}
	}
	if (hasKeyword(store, emailId, JUNK) && hasKeyword(store, emailId, NOTJUNK)) {
		if (!before.notjunkKeyword) setKeywords(store, emailId, NOTJUNK, JUNK);
		else if (!before.junkKeyword) setKeywords(store, emailId, JUNK, NOTJUNK);
		// Both were there already (stored before creates refused the pair): `$junk` stays, so the
		// email stays junk as it was and the repair teaches nothing.
		else setKeywords(store, emailId, JUNK, NOTJUNK);
	}
	const keywords = keywordList(store, emailId);
	const changed: Args = {};
	if (keywords.join(" ") !== requested) {
		changed.keywords = Object.fromEntries(keywords.map((k) => [k, true]));
	}
	const after = isJunk(store, emailId);
	if (!disposal && after !== before.junk) {
		const verdict: Verdict = after ? "junk" : "notjunk";
		const sender = fromAddress(store, emailId);
		store.run(
			"INSERT INTO spam_correction (email_id, verdict, sender, actor, at) VALUES (?, ?, ?, ?, ?)",
			emailId,
			verdict,
			sender,
			store.actor,
			Date.now(),
		);
		if (
			!after &&
			store.one("SELECT 1 AS x FROM email WHERE id = ? AND junk_reason IS NOT NULL", emailId)
		) {
			store.run("UPDATE email SET junk_reason = NULL WHERE id = ?", emailId);
			changed.junkReason = null;
		}
		if (sender && !(after && (isContact(store, sender) || own.has(sender)))) {
			upsertRule(store, sender, verdict, "learned");
			const dom = domainOf(sender);
			const ownDomains = new Set([...own].map((a) => domainOf(a)));
			if (after && !SHARED_DOMAINS.has(dom) && !ownDomains.has(dom)) {
				// Auto-promote to a learned `@domain` junk rule once 3+ distinct senders on the
				// domain have been marked junk with no rescues and no contacts on that domain.
				const suffix = `%@${dom}`;
				const hasContact = !!store.one(
					`SELECT 1 AS x FROM correspondent WHERE address LIKE ?
					 UNION ALL
					 SELECT 1 AS x FROM contact_email WHERE address LIKE ?
					 LIMIT 1`,
					suffix,
					suffix,
				);
				const hasNotJunk = !!store.one(
					"SELECT 1 AS x FROM spam_correction WHERE sender LIKE ? AND verdict = 'notjunk' LIMIT 1",
					suffix,
				);
				const distinctJunk =
					store.one<{ n: number }>(
						"SELECT COUNT(DISTINCT sender) AS n FROM spam_correction WHERE sender LIKE ? AND verdict = 'junk'",
						suffix,
					)?.n ?? 0;
				if (!hasContact && !hasNotJunk && distinctJunk >= 3) {
					upsertRule(store, `@${dom}`, "junk", "learned");
				}
			} else if (!after && dom) {
				// Rescuing any email from `@domain` immediately clears a learned domain junk rule.
				const domRule = ruleFor(store, `@${dom}`);
				if (domRule && domRule.source === "learned" && domRule.verdict === "junk") {
					deleteObject(store, "SpamRule", domRule.id as string);
				}
			}
		}
		const row = store.one<{ parsed: string }>("SELECT parsed FROM email WHERE id = ?", emailId);
		if (row) {
			let parsed: ParsedEmail | null = null;
			try {
				parsed = JSON.parse(row.parsed) as ParsedEmail;
			} catch {
				parsed = null;
			}
			if (parsed) {
				learnSpamBayes(store, parsed, after ? "junk" : "ham", {
					flipFrom: before.junk ? "junk" : undefined,
				});
			}
		}
	}
	return Object.keys(changed).length ? changed : null;
}

/**
 * Samples a non-junk email into Naive Bayes ham on its first human `$seen` transition, so everyday
 * reading builds the ham vocabulary without any extra user action.
 */
export function sampleHamOnRead(
	store: Store,
	emailId: string,
	wasSeen: boolean,
	wasJunk: boolean,
): void {
	if (wasSeen || wasJunk || store.actor?.startsWith("agent:")) return;
	if (!hasKeyword(store, emailId, "$seen") || isJunk(store, emailId)) return;
	// Only sample once per email (skip if already marked seen previously).
	const seenCount =
		store.one<{ n: number }>(
			"SELECT COUNT(*) AS n FROM triage_signal WHERE email_id = ? AND kind = 'seen' AND (actor IS NULL OR actor NOT LIKE 'agent:%')",
			emailId,
		)?.n ?? 0;
	if (seenCount > 1) return;
	sampleHam(store, emailId);
}

function sampleHam(store: Store, emailId: string) {
	const row = store.one<{ parsed: string }>("SELECT parsed FROM email WHERE id = ?", emailId);
	if (!row) return;
	let parsed: ParsedEmail | null = null;
	try {
		parsed = JSON.parse(row.parsed) as ParsedEmail;
	} catch {
		return;
	}
	learnSpamBayes(store, parsed, "ham");
}

// Only the first human opening of a delivered shared message is evidence.
// A dismissal, a star or a second reader should never multiply its weight.
export function sampleSharedRead(store: Store, id: string) {
	if (!store.actor?.startsWith("member:") || isJunk(store, id)) return;
	if (store.one("SELECT 1 FROM email WHERE id=? AND receipt_id IS NOT NULL", id))
		sampleHam(store, id);
}

/** What mark_spam's `block` wrote (blockSenders). */
export interface BlockResult {
	/** Senders (an address or `@domain`) that now have a manual rule with the verdict. */
	rules: string[];
	/** Emails no rule was written for, and why. */
	skipped: { emailId: string; reason: string }[];
	/** Senders whose rule couldn't be written. */
	errors: { sender: string; reason: string }[];
}

/**
 * mark_spam's `block` (MCP): a manual rule for the single From address of each email, or for its
 * `@domain`. Only emails with one From field and one address count, and never one of `own`
 * addresses (or their domains) for junk. Inside one transaction.
 */
export function blockSenders(
	store: Store,
	emailIds: string[],
	verdict: Verdict,
	by: "sender" | "domain",
	own: Set<string>,
): BlockResult {
	const out: BlockResult = { rules: [], skipped: [], errors: [] };
	const ownDomains = new Set([...own].map((a) => `@${domainOf(a)}`));
	const senders = new Set<string>();
	for (const emailId of emailIds) {
		const address = fromAddress(store, emailId);
		if (!address) {
			out.skipped.push({ emailId, reason: "not exactly one From field with one address" });
			continue;
		}
		const sender = by === "domain" ? `@${domainOf(address)}` : address;
		if (verdict === "junk" && (own.has(sender) || ownDomains.has(sender))) {
			out.skipped.push({ emailId, reason: "one of the owner's own addresses" });
			continue;
		}
		if (!validSender(sender)) {
			out.skipped.push({ emailId, reason: "not a sender a rule can name" });
			continue;
		}
		senders.add(sender);
	}
	for (const sender of senders) {
		upsertRule(store, sender, verdict, "manual");
		const rule = ruleFor(store, sender);
		if (rule?.verdict === verdict && rule.source === "manual") out.rules.push(sender);
		else out.errors.push({ sender, reason: `at most ${MAX_SPAM_RULES} rules` });
	}
	return out;
}

/** A valid `spam.retentionDays`: a safe whole number of 0 or more. */
export function validRetentionDays(v: unknown): v is number {
	return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/** Refuses a `spam.retentionDays` Setting whose value isn't validRetentionDays (Setting/set). */
export function checkRetentionSetting(key: unknown, value: unknown): SetError | null {
	if (key !== RETENTION_KEY || validRetentionDays(value)) return null;
	return {
		type: "invalidProperties",
		properties: ["value"],
		description: "a whole number of days, 0 or more",
	};
}

/**
 * Days from Setting `spam.retentionDays`: the default when there is no Setting, and null (delete
 * nothing) when the stored value isn't valid, so a bad value never deletes on a guess.
 */
export function retentionDays(store: Store): number | null {
	const setting = findObjects(store, "Setting", "key", RETENTION_KEY)[0];
	if (!setting) return DEFAULT_RETENTION_DAYS;
	return validRetentionDays(setting.value) ? setting.value : null;
}

/** Destroys emails only in Junk and received over `retentionDays` ago, a batch per run. */
export function expireJunk(store: Store, now: number): number {
	const days = retentionDays(store);
	const box = mailboxByRole(store, "junk");
	if (!days || !box) return 0;
	const old = store.all<{ id: string }>(
		`SELECT e.id FROM email_mailbox m JOIN email e ON e.id = m.email_id
		WHERE m.mailbox_id = ? AND e.received_at < ?
			AND NOT EXISTS (SELECT 1 FROM email_mailbox o WHERE o.email_id = e.id AND o.mailbox_id <> ?)
		LIMIT ?`,
		box,
		now - days * 86_400_000,
		box,
		RETENTION_BATCH,
	);
	if (!old.length) return 0;
	store.tx(() => {
		for (const { id } of old) destroyEmailRow(store, id);
	});
	return old.length;
}
