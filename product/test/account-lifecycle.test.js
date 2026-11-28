import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {enrolled} from './enrolled.js';
import {client,service} from './harness.js';
import {digest} from '../src/auth.js';
import {runNextRoom} from '../src/room/supervisor.js';
import {decideDue} from '../src/worker.js';

async function setup(t){
  const x=await enrolled(t,{intakeSeconds:120,decisionSeconds:30,releaseSeconds:33});
  const mail=[];let reject=false;
  const api=await service(t,x.pools.api,null,{email:{apiKey:'fixture',from:'owner@example.invalid',transport:async(_,request)=>{
    const body=JSON.parse(request.body);
    if(reject)return new Response('{}',{status:403});
    mail.push({to:body.to[0],token:body.text.match(/\/([\w-]{43})\n/)[1]});
    return Response.json({id:randomUUID()});
  }}});
  const a=client(api.origin),b=client(api.origin);
  async function login(c,owner){return c.call('/login','POST',{email:owner.email,password:owner.password});}
  await login(a,x.ownerA);await login(b,x.ownerB);
  await x.pools.admin.query('UPDATE pv.owners SET password_email_verified_at=now() WHERE id=$1',[x.ownerA.id]);
  return {...x,api,a,b,mail,login,reject(value){reject=value;}};
}

test('mailbox recovery expires, rejects cross-purpose links, invalidates all prior sessions and serializes two resets',async t=>{
  const x=await setup(t), {admin}=x.pools;
  const guest=client(x.api.origin),request= email=>guest.raw('/auth/password/start','POST',{email});
  assert.deepEqual(await request('missing@example.invalid'),{status:202,data:{requested:true}});
  assert.equal((await request(x.ownerB.email)).status,202);assert.equal(x.mail.length,0);
  await admin.query('UPDATE pv.owners SET password_hash=NULL,google_subject=$2 WHERE id=$1',[x.ownerB.id,randomUUID()]);
  assert.equal((await request(x.ownerB.email)).status,202);assert.equal(x.mail.length,0);
  assert.equal((await request(x.ownerA.email)).status,202);
  const old=x.mail[0].token;
  assert.equal((await request(x.ownerA.email)).status,202);assert.equal(x.mail.length,1);
  const reset=(token,password)=>guest.raw('/auth/password/reset','POST',{token,password});
  assert.equal((await reset(old,'short')).data.error,'password_too_short');
  await admin.query("UPDATE pv.account_action_links SET expires_at=now()-interval '1 minute',created_at=now()-interval '21 minutes'");
  assert.equal((await reset(old,randomUUID())).status,410);
  await request(x.ownerA.email);
  const current=x.mail.at(-1).token;
  assert.equal((await x.a.raw('/me/deletion/confirm','POST',{token:current})).status,410);
  assert.equal((await x.a.raw('/me/deletion/start','POST',{})).status,202);
  const deletion=x.mail.at(-1).token;
  assert.equal((await reset(deletion,randomUUID())).status,410);
  const fresh=randomUUID();
  assert.deepEqual((await Promise.all([reset(current,fresh),reset(current,fresh)])).map(r=>r.status).sort(),[200,410]);
  assert.equal((await x.a.raw('/me')).status,401);
  assert.equal((await guest.raw('/login','POST',{email:x.ownerA.email,password:x.ownerA.password})).status,401);
  await guest.call('/login','POST',{email:x.ownerA.email,password:fresh});
  assert.equal((await guest.raw('/me/deletion/confirm','POST',{token:deletion})).status,410);
  assert.equal((await x.b.call('/me')).id,x.ownerB.id);
});

test('confirmed deletion removes shared and in-flight work, revokes both kinds of tokens, and preserves the peer account',async t=>{
  const x=await setup(t), {admin}=x.pools;
  const completed=await x.propose();await x.approve(completed.id);
  await admin.query("UPDATE pv.requests SET cutoff=now()-interval '3 seconds',release_at=now()-interval '2 seconds' WHERE id=$1",[completed.id]);
  await decideDue(x.pools.decision);assert.equal((await x.b.call('/receipts')).length,1);
  const open=await x.propose();await x.approve(open.id);
  await x.a.call('/me/incoming-agent','PUT',{agentId:x.agentA.id});
  assert.equal((await x.agentA.api.raw('/me/deletion/start','POST',{})).status,403);
  assert.equal((await x.a.raw('/me/deletion/start','POST',{})).status,202);
  const {token}=x.mail.at(-1), confirm=c=>c.raw('/me/deletion/confirm','POST',{token});
  assert.equal((await confirm(client(x.api.origin))).status,401);
  assert.equal((await confirm(x.b)).data.error,'deletion_account_mismatch');
  assert.equal((await admin.query('SELECT digest FROM pv.account_action_links WHERE owner_id=$1',[x.ownerA.id])).rows[0].digest,digest(token));
  let calls=0;
  await runNextRoom(x.pools.room,{provider:()=>{
    calls++;return {completion:confirm(x.a).then(reply=>{assert.equal(reply.status,200);return 'Synthetic turn';})};
  }});
  assert.equal(calls,1);
  assert.equal((await x.a.raw('/me')).status,401);
  assert.equal((await x.agentA.api.raw('/connector/status')).status,401);
  assert.equal((await x.b.call('/me')).id,x.ownerB.id);
  assert.deepEqual(await x.b.call('/receipts'),[]);
  assert.deepEqual(await x.b.call('/friends'),[]);
  assert.equal((await x.agentB.api.call('/connector/status')).id,x.agentB.id);
  for(const [table,column] of [['owners','id'],['sessions','owner_id'],['agents','owner_id'],['account_action_links','owner_id'],['consent_events','owner_id'],['owner_daily_usage','owner_id']]){
    assert.equal((await admin.query('SELECT 1 FROM pv.'+table+' WHERE '+column+'=$1',[x.ownerA.id])).rowCount,0);
  }
  assert.equal((await admin.query('SELECT 1 FROM pv.requests WHERE friend=$1',[x.f.id])).rowCount,0);
  assert.equal((await admin.query('SELECT 1 FROM pv.reserved_handles WHERE handle=$1',[x.ownerA.handle])).rowCount,1);
  assert.equal((await admin.query('SELECT 1 FROM pv.room_slots WHERE backend IS NOT NULL')).rowCount,0);
});

test('rejected confirmation mail can be retried and deletion shares the signup mail budget',async t=>{
  const x=await setup(t);
  x.reject(true);assert.equal((await x.a.raw('/me/deletion/start','POST',{})).status,503);
  x.reject(false);assert.equal((await x.a.raw('/me/deletion/start','POST',{})).status,202);assert.equal(x.mail.length,1);
  await x.pools.admin.query('UPDATE pv.auth_limits SET hits=100 WHERE bucket=$1',[digest('signup-email-daily')]);
  assert.equal((await x.b.raw('/me/deletion/start','POST',{})).status,429);
  assert.equal((await x.a.raw('/auth/password/start','POST',{email:x.ownerA.email})).status,202);
  assert.equal(x.mail.length,1);
});
