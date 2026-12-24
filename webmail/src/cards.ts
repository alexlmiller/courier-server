// SPDX-License-Identifier: AGPL-3.0-only
import type { Email } from "./types.js";

type ReaderCard =
	| { kind: "authentication"; title: string; code: string | undefined; link: URL | undefined }
	| { kind: "calendar" | "purchase"; title: string; details: string[] };

const purposes = new Map([
	["signIn", "Sign in"],
	["verify", "Verify account"],
	["reset", "Reset password"],
]);
const calendarTitles = new Map([
	["CANCEL", "Calendar cancellation"],
	["REPLY", "Invitation response"],
	["REQUEST", "Calendar invitation"],
]);

function loginUrl(value: string): URL | undefined {
	if (!/^https:\/\//i.test(value) || /[\\\s]/.test(value)) return;
	try {
		const url = new URL(value);
		if (url.protocol === "https:" && url.host && !url.username && !url.password) return url;
	} catch {
		// A malformed fact must not prevent the rest of the message from rendering.
	}
}

// Resolve only server-approved actions. Missing cards denote an older server, while
// an empty list explicitly withholds every action, even if a fact is still present.
export function readerCards({
	triage,
	calendarEvent,
}: Pick<Email, "triage" | "calendarEvent">): ReaderCard[] {
	if (!triage) return [];
	const facts = Array.isArray(triage.keyFacts)
		? triage.keyFacts.filter(
				(f) =>
					f &&
					(f.confidence === undefined || f.confidence === "sure") &&
					typeof f.value === "string" &&
					f.value.trim(),
			)
		: [];
	const codes = facts.filter((f) => f.kind === "code");
	const code = codes.length === 1 ? codes[0]?.value : undefined;
	const { cards } = triage;
	if (cards === undefined)
		return code ? [{ kind: "authentication", title: "Sign-in code", code, link: undefined }] : [];
	if (!Array.isArray(cards)) return [];

	const result: ReaderCard[] = [];
	if (cards.some((c) => c?.kind === "calendar")) {
		const title = calendarTitles.get(calendarEvent?.method ?? "") ?? "Calendar";
		const status =
			calendarEvent?.applied === true
				? "Applied"
				: calendarEvent?.applied === false
					? "Not applied"
					: "No update recorded";
		const details = [status];
		if (typeof calendarEvent?.detail === "string" && calendarEvent.detail)
			details.push(calendarEvent.detail);
		result.push({ kind: "calendar", title, details });
	} else {
		const auth = cards.filter((c) => c?.kind === "authentication");
		const card = auth.length === 1 ? auth[0] : undefined;
		const title = purposes.get(card?.purpose ?? "");
		if (title && Array.isArray(card?.actions)) {
			const copy = card.actions.includes("copyCode") ? code : undefined;
			const links = facts.filter(
				(f) => f.kind === "loginLink" && (f.linkKind ?? "signIn") === card.purpose,
			);
			const link =
				card.actions.includes("openLink") && links.length === 1 && links[0]
					? loginUrl(links[0].value)
					: undefined;
			if (copy || link) result.push({ kind: "authentication", title, code: copy, link });
		}
	}
	const fields = cards.find((c) => c?.kind === "purchase")?.fields;
	if (Array.isArray(fields)) {
		const details: string[] = [];
		for (const [kind, label] of Object.entries({
			order: "Order",
			total: "Total",
			tracking: "Tracking",
		})) {
			if (fields.includes(kind))
				for (const fact of facts) if (fact.kind === kind) details.push(`${label} ${fact.value}`);
		}
		if (details.length) result.push({ kind: "purchase", title: "Purchase", details });
	}
	return result;
}
