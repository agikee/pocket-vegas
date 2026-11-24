import assert from 'node:assert/strict';
import {execFile,execFileSync,spawnSync} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {linkDevice} from '../connector/client.js';
import {newMeetingKey} from '../connector/meeting-privacy.js';
import {enrolled,seedLegacy} from './enrolled.js';
import {cleanup,client} from './harness.js';
import {productRoot} from '../src/db.js';
import {decideDue} from '../src/worker.js';
import {runNextRoom} from '../src/room/supervisor.js';

const ctl='/connector/conversations/';
const proof=()=>randomBytes(32).toString('base64url');
async function setup(t,timing={intakeSeconds:300,decisionSeconds:.1,releaseSeconds:.2}){
  const x=await enrolled(t,timing);
  const sender=x.agentA.api, receiver=x.agentB.api;
  await x.b.call('/me/incoming-agent','PUT',{agentId:x.agentB.id});
  const proposalInput=()=>({key:randomUUID(),...x.proposal,proposal:randomUUID()});
  const start=(input=proposalInput(),binding=proof(),kind='request')=>sender.call(ctl+'start','POST',{kind,input,binding});
  const peer=(id,binding)=>receiver.call(ctl+'receive','POST',{id,binding});
  const roomClient=seat=>client(x.api.origin,seat.token);
  return {...x,sender,receiver,proposalInput,start,peer,roomClient};
}

test('legacy connector submissions can finish historical work and must upgrade to start new conversations',async t=>{
  const x=await setup(t);
  await x.receiver.call('/meetings/key','PUT',{publicKey:proof()});
  const dest=await x.sender.call('/meetings/route/'+x.f.id);
  const offer={key:randomUUID(),friend:x.f.id,recipientAgent:dest.recipientAgent,routeVersion:dest.routeVersion,
    envelope:randomBytes(100).toString('base64url')};
  for(const [kind,path,input] of [['request','/requests',x.proposalInput()],['meeting','/meetings',offer]]){
    const expected={status:409,data:{error:'connector_update_required'}};
    assert.deepEqual(await x.sender.raw(path,'POST',input),expected);
    assert.equal((await x.sender.raw(path,'POST',{...input,allowNew:true})).status,400);
    assert.equal((await x.pools.admin.query('SELECT id FROM pv.requests WHERE key=$1',[input.key])).rowCount,0);
    const before={...input,key:randomUUID()};
    const legacy=await seedLegacy(x.pools.api,x.agentA.id,kind,before,x.timing);
    assert.deepEqual(await x.sender.call(path,'POST',before),legacy);
    const oldReceiver=x.receiver;
    if(kind==='request')await oldReceiver.call('/requests/'+legacy.id+'/approval','PUT',{revision:1,decision:'approve',accepted:[2]});
    else await oldReceiver.call('/meetings/'+legacy.id+'/answer','PUT',{available:true});
    const scoped=await x.start(input,proof(),kind);
    assert.ok(scoped.token);
    assert.equal((await x.sender.raw(path,'POST',input)).status,409);
    assert.equal((await x.sender.call(path)).some(item=>item.id===scoped.id),false);
    const wrongKind=kind==='meeting'?'request':'meeting',enroll={id:scoped.id,binding:proof()};
    assert.equal((await x.receiver.raw(ctl+'receive','POST',{...enroll,kind:wrongKind})).status,404);
    assert.equal((await x.pools.admin.query("SELECT 1 FROM pv.conversation_seats WHERE request_id=$1 AND side='receiver'",[scoped.id])).rowCount,0);
    assert.ok((await x.receiver.call(ctl+'receive','POST',{...enroll,kind})).token);
    await delay(230);await decideDue(x.pools.decision);
    assert.equal((await x.sender.call('/receipts/'+legacy.id)).outcome,'agreed');
    if(kind==='meeting'){
      await x.sender.call('/meetings/'+legacy.id+'/book','POST',{});
      await x.sender.call('/meetings/'+legacy.id+'/book','PUT',{confirmed:true});
      assert.equal((await oldReceiver.call('/meetings/'+legacy.id)).status,'booked');
    }
  }
});

