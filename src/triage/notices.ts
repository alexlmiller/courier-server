// SPDX-License-Identifier: AGPL-3.0-only
import type { ParsedEmail } from "../mailcore";

const CALENDAR_INVITE_SUBJECT =
	/^(?:(?:updated|canceled|cancelled)\s+)?invitation(?:\s+\[[^\]]+\])?:/i;

export function isCalendarInvite(parsed: ParsedEmail): boolean {
	if (CALENDAR_INVITE_SUBJECT.test(parsed.subject ?? "")) return true;
	return (parsed.parts ?? []).some(
		(p) => /^(?:text\/calendar|application\/ics)$/i.test(p.type) || /\.ics$/i.test(p.name ?? ""),
	);
}

// A recovery link or an alternate signing code in a notice isn't a login request.
// Use the persisted preview so background sorting can recognize the same event.
const SIGNING = [
	/\b(?:complete with docusign|please docusign|alternate signing method)\b/i,
	/\b(?:review and )?sign (?:this |the |your )?(?:envelope|documents?|agreement)\b/i,
	/\b(?:signature (?:requested|required|request)|(?:waiting for|requested|requires|needs) your signature)\b/i,
	/\b(?:completed|signed) (?:documents?|envelope)\b/i,
];
const SIGN_IN_EVENT = [
	/\b(?:new|recent|successful|unusual|suspicious|unrecognized|unauthorized|blocked|failed|detected a|noticed a) (?:device )?(?:sign[- ]?in|log[- ]?in)\b/i,
	/\b(?:sign[- ]?in|log[- ]?in) (?:was )?(?:successful|succeeded|detected|alert|notification|notice|activity|attempt|blocked|from (?:a |an )?(?:new|unknown)|on (?:a |an )?new)\b/i,
	/\b(?:you(?:[’']ve| have)?|someone|device|user|browser|account) (?:just |successfully )?(?:signed|logged) (?:in|into)\b/i,
	/\bdevice (?:was |has been )?(?:used to (?:log|sign) in|added to your account)\b/i,
];
const REQUEST =
	/\b(?:(?:verify|confirm|approve|complete|authorize) (?:your |this |the )?(?:new )?(?:sign[- ]?in|log[- ]?in|device|identity|email|account)|(?:sign[- ]?in|log[- ]?in|verification|authentication|one[- ]time|security) (?:code|link|passcode|password)|magic link|reset (?:your )?password|password reset)\b/i;
const CHALLENGE =
	/\b(?:(?:use|enter|type) (?:this |the |your )?(?:verification|login|sign[- ]?in|one[- ]time|security) (?:pass)?code|(?:approve|authorize|complete) (?:your |this |the )?(?:new )?(?:sign[- ]?in|log[- ]?in))\b/i;

export function noticeKind(parsed: Pick<ParsedEmail, "subject" | "preview" | "from">) {
	const subject = (parsed.subject ?? "").replace(/\s+/g, " ");
	if (REQUEST.test(subject)) return null;
	const text = `${subject}\n${(parsed.preview ?? "").replace(/\s+/g, " ")}`;
	if (SIGN_IN_EVENT.some((pattern) => pattern.test(text))) {
		return CHALLENGE.test(text) ? null : "login notice";
	}
	if (SIGNING.some((pattern) => pattern.test(text))) return "document signing";
	const sender = parsed.from?.[0];
	if (
		/@(?:[\w-]+\.)*docusign\.(?:net|com)$/i.test(sender?.email ?? "") &&
		(/\bvia docusign\b/i.test(sender?.name ?? "") ||
			/\b(?:envelope|documents?|signature|completed|voided|declined|reminder)\b/i.test(text))
	)
		return "document signing";
	return null;
}
