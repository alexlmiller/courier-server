// SPDX-License-Identifier: AGPL-3.0-only
// JMAP over HTTP (RFC 8620) and WebSocket (RFC 8887). Every request is authenticated, then
// forwarded to the account's AccountDO, which owns all state.

import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { blobIdFor, openBlobDownload, putBlob } from "../account/blobs";
import { accountStub } from "../account/stub";
import { authenticate, authenticateSession, type Session, unauthorized } from "../auth";
import { MAX_FEEDS, MIN_INTERVAL_MINUTES } from "../dav/feed";
import { GUEST_HOLD_MS } from "../dav/hold";
import { householdSession, multiRequest, sharedEnv } from "../household/shared";
import { SEARCH_TEXT_CAP } from "../mailcore";
import { pushRoutes } from "../push/envelope";
import { RULES_VERSION } from "../triage/rules";
import { hostedProcessingAvailable } from "../triage/workers-ai";
import { readCapped } from "../util/body";
import type { Actor } from "./audit";
import { MAX_NOTE_BYTES } from "./notes";
import {
	CAP_APNS,
	CAP_AUDIT,
	CAP_CALENDAR,
	CAP_CORE,
	CAP_FACTS,
	CAP_MAIL,
	CAP_OUTBOUND,
	CAP_SETTINGS,
	CAP_SNOOZE,
	CAP_SPAM,
	CAP_SUBMISSION,
	CAP_THREAD_NOTES,
	CAP_TRACKING,
	CAP_TRIAGE,
	CAP_UNSUBSCRIBE,
	CAP_VACATION,
	CAP_WEBSOCKET,
	CORE_LIMITS,
} from "./protocol";
import { MAX_SPAM_RULES } from "./spam";
import { MAX_DELAYED_SEND } from "./submission";

export function account(env: Env) {
	return accountStub(env);
}

export const jmapRoutes = new Hono<{
	Bindings: Env & { OAUTH_PROVIDER?: OAuthHelpers };
	Variables: { actor: Actor; session: Session };
}>();

/**
 * Whether the route's AccountDO call refuses a revoked grant itself (src/account/AccountDO.ts):
 * /jmap/api, and /jmap/ws for an Upgrade request (any other gets 426 here, after this check).
 */
function accountChecksGrant(req: Request, path: string): boolean {
	if (path === "/jmap/api") return true;
	return path === "/jmap/ws" && req.headers.get("upgrade")?.toLowerCase() === "websocket";
}

function isWsTicketUpgrade(req: Request, path: string): boolean {
	if (path !== "/jmap/ws" || req.method !== "GET") return false;
	if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return false;
	if (req.headers.get("authorization")) return false;
	const ticket = new URL(req.url).searchParams.get("ticket");
	return typeof ticket === "string" && ticket.length >= 16 && ticket.length <= 128;
}

jmapRoutes.use("/jmap/*", async (c, next) => {
	if (isWsTicketUpgrade(c.req.raw, c.req.path)) {
		await next();
		return;
	}
	const auth = await authenticateSession(c.req.raw, c.env, {
		revocationCheckedByAccount: !c.env.HOUSEHOLD && accountChecksGrant(c.req.raw, c.req.path),
	});
	if (!auth) return unauthorized();
	c.set("actor", auth.actor);
	c.set("session", auth.session);
	await next();
});

