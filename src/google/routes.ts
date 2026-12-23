// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { accountStub } from "../account/stub";
import {
	connectEnabled,
	finishConnect,
	PURPOSES,
	redirectUri,
	startConnect,
} from "../admin/google";
import { portal } from "../admin/shell";
import type { AssertionInput } from "../passkeys";
import { readCapped } from "../util/body";
import { decodeRaw } from "./gmail";
import { MAX_RAW } from "./items";
import { CONTENT, SCRIPT, STYLE } from "./ui";

// Mounted after requireSettingsLogin. Identity and account are resolved by the worker.
export const googleRoutes = new Hono<{
	Bindings: Env;
	Variables: { adminWho: string };
}>();
googleRoutes.use("/admin/google/*", async (c, next) => {
	if (!c.get("adminWho")) return c.text("Sign in first", 403);
	c.header("cache-control", "no-store");
	c.header("x-content-type-options", "nosniff");
	c.header("referrer-policy", "no-referrer");
	c.header(
		"content-security-policy",
		"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
	);
	await next();
});
googleRoutes.get("/admin/google/", (c) =>
	c.html(`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Google connections · My account · Courier</title>
<link rel="icon" href="/webmail/icon.svg"><link rel="stylesheet" href="/admin/shell.css"><link rel="stylesheet" href="/admin/google/app.css"></head>
<body>${portal(c.env, "google", CONTENT)}
<script src="/admin/google/app.js"></script></body></html>`),
);
googleRoutes.get("/admin/google/app.css", (c) =>
	c.body(STYLE, 200, { "content-type": "text/css; charset=utf-8" }),
);
googleRoutes.get("/admin/google/app.js", (c) =>
	c.body(SCRIPT, 200, { "content-type": "text/javascript; charset=utf-8" }),
);
googleRoutes.get("/admin/google/connect", async (c) => {
	const requested = c.req.query("purpose") ?? "calendar";
	const purpose = PURPOSES.find((x) => x === requested);
	if (!purpose) return c.text("Unknown authorization request", 400);
	const result = await startConnect(
		c.env,
		c.req.query("hint") ?? c.req.query("email"),
		c.get("adminWho"),
		purpose,
	);
	if (result.cookie) c.header("set-cookie", result.cookie);
	return c.redirect(result.location);
});
googleRoutes.get("/admin/google/callback", async (c) => {
	const result = await finishConnect(
		c.env,
		c.req.query(),
		c.req.header("cookie"),
		(url, init) => fetch(url, init),
		(email, token, grant) =>
			accountStub(c.env).googleMember({ kind: "connect", email, token, grant }),
		c.get("adminWho"),
	);
	c.header("set-cookie", result.cookie);
	return c.redirect(result.location);
});
googleRoutes.get("/admin/google/status", async (c) => {
	const status = await accountStub(c.env).googleMember({ kind: "status" });
	return c.json({
		...status,
		address: c.env.HOUSEHOLD?.boxes[0]?.address ?? c.get("adminWho"),
		operator: !!c.env.HOUSEHOLD?.operator,
		...(!c.env.HOUSEHOLD ? { redirectUri: redirectUri(c.env) } : {}),
		enabled: connectEnabled(c.env),
	});
});
async function post(req: Request, max: number) {
	const data = await readCapped(req, max);
	if (!data) return null;
	try {
		return JSON.parse(new TextDecoder().decode(data)) as Record<string, unknown>;
	} catch {
		return null;
	}
}
googleRoutes.post("/admin/google/command", async (c) => {
	const body = await post(c.req.raw, 1024);
	const kind = body?.kind,
		id = body?.id;
	if (
		typeof id !== "string" ||
		!id ||
		!(kind === "pause" || kind === "resume" || kind === "rescan" || kind === "unlink")
	)
		return c.text("Invalid command", 400);
	try {
		return c.json(await accountStub(c.env).googleMember({ kind, id }));
	} catch {
		return c.text("Could not update this source. Refresh or reconnect.", 409);
	}
});
googleRoutes.post("/admin/google/purge/:operation", async (c) => {
	const { operation } = c.req.param();
	if (operation !== "options" && operation !== "confirm") return c.notFound();
	const body = await post(c.req.raw, 16384);
	if (
		!body ||
		typeof body.id !== "string" ||
		typeof body.confirmation !== "string" ||
		typeof body.generation !== "number" ||
		!Number.isSafeInteger(body.generation)
	)
		return c.text("Confirmation required", 400);
	const { id, confirmation, generation } = body;
	const consent = JSON.stringify([
		"gmail-purge",
		c.env.ACCOUNT_ID,
		c.get("adminWho"),
		id,
		confirmation,
		generation,
	]);
	const stub = accountStub(c.env);
	if (operation === "options") {
		const options = await stub.passkeyChallenge("agent-key", consent);
		if (!options.ids.length) return c.text("Register a passkey first.", 409);
		return c.json({ ...options, rpId: new URL(c.env.PUBLIC_ORIGIN).hostname });
	}
	if (!body.assertion) return c.text("Passkey required", 403);
	const result = await stub.passkeyVerify(body.assertion as AssertionInput, consent, "agent-key");
	if ("error" in result) return c.text("Passkey confirmation failed.", 403);
	try {
		return c.json(await stub.googleMember({ kind: "purge", id, confirmation, generation }));
	} catch {
		return c.text("Refresh and check the source status.", 409);
	}
});
googleRoutes.post("/admin/google/exceptions/dismiss", async (c) => {
	const body = await post(c.req.raw, 4096);
	if (!body) return c.text("Invalid request", 400);
	if (body.all === true) {
		return c.json(
			await accountStub(c.env).googleMember({
				kind: "dismiss-exception",
				all: true,
			}),
		);
	}
	if (typeof body.source !== "string" || typeof body.remoteId !== "string") {
		return c.text("source and remoteId are required", 400);
	}
	return c.json(
		await accountStub(c.env).googleMember({
			kind: "dismiss-exception",
			source: body.source,
			remoteId: body.remoteId,
		}),
	);
});
googleRoutes.post("/admin/google/takeout", async (c) => {
	const data = await post(c.req.raw, Math.ceil((MAX_RAW * 4) / 3) + 64);
	if (typeof data?.message !== "string") return c.text("Expected one base64 message", 400);
	let raw: Uint8Array;
	try {
		raw = decodeRaw(data.message);
	} catch {
		return c.text("Invalid base64", 400);
	}
	if (!raw.length || raw.length > MAX_RAW) return c.text("Check the message size", 413);
	try {
		const result = await accountStub(c.env).googleMember({
			kind: "takeout",
			raw,
		});
		return c.json(result, "status" in result && result.status === "unreadable" ? 422 : 200);
	} catch {
		return c.text("Import paused. Retry with the same file.", 503);
	}
});
