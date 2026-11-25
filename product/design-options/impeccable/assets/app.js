"use strict";
const $ = id => document.getElementById(id);
const escapeHTML = text => String(text ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const h = escapeHTML;
const icon = id => '<svg class="icon" aria-hidden="true"><use href="#i-' + id + '"/></svg>';
const bot = document.querySelector(".bot").outerHTML;
const homeTemplate = $("main").innerHTML;
const overlay = $("overlay");
const key = "pocketvegas.overlap.app.v3";
const dateToday = "2026-11-23";
const calendarFields = { availability: "Availability", titles: "Event titles" };
const scopes = { schedule: "Request time with friends", receipts: "Read authorized scheduling results" };
let timer;
let returnFocus;
let memory;
let requestsTab = false;
let signup = {};
let pendingPair;

function makeId(prefix) {
  const bytes = new Uint32Array(2);
  crypto.getRandomValues(bytes);
  return prefix + "-" + bytes[0].toString(36) + bytes[1].toString(36);
}
function createProfile(name, email, external) {
  return { name, email, external, friends: [], requests: [], agents: [], receipts: [], proposals: [] };
}
function seed() {
  const profile = createProfile("Mira Kim", "mira.kim@example.com", false);
  profile.friends = [
    {id:"jo",name:"Jo Alvarez",sentInvite:true,gotInvite:true,out:[],incoming:[]},
    {id:"theo",name:"Theo Park",sentInvite:true,gotInvite:false,out:["availability"],incoming:[]},
    {id:"ines",name:"Inés Wu",sentInvite:false,gotInvite:true,out:[],incoming:["availability","titles"]}
  ];
  profile.requests = [{id:"nora",name:"Nora Fields",email:"nora.fields@example.com",direction:"incoming"}];
  profile.agents = [{id:"pip",name:"Pip",scopes:["schedule","receipts"]}];
  profile.proposals = [{id:"sample-ines",friend:"Inés Wu",date:"2026-12-01",start:"10:30",duration:30,status:"pending"}];
  profile.receipts = [{id:"PV–0628",friend:"Jo Alvarez",date:"2026-11-27",start:"14:00",duration:30}];
  return {current:"sample",profiles:{sample:profile}};
}
function load() {
  try {const raw = JSON.parse(localStorage.getItem(key));if (raw?.profiles?.[raw.current]) return raw;} catch {}
  return memory || seed();
}
let db = load();
const owner = () => db.profiles[db.current];
const first = name => name.trim().split(/\s+/)[0];
const initials = name => name.trim().split(/\s+/).slice(0,2).map(w=>Array.from(w)[0]).join("").toUpperCase();
function store(message) {
  memory = db;
  let extra = "";
  try { localStorage.setItem(key, JSON.stringify(db)); }
  catch { extra = " Browser storage is unavailable. Changes last for this visit."; }
  if (message || extra) announce((message || "Saved.") + extra);
}
function announce(text) {
  clearTimeout(timer); $("notice").textContent = text;
  timer = setTimeout(() => {$("notice").textContent = "";}, 4500);
}
function on(id, event, fn) {$(id)?.addEventListener(event, fn);}
function show(title, body, trigger) {
  if (overlay.open) overlay.close();
  returnFocus = trigger || document.activeElement;
  $("dialog-title").textContent = title;
  $("dialog-body").innerHTML = body;
  overlay.showModal();
}
function close() {if(overlay.open) overlay.close();}
overlay.querySelector(".close").addEventListener("click", close);
overlay.addEventListener("close", () => {if(returnFocus?.isConnected) returnFocus.focus();});
overlay.addEventListener("click", e => {
  if (e.target !== overlay) return;
  const r = overlay.getBoundingClientRect();
  if(e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom) close();
});
function go(hash) {
  close();
  if (location.hash === "#" + hash) {render();window.scrollTo(0,0);}
  else location.hash = hash;
}
function getRoute() {
  const bits = location.hash.slice(1).split("/");
  return [bits[0] || "desk", bits[1] || ""];
}
function labelDate(raw, compact=false) {
  const [year, month, day] = raw.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US",{timeZone:"UTC",weekday:compact?"short":"long",month:compact?"short":"long",day:"numeric",...(compact?{}:{year:"numeric"})}).format(new Date(Date.UTC(year,month-1,day)));
}
function timeRange(start, duration) {
  const [hour, min] = start.split(":").map(Number); const a=hour*60+min, b=a+Number(duration);
  const toText = (m,suffix) => ((Math.floor(m/60)%12)||12) + ":" + String(m%60).padStart(2,"0") + (suffix?((m%1440)>=720?" PM":" AM"):"");
  return toText(a,Math.floor(a/720)!==Math.floor(b/720))+"–"+toText(b,true);
}
function title(text, description, action="", back="") {
  return (back ? '<a class="back" href="#'+back[0]+'">'+icon("arrow")+h(back[1])+'</a>':'') + '<div class="welcome page-heading"><div><h1>'+h(text)+'</h1>'+(description?'<p class="summary">'+h(description)+'</p>':'')+'</div>'+action+'</div>';
}
function link(label, route, style="text-button") {
  return '<a class="'+style+'" href="#'+route+'">'+h(label)+icon("arrow")+'</a>';
}
function button(id,label,style="primary",type="button") {return '<button type="'+type+'" id="'+id+'" class="'+style+'">'+h(label)+'</button>';}
function empty(label,copy,action="") {return '<div class="empty-state"><h3>'+h(label)+'</h3><p class="note">'+h(copy)+'</p>'+action+'</div>';}
function avatar(name,i=0) {return '<span aria-hidden="true" class="avatar av'+i%3+'">'+h(initials(name))+'</span>';}
function botIcon(small=false) {return '<span class="bot-tile'+(small?' small':'')+'" aria-hidden="true">'+bot+'</span>';}
function stateLabel(text,on=false) {return '<span class="state-label'+(on?' on':'')+'">'+h(text)+'</span>';}
function access(fields) { return '<span class="access'+(fields.length?' yes':'')+'"><i aria-hidden="true"></i>'+(fields.length?'Can read':'No access')+'</span>'; }
function friendTable(items) {
  if(!items.length) return empty("No friends yet","Send a friend request to start setting up private scheduling.",link("Open friends","friends"));
  return '<table class="friend-table"><thead><tr><th scope="col">Friend</th><th scope="col">Their access to yours</th><th scope="col">Your access to theirs</th><th scope="col"><span class="sr-only">Manage permissions</span></th></tr></thead><tbody>'+items.map((f,i)=>'<tr><td><a href="#friend/'+f.id+'" class="person entry-link">'+avatar(f.name,i)+h(f.name)+'</a></td><td><span class="cell-label">Their access to yours</span>'+access(f.out)+'</td><td><span class="cell-label">Your access to theirs</span>'+access(f.incoming)+'</td><td class="edit-cell"><a class="text-button row-edit" href="#friend/'+f.id+'" aria-label="Edit '+h(f.name)+'’s permissions">Edit'+icon("edit")+'</a></td></tr>').join("")+'</tbody></table>';
}
function option(name,value,checked,label,detail) {
  return '<label class="option"><input type="radio" required name="'+name+'" value="'+value+'"'+(checked?' checked':'')+'><span>'+h(label)+'<small>'+h(detail)+'</small></span></label>';
}
function check(name,value,checked,label,details="") {
  return '<label class="checkline"><input type="checkbox" name="'+name+'" value="'+h(value)+'"'+(checked?' checked':'')+'><span>'+h(label)+(details?'<small>'+h(details)+'</small>':'')+'</span></label>';
}
function consentOptions(selected) {
  return '<fieldset class="block"><legend>Allow external model processing?</legend>'+option("consent","off",selected===false,"Keep external processing off","Keep private scheduling inputs out of external models.")+option("consent","on",selected===true,"Allow external processing","Permit external models to process private scheduling inputs for this account.")+'</fieldset><p class="note" style="margin-top:12px">You can withdraw this choice in Settings. Withdrawing stops future external processing.</p>';
}
function receiptDialog(r, trigger) {
  if(!r)return;
  const rows = [["Receipt",r.id],["Result","Agreed time"],["With",r.friend],["Date",labelDate(r.date)],["Time",timeRange(r.start,r.duration)],["Time zone","Pacific · America/Los_Angeles"]];
  show("Scheduling receipt",'<div class="dialog-content"><dl class="receipt-details">'+rows.map(([k,v])=>'<div><dt>'+h(k)+'</dt><dd>'+h(v)+'</dd></div>').join("")+'</dl><p class="detail-note">This receipt contains the authorized scheduling result. Calendar details and private inputs stay outside the receipt.</p></div>',trigger);
}
function home() {
  const p=owner(), main=$("main"), r=p.receipts[0], agent=p.agents.find(a=>a.scopes.includes("schedule"))||p.agents[0];
  main.innerHTML=homeTemplate;
  main.querySelector("h1").textContent=first(p.name)+"’s desk";
  if(r){
    main.querySelector(".ticket-day").textContent=labelDate(r.date,true);
    main.querySelector(".ticket-time").textContent=timeRange(r.start,r.duration)+" Pacific";
    main.querySelector(".ticket-person").innerHTML=icon("person")+"With "+h(r.friend);
    main.querySelector(".ticket .code").textContent=r.id;
    main.querySelector(".ticket").setAttribute("aria-label","Agreed time with "+r.friend);
    on("show-receipt","click",e=>receiptDialog(r,e.currentTarget));
  } else main.querySelector(".ticket").outerHTML=empty("Your first agreed time will appear here.","Link your agent and connect with a friend to arrange a time.",link("Open scheduling","scheduling"));
  main.querySelector(".friend-table").outerHTML=friendTable(p.friends);
  if(agent) {
    main.querySelector(".agent-name").textContent=agent.name;
    main.querySelector(".agent .rail-copy").textContent="Ask "+agent.name+" to find time with a friend. Your scheduling conversations start in agent chat.";
    on("show-chat","click",()=>go("scheduling/chat"));
  } else main.querySelector(".agent").innerHTML='<h2 class="section-title">Your agent</h2>'+empty("Connect your own agent","Choose the actions it can take on your behalf.",link("Link an agent","agents/link"));
  $("model-status").textContent=p.external?"On":"Off";$("model-status").classList.toggle("on",p.external);
  $("model-caption").textContent=p.external?"You allow external models to process private scheduling inputs.":"Private scheduling inputs stay out of external models.";
  on("show-models","click",()=>go("settings"));
}
function friendsPage() {
  const p=owner();
  $("main").innerHTML=title("Friends","Choose who can send scheduling requests and which calendar details each person can read.",button("request-friend","Send a friend request"))+
  '<div class="columns"><section><div class="subtabs"><button id="tab-friends" aria-pressed="'+!requestsTab+'">Friends ('+p.friends.length+')</button><button id="tab-requests" aria-pressed="'+requestsTab+'">Requests ('+p.requests.length+')</button></div><div id="friend-list"></div></section><aside class="side"><h2 class="panel-title">Two separate permissions</h2><p class="note">A scheduling invitation lets your agents look for a time together. Direct calendar access lets a friend read the specific fields you choose.</p><p class="note">Each friend controls the fields you can read from their calendar.</p></aside></div>';
  const list=$("friend-list");
  if(!requestsTab) list.innerHTML=friendTable(p.friends);
  else if(!p.requests.length) list.innerHTML=empty("No pending requests","Incoming requests and sent invitations will appear here.");
  else list.innerHTML='<div class="flat-list">'+p.requests.map((r,i)=>'<div class="flat-item friend-request-item">'+avatar(r.name,i)+'<div class="grow"><h3>'+h(r.name)+'</h3><p>'+h(r.direction==="incoming"?"Wants to connect":"Request sent")+' · '+h(r.email)+'</p></div>'+(r.direction==="incoming"?'<button class="text-button" data-decline="'+r.id+'">Decline</button><button class="secondary" data-accept="'+r.id+'">Accept</button>':'<div class="item-actions"><button class="text-button" data-decline="'+r.id+'">Cancel</button><button class="secondary" data-preview="'+r.id+'">Preview reply</button></div>')+'</div>').join("")+'</div>';
  on("tab-friends","click",()=>{requestsTab=false;friendsPage();$("tab-friends").focus();});
  on("tab-requests","click",()=>{requestsTab=true;friendsPage();$("tab-requests").focus();});
  on("request-friend","click",requestFriend);
  list.addEventListener("click",e=>{
    const replyId=e.target.closest("[data-preview]")?.dataset.preview;
    if(replyId) {
      const r=p.requests.find(req=>req.id===replyId);if(!r)return;
      show("Example friend reply",'<div class="dialog-content"><p>This local fixture accepts your friend request and allows you to send scheduling invitations. Both calendars stay private.</p></div><div class="actions">'+button("reply-cancel","Cancel","secondary")+button("simulate-reply","Use example reply")+'</div>',e.target);
      on("reply-cancel","click",close);
      on("simulate-reply","click",()=>{p.requests=p.requests.filter(i=>i.id!==replyId);p.friends.push({id:r.id,name:r.name,email:r.email,sentInvite:false,gotInvite:true,out:[],incoming:[]});requestsTab=false;store("Example friend accepted. You can now ask your agent to arrange a time.");go("friend/"+r.id);});
      return;
    }
    const id=e.target.closest("[data-accept]")?.dataset.accept || e.target.closest("[data-decline]")?.dataset.decline;
    if(!id)return;
    const request=p.requests.find(r=>r.id===id);if(!request)return;
    p.requests=p.requests.filter(r=>r.id!==id);
    if(e.target.closest("[data-accept]")){
      p.friends.push({id:request.id,name:request.name,email:request.email,sentInvite:false,gotInvite:false,out:[],incoming:[]});
      store("Friend added. Set the permissions you want to grant.");requestsTab=false;go("friend/"+id);
    } else {store(request.direction==="incoming"?"Friend request declined.":"Friend request canceled.");friendsPage();}
  });
}
function requestFriend(e) {
  show("Send a friend request",'<form id="invite-form"><div class="dialog-content"><p>Connecting adds a friend. You choose scheduling and direct-read permissions separately.</p><div class="field" style="margin-top:15px"><label for="fn">Friend’s name</label><input id="fn" required maxlength="70" autocomplete="off"></div><div class="field"><label for="fe">Friend’s email</label><input id="fe" type="email" required maxlength="180"></div><p class="note" id="invite-error" role="alert"></p></div><div class="actions">'+button("invite-cancel","Cancel","secondary")+button("invite-send","Send request","primary","submit")+'</div></form>',e.currentTarget);
  on("invite-cancel","click",close);
  on("invite-form","submit",ev=>{
    ev.preventDefault();const name=$("fn").value.trim(),email=$("fe").value.trim().toLowerCase(),p=owner();
    if(!name || p.email.toLowerCase()===email || p.friends.some(f=>f.email===email||f.name.toLowerCase()===name.toLowerCase()) || p.requests.some(r=>r.email===email)){ $("invite-error").textContent="Use a new friend’s name and email address.";return; }
    p.requests.push({id:makeId("friend"),name,email,direction:"outgoing"});requestsTab=true;store("Friend request sent in this local preview.");close();friendsPage();
  });
}
function friendDetail(id) {
  const p=owner(), f=p.friends.find(f=>f.id===id);
  if(!f){ missing("Friend not found","friends");return; }
  const name=first(f.name);
  $("main").innerHTML=title(f.name,"Friend permissions", "",["friends","All friends"])+
  '<div class="directions"><form id="grants" class="direction"><div class="person-path">'+avatar(p.name)+'You'+icon("arrow")+avatar(f.name,1)+h(name)+'</div>'+
  '<div class="accent-line"><h2 class="panel-title">What '+h(name)+' can do</h2><p class="note">You control access to your calendar and incoming scheduling invitations.</p></div>'+
  '<fieldset class="block"><legend>Scheduling invitations</legend>'+check("allowInvite","yes",f.sentInvite,"Let "+name+" invite me to schedule","An invitation shares no calendar details.")+'</fieldset>'+
  '<fieldset class="block"><legend>Direct reads of my calendar</legend><p class="note">Choose the calendar fields '+h(name)+' may read directly.</p>'+
  Object.entries(calendarFields).map(([k,v])=>check("fields",k,f.out.includes(k),v,k==="availability"?"See when I’m free or busy.":"Read names of events on my calendar.")).join("")+'</fieldset>'+
  '<div class="form-foot">'+button("undo-grants","Reset changes","secondary")+button("save-grants","Save permissions","primary","submit")+'</div></form>'+
  '<section class="direction readonly"><div class="person-path">'+avatar(f.name,1)+h(name)+icon("arrow")+avatar(p.name)+'You</div><h2 class="panel-title">What you can do</h2><p class="note">'+h(name)+' controls the permissions below.</p><dl class="pair-list"><div><dt>Invite '+h(name)+' to schedule</dt><dd>'+h(f.gotInvite?"Allowed":"Not granted")+'</dd></div><div><dt>Read availability</dt><dd>'+h(f.incoming.includes("availability")?"Allowed":"Not granted")+'</dd></div><div><dt>Read event titles</dt><dd>'+h(f.incoming.includes("titles")?"Allowed":"Not granted")+'</dd></div></dl></section></div>';
  on("undo-grants","click",()=>{$("grants").reset();announce("Unsaved changes reset.");});
  on("grants","submit",e=>{e.preventDefault();const d=new FormData(e.currentTarget);f.sentInvite=d.has("allowInvite");f.out=d.getAll("fields").filter(x=>x in calendarFields);store("Saved "+name+"’s permissions for your calendar.");});
}
function agentsPage(detail) {
  if(detail==="link"){linkAgent();return;}
  const p=owner();
  $("main").innerHTML=title("Agents","Link the agents you use and choose what each one may do for you.",link("Link an agent","agents/link","primary"))+
  '<div class="columns"><section><h2 class="section-title">Linked agents</h2>'+
  (p.agents.length?p.agents.map(a=>'<article class="agent-entry"><div class="agent-entry-top">'+botIcon()+'<div class="grow"><h3><a class="entry-link" href="#agent/'+a.id+'">'+h(a.name)+'</a></h3><span class="dot-label">Linked</span></div>'+link("Manage","agent/"+a.id)+'</div><ul class="scope-list">'+(a.scopes.length?a.scopes.map(k=>'<li>'+icon("check")+h(scopes[k])+'</li>').join(""):'<li>No actions granted</li>')+'</ul></article>').join(""):empty("No agent linked","Start by linking the agent you already use.",link("Link an agent","agents/link")))+
  '</section><aside class="side"><h2 class="panel-title">Agent permissions</h2><p class="note">An agent can perform only the actions you grant. You can change its scope or disconnect it here at any time.</p><p class="data-note">'+icon("lock")+'Friends’ calendar grants are managed separately.</p></aside></div>';
}
function scopeChoices(values) {return '<fieldset class="block"><legend>Allowed actions</legend>'+Object.entries(scopes).map(([k,v])=>check("scope",k,values.includes(k),v)).join("")+'</fieldset>';}
function linkAgent() {
  const step=!!pendingPair;
  $("main").innerHTML=title("Link an agent","Give your own scheduling agent a name and a limited set of actions.","",["agents","All agents"])+
  '<div class="columns"><section class="paper-panel">'+(step?
    '<p class="step-tag">Step 2 of 2</p><h2 class="form-title">Confirm the connection</h2><p class="note">In the live product your agent would receive a pairing code. Complete the local pairing below to try its granted actions.</p><div class="feature-agent">'+botIcon()+'<div><h2>'+h(pendingPair.name)+'</h2><p class="note">'+h(pendingPair.scopes.map(s=>scopes[s]).join(" · "))+'</p></div></div><dl class="pair-list"><div><dt>Example pairing code</dt><dd class="code">'+h(pendingPair.code)+'</dd></div></dl><div class="form-foot">'+button("pair-back","Back","secondary")+button("pair-ok","Complete pairing")+'</div>':
    '<p class="step-tag">Step 1 of 2</p><h2 class="form-title">Name &amp; scope</h2><form id="pair-form"><label class="field">Agent name<input id="aname" name="name" required maxlength="40" placeholder="e.g. Pip"></label>'+scopeChoices(["schedule","receipts"])+'<p id="pair-error" class="note" role="alert"></p><div class="form-foot">'+button("pair-next","Continue","primary","submit")+'</div></form>')+
  '</section><aside class="side"><h2 class="panel-title">Pairing in this preview</h2><p class="note">Agent links stay in this browser. The example code demonstrates the approval step for linking a real agent.</p></aside></div>';
  on("pair-form","submit",e=>{
    e.preventDefault();const d=new FormData(e.currentTarget), name=String(d.get("name")).trim(), values=d.getAll("scope");
    if(!name||!values.length||owner().agents.some(a=>a.name.toLowerCase()===name.toLowerCase())){$("pair-error").textContent="Enter a unique agent name and choose at least one allowed action.";return;}
    pendingPair={name,scopes:values,code:"PV-"+makeId("x").slice(-6).toUpperCase()};linkAgent();
  });
  on("pair-back","click",()=>{pendingPair=null;linkAgent();});
  on("pair-ok","click",()=>{const {name,scopes}=pendingPair;const a={id:makeId("agent"),name,scopes};owner().agents.push(a);pendingPair=null;store(name+" is linked.");go("agent/"+a.id);});
}
function agentDetail(id) {
  const a=owner().agents.find(a=>a.id===id);if(!a){missing("Agent not found","agents");return;}
  $("main").innerHTML=title(a.name,"Manage your agent’s scope and connection.","",["agents","All agents"])+
  '<div class="columns"><form id="ascope" class="paper-panel"><div class="pip-line">'+botIcon(true)+'<span class="dot-label">Linked to your account</span></div><label class="field">Agent name<input name="name" id="agent-name" required maxlength="40" value="'+h(a.name)+'"></label>'+scopeChoices(a.scopes)+'<p id="scope-error" class="note" role="alert"></p><div class="form-foot">'+button("save-scope","Save agent","primary","submit")+'</div></form>'+
  '<aside class="side"><h2 class="panel-title">Disconnect this agent</h2><p class="note">Disconnecting removes this agent’s access. Your saved scheduling receipts remain available on your desk.</p>'+button("disconnect","Disconnect agent","secondary warning")+'</aside></div>';
  on("ascope","submit",e=>{e.preventDefault();const d=new FormData(e.currentTarget),name=String(d.get("name")).trim();if(!name||owner().agents.some(x=>x.id!==a.id&&x.name.toLowerCase()===name.toLowerCase())){$("scope-error").textContent="Enter a unique agent name.";return;}a.name=name;a.scopes=d.getAll("scope");store("Agent scope saved.");agentDetail(id);});
  on("disconnect","click",e=>{
    show("Disconnect "+a.name+"?",'<div class="dialog-content"><p>This agent will lose access to this account. You can link it again later.</p></div><div class="actions">'+button("keep-agent","Keep linked","secondary")+button("confirm-disconnect","Disconnect agent")+'</div>',e.currentTarget);
    on("keep-agent","click",close);on("confirm-disconnect","click",()=>{owner().agents=owner().agents.filter(x=>x.id!==id);store("Agent disconnected.");go("agents");});
  });
}
function schedulingPage(detail) {
  const p=owner();const agents=p.agents.filter(a=>a.scopes.includes("schedule"));const allowed=p.friends.filter(f=>f.gotInvite);
  if(detail==="chat"||detail.startsWith("review-")){agentChat(agents,allowed,detail==="chat"?"":detail.slice(7));return;}
  const pending=p.proposals.filter(x=>x.status==="pending");
  $("main").innerHTML=title("Scheduling","Arrange a time through your agent and review the result you are authorized to see.",link("Open agent chat","scheduling/chat","primary"))+
  '<div class="columns"><div class="stack"><section><h2 class="section-title">Awaiting your approval</h2>'+
  (pending.length?pending.map(proposalCard).join(""):empty("You’re all caught up","A proposed time from your agent appears here when it needs your approval.",link("Ask your agent for a time","scheduling/chat")))+
  '</section><section><h2 class="section-title">Scheduling receipts</h2>'+
  (p.receipts.length?'<div class="flat-list">'+p.receipts.map(r=>'<div class="flat-item">'+avatar(r.friend,0)+'<div class="grow"><h3>'+h(r.friend)+'</h3><p>'+h(labelDate(r.date,true))+' · '+h(timeRange(r.start,r.duration))+' Pacific</p></div><button class="text-button" data-receipt="'+h(r.id)+'">View receipt'+icon("arrow")+'</button></div>').join("")+'</div>':empty("No receipts yet","Your desk receives a receipt once a proposed time is approved."))+
  '</section></div><aside class="side"><h2 class="panel-title">Scheduling agent</h2>'+
  (agents.length?'<div class="pip-line">'+botIcon(true)+h(agents[0].name)+'<span class="dot-label">Connected</span></div>':'<p class="note">Link an agent with permission to request time.</p>')+
  '<p class="note">A friend can agree to a time while keeping their calendar private. Only the authorized result appears in your receipt.</p>'+link("Manage agents","agents")+'</aside></div>';
  wireScheduling();
}
function proposalCard(q) {
  return '<article class="request-panel"><span class="dot-label pending">Needs your approval</span><h3>'+h(labelDate(q.date,true))+' · '+h(timeRange(q.start,q.duration))+'</h3><p class="note">With '+h(q.friend)+' · Pacific time</p><div class="plain-actions"><button class="primary" data-approve="'+q.id+'">Approve time</button><button class="secondary" data-decline-time="'+q.id+'">Decline</button></div></article>';
}
function wireScheduling() {
  $("main").querySelectorAll("[data-receipt]").forEach(b=>b.addEventListener("click",()=>receiptDialog(owner().receipts.find(r=>r.id===b.dataset.receipt),b)));
  $("main").querySelectorAll("[data-approve],[data-decline-time]").forEach(b=>b.addEventListener("click",()=>{
    const p=owner();const index=p.proposals.findIndex(q=>q.id===(b.dataset.approve||b.dataset.declineTime)&&q.status==="pending");
    if(index<0)return;
    const q=p.proposals[index];
    if(b.dataset.approve){
      const r={id:"PV–"+makeId("r").slice(-6).toUpperCase(),friend:q.friend,date:q.date,start:q.start,duration:q.duration};
      p.receipts.unshift(r);p.proposals.splice(index,1);store("Agreed time saved. Your receipt is ready.");go("scheduling");
    } else {
      p.proposals.splice(index,1);store("Proposed time declined.");go("scheduling");
    }
  }));
}
function agentChat(agents,allowed,proposalId) {
  const p=owner(), proposal=p.proposals.find(q=>q.id===proposalId&&q.status==="pending");
  let editedMessage=false;
  let body;
  if(proposal) body='<div class="pip-line">'+botIcon(true)+'Your agent’s reply</div>'+proposalCard(proposal);
  else if(!agents.length) {
    const reader=p.agents.find(a=>a.scopes.includes("receipts"));
    body=empty("An agent needs scheduling scope","Link an agent or grant an existing agent permission to request time.",link("Manage agents","agents"));
    if(reader&&p.receipts.length) body+='<div class="plain-actions">'+button("read-through-agent","Ask "+reader.name+" for my latest receipt","secondary")+'</div>';
  }
  else if(!allowed.length) body=empty("No scheduling invitations available","A friend needs to allow invitations from you before your agent can ask for a time.",link("Review friends","friends"));
  else body='<form id="ask-form"><div class="pip-line">'+botIcon(true)+'<span>New message to your agent</span></div><label class="field">Send to<select name="agent">'+agents.map(a=>'<option value="'+a.id+'">'+h(a.name)+'</option>').join("")+'</select></label><label class="field" style="margin-top:15px">Your message<textarea id="own-message" rows="3" maxlength="400" required></textarea></label><p class="note" style="margin-top:6px">Include a friend, date, time and duration, or ask for your latest receipt.</p><details class="request-details" open><summary>Request details</summary><div class="fields"><label class="field">Schedule with<select name="friend">'+allowed.map(f=>'<option value="'+f.id+'">'+h(f.name)+'</option>').join("")+'</select></label><label class="field">Preferred date<input type="date" name="date" min="'+dateToday+'" value="2026-11-30" required></label><label class="field">Preferred time · Pacific<input type="time" name="start" value="14:00" required></label><label class="field">Duration<select name="duration"><option value="15">15 minutes</option><option value="30" selected>30 minutes</option><option value="45">45 minutes</option><option value="60">1 hour</option></select></label></div></details><p id="agent-answer" class="message" role="status" hidden></p><p class="note" role="alert" id="ask-error"></p><div class="form-foot">'+button("send-ask","Send to my agent","primary","submit")+'</div></form>';
  $("main").innerHTML=title("Agent chat","Give your agent a scheduling request. Review the proposed time before you approve it.","",["scheduling","Scheduling"])+
  '<div class="columns"><section class="paper-panel">'+body+'</section><aside class="side"><h2 class="panel-title">What the preview shares</h2><p class="note">This conversation is between you and your own agent. The local friend fixture can propose your requested time. You see only the time it authorizes.</p><p class="data-note">'+icon("lock")+'Private agent negotiations stay private.</p></aside></div>';
  on("read-through-agent","click",e=>receiptDialog(p.receipts[0],e.currentTarget));
  if(proposal){wireScheduling();return;}
  function message() {
    const form=$("ask-form");if(!form)return;
    const d=new FormData(form), friend=p.friends.find(f=>f.id===d.get("friend"));
    const date=d.get("date"), start=d.get("start");
    $("own-message").value="Find "+d.get("duration")+" minutes with "+first(friend.name)+(date&&start?" on "+date+" at "+timeRange(start,0).split("–")[1]+" Pacific.":".");
    editedMessage=false;
  }
  on("ask-form","input",event=>{if(event.target.id==="own-message"){editedMessage=true;return;}if(event.target.name!=="agent")message();});message();
  on("ask-form","submit",e=>{
    e.preventDefault();const form=e.currentTarget,d=new FormData(form),agent=p.agents.find(a=>a.id===d.get("agent")&&a.scopes.includes("schedule"));
    let friend=p.friends.find(f=>f.id===d.get("friend")&&f.gotInvite),date=String(d.get("date")),start=String(d.get("start")),duration=Number(d.get("duration"));
    if(!friend||!agent){render();return;}
    const text=$("own-message").value.trim();
    if(editedMessage&&/receipt|latest result|agreed time/i.test(text)){
      const r=p.receipts[0],el=$("agent-answer");
      el.hidden=false;
      el.textContent=!agent.scopes.includes("receipts")?agent.name+" does not have scope to read authorized scheduling results.":!r?"There are no authorized scheduling results yet.":agent.name+" · Your latest result is "+labelDate(r.date,true)+" with "+r.friend+", "+timeRange(r.start,r.duration)+" Pacific.";
      return;
    }
    if(editedMessage){
      const lower=text.toLowerCase(),matches=allowed.filter(f=>new RegExp("(^|[^\\p{L}])"+first(f.name).replace(/[.*+?^${}()|[\]\\]/g,"\\$&")+"(?=$|[^\\p{L}])","iu").test(lower));
      const day=text.match(/\b(\d{4}-\d{2}-\d{2})\b/),clock=text.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i)||text.match(/\b(\d{1,2}):(\d{2})\b/),minutes=text.match(/\b(15|30|45|60)\s*(?:min|m\b)/i),hour=text.match(/\b(?:1|an?|one)\s*hour\b/i);
      if(matches.length!==1||!day||!clock||(!minutes&&!hour)){
        $("ask-error").textContent="Use a friend’s first name, a date in YYYY-MM-DD format, a time such as 2:00 PM, and 15, 30, 45 or 60 minutes. Selecting request details will fill the message for you.";return;
      }
      let hh=Number(clock[1]); const mm=Number(clock[2]||0);
      if(clock[3]){if(hh<1||hh>12)hh=99;else hh=hh%12+(clock[3].toLowerCase()==="pm"?12:0);}
      if(hh>23||mm>59){$("ask-error").textContent="Enter a valid time or select one in request details.";return;}
      date=day[1]; const dateInput=document.createElement("input");dateInput.type="date";dateInput.value=date;
      if(dateInput.value!==date||date<dateToday){$("ask-error").textContent="Choose a valid date on or after November 23, 2026.";return;}
      start=String(hh).padStart(2,"0")+":"+String(mm).padStart(2,"0");duration=minutes?Number(minutes[1]):60;friend=matches[0];
    }
    const [hr,min]=start.split(":").map(Number);
    if(hr*60+min+duration>=1440){$("ask-error").textContent="Choose a time that finishes before midnight Pacific.";return;}
    const id=makeId("proposal");p.proposals.unshift({id,friend:friend.name,date,start,duration,status:"pending"});
    store("Your agent has a proposed time for you.");go("scheduling/review-"+id);
  });
}
function settings() {
  const p=owner();
  $("main").innerHTML=title("Settings","Manage your account and decide how private scheduling inputs may be processed.")+
  '<div class="columns"><form id="consent-form" class="paper-panel"><div class="section-heading"><h2 class="section-title">External model processing</h2>'+stateLabel(p.external?"On":"Off",p.external)+'</div><p class="note">This account choice permits PocketVegas to send your private scheduling inputs to an external model to help arrange time. It is separate from the information friends may read.</p>'+consentOptions(p.external)+'<div class="form-foot">'+button("save-consent","Save preference","primary","submit")+'</div></form>'+
  '<aside class="side"><section><h2 class="panel-title">Your account</h2><div class="flat-item">'+avatar(p.name,2)+'<div class="grow"><h3>'+h(p.name)+'</h3><p>'+h(p.email)+'</p></div></div><dl class="pair-list"><div><dt>Display time zone</dt><dd>Pacific</dd></div></dl></section><section><h2 class="panel-title">Account setup</h2><p class="note">Create a separate local account to try signup and first-time consent.</p>'+link("Try signup","signup")+(db.current!=="sample"?' '+button("sample-desk","Return to Mira’s sample desk","text-button"):'')+'</section></aside></div>';
  on("consent-form","submit",e=>{e.preventDefault();p.external=new FormData(e.currentTarget).get("consent")==="on";store(p.external?"External model processing allowed.":"External model processing is off for future requests.");settings();$("save-consent").focus();});
  on("sample-desk","click",()=>{db.current="sample";store("Switched to Mira’s sample desk.");go("desk");});
}
function signupPage(detail) {
  const step=detail==="consent"&&signup.name?2:1;
  $("main").innerHTML=title("Set up your desk","Create a local account to try private scheduling with your own agent.")+
  '<div class="signup-layout"><section class="set-up"><p class="step-tag">Step '+step+' of 2</p>'+(step===1?
  '<h2 class="form-title">Your account</h2><form id="signup-form"><label class="field">Your name<input name="name" id="signup-name" required autocomplete="name" maxlength="70" value="'+h(signup.name||"")+'"></label><label class="field">Email address<input name="email" type="email" required autocomplete="email" maxlength="180" value="'+h(signup.email||"")+'"></label><p id="signup-error" role="alert" class="note"></p><div class="form-foot">'+link("Back to desk","desk","secondary")+button("signup-next","Continue","primary","submit")+'</div></form>':
  '<h2 class="form-title">Your processing choice</h2><p class="note">Choose whether PocketVegas may send your private scheduling inputs to an external model that helps arrange time.</p><form id="create-account">'+consentOptions(signup.external)+'<div class="form-foot">'+link("Back","signup","secondary")+button("create-account-submit","Create my desk","primary","submit")+'</div></form>')+
  '</section><aside class="folio"><h2>Make time together.</h2><p>Your agent can arrange a time with a friend while each of you controls your own calendar.</p><img class="ticket-art" src="assets/overlap.webp" width="840" height="507" alt=""></aside></div>';
  on("signup-form","submit",e=>{e.preventDefault();const d=new FormData(e.currentTarget),name=String(d.get("name")).trim(), email=String(d.get("email")).trim().toLowerCase();if(!name||Object.values(db.profiles).some(p=>p.email.toLowerCase()===email)){$("signup-error").textContent="Enter your name and an email that isn’t already used by a local account.";return;}signup={...signup,name,email};go("signup/consent");});
  on("create-account","change",e=>{if(e.target.name==="consent") signup.external=e.target.value==="on";});
  on("create-account","submit",e=>{e.preventDefault();const choice=new FormData(e.currentTarget).get("consent");if(!["off","on"].includes(choice))return;const id=makeId("owner");db.profiles[id]=createProfile(signup.name,signup.email,choice==="on");db.current=id;signup={};store("Your desk is ready.");go("desk");});
}
function missing(name,destination) {
  $("main").innerHTML=title(name,"The item is unavailable in this local account.")+link("Go back",destination,"secondary");
}
function render(moveFocus=false) {
  close();const [route,detail]=getRoute();
  if(route!=="agents"||detail!=="link")pendingPair=null;
  if(route!=="signup")signup={};
  const active=route==="friend"?"friends":route==="agent"?"agents":route;
  document.querySelectorAll(".nav a").forEach(a=>{if(a.hash==="#"+active)a.setAttribute("aria-current","page");else a.removeAttribute("aria-current");});
  const p=owner();
  $("profile").querySelector(".owner-avatar").textContent=initials(p.name);
  $("profile").querySelector("span:not(.owner-avatar)").textContent=p.name;
  $("profile").setAttribute("aria-label",p.name+"’s account settings");
  if(route==="signup")signupPage(detail);
  else if(route==="friends")friendsPage();
  else if(route==="friend")friendDetail(detail);
  else if(route==="agents")agentsPage(detail);
  else if(route==="agent")agentDetail(detail);
  else if(route==="scheduling")schedulingPage(detail);
  else if(route==="settings")settings();
  else if(route==="desk"||route==="main")home();
  else missing("Page unavailable","desk");
  const heading=$("main").querySelector("h1");
  document.title=(heading?.textContent||"Desk")+" · PocketVegas";
  if(moveFocus&&heading){heading.tabIndex=-1;heading.focus({preventScroll:true});window.scrollTo(0,0);}
}
on("profile","click",()=>go("settings"));
document.querySelector(".skip").addEventListener("click",e=>{e.preventDefault();const main=$("main");main.tabIndex=-1;main.focus();});
window.addEventListener("hashchange",()=>render(true));
window.addEventListener("storage",e=>{if(e.key===key||e.key===null){db=load();render();}});
render();
