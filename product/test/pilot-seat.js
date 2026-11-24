// Runs inside one pilot VM. The coordinator can send pairing and routing
// metadata. Each seat derives its own answer from its local synthetic record.
import assert from 'node:assert/strict';
import { createHash,randomUUID } from 'node:crypto';
import { mkdtemp,readFile,readdir,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { linkDevice,agentApi } from '../connector/client.js';
import { deliver,receiptSink } from '../connector/delivery.js';
import { startHost } from './codex-app-server.js';

const role=process.argv[2];
assert.ok(['sender','recipient'].includes(role));
const dir=await mkdtemp(join(tmpdir(),'pv-seat-')),file=join(dir,'device.json');
const labels=['Synthetic ash','Synthetic birch','Synthetic cedar'];
const permitted=role==='sender'?labels.slice(1):labels.slice(0,2);
const accepted=permitted.map(label=>labels.indexOf(label)+1);
let host,api,device,proposal,requestId;
async function run(msg){
 switch(msg.op){
  case 'pair':{
   assert.ok(!device);
   proposal=msg.proposal;
   device=await linkDevice('https://127.0.0.1:4443',msg.code,file);
   api=await agentApi(file);
   host=await startHost(join(dir,'first'),file,{caFile:process.env.NODE_EXTRA_CA_CERTS});
   assert.equal((await host.invoke('delegation')).id,device.id);
   const machine=await readFile('/etc/machine-id','utf8');
   const boot=await readFile('/proc/sys/kernel/random/boot_id','utf8');
   const hash=value=>createHash('sha256').update(value.trim()).digest('hex');
   return {machine:hash(machine),boot:hash(boot),agent:device.id};
  }
  case 'propose':{
   assert.equal(role,'sender');
   const friend=(await host.invoke('friends')).find(f=>f.peer.name===msg.peer&&f.state==='accepted');
   assert.ok(friend?.incoming.invite);
   const created=await host.invoke('create_request',{key:randomUUID(),friend:friend.id,proposal,optionCount:labels.length,accepted});
   requestId=created.id;
   await host.close();host=null;
   return {id:requestId};
  }
  case 'answer':{
   assert.equal(role,'recipient');
   const incoming=(await host.invoke('list_requests')).find(r=>r.id===msg.id&&r.proposal===proposal&&r.direction==='received');
   assert.equal(incoming?.optionCount,labels.length);
   requestId=incoming.id;
   await host.invoke('answer_request',{id:requestId,revision:incoming.revision,decision:'approve',accepted});
   await host.close();host=null;
   return {approved:true};
  }
  case 'verify':{
   // Simulate interruption between the durable journal write and the remote ACK.
   const sink=await receiptSink(file);
   const lostAck=Error('Test delivery interrupted before acknowledgement');
   await assert.rejects(deliver((path,method,...rest)=>{
     if(method==='PUT')throw lostAck;return api(path,method,...rest);
   },sink),err=>err===lostAck);
   assert.equal(await deliver(api,sink),1);
   assert.equal(await deliver(api,sink),0);
   const journal=join(file+'.receipts',device.id);
   assert.deepEqual(await readdir(journal),[requestId+'.json']);
   const saved=JSON.parse(await readFile(join(journal,requestId+'.json'),'utf8'));
   host=await startHost(join(dir,'reconnected'),file,{caFile:process.env.NODE_EXTRA_CA_CERTS});
   const received=await host.invoke('receipt',{id:requestId});
   const expected={id:requestId,friend:msg.peer,proposal,option:2,outcome:'agreed'};
   assert.deepEqual(received,expected);assert.deepEqual(saved,expected);
   assert.equal(labels[received.option-1],permitted.find(label=>label===labels[1]));
   return {id:received.id,proposal:received.proposal,option:received.option,journalEntries:1};
  }
  default:throw Error('Unknown pilot operation');
 }
}
try{
 for await(const line of createInterface({input:process.stdin})){
   const msg=JSON.parse(line);
   try{console.log(JSON.stringify({result:await run(msg)}));}
   catch(error){console.error('Pilot seat failed during '+msg.op+' ('+error.name+')');console.log(JSON.stringify({failed:msg.op}));process.exitCode=1;break;}
 }
}finally{if(host)await host.close();await rm(dir,{recursive:true,force:true});}
