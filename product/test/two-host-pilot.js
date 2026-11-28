// Two external Linux guests, two original Codex hosts and the existing HTTPS
// release. Run explicitly with the prerequisites in docs/two-host-pilot.md.
import assert from 'node:assert/strict';
import { spawn,execFileSync } from 'node:child_process';
import { createHash,randomUUID,X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { get } from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright';

// Default to the current native conversation qualification on this machine.
// The archived two-VM pilot requires its matching service and physical topology.
const historicalFlag='--historical=1b87a98';
if(process.argv.length===2){
  console.log('Running scoped native Codex and Claude Code checks on this machine. The historical two-VM pilot requires '+historicalFlag+' and its private staging release.');
  await import('./conversation-hosts.js');
}else if(process.argv[2]!==historicalFlag){
  throw Error('Use no arguments for current native qualification, or '+historicalFlag+' with the matching historical staging stack. See docs/qualification.md.');
}else{
  process.argv.splice(2,1);
  const check=execFileSync('limactl',['shell','pv-product-stage','--','docker','exec','pocketvegas-product-db-1',
    'psql','-XqAt','-U','pv_admin','-d','pocketvegas','-c',"SELECT to_regclass('pv.conversation_rooms') IS NULL"],{encoding:'utf8'}).trim();
  if(check!=='t')throw Error('The historical two-VM pilot requires a pre-conversation staging release.');
const origin='https://127.0.0.1:4443';
const [first,second]=process.argv.slice(2);
assert.ok([first,second].every(s=>typeof s==='string'&&/^pv-pilot-[a-z0-9-]+$/.test(s))&&first!==second,
  'Supply the names of two distinct dedicated pv-pilot-* guests');
assert.ok(process.env.PV_STAGE_CA,'Supply the staging public CA file');
execFileSync('limactl',['shell','pv-product-stage','--','sh','-ceu',
  'cd ~/pv-product && docker compose -f deploy/compose.yaml exec -T room node -e "process.exit(process.env.PV_OPENAI_API_KEY||process.env.PV_ANTHROPIC_API_KEY ? 1 : 0)"']);

// Verify the actual endpoint, including its IP SAN, before pinning just that
// leaf public key in the disposable Chromium process. System trust is untouched.
async function stagingPin(ca){
 return new Promise((ok,no)=>{
   const req=get(origin+'/api/v1/health',{ca,timeout:5000},res=>{
     try{
       assert.ok(res.socket.authorized);assert.equal(res.statusCode,200);
       const cert=new X509Certificate(res.socket.getPeerCertificate().raw);
       const key=cert.publicKey.export({type:'spki',format:'der'});res.resume();
       ok(createHash('sha256').update(key).digest('base64'));
     }catch(e){res.resume();no(e);}
   });
   req.on('error',no);req.on('timeout',()=>req.destroy(Error('Staging timed out')));
 });
}

function connectSeat(vm,role){
 const cfg=join(process.env.LIMA_HOME||join(homedir(),'.lima'),vm,'ssh.config');
 const proc=spawn('ssh',['-T','-F',cfg,'-S','none','-o','ControlMaster=no','-o','ExitOnForwardFailure=yes',
   '-o','StrictHostKeyChecking=yes','-R','127.0.0.1:4443:127.0.0.1:4443','lima-'+vm,
   'cd ~/pv-pilot/product && PATH="$HOME/pv-pilot/tools/bin:$PATH" NODE_EXTRA_CA_CERTS="$HOME/pv-pilot/stage-ca.crt" exec "$HOME/pv-pilot/tools/bin/node" test/pilot-seat.js '+role
 ],{stdio:['pipe','pipe','inherit']});
 const closed=once(proc,'close').catch(()=>{});
 const lines=createInterface({input:proc.stdout})[Symbol.asyncIterator]();
 proc.stdin.on('error',()=>{});
 return {call:async msg=>{
   proc.stdin.write(JSON.stringify(msg)+'\n');
   let timer;
   try{
     const timeout=new Promise((_,no)=>{timer=setTimeout(()=>no(Error('Seat timeout at '+msg.op)),45000);});
     const reply=await Promise.race([lines.next(),timeout]);
     assert.ok(!reply.done,'Seat disconnected during '+msg.op);
     const data=JSON.parse(reply.value);
     assert.ok(data.result,'Seat failed during '+msg.op);return data.result;
   }finally{clearTimeout(timer);}
 },close:async()=>{
   proc.stdin.end();const timer=setTimeout(()=>proc.kill(),4000);
   try{await closed;}finally{clearTimeout(timer);}
 }};
}

async function signup(page,name){
 await page.goto(origin);
 await page.getByLabel('Your name',{exact:true}).fill(name);
 await page.getByLabel('Email',{exact:true}).fill(randomUUID()+'@example.invalid');
 await page.getByLabel('Password',{exact:true}).fill(randomUUID());
 await page.getByLabel('Keep external processing off',{exact:true}).check();
 await page.getByRole('button',{name:'Create account'}).click();
 await page.getByRole('heading',{name:name.split(' ')[0]+'’s desk'}).waitFor();
}
async function pairOwner(page,name,seat,proposal){
 await signup(page,name);
 await page.locator('nav a[href="#settings"]').click();
 await page.getByLabel('Allow OpenAI processing',{exact:true}).check();
 await page.getByRole('button',{name:'Save preference'}).click();
 await page.getByText('Processing preference saved.').waitFor();await page.reload();
 assert.ok(await page.getByLabel('Allow OpenAI processing',{exact:true}).isChecked());
 await page.locator('nav a[href="#agents"]').click();
 await page.getByRole('link',{name:'Link an agent',exact:true}).click();
 await page.getByLabel('Agent name',{exact:true}).fill('Pilot agent');
 for(const permission of ['Create and answer decision requests','Read decision receipts','Manage friends and inspect permissions']){
   await page.getByLabel(permission,{exact:true}).check();
 }
 await page.getByRole('button',{name:'Create pairing code'}).click();
 const code=await page.getByLabel('One-time pairing code').inputValue();
 const identity=await seat.call({op:'pair',code,proposal});
 await page.getByRole('button',{name:'Check connection'}).click();
 await page.locator('nav a[href="#friends"]').click();
 return identity;
}
async function allowInvitation(sender,recipient,senderName){
 await sender.getByLabel('Their share code').fill(await recipient.locator('.share-code').textContent());
 await sender.getByRole('button',{name:'Send request'}).click();
 await sender.getByText('Waiting for their reply').waitFor();
 await recipient.reload();await recipient.getByRole('button',{name:'Accept',exact:true}).click();
 await recipient.getByRole('link',{name:'Edit'}).click();
 const invite=recipient.getByLabel('Allow '+senderName+' to send me requests');
 assert.equal(await invite.isChecked(),false);await invite.check();
 await recipient.getByRole('button',{name:'Save permissions'}).click();
 await recipient.getByText('Sharing permissions saved.').waitFor();await recipient.reload();
 assert.ok(await invite.isChecked());
}
async function checkDesk(page,peer,id,proposal){
 await page.locator('nav a[href="#desk"]').click();
 const open=page.getByRole('button',{name:'View receipt'});
 await open.waitFor({timeout:100000});await open.click();
 const dialog=page.getByRole('dialog');
 const kv=await dialog.locator('dl > div').evaluateAll(rows=>Object.fromEntries(rows.map(row=>[
   row.querySelector('dt').textContent,row.querySelector('dd').textContent
 ])));
 assert.deepEqual(kv,{Result:'Option 2 agreed',With:peer,'Proposal reference':proposal,Receipt:id});
}

const ca=await readFile(process.env.PV_STAGE_CA),pin=await stagingPin(ca);
const browser=await chromium.launch({channel:process.env.PV_CHROME_CHANNEL||'chrome',headless:true,
 args:['--ignore-certificate-errors-spki-list='+pin]});
const seats=[connectSeat(first,'sender'),connectSeat(second,'recipient')];
try{
 const pages=await Promise.all([0,1,2].map(async()=>{
   const context=await browser.newContext();
   await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
   return context.newPage();
 }));
 const [a,b,third]=pages;
 const nonce=randomUUID().slice(0,8),names=['Aster '+nonce,'Robin '+nonce],proposal=randomUUID();
 const [left,right]=await Promise.all([
   pairOwner(a,names[0],seats[0],proposal),pairOwner(b,names[1],seats[1],proposal),signup(third,'Observer '+nonce)
 ]);
 assert.notEqual(left.machine,right.machine);assert.notEqual(left.boot,right.boot);assert.notEqual(left.agent,right.agent);
 await allowInvitation(a,b,names[0]);
 const {id}=await seats[0].call({op:'propose',peer:names[1]});
 await seats[1].call({op:'answer',id});
 await Promise.all([checkDesk(a,names[1],id,proposal),checkDesk(b,names[0],id,proposal)]);
 for(const [i,seat] of seats.entries()){
   const result=await seat.call({op:'verify',peer:names[1-i]});
   assert.deepEqual(result,{id,proposal,option:2,journalEntries:1});
 }
 const outsider=await third.evaluate(async id=>{
   const r=await fetch('/api/v1/receipts/'+id);
   const list=await fetch('/api/v1/receipts');
   return {lookup:r.status,list:list.status,count:(await list.json()).length};
 },id);
 assert.deepEqual(outsider,{lookup:404,list:200,count:0});
 console.log(JSON.stringify({distinctVMs:2,pairedCodexHosts:2,ownerConsoles:2,option:2,
   receiptFingerprint:createHash('sha256').update(id).digest('hex').slice(0,16),
   journalEntriesAfterRetry:[1,1],outsiderLookup:404,paidInference:false}));
}finally{await Promise.allSettled(seats.map(s=>s.close()));await browser.close();}
}
