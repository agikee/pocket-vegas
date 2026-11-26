// Private synthetic qualification using the downloaded connector, native CLI hosts,
// and a loopback-only scheduling server. No host model credentials are loaded.
import assert from 'node:assert/strict';
import {execFile,execFileSync,spawn} from 'node:child_process';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {parseMeetingSentence} from '../connector/meetings.js';
import {resolveSlot} from '../connector/meeting-slot.js';
import {claudeTool} from './claude-host.js';
import {startHost} from './codex-app-server.js';
import {download,newSeat,revoke,startSeat} from './matrix-host.js';

const exec=promisify(execFile);
const dav='http://127.0.0.1:4817',zone='America/Los_Angeles',tag=randomBytes(6).toString('hex');
const root=await mkdtemp(join(tmpdir(),'pv-meeting-stage-'));
const ownerAdapter=fileURLToPath(new URL('../examples/owner-agent/caldav-provider.mjs',import.meta.url));
const vm=(...args)=>execFileSync('limactl',['shell','pv-product-stage','--',...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const actors=[], observed=new Map();
let relay, listener, listenerDone, receiver, sender;
const fmtUTC=t=>new Date(t).toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z');
const info=(s)=>console.log(s);
async function until(check,label,seconds=105) {
  const end=Date.now()+1000*seconds;
  for(;;){
    const result=await check();
    if(result)return result;
    if(Date.now()>end)throw Error('Timed out waiting for '+label);
    await delay(500);
  }
}
function credentials(user) {
  const password=vm('cat','pv-product/.local/meeting-provider/'+user+'.password');
  assert.match(password,/^[a-f0-9]{64}$/);
  return {username:user,password,organizer:user+'@example.invalid'};
}
function calendar(user) {return '/remote.php/dav/calendars/'+user+'/personal/';}
async function davCall(account,path,method,headers={},body,timeoutMs=8000) {
  return fetch(dav+path,{method,headers:{...headers,Authorization:'Basic '+Buffer.from(account.username+':'+account.password).toString('base64')},body,redirect:'error',signal:AbortSignal.timeout(timeoutMs)});
}
async function countUid(account,id) {
  const query='<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:prop-filter name="UID"><c:text-match collation="i;octet">'+id+'@pocketvegas</c:text-match></c:prop-filter></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>';
  const res=await davCall(account,calendar(account.username),'REPORT',{Depth:'1','Content-Type':'application/xml'},query);
  assert.equal(res.status,207);
  return [...(await res.text()).matchAll(/<(?:[\w-]+:)?response(?:\s|>)/gi)].length;
}
async function busy(account,slot,marker) {
  const t=Date.parse(slot.start);
  const body=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//PV//Stage//EN','BEGIN:VEVENT','UID:'+randomUUID(),'DTSTAMP:'+fmtUTC(Date.now()),
    'DTSTART:'+fmtUTC(t),'DTEND:'+fmtUTC(t+slot.durationMinutes*60000),'SUMMARY:'+marker,'END:VEVENT','END:VCALENDAR',''].join('\r\n');
  // A new synthetic principal lazily initializes its private calendar on the
  // first DAV write. Keep this setup delay outside the measured host operation.
  const path=calendar(account.username)+randomUUID()+'.ics';
  try{
    const response=await davCall(account,path,'PUT',{'Content-Type':'text/calendar','If-None-Match':'*'},body,30000);
    assert.equal(response.status,201);
  }catch(error){
    if(error.name!=='TimeoutError')throw error;
    const confirm=await davCall(account,path,'GET',{},undefined,15000);
    assert.equal(confirm.status,200,'Timed-out fixture write did not commit');
    assert.ok((await confirm.text()).includes(marker),'Committed fixture has the expected synthetic marker');
  }
}
// Lose exactly the first organizer write acknowledgment, after Nextcloud commits.
// Gate the following read so both owner consoles can be checked during recovery.
async function startRelay(user) {
  let dropped=false,hold=true;
  const writes=new Map();
  const proxy=createServer(async(req,res)=>{
    try {
      const path=new URL(req.url,'http://127.0.0.1').pathname;
      if(!path.startsWith(calendar(user))){res.writeHead(404).end();return;}
      if(dropped && hold && req.method==='GET'){res.writeHead(503).end();return;}
      const chunks=[];for await(const data of req)chunks.push(data);
      const headers={};
      for(const h of ['authorization','accept','content-type','depth','if-none-match'])if(req.headers[h])headers[h]=req.headers[h];
      const upstream=await fetch(dav+path,{method:req.method,headers,body:chunks.length?Buffer.concat(chunks):undefined,redirect:'error',signal:AbortSignal.timeout(8000)});
      const data=Buffer.from(await upstream.arrayBuffer());
      if(req.method==='PUT'){
        writes.set(path,1+(writes.get(path)||0));
        if(upstream.status===201 && !dropped){dropped=true;res.destroy();return;}
      }
      res.writeHead(upstream.status,{'Content-Type':upstream.headers.get('content-type')||'text/plain'});res.end(data);
    }catch{res.destroy();}
  });
  proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
  return {base:'http://127.0.0.1:'+proxy.address().port,writes,dropped:()=>dropped,release:()=>{hold=false;},
    close:async()=>{proxy.closeAllConnections();await new Promise(r=>proxy.close(r));}};
}
async function configure(seat,account,peer,base) {
  const dir=join(seat.profile,'.config','pocketvegas','connections',seat.agent.id);
  seat.bin=join(dir,'pocketvegas.mjs');seat.file=join(dir,'agent.json');
  const provider=join(seat.profile,'provider.json'),profile=join(seat.profile,'meeting.json');
  await writeFile(provider,JSON.stringify({...account,calendarUrl:base+calendar(account.username),contacts:{[peer.username]:peer.organizer}}),{mode:0o600});
  await writeFile(profile,JSON.stringify({timeZone:zone,durationMinutes:30,adapter:{command:process.execPath,args:[ownerAdapter,provider]}}),{mode:0o600});
  const r=await exec(process.execPath,[seat.bin,'meetings-configure',seat.file,profile],{cwd:seat.profile,env:seat.env});
  assert.equal(JSON.parse(r.stdout).configured,true);
}
const senderThread=randomUUID();
function nativeSpeech(seat,text){
  return claudeTool(seat.profile,seat.env,'pocketvegas-'+seat.agent.id.slice(0,12),'schedule_meeting',{},false,{text,parse:parseMeetingSentence},senderThread);
}
async function seen(seat,id,status) {
  const result=await seat.who.call('/meetings/'+id);
  assert.deepEqual(Object.keys(result).sort(),['direction','friend','friendId','id','status']);
  const key=seat.host+'/'+id;
  if(!observed.has(key))observed.set(key,new Set());
  observed.get(key).add(result.status);
  return result.status===status;
}
try {
  const script=await download(root); // Pins the private CA and verifies the room has no provider key.
  const product=fileURLToPath(new URL('..',import.meta.url));
  await exec(process.execPath,['bin/build-connector.js'],{cwd:product});
  const digest=async path=>createHash('sha256').update(await readFile(path)).digest('hex');
  const shipped=await digest(script);
  assert.equal(shipped,await digest(join(product,'.local/connect/pocketvegas.mjs')),'Update staging to match this checkout before running the host test');
  vm('sh','pv-product/test/meeting-provider-stage.sh',tag);
  const a=credentials('aster'+tag),b=credentials('robin'+tag);
  relay=await startRelay(a.username);
  sender=await newSeat(root,'sender','claude-code','Aster');actors.push(sender);
  receiver=await newSeat(root,'receiver','codex','Robin');actors.push(receiver);
  for(const [seat,account] of [[sender,a],[receiver,b]]){
    const owner=await seat.who.call('/me');
    await seat.who.call('/me/handle','PUT',{handle:account.username,previousHandle:owner.handle});
    await startSeat(seat,script,{privateCard:false});
  }
  await configure(sender,a,b,relay.base);await configure(receiver,b,a,dav);
  await receiver.who.call('/me/incoming-agent','PUT',{agentId:receiver.agent.id});
  const friend=await sender.who.call('/friends','POST',{handle:b.username});
  const accepted=await receiver.who.call('/friends/'+friend.id,'PUT',{revision:friend.revision,decision:'accepted',invite:true});
  assert.equal(accepted.outgoing.invite,true);
  info('Two isolated, verified hosts paired. Robin accepted and explicitly allowed incoming requests.');
  await receiver.stop();receiver.stop=async()=>{};
  const spoken='Schedule a meeting for tomorrow at 3 PM with Robin';
  const busySlot=resolveSlot('tomorrow at 4 PM',zone,30);
  const marker='private-'+randomUUID();
  await busy(b,busySlot,marker);
  info('The receiving owner’s synthetic conflict is ready.');
  const agreement=await nativeSpeech(sender,spoken);
  assert.equal(agreement.status,'pending');
  assert.deepEqual(agreement.slot,resolveSlot('tomorrow at 3 PM',zone,30));
  const duplicate=await nativeSpeech(sender,spoken);
  assert.equal(duplicate.id,agreement.id);
  const refusal=await nativeSpeech(sender,'Schedule a meeting for tomorrow at 4 PM with Robin');
  assert.equal(refusal.status,'pending');
  assert.equal(await seen(receiver,agreement.id,'pending'),true);
  assert.equal((await sender.who.call('/meetings')).length,2);
  info('The unmodified sentence reached Claude Code. With Codex offline, both offers stayed pending; resubmission reused the first request.');
  listener=spawn(process.execPath,[sender.bin,'meetings-listen',sender.file],{cwd:sender.profile,env:sender.env,stdio:'ignore'});
  listenerDone=once(listener,'close');
  const resumed=await startHost(receiver.profile,null,{registeredServer:'pocketvegas-'+receiver.agent.id.slice(0,12)});
  receiver.stop=resumed.close;
  // Host initialization alone starts the receiver. No request, answer, or prompt is sent to Robin.
  await until(()=>seen(receiver,agreement.id,'deciding'),'automatic recipient answer',30);
  await until(()=>seen(receiver,refusal.id,'deciding'),'automatic conflict answer',30);
  info('Codex resumed and checked Robin’s own calendar without a chat message.');
  const roomMarker='room-'+randomUUID();
  const sandbox=execFileSync('limactl',['shell','pv-product-stage','--','docker','exec','-i','pocketvegas-product-room-1','node',
    '--input-type=module','-',agreement.id,refusal.id,roomMarker],{input:await readFile(new URL('./meeting-stage-room.js',import.meta.url)),encoding:'utf8',timeout:25000});
  assert.deepEqual(JSON.parse(sandbox),{guests:2,turns:8,overlappingRooms:2});
  info('Two concurrent Linux guests each completed four turns. Each received only its own numbered approvals and distinct private dialogue.');
  await until(()=>relay.dropped(),'committed invitation with interrupted response');
  for(const seat of actors)assert.equal(await seen(seat,agreement.id,'agreed'),true);
  assert.equal(await countUid(a,agreement.id),1);
  relay.release();
  await until(()=>seen(sender,agreement.id,'booked'),'confirmed retry',30);
  for(const seat of actors) {
    await until(()=>seen(seat,refusal.id,'declined'),'released decline',15);
    assert.equal(await seen(seat,agreement.id,'booked'),true);
  }
  const name='pocketvegas-'+sender.agent.id.slice(0,12);
  const statuses=await claudeTool(sender.profile,sender.env,name,'meeting_status',{person:'Robin'},false,undefined,senderThread);
  assert.equal(statuses.find(r=>r.id===agreement.id)?.status,'booked');
  assert.equal(statuses.find(r=>r.id===refusal.id)?.status,'declined');
  assert.ok([marker,roomMarker].every(v=>!JSON.stringify(statuses).includes(v)));
  assert.deepEqual(await sender.invoke('meeting_status',{}),[]);
  assert.deepEqual(await resumed.invoke('meeting_status',{}),[]);
  assert.equal((await nativeSpeech(sender,spoken)).id,agreement.id);
  assert.equal(relay.writes.get(calendar(a.username)+agreement.id+'.ics'),1);
  for(const account of [a,b]){
    assert.equal(await countUid(account,agreement.id),1);
    assert.equal(await countUid(account,refusal.id),0);
  }
  info('Both owners and the originating chat saw booked and declined. Fresh chats on both hosts saw neither. The provider committed one organizer invitation and one attendee event after the lost acknowledgment.');
  await receiver.stop();receiver.stop=async()=>{};
  const canceled=await nativeSpeech(sender,'Schedule a meeting for tomorrow at 5 PM with Robin');
  assert.equal(canceled.status,'pending');
  await revoke(receiver);
  assert.equal(await seen(sender,canceled.id,'unavailable'),true);
  const stale=await startHost(receiver.profile,null,{registeredServer:'pocketvegas-'+receiver.agent.id.slice(0,12)});
  try{await stale.invoke('connection_status',{},true);}finally{await stale.close();}
  for(const account of [a,b])assert.equal(await countUid(account,canceled.id),0);
  info('Disconnecting the selected recipient invalidated its queued request and credential. Neither calendar received an invitation.');
  // Inspect only this run's synthetic rows. Keep marker strings out of database
  // queries and compare them locally without logging the underlying data.
  const ids=[agreement.id,refusal.id,canceled.id];
  for(const id of ids)assert.match(id,/^[a-f0-9-]{36}$/);
  const where=' IN ('+ids.map(id=>"'"+id+"'").join(',')+')';
  const rows=['requests','receipts','answers','meeting_routes','room_jobs'].map(table=>
    'SELECT to_jsonb(t) AS data FROM pv.'+table+' t WHERE '+(['requests','receipts'].includes(table)?'id':'request_id')+where).join(' UNION ALL ');
  const query="SELECT jsonb_build_array((SELECT count(*) FROM pv.receipts WHERE id"+where+"),"+
    "(SELECT count(*) FROM pv.answers WHERE request_id"+where+"),"+
    "(SELECT count(*) FROM pv.meeting_routes WHERE envelope IS NOT NULL AND request_id"+where+"),"+
    "(SELECT count(*) FROM pv.room_jobs WHERE request_id"+where+"),"+
    "(SELECT jsonb_agg(data) FROM ("+rows+") artifacts))";
  await until(async()=>{
    const [receipts,answers,envelopes,jobs,artifacts]=JSON.parse(vm('docker','exec','pocketvegas-product-db-1','psql','-XqAt','-U','pv_admin','-d','pocketvegas','-c',query));
    assert.ok([marker,roomMarker].every(v=>!JSON.stringify(artifacts).includes(v)),'Private marker reached a stored artifact');
    if(receipts===2 && !answers && !envelopes && !jobs)return true;
    await delay(2500);
  },'normal cleanup of envelopes, submitted answers, and room jobs',75);
  console.log(JSON.stringify({run:tag,connector:shipped,hosts:['Claude Code','Codex'],model:'scripted loopback',provider:'Nextcloud',cases:3,guests:2,overlappingRooms:2,turns:8,receipts:2,organizerWrites:1,recipientCopies:1,paidInference:0}));
} finally {
  if(listener){listener.kill();await listenerDone;}
  if(relay)await relay.close();
  for(const seat of actors){
    await seat.stop();
    const list=await seat.who.call('/agents');
    if(list.some(a=>a.id===seat.agent.id && a.state!=='revoked'))await revoke(seat);
  }
  await rm(root,{recursive:true,force:true,maxRetries:6,retryDelay:200});
}
