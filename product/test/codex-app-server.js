// Start an isolated Codex profile and invoke its registered MCP tools through
// the app-server protocol. This exercises the host without a model inference.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const connector=fileURLToPath(new URL('../connector/cli.js',import.meta.url));

export async function startHost(dir,file,{caFile,registeredServer,onElicitation,approvalPolicy='never'}={}){
 await mkdir(dir,{mode:0o700,recursive:true});
 const config=['[mcp_servers.pocketvegas]','command = '+JSON.stringify(process.execPath),
   'args = ['+JSON.stringify(connector)+', "mcp"]','[mcp_servers.pocketvegas.env]',
   'PV_AGENT_FILE = '+JSON.stringify(file)];
 if(caFile)config.push('NODE_EXTRA_CA_CERTS = '+JSON.stringify(caFile));
 if(!registeredServer)await writeFile(join(dir,'config.toml'),config.join('\n')+'\n',{mode:0o600});
 const proc=spawn('codex',['app-server','--listen','stdio://'],{cwd:dir,
   env:{PATH:process.env.PATH,HOME:dir,CODEX_HOME:dir,LANG:'C.UTF-8'},
   stdio:['pipe','pipe','ignore']});
 const ended=once(proc,'close').catch(()=>{});
 const pending=new Map();let seq=0;
 const failAll=()=>{for(const call of pending.values())call.no(Error('Codex host disconnected'));pending.clear();};
 proc.on('error',failAll);proc.stdin.on('error',failAll);proc.on('close',failAll);
 const close=async()=>{proc.stdin.end();proc.kill();await ended;};
 createInterface({input:proc.stdout}).on('line',line=>{
   let msg;try{msg=JSON.parse(line);}catch{return;}
   if(msg.method==='mcpServer/elicitation/request' && msg.id!==undefined){
     const result=onElicitation?.(msg.params)??{action:'decline',content:null,_meta:null};
     proc.stdin.write(JSON.stringify({id:msg.id,result})+'\n');return;
   }
   const call=pending.get(msg.id);if(!call)return;
   pending.delete(msg.id);
   if(msg.error)call.no(Error('Codex protocol error '+msg.error.code));else call.ok(msg.result);
 });
 const rpc=(method,params)=>new Promise((resolve,reject)=>{
   if(proc.exitCode!==null||proc.signalCode||proc.stdin.destroyed){reject(Error('Codex host stopped'));return;}
   const id=++seq,timer=setTimeout(()=>{pending.delete(id);reject(Error('Codex timed out on '+method));},25000);
   pending.set(id,{ok:value=>{clearTimeout(timer);resolve(value);},no:err=>{clearTimeout(timer);reject(err);}});
   proc.stdin.write(JSON.stringify({id,method,params})+'\n');
 });
 try{
   await rpc('initialize',{clientInfo:{name:'pocketvegas_qualification',version:'1.0.0'},capabilities:{experimentalApi:true}});
   proc.stdin.write(JSON.stringify({method:'initialized',params:{}})+'\n');
   const newChat=async()=>{
    const {thread}=await rpc('thread/start',{cwd:dir,ephemeral:true,sandbox:'read-only',approvalPolicy});
    return {id:thread.id,invoke:async(tool,args={},expectedError=false,server=registeredServer||'pocketvegas')=>{
     const r=await rpc('mcpServer/tool/call',{threadId:thread.id,server,tool,arguments:args});
     if(expectedError){assert.ok(r.isError);assert.equal(r.content[0].text,expectedError===true?'unauthenticated':expectedError);return;}
     assert.ok(!r.isError,'Codex MCP tool failed: '+tool);
     return JSON.parse(r.content[0].text);
    }};
   };
   return {close,newChat,...await newChat()};
 }catch(error){await close();throw error;}
}
