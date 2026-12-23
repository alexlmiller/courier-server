// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { html } from "hono/html";
import { accountStub } from "../account/stub";
import { portal } from "../admin/shell";
import { type Activity, PAGE_SIZE } from "./activity-log";
import { household, type PublicBox } from "./model";
import { sharedEnv } from "./shared";

// Mounted behind the common Access guard. Each page and membership refresh resolves the box anew.
export const activityRoutes = new Hono<{ Bindings: Env }>();
const root = "/admin/activity/";
const headers = {
	"cache-control": "no-store",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
	"content-security-policy":
		"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'",
};
const submissions = new Map([
	["queued", "Queued a send"],
	["sending", "Sending"],
	["held", "Scheduled a send"],
	["accepted", "Send accepted"],
	["failed", "Send failed"],
	["unknown", "Send outcome unknown"],
	["canceled", "Canceled a send"],
]);

export function describeActivity(row: Activity) {
	const { kind, op, detail, previous } = row;
	if (kind === "Mailbox")
		return op === "d"
			? "Deleted a folder"
			: op === "c"
				? "Created a folder"
				: "Folder details or counts changed";
	if (kind === "EmailSubmission") {
		if (op === "d") return "Removed a submission";
		return submissions.get(detail?.state ?? "") ?? "Updated a submission";
	}
	if (op === "d")
		return previous?.keywords?.includes("$draft") ? "Removed a draft" : "Deleted a message";
	if (op === "c" && detail?.draftReplaces) return "Edited a draft";
	if (op === "c")
		return detail?.keywords?.includes("$draft") ? "Created a draft" : "Added a message";
	if (!previous || !detail) return "Updated a message";
	const actions: string[] = [];
	for (const [keyword, on, off] of [
		["$seen", "Marked read", "Marked unread"],
		["$flagged", "Flagged", "Unflagged"],
		["$answered", "Marked as replied", "Cleared reply flag"],
		["$draft", "Marked as draft", "Cleared draft flag"],
		["$important", "Marked important", "Cleared importance"],
	] as const) {
		const was = previous.keywords?.includes(keyword);
		const now = detail.keywords?.includes(keyword);
		if (was !== now) actions.push(now ? on : off);
	}
	if (row.added?.length && row.removed?.length)
		actions.push("Moved from " + row.removed.join(", ") + " to " + row.added.join(", "));
	else if (row.added?.length) actions.push("Added to " + row.added.join(", "));
	else if (row.removed?.length) actions.push("Removed from " + row.removed.join(", "));
	return (
		actions.join(" · ") ||
		(detail.keywords?.includes("$draft") ? "Updated a draft" : "Updated a message")
	);
}

const roleLabel = {
	read: "Read · Personal stars and dismissals",
	organize: "Read and organize",
	send: "Read, organize and send",
	owner: "Owner",
};
const boxPath = (box: PublicBox) => `${root}box/${encodeURIComponent(box.id)}`;

