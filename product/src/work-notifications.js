// Snapshot the generation before reading a queue. A commit during that read
// then wakes the waiter even when the notification precedes the wait itself.
import { setTimeout as delay } from 'node:timers/promises';

export function workNotifications(pool,role,signal){
  const channel=role==='room'?'pv_room_work':'pv_decision_work';
  let generation=0;
  const waiting=new Set();
  function notify(){
    generation++;
    for(const wake of waiting)wake();
  }
  function wait(before,ms){
    if(signal.aborted || before!==generation)return Promise.resolve();
    return new Promise(resolve=>{
      function done(){clearTimeout(timer);waiting.delete(done);resolve();}
      const timer=setTimeout(done,ms);
      waiting.add(done);
    });
  }
  async function listen(){
    signal.addEventListener('abort',notify,{once:true});
    let retryMs=250;
    try{
      while(!signal.aborted){
        let client;
        const disconnected=Promise.withResolvers();
        const lost=()=>disconnected.resolve();
        signal.addEventListener('abort',lost,{once:true});
        try{
          client=await pool.connect();
          client.on('error',lost);client.on('end',lost);client.on('notification',notify);
          if(signal.aborted)break;
          await client.query('LISTEN '+channel);
          retryMs=250;notify();
          await disconnected.promise;
        }catch{ /* The fallback timer also drains work while LISTEN reconnects. */ }
        finally{
          signal.removeEventListener('abort',lost);
          if(client){
            client.removeListener('error',lost);client.removeListener('end',lost);client.removeListener('notification',notify);
            client.release(true);
          }
        }
        if(!signal.aborted)await delay(retryMs,null,{signal}).catch(()=>{});
        retryMs=Math.min(5000,2*retryMs);
      }
    }finally{signal.removeEventListener('abort',notify);notify();}
  }
  return {get generation(){return generation;},notify,wait,listen};
}
