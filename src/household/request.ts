// SPDX-License-Identifier: AGPL-3.0-only
import { accessIdentity } from "../access";
import { configured, directory, type Protocol, type Session } from "./model";
import { mailbox } from "./runtime";

function protocols(path: string, method: string): Protocol[] {
	if (
		/^\/(?:\.well-known\/jmap|jmap\/session|jmap\/download\/[^/]+\/[^/]+\/[^/]+)$/.test(path) &&
		method === "GET"
	)
		return ["jmap"];
	if (/^\/jmap\/(?:api|upload\/[^/]+\/)$/.test(path) && method === "POST") return ["jmap"];
	if (
		![
			"OPTIONS",
			"GET",
			"HEAD",
			"PROPFIND",
			"PROPPATCH",
			"REPORT",
			"PUT",
			"DELETE",
			"MKCOL",
			"MKCALENDAR",
			"POST",
		].includes(method)
	)
		return [];
	if (path === "/.well-known/caldav" || path.startsWith("/dav/calendars/")) return ["caldav"];
	if (path === "/.well-known/carddav" || path.startsWith("/dav/addressbooks/")) return ["carddav"];
	if (path === "/dav/" || path.startsWith("/dav/principals/")) return ["caldav", "carddav"];
	return [];
}
function credential(req: Request) {
	const h = req.headers.get("Authorization") ?? "";
	// Device OAuth tokens start with the account ID, which can also start with
	// "courier-". Only OAuth tokens have colon-separated parts (see authenticateSession).
	if (/^Bearer courier-/i.test(h) && !h.includes(":")) return { password: h.slice(7), user: "" };
	if (/^Basic /i.test(h)) {
		try {
			const v = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
				Uint8Array.from(atob(h.slice(6)), (c) => c.charCodeAt(0)),
			);
			const i = v.indexOf(":");
			if (i > 0) return { user: v.slice(0, i).toLowerCase(), password: v.slice(i + 1) };
		} catch {
			return null;
		}
	}
	return null;
}
function challenge() {
	const headers = new Headers({ "cache-control": "no-store" });
	headers.append("www-authenticate", 'Basic realm="Courier", charset="UTF-8"');
	headers.append("www-authenticate", 'Bearer realm="Courier"');
	return new Response("App password required", { status: 401, headers });
}
export async function selectAccount(req: Request, base: Env): Promise<Env | Response> {
	const url = new URL(req.url);
	const path = url.pathname;
	const denied = () => new Response("Forbidden", { status: 403 });
	if (!configured(base)) return new Response("Complete the installer first", { status: 503 });
	const client = url.origin === base.CLIENT_ORIGIN;
	if (!client && url.origin !== base.PUBLIC_ORIGIN) return denied();
	const admin = path === "/admin" || path.startsWith("/admin/");
	const webmail = path === "/webmail" || path.startsWith("/webmail/");
	const mcp = path === "/mcp" || path === "/.well-known/oauth-protected-resource/mcp";
	const davRoot =
		client && (path === "/dav" || path === "/") && ["OPTIONS", "PROPFIND"].includes(req.method);
	const services = protocols(davRoot ? "/dav/" : path, req.method);
	if (client && !services.length) return new Response("Not found", { status: 404 });
	const aud = client
		? base.CLIENT_ACCESS_AUD
		: admin
			? base.ACCESS_AUD
			: mcp
				? base.ACCESS_MCP_AUD
				: base.ACCESS_ROOT_AUD;
	const identity = aud ? await accessIdentity(req, base, [aud]) : null;
	if (!(client && !aud) && !identity) return denied();
	const dir = directory(base);
	let session: Session | null = null;
	if (identity) {
		if (!identity.isHuman && (admin || webmail || client)) return denied();
		session = identity.isHuman
			? await dir.human(identity.who, identity.subject ?? "")
			: await dir.service(identity.who, mcp);
		if (!session) return denied();
	}
	const key = credential(req);
	if (client || (key && services.length)) {
		if (!key) return challenge();
		const authenticated = await dir.authenticate(key.password, client);
		if (
			!authenticated ||
			!authenticated.app ||
			!services.some((p) => authenticated.app?.protocols.includes(p))
		)
			return challenge();
		if (session && authenticated.principal !== session.principal) return denied();
		if (
			key.user &&
			key.user !== authenticated.principal &&
			key.user !== authenticated.boxes[0]?.address
		)
			return challenge();
		session = authenticated;
	}
	if (!session) return denied();
	if (davRoot) return Response.redirect(new URL("/dav/", url).href, 308);
	if (
		admin &&
		!session.operator &&
		/^\/admin\/(?:server|backup|restore|delivery-event|api\/agents\/sign-out)(?:\/|$)/.test(path)
	)
		return denied();
	if (/^\/admin\/restore\/[^/]+\/(activate|unfence)$/.test(path)) return denied();
	const selected = await mailbox(base, session.principal, session);
	selected.BASE_ENV = base;
	return selected;
}
