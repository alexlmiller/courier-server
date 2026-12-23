// SPDX-License-Identifier: AGPL-3.0-only
import { portal } from "../admin/shell";
import { officialTestFlightInvite } from "./model";

type Scope = "account" | "server";
export function html(scope: Scope, env: Env) {
	const title = scope === "server" ? "Server" : "App passwords &amp; permissions";
	const inner = `<div class="house">
<div class="page-head" id="heading"><h1>${title}</h1></div>
<div id="notice" role="status"></div><div id="review"></div>
<div id="pending"></div><div id="panels" aria-busy="true">Loading…</div>
</div>`;
	return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Courier</title><link rel="icon" href="/webmail/icon.svg"><link rel="stylesheet" href="/admin/shell.css">
<link rel="stylesheet" href="/admin/${scope}/styles.css"></head>
<body>${portal(env, scope === "server" ? "server" : "permissions", inner)}<script src="/admin/${scope}/app.js"></script></body></html>`;
}
export const style = `
.house{overflow-wrap:anywhere;min-width:0}
.house [hidden]{display:none!important}
.house .page-head{align-items:center;justify-content:space-between;flex-wrap:wrap;gap:14px}
.house .page-head p{margin-top:6px}
.house .panel{margin:0 0 18px}
.house .panel>p{color:var(--mut);margin-top:5px}
.house .panel>h2+.entry,.house .panel>p+.entry{margin-top:16px}
.house .entry{display:flex;align-items:center;flex-wrap:wrap;gap:12px;padding:16px 0;border-top:1px solid var(--line)}
.house .entry:first-child{border:0;padding-top:0}
.house .entry:last-child{padding-bottom:0}
.house .identity{display:flex;align-items:center;gap:12px;min-width:0;flex:1 1 245px}
.house .identity>span{min-width:0}
.house .entry strong{font-weight:600}
.house .entry small{display:block;font-size:14px;color:var(--mut);margin-top:2px}
.house .initial{display:grid;place-items:center;flex:none;width:42px;height:42px;border-radius:50%;font-weight:650;color:var(--accent);background:var(--tint);letter-spacing:-.03em}
.house .initial.moss{color:var(--ok);background:color-mix(in srgb,var(--ok) 12%,var(--surface))}
.house .initial.quiet{color:var(--mut);background:var(--soft)}
.house .actions{display:flex;gap:9px;flex-wrap:wrap;align-items:center}
.house .pill.blue{color:var(--accent);background:var(--tint)}
.house .pill.green{color:var(--ok);background:color-mix(in srgb,var(--ok) 10%,var(--surface))}
.house .pill.red{color:var(--bad);background:color-mix(in srgb,var(--bad) 10%,var(--surface))}
.house .entry .actions .pill{margin-right:6px}
.house .panel>.actions,.house form,.house .cluster,.house .panel>label{margin-top:18px}
.house form,.house .new-person{display:flex;align-items:end;flex-wrap:wrap;gap:14px}
.house .roster{flex-basis:100%;min-width:0}
.house .roster>p{margin:6px 0 14px;color:var(--mut)}
.house .roster .entry select{width:auto}
.house .new-person{padding:14px 0;border-top:1px solid var(--line)}
.house .new-person>label:first-child{flex-basis:100%}
.house .new-person button{align-self:end}
.house label{display:flex;min-width:0;flex:1 1 185px;flex-direction:column;gap:6px;font-size:14px;font-weight:550}
.house :is(input:not([type=checkbox]),select,textarea){width:100%;font-weight:400;min-width:0;max-width:100%}
.house textarea{min-height:112px;resize:vertical}
.house .check{flex-direction:row;align-items:center;flex:0 1 auto;min-height:44px;cursor:pointer;gap:9px}
.house .check input{width:18px;height:18px;min-height:0;margin:0;accent-color:var(--accent)}
.house .wide label{flex-basis:100%}
.house .panel a:not(.btn){color:var(--accent);font-weight:550}
.house .guide{margin-top:16px;border-top:1px solid var(--line);padding-top:12px}
.house .guide summary,.house .scopes summary{color:var(--accent);font-weight:560;padding-block:6px}
.house .guide ol{margin:10px 0 16px;padding-left:24px}
.house .guide li+li{margin-top:14px}
.house .guide .actions,.house .guide label,.house .scopes>div{margin:10px 0}
.house .guide code{display:block;user-select:all;font-size:14px;white-space:pre-wrap;overflow-wrap:anywhere}
.house .guide .actions,.house .scopes>div{background:var(--rail);border-radius:var(--control);padding:10px 12px}
.house .guide .actions code{flex:1 1 250px;min-width:0}
.house .guide .muted,.house .scopes{font-size:15px}
.house .guide a{text-decoration:underline;text-underline-offset:3px}
.house .entry h2{margin-right:auto}
.house input[type=file]{min-width:0;max-width:100%;font-size:16px}
.house input[type=file]::file-selector-button{margin-right:12px;border:0;color:var(--accent);font:inherit;background:var(--tint);padding:5px 10px;border-radius:var(--control);cursor:pointer}
@media(pointer:coarse),(max-width:860px){.house .guide summary,.house .scopes summary{padding-block:11px}.house input[type=file]::file-selector-button{min-height:44px}}
.house #notice:not(:empty){padding:14px 18px;background:var(--tint);margin-bottom:18px;border-radius:var(--control);white-space:pre-wrap}
.house #notice .actions{margin-top:10px}
.house #notice.error{color:var(--bad);background:color-mix(in srgb,var(--bad) 8%,var(--surface))}
.house:has(#review:not(:empty)) :is(#panels,#pending,.page-head>button){display:none}
.house #review .panel{border-color:var(--accent);outline:none}
.house .cluster h3{margin-bottom:12px}
.house .cluster>.actions{margin-top:14px}
.house .cluster>p{color:var(--mut)}
.house .panel>form+p{font-size:14px;margin-top:12px}
.house #review .summary{white-space:pre-wrap;margin-top:18px;line-height:1.65}
.house .empty{padding-block:12px}
@media(max-width:620px){
 .house .entry{gap:10px}
 .house .entry>.actions{flex:1 1 100%}
 .house .entry>.actions .pill{margin-right:auto}
 .house .entry>.actions .btn{padding-inline:10px}
 .house .entry .identity{flex-basis:185px}
 .house .roster .entry .identity,.house .roster .entry select{flex-basis:100%}
 .house .page-head > div{min-width:0}
 .house form label:not(.check),.house form>button{flex-basis:100%}
 .house .btn{min-height:44px}
}
@media(max-width:430px){
 .house .entry>.actions:has(button+button){display:grid;grid-template-columns:1fr 1fr}
 .house .entry>.actions:has(button+button) .pill{grid-column:1/-1;justify-self:start}
}
`;

const sharedScript = String.raw`
'use strict';
const $=id=>document.getElementById(id);
let state;
function el(tag,txt,css){const e=document.createElement(tag);if(txt!=null)e.textContent=txt;if(css)e.className=css;return e}
function actions(...items){const e=el('div',null,'actions');e.append(...items);return e}
function link(text,href,css=''){const a=el('a',text,css);a.href=href;return a}
function pill(text,css=''){return el('span',text,'pill '+css)}
function notice(text,error=false){
 $('notice').className=error?'error':'';
 $('notice').textContent=text;
 window.scrollTo(0,0);
}
function btn(text,fn,css='sm'){
 const b=el('button',text,'btn '+css);b.type='button';
 b.onclick=async()=>{b.disabled=true;try{await fn()}catch(e){notice(e.message,true)}finally{b.disabled=false}};
 return b;
}
async function api(path,body){
 const res=await fetch(location.pathname+path,body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{});
 if(!res.ok)throw Error([403,409,502].includes(res.status)?(await res.text()).slice(0,180):'Refresh and sign in again.');
 return res.json();
}
function panel(title,help,parent=$('panels')){
 const section=el('section',null,'panel');
 if(title)section.append(el('h2',title));
 if(help)section.append(el('p',help));
 parent.append(section);return section;
}
function row(parent,title,detail,end,avatar){
 const r=el('div',null,'entry'),identity=el('div',null,'identity'),text=el('span');
 if(avatar)identity.append(avatar);
 text.append(el('strong',title));if(detail)text.append(el('small',detail));
 identity.append(text);r.append(identity);
 if(end)r.append(end);
 parent.append(r);return r;
}
function initial(address,css=''){
 const parts=address.split('@')[0].split(/[._-]/).filter(Boolean);
 const letters=parts.slice(0,2).map(p=>p[0]).join('').toUpperCase();
 const e=el('span',letters||address[0].toUpperCase(),'initial '+css);
 e.setAttribute('aria-hidden','true');return e;
}
function field(parent,name,title,type){
 const check=type==='checkbox',label=el('label',title,check?'check':'');
 const input=el(Array.isArray(type)?'select':type==='json'?'textarea':'input');
 input.name=name;
 if(name==='id'||name==='target'){
  input.pattern='[a-z0-9][a-z0-9\\x2D]{0,39}';input.title='Use up to 40 lowercase letters, numbers or hyphens. Start with a letter or number.';
 }
 if(Array.isArray(type))for(const [value,text] of type)input.append(new Option(text,value));
 else if(type!=='json')input.type=type||'text';
 input.required=!check&&type!=='file'&&type!=='url'&&name!=='catchAll';
 input.autocapitalize='none';input.spellcheck=false;
 if(check)label.prepend(input);else label.append(input);
 parent.append(label);return input;
}
const services={jmap:'Mail',caldav:'Calendars',carddav:'Contacts'};
const protocols=Object.entries(services).map(([key,title])=>[key,title,'checkbox']);
const protocolNames=list=>list.map(k=>services[k]).join(', ')||'None';
function form(parent,op,fields,send,callback=plan){
 const f=el('form');
 for(const [name,title,type] of fields)field(f,name,title,type);
 const b=el('button',send,'btn pri');f.append(b);parent.append(f);
 f.onsubmit=async e=>{
  e.preventDefault();b.disabled=true;
  try{
   const input={op};
   for(const [name,,type] of fields){
    const control=f.elements.namedItem(name),value=type==='checkbox'?control.checked:control.value.trim();
    if(Object.hasOwn(services,name)){input.protocols??=[];if(value)input.protocols.push(name)}
    else input[name]=name==='catchAll'&&!value?null:value;
   }
   if(op==='password'&&!input.protocols.length)throw Error('Choose at least one protocol for this device.');
   await callback(input);
  }catch(e){notice(e.message,true)}finally{b.disabled=false}
 };
 return f;
}
function toggleSetup(card,label){
 card.hidden=true;card.id='setup';
 const toggle=btn(label,()=>{
  card.hidden=!card.hidden;
  toggle.setAttribute('aria-expanded',String(!card.hidden));
  toggle.textContent=card.hidden?label:'Cancel';
  if(!card.hidden)card.querySelector('input').focus();
 },'pri');
 toggle.setAttribute('aria-controls',card.id);toggle.setAttribute('aria-expanded','false');
 $('heading').append(toggle);
}
const unpack=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
const pack=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
async function assertion(o){
 if(!o.ids.length)throw Error('Use a server admin with a registered passkey.');
 const a=await navigator.credentials.get({publicKey:{challenge:unpack(o.challenge),rpId:o.rpId,userVerification:'required',allowCredentials:o.ids.map(id=>({type:'public-key',id:unpack(id)}))}});
 return {id:a.id,clientDataJSON:pack(a.response.clientDataJSON),authenticatorData:pack(a.response.authenticatorData),signature:pack(a.response.signature)};
}
async function confirmPlan(c,readValue){
 const body={planId:c.id};
 if(readValue)body.value=await readValue();
 body.assertion=await assertion(await api('options',{planId:c.id}));
 const result=await api('approve',body);
 const change=c.action;
 const addsPeople=change.op==='sharedInbox'&&change.members.some(m=>m.create);
 const membership=addsPeople||(change.op==='suspend'&&state.accounts.some(b=>b.id===change.account&&b.login))||(change.op==='account'&&change.login);
 if(membership)replaceHash('access');
 $('review').replaceChildren();
 try{await load()}catch(e){notice((result.password?'Copy this app password now.\n\n'+result.password+'\n\n':'')+'Saved. Refresh to see your changes.',true);return}
 if(change.op==='sharedInbox'){
  notice(change.address+' created.'+(addsPeople?' Update Cloudflare Access so new members can sign in.':''));
  const links=actions(link('Manage members','#shared','btn sm'));
  if(change.members.some(m=>m.member===state.principal))links.append(link('Connect Courier','/admin/#apps','btn sm'));
  $('notice').append(links);
  return;
 }
 if(membership)return notice('Saved. Compare logins to update who can sign in.');
 if(change.op==='account'&&!change.login)return notice(change.address+' created. Add yourself and anyone else who needs access.');
 if(change.op==='share'&&change.role!=='remove'){
  const inbox=address(change.account);
  if(change.member!==state.principal)return notice(address(change.member)+' can open '+inbox+' in Courier with their own login.');
  notice('You have access to '+inbox+'. ');
  $('notice').append(link('Connect Courier','/admin/#apps'),' · ',link('View activity','/admin/activity/box/'+encodeURIComponent(change.account)));
  return;
 }
 if(change.op==='secret'&&change.key==='GOOGLE_OAUTH_CLIENT'&&!change.remove){
  notice('Google client saved. ');
  $('notice').append(link('Link your own account','/admin/google/'));
  return;
 }
 if(change.op==='access')return notice('Cloudflare Access updated and verified.');
 if(change.op==='signOut')return notice('Signed out all agents using Access sign-in.');
 notice(result.password?'Copy this app password now. It is shown once.\n\n'+result.password:result.inTransport?'Check held sends before releasing anything.\n'+JSON.stringify(result,null,2):'Saved.');
}
function review(c){
 $('review').replaceChildren();
 const [title,summary]=describe(c.action);
 const section=panel(title,(c.actor==='browser'?'Requested by you':'Requested by '+c.actor)+' · Expires '+new Date(c.expires).toLocaleTimeString(),$('review'));
 section.append(el('div',summary,'summary'));
 let readValue;
 if(c.action.op==='secret'&&!c.action.remove){
  if(c.action.key==='GOOGLE_OAUTH_CLIENT')readValue=googleInput(section);
  else if(c.action.key==='PUSH_RELAY'){
   const url=field(section,'endpoint','Publisher URL','url'),token=field(section,'value','Installation token','password');
   url.placeholder='https://relay.example.org/v1/alerts';
   token.autocomplete='off';
   readValue=()=>{
    const endpoint=URL.canParse(url.value)?new URL(url.value):null;
    if(endpoint?.protocol!=='https:'||endpoint.pathname!=='/v1/alerts'||endpoint.username||endpoint.password||endpoint.search||endpoint.hash)
     throw Error('Use the publisher’s HTTPS URL ending in /v1/alerts.');
    if(!/^[!-~]+$/.test(token.value.trim()))throw Error('Enter the installation token from the publisher.');
    return JSON.stringify({url:endpoint.href,token:token.value.trim()});
   };
  }
  else{
   const secret=field(section,'value','New value',c.action.key==='APNS_KEY'?'json':'password');
   secret.autocomplete='off';
   readValue=()=>{
    if(!secret.value.trim()){secret.focus();throw Error('Enter a value.')}
    return secret.value;
   };
  }
 }
 const cancel=btn('Cancel',()=>{$('review').replaceChildren();notice('')},'');
 const confirm=btn('Confirm with passkey',()=>confirmPlan(c,readValue),'pri');
 section.append(actions(confirm,cancel));
 if(c.actor==='browser'&&c.action.op==='sharedInbox'){
  // Keep the draft on screen. An expired request needs a fresh review before confirmation.
  const renew=()=>plan(c.action);
  const expire=()=>{
   if(!confirm.isConnected)return;
   confirm.replaceWith(btn('Review again',renew,'pri'));
   section.querySelector('p').textContent='This review expired. Check the details again to continue.';
  };
  setTimeout(expire,Math.max(0,c.expires-Date.now()));
 }
 notice('');
 section.tabIndex=-1;section.focus({preventScroll:true});
}
async function plan(input){
 const {plan:change}=await api('plan',{input,version:state.version});
 state.pending.push(change);showPending();review(change);
}
function showPending(){
 $('pending').replaceChildren();
 const active=state.pending.filter(c=>c.expires>Date.now());
 if(!active.length)return;
 const card=panel('Pending requests',null,$('pending'));
 for(const c of active)row(card,describe(c.action)[0],c.actor+' · Expires '+new Date(c.expires).toLocaleTimeString(),btn('Review',()=>replaceHash(c.id)));
}

const granted={read:'Read',organize:'Organize',send:'Send',remove:'Remove access'};
`;
const accountScript = String.raw`
const grants={none:'Mail only',member:'My account',operator:'Server admin'};
let agents=[];
function describe(a){
 switch(a.op){
  case 'password':return ['Create app password',a.name+' · '+protocolNames(a.protocols)+'\nCopy the password after approval. It is shown once.'];
  case 'revoke':return ['Revoke app password',state.passwords.find(p=>p.id===a.key)?.name||a.key];
  case 'agentShare':return ['Review shared mail access', (agents?.find(k=>'key:'+k.id===a.agent)?.name||a.agent)+' · '+(state.boxes.find(b=>b.id===a.account)?.address||a.account)+' · '+a.role+(a.role!=='none'&&a.notes?(a.role==='read'?' · Read internal notes':' · Read and post internal notes'):'')];
  case 'delegate':return ['Update agent permissions',(agents?.find(k=>'key:'+k.id===a.agent)?.name||a.agent)+' · '+grants[a.role]+(a.role==='operator'?'\nThis key can manage settings for everyone on the server.':'')];
  case 'setting':{
   const old=state.mailbox.items.find(x=>x.key===a.key);
   return ['Update '+a.key,'Current\n'+(old?JSON.stringify(JSON.parse(old.valueJSON),null,2):'Default')+'\n\nNew\n'+(a.reset?'Default':JSON.stringify(JSON.parse(a.valueJSON),null,2))];
  }
 }
}
function renderPage(){
 const passwords=panel('App passwords','Use one password per device and choose what it can sync.');
 for(const k of state.passwords)row(passwords,k.name,protocolNames(k.protocols),btn('Revoke',()=>plan({op:'revoke',key:k.id}),'sm danger'));
 const f=form(passwords,'password',[['name','Device'],...protocols],'Review password');
 f.elements.namedItem('name').placeholder='e.g. Work phone';
 f.elements.namedItem('name').maxLength=70;
 const boxes=panel('Mailbox access');
 for(const b of state.boxes)row(boxes,b.address,b.role==='owner'?'Personal mailbox':'Shared inbox',pill(b.role==='owner'?'Owner':granted[b.role]),initial(b.address));
 const keys=panel('Agent permissions','Grant settings access only to keys you trust.');
 for(const a of agents||[]){
  const role=state.delegates['key:'+a.id]||'none';
  row(keys,a.name,a.id,pill(grants[role],role==='operator'?'blue':''));
 }
 if(agents?.length){
  const options=agents.map(a=>['key:'+a.id,a.name]);
  const roles=Object.entries(grants).filter(([v])=>v!=='operator'||state.operator);
  const edit=form(keys,'delegate',[['agent','Agent key',options],['role','Settings access',roles]],'Review permissions');
  edit.elements.agent.onchange=()=>{edit.elements.role.value=state.delegates[edit.elements.agent.value]||'none'};
  edit.elements.agent.onchange();
  for(const box of state.boxes.filter(b=>b.role!=='owner')){
   const card=panel(box.address,'Include internal notes to let the agent read them. Agents that can draft can then post notes too.');
   const levels=[['none','No access'],['read','Read mail']];
   if(box.role!=='read')levels.push(['draft','Read and draft']);
   if(box.role==='send')levels.push(['send','Read, draft and send']);
   const grant=form(card,'agentShare',[['agent','Agent key',options],['role','Mail access',levels],['notes','Include internal notes','checkbox']],'Review shared access',input=>plan({...input,account:box.id}));
   const fields=grant.elements;
   fields.role.onchange=()=>{
    fields.notes.disabled=fields.role.value==='none';
    if(fields.notes.disabled)fields.notes.checked=false;
   };
   fields.agent.onchange=()=>{
    const g=state.agentShares.find(g=>g.agent===fields.agent.value&&g.account===box.id);
    fields.role.value=g?.role||'none';fields.notes.checked=!!g?.notes;fields.role.onchange();
   };
   fields.agent.onchange();
  }
 }
 if(!agents)keys.append(el('p','Could not load your keys. Refresh and try again.'));
 else if(!agents.length)keys.append(el('p','Create an agent key in Security to set its permissions here.'));
 keys.append(actions(link('Manage agent keys','/admin/#access/agents','btn sm')));
}
const pages={permissions:'App passwords & permissions'};
const pageFor=()=> 'permissions';
async function prepare(){
 agents=await fetch('/admin/api/agents').then(r=>r.ok?r.json():null).then(data=>data?.keys||null).catch(()=>null);
}
`;
const serverScript = String.raw`
const pages={accounts:'Accounts',access:'Cloudflare Access',shared:'Shared inboxes',routing:'Mail routing',clients:'Other clients',apps:'App links',integrations:'Integrations',recovery:'Recovery',changes:'Approved changes'};
const names={PUSH_RELAY:'Notification relay',GOOGLE_OAUTH_CLIENT:'Google Web client',CF_ACCESS_PROVISION_TOKEN:'Access provisioning token',APNS_KEY:'Apple push key',APNS_TEAM_ID:'Apple team ID',APNS_KEY_ID:'Apple push key ID',ALERT_WEBHOOK_URL:'Server alert URL',ALERT_WEBHOOK_TOKEN:'Server alert token'};
const roles={owner:'Recovery admin',admin:'Server admin',member:'Member',shared:'Shared inbox'};
const box=id=>state.accounts.find(b=>b.id===id);
const address=id=>box(id)?.address||id;
function pageFor(a){
 if(a.op==='account')return a.login?'accounts':'shared';
 if(a.op==='sharedInbox')return 'shared';
 if(a.op==='suspend')return box(a.account)?.login?'accounts':'shared';
 return {role:'accounts',access:'access',signOut:'access',share:'shared',routing:'routing',sending:'routing',alias:'routing',clients:'clients',apps:'apps',secret:'integrations',activate:'recovery'}[a.op];
}
function sendingHelp(){
 return state.emailBound?'Applies to all mailboxes.':'Cloudflare sending isn’t installed. Only addresses with SMTP set up in My account can send.';
}
function describe(a){
 const b=box(a.account);
 switch(a.op){
  case 'sharedInbox':{
   const lines=[a.address+' · ID '+a.id];
   for(const m of a.members){
    lines.push('');
    if(m.create)lines.push('New member · ID '+m.member);
    lines.push((m.create?m.create.address:address(m.member))+' · '+granted[m.role]);
    if(m.create)lines.push('Access login · '+m.create.login);
   }
   if(a.members.some(m=>m.create))lines.push('','Update Cloudflare Access separately to allow new logins.');
   return ['Create shared inbox',lines.join('\n')];
  }
  case 'account':return [a.login?'Add member':'Create shared inbox',a.address+' · ID '+a.id+(a.login?'\nAccess login · '+a.login+'\nUpdate Cloudflare Access separately to allow sign-in.':'\nAssign members after creating the inbox.')];
  case 'role':return [a.role==='admin'?'Make server admin':'Remove admin access',b.address+' · '+b.login+'\n'+(a.role==='admin'?'They can manage accounts, mail routing, integrations and recovery.':'They keep their account. Their agents lose server permissions.')];
  case 'suspend':return [(a.suspended?'Suspend ':'Resume ')+b.address,b.login?(a.suspended?'Stops delivery and sign-in. Removes admin rights, app passwords and agent grants.':'Resumes delivery and sign-in as a member.')+'\nUpdate Cloudflare Access separately.':(a.suspended?'Stops delivery and shared access.':'Resumes delivery and shared access.')];
  case 'access':return ['Sync the Courier members policy',[...a.add.map(x=>'Allow  '+x),...a.remove.map(x=>'Remove  '+x)].join('\n')];
  case 'signOut':return ['Sign out all agents','Sign out Access-connected agents for everyone on this server. Agent keys will keep working.'];
  case 'share':{
   const prior=b.members[a.member];
   const change=prior&&prior!==a.role;
   return ['Update shared inbox permissions',b.address+'\n'+address(a.member)+' · '+(change?granted[prior]+' → ':'')+granted[a.role]+
    (change?'\nThis clears this person’s agent grants for this inbox.':'')];
  }
  case 'alias':return [a.remove?'Remove alias':'Set alias',a.address+' → '+b.address+(a.remove?'':a.sendAs?'\nAllow sending from this address.':'\nDelivery only.')];
  case 'routing':return ['Update mail routing','Catch-all · '+(a.catchAll?address(a.catchAll):'None')+'\nPlus tags · '+(a.plus?'On':'Off')];
  case 'sending':return ['Turn outgoing mail '+(a.enabled?'on':'off'),a.enabled?sendingHelp():'This applies to everyone on the server.'];
  case 'clients':return ['Update client access',state.clientOrigin+'\nAllowed protocols · '+protocolNames(a.protocols)];
  case 'apps':return ['Update app links for everyone','TestFlight · '+(a.links.testFlight||'No invite')+'\nSource · '+(a.links.source||'Courier apps on GitHub')];
  case 'secret':{
   const replacing=state.secrets.includes(a.key);
   if(a.key==='PUSH_RELAY')return [(a.remove?'Remove ':replacing?'Replace ':'Set ')+names[a.key],
    a.remove?(state.workerRelay?'Reverts to the relay configured on the Worker.':'Stops relay notifications for everyone. Direct delivery is unchanged.'):
    'Use the URL and token supplied together by your publisher. The relay sees device tokens and delivery metadata. Alert contents are encrypted for the device.'];
   const description=a.key==='GOOGLE_OAUTH_CLIENT'
    ? a.remove?'This stops Google connections for everyone on this server.':
     (replacing?'Changing the client ID requires members to reconnect.\n':'')+'Redirect URI · '+state.googleSetup.redirectUri
    :'This credential applies to the entire server.';
   return [(a.remove?'Remove ':replacing?'Replace ':'Set ')+(names[a.key]||a.key),description];
  }
  case 'activate':return ['Activate restored mailbox',b.address+' · '+b.object+' → '+a.target+'\nThis switches the live mailbox. Check the restore report before approving.'];
 }
}
const inboxRoles=[['read','Read'],['organize','Organize'],['send','Send']];
function suggestId(mail,id,sample){
 let edited=false;
 mail.placeholder=sample+'@'+state.accounts[0].address.split('@')[1];
 id.placeholder=sample;
 mail.oninput=()=>{if(!edited)id.value=mail.value.split('@')[0].toLowerCase().replace(/[^a-z0-9-]+/g,'-').replace(/^-+/,'').slice(0,40)};
 id.oninput=()=>{edited=!!id.value};
}
function inboxMembers(f,people){
 const roster=el('div',null,'roster');
 roster.append(el('h3','Who can use this inbox?'),el('p','Read includes internal notes. Organize adds writing notes, drafting replies and filing mail. Send allows sending from this address.'));
 f.lastElementChild.before(roster);
 const existing=people.filter(p=>!p.suspended).map(p=>{
  const label=p.address+(p.id===state.principal?' · You':'');
  const role=el('select');
  role.setAttribute('aria-label','Permission for '+p.address);
  for(const [key,name] of [['none','No access'],...inboxRoles])role.append(new Option(name,key));
  row(roster,label,null,role,initial(p.address));
  return {id:p.id,role};
 });
 const added=new Set();
 const add=btn('Add new member',()=>{
  const fields=el('div',null,'new-person');
  const mail=field(fields,'newAddress','New mail address','email');
  const id=field(fields,'newId','Account ID');
  const login=field(fields,'newLogin','Access login','email');
  const role=field(fields,'newRole','Permission',inboxRoles);
  id.pattern=f.elements.namedItem('id').pattern;
  id.title=f.elements.namedItem('id').title;
  suggestId(mail,id,'sam');
  login.placeholder='sam@example.org';
  const item={mail,id,login,role};
  added.add(item);
  fields.append(btn('Remove',()=>{added.delete(item);fields.remove();add.focus()}));
  add.before(fields);mail.focus();
 });
 roster.append(add);
 return ()=>{
  const members=existing.filter(p=>p.role.value!=='none').map(p=>({member:p.id,role:p.role.value}));
  for(const p of added)members.push({member:p.id.value.trim(),role:p.role.value,create:{address:p.mail.value.trim(),login:p.login.value.trim()}});
  if(members.length>50)throw Error('Choose up to 50 people now. Add others after creating the inbox.');
  if(new Set(members.map(m=>m.member)).size!==members.length)throw Error('Use a different account ID for each person.');
  return members;
 };
}
function addBox(person,people){
 const add=panel(person?'New member':'New shared inbox',person?'Enter their new mailbox and the email they use to sign in.':'Shared inboxes use each member’s own login.');
 const fields=[['address',person?'Mail address':'Shared address','email'],['id',person?'Account ID':'Mailbox ID']];
 if(person)fields.push(['login','Access login','email']);
 const f=form(add,'account',fields,person?'Review member':'Review inbox',input=>{
  const members=selected?.();
  return plan(members?.length?{...input,op:'sharedInbox',members}:input);
 });
 const selected=person?null:inboxMembers(f,people);
 suggestId(f.elements.address,f.elements.namedItem('id'),person?'sam':'family');
 if(person)f.elements.login.placeholder='sam@example.org';
 toggleSetup(add,person?'Add member':'Create shared inbox');
}
function suspend(b){
 return btn(b.suspended?'Resume':'Suspend',()=>plan({op:'suspend',account:b.id,suspended:!b.suspended}),b.suspended?'sm':'sm danger');
}
function accounts(people,shared){
 const active=people.filter(b=>!b.suspended).length;
 const counts=[active+(active===1?' active member':' active members')];
 if(active!==people.length)counts.push((people.length-active)+' suspended');
 counts.push(shared.length+(shared.length===1?' shared inbox':' shared inboxes'));
 $('heading').querySelector('p').textContent=counts.join(' · ');
 addBox(true);
 const members=panel('Members','Everyone manages their own mail, calendars and Google connections. Admins also manage the server.');
 for(const b of people){
  const mine=b.id===state.principal;
  const buttons=actions(pill(b.suspended?'Suspended':roles[b.role],b.suspended?'red':b.role==='member'?'':'blue'));
  if(b.role!=='owner'&&!mine){
   if(!b.suspended)buttons.append(btn(b.role==='admin'?'Remove admin':'Make admin',()=>plan({op:'role',account:b.id,role:b.role==='admin'?'member':'admin'})));
   buttons.append(suspend(b));
  }
  row(members,b.address+(mine?' · You':''),'Login · '+b.login+'   ·   ID '+b.id,buttons,initial(b.address,b.suspended?'quiet':b.role==='member'?'moss':''));
 }
 const setup=panel();
 row(setup,'Cloudflare Access','Compare active logins with the Courier members policy.',link('Manage Access','#access','btn sm'));
 row(setup,'Shared inboxes',shared.length?shared.map(b=>b.address).join(', '):'Give several people access to one mailbox.',link('Manage inboxes','#shared','btn sm'));
}
function access(people){
 const card=panel('Who can sign in','Sync the Courier members policy with active accounts. Shared inboxes have no login.');
 const diff=el('div',null,'cluster');
 const expected=people.filter(b=>!b.suspended);
 function showExpected(){
  diff.replaceChildren(el('h3','Active logins'));
  for(const b of expected)row(diff,b.login,b.address,null,initial(b.login));
 }
 showExpected();
 if(state.secrets.includes('CF_ACCESS_PROVISION_TOKEN')){
  const compare=btn('Compare logins',async()=>{
   diff.replaceChildren(el('p','Checking Cloudflare…'));
   try{
    const result=await api('compare',{version:state.version});
    diff.replaceChildren();
    if(!result.configured){diff.append(link('Check the provisioning token in Integrations','#integrations'));return}
    const {current,add,remove,revision}=result;
    const changes=add.length+remove.length;
    diff.append(el('h3',changes?'Review differences':'All active logins match'));
    for(const login of [...add,...remove,...current.filter(x=>!remove.includes(x))]){
     const person=people.find(b=>b.login===login);
     row(diff,login,person?.address||'No account',add.includes(login)?pill('Add','blue'):remove.includes(login)?pill('Remove','red'):pill('Allowed','green'),initial(login));
    }
    if(remove.length)diff.append(el('p','Sync removes any invitation without an active account. Add those accounts first to keep their logins.'));
    if(changes)diff.append(actions(btn('Review sync',()=>plan({op:'access',add,remove,revision}),'pri')));
   }catch(e){showExpected();diff.prepend(link('Check the provisioning token in Integrations','#integrations'));throw e}
  },'pri');
  card.append(actions(compare));
 }else{
  card.append(el('p','Set a provisioning token to sync, or edit the members policy in Cloudflare.'));
  card.append(actions(link('Set up in Integrations','#integrations','btn sm')));
 }
 card.append(diff);
 if(state.signOutEnabled)row(panel(),'Managed OAuth sessions','Sign out Access-connected agents for all accounts.',btn('Sign out all agents',()=>plan({op:'signOut'}),'sm danger'));
}
function sharedInboxes(people,shared){
 addBox(false,people);
 if(!shared.length){
  panel('Share one address','Share messages and replies. Each person reads, stars and dismisses mail independently.');
  return;
 }
 const person=id=>address(id)+(id===state.principal?' · You':'');
 const choices=people.filter(p=>!p.suspended).map(p=>[p.id,person(p.id)]);
 for(const b of shared){
  const members=Object.entries(b.members);
  const card=panel();
  row(card,b.address,'Mailbox ID · '+b.id,actions(pill(b.suspended?'Suspended':'Shared inbox',b.suspended?'red':'blue'),suspend(b)),initial(b.address));
  for(const [member,role]of members)row(card,person(member),null,actions(pill(granted[role]),btn('Remove',()=>plan({op:'share',account:b.id,member,role:'remove'}),'sm danger')));
  if(!b.suspended){
   if(!members.length){
    const empty=el('p','No members yet. Choose a person below or ');
    empty.append(link('add an account','#accounts'),'.');
    card.append(empty);
   }
   const f=form(card,'share',[['member','Person',choices],['role','Permission',inboxRoles]],'Review access',input=>plan({...input,account:b.id}));
   const {member,role}=f.elements,review=f.querySelector('button'),rights=el('p');
   const explain=()=>{
    review.disabled=b.members[member.value]===role.value;
    rights.textContent=({
     read:'Read messages and internal notes. Read status, stars and dismissals are personal.',
     organize:'Read, post internal notes, draft replies and organize mail for everyone.',
     send:'All Organize permissions, plus sending from this inbox when outgoing mail is enabled.'
    })[role.value];
   };
   member.onchange=()=>{role.value=b.members[member.value]||'read';explain()};
   role.onchange=explain;
   const next=choices.find(([id])=>!b.members[id]);
   member.value=b.members[state.principal]&&next?next[0]:state.principal;
   member.onchange();
   card.append(rights);
  }
 }
}

function routing(all){
 const routes=panel('Aliases','Cloudflare must route each address to this Worker.');
 for(const [alias,v] of Object.entries(state.aliases)){
  if(alias===address(v.id))continue;
  row(routes,alias,'Delivers to '+address(v.id),actions(pill(v.sendAs?'Send as':'Receive only'),btn('Remove',()=>plan({op:'alias',address:alias,account:v.id,sendAs:false,remove:true}),'sm danger')));
 }
 if(!routes.querySelector('.entry'))routes.append(el('p','Add an alias to deliver another address to an existing mailbox.'));
 form(routes,'alias',[['address','Alias','email'],['account','Deliver to',all],['sendAs','Allow sending','checkbox']],'Review alias');
 const delivery=panel('Incoming mail','Catch-all handles unmatched addresses. Plus tags deliver mail like sam+news to sam.');
 const route=form(delivery,'routing',[['catchAll','Catch-all',[['','None'],...all]],['plus','Accept plus tags','checkbox']],'Review routing');
 route.elements.catchAll.value=state.catchAll||'';route.elements.plus.checked=state.plus;
 row(panel(),'Outgoing mail',sendingHelp(),actions(pill(state.sending?'On':'Off',state.sending?'green':''),btn(state.sending?'Turn off':'Turn on',()=>plan({op:'sending',enabled:!state.sending}))));
}
function clients(){
 if(!state.clientOrigin){
  panel('Cloudflare Access required','Set up a client hostname during installation to support other apps using WARP or a public endpoint with app passwords.');
  return;
 }
 const card=panel('Allowed protocols','Each member creates their own app password under My account.');
 row(card,state.clientOrigin,state.clientMode==='warp'?'WARP required':'Public with app passwords');
 const f=form(card,'clients',protocols,'Review protocols');
 for(const name of state.protocols)f.elements.namedItem(name).checked=true;
}
function apps(){
 const card=panel('Downloads for members','These links appear under My account → Apps. Test notifications before sharing a beta.');
 const f=form(card,'apps',[['testFlight','Public TestFlight invite','url'],['source','GitHub repository','url']],'Review links',({testFlight,source})=>plan({op:'apps',links:{testFlight:testFlight.replace(/\/$/,'')||null,source:source.replace(/\/$/,'')||null}}));
 f.classList.add('wide');
 for(const name of ['testFlight','source']){
  const input=f.elements.namedItem(name);
  input.value=state.appLinks?.[name]||'';
  input.placeholder=name==='testFlight'?'https://testflight.apple.com/join/…':'https://github.com/owner/repo';
 }
 const invite=f.elements.namedItem('testFlight');
 invite.closest('label').after(btn('Use Courier’s invite',()=>{invite.value=${JSON.stringify(officialTestFlightInvite)}}));
 card.append(el('p','Clear a link to hide the invite or return to the Courier apps repository. Changing links does not configure push delivery.'));
}
function googleInput(section){
 const upload=field(section,'upload','Web client JSON','file');
 upload.accept='.json,application/json';upload.autocomplete='off';
 const paste=el('details',null,'guide');
 paste.append(el('summary','Paste JSON instead'));
 const text=field(paste,'value','Client JSON','password');
 text.autocomplete='off';
 text.oninput=()=>{upload.value=''};
 upload.onchange=()=>{text.value='';paste.open=false};
 section.append(paste);
 return async()=>{
  const file=upload.files[0];
  if(!file&&!text.value.trim()){upload.focus();throw Error('Choose the JSON file from Google or paste its contents.')}
  if(file?.size>=16384)throw Error('Choose the Web application JSON downloaded from Google.');
  const raw=file?await file.text():text.value.trim();
  let data;
  try{data=JSON.parse(raw)}catch{throw Error('Could not read the JSON. Download it from the Google Web client creation dialog.')}
  const client=data?.web??data;
  if(![client?.client_id??client?.clientId,client?.client_secret??client?.clientSecret].every(v=>typeof v==='string'&&v.trim()))
   throw Error('Choose a Web application JSON file with both a client ID and a client secret.');
  const uris=client.redirect_uris;
  if((data.web||uris!==undefined)&&(!Array.isArray(uris)||!uris.includes(state.googleSetup.redirectUri)))
   throw Error('Add the exact redirect URI shown here to your Web application and check that the JSON matches.');
  return raw;
 };
}
function copyText(label,value){
 const b=btn(label,async()=>{
  try{
   await navigator.clipboard.writeText(value);
   b.textContent='Copied';
   setTimeout(()=>b.textContent=label,1800);
  }catch{
   let box=b.nextElementSibling;
   if(!box?.readOnly){
    box=el('textarea');box.readOnly=true;box.setAttribute('aria-label',label);
    b.after(box);
   }
   box.value=value;box.focus();box.select();
  }
 });
 return b;
}
function googleGuide(){
 const {redirectUri,scopes}=state.googleSetup;
 const guide=el('details',null,'guide');
 const list=el('ol');
 const cloud=(text,path)=>{
  const a=link(text,'https://console.cloud.google.com/'+path);
  a.target='_blank';a.rel='noopener noreferrer';return a;
 };
 const step=(...children)=>{const li=el('li');li.append(...children);list.append(li);return li};
 guide.append(el('summary','Google Cloud setup'),list);
 step(cloud('Create a project','projectcreate'),' or select an existing one. In that project, enable the ',
  cloud('Gmail API','apis/library/gmail.googleapis.com'),', ',cloud('Calendar API','apis/library/calendar-json.googleapis.com'),' or both.');
 const audience=link('Google’s publishing requirements','https://support.google.com/cloud/answer/15549945');
 audience.target='_blank';audience.rel='noopener noreferrer';
 step('Set up ',cloud('Branding','auth/branding'),' with an app name and contact email. For a household, choose External and add each Google address under ',
  cloud('Audience','auth/audience'),' → Test users. Personal only works for the creator and can’t be changed later.');
 step('In ',cloud('Data Access','auth/scopes'),', add the scopes for the features you’ll use. Google lists email as userinfo.email.').append(scopeList(scopes));
 step('In ',cloud('Clients','auth/clients'),', create a Web application. Add this exact value under Authorized redirect URIs.').append(
  actions(el('code',redirectUri),copyText('Copy URI',redirectUri)));
 step('Download the JSON before closing Google’s dialog. Choose ',el('strong',state.secrets.includes('GOOGLE_OAUTH_CLIENT')?'Replace':'Add client'),
  ' here and confirm with your passkey. Each person can then open ',link('Google connections','/admin/google/'),'.');
 const note=el('p',null,'muted');
 note.append('External test grants expire after seven days. For ongoing sync, review ',audience,' before moving to production.');
 guide.append(note);
 return guide;
}
function scopeList(scopes){
 const groups=el('details',null,'scopes');
 groups.append(el('summary','Show scopes'));
 for(const [label,values] of [['Gmail',scopes.gmail],['Calendar · Read only',scopes.calendar],['Calendar · Allow edits',scopes.calendarWrite]]){
  const group=el('div');
  group.append(el('strong',label),el('code',values.join('\n')));
  groups.append(group);
 }
 return groups;
}
function googleIntegration(){
 const key='GOOGLE_OAUTH_CLIENT',configured=state.secrets.includes(key);
 const card=panel();
 const prompt=['Help me set up Google for Courier. Read docs/google.md in the Courier Server repo.',
  'Ask which features and Google accounts I need. Check the existing setup. Get my approval before making changes in Google Cloud.',
  'Use only the scopes for the features I choose.',
  ...Object.entries(state.googleSetup.scopes).map(([feature,values])=>feature+' · '+values.join(' ')),
  'Use a Web application with this exact authorized redirect URI',state.googleSetup.redirectUri,
  'I’ll download the JSON, add it in Server → Integrations and sign in myself. Keep credentials out of chat and logs. Help me verify the connection.'].join('\n');
 const controls=actions(pill(configured?'Configured':'Not set',configured?'green':''),
  btn(configured?'Replace':'Add client',()=>plan({op:'secret',key,remove:false}),configured?'sm':'pri'));
 if(configured)controls.append(btn('Remove',()=>plan({op:'secret',key,remove:true}),'sm danger'));
 const header=el('div',null,'entry');
 header.append(el('h2',names[key]),controls);
 card.append(header);
 const intro=el('p');
 if(configured)intro.append('Each person links their own account in ',link('Google connections','/admin/google/'),'.');
 else intro.textContent='Create one Web client for the household in Google Cloud, then upload its JSON here.';
 card.append(intro,actions(copyText('Copy agent prompt',prompt)),googleGuide());
}
function accessGuide(){
 const guide=el('details'),steps=el('ol');
 const step=(...parts)=>{const li=el('li');li.append(...parts);steps.append(li)};
 const {template,policies}=state.accessSetup;
 const open=link('Start in Cloudflare',template);
 open.target='_blank';open.rel='noopener noreferrer';
 step(open,' and select this server’s account. The template grants ',policies.length>1?'Access Apps Read and Access Service Tokens Write':'Access Apps Read',' across the account.');
 step('Choose ',el('strong','Add policy → Specified Access Policies'),'. Give Individual Access Policy Admin to ',el('strong',policies.join(', ')),'.');
 if(state.mcpAppConfigured)step('To sign out all agents, also grant Admin on the individual MCP Access application.');
 step('Create the token, save it here and ',link('compare logins','#access'),'. Keep the installer token separate.');
 guide.append(el('summary','Set up a Cloudflare token'),steps);
 return guide;
}
function integrations(){
 googleIntegration();
 const keys=panel('Other server credentials','Values are encrypted.');
 for(const key of state.secretKeys){
  if(key==='GOOGLE_OAUTH_CLIENT')continue;
  const configured=state.secrets.includes(key);
  const controls=actions(pill(configured?'Configured':key==='PUSH_RELAY'&&state.workerRelay?'Worker default':'Not set',configured?'green':''),btn(configured?'Replace':'Set',()=>plan({op:'secret',key,remove:false})));
  if(configured)controls.append(btn('Remove',()=>plan({op:'secret',key,remove:true}),'sm danger'));
  const detail=key==='CF_ACCESS_PROVISION_TOKEN'?'Sync logins, enroll devices and issue agent keys.':key==='PUSH_RELAY'?(state.workerRelay?'Worker settings apply when no override is set.':'Encrypted alerts for publisher builds, including TestFlight.'):key;
  row(keys,names[key]||key,detail,controls);
  if(key==='CF_ACCESS_PROVISION_TOKEN'){
   if(configured)controls.prepend(link('Check logins','#access','btn sm'));
   keys.append(accessGuide());
  }
 }
 const services=panel('Cloudflare services');
 const enrollment=(name,installed,configured,flags)=>{
  const detail=!installed?'Install with '+flags:configured?null:state.secrets.includes('CF_ACCESS_PROVISION_TOKEN')?'Check the Worker’s Access configuration.':'Set the Access provisioning token above.';
  row(services,name,detail,configured?pill('Configured','green'):pill(installed?'Incomplete':'Not installed'));
 };
 enrollment('Device enrollment',state.devicePolicy,state.deviceEnrollmentReady,'--devices');
 if(state.devicePolicy)row(services,'Self-build IDs',state.appIDs?.length?state.appIDs.join(', '):'Only the official app can connect. Install with --app-id for a self-build.');
 enrollment('Agent keys',state.agentPolicy,state.agentKeysReady,'--devices --mcp');
 row(services,'Email sending',state.emailBound?null:'Install with --send',state.emailBound?pill('Installed','green'):pill('Not installed'));
}
function recovery(all){
 const epochsCard=panel('Available backup epochs','Select a real backup epoch below to fill the Restore form.');
 const epochsList=el('div','Loading backup epochs…','muted');
 epochsCard.append(epochsList);
 const backup=panel('Back up a mailbox','Keep the backup epoch and directory reference for recovery.');
 form(backup,'backup',[['account','Mailbox',all]],'Back up',async input=>{
  const result=await api('backup',{input});
  notice('Backup complete\nEpoch · '+result.epoch+'\nDirectory · '+result.directory);
  loadEpochs();
 });
 const restore=panel('Restore in quarantine','Choose a new object ID. The live mailbox keeps running.');
 const restoreForm=form(restore,'restore',[['account','Mailbox',all],['epoch','Backup epoch'],['target','New object ID']],'Restore',async input=>notice('Restore report\n'+JSON.stringify(await api('restore',{input}),null,2)));
 const activate=panel('Activate a restore','Pause writes and check the restore report first. Review held sends individually.');
 form(activate,'activate',[['account','Mailbox',all],['target','Restored object ID']],'Review activation');
 function loadEpochs(){
  fetch('/admin/server/epochs',{headers:{accept:'application/json'}}).then(r=>r.ok?r.json():null).then(data=>{
   epochsList.replaceChildren();
   epochsList.className='';
   if(!data?.mailboxes?.length){epochsList.append(el('p','No backup epochs found yet. Run Back up above first.','empty'));return}
   for(const m of data.mailboxes){
    const controls=el('div',null,'controls');
    if(m.epochs?.length){
     for(const ep of m.epochs.slice(0,4)){
      const label=ep.epoch+(ep.lastBackupAt?' · '+new Date(ep.lastBackupAt).toLocaleDateString():'');
      controls.append(btn(label,()=>{
       restoreForm.elements.namedItem('account').value=m.id;
       restoreForm.elements.namedItem('epoch').value=ep.epoch;
       restoreForm.elements.namedItem('target').focus();
      },'sm'));
     }
    }else if(m.currentEpoch){
     controls.append(btn(m.currentEpoch,()=>{
      restoreForm.elements.namedItem('account').value=m.id;
      restoreForm.elements.namedItem('epoch').value=m.currentEpoch;
      restoreForm.elements.namedItem('target').focus();
     },'sm'));
    }else{
     controls.append(pill(m.unavailable?'Unavailable':'No backups yet'));
    }
    const sub=(m.currentEpoch?'Current epoch '+m.currentEpoch:'No epoch yet')+(m.lastBackupAt?' · Last backup '+new Date(m.lastBackupAt).toLocaleString():'');
    row(epochsList,m.address,sub,controls);
   }
  }).catch(()=>{epochsList.textContent='Could not load backup epochs.'});
 }
 loadEpochs();
}
function changes(){
 const log=panel('Server approvals','Compare logins under Cloudflare Access to verify the current policy.');
 const labels={account:'Account created',sharedInbox:'Shared inbox and permissions created',role:'Role changed',suspend:'Account status changed',access:'Access sync',share:'Shared inbox access',routing:'Incoming mail',alias:'Mail alias',sending:'Outgoing mail',clients:'Client protocols',secret:'Server credential',activate:'Restore activation',apps:'App links',signOut:'Agent sign-out'};
 if(!state.audit.length)log.append(el('p','No approved changes yet.','empty'));
 for(const item of state.audit){
  const suffix=item.detail?' · '+item.detail:(item.account?' · '+address(item.account)+' → '+roles[item.role]:'');
  const title=(item.cancelled?'Restore cancelled':labels[item.op]||item.op)+suffix;
  row(log,title,address(item.by)+' · '+(item.actor==='browser'?'Browser':item.actor),el('small',new Date(item.at).toLocaleString()));
 }
}
function renderPage(key){
 const people=state.accounts.filter(a=>a.login),shared=state.accounts.filter(a=>!a.login),all=state.accounts.map(a=>[a.id,a.address]);
 switch(key){
  case 'accounts':accounts(people,shared);break;
  case 'access':access(people);break;
  case 'shared':sharedInboxes(people,shared);break;
  case 'routing':routing(all);break;
  case 'clients':clients();break;
  case 'apps':apps();break;
  case 'integrations':integrations();break;
  case 'recovery':recovery(all);break;
  case 'changes':changes();break;
 }
}
async function prepare(){}
`;
const start = String.raw`
function replaceHash(page){
 history.replaceState(null,'',location.pathname+'#'+page);
 window.dispatchEvent(new Event('hashchange'));
}
function render(){
 if(!state)return;
 const fragment=location.hash.slice(1);
 const approval=state.pending.find(c=>c.id===fragment);
 if(approval){
  replaceHash(pageFor(approval.action));
  if(!state.switching)review(approval);
  return;
 }
 const key=Object.hasOwn(pages,fragment)?fragment:Object.keys(pages)[0];
 const title=el('div');
 title.append(el('h1',pages[key]),el('p',state.scope==='server'?state.host+' · All accounts':state.boxes[0].address+' · My account','muted'));
 $('heading').replaceChildren(title);
 for(const id of ['panels','pending','review','notice'])$(id).replaceChildren();
 $('panels').setAttribute('aria-busy','false');
 if(state.switching){
  const restore=panel('Restore in progress',describe(state.switching)[1]);
  const planId=state.switchId;
  async function finish(cancel){
   const body={planId};
   if(cancel)body.assertion=await assertion(await api('abort-options',body));
   const result=await api(cancel?'abort':'resume',body);
   await load();
   notice((result.cancelled?'Original mailbox retained.':'Restore activated.')+' Review held sends before releasing anything.\n'+JSON.stringify(result,null,2));
  }
  const controls=actions(btn(state.cancelling?'Resume cancellation':'Resume activation',()=>finish(false),'pri'));
  if(!state.cancelling){
   restore.append(el('p','Cancel to keep the original mailbox. If the restore is already live, Courier will finish the switch instead.'));
   controls.append(btn('Cancel with passkey',()=>finish(true)));
  }
  restore.append(controls);
  return;
 }
 showPending();
 renderPage(key);
 if(/^[0-9a-f-]{36}$/.test(fragment))notice('This request expired or was already handled. Refresh the settings and plan it again.',true);
 window.scrollTo(0,0);
}
async function load(){
 const next=await api('state');
 await prepare();
 state=next;render();
}
window.addEventListener('hashchange',render);
load().catch(e=>{$('panels').replaceChildren();notice(e.message,true)});
`;
export function script(scope: Scope) {
	return sharedScript + (scope === "account" ? accountScript : serverScript) + start;
}
