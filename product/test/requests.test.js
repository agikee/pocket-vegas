import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { client } from './harness.js';
import { enrolled,assertReleasedAgreement } from './enrolled.js';
import { decide } from '../src/worker.js';
import { runNextRoom } from '../src/room/supervisor.js';

test('two independent agents supply only locally approved option numbers',async t=>{
 const x=await enrolled(t);const {pools,a,b,agentA,agentB,marker}=x;
 for(const path of ['/calendar','/friends/'+x.f.id+'/calendar'])assert.equal((await a.raw(path)).status,404);
 assert.equal((await a.raw('/calendar','PUT',{url:'https://example.invalid'})).status,404);
 const invalid=async fields=>agentA.api.raw('/requests','POST',{key:randomUUID(),...x.proposal,...fields});
 for(const extra of [{text:marker},{title:marker},{context:marker},{accepted:[0]},{accepted:[2,2]},{accepted:[4]},{accepted:[marker]}])assert.equal((await invalid(extra)).status,400);
 assert.equal((await a.raw('/commands','POST',{key:randomUUID(),agentId:agentA.id,text:marker})).status,400);
 assert.equal((await a.raw('/requests','POST',{key:randomUUID(),...x.proposal})).status,403);
 const {id,terms}=await x.propose();
 assert.equal((await agentA.api.call('/requests','POST',terms)).id,id);
 assert.equal((await a.raw('/requests/'+id+'/approval','PUT',{revision:1,decision:'approve',accepted:[1]})).status,403);
 assert.equal((await x.third.raw('/requests/'+id+'/approval','PUT',{revision:1,decision:'withdraw'})).status,404);
 await x.approve(id);await x.approve(id);
 const messages=[],metrics=[];
 const provider=input=>{
   messages.push(input);
   return {completion:Promise.resolve(messages.length===1?marker:'Option 2 works.')};
 };
 assert.equal(await runNextRoom(pools.room,{provider,onMetrics:m=>metrics.push(m)}),true);
 assert.equal(messages.length,4,'Private conversation actually ran four bounded turns');
 assert.deepEqual(JSON.parse(messages[0][1].content),{position:{optionCount:3,accepted:[2,3]},conversation:[]});
 const second=JSON.parse(messages[1][1].content);
 assert.deepEqual(second.position,{optionCount:3,accepted:[1,2]});assert.equal(second.conversation[0].message,marker);
 assert.ok(!(await b.call('/requests')).some(r=>Object.hasOwn(r,'accepted')));
 assert.equal((await b.raw('/requests/'+id+'/approval','PUT',{revision:1,decision:'approve',accepted:[1,2]})).status,403);
 assert.equal(metrics[0].turns,4);
 assert.deepEqual(await b.call('/receipts'),[]);assert.equal(await decide(pools.decision),false);
 const {rows:[times]}=await pools.admin.query('SELECT cutoff,release_at FROM pv.requests WHERE id=$1',[id]);
 await delay(Math.max(0,+times.cutoff-Date.now()+20));assert.equal(await decide(pools.decision),true);
 await delay(Math.max(0,+times.release_at-Date.now()+20));
 await x.api.restart();
 await assertReleasedAgreement(x,id);
 // A dropped ACK after an original agent commits its receipt must never duplicate the local journal.
 const {writeFile,readdir}=await import('node:fs/promises');
 const {receiptSink,deliver}=await import('../connector/delivery.js');
 const memory=join(x.db.dir,'recipient-device.json');
 await writeFile(memory,JSON.stringify({agentId:agentB.id}),{mode:0o600});
 const sink=await receiptSink(memory);
 const interrupted=(route,verb,...args)=>{if(verb==='PUT')throw Error('Disconnected');return agentB.api.call(route,verb,...args);};
 await assert.rejects(deliver(interrupted,sink),/Disconnected/);
 assert.equal(await deliver(agentB.api.call,sink),1);assert.equal(await deliver(agentB.api.call,sink),0);
 assert.deepEqual(await readdir(join(memory+'.receipts',agentB.id)),[id+'.json']);
 const newAgent=await a.call('/agents','POST',{name:'Another connection',scopes:['receipts']});
 const other=await a.call('/pair','POST',{code:newAgent.pairingCode});assert.deepEqual(await client(x.api.origin,other.token).call('/receipts'),[]);
 const dump=x.db.run('pg_dump',['--data-only','--host',join(x.db.dir,'socket'),'--port','55479','--username','pv_admin','pocketvegas']).toString();
 assert.ok(!dump.includes(marker));assert.equal(await decide(pools.decision),false);
 await assert.rejects(pools.room.query('SELECT * FROM pv.receipts'),e=>e.code==='42501');
 await assert.rejects(pools.decision.query('SELECT token_hash FROM pv.agents'),e=>e.code==='42501');
 t.diagnostic('Disposable guest startup '+Math.round(metrics[0].startupMs)+' ms; RSS '+(metrics[0].rss/1048576).toFixed(1)+' MiB (scripted provider)');
});

