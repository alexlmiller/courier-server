// SPDX-License-Identifier: AGPL-3.0-only

import { Hono } from "hono";
import { requireRootAccess } from "./access";
import { accountStub } from "./account/stub";
import { requireSettingsLogin } from "./admin/guard";
import { adminRoutes } from "./admin/routes";
import { ALERT_LIST, alertText, sendAlert } from "./alert";
import { backupRoutes } from "./backup/routes";
import { davRoutes } from "./dav/routes";
import { feedbackRoutes } from "./feedback";
import { googleRoutes } from "./google/routes";
import { activityRoutes } from "./household/activity";
import { healthRoutes, monitoringResponse } from "./household/health";
import { householdRoutes } from "./household/management";
import { directory, household } from "./household/model";
import { selectAccount } from "./household/request";
import { mailbox } from "./household/runtime";
import { handleEmail } from "./ingest/email";
import { handleIngestBatch } from "./ingest/queue";
import type { IngestMessage } from "./ingest/types";
import { jmapRoutes } from "./jmap/routes";
import {
	authorizeRoutes,
	cleanupSuspension,
	handleAccessMcp,
	oauthProvider,
	reconcileGrants,
} from "./mcp/oauth";
import { trackingFetch, trackingHost } from "./tracking";
import { webmailRoutes } from "./webmail";

export { AccountDO } from "./account/AccountDO";
export { DirectoryDO } from "./household/directory";
export { Ingest } from "./ingest/entrypoint";

const app = new Hono<{ Bindings: Env }>();

app.get("/healthz", (c) => c.json({ ok: true }));
// Shared sign-in and request checks. Server operations also require the directory role.
app.use("/admin/*", requireSettingsLogin);
app.route("/", webmailRoutes);
app.route("/", jmapRoutes);
app.route("/", davRoutes);
app.route("/", householdRoutes);
app.route("/", healthRoutes);
app.route("/", activityRoutes);
app.route("/", googleRoutes);
app.route("/", adminRoutes);
app.route("/", backupRoutes);
app.route("/", feedbackRoutes);
app.route("/", authorizeRoutes);
app.notFound((c) => c.text("Not found", 404));

const appHandler: ExportedHandler<Env> = { fetch: (req, env, ctx) => app.fetch(req, env, ctx) };

export default {
	// OAuth endpoints and the protected /mcp route are served by the provider; the rest by `app`.
	fetch: async (req, env, ctx) => {
		const url = new URL(req.url);
		// The tracking host serves only the image (src/tracking.ts), never the mail or JMAP API.
		if (url.hostname === trackingHost(env)) {
			return trackingFetch(req, env, ctx, async (token, ua, asn, accountId) => {
				const target = household(env) ? await mailbox(env, accountId ?? env.ACCOUNT_ID) : env;
				return accountStub(target).recordOpen(token, ua, asn);
			});
		}
		if (url.origin === env.PUBLIC_ORIGIN && url.pathname === "/monitoring/health") {
			return monitoringResponse(req, env);
		}
		if (
			url.pathname.startsWith("/mcp/") ||
			(url.pathname === "/mcp" && household(env) && !env.ACCESS_MCP_AUD?.trim())
		)
			return new Response("Not found", { status: 404 });
		if (household(env)) {
			let result: Env | Response;
			try {
				result = await selectAccount(req, env);
			} catch {
				return new Response("Account unavailable", { status: 503 });
			}
			if (result instanceof Response) return result;
			env = result;
			if (url.origin === env.CLIENT_ORIGIN) return app.fetch(req, env, ctx);
		}

		// When Cloudflare Access Managed OAuth protects `/mcp`, authenticate via Access JWT directly.
		if (url.pathname === "/mcp" && String(env.ACCESS_MCP_AUD ?? "").trim()) {
			return handleAccessMcp(req, env);
		}
		const denied = await requireRootAccess(req, env);
		if (denied) return denied;
		return oauthProvider(env, appHandler).fetch(req, env, ctx);
	},
	email: handleEmail,
	queue: handleIngestBatch,
	// Watchdog: re-arm alarms, re-enqueue stuck receipts, report overdue jobs.
	async scheduled(_controller, env) {
		if (!household(env)) return tick(env);
		const d = directory(env);
		for (const name of await d.active()) {
			try {
				await tick(await mailbox(env, name));
			} catch {
				console.error("Mailbox watchdog failed", name);
			}
		}
		for (const id of await d.suspendedMembers()) {
			try {
				await cleanupSuspension(env, id);
			} catch {
				console.warn("Suspension cleanup pending", id);
			}
		}
		await d.backup();
	},
} satisfies ExportedHandler<Env, IngestMessage>;

async function tick(env: Env) {
	const account = accountStub(env);
	const report = await account.tick();
	const { overdueMs, requeued, backupError } = report;
	if (overdueMs > 10 * 60_000 || requeued > 0 || backupError) {
		console.warn(
			"watchdog",
			household(env)
				? { mailbox: env.ACCOUNT_ID, overdueMs, requeued, backupFailed: !!backupError }
				: { overdueMs, requeued, backupError },
		);
	}
	let text = alertText(report);
	if (text && household(env)) {
		const issues = [
			report.receipts.length && "failed receipts",
			report.sentCopies?.length && "missing Sent copies",
			report.forwards.length && "unresolved forwards",
			backupError && "backup failure",
			alertText({ overdueMs, requeued: 0, backupError: null, forwards: [] }) && "overdue jobs",
		].filter(Boolean);
		text = `Mailbox ${env.ACCOUNT_ID}: ${issues.join(", ")}. Review Server health at /admin/health/.`;
	}
	// Forward and receipt problems are alerted once each, and only those the text names are
	// marked; the rest repeat every run until fixed.
	if (text && (await sendAlert(env, text))) {
		const forwards = report.forwards.slice(0, ALERT_LIST).map((f) => f.receiptId);
		const receipts = report.receipts.slice(0, ALERT_LIST).map((p) => p.receiptId);
		if (forwards.length) await account.markForwardsAlerted(forwards);
		if (receipts.length) await account.markReceiptsAlerted(receipts);
		const copies = (report.sentCopies ?? []).slice(0, ALERT_LIST);
		if (copies.length)
			await account.markSentCopiesAlerted(
				copies.map((p) => ({ submissionId: p.submissionId, jobId: p.jobId })),
			);
	}
	// Grants the provider revoked on its own.
	try {
		const closed = await reconcileGrants(env);
		if (closed.sockets || closed.devices) console.log("grants reconciled", closed);
	} catch (e) {
		console.warn("grant reconcile failed", (e as Error).message);
	}
}
