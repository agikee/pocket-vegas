import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {randomBytes} from 'node:crypto';
import { enrolled } from './enrolled.js';

test('health detects worker stalls and an overdue queue without exposing requests',async t=>{
  const x=await enrolled(t);
  const health=()=>x.a.raw('/health');
  assert.deepEqual(await health(),{status:503,data:{ready:false}});
  await x.pools.decision.query('SELECT pv.beat()');
  assert.equal((await health()).status,200);
  const {id}=await x.propose();
  await x.approve(id);
  await x.pools.admin.query("UPDATE pv.requests SET cutoff=now()-interval '10 seconds' WHERE id=$1",[id]);
  assert.equal((await health()).status,503);
  await x.pools.decision.query('SELECT pv.decide()');
  assert.equal((await health()).status,200);
  await assert.rejects(x.pools.api.query('SELECT * FROM pv.decision_health()'),{code:'42501'});
});

test('authorized delta reads follow changes and withdrawals survive an interrupted acknowledgement',async t=>{
  const x=await enrolled(t);
  const empty={requests:[],receipts:[]};
  const changes=(client,tags)=>client.call('/decision-changes','POST',tags);
  const {id}=await x.propose();
  const first=await changes(x.a,empty);
  const tags={...empty,requests:[first.requests.changed[0].tag]};
  assert.deepEqual(await changes(x.a,tags),{requests:null,receipts:null});
  assert.deepEqual((await changes(x.third,tags)).requests,{order:[],changed:[]});
  await x.approve(id);
  const route='/requests/'+id+'/approval', action={decision:'withdraw',revision:2};
  // Forward the first withdrawal, then lose its committed acknowledgement on the wire.
  const relay=createServer(async(req,res)=>{
    const reply=await x.agentA.api.raw(route,'PUT',action);
    if(reply.status!==200){res.writeHead(reply.status);res.end();return;}
    req.socket.destroy();
  });
  relay.listen(0,'127.0.0.1');
  await once(relay,'listening');
  try{
    await assert.rejects(fetch('http://127.0.0.1:'+relay.address().port,{method:'PUT'}),TypeError);
  }finally{await new Promise(resolve=>relay.close(resolve));}
  assert.deepEqual(await x.agentA.api.call(route,'PUT',action),{withdrawn:true});
  assert.equal((await x.agentB.api.raw(route,'PUT',action)).status,409);
  const diff=await changes(x.a,tags);
  assert.equal(diff.requests.changed[0].row.status,'withdrawn');
  assert.equal(diff.receipts,null);
});

test('parallel admissions enforce a per-agent limit and still allow replay and cancellation',async t=>{
  const x=await enrolled(t);
  const saved=await x.propose();
  for(let i=1;i<127;i++)await x.propose();
  await x.b.call('/me/incoming-agent','PUT',{agentId:x.agentB.id});
  const attempt=()=>x.agentA.api.raw('/connector/conversations/start','POST',{kind:'request',
    binding:randomBytes(32).toString('base64url'),input:{...saved.terms,key:crypto.randomUUID()}});
  const final=await Promise.all([attempt(),attempt()]);
  assert.deepEqual(final.map(r=>r.status).sort(),[200,429]);
  assert.equal((await x.agentA.api.call('/requests','POST',saved.terms)).id,saved.id);
  await x.agentA.api.call('/requests/'+saved.id+'/approval','PUT',{revision:1,decision:'withdraw'});
  await x.propose();

  const command={key:crypto.randomUUID(),agentId:x.agentA.id,intent:{op:'friends'}};
  await x.a.call('/commands','POST',command);
  for(let i=1;i<128;i++)await x.a.call('/commands','POST',{...command,key:crypto.randomUUID()});
  assert.equal((await x.a.raw('/commands','POST',{...command,key:crypto.randomUUID()})).status,429);
  assert.deepEqual(await x.a.call('/commands','POST',command),{id:command.key});
  await x.agentA.api.call('/connector/inbox/'+command.key,'PUT',{outcome:'done'});
  await x.a.call('/commands','POST',{...command,key:crypto.randomUUID()});
});
