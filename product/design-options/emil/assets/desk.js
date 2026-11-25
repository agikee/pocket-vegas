"use strict";

const STORE = "pocketvegas.on-the-line.app.v2";
const primaryRoutes = [["desk","Desk"],["agents","Agents"],["friends","Friends"],["scheduling","Scheduling"],["settings","Settings"]];
const fieldNames = {busy:"Free/busy times",title:"Event titles",location:"Locations",notes:"Event notes"};
const scopeNames = {schedule:"Request and approve times",receipts:"Read agreed results",friends:"Manage friend requests"};
const sampleReceipt = {id:"coffee",title:"Coffee with June",friend:"June Park",date:"2026-11-24",time:"09:30",minutes:30,status:"agreed"};
const people = [
  {id:"june",name:"June Park",color:"apricot",out:{invite:true,fields:[]},back:{invite:true,fields:["busy"]}},
  {id:"leo",name:"Leo Flores",color:"sage",out:{invite:true,fields:["busy"]},back:{invite:true,fields:[]}},
  {id:"mara",name:"Mara Singh",color:"lavender",out:{invite:false,fields:[]},back:{invite:false,fields:[]}}
];
function fixture(){
  return {name:"Inez Calder",email:"inez@example.test",model:false,friends:structuredClone(people),
    agents:[{id:"birdie",name:"Birdie",scopes:["schedule","receipts","friends"],linked:true}],
    requests:[{id:"faye",name:"Faye Lin",direction:"incoming"}],
    tasks:[{id:"walk",friendId:"leo",friend:"Leo Flores",title:"Walk with Leo",date:"2026-11-28",time:"11:00",minutes:45,status:"offered",agent:"Birdie"}],
    receipts:[{...sampleReceipt}],pair:null};
}
function fresh(name,email,model){
  return {name,email,model,friends:[],agents:[],requests:[],tasks:[],receipts:[],pair:null};
}
function load(){
  try{
    const value=JSON.parse(localStorage.getItem(STORE));
    if(value?.accounts?.[value.active])return value;
  }catch{}
  return {active:"inez",accounts:{inez:fixture()}};
}
let app=load();
const account=()=>app.accounts[app.active];
const main=document.querySelector("#main"),mast=document.querySelector("#mast"),sheet=document.querySelector("#sheet"),body=document.querySelector("#dialog-body"),notice=document.querySelector("#notice");
let memOnly=false,noticeTimer,opener,openerAction="",openerId="",signup={step:1,name:"",email:"",model:null},chatHistory=[];
function commit(){
  try{localStorage.setItem(STORE,JSON.stringify(app));memOnly=false}catch{memOnly=true}
}
function announce(message){
  clearTimeout(noticeTimer);notice.textContent=message+(memOnly?" Saved for this visit.":"");
  noticeTimer=setTimeout(()=>{notice.textContent=""},5000);
}
const esc=value=>String(value??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const icon=name=>'<svg class="icon" aria-hidden="true"><use href="#i-'+name+'"/></svg>';
const first=name=>name.trim().split(/\s+/)[0]||"friend";
const initials=name=>name.trim().split(/\s+/).filter(Boolean).slice(0,2).map(word=>Array.from(word)[0]).join("").toLocaleUpperCase();
const uid=()=>globalThis.crypto?.randomUUID?.()||Date.now().toString(36)+Math.random().toString(36).slice(2);
const avatar=(name,color)=>'<span class="avatar '+color+'" aria-hidden="true">'+esc(initials(name))+'</span>';
const action=(label,type,id="",style="secondary")=>'<button type="button" class="press '+style+'" data-action="'+type+'" data-id="'+esc(id)+'">'+label+'</button>';
const link=(label,route,style="section-link")=>'<a class="press button-link '+style+'" href="#'+esc(route)+'">'+label+'</a>';
const note=text=>'<p class="note">'+text+'</p>';
const rosette='<span class="rosette" aria-hidden="true"><i></i><i></i><i></i><i></i></span>';
const empty=(title,description,cta="")=>'<div class="empty"><h3>'+title+'</h3><p>'+description+'</p>'+cta+'</div>';
const label=(name,control)=>'<label class="field">'+name+control+'</label>';
const formatDate=(date,long=false)=>new Intl.DateTimeFormat("en-US",{weekday:long?"long":"short",month:long?"long":"short",day:"numeric",...(long?{year:"numeric"}:{})}).format(new Date(date+"T12:00:00"));
function formatTime(time){
  const [h,m]=time.split(":").map(Number);return (h%12||12)+":"+String(m).padStart(2,"0")+(h>=12?" pm":" am");
}
function times(r){
  const [h,m]=r.time.split(":").map(Number),end=h*60+m+Number(r.minutes),endHour=Math.floor(end/60)%24;
  let from=formatTime(r.time);const until=formatTime(String(endHour).padStart(2,"0")+":"+String(end%60).padStart(2,"0"));
  if(from.slice(-2)===until.slice(-2))from=from.slice(0,-3);
  return from+"–"+until+(end>=1440?" next day":"")+" PT";
}
const usableAgents=()=>account().agents.filter(a=>a.linked);
const schedulingAgents=()=>usableAgents().filter(a=>a.scopes.includes("schedule"));
const teams=()=>account().friends.filter(p=>p.back.invite);
const accessSummary=fields=>fields.length===0?"No direct calendar access":fields.length===1&&fields[0]==="busy"?"Can read your free/busy":"Can read "+fields.length+" calendar field"+(fields.length===1?"":"s");
const fieldsText=fields=>fields.length?fields.map(k=>fieldNames[k]).join(", "):"No shared fields";
function pageIntro(kicker,title,description,extra=""){
  return '<div class="page-intro"><div><p class="eyebrow">'+kicker+'</p><h1>'+title+'</h1><p>'+description+'</p></div>'+extra+'</div>';
}
function section(title,content,aside=""){
  return '<section><div class="section-head"><h2>'+title+'</h2>'+aside+'</div>'+content+'</section>';
}
function friendRow(p){
  return '<a class="friend press button-link" href="#friend/'+esc(p.id)+'">'+avatar(p.name,p.color)+'<div><strong>'+esc(p.name)+'</strong><small>'+esc(accessSummary(p.out.fields))+'</small></div>'+icon("next")+'</a>';
}
function ticket(r){
  return '<article class="ticket"><div class="ticket-main"><div class="ticket-meta"><span class="ticket-kicker">'+icon("ticket")+'SCHEDULING RECEIPT</span><span class="chip">'+icon("check")+'Agreed</span></div><h3 class="long-title">'+esc(r.title)+'</h3><div class="when"><span>'+icon("cal")+formatDate(r.date)+'</span><span>'+icon("clock")+times(r)+'</span></div></div><div class="tear" aria-hidden="true"></div><div class="ticket-foot"><span>'+icon("lock")+'Result only</span>'+action('View receipt '+icon("up"),"receipt",r.id,"")+'</div></article>';
}
function renderHeader(active){
  const a=account(),isSignup=active==="signup";
  const logo='<a class="brand" aria-label="PocketVegas desk" href="#desk">'+rosette+'PocketVegas</a>';
  const nav='<nav class="nav" aria-label="Personal console">'+primaryRoutes.map(([id,name])=>'<a href="#'+id+'"'+(active===id?' class="current" aria-current="page"':'')+'>'+name+'</a>').join("")+'</nav>';
  const owner='<a class="owner" aria-label="Account settings for '+esc(a.name)+'" href="#settings">'+avatar(a.name,"lavender")+'<span class="owner-name">'+esc(a.name)+'</span></a>';
  mast.innerHTML=logo+(isSignup?link('Back to desk '+icon("arrow"),"desk","section-link signup-top"):nav+owner);
}
function desk(){
  const a=account(),agent=usableAgents()[0],name=agent?.name||"your agent";
  const chat=agent?action(icon("chat")+'Chat with '+esc(name)+' '+icon("up"),"chat",agent.id,"primary"):link('Link an agent '+icon("up"),"agents","primary");
  const artwork='<figure class="photo"><img src="assets/birdie-desk.webp" width="1040" height="620" alt="A cream desk phone with a plum handset and coiled cord.">'+(agent?'<figcaption class="connection"><span class="status-dot"></span>'+esc(name)+' connected</figcaption>':'')+'</figure>';
  const card=a.receipts.length?ticket(a.receipts[0]):empty("Your first receipt","When you agree on a time, the result will appear here.",link('Open scheduling '+icon("up"),"scheduling"));
  const pals=a.friends.length?'<div class="friends">'+a.friends.slice(0,3).map(friendRow).join("")+'</div>':empty("Start your circle","Connect with a friend to schedule privately.",link('Add a friend '+icon("up"),"friends"));
  main.innerHTML='<div class="hero"><div class="hero-text"><p class="eyebrow">'+icon("sunset")+'Monday, November 23</p><h1>Evening,<br> <span>'+esc(first(a.name))+'.</span></h1><p class="intro">'+(agent?'Ask '+esc(name)+' to find a time with a friend.':'Connect your own agent to find time with a friend.')+'</p>'+chat+'</div>'+artwork+'</div><div class="desk-grid">'+section("Latest receipt",card)+section("Friends",pals,link('Manage '+icon("up"),"friends"))+'</div><div class="privacy-strip">'+icon("lock")+'<span>External model processing <strong>'+(a.model?"on":"off")+'</strong></span>'+link('Privacy controls '+icon("up"),"settings")+'</div>';
}
function friendsPage(){
  const a=account();
  const requests=a.requests.length?a.requests.map(p=>'<div class="invitation-row"><div><strong>'+esc(p.name)+'</strong><small>'+(p.direction==="incoming"?"Wants to connect":"Request sent locally")+'</small></div>'+(p.direction==="incoming"?action("Review","review-friend",p.id,"tertiary"):'<div class="action-row">'+action("Preview reply","friend-reply",p.id,"tertiary")+action("Cancel","cancel-friend",p.id,"tertiary")+'</div>')+'</div>').join(""):empty("No open requests","New friend requests appear here.");
  main.innerHTML='<div class="page">'+pageIntro("Personal connections","Your circle.","Choose who can invite you to schedule and which calendar fields each friend can read.",action('Add a friend '+icon("up"),"add-friend","","primary"))+'<div class="route-grid"><section class="block"><div class="subhead"><h2>Friends</h2><span class="count">'+a.friends.length+' connected</span></div>'+(a.friends.length?'<div class="rows">'+a.friends.map(friendRow).join("")+'</div>':empty("Your circle is empty","Send a friend request to get started."))+'</section><section class="block color-panel"><div class="subhead"><h2>Friend requests</h2><span class="count">'+a.requests.length+' open</span></div>'+requests+'</section></div></div>';
}
function friendDetail(id){
  const p=account().friends.find(p=>p.id===id);if(!p)return missing("Friend","friends");
  const me=first(account().name),other=first(p.name);
  const choices=Object.entries(fieldNames).map(([k,n])=>'<label class="choice"><input type="checkbox" name="field" value="'+k+'" '+(p.out.fields.includes(k)?"checked":"")+'>'+n+'</label>').join("");
  const from='<div class="direction"><span>'+esc(me)+'<small>Calendar owner</small></span>'+icon("arrow")+'<span class="person-reader">'+esc(other)+'<small>Reader</small></span></div>';
  const inverse='<ul class="summary-lines"><li>'+icon(p.back.invite?"check":"lock")+'You '+(p.back.invite?"may invite ":"cannot invite ")+esc(other)+' to schedule.</li><li>'+icon("cal")+esc(fieldsText(p.back.fields))+'</li></ul>';
  main.innerHTML='<div class="page">'+link(icon("arrow")+' All friends',"friends","back")+pageIntro("Friend permissions",esc(p.name)+".","Each person chooses what their friend can do.")+'<div class="route-grid"><section class="block"><h2>Your permissions for '+esc(other)+'</h2>'+note("These choices apply to your account and calendar.")+'<form id="friend-permissions" data-id="'+esc(id)+'"><div class="spacer">'+from+'</div><fieldset><legend>Scheduling invitations</legend><label class="choice"><input type="checkbox" name="invite" '+(p.out.invite?"checked":"")+'><span>Let '+esc(other)+' invite me to schedule<small>Scheduling shares the authorized result.</small></span></label></fieldset><div class="divider"></div><fieldset><legend>Direct calendar reads</legend><p class="quiet">Select the fields '+esc(other)+' may read. Clear every field for private scheduling only.</p><div class="checkset">'+choices+'</div></fieldset><div class="actions">'+link("Cancel","friends","secondary ghost")+'<button class="primary press" type="submit">Save permissions</button></div></form></section><aside class="block color-panel"><p class="mini-label">'+esc(other)+' → '+esc(me)+'</p><h2 class="spacer">Shared with you</h2><p>'+esc(other)+' controls these permissions.</p>'+inverse+'</aside></div></div>';
  main.querySelector("form").onsubmit=e=>{
    e.preventDefault();const f=new FormData(e.currentTarget);p.out={invite:f.has("invite"),fields:f.getAll("field").filter(k=>Object.hasOwn(fieldNames,k))};commit();go("friends");announce("Saved permissions for "+p.name+".");
  };
}
function manageFriendRequest(id){
  const p=account().requests.find(r=>r.id===id);if(!p)return;
  show("Friend request",'<div class="who">'+avatar(p.name,"sage")+'<div><b>'+esc(p.name)+'</b><small>Would like to connect</small></div></div><p class="explain">Accept this connection to configure scheduling invitations and direct reads. Both start off on your side.</p><div class="actions">'+action("Decline","decline-friend",id,"secondary")+action("Accept request","accept-friend",id,"primary")+'</div>');
}
function addFriend(){
  show("Add a friend",'<p class="explain">Send a PocketVegas friend request. You can grant scheduling and calendar permissions after they accept.</p><form id="add-friend-form">'+label("Friend’s email",'<input type="email" name="email" placeholder="friend@example.com" required maxlength="160">')+'<p class="form-error" role="status"></p>'+note("This offline request stays on this device.")+'<div class="actions">'+action("Cancel","close","","secondary")+'<button class="primary press" type="submit">Send request</button></div></form>');
  body.querySelector("form").onsubmit=e=>{
    e.preventDefault();const email=new FormData(e.currentTarget).get("email").trim().toLowerCase(),a=account();
    if(email===a.email.toLowerCase()||a.requests.some(p=>p.name.toLowerCase()===email)||a.friends.some(p=>p.email?.toLowerCase()===email)){
      body.querySelector(".form-error").textContent="Use a different email. This address is yours or already connected.";return;
    }
    a.requests.push({id:uid(),name:email,direction:"outgoing"});commit();dismiss();refresh();announce("Friend request saved.");
  };
}
function agentsPage(){
  const a=account(),active=usableAgents();
  const linked=a.agents.map(agent=>'<div class="line-card">'+avatar(agent.name,agent.linked?"apricot":"lavender")+'<div><h3>'+esc(agent.name)+'</h3><p>'+(agent.linked?agent.scopes.map(k=>scopeNames[k]).join(" · ")||"No active scopes":"Connection revoked")+'</p></div>'+(agent.linked?action("Manage","manage-agent",agent.id,"tertiary"):'<span class="status-label">Revoked</span>')+'</div>').join("");
  const pairing=a.pair?'<section class="block"><h2>Pending agent link</h2><p>Pair '+esc(a.pair.name)+' with its one-time code.</p><div class="action-row">'+action("View pairing code","pair-code","","secondary")+action("Cancel link","cancel-pair","","tertiary")+'</div></section>':"";
  main.innerHTML='<div class="page">'+pageIntro("Personal agents","Agent line.","Connect the agents you use and choose what each one can do on your behalf.",action('Link an agent '+icon("up"),"link-agent","","primary"))+'<div class="route-grid"><div><section class="block"><div class="subhead"><h2>Your agents</h2><span class="count">'+active.length+' connected</span></div>'+(linked||empty("Connect your first agent","Create a pairing code and choose its access."))+'</section>'+pairing+'</div><figure class="art-panel"><img src="assets/birdie-desk.webp" alt="" width="1040" height="620"><div><p class="mini-label">Account consent</p><h2>External processing '+(a.model?"on":"off")+'.</h2>'+link('Open settings '+icon("up"),"settings","section-link")+'</div></figure></div></div>';
}
function scopes(selected){
  return '<fieldset><legend>Agent scope</legend>'+Object.entries(scopeNames).map(([k,n])=>'<label class="choice"><input type="checkbox" name="scope" value="'+k+'" '+(selected.includes(k)?"checked":"")+'>'+n+'</label>').join("")+'</fieldset>';
}
function linkAgent(){
  if(account().pair){pairCode();return}
  show("Link an agent",'<p class="explain">Name your own agent and choose the actions it may perform for you.</p><form>'+label("Agent name",'<input name="name" required maxlength="48" placeholder="e.g. Birdie">')+scopes(["schedule","receipts"])+'<div class="actions">'+action("Cancel","close","","secondary")+'<button class="primary press" type="submit">Create pairing code</button></div></form>');
  body.querySelector("form").onsubmit=e=>{
    e.preventDefault();const f=new FormData(e.currentTarget),name=f.get("name").trim();if(!name)return;
    account().pair={id:uid(),name,scopes:f.getAll("scope"),code:Math.random().toString(36).slice(2,8).toUpperCase().padEnd(6,"X")};commit();refresh();pairCode();
  };
}
function pairCode(){
  const pair=account().pair;if(!pair)return;
  show("Pair "+pair.name,'<p class="explain">Enter this single-use code in your agent’s PocketVegas connection. Preview the agent accepting it below.</p><output class="code">'+esc(pair.code)+'</output>'+note("Approved scope · "+esc(pair.scopes.map(k=>scopeNames[k]).join(", ")||"None"))+'<div class="actions">'+action("Cancel link","cancel-pair","","secondary")+action("Simulate agent link","finish-pair","","primary")+'</div>');
}
function manageAgent(id){
  const a=account().agents.find(a=>a.id===id&&a.linked);if(!a)return;
  show(a.name,'<p class="explain">Changes to this agent’s scope apply immediately after saving.</p><form>'+scopes(a.scopes)+'<div class="actions">'+action("Revoke link","confirm-revoke",id,"secondary")+'<button type="submit" class="primary press">Save scope</button></div></form>');
  body.querySelector("form").onsubmit=e=>{e.preventDefault();a.scopes=new FormData(e.currentTarget).getAll("scope");commit();dismiss();refresh();announce("Saved "+a.name+"’s scope.")};
}
function taskCard(t){
  const status={pending:"Awaiting friend’s response",offered:"Needs your approval",declined:"Declined",cancelled:"Cancelled"};
  let buttons="";
  if(t.status==="pending")buttons=action("Preview friend’s reply","simulate-reply",t.id,"secondary")+action("Cancel request","cancel-task",t.id,"tertiary");
  if(t.status==="offered")buttons=action("Review with agent","approve-view",t.id,"primary");
  return '<article class="task"><span class="status-label">'+status[t.status]+'</span><h3 class="long-title">'+esc(t.title)+'</h3><p>'+esc(t.friend)+' · '+formatDate(t.date)+' · '+times(t)+'</p>'+(buttons?'<div class="action-row">'+buttons+'</div>':'')+'</article>';
}
function scheduling(){
  const a=account(),tasks=a.tasks.filter(t=>t.status!=="agreed");
  main.innerHTML='<div class="page">'+pageIntro("Private scheduling","Scheduling.","Ask your agent for a time. Review a proposal and keep the agreed result.",action('Ask your agent '+icon("chat"),"request-time","","primary"))+'<div class="route-grid"><section class="block"><div class="subhead"><h2>Requests</h2><span class="count">'+tasks.filter(t=>["pending","offered"].includes(t.status)).length+' open</span></div>'+(tasks.length?tasks.map(taskCard).join(""):empty("All caught up","New scheduling requests will appear here."))+'</section><section>'+section("Agreed results",a.receipts.length?'<div class="receipt-stack">'+a.receipts.map(ticket).join("")+'</div>':'<div class="block">'+empty("No receipts yet","A receipt appears once a time is agreed.")+'</div>')+'</section></div></div>';
}
const agentSelect=list=>label("Your connected agent",'<select name="agent" required>'+list.map(a=>'<option value="'+esc(a.id)+'">'+esc(a.name)+'</option>').join("")+'</select>');
function requestTime(chosen){
  const agents=schedulingAgents(),available=teams();
  if(!agents.length){show("Ask your agent",'<p class="explain">Link an agent with scheduling scope to send a request.</p>'+link("Manage agents","agents","primary"));return}
  if(!available.length){show("Ask your agent",'<p class="explain">A friend must let you invite them before your agent can send a scheduling request. Their permission appears under “Shared with you.”</p>'+link("Open friends","friends","primary"));return}
  if(chosen)agents.sort((a,b)=>Number(b.id===chosen)-Number(a.id===chosen));
  show("Ask your agent",'<p class="explain">Give your agent a preferred time to propose to a friend.</p><form>'+agentSelect(agents)+label("Friend",'<select name="friend" required>'+available.map(p=>'<option value="'+esc(p.id)+'">'+esc(p.name)+'</option>').join("")+'</select>')+label("What are you planning?",'<input name="title" required maxlength="90" placeholder="e.g. Coffee before work">')+'<div class="fields-inline">'+label("Preferred date",'<input type="date" name="date" value="2026-11-27" required>')+label("Time · Pacific",'<input type="time" name="time" value="10:00" required>')+'</div>'+label("Duration",'<select name="minutes"><option value="15">15 minutes</option><option value="30" selected>30 minutes</option><option value="45">45 minutes</option><option value="60">1 hour</option></select>')+note("This local preview simulates the friend’s reply on the Scheduling screen.")+'<div class="actions">'+action("Cancel","close","","secondary")+'<button type="submit" class="primary press">Send to my agent</button></div></form>');
  body.querySelector("form").onsubmit=e=>{
    e.preventDefault();const f=new FormData(e.currentTarget),p=teams().find(x=>x.id===f.get("friend")),ag=schedulingAgents().find(x=>x.id===f.get("agent")),title=f.get("title").trim();
    if(!p||!ag||!title)return;
    account().tasks.unshift({id:uid(),friendId:p.id,friend:p.name,agent:ag.name,title,date:f.get("date"),time:f.get("time"),minutes:Number(f.get("minutes")),status:"pending"});
    commit();dismiss();go("scheduling");announce("Request saved with "+ag.name+".");
  };
}
function approval(id){
  const t=account().tasks.find(t=>t.id===id&&t.status==="offered"),agents=schedulingAgents();if(!t)return;
  if(!agents.length){show("Agent required",'<p class="explain">Connect an agent with scheduling scope to approve a proposal.</p>'+link("Manage agents","agents","primary"));return}
  show("Review proposed time",'<p class="explain">'+esc(t.friend)+' authorized this proposed time. Choose whether your agent should accept it.</p><dl class="facts"><div><dt>Plan</dt><dd>'+esc(t.title)+'</dd></div><div><dt>Date</dt><dd>'+formatDate(t.date,true)+'</dd></div><div><dt>Time</dt><dd>'+times(t)+'</dd></div></dl><form>'+agentSelect(agents)+'<div class="actions">'+action("Decline","decline-task",id,"secondary")+'<button type="submit" class="primary press">Approve time</button></div></form>');
  body.querySelector("form").onsubmit=e=>{
    e.preventDefault();const ag=schedulingAgents().find(a=>a.id===new FormData(e.currentTarget).get("agent"));if(!ag||t.status!=="offered")return;
    t.status="agreed";account().receipts.unshift({id:t.id,title:t.title,friend:t.friend,date:t.date,time:t.time,minutes:t.minutes,status:"agreed"});commit();refresh();receipt(t.id);announce("Time approved. Your receipt is ready.");
  };
}
function receipt(id){
  const r=account().receipts.find(r=>r.id===id);if(!r)return;
  show(r.title,'<p class="explain">Scheduling receipt</p><dl class="facts"><div><dt>Result</dt><dd>Agreed</dd></div><div><dt>With</dt><dd>'+esc(account().name)+' and '+esc(r.friend)+'</dd></div><div><dt>Date</dt><dd>'+formatDate(r.date,true)+'</dd></div><div><dt>Time</dt><dd>'+times(r)+'</dd></div><div><dt>Time zone</dt><dd>Pacific · Los Angeles</dd></div></dl>'+note(icon("lock")+' Both agents shared the agreed result with their owners.'));
}
function consentChoices(selected){
  return '<fieldset><legend>External model processing</legend>'+[[false,"Keep off","Do not authorize external processing."],[true,"Allow for my account","Authorize processing for future scheduling requests."]].map(([v,n,d])=>'<label class="radio"><input name="model" type="radio" required value="'+(v?"allow":"off")+'" '+(selected===v?"checked":"")+'><span><b>'+n+'</b><small>'+d+'</small></span></label>').join("")+'</fieldset>';
}
const consentDetails="PocketVegas may send scheduling requests and the calendar fields needed to process them to an external model provider only with your permission.";
function settings(){
  const a=account(),other=Object.entries(app.accounts).filter(([id])=>id!==app.active);
  const switcher=other.length?'<div class="divider"></div><h3>Other local accounts</h3>'+other.map(([id,x])=>'<div class="line-card"><div><b>'+esc(x.name)+'</b></div>'+action("Switch","switch-account",id,"tertiary")+'</div>').join(""):"";
  main.innerHTML='<div class="page">'+pageIntro("Account controls","Settings.","Manage your profile and decide how your scheduling data is processed.")+'<div class="route-grid"><section class="block"><div class="subhead"><h2>Processing consent</h2><span class="status-label">'+(a.model?"Allowed":"Off")+'</span></div><p>'+consentDetails+'</p><form id="settings-consent" class="spacer">'+consentChoices(a.model)+'<p class="quiet">You can revoke consent at any time. Withdrawal applies to future processing.</p><div class="actions">'+(a.model?action("Withdraw consent","withdraw","","secondary"):"")+'<button class="primary press" type="submit">Save choice</button></div></form></section><aside class="block"><p class="mini-label">Account</p><div class="who">'+avatar(a.name,"lavender")+'<div class="identity"><b>'+esc(a.name)+'</b><small>'+esc(a.email)+'</small></div></div><div class="divider"></div><h3>New account</h3><p>Start with a separate local profile and choose your own processing preferences.</p><div class="action-row">'+link('Start signup '+icon("up"),"signup","secondary")+'</div>'+switcher+'</aside></div></div>';
  main.querySelector("form").onsubmit=e=>{e.preventDefault();a.model=new FormData(e.currentTarget).get("model")==="allow";commit();refresh();announce("Saved account consent · external processing "+(a.model?"on.":"off."))};
}
function signupPage(){
  const s=signup,step=s.step;
  const steps='<div class="step-label" aria-label="Step '+step+' of 2"><i class="on"></i><i class="'+(step===2?"on":"")+'"></i></div>';
  const ident=label("Full name",'<input autocomplete="name" name="name" maxlength="70" value="'+esc(s.name)+'" required>')+label("Email address",'<input autocomplete="email" type="email" name="email" maxlength="160" value="'+esc(s.email)+'" required>');
  const content=step===1?'<h2>Create an account</h2><p>Set up your local owner profile.</p>'+ident:'<h2>Your processing choice</h2><p>'+consentDetails+'</p><div class="spacer">'+consentChoices(s.model)+'</div><p class="quiet">You may withdraw this account choice later in Settings. This offline prototype keeps its data on this device.</p>';
  main.innerHTML='<div class="start-grid"><section class="start-copy"><p class="eyebrow">Owner signup</p><h1>Your own line.</h1><p>Connect your agent and schedule privately with the people you know.</p><figure class="art-panel"><img src="assets/birdie-desk.webp" alt="" height="620" width="1040"></figure></section><section class="block signup-form">'+steps+'<form>'+content+'<p class="form-error" role="status"></p><div class="actions">'+(step===1?link("Back to desk","desk","secondary ghost"):action("Back","signup-back","","secondary ghost"))+'<button class="primary press" type="submit">'+(step===1?"Continue":"Create local account")+' '+icon("arrow")+'</button></div></form></section></div>';
  main.querySelector("form").onsubmit=e=>{
    e.preventDefault();const f=new FormData(e.currentTarget);
    if(step===1){
      const name=f.get("name").trim(),email=f.get("email").trim().toLowerCase();
      if(!name||Object.values(app.accounts).some(a=>a.email.toLowerCase()===email)){main.querySelector(".form-error").textContent=name?"This device already has a profile for that email.":"Enter your full name.";return}
      signup={...s,step:2,name,email};refresh();main.querySelector('input[name="model"]').focus({preventScroll:true});return;
    }
    const model=f.get("model");if(!model)return;
    const id=uid();app.accounts[id]=fresh(s.name,s.email,model==="allow");app.active=id;commit();signup={step:1,name:"",email:"",model:null};chatHistory=[];go("desk");announce("Welcome, "+first(account().name)+".");
  };
}
function chat(agentId){
  const a=usableAgents().find(a=>a.id===agentId)||usableAgents()[0];if(!a){go("agents");return}
  const options=(a.scopes.includes("schedule")?action("Find a time","request-time",a.id,"tertiary"):"")+(a.scopes.includes("receipts")?action("Latest receipt","chat-receipt",a.id,"tertiary"):"")+(a.scopes.includes("friends")?action("Invite a friend","add-friend","","tertiary"):"");
  show(a.name,'<p class="local">Your agent · offline chat preview</p><div class="chat-log" role="log" aria-label="Conversation" aria-live="polite"></div><div class="suggestions">'+options+'</div><form class="message"><label class="sr" for="chat-input">Message your agent</label><input id="chat-input" maxlength="800" autocomplete="off" required placeholder="Message '+esc(a.name)+'…"><button type="submit" class="chat-submit press" aria-label="Send message">'+icon("arrow")+'</button></form>');
  const bubble=(str,mine)=>{
    const p=document.createElement("p");p.className="bubble"+(mine?" mine":"");const speaker=document.createElement("span");speaker.className="sr";speaker.textContent=(mine?account().name:a.name)+": ";p.append(speaker,document.createTextNode(str));const log=body.querySelector(".chat-log");log.appendChild(p);log.scrollTop=log.scrollHeight;
  };
  bubble("Evening, "+first(account().name)+". What would you like to arrange?",false);chatHistory.filter(m=>m.agent===a.id).forEach(m=>bubble(m.text,m.mine));
  body.querySelector("form").onsubmit=e=>{
    e.preventDefault();const field=body.querySelector("input"),q=field.value.trim();if(!q)return;
    chatHistory.push({agent:a.id,mine:true,text:q});bubble(q,true);field.value="";
    if(/(schedule|meet|plan|find.*time)/i.test(q)&&a.scopes.includes("schedule")){requestTime(a.id);return}
    if(/(invite|add.*friend)/i.test(q)&&a.scopes.includes("friends")){addFriend();return}
    const r=account().receipts[0];let answer="Choose one of my available actions above, or change my scope in Agents.";
    if(/(receipt|result|coffee)/i.test(q)&&a.scopes.includes("receipts"))answer=r?r.title+" · "+formatDate(r.date,true)+" · "+times(r)+".":"You have no agreed results yet.";
    chatHistory.push({agent:a.id,mine:false,text:answer});bubble(answer,false);field.focus();
  };
}
function missing(kind,route){main.innerHTML='<div class="page">'+pageIntro("Personal console",kind+" unavailable.","This item is no longer available in the active account.")+link('Go back '+icon("arrow"),route,"primary")+'</div>'}
function currentRoute(){
  const path=location.hash.slice(1).split("?")[0],parts=path.split("/");return [parts[0]||"desk",parts[1]||""];
}
function refresh(){
  const [route,id]=currentRoute();renderHeader(route==="friend"?"friends":route);
  const pages={desk,signup:signupPage,agents:agentsPage,friends:friendsPage,scheduling,settings,friend:()=>friendDetail(id)};
  (pages[route]||(()=>missing("Page","desk")))();
  document.title=(route==="friend"?"Friend permissions":route==="signup"?"Owner signup":primaryRoutes.find(r=>r[0]===route)?.[1]||"Desk")+" · PocketVegas";
}
function go(route){if(location.hash==="#"+route)refresh();else location.hash=route}
function show(title,content){
  if(!sheet.open){opener=document.activeElement;openerAction=opener?.dataset.action||"";openerId=opener?.dataset.id||""}
  document.querySelector("#dialog-title").textContent=title;body.innerHTML=content;
  if(!sheet.open)sheet.showModal();sheet.scrollTop=0;document.querySelector("#close-dialog").focus({preventScroll:true});
}
function dismiss(){if(sheet.open)sheet.close()}
sheet.addEventListener("close",()=>{
  if(opener?.isConnected)opener.focus({preventScroll:true});
  else if(openerAction)Array.from(main.querySelectorAll("[data-action]")).find(b=>b.dataset.action===openerAction&&b.dataset.id===openerId)?.focus({preventScroll:true});
});
sheet.addEventListener("click",e=>{
  if(e.target===sheet){
    const r=sheet.getBoundingClientRect();
    if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)dismiss();
  }
});
document.querySelector("#close-dialog").onclick=dismiss;
document.addEventListener("keydown",()=>document.documentElement.dataset.input="keyboard",true);
document.addEventListener("pointerdown",()=>document.documentElement.dataset.input="pointer",true);
document.querySelector(".skip").addEventListener("click",e=>{e.preventDefault();main.focus()});
function finish(message){commit();dismiss();refresh();announce(message)}
function acceptFriend(id){
  const a=account(),req=a.requests.find(q=>q.id===id);if(req?.direction!=="incoming")return;
  a.friends.push({id:req.id,name:req.name,color:"sage",out:{invite:false,fields:[]},back:{invite:false,fields:[]}});a.requests=a.requests.filter(q=>q.id!==id);
  commit();dismiss();go("friend/"+id);announce("Connected with "+req.name+".");
}
document.addEventListener("click",e=>{
  const b=e.target.closest("[data-action]");if(!b)return;
  const type=b.dataset.action,id=b.dataset.id,a=account();
  const basic={close:dismiss,receipt:()=>receipt(id),"add-friend":addFriend,"review-friend":()=>manageFriendRequest(id),"accept-friend":()=>acceptFriend(id),"link-agent":linkAgent,"pair-code":pairCode,"manage-agent":()=>manageAgent(id),"request-time":()=>requestTime(id),"approve-view":()=>approval(id),chat:()=>chat(id)};
  if(basic[type]){basic[type]();return}
  if(type==="friend-reply"){
    const req=a.requests.find(q=>q.id===id&&q.direction==="outgoing");if(!req)return;
    show("Preview friend’s reply",'<p class="explain">This simulates '+esc(req.name)+' accepting your friend request and letting you invite them to schedule. Their calendar fields stay private.</p><div class="actions">'+action("Back","close","","secondary")+action("Simulate acceptance","accept-outgoing",id,"primary")+'</div>');return;
  }
  if(type==="accept-outgoing"){
    const req=a.requests.find(q=>q.id===id&&q.direction==="outgoing");if(!req)return;
    a.friends.push({id:req.id,name:req.name,email:req.name,color:"lavender",out:{invite:false,fields:[]},back:{invite:true,fields:[]}});a.requests=a.requests.filter(q=>q.id!==id);finish("Friend connected. Their agent accepts scheduling invitations.");return;
  }
  if(type==="cancel-friend"||type==="decline-friend"){a.requests=a.requests.filter(q=>q.id!==id);finish(type==="decline-friend"?"Friend request declined.":"Friend request cancelled.");return}
  if(type==="finish-pair"){
    if(!a.pair)return;const {id:agentId,name,scopes}=a.pair;a.agents.push({id:agentId,name,scopes,linked:true});a.pair=null;finish(name+" is connected.");return;
  }
  if(type==="cancel-pair"){a.pair=null;finish("Pairing code cancelled.");return}
  if(type==="confirm-revoke"){
    const ag=a.agents.find(x=>x.id===id&&x.linked);if(!ag)return;
    show("Revoke "+ag.name+"?",'<p class="explain">This agent will lose access to your account. You can create a new pairing code later.</p><div class="actions">'+action("Keep link","manage-agent",id,"secondary")+action("Revoke agent","revoke-agent",id,"primary")+'</div>');return;
  }
  if(type==="revoke-agent"){const ag=a.agents.find(x=>x.id===id);if(!ag)return;ag.linked=false;ag.scopes=[];finish("Agent connection revoked.");return}
  if(type==="simulate-reply"||type==="cancel-task"||type==="decline-task"){
    const t=a.tasks.find(t=>t.id===id);if(!t)return;
    const valid=type==="decline-task"?t.status==="offered":t.status==="pending";if(!valid)return;
    t.status=type==="simulate-reply"?"offered":type==="cancel-task"?"cancelled":"declined";
    finish(type==="simulate-reply"?"The simulated friend authorized this proposed time.":type==="cancel-task"?"Request cancelled.":"Proposal declined.");return;
  }
  if(type==="chat-receipt"){
    if(!usableAgents().some(ag=>ag.id===id&&ag.scopes.includes("receipts")))return;
    if(a.receipts[0])receipt(a.receipts[0].id);else show("Latest receipt",'<p class="explain">You have no agreed results yet.</p>');return;
  }
  if(type==="withdraw"){a.model=false;finish("External processing consent withdrawn.");return}
  if(type==="signup-back"){signup.step=1;refresh();return}
  if(type==="switch-account"&&app.accounts[id]){app.active=id;chatHistory=[];commit();go("desk");announce("Switched to "+account().name+".")}
});
window.addEventListener("hashchange",()=>{dismiss();refresh();window.scrollTo(0,0);main.focus({preventScroll:true})});
window.addEventListener("storage",e=>{if(e.key===STORE){app=load();dismiss();refresh()}});
refresh();
