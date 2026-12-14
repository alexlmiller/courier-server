// SPDX-License-Identifier: AGPL-3.0-only
// A separate input adapter for local replays. Accept only parsed message fields.
// Don't serialize headers, HTML, domains or a provider's verdict into the study.
import { acceptedAuthResults, authenticatedFrom } from "../../src/account/spam.ts";
import { isBulk, isRoleSender } from "../../src/push/policy.ts";
import { registrableDomain as domain } from "../../src/triage/model.ts";

const length = (s, re) => (s.match(re) || []).length;
const host = (address) => address?.toLowerCase().split("@")[1] ?? "";
const org = (address) => domain(host(address));

// parsed is a Courier ParsedEmail. Supply origin from the importing mailbox,
// never from the message. The default uses live receiver authentication only.
export function deliverySignals(parsed, html = "", rank = () => 0, origin = {}) {
	const headers = parsed.headers.map(([n, v]) => [n.toLowerCase(), v.slice(0, 4096)]);
	const get = (name) => headers.find(([key]) => key === name)?.[1] ?? "";
	const count = (name) => headers.filter(([key]) => key === name).length;
	const auth = acceptedAuthResults(parsed, origin);
	const from = parsed.from?.[0],
		sender = from?.email?.toLowerCase() ?? "",
		name = from?.name ?? "";
	const d = org(sender),
		local = sender.split("@")[0],
		tld = d.split(".").at(-1);
	const reply = parsed.replyTo?.[0]?.email;
	const to = parsed.to?.[0]?.email;
	const signatureDomains = headers
		.filter(([n]) => n === "dkim-signature")
		.map(([, s]) => domain(s.match(/\bd\s*=\s*([\w.-]+)/i)?.[1] ?? ""))
		.filter(Boolean);
	const mid = get("message-id").split("@")[0];
	const sub = (parsed.subject ?? "").slice(0, 500),
		preview = (parsed.preview ?? "").slice(0, 170);
	const text = `${sub} ${preview} ${(parsed.searchText ?? "").slice(0, 8000)}`
		.toLowerCase()
		.replace(/\s+/g, " ");
	const markup = html.slice(0, 64000);
	const parts = parsed.parts ?? [];
	const has = (type) =>
		parts.some((p) => p.type === type && !p.name && p.disposition !== "attachment");
	// Count only complete ASCII hostnames. Skip userinfo and unsupported authorities.
	const links = [],
		images = [];
	let longest = 0;
	for (const m of markup.matchAll(
		/\b(href|src)\s*=\s*["']?\s*https?:\/\/([a-z0-9.-]{1,253})(?::\d{1,5})?(?=[/?#\s"'<>]|$)([^"'\s<>]{0,500})/gi,
	)) {
		(m[1].toLowerCase() === "href" ? links : images).push(domain(m[2]));
		longest = Math.max(longest, m[3].length);
	}
	const destinations = [...new Set(links)],
		linked = [...new Set([...links, ...images])];
	const content = get("content-type").toLowerCase();
	const values = {
		authenticated: !!authenticatedFrom(parsed, origin).address,
		dmarc: auth?.dmarc === "pass",
		dmarcFail: auth?.dmarc === "fail",
		strict: auth?.dmarcPolicy === "quarantine" || auth?.dmarcPolicy === "reject",
		reject: auth?.dmarcPolicy === "reject",
		spf: auth?.spf === "pass",
		dkim: auth?.dkim === "pass",
		// Claims in signature headers are weak layout signals, never proof of validation.
		signatures: count("dkim-signature"),
		signingDomain: !!d && signatureDomains.includes(d),
		signerTier: rank(signatureDomains.at(-1) ?? ""),
		signerMatches: !!d && signatureDomains.at(-1) === d,
		tier: rank(d),
		subdomain: host(sender) !== d,
		common: ["com", "net", "org", "edu", "gov", "io", "co"].includes(tld),
		free: /^(gmail|yahoo|hotmail|outlook|live|icloud|aol|me|protonmail|proton|msn|googlemail)\.(com|net|me)$/.test(
			d,
		),
		domainLength: d.length,
		dash: d.includes("-"),
		domainDigit: /\d/.test(d),
		localLength: local.length,
		localDigit: /\d{2}/.test(local),
		role: isRoleSender(sender),
		display: name.length,
		nameDigits: /\d/.test(name),
		nameMail: name.includes("@"),
		nameWords: name.trim() ? name.trim().split(/\s+/).length : 0,
		automated:
			/no[._-]?reply|do-not-reply|notify|notification|newsletter|alert|marketing|support|service|offers/i.test(
				local,
			),
		localDelimiter: /[-._]/.test(local),
		reply: !!reply,
		replyDiff: !!reply && org(reply) !== d,
		idSame: !!d && org(parsed.messageId?.[0]) === d,
		idTier: rank(org(parsed.messageId?.[0])),
		idLength: get("message-id").length,
		idDigits: length(mid, /\d/g),
		idDots: length(mid, /\./g),
		idDash: length(mid, /-/g),
		idUpper: length(mid, /[A-Z]/g),
		recipients: (parsed.to?.length ?? 0) + (parsed.cc?.length ?? 0),
		cc: !!parsed.cc?.length,
		internal: !!d && org(to) === d,
		chain: !!get("references") || !!get("in-reply-to"),
		replySubject: /^\s*(re|fwd?|aw|sv):/i.test(sub),
		bulk: isBulk(parsed),
		list: !!get("list-id"),
		unsubscribe: !!get("list-unsubscribe"),
		click: !!get("list-unsubscribe-post"),
		precedence: !!get("precedence"),
		listFields: headers.filter(([n]) => n.startsWith("list-")).length,
		campaign: headers.some(([n]) => /^(?:x-campaign|x-newsletter|list-id|x-mailing)/.test(n)),
		platform: headers.some(([n]) =>
			/^x-(?:sg-|ses-|mailgun-|mc-|mandrill-|campaign-|postmark-|sfmc-|sendgrid-|mjl-|mailchimp-|constantcontact-)/.test(
				n,
			),
		),
		mixed: content.includes("mixed"),
		utf: content.includes("utf-8"),
		html: has("text/html"),
		plain: has("text/plain"),
		parts: parts.length,
		attach: parsed.attachments?.length ?? 0,
		htmlSize: markup.length,
		textSize: Math.min((parsed.searchText ?? "").length, 64000),
		images: length(markup, /<img\b/gi),
		tables: length(markup, /<table\b/gi),
		anchors: length(markup, /<a\b/gi),
		styles: length(markup, /style=/gi),
		hidden: length(markup, /display:\s*none|font-size:\s*0|visibility:\s*hidden/gi),
		doctype: /doctype/i.test(markup),
		tracking: /utm_|track|click/i.test(markup),
		longest,
		urls: links.length + images.length,
		domains: linked.length,
		linkDomains: destinations.length,
		own: !!d && linked.includes(d),
		ownLink: !!d && links.includes(d),
		ownImage: !!d && images.includes(d),
		popular: linked.filter((x) => rank(x) === 2).length,
		firstTier: rank(links[0] ?? ""),
		imageTier: rank(images[0] ?? ""),
		ranked: destinations.length > 0 && destinations.every((x) => rank(x) > 0),
		unranked: destinations.some((x) => rank(x) === 0),
		subSize: sub.length,
		previewSize: preview.length,
		subDigit: /\d/.test(sub),
		subNonAscii: /\P{ASCII}/u.test(sub),
		caps: /\b[A-Z]{4,}\b/.test(sub),
		punct: /[!?]/.test(sub),
		dollar: sub.includes("$"),
		upper: length(sub, /[A-Z]/g) / Math.max(1, sub.length),
		hello: /\b(hey|hello|hi|dear|greetings|good morning)\b/i.test(preview),
		alert:
			/\b(offer|reward|attention|final|alert|urgent|important|expires|expired|winner|payment|refund|invoice|notice|delivery|update|confirmation|selected)\b/i.test(
				sub,
			),
		promo:
			/\b(off|offer|sale|exclusive|shop|deal|discount|save|limited time|free|gift|unsubscribe)\b/.test(
				text,
			),
		urgent:
			/\b(urgent|immediately|act now|action required|important|final notice|warning|alert)\b/.test(
				text,
			),
		transaction:
			/\b(receipt|order|transaction|delivered|shipping|invoice|payment|statement|account|tracking)\b/.test(
				text,
			),
		outreach:
			/\b(minutes|call|schedule|meeting|quick question|reach out|wondering|interested|available|discuss|chat|connect|partnership|opportunity|business)\b/.test(
				text,
			),
		optOut: /\b(unsubscribe|opt out|email preferences|view in browser)\b/.test(text),
		security:
			/\b(security|password|account|privacy|sign[ -]in|log[ -]in|bank|verification|confirm|verify)\b/.test(
				text,
			),
		pitch:
			/\b(grow|revenue|leads|sales|services|introduce|clients|business|company|marketing|seo|growth|software)\b/.test(
				text,
			),
		prize:
			/\b(survey|gift card|congratulations|prizes?|lucky|contest|winner|claim|eligible|giveaway|selected|jackpot|earn|cashback)\b/.test(
				text,
			),
		action:
			/\b(click|tap|here|activate|reply|schedule|register|book|download|request|access|link)\b/.test(
				text,
			),
		policy: /\b(privacy policy|terms|rights reserved|help center|customer service)\b/.test(text),
		support:
			/\b(support|customer|order|purchased|scheduled|receipt|shipping|reservation|payment|billing|balance|package)\b/.test(
				text,
			),
		closing: /\b(regards|thank you|thanks|best|sincerely|cheers)\b/.test(text),
	};
	return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, Number(v)]));
}

const keys = Object.keys(deliverySignals({ headers: [] }));
export function checkedSignals(input) {
	if (
		!input ||
		Object.keys(input).length !== keys.length ||
		!keys.every(
			(k) =>
				Object.hasOwn(input, k) &&
				Number.isFinite(input[k]) &&
				input[k] >= 0 &&
				input[k] <= 1_000_000,
		)
	)
		throw new Error("Invalid delivery signals");
	return Object.fromEntries(keys.map((k) => [k, input[k]]));
}

export function compareSignals(a, b) {
	if (!a || !b) return Number(!!b) - Number(!!a);
	for (const key of keys) if (a[key] !== b[key]) return b[key] - a[key];
	return 0;
}
