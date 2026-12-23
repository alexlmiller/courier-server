// SPDX-License-Identifier: AGPL-3.0-only
// The admin page: signed-in devices, connected agents and
// passkeys, with revoke and delete, and passkey registration. Behind Cloudflare Access.

import { Hono } from "hono";
import {
	canProvisionAccess,
	canProvisionAgentKeys,
	canRevokeMcpSessions,
	mintAgentToken,
	revokeAgentToken,
	revokeMcpSessions,
} from "../access-provision";
import { isDeliveryEventKind } from "../account/bounces";
import { accountStub } from "../account/stub";
import { mailboxHealthBreakdown } from "../household/health";
import { directory, household } from "../household/model";
import { mailbox } from "../household/runtime";
import {
	CAP_CALENDAR,
	CAP_CORE,
	CAP_SETTINGS,
	CAP_SPAM,
	CAP_SUBMISSION,
	CAP_TRIAGE,
	CAP_VACATION,
} from "../jmap/protocol";
import { type Bindings, listGrants, revokeGrant } from "../mcp/oauth";
import type { AssertionInput, RegistrationInput } from "../passkeys";
import { pushRoutes } from "../push/envelope";
import { ADMIN_CSS, ADMIN_JS } from "./app";
import { connectEnabled } from "./google";
import { serverQR } from "./server-qr";
import { portal, SHELL_CSS, SHELL_JS } from "./shell";

// Guarded by requireSettingsLogin (src/admin/guard.ts), mounted once on /admin/* in src/index.ts.
export const adminRoutes = new Hono<{ Bindings: Bindings }>();

const SECURITY = {
	"cache-control": "no-store",
	"x-frame-options": "DENY",
	"content-security-policy":
		"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
	"referrer-policy": "no-referrer",
};

const page = (env: Env) => `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>My account · Courier</title>
<link rel="icon" href="/webmail/icon.svg">
<link rel="stylesheet" href="/admin/shell.css">
<link rel="stylesheet" href="/admin/app.css">
<body>${portal(env, "home", '<div id="app"></div>')}
<script src="/admin/app.js"></script>`;

/** Secrets the admin page reports as set or not. Their values are never sent. */
const SECRETS: [keyof Env & string, string][] = [
	["JMAP_TOKEN", "Owner sign-in"],
	["GOOGLE_OAUTH_CLIENT", "Connecting Google accounts"],
	["GOOGLE_TOKEN_KEY", "Sealing Google tokens"],
	["MAIL_SMTP_KEY", "Sealing SMTP server passwords"],
	["GOOGLE_CALENDAR_OAUTH", "Google account from before accounts"],
	["FEED_URL_KEY", "Outside calendars"],
	["APNS_KEY", "Alerts on iPhone and Mac"],
	["TRACKING_HMAC_KEY", "Read status"],
	["BACKUP_HMAC_KEY", "Signed backups"],
	["ALERT_WEBHOOK_URL", "Operator alerts"],
	["FEEDBACK_GITHUB_TOKEN", "In-app feedback"],
];

/**
 * The JMAP methods the admin page may call (POST /admin/api/jmap). They only run as the
 * signed-in mailbox owner, even for a server admin.
 */
const ADMIN_METHODS =
	/^(CalendarSyncRule\/(get|set|preview)|CalendarAccount\/(get|set)|CalendarFeed\/(get|query|set)|GoogleCalendarSync\/(get|set)|Setting\/(get|query|set)|SpamRule\/(get|query|set)|Identity\/(get|set)|VacationResponse\/(get|set)|ReplyOwed\/(get|query|set)|Triage\/(previewSplits|retriage|classifications))$/;

