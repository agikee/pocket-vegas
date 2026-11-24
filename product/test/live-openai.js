import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { enrolled,assertReleasedAgreement } from './enrolled.js';
import { decide } from '../src/worker.js';
import { runNextRoom } from '../src/room/supervisor.js';
import { model,openAI } from '../src/room/openai.js';

const key=process.env.PV_OPENAI_API_KEY;
if(!key){
  console.error('Live verification pending: supply PV_OPENAI_API_KEY in product/.env.');
  process.exit(2);
}
// PostgreSQL is a separate process created by the qualification
// harness. Keep the credential in the model gateway's closure.
delete process.env.PV_OPENAI_API_KEY;
const hooks=[],t={after(fn){hooks.push(fn);}};
try{
  const x=await enrolled(t,{intakeSeconds:3600,decisionSeconds:60,releaseSeconds:61});
  const {id}=await x.propose();
  await x.approve(id);

  let firstDispatch,finalReply,metrics,completed=0;
  async function gateway(input,options){
    firstDispatch??=performance.now();
    const {completion}=await openAI(input,options,undefined,key);
    completion.then(()=>{
      finalReply=performance.now();
      completed++;
    },()=>{});
    return {completion};
  }
  await runNextRoom(x.pools.room,{provider:gateway,onMetrics:m=>{metrics=m;}});
  assert.equal(completed,4,'Expected four OpenAI replies. Check the project key, model entitlement, quota and network.');
  assert.equal(metrics?.turns,completed);

  const {rows:[{release_at}]}=await x.pools.admin.query('SELECT release_at FROM pv.requests WHERE id=$1',[id]);
  await delay(Math.max(0,+release_at-Date.now()+20));
  assert.equal(await decide(x.pools.decision),true);
  await assertReleasedAgreement(x,id);
  const providerMs=finalReply-firstDispatch;
  console.log(JSON.stringify({provider:'OpenAI',model,reasoning:'none',turns:completed,
    providerMs:Math.round(providerMs),repliesPerSecond:Number((1000*completed/providerMs).toFixed(2)),
    roomMs:Math.round(metrics.elapsedMs),verifiedOwners:2,verifiedOriginalAgents:2,result:'agreed'}));
}finally{
  for(const release of hooks.reverse())await release();
}
