import { fork } from 'node:child_process';
import { on,once } from 'node:events';
import { join } from 'node:path';
import { productRoot,row } from '../db.js';
import { modelProvider } from '../model-provider.js';
import { receiveOpening } from './opening.js';
import { createGateway } from './gateway.js';
import { roomPolicy as policy,acceptsMessage,outboundInput } from './policy.js';

const entry=join(productRoot,'src/room/guest.js');
const reads=['src/room/guest.js','src/room/policy.js','package.json','node_modules/quickjs-emscripten',
  'node_modules/quickjs-emscripten-core','node_modules/@jitl'];
const limits=['--max-old-space-size=48','--disable-proto=throw','--permission',
  ...reads.map(path=>'--allow-fs-read='+join(productRoot,path))];

export function launchGuest(){
  let launcher,args;
  if(process.platform==='darwin'){
    launcher='/usr/bin/sandbox-exec';
    args=['-p','(version 1)(allow default)(deny network*)',process.execPath];
  }else if(process.platform==='linux'){
    launcher=process.env.NODE_ENV==='production'?'/usr/local/bin/pv-room-node':join(productRoot,'.local/bin/pv-room-node');
    args=[process.execPath];
  }else throw Error('Unsupported room host');
  return fork(entry,[],{execPath:launcher,execArgv:[...args,...limits],cwd:productRoot,env:{},
    stdio:['ignore','ignore','ignore','ipc']});
}

const authorized=(db,job)=>row(db,'SELECT * FROM pv.room_inputs($1,$2,$3)',[job.id,job.claim,modelProvider.consentVersion]);

// The transport receives the same abort signal. The supervisor also bounds its
// own wait so a stalled completion cannot keep a guest or slot alive.
function untilAbort(promise,signal){
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const interrupted=()=>reject(signal.reason);
    signal.addEventListener('abort',interrupted,{once:true});
    Promise.resolve(promise).then(resolve,reject).finally(()=>signal.removeEventListener('abort',interrupted));
  });
}

// One checked-out DB session owns the slot until its guest exits. Every provider
// call is serial in that slot. The authorization locks span transport dispatch.
export async function runNextRoom(pool,{provider=createGateway(),signal,onMetrics,onClaim,onSpawn}={}){
  const db=await pool.connect();
  const cancel=new AbortController();
  let reason='guest_error',broken=false;
  function stop(cause){
    if(!cancel.signal.aborted){reason=cause;cancel.abort();}
  }
  const shutdown=()=>stop('shutdown');
  const disconnected=()=>{broken=true;stop('database_error');};
  db.on('error',disconnected);
  signal?.addEventListener('abort',shutdown,{once:true});
  let job,child,exit,watch,timer,dispatching=false,probing=false;
  let startupMs=0,rss=0,turns=0;
  const start=performance.now();
  try{
    if(signal?.aborted)return false;
    job=await row(db,'SELECT * FROM pv.claim_room_v2()');
    if(!job)return false;
    onClaim?.(job.id);
    if(job.policy!==policy.version){stop('policy');return true;}
    const auth=await authorized(db,job);
    if(!auth){stop('authority');return true;}
    const remaining=+new Date(auth.cutoff)-Date.now();
    if(remaining<=policy.minDispatchMs){stop('deadline');return true;}
    timer=setTimeout(()=>stop('deadline'),Math.min(policy.lifetimeMs,remaining));
    const opening=await receiveOpening(db,job,cancel.signal,remaining);
    if(cancel.signal.aborted)return true;
    const launch=performance.now();
    child=launchGuest();
    exit=once(child,'exit').catch(()=>{});
    child.once('exit',()=>stop('guest_exit'));
    child.once('error',()=>stop('guest_error'));
    onSpawn?.(child.pid);
    const messages=on(child,'message',{signal:cancel.signal});
    const send=msg=>new Promise((ok,no)=>child.send({...msg,policy:policy.version},err=>err?no(err):ok()));
    watch=setInterval(async()=>{
      if(dispatching||probing||cancel.signal.aborted)return;
      probing=true;
      try{if(!(await authorized(db,job)))stop('authority');}catch{disconnected();}finally{probing=false;}
    },300);
    let ready=false;
    const history=[];
    for await(const [msg] of messages){
      if(!ready){
        if(!acceptsMessage(msg,'ready')){stop('protocol');break;}
        ready=true;startupMs=performance.now()-launch;rss=msg.rss;
        const seats=[auth.options_a,auth.options_b].map(accepted=>({optionCount:auth.option_count,accepted}));
        if(opening)seats[1].opening=opening;
        await send({kind:'init',seats});continue;
      }
      if(turns===policy.turns){
        stop(acceptsMessage(msg,'finished')?'completed':'protocol');break;
      }
      if(!acceptsMessage(msg,'turn',turns)){stop('protocol');break;}
      rss=Math.max(rss,msg.rss);
      let dispatch;
      dispatching=true;
      try{
        await db.query('BEGIN');
        const seat=await authorized(db,job);
        if(!seat)stop('authority');
        else if(+new Date(seat.cutoff)-Date.now()<policy.minDispatchMs)stop('deadline');
        if(!cancel.signal.aborted){
          reason='provider_error';
          dispatch=await untilAbort(provider(outboundInput(seat,turns,history,opening),{signal:cancel.signal}),cancel.signal);
        }
        await db.query('COMMIT');
      }catch(error){
        try{await db.query('ROLLBACK');}catch{broken=true;}
        throw error;
      }finally{dispatching=false;}
      if(!dispatch)break;
      const reply=await untilAbort(dispatch.completion,cancel.signal);
      if(cancel.signal.aborted||typeof reply!=='string')break;
      const text=reply.slice(0,policy.maxReplyChars);
      history.push({speaker:turns%2===0?'A':'B',message:text});
      reason='guest_error';
      await send({kind:'reply',index:turns++,text});
    }
  }catch(error){if(!job)throw error;}
  finally{
    clearInterval(watch);clearTimeout(timer);cancel.abort();signal?.removeEventListener('abort',shutdown);
    try{
      if(child){if(child.exitCode===null&&!child.signalCode)child.kill('SIGKILL');await exit;}
      if(job){
        await db.query('SELECT pv.finish_room($1,$2)',[job.id,job.claim]);
        onMetrics?.({startupMs,rss,turns,reason,queueMs:job.queue_ms,elapsedMs:performance.now()-start});
      }
    }catch(error){broken=true;throw error;}
    finally{db.removeListener('error',disconnected);db.release(broken);}
  }
  return true;
}
