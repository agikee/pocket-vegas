import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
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
  const work=role==='decision'?decisionBatch:async()=>Number(await runNextRoom(pool,{provider,signal:lifetime.signal,onMetrics}));
  const concurrency=Number(process.env.PV_WORKER_CONCURRENCY||4);
  if(!Number.isInteger(concurrency)||concurrency<1||concurrency>64)throw Error('Invalid worker concurrency');
  async function loop(index){
    const idleMs=200;
    let maintenance=0,heartbeat=0,retryMs=idleMs;
    while(!lifetime.signal.aborted){
      try{
        if(role==='decision'&&index===0&&Date.now()>heartbeat){
          await pool.query('SELECT pv.beat()');
          heartbeat=Date.now()+3000;
        }
        if(role==='decision'&&index===0&&Date.now()>maintenance){await pool.query('SELECT pv.reap()');maintenance=Date.now()+60000;}
        const processed=await work();
        retryMs=idleMs;
        if(processed){totals.jobs+=processed;continue;}
      }catch{
        if(retryMs===idleMs)console.error('Worker iteration interrupted');
        retryMs=Math.min(retryMs*2,5000);
      }
      await delay(retryMs,undefined,{signal:lifetime.signal}).catch(error=>{
        if(error.name!=='AbortError')throw error;
      });
    }
  }
  console.log('PocketVegas '+role+' worker ready');
  if(role==='room'&&!process.env[modelProvider.keyEnv]?.trim()){
    console.log('Room processing disabled until a model key is configured and the worker is restarted');
    await once(lifetime.signal,'abort');
  }else{
    await Promise.all(Array.from({length:concurrency},(_,i)=>loop(i)));
  }
  clearInterval(interval);
  await pool.end();
}
