// SPDX-License-Identifier: AGPL-3.0-only
// CalDAV and CardDAV routing. Auth is HTTP Basic with the account token as
// the password (any user name), or a Bearer token as for JMAP. The DAV logic runs in the
// AccountDO (src/dav/handler.ts).
import { Hono } from "hono";
import { accountStub } from "../account/stub";
import { authenticate, tokenMatches } from "../auth";
import type { Actor } from "../jmap/audit";
import { readCapped } from "../util/body";
import { MAX_RESOURCE_BYTES } from "./handler";

export const davRoutes = new Hono<{ Bindings: Env }>();

const challenge = () => {
	const headers = new Headers();
	headers.append("www-authenticate", 'Basic realm="courier-server", charset="UTF-8"');
	headers.append("www-authenticate", 'Bearer realm="courier-server"');
	return new Response("Unauthorized", { status: 401, headers });
};

/** The owner (Basic with the account token, or Bearer) or a signed-in device; null otherwise. */
async function davActor(req: Request, env: Env): Promise<Actor | null> {
	if (env.HOUSEHOLD?.app) return { kind: "owner" };
	const header = req.headers.get("authorization") ?? "";
	if (/^basic /i.test(header)) {
		let decoded = "";
		try {
			// user-id ":" password, in UTF-8 (RFC 7617 section 2.1).
			const binary = atob(header.slice(6).trim());
			decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
				Uint8Array.from(binary, (ch) => ch.charCodeAt(0)),
			);
		} catch {
			return null;
		}
		const colon = decoded.indexOf(":");
		if (colon === -1) return null;
		return (await tokenMatches(decoded.slice(colon + 1), env)) ? { kind: "owner" } : null;
	}
	// AccountDO.dav() refuses a revoked grant itself.
	const actor = await authenticate(req, env, { revocationCheckedByAccount: true });
	return actor?.kind === "owner" || actor?.kind === "device" ? actor : null;
}

// RFC 6764 discovery.
// 308 keeps the method (a PROPFIND stays a PROPFIND); RFC 6764 section 5 allows any redirect.
davRoutes.all("/.well-known/carddav", (c) => c.redirect("/dav/", 308));
davRoutes.all("/.well-known/caldav", (c) => c.redirect("/dav/", 308));

const FORWARDED = [
	"depth",
	"content-type",
	// RFC 4918 section 10.4 conditions; the handler evaluates them before any write.
	"if",
	"if-match",
	"if-none-match",
	"prefer",
	"schedule-reply",
	"schedule-send",
];

davRoutes.all("/dav/*", async (c) => {
	const actor = await davActor(c.req.raw, c.env);
	if (!actor) return challenge();
	const bytes = await readCapped(c.req.raw, MAX_RESOURCE_BYTES * 2);
	if (!bytes) return c.text("Payload Too Large", 413);
	const body = new TextDecoder().decode(bytes);
	const headers: Record<string, string> = {};
	for (const h of FORWARDED) {
		const v = c.req.header(h);
		if (v !== undefined) headers[h] = v;
	}
	let path: string;
	try {
		path = decodeURIComponent(new URL(c.req.url).pathname);
	} catch {
		return c.text("Bad Request", 400);
	}
	const res = await accountStub(c.env).dav(
		{ method: c.req.method, path, headers, body },
		actor.kind === "device" ? actor : undefined,
	);
	// A revoked grant: the same challenge as a missing credential (RFC 9110 section 15.5.2).
	if (res.status === 401) return challenge();
	let xml = res.body;
	if (xml && c.env.HOUSEHOLD?.app) {
		const services = c.env.HOUSEHOLD.app.protocols;
		for (const [kind, element] of [
			["carddav", "addressbook-home-set"],
			["caldav", "calendar-home-set"],
		] as const)
			if (!services.includes(kind))
				xml = xml.replace(
					new RegExp("<[a-z]+:" + element + "[^>]*>[^]*?</[a-z]+:" + element + ">", "gi"),
					"",
				);
	}
	return new Response(xml || null, { status: res.status, headers: res.headers });
});
