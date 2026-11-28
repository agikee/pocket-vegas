import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { enrolled } from './enrolled.js';
import { client } from './harness.js';
import { outboundInput,acceptsMessage,roomPolicy as policy } from '../src/room/policy.js';
import { newMeetingKey,openOpening,sealOpening } from '../connector/meeting-privacy.js';
import { randomUUID } from 'node:crypto';
import { modelProvider } from '../src/model-provider.js';
import { runNextRoom } from '../src/room/supervisor.js';

test('a private opening is bound to one room and invisible to the other speaker until spoken',()=>{
  const seat={option_count:3,options_a:[1,2],options_b:[2,3]};
  const id=randomUUID(),key=newMeetingKey(),opening='owner-authorized remark';
  const box=sealOpening(opening,key.publicKey,id);
  assert.equal(openOpening(box,key.privateKey,id),opening);
  assert.throws(()=>openOpening(box,key.privateKey,randomUUID()));
  assert.throws(()=>openOpening(box,newMeetingKey().privateKey,id));
  assert.deepEqual(outboundInput(seat,0,[],opening),outboundInput(seat,0,[]));
  assert.equal(JSON.parse(outboundInput(seat,1,[],opening)[1].content).position.opening,opening);
});

test('only exact, versioned guest messages can advance a turn',()=>{
  const msg={kind:'turn',policy:policy.version,index:1,rss:12345};
  assert.ok(acceptsMessage(msg,'turn',1));
  for(const mutation of [{kind:'log'},{index:0},{policy:2},{input:[]},{rss:NaN},{token:'extra'}]){
    assert.equal(acceptsMessage({...msg,...mutation},'turn',1),false);
  }
  assert.equal(acceptsMessage(msg,'finished'),false);
  assert.ok(acceptsMessage({kind:'finished',policy:1,rss:12345},'finished'));
});

test('supervisor closes a malformed or out-of-order room before dispatch',async t=>{
  const x=await enrolled(t,{intakeSeconds:3600,decisionSeconds:30,releaseSeconds:35});
  const messages=[
    {kind:'log',policy:1,rss:100},
    {kind:'turn',policy:1,rss:100,index:0,input:[]},
    {kind:'turn',policy:1,rss:100,index:1}
  ];
  for(const message of messages){
    const {id}=await x.propose();
    await x.approve(id);
    const guest=new EventEmitter();
    guest.exitCode=null;
    guest.send=(_init,callback)=>{callback();queueMicrotask(()=>guest.emit('message',message));};
    let killed=false;
    guest.kill=()=>{killed=true;guest.emit('exit',null,'SIGKILL');};
    const spawn=t.mock.method(childProcess,'fork',()=>{
      queueMicrotask(()=>guest.emit('message',{kind:'ready',policy:1,rss:100}));
      return guest;
    });
    syncBuiltinESMExports();
    let dispatches=0,reason;
    try{
      await runNextRoom(x.pools.room,{provider:()=>{dispatches++;},onMetrics:m=>{reason=m.reason;}});
    }finally{spawn.mock.restore();syncBuiltinESMExports();}
    assert.equal(reason,'protocol');
    assert.equal(dispatches,0);
    assert.equal(killed,true);
    assert.equal((await x.pools.room.query('SELECT active FROM pv.room_health()')).rows[0].active,0);
  }
});

