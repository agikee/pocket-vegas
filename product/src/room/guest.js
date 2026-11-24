// Trusted guest code. A context reads the peer's previous message before
// requesting its next turn. The supervisor independently builds model input.
import { getQuickJS } from 'quickjs-emscripten';
import { roomPolicy as policy } from './policy.js';
if(!process.send)process.exit(1);
process.once('disconnect',()=>process.exit(0));
const Q=await getQuickJS(),runtime=Q.newRuntime();
runtime.setMemoryLimit(8*1024*1024);
runtime.setMaxStackSize(128*1024);
const contexts=[runtime.newContext(),runtime.newContext()];
let deadline,turn=0,started=false;
runtime.setInterruptHandler(()=>Date.now()>deadline);
setTimeout(()=>process.exit(1),policy.lifetimeMs);
function evaluate(ctx,source){
  deadline=Date.now()+150;
  const result=ctx.evalCode(source);
  if(result.error){result.error.dispose();throw Error();}
  try{return ctx.dump(result.value);}finally{result.value.dispose();}
}
function put(ctx,key,value){
  const handle=ctx.newString(JSON.stringify(value));
  try{ctx.setProp(ctx.global,key,handle);}finally{handle.dispose();}
}
function send(kind,fields={},done){
  process.send({kind,policy:policy.version,rss:process.memoryUsage().rss,...fields},done);
}
function speak(){
  const index=evaluate(contexts[turn%2],'history.length');
  send('turn',{index});
}
process.on('message',msg=>{
  try{
    if(msg.policy!==policy.version)throw Error();
    if(msg.kind==='init'&&!started){
      started=true;
      contexts.forEach((ctx,i)=>{
        if(!evaluate(ctx,"['process','require','fetch','XMLHttpRequest','WebSocket','Deno','Bun','std','os'].every(k=>typeof globalThis[k]==='undefined')"))throw Error();
        put(ctx,'privateContext',msg.seats[i]);
        evaluate(ctx,'globalThis.history=[]; 0');
      });
      speak();return;
    }
    if(!started||msg.kind!=='reply'||msg.index!==turn||typeof msg.text!=='string'||msg.text.length>policy.maxReplyChars)throw Error();
    for(const ctx of contexts){
      put(ctx,'last',{speaker:turn%2===0?'A':'B',message:msg.text});
      evaluate(ctx,'history.push(JSON.parse(last)); 0');
    }
    if(++turn<policy.turns){speak();return;}
    for(const ctx of contexts)ctx.dispose();
    runtime.dispose();
    send('finished',{},()=>process.exit(0));
  }catch{process.exit(1);}
});
send('ready');
