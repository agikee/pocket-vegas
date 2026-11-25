// Participant-operated study fixture. The synthetic menu stays in the agent VM.
// Every decision action is an explicit MCP call through the paired Codex host.
import { mkdtemp,readFile,rm,stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { startHost } from './codex-app-server.js';

const cafes=['Juniper Café','Lantern Café','Orchard Café'];
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const proposal=process.env.PV_CAFE_PROPOSAL;
const file=process.env.PV_AGENT_FILE;
const closed=Symbol('closed');

async function session(host){
 const rl=createInterface({input:process.stdin});
 const lines=rl[Symbol.asyncIterator]();
 async function ask(prompt){
   process.stdout.write(prompt+' ');
   const line=await lines.next();
   if(line.done)throw closed;
   return line.value.trim();
 }
 async function choose(items,label){
   if(!items.length)return null;
   items.forEach((item,i)=>console.log((i+1)+'. '+item.friend));
   const n=await ask(label+' (number, or Enter to cancel)');
   if(n==='')return null;
   const item=items[Number(n)-1];
   if(!/^\d+$/.test(n)||!item){console.log('Choose one of the listed numbers.');return null;}
   return item;
 }
 async function choices(){
   console.log(cafes.map((c,i)=>(i+1)+'. '+c).join('\n'));
   const text=await ask('Which cafés work for you? Enter numbers separated by commas, none, or Enter to cancel.');
   if(text==='')return null;
   if(text.toLowerCase()==='none')return [];
   const terms=text.split(',').map(s=>s.trim());
   if(terms.some(s=>!/^([1-3])$/.test(s))||new Set(terms).size!==terms.length){
     console.log('Enter each number once, for example 1,3.');return null;
   }
   return terms.map(Number);
 }
 async function send(){
   const friends=(await host.invoke('friends')).filter(f=>f.state==='accepted').map(f=>({...f,friend:f.peer.name}));
   if(!friends.length){console.log('There are no accepted friendships on this connection.');return;}
   const peer=await choose(friends,'Choose your friend');
   if(!peer)return;
   if(!peer.incoming.invite){console.log('Your friend has not enabled invitations from you.');return;}
   const accepted=await choices();if(!accepted)return;
   const sent=await host.invoke('create_request',{key:proposal,friend:peer.id,proposal,optionCount:cafes.length,accepted});
   console.log('Request sent. '+sent.id);
 }
 async function answer(){
   const requests=(await host.invoke('list_requests')).filter(r=>r.direction==='received'&&r.status==='pending'&&r.proposal===proposal&&r.optionCount===cafes.length);
   if(!requests.length){console.log('There is no incoming café request awaiting your answer.');return;}
   const req=await choose(requests,'Answer a request from');if(!req)return;
   const accepted=await choices();if(!accepted)return;
   await host.invoke('answer_request',{id:req.id,revision:req.revision,decision:'approve',accepted});
   console.log('Answer submitted. The receipt is released about 65 seconds after approval.');
 }
 async function receipts(){
   const all=(await host.invoke('receipts')).filter(r=>r.proposal===proposal);
   if(!all.length){console.log('No released café receipt yet.');return;}
   for(const r of all){
     const result=r.outcome==='agreed'?'Option '+r.option+' · '+cafes[r.option-1]:r.outcome==='no_agreement'?'No agreement':'Unavailable';
     console.log(result+'\nWith '+r.friend+'\nReceipt '+r.id);
   }
 }
 try{
   console.log('Your café exercise');
   for(;;){
     const op=(await ask('Choose send, answer, receipt or quit.')).toLowerCase();
     try{
       if(op==='quit')break;
       if(op==='send')await send();
       else if(op==='answer')await answer();
       else if(op==='receipt')await receipts();
       else console.log('Choose one of the listed actions.');
     }catch(err){
       if(err===closed)throw err;
       console.log('The agent could not finish that action. Check the connection and permissions, then retry.');
     }
   }
 }catch(err){if(err!==closed)throw err;}finally{rl.close();}
}

let profile,host;
try{
 if(!file||!uuid.test(proposal||''))throw Error('Open the prepared participant terminal to load the café exercise.');
 const info=await stat(file).catch(()=>null);
 if(!info)throw Error('Pair this terminal with your agent first.');
 if(info.mode&0o077)throw Error('The pairing credential must be private.');
 const {origin}=JSON.parse(await readFile(file,'utf8'));
 if(origin!=='https://127.0.0.1:4443')throw Error('Use your staging agent for this exercise.');
 profile=await mkdtemp(join(tmpdir(),'pv-cafe-host-'));
 host=await startHost(join(profile,'profile'),file,{caFile:process.env.NODE_EXTRA_CA_CERTS});
 await session(host);
}catch(error){console.error(error.message);process.exitCode=1;}
finally{if(host)await host.close();if(profile)await rm(profile,{recursive:true,force:true});}