adminRoutes.get("/admin/", (c) =>
	c.body(page(c.env), 200, {
		...SECURITY,
		"content-type": "text/html; charset=utf-8",
	}),
);
adminRoutes.get("/admin", (c) => c.redirect("/admin/", 308));
adminRoutes.get("/admin/shell.js", (c) =>
	c.body(SHELL_JS, 200, {
		...SECURITY,
		"content-type": "text/javascript; charset=utf-8",
	}),
);
adminRoutes.get("/admin/shell.css", (c) =>
	c.body(SHELL_CSS, 200, {
		...SECURITY,
		"content-type": "text/css; charset=utf-8",
	}),
);
adminRoutes.get("/admin/app.js", (c) =>
	c.body(ADMIN_JS, 200, {
		...SECURITY,
		"content-type": "text/javascript; charset=utf-8",
	}),
);
adminRoutes.get("/admin/app.css", (c) =>
	c.body(ADMIN_CSS, 200, {
		...SECURITY,
		"content-type": "text/css; charset=utf-8",
	}),
);

adminRoutes.get("/admin/server-qr.svg", (c) => {
	const origin = new URL(c.env.PUBLIC_ORIGIN).origin;
	const svg = serverQR(origin);
	if (!svg || new URL(c.req.url).origin !== origin) return c.notFound();
	return c.body(svg, 200, { ...SECURITY, "content-type": "image/svg+xml" });
});

adminRoutes.get("/admin/api/calendar", async (c) =>
	c.json(
		{
			...(await accountStub(c.env).calendarAdmin()),
			connectEnabled: connectEnabled(c.env),
			legacyAccount: !!c.env.GOOGLE_CALENDAR_OAUTH,
		},
		200,
		SECURITY,
	),
);

