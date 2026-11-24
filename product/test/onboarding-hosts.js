// Qualify the packaged download from a clean owner profile on local or private HTTPS staging.
import { spawn,execFile } from 'node:child_process';
import { mkdtemp,mkdir,readFile,rm,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { client } from './harness.js';
import { enrolled } from './enrolled.js';
import { startHost } from './codex-app-server.js';
import { extensionClient } from './desktop-extension.js';
import { antigravityStatus } from './antigravity-host.js';
import { claudeTool } from './claude-host.js';
import { decide } from '../src/worker.js';
import { agentApi } from '../connector/client.js';
import { chatIdentity } from '../connector/chat-identity.js';
import { createChatBinding } from '../connector/conversation.js';

const root=await mkdtemp(join(tmpdir(),'pv-host-check-')),cleanup=[];
const exec=promisify(execFile);
function run(cmd,args,env,cwd,input){
  return new Promise((resolve,reject)=>{
    const child=spawn(cmd,args,{env,cwd,stdio:['pipe','pipe','pipe']});
    let output='';child.stdout.on('data',s=>output+=s);child.stderr.resume();
    child.once('error',reject);child.once('close',code=>code===0?resolve(output):reject(Error(cmd+' failed with code '+code)));
    child.stdin.on('error',()=>{});child.stdin.end(input?input+'\n':undefined);
  });
}
try{
  let origin=process.env.PV_QUALIFICATION_ORIGIN,x;
  if(!origin){x=await enrolled({after:fn=>cleanup.push(fn)},{intakeSeconds:300,decisionSeconds:6,releaseSeconds:7});origin=x.api.origin;}
  assert.ok(/^https?:\/\/127\.0\.0\.1:\d+$/.test(origin));
  const script=join(root,'pocketvegas.mjs'),download=await fetch(origin+'/connect/pocketvegas.mjs');
  assert.equal(download.status,200);await writeFile(script,new Uint8Array(await download.arrayBuffer()));
  const connections=[];
  for(const host of ['codex','claude-code','antigravity',...(process.platform==='darwin'?['claude-desktop']:[])]){
    const start=performance.now(),profile=join(root,host);await mkdir(profile);
    const who=client(origin),owner=await who.signup('Onboarding '+host);
    let agent=await who.call('/agents','POST',{name:'My '+host,host,scopes:['friends','requests','receipts']});
    const env={HOME:profile,CODEX_HOME:profile,CLAUDE_CONFIG_DIR:profile,PATH:process.env.PATH,LANG:'C.UTF-8',
      ...(process.env.NODE_EXTRA_CA_CERTS?{NODE_EXTRA_CA_CERTS:process.env.NODE_EXTRA_CA_CERTS}:{})};
    const args=[script,'setup',host,origin,agent.id],name='pocketvegas-'+agent.id.slice(0,12);
    const old=agent.pairingCode;
    agent=await who.call('/agents/'+agent.id+'/pairing','POST',{revision:agent.revision});
    await assert.rejects(run(process.execPath,args,env,profile,old));
    await run(process.execPath,args,env,profile,agent.pairingCode);
    await run(process.execPath,args,env,profile);
    assert.equal((await who.call('/agents'))[0].verifiedAt,null);
    const revoke=async()=>{const registered=(await who.call('/agents'))[0];await who.call('/agents/'+registered.id,'DELETE',{revision:registered.revision});};
    let invoke,thread;
    if(host==='codex'){
      const registered=await startHost(profile,null,{registeredServer:name});cleanup.push(registered.close);invoke=registered.invoke;thread=registered.id;
    }else if(host==='claude-code'){
      thread=randomUUID();
      invoke=(tool,data,revoked)=>claudeTool(profile,env,name,tool,data,revoked,undefined,thread);
    }
    if(invoke){
      assert.equal((await invoke('connection_status')).id,agent.id);assert.ok((await who.call('/agents'))[0].verifiedAt);
      console.log(host+' verified through the real host in '+((performance.now()-start)/1000).toFixed(1)+' s');
      connections.push({invoke,who,owner,revoke,thread,id:agent.id,file:join(profile,'.config/pocketvegas/connections',agent.id,'agent.json')});
    }else{
      if(host==='antigravity'){
        const list=await exec('agy',['mcp','list'],{env,cwd:profile});assert.ok(list.stdout.includes(name));
        await antigravityStatus(profile,env,agent.id);assert.ok((await who.call('/agents'))[0].verifiedAt);
        console.log('antigravity verified through the real host in '+((performance.now()-start)/1000).toFixed(1)+' s');await revoke();await antigravityStatus(profile,env,agent.id,true);continue;
      }else{
        const settings=JSON.parse(await readFile(join(profile,'Library/Application Support/Claude/claude_desktop_config.json')));
        assert.ok(settings.mcpServers[name]);
        await revoke();
        const separate=await who.call('/agents','POST',{name:'Desktop extension',host,scopes:[]});
        const extension=await extensionClient(origin,profile,env,separate);cleanup.push(extension.close);
        assert.equal((await extension.invoke()).id,separate.id);
        await revoke();assert.equal((await extension.invoke()).error,'unauthenticated');
      }
      console.log(host+' clean registration confirmed in '+((performance.now()-start)/1000).toFixed(1)+' s; in-host call unverified');
    }
  }
  const [b,a]=connections; // Claude initiates; a trusted launcher enrolls the specific Codex thread.
  await b.who.call('/me/incoming-agent','PUT',{agentId:b.id});
  const friend=await a.invoke('friend_request',{shareCode:b.owner.shareCode});
  await b.invoke('answer_friend',{id:friend.id,revision:1,decision:'accepted'});
  await b.who.call('/friends/'+friend.id+'/access','PUT',{revision:1,invite:true});
  const proposal=randomUUID();
  const {id}=await a.invoke('create_request',{friend:friend.id,key:randomUUID(),proposal,optionCount:3,accepted:[2,3]});
  assert.deepEqual(await b.invoke('list_requests'),[]);
  const paired=await agentApi(b.file),identity=await chatIdentity(paired,b.file);
  const namespace=await identity('list_requests',{mcpReq:{_meta:{threadId:b.thread}}});
  await createChatBinding(paired,b.file,namespace).bindIncoming(id,'request');
  await b.invoke('answer_request',{id,revision:1,accepted:[1,2],decision:'approve'});
  if(x){await delay(7100);await decide(x.pools.decision);}
  else{await delay(66000);}
  const results=await Promise.all([a.invoke('receipt',{id}),b.invoke('receipt',{id})]);
  for(const record of results){assert.equal(record.id,id);assert.equal(record.proposal,proposal);assert.equal(record.option,2);assert.equal(record.outcome,'agreed');}
  for(const connection of connections){await connection.revoke();await connection.invoke('connection_status',{},true);}
  console.log('Codex and Claude Code received the matching authorized option and receipt ID.');
}finally{for(const f of cleanup.reverse())await f();await rm(root,{recursive:true,force:true});}
