// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { html } from "hono/html";
import { AccessUnavailable, accessIdentity } from "../access";
import type { Store } from "../account/store";
import { accountStub, namedStub, objectName } from "../account/stub";
import { portal } from "../admin/shell";
import { directory, household } from "./model";
import { mailbox } from "./runtime";

// Fixed, numeric columns only. No mail, raw exception strings or object identifiers leave the DO.
const labels = {
	waitingReceipts: "Receipts awaiting processing",
	delayedReceipts: "Receipts waiting over 10 minutes",
	failedReceipts: "Failed receipts",
	unknownSends: "Unresolved sends",
	deadJobs: "Jobs out of retries",
	gmailErrors: "Gmail imports reporting errors",
	calendarErrors: "Calendar syncs reporting errors",
	journalRows: "Journal rows awaiting upload",
	replicaErrors: "Mailboxes reporting replica errors",
	staleReplicas: "Replica checks over 48 hours behind",
	uncheckedReplicas: "Mailboxes without a successful replica check",
	databaseBytes: "Database size",
};
type Counts = Record<keyof typeof labels, number>;
const fields = Object.keys(labels) as (keyof Counts)[];

export function readMailboxHealth(store: Store, databaseBytes: number): Counts {
	const now = Date.now();
	const row = store.one<Omit<Counts, "databaseBytes">>(
		`SELECT
 (SELECT COUNT(*) FROM receipt WHERE status IN ('received','processing')) AS waitingReceipts,
 (SELECT COUNT(*) FROM receipt WHERE status IN ('received','processing') AND received_at<?) AS delayedReceipts,
 (SELECT COUNT(*) FROM receipt WHERE status='failed') AS failedReceipts,
 (SELECT COUNT(*) FROM outbox WHERE state='unknown' AND hidden=0) AS unknownSends,
 (SELECT COUNT(*) FROM job WHERE state='dead') AS deadJobs,
 (SELECT COUNT(*) FROM gmail_source WHERE failures>0 AND status!='unlinked') AS gmailErrors,
 (SELECT COUNT(*) FROM google_cal_sync WHERE last_error IS NOT NULL) AS calendarErrors,
 (SELECT COUNT(*) FROM journal) AS journalRows,
 EXISTS(SELECT 1 FROM backup_state WHERE key='replica_error' AND value!='') AS replicaErrors,
 EXISTS(SELECT 1 FROM backup_state WHERE key='replica_ok_at' AND CAST(value AS INTEGER) BETWEEN 1 AND ?) AS staleReplicas,
 NOT EXISTS(SELECT 1 FROM backup_state WHERE key='replica_ok_at' AND CAST(value AS INTEGER)>0) AS uncheckedReplicas`,
		now - 10 * 60_000,
		now - 48 * 60 * 60_000,
	);
	if (!row) throw new Error("Missing health counters");
	return { ...row, databaseBytes };
}

type Repair = {
	account: string;
	kind: "receipts" | "copies";
	count: number;
	expires: number;
	token: string;
};

async function operatorOverview(env: Env) {
	const h = env.HOUSEHOLD;
	if (!household(env) || !h?.operator || h.agent || h.app || h.device) return null;
	const overview = await directory(env).overview(h);
	if (!overview.operator || !overview.accounts) return null;
	return {
		principal: overview.principal,
		version: overview.version,
		accounts: overview.accounts,
	};
}

export interface MailboxHealthRow {
	accountId: string;
	email: string;
	deadJobs: number;
	unknownSends: number;
	unknownForwards: number;
	gmailErrors: number;
	calendarErrors: number;
	failedReceipts: number;
	lastBackupAt: string | null;
	latestEpoch: string | null;
	databaseBytes: number;
	unavailable?: true;
}

