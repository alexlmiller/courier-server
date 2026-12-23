// SPDX-License-Identifier: AGPL-3.0-only
// One frame for settings pages. Only render labels and links authorized for the signed-in role.
// Page content passed to portal() is application HTML. Escape dynamic values before passing it.
const paths = {
	home: "M3 10 12 3l9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z",
	mail: "M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM3 7l9 6 9-6",
	calendar:
		"M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM7 3v4m10-4v4M3 10h18M7 14h2m3 0h2m-7 3h2",
	google:
		"M9 15l6-6m-1-3 1-1a4 4 0 1 1 6 6l-4 4a4 4 0 0 1-6 0m-1 3-1 1a4 4 0 1 1-6-6l4-4a4 4 0 0 1 6 0",
	activity: "M3 12a9 9 0 1 0 2-5l-2 2m0-5v5h5m4-2v6l3 2",
	access: "m12 3 8 3v5c0 5-3 8-8 11-5-3-8-6-8-11V6zM8.5 12l2.5 2.5 4.5-5",
	permissions: "M14 14a6 6 0 1 0-4-4l-7 7v4h4v-3h3v-2zM16 8h.01",
	apps: "M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2ZM10 18h4",
	accounts:
		"M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM2 21v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2m1-17a4 4 0 0 1 0 8m2 3a4 4 0 0 1 3 4v2",
	shared: "M2 13l4-9h12l4 9v6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1zM2 13h6a4 4 0 0 0 8 0h6",
	routing: "M8 5h11l-3-3m3 3-3 3M8 19h11l-3-3m3 3-3 3M3 12h4a4 4 0 0 1 4 4v3m0-14v3a4 4 0 0 1-4 4",
	clients:
		"M8 18H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2v1M6 21h4M2 14h7m4-3h9v10h-9zm4 7h1",
	integrations: "M9 2v5m6-5v5M5 7h14m-2 0v5a5 5 0 0 1-10 0V7m5 10v5",
	recovery: "M17 19a5 5 0 1 0 1-10A7 7 0 0 0 4.5 10 4.6 4.6 0 0 0 7 19m5 2V11l-4 4m4-4 4 4",
	health: "M2 13h5l3-9 4 16 3-10 2 3h3",
	changes: "M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1",
	system: "M3 4h18v6H3zM3 14h18v6H3zM7 7h1M7 17h1",
	search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6",
	menu: "M3 6h18M3 12h18M3 18h18",
};
const icon = (key: keyof typeof paths) =>
	`<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="${paths[key]}"/></svg>`;
// Three-blade Mercury wing emblem on warm obsidian.
const mark = `<svg aria-hidden="true" viewBox="0 0 64 64" width="34" height="34">
<defs>
<linearGradient id="cp-bg" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#37342f"/><stop offset="1" stop-color="#11120d"/></linearGradient>
<linearGradient id="cp-rim" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#ffffff" stop-opacity=".26"/><stop offset="1" stop-color="#ffffff" stop-opacity=".06"/></linearGradient>
<linearGradient id="cp-b1" x1="7.5" y1="7" x2="52.6" y2="39.5" gradientUnits="userSpaceOnUse"><stop stop-color="#f7f6f2"/><stop offset=".52" stop-color="#e6e5e1"/><stop offset="1" stop-color="#bebcba"/></linearGradient>
<linearGradient id="cp-b2" x1="14.8" y1="23.8" x2="54.6" y2="48.8" gradientUnits="userSpaceOnUse"><stop stop-color="#d9d8d5"/><stop offset=".55" stop-color="#c2c1be"/><stop offset="1" stop-color="#a3a29e"/></linearGradient>
<linearGradient id="cp-b3" x1="22.9" y1="38.9" x2="56.6" y2="57" gradientUnits="userSpaceOnUse"><stop stop-color="#ee9c70"/><stop offset=".48" stop-color="#d47b52"/><stop offset="1" stop-color="#b85f3a"/></linearGradient>
</defs>
<rect width="64" height="64" rx="14.5" fill="url(#cp-bg)"/>
<rect x=".45" y=".45" width="63.1" height="63.1" rx="14.05" fill="none" stroke="url(#cp-rim)" stroke-width=".9"/>
<path fill="url(#cp-b1)" d="M7.5 7 47.75 30.56c2 1.19 3.13 2.69 3.69 4.69L52.56 39.5 16.5 20.38C12.63 18.31 9.88 15.13 7.5 7Z"/>
<path fill="url(#cp-b2)" d="M14.81 23.81 53 42.88l1.63 5.87L23 35c-3.37-1.5-6.06-4.87-8.19-11.19Z"/>
<path fill="url(#cp-b3)" d="M22.88 38.94 55.13 51.88 56.56 57 31.5 48.75c-3.25-1.06-6.12-3.62-8.62-9.81Z"/>
</svg>`;
const escapeText = (s: string) =>
	s
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
type Page = "home" | "server" | "permissions" | "google" | "activity" | "health";
type Item = [keyof typeof paths, string, string, string?];
type Group = [string, Item[]];