adminRoutes.get("/admin/api/calendar-conflicts/:id", async (c) => {
	const data = await accountStub(c.env).calendarConflictData(c.req.param("id"));
	if (!data) return c.text("Not found", 404, SECURITY);
	return new Response(data, {
		headers: {
			...SECURITY,
			"content-type": "text/calendar; charset=utf-8",
			"content-disposition": 'attachment; filename="local-edit.ics"',
		},
	});
});
adminRoutes.delete("/admin/api/calendar-conflicts/:id", async (c) => {
	await accountStub(c.env).dismissCalendarConflict(c.req.param("id"));
	return c.body(null, 204, SECURITY);
});
adminRoutes.get("/admin/api/forwards/unknown", async (c) =>
	c.json(await accountStub(c.env).unknownForwards(), 200, SECURITY),
);
adminRoutes.post("/admin/api/forwards/dismiss", async (c) => {
	const b = await c.req.json().catch(() => null);
	if (b?.all === true) {
		return c.json(await accountStub(c.env).dismissAllForwards(), 200, SECURITY);
	}
	const at = typeof b?.at === "number" ? b.at : b?.attemptedAt;
	if (
		typeof b?.emailId !== "string" ||
		typeof b.ruleId !== "string" ||
		typeof b.destination !== "string" ||
		!Number.isSafeInteger(at)
	)
		return c.text("bad JSON", 400, SECURITY);
	await accountStub(c.env).dismissForward(b.emailId, b.ruleId, b.destination, at);
	return c.body(null, 204, SECURITY);
});
adminRoutes.post("/admin/api/jobs/retry-dead", async (c) => {
	const body = (await c.req.json().catch(() => ({}))) as {
		accountId?: unknown;
	} | null;
	const targetId = typeof body?.accountId === "string" ? body.accountId.trim() : "";
	if (targetId && targetId !== c.env.ACCOUNT_ID) {
		if (!household(c.env) || !c.env.HOUSEHOLD?.operator) return c.text("Forbidden", 403, SECURITY);
		const overview = await directory(c.env).overview(c.env.HOUSEHOLD);
		if (!overview.operator || !overview.accounts?.some((a) => a.id === targetId && !a.suspended))
			return c.text("Not found", 404, SECURITY);
		const scoped = await mailbox(c.env.BASE_ENV ?? c.env, targetId);
		return c.json(await accountStub(scoped).retryDeadJobs(), 200, SECURITY);
	}
	return c.json(await accountStub(c.env).retryDeadJobs(), 200, SECURITY);
});
adminRoutes.post("/admin/api/google/exceptions/dismiss", async (c) => {
	const body = (await c.req.json().catch(() => null)) as {
		source?: unknown;
		remoteId?: unknown;
		all?: unknown;
	} | null;
	if (!body) return c.text("bad JSON", 400, SECURITY);
	if (body.all === true) {
		return c.json(
			await accountStub(c.env).googleMember({
				kind: "dismiss-exception",
				all: true,
			}),
			200,
			SECURITY,
		);
	}
	if (typeof body.source !== "string" || typeof body.remoteId !== "string")
		return c.text("source and remoteId are required", 400, SECURITY);
	return c.json(
		await accountStub(c.env).googleMember({
			kind: "dismiss-exception",
			source: body.source,
			remoteId: body.remoteId,
		}),
		200,
		SECURITY,
	);
});
adminRoutes.get("/admin/api/health", async (c) => {
	if (household(c.env)) {
		if (c.env.HOUSEHOLD?.operator) {
			const breakdown = await mailboxHealthBreakdown(c.env);
			if (breakdown) return c.json(breakdown, 200, SECURITY);
		}
		const detail = await accountStub(c.env).mailboxHealthDetail();
		return c.json(
			{
				checkedAt: new Date().toISOString(),
				mailboxes: [
					{
						accountId: c.env.ACCOUNT_ID,
						email: c.env.HOUSEHOLD?.boxes[0]?.address ?? c.env.ACCOUNT_ID,
						...detail,
					},
				],
			},
			200,
			SECURITY,
		);
	}
	const detail = await accountStub(c.env).mailboxHealthDetail();
	const primaryEmail = c.env.ALLOWED_SENDERS.split(",")[0]?.trim() || c.env.ACCOUNT_ID;
	return c.json(
		{
			checkedAt: new Date().toISOString(),
			mailboxes: [{ accountId: c.env.ACCOUNT_ID, email: primaryEmail, ...detail }],
		},
		200,
		SECURITY,
	);
});
adminRoutes.get("/admin/api/recovery/epochs", async (c) => {
	if (household(c.env) && !c.env.HOUSEHOLD?.operator) return c.text("Forbidden", 403, SECURITY);
	return c.json(await accountStub(c.env).backupEpochs(), 200, SECURITY);
});

adminRoutes.get("/admin/api/sorting", async (c) =>
	c.json(await accountStub(c.env).sortingAdmin(), 200, SECURITY),
);

adminRoutes.get("/admin/api/mail", async (c) => {
	const mail = await accountStub(c.env).mailAdmin();
	if (!household(c.env)) return c.json(mail, 200, SECURITY);
	const assigned = c.env.ALLOWED_SENDERS.split(",").filter(Boolean);
	return c.json(
		{
			...mail,
			assigned,
			sendAs: mail.sendAs.filter((address) => assigned.includes(address)),
		},
		200,
		SECURITY,
	);
});

adminRoutes.post("/admin/api/smtp-servers", async (c) => {
	const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body !== "object" || Array.isArray(body))
		return c.text("bad JSON", 400, SECURITY);
	try {
		return c.json(await accountStub(c.env).createSmtpServer(body), 201, SECURITY);
	} catch (e) {
		const msg = (e as Error).message || String(e);
		const status = msg.includes("MAIL_SMTP_KEY is not set") ? 503 : 400;
		return c.text(msg, status, SECURITY);
	}
});

adminRoutes.post("/admin/api/smtp-servers/test", async (c) => {
	const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body !== "object" || Array.isArray(body))
		return c.text("bad JSON", 400, SECURITY);
	return c.json(await accountStub(c.env).testSmtpServer(body), 200, SECURITY);
});