test('capability dies with its database session and cannot be used by another session',async t=>{
  const x=await enrolled(t);
  const {id}=await x.propose();await x.approve(id);
  const lease=await x.pools.room.connect();
  let job;
  const input='SELECT option_count FROM pv.room_inputs($1,$2,$3)';
  try{
    job=(await lease.query('SELECT * FROM pv.claim_room_v1()')).rows[0];
    const params=[id,job.claim,modelProvider.consentVersion];
    assert.equal((await lease.query(input,params)).rowCount,1);
    const health=(await lease.query('SELECT * FROM pv.room_health()')).rows[0];
    assert.deepEqual(health,{capacity:4,active:1,waiting:'0',oldest_wait_ms:0});
    await assert.rejects(x.pools.api.query('SELECT * FROM pv.room_health()'),{code:'42501'});
    assert.equal((await x.pools.room.query(input,params)).rowCount,0);
  }finally{lease.release(true);}
  assert.equal(await runNextRoom(x.pools.room),false);
  assert.equal((await x.pools.room.query(input,[id,job.claim,modelProvider.consentVersion])).rowCount,0);
  assert.equal((await x.pools.admin.query('SELECT count(*)::int AS n FROM pv.room_slots WHERE backend IS NOT NULL')).rows[0].n,0);
  await assert.rejects(x.pools.room.query('SELECT * FROM pv.authorized_room_inputs($1,$2,$3)',[id,job.claim,modelProvider.consentVersion]),{code:'42501'});
});

test('cutoff reclaims the guest and its slot even if the provider never completes',async t=>{
  const x=await enrolled(t,{intakeSeconds:30,decisionSeconds:1.8,releaseSeconds:2});
  const {id}=await x.propose();await x.approve(id);
  let pid,metrics,claim;
  await runNextRoom(x.pools.room,{onSpawn:p=>{pid=p;},onMetrics:m=>{metrics=m;},
    provider:async()=>{
      claim=(await x.pools.admin.query('SELECT claim FROM pv.room_jobs WHERE request_id=$1',[id])).rows[0].claim;
      return {completion:new Promise(()=>{})};
    }});
  assert.equal(metrics.reason,'deadline');
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  assert.equal((await x.pools.room.query('SELECT * FROM pv.room_inputs($1,$2,$3)',[id,claim,modelProvider.consentVersion])).rowCount,0);
  assert.equal((await x.pools.admin.query('SELECT * FROM pv.room_slots WHERE backend IS NOT NULL')).rowCount,0);
});

test('two busy friendships share four slots and queued claims resume after release',async t=>{
  const x=await enrolled(t,{intakeSeconds:3600,decisionSeconds:60,releaseSeconds:65});
  const thirdOwner=await x.third.call('/me');
  const other=await x.a.call('/friends','POST',{shareCode:thirdOwner.shareCode});
  const friendPath='/friends/'+other.id;
  await x.third.call(friendPath,'PUT',{decision:'accepted',revision:1});
  await x.third.call(friendPath+'/access','PUT',{invite:true,revision:1});
  const device=await x.third.call('/agents','POST',{name:'Third agent',scopes:['requests']});
  const pairing=await x.third.call('/pair','POST',{code:device.pairingCode});
  const thirdAgent=client(x.api.origin,pairing.token);
  const firstPair=new Set();
  const secondPair=new Set();
  for(let i=0;i<3;i++){
    const {id}=await x.propose();await x.approve(id);firstPair.add(id);
  }
  const leases=[];
  const claim=async()=>{
    const connection=await x.pools.room.connect();
    leases.push(connection);
    return (await connection.query('SELECT * FROM pv.claim_room_v1()')).rows[0];
  };
  try{
    const first=await claim(),second=await claim();
    assert.ok(firstPair.has(first.id)&&firstPair.has(second.id));
    assert.equal(await claim(),undefined);
    for(let i=0;i<3;i++){
      const {id}=await x.propose({friend:other.id});
      await thirdAgent.call('/requests/'+id+'/approval','PUT',{revision:1,decision:'approve',accepted:[2]});
      secondPair.add(id);
    }
    assert.ok(secondPair.has((await claim()).id));
    assert.ok(secondPair.has((await claim()).id));
    assert.equal(await claim(),undefined);
    const health=(await leases[0].query('SELECT * FROM pv.room_health()')).rows[0];
    assert.equal(health.active,4);
    assert.equal(health.waiting,'2');
    await leases[0].query('SELECT pv.finish_room($1,$2)',[first.id,first.claim]);
    const resumed=await claim();
    assert.ok(firstPair.has(resumed.id)&&resumed.id!==first.id&&resumed.id!==second.id);
  }finally{for(const lease of leases)lease.release(true);}
});
