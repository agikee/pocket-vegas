import {roomCheckBudget} from './model-budget.js';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { enrolled,assertReleasedAgreement } from './enrolled.js';
import { decide } from '../src/worker.js';
import { runNextRoom } from '../src/room/supervisor.js';
import { modelProvider } from '../src/model-provider.js';
import { createGateway } from '../src/room/gateway.js';

if(process.argv[2] && process.argv[2]!==modelProvider.id)throw Error('Verifier does not match the selected processor');
const key=process.env[modelProvider.keyEnv];
if(!key?.trim()){
  console.error('Live verification pending: supply '+modelProvider.keyEnv+' in product/.env.');
  process.exit(2);
}
const {estimate}=roomCheckBudget(modelProvider.model,process.env.PV_CHECK_MAX_USD);
// The fixture needs only the processor identity. Keep deployment secrets,
// signup requirements and production database URLs out of its child processes.
for (const name of Object.keys(process.env)) {
  if (name.startsWith('PV_') && name !== 'PV_MODEL_PROVIDER') delete process.env[name];
}
delete process.env.NODE_ENV;
const dispatch=createGateway(modelProvider,undefined,key);
const hooks=[],t={after(fn){hooks.push(fn);}};
try{
  const x=await enrolled(t,{intakeSeconds:3600,decisionSeconds:60,releaseSeconds:61});
  const {id}=await x.propose();
  await x.approve(id);

  let firstDispatch,finalReply,metrics,completed=0,attempts=0;
  async function gateway(input,options){
    assert.ok(++attempts<=4,'One qualification room may dispatch at most four calls');
    firstDispatch??=performance.now();
    const {completion}=await dispatch(input,options);
    completion.then(()=>{
      finalReply=performance.now();
      completed++;
    },()=>{});
    return {completion};
  }
  await runNextRoom(x.pools.room,{provider:gateway,onMetrics:m=>{metrics=m;}});
  assert.equal(completed,4,'Expected four model replies. Check the project key, model entitlement, quota and network.');
  assert.equal(metrics?.turns,completed);

  const {rows:[{release_at}]}=await x.pools.admin.query('SELECT release_at FROM pv.requests WHERE id=$1',[id]);
  await delay(Math.max(0,+release_at-Date.now()+20));
  assert.equal(await decide(x.pools.decision),true);
  await assertReleasedAgreement(x,id);
  const providerMs=finalReply-firstDispatch;
  console.log(JSON.stringify({provider:modelProvider.name,model:modelProvider.model,turns:completed,estimatedUpperUsd:estimate,
    providerMs:Math.round(providerMs),repliesPerSecond:Number((1000*completed/providerMs).toFixed(2)),
    roomMs:Math.round(metrics.elapsedMs),verifiedOwners:2,verifiedOriginalAgents:2,result:'agreed'}));
}finally{
  for(const release of hooks.reverse())await release();
}
