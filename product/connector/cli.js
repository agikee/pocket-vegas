import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { linkDevice,agentApi,poll } from './client.js';
import { receiptSink,deliver } from './delivery.js';
import { interpret,perform } from './intents.js';
const file=resolve(process.env.PV_AGENT_FILE||resolve(homedir(),'.config/pocketvegas/agent.json'));
const [cmd,...args]=process.argv.slice(2);
try {
  if(cmd==='pair'){
    process.stderr.write('Paste the one-time pairing code, then press Enter.\n');
    const {createInterface}=await import('node:readline/promises');
    const input=createInterface({input:process.stdin,terminal:false});let code;
    try{for await(const line of input){code=line.trim();break;}}finally{input.close();}
    console.log('Linked '+(await linkDevice(args[0],code,file)).name);
  }else{
    const api=await agentApi(file);
    if(cmd==='serve'){
      const receive=await receiptSink(file);
      let waitMs=500;
      for(;;){
        try{
          const commands=await poll(api);
          const receipts=await deliver(api,receive);
          waitMs=commands+receipts>0?500:Math.min(5000,waitMs*1.5);
        }catch(error){
          if(error.status===401)throw error;
          waitMs=Math.min(30000,Math.max(1000,waitMs*2));
        }
        await delay(waitMs*(0.8+Math.random()*0.4));
      }
    }else if(cmd==='chat'){
      let intent;
      try{intent=interpret(args.join(' '),[]);}catch(error){if(error.message!=='choose_exact_friend')throw error;
        let directory;
        try{directory=await api('/friends');}catch(e){if(e.status!==403)throw e;const {target}=await api('/connector/delegation');directory=target?[target]:[];}
        intent=interpret(args.join(' '),directory);}
      const result=await perform(api,intent,randomUUID());console.log(JSON.stringify(result,null,2));
    }else if(cmd==='mcp'){
      const {serve}=await import('./mcp.js');await serve(api,file);
    }else throw new Error('Use pair ORIGIN, serve, mcp, or chat MESSAGE');
  }
}catch(error){console.error(error.message);process.exitCode=1;}
