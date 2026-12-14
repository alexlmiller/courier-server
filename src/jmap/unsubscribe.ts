// SPDX-License-Identifier: AGPL-3.0-only
// A deliberate RFC 8058 action. No link discovery, GET, redirects, web session or background retry.
import { acceptedAuthResults, signedListHeaders } from "../account/spam";
import type { Store } from "../account/store";
import { feedUrl } from "../dav/feed";
import type { ParsedEmail } from "../mailcore";
import type { MailContext } from "./mail";
import { type Args, MethodError } from "./protocol";

const ATTEMPT = "courier-unsubscribe-attempted";
const DONE = "courier-unsubscribed";

type Source = { parsed: string; receipt_id: string | null; imported_by: string | null };
type Decision = "manual" | "unavailable" | URL;

/** 'manual' is the only response that allows a browser to open an ordinary List-Unsubscribe URL. */
export function oneClickTarget(
	mail: ParsedEmail,
	source: Pick<Source, "receipt_id" | "imported_by">,
	domain: string,
): Decision {
	if (!mail.parseVersion || mail.headersTruncated) return "unavailable";
	const values = (key: string) =>
		mail.headers.filter(([n]) => n.toLowerCase() === key).map(([, v]) => v.trim());
	const post = values("list-unsubscribe-post");
	const list = values("list-unsubscribe");
	if (list.length !== 1) return "unavailable";
	if (!post.length) return "manual";
	if (post.length !== 1 || !/^List-Unsubscribe=One-Click$/i.test(post[0] ?? ""))
		return "unavailable";
	const auth = acceptedAuthResults(mail, {
		noReceipt: !source.receipt_id,
		ownerImport: !source.receipt_id && source.imported_by === "owner",
	});
	if (auth?.dkim !== "pass" || !signedListHeaders(mail)) return "unavailable";

	// Only accept the bracketed RFC 2369 form. Commas inside a URI are data.
	let target: URL | null = null;
	const input = list[0] ?? "";
	const entry = /\s*<([^<>]+)>\s*(,|$)/gy;
	while (entry.lastIndex < input.length) {
		const part = entry.exec(input);
		if (!part || (part[2] && entry.lastIndex === input.length)) return "unavailable";
		const uri = (part[1] ?? "").replace(/[ \t\r\n]/g, "");
		if (/^mailto:/i.test(uri)) continue;
		if (target || !/^https:\/\/[^/]/i.test(uri) || /[#\\]|[^\x21-\x7e]/.test(uri))
			return "unavailable";
		target = feedUrl(uri, domain);
		if (!target) return "unavailable";
	}
	return target ?? "unavailable";
}

function mark(store: Store, id: string, keyword: string) {
	store.tx(() => {
		// The owner may have destroyed the message while the POST was in progress.
		if (!store.one("SELECT 1 AS x FROM email WHERE id = ?", id)) return;
		if (keyword === DONE)
			store.run("DELETE FROM email_keyword WHERE email_id=? AND keyword=?", id, ATTEMPT);
		store.run("INSERT OR IGNORE INTO email_keyword (email_id,keyword) VALUES (?,?)", id, keyword);
		store.change("Email", id, "u");
	});
}

export async function unsubscribe({ store, domain }: MailContext, args: Args): Promise<Args> {
	if (store.actor !== "owner" && !store.actor?.startsWith("device:"))
		throw new MethodError("forbidden");
	const id = args.emailId;
	if (
		typeof id !== "string" ||
		!id ||
		Object.keys(args).some((k) => k !== "accountId" && k !== "emailId")
	)
		throw new MethodError("invalidArguments");
	const result = (status: string) => ({ accountId: store.accountId, emailId: id, status });
	const source = store.one<Source>(
		"SELECT receipt_id, imported_by, parsed FROM email WHERE id=?",
		id,
	);
	if (!source) throw new MethodError("notFound");
	const flags = store
		.all<{ keyword: string }>("SELECT keyword FROM email_keyword WHERE email_id=?", id)
		.map((r) => r.keyword);
	if (flags.includes(DONE)) return result("accepted");
	if (flags.includes(ATTEMPT)) return result("unknown");
	const target = oneClickTarget(JSON.parse(source.parsed) as ParsedEmail, source, domain);
	if (typeof target === "string") return result(target);

	// No await between reading and recording the attempt. The DO's output gate commits it
	// before the request leaves, including across a worker restart or a lost response.
	mark(store, id, ATTEMPT);
	let accepted: boolean;
	try {
		const response = await fetch(target.href, {
			method: "POST",
			redirect: "manual",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: "List-Unsubscribe=One-Click",
			signal: AbortSignal.timeout(10000),
		});
		accepted = response.ok;
		void response.body?.cancel().catch(() => {});
	} catch {
		return result("unknown");
	}
	if (!accepted) return result("rejected");
	mark(store, id, DONE);
	return result("accepted");
}
