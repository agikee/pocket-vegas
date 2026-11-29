import assert from 'node:assert/strict';
import test from 'node:test';
import {randomBytes,randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {enrolled} from './enrolled.js';
import {client} from './harness.js';
import {runNextRoom} from '../src/room/supervisor.js';
import {configureDelegate,deliverProfiles} from '../connector/profile.js';
import {freeBusyField} from '../connector/permission-catalog.js';
import {sealProfile} from '../connector/meeting-privacy.js';
import {decideDue} from '../src/worker.js';

test('the initial delegate profile is projected independently for each friend and seat; changes stop further dispatch',async t=>{
  const x=await enrolled(t,{intakeSeconds:90,decisionSeconds:6,releaseSeconds:6.1});
  await x.b.call('/me/incoming-agent','PUT',{agentId:x.agentB.id});
  const policy='/friends/'+x.f.id+'/profile';
  const update=(owner,keys,limit,revision)=>owner.call(policy,'PUT',{fields:keys,dailyLimit:limit,revision});
  assert.deepEqual(await x.a.call(policy),{fields:[],dailyLimit:256,revision:1});
  await update(x.a,['cuisine',freeBusyField],20,1);await update(x.b,['budget',freeBusyField],2,1);
  assert.deepEqual((await x.a.call(policy)).fields,['cuisine',freeBusyField]);
  assert.equal((await x.third.raw(policy)).status,404);
  const hidden=randomUUID(),a=join(x.db.dir,'a'),b=join(x.db.dir,'b');
  for(const file of [a,b]){
    await writeFile(file+'.source',JSON.stringify({cuisine:file===a?'Greek':'Japanese',budget:'40',
      availability:file===a?'unavailable':'available',appointment_details:hidden,internal:hidden}),{mode:0o600});
    await configureDelegate(file,file+'.source');
  }
  const provider=join(x.db.dir,'source.cjs');
  await writeFile(provider,`const fs=require('node:fs');
    const input=JSON.parse(fs.readFileSync(0,'utf8'));
    if(input.friend!==process.argv[3]||JSON.stringify(input.fields)!==process.argv[4])process.exit(1);
    process.stdout.write(fs.readFileSync(process.argv[2]));`);
  await configureDelegate(b,process.execPath,[provider,b+'.source',x.f.id,JSON.stringify(['budget','free_busy','availability','availability_status'])]);
  const key=()=>randomBytes(32).toString('base64url');
  const start=()=>({kind:'request',binding:key(),input:{...x.proposal,key:randomUUID()}});
  async function room(body,receiver=x.agentB){
    const first=await x.agentA.api.call('/connector/conversations/start','POST',body);
    const second=await receiver.api.call('/connector/conversations/receive','POST',{id:first.id,binding:key(),kind:'request'});
    await client(x.api.origin,second.token).call('/requests/'+first.id+'/approval','PUT',{decision:'approve',revision:1,accepted:[2]});
    return first;
  }
  const firstBody=start(),first=await room(firstBody);
  const seen=[];
  async function run(provider,deliverSender=()=>deliverProfiles(x.agentA.api.call,a)){
    let done=false,metrics;
    const task=runNextRoom(x.pools.room,{provider,onMetrics:value=>{metrics=value;}}).finally(()=>{done=true;});
    try{
      while(!done){
        await Promise.all([deliverSender(),deliverProfiles(x.agentB.api.call,b)]);
        await wait(15);
      }
    }finally{await task;}
    return metrics;
  }
  const completed=await run(input=>{
    const data=JSON.parse(input[1].content);
    assert.equal(JSON.stringify(input).includes(hidden),false);
    seen.push(data.position.profile);
    return {completion:Promise.resolve('Option two')};
  });
  assert.equal(completed.reason,'completed');
  const senderProfile={cuisine:'Greek',[freeBusyField]:'busy'},receiverProfile={budget:'40',[freeBusyField]:'free'};
  assert.deepEqual(seen,[senderProfile,receiverProfile,senderProfile,receiverProfile]);
  const third=await x.third.call('/me');
  const newAgent=await x.third.call('/agents','POST',{name:'Third agent',scopes:['requests','receipts']});
  const linked=await x.third.call('/pair','POST',{code:newAgent.pairingCode});
  const thirdAgent={api:client(x.api.origin,linked.token)};
  await x.third.call('/me/incoming-agent','PUT',{agentId:newAgent.id});
  const secondFriend=await x.a.call('/friends','POST',{handle:third.handle});
  await x.third.call('/friends/'+secondFriend.id,'PUT',{decision:'accepted',revision:1,invite:true});
  await writeFile(a+'.source',JSON.stringify({cuisine:'Greek',budget:'45',internal:hidden}),{mode:0o600});
  const secondPolicy='/friends/'+secondFriend.id+'/profile';
  assert.deepEqual((await x.a.call(secondPolicy)).fields,[]);
  await x.a.call(secondPolicy,'PUT',{revision:1,fields:['budget'],dailyLimit:1});
  const other=start();other.input.friend=secondFriend.id;
  await room(other,thirdAgent);
  const contexts=[];
  await run(input=>{
    contexts.push(JSON.parse(input[1].content).position.profile);
    return {completion:Promise.resolve('Option two')};
  });
  assert.deepEqual(contexts,[{budget:'45'},undefined,{budget:'45'},undefined]);
  // Replays do not spend another daily admission.
  assert.equal((await x.agentA.api.call('/connector/conversations/start','POST',firstBody)).id,first.id);
  await room(start());
  assert.equal((await x.agentA.api.raw('/connector/conversations/start','POST',start())).status,429);
  let turns=0;
  // An older connector can send a raw value under the derived field's key.
  // The decrypted copy is validated independently before the first turn.
  async function deliverLegacySender(){
    for(const job of await x.agentA.api.call('/connector/profile-handoff')){
      const copy={cuisine:'Greek',[freeBusyField]:'busy because '+hidden,availability:'busy',appointment_details:hidden};
      const envelope=sealProfile(copy,job.publicKey,job.id,job.side);
      await x.agentA.api.call('/connector/profile-handoff','POST',{id:job.id,side:job.side,publicKey:job.publicKey,envelope});
    }
  }
  const revoked=await run(input=>{
    turns++;
    assert.deepEqual(JSON.parse(input[1].content).position.profile,{cuisine:'Greek'});
    assert.equal(JSON.stringify(input).includes(hidden),false);
    // Dispatch has returned and releases its authorization lock before awaiting completion.
    return {completion:update(x.a,[],20,2).then(()=> 'Option two')};
  },deliverLegacySender);
  assert.equal(turns,1);assert.equal(revoked.reason,'authority');
  await x.pools.admin.query("UPDATE pv.requests SET cutoff=now()-interval '2 seconds',release_at=now()-interval '1 second' WHERE status='approved'");
  await decideDue(x.pools.decision);
  const receipt=await x.a.call('/receipts/'+first.id);
  assert.equal((await x.pools.admin.query('SELECT 1 FROM pv.delegate_seats')).rowCount,0);
  assert.equal(receipt.option,2);assert.deepEqual(Object.keys(receipt).sort(),['friend','id','option','outcome','proposal']);
  const dump=x.db.run('pg_dump',['--data-only','--host',join(x.db.dir,'socket'),'--port','55479','--username','pv_admin','pocketvegas']).toString();
  for(const word of [hidden,'Greek','Japanese'])assert.equal(dump.includes(word),false);
});