test('previously released MCP connector gets upgrade guidance for both decision and meeting tools',async t=>{
  // This optional release-artifact check needs local Git history. The REST
  // compatibility contract above runs in source archives and shallow clones.
  const release='c814a220edea39c959dfeb0e06b433bec3a59082',repo=join(productRoot,'..');
  if(spawnSync('git',['cat-file','-e',release+':product/connector'],{cwd:repo,stdio:'ignore'}).status!==0){
    t.skip('Previous connector release is unavailable in this checkout');return;
  }
  const x=await setup(t);
  const archive=execFileSync('git',['archive',release,'product/connector','product/package.json'],{cwd:repo});
  execFileSync('tar',['-xf','-','-C',x.db.dir],{input:archive});
  await symlink(join(productRoot,'node_modules'),join(x.db.dir,'product/node_modules'),'dir');
  const cli=join(x.db.dir,'product/connector/cli.js'),device=join(x.db.dir,'old-agent.json');
  const connection=await x.a.call('/agents','POST',{name:'Existing local installation',scopes:['friends','requests','receipts']});
  await linkDevice(x.api.origin,connection.pairingCode,device);
  await x.receiver.call('/meetings/key','PUT',{publicKey:newMeetingKey().publicKey});
  const adapter=join(x.db.dir,'private-provider.mjs'),profile=join(x.db.dir,'old-profile.json');
  await writeFile(adapter,"process.stdin.resume();process.stdin.on('end',()=>console.log(JSON.stringify({available:true})))");
  await writeFile(profile,JSON.stringify({timeZone:'UTC',durationMinutes:30,adapter:{command:process.execPath,args:[adapter]}}),{mode:0o600});
  await promisify(execFile)(process.execPath,[cli,'meetings-configure',device,profile]);
  const mcp=new Client({name:'installed-host',version:'1'});
  await mcp.connect(new StdioClientTransport({command:process.execPath,args:[cli,'host-mcp',device],stderr:'pipe'}));
  cleanup(t,()=>mcp.close());
  for(const [name,args] of [['create_request',x.proposalInput()],['schedule_meeting',{person:x.ownerB.name,when:'tomorrow at 3 PM'}]]){
    const result=await mcp.callTool({name,arguments:args});
    assert.equal(result.isError,true);
    assert.equal(result.content[0].text,'connector_update_required');
  }
  assert.equal((await x.pools.admin.query('SELECT id FROM pv.requests')).rowCount,0);
});

