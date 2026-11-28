// Test-only worker, mounted exclusively into the isolated qualification project.
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { database,verifyRole } from '/app/src/db.js';
import { runNextRoom } from '/app/src/room/supervisor.js';
import { roomPolicy } from '/app/src/room/policy.js';

if(process.env.PV_OPENAI_API_KEY||process.env.PV_ANTHROPIC_API_KEY||process.env.PV_SYNTHETIC_SOAK!=='1')throw Error('Private synthetic worker required');
const pool=database('room');
await verifyRole(pool,'room');
const lifetime=new AbortController();
process.once('SIGTERM',()=>lifetime.abort());
const record=(event,data)=>console.log(JSON.stringify({event,at:Date.now(),...data}));
async function loop(){
  while(!lifetime.signal.aborted){
    let room,phrase,calls=0;
    const worked=await runNextRoom(pool,{signal:lifetime.signal,
      onClaim:id=>{
        room=id;phrase='pv-private-phrase-'+createHash('sha256').update(id).digest('hex');
        record('claim',{room});
      },
      onSpawn:()=>record('spawn',{room}),
      provider:(input,{signal})=>{
        const turn=calls++;
        const data=JSON.parse(input[1].content);
        const expected=turn%2===0?[1,2]:[2,3];
        const valid=input.length===2&&input[0].role==='system'&&input[1].role==='user'&&
          JSON.stringify(Object.keys(data).sort())==='["conversation","position"]'&&
          JSON.stringify(Object.keys(data.position).sort())==='["accepted","optionCount"]'&&
          JSON.stringify(data.position.accepted)===JSON.stringify(expected)&&
          data.conversation.length===turn&&turn<roomPolicy.turns&&
          data.conversation.every((item,i)=>item.speaker===(i%2===0?'A':'B')&&item.message===phrase);
        if(!valid){record('invalid',{room});throw Error('Unexpected scripted input');}
        record('dispatch',{room,turn});
        const ms=data.position.optionCount===8?70000:data.position.optionCount===7?2500:350;
        return {completion:delay(ms,phrase,{signal})};
      },
      onMetrics:m=>record('end',{room,...m})
    });
    if(!worked)await delay(80);
  }
}
try{await Promise.all(Array.from({length:3},loop));}finally{await pool.end();}
