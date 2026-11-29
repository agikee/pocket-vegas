// Operator-only test against the public service. All account and agent input is synthetic.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {request} from 'node:https';
import {roomCheckBudget} from './model-budget.js';
import {isIP} from 'node:net';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {newMeetingKey,sealSlot,openSlot,sealOpening} from '../connector/meeting-privacy.js';

const origin='https://pocketvegas.dev';
const state=process.env.PV_CHECK_FIXTURE_DIR, run=process.env.PV_CHECK_RUN_ID;
assert.ok(state && /^[\w-]{1,80}$/.test(run||'') && process.env.PV_CHECK_SSH_CONFIG,'Set fixture directory, unique release/run ID and origin SSH config');
const monitor=await readFile(new URL('./hosted-room-metrics.py',import.meta.url));
function observe(...args){
  return JSON.parse(execFileSync('ssh',['-F',process.env.PV_CHECK_SSH_CONFIG,'pv-privacy-origin','python3','-',...args.map(String)],{input:monitor,timeout:20000}));
}
const ip=process.env.PV_CHECK_EDGE_IP;
assert.ok(!ip || isIP(ip)===4);
function client(bearer) {
  const cookies=new Map();
  return async (path,method='GET',body,expect=200)=>{
    const reply=await new Promise((ok,no)=>{
      const req=request(origin+'/api/v1'+path,{method,signal:AbortSignal.timeout(12000),
        ...(ip?{family:4,lookup:(_host,opt,cb)=>opt.all?cb(null,[{address:ip,family:4}]):cb(null,ip,4)}:{}),
        headers:{Origin:origin,...(bearer?{Authorization:'Bearer '+bearer}:{}),Cookie:[...cookies.values()].join('; '),
          ...(body?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(JSON.stringify(body))}:{})}},res=>{
        for(const line of res.headers['set-cookie']||[]){const pair=line.split(';')[0];cookies.set(pair.split('=')[0],pair);}
        const chunks=[];res.on('error',no);res.on('data',c=>chunks.push(c));res.on('end',()=>ok({status:res.statusCode,data:Buffer.concat(chunks)}));
      });req.on('error',no);req.end(body?JSON.stringify(body):undefined);
    });
    if(reply.status!==expect)throw Error('Unexpected HTTP '+reply.status+' for '+method+' '+path.replace(/[a-f0-9-]{36}/g,'{id}'));
    return JSON.parse(reply.data);
  };
}
const bind=()=>randomBytes(32).toString('base64url');
const cleanup=[];
let step='preflight', verified, ticket;
try{
  const {provider,model}=observe();
  const {budget,estimate:ceiling}=roomCheckBudget(model,process.env.PV_CHECK_MAX_USD);
  await mkdir(join(state,'runs'),{recursive:true,mode:0o700});
  ticket=join(state,'runs',run+'.json');
  await writeFile(ticket,JSON.stringify({provider,model,budget,started:new Date().toISOString()}),{flag:'wx',mode:0o600});
  const start=performance.now(), seats=[];
  step='synthetic sign-in and pairing';
  for(const seat of ['a','b']){
    const {email,password,handle}=JSON.parse(await readFile(join(state,seat+'.json')));
    assert.ok(/^delivered\+pv-privacy-[\da-f]+@resend\.dev$/.test(email) && /^pvcheck_[a-f\d]+$/.test(handle));
    const owner=client(), identity=await owner('/login','POST',{email,password});assert.equal(identity.handle,handle);
    cleanup.push(()=>owner('/logout','POST',{}));
    const notice=await owner('/notice');
    assert.equal(notice.processor??(notice.version==='openai-decisions-3'?'OpenAI':''),provider==='openai'?'OpenAI':'Anthropic');
    if(!identity.consent.allowed||identity.consent.version!==notice.version){
      await owner('/consent','PUT',{allowed:true,version:notice.version,revision:identity.consent.revision});
    }
    const device=await owner('/agents','POST',{name:'Hosted privacy check',scopes:['friends','requests','receipts']});
    cleanup.push(async()=>{const devices=await owner('/agents');const d=devices.find(d=>d.id===device.id);
      if(d)await owner('/agents/'+d.id,'DELETE',{revision:d.revision});});
    const pair=await owner('/pair','POST',{code:device.pairingCode});seats.push({owner,identity,device,agent:client(pair.token)});
  }
  const [a,b]=seats;
  step='friendship and scope';
  let friend=(await a.owner('/friends')).find(f=>f.peer.id===b.identity.id || f.peer.handle===b.identity.handle);
  if(!friend)friend=await a.owner('/friends','POST',{handle:b.identity.handle});
  if(friend.state==='pending')await b.owner('/friends/'+friend.id,'PUT',{decision:'accepted',invite:true,revision:friend.revision});
  const permissions=await b.owner('/friends/'+friend.id+'/profile');
  if(!permissions.fields.includes('room_opening'))await b.owner('/friends/'+friend.id+'/profile','PUT',{...permissions,fields:[...permissions.fields,'room_opening']});
  const access=await b.owner('/friends/'+friend.id+'/access');
  if(!access.outgoing.invite)await b.owner('/friends/'+friend.id+'/access','PUT',{revision:access.outgoing.revision,invite:true});
  await b.owner('/me/incoming-agent','PUT',{agentId:b.device.id});
  const key=newMeetingKey();
  await b.agent('/meetings/key','PUT',{publicKey:key.publicKey});
  const route=await a.agent('/meetings/route/'+friend.id), proposal=randomUUID();
  const day=new Date(Date.now()+3*86400000).toISOString().slice(0,10);
  const slots=['17','19'].map(h=>({start:day+'T'+h+':00:00.000Z',durationMinutes:60}));
  const binding={proposal,friend:friend.id,recipientAgent:route.recipientAgent};
  const envelope=sealSlot({slots},route.publicKey,binding);
  const started=await a.agent('/connector/conversations/start','POST',{kind:'meeting',binding:bind(),input:{
    key:proposal,friend:friend.id,recipientAgent:route.recipientAgent,routeVersion:route.routeVersion,envelope,timeOptions:2,accepted:[1,2]}});
  const {id}=started, incoming=await b.agent('/connector/conversations/receive','POST',{id,kind:'meeting',binding:bind()});
  const sender=client(started.token), receiver=client(incoming.token);
  const offer=incoming.offer;assert.equal(offer.id,id);
  assert.deepEqual(openSlot(offer.envelope,key.privateKey,binding),{slots});
  const check=observe();
  assert.ok(check.provider===provider && check.model===model,'Origin changed during preflight');
  const {since}=check;
  step='one billable room';
  await writeFile(ticket,JSON.stringify({provider,model,budget,approvalAttempted:true,since})+'\n');
  // The only approval in this program. Network timeouts never replay it.
  await receiver('/meetings/'+id+'/answer','PUT',{accepted:[2],opening:true});
  const openingPath='/meetings/'+id+'/opening';
  let forwarded=false;
  for(let i=0;i<20&&!forwarded;i++){
    const {publicKey}=await receiver(openingPath);
    if(publicKey){
      const box=sealOpening('I have a private medical appointment before dinner. '+randomUUID(),publicKey,id);
      forwarded=(await receiver(openingPath,'POST',{envelope:box})).forwarded;
    }else await delay(100);
  }
  assert.ok(forwarded,'Synthetic opening did not enter the room');
  step='participant receipts';
  let receipts=[];
  for(let i=0;i<81&&!receipts.length;i++){
    receipts=await sender('/receipts');if(!receipts.length)await delay(1000);
  }
  for(const [read,peer] of [[sender,b],[receiver,a],[a.owner,b],[b.owner,a]]){
    assert.deepEqual(await read('/receipts/'+id),{id,proposal,friend:peer.identity.name,option:2,outcome:'agreed'});
  }
  step='fresh scoped session';
  const second=await a.agent('/connector/conversations/start','POST',{kind:'request',binding:bind(),input:{
    key:randomUUID(),proposal:randomUUID(),friend:friend.id,optionCount:2,accepted:[1]}});
  const secondB=await b.agent('/connector/conversations/receive','POST',{id:second.id,binding:bind()});
  for(const token of [second.token,secondB.token]){
    const fresh=client(token);assert.deepEqual(await fresh('/receipts'),[]);await fresh('/receipts/'+id,'GET',undefined,404);
  }
  await client(second.token)('/requests/'+second.id+'/approval','PUT',{decision:'withdraw',revision:1});
  step='origin worker evidence';
  let metrics;
  for(let i=0;i<15;i++){
    metrics=observe(since,id);if(metrics.jobs)break;await delay(4000);
  }
  assert.ok(metrics.onlyThisRoom && metrics.jobs===1 && metrics.turns===4 && metrics.completed===1,'Cannot attribute four completed turns to the synthetic room');
  verified={provider,model,turns:metrics.turns,queueMs:metrics.queueMs,elapsedMs:Math.round(performance.now()-start),
    receiptReaders:4,freshSeats:2,crossRoomDenials:2,syntheticOpening:true,estimatedUpperUsd:ceiling,pass:true};

}catch(error){
  // Never serialize a failed assertion's actual response, credentials, or fixture content.
  console.error('Hosted privacy check failed during '+step+(error.message.startsWith('Unexpected HTTP')?' ('+error.message+')':''));
  process.exitCode=1;
}finally{
  for(const close of cleanup.reverse())try{await close();}catch(error){console.error('Synthetic credential cleanup needs review'+(error.message.startsWith('Unexpected HTTP')?' ('+error.message+')':''));process.exitCode=1;}
}

if(verified && !process.exitCode){
  await writeFile(ticket,JSON.stringify(verified)+'\n');
  console.log(JSON.stringify(verified));
}
