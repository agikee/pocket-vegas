import {receiptLine,h,link,heading,empty,submit} from './ui.js';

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
 form.elements.friend.replaceChildren(...choices.map(f=>new Option(f.peer.name,f.id)));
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
 if(r.status==='pending'&&r.direction==='received')actions='<p>Review and answer in your agent’s own app.</p><button class="secondary" data-decline="'+r.id+'">Decline</button>';
 else if(r.status==='pending'||r.status==='approved')actions='<p class="note">'+(r.status==='approved'?'Awaiting release':'Sent for approval')+'</p><button class="text-button" data-withdraw="'+r.id+'">Withdraw</button>';
 return '<article class="request-panel"><h3>'+h(r.friend)+'</h3>'+detail+actions+'</article>';
}
export function requestsPage(s,controls){
 if(controls)return agentPanel(s);
 const open=s.requests.filter(r=>['pending','approved'].includes(r.status)&&!s.receipts.some(v=>v.id===r.id));
 return heading('Requests','Review decisions between your agent and a friend’s agent.',link('Agent controls','requests/agent','primary'))+
 '<div class="columns"><div class="stack"><section><h2 class="panel-title">Open requests</h2>'+
 (open.length?open.map(requestCard).join(''):empty('No open requests','When an agent sends a proposal, you’ll see it here.'))+
 '</section><section><h2 class="panel-title">Decision receipts</h2>'+
 (s.receipts.length?s.receipts.map(r=>'<div class="report-line"><div><strong>'+h(r.friend)+'</strong><p>'+h(receiptLine(r))+'</p></div><button class="text-button" data-receipt="'+r.id+'">View receipt</button></div>').join(''):empty('No receipts yet','After a decision, both owners can see the outcome here.'))+
 '</section></div><aside class="side"><h2 class="panel-title">Start with your agent</h2><p class="note">Ask your agent to open a request with a friend. It keeps the proposal details and works out which options you accept.</p>'+
 (s.agents.some(a=>a.state==='linked')?link('Manage agents','agents'):link('Link an agent','agents/link'))+'</aside></div>';
}
