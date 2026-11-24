import { fork } from 'node:child_process';
import { on,once } from 'node:events';
import { join } from 'node:path';
import { productRoot,row,transaction } from '../db.js';
import { notice } from '../auth.js';
import { openAI } from './openai.js';

const entry=join(productRoot,'src/room/guest.js');
const limits=['--max-old-space-size=48','--disable-proto=throw','--permission','--allow-fs-read='+entry,
  '--allow-fs-read='+join(productRoot,'package.json'),'--allow-fs-read='+join(productRoot,'node_modules')];
const checked=(db,job)=>row(db,'SELECT * FROM pv.room_inputs($1,$2,$3)',[job.id,job.claim,notice.version]);
function withinBounds(input){
  return Array.isArray(input)&&input.length===2&&input[0].role==='system'&&input[1].role==='user'&&
    input.every(m=>typeof m.content==='string'&&Buffer.byteLength(m.content)<=24000);
}
export async function runNextRoom(pool,{provider=openAI,signal,onMetrics,onClaim,onSpawn}={}){
  const job=await row(pool,'SELECT * FROM pv.claim_room()');if(!job)return false;
  onClaim?.(job.id);
  const start=performance.now(),cancel=new AbortController();let child,exit,watch,timer,measuring=false;
  const abort=()=>cancel.abort();signal?.addEventListener('abort',abort,{once:true});
  if(signal?.aborted)abort();
  let startupMs=0,rss=0,turns=0,phase='admission';
  try{
    const auth=await checked(pool,job);
    if(!auth||cancel.signal.aborted)return true;
    const deadline=+new Date(auth.cutoff)-Date.now();
    if(deadline<=0)return true;
    timer=setTimeout(abort,Math.min(65000,deadline));
    const seats=[auth.options_a,auth.options_b].map(accepted=>({optionCount:auth.option_count,accepted}));
    if(cancel.signal.aborted||!(await checked(pool,job)))return true;
    phase='launch';
    const launch=performance.now();
    child=fork(entry,[],{execArgv:limits,cwd:productRoot,env:{},stdio:['ignore','ignore','ignore','ipc']});
    onSpawn?.(child.pid);
    exit=once(child,'exit').catch(()=>{});
    child.once('exit',abort);child.once('error',abort);
    const messages=on(child,'message',{signal:cancel.signal});
    const send=msg=>new Promise((ok,no)=>child.send(msg,err=>err?no(err):ok()));
    watch=setInterval(async()=>{
      if(measuring||cancel.signal.aborted)return;
      measuring=true;
      try{if(!(await checked(pool,job)))abort();}catch{abort();}finally{measuring=false;}
    },300);
    let ready=false;
    for await(const [msg] of messages){
      if(Number.isSafeInteger(msg.rss)&&msg.rss>0)rss=Math.max(rss,msg.rss);
      if(msg.kind==='ready'&&!ready){
        ready=true;startupMs=performance.now()-launch;rss=msg.rss;
        await send({kind:'init',seats});continue;
      }
      if(msg.kind==='finished'&&turns===4)break;
      phase='dispatch';
      if(!ready||msg.kind!=='turn'||msg.index!==turns||turns>=4||!withinBounds(msg.input))break;
      const dispatch=await transaction(pool,async db=>{
        if(cancel.signal.aborted||!(await checked(db,job)))return null;
        // Retain current authorization until the outbound request is dispatched.
        return provider(msg.input,{signal:cancel.signal});
      });
      if(!dispatch)break;
      phase='reply';
      const text=await dispatch.completion;
      if(cancel.signal.aborted||typeof text!=='string')break;
      await send({kind:'reply',index:turns++,text:text.slice(0,2400)});
    }
  }catch{/* An interrupted private conversation has no public failure channel. */}
  finally{
    clearInterval(watch);clearTimeout(timer);abort();signal?.removeEventListener('abort',abort);
    if(child){if(child.exitCode===null&&!child.signalCode)child.kill('SIGKILL');await exit;}
    await pool.query('SELECT pv.finish_room($1,$2)',[job.id,job.claim]);
    onMetrics?.({startupMs,rss,turns,phase,elapsedMs:performance.now()-start});
  }
  return true;
}
