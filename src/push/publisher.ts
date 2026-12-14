// SPDX-License-Identifier: AGPL-3.0-only
// Separate publisher deployment. No tenant credentials or tenant mailbox bindings.
import { z } from "zod";
import { readCapped } from "../util/body";
import { sendApns } from "./apns";
import { envelope, officialTopic } from "./envelope";

const requestBody = z.strictObject({
	token: z.string().regex(/^[0-9a-f]{64,200}$/),
	collapse: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
	recipient: z.string().regex(/^[A-Za-z0-9+/]{22}==$/),
	ephemeral: z.string().regex(/^B[A-Za-z0-9+/]{86}=$/),
	sealed: z
		.string()
		.min(40)
		.max(3800)
		.regex(/^[A-Za-z0-9+/]+={0,2}$/),
	passive: z.boolean(),
});

type Publisher = Pick<Env, "APNS_KEY" | "APNS_KEY_ID" | "APNS_TEAM_ID" | "PUSH_RELAY_KEYS"> & {
	ALERT_LIMIT: RateLimit;
};
const reply = (status: number) => new Response(null, { status });

async function installation(req: Request, env: Publisher) {
	const authorization = req.headers.get("authorization");
	if (!authorization?.startsWith("Bearer ") || !env.PUSH_RELAY_KEYS) return;
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(authorization.slice(7)),
	);
	const value = new TextEncoder().encode(
		Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, "0")).join(""),
	);
	return env.PUSH_RELAY_KEYS.split(",").find(
		(key) =>
			/^[0-9a-f]{64}$/.test(key) &&
			crypto.subtle.timingSafeEqual(value, new TextEncoder().encode(key)),
	);
}

export async function publish(req: Request, env: Publisher, send = sendApns) {
	if (req.method !== "POST" || new URL(req.url).pathname !== "/v1/alerts") return reply(404);
	const key = await installation(req, env);
	if (!key) return reply(403);
	// Throttle each verified installation separately. Never use the bearer token as a counter key.
	try {
		if (!(await env.ALERT_LIMIT.limit({ key })).success) return reply(429);
	} catch {
		return reply(503);
	}
	if (!env.APNS_KEY || !env.APNS_KEY_ID || !env.APNS_TEAM_ID) return reply(503);
	const raw = await readCapped(req, 5000);
	if (!raw) return reply(413);
	let body: unknown;
	try {
		body = JSON.parse(new TextDecoder().decode(raw));
	} catch {
		return reply(400);
	}
	const parsed = requestBody.safeParse(body);
	if (!parsed.success) return reply(400);
	const d = parsed.data;
	const value = envelope(d.recipient, d.ephemeral, d.sealed, d.passive);
	if (new TextEncoder().encode(JSON.stringify(value)).length > 4096) return reply(413);
	try {
		const result = await send(
			{ key: env.APNS_KEY, keyId: env.APNS_KEY_ID, teamId: env.APNS_TEAM_ID },
			{ deviceToken: d.token, bundleId: officialTopic, environment: "production" },
			value,
			{ collapseId: d.collapse },
		);
		return reply(result.ok ? 204 : result.gone ? 410 : 502);
	} catch {
		return reply(502);
	}
}

export default {
	fetch(req, env) {
		return publish(req, env);
	},
} satisfies ExportedHandler<Publisher>;