export async function mailboxHealthBreakdown(env: Env) {
	const overview = await operatorOverview(env);
	if (!overview) return null;
	const active = overview.accounts.filter((a) => !a.suspended);
	const mailboxes: MailboxHealthRow[] = [];
	for (const account of active) {
		try {
			const scoped = await mailbox(env.BASE_ENV ?? env, account.id);
			const detail = await accountStub(scoped).mailboxHealthDetail();
			mailboxes.push({
				accountId: account.id,
				email: account.address,
				deadJobs: detail.deadJobs,
				unknownSends: detail.unknownSends,
				unknownForwards: detail.unknownForwards,
				gmailErrors: detail.gmailErrors,
				calendarErrors: detail.calendarErrors,
				failedReceipts: detail.failedReceipts,
				lastBackupAt: detail.lastBackupAt,
				latestEpoch: detail.latestEpoch,
				databaseBytes: detail.databaseBytes,
			});
		} catch {
			mailboxes.push({
				accountId: account.id,
				email: account.address,
				deadJobs: 0,
				unknownSends: 0,
				unknownForwards: 0,
				gmailErrors: 0,
				calendarErrors: 0,
				failedReceipts: 0,
				lastBackupAt: null,
				latestEpoch: null,
				databaseBytes: 0,
				unavailable: true,
			});
		}
	}
	return { checkedAt: new Date().toISOString(), mailboxes };
}

export async function healthReport(env: Env, repairs?: Repair[]) {
	const overview = await operatorOverview(env);
	if (!overview) return null;
	const active = overview.accounts.filter((a) => !a.suspended);
	const totals = Object.fromEntries(fields.map((field) => [field, 0])) as Counts;
	let unavailable = 0;
	for (const account of active) {
		try {
			const scoped = await mailbox(env.BASE_ENV ?? env, account.id);
			const stub = accountStub(scoped);
			const counts = await stub.mailboxHealth();
			if (!fields.every((k) => Number.isSafeInteger(counts[k]) && counts[k] >= 0))
				throw new Error("Invalid counters");
			if (repairs) {
				const plans: Repair[] = [];
				for (const kind of ["receipts", "copies"] as const) {
					if (!(kind === "receipts" ? counts.failedReceipts : counts.deadJobs)) continue;
					const plan = await stub.mailboxRepair(overview.principal, overview.version, kind);
					if (plan) plans.push({ account: account.id, kind, ...plan });
				}
				repairs.push(...plans);
			}
			for (const k of fields) totals[k] += counts[k];
		} catch {
			// An unavailable mailbox cannot make the remaining counts look complete.
			unavailable++;
		}
	}
	const actions: string[] = [];
	if (unavailable)
		actions.push("Some active mailboxes could not be checked. Refresh before relying on totals.");
	if (totals.delayedReceipts || totals.failedReceipts || totals.deadJobs)
		actions.push("Inspect receipt processing, queue consumers and jobs.");
	if (totals.unknownSends)
		actions.push(
			"Confirm delivery with the recipient or transport before attempting another send.",
		);
	if (totals.gmailErrors || totals.calendarErrors)
		actions.push("Review Google connections and synchronization.");
	if (totals.uncheckedReplicas || totals.staleReplicas || totals.replicaErrors)
		actions.push("Check replication and verify a fresh backup before maintenance.");
	return {
		schema: 1,
		checkedAt: new Date().toISOString(),
		active: active.length,
		suspended: overview.accounts.length - active.length,
		unavailable,
		totals,
		actions,
	};
}

/**
 * Read-only machine monitoring endpoint (`GET /monitoring/health`), gated by a dedicated
 * Cloudflare Access application (`ACCESS_MONITOR_AUD`). Returns numeric backup/replica/health
 * counters per active mailbox with no mail content, addresses, or secrets.
 */
