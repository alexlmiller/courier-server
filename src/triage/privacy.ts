// SPDX-License-Identifier: AGPL-3.0-only
// Shared participant checks for hosted decisions, examples, embeddings and digest profiles.
import type { Store } from "../account/store";
import type { ParsedEmail } from "../mailcore";
import { domainOf, settingList } from "../push/policy";

export const PRIVATE_DOMAINS_KEY = "triage.privateDomains";

export function collectPrivateDomains(store: Store, extra: readonly string[] = []): Set<string> {
	return new Set(
		[...settingList(store, PRIVATE_DOMAINS_KEY), ...extra]
			.map((s) => s.toLowerCase().trim().replace(/^@/, "").replace(/\.$/, ""))
			.filter(Boolean),
	);
}

export function matchesPrivateDomain(address: string, domains: ReadonlySet<string>) {
	const domain = domainOf(address.trim()).replace(/\.$/, "");
	for (const d of domains) if (domain === d || domain.endsWith(`.${d}`)) return true;
	return false;
}

export function participants(
	parsed: ParsedEmail,
	receipt?: { mail_from: string; rcpt_to: string },
) {
	const addresses = new Set<string>();
	for (const list of [parsed.from, parsed.to, parsed.cc, parsed.bcc, parsed.replyTo]) {
		for (const a of list ?? []) if (a.email) addresses.add(a.email.toLowerCase());
	}
	const include = (text: string) => {
		for (const m of text.matchAll(/[^\s@<>;,]+@[a-z0-9.-]+/gi)) addresses.add(m[0].toLowerCase());
	};
	if (receipt) {
		include(receipt.mail_from);
		include(receipt.rcpt_to);
	}
	for (const [name, value] of parsed.headers ?? []) {
		if (/^(delivered-to|x-original-to|envelope-to|return-path|sender|bcc)$/i.test(name))
			include(value);
	}
	return addresses;
}