adminRoutes.put("/admin/api/smtp-servers/:id", async (c) => {
	const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body !== "object" || Array.isArray(body))
		return c.text("bad JSON", 400, SECURITY);
	try {
		const updated = await accountStub(c.env).updateSmtpServer(c.req.param("id"), body);
		if (!updated) return c.text("not found", 404, SECURITY);
		return c.json(updated, 200, SECURITY);
	} catch (e) {
		const msg = (e as Error).message || String(e);
		const status = msg.includes("MAIL_SMTP_KEY is not set") ? 503 : 400;
		return c.text(msg, status, SECURITY);
	}
});

adminRoutes.post("/admin/api/smtp-servers/:id/test", async (c) => {
	const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
	return c.json(
		await accountStub(c.env).testSmtpServer(
			body && typeof body === "object" && !Array.isArray(body) ? body : {},
			c.req.param("id"),
		),
		200,
		SECURITY,
	);
});

adminRoutes.delete("/admin/api/smtp-servers/:id", async (c) => {
	const res = await accountStub(c.env).deleteSmtpServer(c.req.param("id"));
	if (res === "notFound") return c.text("not found", 404, SECURITY);
	if (res === "inUse")
		return c.text("Remove or reassign addresses using this server first", 409, SECURITY);
	return c.body(null, 204, SECURITY);
});

adminRoutes.post("/admin/api/calendars", async (c) => {
	const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
	const name = typeof body?.name === "string" ? body.name.trim().slice(0, 255) : "";
	if (!name) return c.text("name is required", 400, SECURITY);
	const color =
		typeof body?.color === "string" && /^#[0-9a-fA-F]{6}$/.test(body.color) ? body.color : null;
	const id = await accountStub(c.env).createCalendar(name, color);
	if (!id) return c.text("calendar limit reached", 409, SECURITY);
	return c.json({ id }, 201, SECURITY);
});

adminRoutes.put("/admin/api/calendars/:id", async (c) => {
	const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body !== "object" || Array.isArray(body))
		return c.text("bad JSON", 400, SECURITY);
	const patch: { name?: string; color?: string | null } = {};
	if (body.name !== undefined) {
		const name = typeof body.name === "string" ? body.name.trim().slice(0, 255) : "";
		if (!name) return c.text("name cannot be empty", 400, SECURITY);
		patch.name = name;
	}
	if (body.color !== undefined) {
		if (body.color === null || body.color === "") patch.color = null;
		else if (typeof body.color === "string" && /^#[0-9a-fA-F]{6}$/.test(body.color))
			patch.color = body.color;
		else return c.text("color must be #rrggbb", 400, SECURITY);
	}
	if (patch.name === undefined && patch.color === undefined)
		return c.text("nothing to update", 400, SECURITY);
	const updated = await accountStub(c.env).updateCalendar(c.req.param("id"), patch);
	if (!updated) return c.text("not found", 404, SECURITY);
	return c.json(updated, 200, SECURITY);
});

adminRoutes.delete("/admin/api/calendars/:id", async (c) => {
	const res = await accountStub(c.env).deleteCalendar(c.req.param("id"));
	if (res === "notFound") return c.text("not found", 404, SECURITY);
	if (res === "managed")
		return c.text("Unlink or remove this synced/feed calendar first", 409, SECURITY);
	if (res === "last") return c.text("Keep at least one Courier calendar", 409, SECURITY);
	return c.body(null, 204, SECURITY);
});

adminRoutes.get("/admin/api/google/accounts/:id/calendars", async (c) => {
	try {
		return c.json(await accountStub(c.env).googleCalendarList(c.req.param("id")), 200, SECURITY);
	} catch (e) {
		return c.text(`Google didn't answer: ${(e as Error).message}`, 502, SECURITY);
	}
});

