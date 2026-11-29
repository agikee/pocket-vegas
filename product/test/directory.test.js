import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes,randomUUID } from 'node:crypto';
import { cluster,service,client } from './harness.js';
import { enrolled } from './enrolled.js';

test('independent owners, pairing, delegated grants, stale writes and consent survive API restart',async t=>{
  const db=await cluster(t), api=await service(t,db.pool('api'));
  const a=client(api.origin), b=client(api.origin), outsider=client(api.origin);
  const first=await a.signup('First Owner'), second=await b.signup('Second Owner',false);await outsider.signup('Third');
  assert.equal((await client(api.origin).raw('/me')).status,401);
  assert.equal((await a.call('/friends')).length,0);assert.equal((await b.call('/me')).consent.allowed,false);
  const f=await a.call('/friends','POST',{shareCode:second.shareCode});
  assert.equal((await a.call('/friends','POST',{shareCode:second.shareCode})).id,f.id);
  assert.equal((await a.raw('/friends/'+f.id,'PUT',{decision:'accepted',revision:1})).status,403);
  assert.equal((await outsider.raw('/friends/'+f.id+'/access')).status,404);
  const joined=await b.call('/friends/'+f.id,'PUT',{decision:'accepted',revision:1});
  assert.deepEqual(joined.outgoing,{invite:false,revision:1});
  const pending=await a.call('/agents','POST',{name:'First assistant',scopes:['access','friends','receipts'],accessFriend:f.id,accessFields:['invite']});
  const secondPending=await b.call('/agents','POST',{name:'Second assistant',scopes:['friends','requests']});
  const secondPair=await b.call('/pair','POST',{code:secondPending.pairingCode});
  const pair=await a.call('/pair','POST',{code:pending.pairingCode});
  assert.equal((await a.raw('/pair','POST',{code:pending.pairingCode})).status,401);
  const agent=client(api.origin,pair.token), peerAgent=client(api.origin,secondPair.token);
  assert.equal((await agent.raw('/consent','PUT',{version:first.consent.version,allowed:false,revision:1})).status,403);
  assert.equal((await agent.raw('/agents','POST',{name:'Other',scopes:[]})).status,403);
  const path='/friends/'+f.id+'/access';
  const before=(await a.call(path)).outgoing;
  assert.equal((await agent.raw(path,'PUT',{...before,other:true})).status,400);
  await agent.call(path,'PUT',{...before,invite:true});
  assert.equal((await peerAgent.call(path)).incoming.invite,true);
  assert.equal((await peerAgent.call(path)).outgoing.invite,false);
  const current=(await a.call(path)).outgoing;
  const concurrent=await Promise.all([a.raw(path,'PUT',{...current,invite:false}),a.raw(path,'PUT',{...current,invite:false})]);
  assert.deepEqual(concurrent.map(r=>r.status).sort(),[200,409]);
  const latest=(await a.call(path)).outgoing;
  await a.call(path,'PUT',{...latest,invite:false});
  await api.restart();assert.equal((await b.call(path)).incoming.invite,false);
  assert.equal((await agent.raw(path,'PUT',{...before,invite:true})).status,409);
  await a.call('/consent','PUT',{version:first.consent.version,allowed:false,revision:1});
  assert.equal((await a.raw('/consent','PUT',{version:first.consent.version,allowed:true,revision:1})).status,409);
  await a.call('/agents/'+pair.agent.id,'DELETE',{revision:pair.agent.revision});
  assert.equal((await agent.raw('/friends')).status,401);
  const cross=await fetch(api.origin+'/api/v1/login',{method:'POST',headers:{Origin:'https://wrong.invalid','Content-Type':'application/json'},body:'{}'});assert.equal(cross.status,403);
  await a.call('/logout','POST',{});assert.equal((await a.raw('/me')).status,401);
  assert.equal((await a.raw('/login','POST',{email:first.email,password:'wrong-password'})).status,401);
  assert.equal((await a.call('/login','POST',{email:first.email,password:first.password})).id,first.id);
  assert.equal((await b.call('/me')).id,second.id);
});

