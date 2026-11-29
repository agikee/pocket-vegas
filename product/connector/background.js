import { setTimeout as delay } from 'node:timers/promises';

// A sender or receiver with active work checks again promptly. An idle MCP
// process backs off with jitter, including when the service is unreachable.
export async function background(work,{ref=true,signal}={}){
  let wait=500;
  while(!signal?.aborted){
    try{
      wait=await work()?500:Math.min(wait*2,16000);
    }catch(error){
      if(error.status===401)return;
      wait=Math.min(wait*2,16000);
    }
    await delay(wait*(0.9+Math.random()*0.2),null,{ref,signal}).catch(()=>{});
  }
}
