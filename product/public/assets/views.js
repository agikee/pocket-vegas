import {receiptLine,h,icon,link,submit,heading,empty,check,field,initials,avatar,bot,consent,time,friendLabel} from './ui.js';
import {canReceiveRequests,connectionPanel,hostName,hostSelect,hostNote,stateLabel,supportsAction} from './onboarding.js';
import {meetingList} from './requests.js';
export const permissions={friends:'Manage friends and inspect permissions',access:'Change invitation permissions',requests:'Create and answer decision requests',receipts:'Read decision receipts'};
const fieldNames={invite:'Request invitations'};
function chooseHandle(signup=false){
  const label=signup?'PocketVegas handle (optional)':'Claim a handle';
  return field(label,'handle','text','maxlength="41" placeholder="@yourname" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="handle-help" '+(signup?'':'required'))+
    '<p class="note field-help" id="handle-help">Choose a permanent handle friends can find. Use 3–40 letters, numbers or underscores, starting with a letter.'+(signup?' Leave blank to get an assigned handle.':'')+'</p>';
}
function personName(peer){
  return '<span class="person-name"><strong>'+h(peer.name)+'</strong>'+(peer.handle?'<small>@'+h(peer.handle)+'</small>':'')+'</span>';
}
export function signup(notice,login=false){
  const creating=!login;
  return heading(creating?'Create your account':'Welcome back')+
    '<div class="entry-layout"><form class="entry-form" data-op="'+(creating?'signup':'login')+'">'+
    '<div class="entry-fields">'+(creating?field('Your name','name','text','maxlength="70" autocomplete="name" required'):'')+
    field('Email','email','email','autocomplete="username" required')+'</div>'+
    (creating?'<div class="field password-field"><div class="password-label"><label for="new-password">Password</label><span class="note" id="password-help">At least 12 characters</span></div><input id="new-password" name="password" type="password" minlength="12" autocomplete="new-password" required aria-describedby="password-help"></div>':field('Password','password','password','autocomplete="current-password" required'))+
    (creating?
      (notice.mode==='onboarding'?field('Invitation code','inviteCode','password','required autocomplete="off" spellcheck="false"'):'')+
      '<details class="handle-choice"><summary>Choose my own handle (optional)</summary>'+chooseHandle(true)+'</details>'+consent(notice):'')+
    submit(creating?'Create account':'Sign in')+'</form>'+
    '<aside class="entry-aside"><h2 class="panel-title">Connect your agent</h2><p>Your agent keeps your private information. Find friends by handle and choose who can send you requests.</p></aside></div>';
}
function friendTable(s,onFriends=false){
  const list=s.friends.filter(f=>f.state==='accepted');
  if(!list.length)return empty('No friends yet',s.notice?.mode==='onboarding'?'Find a friend by handle to save your sharing permissions.':'Send a friend request to coordinate through your agents.',onFriends?'<button type="button" class="text-button" data-add-friend>Add a friend</button>':link('Open Friends','friends'));
  const access=g=>'<span class="access '+(g.invite?'yes':'')+'"><i aria-hidden="true"></i>'+(g.invite?'Allowed':'Off')+'</span>';
  return '<table class="friend-table"><thead><tr><th>Friend</th><th>They can ask you</th><th>You can ask them</th><th><span class="sr-only">Manage</span></th></tr></thead><tbody>'+list.map((f,i)=>'<tr><td><a class="person entry-link" href="#friend/'+f.id+'">'+avatar(f.peer.name,i)+personName(f.peer)+'</a></td><td><span class="cell-label">They can ask you</span>'+access(f.outgoing)+'</td><td><span class="cell-label">You can ask them</span>'+access(f.incoming)+'</td><td class="edit-cell">'+link('Edit','friend/'+f.id,'text-button row-edit')+'</td></tr>').join('')+'</tbody></table>';
}
function receiptCard(r){
  return '<article class="ticket"><div class="ticket-visual"><span class="confirmed">'+icon('check')+'Released</span>'+
    '<img class="ticket-art" src="/assets/overlap.webp" width="840" height="507" alt=""><div class="ticket-info">'+
    '<h3 class="ticket-day">'+h(receiptLine(r))+'</h3><p class="ticket-person">With '+h(r.friend)+'</p></div></div>'+
    '<div class="ticket-bottom"><p>'+icon('lock')+'Only the outcome is shared</p><button class="text-button" data-receipt="'+h(r.id)+'">View receipt '+icon('arrow')+'</button></div></article>';
}
function deskNext(s,agent){
  if(!agent)return empty('Link your agent','Connect the app you already use and choose what it can do.',link('Link an agent','agents/link','primary'));
  if(!agent.verifiedAt){
    const action=agent.state==='linked'?'Check connection':agent.state==='expired'?'Renew pairing code':'Continue setup';
    const detail=agent.state==='linked'?'Ask your agent to verify its PocketVegas connection.':agent.state==='expired'?'The previous pairing code has expired.':'Finish pairing in your agent app.';
    return empty(action,agent.name+' · '+detail,link(action,'agent/'+agent.id,'primary'));
  }
  if(s.friends.some(f=>f.state==='pending'&&f.direction==='received'))
    return empty('Review your friend requests','Choose which invitations to accept and who may send you private requests.',link('Review invitations','friends','primary'));
  if(s.friends.some(f=>f.state==='accepted'))
    return empty('Manage permissions','Review who can send you a request and what each friend allows.',link('Manage permissions','friends','primary'));
  if(s.friends.some(f=>f.state==='pending'))
    return empty('Friend request sent','Your invitation is waiting for a reply.',link('View friends','friends','primary'));
  return empty('Find a friend','Look up their PocketVegas handle to send a friend request.',link('Find a friend','friends','primary'));
}
function deskAgents(s){
  return '<section class="desk-agents"><h2 class="section-title">'+(s.agents.length===1?'Your agent':'Your agents')+'</h2>'+
    (s.agents.length?s.agents.map(a=>'<div class="desk-connection">'+bot+'<div><a class="entry-link" href="#agent/'+h(a.id)+'">'+h(a.name)+'</a><p class="note">'+h(stateLabel(a))+
      (a.host&&a.host!=='generic'?' · '+h(hostName(a.host)):'')+'</p></div></div>').join('')+
      link('Manage connections','agents'):'<p class="note">Your linked agents will appear here.</p>')+'</section>';
}
function resultGuide(r){
  const prompt='What was the outcome of my request with '+r.friend+'?';
  return '<section class="result-guide"><h2 class="section-title">Understand this result</h2>'+
    '<p>Return to the agent chat that handled this request. Your agent can explain what the result means.</p>'+
    '<div class="prompt-line"><span id="result-prompt" tabindex="-1"><span class="prompt-question">'+h(prompt)+'</span></span><button type="button" class="secondary" data-copy-setup="result-prompt" data-proposal="'+h(r.proposal)+'">Copy prompt</button></div></section>';
}
export function desk(s){
  const limited=s.notice.mode==='onboarding';
  const agent=s.agents.find(a=>a.verifiedAt)||s.agents.find(a=>a.state==='linked')||s.agents.find(a=>a.state==='pairing')||s.agents[0];
  const meetings=s.meetings||[],meetingIds=new Set(meetings.map(m=>m.id));
  const receipt=s.receipts.find(r=>r.kind!=='meeting'&&!meetingIds.has(r.id));
  const latest=meetingList(meetings,true,[],s.friends);
  const decision=receipt?'<div class="section-heading"><h2 class="section-title">Latest decision</h2>'+link('All requests','requests')+'</div>'+receiptCard(receipt):'';
  const result=decision+latest;
  return '<div class="welcome desk-heading"><h1 tabindex="-1">'+h(s.me.name.split(/\s+/)[0])+'’s desk</h1><span class="desk-handle">@'+h(s.me.handle)+'</span></div>'+
    '<div class="desk-pair receipt-section"><div class="desk-lead">'+(result||'<section class="desk-setup">'+deskNext(s,agent)+'</section>')+'</div>'+
    '<aside class="desk-aside">'+(receipt?resultGuide(receipt):'')+deskAgents(s)+'</aside></div>'+
    '<section class="desk-friends"><div class="section-heading"><h2 class="section-title">Friends &amp; permissions</h2>'+link('Manage friends','friends')+'</div>'+
    (limited?'<p class="note availability-note">Permissions are saved. Private requests are unavailable on this installation.</p>':'')+friendTable(s)+'</section>';
}
export function friendsPage(s){
  const pending=s.friends.filter(f=>f.state==='pending');
  const invite=f=>{
    const received=f.direction==='received';
    return '<article class="incoming-friend"><div class="flat-item">'+avatar(f.peer.name)+'<div class="grow">'+personName(f.peer)+
      '<p>'+(received?'Incoming request':'Waiting for their reply')+'</p></div></div>'+
      (received?check('allow-invites','Allow '+f.peer.name+(s.notice?.mode==='onboarding'?' to send me future private requests':' to send me requests'))+
        '<div class="inline-actions"><button class="primary" data-decision="accepted" data-id="'+h(f.id)+'">Accept</button>'+
        '<button class="secondary" data-decision="declined" data-id="'+h(f.id)+'">Decline</button></div>':'')+'</article>';
  };
  const find='<h2 class="panel-title">Add a friend</h2><form data-op="find-friend"><label class="field">Their PocketVegas handle or their share code'+
    '<input name="query" type="text" placeholder="@robin" required maxlength="41" autocomplete="off" autocapitalize="none" spellcheck="false"></label>'+
    '<div class="form-foot">'+submit('Find person')+'</div></form><div id="person-match" aria-live="polite"></div>';
  const own='<div class="your-handle"><h3 class="small-title">Your handle</h3><p class="handle-text">@'+h(s.me.handle)+'</p>'+
    (!s.me.handleClaimed?link('Claim a personal handle','settings'):'')+
    '<details class="request-details"><summary>Your share code</summary><code class="share-code">'+h(s.me.shareCode)+'</code></details></div>';
  const list='<section>'+friendTable(s,true)+'</section>';
  const invitations='<section><h2 class="panel-title">Friend requests</h2>'+
    (pending.length?pending.map(invite).join(''):empty('No pending requests','Friend requests appear here.'))+'</section>';
  const activeOnly=pending.length&&!s.friends.some(f=>f.state==='accepted');
  return heading('Friends','Find someone by handle and choose who may send you requests.')+'<div class="columns"><div class="stack">'+
    (activeOnly?invitations:list+invitations)+'</div><aside class="side">'+find+own+'</aside></div>';
}
export function personMatch(person,s){
  const relationship=s.friends.find(f=>f.peer.handle===person.handle);
  let action='<button type="button" class="primary" data-send-handle="'+h(person.handle)+'">Send friend request</button>';
  if(person.handle===s.me.handle)action='<p class="note">This is your account.</p>';
  else if(relationship?.state==='accepted')action=link('Manage friendship','friend/'+relationship.id);
  else if(relationship?.state==='pending')action='<p class="note">Friend request pending.</p>';
  return '<div class="search-match">'+personName(person)+action+'</div>';
}
export function friendDetail(s,id){
  const f=s.friends.find(x=>x.id===id&&x.state==='accepted');if(!f)return empty('Friend unavailable','Open Friends to see your connections.',link('Friends','friends'));
  const unavailable=s.notice?.mode==='onboarding'?'<p class="note availability-note">Permissions are saved. Private requests are unavailable on this installation.</p>':'';
  return link('All friends','friends','back')+'<div class="welcome desk-heading"><h1 tabindex="-1">'+h(f.peer.name)+'</h1><span class="desk-handle">@'+h(f.peer.handle)+'</span></div>'+unavailable+
    '<div class="directions"><form class="direction" data-op="grant" data-id="'+h(f.id)+'" data-revision="'+f.outgoing.revision+'"><h2 class="panel-title">Requests to you</h2>'+
    '<p class="note">You control this permission.</p>'+check('invite','Allow '+f.peer.name+' to send me requests',f.outgoing.invite)+
    '<div class="form-foot">'+submit('Save permissions')+'</div></form>'+
    '<section class="direction readonly"><h2 class="panel-title">Requests to '+h(f.peer.name)+'</h2><p class="note">'+h(f.peer.name)+' controls this permission.</p>'+
    '<p class="access '+(f.incoming.invite?'yes':'')+'"><i aria-hidden="true"></i>'+(f.incoming.invite?'Allowed':'Off')+'</p></section></div>';
}
function agentScopes(agent,permitted){
  const scopes=agent.scopes.filter(key=>permitted(key)&&supportsAction(agent.host,key));
  const content=scopes.length?'<ul class="scope-list">'+scopes.map(key=>'<li>'+icon('check')+h(permissions[key])+'</li>').join('')+'</ul>':'<p class="note">Identity check only.</p>';
  return '<details class="agent-scopes"><summary>Allowed actions</summary>'+content+'</details>';
}
function incomingControl(s){
  const eligible=s.agents.filter(canReceiveRequests);
  if(!eligible.length)return '<section><h2 class="panel-title">Incoming requests</h2><p class="note">Link an agent running on your own machine and give it permission to answer requests and read receipts.</p></section>';
  return '<form data-op="incoming-agent"><h2 class="panel-title">Incoming requests</h2><label class="field">Receiving agent<select name="agent" aria-describedby="receiving-help">'+
    '<option value="">No agent selected</option>'+eligible.map(a=>'<option value="'+h(a.id)+'" '+(s.me.incomingAgentId===a.id?'selected':'')+'>'+h(a.name)+'</option>').join('')+
    '</select></label><p class="note field-help" id="receiving-help">On this agent’s machine, connect your private availability source and keep the PocketVegas connector running to receive requests from friends you allow.</p><div class="form-foot">'+submit('Save receiving agent')+'</div></form>';
}
export function agentsPage(s,id,linking,selectedHost='codex'){
  const pilot=s.notice?.mode==='onboarding';
  const permitted=k=>!pilot||['friends','access'].includes(k);
  if(!id&&!linking)return heading('Agents','Manage the agents that can act for you.',link('Link an agent','agents/link','primary'))+'<div class="columns"><section><h2 class="panel-title">Your connections</h2>'+
    (s.agents.length?s.agents.map(a=>'<article class="agent-entry"><div class="agent-entry-top">'+bot+'<div class="grow"><h3>'+h(a.name)+'</h3><span class="dot-label '+(a.verifiedAt?'':'pending-link')+'">'+h((a.host&&a.host!=='generic'?hostName(a.host)+' · ':'')+stateLabel(a))+'</span></div>'+link('Manage','agent/'+a.id)+'</div>'+agentScopes(a,permitted)+'</article>').join(''):empty('No agent linked','Connect the agent you already use.'))+'</section>'+(pilot?'':'<aside class="side">'+incomingControl(s)+'</aside>')+'</div>';
  const a=id?s.agents.find(x=>x.id===id):null;
  if(id&&!a)return empty('Connection unavailable','This connection may have been removed.',link('Agents','agents'));
  return heading(a?a.name:'Link an agent',a?(a.host&&a.host!=='generic'?hostName(a.host)+' connection':'Manage this connection and its permissions.'):'Choose your app and what it can do on your behalf.',link('All agents','agents'))+
    (a?connectionPanel(a,pilot):'')+
    (!pilot&&canReceiveRequests(a)?'<section class="connection-routing"><h2 class="small-title">Incoming requests</h2><p class="note">'+(s.me.incomingAgentId===a.id?'Friends’ requests go to this connection.':'You can choose one eligible agent to receive friends’ requests.')+'</p>'+link('Choose receiving agent','agents')+'</section>':'')+
    '<form class="paper-panel set-up" data-op="agent" data-id="'+(a?.id??'')+'" data-revision="'+(a?.revision??'')+'">'+(a?'':hostSelect(selectedHost)+'<p class="note host-note" id="host-note">'+h(hostNote(selectedHost))+'</p><div data-host-guide></div>')+field('Agent name','name','text','required maxlength="60" value="'+h(a?.name||hostName(selectedHost))+'"')+'<fieldset class="block"><legend>Allowed actions</legend>'+Object.entries(permissions).filter(([k])=>permitted(k)&&supportsAction(a?.host,k)).map(([k,v])=>check(k,v,a?.scopes.includes(k))).join('')+'</fieldset>'+
    '<details class="request-details" data-access-limits '+(a?.accessFriend?'open':'')+'><summary>Limits for sharing changes</summary><p class="note">Choose one friend and at least one permission this agent can change.</p>'+(!s.friends.some(f=>f.state==='accepted')?link('Connect with a friend','friends'):'')+'<label class="field">Friend<select name="target" aria-label="Friend"><option value="">Choose a friend</option>'+s.friends.filter(f=>f.state==='accepted').map(f=>'<option value="'+f.id+'" '+(a?.accessFriend===f.id?'selected':'')+'>'+h(friendLabel(f,s.friends))+'</option>').join('')+'</select></label>'+Object.entries(fieldNames).map(([k,v])=>check('field-'+k,v,a?.accessFields.includes(k))).join('')+'</details><div class="form-foot">'+(a?'<button type="button" class="secondary" data-disconnect="'+a.id+'">Disconnect</button>':'')+submit(a?'Save permissions':'Create pairing code')+'</div></form>';
}
export function settings(s){
  return heading('Settings','Manage your account and privacy preferences.')+'<div class="columns settings-layout"><div class="stack"><section class="paper-panel"><h2 class="panel-title">Your PocketVegas handle</h2><p class="handle-text">@'+h(s.me.handle)+'</p>'+
    (s.me.handleClaimed?'<p class="note field-help">Friends can find this handle across all your agents.</p>':'<form data-op="claim-handle">'+chooseHandle()+'<div class="form-foot">'+submit('Claim handle')+'</div></form>')+
    '</section><form class="paper-panel" data-op="consent" data-revision="'+s.me.consent.revision+'"><h2 class="panel-title">External model processing</h2><p class="note">Saved preference: '+(s.me.consent.allowed?'On':'Off')+(s.me.consent.effectiveAt?' · '+h(time(s.me.consent.effectiveAt)):'')+'</p>'+consent(s.notice,s.me.consent.allowed?'on':'off')+'<div class="form-foot">'+submit('Save preference')+'</div></form></div><aside class="side"><h2 class="panel-title">Your account</h2><h3 class="small-title">'+h(s.me.name)+'</h3><p class="note">'+h(s.me.email)+'</p><button class="secondary" data-logout>Sign out</button></aside></div>';
}