export async function monitoringResponse(req: Request, env: Env): Promise<Response> {
	const aud = String(env.ACCESS_MONITOR_AUD ?? "").trim();
	if (!aud) return new Response("Not found", { status: 404 });
	if (req.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
	let identity: Awaited<ReturnType<typeof accessIdentity>>;
	try {
		identity = await accessIdentity(req, env, [aud]);
	} catch (e) {
		if (e instanceof AccessUnavailable)
			return new Response("Access verification unavailable", { status: 503 });
		throw e;
	}
	if (!identity) return new Response("Forbidden", { status: 403 });
	const ids = household(env) ? await directory(env).active() : [env.ACCOUNT_ID];
	const mailboxes: Record<string, unknown> = {};
	let unavailable = 0;
	for (const accountId of ids) {
		try {
			const scoped = household(env) ? await mailbox(env, accountId) : env;
			const obj = objectName(scoped);
			const [live, replica, counts] = await Promise.all([
				accountStub(scoped).backupStatus(false),
				namedStub(scoped, `replica:${obj}`).backupStatus(false),
				accountStub(scoped).monitoringCounts(),
			]);
			mailboxes[accountId] = {
				object: obj,
				live,
				replica,
				health: counts.health,
				forwardProblems: counts.forwardProblems,
				sentCopyProblems: counts.sentCopyProblems,
			};
		} catch {
			unavailable++;
			mailboxes[accountId] = { unavailable: true };
		}
	}
	return new Response(
		JSON.stringify({
			schema: 1,
			checkedAt: new Date().toISOString(),
			active: ids.length,
			unavailable,
			mailboxes,
		}),
		{
			status: 200,
			headers: {
				"content-type": "application/json; charset=utf-8",
				"cache-control": "no-store",
				"x-content-type-options": "nosniff",
			},
		},
	);
}

const root = "/admin/health/";
export const healthRoutes = new Hono<{ Bindings: Env }>();
healthRoutes.use("/admin/health/*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	c.header("Referrer-Policy", "no-referrer");
	c.header("X-Content-Type-Options", "nosniff");
	c.header(
		"Content-Security-Policy",
		"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'",
	);
	await next();
});
healthRoutes.get(`${root}style.css`, (c) =>
	c.body(
		`
.health{overflow-wrap:anywhere}
.health .page-head p{font-size:14px;margin-top:6px}
.health .status{border-inline-start:4px solid var(--status);display:flex;gap:14px;--status:var(--ok)}
.health .status.review{--status:var(--warn)}
.health .status svg{color:var(--status);flex:none}
.health .status p{font-size:14px;margin-top:6px}
.health .status ul{padding-left:18px;margin:10px 0 0}
.health .status li+li{margin-top:6px}
.health .metrics{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));margin:20px 0}
.health dl{margin:12px 0 0}
.health dl>div{display:flex;justify-content:space-between;align-items:baseline;gap:16px;padding:10px 0;border-top:1px solid var(--line)}
.health dl>div:last-child{padding-bottom:0}
.health dt{font-size:14px;color:var(--mut)}
.health dd{margin:0;font-size:16px;font-weight:650;font-variant-numeric:tabular-nums}
.health dd.flag{color:var(--warn)}
.health .support{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.health .support p{font-size:14px;max-width:60ch}
.health .box-table{width:100%;border-collapse:collapse;margin-top:12px;font-size:13.5px}
.health .box-table th,.health .box-table td{padding:9px 8px;border-top:1px solid var(--line);text-align:left;vertical-align:middle}
.health .box-table th{font-size:12px;color:var(--mut);font-weight:600;border-top:0}
.health .box-table td.num,.health .box-table th.num{text-align:right;font-variant-numeric:tabular-nums}
.health .box-table td.flag{color:var(--warn);font-weight:650}
.health .box-wrap{overflow-x:auto}
@media(max-width:550px){.health .status{gap:10px}.health .support .btn{width:100%;min-height:44px}}
`,
		200,
		{ "content-type": "text/css; charset=utf-8" },
	),
);

const groups = [
	["Mail delivery", ["waitingReceipts", "delayedReceipts", "failedReceipts", "unknownSends"]],
	["Jobs and Google sync", ["deadJobs", "gmailErrors", "calendarErrors"]],
	["Storage", ["databaseBytes", "journalRows"]],
	["Replica checks", ["replicaErrors", "staleReplicas", "uncheckedReplicas"]],
] as const;