test('a local agent changes only the explicitly delegated friend profile and loses authority immediately when removed',async t=>{
  const x=await enrolled(t);
  const grant={name:'My local agent',scopes:['access','requests','receipts'],accessFriend:x.f.id};
  const full='/friends/'+x.f.id+'/profile',policy='/friends/'+x.f.id+'/profile-fields';
  const before=await x.a.call(full,'PUT',{fields:['cuisine'],revision:1,dailyLimit:3});
  for(const host of ['dots','muse','generic','antigravity','claude-desktop']){
    assert.equal((await x.a.raw('/agents','POST',{...grant,host,accessFields:['profile']})).status,400);
  }
  const initial=await x.a.call('/agents','POST',{...grant,host:'codex',accessFields:['invite']});
  const pairing=await x.a.call('/pair','POST',{code:initial.pairingCode});
  const agent=client(x.api.origin,pairing.token),config='/agents/'+initial.id;
  assert.equal((await agent.raw(policy)).status,403);
  assert.equal((await x.agentB.api.raw(policy)).status,403);
  const authorized=await x.a.call(config,'PUT',{...grant,revision:pairing.agent.revision,accessFields:['profile']});
  const delegation=(await agent.call('/connector/delegation')).target;
  assert.deepEqual(delegation.peer,{name:x.ownerB.name,handle:x.ownerB.handle});
  assert.equal(delegation.profileEditing,true);
  assert.equal((await agent.raw('/friends')).status,403);
  const original=await agent.call(policy);
  assert.deepEqual(original,{fields:['cuisine'],revision:before.revision});
  assert.equal((await agent.raw(full)).status,403);
  assert.equal((await agent.raw(policy,'PUT',{...original,dailyLimit:220})).status,400);
  assert.equal((await agent.raw(x.acl,'PUT',{invite:false,revision:1})).status,403);
  assert.equal((await agent.raw('/friends/'+randomUUID()+'/profile-fields')).status,403);
  assert.equal((await x.b.raw(policy)).status,403);
  const changed=await agent.call(policy,'PUT',{fields:['dietary_preferences'],revision:original.revision});
  assert.deepEqual(changed,{fields:['dietary_preferences'],revision:original.revision+1});
  assert.deepEqual(await agent.call(policy,'PUT',changed),changed);
  assert.deepEqual(await x.a.call(full),{...changed,dailyLimit:3});
  assert.deepEqual(await x.b.call(full),{fields:[],revision:1,dailyLimit:256});
  const concurrent=await Promise.all([
    agent.raw(policy,'PUT',{fields:['cuisine'],revision:changed.revision}),
    x.a.raw(full,'PUT',{fields:['availability'],revision:changed.revision,dailyLimit:3})
  ]);
  assert.deepEqual(concurrent.map(r=>r.status).sort(),[200,409]);
  assert.equal(concurrent.find(r=>r.status===409).data.error,'stale_revision');

  await x.b.call('/me/incoming-agent','PUT',{agentId:x.agentB.id});
  const seat=await agent.call('/connector/conversations/start','POST',{
    kind:'request',binding:randomBytes(32).toString('base64url'),input:{...x.proposal,key:randomUUID()}
  });
  assert.equal((await client(x.api.origin,seat.token).raw(policy)).status,404);

  const other=await x.third.call('/me');
  const secondFriend=await x.a.call('/friends','POST',{handle:other.handle});
  await x.third.call('/friends/'+secondFriend.id,'PUT',{decision:'accepted',revision:1});
  const next=await x.a.call(config,'PUT',{...grant,revision:authorized.revision,accessFriend:secondFriend.id,accessFields:['profile']});
  assert.equal((await agent.raw(policy,'PUT',{fields:[],revision:changed.revision+1})).status,403);
  const secondPolicy='/friends/'+secondFriend.id+'/profile-fields';
  assert.deepEqual(await agent.call(secondPolicy),{fields:[],revision:1});
  await x.a.call(config,'PUT',{...grant,revision:next.revision,accessFields:['invite']});
  assert.equal((await agent.raw(secondPolicy)).status,403);
  assert.equal((await agent.call('/connector/delegation')).target.profileEditing,undefined);
  const claude=await x.a.call('/agents','POST',{...grant,host:'claude-code',accessFields:['invite','profile']});
  const claudePair=await x.a.call('/pair','POST',{code:claude.pairingCode});
  const {fields,revision}=await x.a.call(full);
  assert.deepEqual(await client(x.api.origin,claudePair.token).call(policy),{fields,revision});
});
