import test from 'node:test';
import assert from 'node:assert/strict';
import { enrolled } from './enrolled.js';
import { decideDue } from '../src/worker.js';

test('decision batches skip locked work and roll back results and cleanup together', async t => {
  const x=await enrolled(t,{intakeSeconds:3600,decisionSeconds:180,releaseSeconds:185});
  const {admin,api,decision}=x.pools;
  const waiting=await x.propose();
  await x.approve(waiting.id);
  const cancelled=await x.propose();
  await x.approve(cancelled.id);
  await x.a.call('/requests/'+cancelled.id+'/approval','PUT',{revision:2,decision:'withdraw'});
  const queue=async()=>new Set((await admin.query('SELECT request_id FROM pv.decision_jobs')).rows.map(row=>row.request_id));
  assert.deepEqual(await queue(),new Set([waiting.id]));
  assert.equal(await decideDue(decision),0);

  const due=[];
  for(let i=0;i<18;i++){
    const {id}=await x.propose();
    await x.approve(id);
    due.push(id);
  }
  await admin.query("UPDATE pv.requests SET cutoff=now()-interval '1 second' WHERE id=ANY($1)",[due]);
  await assert.rejects(api.query('SELECT * FROM pv.decide_due(1)'),{code:'42501'});
  await assert.rejects(decision.query('SELECT * FROM pv.decision_jobs'),{code:'42501'});
  await assert.rejects(decideDue(decision,33),{code:'22023'});

  const interrupted=await decision.connect();
  let unfinished;
  try{
    await interrupted.query('BEGIN');
    const result=await interrupted.query('SELECT pv.decide_due(1) AS id');
    unfinished=result.rows[0].id;
    assert.equal((await queue()).size,due.length+1);

    const workers=await Promise.all(Array.from({length:4},()=>decideDue(decision,4)));
    // A statement snapshot can include a row finalized by a concurrent worker.
    // Each batch may return fewer than four. All unlocked work must still drain.
    assert.ok(workers.every(count=>count>=0&&count<=4));
    const processed=workers.reduce((total,count)=>total+count,0);
    assert.ok(processed>=4);
    assert.equal(processed+await decideDue(decision,32),due.length-1);
    // The batch above must skip the in-flight request and leave future work queued.
    assert.equal(await decideDue(decision),0);
    assert.deepEqual(await queue(),new Set([waiting.id,unfinished]));
  }finally{
    try{await interrupted.query('ROLLBACK');}finally{interrupted.release();}
  }

  assert.equal(await decideDue(x.db.pool('decision')),1);
  assert.deepEqual(await queue(),new Set([waiting.id]));
  assert.equal(await decideDue(decision),0);
  const receipts=await admin.query('SELECT id,option,outcome FROM pv.receipts');
  assert.deepEqual(new Set(receipts.rows.map(row=>row.id)),new Set(due));
  assert.ok(receipts.rows.every(row=>row.option===2&&row.outcome==='agreed'));
  for(const table of ['answers','room_jobs']){
    const rows=await admin.query('SELECT DISTINCT request_id FROM pv.'+table+' WHERE request_id=ANY($1)',[due]);
    assert.equal(rows.rowCount,0);
  }

  assert.deepEqual(await x.a.call('/receipts'),[]);
  await admin.query("UPDATE pv.requests SET release_at=now()-interval '1 second' WHERE id=ANY($1)",[due]);
  const [a,b]=await Promise.all([x.agentA.api.call('/receipts'),x.agentB.api.call('/receipts')]);
  for(const rows of [a,b]){
    assert.deepEqual(new Set(rows.map(row=>row.id)),new Set(due));
    assert.ok(rows.every(row=>Object.keys(row).sort().join(',')==='friend,id,option,outcome,proposal'));
  }
  assert.deepEqual(await x.third.call('/receipts'),[]);
});
