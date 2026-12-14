// SPDX-License-Identifier: AGPL-3.0-only
// Incremental in-Worker Multinomial Naive Bayes spam classifier (docs/extensions/spam.md).
// Learns immediately from non-agent moves into/out of Junk and samples ham on first read of
// non-junk mail. Pure TypeScript, O(tokens) SQLite lookup, never overrides contacts or notjunk.
import type { ParsedEmail } from "../mailcore";
import { trustedAuthResults } from "./spam";
import type { Store } from "./store";

export const BAYES_MIN_JUNK = 5;
export const BAYES_MIN_HAM = 15;
export const BAYES_STRONG_PROB = 0.96;
export const BAYES_MEDIUM_PROB = 0.88;
export const MAX_SPAM_TOKENS = 20_000;

const MAX_TOKENS_PER_EMAIL = 80;
const TOP_INFORMATIVE = 15;
const PRIOR_STRENGTH = 2.0;
/** Ham-biased prior so rare/unseen tokens never cause false positives. */
const PRIOR_SPAM_PROB = 0.2;
const META_JUNK = "spam_bayes_junk";
const META_HAM = "spam_bayes_ham";

const STOPWORDS = new Set([
	"the",
	"and",
	"for",
	"that",
	"this",
	"with",
	"you",
	"your",
	"from",
	"have",
	"are",
	"was",
	"were",
	"been",
	"will",
	"can",
	"not",
	"but",
	"all",
	"any",
	"our",
	"out",
	"about",
	"just",
	"more",
	"has",
	"had",
	"its",
	"into",
	"than",
	"then",
	"they",
	"them",
	"their",
	"what",
	"when",
	"who",
	"how",
	"why",
	"here",
	"there",
	"email",
	"message",
	"mail",
	"http",
	"https",
	"www",
	"com",
	"net",
	"org",
]);

function domainOf(addr: string): string {
	const at = addr.lastIndexOf("@");
	return at >= 0 ? addr.slice(at + 1).toLowerCase() : "";
}

function localOf(addr: string): string {
	const at = addr.lastIndexOf("@");
	return at >= 0 ? addr.slice(0, at).toLowerCase() : "";
}

function addWords(out: Set<string>, prefix: string, text: string, cap: number): void {
	let added = 0;
	// Bounded linear scan over ASCII/Latin word characters (no regex backtracking).
	const s = text.slice(0, 2000).toLowerCase();
	let start = -1;
	for (let i = 0; i <= s.length && added < cap; i++) {
		const code = i < s.length ? s.charCodeAt(i) : 0;
		const ok = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
		if (ok) {
			if (start < 0) start = i;
		} else if (start >= 0) {
			const len = i - start;
			if (len >= 3 && len <= 24) {
				const w = s.slice(start, i);
				// Collapse pure numbers so order/tracking numbers don't pollute vocabulary.
				if (!STOPWORDS.has(w) && !/^\d+$/.test(w)) {
					const tok = `${prefix}${w}`;
					if (!out.has(tok)) {
						out.add(tok);
						added++;
					}
				}
			}
			start = -1;
		}
	}
}

/** Extracts up to 80 distinct normalized tokens for Bayes spam learning/scoring. */
export function extractSpamTokens(
	parsed: Pick<ParsedEmail, "from" | "replyTo" | "subject" | "preview" | "headers"> & {
		searchText?: string;
	},
): string[] {
	const out = new Set<string>();
	const from = parsed.from?.[0]?.email?.trim().toLowerCase() ?? "";
	if (from.includes("@")) {
		const dom = domainOf(from);
		const loc = localOf(from);
		if (dom) {
			out.add(`fd:${dom.slice(0, 64)}`);
			const tld = dom.split(".").at(-1);
			if (tld) out.add(`tld:${tld.slice(0, 16)}`);
		}
		if (loc) out.add(`fl:${loc.slice(0, 32)}`);
	}
	const replyTo = parsed.replyTo?.[0]?.email?.trim().toLowerCase() ?? "";
	if (replyTo.includes("@")) {
		const rdom = domainOf(replyTo);
		if (rdom) out.add(`rd:${rdom.slice(0, 64)}`);
	}
	const auth = trustedAuthResults(parsed);
	if (auth) {
		out.add(`dmarc:${auth.dmarc ?? "none"}`);
		out.add(`spf:${auth.spf ?? "none"}`);
	}
	const hasList = parsed.headers.some(([n]) => {
		const l = n.toLowerCase();
		return l === "list-id" || l === "list-unsubscribe";
	});
	out.add(hasList ? "list:yes" : "list:no");

	if (parsed.subject) addWords(out, "s:", parsed.subject, 25);
	// Use preview first so ingest-time scoring and learn-time token extraction see the exact same
	// text (email_fts is contentless; email.parsed keeps preview without re-fetching R2).
	const body = parsed.preview || parsed.searchText?.slice(0, 300) || "";
	if (body) addWords(out, "b:", body, MAX_TOKENS_PER_EMAIL - out.size);
	return [...out].slice(0, MAX_TOKENS_PER_EMAIL);
}

