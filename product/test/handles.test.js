import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cluster,service,client } from './harness.js';

test('owners claim unique handles, accept and grant once, and choose just one private receiving connection',async t=>{
  const db=await cluster(t),api=await service(t,db.pool('api'));
  const a=client(api.origin),b=client(api.origin),c=client(api.origin);
  const aster=await a.signup('Aster'),robin=await b.signup('Robin'),other=await c.signup('Robin Park');
  assert.notEqual(aster.handle,robin.handle);
  assert.equal(aster.handleClaimed,true);
  const claim=(who,previousHandle,handle)=>who.call('/me/handle','PUT',{handle,previousHandle});
  assert.equal((await claim(a,aster.handle,'@AsterFinch')).handle,'asterfinch');
  const simultaneous=await Promise.all([[b,robin],[c,other]].map(([w,o])=>w.raw('/me/handle','PUT',{handle:'RobinReed',previousHandle:o.handle})));
  assert.deepEqual(simultaneous.map(r=>r.status).sort(),[200,409]);
  const winner=simultaneous[0].status===200?b:c,otherAccount=winner===b?c:b;
  await claim(otherAccount,winner===b?other.handle:robin.handle,'other_robin');
  assert.equal((await a.raw('/me/handle','PUT',{handle:'new-id',previousHandle:'asterfinch'})).status,400);
  assert.equal((await a.raw('/me/handle','PUT',{handle:'also_valid',previousHandle:aster.handle})).data.error,'stale_handle');
  assert.equal((await a.raw('/people/lookup','POST',{handle:'robin'})).status,404);
  assert.deepEqual(await a.call('/people/lookup','POST',{handle:'@ROBINREED'}),{name:winner===b?'Robin':'Robin Park',handle:'robinreed'});
  assert.deepEqual((await a.call('/friends/resolve','POST',{query:'Robin'})).matches,[]);
  for(const [person,handle] of [[winner,'robinreed'],[otherAccount,'other_robin']]){
    const f=await a.call('/friends','POST',{handle});
    assert.equal(f.peer.handle,handle);
    assert.equal((await a.raw('/friends/'+f.id,'PUT',{decision:'accepted',invite:true,revision:1})).status,403);
    const accepted=await person.call('/friends/'+f.id,'PUT',{decision:'accepted',invite:true,revision:1});
    assert.equal(accepted.outgoing.invite,true);
    assert.equal(accepted.incoming.invite,false);
  }
  const matches=(await a.call('/friends/resolve','POST',{query:'rOBin'})).matches;
  assert.deepEqual(matches.map(m=>m.handle),['other_robin','robinreed']);
  assert.deepEqual((await a.call('/friends/resolve','POST',{query:'@RobinReed'})).matches,[matches[1]]);
  const item=await b.call('/agents','POST',{name:'Receiver',scopes:['requests','receipts']});
  const pick=(who,id)=>who.raw('/me/incoming-agent','PUT',{agentId:id});
  assert.equal((await pick(b,item.id)).status,409);
  const paired=await b.call('/pair','POST',{code:item.pairingCode});
  assert.equal((await pick(a,item.id)).status,409);
  assert.equal((await pick(b,item.id)).data.incomingAgentId,item.id);
  assert.equal((await client(api.origin,paired.token).raw('/people/lookup','POST',{handle:'asterfinch'})).status,403);
  await b.call('/agents/'+item.id,'PUT',{revision:paired.agent.revision,name:'Receiver',scopes:['requests']});
  assert.equal((await b.call('/me')).incomingAgentId,null);
  assert.equal((await pick(b,item.id)).status,409);
  const hosted=await b.call('/agents','POST',{name:'Hosted',host:'muse',scopes:['requests','receipts']});
  await b.call('/agents/'+hosted.id+'/hosted','POST',{revision:hosted.revision});
  assert.equal((await pick(b,hosted.id)).data.error,'incoming_agent_unavailable');
  const notice=await a.call('/notice');
  const signup=async handle=>client(api.origin).raw('/signup','POST',{name:'New owner',handle,email:randomUUID()+'@example.invalid',password:randomUUID(),
    consentVersion:notice.version,consentAllowed:true,termsVersion:notice.termsVersion,privacyVersion:notice.privacyVersion,agreementAccepted:true});
  assert.equal((await signup('NewOwner')).data.handle,'newowner');
  assert.equal((await signup('@newOWNER')).data.error,'handle_taken');
  assert.equal((await signup(aster.handle)).data.error,'handle_taken');
  const before=await b.call('/friends');
  await claim(a,'asterfinch','updated_aster');
  const after=await b.call('/friends');
  assert.equal(after[0].peer.handle,'updated_aster');
  assert.deepEqual({...after[0],peer:before[0].peer},before[0]);
  assert.equal((await b.raw('/people/lookup','POST',{handle:'asterfinch'})).status,404);
  assert.equal((await b.raw('/friends','POST',{handle:'asterfinch'})).status,404);
  assert.equal((await signup('AsterFinch')).data.error,'handle_taken');
  const current=(await b.call('/me')).handle;
  await claim(b,current,'robin_updated');
  assert.equal((await client(api.origin,paired.token).call('/connector/status')).id,item.id);
  assert.equal((await client(api.origin,paired.token).call('/connector/status')).handle,'robin_updated');
  assert.notEqual(other.id,robin.id);
});