healthRoutes.get(`${root}repair.js`, (c) =>
	c.body(
		`
for (const button of document.querySelectorAll("[data-repair]")) {
	button.addEventListener("click", async () => {
		if (!confirm(button.textContent + "? This queues local processing only.")) return;
		button.disabled = true;
		const { repair, token, expires } = button.dataset;
		try {
			const response = await fetch("/admin/health/" + repair + "/retry", {
				method: "POST", headers: {"Content-Type": "application/json"},
				body: JSON.stringify({ token, expires: Number(expires) }), redirect: "error", referrerPolicy: "same-origin"
			});
			if (response.ok && (await response.json()).queued) { location.reload(); return; }
		} catch {}
		document.getElementById("repair-status").textContent = "Refresh Server health to check the result before retrying.";
	});
}
for (const button of document.querySelectorAll("[data-retry-jobs]")) {
	button.addEventListener("click", async () => {
		const accountId = button.dataset.retryJobs;
		if (!confirm("Retry dead background jobs for " + accountId + "? Unresolved sends are never resent.")) return;
		button.disabled = true;
		try {
			const response = await fetch("/admin/api/jobs/retry-dead", {
				method: "POST", headers: {"Content-Type": "application/json"},
				body: JSON.stringify({ accountId }), redirect: "error", referrerPolicy: "same-origin"
			});
			if (response.ok) { location.reload(); return; }
		} catch {}
		const status = document.getElementById("repair-status") || document.getElementById("box-status");
		if (status) status.textContent = "Refresh Server health to check the result before retrying.";
		button.disabled = false;
	});
}
`,
		200,
		{ "content-type": "text/javascript; charset=utf-8" },
	),
);

healthRoutes.post(`${root}:account/:kind/retry`, async (c) => {
	if (
		c.req.header("origin") !== new URL(c.env.PUBLIC_ORIGIN).origin ||
		(c.req.header("sec-fetch-site") ?? "same-origin") !== "same-origin" ||
		!/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? "")
	)
		return c.notFound();
	const { account, kind } = c.req.param();
	if (kind !== "receipts" && kind !== "copies") return c.notFound();
	const approval = await c.req.json<{ token: string; expires: number }>().catch(() => null);
	if (!approval || typeof approval.token !== "string" || !Number.isSafeInteger(approval.expires))
		return c.notFound();
	try {
		const operator = await operatorOverview(c.env);
		if (!operator?.accounts.some((a) => a.id === account && !a.suspended)) return c.notFound();
		const target = await mailbox(c.env.BASE_ENV ?? c.env, account);
		const result = await accountStub(target).mailboxRepair(
			operator.principal,
			operator.version,
			kind,
			approval,
		);
		return result ? c.json({ queued: result.count }) : c.text("Refresh Server health.", 409);
	} catch {
		return c.text("Check Server health before retrying.", 503);
	}
});

healthRoutes.get(`${root}mailboxes.json`, async (c) => {
	const breakdown = await mailboxHealthBreakdown(c.env).catch(() => undefined);
	if (breakdown === null) return c.notFound();
	if (!breakdown) return c.text("Health checks unavailable. Try again later.", 503);
	return c.json(breakdown);
});

