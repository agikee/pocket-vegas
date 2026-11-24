import {receiptLine,h,icon,link,submit,heading,empty,check,field,initials,avatar,bot,consent,time,friendLabel} from './ui.js';
import {connectionPanel,hostName,hostSelect,hostNote,hosted,stateLabel} from './onboarding.js';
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
  return heading(login?'Welcome back':'Set up your desk')+'<div class="signup-layout"><form class="set-up" data-op="'+(login?'login':'signup')+'"><h2 class="form-title">Your account</h2>'+
    (!login?field('Your name','name','text','maxlength="70" autocomplete="name" required')+chooseHandle(true):'')+field('Email','email','email','autocomplete="username" required')+
    field('Password','password','password',login?'autocomplete="current-password" required':'minlength="12" autocomplete="new-password" required')+
    (!login?'<p class="note">Use at least 12 characters for your password.</p>'+consent(notice):'')+'<div class="form-foot">'+link(login?'Create an account':'Sign in',login?'signup':'login')+submit(login?'Sign in':'Create account')+'</div></form>'+
    '<aside class="folio"><h2>Decide together.</h2><p>Your agent keeps your private information. You choose who can send requests.</p><img class="ticket-art" src="/assets/overlap.webp" alt=""></aside></div>';
}
function friendTable(s,onFriends=false){
  const list=s.friends.filter(f=>f.state==='accepted');
  if(!list.length)return empty('No friends yet','Send a friend request to coordinate through your agents.',onFriends?'<button type="button" class="text-button" data-add-friend>Add a friend</button>':link('Open Friends','friends'));
  const access=g=>'<span class="access '+(g.invite?'yes':'')+'"><i aria-hidden="true"></i>'+(g.invite?'Allowed':'Off')+'</span>';
  return '<table class="friend-table"><thead><tr><th>Friend</th><th>They can invite you</th><th>You can invite them</th><th><span class="sr-only">Manage</span></th></tr></thead><tbody>'+list.map((f,i)=>'<tr><td><a class="person entry-link" href="#friend/'+f.id+'">'+avatar(f.peer.name,i)+personName(f.peer)+'</a></td><td><span class="cell-label">They can invite you</span>'+access(f.outgoing)+'</td><td><span class="cell-label">You can invite them</span>'+access(f.incoming)+'</td><td class="edit-cell">'+link('Edit','friend/'+f.id,'text-button row-edit')+'</td></tr>').join('')+'</tbody></table>';
}
export function receiptCard(r){
  if(!r)return empty('Your first decision will appear here','Ask your linked agent to start a request with a friend.',link('View requests','requests'));
  return '<article class="ticket"><div class="ticket-visual"><div class="ticket-top"><span class="confirmed">'+icon('check')+'Released'+'</span><span class="code">'+h(r.id.slice(0,8))+'</span></div><img class="ticket-art" src="/assets/overlap.webp" width="840" height="507" alt=""><div class="ticket-info"><h3 class="ticket-day">'+h(receiptLine(r))+'</h3><p class="ticket-time">'+'Proposal '+h(r.proposal.slice(0,8))+'</p><p class="ticket-person">'+icon('person')+'With '+h(r.friend)+'</p></div></div><div class="ticket-bottom"><p>'+icon('lock')+'Only the outcome is shared</p><button class="text-button" data-receipt="'+h(r.id)+'">View receipt '+icon('arrow')+'</button></div></article>';
}
export function desk(s){
  const a=s.agents.find(x=>x.id===s.me.incomingAgentId)||s.agents.find(x=>x.verifiedAt&&x.scopes.includes('requests'))||s.agents.find(x=>x.state==='linked'&&x.scopes.includes('requests'))||s.agents.find(x=>x.state==='linked');
  const meetings=s.meetings||[],meetingIds=new Set(meetings.map(m=>m.id));
  const decision=s.receipts.find(r=>r.kind!=='meeting'&&!meetingIds.has(r.id));
  const latest=meetings.length?meetingList(meetings,true,[],s.friends):'';
  const generic=decision||!latest?'<h2 class="section-title">Latest decision receipt</h2>'+receiptCard(decision):'';
  return '<div class="welcome"><h1 tabindex="-1">'+h(s.me.name.split(/\s+/)[0])+'’s desk</h1><p class="date">'+h(new Intl.DateTimeFormat(undefined,{dateStyle:'full'}).format(new Date()))+'</p></div><div class="grid">'+
    '<section class="receipt-section">'+latest+generic+'</section>'+
    '<section class="friends"><h2 class="section-title">Friends &amp; invitations</h2><p class="friend-intro">Each of you controls who can send you a request.</p>'+friendTable(s)+'</section>'+
    '<aside class="rail"><section class="agent"><h2 class="section-title">Your agent</h2>'+(a?'<div class="agent-id">'+bot+'<div><h3 class="agent-name">'+h(a.name)+'</h3><p class="connected '+(a.verifiedAt?'':'pending-link')+'">'+h(stateLabel(a))+'</p></div></div><p class="rail-copy">Start a decision in your agent’s own app. Here you can manage permissions and check results.</p>'+link('Agent controls','requests/agent','primary')+(a.verifiedAt?'':link('Verify connection','agent/'+a.id)):empty('Connect your own agent','Choose which actions it may take.',link('Link an agent','agents/link')))+'</section>'+
    '<section class="privacy"><h2 class="section-title">Account privacy</h2><div class="privacy-row"><span>External model processing</span><span class="state-label">'+(s.me.consent.allowed?'On':'Off')+'</span></div><p class="rail-copy">You control whether OpenAI may process approved option numbers and private dialogue.</p>'+link('Manage preference','settings')+'</section></aside></div>';
}
export function friendsPage(s){
  const pending=s.friends.filter(f=>f.state==='pending');
  const invite=f=>{
    const received=f.direction==='received';
    return '<article class="incoming-friend"><div class="flat-item">'+avatar(f.peer.name)+'<div class="grow">'+personName(f.peer)+
      '<p>'+(received?'Incoming request':'Waiting for their reply')+'</p></div></div>'+
      (received?check('allow-invites','Allow '+f.peer.name+' to send me requests')+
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
  return heading(f.peer.name,'@'+f.peer.handle+' · Manage this friendship’s two directions.',link('All friends','friends'))+'<div class="directions"><form class="direction" data-op="grant" data-id="'+f.id+'" data-revision="'+f.outgoing.revision+'"><p class="person-path">'+h(s.me.name)+' '+icon('arrow')+' '+h(f.peer.name)+'</p><h2 class="panel-title">Invitations from '+h(f.peer.name)+'</h2><fieldset class="block"><legend>Your permission</legend>'+check('invite','Allow '+f.peer.name+' to send me requests',f.outgoing.invite)+'</fieldset><div class="form-foot">'+submit('Save permissions')+'</div></form>'+
    '<section class="direction readonly"><p class="person-path">'+h(f.peer.name)+' '+icon('arrow')+' '+h(s.me.name)+'</p><h2 class="panel-title">Your invitations to '+h(f.peer.name)+'</h2><p class="note">'+h(f.peer.name)+' controls these permissions.</p><dl class="pair-list">'+Object.entries(fieldNames).map(([k,label])=>'<div><dt>'+label+'</dt><dd>'+(f.incoming[k]?'Allowed':'Off')+'</dd></div>').join('')+'</dl>'+'</section></div>';
}
function incomingControl(s){
  const eligible=s.agents.filter(a=>a.state==='linked'&&!hosted(a.host)&&a.scopes.includes('requests')&&a.scopes.includes('receipts'));
  if(!eligible.length)return '<section><h2 class="panel-title">Incoming requests</h2><p class="note">Link an agent running on your own machine and give it permission to answer requests and read receipts.</p></section>';
  return '<form data-op="incoming-agent"><h2 class="panel-title">Incoming requests</h2><label class="field">Receiving agent<select name="agent" aria-describedby="receiving-help">'+
    '<option value="">No agent selected</option>'+eligible.map(a=>'<option value="'+h(a.id)+'" '+(s.me.incomingAgentId===a.id?'selected':'')+'>'+h(a.name)+'</option>').join('')+
    '</select></label><p class="note field-help" id="receiving-help">On this agent’s machine, connect your private availability source and keep the PocketVegas connector running to receive requests from friends you allow.</p><div class="form-foot">'+submit('Save receiving agent')+'</div></form>';
}
export function agentsPage(s,id,linking){
  if(!id&&!linking)return heading('Agents','Manage the agents that can act for you.',link('Link an agent','agents/link','primary'))+'<div class="columns"><section><h2 class="panel-title">Your connections</h2>'+
    (s.agents.length?s.agents.map(a=>'<article class="agent-entry"><div class="agent-entry-top">'+bot+'<div class="grow"><h3>'+h(a.name)+'</h3><span class="dot-label '+(a.verifiedAt?'':'pending-link')+'">'+h((a.host&&a.host!=='generic'?hostName(a.host)+' · ':'')+stateLabel(a))+'</span></div>'+link('Manage','agent/'+a.id)+'</div><ul class="scope-list">'+a.scopes.map(k=>'<li>'+icon('check')+h(permissions[k])+'</li>').join('')+'</ul></article>').join(''):empty('No agent linked','Connect the agent you already use.'))+'</section><aside class="side">'+incomingControl(s)+'</aside></div>';
  const a=id?s.agents.find(x=>x.id===id):null;
  if(id&&!a)return empty('Connection unavailable','This connection may have been removed.',link('Agents','agents'));
  return heading(a?a.name:'Link an agent',a?(a.host&&a.host!=='generic'?hostName(a.host)+' connection':'Manage this connection and its permissions.'):'Choose your app and what it can do on your behalf.',link('All agents','agents'))+
    (a?connectionPanel(a):'')+
    (a?.state==='linked'?'<section class="connection-routing"><h2 class="small-title">Incoming requests</h2><p class="note">'+(hosted(a.host)?'Private meeting requests require a connection running on your own machine.':s.me.incomingAgentId===a.id?'Friends’ requests go to this connection.':'You can choose one eligible agent to receive friends’ requests.')+'</p>'+link('Choose receiving agent','agents')+'</section>':'')+
    '<form class="paper-panel set-up" data-op="agent" data-id="'+(a?.id??'')+'" data-revision="'+(a?.revision??'')+'">'+(a?'':hostSelect()+'<p class="note host-note" id="host-note">'+h(hostNote('codex'))+'</p>')+field('Agent name','name','text','required maxlength="60" value="'+h(a?.name||hostName('codex'))+'"')+'<fieldset class="block"><legend>Allowed actions</legend>'+Object.entries(permissions).map(([k,v])=>check(k,v,a?.scopes.includes(k))).join('')+'</fieldset>'+
    '<details class="request-details" '+(a?.accessFriend?'open':'')+'><summary>Limits for sharing changes</summary><p class="note">Choose one friend and at least one permission this agent can change.</p>'+(!s.friends.some(f=>f.state==='accepted')?link('Connect with a friend','friends'):'')+'<label class="field">Friend<select name="target" aria-label="Friend"><option value="">Choose a friend</option>'+s.friends.filter(f=>f.state==='accepted').map(f=>'<option value="'+f.id+'" '+(a?.accessFriend===f.id?'selected':'')+'>'+h(friendLabel(f,s.friends))+'</option>').join('')+'</select></label>'+Object.entries(fieldNames).map(([k,v])=>check('field-'+k,v,a?.accessFields.includes(k))).join('')+'</details><div class="form-foot">'+(a?'<button type="button" class="secondary" data-disconnect="'+a.id+'">Disconnect</button>':'')+submit(a?'Save permissions':'Create pairing code')+'</div></form>';
}
export function settings(s){
  return heading('Settings','Manage your account and privacy preferences.')+'<div class="columns"><div class="stack"><section class="paper-panel"><h2 class="panel-title">Your PocketVegas handle</h2><p class="handle-text">@'+h(s.me.handle)+'</p>'+
    (s.me.handleClaimed?'<p class="note field-help">Friends can find this handle across all your agents.</p>':'<form data-op="claim-handle">'+chooseHandle()+'<div class="form-foot">'+submit('Claim handle')+'</div></form>')+
    '</section><form class="paper-panel" data-op="consent" data-revision="'+s.me.consent.revision+'"><h2 class="panel-title">External model processing</h2><p class="note">Saved preference: '+(s.me.consent.allowed?'On':'Off')+(s.me.consent.effectiveAt?' · '+h(time(s.me.consent.effectiveAt)):'')+'</p>'+consent(s.notice,s.me.consent.allowed?'on':'off')+'<div class="form-foot">'+submit('Save preference')+'</div></form></div><aside class="side"><h2 class="panel-title">Your account</h2><h3 class="small-title">'+h(s.me.name)+'</h3><p class="note">'+h(s.me.email)+'</p><button class="secondary" data-logout>Sign out</button></aside></div>';
}
