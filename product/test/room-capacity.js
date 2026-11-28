// Each tier has a fresh local database. Exercise the normal chat APIs, real
// guests and decision worker; the provider is always the synthetic function below.
import assert from 'node:assert/strict';
import test from 'node:test';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {randomBytes,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {enrolled} from './enrolled.js';
import {client,cleanup} from './harness.js';
import {runNextRoom} from '../src/room/supervisor.js';

const proof=()=>randomBytes(32).toString('base64url');
const p95=values=>Math.ceil([...values].sort((a,b)=>a-b)[Math.ceil(.95*values.length)-1]);
async function connection(origin,owner,name){
  const agent=await owner.call('/agents','POST',{name,scopes:['requests','receipts']});
  const {token}=await owner.call('/pair','POST',{code:agent.pairingCode});
  return {id:agent.id,api:client(origin,token)};
}
for(const size of [8,24]){
  test('four room slots under a burst of '+size+' conversations',async t=>{
    const x=await enrolled(t,{intakeSeconds:60,decisionSeconds:10,releaseSeconds:10.5});
    const origin=x.api.origin, c=x.third,d=client(origin);
    const fourth=await d.signup('Fourth owner');
    const ca=await connection(origin,c,'C'),da=await connection(origin,d,'D');
    const friendship=await c.call('/friends','POST',{handle:fourth.handle});
    await d.call('/friends/'+friendship.id,'PUT',{decision:'accepted',invite:true,revision:1});
    const pairs=[{send:x.agentA,receive:x.agentB,owner:x.b,f:x.f.id},{send:ca,receive:da,owner:d,f:friendship.id}];
    for(const pair of pairs)await pair.owner.call('/me/incoming-agent','PUT',{agentId:pair.receive.id});
    async function admit(pair){
      const request=await pair.send.api.call('/connector/conversations/start','POST',{kind:'request',binding:proof(),
        input:{key:randomUUID(),proposal:randomUUID(),friend:pair.f,optionCount:3,accepted:[1,2]}});
      const other=await pair.receive.api.call('/connector/conversations/receive','POST',{kind:'request',binding:proof(),id:request.id});
      const receiver=client(origin,other.token);
      await receiver.call('/requests/'+request.id+'/approval','PUT',{decision:'approve',revision:1,accepted:[2,3]});
      return {id:request.id,receiver,sender:client(origin,request.token),pair};
    }
    const rooms=await Promise.all(Array.from({length:size},(_,i)=>admit(pairs[i%4===0?1:0])));
    const release=new Map((await x.pools.admin.query('SELECT id,release_at FROM pv.requests')).rows.map(r=>[r.id,+r.release_at]));
    const env={...x.db.env,PV_WORKER_CONCURRENCY:'1'};
    delete env.PV_OPENAI_API_KEY;
    delete env.PV_ANTHROPIC_API_KEY;
    function child(path,args){
      const proc=fork(new URL(path,import.meta.url),args,{env,stdio:['ignore','ignore','ignore','ipc']});
      cleanup(t,async()=>{if(proc.exitCode===null&&!proc.signalCode){const exit=once(proc,'exit');proc.kill();await exit;}});
      return proc;
    }
    child('../src/worker.js',['decision']);
    const first=child('./crash-host.js',[]);
    await once(first,'message',{signal:AbortSignal.timeout(5000)});
    const exit=once(first,'exit');first.kill('SIGKILL');await exit;
    const queued=[],completed=new Set(),all=new Set(rooms.map(room=>room.id));
    let foreign=0,active=true,peakConnections=0,peakSlots=0,turns=0;
    const samples=(async()=>{
      while(active){
        const {rows:[m]}=await x.pools.admin.query(`SELECT
          (SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database()) AS connections,
          (SELECT active FROM pv.room_health()) AS slots`);
        peakConnections=Math.max(peakConnections,m.connections);peakSlots=Math.max(peakSlots,m.slots);
        await delay(35);
      }
    })();
    const workers=Array.from({length:4},async()=>{
      while(active){
        let id;
        const worked=await runNextRoom(x.pools.room,{
          onClaim:room=>{id=room;assert.ok(all.has(id));},
          provider:input=>{
            const data=JSON.parse(input[1].content);
            if(data.conversation.some(turn=>turn.message!=='private-fixture-'+id))foreign++;
            turns++;
            return {completion:delay(40,'private-fixture-'+id)};
          },
          onMetrics:m=>{queued.push(m.queueMs);if(m.reason==='completed')completed.add(id);}
        });
        if(!worked)await delay(40);
      }
    });
    const lags=[];
    try{
      await delay(Math.max(0,Math.min(...release.values())-Date.now()));
      const deadline=Math.max(...release.values())+4000;
      await Promise.all(rooms.map(async room=>{
        for(const reader of [room.receiver,room.sender]){
          let seen=false;
          while(!seen&&Date.now()<deadline){
            const result=await reader.call('/receipts');
            const observed=Date.now();
            if(result.length){
              assert.equal(result.length,1);assert.deepEqual(Object.keys(result[0]).sort(),['friend','id','option','outcome','proposal']);assert.equal(result[0].id,room.id);assert.equal(result[0].option,2);
              lags.push(observed-release.get(room.id));seen=true;
            }else await delay(50);
          }
          assert.ok(seen,'Scoped receipt arrived');
        }
      }));
    }finally{active=false;await Promise.all([...workers,samples]);}
    assert.equal(foreign,0);
    assert.equal(completed.size,size-1,'All rooms except the interrupted guest finish');
    for(const pair of pairs)assert.ok(rooms.some(r=>r.pair===pair&&completed.has(r.id)));
    assert.ok(peakSlots<=4);
    const lag=p95(lags);
    console.log(JSON.stringify({offered:size,completed:completed.size,interrupted:1,turns,peakSlots,peakDatabaseConnections:peakConnections,
      roomQueueP95ms:p95(queued),participantReceiptP95ms:lag,foreignPhrases:foreign}));
    assert.ok(lag<=1000,'p95 receipt visibility within one second of scheduled release');
  });
}
