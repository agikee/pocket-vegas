import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {join} from 'node:path';
import pg from 'pg';
import {cleanup,cluster,service,client} from './harness.js';
import {issueInvitation} from '../src/admission.js';
import {runNextRoom} from '../src/room/supervisor.js';
import {enrolled} from './enrolled.js';

const binding=()=>randomBytes(32).toString('base64url');
const signup=(n,email,inviteCode)=>({name:'Owner',handle:'member_'+randomUUID().slice(0,8),password:randomUUID(),email,inviteCode,
  consentVersion:n.version,privacyVersion:n.privacyVersion,termsVersion:n.termsVersion,consentAllowed:true,agreementAccepted:true});

test('one invitation admits one owner, including concurrent redemption, revocation and expiry',async t=>{
  const db=await cluster(t),admin=db.pool('admin'),api=await service(t,db.pool('api'),null,{requireInvite:true});
  const a=client(api.origin),n=await a.call('/notice'),issue=()=>issueInvitation(admin);
  const invite=await issue();
  const responses=await Promise.all(['a','b'].map(w=>client(api.origin).raw('/signup','POST',signup(n,w+'@example.invalid',invite.code))));
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,403]);
  for(const change of ['revoked_at=now()',"expires_at=now()-interval '1 second'"]){
    const gone=await issue();
    await admin.query('UPDATE pv.signup_invitations SET '+change+' WHERE id=$1',[gone.id]);
    assert.equal((await a.raw('/signup','POST',signup(n,'b@example.invalid',gone.code))).status,403);
  }
  assert.equal((await admin.query('SELECT count(*)::int n FROM pv.owners')).rows[0].n,1);
  await assert.rejects(issueInvitation(db.pool('api')),{code:'42501'});
});

