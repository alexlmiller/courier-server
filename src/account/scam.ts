// SPDX-License-Identifier: AGPL-3.0-only
import type { ParsedEmail } from "../mailcore";
import { isBulk } from "../push/policy";

// The preview can flatten line breaks. Skip quoted material and common warnings before
// looking for a request, even when the original threading headers aren't present.
const QUOTED = /(?:^|\s)>|["“”]|\bwrote:|\b(?:original|forwarded) message\b/i;
const WARNING =
	/\b(?:scams?|phishing|fraud|beware|warnings?|never (?:ask|share|reply|send|give|pay|buy|tell|respond)|avoid|won't|will not|would not|(?:don't|do not) (?:ever )?(?:reply|send|buy|purchase|pay|share|give|deposit|wire|text|email|respond)|no (?:payment|fee|processing fee)|not required|not guaranteed)\b/i;

// Require a request to *return* the secret. Routine verification messages ask the
// recipient to use a code themselves, or say the service will send them one.
const SECRET_REQUEST =
	/\b(?:reply(?: to (?:this|our) (?:email|message))? with|respond with|(?:send|text|email|forward|give) (?:us|me)|please (?:email|send|text)) (?:your |the )?(?:current )?(?:password|passcode|otp|seed phrase|recovery phrase|(?:one[- ]time |2fa |login |security |sign[- ]in |authentication |verification )(?:verification )?(?:code|password|passcode))\b/i;
const CARD_REQUEST =
	/\b(?:send|text|email|forward|share) (?:me |us )?(?:the |your )?(?:(?:photos?|pictures?|images?|screenshots?) of (?:the )?)?(?:gift[- ]card )?(?:codes?|pins?|numbers?)\b/i;
const WINNINGS =
	/\b(?:lottery|jackpot|inheritance|sweepstakes|(?:your|claim|collect|release|won a) (?:cash )?(?:prize|winnings)|prize winner)\b/i;
const ADVANCE_FEE =
	/\b(?:(?:pay|send|wire|remit|transfer|cover) [^.?!]{0,36}(?:processing|release|delivery|clearance|transfer|advance|upfront|shipping|registration) fee|pay a (?:small )?fee to (?:claim|release|collect)|(?:processing|release|advance|clearance|upfront) fee (?:is )?required)\b/i;
const RETURNS =
	/\b(?:guarantee[ds]? (?:\d+(?:\.\d+)?(?:%|x) )?(?:(?:daily|weekly|monthly|investment) )?(?:returns?|profits?|gains?)|double your (?:money|investment|bitcoin))\b/i;
const DEPOSIT =
	/\b(?:(?:minimum|initial|upfront|make a|make an initial) deposit|deposit (?:just |only |as little as )?[$€£]?\d+|(?:transfer|send) (?:your )?(?:crypto|bitcoin|btc|usdt))\b/i;

