// Opt-in native host qualification. Claude receives tool instructions from a
// local Messages fixture. Codex executes MCP calls directly on native threads.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {productRoot} from '../src/db.js';
import {enrolled} from './enrolled.js';
import {cleanup} from './harness.js';
import {decideDue} from '../src/worker.js';
import {startHost} from './codex-app-server.js';
import {claudeTool} from './claude-host.js';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';

test('native chats on one pairing see only their own requests and released outcomes',async t=>{
  execFileSync(process.execPath,['bin/build-connector.js'],{cwd:productRoot,stdio:'pipe'});
  const x=await enrolled(t,{intakeSeconds:3600,decisionSeconds:0.1,releaseSeconds:0.15});
  const program=join(productRoot,'.local/connect/pocketvegas.mjs');
  async function pair(owner,host){
    const {id,pairingCode}=await owner.call('/agents','POST',{name:host,host,scopes:['friends','requests','receipts']});
    const dir=join(x.db.dir,id);
    await mkdir(dir);
    const env={PATH:process.env.PATH,LANG:'C.UTF-8',HOME:dir,CODEX_HOME:dir,CLAUDE_CONFIG_DIR:dir};
    const proc=spawn(process.execPath,[program,'setup',host,x.api.origin,id],{cwd:dir,env,stdio:['pipe','ignore','pipe']});
    proc.stderr.resume();
    const done=once(proc,'close');
    proc.stdin.end(pairingCode+'\n');
    assert.equal((await done)[0],0,'native setup '+host);
    const path=join(dir,'.config/pocketvegas/connections',id);
    return {id,dir,env,name:'pocketvegas-'+id.slice(0,12),file:join(path,'agent.json'),program:join(path,'pocketvegas.mjs')};
  }
  const codex=await pair(x.a,'codex'),claude=await pair(x.b,'claude-code');
  await x.b.call('/me/incoming-agent','PUT',{agentId:claude.id});
  await x.a.call('/me/incoming-agent','PUT',{agentId:codex.id});
  const acl='/friends/'+x.f.id+'/access';
  await x.a.call(acl,'PUT',{...(await x.a.call(acl)).outgoing,invite:true});
  const host=await startHost(codex.dir,null,{registeredServer:codex.name});
  cleanup(t,()=>host.close());
  const other=await host.newChat();
  const input={...x.proposal,key:randomUUID()};
  const [a,b]=await Promise.all([host.invoke('create_request',input),other.invoke('create_request',input)]);
  assert.notEqual(a.id,b.id);
  const rows=async chat=>(await chat.invoke('list_requests')).map(r=>r.id);
  assert.deepEqual(await rows(host),[a.id]);assert.deepEqual(await rows(other),[b.id]);
  const withdraw={id:a.id,revision:1,decision:'withdraw'};
  await other.invoke('answer_request',withdraw,'not_found');
  await other.invoke('meeting_status',{id:a.id},'not_found');
  async function answer(id){
    const mcp=new Client({name:'dedicated-receiver',version:'1'});
    await mcp.connect(new StdioClientTransport({command:process.execPath,args:[claude.program,'chat-mcp',claude.file,'--receive',id],stderr:'pipe'}));
    cleanup(t,()=>mcp.close());
    const invoke=async(name,args={})=>{
      const result=await mcp.callTool({name,arguments:args});
      assert.ok(!result.isError,name);
      return JSON.parse(result.content[0].text);
    };
    assert.deepEqual((await invoke('list_requests')).map(r=>r.id),[id]);
    await invoke('answer_request',{id,revision:1,decision:'approve',accepted:[2]});
    return invoke;
  }
  const left=await answer(a.id),right=await answer(b.id);
  await delay(240);assert.equal(await decideDue(x.pools.decision),2);
  for(const [chat,id] of [[host,a.id],[other,b.id]]){
    const receipts=await chat.invoke('receipts');assert.deepEqual(receipts.map(r=>r.id),[id]);
    assert.equal(receipts[0].option,2);
  }
  assert.equal((await left('receipt',{id:a.id})).option,2);
  assert.equal((await right('receipt',{id:b.id})).option,2);
  await other.invoke('receipt',{id:a.id},'not_found');
  const c1=randomUUID(),c2=randomUUID();
  const invoke=(thread,tool,args={},err=false)=>claudeTool(claude.dir,claude.env,claude.name,tool,args,err,undefined,thread);
  const mine=await invoke(c1,'create_request',input);
  assert.deepEqual((await invoke(c1,'list_requests')).map(r=>r.id),[mine.id]);
  assert.deepEqual(await invoke(c2,'list_requests'),[]);
  await invoke(c2,'answer_request',{...withdraw,id:mine.id},'not_found');
  assert.deepEqual((await x.a.call('/receipts')).map(r=>r.id).sort(),[a.id,b.id].sort());
});
