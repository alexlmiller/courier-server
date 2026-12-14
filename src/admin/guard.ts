// SPDX-License-Identifier: AGPL-3.0-only
// /admin/ is the settings portal for every member. A valid Access login grants no server role.
// selectAccount binds the mailbox and directory role before this middleware runs.
// Every route requires a valid Cloudflare Access JWT (src/access.ts), and for a
// request that changes something, no foreign Origin or Sec-Fetch-Site (a cross-site form can't
// use the Access cookie) and a body, if any, in application/json. The account token is not
// accepted here.
import type { MiddlewareHandler } from "hono";
import { type AccessIdentity, AccessUnavailable, accessIdentity } from "../access";

export const requireSettingsLogin: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
	const env = c.env;
	if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD)
		return c.text("Cloudflare Access is not configured (ACCESS_TEAM_DOMAIN, ACCESS_AUD)", 503);
	let who: AccessIdentity | null;
	try {
		who = await accessIdentity(c.req.raw, env);
	} catch (e) {
		if (e instanceof AccessUnavailable)
			return c.text("Cloudflare Access keys are unavailable; try again", 503);
		throw e;
	}
	if (
		!who ||
		(env.OPERATING_MODE === "household" &&
			(!who.isHuman || !env.HOUSEHOLD || env.HOUSEHOLD.principal !== env.ACCOUNT_ID))
	)
		return c.text("Forbidden: sign in through Cloudflare Access", 403);
	if (c.req.method !== "GET" && c.req.method !== "HEAD") {
		const origin = c.req.header("origin");
		if (origin && origin !== new URL(c.env.PUBLIC_ORIGIN).origin)
			return c.text("Forbidden: cross-site request", 403);
		// Browsers that send Fetch Metadata say where the request came from; only this origin (or
		// a typed URL, "none") may change anything. Clients without it rely on the Origin check.
		const site = c.req.header("sec-fetch-site");
		if (site && site !== "same-origin" && site !== "none")
			return c.text("Forbidden: cross-site request", 403);
		// Admin and backup endpoints that take a body take JSON. Anything else (a form, text/plain)
		// is refused before a handler parses it.
		if (
			c.req.raw.body !== null &&
			!/^application\/json[ \t]*(;|$)/i.test(c.req.header("content-type") ?? "")
		)
			return c.text("Unsupported Media Type: send application/json", 415);
	}
	c.set("adminWho" as never, who.who as never);
	await next();
};