function links(env: Env, server: boolean): Group[] {
	if (server)
		return [
			[
				"Household",
				[
					[
						"accounts",
						"Accounts",
						"/admin/server/#accounts",
						"member add role administrator suspend login",
					],
					["access", "Cloudflare Access", "/admin/server/#access", "sync login policy sign in"],
					["shared", "Shared inboxes", "/admin/server/#shared", "mailboxes members permissions"],
				],
			],
			[
				"Configuration",
				[
					[
						"routing",
						"Mail routing",
						"/admin/server/#routing",
						"aliases sending address plus tags incoming catch all",
					],
					[
						"clients",
						"Other clients",
						"/admin/server/#clients",
						"protocols jmap caldav carddav warp",
					],
					["apps", "App links", "/admin/server/#apps", "testflight github downloads"],
					[
						"integrations",
						"Integrations",
						"/admin/server/#integrations",
						"google oauth apns secrets credentials keys provisioning email",
					],
				],
			],
			[
				"Operations",
				[
					["health", "Server health", "/admin/health/", "report errors alerts"],
					["recovery", "Recovery", "/admin/server/#recovery", "backup restore"],
					["changes", "Approved changes", "/admin/server/#changes", "audit log"],
				],
			],
		];
	const personal: Item[] = [
		["home", "Overview", "/admin/#home"],
		["mail", "Mail", "/admin/#mail", "addresses smtp servers sending signatures"],
		[
			"mail",
			"Mail sorting",
			"/admin/#mail/sorting",
			"splits rules rollups important marketing commerce digest",
		],
		[
			"mail",
			"Spam & alerts",
			"/admin/#mail/spam-alerts",
			"hybrid spam block allow vip mute routing forwards",
		],
		["mail", "Vacation responder", "/admin/#mail/vacation", "out of office vacation auto reply"],
		["calendar", "Calendar", "/admin/#calendar", "events feeds alerts"],
		["calendar", "Calendar accounts", "/admin/#calendar/accounts", "linked google"],
		["calendar", "Sync rules", "/admin/#calendar/sync", "calendar events"],
		["google", "Google connections", "/admin/google/", "gmail import calendar takeout sync"],
	];
	const setup: Item[] = [
		["access", "Security", "/admin/#access", "devices sign in passkeys"],
		["access", "Agents", "/admin/#access/agents", "mcp agent keys"],
		["apps", "Apps", "/admin/#apps", "testflight iphone mac downloads notifications qr"],
	];
	if (env.HOUSEHOLD) {
		if (env.HOUSEHOLD.boxes.length > 1)
			personal.push(["activity", "Shared activity", "/admin/activity/", "inbox history changes"]);
		setup.splice(2, 0, [
			"permissions",
			"App permissions",
			"/admin/account/",
			"app passwords agent key access",
		]);
	} else setup.push(["system", "System", "/admin/#system", "secrets health backups"]);
	return [
		["Personal", personal],
		["Setup", setup],
	];
}

