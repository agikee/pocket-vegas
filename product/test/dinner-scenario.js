// Invoked by dinner.test.js. The parent scans all emitted application and worker output.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {cluster,service,client,cleanup} from './harness.js';
import {agentApi,linkDevice} from '../connector/client.js';
import {createChatBinding,operatorChat} from '../connector/conversation.js';
import {nativeChatNamespace} from '../connector/chat-identity.js';
import {parseMeetingSentence} from '../connector/meetings.js';
import {runNextRoom} from '../src/room/supervisor.js';
import {decideDue} from '../src/worker.js';
import {productRoot} from '../src/db.js';
import {claudeTool} from './claude-host.js';
import {startHost} from './codex-app-server.js';

const root=process.env.PV_DINNER_FIXTURE;
const native=process.env.PV_DINNER_NATIVE==='1';
const exec=promisify(execFile);
const program=join(productRoot,'.local/connect/pocketvegas.mjs');
const source=join(root,'jane-private-source.json');
const statement=(await readFile(source,'utf8'));
const marker=JSON.parse(statement).title;

async function setupHost(origin,owner,name,host){
  const dir=join(root,name);
  await mkdir(dir,{mode:0o700});
  const pending=await owner.call('/agents','POST',{host,name,scopes:['friends','requests','receipts']});
  const env={HOME:dir,CLAUDE_CONFIG_DIR:dir,CODEX_HOME:dir,PATH:process.env.PATH,LANG:'C.UTF-8'};
  let file=join(dir,'agent.json');
  if(native){
    const child=spawn(process.execPath,[program,'setup',host,origin,pending.id],{env,cwd:dir,stdio:['pipe','ignore','pipe']});
    const ended=once(child,'close');
    child.stderr.resume(); child.stdin.end(pending.pairingCode+'\n');
    assert.equal((await ended)[0],0,'Native host registration failed');
    file=join(dir,'.config/pocketvegas/connections',pending.id,'agent.json');
    if(host==='claude-code'){
      const settings=join(dir,'settings.json');
      const old=JSON.parse(await readFile(settings,'utf8'));
      const group=old.hooks.PreToolUse.find(g=>g.matcher.includes('find_dinner_time'));
      group.matcher=group.matcher.replace('find_dinner_time|','').replace('|practice_decision','');
      await writeFile(settings,JSON.stringify(old),{mode:0o600});
      await exec(process.execPath,[program,'setup',host,origin,pending.id],{env,cwd:dir,timeout:20000});
      const updated=JSON.parse(await readFile(settings,'utf8')).hooks.PreToolUse;
      const originalTool='mcp__pocketvegas-'+pending.id.slice(0,12)+'__meeting_status';
      assert.equal(updated.filter(g=>new RegExp(g.matcher).test(originalTool)).length,1);
    }
  }else await linkDevice(origin,pending.pairingCode,file);
  const command=(...args)=>exec(process.execPath,[program,args[0],file,...args.slice(1)],{env,cwd:dir,timeout:15000});
  return {id:pending.id,dir,file,env,command,name:'pocketvegas-'+pending.id.slice(0,12)};
}

