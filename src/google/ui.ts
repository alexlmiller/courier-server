// SPDX-License-Identifier: AGPL-3.0-only
export const CONTENT = `
<div class="google">
<header class="page-head"><div><h1>Google connections</h1>
<p id="address"></p></div></header>
<p id="error" role="alert" tabindex="-1"></p>
<div id="disabled" hidden></div>
<div id="services" class="services" hidden>
<section class="panel service">
<h2><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="3"/><path d="m3 7 9 6 9-6"/></svg>Gmail</h2>
<p>Read-only access to all mail, including spam and trash.</p>
<div class="controls">
<a class="btn pri" href="connect?purpose=gmail-sync">Sync Gmail</a>
<a class="btn" href="connect?purpose=gmail-once">Import once</a></div>
<details><summary>How imports work</summary>
<p>Choose your Google account and grant Gmail access. Sync follows new mail and label changes. A one-time import disconnects when it finishes.</p>
<p>If you delete a message in Gmail, your copy stays here.</p></details>
</section>
<section class="panel service">
<h2><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 10h18m-14 5h3"/></svg>Google Calendar</h2>
<p>Import or sync from Google. Allow edits for two-way sync.</p>
<p id="downgrade" class="muted" hidden>Reconnecting read-only turns off two-way sync for that Google account.</p>
<div class="controls">
<a class="btn pri" href="connect?purpose=calendar">Read only</a>
<a class="btn" href="connect?purpose=calendar-write">Allow edits</a></div>
<details><summary>How to choose calendars</summary>
<p>After sign-in, select <strong>Add Google calendar</strong>. Choose <strong>Import once</strong>, <strong>View only</strong> or <strong>Two-way</strong> for each calendar. Two-way sync requires edit access to that calendar.</p></details>
</section></div>
<section id="calendar-links" class="panel" hidden>
<div class="heading"><h2>Calendar accounts</h2><a id="choose" class="btn sm" href="/admin/#calendar/accounts">Choose calendars</a></div>
<div id="calendar"></div>
</section>
<section class="panel" id="activity" hidden>
<div class="heading"><h2>Gmail activity</h2><button class="btn sm" id="refresh">Refresh</button></div>
<output id="purged"></output>
<div id="sources" aria-live="polite"></div>
<details id="attention" hidden><summary id="summary">Review exceptions</summary><div id="exceptions"></div></details>
<p id="unlink-help" hidden class="muted">Unlink keeps your copies. Revoking access through Google can also disconnect other services in this project.</p>
</section>
<section class="panel takeout">
<h2><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 14v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/></svg>Google Takeout</h2>
<p id="file-help">Import a Gmail MBOX file without a Google Cloud project. Only English system labels map to folders and flags. For other languages, use the Gmail connection. Keep this tab open.</p>
<div class="controls"><input id="file" type="file" aria-label="Gmail MBOX file" aria-describedby="file-help">
<button class="btn pri" id="start" disabled>Import file</button>
<button class="btn" id="stop" hidden>Pause after message</button></div>
<progress id="meter" aria-label="File processed" hidden></progress>
<output id="progress"></output>
<details><summary>How to get the file</summary>
<p>Export Mail from <a href="https://takeout.google.com/" target="_blank" rel="noopener noreferrer">Google Takeout</a>. Extract the archive and choose the <code>.mbox</code> file here.</p>
<p>Courier skips exact duplicates, unreadable messages and messages over 12 MiB. Select the same file to resume.</p></details></section>
<dialog id="purge" class="panel" aria-labelledby="purge-title" aria-describedby="purge-info">
<h2 id="purge-title">Purge imported mail?</h2>
<p id="purge-info">Permanently remove unchanged copies imported only from this source and forget its import history. This runs in the background. Gmail and existing backups stay as they are.</p>
<label for="confirm-email">Type <strong id="purge-email"></strong> to confirm.</label>
<input id="confirm-email" type="email" autocomplete="off" autocapitalize="none">
<div class="controls"><button class="btn" id="cancel">Cancel</button><button class="btn danger" id="confirm" disabled>Purge with passkey</button></div>
</dialog>
</div>`;