export function portal(env: Env, active: Page, inner: string): string {
	const server = active === "server" || active === "health";
	const id = env.HOUSEHOLD?.boxes[0]?.address;
	const host = new URL(env.PUBLIC_ORIGIN).hostname;
	const label = server ? host : (id ?? host);
	const selected = active === "server" ? "accounts" : active;
	const context = server ? "Server" : "My account";
	const switcher = env.HOUSEHOLD?.operator
		? `<nav class="cp-switch" aria-label="Settings area">
 <a href="/admin/"${server ? "" : ' aria-current="page"'}>My account</a>
 <a href="/admin/server/"${server ? ' aria-current="page"' : ""}>Server</a></nav>`
		: "";
	function navLink([key, title, href, terms = ""]: Item) {
		// Subpages only appear in search results. Their parent owns the active state.
		const subpage = href.startsWith(`/admin/#${key}/`);
		const state = subpage
			? "hidden"
			: `data-key="${key}"${selected === key ? ' aria-current="page"' : ""}`;
		return `<a href="${href}" ${state} data-terms="${terms}">${icon(key)}<span>${title}</span></a>`;
	}
	const nav = links(env, server)
		.map(
			([name, items]) =>
				`<div class="cp-group"><div class="cp-caption">${name}</div>${items.map(navLink).join("")}</div>`,
		)
		.join("");
	return `<div class="cp-layout" data-view="${active}">
 <div class="cp-rail">
 <header class="cp-header">
 <a class="cp-brand" href="${server ? "/admin/server/" : "/admin/"}">${mark}<span>Courier</span></a>
 <span class="cp-host">${icon("system")}<span>${escapeText(host)}</span></span>
 ${switcher}
 <button id="cp-toggle" type="button" aria-label="Settings menu" aria-expanded="false" aria-controls="cp-menu">${icon("menu")}</button>
 </header>
 <aside id="cp-menu">
 <label class="cp-search">${icon("search")}<input id="cp-find" type="search" placeholder="Find settings" aria-label="Find settings" aria-controls="cp-links" aria-keyshortcuts="/" autocomplete="off" autocapitalize="off" spellcheck="false"><kbd aria-hidden="true">/</kbd></label>
 <nav id="cp-links" aria-label="${context} navigation" class="cp-nav">${nav}</nav>
 <p role="status" id="cp-result"></p>
 <div class="cp-theme" role="group" aria-label="Appearance">
  <button type="button" data-theme="light" aria-pressed="false">Light</button>
  <button type="button" data-theme="dark" aria-pressed="false">Dark</button>
  <button type="button" data-theme="system" aria-pressed="true">System</button>
 </div>
 <div class="cp-identity"><span class="cp-avatar" aria-hidden="true">${server ? icon("system") : escapeText(label[0]?.toUpperCase() ?? "")}</span>
 <div><b>${context}</b><span>${escapeText(label)}</span></div></div>
 </aside></div>
 <main id="cp-main" tabindex="-1">${inner}</main></div>
 <script src="/admin/shell.js"></script>`;
}

