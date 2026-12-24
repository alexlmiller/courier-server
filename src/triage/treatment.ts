// SPDX-License-Identifier: AGPL-3.0-only
// Cards reference existing JMAP data. No credential, URL, or calendar object is copied here.
import type { Store } from "../account/store";
import type { ParsedEmail } from "../mailcore";
import { isCode } from "../push/policy";
import { type LoginDetection, loginTemplate } from "./login";
import { noticeKind } from "./notices";
import type { KeyFact } from "./rules";

export type MessageCard =
	| {
			kind: "authentication";
			purpose: "signIn" | "verify" | "reset";
			actions: ("copyCode" | "openLink")[];
	  }
	| { kind: "calendar" }
	| { kind: "purchase"; fields: ("order" | "total" | "tracking")[] };

export interface MessageTreatment {
	cards: MessageCard[];
	/** Local-only. Independent of visible cards, importance, and split corrections. */
	sensitive: boolean;
}

export const CALENDAR_TYPES = ["text/calendar", "application/ics"];

export function calendarPart(parsed: ParsedEmail): number | null {
	return parsed.parts?.find((p) => CALENDAR_TYPES.includes(p.type.toLowerCase()))?.partId ?? null;
}

/** A calendar card delegates trust, status and any available actions to iMIP. */
export function messageTreatment(
	parsed: ParsedEmail,
	login: LoginDetection,
	facts: readonly KeyFact[],
): MessageTreatment {
	const cards: MessageCard[] = [];
	const calendar = calendarPart(parsed) !== null;
	if (calendar) cards.push({ kind: "calendar" });
	else if (login.tier === "sure") {
		const actions: ("copyCode" | "openLink")[] = [];
		if (facts.some((f) => f.kind === "code" && !f.confidence)) actions.push("copyCode");
		const link = facts.find((f) => f.kind === "loginLink" && !f.confidence);
		if (link) actions.push("openLink");
		const purpose = login.code?.purpose ?? link?.linkKind ?? "signIn";
		if (actions.length && purpose !== "subscribe")
			cards.push({ kind: "authentication", purpose, actions });
	}
	const fields = (["order", "total", "tracking"] as const).filter((kind) =>
		facts.some((f) => f.kind === kind),
	);
	if (fields.length) cards.push({ kind: "purchase", fields });
	return {
		cards,
		sensitive:
			login.sensitive ||
			login.tier !== "none" ||
			isCode(parsed) ||
			noticeKind(parsed) === "document signing",
	};
}

/** Retired guesses, old rows awaiting a re-sort and stale jobs cannot grant an action.
 * Purchases keep their original key facts for older readers. */
export function visibleFacts(facts: KeyFact[], cards: MessageCard[]): KeyFact[] {
	const auth = cards.filter((c) => c.kind === "authentication");
	const card = auth.length === 1 && !cards.some((c) => c.kind === "calendar") ? auth[0] : undefined;
	const sure = facts.filter((f) => !f.confidence);
	return sure.filter((f) => {
		if (f.kind !== "code" && f.kind !== "loginLink") return true;
		if (!card || sure.filter((other) => other.kind === f.kind).length !== 1) return false;
		if (f.kind === "code") return card.actions.includes("copyCode");
		return card.actions.includes("openLink") && (f.linkKind ?? "signIn") === card.purpose;
	});
}

/** Only explicit negative feedback may suppress a matching authenticated template. */
export function dismissedLogin(
	store: Store,
	parsed: ParsedEmail,
	sender: string | null,
	emailId?: string,
): boolean {
	// A pre-upgrade checkpoint can be restored into an already migrated, empty
	// mailbox. The migration's backfill then predates the replayed feedback.
	if (
		emailId &&
		store.one(
			`SELECT 1 FROM triage WHERE email_id=? AND auth_dismissed=1
			 UNION ALL SELECT 1 FROM (
			   SELECT kind, value FROM triage_signal WHERE email_id=?
			   AND kind IN ('not_a_code','is_a_code') AND (actor='owner' OR actor LIKE 'device:%')
			   ORDER BY at DESC, rowid DESC LIMIT 1
			 ) WHERE kind='not_a_code' AND value IS NULL LIMIT 1`,
			emailId,
			emailId,
		)
	)
		return true;
	if (!sender) return false;
	return !!store.one(
		`SELECT 1 FROM triage_signal s JOIN email e ON e.id=s.email_id
		 WHERE s.kind='not_a_code' AND s.value=? AND lower(json_extract(e.parsed,'$.from[0].email'))=?
		 AND s.at>=? AND (s.actor='owner' OR s.actor LIKE 'device:%') LIMIT 1`,
		loginTemplate(parsed),
		sender.toLowerCase(),
		Date.now() - 90 * 86400000,
	);
}
