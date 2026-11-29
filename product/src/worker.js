import { setTimeout as delay } from 'node:timers/promises';
import { workNotifications } from './work-notifications.js';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { database,row,verifyRole } from './db.js';
import { modelProvider } from './model-provider.js';
import { createGateway } from './room/gateway.js';
import { runNextRoom } from './room/supervisor.js';

export async function decide(pool){return !!(await row(pool,'SELECT pv.decide() AS id')).id;}
export async function decideDue(pool,batchSize=16){
  return (await pool.query('SELECT * FROM pv.decide_due($1)',[batchSize])).rowCount;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const role=process.argv[2];if(!['decision','room'].includes(role))throw Error('Choose decision or room');
  const pool=database(role);await verifyRole(pool,role);
  const lifetime=new AbortController(),stop=()=>lifetime.abort();
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  const totals={jobs:0,turns:0,guestStarts:0,guestStartupMs:0,guestRssBytes:0};
  const interval=setInterval(()=>{
    if(totals.jobs)console.log(JSON.stringify({role,intervalSeconds:60,...totals}));
    for(const key of Object.keys(totals))totals[key]=0;
  },60000);
  const onMetrics=m=>{
    totals.turns+=m.turns;
    totals[m.reason]=(totals[m.reason]||0)+1;
    totals.maxQueueMs=Math.max(totals.maxQueueMs||0,Math.ceil(m.queueMs));
    totals.peakGuestRss=Math.max(totals.peakGuestRss||0,m.rss);
    if(m.startupMs){totals.guestStarts++;totals.guestStartupMs+=Math.round(m.startupMs);totals.guestRssBytes+=m.rss;}
  };
  async function decisionBatch(){
    const {rows}=await pool.query('SELECT pv.decide_due(16) AS id');
    if(rows.length){
      const sample=await row(pool,'SELECT pv.batch_lag_ms($1) AS lag',[rows.map(job=>job.id)]);
      totals.maxReceiptLateMs=Math.max(totals.maxReceiptLateMs||0,Math.ceil(sample.lag));
    }
    return rows.length;
  }
  const provider=role==='room'?createGateway():undefined;
  const {signal}=lifetime;
  const wake=workNotifications(pool,role,signal);
  const practiceOnly=!process.env[modelProvider.keyEnv]?.trim();
  const work=role==='decision'?decisionBatch:async()=>Number(await runNextRoom(pool,{
    provider,practiceOnly,signal,onMetrics,onClaim:wake.notify
  }));
  const concurrency=Number(process.env.PV_WORKER_CONCURRENCY||4);
  if(!Number.isInteger(concurrency)||concurrency<1||concurrency>64)throw Error('Invalid worker concurrency');

  async function heartbeat(){
    let maintenance=0;
    while(!signal.aborted){
      try{
        if(role==='room')await pool.query('SELECT pv.beat_room($1)',[!practiceOnly]);
        else{
          await pool.query('SELECT pv.beat(),pv.fold_room_misses()');
          if(Date.now()>=maintenance){
            await pool.query('SELECT pv.reap()');maintenance=Date.now()+60000;
          }
        }
      }catch{console.error('Worker heartbeat interrupted');}
      await delay(3000,null,{signal}).catch(()=>{});
    }
  }
  async function loop(){
    let retryMs=250;
    while(!signal.aborted){
      const before=wake.generation;
      try{
        const processed=await work();
        retryMs=250;
        if(processed){totals.jobs+=processed;continue;}
        let nextWakeMs=10000;
        if(role==='decision'){
          const {due}=await row(pool,'SELECT pv.next_decision_ms() AS due');
          // A due row can be locked by a different replica. Avoid a busy spin.
          if(due!==null)nextWakeMs=Math.max(25,Math.min(nextWakeMs,Math.ceil(due)));
        }
        await wake.wait(before,nextWakeMs);
      }catch{
        if(retryMs===250)console.error('Worker iteration interrupted');
        await delay(retryMs,null,{signal}).catch(()=>{});
        retryMs=Math.min(retryMs*2,5000);
      }
    }
  }
  console.log('PocketVegas '+role+' worker ready');
  const lanes=role==='room'?concurrency:1;
  await Promise.all([wake.listen(),heartbeat(),...Array.from({length:lanes},loop)]);
  clearInterval(interval);
  await pool.end();
}
