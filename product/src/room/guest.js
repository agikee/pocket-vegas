// This process receives a single room by IPC. All model-visible state lives in
// two fresh, import-free JavaScript contexts in a bounded WebAssembly runtime.
import { getQuickJS } from 'quickjs-emscripten';
if(!process.send)process.exit(1);
process.once('disconnect',()=>process.exit(0));
const Q=await getQuickJS(),runtime=Q.newRuntime();
runtime.setMemoryLimit(8*1024*1024);runtime.setMaxStackSize(128*1024);
const contexts=[runtime.newContext(),runtime.newContext()];
let deadline=Date.now()+300,turn=0,started=false;
runtime.setInterruptHandler(()=>Date.now()>deadline);
const timeout=setTimeout(()=>process.exit(0),65000);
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
function speak(){
  const seat=turn%2,ctx=contexts[seat];
  const input=evaluate(ctx,`[
    {role:'system',content:'Discuss which numbered option both agents accept. Use only the supplied option numbers.'},
    {role:'user',content:JSON.stringify({position:JSON.parse(privateContext),conversation:history})}
  ]`);
  process.send({kind:'turn',index:turn,input,rss:process.memoryUsage().rss});
}
process.on('message',msg=>{
  try{
    if(msg.kind==='init'&&!started){
      started=true;
      contexts.forEach((ctx,i)=>{
        if(!evaluate(ctx,"['process','require','fetch','XMLHttpRequest','WebSocket','Deno','Bun','std','os'].every(k=>typeof globalThis[k]==='undefined')"))throw Error();
        put(ctx,'privateContext',msg.seats[i]);evaluate(ctx,'globalThis.history=[]; 0');
      });speak();return;
    }
    if(!started||msg.kind!=='reply'||msg.index!==turn||typeof msg.text!=='string'||msg.text.length>2400)throw Error();
    for(const ctx of contexts){put(ctx,'last',{speaker:turn%2===0?'A':'B',message:msg.text});evaluate(ctx,'history.push(JSON.parse(last)); 0');}
    if(++turn<4){speak();return;}
    clearTimeout(timeout);
    for(const c of contexts)c.dispose();runtime.dispose();
    process.send({kind:'finished',rss:process.memoryUsage().rss},()=>process.exit(0));
  }catch{process.exit(1);}
});
process.send({kind:'ready',rss:process.memoryUsage().rss});
