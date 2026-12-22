// SPDX-License-Identifier: AGPL-3.0-only
// The admin page's stylesheet and script, served as files
// so the page runs with `script-src 'self'; style-src 'self'`. Plain DOM code, no build step. The
// script sets text with textContent only: nothing the server returns is parsed as HTML.
import { B64URL } from "./page";

export const ADMIN_CSS = `
.cut{min-width:0;overflow-wrap:anywhere}
.hd{gap:12px}
.hd .heading{flex:1 1 200px;min-width:0}
.hd h1 .sw{flex-basis:16px;width:16px;height:16px}
.bk{width:44px;padding-inline:0}
.tabs{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 20px;border-bottom:1px solid var(--line)}
.tab{display:flex;align-items:center;justify-content:center;padding:9px 16px;min-height:44px;color:var(--mut);font-weight:500;border-bottom:3px solid transparent;margin-bottom:-1px}
.tab:hover{background:var(--rail);color:var(--ink);text-decoration:none}
.tab.on{border-color:var(--solid);color:var(--ink);font-weight:610}
.bd.panel{padding-block:6px}
.err{margin-bottom:16px;padding:14px 16px;border-radius:var(--control);background:var(--danger-bg);color:var(--bad);font-weight:520}
.err.success{background:var(--success-bg);color:var(--ok)}
.btn.hot{border-color:var(--bad);color:var(--bad)}
.sh{font-size:18px;letter-spacing:-.02em;font-weight:660;margin:10px 0 0;padding:18px 0 2px;border-top:1px solid var(--edge);gap:12px;flex-wrap:wrap}
.sh:first-child{margin-top:0;padding-top:14px;border-top:none}
.r{display:flex;align-items:center;gap:10px 14px;flex-wrap:wrap;min-height:60px;border-top:1px solid var(--line);padding:13px 0}
.sh+.r,.r:first-child{border-top:0}
a.r{color:var(--ink)}
a.r:hover{color:var(--accent);text-decoration:none}
a.r>svg{color:var(--mut);flex-shrink:0}
a.r:hover>svg{color:var(--accent)}
small,.m{color:var(--mut);font-size:14px;line-height:1.5}
.c1{flex:1 1 160px;min-width:0}
.r>.c1 small{display:block;margin-top:2px}
.sw{flex:0 0 13px;width:13px;height:13px;border-radius:4px;background:var(--edge)}
.st{display:inline-flex;align-items:center;gap:8px;font-size:14px;color:var(--mut)}
.st i{flex:0 0 8px;height:8px;border-radius:50%;background:var(--mut)}
.st.ok{color:var(--ok)}
.st.ok i{background:var(--ok)}
.st.bad{color:var(--bad);font-weight:540}.st.bad i{background:var(--bad)}
.tg{width:46px;height:28px;border-radius:18px;background:#777d85;position:relative;flex:0 0 46px}
.tg:before{content:"";position:absolute;inset:-8px 0}
.tg:after{content:"";position:absolute;left:3px;top:3px;width:22px;height:22px;border-radius:50%;background:white;box-shadow:0 1px 3px #19233a47}
.split-actions{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.split-info:hover{text-decoration:none}.split-info:hover b{text-decoration:underline;text-underline-offset:3px}
.split-info b{font-weight:640}.split-info .tag{margin-left:10px;vertical-align:middle}
.split-info .m{margin-top:4px}
.split-actions .btn{padding-inline:10px}
.r.split-line{column-gap:16px}
.split-line .c1{flex-basis:180px}
.bd p.m{padding:6px 0 12px}
.bd>.btn{margin:0 10px 14px 0}
.tg.on{background:var(--solid)}.tg.on:after{left:21px}
.seg{display:inline-flex;flex-wrap:wrap;background:var(--soft);border:1px solid var(--line);border-radius:var(--control);padding:3px;gap:2px;max-width:100%}
.seg button{min-height:36px;padding:7px 12px;border-radius:4px;font-size:14px;text-align:center;font-weight:500;color:var(--mut);min-width:0;overflow-wrap:anywhere}
.seg button.on{background:var(--surface);color:var(--ink);font-weight:640;box-shadow:0 1px 4px #19233a24}
.pair{display:flex;align-items:center;gap:8px;flex-wrap:wrap;flex:1 1 240px}
.pair svg{flex:0 0 16px;color:var(--mut)}
textarea{width:100%;min-height:90px}
details.ov{border-top:1px solid var(--line);padding:14px 0}
details.ov summary{color:var(--accent);font-weight:560}
.tag{display:inline-flex;align-items:center;padding:3px 9px;border-radius:5px;font-size:14px;background:var(--soft);color:var(--mut);font-weight:550}
.tag.chg{background:var(--warning-bg);color:var(--warn)}
.tag.hi{background:var(--tint);color:var(--accent)}
.fl{display:flex;align-items:center;gap:10px 14px;flex-wrap:wrap;min-height:66px;border-top:1px solid var(--line);padding:13px 0}
.fl:first-child,.sh+.fl{border-top:0}
.fl>label,.fl>.lb{flex:0 0 152px;font-weight:600}
.fl>small{flex:1 1 185px}
.fl input[aria-label="Match text"]{min-width:min(225px,100%);flex-grow:1}
.conditions{display:grid;gap:10px;padding:14px 0;border-top:1px solid var(--line);grid-template-columns:minmax(0,1fr)}
.condition-head,.condition{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.condition-head b{margin-right:auto}
.condition-head .btn{color:var(--accent);padding-inline:9px}
.condition input,.condition textarea{flex:1 1 200px}
.conditions input:invalid{border-color:var(--bad)}
.condition textarea.mono{font-size:16px;min-height:82px}
.condition select{flex:0 1 205px}
.condition-head select{flex:0 1 auto}
.sheet .condition-head b{flex-basis:100%}
@media(max-width:600px),(min-width:861px) and (max-width:950px){
 .condition select,.condition-head b{flex-basis:100%}
 .condition input,.condition textarea{flex-basis:140px}
 .condition-head select{flex-basis:100%}
}
.av{height:36px;border-radius:var(--control);display:grid;place-items:center;flex:0 0 36px;font-size:16px;font-weight:650;background:var(--tint);color:var(--accent)}
input[type=time]{width:148px}
.dots{display:inline-flex;flex-wrap:wrap;gap:12px;padding:4px}
.dot{flex:0 0 30px;width:30px;height:30px;border-radius:50%;box-shadow:inset 0 0 0 1px #19233a22}
.dot.on{box-shadow:0 0 0 3px var(--surface),0 0 0 5px var(--ink)}
.day{width:38px;height:38px;border-radius:50%;background:var(--soft);text-align:center;font-size:15px}
.day.on{background:var(--solid);color:white;font-weight:600}
.two{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,1fr);gap:32px}
.pv{display:flex;gap:10px;padding:8px 0;font-size:14px;flex-wrap:wrap}
.pv span:first-child{flex:0 0 148px;color:var(--mut)}
.pv.off{color:var(--mut)}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:14px}
.code{margin:6px 0 0;padding:14px;border-radius:var(--control);background:var(--soft);font:14px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere;flex:1 1 100%}
.snip{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:12px 0}
.scrim{position:fixed;inset:0;z-index:4;background:#13151966;display:grid;place-items:center;padding:20px}
body:has(.scrim){overflow:hidden}
.sheet{display:flex;flex-direction:column;min-width:0;width:min(100%,600px);max-height:calc(100dvh - 40px);background:var(--surface);border-radius:12px;box-shadow:0 24px 72px #1415184d;overflow:hidden}
.sheet:focus{outline:none}
.sheet h3{font-size:22px;padding:22px 24px 16px}
.sheet h3 small{display:block;margin-top:4px;font-weight:450;letter-spacing:0}
.sheet .in{padding:0 24px 12px;overflow:auto;overscroll-behavior:contain}
.sf{display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap;padding:16px 24px;border-top:1px solid var(--line);background:var(--bg)}
.overview,.apps{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px}
.shortcut.panel{padding:0;overflow:hidden}
.shortcut h2,.build h2,.attention h2{display:flex;align-items:center;gap:11px;margin-bottom:12px}
.shortcut h2{font-size:19px;padding:17px 20px;background:var(--rail);border-bottom:1px solid var(--line);margin:0;position:relative;isolation:isolate}
.shortcut h2::after{content:"";position:absolute;inset:0 0 0 auto;width:126px;z-index:-1;background:radial-gradient(var(--pixel) 1px,transparent 1.3px) 0 0/9px 9px;mask-image:linear-gradient(to left,black,transparent)}
.tile{display:grid;place-items:center;color:var(--ember)}
.tile svg{width:25px;height:25px;stroke-width:1.35}
.shortcut a,.attention a{display:flex;align-items:center;gap:12px;min-height:58px;padding:12px 20px;color:var(--ink)}
.shortcut a+a,.attention a+a{border-top:1px solid var(--line)}
.shortcut a:focus-visible{outline-offset:-3px}
.shortcut a span{font-weight:500}
.shortcut a small{margin-left:auto;text-align:right;font-size:15px;font-variant-numeric:tabular-nums}
.shortcut a svg,.attention a svg{flex-shrink:0;color:var(--mut);width:15px}
.shortcut a:hover,.attention a:hover,.shortcut a:hover svg,.attention a:hover svg{color:var(--accent);text-decoration:none}
.shortcut a:hover{background:var(--rail)}
.attention{margin-bottom:20px;background:var(--warning-bg);border-left:4px solid var(--brand);padding-block:10px}
.attention h2{font-size:17px;margin:6px 0 0;color:var(--warn)}
.attention a{justify-content:space-between;min-height:44px;padding:10px 0}
.apps:has(.build-guide[open]){align-items:start}
.apps .intro,.app-connect,.edit-links{grid-column:1/-1}
.apps .intro{color:var(--mut)}
.apps a:not(.btn){text-decoration:underline;text-underline-offset:3px}
.build p,.app-connect p{margin-top:10px}
.app-connect{display:flex;align-items:center;flex-wrap:wrap;gap:18px 32px}
.app-connect .connect-copy{flex:1 1 365px;min-width:0}
.app-connect img{margin:auto;background:white;border-radius:6px;max-width:100%;height:auto}
.app-tips{margin-top:12px}.app-tips summary{color:var(--accent);font-weight:550}
.server-address code{overflow-wrap:anywhere}
.build-actions,.server-address{display:flex;align-items:center;flex-wrap:wrap;gap:12px;margin-top:18px}
.build-guide{border-top:1px solid var(--line);padding-top:16px;margin-top:18px}
.build-guide summary{font-weight:600}.build-guide ol{margin:14px 0 0;padding-left:22px}
.build-guide li+li{margin-top:12px}.build-guide .code{margin:8px 0}
.server-address{background:var(--soft);padding:10px 14px;border-radius:var(--control);margin:14px 0}
.server-address code{flex:1;min-width:0;user-select:all}
@media(max-width:1050px){.two{grid-template-columns:minmax(0,1fr);gap:8px}}
@media(max-width:760px),(min-width:861px) and (max-width:980px){
 .overview,.apps{grid-template-columns:minmax(0,1fr);gap:16px}
 .shortcut h2{padding:15px 16px}.shortcut a{padding-inline:16px}
 .hd .heading{flex-basis:100%}.hd.solo .heading{flex-basis:calc(100% - 60px)}
 .fl>label,.fl>.lb{flex:1 0 100%}
}
@media(max-width:540px){
 .r>.c1{flex-basis:calc(100% - 54px)}
 .r{gap:10px}.r>.c1:first-child:not(:only-child){flex-basis:100%}
 .split-line .split-actions{flex-basis:100%;padding-left:56px}
 .split-actions .btn{padding-inline:9px}
 .r.split-line{column-gap:10px}
 .split-line .c1{flex-basis:calc(100% - 56px)}
 a.r>.c1:first-child{flex-basis:55%}
 .tabs{gap:0}.tab{padding:8px clamp(5px,2vw,10px);font-size:15px}.shortcut a small{font-size:14px}
 .scrim{padding:12px 0 0;align-items:end}
 .sheet{border-radius:14px 14px 0 0;max-height:calc(100dvh - 12px)}
 .sheet h3{padding:20px 16px 12px}.sheet .in{padding:0 16px 8px}
 .sf{padding:12px 16px calc(12px + env(safe-area-inset-bottom))}
 .seg button{padding-inline:9px}
}
@media(pointer:coarse),(max-width:860px){.seg button{min-height:42px}.dot{width:34px;height:34px;flex-basis:34px}.day{width:42px;height:42px}}
`;