test('withdrawal, consent revocation, dialogue variation and worker failure preserve release policy',async t=>{
 const x=await enrolled(t,{intakeSeconds:1200,decisionSeconds:6,releaseSeconds:6.2});
 const {pools,ownerA,ownerB,a,b}=x;
 const flip=async(client,allowed)=>{
   const me=await client.call('/me');return client.call('/consent','PUT',{revision:me.consent.revision,version:me.consent.version,allowed});
 };
 await flip(b,false);
 const pending=await x.propose();assert.equal((await x.agentB.api.raw('/requests/'+pending.id+'/approval','PUT',{decision:'approve',revision:1,accepted:[1,2]})).status,409);
 let calls=0;const counted=()=>{calls++;return {completion:Promise.resolve('acknowledged')};};
 assert.equal(await runNextRoom(pools.room,{provider:counted}),false);
 await flip(b,true);await x.approve(pending.id);
 // Both notices were current when admitted. A new consent revision takes
 // effect before any gateway call even if the owner opts back in.
 await flip(a,false);await flip(a,true);
 await runNextRoom(pools.room,{provider:counted});assert.equal(calls,0);

 const stopped=await x.propose();await x.approve(stopped.id);
 let first=true;
 const revokingProvider=()=>{
   calls++;
   // Return dispatch completion before the independent revocation commits.
   return {completion:first?(first=false,delay(30).then(()=>flip(b,false)).then(()=>x.marker)):Promise.resolve('unreachable')};
 };
 await runNextRoom(pools.room,{provider:revokingProvider});assert.equal(calls,1);
 await flip(b,true);
 const cancelled=await x.propose();await x.approve(cancelled.id);
 await a.call('/requests/'+cancelled.id+'/approval','PUT',{revision:2,decision:'withdraw'});
 assert.equal(await runNextRoom(pools.room,{provider:counted}),false);
 const crashed=await x.propose();await x.approve(crashed.id);
 // A private worker dies after claiming the capability. Recovery skips private replay.
 const lost=(await pools.room.query('SELECT * FROM pv.claim_room()')).rows[0];assert.equal(lost.id,crashed.id);
 assert.equal(await runNextRoom(pools.room,{provider:counted}),false);
 const impersonal=await x.propose();await x.approve(impersonal.id);
 await runNextRoom(pools.room,{provider:()=>({completion:Promise.resolve('A different conversation entirely')})});
 const noMatch=await x.propose({accepted:[3]});await x.approve(noMatch.id,[1]);
 const unavailable=await x.propose();await x.approve(unavailable.id);

 const {rows:[times]}=await pools.admin.query('SELECT max(release_at) AS last FROM pv.requests');
 await delay(Math.max(0,+times.last-Date.now()+30));// All due requests share the same agent, so release the preceding ones first.
 for(const target of [pending,stopped,crashed,impersonal,noMatch])assert.equal(await decide(pools.decision),true);
 await b.call(x.acl,'PUT',{...(await b.call(x.acl)).outgoing,invite:false});
 assert.equal(await decide(pools.decision),true);
 await pools.decision.query('SELECT pv.reap()');
 const results=await a.call('/receipts');
 for(const target of [pending,stopped,crashed,impersonal])assert.equal(results.find(r=>r.id===target.id)?.option,2);
 assert.equal(results.find(r=>r.id===unavailable.id)?.outcome,'unavailable');
 assert.equal(results.find(r=>r.id===noMatch.id)?.outcome,'no_agreement');
 assert.ok(!results.some(r=>r.id===cancelled.id));
 assert.equal((await pools.admin.query('SELECT count(*)::int AS n FROM pv.room_jobs')).rows[0].n,0);
 assert.equal((await pools.admin.query('SELECT count(*)::int AS n FROM pv.answers')).rows[0].n,0);
 assert.notEqual(ownerA.id,ownerB.id);
});

