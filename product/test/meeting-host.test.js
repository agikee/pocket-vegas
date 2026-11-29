import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createChatBinding} from '../connector/conversation.js';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdir,mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {newMeetingKey,openSlot,sealSlot} from '../connector/meeting-privacy.js';
import {resolveSlot} from '../connector/meeting-slot.js';
import {meetingHost,meetingStatus,parseMeetingSentence} from '../connector/meetings.js';

const when='2090-02-01T15:00:00Z';
const peer={id:randomUUID(),name:'Robin',handle:'robin'};
const intent={when,person:'Robin'};
const httpError=(status,message)=>Object.assign(Error(message),{status});

test('owner time zone, preferred duration, ambiguous dates and daylight saving transitions',()=>{
  const {person,when}=parseMeetingSentence('Schedule a meeting for tomorrow at 3 PM with Robin.');
  assert.equal(person,'Robin');
  const now=Date.parse('2026-10-31T06:30:00Z'); // still Friday in Los Angeles
  const resolve=(time,minutes=45)=>resolveSlot(time,'America/Los_Angeles',minutes,now);
  assert.deepEqual(resolve(when),{start:'2026-10-31T22:00:00.000Z',durationMinutes:45});
  assert.throws(()=>resolve('tomorrow at 3'),/AM or PM/);
  assert.throws(()=>resolve('2026-11-01 at 1:30 AM'),/occurs twice/);
  assert.equal(resolve('2026-11-01T01:30:00-08:00').start,'2026-11-01T09:30:00.000Z');
  assert.throws(()=>resolve('2027-03-14 at 2:30 AM'),/does not exist/);
  assert.throws(()=>resolve('2027-02-30 at 2 PM'),/valid local date/);
  assert.throws(()=>resolve('2026-01-01T12:00Z'),/future/);
  assert.throws(()=>resolve(when,0),/duration/);
});

test('only the selected connection can open the typed slot on its exact route',()=>{
  const a=newMeetingKey(), b=newMeetingKey(), route={proposal:randomUUID(),friend:peer.id,recipientAgent:randomUUID()};
  const slot={start:'2090-02-01T15:00:00.000Z',durationMinutes:25};
  const envelope=sealSlot(slot,b.publicKey,route);
  assert.deepEqual(openSlot(envelope,b.privateKey,route),slot);
  assert.throws(()=>openSlot(envelope,a.privateKey,route));
  for(const name of Object.keys(route))assert.throws(()=>openSlot(envelope,b.privateKey,{...route,[name]:randomUUID()}));
  const corrupt=Buffer.from(envelope,'base64url');corrupt[70]^=1;
  assert.throws(()=>openSlot(corrupt.toString('base64url'),b.privateKey,route));
  for(const invalid of [{...slot,title:'private record'},{...slot,durationMinutes:0},{...slot,start:'2090-02-01T24:00:00.000Z'}])
    assert.throws(()=>openSlot(sealSlot(invalid,b.publicKey,route),b.privateKey,route));
});