healthRoutes.on("GET", [root, `${root}support.json`], async (c) => {
	const repairs: Repair[] = [];
	const report = await healthReport(c.env, c.req.path === root ? repairs : undefined).catch(
		() => undefined,
	);
	if (report === null) return c.notFound();
	if (!report) return c.text("Health checks unavailable. Try again later.", 503);
	if (c.req.path.endsWith(".json")) {
		c.header("Content-Disposition", 'attachment; filename="courier-health.json"');
		return c.json(report);
	}
	const breakdown = await mailboxHealthBreakdown(c.env).catch(() => null);
	const mailboxes = breakdown?.mailboxes ?? [];
	const hasDeadJobs = mailboxes.some((m) => m.deadJobs > 0);
	const review = report.actions.length > 0;
	const checked = report.active - report.unavailable;
	const metric = (key: keyof Counts) => {
		const value = report.totals[key];
		const flagged = value > 0 && !["waitingReceipts", "databaseBytes", "journalRows"].includes(key);
		const amount =
			key === "databaseBytes"
				? `${(value / 1048576).toLocaleString("en-US", { maximumFractionDigits: 1 })} MiB`
				: value.toLocaleString("en-US");
		return html`<div><dt>${labels[key]}</dt><dd class="${flagged ? "flag" : ""}">${checked ? amount : "—"}</dd></div>`;
	};
	const body = html`<div class="health">
	<header class="page-head"><div><h1>Server health</h1>
	<p class="muted">Checked <time datetime="${report.checkedAt}">${report.checkedAt.slice(0, 16).replace("T", " ")} UTC</time></p></div>
	<a href="${root}" class="btn">Refresh</a></header>
	<section class="panel status ${review ? "review" : ""}">
	<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="${review ? "M12 7v6m0 3v.2" : "m7.5 12 3 3 6-6"}"/></svg>
	<div><h2>${review ? "Needs review" : "No issues detected"}</h2>
	<p class="muted">${checked} of ${report.active} active mailboxes checked${report.suspended ? ` · ${report.suspended} suspended` : ""}</p>
	${review ? html`<ul>${report.actions.map((text) => html`<li>${text}</li>`)}</ul>` : ""}</div>
	</section>
	<div class="metrics">${groups.map(([label, keys]) => html`<section class="panel"><h3>${label}</h3><dl>${keys.map(metric)}</dl></section>`)}</div>
	${
		repairs.length
			? html`<section class="panel"><h2>Repair delivery</h2>
	<p class="muted">Fix the cause first. Each retry processes up to 10 failed receipts or rebuilds missing Sent copies. It never resends or forwards mail.</p>
	${repairs.map((r) => html`<p><button type="button" class="btn" data-repair="${r.account}/${r.kind}" data-token="${r.token}" data-expires="${r.expires}">${r.account} · ${r.kind === "receipts" ? "Retry" : "Rebuild"} ${r.count} ${r.kind === "receipts" ? (r.count === 1 ? "failed receipt" : "failed receipts") : r.count === 1 ? "Sent copy" : "Sent copies"}</button></p>`)}
	<p role="status" id="repair-status"></p></section>`
			: ""
	}
	${
		mailboxes.length
			? html`<section class="panel"><h2>Mailboxes</h2>
	<div class="box-wrap"><table class="box-table"><thead><tr><th>Mailbox</th><th class="num">Dead jobs</th><th class="num">Unresolved sends</th><th class="num">Unconfirmed forwards</th><th class="num">Google errors</th><th>Last backup</th><th>Action</th></tr></thead><tbody>
	${mailboxes.map((m) =>
		m.unavailable
			? html`<tr><td>${m.accountId}</td><td colspan="6" class="flag">Unavailable</td></tr>`
			: html`<tr><td>${m.accountId}</td><td class="num ${m.deadJobs ? "flag" : ""}">${m.deadJobs}</td><td class="num ${m.unknownSends ? "flag" : ""}">${m.unknownSends}</td><td class="num ${m.unknownForwards ? "flag" : ""}">${m.unknownForwards}</td><td class="num ${m.gmailErrors + m.calendarErrors ? "flag" : ""}">${m.gmailErrors + m.calendarErrors}</td><td>${m.lastBackupAt ? `${m.lastBackupAt.slice(0, 16).replace("T", " ")} UTC` : "—"}</td><td>${m.deadJobs ? html`<button type="button" class="btn" data-retry-jobs="${m.accountId}">Retry jobs</button>` : "—"}</td></tr>`,
	)}
	</tbody></table></div><p role="status" id="box-status"></p></section>`
			: ""
	}
	${repairs.length || hasDeadJobs ? html`<script defer src="${root}repair.js"></script>` : ""}
	<footer class="support">
	<p class="muted">Totals cover checked mailboxes only. Test a restore separately. Review the report before sharing it.</p>
	<a class="btn" href="${root}support.json" download>Download support report</a></footer></div>`;
	return c.html(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Server health · Courier</title><link rel="icon" href="/webmail/icon.svg"><link rel="stylesheet" href="/admin/shell.css"><link rel="stylesheet" href="${root}style.css"></head>
<body>${portal(c.env, "health", String(body))}</body></html>`);
});
