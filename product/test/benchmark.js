import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { enrolled } from './enrolled.js';
import { decide } from '../src/worker.js';
import { runNextRoom } from '../src/room/supervisor.js';

const count=Number(process.env.PV_BENCH_ROOMS||12),concurrency=Number(process.env.PV_BENCH_CONCURRENCY||4);
assert.ok(Number.isInteger(count)&&count>=1&&count<=100&&Number.isInteger(concurrency)&&concurrency>=1&&concurrency<=count);
const hooks=[],t={after(fn){hooks.push(fn);}};
const percentile=(values,fraction)=>[...values].sort((a,b)=>a-b)[Math.ceil(values.length*fraction)-1];
try{
 const x=await enrolled(t,{intakeSeconds:1500,decisionSeconds:18,releaseSeconds:18.5});
 const clicks=new Map(),proposals=[],markers=new Map(),expected=new Map();
 for(let i=0;i<count;i++){
   const marker='bench-'+randomUUID(),option=i%8+1;
   const req=await x.propose({optionCount:8,accepted:[option]});
   markers.set(req.id,marker);proposals.push(req.id);expected.set(req.id,option);
 }
 for(const id of proposals){await x.approve(id,[expected.get(id)]);clicks.set(id,performance.now());}
 const startup=[],rss=[],queue=[],offset=[],errors=[];let dispatches=0,first=Infinity,last=0;
 const run=async job=>{while(await job()){}};
 const started=performance.now();
 await Promise.all(Array.from({length:concurrency},async()=>{
   let room;
   await run(()=>runNextRoom(x.pools.room,{provider:input=>{
     const marker=markers.get(room),data=JSON.parse(input[1].content);
     if(data.position.accepted[0]!==expected.get(room)||data.conversation.some(turn=>turn.message!==marker))errors.push('context');
     dispatches++;first=Math.min(first,performance.now());last=performance.now();
     return {completion:delay(50).then(()=>marker)};
   },onClaim:id=>{room=id;queue.push(performance.now()-clicks.get(id));},
     onMetrics:m=>{startup.push(m.startupMs);rss.push(m.rss/1048576);if(m.turns!==4)errors.push(m.turns);}
   }));
 }));
 const workloadMs=performance.now()-started;
 assert.deepEqual(errors,[]);assert.equal(dispatches,count*4);
 const publicTimes=(await x.pools.admin.query('SELECT id,release_at FROM pv.requests')).rows;
 const visible=new Set();
 const timeout=Date.now()+45000;
 while(visible.size<count&&Date.now()<timeout){
   await run(()=>decide(x.pools.decision));
   for(const receipt of await x.a.call('/receipts')){
    if(visible.has(receipt.id))continue;
    assert.equal(receipt.option,expected.get(receipt.id));visible.add(receipt.id);
    offset.push(Date.now()-publicTimes.find(t=>t.id===receipt.id).release_at.getTime());
   }
   await delay(20);
 }
 assert.equal(visible.size,count);
 console.log(JSON.stringify({rooms:count,concurrency,provider:'scripted, 50 ms per reply',turns:dispatches,workloadMs:Math.round(workloadMs),
    startupP50ms:Math.round(percentile(startup,.5)),startupP95ms:Math.round(percentile(startup,.95)),
    guestRssP95MiB:+percentile(rss,.95).toFixed(1),queueP50ms:Math.round(percentile(queue,.5)),queueP95ms:Math.round(percentile(queue,.95)),
    observedDispatchesPerSecond:+(1000*(dispatches-1)/(last-first)).toFixed(1),releaseDelayP95ms:percentile(offset,.95),
    observedReceiptLatencyP95ms:18500+percentile(offset,.95),foreignMarkers:errors.length},null,2));
}finally{for(const f of hooks.reverse())await f();}