test('two rooms on one connection have disjoint bearer reads, decisions and receipt delivery',async t=>{
  const x=await setup(t);
  const {sender,receiver}=x;
  const input=x.proposalInput(), binding=proof(), request={kind:'request',binding,input};
  const [one,replayed]=await Promise.all([x.start(input,binding),x.start(input,binding)]);
  assert.deepEqual(one,replayed);
  const two=await x.start(), first=x.roomClient(one), second=x.roomClient(two);
  assert.match(one.token,/^pvr_[A-Za-z0-9_-]{43}$/); assert.notEqual(one.token,two.token);
  assert.ok(Date.parse(one.expiresAt)>Date.now() && Date.parse(one.expiresAt)<=Date.now()+900001);
  assert.equal((await sender.raw(ctl+'start','POST',{...request,binding:proof()})).status,409);
  assert.equal((await sender.raw(ctl+'start','POST',{...request,input:x.proposalInput()})).status,409);
  assert.equal((await sender.raw('/requests','POST',input)).status,409);
  const {terms,id:legacy}=await x.propose();
  assert.equal((await sender.raw(ctl+'start','POST',{kind:'request',input:terms,binding:proof()})).status,409);
  assert.deepEqual((await sender.call('/requests')).map(r=>r.id),[legacy]);
  assert.deepEqual((await receiver.call('/requests')).map(r=>r.id),[legacy]);
  assert.deepEqual((await first.call('/requests')).map(r=>r.id),[one.id]);
  assert.deepEqual((await second.call('/requests')).map(r=>r.id),[two.id]);
  assert.deepEqual(await first.call('/meetings'),[]);
  assert.equal((await first.raw('/meetings/'+two.id)).status,404);
  assert.equal((await first.raw('/receipts/'+two.id)).status,404);
  assert.equal((await first.raw('/requests/'+two.id+'/approval','PUT',{decision:'withdraw',revision:1})).status,404);
  assert.deepEqual(await sender.call(ctl+'inbox'),[]);
  assert.deepEqual(new Set((await receiver.call(ctl+'inbox')).map(r=>r.id)),new Set([one.id,two.id]));
  assert.equal((await sender.raw(ctl+'receive','POST',{id:one.id,binding:proof()})).status,404);
  assert.equal((await first.raw('/friends')).status,404);
  for(const path of ['/connector/status','/connector/deliveries','/connector/inbox','/me','/health','/notice',ctl+'inbox'])
    assert.equal((await first.raw(path)).status,404,path);
  for(const path of ['/requests',ctl+'start',ctl+'renew','/commands','/decision-changes','/lookup','/login','/pair'])
    assert.equal((await first.raw(path,'POST',{})).status,404,path);
  const rb=proof(), right=await x.peer(one.id,rb), B=x.roomClient(right);
  assert.notEqual(one.token,right.token);assert.deepEqual(await x.peer(one.id,rb),right);
  assert.equal((await receiver.raw(ctl+'receive','POST',{id:one.id,binding:proof()})).status,404);
  assert.equal((await receiver.raw(ctl+'renew','POST',{id:one.id,binding})).status,404);
  const action='/requests/'+one.id+'/approval', approve={decision:'approve',revision:1,accepted:[2]};
  assert.equal((await first.raw(action,'PUT',approve)).status,403);
  assert.equal((await receiver.raw(action,'PUT',approve)).status,404);
  assert.equal((await second.raw(action,'PUT',approve)).status,404);
  assert.deepEqual(await B.call(action,'PUT',approve),{approved:true});
  await delay(230);assert.equal(await decideDue(x.pools.decision),1);
  const [receipt]=await first.call('/receipts');assert.equal(receipt.id,one.id);
  assert.deepEqual(await B.call('/receipts/'+one.id),{...receipt,friend:x.ownerA.name});
  assert.deepEqual(await second.call('/receipts'),[]);
  for(const original of [sender,receiver]){
    assert.deepEqual(await original.call('/receipts'),[]);
    assert.equal((await original.raw('/receipts/'+one.id)).status,404);
    assert.deepEqual(await original.call('/connector/deliveries'),[]);
    assert.equal((await original.raw('/connector/deliveries/'+one.id,'PUT',{})).status,404);
    const diff=await original.call('/decision-changes','POST',{requests:[],receipts:[]});
    assert.deepEqual(diff.receipts,null);assert.ok(!JSON.stringify(diff.requests).includes(one.id));
  }
  assert.equal((await x.a.call('/receipts/'+one.id)).id,one.id);
  assert.equal((await x.b.call('/requests')).length,3);
});