test('abrupt process death reclaims the live private guest and a restarted decision worker releases once',async t=>{
 const {fork}=await import('node:child_process');
 const {once}=await import('node:events');
 const x=await enrolled(t,{intakeSeconds:180,decisionSeconds:4,releaseSeconds:4.3});
 const req=await x.propose();await x.approve(req.id);
 const proc=fork(new URL('./crash-host.js',import.meta.url),[],{env:x.db.env,stdio:['ignore','ignore','ignore','ipc']});
 const dead=once(proc,'exit');t.after(()=>{if(proc.exitCode===null&&!proc.signalCode)proc.kill('SIGKILL');});
 const [{guest}]=await once(proc,'message',{signal:AbortSignal.timeout(4000)});
 const exists=pid=>{try{process.kill(pid,0);return true;}catch(error){if(error.code==='ESRCH')return false;throw error;}};
 assert.ok(exists(guest));proc.kill('SIGKILL');await dead;
 for(let i=0;i<100&&exists(guest);i++)await delay(20);
 assert.ok(!exists(guest),'Guest exits on parent IPC disconnect');
 assert.equal(await runNextRoom(x.pools.room,{provider:()=>assert.fail('Room must not be replayed')}),false);
 const {rows:[release]}=await x.pools.admin.query('SELECT release_at FROM pv.requests WHERE id=$1',[req.id]);
 await delay(Math.max(0,+release.release_at-Date.now()+25));
 // A replacement worker can claim the due release without the original supervisor.
 const replacement=x.db.pool('decision');
 assert.equal(await decide(replacement),true);assert.equal(await decide(x.pools.decision),false);
 assert.equal((await x.b.call('/receipts'))[0].option,2);
});

test('Responses request contract and in-flight owner withdrawal at the outbound transport',async t=>{
 const {request,createServer}=await import('node:http'),{once}=await import('node:events');
 const {createGateway}=await import('../src/room/gateway.js');
 const {selectModelProvider}=await import('../src/model-provider.js');
 const x=await enrolled(t,{intakeSeconds:120,decisionSeconds:5,releaseSeconds:6});
 const {id}=await x.propose();await x.approve(id);
 let calls=0;const received=[];
 const fixture=createServer(async(req,res)=>{
   const chunks=[];for await(const chunk of req)chunks.push(chunk);
   received.push(JSON.parse(Buffer.concat(chunks)));calls++;
   const me=await x.a.call('/me');
   await x.a.call('/consent','PUT',{allowed:false,revision:me.consent.revision,version:me.consent.version});
   res.writeHead(200,{'Content-Type':'application/json'});
   res.end(JSON.stringify({output:[{type:'message',content:[{type:'output_text',text:'I checked the options.'}]}]}));
 });
 fixture.listen(0,'127.0.0.1');await once(fixture,'listening');
 t.after(()=>new Promise(ok=>fixture.close(ok)));
 const transport=(url,options,respond)=>{
   assert.equal(url,'https://api.openai.com/v1/responses');assert.equal(options.method,'POST');
   assert.equal(options.headers.Authorization,'Bearer synthetic-transport-test');
   return request('http://127.0.0.1:'+fixture.address().port+'/v1/responses',options,respond);
 };
 await runNextRoom(x.pools.room,{provider:createGateway(selectModelProvider('openai'),transport,'synthetic-transport-test')});
 assert.equal(calls,1,'Revocation while awaiting the first HTTP reply prevents a second dispatch');
 const [body]=received;assert.equal(body.model,'gpt-6.1-terra');assert.deepEqual(body.reasoning,{effort:'none'});
 assert.equal(body.store,false);assert.deepEqual(JSON.parse(body.input[1].content).position,{optionCount:3,accepted:[2,3]});assert.ok(!('tools' in body));
});