export function session(env: Env, origin: string) {
	const id = env.ACCOUNT_ID;
	const wsOrigin = origin.replace(/^http/, "ws");
	return {
		capabilities: {
			[CAP_CORE]: CORE_LIMITS,
			[CAP_MAIL]: {},
			[CAP_SUBMISSION]: {},
			[CAP_VACATION]: {},
			[CAP_WEBSOCKET]: { url: `${wsOrigin}/jmap/ws`, supportsPush: true },
			[CAP_THREAD_NOTES]: { maxBodyLength: MAX_NOTE_BYTES },
			[CAP_OUTBOUND]: {},
			[CAP_AUDIT]: {},
			[CAP_SETTINGS]: {},
			[CAP_SNOOZE]: {},
			[CAP_APNS]: {},
			[CAP_FACTS]: {},
			[CAP_UNSUBSCRIBE]: {},
			[CAP_CALENDAR]: {},
			[CAP_TRIAGE]: {},
			[CAP_SPAM]: {},
			...(env.TRACKING_HMAC_KEY ? { [CAP_TRACKING]: {} } : {}),
		},
		accounts: {
			[id]: {
				name: env.PRIMARY_DOMAIN,
				isPersonal: true,
				isReadOnly: false,
				accountCapabilities: {
					[CAP_MAIL]: {
						maxMailboxesPerEmail: null,
						maxMailboxDepth: 10,
						maxSizeMailboxName: 255,
						maxSizeAttachmentsPerEmail: 25_000_000,
						emailQuerySortOptions: ["receivedAt", "sentAt", "size", "from", "subject"],
						mayCreateTopLevelMailbox: true,
					},
					[CAP_SUBMISSION]: {
						maxDelayedSend: MAX_DELAYED_SEND,
						submissionExtensions: { FUTURERELEASE: [] },
					},
					[CAP_VACATION]: {},
					[CAP_THREAD_NOTES]: { maxBodyLength: MAX_NOTE_BYTES },
					[CAP_OUTBOUND]: {},
					[CAP_AUDIT]: {},
					[CAP_SETTINGS]: { maxObjects: 1000, maxValueBytes: 65_536 },
					[CAP_SNOOZE]: {},
					[CAP_APNS]: {
						maxDevices: 20,
						...pushRoutes(env),
					},
					[CAP_FACTS]: { maxSearchTextBytes: SEARCH_TEXT_CAP },
					[CAP_UNSUBSCRIBE]: {},
					[CAP_CALENDAR]: {
						guestHoldSeconds: GUEST_HOLD_MS / 1000,
						eventAlerts: true,
						feeds: !!env.FEED_URL_KEY,
						feedCreationId: true,
						maxFeeds: MAX_FEEDS,
						minFeedIntervalMinutes: MIN_INTERVAL_MINUTES,
						googleSync:
							!!env.GOOGLE_CALENDAR_OAUTH || !!(env.GOOGLE_OAUTH_CLIENT && env.GOOGLE_TOKEN_KEY),
					},
					[CAP_TRIAGE]: {
						rulesVersion: RULES_VERSION,
						orders: true,
						mode: "label-only",
						contextualSplits: true,
						inboxSplits: true,
						splitReview: true,
						contextualImport: hostedProcessingAvailable(env),
					},
					[CAP_SPAM]: { maxRules: MAX_SPAM_RULES },
					...(env.TRACKING_HMAC_KEY ? { [CAP_TRACKING]: { retentionDays: 180 } } : {}),
				},
			},
		},
		primaryAccounts: {
			[CAP_MAIL]: id,
			[CAP_SUBMISSION]: id,
			[CAP_VACATION]: id,
			[CAP_THREAD_NOTES]: id,
			[CAP_AUDIT]: id,
			[CAP_SETTINGS]: id,
			[CAP_SNOOZE]: id,
			[CAP_APNS]: id,
			[CAP_FACTS]: id,
			[CAP_UNSUBSCRIBE]: id,
			[CAP_CALENDAR]: id,
			[CAP_TRIAGE]: id,
			[CAP_SPAM]: id,
			...(env.TRACKING_HMAC_KEY ? { [CAP_TRACKING]: id } : {}),
		},
		username: env.ACCOUNT_ID,
		apiUrl: `${origin}/jmap/api`,
		downloadUrl: `${origin}/jmap/download/{accountId}/{blobId}/{name}?accept={type}`,
		uploadUrl: `${origin}/jmap/upload/{accountId}/`,
		// No eventSourceUrl: push is the WebSocket (RFC 8887) until EventSource is built.
		state: "1",
	};
}

jmapRoutes.get("/.well-known/jmap", async (c) => {
	if (!(await authenticate(c.req.raw, c.env))) return unauthorized();
	return c.json(householdSession(session(c.env, new URL(c.req.url).origin), c.env));
});
jmapRoutes.get("/jmap/session", (c) =>
	c.json(householdSession(session(c.env, new URL(c.req.url).origin), c.env)),
);

jmapRoutes.post("/jmap/api", async (c) => {
	const bytes = await readCapped(c.req.raw, CORE_LIMITS.maxSizeRequest);
	if (!bytes) {
		return c.json(
			{
				type: "urn:ietf:params:jmap:error:limit",
				status: 400,
				limit: "maxSizeRequest",
			},
			400,
		);
	}
	let body: unknown;
	try {
		body = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return c.json(
			{
				type: "urn:ietf:params:jmap:error:notJSON",
				status: 400,
				detail: "Body is not JSON",
			},
			400,
		);
	}
	const res = c.env.HOUSEHOLD
		? await multiRequest(c.env, body, c.get("actor"))
		: await account(c.env).jmap(body, c.get("actor"));
	// The device's grant was revoked while its token is still in OAUTH_KV.
	if (res.status === 401) return unauthorized();
	return new Response(res.body, {
		status: res.status,
		headers: {
			"content-type": res.status === 200 ? "application/json" : "application/problem+json",
		},
	});
});