// The split editor auto-saves. Exempt only its explicit, state-checked writes, never a
// result reference or another setting hidden in the same batch.
async function splitEdit(env: Env, calls: [string, Record<string, unknown>, string][]) {
	const call = calls[0];
	if (calls.length !== 1 || call?.[0] !== "Setting/set") return false;
	const args = call[1];
	if (
		Object.keys(args).some(
			(k) => !["accountId", "ifInState", "create", "update", "destroy"].includes(k),
		)
	)
		return false;
	const current = await accountStub(env).mailSettings();
	if (current.state !== args.ifInState) return false;
	const id = current.items.find((item) => item.key === "server.splits")?.id;
	if (args.create && !args.update && !args.destroy && typeof args.create === "object")
		return Object.values(args.create).every((item) => item?.key === "server.splits");
	if (!id || args.create) return false;
	if (args.update && !args.destroy && typeof args.update === "object")
		return Object.keys(args.update).every((key) => key === id);
	return !args.update && Array.isArray(args.destroy) && args.destroy.every((key) => key === id);
}

adminRoutes.post("/admin/api/jmap", async (c) => {
	const body = (await c.req.json().catch(() => null)) as {
		methodCalls?: unknown;
		approval?: AssertionInput;
	} | null;
	const calls = body?.methodCalls;
	if (!Array.isArray(calls) || calls.length === 0 || calls.length > 8)
		return c.text("methodCalls is required", 400, SECURITY);
	const methodCalls: [string, Record<string, unknown>, string][] = [];
	for (const call of calls) {
		if (!Array.isArray(call) || typeof call[0] !== "string" || !ADMIN_METHODS.test(call[0]))
			return c.text("method not allowed here", 403, SECURITY);
		const args = call[1] && typeof call[1] === "object" ? (call[1] as Record<string, unknown>) : {};
		methodCalls.push([call[0], { ...args, accountId: c.env.ACCOUNT_ID }, String(call[2] ?? "0")]);
	}
	const stub = accountStub(c.env);
	if (
		household(c.env) &&
		methodCalls.some(([method]) => method === "Setting/set") &&
		!(await splitEdit(c.env, methodCalls))
	) {
		const consent = JSON.stringify(methodCalls);
		if (!body?.approval) {
			const options = await stub.passkeyChallenge("mail-settings", consent);
			if (!options.ids.length) return c.text("Add a passkey under Security first.", 409, SECURITY);
			return c.json(
				{
					approval: { ...options, rpId: new URL(c.env.PUBLIC_ORIGIN).hostname },
				},
				202,
				SECURITY,
			);
		}
		const checked = await stub.passkeyVerify(body.approval, consent, "mail-settings");
		if ("error" in checked) return c.text("Confirm this settings change again.", 403, SECURITY);
	}
	const res = await stub.jmap(
		{
			using: [
				CAP_CORE,
				CAP_CALENDAR,
				CAP_SETTINGS,
				CAP_TRIAGE,
				CAP_SPAM,
				CAP_SUBMISSION,
				CAP_VACATION,
			],
			methodCalls,
		},
		{ kind: "owner" },
	);
	return c.body(res.body, res.status as 200, {
		...SECURITY,
		"content-type": "application/json",
	});
});

function setupState(env: Env) {
	if (!household(env)) {
		const primary = env.ALLOWED_SENDERS.split(",")[0]?.trim() || env.ACCOUNT_ID;
		return {
			address: primary,
			appLinks: { testFlight: null, source: null },
			emailBound: !!env.EMAIL,
			pushRoutes: pushRoutes(env),
			devices: canProvisionAccess(env),
			secrets: SECRETS.map(([name, use]) => ({ name, use, set: !!env[name] })),
		};
	}
	return {
		operator: !!env.HOUSEHOLD?.operator,
		address: env.HOUSEHOLD?.boxes[0]?.address,
		appLinks: env.HOUSEHOLD?.appLinks ?? { testFlight: null, source: null },
		shared: (env.HOUSEHOLD?.boxes.length ?? 0) > 1,
		emailBound: !!env.EMAIL,
		pushRoutes: pushRoutes(env),
		devices: canProvisionAccess(env),
	};
}

