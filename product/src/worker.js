import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { database,row,verifyRole } from './db.js';
import { runNextRoom } from './room/supervisor.js';

export async function decide(pool){return !!(await row(pool,'SELECT pv.decide() AS id')).id;}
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
  interval.unref();
  const onMetrics=m=>{
    totals.turns+=m.turns;
    if(m.startupMs){totals.guestStarts++;totals.guestStartupMs+=Math.round(m.startupMs);totals.guestRssBytes+=m.rss;}
  };
  const work=role==='decision'?()=>decide(pool):()=>runNextRoom(pool,{signal:lifetime.signal,onMetrics});
  const concurrency=Number(process.env.PV_WORKER_CONCURRENCY||4);
  if(!Number.isInteger(concurrency)||concurrency<1||concurrency>64)throw Error('Invalid worker concurrency');
  async function loop(index){
    let maintenance=0;
    while(!lifetime.signal.aborted){
      try{
        if(role==='decision'&&index===0&&Date.now()>maintenance){await pool.query('SELECT pv.reap()');maintenance=Date.now()+60000;}
        if(await work()){totals.jobs++;continue;}
      }catch{console.error('Worker iteration interrupted');}
      await delay(200);
    }
  }
  console.log('PocketVegas '+role+' worker ready');
  await Promise.all(Array.from({length:concurrency},(_,i)=>loop(i)));clearInterval(interval);await pool.end();
}