jmapRoutes.post("/jmap/upload/:accountId/", async (c) => {
	const upload = c.env.HOUSEHOLD ? await sharedEnv(c.env, c.req.param("accountId"), true) : c.env;
	if (!upload || c.req.param("accountId") !== upload.ACCOUNT_ID)
		return c.json({ type: "accountNotFound" }, 404);
	const bytes = await readCapped(c.req.raw, CORE_LIMITS.maxSizeUpload);
	if (!bytes) return c.json({ type: "urn:ietf:params:jmap:error:limit" }, 413);
	const type = c.req.header("content-type") ?? "application/octet-stream";
	// Register first: GC never deletes a blob an upload row names (src/account/gc.ts).
	const blobId = await blobIdFor(bytes);
	await account(upload).registerUpload(blobId, type, bytes.length, c.env.HOUSEHOLD?.principal);
	await putBlob(upload.BLOBS, blobId, bytes);
	return c.json({ accountId: upload.ACCOUNT_ID, blobId, type, size: bytes.length }, 201);
});

/** A media type with optional parameters, in header-safe characters (RFC 9110 section 8.3.1). */
const MEDIA_TYPE =
	/^[A-Za-z0-9!#$&^_.+-]{1,127}\/[A-Za-z0-9!#$&^_.+-]{1,127}([ \t]*;[ \t]*[A-Za-z0-9!#$&^_.+-]+=(?:[A-Za-z0-9!#$&^_.+-]+|"[\x20\x21\x23-\x5b\x5d-\x7e]*"))*$/;

/**
 * `attachment` with an ASCII fallback filename and the exact name as `filename*` (RFC 6266),
 * so any name is a valid header value.
 */
export function contentDisposition(name: string): string {
	const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, "_") || "download";
	let encoded: string;
	try {
		encoded = encodeURIComponent(name).replace(
			/['()*]/g,
			(ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
		);
	} catch {
		// A lone surrogate has no UTF-8 form.
		return `attachment; filename="${ascii}"`;
	}
	return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

jmapRoutes.get("/jmap/download/:accountId/:blobId/:name", async (c) => {
	const source = c.env.HOUSEHOLD ? await sharedEnv(c.env, c.req.param("accountId")) : c.env;
	if (!source || c.req.param("accountId") !== source.ACCOUNT_ID) return c.text("Not found", 404);
	const accept = c.req.query("accept");
	if (accept !== undefined && accept !== "" && !MEDIA_TYPE.test(accept))
		return c.text("Bad accept type", 400);
	const blobId = c.req.param("blobId");
	// Only a blob the account still names: R2 keeps unreferenced blobs for backups until GC.
	const spec = await account(source).blobDownloadSpec(blobId, c.env.HOUSEHOLD?.principal);
	if (!spec) return c.text("Not found", 404);
	const download = await openBlobDownload(source.BLOBS, blobId, spec);
	if (!download) return c.text("Not found", 404);
	const type = accept || "application/octet-stream";
	const headers: Record<string, string> = {
		"content-type": type,
		"content-disposition": contentDisposition(c.req.param("name")),
		"cache-control": "private, immutable, max-age=31536000",
		// Downloads are never rendered by the server's origin.
		"content-security-policy": "default-src 'none'; sandbox",
		"x-content-type-options": "nosniff",
	};
	if (download.size !== undefined) headers["content-length"] = String(download.size);
	return new Response(download.body, { headers });
});

jmapRoutes.post("/jmap/ws-ticket", async (c) => {
	const ticket = await account(c.env).issueWsTicket(c.get("actor"), c.get("session"));
	return c.json({ ticket }, 200, { "cache-control": "no-store" });
});

jmapRoutes.get("/jmap/ws", async (c) => {
	if (c.req.header("upgrade")?.toLowerCase() !== "websocket")
		return c.text("Expected WebSocket", 426);
	// The AccountDO runs WebSocket requests as this actor, until the token expires or its grant is
	// revoked. The headers are set here, never taken from the client; the middleware above
	// authenticated the request (or delegated single-use ticket validation to AccountDO).
	const req = new Request(c.req.raw);
	req.headers.delete("x-actor");
	req.headers.delete("x-session");
	const actor = c.get("actor");
	const sess = c.get("session");
	if (actor && sess) {
		req.headers.set("x-actor", JSON.stringify(actor));
		req.headers.set("x-session", JSON.stringify(sess));
	}
	return account(c.env).fetch(req);
});