adminRoutes.get("/admin/api/state", async (c) =>
	c.json(
		{
			household: household(c.env),
			who: c.get("adminWho" as never) as string,
			grants: await listGrants(c.env),
			passkeys: await accountStub(c.env).passkeys(),
			host: new URL(c.env.PUBLIC_ORIGIN).hostname,
			...setupState(c.env),
			googleSyncEnabled: household(c.env) ? connectEnabled(c.env) : !!c.env.GOOGLE_CALENDAR_OAUTH,
			googleSyncs: await accountStub(c.env).googleCalendarSyncs(),
		},
		200,
		SECURITY,
	),
);

adminRoutes.get("/admin/api/google-calendar", async (c) =>
	c.json(
		{
			enabled: household(c.env) ? connectEnabled(c.env) : !!c.env.GOOGLE_CALENDAR_OAUTH,
			syncs: await accountStub(c.env).googleCalendarSyncs(),
		},
		200,
		SECURITY,
	),
);

adminRoutes.post("/admin/api/google-calendar", async (c) => {
	let body: Record<string, unknown>;
	try {
		body = (await c.req.json()) as Record<string, unknown>;
	} catch {
		return c.text("bad JSON", 400, SECURITY);
	}
	try {
		const res = await accountStub(c.env).upsertGoogleCalendarSync({
			googleCalendarId: String(body.googleCalendarId ?? ""),
			mode: body.mode === "two-way" || body.mode === "read-only" ? body.mode : "import-only",
			...(typeof body.accountId === "string" ? { accountId: body.accountId } : {}),
			...(typeof body.calendarSlug === "string" ? { calendarSlug: body.calendarSlug } : {}),
			...(typeof body.name === "string" ? { name: body.name } : {}),
			...(typeof body.color === "string" ? { color: body.color } : {}),
			...(typeof body.intervalMinutes === "number"
				? { intervalMinutes: body.intervalMinutes }
				: {}),
		});
		return c.json(res, 201, SECURITY);
	} catch (e) {
		return c.text(`Google Calendar sync failed: ${(e as Error).message}`, 400, SECURITY);
	}
});

adminRoutes.post("/admin/api/google-calendar/:id/resync", async (c) => {
	const body = (await c.req.json().catch(() => ({}))) as { full?: unknown };
	const res = await accountStub(c.env).resyncGoogleCalendar(c.req.param("id"), body.full === true);
	if (!res) return c.text("not found", 404, SECURITY);
	return c.json(res, 202, SECURITY);
});

adminRoutes.delete("/admin/api/google-calendar/:id", async (c) =>
	c.body(null, (await accountStub(c.env).deleteGoogleCalendarSync(c.req.param("id"))) ? 204 : 404),
);

adminRoutes.delete("/admin/api/grants/:grantId", async (c) =>
	c.body(null, (await revokeGrant(c.env, c.req.param("grantId"))) ? 204 : 404),
);

/** Agents on /mcp (docs/run.md): the endpoint, agent keys, and Access sign-ins. */
adminRoutes.get("/admin/api/agents", async (c) => {
	const access = !!String(c.env.ACCESS_MCP_AUD ?? "").trim();
	return c.json(
		{
			url: `${new URL(c.env.PUBLIC_ORIGIN).origin}/mcp`,
			signIn: access ? "access" : household(c.env) ? "off" : "passkey",
			keysEnabled: access && canProvisionAgentKeys(c.env),
			signOutEnabled: !household(c.env) && access && canRevokeMcpSessions(c.env),
			...(await accountStub(c.env).agents()),
		},
		200,
		SECURITY,
	);
});

const agentName = (v: unknown) => (typeof v === "string" ? v.trim().slice(0, 64) : "");
const agentConsent = (name: string) => `agent-key:${name}`;