function page(
	env: Env,
	boxes: PublicBox[],
	principal: string,
	box?: PublicBox,
	rows: Activity[] = [],
	older = false,
) {
	const name = (actor: string) =>
		actor === "server"
			? "Server"
			: actor === "member:" + principal
				? `You (${principal})`
				: actor.replace(/^member:/, "");
	const path = box ? boxPath(box) : root;
	const last = rows.at(-1);
	const folderCount = rows.filter((row) => row.kind === "Mailbox").length;
	const header = html`<header class="page-head"><div><h1>Shared activity</h1>
	<p class="muted">${box ? "Read status, stars and dismissals stay personal." : "Choose an inbox to see which members and agents drafted or sent mail."}</p></div>
	${box ? html`<a class="btn" href="${path}">${older ? "Latest activity" : "Refresh"}</a>` : ""}</header>`;
	const inboxes = boxes.length
		? html`<nav aria-label="Shared inboxes" class="panel inboxes">${boxes.map(
				(b) => html`
		<a href="${boxPath(b)}"><span><strong>${b.address}</strong><small class="muted">${roleLabel[b.role]}</small></span>
		<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></a>`,
			)}</nav>`
		: html`<section class="panel empty"><h2>No shared inboxes yet</h2>
		<p class="muted">Ask a server admin to add you to a shared inbox.</p></section>`;
	const entry = (row: Activity) => {
		const date = new Date(row.at).toISOString();
		const alert =
			row.kind === "EmailSubmission" && ["failed", "unknown"].includes(row.detail?.state ?? "");
		const symbol =
			row.kind === "Mailbox"
				? "M2 6a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z"
				: row.kind === "EmailSubmission"
					? "M3 10 21 3l-7 18-3-8-8-3Zm8 3L21 3"
					: "M3 5h18v14H3ZM3 6l9 7 9-7";
		const idLabel =
			row.kind === "Mailbox"
				? "Folder ID"
				: row.kind === "EmailSubmission" && !row.detail?.email_id
					? "Submission ID"
					: "Message ID";
		const subject = row.title
			? html`<p dir="auto">${row.title}</p>`
			: html`<details><summary>${idLabel}</summary><code>${row.detail?.email_id || row.item}</code></details>`;
		return html`<li class="${row.kind === "Mailbox" ? "folder" : "mail"}"><div class="symbol${alert ? " alert" : ""}">
			<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="${symbol}"/></svg>
			</div><div><strong>${describeActivity(row)}</strong>
			${subject}
			<small class="muted">${name(row.actor)}${row.requestedBy && row.requestedBy !== row.actor ? ` · Requested by ${name(row.requestedBy)}` : ""}</small>
			</div><time class="muted" datetime="${date}">${date.slice(0, 16).replace("T", " ")} UTC</time></li>`;
	};
	const body = html`<div class="activity" data-check="${box ? `${path}/membership` : ""}">
	${header}
	${
		box
			? html`
	<section class="panel feed">
	<header><div><h2>${box.address}</h2><small class="muted">${roleLabel[box.role]}</small></div>
	<a class="btn sm" href="${root}">All shared inboxes</a></header>
	${
		folderCount
			? html`<label class="folders"><input type="checkbox"> Show folder changes (${folderCount})</label>
	${folderCount === rows.length ? html`<p class="folders-only muted">Only folder changes on this page.</p>` : ""}`
			: ""
	}
	${rows.length ? html`<ol>${rows.map(entry)}</ol>` : html`<p class="empty muted">${older ? "No earlier activity." : "No activity yet."}</p>`}
	</section>
	${last && rows.length === PAGE_SIZE ? html`<a class="btn older" href="${path + "?before=" + last.seq}">Older activity →</a>` : ""}`
			: inboxes
	}
	</div>`;
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Shared activity · Courier</title><link rel="icon" href="/webmail/icon.svg"><link rel="stylesheet" href="/admin/shell.css"><link rel="stylesheet" href="/admin/activity/style.css">
<script defer src="/admin/activity/view.js"></script></head>
<body>${portal(env, "activity", String(body))}</body></html>`;
}

activityRoutes.get(root + "style.css", (c) =>
	c.body(
		`
.activity{overflow-wrap:anywhere}
.activity .page-head p,.activity .empty p{margin-top:6px}
.activity .panel.inboxes{padding:0;overflow:hidden;display:block}
.activity .inboxes a,.activity .feed header{display:flex;align-items:center;justify-content:space-between;gap:12px}
.activity .inboxes a{padding:17px 20px;color:var(--ink);text-decoration:none}
.activity .inboxes a+a{border-top:1px solid var(--line)}
.activity .inboxes a:hover,.activity .inboxes a:focus-visible{background:var(--tint);color:var(--accent);outline-offset:-3px}
.activity .inboxes svg{flex:none;color:var(--mut)}
.activity small,.activity time{display:block;font-size:14px}
.activity .feed header{flex-wrap:wrap;padding-bottom:16px}
.activity .folders{display:flex;align-items:center;gap:9px;cursor:pointer;min-height:44px;font-size:15px;font-weight:500}
.activity .folders-only{margin-top:10px}
.activity .folders:has(input:not(:checked))~ol .folder,.activity .folders:has(input:checked)~.folders-only{display:none}
.activity li details{font-size:14px;margin:4px 0;color:var(--mut)}
.activity li summary{width:fit-content}
.activity li code{font-size:14px;user-select:all}
.activity ol{list-style:none;margin:0;padding:0}
.activity li{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:start;gap:14px;padding:16px 0;border-top:1px solid var(--line)}
.activity li:last-child{padding-bottom:0}
.activity li p{font-size:15px;margin:3px 0}
.activity .symbol{display:grid;place-items:center;width:36px;height:36px;border-radius:50%;background:var(--tint);color:var(--accent)}
.activity .symbol.alert{color:var(--bad);background:var(--soft)}
.activity .empty{padding:44px 16px;text-align:center}
.activity .older{margin-top:18px}
@media(max-width:680px){.activity li{grid-template-columns:auto minmax(0,1fr);gap:2px 10px}.activity time{grid-column:2}.activity .btn{min-height:44px}}
`,
		200,
		{ ...headers, "content-type": "text/css; charset=utf-8" },
	),
);
activityRoutes.get(root + "view.js", (c) =>
	c.body(
		`
for (const t of document.querySelectorAll("time")) t.textContent=new Date(t.dateTime).toLocaleString();
const main=document.querySelector(".activity");
if(main.dataset.check){
	let timer;
	const verify=async()=>{
		try {
			const r=await fetch(main.dataset.check,{cache:"no-store",redirect:"error"});
			if(r.ok && await r.text()==="member")return;
		}catch{}
		clearInterval(timer);
		main.textContent="Shared activity is unavailable. Reload to check your access.";
	};
	timer=setInterval(verify,30000);
	addEventListener("pageshow",e=>{if(e.persisted)verify();});
	document.addEventListener("visibilitychange",()=>{if(!document.hidden)verify();});
}
`,
		200,
		{ ...headers, "content-type": "text/javascript; charset=utf-8" },
	),
);

function visible(env: Env) {
	const session = env.HOUSEHOLD;
	if (!household(env) || !session || session.app || session.agent) return null;
	return { principal: session.principal, boxes: session.boxes.filter((b) => b.role !== "owner") };
}

activityRoutes.get(root, (c) => {
	const session = visible(c.env);
	if (!session) return c.text("Unavailable", 404, headers);
	return c.html(page(c.env, session.boxes, session.principal), 200, headers);
});
activityRoutes.get("/admin/activity/box/:id/:check?", async (c) => {
	const session = visible(c.env);
	const box = session?.boxes.find((b) => b.id === c.req.param("id"));
	const denied = () => c.text("This shared mailbox is unavailable.", 404, headers);
	if (!session || !box || (c.req.param("check") && c.req.param("check") !== "membership"))
		return denied();
	const cursor = c.req.query("before");
	const before = cursor === undefined ? Number.MAX_SAFE_INTEGER : Number(cursor);
	if (!Number.isSafeInteger(before) || before < 1)
		return c.text("Invalid activity cursor", 400, headers);
	try {
		const env = await sharedEnv(c.env, box.id);
		if (!env) return denied();
		if (c.req.param("check") === "membership") return c.text("member", 200, headers);
		const rows = await accountStub(env).sharedActivity(0, before);
		if (!(await sharedEnv(c.env, box.id))) return denied();
		return c.html(
			page(c.env, session.boxes, session.principal, box, rows, cursor !== undefined),
			200,
			headers,
		);
	} catch {
		return c.text("Shared activity is unavailable. Reload to check your access.", 503, headers);
	}
});