export const SHELL_JS = String.raw`
(()=>{
const root=document.querySelector('.cp-layout');
const toggle=document.getElementById('cp-toggle');
const nav=root.querySelector('.cp-nav');
const main=document.getElementById('cp-main');
const view=root.dataset.view;
// Search the current area's links, including the tabs inside each section.
const filter=document.getElementById('cp-find');
const status=document.getElementById('cp-result');
const narrow=window.matchMedia('(max-width: 860px)');
const links=Array.from(nav.querySelectorAll('a'));
const items=links.filter(a=>a.dataset.key);
function search(){
 const query=filter.value.trim().toLowerCase();
 const words=query.split(/\s+/);
 let first,preferred;
 for(const link of links){
  const label=link.textContent.toLowerCase();
  const text=label+' '+link.dataset.terms;
  link.hidden=query?!words.every(word=>text.includes(word)):!link.dataset.key;
  link.removeAttribute('data-result');
  if(link.hidden)continue;
  first??=link;
  if(label.includes(query))preferred??=link;
 }
 for(const group of nav.children)group.hidden=!group.querySelector('a:not([hidden])');
 status.textContent=first?'':'No matching settings';
 const best=preferred||first;
 if(query)best?.setAttribute('data-result','');
 return best;
}
function resetSearch(){
 filter.value='';
 search();
}
filter.addEventListener('input',search);
filter.addEventListener('keydown',e=>{
 if(e.key==='Escape'&&filter.value){
  e.preventDefault();e.stopPropagation();resetSearch();
 }else if(e.key==='Enter'&&filter.value.trim()){
  e.preventDefault();
  const link=search();
  if(link){link.click();main.focus({preventScroll:true})}
 }else if(e.key==='ArrowDown'){
  e.preventDefault();search()?.focus();
 }
});
nav.addEventListener('click',e=>{if(e.target.closest('a')&&filter.value)resetSearch()});
document.addEventListener('keydown',e=>{
 if(e.key!=='/'||e.ctrlKey||e.metaKey||e.altKey||e.target.isContentEditable||
  e.target.closest('input,textarea,select')||root.querySelector('dialog[open],[aria-modal=true]'))return;
 e.preventDefault();
 if(narrow.matches)menu(true);
 filter.focus();filter.select();
});

function menu(open){
 root.classList.toggle('cp-open',open);
 toggle.setAttribute('aria-expanded',String(open));
 if(!open&&filter.value)resetSearch();
 if(open){
  const selected=nav.querySelector('[aria-current]')||nav.querySelector('a');
  selected.focus({preventScroll:true});
  const menuPanel=nav.parentElement;
  menuPanel.scrollTop=Math.max(0,selected.offsetTop-nav.offsetTop-menuPanel.clientHeight/2);
 }
}
function active(){
 if(!['home','server'].includes(view))return;
 const name=location.hash.slice(1).split('/')[0];
 const match=items.find(a=>a.dataset.key===name && a.pathname===location.pathname)||items[0];
 for(const item of items)if(item===match)item.setAttribute('aria-current','page');else item.removeAttribute('aria-current');
 document.title=match.textContent+' · '+(view==='server'?'Server':'My account')+' · Courier';
}
toggle.onclick=()=>menu(!root.classList.contains('cp-open'));
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&root.classList.contains('cp-open')){menu(false);toggle.focus({preventScroll:true})}});
document.addEventListener('click',e=>{
 if(!root.classList.contains('cp-open')||toggle.contains(e.target))return;
 if(e.target.closest('a')||!e.target.closest('.cp-rail')){menu(false);if(e.target.closest('a'))main.focus({preventScroll:true});else toggle.focus({preventScroll:true})}
});
document.addEventListener('focusin',e=>{if(root.classList.contains('cp-open')&&!e.target.closest('.cp-rail'))menu(false)});
narrow.addEventListener('change',()=>menu(false));
window.addEventListener('hashchange',()=>{active();window.scrollTo(0,0)});
active();
const themeKey='courier.admin.theme';
const themeButtons=Array.from(root.querySelectorAll('.cp-theme [data-theme]'));
function applyTheme(mode){
 const next=mode==='light'||mode==='dark'?mode:'system';
 if(next==='system')document.documentElement.removeAttribute('data-appearance');
 else document.documentElement.setAttribute('data-appearance',next);
 for(const b of themeButtons){
  const on=b.dataset.theme===next;
  b.classList.toggle('on',on);
  b.setAttribute('aria-pressed',String(on));
 }
}
let savedTheme='system';
try{savedTheme=localStorage.getItem(themeKey)||'system'}catch{}
applyTheme(savedTheme);
for(const b of themeButtons){
 b.addEventListener('click',()=>{
  const mode=b.dataset.theme;
  try{if(mode==='system')localStorage.removeItem(themeKey);else localStorage.setItem(themeKey,mode)}catch{}
  applyTheme(mode);
 });
}
})();
`;
export const SHELL_CSS = `
:root{
 color-scheme:light dark;--bg:#fbfaf7;--ink:#1f1c18;--mut:#5c564d;--line:#e4ded4;--edge:#cbc3b6;--surface:#ffffff;
 --accent:#9a4012;--solid:#b54d16;--solid-hover:#963d0e;--tint:#faece2;--soft:#f0ece4;--rail:#f5f2ec;
 --brand:#ef6a12;--ember:#a64204;--apricot:#fff1e5;--pixel:#ffb878;
 --ok:#0b7044;--warn:#884306;--bad:#b42025;--success-bg:#e4f6eb;--warning-bg:#fff6e7;--danger-bg:#fff0f0;
 --shadow:0 1px 2px #191d2408;--radius:9px;--control:6px;--rail-width:260px;--bar-height:68px
}
:root[data-appearance="light"]{color-scheme:light}
:root[data-appearance="dark"]{
 color-scheme:dark;--bg:#131110;--ink:#f2ede6;--mut:#b5ada2;--line:#36312a;--edge:#524b41;--surface:#1e1b18;
 --accent:#f3a166;--solid:#c2551b;--solid-hover:#a84714;--tint:#382315;--soft:#292520;--rail:#191614;
 --brand:#ff8738;--ember:#ffab69;--apricot:#432810;--pixel:#884522;
 --ok:#7adbb4;--warn:#ffc984;--bad:#ff9d9d;--success-bg:#14372c;--warning-bg:#3d2a16;--danger-bg:#472223;--shadow:none
}
@media(prefers-color-scheme:dark){
 :root:not([data-appearance="light"]){
  --bg:#131110;--ink:#f2ede6;--mut:#b5ada2;--line:#36312a;--edge:#524b41;--surface:#1e1b18;
  --accent:#f3a166;--solid:#c2551b;--solid-hover:#a84714;--tint:#382315;--soft:#292520;--rail:#191614;
  --brand:#ff8738;--ember:#ffab69;--apricot:#432810;--pixel:#884522;
  --ok:#7adbb4;--warn:#ffc984;--bad:#ff9d9d;--success-bg:#14372c;--warning-bg:#3d2a16;--danger-bg:#472223;--shadow:none
 }
}
*,*::before,*::after{box-sizing:border-box}
html{scroll-padding-top:calc(var(--bar-height) + 20px)}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
h1,h2,h3,p{margin:0}
h1,h2,h3{line-height:1.25;text-wrap:balance}
h1{font-size:clamp(28px,3vw,32px);letter-spacing:-.028em;line-height:1.2;font-weight:670}
h2{font-size:20px;letter-spacing:-.018em;font-weight:630}
h3{font-size:17px;letter-spacing:-.015em;font-weight:650}
b,strong{font-weight:640}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline;text-underline-offset:3px}
small{font-size:14px}
button,input,select,textarea{font:inherit;color:inherit}
button{cursor:pointer;text-align:inherit;background:none;padding:0;border:0}
button:disabled{cursor:default;opacity:.52}
input:not([type=checkbox],[type=radio],[type=color],[type=range]),select,textarea{
 min-width:0;max-width:100%;font-size:16px;line-height:1.35;min-height:44px;border:1px solid var(--edge);border-radius:var(--control);
 padding:9px 12px;background:var(--surface);box-shadow:0 1px 2px #17243e05}
input[type=checkbox],input[type=radio]{width:19px;height:19px;accent-color:var(--solid);margin:0;vertical-align:middle;flex-shrink:0}
::placeholder{color:var(--mut);opacity:.86}
textarea{resize:vertical}
select,summary{cursor:pointer}
:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
:disabled{cursor:default}
::selection{background:var(--tint);color:var(--accent)}
.muted{color:var(--mut)}
.panel{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow);padding:20px;min-width:0}
.page-head{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;margin-bottom:24px}
.page-head p{color:var(--mut);margin-top:6px}
.btn,#cp-toggle{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:42px;text-align:center;line-height:1.3;
 background:var(--surface);font-size:15px;font-weight:600;padding:9px 15px;border-radius:var(--control);color:var(--ink);border:1px solid var(--edge);box-shadow:0 1px 2px #16244708;max-width:100%}
.btn:hover:not(:disabled),#cp-toggle:hover{background:var(--soft);text-decoration:none}
.btn.pri{background:var(--solid);color:white;border-color:var(--solid);box-shadow:inset 0 0 0 1px #0c499544,0 1px 2px #283a5321}
.btn.pri:hover:not(:disabled){background:var(--solid-hover)}
.btn.sm{min-height:38px;padding:7px 12px;font-size:14px}
.btn.danger{color:var(--bad);background:var(--surface)}
.btn.danger:hover:not(:disabled){background:var(--danger-bg)}
.pill{display:inline-flex;align-items:center;justify-content:center;padding:4px 10px;border-radius:5px;line-height:1.35;font-size:14px;font-weight:600;background:var(--soft);color:var(--mut)}
.cp-layout{display:grid;grid-template-columns:var(--rail-width) minmax(0,1fr);grid-template-rows:var(--bar-height) 1fr;min-height:100dvh}
.cp-rail{display:contents}
.cp-header{position:sticky;top:0;grid-column:1/-1;display:flex;align-items:center;padding:0 28px 0 22px;gap:24px;background:var(--surface);border-bottom:1px solid var(--line);z-index:3}
.cp-brand{display:inline-flex;align-items:center;justify-content:center;gap:10px;min-height:44px;letter-spacing:-.048em;font-size:25px;color:var(--ink);font-weight:720}
.cp-brand svg{width:34px;height:34px;flex:none}
.cp-brand:hover,.cp-nav a:hover,.cp-switch a:hover{text-decoration:none}
.cp-host{display:flex;align-items:center;gap:10px;min-width:0;border-left:1px solid var(--edge);padding-left:24px;font-size:15px;font-weight:500}
.cp-host svg{color:var(--mut);flex-shrink:0;width:19px}
.cp-host span{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.cp-switch{align-self:stretch;display:flex;gap:8px;margin-left:auto;flex-shrink:0}
.cp-switch a{position:relative;display:flex;align-items:center;justify-content:center;font-size:15px;font-weight:500;line-height:1.3;color:var(--mut);padding:0 16px;min-height:44px}
.cp-switch a:hover{background:var(--rail);color:var(--ink)}
.cp-switch a[aria-current]{font-weight:650;color:var(--ink)}
.cp-switch a[aria-current]::after{content:"";position:absolute;bottom:-1px;left:6px;right:6px;height:3px;background:var(--brand)}
#cp-menu{position:sticky;top:var(--bar-height);height:calc(100dvh - var(--bar-height));display:flex;flex-direction:column;background:var(--rail);border-right:1px solid var(--line);min-height:0;overflow:auto}
#cp-toggle{display:none}
.cp-search{display:flex;align-items:center;gap:8px;cursor:text;margin:20px 16px 0;padding:0 10px 0 12px;background:var(--surface);border:1px solid var(--edge);border-radius:var(--control);color:var(--mut);box-shadow:var(--shadow)}
.cp-search:focus-within{outline:2px solid var(--accent);outline-offset:1px}
.cp-search svg{flex:none;width:18px}
.cp-search #cp-find{appearance:none;border:0;outline:0;background:none;padding:8px 0;box-shadow:none;flex:1;width:100%;color:var(--ink);min-height:40px}
.cp-search kbd{border:1px solid var(--line);border-radius:4px;min-width:21px;text-align:center;font:14px/21px ui-monospace,monospace}
.cp-search input:not(:placeholder-shown)+kbd{display:none}
.cp-nav{padding:0 12px 24px}
.cp-nav [hidden]{display:none}
.cp-group:not([hidden])~.cp-group{position:relative;padding-top:1px;margin-top:14px}
.cp-group:not([hidden])~.cp-group::before{content:"";position:absolute;inset:0 10px auto;height:1px;background:var(--line)}
.cp-caption{margin:19px 12px 6px;color:var(--mut);font-size:14px;font-weight:580}
.cp-nav a{display:flex;align-items:center;min-height:44px;gap:12px;padding:9px 12px;margin:1px 0;border-radius:var(--control);color:var(--ink);font-weight:450;letter-spacing:-.01em}
.cp-nav svg{width:20px;flex-shrink:0;color:var(--mut)}
.cp-nav a:hover{background:color-mix(in srgb,var(--ink) 6%,transparent)}
.cp-nav a[aria-current]{font-weight:610;background:var(--apricot);color:var(--ink);box-shadow:inset 3px 0 var(--brand)}
.cp-nav a[aria-current] svg{color:var(--ember)}
.cp-search:focus-within+.cp-nav a[data-result]::after{content:"↵";font-size:17px;line-height:1;color:var(--mut);margin-left:auto}
.cp-nav a[data-attention]:not([data-result])::after{content:"";width:8px;height:8px;border-radius:50%;background:var(--warn);margin-left:auto}
#cp-result:not(:empty){margin:0 20px 14px;color:var(--mut)}
.cp-theme{display:grid;grid-template-columns:repeat(3,1fr);gap:2px;margin:auto 16px 12px;padding:3px;background:var(--soft);border:1px solid var(--line);border-radius:var(--control)}
.cp-theme button{min-height:32px;padding:4px 6px;border-radius:4px;font-size:13px;font-weight:500;color:var(--mut);text-align:center}
.cp-theme button.on{background:var(--surface);color:var(--ink);font-weight:620;box-shadow:0 1px 3px #19233a24}
.cp-identity{margin:0 16px;display:flex;gap:12px;align-items:center;padding:18px 2px;border-top:1px solid var(--line);overflow-wrap:anywhere;font-size:15px;line-height:1.4}
@media(min-width:861px){.cp-layout:is([data-view=server],[data-view=health]) .cp-identity{display:none}}
.cp-identity div{min-width:0}.cp-identity div span{display:block;color:var(--mut);font-size:14px;margin-top:2px}
.cp-avatar{color:var(--ember);background:var(--apricot);border:1px solid color-mix(in srgb,var(--brand) 32%,var(--surface));display:grid;place-items:center;flex:0 0 38px;height:38px;border-radius:50%;font-size:17px;font-weight:650}
#cp-main{width:100%;max-width:1200px;margin:0 auto;padding:clamp(28px,3.2vw,48px) clamp(28px,4vw,56px) 80px;min-width:0;overflow-wrap:anywhere;outline:none}
@media(max-width:1090px){
 :root{--rail-width:240px}
 .cp-nav{padding-inline:10px}.cp-nav a{gap:10px;font-size:15px}
 #cp-main{padding-inline:26px}
}
@media(max-width:860px){
 :root{--bar-height:62px}
 .cp-layout{display:block}
 .cp-rail{display:block;position:sticky;top:0;z-index:2}
 .cp-header{padding:0 20px;gap:14px;height:var(--bar-height)}
 .cp-host{display:none}
 .cp-brand{gap:8px;font-size:22px;margin-right:auto}
 .cp-brand svg{width:32px;height:32px}
 #cp-toggle{display:flex;width:44px;height:44px;padding:0;box-shadow:none;border:0;background:none}
 .cp-switch{gap:0}.cp-switch a{padding:0 12px}
 #cp-menu{position:absolute;inset:100% 0 auto;display:none;height:auto;max-height:calc(100dvh - var(--bar-height) - 10px);overscroll-behavior:contain;border-right:0}
 .cp-open #cp-menu{display:flex;box-shadow:0 10px 30px #0d17362e}
 html:has(.cp-open){overflow:hidden}
 .cp-open::before{content:"";position:fixed;inset:0;z-index:1;background:#12121255}
 .cp-search{margin-top:16px}
 .cp-search kbd{display:none}
 .cp-search #cp-find{min-height:44px}
 .cp-nav{padding-bottom:12px}.cp-caption{margin-top:13px}
 .cp-identity{padding:14px 4px max(18px,env(safe-area-inset-bottom))}
 #cp-main{padding:25px 22px calc(44px + env(safe-area-inset-bottom))}
 .page-head{margin-bottom:20px}
}
@media(max-width:540px){
 .cp-header{padding:0 10px 0 16px;gap:6px}
 .cp-brand{font-size:20px;gap:7px}
 .cp-brand svg{width:30px;height:30px}
 .cp-switch a{padding:0 9px;font-size:14px}
 .panel{padding:16px}
 #cp-main{padding-inline:16px}
 h2{font-size:19px}
}
@media(max-width:374px){
 .cp-brand:has(+ .cp-host + .cp-switch) span{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
}
@media(pointer:coarse),(max-width:860px){.btn,.btn.sm{min-height:44px}}
@media(prefers-reduced-motion:no-preference){.btn,.cp-nav a,.cp-switch a{transition:background-color .14s,color .14s,border-color .14s}}
`;
