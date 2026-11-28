import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {client,cluster,service} from './harness.js';
import {enrolled} from './enrolled.js';
import {restoreFixture} from './restore-fixture.js';
import {digest,throttle,token} from '../src/auth.js';
import {runNextRoom} from '../src/room/supervisor.js';
import {decideDue} from '../src/worker.js';

test('concurrent callers share the limit and exhausted retries leave the tuple untouched',async t=>{
  const db=await cluster(t),apiPool=db.pool('api'),admin=db.pool('admin');
  const api=await service(t,apiPool,null,{clientAddress:()=> 'fixture'});
  const bucket='ip:fixture', key=digest(bucket);
  const attempts=n=>Promise.allSettled(Array.from({length:n},()=>throttle(apiPool,[bucket,3],['companion',20])));
  const tracked=()=>admin.query('SELECT hits,xmin::text,ctid::text FROM pv.auth_limits WHERE bucket=$1',[key]).then(r=>r.rows[0]);
  const batch=await attempts(12);
  assert.equal(batch.filter(r=>r.status==='fulfilled').length,3);
  for(const r of batch.filter(r=>r.status==='rejected')){
    assert.equal(r.reason.status,429);assert.ok(r.reason.retryAfter>=599&&r.reason.retryAfter<=600);
  }
  const companion=()=>admin.query('SELECT hits,xmin::text,ctid::text FROM pv.auth_limits WHERE bucket=$1',[digest('companion')]).then(r=>r.rows[0]);
  const partial=await companion();assert.equal(partial.hits,3);
  const full=await tracked();assert.equal(full.hits,3);
  assert.ok((await attempts(10)).every(r=>r.status==='rejected'&&r.reason.status===429));
  assert.deepEqual(await tracked(),full);assert.deepEqual(await companion(),partial);

  await admin.query("UPDATE pv.auth_limits SET hits=120,resets_at=now()+interval '32 seconds' WHERE bucket=$1",[key]);
  const before=await tracked();
  const response=await fetch(api.origin+'/api/v1/login',{method:'POST',headers:{origin:api.origin,'content-type':'application/json'},
    body:JSON.stringify({email:'fixture@example.invalid',password:'fixture-password'})});
  assert.equal(response.status,429);assert.equal((await response.json()).error,'try_again_later');
  const delay=Number(response.headers.get('retry-after'));assert.ok(delay>=30&&delay<=32);
  assert.deepEqual(await tracked(),before);
  await admin.query("UPDATE pv.auth_limits SET resets_at=now()-interval '1 second' WHERE bucket=$1",[key]);
  assert.equal((await attempts(8)).filter(r=>r.status==='fulfilled').length,3);
  assert.equal((await tracked()).hits,3);
});

test('operator suspension survives restart and recovery, and reinstatement requires fresh credentials',async t=>{
  const x=await enrolled(t), {a,b,agentA,agentB,ownerA,ownerB,db,api}=x;
  const moderate=(action)=>db.run(process.execPath,['bin/moderate-owner.js',action,ownerA.id]).toString().trim();
  for(const pool of [x.pools.api,x.pools.room,x.pools.decision]){
    const {rows:[p]}=await pool.query(`SELECT has_function_privilege(current_user,'pv.set_owner_suspension(uuid,boolean)','EXECUTE') allowed,
      has_column_privilege(current_user,'pv.owners','suspended_at','UPDATE') editable,
      has_column_privilege(current_user,'pv.owners','suspended_at','INSERT') insertable`);
    assert.deepEqual(p,{allowed:false,editable:false,insertable:false});
  }
  await b.call('/me/incoming-agent','PUT',{agentId:agentB.id});
  const seat=await agentA.api.call('/connector/conversations/start','POST',{
    kind:'request',binding:token(),input:{...x.proposal,key:randomUUID()}});
  const room=client(api.origin,seat.token);
  const pending=await a.call('/agents','POST',{name:'Pending',scopes:['friends']});
  const muse=await a.call('/agents','POST',{name:'Hosted',host:'muse',scopes:['receipts']});
  const grant=await a.call('/agents/'+muse.id+'/hosted','POST',{revision:muse.revision});
  const hosted=()=>fetch(api.origin+'/mcp',{method:'POST',headers:{Authorization:'Bearer '+grant.token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}})}).then(r=>r.status);
  assert.equal(await hosted(),200);assert.equal((await room.call('/requests'))[0].id,seat.id);
  const login=(c,o)=>c.raw('/login','POST',{email:o.email,password:o.password});
  const stale=async()=>{
    assert.equal((await a.raw('/me')).status,401);
    assert.equal((await agentA.api.raw('/connector/status')).status,401);
    assert.equal((await room.raw('/requests')).status,401);
    assert.equal((await client(api.origin).raw('/pair','POST',{code:pending.pairingCode})).status,401);
    assert.equal(await hosted(),401);
  };
  const saved=restoreFixture(t,db),previous=saved.operator('checkpoint');
  assert.equal(moderate('suspend'),'Owner is now suspended');
  assert.equal(moderate('suspend'),'Owner is already suspended');
  await api.restart();await stale();
  assert.equal((await login(client(api.origin),ownerA)).status,401);
  assert.equal((await b.call('/me')).id,ownerB.id);
  assert.equal((await agentB.api.call('/connector/status')).id,agentB.id);

  const current=saved.operator('checkpoint');
  assert.notEqual(current,previous);
  assert.throws(()=>saved.operator('open',saved.clone,previous),/Checkpoint differs/);
  await assert.rejects(saved.pool('api').query('SELECT 1'),{code:'42501'});
  saved.operator('open',saved.clone,current);
  const restored=await service(t,saved.pool('api'));
  assert.equal((await login(client(restored.origin),ownerA)).status,401);
  assert.equal((await login(client(restored.origin),ownerB)).status,200);

  assert.equal(moderate('reinstate'),'Owner is now active');
  assert.equal(moderate('reinstate'),'Owner is already active');
  await stale();
  const fresh=client(api.origin);assert.equal((await login(fresh,ownerA)).status,200);
  const newAgent=await fresh.call('/agents','POST',{name:'New agent',scopes:['friends']});
  const paired=await fresh.call('/pair','POST',{code:newAgent.pairingCode});
  assert.equal((await client(api.origin,paired.token).call('/connector/status')).id,newAgent.id);
});