// This provider is executable on each test owner's own host. Only the
// synthetic test reads both journals to verify who did each private operation.
async function setup(t) {
  const dir=await mkdtemp(join(tmpdir(),'pv-owner-meeting-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const adapter=join(dir,'provider.mjs');
  await writeFile(adapter,`
    import {appendFile,readFile} from 'node:fs/promises';
    const [file]=process.argv.slice(2), chunks=[];
    for await(const chunk of process.stdin)chunks.push(chunk);
    const input=JSON.parse(Buffer.concat(chunks));
    await appendFile(file+'.log',JSON.stringify(input)+'\\n');
    const state=JSON.parse(await readFile(file,'utf8'));
    if(state.fail)process.exit(1);
    if(input.op==='availability')console.log(JSON.stringify({available:state.available}));
    else console.log(JSON.stringify(state.confirmed?{confirmed:true,eventId:'owner-only-provider-'+input.key}:{confirmed:false}));
  `);
  const keys={}, submissions=[], inbound=[], transitions=[], byKey=new Map(), info=new Map();
  const state={matches:[peer],version:'a'.repeat(64),receiver:randomUUID(),reject:false,offline:false,loseSubmissionResponse:false,loseConfirmResponse:false};
  const traffic=[],proofs=new Map(),tokens=new Map(),revoked=new Set();
  const grant=(id,owner,binding)=>{
    const participant=owner+'/'+id;
    if(revoked.has(participant))throw httpError(403,'conversation_revoked');
    if(proofs.has(participant)&&proofs.get(participant)!==binding)throw httpError(403,'binding denied');
    proofs.set(participant,binding);
    const token='pvr_'+randomBytes(32).toString('base64url');
    tokens.set(token,{owner,id});
    return {id,token,expiresAt:new Date(Date.now()+300000).toISOString()};
  };
  async function api(owner,path,method='GET',body,room=null) {
    traffic.push([owner,path,method,body]);
    if(path==='/friends/resolve')return {matches:state.matches};
    if(path==='/meetings/key'){keys[owner]=body.publicKey;return {registered:true};}
    if(path==='/meetings/route/'+peer.id)return {friend:peer.id,recipientAgent:state.receiver,publicKey:keys.b,routeVersion:state.version};
    if(path==='/connector/conversations/inbox')
      return owner==='b'?inbound.filter(x=>info.get(x.id).status==='pending').map(x=>({id:x.id,kind:'meeting'})):[];
    if(path==='/connector/conversations/receive'){
      assert.equal(owner,'b');
      return {...grant(body.id,owner,body.binding),offer:inbound.find(x=>x.id===body.id)};
    }
    if(method==='DELETE' && path.startsWith('/connector/conversations/')){
      const id=path.split('/').at(-1),participant=owner+'/'+id;
      if(proofs.get(participant)!==body.binding)throw httpError(404,'not_found');
      revoked.add(participant);
      return {revoked:true};
    }
    if(path==='/connector/conversations/renew'){
      if(!proofs.has(owner+'/'+body.id))throw httpError(403,'participant revoked');
      return grant(body.id,owner,body.binding);
    }
    if(path==='/connector/conversations/start') {
      const {binding,input}=body;
      body=input;
      submissions.push(body);
      if(state.offline)throw Error('Network offline');
      if(state.reject || state.version!==body.routeVersion)throw httpError(409,'meeting_route_changed');
      let id=byKey.get(body.key);
      if(!id) {
        id=randomUUID();
        byKey.set(body.key,id);
        info.set(id,{id,friendId:peer.id,friend:peer.name,status:'pending'});
        inbound.push({id,proposal:body.key,friend:body.friend,recipientAgent:body.recipientAgent,envelope:body.envelope});
      }
      const receipt=grant(id,owner,binding);
      if(state.loseSubmissionResponse){state.loseSubmissionResponse=false;throw Error('Response lost');}
      return receipt;
    }
    if(path==='/meetings/inbox')return [];
    if(path==='/meetings' && method==='POST'){
      assert.equal(body.key,state.legacyProposal,'only a pre-existing legacy draft may submit on the pairing');
      return {id:state.legacyId};
    }
    if(path==='/meetings')return room?[info.get(room)]:(state.legacyId?[info.get(state.legacyId)]:[]);
    const [,_,id,action]=path.split('/');
    if(room!==id && !(room===null && id===state.legacyId))throw httpError(404,'not_found');
    if(!info.has(id))throw Error('Unexpected path '+path);
    const item=info.get(id);
    if(!action)return {...item};
    if(action==='answer') {
      assert.equal(owner,'b');
      transitions.push(body);
      item.status=body.available?'agreed':'declined';
      return {approved:true};
    }
    if(action==='book') {
      assert.equal(owner,'a');
      if(method==='POST'){
        assert.equal(item.status,'agreed');
        return {authorized:true,key:id};
      }
      transitions.push(body);
      if(state.loseConfirmResponse){state.loseConfirmResponse=false;throw Error('No response');}
      item.status='booked';
      return {booked:true};
    }
    throw Error('Unexpected action');
  }
  const options=owner=>({clientForToken:token=>(path,method='GET',body)=>{
    const lease=tokens.get(token);
    if(!lease||owner!==lease.owner || revoked.has(owner+'/'+lease.id))throw httpError(401,'expired');
    return api(owner,path,method,body,lease.id);
  }});
  const restart=(owner,chat)=>meetingHost((...args)=>api(owner,...args),join(dir,owner+'.json'),{...options(owner),chat});
  const chat=(owner,namespace=randomBytes(32).toString('base64url'))=>createChatBinding(
    (...args)=>api(owner,...args),join(dir,owner+'.json'),namespace,options(owner));
  const provider=(owner,value)=>writeFile(join(dir,owner+'.private'),JSON.stringify(value),{mode:0o600});
  const logs=async owner=>{
    const raw=await readFile(join(dir,owner+'.private.log'),'utf8').catch(e=>{if(e.code==='ENOENT')return '';throw e;});
    return raw.trim()?raw.trim().split('\n').map(line=>JSON.parse(line)):[];
  };
  const a=restart('a'), b=restart('b');
  for(const [owner,host] of [['a',a],['b',b]]) {
    const profile=join(dir,owner+'.config');
    await provider(owner,{available:true,confirmed:true});
    await writeFile(profile,JSON.stringify({timeZone:'America/Los_Angeles',durationMinutes:40,
      adapter:{command:process.execPath,args:[adapter,join(dir,owner+'.private')]}}),{mode:0o600});
    await host.configure(profile);
    assert.equal((await stat(join(dir,owner+'.json.meetings','key.json'))).mode&0o777,0o600);
  }
  return {a,b,dir,state,submissions,inbound,transitions,traffic,info,restart,provider,logs,chat,tokens,proofs};
}

test('two hosts evaluate privately, resume after an unknown result and confirm exactly one invitation',async t=>{
  const x=await setup(t);
  x.state.loseSubmissionResponse=true;
  await assert.rejects(x.a.schedule(intent),/Response lost/);
  const sender=x.restart('a'), receiver=x.restart('b');
  await sender.tick();
  const result=await sender.schedule(intent);
  assert.equal(result.status,'pending');
  assert.equal(x.info.size,1);
  assert.deepEqual(x.submissions[0],x.submissions[1]);
  assert.equal(x.submissions[0].routeVersion,x.state.version);
  assert.deepEqual(await x.logs('b'),[]);
  await receiver.tick();
  assert.deepEqual(x.transitions,[{available:true}]);
  await x.provider('a',{available:true,confirmed:false});
  await sender.tick();
  assert.equal((await sender.status({id:result.id})).status,'agreed');
  await x.provider('a',{available:true,confirmed:true});
  x.state.loseConfirmResponse=true;
  await Promise.all([sender.tick(),sender.tick()]);
  const reboot=x.restart('a');
  await reboot.tick();
  assert.equal((await reboot.schedule(intent)).status,'booked');
  assert.deepEqual((await x.logs('a')).filter(log=>log.op==='book').map(log=>log.key),[result.id,result.id]);
  assert.equal((await x.logs('b'))[0].slot.start,result.slot.start);
  assert.deepEqual(x.transitions,[{available:true},{confirmed:true},{confirmed:true}]);
  const wire=JSON.stringify(x.traffic);
  for(const secret of [result.slot.start,'durationMinutes','provider-'+result.id,'America/Los_Angeles'])assert.ok(!wire.includes(secret));
});

test('sender and receiver decline from their own private sources, with unknown or ambiguous inputs kept pending',async t=>{
  const x=await setup(t);
  await x.provider('a',{fail:true});
  const interrupted=await x.a.schedule(intent);
  assert.equal(interrupted.status,'source_unavailable');
  assert.match(interrupted.next,/Reconnect your availability source/);
  assert.equal(x.submissions.length,0);
  await x.provider('a',{available:false});
  assert.equal((await x.a.schedule(intent)).reason,'sender_unavailable');
  assert.equal(x.submissions.length,0);
  x.state.matches=[peer,{id:randomUUID(),handle:'robin-2',name:'Robin'}];
  assert.equal((await x.a.schedule(intent)).status,'choose_friend');
  x.state.matches=[];
  assert.equal((await x.a.schedule(intent)).status,'friend_not_found');
  x.state.matches=[peer];
  await x.provider('a',{available:true});
  await x.provider('b',{fail:true});
  const request=await x.a.schedule(intent);
  await x.b.tick();
  assert.equal(x.info.get(request.id).status,'pending');
  await x.provider('b',{available:false});
  await x.b.tick(); await x.a.tick();
  assert.equal(x.info.get(request.id).status,'declined');
  const ended=await x.a.status({id:request.id});
  assert.match(ended.next,/try another time/);
  assert.doesNotMatch(ended.next,/source|busy|provider|permission/i);
  assert.deepEqual(x.transitions,[{available:false}]);
  assert.ok((await x.logs('a')).every(op=>op.op==='availability'));
});

test('a stale unsubmitted draft cannot revive itself when permission returns',async t=>{
  const x=await setup(t);
  x.state.offline=true;
  await assert.rejects(x.a.schedule(intent),/offline/);
  x.state.version='b'.repeat(64);
  x.state.offline=false;
  await x.a.tick();
  const after=x.submissions.length;
  await x.restart('a').tick();
  assert.equal(x.submissions.length,after);
  assert.equal(x.info.size,0);
  const fresh=await x.a.schedule(intent);
  assert.equal(fresh.status,'pending');
  assert.notEqual(x.submissions[0].key,x.submissions.at(-1).key);
  assert.equal(x.submissions.at(-1).routeVersion,x.state.version);
});

test('hosted and local status resolve the exact friend before returning results',async()=>{
  const others=[{id:randomUUID(),friendId:randomUUID(),friend:'Robin',status:'pending'}];
  const items=[...others,{id:randomUUID(),friendId:peer.id,friend:'Robin',status:'booked'}];
  const api=async(path,_method,body)=>{
    if(path==='/friends/resolve')return {matches:body.query==='@robin'?[peer]:[peer,{name:'Robin',handle:'robin-2'}]};
    if(path==='/meetings')return items;
    return items.find(x=>path.endsWith(x.id));
  };
  assert.deepEqual(await meetingStatus(api,{person:'@robin'}),[items[1]]);
  assert.equal((await meetingStatus(api,{id:others[0].id,person:'@robin'})).status,'unavailable');
  assert.equal((await meetingStatus(api,{person:'Robin'})).status,'choose_friend');
});

test('two concurrent native chats on one pairing cannot reuse, list or act on one another’s meetings',async t=>{
  const x=await setup(t);
  const one=x.chat('a'),two=x.chat('a');
  const left=x.restart('a',one),right=x.restart('a',two);
  const [first,second]=await Promise.all([left.schedule(intent),right.schedule(intent)]);
  assert.notEqual(first.id,second.id);
  assert.equal(new Set(x.submissions.map(s=>s.key)).size,2);
  assert.equal((await left.schedule(intent)).id,first.id);
  assert.deepEqual(await one.list(),[first.id]);
  assert.deepEqual(await two.list(),[second.id]);
  assert.deepEqual((await right.status()).map(r=>r.id),[second.id]);
  const before=x.traffic.length;
  for(const [id,path,method,body] of [
    [first.id,'/meetings/'+first.id,'GET'],
    [first.id,'/meetings/'+first.id+'/answer','PUT',{available:false}],
    [first.id,'/meetings/'+first.id+'/book','POST',{}],
    [second.id,'/meetings/'+first.id+'/book','PUT',{confirmed:true}],
    [second.id,'/receipts/'+first.id,'GET'],
    [second.id,'/connector/conversations/inbox','GET'],
  ])await assert.rejects(two.run(id,path,method,body),{status:404});
  assert.equal(x.traffic.length,before,'a foreign reference cannot be sent even if the other room exists');
  assert.deepEqual(await x.chat('a').list(),[]);
  assert.equal(JSON.stringify(one),'{}');
  // Both model sessions have closed. Dedicated trusted workers can still finish.
  await x.restart('b').tick();
  await x.restart('a').tick();
  assert.equal((await x.restart('a',x.chat('a',one.namespace)).status({id:first.id})).status,'booked');
  assert.equal((await right.status({id:second.id})).status,'booked');
  assert.deepEqual((await x.logs('a')).filter(op=>op.op==='book').map(op=>op.key).sort(),[first.id,second.id].sort());
});

test('expired credentials renew for the same participant; revoking one room leaves its sibling working',async t=>{
  const x=await setup(t),one=x.chat('a'),two=x.chat('a');
  const first=await x.restart('a',one).schedule(intent),second=await x.restart('a',two).schedule(intent);
  x.tokens.clear(); // Trigger the same 401 the server sends on lease expiry.
  assert.equal((await one.run(first.id,'/meetings/'+first.id)).id,first.id);
  assert.deepEqual(x.traffic.filter(call=>call[1].endsWith('/renew')).map(call=>call[3].id),[first.id]);
  assert.deepEqual(await one.revoke(first.id),{revoked:true});
  assert.deepEqual(await one.list(),[]);
  await assert.rejects(one.run(first.id,'/meetings/'+first.id),{status:404});
  assert.deepEqual(await two.list(),[second.id]);
  await x.restart('b').tick();
  await x.restart('a').tick();
  assert.deepEqual((await x.logs('a')).filter(op=>op.op==='book').map(op=>op.key),[second.id]);
  assert.equal((await two.run(second.id,'/meetings/'+second.id)).status,'booked');
});

test('trusted incoming binding is exclusive to one native chat and can coexist with the background receiver',async t=>{
  const x=await setup(t),first=await x.a.schedule(intent);
  const room=x.chat('b'),other=x.chat('b');
  assert.deepEqual(await room.bindIncoming(first.id,'meeting'),{id:first.id});
  await assert.rejects(other.bindIncoming(first.id,'meeting'),{status:404});
  assert.deepEqual(await other.list(),[]);
  await x.restart('b').tick();
  assert.equal((await room.run(first.id,'/meetings/'+first.id)).status,'agreed');
  const restored=x.chat('b',room.namespace);
  assert.deepEqual(await restored.bindIncoming(first.id,'meeting'),{id:first.id});
  assert.deepEqual(await restored.list('meeting'),[first.id]);
  assert.deepEqual(await restored.list('request'),[]);
});

test('generic caller-supplied idempotency keys are private to each native chat, including after restart',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'pv-chat-keys-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'agent.json'),rooms=new Map(),calls=[];
  await writeFile(file,JSON.stringify({origin:'http://127.0.0.1:1',agentId:randomUUID()}),{mode:0o600});
  const api=async(path,method,body)=>{
    assert.equal(path,'/connector/conversations/start');
    assert.equal(method,'POST');
    calls.push(body);
    const saved=rooms.get(body.input.key)??{id:randomUUID(),binding:body.binding};
    assert.equal(body.binding,saved.binding);
    rooms.set(body.input.key,saved);
    return {id:saved.id,token:'pvr_'+randomBytes(32).toString('base64url'),expiresAt:new Date(Date.now()+10000).toISOString()};
  };
  const first=randomBytes(32).toString('base64url'),second=randomBytes(32).toString('base64url');
  assert.throws(()=>createChatBinding(api,file,'model-supplied'),/trusted/);
  const x=createChatBinding(api,file,first),y=createChatBinding(api,file,second);
  const input={key:randomUUID(),friend:peer.id,proposal:randomUUID(),optionCount:2,accepted:[1]};
  const [a,b]=await Promise.all([x.start('request',input),y.start('request',input)]);
  assert.notEqual(a.id,b.id);
  assert.equal(calls[0].input.proposal,input.proposal);
  assert.notEqual(calls[0].input.key,input.key);
  assert.notEqual(calls[0].input.key,calls[1].input.key);
  assert.notEqual(calls[0].binding,calls[1].binding);
  assert.deepEqual(await createChatBinding(api,file,first).start('request',input),a);
  assert.deepEqual(await y.list('request'),[b.id]);
  assert.deepEqual(await y.list('meeting'),[]);
  // Replacing the paired connection may not send a still-live bearer to the
  // replacement endpoint; this fails locally before any network operation.
  await writeFile(file,JSON.stringify({origin:'http://127.0.0.1:9',agentId:randomUUID()}));
  await assert.rejects(x.run(a.id,'/receipts/'+a.id),{status:404});
  await assert.rejects(y.run(a.id,'/requests/'+a.id+'/approval','PUT',{decision:'decline'}),{status:404});
});

test('a pre-upgrade local draft can finish without becoming visible to a new native chat',async t=>{
  const x=await setup(t),base=join(x.dir,'a.json.meetings'),stem='0'.repeat(64);
  const id=randomUUID(),proposal=randomUUID();
  x.state.legacyId=id;x.state.legacyProposal=proposal;
  x.info.set(id,{id,friendId:peer.id,friend:peer.name,status:'agreed'});
  const record={slot:{start:when,durationMinutes:30},peer,proposal,routeVersion:x.state.version,
    recipientAgent:x.state.receiver,envelope:'existing-sealed-offer'};
  await mkdir(join(base,'records'),{mode:0o700});
  await mkdir(join(base,'active'),{mode:0o700});
  await writeFile(join(base,'records',stem+'.json'),JSON.stringify(record),{mode:0o600});
  await writeFile(join(base,'active',stem+'.json'),JSON.stringify({stem}),{mode:0o600});
  await x.restart('a').tick();
  assert.equal(x.info.get(id).status,'booked');
  assert.equal((await x.a.status({id})).status,'booked');
  assert.deepEqual((await x.a.status()).map(row=>row.id),[id]);
  const native=x.restart('a',x.chat('a'));
  assert.deepEqual(await native.status(),[]);
  await assert.rejects(native.status({id}),{status:404});
  assert.equal(x.submissions.length,0);
});