/** Options for navigator.credentials.get(), bound to the key's name. */
adminRoutes.post("/admin/api/agents/options", async (c) => {
	const body = (await c.req.json().catch(() => null)) as {
		name?: unknown;
	} | null;
	const name = agentName(body?.name);
	if (!name) return c.text("name is required", 400, SECURITY);
	const { challenge, ids } = await accountStub(c.env).passkeyChallenge(
		"agent-key",
		agentConsent(name),
	);
	if (!ids.length) return c.text("Add a passkey first", 409, SECURITY);
	return c.json({ challenge, ids, rpId: new URL(c.env.PUBLIC_ORIGIN).hostname }, 200, SECURITY);
});

/**
 * Creates an agent key after a passkey check: a Cloudflare Access Service Token in the MCP app's
 * agent policy. The secret is in this answer only.
 */
adminRoutes.post("/admin/api/agents", async (c) => {
	if (!String(c.env.ACCESS_MCP_AUD ?? "").trim() || !canProvisionAgentKeys(c.env))
		return c.text(
			"CF_ACCESS_AGENT_POLICY_ID or CF_ACCESS_PROVISION_TOKEN is not set",
			501,
			SECURITY,
		);
	const body = (await c.req.json().catch(() => null)) as {
		name?: unknown;
		assertion?: AssertionInput;
	} | null;
	const name = agentName(body?.name);
	if (!name || !body?.assertion) return c.text("name and assertion are required", 400, SECURITY);
	const stub = accountStub(c.env);
	const checked = await stub.passkeyVerify(body.assertion, agentConsent(name), "agent-key");
	if ("error" in checked) return c.text(`Passkey check failed: ${checked.error}`, 403, SECURITY);
	let minted: Awaited<ReturnType<typeof mintAgentToken>>;
	try {
		minted = await mintAgentToken(c.env, name);
	} catch (e) {
		return c.text((e as Error).message, 502, SECURITY);
	}
	let id: string | undefined;
	try {
		id = await stub.agentKeyCreate(name, minted.tokenId, minted.clientId);
		if (household(c.env))
			await directory(c.env).associate(
				minted.clientId,
				c.env.ACCOUNT_ID,
				"key:" + id,
				c.env.HOUSEHOLD?.revokedBefore,
			);
	} catch {
		// A stale approval must never reveal a newly minted credential.
		if (id) await stub.agentKeyRevoke(id).catch(() => {});
		await revokeAgentToken(c.env, minted.tokenId).catch(() =>
			console.warn("Unconfirmed agent token cleanup", c.env.ACCOUNT_ID),
		);
		return c.text("Could not connect this agent. Refresh and check the account.", 502, SECURITY);
	}
	return c.json(
		{ id, name, clientId: minted.clientId, clientSecret: minted.clientSecret },
		201,
		SECURITY,
	);
});

/** Revokes an agent key: the Worker refuses it at once, then Cloudflare deletes the token. */
adminRoutes.delete("/admin/api/agents/:id", async (c) => {
	const tokenId = await accountStub(c.env).agentKeyRevoke(c.req.param("id"));
	if (!tokenId) return c.body(null, 404, SECURITY);
	if (household(c.env))
		await directory(c.env).forgetAgent(c.env.ACCOUNT_ID, "key:" + c.req.param("id"));
	try {
		await revokeAgentToken(c.env, tokenId);
		await accountStub(c.env).confirmTokenDeletion(tokenId);
	} catch {
		return c.text(
			"Key revoked. Cloudflare cleanup is pending. Check the Access provisioning token.",
			502,
			SECURITY,
		);
	}
	return c.body(null, 204, SECURITY);
});