export const STYLE = `
.google{overflow-wrap:anywhere}
.google .panel+.panel,.google .services+.panel{margin-top:16px}
.google .services{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,330px),1fr));gap:16px}
.google .service{display:flex;flex-direction:column;gap:12px}
.google .service+.service{margin-top:0}
.google .service .controls{padding-top:4px}
.google .service details{margin-top:auto}
.google .takeout details{margin-top:12px}
.google details:not(#attention) summary{color:var(--accent);font-size:15px;font-weight:500}
.google details:not(#attention) p{margin-top:6px;color:var(--mut);font-size:15px}
.google h2,.google .controls,.google .heading{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.google .heading{justify-content:space-between}
.google h2 svg{width:22px;height:22px;stroke:var(--accent);stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;fill:none}
.google [hidden]{display:none}
.google .muted,.google .stats,.google output{font-size:14px}
.google output:not(:empty){display:block;margin-top:12px;font-variant-numeric:tabular-nums}
.google .source,.google #calendar .heading,.google #attention,.google #exceptions>div{border-top:1px solid var(--line);padding-top:15px;margin-top:15px}
.google #error:not(:empty),.google #disabled:not([hidden]){padding:14px 16px;border-radius:var(--control);margin-bottom:16px}
.google #disabled:not([hidden]){display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;background:var(--tint)}
.google #error:not(:empty){color:var(--bad);background:var(--danger-bg)}
.google .source p,.google .takeout p{margin-top:7px}
.google .source .controls:not(:empty),.google #unlink-help,.google .takeout .controls{margin-top:14px}
.google .pill.good{color:var(--ok);background:var(--success-bg)}
.google .pill.warn{color:var(--warn);background:var(--warning-bg)}
.google .stats{display:flex;flex-wrap:wrap;gap:6px 18px;color:var(--mut);font-variant-numeric:tabular-nums;margin-top:7px}
.google .stats strong{color:var(--ink)}
.google summary{cursor:pointer;font-weight:600;padding:5px 0}
.google #file{flex:1 1 260px;max-width:100%;padding:6px;font-size:16px}
.google #file::file-selector-button{font:inherit;font-size:14px;font-weight:550;color:var(--accent);background:var(--tint);border:none;padding:6px 10px;border-radius:6px;margin-right:12px;cursor:pointer}
.google progress{width:100%;margin-top:16px;accent-color:var(--accent)}
.google dialog.panel{max-width:min(460px,calc(100% - 32px));margin:auto;color:var(--ink)}
.google dialog:not([open]){display:none}
.google dialog::backdrop{background:#09172966}
.google dialog p,.google dialog label,.google dialog .controls{display:block;margin-top:16px}
.google dialog .controls{display:flex;justify-content:flex-end}
.google dialog input{width:100%;margin-top:6px}
@media(max-width:640px),(pointer:coarse){.google .btn,.google summary,.google #file::file-selector-button{min-height:44px}.google .service .controls .btn{flex:auto}}
`;

export const MBOX_READER = String.raw`
// Examine the first bytes of each line only. Slice the original bytes after a
// boundary so split UTF-8 sequences and binary attachments survive intact.
async function* messages(file){
 let start=null,line=0,header="";
 const envelope=/^From \S+ (?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d\d:\d\d(?::\d\d)?\s+(?:[A-Za-z0-9+-]+ )?\d{4}(?: [A-Za-z0-9+-]+)?\r?$/;
 for(let pos=0;pos<file.size;pos+=65536){
  const chunk=new Uint8Array(await file.slice(pos,pos+65536).arrayBuffer());
  for(let i=0;i<chunk.length;i++){
   const c=chunk[i];
   if(c!==10){if(header.length<512)header+=String.fromCharCode(c);continue;}
   if(header.length<512&&envelope.test(header)){
    if(start!==null)yield file.slice(start,line);
    start=pos+i+1;
   }else if(start===null&&header.trim())throw Error("Expected an extracted, uncompressed Google Takeout MBOX file.");
   line=pos+i+1;header="";
  }
 }
 if(start===null)throw Error("No complete messages found.");
 yield file.slice(start);
}
`;