export const ADMIN_JS = String.raw`"use strict";
${B64URL}
const app = document.getElementById("app");
let S = null, C = null, A = null, M = null, MAIL = null, SPAM_RULES = [], FEEDS = [], HEALTH = null, EPOCHS = null, err = "", notice = "", sheet = null, preview = null, splitPreview = null, splitDraft = null, vacationDraft = null;

const ICONS = {
	connections: '<path d="M6 9.5l4-4M5.5 6L4 6a3.5 3.5 0 0 0 0 7h3l2-2M10.5 10H12a3.5 3.5 0 0 0 0-7H9L7 5"/>',
	next: '<path d="M6 3l5 5-5 5"/>',
	alert: '<circle cx="8" cy="8" r="6.5"/><path d="M8 5v3m0 3v.1"/>',
	mail: '<rect x="2" y="3.5" width="12" height="9" rx="1.8"/><path d="M2.5 4.5L8 8.5l5.5-4"/>',
	calendar: '<rect x="2.5" y="3.5" width="11" height="10" rx="2"/><path d="M2.5 7h11M5.5 2v3M10.5 2v3"/>',
	access: '<path d="M8 2l5 2v3c0 3-2 6-5 7-3-1-5-4-5-7V4zM6 8l1.5 1.5 3-3"/>',
	apps: '<rect x="3" y="1.5" width="10" height="13" rx="2"/><path d="M7 12h2"/>',
	system: '<rect x="2.5" y="3" width="11" height="4" rx="1.5"/><rect x="2.5" y="9" width="11" height="4" rx="1.5"/>',
	arrow: '<path d="M3 8h10M9.5 4.5L13 8l-3.5 3.5"/>',
	back: '<path d="M10 3L5 8l5 5"/>',
};
function sections() {
	const list = [["home", "Home", []], ["mail", "Mail", [["addresses", "Addresses"], ["sorting", "Sorting"], ["spam-alerts", "Spam & alerts"], ["vacation", "Vacation"]]],
		["calendar", "Calendar", [["calendars", "Calendars"], ["accounts", "Google accounts"], ["sync", "Sync rules"]]],
		["access", "Security", [["sign-ins", "Sign-ins"], ["agents", "Agents"]]],
		["apps", "Apps", []]];
	if (!S.household) list.push(["system", "System", [["secrets", "Secrets"], ["health", "Health & backups"]]]);
	return list;
}
// Where each client takes the MCP address. "key" snippets authenticate with an agent key.
const CLIENTS = [["claude", "Claude"], ["chatgpt", "ChatGPT"], ["claude-code", "Claude Code"], ["codex", "Codex"], ["json", "Other"]];
const KEY_CLIENTS = new Set(["claude-code", "codex", "json"]);
function snippet(client, url, key) {
	const id = key ? key.clientId : "$MAIL_MCP_CLIENT_ID", secret = key ? key.clientSecret : "$MAIL_MCP_CLIENT_SECRET";
	if (client === "claude") return { where: "claude.ai/customize/connectors", text: url };
	if (client === "chatgpt") return { where: "chatgpt.com/plugins", text: url };
	if (client === "claude-code") return key === undefined
		? { where: "Terminal", text: "claude mcp add --transport http mail " + url + "\nclaude mcp login mail" }
		: { where: "Terminal", text: "claude mcp add --transport http mail " + url + " \\\n  --header \"CF-Access-Client-Id: " + id + "\" \\\n  --header \"CF-Access-Client-Secret: " + secret + "\"" };
	if (client === "codex") return key === undefined
		? { where: "Terminal", text: "codex mcp add mail --url " + url + "\ncodex mcp login mail" }
		: { where: "~/.codex/config.toml", text: "[mcp_servers.mail]\nurl = \"" + url + "\"\nenv_http_headers = { \"CF-Access-Client-Id\" = \"MAIL_MCP_CLIENT_ID\", \"CF-Access-Client-Secret\" = \"MAIL_MCP_CLIENT_SECRET\" }" +
			(key ? "\n\n# shell profile\nexport MAIL_MCP_CLIENT_ID=\"" + id + "\"\nexport MAIL_MCP_CLIENT_SECRET=\"" + secret + "\"" : "") };
	const server = { type: "http", url };
	if (key !== undefined) server.headers = key ? { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret }
		: { "CF-Access-Client-Id": "\${MAIL_MCP_CLIENT_ID}", "CF-Access-Client-Secret": "\${MAIL_MCP_CLIENT_SECRET}" };
	return { where: ".mcp.json", text: JSON.stringify({ mcpServers: { mail: server } }, null, 2) };
}
const SHOW = [["busy", "Busy"], ["label", "Label"], ["private", "Details for me"], ["full", "Full details"]];
const MODES = { "two-way": "Two-way", "read-only": "View only", "import-only": "Imported once" };
const COLORS = [["1", "Lavender", "#7986cb"], ["2", "Sage", "#33b679"], ["3", "Grape", "#8e24aa"], ["4", "Flamingo", "#e67c73"],
	["5", "Banana", "#f6bf26"], ["6", "Tangerine", "#f4511e"], ["7", "Peacock", "#039be5"], ["8", "Graphite", "#616161"],
	["9", "Blueberry", "#3f51b5"], ["10", "Basil", "#0b8043"], ["11", "Tomato", "#d50000"]];
const SKIPS = { "cancelled": "cancelled", "type": "not a meeting", "nosync": "#nosync", "declined": "declined", "on-destination": "already there",
	"all-day": "all day", "free": "free", "no-reply": "not answered", "hours": "outside hours" };
const GERRORS = { "not-configured": "GOOGLE_TOKEN_KEY or the Google OAuth client is not set", "state": "That sign-in didn't start in this browser",
	"denied": "Google sign-in was cancelled", "exchange": "Google refused the sign-in code", "no-refresh-token": "Google sent no lasting token",
	"scope": "Calendar access wasn't granted", "identity": "Couldn’t verify the Google account. Reconnect and allow access to your email address.", "save": "The account couldn't be saved" };

function h(tag, attrs, ...kids) {
	const el = document.createElement(tag);
	for (const k in attrs || {}) {
		const v = attrs[k];
		if (v == null || v === false) continue;
		if (k === "class") el.className = v;
		else if (k === "style") Object.assign(el.style, v);
		else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
		else if (k === "value" || k === "checked" || k === "disabled" || k === "selected") el[k] = v;
		else el.setAttribute(k, v === true ? "" : v);
	}
	for (const kid of kids.flat(3)) if (kid != null && kid !== false && kid !== "") el.append(kid);
	return el;
}
function icon(name) {
	const t = document.createElement("template");
	t.innerHTML = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' + ICONS[name] + "</svg>";
	return t.content.firstChild;
}
async function call(method, path, body) {
	// An empty POST can reach the Worker as a zero-length stream. Send JSON for every write.
	const init = { method };
	if (method !== "GET") {
		init.headers = { "content-type": "application/json" };
		if (method !== "DELETE" || body !== undefined) init.body = JSON.stringify(body ?? {});
	}
	const res = await fetch(path, init);
	if (!res.ok) throw new Error(await res.text());
	return res.status === 204 ? null : res.json();
}
async function jmap(name, args) {
	const methodCalls = [[name, args || {}, "0"]];
	let out = await call("POST", "/admin/api/jmap", { methodCalls });
	if (out.approval) out = await call("POST", "/admin/api/jmap", { methodCalls, approval: await assertPasskey(out.approval) });
	const res = out.methodResponses[0];
	if (res[0] === "error") throw new Error(res[1].description || res[1].type);
	for (const k of ["notCreated", "notUpdated", "notDestroyed"]) {
		const first = Object.values(res[1][k] || {})[0];
		if (first) throw new Error(first.description || first.type);
	}
	return res[1];
}
async function load() {
	const prev = A;
	const [s, c, a, m, mail, spamRes, feedsRes] = await Promise.all([
		call("GET", "/admin/api/state"),
		call("GET", "/admin/api/calendar"),
		call("GET", "/admin/api/agents"),
		call("GET", "/admin/api/sorting"),
		call("GET", "/admin/api/mail"),
		jmap("SpamRule/get", { ids: null }).catch(() => ({ list: [] })),
		jmap("CalendarFeed/get", { ids: null }).catch(() => ({ list: [] })),
	]);
	S = s; C = c; A = a; M = m; MAIL = mail;
	SPAM_RULES = spamRes?.list || [];
	FEEDS = feedsRes?.list || [];
	if (!S.household) {
		[HEALTH, EPOCHS] = await Promise.all([
			call("GET", "/admin/api/health").catch(() => null),
			call("GET", "/admin/api/recovery/epochs").catch(() => null),
		]);
	}
	A.client = prev ? prev.client : "claude"; A.mode = prev ? prev.mode : "sign-in";
	render();
}
let busy = 0;
async function act(fn) {
	const mine = ++busy;
	try { err = ""; await fn(); if (mine === busy) { dirty = false; await load(); } }
	catch (e) { if (mine === busy) await load().catch(() => {}); err = e.message; render(); }
}
function route(list) {
	const p = location.hash.slice(1).split("/").map((part) => {
		try { return decodeURIComponent(part); } catch { return ""; }
	});
	const sec = list.find((s) => s[0] === p[0]) || list[0];
	const tab = sec[2].find((t) => t[0] === p[1]) || sec[2][0];
	return { sec, tab: tab ? tab[0] : "", id: p[2] || "" };
}
const go = (hash) => { location.hash = hash; };
function ago(iso) {
	if (!iso) return "never";
	const min = Math.round((Date.now() - Date.parse(iso)) / 60000);
	if (min < 1) return "just now";
	if (min < 60) return min + " min ago";
	if (min < 1440) return Math.round(min / 60) + " h ago";
	return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
// Dot: green = working ("ok"), red = problem (true), gray = inactive.
const st = (text, kind) => h("span", { class: "st" + (kind === "ok" ? " ok" : kind ? " bad" : "") }, h("i"), text);
const sw = (color) => h("i", { class: "sw", style: color ? { background: color } : {} });
const btn = (label, onclick, kind, off) => h("button", { class: "btn " + (kind || ""), onclick, disabled: off }, label);
function copyBtn(text, label) {
	const b = h("button", { class: "btn sm", "aria-label": label ? "Copy " + label : "Copy" }, "Copy");
	b.addEventListener("click", () => navigator.clipboard.writeText(text).then(() => { b.textContent = "Copied"; setTimeout(() => { b.textContent = "Copy"; }, 1500); }, (e) => { err = e.message; render(); }));
	return b;
}
function snipBox(s) {
	return h("div", { class: "snip" }, h("small", { class: "mono c1" }, s.where), copyBtn(s.text, s.where), h("pre", { class: "code" }, s.text));
}
/** A button for something that can't be undone: the first press arms it, the second does it. */
function armed(label, sure, fn) {
	const b = h("button", { class: "btn sm" }, label);
	let on = false;
	b.addEventListener("click", () => {
		if (on) return act(fn);
		on = true; b.textContent = sure; b.classList.add("hot");
		setTimeout(() => { on = false; b.textContent = label; b.classList.remove("hot"); }, 4000);
	});
	return b;
}
function seg(options, current, pick, label) {
	return h("div", { class: "seg", role: "group", "aria-label": label }, options.map(([v, text, off]) =>
		h("button", { class: v === current ? "on" : "", "aria-pressed": String(v === current), disabled: off, onclick: () => pick(v) }, text)));
}
const tg = (on, label, toggle) => h("button", { class: "tg" + (on ? " on" : ""), role: "switch", "aria-checked": String(on), "aria-label": label, onclick: toggle });
const calName = (id) => { const c = C.calendars.find((x) => x.id === id); return c ? [sw(c.color), h("b", { class: "cut" }, c.name)] : [h("b", {}, "Deleted calendar")]; };
const account = (id) => C.accounts.find((a) => a.id === id);

function problems() {
	const out = [];
	if (MAIL) {
		for (const s of MAIL.servers) if (!s.hasPassword && s.addressesCount > 0) out.push(["mail", s.name + ": password needed", "#mail/addresses"]);
		for (const e of MAIL.envServers) if (e.error && e.addressesCount > 0) out.push(["mail", e.name + ": " + e.error, "#mail/addresses"]);
	}
	if (M.unknownForwards) out.push(["mail", "Review unconfirmed forwards (" + M.unknownForwards + ")", "#mail/spam-alerts"]);
	if (C.conflicts.length) out.push(["calendar", "Review Google calendar conflicts", "#calendar/calendars"]);
	for (const a of C.accounts) if (a.state === "reconnect") out.push(["calendar", "Reconnect " + a.email, "#calendar/accounts"]);
	for (const r of C.rules) if (r.lastError) out.push(["calendar", r.sourceName + " to " + r.destName + ": " + r.lastError, "#calendar/sync/" + r.id]);
	for (const m of C.mirrors) if (m.lastError) out.push(["calendar", m.name + ": " + m.lastError, "#calendar/calendars"]);
	if (!S.passkeys.length) out.push(["access", S.household ? "Add a passkey to approve changes" : "No passkey", "#access/sign-ins"]);
	if (!S.household && HEALTH?.mailboxes?.[0]?.deadJobs) out.push(["system", HEALTH.mailboxes[0].deadJobs + " dead background jobs", "#system/health"]);
	return out;
}

let opener = -1;
function render() {
	if (!S || !C || !A || !M || !MAIL) return;
	if (S.household && Boolean(S.operator) !== !!document.querySelector(".cp-switch")) {
		location.reload();
		return;
	}
	const list = sections();
	const { sec, tab, id } = route(list);
	const bad = problems();
	const view = VIEWS[sec[0] + "/" + tab](id);
	for (const item of document.querySelectorAll(".cp-nav [data-key]")) {
		item.toggleAttribute("data-attention", bad.some((b) => b[0] === item.dataset.key));
	}
	const current = document.activeElement;
	const prevSheet = app.querySelector(".sheet");
	if (sheet && !prevSheet) opener = [...app.querySelectorAll("button")].indexOf(current);
	const previousScroll = !err && prevSheet?.querySelector(".in").scrollTop;
	app.replaceChildren(
		h("div", { class: "mn", inert: !!sheet },
			h("div", { class: "page-head hd" + (view.back ? " solo" : "") },
				view.back && h("a", { class: "btn bk", href: view.back[0], "aria-label": "Back to " + view.back[1] }, icon("back")),
				h("div", { class: "heading" }, h("h1", {}, view.title || sec[1]), !view.back && h("p", {}, S.address || S.who)),
				view.actions),
			!view.back && sec[2].length > 1 && h("nav", { class: "tabs", "aria-label": sec[1] }, sec[2].map(([key, name]) =>
				h("a", { class: "tab" + (key === tab ? " on" : ""), href: "#" + sec[0] + "/" + key, "aria-current": key === tab ? "page" : null }, name))),
			!sheet && err && h("p", { class: "err", role: "alert" }, err),
			notice && !err && h("p", { class: "err success", role: "status" }, notice),
			h("div", { class: "bd" + (tab ? " panel" : "") }, view.body)),
		sheet ? SHEETS[sheet.kind]() : "");
	const rail = document.querySelector(".cp-rail");
	if (rail) rail.inert = !!sheet;
	if (sheet) {
		const dialog = app.querySelector(".sheet");
		dialog.querySelector(".in").scrollTop = previousScroll || 0;
		dialog.focus({ preventScroll: true });
	} else if (prevSheet && opener >= 0) {
		app.querySelectorAll("button")[opener]?.focus({ preventScroll: true });
	}
}

async function saveSendAs(nextList) {
	if (MAIL.sendAsSettingId) {
		await jmap("Setting/set", { update: { [MAIL.sendAsSettingId]: { value: nextList } } });
	} else {
		const res = await jmap("Setting/set", { create: { s: { key: "server.sendAs", value: nextList } } });
		if (res.created && res.created.s) MAIL.sendAsSettingId = res.created.s.id;
	}
	MAIL.sendAs = nextList;
}

async function saveSmtpRoutes(nextRoutes) {
	if (MAIL.smtpRoutesSettingId) {
		await jmap("Setting/set", { update: { [MAIL.smtpRoutesSettingId]: { value: nextRoutes } } });
	} else {
		const res = await jmap("Setting/set", { create: { r: { key: "server.smtpRoutes", value: nextRoutes } } });
		if (res.created && res.created.r) MAIL.smtpRoutesSettingId = res.created.r.id;
	}
	MAIL.smtpRoutes = nextRoutes;
}

function serverChoices(current) {
	const opts = [["", S.household && !S.emailBound ? "No SMTP server selected" : "Cloudflare Email Service"]];
	const seen = new Set([""]);
	for (const s of MAIL.servers) {
		const label = s.name + " (" + s.host + ")" + (s.hasPassword ? "" : " · Needs password");
		opts.push([s.routeRef, label]);
		seen.add(s.routeRef);
	}
	for (const e of MAIL.envServers) {
		const label = e.name + (e.host ? " (" + e.host + ")" : " (" + (e.error || "secret") + ")");
		opts.push([e.routeRef, label]);
		seen.add(e.routeRef);
	}
	if (current && !seen.has(current)) opts.push([current, current + " (missing)"]);
	return opts;
}

let splitDraftState, undoSplits, previewDevice = "mac";

function splitSlug(name, items) {
	const reserved = ["other", "person", "code", "important", "receipts", "marketing"];
	return slugFor(name.trim().slice(0, 35), new Set(reserved.concat(items.map((x) => x.id))));
}

async function saveSplits(nextSplits, ifInState = M.settingState, undo = false) {
	const before = M.splits;
	const change = undo && !undoSplits.existed ? { destroy: [M.settingId] }
		: M.settingId ? { update: { [M.settingId]: { value: nextSplits } } }
		: { create: { s: { key: "server.splits", value: nextSplits } } };
	const res = await jmap("Setting/set", { ...change, ifInState });
	undoSplits = undo ? null : { state: res.newState, splits: before, existed: !!M.settingId };
	if (res.created && res.created.s) M.settingId = res.created.s.id;
	if (change.destroy) M.settingId = null;
	M.settingState = res.newState;
	M.splits = nextSplits;
	splitPreview = null;
}

function undoSplitButton() {
	return undoSplits && M.settingState === undoSplits.state && btn("Undo last save", () => act(async () => {
		await saveSplits(undoSplits.splits, undoSplits.state, true);
		splitDraft = null;
		go("#mail/sorting");
	}), "sm");
}

async function saveHostedProcessing(enabled) {
	const change = M.hostedSettingId ? { update: { [M.hostedSettingId]: { value: enabled } } }
		: { create: { ai: { key: "server.hostedProcessing", value: enabled } } };
	await jmap("Setting/set", { ...change, ifInState: M.settingState });
	splitPreview = null;
}

function domainExclusions() {
	const input = h("input", { class: "c1", value: (M.privateDomains || []).join(", "), placeholder: "private.example.org", "aria-label": "Excluded domains" });
	const ifInState = M.settingState;
	return h("div", { class: "fl" }, h("span", { class: "lb" }, "Excluded domains"), input,
		btn("Save exclusions", () => act(async () => {
			const value = input.value.split(/[\s,]+/).filter(Boolean);
			const key = "triage.privateDomains";
			const { ids } = await jmap("Setting/query", { filter: { key } });
			const change = ids.length ? { update: { [ids[0]]: { value } } } : { create: { domains: { key, value } } };
			await jmap("Setting/set", { ...change, ifInState });
			splitPreview = null;
		}), "sm"));
}

function clearSplitPreview() {
	splitPreview = null;
	const block = document.getElementById("split-preview");
	if (block) block.remove();
}

function previewControls(getSplits) {
	return [
		seg([["mac", "Mac"], ["iPhone", "iPhone"]], previewDevice, (device) => { previewDevice = device; clearSplitPreview(); render(); }, "Preview display"),
		btn("Test on recent mail", () => validConditions() && runSplitPreview(getSplits())),
	];
}

async function runSplitPreview(draftSplits) {
	const request = { loading: true, splits: JSON.stringify(draftSplits) };
	splitPreview = request;
	render();
	try {
		const data = await jmap("Triage/previewSplits", { splits: draftSplits, device: previewDevice, limit: 15 });
		if (splitPreview !== request) return;
		splitPreview = { ...request, loading: false, data };
	} catch (e) {
		if (splitPreview !== request) return;
		splitPreview = null;
		err = e.message;
	}
	render();
}

function previewBlock(splits) {
	if (!splitPreview || splitPreview.splits !== JSON.stringify(splits)) return null;
	if (splitPreview.loading) return h("div", { id: "split-preview", class: "r m" }, "Testing on recent inbox mail…");
	const { items, counts, overlap } = splitPreview.data;
	const names = new Map(splits.map((s) => [s.id, s.name]));
	return h("section", { id: "split-preview" },
		h("div", { class: "sh" }, "Preview · " + items.length + " recent messages · " + overlap + " overlapping"),
		h("div", { class: "m" }, Object.entries(counts).map(([id, n]) => (names.get(id) || "Other") + " " + n).join(" · ")),
		items.length === 0 ? h("div", { class: "r m" }, "No recent inbox mail") : items.map((x) => h("div", { class: "r" },
			h("div", { class: "c1" },
				h("div", { class: "cut" }, h("b", {}, x.subject || "(no subject)")),
				h("small", {}, x.from, x.reason ? " · " + x.reason : ""),
				x.manuallyCorrected && h("span", { class: "tag" }, "Corrected"),
				x.matches.length > 1 && h("div", { class: "m" }, "Matched " + x.matches.map((id) => names.get(id)).join(", "))),
			x.placements.map((p) => h("span", { class: "tag" }, p.name + (p.rollup ? " / " + p.rollup : ""))),
			x.confidence != null && h("small", {}, Math.round(x.confidence * 100) + "%"))));
}

function ruleEditor(d, onChange = () => {}, display = false) {
	const field = h("select", { "aria-label": "Rule field" },
		[["subject", "Subject contains"], ["from", "From"], ["to", "To"], ["list", "List ID"], ["keyword", "Keyword"], ["category", "Category"]]
			.map(([key, text]) => h("option", { value: key }, text)));
	const value = h("input", { class: "c1", placeholder: "e.g. family trip", "aria-label": "Match text" });
	const expression = h("input", { class: "c1 mono", value: d.rule || "", "aria-label": "Rule expression",
		oninput: (e) => { d.rule = e.target.value; clearSplitPreview(); onChange(); } });
	function append(join) {
		if (!value.value.trim()) return;
		const term = field.value + ":" + JSON.stringify(value.value.trim());
		d.rule = join && (d.rule || "").trim() ? "(" + d.rule.trim() + ") " + join + " " + term : term;
		expression.value = d.rule;
		value.value = "";
		clearSplitPreview();
		onChange();
	}
	return [
		!display && !M.aiEnabled && h("small", {}, "Contextual AI is off. Use Match to add a rule. Descriptions alone won’t sort mail."),
		h("div", { class: "fl" }, h("span", { class: "lb" }, "Match"), field, value,
			h("div", { class: "split-actions" }, btn("Use", () => append(""), "sm"), btn("And", () => append("and"), "sm"), btn("Or", () => append("or"), "sm"))),
		h("div", { class: "fl" }, h("span", { class: "lb" }, display ? "Display rule" : "Rule"), expression),
		h("small", {}, 'Examples include from:@example.org and subject:"family trip".'),
	];
}

const conditionFields = [
	["from", "From address", "name@example.org"],
	["domain", "Sender domain", "example.org"],
	["sender", "Sender contains", "Name or address"],
	["subject", "Subject contains", "Family trip"],
	["to", "To", "family@example.org"],
	["cc", "Cc", "family@example.org"],
	["list", "List ID", "updates.example.org"],
];

function conditionError(field, value) {
	const v = value.trim();
	if (!v) return "";
	const domain = (d) => d.split(".").every((part) => /^[\p{L}\p{Nd}-]{1,63}$/u.test(part) && !part.startsWith("-") && !part.endsWith("-"));
	if (field === "domain" && !domain(v.replace(/^@/, ""))) return "Enter a domain like example.org.";
	if (["from", "to", "cc"].includes(field)) {
		const parts = v.split("@");
		if (parts.length !== 2 || !parts[0] || /[\s<>,]/.test(parts[0]) || !domain(parts[1])) return "Enter a full email address.";
	}
	if (field === "list" && (v.endsWith("@") || /^[@.]+$/.test(v))) return "Enter a list ID.";
	return "";
}

function validConditions() {
	return document.querySelector(".conditions input:invalid")?.reportValidity() !== false;
}

// Only break simple, flat expressions into editable fields. Anything more complex
// stays intact, including parentheses, negation and mixed operators.
function readConditions(rule) {
	const custom = { join: "or", rows: [{ field: "expression", value: rule }] };
	const rows = [];
	let join = "";
	const term = /(from|sender|subject|to|cc|list):("(?:[^"\\]|\\["\\])+"|[^\s()"]+)(?: (or|and) |$)/gy;
	while (term.lastIndex < rule.length) {
		const m = term.exec(rule);
		if (!m || m[3] && (join && join !== m[3] || term.lastIndex === rule.length))
			return custom;
		join = m[3] || join;
		const value = m[2].startsWith('"') ? m[2].slice(1,-1).replace(/\\(["\\])/g, "$1") : m[2];
		if (value !== value.trim() || /[\r\n]/.test(value)) return custom;
		const domain = m[1] === "from" && value.startsWith("@");
		const row = { field: domain ? "domain" : m[1], value: domain ? value.slice(1) : value };
		if (domain && (!row.value || row.value.startsWith("@")) || conditionError(row.field, row.value)) return custom;
		rows.push(row);
	}
	return { join: join || "or", rows };
}

function conditionRule({ join, rows }) {
	const filled = rows.filter((r) => r.value.trim());
	return filled.map(({ field, value }) => {
		if (field === "expression") return filled.length === 1 ? value : "(" + value + ")";
		const v = value.trim();
		const text = field === "domain" ? "@" + v.replace(/^@/, "") : v;
		return (field === "domain" ? "from" : field) + ":" + (/[()\s"\\]/.test(text) ? JSON.stringify(text) : text);
	}).join(" " + join + " ");
}

function conditionEditor(d, key, label) {
	const group = h("div", { class: "conditions", role: "group", "aria-label": label });
	const read = () => d.overrides?.[key] || "";
	let model = readConditions(read());
	function update() {
		const rule = conditionRule(model);
		if (rule) d.overrides = { ...d.overrides, [key]: rule };
		else if (d.overrides) {
			delete d.overrides[key];
			if (!Object.keys(d.overrides).length) delete d.overrides;
		}
		if (!sheet) dirty = true;
		clearSplitPreview();
	}
	function draw() {
		if (!model.rows.length) model.rows.push({ field: "from", value: "" });
		const custom = model.rows.length === 1 && model.rows[0].field === "expression";
		const rows = model.rows.map((row, i) => {
			const prefix = label + " " + (i + 1);
			const remove = btn("Remove", () => {
				model.rows.splice(i, 1);
				update();
				draw();
			}, "sm");
			remove.setAttribute("aria-label", "Remove " + prefix);
			const edit = (e) => {
				row.value = e.target.value;
				e.target.setCustomValidity(conditionError(row.field, row.value));
				update();
				if (custom) group.querySelector(".switch-mode").disabled = readConditions(read()).rows[0]?.field === "expression";
			};
			if (row.field === "expression") return h("div", { class: "condition" },
				h("textarea", { class: "mono", "aria-label": prefix + " expression", value: row.value, maxlength: "2048", spellcheck: "false", oninput: edit }), remove);
			const value = h("input", { "aria-label": prefix + " value", value: row.value, autocapitalize: "off", spellcheck: "false", oninput: edit,
				placeholder: conditionFields.find(([key]) => key === row.field)[2] });
			const field = h("select", { "aria-label": prefix + " field", onchange: (e) => {
				row.field = e.target.value;
				value.placeholder = conditionFields.find(([key]) => key === row.field)[2];
				value.setCustomValidity(conditionError(row.field, row.value));
				update();
			} }, conditionFields.map(([k, name]) => h("option", { value: k, selected: row.field === k }, name)));
			return h("div", { class: "condition" }, field, value, model.rows.length > 1 && remove);
		});
		group.replaceChildren(h("div", { class: "condition-head" }, h("b", {}, label),
			model.rows.length > 1 && h("select", { "aria-label": label + " matching", onchange: (e) => { model.join = e.target.value; update(); } },
				h("option", { value: "or", selected: model.join === "or" }, "Match any"),
				h("option", { value: "and", selected: model.join === "and" }, "Match all")),
			btn("Add condition", () => { model.rows.push({ field: "from", value: "" }); draw(); group.querySelector(".condition:last-child input").focus(); }, "sm"),
			btn(custom ? "Use fields" : "Edit expression", () => {
				if (!validConditions()) return;
				model = custom ? readConditions(read()) : { join: "or", rows: [{ field: "expression", value: read() }] };
				draw();
			}, "sm switch-mode", custom && readConditions(read()).rows[0]?.field === "expression")),
			...rows);
	}
	draw();
	return group;
}

function sortingRules(d) {
	return [
		h("div", { class: "sh" }, "Sorting rules"),
		h("p", { class: "m" }, "Rules run before the model. Never include wins within this split. Important still takes priority in your inbox."),
		conditionEditor(d, "always", "Always include"),
		conditionEditor(d, "never", "Never include"),
		h("div", { class: "sh" }, "Model guidance"),
		!M.aiEnabled && h("p", { class: "m" }, "Descriptions apply when contextual AI is on."),
	];
}

async function saveSetting(key, settingId, value) {
	if (settingId) {
		await jmap("Setting/set", { update: { [settingId]: { value } } });
		return settingId;
	}
	const q = await jmap("Setting/query", { filter: { key } });
	if (q.ids && q.ids.length) {
		await jmap("Setting/set", { update: { [q.ids[0]]: { value } } });
		return q.ids[0];
	}
	const res = await jmap("Setting/set", { create: { s: { key, value } } });
	return res.created?.s?.id || null;
}

function isoToLocalInput(iso) {
	if (!iso) return "";
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "";
	const pad = (n) => String(n).padStart(2, "0");
	return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes());
}
function localInputToIso(val) {
	if (!val) return null;
	const d = new Date(val);
	if (Number.isNaN(d.getTime())) return null;
	return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}
function oauthAgeDays(a) {
	const ref = a.lastOkAt || a.createdAt;
	if (!ref) return null;
	const ms = Date.parse(ref);
	if (Number.isNaN(ms)) return null;
	return Math.max(0, Math.floor((Date.now() - ms) / 86400000));
}

function splitView(s) {
	if (!splitDraft || splitDraft.id !== s.id) {
		splitDraft = JSON.parse(JSON.stringify(s));
		splitDraftState = M.settingState;
	}
	const conflict = splitDraftState !== M.settingState;
	const d = splitDraft;
	const markDirty = () => { dirty = true; clearSplitPreview(); };
	const fl = (label, ...ctl) => h("div", { class: "fl" }, h("span", { class: "lb" }, label), ctl);
	const merged = () => M.splits.map((x) => x.id === d.id ? d : x);
	const pres = [["tab", "Tab"], ["stack", "Stack"], ["list", "List"], ["hidden", "Hidden"]];
	const isCat = d.kind === "category";
	return {
		back: ["#mail/sorting", "Sorting"],
		title: d.name || "Split",
		actions: [
			previewControls(merged),
			undoSplitButton(),
			conflict && btn("Reload settings", () => { splitDraft = null; dirty = false; clearSplitPreview(); err = ""; render(); }),

			btn("Save", () => validConditions() && act(async () => {
				if (d.overrides && !d.overrides.always && !d.overrides.never) delete d.overrides;
				await saveSplits(merged(), splitDraftState);
				splitDraft = null;
				dirty = false;
				notice = "Saved " + d.name;
			}), "pri", conflict),
		],
		body: [
			conflict && h("p", { class: "err" }, "Settings changed elsewhere. Copy your edits before reloading."),
			fl("Enabled", tg(d.enabled !== false, "Enable this split", () => { d.enabled = d.enabled === false; markDirty(); render(); })),
			fl("Name", h("input", { class: "c1", value: d.name, maxlength: "80", "aria-label": "Split name", oninput: (e) => { d.name = e.target.value; markDirty(); } })),
			isCat ? sortingRules(d) : ruleEditor(d, markDirty),
			isCat && fl("What goes here", h("textarea", { class: "c1", value: d.description || "", maxlength: "600", placeholder: "Describe in plain English what emails belong in this split", "aria-label": "What goes here", oninput: (e) => { d.description = e.target.value; markDirty(); } })),
			isCat && fl("Keep out", h("textarea", { class: "c1", value: d.exclude || "", maxlength: "400", placeholder: "Optional: what should stay out of this split", "aria-label": "Keep out", oninput: (e) => { d.exclude = e.target.value; markDirty(); } })),
			isCat && h("div", { class: "sh" }, "Priority and protection"),
			isCat && fl("Default importance", seg([["normal", "Normal"], ["low", "Low"]], d.defaultImportance || "normal", (v) => { d.defaultImportance = v; markDirty(); render(); }, "Default importance")),
			isCat && fl("Promote urgent", tg(d.allowActionRequired !== false, "Promote action-required emails to Important", () => { d.allowActionRequired = !(d.allowActionRequired !== false); markDirty(); render(); }), h("small", {}, "Action-required mail can surface in Important")),
			isCat && fl("Protect routing", tg(d.protectFromRouting !== false, "Protect from auto-routing", () => { d.protectFromRouting = !(d.protectFromRouting !== false); markDirty(); render(); }), h("small", {}, "Never auto-forward or auto-dispose")),
			h("div", { class: "sh" }, "Display"),
			isCat && fl("Exclusive", tg(d.onlyHere, "Prefer over nonexclusive matches", () => { d.onlyHere = !d.onlyHere; markDirty(); render(); }), h("small", {}, "Hide other nonexclusive category matches")),
			fl("Mac", seg(pres, d.mac, (v) => { d.mac = v; markDirty(); render(); }, "Mac presentation")),
			fl("iPhone", seg(pres, d.iPhone, (v) => { d.iPhone = v; markDirty(); render(); }, "iPhone presentation")),
			isCat && h("details", { class: "ov" },
				h("summary", {}, "Advanced display rule"),
				h("p", { class: "m" }, "Controls which threads appear here. Keep the category mapping to see mail sorted into this split."),
				ruleEditor(d, markDirty, true)),
			isCat && [
				h("div", { class: "sh", style: { display: "flex", alignItems: "center", justifyContent: "space-between" } },
					"Rollups",
					btn("Add rollup", () => { sheet = { kind: "rollup", index: -1, id: "", name: "", groupLabel: "", description: "", rule: "", enabled: true }; render(); }, "sm", (d.rollups || []).length >= 25)),
				(d.rollups || []).length === 0 ? h("div", { class: "r m" }, "No rollups") : (d.rollups || []).map((r, idx) => h("div", { class: "r" },
					h("span", { class: "c1 cut" }, h("b", {}, r.name), r.groupLabel ? [" ", h("small", {}, r.groupLabel)] : null,
						h("div", { class: "m cut" }, r.description || r.rule || "")),
					btn("Up", () => { d.rollups.splice(idx - 1, 0, d.rollups.splice(idx, 1)[0]); markDirty(); render(); }, "sm", idx === 0),
					btn("Down", () => { d.rollups.splice(idx + 1, 0, d.rollups.splice(idx, 1)[0]); markDirty(); render(); }, "sm", idx === d.rollups.length - 1),
					btn("Duplicate", () => {
						d.rollups.splice(idx + 1, 0, { ...r, id: splitSlug(r.name, d.rollups), name: r.name.slice(0, 75) + " copy" });
						markDirty();
						render();
					}, "sm", d.rollups.length >= 25),
					tg(!!r.enabled, "Enable " + r.name, () => { r.enabled = !r.enabled; markDirty(); render(); }),
					btn("Edit", () => { sheet = { kind: "rollup", index: idx, id: r.id, name: r.name, groupLabel: r.groupLabel || "", description: r.description || "", rule: r.rule || "", enabled: !!r.enabled }; render(); }, "sm"),
					btn("Remove", () => { d.rollups.splice(idx, 1); markDirty(); render(); }, "sm"))),
			],
			d.id !== "important" && h("div", { class: "r" },
				armed("Delete split", "Delete " + d.name + " now", async () => {
					const next = M.splits.filter((x) => x.id !== d.id);
					await saveSplits(next, splitDraftState);
					splitDraft = null;
					dirty = false;
					go("#mail/sorting");
				})),
			previewBlock(merged()),
		],
	};
}

const row = (href, name, value) => h("a", { class: "r", href }, h("span", { class: "c1" }, name), h("small", {}, value), icon("next"));
const hint = (text) => h("div", { class: "r m" }, text);
const permissionsLink = () => S.household && row("/admin/account/", "App passwords & permissions", "Devices and agent keys");
const unavailable = (feature) => S.operator
	? row("/admin/server/#integrations", feature + " is off", "Review server settings")
	: hint("Ask a server admin to enable " + feature.toLowerCase() + ".");

const enrollmentHash = "#access/sign-ins/enroll";
const resumeEnrollment = "/enroll?resume";
let registeringPasskey = false;
function passkeyForm(enroll = false) {
	const name = h("input", { placeholder: "Passkey name (optional)", maxlength: "64", "aria-label": "Passkey name" });
	const add = btn("Add passkey", async () => {
		if (registeringPasskey) return;
		registeringPasskey = true;
		add.disabled = true;
		notice = "";
		let resume = false;
		try {
			await act(async () => {
				await addPasskey(name.value);
				if (!add.isConnected) return;
				notice = "Passkey added.";
				resume = enroll;
			});
			// Never redirect someone who left setup while the browser prompt was open.
			if (resume && !err && S.passkeys.length && location.hash === enrollmentHash)
				location.replace(resumeEnrollment);
		} finally {
			registeringPasskey = false;
			add.disabled = false;
		}
	}, S.passkeys.length ? "" : "pri");
	return h("div", { class: "r" }, name, add);
}

function enrollmentView() {
	if (!S.devices) return { title: "Connect this device", body: unavailable("Device enrollment") };
	if (S.passkeys.length) return { title: "Connect this device", body: [
		h("p", { class: "m" }, "Review the device before you approve it."),
		h("a", { class: "btn pri", href: resumeEnrollment }, "Continue sign-in"),
	] };
	return { title: "Add a passkey", body: [
		h("p", { class: "m" }, "Next, use your passkey to approve this device."),
		passkeyForm(true),
	] };
}

function appsView() {
	const invite = S.appLinks?.testFlight;
	const source = S.appLinks?.source;
	const url = location.origin;
	const link = (href, text, cls) => h("a", { href, class: cls, target: "_blank", rel: "noopener noreferrer" }, text);
	const integrations = () => h("a", { href: "/admin/server/#integrations" }, "Server → Integrations");
	return { title: "Courier for iPhone and Mac", body: [
		h("div", { class: "apps" },
			h("section", { class: "app-connect panel" },
				h("div", { class: "connect-copy" },
					h("h2", {}, "Connect to this server"),
					!S.devices && (S.household ? (S.operator
						? h("p", {}, "Finish device enrollment setup in ", integrations(), ". Check the device policy and Access provisioning token.")
						: h("p", {}, "Ask a server admin to enable device enrollment."))
						: h("p", {}, "Scan the code on iPhone or enter this address in Courier to connect.")),
					S.devices && h("p", {}, "In Courier, scan the code on iPhone or enter this address on either device."),
					h("div", { class: "server-address" }, h("code", {}, url), copyBtn(url, "server address")),
					S.devices && h("p", { class: "cut" }, "Check the hostname and sign in through Access as ", h("b", {}, S.who), ". Then choose Allow with passkey."),
					(S.devices || !S.household) && !S.passkeys.length && h("p", {}, "Add a passkey here or during sign-in."),
					(S.devices || !S.household) && !S.passkeys.length && passkeyForm(),
					S.shared && h("p", {}, "Your ", h("a", { href: "/admin/activity/" }, "shared inboxes"), " appear automatically."),
					h("details", { class: "app-tips", open: !!document.querySelector(".app-tips[open]") },
						h("summary", {}, S.shared ? "Notifications and shared inboxes" : "Notifications"),
						h("p", {}, "Relay and shared inbox alerts start off. Turn them on per mailbox in Settings → Notifications."),
						S.shared && h("p", {}, "Each shared inbox appears as one split. Customize it in Settings → Splits → Shared inboxes."))),
				(S.devices || !S.household) && url.startsWith("https://") && h("img", { src: "/admin/server-qr.svg", width: 195, height: 195, alt: "Scan this server address with Courier on iPhone" })),
			h("p", { class: "intro" }, "Both builds sync directly with your server. Requires iOS 26+ or macOS 26+."),
			h("section", { class: "build panel" },
				h("h2", {}, "TestFlight"),
				h("p", {}, "Install Courier and get updates through TestFlight."),
				h("p", {}, h("b", {}, "Full notifications"), S.pushRoutes?.relay ? " use Courier’s relay." : " need a relay connection. This server has none configured.", " Your device decrypts the alert. The relay sees the server, device token, identifiers, timing, size and priority."),
				h("div", { class: "build-actions" },
					invite ? link(invite, "Join on TestFlight", "btn pri") : h("span", { class: "tag" }, "No invite available yet"),
					!invite && link("https://developer.apple.com/testflight/", "About TestFlight"))),
			h("section", { class: "build panel" },
				h("h2", {}, "Build your own"),
				h("p", {}, "Sign and distribute the apps with your Apple developer account. You handle updates."),
				h("p", {}, h("b", {}, S.pushRoutes?.direct ? "Direct notifications configured." : "Direct notifications not configured."), " Your server encrypts alert details for the device and sends them to Apple with your own push keys."),
				h("div", { class: "build-actions" },
					link(source || "https://github.com/alexlmiller/courier-apps#self-builds", "View source on GitHub", "btn")),
				h("details", { class: "build-guide", open: !!document.querySelector(".build-guide[open]") },
					h("summary", {}, "Build and deploy"),
					h("ol", {},
						h("li", {}, "Clone the repo on a Mac with Xcode 26 or later and Node 22. See the README’s Self builds section for signing details."),
						h("li", {}, "Set COURIER_BUNDLE_ID and COURIER_TEAM_ID for your Apple team. Provision both apps, the Mac service extension and the two iPhone extensions. Use the README’s Notifications and signing profile settings with COURIER_REQUIRE_PUSH=1 to check notification support."),
						h("li", {}, S.operator
							? ["Check your base bundle ID in ", integrations(), ". Approve it with --devices --app-id during installation. For an existing server, review COURIER_CALLBACK_SCHEMES in the installation guide."]
							: "Ask a server admin to approve your base bundle ID for enrollment."),
						h("li", {}, "Run the checks, build the Mac app and install on a paired iPhone. Replace the device name.",
							h("pre", { class: "code" }, 'make check\nscripts/build-mac-app.sh\nscripts/build-ios-app.sh --device "My iPhone"'),
							"Open the app at the path printed by the Mac script. For other devices, follow ", link("https://developer.apple.com/documentation/xcode/distributing-your-app-for-beta-testing-and-releases", "Apple’s distribution guide"), "."),
						h("li", {}, "Have a server admin set the Apple push key, key ID and team ID in Server → Integrations. Use your signing team’s credentials. If needed, allow the app ID under Settings → Mailbox → Notification Apps."),
						h("li", {}, "Connect the app, allow notifications and test with a new message on a real device. Development builds use the APNs sandbox.")))),
			S.operator && h("a", { class: "edit-links", href: "/admin/server/#apps" }, "Manage app links for this server"))
	] };
}

const VIEWS = {
	"apps/": appsView,
	"home/": () => {
		const bad = problems();
		const deviceCount = S.grants.filter((g) => g.kind === "device").length;
		const agents = A.keys.length + A.signIns.length + S.grants.length - deviceCount;
		const item = (href, label, detail) => h("a", { href },
			h("span", {}, label), h("small", {}, String(detail)), icon("next"));
		const group = (type, title, ...items) => h("section", { class: "panel shortcut" },
			h("h2", {}, h("span", { class: "tile " + type }, icon(type)), title), items);
		return { title: "My account",
			actions: [
				h("a", { class: "btn", href: "#apps" }, icon("apps"), "Get the apps"),
				h("a", { class: "btn pri", href: "/webmail/" }, icon("mail"), "Open mail")],
			body: [
				bad.length > 0 && h("section", { class: "panel attention" }, h("h2", {}, icon("alert"), "Needs attention"),
					bad.map((b) => h("a", { href: b[2] }, b[1], icon("next")))),
				h("div", { class: "overview" },
					group("mail", "Mail",
						item("#mail/addresses", "Sending addresses & signatures", MAIL.sendAs.length),
						item("#mail/sorting", "Splits", M.splits.filter((s) => s.enabled !== false).length + " enabled"),
						item("#mail/spam-alerts", "Spam & alerts", SPAM_RULES.length + " rules"),
						item("#mail/vacation", "Vacation responder", MAIL.vacation?.isEnabled ? "On" : "Off")),
					group("calendar", "Calendar",
						item("#calendar/calendars", "Calendars", C.calendars.length),
						item("#calendar/accounts", "Google accounts", C.accounts.length + (C.legacyAccount ? 1 : 0)),
						item("#calendar/sync", "Sync rules", C.rules.filter((r) => r.state === "on").length + " active")),
					group("access", "Security",
						item("#access/sign-ins", "Passkeys", S.passkeys.length),
						item("#access/sign-ins", "Devices", deviceCount),
						item("#access/agents", "Agents", A.signIn === "off" ? "Not installed" : agents)),
					group("connections", "Connections",
						item("/admin/google/", "Google", "Gmail and Calendar"),
						S.household ? item("/admin/account/", "App permissions", "Passwords and keys") : item("#system/health", "Health & backups", HEALTH?.mailboxes?.[0]?.deadJobs ? HEALTH.mailboxes[0].deadJobs + " dead jobs" : "Healthy"),
						S.shared ? item("/admin/activity/", "Shared activity", "View changes") : item("#apps", "Courier apps", "iPhone and Mac"))),
			] };
	},

	"mail/addresses": () => {
		const openServer = (srv) => {
			sheet = srv
				? { kind: "smtpServer", id: srv.id, name: srv.name, host: srv.host, originalHost: srv.host, port: srv.port, username: srv.username, password: "", hasPassword: srv.hasPassword, testing: false, testResult: null }
				: { kind: "smtpServer", id: null, name: "", host: "", originalHost: "", port: 465, username: "", password: "", hasPassword: false, testing: false, testResult: null };
			render();
			const inp = document.querySelector(".sheet input");
			if (inp) inp.focus();
		};
		const setRoute = (addr, target) => act(async () => {
			const next = Object.assign({}, MAIL.smtpRoutes);
			if (target) next[addr] = target;
			else delete next[addr];
			await saveSmtpRoutes(next);
			notice = "Updated " + addr;
		});
		const makePrimary = (addr) => act(async () => {
			const next = [addr].concat(MAIL.sendAs.filter((a) => a !== addr));
			await saveSendAs(next);
			notice = addr + " is now primary";
		});
		const removeAddress = async (addr) => {
			const nextList = MAIL.sendAs.filter((a) => a !== addr);
			await saveSendAs(nextList);
			if (Object.prototype.hasOwnProperty.call(MAIL.smtpRoutes, addr)) {
				const nextRoutes = Object.assign({}, MAIL.smtpRoutes);
				delete nextRoutes[addr];
				await saveSmtpRoutes(nextRoutes);
			}
			notice = "Removed " + addr;
		};
		const serverStatus = (s) => {
			if (!s.hasPassword) return st("Needs password", true);
			if (s.lastTestOk === true) return st("Verified " + ago(s.lastTestAt), "ok");
			if (s.lastTestOk === false) return st(s.lastTestError || "Test failed", true);
			return st("Not tested");
		};
		return {
			actions: [
				!S.household && btn("Add address", () => {
					sheet = { kind: "addAddress", address: "", route: "" };
					render();
					const inp = document.querySelector(".sheet input");
					if (inp) inp.focus();
				}),
				(!S.household || MAIL.sealEnabled) && btn("Add SMTP server", () => openServer(null), "pri", !MAIL.sealEnabled),
			],
			body: [
				S.household && (S.operator ? row("/admin/server/#routing", "Mail routing", "Manage aliases and sending on the server") : hint("Ask a server admin for another address.")),
				!MAIL.sendEnabled && hint(S.household ? "Outgoing mail is off for this server." : "Sending off · SEND_ENABLED"),
				S.household && !S.emailBound && hint("Choose an SMTP server for each sending address."),
				h("div", { class: "sh" }, "Sending addresses"),
				MAIL.sendAs.map((addr, idx) => {
					const cur = MAIL.smtpRoutes[addr] || "";
					const opts = serverChoices(cur);
					const ident = (MAIL.identities || []).find((i) => i.email.toLowerCase() === addr.toLowerCase());
					const hasSig = !!(ident && (ident.textSignature || ident.htmlSignature));
					return h("div", { class: "r" },
						h("span", { class: "c1 cut" },
							h("b", { class: "mono" }, addr),
							idx === 0 && [" ", h("span", { class: "tag hi" }, "Primary")],
							hasSig && [" ", h("span", { class: "tag" }, "Signature")],
							ident?.name && h("small", {}, ident.name)),
						btn("Signature", () => {
							sheet = {
								kind: "signature",
								id: ident?.id || null,
								email: addr,
								name: ident?.name || "",
								textSignature: ident?.textSignature || "",
								htmlSignature: ident?.htmlSignature || "",
							};
							render();
							document.querySelector(".sheet input")?.focus();
						}, "sm"),
						(!S.household || S.emailBound || opts.length > 1) && h("select", { "aria-label": "Sending server for " + addr, onchange: (e) => setRoute(addr, e.target.value) },
							opts.map(([v, label]) => h("option", { value: v, selected: v === cur }, label))),
						idx > 0 && btn("Primary", () => makePrimary(addr), "sm"),
						MAIL.sendAs.length > 1 && armed("Remove", "Remove " + addr, () => removeAddress(addr)));
				}),
				S.household && MAIL.assigned.filter((a) => !MAIL.sendAs.includes(a)).map((addr) =>
					h("div", { class: "r" }, h("span", { class: "c1 cut mono" }, addr),
						btn("Add address", () => act(() => saveSendAs(MAIL.sendAs.concat(addr))), "sm"))),
				h("div", { class: "sh" }, "SMTP servers"),
				!MAIL.sealEnabled && (S.household ? hint("SMTP password storage is unavailable.") : h("a", { class: "r", href: "#system/secrets" }, st("MAIL_SMTP_KEY not set", true))),
				MAIL.servers.length === 0 && MAIL.envServers.length === 0 && h("div", { class: "r m" }, "No SMTP servers"),
				MAIL.servers.map((s) => h("div", { class: "r" },
					h("span", { class: "c1 cut" },
						h("b", {}, s.name), " ",
						h("small", {}, s.addressesCount === 1 ? "1 address" : s.addressesCount + " addresses"),
						h("div", { class: "m mono cut" }, s.host + ":" + s.port + " · " + s.username)),
					serverStatus(s),
					(!S.household || MAIL.sealEnabled) && btn("Test", () => act(async () => {
						const res = await call("POST", "/admin/api/smtp-servers/" + encodeURIComponent(s.id) + "/test", {});
						if (res.ok) notice = s.name + ": connected and authenticated";
						else throw new Error(s.name + ": " + (res.error || "connection failed"));
					}), "sm", !s.hasPassword || !MAIL.sealEnabled),
					(!S.household || MAIL.sealEnabled) && btn("Edit", () => openServer(s), "sm"),
					s.addressesCount === 0 && armed("Delete", "Delete " + s.name, async () => {
						await call("DELETE", "/admin/api/smtp-servers/" + encodeURIComponent(s.id));
						notice = "Deleted " + s.name;
					}))),
				MAIL.envServers.map((e) => h("div", { class: "r" },
					h("span", { class: "c1 cut" },
						h("b", { class: "mono" }, e.name), " ",
						h("small", {}, "Server secret · " + (e.addressesCount === 1 ? "1 address" : e.addressesCount + " addresses")),
						e.host && h("div", { class: "m mono cut" }, e.host + ":" + e.port + " · " + e.username)),
					e.error ? st(e.error, true) : st("Worker secret", "ok"))),
			],
		};
	},

	"mail/sorting": (id) => {
		const found = id && M.splits.find((s) => s.id === id);
		if (found) return splitView(found);
		const move = (idx, delta) => act(async () => {
			const next = M.splits.slice();
			const target = idx + delta;
			if (target < 0 || target >= next.length) return;
			const item = next.splice(idx, 1)[0];
			next.splice(target, 0, item);
			await saveSplits(next);
		});
		return {
			actions: [
				previewControls(() => M.splits),
				undoSplitButton(),
				armed("Re-sort Inbox", "Reclassify all Inbox mail", async () => {
					const res = await jmap("Triage/retriage", { force: true, contextual: M.aiEnabled });
					notice = res.queued ? "Re-sorting Inbox in background" : "Re-sort already running";
				}),
				btn("New split", () => { sheet = { kind: "newSplit", name: "", description: "", exclude: "" }; render(); const inp = document.querySelector(".sheet input"); if (inp) inp.focus(); }, "pri", M.splits.length >= 25),
			],
			body: [
				M.unknownForwards > 0 && h("div", { class: "sh", style: { display: "flex", alignItems: "center", justifyContent: "space-between" } },
					"Unconfirmed forwards (" + M.unknownForwards + ")",
					armed("Dismiss all", "Dismiss all " + M.unknownForwards + " forwards", () => call("POST", "/admin/api/forwards/dismiss", { all: true }))),
				M.unknownForwards > 0 && h("p", { class: "m" }, "Check the destination before sending again."),
				M.forwards.map((f) => h("div", {class:"r"},
					h("div", {class:"c1"}, h("b",{},f.subject || "(no subject)"),
						h("div",{},(f.sender || "(unknown sender)") + " → " + f.destination),
						h("small",{},f.ruleId + " · " + new Date(f.at).toLocaleString() + " · " + f.emailId)),
					armed("Dismiss", "Dismiss without resending", () => call("POST","/admin/api/forwards/dismiss",{emailId:f.emailId,ruleId:f.ruleId,destination:f.destination,at:f.at})))),
				h("div", { class: "sh" }, "Splits"),
				h("p", { class: "m" }, "Courier checks enabled splits in order. The first matching Always include rule wins. Save for new mail or use Re-sort Inbox for existing mail."),
				(M.presets || []).filter((p) => !M.splits.some((s) => s.id === p.id)).map((p) =>
					btn("Add " + p.name, () => act(() => saveSplits(M.splits.concat([p]))), "sm", M.splits.length >= 25)),
				M.splits.map((s, idx) => h("div", { class: "r split-line" },
					tg(s.enabled !== false, s.name, () => act(() => saveSplits(M.splits.map((x) => x === s ? { ...s, enabled: s.enabled === false } : x)))),
					h("a", { class: "c1 split-info", href: "#mail/sorting/" + encodeURIComponent(s.id) },
						h("b", {}, s.name),
						(s.overrides?.always?.trim() || s.overrides?.never?.trim()) && h("span", { class: "tag hi" }, "Rules"),
						s.mac === "hidden" && s.iPhone === "hidden" && h("span", { class: "tag" }, "Hidden on both devices"),
						s.rollups && s.rollups.length ? [" ", h("span", { class: "tag" }, s.rollups.length + (s.rollups.length === 1 ? " rollup" : " rollups"))] : null,
						s.description && h("div", { class: "m cut" }, s.description)),
					h("div", { class: "split-actions", role: "group", "aria-label": s.name },
					s.kind === "category" && btn("Duplicate", () => act(async () => {
						const id = splitSlug(s.name, M.splits);
						const rule = s.rule === "category:" + s.id ? "category:" + id : s.rule;
						await saveSplits(M.splits.concat([{ ...s, id, rule, name: s.name.slice(0, 75) + " copy", enabled: false }]));
						go("#mail/sorting/" + id);
					}), "sm", M.splits.length >= 25),
					btn("Up", () => move(idx, -1), "sm", idx === 0),
					btn("Down", () => move(idx, 1), "sm", idx === M.splits.length - 1)))),
				h("div", { class: "r" }, h("b", {}, "Other"), h("small", {}, "Everything outside Important and your visible splits on this device.")),
				previewBlock(M.splits),
				h("div", { class: "sh" }, "Sorting preferences"),
				h("div", { class: "r" },
					st(M.aiEnabled ? "Contextual AI on · " + M.model : "Contextual AI off", M.aiEnabled ? "ok" : null),
					h("span", { class: "c1" }),
					h("small", {}, M.dailyBudgetUsed + " decision attempts today · " + M.splitsVersion)),
				domainExclusions(),
				h("div", { class: "fl" },
					h("span", { class: "lb" }, "Marketing digest"),
					(() => {
						const sel = h("select", { "aria-label": "Marketing digest UTC hour" },
							Array.from({ length: 24 }, (_, hr) => h("option", { value: String(hr), selected: hr === (M.digestHourUtc ?? 15) },
								String(hr).padStart(2, "0") + ":00 UTC")));
						return [sel, btn("Save hour", () => act(async () => {
							await saveSetting("triage.marketingDigestHourUtc", M.digestHourSettingId, Number(sel.value));
							notice = "Updated marketing digest hour";
						}), "sm")];
					})()),
				M.aiAvailable && h("div", { class: "r" },
					h("div", { class: "c1" }, "Hosted processing",
						h("div", { class: "m" }, "Allow Workers AI to process eligible addresses, subjects, message excerpts and past corrections for sorting, previews, embeddings and digests. Exclusions cover participants and their subdomains.")),
					M.aiEnabled ? btn("Turn off", () => act(() => saveHostedProcessing(false)), "sm")
						: armed("Turn on", "Allow hosted processing", () => saveHostedProcessing(true))),
				M.aiEnabled && Object.entries(M.aiStatus || {}).map(([task, status]) => h("p", { class: "m" },
					task + " · " + status.model + " · " + (status.lastSuccess ? "Last success " + new Date(status.lastSuccess).toLocaleString() : "No successful response recorded") +
					(status.lastFailure && status.lastFailure >= (status.lastSuccess || 0) ? " · Latest attempt failed at " + new Date(status.lastFailure).toLocaleString() : ""))),
				M.aiEnabled && M.aiBudgetPaused && h("p", { class: "m" }, "Cloudflare AI spending limit reached. Pending Inbox decisions resume after midnight UTC."),
				M.aiEnabled && h("p", { class: "m" }, "Sorting prompts include relationship signals and up to 1,500 body characters. Previews count toward today’s budget."),
				h("div", { class: "sh" }, "Recent classifications"),
				M.recent.length === 0 ? h("div", { class: "r m" }, "No classified emails yet") : M.recent.slice(0, 25).map((r) => h("div", { class: "r" },
					h("div", { class: "c1 cut" },
						h("div", { class: "cut" }, h("b", {}, r.subject || "(no subject)")),
						h("small", {}, r.from, " · ", r.reason)),
					h("span", { class: "tag" }, r.category),
					r.rollupId && h("span", { class: "tag" }, r.rollupId),
					r.importance === "high" && h("span", { class: "tag hi" }, "Important"),
					r.aiConfidence != null && h("small", {}, Math.round(r.aiConfidence * 100) + "%"))),
			],
		};
	},

	"mail/spam-alerts": () => {
		const spamSender = h("input", { class: "c1 mono", placeholder: "sender@example.org or @domain.com", "aria-label": "Spam rule sender" });
		const spamVerdict = h("select", { "aria-label": "Spam verdict" },
			h("option", { value: "junk" }, "Block (Junk)"),
			h("option", { value: "notjunk" }, "Allow (Never junk)"));
		const retentionInput = h("input", { type: "number", min: "0", max: "3650", value: String(MAIL.spamRetentionDays ?? 30), style: { width: "110px" }, "aria-label": "Junk retention days" });
		const alertSender = h("input", { class: "c1 mono", placeholder: "vip@example.org or @domain.com", "aria-label": "Alert override sender" });
		const alertMode = h("select", { "aria-label": "Alert override mode" },
			h("option", { value: "alert" }, "VIP (Always alert)"),
			h("option", { value: "quiet" }, "Muted (No alert)"));
		const overrides = Object.entries(MAIL.senderOverrides || {}).sort(([a], [b]) => a.localeCompare(b));
		const rules = MAIL.routingRules || [];
		const openRoutingRule = (rule, idx) => {
			sheet = rule
				? {
						kind: "routingRule",
						index: idx,
						id: rule.id,
						name: rule.name,
						enabled: rule.enabled !== false,
						from: (rule.from || []).join(", "),
						to: (rule.to || []).join(", "),
						excludeFrom: (rule.excludeFrom || []).join(", "),
						categories: (rule.categories || []).join(", "),
						onlyNewsletters: rule.onlyNewsletters !== false,
						forwardTo: rule.forwardTo || "",
						dispose: rule.dispose || "keep",
					}
				: {
						kind: "routingRule",
						index: -1,
						id: "",
						name: "",
						enabled: true,
						from: "",
						to: "",
						excludeFrom: "",
						categories: "newsletter",
						onlyNewsletters: true,
						forwardTo: "",
						dispose: "keep",
					};
			render();
			document.querySelector(".sheet input")?.focus();
		};
		return {
			actions: [btn("New routing rule", () => openRoutingRule(null, -1), "pri")],
			body: [
				h("div", { class: "sh" }, "Spam filtering"),
				h("div", { class: "fl" },
					h("span", { class: "lb" }, "Hybrid spam filter"),
					tg(MAIL.hybridSpam !== false, "Enable hybrid spam filter", () => act(async () => {
						await saveSetting("server.hybridSpam", MAIL.hybridSpamSettingId, MAIL.hybridSpam === false);
						notice = MAIL.hybridSpam === false ? "Hybrid spam filter enabled" : "Hybrid spam filter disabled";
					})),
					h("small", {}, "Combines local mailbox learning with structural spam signals.")),
				h("div", { class: "fl" },
					h("span", { class: "lb" }, "Junk retention"),
					retentionInput,
					h("small", {}, "days (0 keeps Junk forever)"),
					btn("Save", () => act(async () => {
						const days = Math.max(0, Math.min(3650, Math.floor(Number(retentionInput.value))));
						await saveSetting("spam.retentionDays", MAIL.spamRetentionSettingId, days);
						notice = days === 0 ? "Junk auto-delete turned off" : "Junk deleted after " + days + " days";
					}), "sm")),
				h("div", { class: "sh" }, "Allow & block list"),
				h("div", { class: "r" },
					spamSender,
					spamVerdict,
					btn("Add rule", () => act(async () => {
						const sender = spamSender.value.trim().toLowerCase();
						if (!sender) throw new Error("Enter an email address or @domain");
						await jmap("SpamRule/set", { create: { r: { sender, verdict: spamVerdict.value } } });
						notice = "Saved rule for " + sender;
					}), "sm pri")),
				SPAM_RULES.length === 0 && h("div", { class: "r m" }, "No custom allow or block rules yet."),
				SPAM_RULES.map((r) => h("div", { class: "r" },
					h("span", { class: "c1 cut mono" }, r.sender),
					h("span", { class: "tag" + (r.verdict === "notjunk" ? " hi" : " chg") }, r.verdict === "notjunk" ? "Allow" : "Block"),
					armed("Remove", "Remove " + r.sender, () => jmap("SpamRule/set", { destroy: [r.id] })))),
				h("div", { class: "sh" }, "VIP & muted sender alerts"),
				h("p", { class: "m" }, "Always notify for VIP senders, or silence alerts from specific addresses or domains."),
				h("div", { class: "r" },
					alertSender,
					alertMode,
					btn("Add override", () => act(async () => {
						const key = alertSender.value.trim().toLowerCase();
						if (!key || !/^(@[a-z0-9.-]+|[^\s@]+@[^\s@]+)$/.test(key)) throw new Error("Enter an address or @domain");
						const next = Object.assign({}, MAIL.senderOverrides || {});
						next[key] = alertMode.value;
						await saveSetting("alerts.senderOverrides", MAIL.senderOverridesSettingId, next);
						notice = "Updated alert override for " + key;
					}), "sm pri")),
				overrides.length === 0 && h("div", { class: "r m" }, "No VIP or muted overrides yet."),
				overrides.map(([sender, mode]) => h("div", { class: "r" },
					h("span", { class: "c1 cut mono" }, sender),
					h("span", { class: "tag" + (mode === "alert" ? " hi" : "") }, mode === "alert" ? "VIP · Always alert" : "Muted"),
					armed("Remove", "Remove " + sender, async () => {
						const next = Object.assign({}, MAIL.senderOverrides || {});
						delete next[sender];
						await saveSetting("alerts.senderOverrides", MAIL.senderOverridesSettingId, next);
						notice = "Removed alert override for " + sender;
					}))),
				h("div", { class: "sh" }, "Inbound routing rules"),
				h("p", { class: "m" }, "Forward matching newsletters or dispose of them automatically. Login codes, receipts, and Important mail stay protected."),
				rules.length === 0 && h("div", { class: "r m" }, "No inbound routing rules configured."),
				rules.map((rule, idx) => h("div", { class: "r" },
					tg(rule.enabled !== false, "Enable " + rule.name, () => act(async () => {
						const next = rules.map((x, i) => i === idx ? { ...x, enabled: x.enabled === false } : x);
						await saveSetting("server.routingRules", MAIL.routingRulesSettingId, next);
						notice = (rule.enabled === false ? "Enabled " : "Paused ") + rule.name;
					})),
					h("span", { class: "c1 cut" },
						h("b", {}, rule.name),
						h("small", {}, [
							rule.from?.length && "from: " + rule.from.join(", "),
							rule.to?.length && "to: " + rule.to.join(", "),
							rule.categories?.length && "categories: " + rule.categories.join(", "),
							rule.forwardTo && "→ " + rule.forwardTo,
							"dispose: " + rule.dispose,
						].filter(Boolean).join(" · "))),
					btn("Edit", () => openRoutingRule(rule, idx), "sm"),
					armed("Delete", "Delete " + rule.name, async () => {
						const next = rules.filter((_, i) => i !== idx);
						await saveSetting("server.routingRules", MAIL.routingRulesSettingId, next);
						notice = "Deleted " + rule.name;
					}))),
				h("div", { class: "sh", style: { display: "flex", alignItems: "center", justifyContent: "space-between" } },
					"Unconfirmed forwards" + (MAIL.unknownForwards ? " (" + MAIL.unknownForwards + ")" : ""),
					MAIL.unknownForwards > 0 && armed("Dismiss all", "Dismiss all " + MAIL.unknownForwards + " forwards", () => call("POST", "/admin/api/forwards/dismiss", { all: true }))),
				MAIL.unknownForwards === 0 && h("div", { class: "r m" }, "No unconfirmed forwards."),
				(MAIL.forwards || []).map((f) => h("div", { class: "r" },
					h("div", { class: "c1" }, h("b", {}, f.subject || "(no subject)"),
						h("div", {}, (f.sender || "(unknown sender)") + " → " + f.destination),
						h("small", {}, f.ruleId + " · " + new Date(f.at).toLocaleString() + " · " + f.emailId)),
					armed("Dismiss", "Dismiss without resending", () => call("POST", "/admin/api/forwards/dismiss", { emailId: f.emailId, ruleId: f.ruleId, destination: f.destination, at: f.at })))),
			],
		};
	},

	"mail/vacation": () => {
		if (!vacationDraft) {
			const v = MAIL.vacation || { isEnabled: false, fromDate: null, toDate: null, subject: null, textBody: null, htmlBody: null };
			vacationDraft = {
				isEnabled: !!v.isEnabled,
				fromLocal: isoToLocalInput(v.fromDate),
				toLocal: isoToLocalInput(v.toDate),
				subject: v.subject || "",
				textBody: v.textBody || "",
				htmlBody: v.htmlBody || "",
			};
		}
		const d = vacationDraft;
		const save = () => act(async () => {
			if (d.isEnabled && !d.textBody.trim() && !d.htmlBody.trim()) {
				throw new Error("Enter a message before turning on the vacation responder.");
			}
			const fromDate = localInputToIso(d.fromLocal);
			const toDate = localInputToIso(d.toLocal);
			if (fromDate && toDate && Date.parse(fromDate) > Date.parse(toDate)) {
				throw new Error("Start date must be before end date.");
			}
			await jmap("VacationResponse/set", {
				update: {
					singleton: {
						isEnabled: !!d.isEnabled,
						fromDate,
						toDate,
						subject: d.subject.trim() ? d.subject.trim() : null,
						textBody: d.textBody.trim() ? d.textBody : null,
						htmlBody: d.htmlBody.trim() ? d.htmlBody : null,
					},
				},
			});
			vacationDraft = null;
			notice = d.isEnabled ? "Vacation responder saved and enabled" : "Vacation responder saved";
		});
		return {
			actions: [btn("Save vacation reply", save, "pri")],
			body: [
				!MAIL.sendEnabled && hint(S.household ? "Outgoing mail is off for this server; auto-replies won’t send until enabled." : "Sending is off (SEND_ENABLED); auto-replies won’t send until enabled."),
				h("div", { class: "fl" },
					h("span", { class: "lb" }, "Auto-reply"),
					tg(d.isEnabled, "Enable vacation responder", () => { d.isEnabled = !d.isEnabled; dirty = true; render(); }),
					st(d.isEnabled ? "Enabled" : "Off", d.isEnabled ? "ok" : null)),
				h("div", { class: "fl" },
					h("span", { class: "lb" }, "Starts (optional)"),
					h("input", { type: "datetime-local", value: d.fromLocal, "aria-label": "Start date and time", oninput: (e) => { d.fromLocal = e.target.value; dirty = true; } }),
					h("small", {}, "Leave blank to start immediately.")),
				h("div", { class: "fl" },
					h("span", { class: "lb" }, "Ends (optional)"),
					h("input", { type: "datetime-local", value: d.toLocal, "aria-label": "End date and time", oninput: (e) => { d.toLocal = e.target.value; dirty = true; } }),
					h("small", {}, "Leave blank until turned off manually.")),
				h("div", { class: "fl" },
					h("span", { class: "lb" }, "Subject"),
					h("input", { class: "c1", value: d.subject, maxlength: "500", placeholder: "Out of office (optional; defaults to Re: original subject)", "aria-label": "Vacation subject", oninput: (e) => { d.subject = e.target.value; dirty = true; } })),
				h("div", { class: "fl" },
					h("span", { class: "lb" }, "Message"),
					h("textarea", { class: "c1", value: d.textBody, rows: "6", placeholder: "Thanks for your email. I am away and will respond when I return.", "aria-label": "Vacation message", oninput: (e) => { d.textBody = e.target.value; dirty = true; } })),
				h("details", { class: "ov" },
					h("summary", {}, "Optional HTML version"),
					h("div", { class: "fl" },
						h("textarea", { class: "c1 mono", value: d.htmlBody, rows: "4", placeholder: "<p>Optional HTML auto-reply…</p>", "aria-label": "Vacation HTML message", oninput: (e) => { d.htmlBody = e.target.value; dirty = true; } }))),
				h("p", { class: "m" }, "Courier sends at most one auto-reply per sender every 7 days, skips mailing lists, bulk senders, bounces, and junk, and marks replies with Auto-Submitted: auto-replied."),
			],
		};
	},

	"calendar/calendars": () => {
		const serverCount = C.calendars.filter((x) => x.kind === "server").length;
		const alertOptions = [["", "No default alert"], ["0", "At time of event"], ["2", "2 minutes before"], ["5", "5 minutes before"], ["10", "10 minutes before"], ["15", "15 minutes before"], ["30", "30 minutes before"], ["60", "1 hour before"]];
		const curAlert = C.calendarAlertMinutes === null || C.calendarAlertMinutes === undefined ? "" : String(C.calendarAlertMinutes);
		const alertSel = h("select", { "aria-label": "Default event alert" },
			alertOptions.map(([v, text]) => h("option", { value: v, selected: v === curAlert }, text)));
		if (curAlert && !alertOptions.some(([v]) => v === curAlert)) {
			alertSel.append(h("option", { value: curAlert, selected: true }, curAlert + " minutes before"));
		}
		return {
			actions: [
				btn("New calendar", () => { sheet = { kind: "cal", id: null, name: "", color: COLORS[8][2] }; render(); document.querySelector(".sheet input").focus(); }),
				C.feedsEnabled && btn("Add ICS feed", () => { sheet = { kind: "feed", id: null, name: "", url: "", color: COLORS[6][2], intervalMinutes: 60, alerts: false }; render(); document.querySelector(".sheet input").focus(); }),
				S.household && (!C.connectEnabled || !C.accounts.some((a) => a.state === "ok"))
					? h("a", { class: "btn pri", href: "/admin/google/" }, "Link Google")
					: btn("Add Google calendar", () => openAdd(), "pri", !C.accounts.length),
			],
			body: [C.conflicts.map((f) => h("div",{class:"r"},
				h("div",{class:"c1"},calName(f.calendar), h("div",{},f.edited ? "Google version kept over local edit" : "Google version restored after local deletion"),
					h("small",{}, f.uid + " · " + new Date(f.at).toLocaleString())),
				f.edited ? h("a",{class:"btn sm",href:"/admin/api/calendar-conflicts/"+encodeURIComponent(f.id)},"Download local edit") : null,
				armed("Dismiss","Remove recovery record",()=>call("DELETE","/admin/api/calendar-conflicts/"+encodeURIComponent(f.id))))),
			!C.calendars.length && hint("Create a calendar here or link one from Google."),
			C.calendars.map((c) => {
				const a = account(c.accountId);
				const canSync = !S.household || (C.connectEnabled && a && a.state === "ok" && c.mode !== "import-only");
				const kind = c.kind === "feed" ? "Outside" : c.kind === "server" ? "Courier" : (a ? a.email : "Google") + " · " + MODES[c.mode];
				return h("div", { class: "r" }, sw(c.color), h("span", { class: "c1 cut" }, h("b", {}, c.name), " ", h("small", {}, kind)),
					c.kind === "google" && (c.lastError ? st(c.lastError, true) : st(c.mode === "import-only" ? "Imported" : "Synced " + ago(c.lastSyncAt), "ok")),
					c.kind === "server" && btn("Edit", () => { sheet = { kind: "cal", id: c.id, name: c.name, color: c.color || COLORS[8][2] }; render(); document.querySelector(".sheet input")?.focus(); }, "sm"),
					c.kind === "server" && (serverCount > 1
						? armed("Delete", "Delete " + c.name, () => call("DELETE", "/admin/api/calendars/" + encodeURIComponent(c.id)))
						: h("button", { class: "btn sm", disabled: true, title: "Keep at least one Courier calendar" }, "Delete")),
					c.kind === "google" && canSync && c.mode !== "import-only" && h("div", { class: "seg" }, [["read-only", "View only"], ["two-way", "Two-way"]].map(([m, text]) =>
						h("button", { class: m === c.mode ? "on" : "", "aria-pressed": String(m === c.mode), onclick: () => m !== c.mode && act(() =>
							call("POST", "/admin/api/google-calendar", { googleCalendarId: c.googleCalendarId, accountId: c.accountId, calendarSlug: c.slug, name: c.name, mode: m })) }, text))),
					c.kind === "google" && canSync && btn("Sync now", () => act(() => jmap("GoogleCalendarSync/set", { update: { [c.id]: { resync: true } } })), "sm"),
					c.kind === "google" && armed("Unlink", "Unlink, keep events", () => jmap("GoogleCalendarSync/set", { destroy: [c.id] })));
			}),
			h("div", { class: "sh" }, "Subscribed ICS feeds"),
			!C.feedsEnabled && hint("Set FEED_URL_KEY to subscribe to external ICS calendar feeds."),
			C.feedsEnabled && FEEDS.length === 0 && h("div", { class: "r m" }, "No subscribed ICS feeds yet."),
			FEEDS.map((f) => h("div", { class: "r" },
				sw(f.color),
				h("span", { class: "c1 cut" },
					h("b", {}, f.name), " ",
					h("small", {}, "Every " + (f.intervalMinutes || 60) + " min" + (f.lastFetchAt ? " · fetched " + ago(f.lastFetchAt) : "")),
					f.lastError && h("div", { class: "m" }, f.lastError)),
				f.lastError ? st("Error", true) : st(f.eventCount != null ? f.eventCount + " events" : "Active", "ok"),
				tg(!!f.alerts, "Event alerts for " + f.name, () => act(() => jmap("CalendarFeed/set", { update: { [f.id]: { alerts: !f.alerts } } }))),
				btn("Edit", () => { sheet = { kind: "feed", id: f.id, name: f.name, url: "", color: f.color || COLORS[6][2], intervalMinutes: f.intervalMinutes || 60, alerts: !!f.alerts }; render(); document.querySelector(".sheet input")?.focus(); }, "sm"),
				armed("Remove", "Remove " + f.name, () => jmap("CalendarFeed/set", { destroy: [f.id] })))),
			h("div", { class: "sh" }, "Calendar preferences"),
			h("div", { class: "fl" },
				h("span", { class: "lb" }, "Default event alert"),
				alertSel,
				btn("Save", () => act(async () => {
					const val = alertSel.value === "" ? null : Number(alertSel.value);
					await saveSetting("server.calendarAlertMinutes", C.calendarAlertSettingId, val);
					notice = val === null ? "Default event alerts turned off" : "Default event alert set to " + val + " min";
				}), "sm"),
				h("small", {}, "Applies to events without their own reminder."))],
		};
	},

	"calendar/accounts": () => ({
		actions: S.household ? [
			h("a", { class: "btn", href: "/admin/google/" }, "Link Google"),
			C.connectEnabled && C.accounts.some((a) => a.state === "ok") && btn("Add Google calendar", () => openAdd(), "pri"),
		] : C.connectEnabled ? h("a", { class: "btn pri", href: "/admin/google/connect" }, "Connect Google account") : btn("Connect Google account", null, "pri", true),
		body: [
			S.household && !C.connectEnabled && (S.operator ? row("/admin/server/#integrations", "Google sign-in is off", "Set up the server’s Google client") : hint("Ask a server admin to enable Google sign-in.")),
			S.household && C.connectEnabled && !C.accounts.length && hint("Link a Google account to import or sync its calendars."),
			!S.household && !C.connectEnabled && h("a", { class: "r", href: "#system/secrets" }, st("GOOGLE_TOKEN_KEY or GOOGLE_OAUTH_CLIENT not set", true)),
			C.accounts.map((a) => {
				const days = oauthAgeDays(a);
				const warnAge = a.state === "ok" && days !== null && days >= 5;
				return h("div", { class: "r" }, h("span", { class: "av" }, "G"),
					h("span", { class: "c1 cut" },
						h("b", {}, a.email), " ",
						h("small", {}, a.calendars + (a.calendars === 1 ? " calendar" : " calendars") + (days !== null ? " · connected " + days + (days === 1 ? " day ago" : " days ago") : "")),
						warnAge && h("div", { class: "m" }, "Google OAuth apps in Testing mode expire grants after 7 days. Reconnect soon if unpublished.")),
					a.state === "reconnect" ? st("Sign-in expired", true) : warnAge ? h("span", { class: "tag chg" }, "Expires soon?") : st("Connected", "ok"),
					C.connectEnabled && h("a", { class: "btn sm" + (a.state === "reconnect" ? " pri" : ""), href: S.household ? "/admin/google/" : "/admin/google/connect?hint=" + encodeURIComponent(a.email) }, "Reconnect"),
					a.calendars === 0 && armed("Remove", "Remove " + a.email, () => jmap("CalendarAccount/set", { destroy: [a.id] })));
			}),
			!S.household && C.legacyAccount && h("div", { class: "r" }, h("span", { class: "av" }, "G"),
				h("span", { class: "c1 cut" }, h("b", {}, "Server secret"), " ", h("small", { class: "mono" }, "GOOGLE_CALENDAR_OAUTH")),
				st(C.mirrors.filter((m) => !m.accountId).length + " calendars")),
		],
	}),

	"calendar/sync": (id) => {
		const rule = id && C.rules.find((r) => r.id === id);
		if (rule) return ruleView(rule);
		return {
			actions: btn("New rule", () => { sheet = { kind: "rule", sourceId: "", destId: "", bothWays: false, showAs: "busy", label: "" }; render(); }, "pri", C.calendars.length < 2),
			body: !C.rules.length ? hint(C.calendars.length < 2 ? "Add a second calendar to sync events between calendars." : "Create a rule to copy events or block time on another calendar.") : C.rules.map((r) => h("div", { class: "r" },
				h("a", { class: "c1 pair", href: "#calendar/sync/" + r.id },
					calName(r.sourceId), icon("arrow"), calName(r.destId), h("small", {}, SHOW.find((x) => x[0] === r.showAs)[1])),
				ruleState(r),
				tg(r.state === "on", "Rule on", () => act(() => jmap("CalendarSyncRule/set", { update: { [r.id]: { state: r.state === "on" ? "paused" : "on" } } }))))),
		};
	},

	"access/sign-ins": () => {
		if (S.household && location.hash === enrollmentHash) return enrollmentView();
		const grant = (g) => h("div", { class: "r" }, h("span", { class: "c1 cut" }, h("b", {}, g.clientName || g.clientId), " ", h("small", {}, "since " + ago(g.createdAt))),
			armed("Sign out", "Sign out " + (g.clientName || g.clientId), () => call("DELETE", "/admin/api/grants/" + encodeURIComponent(g.grantId))));
		return { body: [
			h("div", { class: "sh" }, "Devices"),
			S.household && !S.devices && unavailable("Device enrollment"),
			S.devices && !S.grants.some((g) => g.kind === "device") && hint("No devices signed in."),
			S.grants.filter((g) => g.kind === "device").map(grant),
			h("div", { class: "sh" }, "Passkeys"),
			S.passkeys.length === 1 && hint("Add a second passkey before removing your last one."),
			S.passkeys.map((p) => h("div", { class: "r" }, h("span", { class: "c1 cut" }, h("b", {}, p.name), " ", h("small", {}, "used " + ago(p.lastUsedAt))),
				S.passkeys.length <= 1
					? h("button", { class: "btn sm", disabled: true, title: "Keep at least one passkey" }, "Delete")
					: armed("Delete", "Delete " + p.name, () => removePasskey(p.id)))),
			passkeyForm(),
			permissionsLink(),
		] };
	},

	"access/agents": () => {
		const grant = (g) => h("div", { class: "r" }, h("span", { class: "av" }, "A"), h("span", { class: "c1 cut" }, h("b", {}, g.clientName || g.clientId), " ", h("small", {}, "since " + ago(g.createdAt))),
			armed("Sign out", "Sign out " + (g.clientName || g.clientId), () => call("DELETE", "/admin/api/grants/" + encodeURIComponent(g.grantId))));
		const used = (iso) => iso ? st("Used " + ago(iso), Date.now() - Date.parse(iso) < 30 * 86400000 ? "ok" : null) : st("Not used yet");
		const grants = S.grants.filter((g) => g.kind !== "device");
		const available = A.signIn !== "off";
		const keyMode = A.keysEnabled && KEY_CLIENTS.has(A.client) ? A.mode : "sign-in";
		const s = snippet(A.client, A.url, keyMode === "key" ? null : undefined);
		return {
			actions: (!S.household || A.keysEnabled) && btn("New agent key", () => { sheet = { kind: "key", name: "", made: null, client: "claude-code" }; render(); document.querySelector(".sheet input").focus(); }, "pri", !A.keysEnabled || !S.passkeys.length),
			body: [
				!available && unavailable("Agent sign-in"),
				available && h("div", { class: "fl" }, h("span", { class: "lb" }, "Address"), h("span", { class: "mono c1 cut" }, A.url), copyBtn(A.url, "address")),
				available && h("div", { class: "fl" }, h("span", { class: "lb" }, "Sign-in"), h("span", { class: "c1" }, A.signIn === "access" ? "Cloudflare Access" : "Passkey"),
					!S.household && A.signIn === "access" && !A.keysEnabled && st("Agent keys off · CF_ACCESS_AGENT_POLICY_ID")),
				S.household && available && !A.keysEnabled && unavailable("Agent key creation"),
				S.household && A.keysEnabled && !S.passkeys.length && row("#access/sign-ins", "Add a passkey", "Required for new agent keys"),
				(A.keys.length || A.signIns.length || grants.length) ? h("div", { class: "sh" }, "Connected") : null,
				A.keys.map((k) => h("div", { class: "r" }, h("span", { class: "av" }, "K"), h("span", { class: "c1 cut" }, h("b", {}, k.name), " ", h("small", {}, "key since " + ago(k.createdAt))),
					used(k.lastUsedAt), armed("Revoke", "Revoke " + k.name, () => call("DELETE", "/admin/api/agents/" + encodeURIComponent(k.id))))),
				A.signIns.map((x, i) => h("div", { class: "r" }, h("span", { class: "av" }, "S"), h("span", { class: "c1 cut" }, h("b", {}, x.who), " ", h("small", {}, "sign-in")),
					used(x.lastUsedAt), !S.household && i === 0 && A.signOutEnabled && armed("Sign out all", "Sign out every sign-in agent", () => call("POST", "/admin/api/agents/sign-out")))),
				grants.map(grant),
				available && h("div", { class: "sh" }, "Set up"),
				available && h("div", { class: "fl" }, seg(CLIENTS, A.client, (v) => { A.client = v; render(); }, "Client"),
					A.keysEnabled && KEY_CLIENTS.has(A.client) && seg([["sign-in", "Sign-in"], ["key", "Agent key"]], keyMode, (v) => { A.mode = v; render(); }, "Authentication")),
				available && snipBox(s),
				permissionsLink(),
			],
		};
	},

	"system/secrets": () => ({
		body: S.secrets.map((s) => h("div", { class: "r" }, h("span", { class: "mono", style: { flex: "0 1 260px" } }, s.name), h("span", { class: "c1 m" }, s.use), st(s.set ? "Set" : "Not set", s.set ? "ok" : (!s.set && /^GOOGLE_(OAUTH|TOKEN)/.test(s.name) && !C.connectEnabled) || (!s.set && s.name === "MAIL_SMTP_KEY" && MAIL.servers.length > 0)))),
	}),

	"system/health": () => {
		const box = HEALTH?.mailboxes?.[0];
		return {
			actions: [btn("Refresh", () => act(async () => {}), "sm")],
			body: [
				h("div", { class: "sh" }, "Mailbox health"),
				!box && hint("Health status unavailable."),
				box && [
					h("div", { class: "r" }, h("span", { class: "c1" }, "Dead background jobs"), st(String(box.deadJobs), box.deadJobs ? true : "ok"),
						box.deadJobs > 0 && armed("Retry dead jobs", "Retry " + box.deadJobs + " dead jobs", () => call("POST", "/admin/api/jobs/retry-dead", {}))),
					h("div", { class: "r" }, h("span", { class: "c1" }, "Unresolved sends"), st(String(box.unknownSends), box.unknownSends ? true : "ok")),
					h("div", { class: "r" }, h("span", { class: "c1" }, "Unconfirmed forwards"), st(String(box.unknownForwards), box.unknownForwards ? true : "ok"),
						box.unknownForwards > 0 && h("a", { class: "btn sm", href: "#mail/spam-alerts" }, "Review")),
					h("div", { class: "r" }, h("span", { class: "c1" }, "Google sync errors"), st(String(box.gmailErrors + box.calendarErrors), (box.gmailErrors + box.calendarErrors) ? true : "ok")),
					h("div", { class: "r" }, h("span", { class: "c1" }, "Database size"), h("small", {}, (box.databaseBytes / 1048576).toFixed(1) + " MiB")),
					h("div", { class: "r" }, h("span", { class: "c1" }, "Last backup"), h("small", {}, box.lastBackupAt ? new Date(box.lastBackupAt).toLocaleString() : "No backup yet")),
				],
				h("div", { class: "sh" }, "Backup epochs"),
				EPOCHS?.currentEpoch && h("div", { class: "r" }, h("span", { class: "c1" }, "Current epoch"), h("code", { class: "mono" }, EPOCHS.currentEpoch)),
				(!EPOCHS?.epochs || EPOCHS.epochs.length === 0) && hint("No completed checkpoint epochs found in R2 yet."),
				(EPOCHS?.epochs || []).map((ep) => h("div", { class: "r" },
					h("span", { class: "c1 mono" }, ep.epoch),
					h("small", {}, "Journal #" + ep.latestJournalId + (ep.lastBackupAt ? " · " + new Date(ep.lastBackupAt).toLocaleString() : "")))),
			],
		};
	},
};

function ruleState(r) {
	if (r.lastError) return st(r.lastError, true);
	if (r.state === "paused") return st("Paused");
	if (!r.lastCheckAt) return st("Starting");
	return st(r.copies + " copies · checked " + ago(r.lastCheckAt), "ok");
}

function ruleView(r) {
	// The change shows at once; the server's answer then replaces it (or puts the old value back).
	const save = (patch) => { Object.assign(r, patch); preview = null; render(); return act(() => jmap("CalendarSyncRule/set", { update: { [r.id]: patch } })); };
	const zone = (r.hours && r.hours.timeZone) || Intl.DateTimeFormat().resolvedOptions().timeZone;
	const hours = r.hours || { days: [1, 2, 3, 4, 5], from: 540, to: 1020, timeZone: zone };
	const hhmm = (m) => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
	const mins = (v) => { const p = v.split(":"); return Number(p[0]) * 60 + Number(p[1]); };
	const setHours = (patch) => save({ hours: Object.assign({}, hours, patch) });
	const fl = (label, ...ctl) => h("div", { class: "fl" }, h("span", { class: "lb" }, label), ctl);
	const label = h("input", { value: r.label, maxlength: "80", "aria-label": "Label", placeholder: "Label", onchange: (e) => e.target.value.trim() && save({ showAs: "label", label: e.target.value }) });
	if (!preview || preview.id !== r.id) {
		preview = { id: r.id, data: null };
		const mine = preview;
		jmap("CalendarSyncRule/preview", { sourceId: r.sourceId, destId: r.destId, showAs: r.showAs, label: r.label, color: r.color, noReply: r.noReply, allDay: r.allDay, hours: r.hours, weeks: r.weeks })
			.then((d) => { mine.data = d; if (preview === mine) render(); }).catch(() => {});
	}
	const day = (iso, allDay) => new Date(iso).toLocaleString(undefined, allDay ? { month: "short", day: "numeric", timeZone: "UTC" } : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
	const p = preview.data;
	return {
		back: ["#calendar/sync", "Sync"],
		title: h("span", { class: "pair" }, calName(r.sourceId), icon("arrow"), calName(r.destId)),
		actions: [btn("Check now", () => act(() => jmap("CalendarSyncRule/set", { update: { [r.id]: { check: true } } }))),
			btn(r.state === "on" ? "Pause" : "Resume", () => save({ state: r.state === "on" ? "paused" : "on" }))],
		body: h("div", { class: "two" },
			h("div", {},
				h("div", { class: "r" }, ruleState(r)),
				fl("Show as", seg(SHOW, r.showAs, (v) => save(v === "label" && !r.label ? { showAs: v, label: "Busy" } : { showAs: v }), "Show as"), r.showAs === "label" && label),
				fl("Color", h("button", { class: "btn sm" + (r.color ? "" : " pri"), onclick: () => save({ color: null }) }, "Calendar's own"),
					h("span", { class: "dots" }, COLORS.map(([cid, name, hex]) => h("button", { class: "dot" + (r.color === cid ? " on" : ""), "aria-label": name, "aria-pressed": String(r.color === cid), style: { background: hex }, onclick: () => save({ color: cid }) })))),
				fl("Not answered", seg([["busy", "Busy"], ["free", "Free"], ["skip", "Skip"]], r.noReply, (v) => save({ noReply: v }), "Invitations not answered")),
				fl("All day", seg([["skip", "Skip"], ["busy", "Busy only"], ["all", "All"]], r.allDay, (v) => save({ allDay: v }), "All-day events")),
				fl("Hours", tg(!!r.hours, "Only set hours", () => save({ hours: r.hours ? null : hours })),
					r.hours && ["S", "M", "T", "W", "T", "F", "S"].map((d, i) => h("button", { class: "day" + (hours.days.includes(i) ? " on" : ""), "aria-pressed": String(hours.days.includes(i)),
						"aria-label": ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][i],
						onclick: () => { const days = hours.days.includes(i) ? hours.days.filter((x) => x !== i) : hours.days.concat(i); if (days.length) setHours({ days }); } }, d)),
					r.hours && h("input", { type: "time", value: hhmm(hours.from), "aria-label": "From", onchange: (e) => e.target.value && setHours({ from: mins(e.target.value) }) }),
					r.hours && h("input", { type: "time", value: hhmm(hours.to === 1440 ? 1439 : hours.to), "aria-label": "To", onchange: (e) => e.target.value && setHours({ to: mins(e.target.value) }) }),
					r.hours && h("select", { "aria-label": "Time zone", onchange: (e) => setHours({ timeZone: e.target.value }) },
						(Intl.supportedValuesOf ? Intl.supportedValuesOf("timeZone") : [hours.timeZone]).concat(["UTC"]).map((z) => h("option", { value: z, selected: z === hours.timeZone }, z)))),
				fl("Ahead", seg([[4, "4 weeks"], [8, "8 weeks"], [12, "12 weeks"], [26, "26 weeks"]], r.weeks, (v) => save({ weeks: v }), "Weeks ahead")),
				h("div", { class: "r", style: { gap: "8px", flexWrap: "wrap" } },
					armed("Delete rule and " + r.copies + " copies", "Delete rule and " + r.copies + " copies now", async () => { await jmap("CalendarSyncRule/set", { destroy: [r.id] }); go("#calendar/sync"); }),
					armed("Delete rule, keep copies", "Delete rule, keep " + r.copies + " copies now", async () => { await jmap("CalendarSyncRule/set", { destroy: [r.id], keepCopies: true }); go("#calendar/sync"); }))),
			h("div", {},
				h("div", { class: "sh" }, p ? "Next copies · " + p.total : "Next copies"),
				p && p.copies.slice(0, 12).map((c) => h("div", { class: "pv" }, h("span", {}, day(c.start, c.allDay)), h("span", { class: "cut" }, c.title, c.title !== c.sourceTitle && c.sourceTitle ? h("small", {}, "  " + c.sourceTitle) : null))),
				p && p.skippedTotal > 0 && [h("div", { class: "sh" }, "Not copied · " + p.skippedTotal),
					p.skipped.slice(0, 8).map((c) => h("div", { class: "pv off" }, h("span", {}, day(c.start)), h("span", { class: "cut" }, (c.title || "No title") + " · " + (SKIPS[c.reason] || c.reason))))],
				h("div", { class: "sh" }, "Activity"),
				r.log.map((l) => h("div", { class: "pv" }, h("span", {}, ago(l.at)), h("span", {}, l.text))))),
	};
}

async function openAdd() {
	const ok = C.accounts.filter((a) => a.state === "ok");
	sheet = { kind: "add", accountId: (ok[0] || C.accounts[0]).id, list: null, picked: {} };
	render();
	await pickAccount(sheet.accountId);
}
async function pickAccount(id) {
	const mine = sheet;
	mine.accountId = id; mine.list = null; mine.picked = {}; render();
	try { mine.list = await call("GET", "/admin/api/google/accounts/" + encodeURIComponent(id) + "/calendars"); }
	catch (e) { mine.list = []; err = e.message; }
	if (sheet === mine) render();
}
function slugFor(name, taken) {
	const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "google";
	let slug = base, n = 2;
	while (taken.has(slug)) slug = base + "-" + n++;
	taken.add(slug);
	return slug;
}
const closeSheet = () => { sheet = null; render(); };
const sheetBox = (title, body, footer, done) => h("div", { class: "scrim", onclick: (e) => e.target === e.currentTarget && !done && closeSheet() },
	h("div", { class: "sheet", tabindex: "-1", role: "dialog", "aria-modal": "true", "aria-label": title }, h("h3", {}, title, S.household && h("small", {}, S.address)), h("div", { class: "in" }, err && h("p", { class: "err", role: "alert" }, err), body), h("div", { class: "sf" }, !done && btn("Cancel", closeSheet), footer)));

const SHEETS = {
	addAddress: () => {
		const s = sheet;
		const addr = () => s.address.trim().toLowerCase();
		const valid = () => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr()) && !MAIL.sendAs.includes(addr());
		const submit = () => valid() && act(async () => {
			const a = addr();
			await saveSendAs(MAIL.sendAs.concat([a]));
			if (s.route) {
				const next = Object.assign({}, MAIL.smtpRoutes);
				next[a] = s.route;
				await saveSmtpRoutes(next);
			}
			sheet = null;
			notice = "Added " + a;
		});
		const addBtn = btn("Add address", submit, "pri", !valid());
		return sheetBox("Add sending address", [
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Address"),
				h("input", { class: "c1 mono", type: "email", value: s.address, placeholder: "name@example.org", "aria-label": "Email address",
					oninput: (e) => { s.address = e.target.value; addBtn.disabled = !valid(); },
					onkeydown: (e) => e.key === "Enter" && submit() })),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Send through"),
				h("select", { class: "c1", "aria-label": "Sending server", onchange: (e) => { s.route = e.target.value; } },
					serverChoices(s.route).map(([v, label]) => h("option", { value: v, selected: v === s.route }, label)))),
		], addBtn);
	},
	smtpServer: () => {
		const s = sheet;
		const hostChanged = () => !!s.id && s.host.trim().toLowerCase() !== s.originalHost;
		const needPassword = () => !s.id || !s.hasPassword || hostChanged();
		const canSave = () => !!(s.name.trim() && s.host.trim() && s.username.trim() && (!needPassword() || s.password));
		const canTest = () => !!(s.host.trim() && s.username.trim() && (!needPassword() || s.password) && !s.testing);
		const payload = () => ({
			name: s.name.trim(),
			host: s.host.trim(),
			port: s.port,
			username: s.username.trim(),
			...(s.password ? { password: s.password } : {}),
		});
		const runTest = async () => {
			if (!canTest()) return;
			s.testing = true; s.testResult = null; render();
			try {
				const path = s.id ? "/admin/api/smtp-servers/" + encodeURIComponent(s.id) + "/test" : "/admin/api/smtp-servers/test";
				s.testResult = await call("POST", path, payload());
			} catch (e) {
				s.testResult = { ok: false, error: e.message };
			}
			s.testing = false;
			if (sheet === s) render();
		};
		const save = () => canSave() && act(async () => {
			if (s.id) await call("PUT", "/admin/api/smtp-servers/" + encodeURIComponent(s.id), payload());
			else await call("POST", "/admin/api/smtp-servers", payload());
			const savedName = s.name.trim();
			sheet = null;
			notice = "Saved " + savedName;
		});
		const testBtn = btn(s.testing ? "Testing..." : "Test", runTest, "", !canTest());
		const saveBtn = btn(s.id ? "Save" : "Add server", save, "pri", !canSave());
		const syncBtns = () => {
			saveBtn.disabled = !canSave();
			testBtn.disabled = !canTest();
			pwInput.placeholder = needPassword() ? "App password" : "Leave blank to keep";
		};
		const pwInput = h("input", { class: "c1", type: "password", autocomplete: "new-password", value: s.password,
			placeholder: needPassword() ? "App password" : "Leave blank to keep", "aria-label": "Password",
			oninput: (e) => { s.password = e.target.value; syncBtns(); },
			onkeydown: (e) => e.key === "Enter" && save() });
		return sheetBox(s.id ? "Edit SMTP server" : "New SMTP server", [
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Name"),
				h("input", { class: "c1", value: s.name, maxlength: "80", placeholder: "Gmail (Work)", "aria-label": "Server name",
					oninput: (e) => { s.name = e.target.value; syncBtns(); } })),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Host"),
				h("input", { class: "c1 mono", value: s.host, maxlength: "253", placeholder: "smtp.gmail.com", "aria-label": "SMTP host",
					oninput: (e) => { s.host = e.target.value; syncBtns(); } })),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Port"),
				seg([[465, "465 · TLS"], [587, "587 · STARTTLS"]], s.port, (v) => { s.port = v; render(); }, "SMTP port")),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Username"),
				h("input", { class: "c1 mono", value: s.username, maxlength: "320", placeholder: "name@example.org", "aria-label": "Username",
					oninput: (e) => { s.username = e.target.value; syncBtns(); } })),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Password"), pwInput),
			s.testResult && h("div", { class: "r" }, s.testResult.ok ? st("Connected and authenticated", "ok") : st(s.testResult.error || "Test failed", true)),
		], [testBtn, saveBtn]);
	},
	key: () => {
		const s = sheet;
		if (s.made) {
			const k = s.made, keyed = CLIENTS.filter(([c]) => KEY_CLIENTS.has(c));
			return sheetBox(k.name, [
				h("div", { class: "fl" }, h("span", { class: "lb" }, "Client ID"), h("span", { class: "mono c1 cut" }, k.clientId), copyBtn(k.clientId, "client ID")),
				h("div", { class: "fl" }, h("span", { class: "lb" }, "Client secret"), h("span", { class: "mono c1 cut" }, k.clientSecret), copyBtn(k.clientSecret, "client secret")),
				h("div", { class: "fl" }, seg(keyed, s.client, (v) => { s.client = v; render(); }, "Client")),
				snipBox(snippet(s.client, A.url, k)),
			], btn("Done", closeSheet, "pri"), true);
		}
		const create = () => s.name.trim() && act(async () => { s.made = await createKey(s.name.trim()); });
		const add = btn("Create with passkey", create, "pri", !s.name.trim());
		const name = h("input", { value: s.name, maxlength: "64", placeholder: "Name", "aria-label": "Name",
			oninput: (e) => { s.name = e.target.value; add.disabled = !s.name.trim(); }, onkeydown: (e) => e.key === "Enter" && create() });
		return sheetBox("New agent key", h("div", { class: "fl" }, h("span", { class: "lb" }, "Name"), name), add);
	},
	add: () => {
		const n = Object.keys(sheet.picked).length;
		return sheetBox("Add Google calendar", [
			C.accounts.length > 1 && h("div", { class: "fl" }, seg(C.accounts.map((a) => [a.id, a.email, S.household && a.state !== "ok"]), sheet.accountId, pickAccount, "Account")),
			!sheet.list ? h("div", { class: "r m" }, "Loading") : sheet.list.map((g) => h("div", { class: "r" }, sw(g.color), h("span", { class: "c1 cut" }, g.name),
				g.collectionId ? st("Added") : seg([["", "Off"], ["import-only", "Import once"], ["read-only", "View only"], ["two-way", "Two-way", !g.canWrite]], sheet.picked[g.id] || "",
					(v) => { if (v) sheet.picked[g.id] = v; else delete sheet.picked[g.id]; render(); }, g.name))),
		], btn(n === 1 ? "Add 1 calendar" : "Add " + n + " calendars", () => act(async () => {
			const s = sheet, taken = new Set(C.calendars.map((c) => c.slug));
			sheet = null;
			for (const g of s.list) if (s.picked[g.id])
				await call("POST", "/admin/api/google-calendar", { googleCalendarId: g.id, accountId: s.accountId, mode: s.picked[g.id], name: g.name, color: g.color || undefined, calendarSlug: slugFor(g.name, taken) });
		}), "pri", !n));
	},
	cal: () => {
		const s = sheet;
		const save = () => s.name.trim() && act(async () => {
			if (s.id) await call("PUT", "/admin/api/calendars/" + encodeURIComponent(s.id), { name: s.name.trim(), color: s.color });
			else await call("POST", "/admin/api/calendars", { name: s.name.trim(), color: s.color });
			sheet = null;
			notice = s.id ? "Updated calendar" : "Created calendar";
		});
		const add = btn(s.id ? "Save calendar" : "Create calendar", save, "pri", !s.name.trim());
		const name = h("input", { value: s.name, maxlength: "80", placeholder: "Name", "aria-label": "Name",
			oninput: (e) => { s.name = e.target.value; add.disabled = !s.name.trim(); }, onkeydown: (e) => e.key === "Enter" && save() });
		return sheetBox(s.id ? "Edit calendar" : "New calendar", [
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Name"), name),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Color"), h("span", { class: "dots" }, COLORS.map(([, label, hex]) =>
				h("button", { class: "dot" + (s.color === hex ? " on" : ""), "aria-label": label, "aria-pressed": String(s.color === hex), style: { background: hex }, onclick: () => { s.color = hex; render(); } })))),
		], add);
	},
	signature: () => {
		const s = sheet;
		const save = () => act(async () => {
			const patch = {
				name: s.name.trim(),
				textSignature: s.textSignature,
				htmlSignature: s.htmlSignature,
			};
			if (s.id) await jmap("Identity/set", { update: { [s.id]: patch } });
			else await jmap("Identity/set", { create: { i: { email: s.email, ...patch } } });
			sheet = null;
			notice = "Saved signature for " + s.email;
		});
		return sheetBox("Signature · " + s.email, [
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Display name"),
				h("input", { class: "c1", value: s.name, maxlength: "120", placeholder: "Your name", "aria-label": "Display name", oninput: (e) => { s.name = e.target.value; } })),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Plain signature"),
				h("textarea", { class: "c1", value: s.textSignature, rows: "4", placeholder: "Best,\nAlex", "aria-label": "Plain text signature", oninput: (e) => { s.textSignature = e.target.value; } })),
			h("details", { class: "ov" },
				h("summary", {}, "Optional HTML signature"),
				h("div", { class: "fl" },
					h("textarea", { class: "c1 mono", value: s.htmlSignature, rows: "4", placeholder: "<p>Best,<br>Alex</p>", "aria-label": "HTML signature", oninput: (e) => { s.htmlSignature = e.target.value; } }))),
		], btn("Save signature", save, "pri"));
	},
	feed: () => {
		const s = sheet;
		const canSave = () => !!(s.name.trim() && (s.id || /^https?:\/\//i.test(s.url.trim())));
		const save = () => canSave() && act(async () => {
			const intervalMinutes = Math.max(15, Math.min(1440, Math.floor(Number(s.intervalMinutes) || 60)));
			if (s.id) {
				await jmap("CalendarFeed/set", {
					update: { [s.id]: { name: s.name.trim(), color: s.color, intervalMinutes, alerts: !!s.alerts } },
				});
			} else {
				await jmap("CalendarFeed/set", {
					create: { f: { name: s.name.trim(), url: s.url.trim(), color: s.color, intervalMinutes, alerts: !!s.alerts } },
				});
			}
			sheet = null;
			notice = s.id ? "Updated feed" : "Added ICS feed";
		});
		const saveBtn = btn(s.id ? "Save feed" : "Add feed", save, "pri", !canSave());
		const sync = () => { saveBtn.disabled = !canSave(); };
		return sheetBox(s.id ? "Edit ICS feed" : "Add ICS feed", [
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Name"),
				h("input", { class: "c1", value: s.name, maxlength: "80", placeholder: "Team holidays", "aria-label": "Feed name", oninput: (e) => { s.name = e.target.value; sync(); } })),
			!s.id && h("div", { class: "fl" }, h("span", { class: "lb" }, "Feed URL"),
				h("input", { class: "c1 mono", type: "url", value: s.url, placeholder: "https://example.org/calendar.ics", "aria-label": "ICS feed URL", oninput: (e) => { s.url = e.target.value; sync(); } })),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Refresh (min)"),
				h("input", { type: "number", min: "15", max: "1440", value: String(s.intervalMinutes), style: { width: "110px" }, "aria-label": "Refresh interval minutes", oninput: (e) => { s.intervalMinutes = e.target.value; } })),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Event alerts"),
				tg(!!s.alerts, "Enable event alerts for feed", () => { s.alerts = !s.alerts; render(); })),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Color"), h("span", { class: "dots" }, COLORS.map(([, label, hex]) =>
				h("button", { class: "dot" + (s.color === hex ? " on" : ""), "aria-label": label, "aria-pressed": String(s.color === hex), style: { background: hex }, onclick: () => { s.color = hex; render(); } })))),
		], saveBtn);
	},
	routingRule: () => {
		const s = sheet;
		const splitList = (v) => v.split(/[\s,]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
		const canSave = () => !!(s.name.trim() && (splitList(s.from).length || splitList(s.to).length || splitList(s.categories).length));
		const save = () => canSave() && act(async () => {
			const rules = (MAIL.routingRules || []).slice();
			const id = s.id || slugFor(s.name.trim(), new Set(rules.map((r) => r.id)));
			const obj = {
				id,
				name: s.name.trim(),
				enabled: !!s.enabled,
				...(splitList(s.from).length ? { from: splitList(s.from) } : {}),
				...(splitList(s.to).length ? { to: splitList(s.to) } : {}),
				...(splitList(s.excludeFrom).length ? { excludeFrom: splitList(s.excludeFrom) } : {}),
				...(splitList(s.categories).length ? { categories: splitList(s.categories) } : {}),
				onlyNewsletters: !!s.onlyNewsletters,
				forwardTo: s.forwardTo.trim() ? s.forwardTo.trim().toLowerCase() : null,
				dispose: s.dispose || "keep",
			};
			if (s.index >= 0) rules[s.index] = obj;
			else rules.push(obj);
			await saveSetting("server.routingRules", MAIL.routingRulesSettingId, rules);
			sheet = null;
			notice = "Saved routing rule " + obj.name;
		});
		const saveBtn = btn(s.index >= 0 ? "Save rule" : "Add rule", save, "pri", !canSave());
		const sync = () => { saveBtn.disabled = !canSave(); };
		return sheetBox(s.index >= 0 ? "Edit routing rule" : "New routing rule", [
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Name"),
				h("input", { class: "c1", value: s.name, maxlength: "120", placeholder: "Newsletters to Reader", "aria-label": "Rule name", oninput: (e) => { s.name = e.target.value; sync(); } })),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "From"),
				h("input", { class: "c1 mono", value: s.from, placeholder: "news@example.org, @substack.com", "aria-label": "From patterns", oninput: (e) => { s.from = e.target.value; sync(); } })),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "To"),
				h("input", { class: "c1 mono", value: s.to, placeholder: "news@yourdomain.com", "aria-label": "To patterns", oninput: (e) => { s.to = e.target.value; sync(); } })),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Categories"),
				h("input", { class: "c1 mono", value: s.categories, placeholder: "newsletter, marketing", "aria-label": "Categories", oninput: (e) => { s.categories = e.target.value; sync(); } })),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Exclude from"),
				h("input", { class: "c1 mono", value: s.excludeFrom, placeholder: "billing@example.org", "aria-label": "Exclude from", oninput: (e) => { s.excludeFrom = e.target.value; } })),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Forward to"),
				h("input", { class: "c1 mono", type: "email", value: s.forwardTo, placeholder: "Optional email address", "aria-label": "Forward to", oninput: (e) => { s.forwardTo = e.target.value; } })),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Local copy"),
				seg([["keep", "Keep"], ["archive", "Archive"], ["trash", "Trash"]], s.dispose, (v) => { s.dispose = v; render(); }, "Local disposal")),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Only newsletters"),
				tg(!!s.onlyNewsletters, "Only route newsletters and bulk mail", () => { s.onlyNewsletters = !s.onlyNewsletters; render(); }),
				h("small", {}, "Protects login codes, receipts, and Important mail.")),
		], saveBtn);
	},
	newSplit: () => {
		const s = sheet;
		const create = () => s.name.trim() && validConditions() && act(async () => {
			const id = splitSlug(s.name, M.splits);
			const next = M.splits.concat([{
				id,
				name: s.name.trim(),
				rule: "category:" + id,
				...(s.overrides ? { overrides: s.overrides } : {}),
				kind: "category",
				enabled: true,
				onlyHere: true,
				mac: "tab",
				iPhone: "stack",
				description: s.description.trim(),
				exclude: s.exclude.trim(),
				defaultImportance: "normal",
				allowActionRequired: true,
				protectFromRouting: true,
				rollups: [],
			}]);
			await saveSplits(next);
			sheet = null;
			go("#mail/sorting/" + encodeURIComponent(id));
		});
		const add = btn("Create split", create, "pri", !s.name.trim());
		const name = h("input", { class: "c1", value: s.name, maxlength: "80", placeholder: "e.g. Travel", "aria-label": "Name",
			oninput: (e) => { s.name = e.target.value; add.disabled = !s.name.trim(); } });
		return sheetBox("New split", [
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Name"), name),
			sortingRules(s),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "What goes here"), h("textarea", { class: "c1", value: s.description, maxlength: "600", placeholder: "Describe in plain English what emails belong here", oninput: (e) => { s.description = e.target.value; } })),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Keep out"), h("textarea", { class: "c1", value: s.exclude, maxlength: "400", placeholder: "Optional exclusions", oninput: (e) => { s.exclude = e.target.value; } })),
		], add);
	},
	rollup: () => {
		const s = sheet;
		const saveRollup = () => {
			if (!s.name.trim() || !splitDraft) return;
			const id = s.id || splitSlug(s.name, splitDraft.rollups || []);
			const obj = {
				id,
				name: s.name.trim(),
				...(s.groupLabel.trim() ? { groupLabel: s.groupLabel.trim() } : {}),
				...(s.description.trim() ? { description: s.description.trim() } : {}),
				...(s.rule.trim() ? { rule: s.rule.trim() } : {}),
				enabled: !!s.enabled,
			};
			splitDraft.rollups = splitDraft.rollups || [];
			if (s.index >= 0) splitDraft.rollups[s.index] = obj;
			else splitDraft.rollups.push(obj);
			dirty = true;
			clearSplitPreview();
			sheet = null;
			render();
		};
		const incomplete = () => !s.name.trim() || (!s.rule.trim() && !(M.aiEnabled && s.description.trim()));
		const ok = btn(s.index >= 0 ? "Update rollup" : "Add rollup", saveRollup, "pri", incomplete());
		const refreshBtn = () => { ok.disabled = incomplete(); };
		return sheetBox(s.index >= 0 ? "Edit rollup" : "New rollup", [
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Name"), h("input", { class: "c1", value: s.name, maxlength: "80", placeholder: "e.g. Shipping updates", oninput: (e) => { s.name = e.target.value; refreshBtn(); } })),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Group label"), h("input", { class: "c1", value: s.groupLabel, maxlength: "60", placeholder: "Optional (e.g. GitHub)", oninput: (e) => { s.groupLabel = e.target.value; } })),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "What goes here"), h("textarea", { class: "c1", value: s.description, maxlength: "400", placeholder: "Plain-English contextual description for this rollup", oninput: (e) => { s.description = e.target.value; refreshBtn(); } })),
			ruleEditor(s, refreshBtn),
		], ok);
	},
	rule: () => {
		const s = sheet;
		const options = (list, value, pick, label) => h("select", { "aria-label": label, onchange: (e) => { pick(e.target.value); render(); } },
			h("option", { value: "", selected: !value }, "Choose"), list.map((c) => h("option", { value: c.id, selected: c.id === value }, c.name)));
		const from = C.calendars.find((c) => c.id === s.sourceId);
		const canCreate = () => Boolean(s.sourceId && s.destId && (s.showAs !== "label" || s.label.trim()));
		const submit = () => canCreate() && act(async () => {
			const res = await jmap("CalendarSyncRule/set", { create: { n: { sourceId: s.sourceId, destId: s.destId, bothWays: s.bothWays && from.writable, showAs: s.showAs, label: s.label } } });
			sheet = null; go("#calendar/sync/" + res.created.n.id);
		});
		const createBtn = btn("Create rule", submit, "pri", !canCreate());
		const label = h("input", { value: s.label, maxlength: "80", placeholder: "Label", "aria-label": "Label",
			oninput: (e) => { s.label = e.target.value; createBtn.disabled = !canCreate(); },
			onkeydown: (e) => e.key === "Enter" && submit() });
		return sheetBox("New sync rule", [
			h("div", { class: "fl" }, h("span", { class: "lb" }, "From"), options(C.calendars, s.sourceId, (v) => { s.sourceId = v; if (s.destId === v) s.destId = ""; }, "From")),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "To"), options(C.calendars.filter((c) => c.writable && c.id !== s.sourceId), s.destId, (v) => { s.destId = v; }, "To")),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Both ways"), tg(s.bothWays && !!from && from.writable, "Both ways", () => { if (from && from.writable) { s.bothWays = !s.bothWays; render(); } })),
			h("div", { class: "fl" }, h("span", { class: "lb" }, "Show as"), seg(SHOW, s.showAs, (v) => { s.showAs = v; render(); }, "Show as"), s.showAs === "label" && label),
		], createBtn);
	},
};

async function createKey(name) {
	const o = await call("POST", "/admin/api/agents/options", { name });
	return call("POST", "/admin/api/agents", { name, assertion: await assertPasskey(o) });
}

async function removePasskey(id) {
	const path = "/admin/api/passkeys/" + encodeURIComponent(id);
	const o = await call("POST", path + "/delete-options");
	await call("DELETE", path, { approval: await assertPasskey(o) });
}

async function assertPasskey(o) {
	const cred = await navigator.credentials.get({ publicKey: {
		challenge: unb64u(o.challenge),
		rpId: o.rpId,
		userVerification: "required",
		allowCredentials: o.ids.map((id) => ({ type: "public-key", id: unb64u(id) })),
	} });
	const r = cred.response;
	return { id: cred.id, clientDataJSON: b64u(r.clientDataJSON),
		authenticatorData: b64u(r.authenticatorData), signature: b64u(r.signature) };
}

async function addPasskey(name) {
	if (!window.PublicKeyCredential || !navigator.credentials?.create)
		throw new Error("Open My account in a browser that supports passkeys.");
	const o = await call("POST", "/admin/api/passkeys/options");
	const approval = o.approval ? await assertPasskey(o.approval) : undefined;
	const cred = await navigator.credentials.create({ publicKey: {
		challenge: unb64u(o.challenge),
		rp: o.rp,
		user: { id: new TextEncoder().encode(o.user.id), name: o.user.name, displayName: o.user.name },
		pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -8 }, { type: "public-key", alg: -257 }],
		authenticatorSelection: { residentKey: "required", userVerification: "required" },
		attestation: "none",
		excludeCredentials: o.exclude.map((id) => ({ type: "public-key", id: unb64u(id) })),
	} }).catch((e) => {
		if (e.name === "NotAllowedError") throw new Error("Passkey setup didn’t finish. Try again or open My account in Safari or Chrome.");
		if (e.name === "InvalidStateError") throw new Error("This passkey is already registered. Choose another device or password manager.");
		throw e;
	});
	const r = cred.response;
	await call("POST", "/admin/api/passkeys", { id: cred.id, clientDataJSON: b64u(r.clientDataJSON), authenticatorData: b64u(r.getAuthenticatorData()),
		publicKey: b64u(r.getPublicKey()), alg: r.getPublicKeyAlgorithm(), name, approval });
}

const gerror = new URLSearchParams(location.search).get("gerror");
if (gerror) { err = GERRORS[gerror] || "Google sign-in failed"; history.replaceState(null, "", location.pathname + location.hash); }
let dirty = false, lastHash = location.hash;
app.addEventListener("input", () => { if (!sheet) dirty = true; if (splitDraft && splitPreview) clearSplitPreview(); });
addEventListener("beforeunload", (e) => { if (dirty && (splitDraft || vacationDraft)) { e.preventDefault(); e.returnValue = ""; } });
addEventListener("hashchange", () => {
	if (dirty && (splitDraft || vacationDraft) && location.hash !== lastHash) {
		if (!confirm("Discard unsaved changes?")) {
			history.replaceState(null, "", location.pathname + lastHash);
			return;
		}
	}
	lastHash = location.hash;
	dirty = false; err = ""; notice = ""; sheet = null; splitPreview = null; splitDraft = null; vacationDraft = null; render();
});
addEventListener("keydown", (e) => { if (e.key === "Escape" && sheet && !(sheet.kind === "key" && sheet.made)) closeSheet(); });
load().catch((e) => { app.textContent = e.message; });
setInterval(() => { if (!registeringPasskey && !sheet && document.visibilityState === "visible" && document.activeElement === document.body && !dirty) load().catch(() => {}); }, 30000);
`;