/** Signs out every agent that connected through Access sign-in (Managed OAuth). */
adminRoutes.post("/admin/api/agents/sign-out", async (c) => {
	// Household-wide sign-out goes through the server approval flow.
	if (household(c.env)) return c.notFound();
	try {
		await revokeMcpSessions(c.env);
	} catch (e) {
		return c.text((e as Error).message, 502, SECURITY);
	}
	return c.body(null, 204, SECURITY);
});

/** Options for navigator.credentials.create(). */
adminRoutes.post("/admin/api/passkeys/options", async (c) => {
	const stub = accountStub(c.env);
	const { challenge, ids } = await stub.passkeyChallenge("register");
	const origin = new URL(c.env.PUBLIC_ORIGIN);
	return c.json(
		{
			challenge,
			rp: { id: origin.hostname, name: origin.hostname },
			user: {
				id: c.env.ACCOUNT_ID,
				name: c.env.HOUSEHOLD?.boxes[0]?.address ?? c.env.ACCOUNT_ID,
			},
			exclude: ids,
			...(ids.length
				? {
						approval: {
							...(await stub.passkeyChallenge("passkey-change", "add")),
							rpId: origin.hostname,
						},
					}
				: {}),
		},
		200,
		SECURITY,
	);
});

adminRoutes.post("/admin/api/passkeys", async (c) => {
	let input: RegistrationInput & { approval?: AssertionInput };
	try {
		input = await c.req.json();
	} catch {
		return c.text("bad JSON", 400);
	}
	try {
		return c.json(await accountStub(c.env).passkeyRegister(input, input.approval), 201, SECURITY);
	} catch (e) {
		return c.text(`Passkey not added: ${(e as Error).message}`, 400);
	}
});

adminRoutes.post("/admin/api/passkeys/:id/delete-options", async (c) => {
	const options = await accountStub(c.env).passkeyChallenge(
		"passkey-change",
		"delete:" + c.req.param("id"),
	);
	return c.json({ ...options, rpId: new URL(c.env.PUBLIC_ORIGIN).hostname }, 200, SECURITY);
});

adminRoutes.delete("/admin/api/passkeys/:id", async (c) => {
	const input = await c.req.json().catch(() => null);
	if (!input?.approval) return c.text("Confirm with a passkey first", 403, SECURITY);
	try {
		return c.body(
			null,
			(await accountStub(c.env).passkeyDelete(c.req.param("id"), input.approval)) ? 204 : 404,
		);
	} catch (e) {
		const msg = e instanceof Error ? e.message : "";
		if (msg.includes("Add another passkey"))
			return c.text("Add another passkey before removing this one", 409, SECURITY);
		return c.text("Passkey removal failed. Confirm again.", 403, SECURITY);
	}
});

/** Enqueues a re-triage pass over Inbox mail (`{"force": false}` limits to older rules). */
adminRoutes.post("/admin/triage/retriage", async (c) => {
	const body = (await c.req.json().catch(() => null)) as {
		force?: unknown;
	} | null;
	const force = body?.force !== false;
	return c.json(await accountStub(c.env).startRetriage(force), 202, SECURITY);
});

/** Records a delivery lifecycle event (delivered, deferred, bounced, failed, complained, suppressed). */
adminRoutes.post("/admin/delivery-event", async (c) => {
	const body = (await c.req.json().catch(() => null)) as {
		submissionId?: unknown;
		recipient?: unknown;
		event?: unknown;
		detail?: unknown;
		at?: unknown;
	} | null;
	if (!body || typeof body.recipient !== "string" || !isDeliveryEventKind(body.event)) {
		return c.text("invalid delivery event", 400, SECURITY);
	}
	const res = await accountStub(c.env).recordDeliveryEvent({
		recipient: body.recipient,
		event: body.event,
		...(typeof body.submissionId === "string" ? { submissionId: body.submissionId } : {}),
		...(typeof body.detail === "string" ? { detail: body.detail } : {}),
		...(typeof body.at === "number" ? { at: body.at } : {}),
	});
	return c.json(res, 200, SECURITY);
});