// Combining independent signals keeps routine invoices, job listings and account
// notices below the filing threshold. A list header alone says nothing about consent.
function financialPitch(text: string): string | null {
	const windfall =
		WINNINGS.test(text) ||
		/\b(?:unclaimed (?:estate|money|funds)|cash award|won \$[\d,.]+|cash payout|you(?:'ve| have)? won (?:a|an))\b/i.test(
			text,
		) ||
		(/\bdear beneficiary\b/i.test(text) &&
			/\b(?:million|(?:USD|EUR|GBP) [\d,]{6,}|compensation fund)\b/i.test(text));
	const upfront =
		ADVANCE_FEE.test(text) ||
		/\b(?:mandatory|certificate|clearance|release|processing|advance|upfront) (?:fee|deposit|payment)\b/i.test(
			text,
		);
	if (windfall && upfront) return "advance fee for winnings";
	const random =
		/\b(?:random(?:ly)? (?:picked|chosen|selected|drawn|email)|lucky winner|winning email|selected at random)\b/i.test(
			text,
		);
	if (windfall && random && /(?:\$\s?[\d,]{4,}|\b(?:million|claim|jackpot|payout)\b)/i.test(text))
		return "random cash award";
	if (
		windfall &&
		/\b(?:next of kin|heir|deceased)\b/i.test(text) &&
		/(?:\d{1,2}%|\b(?:split|share) the funds\b)/i.test(text)
	)
		return "inheritance share offer";
	if (
		/\b(?:loan|financing|debt relief)\b/i.test(text) &&
		upfront &&
		/\b(?:guaranteed approval|(?:no|without a) credit checks?)\b/i.test(text)
	)
		return "no-check loan with fee";
	if (
		/\b(?:debt|loans?)\b/i.test(text) &&
		/\b(?:erase[d]?|elimination|wipe out|forgiven)\b/i.test(text) &&
		/\b(?:no checks|everyone qualifies|guaranteed)\b/i.test(text) &&
		/\b(?:pay|send) [\w -]{0,32}fee\b/i.test(text)
	)
		return "debt elimination for a fee";
	if (RETURNS.test(text)) {
		if (DEPOSIT.test(text)) return "guaranteed returns for deposit";
		if (
			/\b(?:crypto(?:currency)?|bitcoin|investments?|trading|stock|gain)\b/i.test(text) &&
			/\b(?:risk[- ]free|no risk|instant payouts?|double your|inside information|guarantee[ds]?\s+\d{2,}(?:%|x\b))/i.test(
				text,
			)
		)
			return "guaranteed investment pitch";
	}
	return null;
}

function abusiveOffer(subject: string, text: string): string | null {
	if (
		/\b(?:lottery|jackpot|sweepstakes)\b/i.test(text) &&
		/\b(?:you(?:['’]ve| have)? won|you(?: are|'re) (?:the |a )?(?:lucky )?winner|claim your (?:cash )?prize)\b/i.test(
			subject,
		)
	)
		return "unsolicited lottery winnings";
	if (
		/\b(?:pharmacy|pills?|medications?|medicines?|viagra|cialis)\b/i.test(subject) &&
		/\b(?:no prescription (?:needed|required)|without (?:a )?prescription)\b/i.test(text) &&
		/\b(?:prices?|order now|discounts?|buy|cheap)\b/i.test(text)
	)
		return "prescription-free drug sale";
	if (
		/\b(?:casino|jackpot)\b/i.test(text) &&
		/\b(?:no deposit|free (?:chips|spins)|welcome bonus)\b/i.test(text)
	)
		return "gambling incentive";
	if (
		/\b(?:buy|sell|for sale|cheap|purchas(?:e|ing))\b/i.test(text) &&
		/\b(?:backlinks?|dofollow links?|email (?:lists?|addresses)|contact lists?|mailing lists?|attendees? list|sales leads)\b/i.test(
			text,
		) &&
		/\b(?:bulk|millions?|thousands?|packages?|verified database|personal emails?)\b/i.test(text)
	)
		return "bulk link or address sale";
	if (
		/\b(?:earn|make|paid)\s+[$£€][\d,]{3,}/i.test(text) &&
		/\b(?:per day|daily|a day|per hour)\b/i.test(text) &&
		/\b(?:no interview|no experience|no skills|rating products|simple tasks)\b/i.test(text)
	)
		return "easy income pitch";
	if (
		/\b(?:buy|sell|add|get)\s+[\d,]{4,}\s+(?:followers|subscribers|likes|views)\b/i.test(text) &&
		/\b(?:refill|instant|overnight|guarantee[ds]?)\b/i.test(text)
	)
		return "artificial audience sale";
	if (
		/\b(?:mass outreach|automated outreach|unsolicited (?:email|promotion)|list we (?:bought|purchased)|scraped (?:from|addresses))\b/i.test(
			text,
		) &&
		/\b(?:backlinks?|seo|lead generation|web design|paid (?:links?|posts?|placements?))\b/i.test(
			text,
		)
	)
		return "unsolicited mass outreach";
	return null;
}

/** One reason at most, even if the subject already sounds suspicious. No mailbox history needed. */
export function scamDemand(parsed: ParsedEmail): string | null {
	const subject = (parsed.subject ?? "").slice(0, 256);
	if (parsed.inReplyTo?.length || parsed.references?.length || /^\s*(?:re|fwd?):/i.test(subject))
		return null;
	const text = `${subject} ${(parsed.preview ?? "").slice(0, 256)}`
		.replace(/\s+/g, " ")
		.replace(/’/g, "'");
	if (QUOTED.test(text) || WARNING.test(text)) return null;
	const pitch = financialPitch(text) ?? abusiveOffer(subject, text);
	if (pitch) return pitch;
	if (isBulk(parsed)) return null;
	if (SECRET_REQUEST.test(text)) return "password or sign-in code request";
	if (
		/\bgift[- ]cards?\b/i.test(text) &&
		CARD_REQUEST.test(text) &&
		!/\bwe(?:'ll| will| can)? (?:send|text|email|forward)\b/i.test(text) &&
		/\b(?:buy|purchase|pick up|send me|text me|email me|send us|text us|email us)\b/i.test(text)
	)
		return "gift card code request";
	return null;
}
