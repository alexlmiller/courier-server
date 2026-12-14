// SPDX-License-Identifier: AGPL-3.0-only
import { authenticatedFrom } from "../src/account/spam";
import type { ParsedEmail } from "../src/mailcore";
import { loginAnchors } from "../src/push/links";
import { detectLogin } from "../src/triage/login";

export function loginLinks(raw: Uint8Array, parsed: ParsedEmail): string[] {
	const auth = authenticatedFrom(parsed);
	if (!("address" in auth)) return [];
	return detectLogin(parsed, {
		authFrom: auth.address,
		anchors: loginAnchors(raw, parsed),
	}).links.map((l) => l.url);
}
