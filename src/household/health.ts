// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { html } from "hono/html";
import type { Store } from "../account/store";
import { accountStub } from "../account/stub";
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

export async function healthReport(env: Env) {
	const h = env.HOUSEHOLD;
	if (!household(env) || !h?.operator || h.agent || h.app) return null;
	const overview = await directory(env).overview(h);
	if (!overview.operator || !overview.accounts) return null;
	const active = overview.accounts.filter((a) => !a.suspended);
	const totals = Object.fromEntries(fields.map((field) => [field, 0])) as Counts;
	let unavailable = 0;
	for (const account of active) {
		try {
			const scoped = await mailbox(env.BASE_ENV ?? env, account.id);
			const counts = await accountStub(scoped).mailboxHealth();
			if (!fields.every((k) => Number.isSafeInteger(counts[k]) && counts[k] >= 0))
				throw new Error("Invalid counters");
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

const root = "/admin/health/";
export const healthRoutes = new Hono<{ Bindings: Env }>();
healthRoutes.use("/admin/health/*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	c.header("Referrer-Policy", "no-referrer");
	c.header("X-Content-Type-Options", "nosniff");
	c.header(
		"Content-Security-Policy",
		"default-src 'none'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'",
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

healthRoutes.on("GET", [root, `${root}support.json`], async (c) => {
	const report = await healthReport(c.env).catch(() => undefined);
	if (report === null) return c.notFound();
	if (!report) return c.text("Health checks unavailable. Try again later.", 503);
	if (c.req.path.endsWith(".json")) {
		c.header("Content-Disposition", 'attachment; filename="courier-health.json"');
		return c.json(report);
	}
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
	<footer class="support">
	<p class="muted">Totals cover checked mailboxes only. Test a restore separately. Review the report before sharing it.</p>
	<a class="btn" href="${root}support.json" download>Download support report</a></footer></div>`;
	return c.html(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Server health · Courier</title><link rel="stylesheet" href="/admin/shell.css"><link rel="stylesheet" href="${root}style.css"></head>
<body>${portal(c.env, "health", String(body))}</body></html>`);
});
