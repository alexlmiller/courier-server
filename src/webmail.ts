// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { webmailAsset } from "./webmail-assets.gen";

// Serve only the browser client. Mail still goes through the authenticated JMAP routes.
export const webmailRoutes = new Hono<{ Bindings: Env }>();

webmailRoutes.use("/webmail/*", async (c, next) => {
	if (new URL(c.req.url).origin !== c.env.PUBLIC_ORIGIN) return c.notFound();
	await next();
});
webmailRoutes.get("/webmail", (c) => c.redirect("/webmail/", 308));
webmailRoutes.get("/webmail/*", (c) => {
	const path = c.req.path.slice("/webmail/".length) || "index.html";
	if (!/^(?:index\.html|[a-z-]+\.(?:js|css|svg))$/.test(path)) return c.notFound();
	const asset = webmailAsset(path);
	if (!asset?.ok) return c.notFound();
	const headers = new Headers(asset.headers);
	headers.set("Cache-Control", "private, no-store");
	headers.set("Referrer-Policy", "no-referrer");
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("Cross-Origin-Resource-Policy", "same-origin");
	headers.set(
		"Content-Security-Policy",
		[
			"default-src 'none'",
			"script-src 'self'",
			"style-src 'self'",
			"img-src 'self' blob: https:",
			"connect-src 'self'",
			"base-uri 'none'",
			"form-action 'none'",
			"frame-ancestors 'none'",
		].join("; "),
	);
	return new Response(asset.body, { headers });
});