test('expired leases cannot read and host proof only renews the same active participant within its deadline',async t=>{
  const x=await setup(t);
  const input=x.proposalInput(),s=proof(),r=proof();
  const send=await x.start(input,s), recv=await x.peer(send.id,r);
  const owner=x.roomClient(send),partner=x.roomClient(recv);
  const renew=(actor,binding)=>actor.raw(ctl+'renew','POST',{id:send.id,binding});
  const remove=(actor,binding)=>actor.raw(ctl+send.id,'DELETE',{binding});
  assert.equal((await renew(x.sender,r)).status,404);
  assert.equal((await remove(x.sender,r)).status,404);
  assert.deepEqual(await x.sender.call(ctl+'renew','POST',{id:send.id,binding:s}),send);
  await x.pools.admin.query("UPDATE pv.conversation_seats SET expires_at=clock_timestamp()-interval '1 second' WHERE request_id=$1 AND side='sender'",[send.id]);
  assert.equal((await owner.raw('/requests')).status,401);
  const replacement=await x.sender.call(ctl+'renew','POST',{id:send.id,binding:s});
  assert.notEqual(replacement.token,send.token);
  assert.equal((await owner.raw('/requests')).status,401);
  assert.equal((await x.roomClient(replacement).call('/requests'))[0].id,send.id);
  assert.equal((await partner.call('/requests'))[0].id,send.id);
  assert.equal((await remove(x.receiver,r)).status,200);assert.equal((await remove(x.receiver,r)).status,200);
  assert.equal((await partner.raw('/requests')).status,401);
  assert.equal((await renew(x.receiver,r)).status,403);
  assert.equal((await x.receiver.raw(ctl+'receive','POST',{id:send.id,binding:proof()})).status,404);
  assert.deepEqual(await x.receiver.call(ctl+'inbox'),[]);
  assert.equal((await x.roomClient(replacement).call('/requests'))[0].id,send.id);
  await x.pools.admin.query("UPDATE pv.conversation_rooms SET expires_at=clock_timestamp()-interval '1 second' WHERE request_id=$1",[send.id]);
  assert.equal((await x.roomClient(replacement).raw('/requests')).status,403);
  assert.equal((await renew(x.sender,s)).status,403);
  assert.equal((await x.sender.raw(ctl+'start','POST',{kind:'request',binding:s,input})).status,403);
});

test('sealed meeting dispatch and booking require the exact participant, and restored routing cannot renew',async t=>{
  const x=await setup(t);
  await x.receiver.call('/meetings/key','PUT',{publicKey:proof()});
  const dest=await x.sender.call('/meetings/route/'+x.f.id);
  const offer={key:randomUUID(),friend:x.f.id,recipientAgent:dest.recipientAgent,routeVersion:dest.routeVersion,envelope:randomBytes(120).toString('base64url')};
  const s=proof(),a=await x.start(offer,s,'meeting'), sa=x.roomClient(a), path='/meetings/'+a.id;
  const other=await x.b.call('/agents','POST',{name:'Another',scopes:['requests','receipts']});
  const linked=await x.b.call('/pair','POST',{code:other.pairingCode});
  const another=client(x.api.origin,linked.token);
  assert.deepEqual(await another.call(ctl+'inbox'),[]);
  assert.equal((await another.raw(ctl+'receive','POST',{id:a.id,binding:proof()})).status,404);
  assert.deepEqual(await x.receiver.call(ctl+'inbox'),[{id:a.id,kind:'meeting'}]);
  assert.deepEqual(await x.receiver.call('/meetings/inbox'),[]);
  assert.equal((await x.receiver.raw(path)).status,404);
  assert.equal((await x.sender.raw('/meetings','POST',offer)).status,409);
  assert.equal((await x.receiver.raw(path+'/answer','PUT',{available:true})).status,404);
  const b=await x.peer(a.id,proof()),rb=x.roomClient(b);
  assert.equal(b.offer.envelope,offer.envelope);
  assert.equal((await sa.raw('/meetings/inbox')).status,404);
  assert.equal((await rb.raw('/meetings/inbox')).status,404);
  assert.equal((await sa.raw(path+'/answer','PUT',{available:true})).status,403);
  assert.equal((await rb.raw(path+'/book','POST',{})).status,403);
  await rb.call(path+'/answer','PUT',{available:true});
  await delay(230);await decideDue(x.pools.decision);
  assert.equal((await sa.call(path)).status,'agreed');
  assert.equal((await x.sender.raw(path+'/book','POST',{})).status,404);
  await sa.call(path+'/book','POST',{}); await sa.call(path+'/book','PUT',{confirmed:true});
  assert.equal((await rb.call('/meetings'))[0].status,'booked');
  const second=await x.start({...offer,key:randomUUID()},proof(),'meeting');
  assert.deepEqual((await sa.call('/meetings')).map(m=>m.id),[a.id]);
  assert.deepEqual((await x.roomClient(second).call('/meetings')).map(m=>m.id),[second.id]);
  assert.equal((await sa.raw('/meetings/'+second.id+'/book','POST',{})).status,404);
  assert.deepEqual(await x.sender.call('/meetings'),[]);
  await x.b.call('/me/incoming-agent','PUT',{agentId:null});
  await x.b.call('/me/incoming-agent','PUT',{agentId:x.agentB.id});
  assert.equal((await sa.raw('/meetings')).status,403);
  assert.equal((await rb.raw('/receipts/'+a.id)).status,403);
  assert.equal((await x.sender.raw(ctl+'renew','POST',{id:a.id,binding:s})).status,403);
});

