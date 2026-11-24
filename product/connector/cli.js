import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { linkDevice,agentApi,poll } from './client.js';
import { receiptSink,deliver } from './delivery.js';
import { interpret,perform } from './intents.js';
let file=resolve(process.env.PV_AGENT_FILE||resolve(homedir(),'.config/pocketvegas/agent.json'));
const [cmd,...args]=process.argv.slice(2);
try {
  async function readCode(){
    process.stderr.write('Paste the one-time PocketVegas pairing code, then press Enter.\n');
    const {createInterface}=await import('node:readline/promises');
    const {Writable}=await import('node:stream');
    const terminal=Boolean(process.stdin.isTTY);
    const output=terminal?new Writable({write(_chunk,_encoding,next){next();}}):undefined;
    const input=createInterface({input:process.stdin,terminal,output});
    try{for await(const line of input)return line.trim();}finally{input.close();if(terminal)process.stderr.write('\n');}
    throw Error('A pairing code is required');
  }
  if(cmd==='setup'){
    const {setup}=await import('./setup.js');
    await setup(args[0],args[1],args[2],fileURLToPath(import.meta.url),readCode);
  }else if(cmd==='pair'){
    console.log('Linked '+(await linkDevice(args[0],await readCode(),file)).name);
  }else{
    if(cmd==='host-mcp')file=resolve(args[0]);
    if(cmd==='desktop-extension'){
      const {ensureDevice}=await import('./setup.js');
      file=(await ensureDevice('claude-desktop',process.env.PV_ORIGIN,process.env.PV_AGENT_ID,()=>process.env.PV_PAIRING_CODE)).file;
      delete process.env.PV_PAIRING_CODE;
    }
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
    }else if(['mcp','host-mcp','desktop-extension'].includes(cmd)){
      const {serve}=await import('./mcp.js');await serve(api,file);
    }else throw new Error('Use pair ORIGIN, serve, mcp, or chat MESSAGE');
  }
}catch(error){console.error(error.message);process.exitCode=1;}
