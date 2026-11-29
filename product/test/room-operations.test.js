import assert from 'node:assert/strict';
import test from 'node:test';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {once} from 'node:events';
import {enrolled} from './enrolled.js';
import {cleanup,service} from './harness.js';
import {restoreFixture} from './restore-fixture.js';
import {runNextRoom} from '../src/room/supervisor.js';

async function waitFor(check,ms=5000){
  const until=performance.now()+ms;
  do{if(await check())return;await delay(20);}while(performance.now()<until);
  assert.fail('Timed out waiting for the expected worker state');
}

test('global model admission survives failed dispatch, concurrent rooms and worker restart',async t=>{
  const x=await enrolled(t,{intakeSeconds:60,decisionSeconds:30,releaseSeconds:31});
  const {admin,room,api}=x.pools;
  const operatorToken='synthetic-room-monitor-token-for-tests-only';
  const site=await service(t,api,null,{operatorToken});
  const path=site.origin+'/api/v1/ops/room-health';
  assert.equal((await fetch(path)).status,404);
  const health=async()=>{const r=await fetch(path,{headers:{Authorization:'Bearer '+operatorToken}});
    return {status:r.status,...await r.json()};};
  await room.query('SELECT pv.beat_room(true)');
  assert.equal((await health()).status,200);
  await admin.query('UPDATE pv.model_allowance SET daily_turn_limit=1');
  await assert.rejects(api.query('UPDATE pv.model_allowance SET daily_turn_limit=9999'),{code:'42501'});
  const dispatch=Object.assign(async()=>{
    calls++;throw Error('Synthetic upstream outage');
  },{externalModel:true});
  const snapshot=restoreFixture(t,x.db);
  const earlier=snapshot.operator('checkpoint');
  let calls=0;
  for(let i=0;i<3;i++){const {id}=await x.propose();await x.approve(id);}
  await Promise.all([runNextRoom(room,{provider:dispatch}),runNextRoom(room,{provider:dispatch})]);
  // A restarted pool sees the same committed charge even if a dispatch failed.
  const restarted=x.db.pool('room');
  while(await runNextRoom(restarted,{provider:dispatch})){}
  assert.equal(calls,1);
  const failed=await health();
  assert.equal(failed.status,503);
  assert.deepEqual(failed.budget,{reserved:1,dailyTurns:1});
  assert.equal(failed.checks.completions,false);
  assert.equal(failed.checks.budget,false);
  assert.equal(failed.totals.failed,1);
  assert.equal(failed.checks.liveProcessor,true);
  await admin.query("UPDATE pv.model_allowance SET daily_turn_limit=4,usage_day=usage_day-1");
  const {id}=await x.propose();await x.approve(id);
  await runNextRoom(room,{provider:Object.assign(async()=>({completion:Promise.resolve('Synthetic turn')}),{externalModel:true})});
  const recovered=await health();
  assert.deepEqual(recovered.budget,{reserved:4,dailyTurns:4});
  assert.equal(recovered.checks.completions,true);
  assert.equal(recovered.totals.completed,1);
  assert.equal(JSON.stringify(recovered).includes(id),false);
  assert.equal((await x.a.raw('/health')).status,503); // decision heartbeat is independent
  assert.throws(()=>snapshot.operator('open',snapshot.clone,earlier),/Checkpoint differs/);
  snapshot.operator('open',snapshot.clone,snapshot.operator('checkpoint'));
  assert.equal(snapshot.psql('-c','SELECT daily_turn_limit,reserved FROM pv.model_allowance'),'4|4');
  // Acquire two independent slots before racing for the single remaining reservation.
  // Simultaneous initial claims alone can serialize at the scheduler's advisory lock.
  await admin.query('UPDATE pv.model_allowance SET daily_turn_limit=5');
  for(let i=0;i<2;i++){const r=await x.propose();await x.approve(r.id);}
  const seats=await Promise.all([room.connect(),room.connect()]);
  try{
    const jobs=[];
    for(const db of seats)jobs.push((await db.query('SELECT * FROM pv.claim_room_v3(false)')).rows[0]);
    assert.ok(jobs.every(Boolean));
    const reserve=(db,job)=>db.query('SELECT pv.reserve_model_turn($1,$2) AS admitted',[job.id,job.claim]);
    const results=await Promise.all(seats.map((db,i)=>reserve(db,jobs[i])));
    assert.equal(results.filter(result=>result.rows[0].admitted).length,1);
    assert.equal((await health()).budget.reserved,5);
    for(const [i,db] of seats.entries())await db.query('SELECT pv.finish_room($1,$2)',[jobs[i].id,jobs[i].claim]);
  }finally{for(const db of seats)db.release();}

});