export const SCRIPT =
	MBOX_READER +
	`
const el=id=>document.getElementById(id);
const error=e=>{
 el("error").textContent=e.message||"Request failed. Try again.";
 el("error").focus();
};
const gerror=new URLSearchParams(location.search).get("gerror");
if(gerror==="identity")error(Error("Couldn’t verify the Google account. Reconnect and allow access to your email address."));
else if(gerror)error(Error("Could not connect ("+gerror+"). Restart the connection and approve the requested permissions."));
function append(node,type,text,cls){
 const elem=document.createElement(type);
 elem.textContent=text;
 if(cls)elem.className=cls;
 node.append(elem);
 return elem;
}
async function api(path,body){
 const res=await fetch(path,body?{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}:{});
 const json=(res.headers.get("content-type")||"").includes("application/json");
 if(path==="takeout"&&res.status===422&&json){
  const result=await res.json();
  if(result.status==="unreadable")return result;
 }
 if(!res.ok||!json){
  if(path==="takeout"&&res.status>=500)throw Error("Import interrupted. Retry with the same file.");
  if(path==="purge/options"&&res.status===409)throw Error("Register a passkey under Security first.");
  throw Error("Request failed ("+res.status+"). Refresh and check your sign-in.");
 }
 return res.json();
}
function confirmPurge(email){
 return new Promise(resolve=>{
  const dialog=el("purge"), field=el("confirm-email"), approve=el("confirm");
  el("purge-email").textContent=email;
  field.value="";
  approve.disabled=true;
  field.oninput=()=>{approve.disabled=field.value!==email;};
  el("cancel").onclick=()=>dialog.close();
  approve.onclick=()=>{if(field.value===email)dialog.close("purge");};
  dialog.returnValue="";
  dialog.onclose=()=>resolve(dialog.returnValue==="purge"?field.value:null);
  dialog.showModal();
  field.focus();
 });
}

const labels={
 "local-edits":"local edits kept","deleted-locally":"deleted here",removed:"removed in Gmail",
 oversize:"over the size limit",review:"to review",unreadable:"unreadable",linked:"already here"
};
function status(source){
 if(source.status==="active"){
  if(source.error==="relisting")return "Rescanning";
  if(source.error)return "Retrying";
  return ({start:"Starting",list:"Importing",sweep:"Checking labels",history:"Syncing"})[source.phase]||"Active";
 }
 return ({reconnect:"Reconnect needed",complete:"Complete",unlinked:"Unlinked",purging:"Purging",paused:"Paused"})[source.status]||source.status;
}

async function refresh(){
 const d=await api("status");
 el("address").textContent=d.address;
 el("services").hidden=!d.enabled;
 el("downgrade").hidden=!d.calendar.some(c=>c.writable);
 el("choose").hidden=!d.enabled;
 const disabled=el("disabled");
 disabled.hidden=d.enabled;
 if(!d.enabled){
  disabled.textContent=d.operator?"Link Gmail and Calendar with one Google Cloud project for this server.":"Ask a server admin to enable Gmail and Google Calendar.";
  if(d.operator)append(disabled,"a","Set up Google","btn pri sm").href="/admin/server/#integrations";
 }
 el("calendar-links").hidden=!d.calendar.length;
 el("calendar").replaceChildren();
 for(const c of d.calendar){
  const row=append(el("calendar"),"div","","heading");
  const info=append(row,"div","");
  append(info,"strong",c.email);
  if(c.connectedAgeDays!=null){
   append(info,"p","Connected "+c.connectedAgeDays+(c.connectedAgeDays===1?" day ago":" days ago")+(c.expiryReminder?" · If your Google OAuth app is in Testing mode, grants expire after 7 days — reconnect before day 7.":""),"muted");
  }
  const right=append(row,"div","","controls");
  if(c.expiryReminder)append(right,"span","Expires soon?","pill warn");
  append(right,"span",c.writable?"Edits allowed":"Read only","pill");
 }
 const node=el("sources");
 node.replaceChildren();
 function counts(parent,source){
  const rows=d.counts.filter(r=>r.source===source);
  if(!rows.length)return;
  const stats=append(parent,"div","","stats");
  for(const row of rows){
   const group=append(stats,"span","");
   append(group,"strong",row.count.toLocaleString());
   group.append(" "+(labels[row.status]||row.status)+" · "+(row.bytes/1048576).toFixed(1)+" MiB");
  }
 }
 const takeout=d.counts.some(r=>r.source==="takeout");
 el("unlink-help").hidden=!d.sources.some(s=>["active","paused","reconnect"].includes(s.status));
 el("activity").hidden=!d.sources.length&&!takeout&&!d.exceptions.length&&!el("purged").textContent;
 for(const s of d.sources){
  const source=append(node,"article","","source");
  const row=append(source,"div","","heading");
  append(row,"h3",s.email);
  const kind=s.status==="reconnect"||s.error?"warn":["active","complete"].includes(s.status)?"good":"";
  append(row,"span",status(s),"pill "+kind);
  append(source,"p",[
   s.mode==="once"?"One-time import":"Ongoing sync",
   s.lastOk&&"Last sync "+new Date(s.lastOk).toLocaleString(undefined,{dateStyle:"short",timeStyle:"short"}),
   s.connectedAgeDays!=null&&"Connected "+s.connectedAgeDays+(s.connectedAgeDays===1?" day ago":" days ago"),
   s.error&&s.status!=="reconnect"&&s.error
  ].filter(Boolean).join(" · "),"muted");
  if(s.expiryReminder){
   append(source,"p","Heads up: Google OAuth apps in Testing mode expire grants after 7 days. Reconnect soon if you have not published the app.","muted");
  }
  counts(source,s.id);
  const actions=append(source,"div","","controls");
  function command(label,kind){
   append(actions,"button",label,"btn sm"+(kind==="unlink"?" danger":"")).onclick=async event=>{
    if(kind==="unlink"&&!confirm("Unlink "+s.email+" and stop importing mail? Your copies stay here."))return;
    const button=event.currentTarget;
    button.disabled=true;
    el("error").textContent="";
    try{await api("command",{kind,id:s.id});await refresh();}catch(e){error(e);}
    finally{button.disabled=false;}
   };
  }
  if(s.status==="reconnect"&&d.enabled){
   const purpose=s.mode==="once"?"gmail-once":"gmail-sync";
   append(actions,"a","Reconnect","btn pri sm").href="connect?purpose="+purpose+"&hint="+encodeURIComponent(s.email);
  }
  if(s.status==="active")command("Pause","pause");
  if(s.status==="paused")command("Resume","resume");
  if(["active","paused"].includes(s.status))command("Rescan","rescan");
  if(s.status==="purging")continue;
  if(!["complete","unlinked"].includes(s.status))command("Unlink","unlink");
  else append(actions,"button","Purge imported mail","btn danger sm").onclick=async(event)=>{
   const button=event.currentTarget;
   const confirmation=await confirmPurge(s.email);
   if(confirmation!==s.email)return;
   button.disabled=true;
   el("error").textContent="";
   try{
    const body={id:s.id,generation:s.generation,confirmation};
    const o=await api("purge/options",body);
    const unpack=v=>Uint8Array.from(atob(v.replaceAll("-","+").replaceAll("_","/")),c=>c.charCodeAt(0));
    const pack=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll("+","-").replaceAll("/","_").replaceAll("=","");
    const cred=await navigator.credentials.get({publicKey:{challenge:unpack(o.challenge),rpId:o.rpId,userVerification:"required",allowCredentials:o.ids.map(id=>({type:"public-key",id:unpack(id)}))}});
    const r=cred.response;
    body.assertion={id:cred.id,clientDataJSON:pack(r.clientDataJSON),authenticatorData:pack(r.authenticatorData),signature:pack(r.signature)};
    const batch=await api("purge/confirm",body);
    el("purged").textContent=batch.more?"Purging in the background. Refresh to check progress.":"Complete · "+batch.deleted+" copies removed · "+batch.kept+" retained";
    await refresh();
   }catch(e){error(e);button.disabled=false;}
  };
 }
 if(takeout){
  const source=append(node,"article","","source");
  append(source,"h3","Google Takeout");counts(source,"takeout");
 }
 el("attention").hidden=!d.exceptions.length;
 el("summary").textContent="Review exceptions ("+d.exceptions.length+(d.exceptions.length===100?"+":"")+")";
 el("exceptions").replaceChildren();
 if(d.exceptions.length){
  const bar=append(el("exceptions"),"div","","controls");
  const dismissAll=append(bar,"button","Dismiss all","btn sm");
  dismissAll.onclick=async()=>{
   if(!confirm("Dismiss all "+d.exceptions.length+" import exceptions? Your imported mail stays as it is."))return;
   dismissAll.disabled=true;
   try{await api("exceptions/dismiss",{all:true});await refresh();}catch(e){error(e);dismissAll.disabled=false;}
  };
 }
 for(const x of d.exceptions){
  const s=d.sources.find(s=>s.id===x.source);
  const row=append(el("exceptions"),"div","","heading");
  const detail=append(row,"div","");
  append(detail,"strong",x.subject||"(no subject)");
  detail.append(" · "+(labels[x.status]||x.status));
  const when=x.receivedAt?new Date(x.receivedAt).toLocaleString(undefined,{dateStyle:"short",timeStyle:"short"}):"";
  append(detail,"p",[s?s.email:"Takeout",x.sender,when,x.remoteId].filter(Boolean).join(" · "),"muted");
  const dismiss=append(row,"button","Dismiss","btn sm");
  dismiss.onclick=async()=>{
   dismiss.disabled=true;
   try{await api("exceptions/dismiss",{source:x.source,remoteId:x.remoteId});await refresh();}catch(e){error(e);dismiss.disabled=false;}
  };
 }
}
el("refresh").onclick=async()=>{
 el("error").textContent="";
 el("refresh").disabled=true;
 try{await refresh();}catch(e){error(e);}finally{el("refresh").disabled=false;}
};
refresh().catch(error);
let stop=false;
el("stop").onclick=()=>{stop=true;el("stop").disabled=true;};
el("file").onchange=()=>{
 el("start").disabled=!el("file").files.length;
 el("progress").textContent="";
 el("meter").hidden=true;
};
el("start").onclick=async()=>{
 const file=el("file").files[0];
 if(!file)return error(Error("Choose a file first."));
 stop=false;el("error").textContent="";
 el("start").disabled=el("file").disabled=true;
 el("stop").disabled=el("stop").hidden=false;
 const meter=el("meter");meter.max=file.size||1;meter.value=0;meter.hidden=false;
 let done=0,duplicate=0,large=0,unreadable=0;
 const skipped=[];
 const skip=()=>{unreadable++;if(skipped.length<10)skipped.push(done+1);};
 const show=phase=>{
  const details=unreadable?" · "+unreadable+" unreadable (message "+skipped.join(", ")+(unreadable>skipped.length?", …":"")+")":"";
  el("progress").textContent=phase+" · "+done+" processed · "+duplicate+" already imported · "+large+" oversized"+details;
 };
 try{
  show("Reading");
  for await(const msg of messages(file)){
   if(stop)break;
   if(!msg.size)skip();
   else if(msg.size>12*1024*1024)large++;
   else{
    const raw=new Uint8Array(await msg.arrayBuffer());
    let b="";
    for(let p=0;p<raw.length;p+=16384)b+=String.fromCharCode(...raw.subarray(p,p+16384));
    const result=await api("takeout",{message:btoa(b)});
    if(result.status==="unreadable")skip();
    else if(result.duplicate)duplicate++;
   }
   done++;meter.value+=msg.size;show("Importing");
  }
  if(!stop)meter.value=meter.max;
  show(stop?"Paused":unreadable||large?"Complete with skips":"Complete");
 }catch(e){show("Stopped at message "+(done+1));error(e);}
 finally{el("start").disabled=false;el("stop").hidden=true;el("file").disabled=false;refresh().catch(error);}
};
`;