function readCount(store: Store, key: string): number {
	const raw = store.meta(key);
	const n = raw ? Number(raw) : 0;
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Updates token counts in `spam_token` for a human-labeled email. Skips agent actors.
 * Pass `flipFrom` when reversing a previous label (e.g. rescuing from Junk to Inbox).
 */
export function learnSpamBayes(
	store: Store,
	parsed: Pick<ParsedEmail, "from" | "replyTo" | "subject" | "preview" | "headers"> & {
		searchText?: string;
	},
	kind: "junk" | "ham",
	opts: { flipFrom?: "junk" | "ham" | undefined; now?: number | undefined } = {},
): void {
	if (store.actor?.startsWith("agent:")) return;
	const tokens = extractSpamTokens(parsed);
	if (!tokens.length) return;
	const now = opts.now ?? Date.now();
	const addJunk = kind === "junk" ? 1 : 0;
	const addHam = kind === "ham" ? 1 : 0;
	const subJunk = opts.flipFrom === "junk" ? 1 : 0;
	const subHam = opts.flipFrom === "ham" ? 1 : 0;

	for (const tok of tokens) {
		store.run(
			`INSERT INTO spam_token (token, junk, ham, updated_at) VALUES (?, ?, ?, ?)
			 ON CONFLICT (token) DO UPDATE SET
				junk = MAX(0, junk + ? - ?),
				ham = MAX(0, ham + ? - ?),
				updated_at = excluded.updated_at`,
			tok,
			addJunk,
			addHam,
			now,
			addJunk,
			subJunk,
			addHam,
			subHam,
		);
	}

	const junkTotal = Math.max(0, readCount(store, META_JUNK) + addJunk - subJunk);
	const hamTotal = Math.max(0, readCount(store, META_HAM) + addHam - subHam);
	store.setMeta(META_JUNK, String(junkTotal));
	store.setMeta(META_HAM, String(hamTotal));
}

/**
 * Scores an incoming message using learned `spam_token` counts.
 * Returns 0 points until at least BAYES_MIN_JUNK junk and BAYES_MIN_HAM ham messages are learned.
 */
export function scoreSpamBayes(
	store: Store,
	parsed: Pick<ParsedEmail, "from" | "replyTo" | "subject" | "preview" | "headers"> & {
		searchText?: string;
	},
): { points: number; prob: number | null; reason: string | null } {
	const totalJunk = readCount(store, META_JUNK);
	const totalHam = readCount(store, META_HAM);
	if (totalJunk < BAYES_MIN_JUNK || totalHam < BAYES_MIN_HAM) {
		return { points: 0, prob: null, reason: null };
	}
	const tokens = extractSpamTokens(parsed);
	if (!tokens.length) return { points: 0, prob: null, reason: null };

	const placeholders = tokens.map(() => "?").join(",");
	const rows = store.all<{ token: string; junk: number; ham: number }>(
		`SELECT token, junk, ham FROM spam_token WHERE token IN (${placeholders})`,
		...tokens,
	);
	if (!rows.length) return { points: 0, prob: null, reason: null };

	const scored: { p: number; dist: number }[] = [];
	for (const r of rows) {
		const n = r.junk + r.ham;
		if (n < 2) continue;
		const rJunk = r.junk / totalJunk;
		const rHam = r.ham / totalHam;
		if (rJunk + rHam === 0) continue;
		const pRaw = rJunk / (rJunk + rHam);
		const p = Math.min(
			0.99,
			Math.max(0.01, (PRIOR_STRENGTH * PRIOR_SPAM_PROB + n * pRaw) / (PRIOR_STRENGTH + n)),
		);
		scored.push({ p, dist: Math.abs(p - 0.5) });
	}
	if (scored.length < 3) return { points: 0, prob: null, reason: null };

	scored.sort((a, b) => b.dist - a.dist);
	const top = scored.slice(0, TOP_INFORMATIVE);
	// Slight ham-favoring log-odds bias (-1.0) keeps false positives near zero.
	let logOdds = -1.0;
	for (const { p } of top) {
		logOdds += Math.log(p / (1 - p));
	}
	const prob =
		logOdds >= 0 ? 1 / (1 + Math.exp(-logOdds)) : Math.exp(logOdds) / (1 + Math.exp(logOdds));
	if (prob >= BAYES_STRONG_PROB) {
		return { points: 3, prob, reason: `bayes ${prob.toFixed(2)}` };
	}
	if (prob >= BAYES_MEDIUM_PROB) {
		return { points: 2, prob, reason: `bayes ${prob.toFixed(2)}` };
	}
	return { points: 0, prob, reason: null };
}

/** Keeps `spam_token` bounded at `maxTokens` during daily GC. */
export function pruneSpamTokens(store: Store, maxTokens = MAX_SPAM_TOKENS): number {
	const count = store.one<{ n: number }>("SELECT COUNT(*) AS n FROM spam_token")?.n ?? 0;
	if (count <= maxTokens) return 0;
	const drop = count - maxTokens;
	const doomed = store.all<{ token: string }>(
		`SELECT token FROM spam_token
		 ORDER BY (junk + ham) ASC, updated_at ASC
		 LIMIT ?`,
		drop,
	);
	if (!doomed.length) return 0;
	store.tx(() => {
		for (const { token } of doomed) {
			store.run("DELETE FROM spam_token WHERE token = ?", token);
		}
	});
	return doomed.length;
}