test('signup records the reviewed documents once and withdrawal preserves that agreement',async t=>{
  const db=await cluster(t),api=await service(t,db.pool('api'));
  const anon=client(api.origin),notice=await anon.call('/notice');
  const body={name:'Agreement check',email:randomUUID()+'@example.invalid',password:randomUUID(),handle:'chosen_name',
    consentVersion:notice.version,consentAllowed:true,termsVersion:notice.termsVersion,privacyVersion:notice.privacyVersion,agreementAccepted:true};
  for(const changes of [{handle:undefined},{handle:''},{handle:'@pv_assigned'},{agreementAccepted:undefined},
    {agreementAccepted:false},{agreementAccepted:'true'},{consentAllowed:false},{privacyVersion:'old'},{termsVersion:'old'},{consentVersion:'old'}]){
    const res=await anon.raw('/signup','POST',{...body,...changes});
    assert.ok([400,409].includes(res.status));assert.equal((await anon.raw('/me')).status,401);
  }
  const owner=await anon.call('/signup','POST',body);
  assert.equal(owner.agreement.termsVersion,notice.termsVersion);
  assert.equal(owner.agreement.privacyVersion,notice.privacyVersion);
  assert.ok(Date.parse(owner.agreement.acceptedAt));
  assert.equal(owner.consent.allowed,true);
  await anon.call('/consent','PUT',{revision:owner.consent.revision,version:notice.version,allowed:false});
  const fresh=client(api.origin);
  const signedIn=await fresh.call('/login','POST',{email:body.email,password:body.password});
  assert.deepEqual(signedIn.agreement,owner.agreement);assert.equal(signedIn.consent.allowed,false);
  // Reproduce a pre-agreement owner with an assigned ID and an existing withdrawal.
  const admin=db.pool('admin'),legacyHandle='pv_'+randomUUID().replaceAll('-','');
  const legacy=await admin.query(`INSERT INTO pv.owners(display_name,email,password_hash,consent_version,consent_allowed,handle)
    SELECT 'Earlier account',$2,password_hash,consent_version,false,$3 FROM pv.owners WHERE id=$1 RETURNING id,email`,
    [owner.id,randomUUID()+'@example.invalid',legacyHandle]);
  const earlier=await fresh.call('/login','POST',{email:legacy.rows[0].email,password:body.password});
  assert.equal(earlier.agreement,null);assert.equal(earlier.consent.allowed,false);
  const renamed=await fresh.call('/me/handle','PUT',{previousHandle:legacyHandle,handle:'chosen_later'});
  assert.equal(renamed.id,earlier.id);assert.equal(renamed.agreement,null);assert.equal(renamed.consent.allowed,false);
});
