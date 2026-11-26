import {receiptLine,h,link,heading,empty,submit,friendLabel} from './ui.js';

export function commandFields(s,agentId){
 const agent=s.agents.find(a=>a.id===agentId);
 const people=s.friends.filter(f=>f.state==='accepted'),target=people.find(f=>f.id===agent?.accessFriend);
 const actions=[];
 if(agent?.scopes.includes('receipts'))actions.push(['receipt','Show my latest receipt']);
 if(agent?.scopes.includes('friends')){
   actions.push(['friends','List my friends']);
   if(people.length)actions.push(['inspect','Check invitation permission']);
 }
 if(agent?.scopes.includes('access')&&agent.accessFields.includes('invite')&&target){
   actions.push(['allow','Allow invitations'],['stop','Stop invitations']);
 }
 if(!actions.length)return '<p class="note">This agent has no configuration or receipt actions. Manage its permissions in Agents.</p>';
 const needFriend=['inspect','allow','stop'].includes(actions[0][0]);
 return '<label class="field">Action<select name="action" aria-label="Action">'+actions.map(([value,label])=>'<option value="'+value+'">'+label+'</option>').join('')+'</select></label>'+
 (people.length?'<label class="field" data-command-friend '+(needFriend?'':'hidden')+'>Friend<select name="friend" aria-label="Friend"></select></label>':'')+
 '<div class="form-foot">'+submit('Send to my agent')+'</div>';
}
export function syncFriends(form,s){
 const label=form.querySelector('[data-command-friend]');
 if(!label)return;
 const action=form.elements.action.value,agent=s.agents.find(a=>a.id===form.elements.agent.value);
 label.hidden=!['inspect','allow','stop'].includes(action);
 const choices=s.friends.filter(f=>f.state==='accepted'&&(action==='inspect'||f.id===agent?.accessFriend));
 form.elements.friend.replaceChildren(...choices.map(f=>new Option(friendLabel(f,s.friends),f.id)));
}
function agentPanel(s){
 const linked=s.agents.filter(a=>a.state==='linked');
 return heading('Agent controls','Send a PocketVegas instruction to your linked agent.',link('All requests','requests'))+
 '<div class="columns"><section>'+(linked.length?'<form class="paper-panel" data-op="command"><label class="field">Your agent<select name="agent" aria-label="Your agent">'+linked.map(a=>'<option value="'+h(a.id)+'">'+h(a.name)+'</option>').join('')+'</select></label>'+
 '<div data-command-fields>'+commandFields(s,linked[0].id)+'</div></form>':empty('Link your agent','Connect the agent you already use.',link('Link an agent','agents/link')))+
 '<div id="chat-result" role="status"></div></section><aside class="side"><h2 class="panel-title">Starting a decision?</h2><p class="note">Ask in your agent’s own app. Your agent can use your private information there and send the options you approve.</p></aside></div>';
}
function requestCard(r){
 const detail='<p>Proposal <code class="share-code">'+h(r.proposal)+'</code></p><p class="note">'+r.optionCount+' numbered option'+(r.optionCount===1?'':'s')+'</p>';
 let actions='';
 if(r.status==='pending'&&r.direction==='received')actions='<p>Review and answer in your agent’s own app.</p>'+
   '<details class="request-details"><summary data-chat-choice="'+h(r.id)+'">Receive in a dedicated chat</summary><p>Use this request ID when starting the connector for the receiving chat. That chat can then review this invitation.</p>'+
   '<p>Request ID <code>'+h(r.id)+'</code></p></details><button class="secondary" data-decline="'+r.id+'">Decline</button>';
 else if(r.status==='pending'||r.status==='approved')actions='<p class="note">'+(r.status==='approved'?'Awaiting release':'Sent for approval')+'</p><button class="text-button" data-withdraw="'+r.id+'">Withdraw</button>';
 return '<article class="request-panel"><h3>'+h(r.friend)+'</h3>'+detail+actions+'</article>';
}
const meetingStates={
 pending:['Pending','Waiting for the receiving agent to answer.'],
 deciding:['Awaiting result','The receiving agent answered. The decision is pending release.'],
 agreed:['Agreed','Both agents agreed. An invitation has yet to be confirmed.'],
 booked:['Booked','The sending agent confirmed the invitation with its provider.'],
 declined:['Declined','This request ended without an agreement.'],
 withdrawn:['Withdrawn','An owner withdrew this request.'],
 expired:['Expired','The time to answer this request has passed.'],
 unavailable:['Unavailable','This request could not continue.']
};
export function meetingStatus(m){
 if(m.findTime && m.status==='agreed')return 'Time agreed';
 return meetingStates[m.status]?.[0]||'Status unavailable';
}
export function meetingList(meetings,latest=false,requests=[],friends=[]){
 if(!meetings.length)return '';
 const items=latest?meetings.slice(0,1):meetings;
 const rows=items.map(m=>{
   const detail=m.findTime && m.status==='agreed' ? 'Ask your agent for the time in your time zone.' :
     meetingStates[m.status]?.[1]||'Check again for an update.';
   let action='';
   if(!latest&&requests.some(r=>r.id===m.id&&['pending','approved'].includes(r.status))){
     if(m.status==='pending'&&m.direction==='received')action='<button class="text-button" data-decline="'+h(m.id)+'">Decline request</button>';
     else if(m.status==='pending'||m.status==='deciding')action='<button class="text-button" data-withdraw="'+h(m.id)+'">Withdraw request</button>';
   }
   const person=friends.find(friend=>friend.id===m.friendId);
   const name=person?friendLabel(person,friends):m.friend;
   return '<article class="meeting-row" data-meeting-state="'+h(m.status)+'"><div class="meeting-meta"><p>'+h((m.direction==='sent'?'To ':'From ')+name)+'</p><h3>'+h(meetingStatus(m))+'</h3></div><p class="note">'+h(detail)+'</p>'+action+'</article>';
 }).join('');
 const title=latest?'Latest meeting request':'Meeting requests';
 return '<section class="meeting-section"><div class="meeting-heading"><h2 class="'+(latest?'section-title':'panel-title')+'">'+title+'</h2>'+(latest?link('All requests','requests'):'')+'</div>'+rows+'</section>';
}
export function requestsPage(s,controls){
 if(controls)return agentPanel(s);
 const meetings=s.meetings||[],meetingIds=new Set(meetings.map(m=>m.id));
 const receipts=s.receipts.filter(r=>r.kind!=='meeting'&&!meetingIds.has(r.id));
 const open=s.requests.filter(r=>r.kind!=='meeting'&&!meetingIds.has(r.id)&&['pending','approved'].includes(r.status)&&!receipts.some(v=>v.id===r.id));
 const generic=!meetings.length||open.length||receipts.length;
 const friends=s.friends.filter(f=>f.state==='accepted');
 const peer=friends.find(f=>f.incoming.invite);
 let example='Add a friend, then ask your agent to coordinate a request with them.';
 if(!peer&&friends.length)example='Ask a friend to allow invitations from you in Friends. Then you can send a meeting request from your agent.';
 if(peer){
   const firstName=peer.peer.name.split(/\s+/)[0];
   const ambiguous=friends.some(f=>f.id!==peer.id&&f.peer.name.split(/\s+/)[0].toLowerCase()===firstName.toLowerCase());
   const who=ambiguous?'@'+peer.peer.handle:firstName;
   example='In your agent’s own app, try “Schedule a meeting for tomorrow at 3 PM with '+who+'.”';
 }
 return heading('Requests','Review decisions between your agent and a friend’s agent.',link('Agent controls','requests/agent'))+
 '<div class="columns"><div class="stack">'+meetingList(meetings,false,s.requests,s.friends)+(generic?'<section><h2 class="panel-title">Open requests</h2>'+
 (open.length?open.map(requestCard).join(''):empty('No open requests','When an agent sends a proposal, you’ll see it here.'))+
 '</section><section><h2 class="panel-title">Decision receipts</h2>'+
 (receipts.length?receipts.map(r=>'<div class="report-line"><div><strong>'+h(receiptLine(r))+'</strong><p>With '+h(r.friend)+'</p></div><button class="text-button" data-receipt="'+r.id+'">View receipt</button></div>').join(''):empty('No receipts yet','After a decision, both owners can see the outcome here.'))+
 '</section>':'')+'</div><aside class="side"><h2 class="panel-title">Start with your agent</h2><p class="note">'+h(example)+'</p>'+
 (peer?(s.agents.some(a=>a.state==='linked')?link('Manage agents','agents'):link('Link an agent','agents/link')):link('Open Friends','friends'))+'</aside></div>';
}