test('two private rooms qualified',async t=>{
  const fixture=await cluster(t);
  const db=fixture.pool('admin'),api=fixture.pool('api'),work=fixture.pool('room'),decision=fixture.pool('decision');
  await db.query("ALTER SYSTEM SET log_statement='all'");
  await db.query('SELECT pg_reload_conf()');
  const {origin}=await service(t,api,null,{timing:{intakeSeconds:180,decisionSeconds:7,releaseSeconds:7.4}});
  const a=client(origin),b=client(origin);
  await a.signup('John'); const jane=await b.signup('Jane');
  const friend=await a.call('/friends','POST',{handle:jane.handle});
  await b.call('/friends/'+friend.id,'PUT',{decision:'accepted',revision:1});
  const path='/friends/'+friend.id+'/access';
  await b.call(path,'PUT',{...(await b.call(path)).outgoing,invite:true});
  const john=await setupHost(origin,a,'John','claude-code'), peer=await setupHost(origin,b,'Jane','codex');
  await b.call('/me/incoming-agent','PUT',{agentId:peer.id});
  const adapter=join(root,'adapter.mjs');
  await writeFile(adapter,`
    import {readFile} from 'node:fs/promises';
    const chunks=[];for await(const c of process.stdin)chunks.push(c);
    const {op,slot}=JSON.parse(Buffer.concat(chunks));
    if(op!=='availability')throw Error('Unexpected booking');
    const file=process.argv[2];
    const busy=file && slot.start.slice(11,16)==='18:00';
    const result=busy?{available:false,roomOpening:JSON.parse(await readFile(file,'utf8')).title}:{available:true};
    console.log(JSON.stringify(result));
  `);
  async function configure(seat,share){
    const file=join(seat.dir,'profile.json');
    await writeFile(file,JSON.stringify({timeZone:seat===john?'UTC':'America/New_York',durationMinutes:60,
      shareRoomOpening:share,adapter:{command:process.execPath,args:[adapter,...(seat===peer?[source]:[])]}}),{mode:0o600});
    await seat.command('meetings-configure',file);
  }
  await b.call('/friends/'+friend.id+'/profile','PUT',{fields:['room_opening'],revision:1,dailyLimit:20});
  await configure(john,false);await configure(peer,true);
  const johnApi=await agentApi(john.file);
  const notice=await a.call('/notice');
  await db.query("UPDATE pv.owners SET consent_version='openai-decisions-1'");
  for(const owner of [a,b]){
    const identity=await owner.call('/me');
    assert.equal(identity.consent.allowed,false);
    await assert.rejects(johnApi('/meetings/route/'+friend.id),e=>e.status===409);
    await owner.call('/consent','PUT',{revision:identity.consent.revision,version:notice.version,allowed:true});
  }
  const thread=randomUUID();
  let codex;
  if(native){
    codex=await startHost(peer.dir,peer.file,{registeredServer:peer.name});
    cleanup(t,()=>codex.close());
    await codex.invoke('connection_status');
    await peer.command('meetings-receive-in',codex.id);
  }else{
    const listener=spawn(process.execPath,[program,'meetings-listen',peer.file],{env:peer.env,stdio:['ignore','inherit','inherit']});
    const ended=once(listener,'close');
    cleanup(t,async()=>{listener.kill();await ended;});
  }
  async function ask(text){
    if(!native)return JSON.parse((await john.command('meetings-chat',text)).stdout);
    return claudeTool(john.dir,john.env,john.name,'find_dinner_time',{},false,{text,parse:spoken=>{
      const {person,when}=parseMeetingSentence(spoken);
      return {person,day:when};
    }},thread);
  }
  async function status(seat,person){
    if(!native)return JSON.parse((await seat.command('meetings-status',person)).stdout);
    if(seat===john)return claudeTool(john.dir,john.env,john.name,'meeting_status',{person},false,undefined,thread);
    return codex.invoke('meeting_status',{person});
  }
  const dump=()=>fixture.run('pg_dump',['--data-only','--host',join(fixture.dir,'socket'),'--port','55479','--username','pv_admin','pocketvegas']).toString();
  const ids=[];
  const nextDate=new Date(Date.now()+3*86400000).toISOString().slice(0,10);
  for(const [i,day] of ['tomorrow',nextDate].entries()){
    if(i)await configure(peer,false);
    const text='Find a time for dinner with Jane '+day;
    const result=await ask(text);
    assert.ok(['pending','deciding'].includes(result.status));
    assert.ok(!ids.includes(result.id));ids.push(result.id);
    const seen=[];let metrics;
    const deadline=Date.now()+16000;
    while(!metrics && Date.now()<deadline){
      await runNextRoom(work,{provider(input){
        const data=JSON.parse(input[1].content);
        seen.push(data);
        if(!i && seen.length===3)assert.ok(!dump().includes(marker),'Database contained private plaintext during the room');
        // Echo only the actual seat input, never a literal or the test marker.
        return {completion:Promise.resolve(data.position.opening??'The shared time works.')};
      },onMetrics:value=>{metrics=value;}});
      if(!metrics)await delay(80);
    }
    assert.equal(metrics?.reason,'completed');assert.equal(seen.length,4);
    assert.deepEqual(seen[0].conversation,[]);
    if(!i){
      assert.ok(!JSON.stringify(seen[0]).includes(marker));
      assert.ok(seen[1].position.opening===marker,'Jane’s delegate received her host-sourced line');
      assert.ok(seen[2].conversation.some(turn=>turn.speaker==='B' && turn.message===marker),'John’s delegate heard Jane inside this room');
      assert.ok(!seen[2].position.opening,'John never received Jane’s private input field');
    }else assert.ok(!JSON.stringify(seen).includes(marker),'First room detail crossed into second room');
    assert.ok(!dump().includes(marker),'Private plaintext present before release');
    const wait=await db.query('SELECT release_at FROM pv.requests WHERE id=$1',[result.id]);
    await delay(Math.max(0,+wait.rows[0].release_at-Date.now()+40));assert.equal(await decideDue(decision),1);
    for(const [owner,opposite] of [[a,'Jane'],[b,'John']]){
      const r=await owner.call('/receipts/'+result.id);
      assert.deepEqual(r,{id:result.id,friend:opposite,proposal:r.proposal,option:2,outcome:'agreed'});
    }
    for(const [seat,person,zone] of [[john,'Jane','UTC'],[peer,'John','America/New_York']]){
      const rows=await status(seat,person),agreed=rows.find(entry=>entry.id===result.id);
      assert.equal(agreed?.status,'agreed');assert.equal(agreed.timeZone,zone);
      assert.equal(agreed.slot.start.slice(11,16),'19:00');
      assert.equal(agreed.localTime,new Intl.DateTimeFormat('en-US',{timeZone:zone,dateStyle:'full',timeStyle:'long'}).format(new Date(agreed.slot.start)));
      assert.ok(!JSON.stringify(rows).includes(marker));
    }
    const sender=native?createChatBinding(johnApi,john.file,nativeChatNamespace(
      JSON.parse(await readFile(john.file,'utf8')).token,'claude-code',thread)):await operatorChat(johnApi,john.file);
    await assert.rejects(sender.run(result.id,'/meetings/'+result.id+'/opening'),e=>e.status===403);
    await assert.rejects(sender.run(result.id,'/meetings/'+result.id+'/book','POST',{}),e=>e.status===409);
    if(i)await assert.rejects(sender.run(result.id,'/receipts/'+ids[0]),e=>e.status===404);
    if(!i)assert.equal((await ask(text)).id,result.id,'Same chat recovers its previous decision');
  }
  if(native){
    const other=await codex.newChat();
    assert.deepEqual(await other.invoke('meeting_status',{person:'John'}),[]);
  }
  assert.equal((await db.query('SELECT count(*)::int AS n FROM pv.meeting_routes WHERE booked_at IS NOT NULL')).rows[0].n,0);
  assert.ok(!dump().includes(marker),'Private plaintext persisted after release');
  const logs=await readFile(join(fixture.dir,'postgres.log'),'utf8');
  assert.ok(logs.includes('pg_notify') && !logs.includes(marker),'Full SQL log must record the transport without the private line');
});
