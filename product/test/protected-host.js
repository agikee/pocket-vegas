// Opt-in Linux qualification with real bubblewrap and the shipped connector.
// Uses two scripted MCP host clients, an isolated HOME and a loopback service.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import test from 'node:test';

async function hostFixture({host,id,files,login}){
  const assert=require('node:assert/strict'),fs=require('node:fs');
  const {spawn}=require('node:child_process'),{once}=require('node:events');
  const {createInterface}=require('node:readline');
  assert.equal(process.env.HOME,'/user');
  assert.equal(process.cwd(),'/work');
  assert.equal(process.env.PV_PRIVATE_PROBE,undefined);
  assert.equal(fs.readFileSync('/user/'+login,'utf8'),'synthetic native login');
  for(const file of files)assert.throws(()=>fs.openSync(file,'r'),e=>['ENOENT','EACCES','EPERM','ENOTDIR'].includes(e.code));

  const relay=spawn('/pv/node',['/pv/run/relay.cjs'],{stdio:['pipe','pipe','inherit']});
  const lines=createInterface({input:relay.stdout})[Symbol.asyncIterator]();
  const send=value=>relay.stdin.write(JSON.stringify({jsonrpc:'2.0',...value})+'\n');
  const rpc=async(id,method,params)=>{
    send({id,method,params});
    while(true){
      const {done,value}=await lines.next();
      if(done)throw Error('The protected connector closed before responding');
      const reply=JSON.parse(value);
      if(reply.id===id){
        assert.equal(reply.error,undefined);assert.ok(reply.result);return reply.result;
      }
    }
  };
  try{
    await rpc(1,'initialize',{protocolVersion:'2025-11-25',clientInfo:{name:'qualification',version:'1'},capabilities:{}});
    send({method:'notifications/initialized'});
    const status=await rpc(2,'tools/call',{name:'connection_status',arguments:{}});
    assert.equal(JSON.parse(status.content[0].text).id,id);
    const thread='32222b42-4166-4422-861b-c291d8f40d06';
    const use='synthetic-tool-use';
    const meta=host==='codex'?{threadId:thread}:{'claudecode/toolUseId':use};
    if(host==='claude-code'){
      const hook=spawn('/pv/node',['/pv/run/relay.cjs','hook'],{stdio:['pipe','ignore','inherit']});
      const ended=once(hook,'exit');
      hook.stdin.end(JSON.stringify({hook_event_name:'PreToolUse',tool_name:'mcp__pocketvegas-'+id.slice(0,12)+'__create_request',
        session_id:thread,tool_use_id:use}));
      assert.equal((await ended)[0],0);
    }
    const created=await rpc(3,'tools/call',{name:'create_request',_meta:meta,arguments:{
      key:'c63fba65-e416-4171-80cd-f4eaec28c434',friend:'b4d1c47a-a6fe-48a6-aa8e-b80d3515b3e6',
      proposal:'21b57dd5-bc25-44fa-bd30-6f0001ec1ace',optionCount:2,accepted:[1]}});
    assert.ok(!created.isError,created.content[0].text);
    assert.ok(JSON.parse(created.content[0].text).id);
  }finally{relay.kill();}
}

test('protected Linux launchers keep owner files outside the host, relay MCP and initialize separate chat bindings',{timeout:60000},async t=>{
  assert.equal(process.platform,'linux');
  const bundle=resolve(process.env.PV_TEST_CONNECTOR||'.local/connect/pocketvegas.mjs');
  const dir=await mkdtemp(join(tmpdir(),'pv-boundary-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const home=join(dir,'owner'),bin=join(dir,'bin'),id=randomUUID(),token=randomBytes(32).toString('base64url');
  const device=join(home,'.config/pocketvegas/connections',id,'agent.json');
  const sibling=join(home,'.config/pocketvegas','other-chat-receipt.json');
  const bindings=[],unexpected=[];let attestations=0;
  const service=createServer(async(req,res)=>{
    const body=[];for await(const part of req)body.push(part);
    const input=body.length?JSON.parse(Buffer.concat(body)):null;
    const path=req.url.replace('/api/v1','');
    let value;
    if(req.headers.authorization!=='Bearer '+token){res.writeHead(401);res.end('{}');return;}
    if(path==='/connector/delegation')value={};
    else if(path==='/notice')value={mode:'full'};
    else if(path==='/connector/status')value={id,name:'Protected fixture'};
    else if(path==='/connector/deliveries')value=[];
    else if(path==='/connector/isolation'&&req.method==='PUT'){if(input.verified)attestations++;value={verified:true};}
    else if(path==='/connector/conversations/start'&&req.method==='POST'){
      bindings.push(input.binding);
      value={id:randomUUID(),token:'pvr_'+randomBytes(32).toString('base64url'),expiresAt:new Date(Date.now()+60000).toISOString()};
    }else{unexpected.push(path);res.writeHead(404);res.end('{}');return;}
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(value));
  });
  service.listen(0,'127.0.0.1');await once(service,'listening');
  t.after(()=>{service.closeAllConnections();return new Promise(r=>service.close(r));});
  const origin='http://127.0.0.1:'+service.address().port;
  await mkdir(join(home,'.config/pocketvegas/connections',id),{mode:0o700,recursive:true});
  await writeFile(device,JSON.stringify({origin,agentId:id,token}),{mode:0o600});
  await writeFile(sibling,'separate synthetic chat record',{mode:0o600});
  await mkdir(bin,{mode:0o700});
  for(const [host,command,loginDir,filename] of [['codex','codex','.codex','auth.json'],['claude-code','claude','.claude','.credentials.json']]){
    await mkdir(join(home,loginDir),{mode:0o700});await writeFile(join(home,loginDir,filename),'synthetic native login',{mode:0o600});
    const params={host,id,files:[device,sibling],login:loginDir+'/'+filename};
    await writeFile(join(bin,command),'#!/pv/node\n('+hostFixture.toString()+')('+JSON.stringify(params)+').catch(e=>{console.error(e.message);process.exit(1)})\n',{mode:0o755});
    for(let run=0;run<2;run++){
      const child=spawn(process.execPath,[bundle,'protected-chat',host,origin,id],{
        env:{HOME:home,PATH:bin+':'+process.env.PATH,PV_PRIVATE_PROBE:'synthetic',LANG:'C'},stdio:['ignore','pipe','pipe'],timeout:12000});
      let stderr='';child.stderr.on('data',b=>{stderr+=b;});child.stdout.resume();
      const [code,signal]=await once(child,'exit');
      assert.equal(code,0,'Launcher exited '+(signal||code)+': '+stderr);
    }
  }
  assert.equal(bindings.length,4);
  assert.equal(new Set(bindings).size,4,'A new launcher salts the same native thread and input afresh');
  assert.equal(attestations,4);
  assert.deepEqual(unexpected,[]);
});
