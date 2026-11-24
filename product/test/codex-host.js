// Qualify the external host over its own app-server protocol, with two private
// profiles and ephemeral threads. No LLM inference or personal account is used.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { enrolled } from './enrolled.js';
import { agentApi,linkDevice } from '../connector/client.js';
import { chatIdentity } from '../connector/chat-identity.js';
import { createChatBinding } from '../connector/conversation.js';
import { decide } from '../src/worker.js';
import { runNextRoom } from '../src/room/supervisor.js';
import { startHost } from './codex-app-server.js';

const hooks=[],t={after(fn){hooks.push(fn);}};
try{
 const x=await enrolled(t,{intakeSeconds:300,decisionSeconds:5,releaseSeconds:5.3});
 const hosts=[],connections=[];
 for(const [i,c] of [x.a,x.b].entries()){
   const pending=await c.call('/agents','POST',{name:'Codex '+i,host:'codex',scopes:['friends','requests','receipts']});
   const file=join(x.db.dir,'host-'+i+'.json');await linkDevice(x.api.origin,pending.pairingCode,file);
   await c.call('/me/incoming-agent','PUT',{agentId:pending.id});
   connections.push(file);
   const h=await startHost(join(x.db.dir,'codex-'+i),file);hooks.push(h.close);hosts.push(h);
   assert.equal((await h.invoke('delegation')).id,pending.id);
 }
 const {id}=await hosts[0].invoke('create_request',{key:randomUUID(),...x.proposal});
 const b=hosts[1],paired=await agentApi(connections[1]);
 assert.deepEqual(await b.invoke('list_requests'),[]);
 // The trusted test launcher knows the native thread created by app-server.
 // Model tool arguments cannot enroll a recipient or select a thread.
 const nativeIdentity=await chatIdentity(paired,connections[1]);
 const namespace=await nativeIdentity('list_requests',{mcpReq:{_meta:{threadId:b.id}}});
 const receiver=createChatBinding(paired,connections[1],namespace);
 await receiver.bindIncoming(id,'request');
 const sibling=await b.newChat();
 assert.deepEqual(await sibling.invoke('list_requests'),[]);
 await sibling.invoke('answer_request',{id,revision:1,decision:'approve',accepted:[1]},'not_found');
 const incoming=await b.invoke('list_requests');
 assert.equal(incoming.find(r=>r.id===id).direction,'received');
 await hosts[1].invoke('answer_request',{id,revision:1,decision:'approve',accepted:[1,2]});
 await runNextRoom(x.pools.room,{provider:()=>({completion:Promise.resolve('Reviewed')})});
 const {rows:[when]}=await x.pools.admin.query('SELECT release_at FROM pv.requests WHERE id=$1',[id]);
 await delay(Math.max(0,+when.release_at-Date.now()+25));await decide(x.pools.decision);
 for(const h of hosts){const [r]=await h.invoke('receipts');assert.equal(r.id,id);assert.equal(r.option,2);}
 await sibling.invoke('receipt',{id},'not_found');
 console.log('Two native Codex participants retrieved the same scoped receipt. A sibling thread on the receiver pairing could neither discover nor answer the request.');
}finally{for(const f of hooks.reverse())await f();}