test('restoring a grant or consent does not restart scoped generic processing or renew its participants',async t=>{
  const x=await setup(t,{intakeSeconds:300,decisionSeconds:5,releaseSeconds:5.5});
  const s=proof(),r=proof(),a=await x.start(x.proposalInput(),s),b=await x.peer(a.id,r);
  const A=x.roomClient(a),B=x.roomClient(b);
  await B.call('/requests/'+a.id+'/approval','PUT',{decision:'approve',revision:1,accepted:[2]});
  let turns=0;
  const restoreGrant=async()=>{
    for(const invite of [false,true])await x.b.call(x.acl,'PUT',{...(await x.b.call(x.acl)).outgoing,invite});
    return 'Reviewed';
  };
  assert.equal(await runNextRoom(x.pools.room,{provider:()=>{
    turns++;
    return {completion:restoreGrant()};
  }}),true);
  assert.equal(turns,1);
  assert.equal((await A.raw('/requests')).status,403);
  assert.equal((await B.raw('/requests')).status,403);
  assert.equal((await x.sender.raw(ctl+'renew','POST',{id:a.id,binding:s})).status,403);
  await x.pools.admin.query("UPDATE pv.requests SET cutoff=clock_timestamp()-interval '1 second',release_at=clock_timestamp() WHERE id=$1",[a.id]);
  assert.equal(await decideDue(x.pools.decision),1);
  assert.equal((await x.a.call('/receipts/'+a.id)).outcome,'unavailable');
  const consentRoom=await x.start();
  for(const allowed of [false,true]){
    const me=await x.a.call('/me');
    await x.a.call('/consent','PUT',{allowed,version:me.consent.version,revision:me.consent.revision});
  }
  assert.equal((await x.roomClient(consentRoom).raw('/requests')).status,403);
  assert.deepEqual(await x.receiver.call(ctl+'inbox'),[]);
  assert.equal((await x.receiver.raw(ctl+'receive','POST',{id:consentRoom.id,binding:proof()})).status,403);
  await x.pools.decision.query('SELECT pv.reap()');
  assert.equal((await x.pools.admin.query('SELECT 1 FROM pv.answers WHERE request_id=$1',[consentRoom.id])).rowCount,0);
  const last=await x.start();
  const conn=(await x.a.call('/agents')).find(a=>a.id===x.agentA.id);
  await x.a.call('/agents/'+conn.id,'DELETE',{revision:conn.revision});
  assert.equal((await x.roomClient(last).raw('/requests')).status,401);
  assert.equal((await x.sender.raw(ctl+'renew','POST',{id:last.id,binding:proof()})).status,401);
});