test('a browser request waiting during suspension cannot create another agent',async t=>{
  const x=await enrolled(t),operator=await x.pools.admin.connect();
  let request;
  try {
    await operator.query('BEGIN');
    await operator.query('SELECT pv.set_owner_suspension($1,true)',[x.ownerA.id]);
    const {rows:[{pid}]}=await operator.query('SELECT pg_backend_pid() AS pid');
    request=x.a.raw('/agents','POST',{name:'Overlapping connection',scopes:['friends']});
    const deadline=Date.now()+5000;
    let waiting=false;
    while(!waiting && Date.now()<deadline){
      const result=await x.pools.admin.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid]);
      waiting=result.rowCount>0;
      if(!waiting)await sleep(10);
    }
    assert.ok(waiting,'The authenticated request waited for the operator transaction');
    assert.equal((await x.b.call('/me')).id,x.ownerB.id);
    await operator.query('COMMIT');
    assert.equal((await request).status,401);
    assert.equal((await x.pools.admin.query('SELECT 1 FROM pv.agents WHERE owner_id=$1 AND revoked_at IS NULL',[x.ownerA.id])).rowCount,0);
  }finally{
    await operator.query('ROLLBACK');operator.release();
    await request;
  }
});

for(const side of ['sender','recipient']){
  test('suspending the '+side+' between turns stops dispatch and releases capacity',async t=>{
    const x=await enrolled(t,{intakeSeconds:180,decisionSeconds:45,releaseSeconds:48});
    const target=side==='sender'?x.ownerA:x.ownerB,admin=x.pools.admin;
    await x.b.call('/me/incoming-agent','PUT',{agentId:x.agentB.id});
    const start=()=>x.agentA.api.call('/connector/conversations/start','POST',{kind:'request',binding:token(),
      input:{...x.proposal,proposal:randomUUID(),key:randomUUID()}});
    for(let i=0;i<2;i++){
      const a=await start();
      const b=await x.agentB.api.call('/connector/conversations/receive','POST',{id:a.id,binding:token()});
      await client(x.api.origin,b.token).call('/requests/'+a.id+'/approval','PUT',{revision:1,decision:'approve',accepted:[2]});
    }
    let turns=0,moderation;
    const provider=()=>{
      turns++;
      moderation=admin.query('SELECT pv.set_owner_suspension($1,true) AS changed',[target.id]);
      return {completion:moderation.then(()=> 'Synthetic turn')};
    };
    assert.equal(await runNextRoom(x.pools.room,{provider}),true);
    assert.equal((await moderation).rows[0].changed,true);assert.equal(turns,1);
    assert.equal(await runNextRoom(x.pools.room,{provider}),false);
    assert.equal((await admin.query('SELECT 1 FROM pv.room_slots WHERE backend IS NOT NULL')).rowCount,0);
    assert.deepEqual(await x.third.call('/receipts'),[]);
    await admin.query("UPDATE pv.requests SET cutoff=now()-interval '3 seconds',release_at=now()-interval '2 seconds'");
    await decideDue(x.pools.decision);
    const receipts=await (side==='sender'?x.b:x.a).call('/receipts');
    assert.deepEqual(receipts.map(r=>r.outcome),['unavailable','unavailable']);
  });
}