test('idle workers wake on approval, release at the scheduled time and reconnect notification listeners',async t=>{
  const x=await enrolled(t,{intakeSeconds:60,decisionSeconds:1.5,releaseSeconds:1.65});
  const {admin}=x.pools;
  const env={...x.db.env,PV_WORKER_CONCURRENCY:'4',PV_MODEL_PROVIDER:'openai'};
  delete env.PV_ANTHROPIC_API_KEY;
  // Exercise the live/default claim path against an empty disposable database.
  // Stop this empty room worker before any requests are admitted.
  env.PV_OPENAI_API_KEY='synthetic-empty-queue';
  let roomWorker;
  for(const role of ['room','decision']){
    const child=spawn(process.execPath,['src/worker.js',role],{env,stdio:'ignore',cwd:new URL('../',import.meta.url)});
    if(role==='room')roomWorker=child;
    cleanup(t,async()=>{if(child.exitCode!==null || child.signalCode)return;
      const ended=once(child,'exit');child.kill();await ended;});
  }
  const stats=async()=>Number((await admin.query("SELECT xact_commit FROM pg_stat_database WHERE datname=current_database()")).rows[0].xact_commit);
  const state=async()=>(await admin.query('SELECT * FROM pv.room_operator_health()')).rows[0];
  await waitFor(async()=> (await state()).worker_ready && (await x.a.raw('/health')).status===200);
  await delay(1500);
  const before=await stats();await delay(8000);const delta=(await stats())-before;
  t.diagnostic('Idle database commits over 8 seconds with four configured lanes per role: '+delta);
  assert.ok(delta<=29,'At least 90% lower than the prior 316-per-eight-second baseline');

  const subscriptions=async()=> (await admin.query("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND usename='pv_decision_local' AND query='LISTEN pv_decision_work'")).rows;
  await waitFor(async()=> (await subscriptions()).length===1);
  const [{pid}]=await subscriptions();
  await admin.query('SELECT pg_terminate_backend($1)',[pid]);
  await waitFor(async()=> (await subscriptions()).some(row=>row.pid!==pid));
  const roomExit=once(roomWorker,'exit');roomWorker.kill();await roomExit;
  const ids=[];
  for(let i=0;i<12;i++){const {id}=await x.propose();await x.approve(id);ids.push(id);}
  const release=(await admin.query('SELECT id,release_at FROM pv.requests WHERE id=ANY($1::uuid[])',[ids])).rows;
  const seen=new Map();
  await waitFor(async()=>{
    for(const receipt of await x.a.call('/receipts')){
      if(!seen.has(receipt.id))seen.set(receipt.id,Date.now());
    }
    return seen.size===ids.length;
  },5000);
  const latencies=release.map(row=>seen.get(row.id)-Number(row.release_at)).sort((a,b)=>a-b);
  const p95=latencies[Math.ceil(latencies.length*.95)-1];
  t.diagnostic('Receipt visibility after scheduled release, p95 across '+ids.length+' requests: '+p95+' ms');
  assert.ok(p95<1000);
  assert.equal((await state()).missed,String(ids.length)); // receipt release does not hide unstarted live rooms
});