test('send retries survive a lost acknowledgement and process restart and honor invite revocation',async t=>{
  const db=await cluster(t),admin=db.pool('admin');
  const messages=new Map(),deliveries=[];let lost=true;
  const email={apiKey:'private-fixture-key',from:'signup@example.invalid',transport:async(url,{headers,body})=>{
    const key=headers['Idempotency-Key'];
    if(messages.has(key))assert.equal(messages.get(key),body);
    else{messages.set(key,body);deliveries.push(JSON.parse(body).text.match(/#signup\/verify\/([\w-]+)/)[1]);}
    if(lost)throw new Error('Synthetic lost acknowledgement');
    return Response.json({id:'accepted'});
  }};
  const api=await service(t,db.pool('api'),null,{email,requireInvite:true});
  const user=client(api.origin),notice=await user.call('/notice'),invite=await issueInvitation(admin);
  const body={email:'one@example.invalid',destination:'desk',inviteCode:invite.code};
  assert.equal((await user.raw('/auth/email/start','POST',body)).status,202);
  assert.equal((await user.raw('/auth/email/start','POST',{...body,email:'two@example.invalid'})).status,403);
  const check=await user.call('/auth/email/open','POST',{token:deliveries[0]});
  assert.ok(check.opened);
  await api.restart();lost=false;
  await admin.query("UPDATE pv.auth_limits SET resets_at=now()-interval '1 second'");
  assert.equal((await user.raw('/auth/email/start','POST',body)).status,202);
  assert.equal(messages.size,1);
  const {draftId}=await user.call('/auth/email/pending');
  const {email:address,inviteCode,...details}=signup(notice,body.email,body.inviteCode);
  const finish={...details,draftId};
  assert.equal((await user.raw('/signup','POST',finish)).status,200);
  assert.equal((await user.raw('/signup','POST',finish)).status,410);
  const second=await issueInvitation(admin);
  assert.equal((await user.raw('/auth/email/start','POST',{...body,email:'two@example.invalid',inviteCode:second.code})).status,202);
  await user.call('/auth/email/open','POST',{token:deliveries[1]});
  const draft=await user.call('/auth/email/pending');
  await admin.query('UPDATE pv.signup_invitations SET revoked_at=now() WHERE id=$1',[second.id]);
  assert.equal((await user.raw('/signup','POST',{...finish,handle:'othertest',draftId:draft.draftId})).status,403);
});

test('two agents share the same owner limits while another owner can start a room',async t=>{
  const x=await enrolled(t),{admin}=x.pools;
  const other=await x.a.call('/agents','POST',{name:'Second agent',scopes:['friends','requests','receipts']});
  const second=client(x.api.origin,(await x.a.call('/pair','POST',{code:other.pairingCode})).token);
  const target=await x.third.call('/me');
  await admin.query("UPDATE pv.owner_daily_usage SET hits=20 WHERE owner_id=$1 AND operation='friend'",[x.ownerA.id]);
  for(const agent of [x.agentA.api,second]){
    assert.equal((await agent.raw('/friends','POST',{handle:target.handle})).data.error,'friend_daily_limit');
    assert.equal((await agent.call('/friends','POST',{handle:x.ownerB.handle})).id,x.f.id);
  }
  await x.a.call(x.acl,'PUT',{...(await x.a.call(x.acl)).outgoing,invite:true});
  await x.a.call('/me/incoming-agent','PUT',{agentId:x.agentA.id});
  await x.b.call('/me/incoming-agent','PUT',{agentId:x.agentB.id});
  const start=(agent)=>agent.raw('/connector/conversations/start','POST',{binding:binding(),kind:'request',input:{...x.proposal,key:randomUUID()}});
  await admin.query("INSERT INTO pv.owner_daily_usage VALUES($1,'conversation',(now() AT TIME ZONE 'UTC')::date,255)",[x.ownerA.id]);
  const arrivals=await Promise.all([start(x.agentA.api),start(second)]);
  assert.deepEqual(arrivals.map(r=>r.status).sort(),[200,429]);
  for(const a of [x.agentA.api,second])assert.equal((await start(a)).data.error,'conversation_daily_limit');
  assert.equal((await start(x.agentB.api)).status,200);
});

test('operator signup readiness diagnoses dependencies and preserves the public liveness check',async t=>{
  const db=await cluster(t),pool=db.pool('api');let broken=false;
  const {createApp}=await import('../src/server.js');
  const {listenPort}=await import('./harness.js');
  const {once}=await import('node:events');
  const port=await listenPort(),origin='http://127.0.0.1:'+port,operatorToken=binding();
  const guarded={query(...args){if(broken===true)throw Error('offline');if(broken==='schema'&&args[0].includes('signup_operator_health'))throw Error('missing');return pool.query(...args);}};
  const app=createApp({pool:guarded,origin,mode:'onboarding',email:{apiKey:'test',from:'test@example.invalid'},operatorToken});
  app.listen(port,'127.0.0.1');await once(app,'listening');cleanup(t,()=>new Promise(r=>app.close(r)));
  const operator=client(origin,operatorToken),check='/ops/signup-health';
  assert.equal((await client(origin).raw(check)).status,404);
  assert.deepEqual((await operator.call(check)).checks,{database:true,schema:true,sender:'configured'});
  broken='schema';assert.equal((await operator.raw(check)).data.checks.schema,false);
  broken=true;assert.equal((await operator.raw(check)).status,503);
  assert.equal((await client(origin).call('/health')).ready,true);
  assert.equal((await fetch(origin+'/')).status,200);
  const missing=await service(t,pool,null,{operatorToken,email:{required:true}});
  assert.equal((await client(missing.origin,operatorToken).raw(check)).data.checks.sender,'missing');
});

test('restore after disconnect and withdrawal invalidates old authority and retains owner receipts',async t=>{
  const x=await enrolled(t,{intakeSeconds:90,decisionSeconds:25,releaseSeconds:26});
  const past=await x.propose();await x.approve(past.id);
  await x.pools.admin.query("UPDATE pv.requests SET cutoff=now()-interval '2 seconds',release_at=now()-interval '1 second' WHERE id=$1",[past.id]);
  await x.pools.decision.query('SELECT pv.decide()');
  assert.equal((await x.a.call('/receipts/'+past.id)).option,2);
  const extra=await x.a.call('/agents','POST',{name:'Restore probe',scopes:['friends','requests','receipts']});
  const {token}=await x.a.call('/pair','POST',{code:extra.pairingCode});
  await x.b.call('/me/incoming-agent','PUT',{agentId:x.agentB.id});
  const pending=await client(x.api.origin,token).call('/connector/conversations/start','POST',{
    kind:'request',binding:binding(),input:{...x.proposal,key:randomUUID()}
  });
  const peer=await x.agentB.api.call('/connector/conversations/receive','POST',{kind:'request',id:pending.id,binding:binding()});
  await client(x.api.origin,peer.token).call('/requests/'+pending.id+'/approval','PUT',{decision:'approve',revision:1,accepted:[2]});
  const run=(tool,args)=>x.db.run(tool,['-h',join(x.db.dir,'socket'),'-p',x.db.env.PV_DB_PORT,'-U','pv_admin',...args]);
  const dump=join(x.db.dir,'backup.dump'),clone='pv_restore_'+randomUUID().replaceAll('-','');
  await x.pools.admin.query("INSERT INTO pv.account_action_links(owner_id,purpose,digest,audience) VALUES($1,'password',$2,'restore-test'),($1,'deletion',$3,'restore-test')",[x.ownerA.id,randomUUID(),randomUUID()]);
  run('pg_dump',['-Fc','--schema=pv','-f',dump,'pocketvegas']);
  const current=(await x.a.call('/agents')).find(agent=>agent.id===extra.id);
  await x.a.call('/agents/'+extra.id,'DELETE',{revision:current.revision});
  await x.a.call('/consent','PUT',{version:x.ownerA.consent.version,allowed:false,revision:x.ownerA.consent.revision});
  run('createdb',[clone]);
  run('psql',['-v','ON_ERROR_STOP=1','-d','postgres','-c','REVOKE CONNECT ON DATABASE '+clone+' FROM PUBLIC,pv_api,pv_room,pv_decision']);
  run('pg_restore',['--exit-on-error','-d',clone,dump]);
  const restored=role=>{const pool=new pg.Pool({host:join(x.db.dir,'socket'),port:x.db.env.PV_DB_PORT,user:'pv_'+role+'_local',database:clone});cleanup(t,()=>pool.end());return pool;};
  const room=restored('room');
  await assert.rejects(room.query('SELECT 1'),{code:'42501'});
  const clonePsql=(...args)=>run('psql',['-X','-v','ON_ERROR_STOP=1','-d',clone,...args]);
  const quarantine=()=>clonePsql('-f','db/restore-quarantine.sql');
  // Simulate one cleanup statement leaving a restored login session behind.
  clonePsql('-c','CREATE RULE keep_test_session AS ON DELETE TO pv.sessions DO INSTEAD NOTHING');
  assert.throws(quarantine,error=>error.stderr.toString().includes('Restored authority or queued work remains'));
  await assert.rejects(room.query('SELECT 1'),{code:'42501'});
  clonePsql('-c','DROP RULE keep_test_session ON pv.sessions');
  quarantine();
  assert.equal(clonePsql('-Atc','SELECT count(*) FROM pv.account_action_links').toString().trim(),'0');
  run('psql',['-d','postgres','-c','GRANT CONNECT ON DATABASE '+clone+' TO pv_api,pv_room,pv_decision']);
  const api=await service(t,restored('api'));
  assert.equal((await client(api.origin,token).raw('/connector/status')).status,401);
  assert.equal((await client(api.origin,pending.token).raw('/receipts')).status,401);
  const owner=client(api.origin);
  const me=await owner.call('/login','POST',{email:x.ownerA.email,password:x.ownerA.password});
  assert.equal(me.consent.allowed,false);
  assert.equal((await owner.call('/receipts/'+past.id)).option,2);
  assert.equal((await owner.call('/requests')).find(r=>r.id===pending.id).status,'withdrawn');
  let calls=0;
  assert.equal(await runNextRoom(room,{provider:()=>{calls++;throw Error('Unexpected dispatch');}}),false);
  assert.equal(calls,0);
});
