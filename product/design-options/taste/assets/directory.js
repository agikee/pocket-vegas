"use strict";

const $ = id => document.getElementById(id);
const esc = value => String(value).replace(/[&<>"']/g, char => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[char]));
const icon = name => '<svg class="ic" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
const fields = {busy:"Busy ranges",titles:"Event titles"};
const scopes = {schedule:"Request scheduling",calendar:"Read my availability"};
const initialGrant = (invite, busy=false, titles=false) => ({invite,busy,titles});
const sampleFriends = [
  {id:"inez",name:"Inez Moreno",photo:"inez",mine:initialGrant(true),theirs:initialGrant(true,true)},
  {id:"ren",name:"Ren Suzuki",photo:"ren",mine:initialGrant(true,true),theirs:initialGrant(false)},
  {id:"alba",name:"Alba Brooks",photo:"alba",mine:initialGrant(false),theirs:initialGrant(true)}
];
const storageKey = "pv-directory-studio.v3";
const original = () => ({
  name:"Mira Calder",email:"mira.calder@example.org",consent:false,
  friends:structuredClone(sampleFriends),agents:[{id:"relay",name:"Relay",scopes:{schedule:true,calendar:false}}],pending:[],
  incoming:[{id:"nora",name:"Nora Ellis",theirs:initialGrant(true)}],incomingSent:[],outcomes:[{id:"coffee-inez",friend:"Inez Moreno",date:"Sat, Nov 28",start:"10:30",end:"11:00",meridian:"am",zone:"PST",duration:30}],proposal:null
});
let db;
try { db=JSON.parse(localStorage.getItem(storageKey)) } catch {}
if(!db || !db.profiles || !db.profiles[db.active]) db={active:"mira",profiles:{mira:original()}};
let s=db.profiles[db.active], selected=s.friends[0]?.id, opening, timer;
function save(){try{localStorage.setItem(storageKey,JSON.stringify(db));return true}catch{return false}}
function tell(message){clearTimeout(timer);$("notice").textContent=message;timer=setTimeout(()=>$("notice").textContent="",4200)}
function saved(message){const persisted=save();render();tell(persisted?message:message+" Available for this visit only.")}
function first(friend){return friend.name.split(/\s+/)[0]}
function initials(name){return name.trim().split(/\s+/).slice(0,2).map(part=>part[0]?.toUpperCase()).join("")}
function avatar(friend){return friend.photo?'<span class="avatar"><img src="assets/'+friend.photo+'.jpg" alt=""></span>':'<span class="avatar empty-avatar">'+esc(initials(friend.name))+'</span>'}
function fieldList(grant){return Object.entries(fields).filter(([key])=>grant[key]).map(([,label])=>label).join(", ")||"None"}
function activeFields(grant){return grant.busy||grant.titles}
function route(){return location.hash.slice(1)||"overview"}
function go(path){if(route()===path)render();else location.hash=path}
function getFriend(id){return s.friends.find(person=>person.id===id)}
function uid(){return "p"+(globalThis.crypto?.randomUUID?.()||Date.now().toString(36)+Math.random().toString(36).slice(2))}
function who(){return getFriend(selected)||s.friends[0]}
function timeLine(r){return esc(r.date)+" · "+esc(r.start)+"–"+esc(r.end)+" "+esc(r.meridian)+" "+esc(r.zone)}
function action(label,act,kind="btn--primary",id=""){return '<button type="button" class="btn '+kind+'" data-act="'+act+'" data-key="'+esc(id)+'">'+esc(label)+'</button>'}
function title(kicker,name,copy,cta=""){return '<section class="intro hero-small"><div><div class="eyebrow"><span class="blue-line"></span>'+esc(kicker)+'</div><h1 id="page-title">'+esc(name)+'<span class="period">.</span></h1><p>'+esc(copy)+'</p></div>'+cta+'</section>'}
function panel(kicker,name,copy,glyph){return '<aside class="ink-panel"><div class="section-label">'+esc(kicker)+'</div><h2>'+esc(name)+'</h2><p>'+esc(copy)+'</p><span class="big-icon">'+icon(glyph)+'</span></aside>'}
function field(label,name,type="text",value="",max=100){return '<label class="field"><span>'+esc(label)+'</span><input required name="'+name+'" type="'+type+'" value="'+esc(value)+'" maxlength="'+max+'"></label>'}
function check(name,label,help,checked,type="checkbox",value="on"){return '<label class="choice"><input type="'+type+'" name="'+name+'" value="'+esc(value)+'" '+(checked?"checked":"")+'><span><strong>'+esc(label)+'</strong><small>'+esc(help)+'</small></span></label>'}
function modal(kicker,html){if(!$("dialog").open)opening=document.activeElement;$("modal-kicker").textContent=kicker;$("modal-body").innerHTML=html;if(!$("dialog").open)$("dialog").showModal();$("dialog").querySelector(".close").focus()}
function close(){if($("dialog").open)$("dialog").close()}
$("dialog").querySelector(".close").addEventListener("click",close);
$("dialog").addEventListener("click",e=>{if(e.target===$("dialog"))close()});
$("dialog").addEventListener("close",()=>{if(opening?.isConnected)opening.focus();opening=null});
function consentChoices(formName,checked){return '<fieldset class="choices"><legend>External model processing</legend>'+check(formName,"Keep processing off","Keep your scheduling information away from external model providers.",checked===false,"radio","off")+check(formName,"Allow external processing","Allow an external model to process scheduling information for your requests.",checked===true,"radio","on")+'</fieldset>'}
function portrait(p){const parts=p.name.split(" ");return '<div class="portrait">'+(p.photo?'<img src="assets/'+p.photo+'.jpg" alt="">':'<div class="missing-photo">'+esc(initials(p.name))+'</div>')+'<div class="print-grain"></div><span class="portrait-type"><i></i> Scheduling friend</span><h2 class="portrait-name nameshort">'+esc(parts.shift())+'<br>'+esc(parts.join(" "))+'</h2></div>'}
function friendButtons(p){return '<button type="button" class="friend" data-id="'+esc(p.id)+'" aria-pressed="'+(p.id===selected)+'">'+avatar(p)+'<span class="nameshort">'+esc(p.name)+'</span>'+icon("arrow").replace('class="ic"','class="ic arrow"')+'</button>'}
function filter(){const q=$("search").value.trim().toLocaleLowerCase();let n=0;document.querySelectorAll(".friend-list .friend").forEach(el=>{el.hidden=!el.textContent.toLocaleLowerCase().includes(q);if(!el.hidden)n++});$("count").textContent=String(n).padStart(2,"0");$("empty").hidden=n>0||!s.friends.length}
function paintHome(){
  const p=who();selected=p?.id;
  document.querySelector(".friend-list").innerHTML=s.friends.map(friendButtons).join("");filter();
  const rel=document.querySelector(".relationship");rel.hidden=!p;
  let emptyHome=$("nohome");if(!emptyHome){emptyHome=document.createElement("div");emptyHome.id="nohome";emptyHome.className="nohome";rel.after(emptyHome)}
  emptyHome.hidden=!!p;if(!p){emptyHome.innerHTML='<h2 class="section-title">Add your first friend</h2><p class="helper">Send a friend request or review the requests you received.</p>'+action("Open friends","friends")}
  if(p){const nm=first(p), parts=p.name.split(" "),img=$("portrait-img");img.hidden=!p.photo;if(p.photo)img.src="assets/"+p.photo+".jpg";$("full-name").innerHTML=esc(parts.shift())+"<br>"+esc(parts.join(" "));$("portrait-link").href="#friends/"+p.id;$("portrait-link").setAttribute("aria-label","Open profile for "+p.name);document.querySelectorAll("[data-first]").forEach(el=>el.textContent=nm);
    $("their-calendar").textContent=nm+"’s calendar";$("out-status").textContent=activeFields(p.mine)?"Direct access on":"Direct access off";$("in-status").textContent=activeFields(p.theirs)?"Direct access on":"Direct access off";
    $("out-detail").textContent=activeFields(p.mine)?nm+" can read "+fieldList(p.mine).toLowerCase()+".":nm+" cannot read your calendar.";
    $("in-detail").textContent=activeFields(p.theirs)?"You can read "+fieldList(p.theirs).toLowerCase()+".":"You cannot read "+nm+"’s calendar.";
    $("invite-note").textContent=p.mine.invite?nm+" can send you scheduling invites.":"Scheduling invites from "+nm+" are off.";
  }
  const last=s.outcomes[0],content=document.querySelector(".result-content");content.innerHTML=last?'<strong>Time with '+esc(last.friend.split(" ")[0])+'</strong><p>'+timeLine(last)+'</p>':'<strong>No results yet</strong><p>Ask your agent to schedule with a friend.</p>';$("view-result").hidden=!last;
}
function contactTile(p){return '<a class="contact-tile" href="#friends/'+esc(p.id)+'"><div class="tile-picture">'+(p.photo?'<img src="assets/'+p.photo+'.jpg" alt="">':'<span>'+esc(initials(p.name))+'</span>')+'</div><div class="tile-label"><strong>'+esc(p.name)+'</strong>'+icon("ne")+'</div><small>Direct reads '+(activeFields(p.mine)?"on":"off")+'</small></a>'}
function renderFriends(){return title("People","Friends","Manage scheduling relationships and review friend requests.",action("Send friend request","add-friend","btn--primary main-action"))+'<div class="route-content page-grid"><section><h2 class="section-title">Requests</h2><div class="records">'+
  (s.incoming.map(p=>'<div class="request-card"><strong>'+esc(p.name)+'</strong><p>Wants to become a scheduling friend.'+(p.theirs?.invite?" Allows invites to schedule.":"")+'</p><div class="card-actions">'+action("Accept","accept","clean",p.id)+action("Decline","decline","textbtn",p.id)+'</div></div>').join("")||'<p>No incoming requests.</p>')+
  (s.pending.length?'<div class="ruleblock"><h3>Sent requests</h3>'+s.pending.map(p=>'<div class="record"><div><span class="record-title">'+esc(p.name)+'</span><small class="record-detail">Awaiting acceptance</small></div><span class="record-end">'+action("Cancel","cancel-friend","textbtn",p.id)+'</span></div>').join("")+'</div>':'')+'</div></section><section><div class="section-row"><h2 class="section-title">Your directory</h2><span class="fine">'+String(s.friends.length).padStart(2,"0")+' friends</span></div><div class="people-grid">'+(s.friends.map(contactTile).join("")||'<p>Your accepted friends appear here.</p>')+'</div></section></div>'}
function grantBox(p,own){const g=own?p.mine:p.theirs,n=first(p);return '<div class="detail-box '+(own?"":"inbound")+'"><h3>'+esc(own?"You → "+n:n+" → You")+'</h3><span class="fine">'+esc(own?"Controlled by you":"Controlled by "+n)+'</span><dl><dt>Direct calendar fields</dt><dd>'+esc(fieldList(g))+'</dd><dt>'+esc(own?n+" can invite you":"You can invite "+n)+'</dt><dd>'+(g.invite?"Allowed":"Off")+'</dd></dl></div>'}
function renderDetail(p){return '<a class="back" href="#friends">← All friends</a><section class="detail-layout route-content">'+portrait(p)+'<div><div class="section-label">Friend permissions</div><h1 class="section-title" style="font-size:40px">Sharing with '+esc(first(p))+'</h1><p class="panel-sub">Scheduling invitations and direct calendar fields have separate permissions in each direction.</p><div class="details-pair">'+grantBox(p,true)+grantBox(p,false)+'</div><div class="card-actions">'+action("Edit your sharing","edit","btn--primary",p.id)+(p.theirs.invite?action("Open agent chat","chat","clean",p.id):"")+'</div></div></section>'}
function sharing(p){modal("Friend permissions",'<h2 id="modal-title">Your sharing with '+esc(first(p))+'</h2><p>Choose what '+esc(first(p))+' can request and read from you. '+esc(first(p))+' manages the opposite direction.</p><form id="sharing-form" data-key="'+p.id+'"><fieldset class="choices"><legend>Scheduling invitations</legend>'+check("invite","Allow invites from "+first(p),"Your agents can arrange time together when this is on.",p.mine.invite)+'</fieldset><fieldset class="choices"><legend>Fields '+esc(first(p))+' can read directly</legend>'+check("busy","Busy ranges","Share the start and end of busy periods.",p.mine.busy)+check("titles","Event titles","Share the names of calendar events.",p.mine.titles)+'</fieldset><div class="action-row">'+action("Cancel","close","clean")+'<button class="btn btn--primary">Save permissions</button></div></form>')}
function renderAgents(){const live=s.agents.filter(a=>!a.revoked);return title("Connections","Your agents","Link your own agent and choose what it can do.",action("Link agent","link","btn--primary main-action"))+'<div class="route-content page-grid">'+panel("Agent connections",String(live.length)+(live.length===1?" linked agent":" linked agents"),"You choose which agent can make a scheduling request on your behalf.","agent")+'<section><h2 class="section-title">Agent access</h2><div class="records">'+(s.agents.map(a=>'<div class="record"><span class="agent-mark">'+icon("agent")+'</span><div><span class="record-title">'+esc(a.name)+'</span><span class="record-detail">'+esc(a.revoked?"Connection revoked":Object.entries(scopes).filter(([k])=>a.scopes[k]).map(([,label])=>label).join(" · ")||"No scopes granted")+'</span></div><span class="record-end">'+(a.revoked?'<span class="fine">Revoked</span>':action("Manage","manage-agent","textbtn",a.id))+'</span></div>').join("")||'<p>No agents linked yet.</p>')+'</div></section></div>'}
function manageAgent(a){modal("Agent connection",'<h2 id="modal-title">'+(a?esc(a.name):"Link an agent")+'</h2><p>'+(a?"Choose which actions this agent can perform for you.":"Create a local preview connection for an agent you own.")+'</p><form id="agent-form" data-key="'+(a?.id||"")+'">'+(a?"":field("Agent name","name"))+'<fieldset class="choices"><legend>Allowed scopes</legend>'+check("schedule",scopes.schedule,"May submit a scheduling request for your approval.",a?.scopes.schedule===true)+check("calendar",scopes.calendar,"May read busy times on your own calendar.",a?.scopes.calendar===true)+'</fieldset><div class="action-row">'+(a?action("Revoke connection","revoke-agent","textbtn danger",a.id):action("Cancel","close","clean"))+'<button class="btn btn--primary">'+(a?"Save scopes":"Link agent")+'</button></div></form>')}
function renderSettings(){return title("Owner account","Account settings","Manage the processing choices for your account.")+'<div class="route-content page-grid">'+panel("Account owner",s.name,s.email,"people")+'<div><section><h2 class="section-title">External model processing</h2><p class="panel-sub">'+(s.consent?"External models may process scheduling information for future requests. Withdraw consent at any time.":"External model processing is off for your account. You can grant consent for future scheduling requests.")+'</p><span class="tag">'+(s.consent?"Allowed":"Off")+'</span><div class="card-actions">'+action(s.consent?"Withdraw consent":"Review consent","consent","clean")+'</div></section><section class="ruleblock"><h2 class="section-title">Account setup</h2><p class="panel-sub">Create a separate local profile to try signup and onboarding.</p><div class="card-actions"><a class="btn clean" href="#signup">Start account setup</a>'+(db.active!=="mira"?action("Use Mira’s profile","switch-demo","textbtn"):"")+'</div></section></div></div>'}
function renderSignup(){return title("Account setup","Create your account","Set up an owner profile and choose how scheduling information is processed.")+'<div class="route-content page-grid"><div class="signup-side">'+panel("PocketVegas","A circle of your own","After setup, link your agent and invite a friend to schedule.","people")+'</div><form class="feature-panel" id="signup-form"><h2 class="section-title">Owner profile</h2><p class="studio-note">This preview creates a separate profile on this device.</p><div class="form-row">'+field("Your name","name")+field("Email address","email","email")+'</div>'+consentChoices("consent",null)+'<p class="option-help">You can change this choice in Settings.</p><div class="action-row"><a class="btn clean" href="#settings">Cancel</a><button class="btn btn--primary">Create account</button></div></form></div>'}
function receipt(r){modal("Scheduling result",'<h2 id="modal-title">Time with '+esc(r.friend.split(" ")[0])+'</h2><p>Your agent returned an available time for you and '+esc(r.friend)+'.</p><dl class="stat-list"><div><dt>Outcome</dt><dd>Time found</dd></div><div><dt>Date</dt><dd>'+esc(r.date)+', 2026</dd></div><div><dt>Time</dt><dd>'+esc(r.start)+'–'+esc(r.end)+' '+esc(r.meridian)+' '+esc(r.zone)+'</dd></div><div><dt>Duration</dt><dd>'+esc(r.duration)+' minutes</dd></div></dl><div class="action-row">'+action("Done","close")+'</div>')}
function renderScheduling(){
 const linked=s.agents.filter(a=>!a.revoked&&a.scopes.schedule),eligible=s.friends.filter(p=>p.theirs.invite),proposal=s.proposal;
 let form;
 if(proposal){form='<div class="section-label">Waiting for your approval</div><h2 class="section-title">Review your request</h2><p class="panel-sub">Approve this request before your agent asks '+esc(proposal.friendName)+' to schedule.</p><dl class="stat-list"><div><dt>Your agent</dt><dd>'+esc(proposal.agentName)+'</dd></div><div><dt>Friend</dt><dd>'+esc(proposal.friendName)+'</dd></div><div><dt>Duration</dt><dd>'+proposal.duration+' minutes</dd></div><div><dt>Your message</dt><dd>'+esc(proposal.note)+'</dd></div></dl><div class="card-actions">'+action("Approve request","approve")+action("Discard request","discard","clean")+'</div>'}
 else if(!linked.length||!eligible.length){form='<h2 class="section-title">Prepare a scheduling request</h2><p class="panel-sub">'+(!linked.length?"Link an agent with permission to request scheduling.":"A friend must allow you to invite them to schedule.")+'</p><a class="btn clean" href="#'+(!linked.length?"agents":"friends")+'">'+(!linked.length?"Open agents":"Open friends")+'</a>'}
 else{form='<h2 class="section-title">Message your agent</h2><form id="schedule-form"><div class="form-row"><label class="field"><span>Your agent</span><select name="agent">'+linked.map(a=>'<option value="'+a.id+'">'+esc(a.name)+'</option>').join("")+'</select></label><label class="field"><span>Friend</span><select id="to-friend" name="friend">'+eligible.map(p=>'<option value="'+p.id+'" '+(p.id===selected?"selected":"")+'>'+esc(p.name)+'</option>').join("")+'</select></label></div><label class="field"><span>Your request</span><textarea name="note" required maxlength="280">Find time for us to catch up.</textarea></label><label class="field"><span>Duration</span><select name="duration"><option value="30">30 minutes</option><option value="15">15 minutes</option><option value="45">45 minutes</option></select></label><div class="card-actions"><button class="btn btn--primary">'+icon("chat")+'Review request</button></div></form>'}
 const results=s.outcomes.map(r=>'<button class="record" data-act="receipt" data-key="'+r.id+'"><span class="small-icon">'+icon("cal")+'</span><span><span class="record-title">Time with '+esc(r.friend.split(" ")[0])+'</span><small class="record-detail">'+timeLine(r)+'</small></span><span class="record-end">'+icon("arrow")+'</span></button>').join("");
 return title("Agent chat","Scheduling","Ask your own agent to find time with a scheduling friend.")+'<div class="route-content page-grid schedule-layout"><section class="feature-panel composer">'+form+'</section><section class="chat-summary">'+panel("Scheduling preview","Agent chat","Review your message before your agent sends a request. This local preview uses example times.","chat")+'<div class="all-results"><h2 class="section-title">Authorized results</h2><div class="records">'+(results||'<p>No results yet.</p>')+'</div></div></section></div>'
}
function render(){
 const path=route().split("/"),key=path[0]==="main"?"overview":path[0],home=key==="overview"||!["friends","agents","scheduling","settings","signup"].includes(key);
 document.querySelectorAll("[data-route]").forEach(a=>{a.classList.toggle("current",a.dataset.route===key);if(a.dataset.route===key)a.setAttribute("aria-current","page");else a.removeAttribute("aria-current")});
 document.querySelector(".owner").textContent=s.name;document.querySelector(".initial").textContent=initials(s.name);$("account").setAttribute("aria-label","Account settings for "+s.name);
 $("home").hidden=!home;$("screen").hidden=home;
 if(home){paintHome();document.title="Your circle · PocketVegas";return}
 const detail=key==="friends"&&getFriend(path[1]);if(detail)selected=detail.id;
 const views={friends:()=>detail?renderDetail(detail):renderFriends(),agents:renderAgents,scheduling:renderScheduling,settings:renderSettings,signup:renderSignup};
 $("screen").innerHTML=views[key]();document.title=($("page-title")?.textContent.replace(/\.$/,"")||detail?.name||key)+" · PocketVegas";
 if(key==="signup")$("screen").querySelectorAll('input[name="consent"]').forEach(el=>el.required=true)
}
function onRoute(){close();$("search").value="";render();window.scrollTo(0,0)}
document.querySelector(".skip").onclick=e=>{e.preventDefault();$("main").focus()};
window.addEventListener("hashchange",onRoute);
$("search").addEventListener("input",filter);
$("open-chat").onclick=()=>go("scheduling");$("account").onclick=()=>go("settings");$("view-result").onclick=()=>{if(s.outcomes[0])receipt(s.outcomes[0])};$("edit").onclick=()=>{if(who())sharing(who())};
document.addEventListener("click",event=>{
 const contact=event.target.closest(".friend");if(contact){selected=contact.dataset.id;paintHome();document.querySelector('.friend[data-id="'+selected+'"]')?.focus({preventScroll:true});return}
 const button=event.target.closest("[data-act]");if(!button)return;const k=button.dataset.key,a=button.dataset.act;
 if(a==="close"){close();return}
 if(a==="friends"||a==="chat"){if(k)selected=k;go(a==="chat"?"scheduling":"friends");return}
 if(a==="edit"){const f=getFriend(k);if(f)sharing(f);return}
 if(a==="add-friend"){modal("Friend request",'<h2 id="modal-title">Send a friend request</h2><p>Accepting connects you as friends. Each person chooses scheduling and calendar permissions separately.</p><form id="friend-form">'+field("Friend’s email","email","email")+'<div class="action-row">'+action("Cancel","close","clean")+'<button class="btn btn--primary">Send request</button></div></form>');return}
 if(a==="accept"||a==="decline"){const p=s.incoming.find(f=>f.id===k);if(!p)return;s.incoming=s.incoming.filter(f=>f.id!==k);if(a==="accept")s.friends.push({...p,mine:initialGrant(false),theirs:p.theirs||initialGrant(false)});saved(a==="accept"?"Friend added. Your sharing is off.":"Request declined.");return}
 if(a==="cancel-friend"){s.pending=s.pending.filter(p=>p.id!==k);saved("Friend request canceled.");return}
 if(a==="link"||a==="manage-agent"){manageAgent(s.agents.find(item=>item.id===k));return}
 if(a==="revoke-agent"){const agent=s.agents.find(item=>item.id===k);if(agent){agent.revoked=true;if(s.proposal?.agentId===k)s.proposal=null;close();saved("Agent connection revoked.")}return}
 if(a==="consent"){modal("Account choice",'<h2 id="modal-title">External model processing</h2><p>Your choice applies to future scheduling requests for your account.</p><form id="consent-form">'+consentChoices("consent",false)+'<div class="action-row">'+action("Cancel","close","clean")+'<button class="btn btn--primary">Save choice</button></div></form>');return}
 if(a==="switch-demo"){db.active="mira";s=db.profiles.mira;selected=s.friends[0]?.id;save();go("overview");tell("Switched to Mira’s profile.");return}
 if(a==="receipt"){const r=s.outcomes.find(item=>item.id===k);if(r)receipt(r);return}
 if(a==="discard"){s.proposal=null;saved("Scheduling request discarded.");return}
 if(a==="approve"){const pr=s.proposal;if(!pr)return;const friend=getFriend(pr.friendId),agent=s.agents.find(item=>item.id===pr.agentId&&!item.revoked&&item.scopes.schedule);
   if(!friend?.theirs.invite||!agent){s.proposal=null;saved("Permission changed. Create a new request.");return}
   const end={15:"10:45",30:"11:00",45:"11:15"}[pr.duration];const r={id:uid(),friend:friend.name,date:"Sat, Nov 28",start:"10:30",end,meridian:"am",zone:"PST",duration:pr.duration};
   s.outcomes.unshift(r);s.proposal=null;save();render();receipt(r)
 }
});
document.addEventListener("submit",e=>{
 const form=e.target;if(!form.id)return;e.preventDefault();if(!form.reportValidity())return;const d=new FormData(form),k=form.dataset.key;
 if(form.id==="sharing-form"){const f=getFriend(k);if(!f)return;f.mine=initialGrant(d.has("invite"),d.has("busy"),d.has("titles"));close();saved("Saved your sharing with "+first(f)+".");return}
 if(form.id==="friend-form"){const address=d.get("email").trim().toLowerCase();if(s.email.toLowerCase()===address||s.pending.some(p=>p.name===address)){form.elements.email.setCustomValidity("Use a different email address.");form.elements.email.reportValidity();form.elements.email.oninput=()=>form.elements.email.setCustomValidity("");return}s.pending.push({id:uid(),name:address});close();saved("Friend request saved in this preview.");return}
 if(form.id==="agent-form"){const agent=s.agents.find(item=>item.id===k),permissions={schedule:d.has("schedule"),calendar:d.has("calendar")};if(agent){agent.scopes=permissions;if(!permissions.schedule&&s.proposal?.agentId===k)s.proposal=null}else{const name=d.get("name").trim();if(!name){form.elements.name.focus();return}s.agents.push({id:uid(),name,scopes:permissions})}close();saved(agent?"Agent scopes saved.":"Agent linked in this preview.");return}
 if(form.id==="consent-form"){s.consent=d.get("consent")==="on";close();saved(s.consent?"External model processing allowed.":"External processing consent is off.");return}
 if(form.id==="signup-form"){const name=d.get("name").trim(),email=d.get("email").trim();if(!name){form.elements.name.focus();return}const id=uid();db.profiles[id]={name,email,consent:d.get("consent")==="on",friends:[],agents:[],pending:[],incoming:[{id:"nora",name:"Nora Ellis",theirs:initialGrant(true)}],outcomes:[],proposal:null};db.active=id;s=db.profiles[id];selected=null;save();go("overview");tell("Account created on this device.");return}
 if(form.id==="schedule-form"){const friend=getFriend(d.get("friend")),agent=s.agents.find(a=>a.id===d.get("agent")&&!a.revoked&&a.scopes.schedule),note=d.get("note").trim();if(!friend?.theirs.invite||!agent||!note)return;s.proposal={friendId:friend.id,friendName:friend.name,agentId:agent.id,agentName:agent.name,duration:Number(d.get("duration")),note};saved("Request ready for your approval.")}
});
render();
