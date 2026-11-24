// Qualify the external host over its own app-server protocol, with two private
// profiles and ephemeral threads. No LLM inference or personal account is used.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { enrolled } from './enrolled.js';
import { linkDevice } from '../connector/client.js';
import { productRoot } from '../src/db.js';
import { decide } from '../src/worker.js';
import { runNextRoom } from '../src/room/supervisor.js';

const hooks=[],t={after(fn){hooks.push(fn);}};
async function host(dir,file){
 await mkdir(dir,{mode:0o700});
 const config='[mcp_servers.pocketvegas]\ncommand = '+JSON.stringify(process.execPath)+'\nargs = ['+JSON.stringify(join(productRoot,'connector/cli.js'))+', "mcp"]\n[mcp_servers.pocketvegas.env]\nPV_AGENT_FILE = '+JSON.stringify(file)+'\n';
 await writeFile(join(dir,'config.toml'),config,{mode:0o600});
 const proc=spawn('codex',['app-server','--listen','stdio://'],{cwd:dir,env:{PATH:process.env.PATH,HOME:process.env.HOME,CODEX_HOME:dir,LANG:'en_US.UTF-8'},stdio:['pipe','pipe','ignore']});
 const ended=once(proc,'exit').catch(()=>{});hooks.push(async()=>{proc.kill();await ended;});
 const pending=new Map();let seq=0;
 const lines=createInterface({input:proc.stdout});lines.on('line',line=>{
   let msg;try{msg=JSON.parse(line);}catch{return;}
   if(msg.id==null||!pending.has(msg.id))return;
   const {ok,no}=pending.get(msg.id);pending.delete(msg.id);
   if(msg.error)no(Error('Codex '+msg.error.code+': '+msg.error.message));else ok(msg.result);
 });
 const rpc=(method,params)=>new Promise((resolve,reject)=>{
   const id=++seq,timer=setTimeout(()=>{pending.delete(id);reject(Error('Codex timed out on '+method));},25000);
   pending.set(id,{ok:value=>{clearTimeout(timer);resolve(value);},no:err=>{clearTimeout(timer);reject(err);}});
   proc.stdin.write(JSON.stringify({id,method,params})+'\n');
 });
 await rpc('initialize',{clientInfo:{name:'pocketvegas_qualification',version:'1.0.0'},capabilities:{experimentalApi:true}});
 proc.stdin.write(JSON.stringify({method:'initialized',params:{}})+'\n');
 const {thread}=await rpc('thread/start',{cwd:dir,ephemeral:true,sandbox:'read-only',approvalPolicy:'never'});
 const invoke=async(tool,args={})=>{
   const r=await rpc('mcpServer/tool/call',{threadId:thread.id,server:'pocketvegas',tool,arguments:args});
   assert.ok(!r.isError,'MCP call '+tool+' succeeded in Codex');
   return JSON.parse(r.content[0].text);
 };
 return {invoke};
}
try{
 const x=await enrolled(t,{intakeSeconds:300,decisionSeconds:5,releaseSeconds:5.3});
 const hosts=[],ids=[];
 for(const [i,c] of [x.a,x.b].entries()){
   const pending=await c.call('/agents','POST',{name:'Codex '+i,scopes:['friends','requests','receipts']});
   const file=join(x.db.dir,'host-'+i+'.json');await linkDevice(x.api.origin,pending.pairingCode,file);ids.push(pending.id);
   const h=await host(join(x.db.dir,'codex-'+i),file);hosts.push(h);
   assert.equal((await h.invoke('delegation')).id,pending.id);
 }
 const {id}=await hosts[0].invoke('create_request',{key:randomUUID(),...x.proposal});
 const incoming=await hosts[1].invoke('list_requests');
 assert.equal(incoming.find(r=>r.id===id).direction,'received');
 await hosts[1].invoke('answer_request',{id,revision:1,decision:'approve',accepted:[1,2]});
 await runNextRoom(x.pools.room,{provider:()=>({completion:Promise.resolve('Reviewed')})});
 const {rows:[when]}=await x.pools.admin.query('SELECT release_at FROM pv.requests WHERE id=$1',[id]);
 await delay(Math.max(0,+when.release_at-Date.now()+25));await decide(x.pools.decision);
 for(const h of hosts){const [r]=await h.invoke('receipts');assert.equal(r.id,id);assert.equal(r.option,2);}
 console.log('Two independent Codex app-server hosts paired, requested, approved and retrieved the same result through MCP.');
}finally{for(const f of hooks.reverse())await f();}
