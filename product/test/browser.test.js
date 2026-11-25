import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { cluster,service,cleanup } from './harness.js';
import { productRoot } from '../src/db.js';
import { linkDevice } from '../connector/client.js';

async function register(page,origin,name) {
  const email=randomUUID()+'@example.invalid', password=randomUUID();
  await page.goto(origin);
  await page.getByLabel('Your name',{exact:true}).fill(name);
  await page.getByLabel('Email',{exact:true}).fill(email);
  await page.getByLabel('Password',{exact:true}).fill(password);
  await page.getByLabel('Allow OpenAI processing',{exact:true}).check();
  await page.getByRole('button',{name:'Create account'}).click();
  await page.getByRole('heading',{name:name.split(' ')[0]+'’s desk'}).waitFor();
  return {email,password};
}

test('two authenticated browser sessions share through a real connector and revoke in the console',async t=>{
  const db=await cluster(t), api=await service(t,db.pool('api'));
  const browser=await chromium.launch({channel:process.env.PV_CHROME_CHANNEL||'chrome',headless:true});
  cleanup(t,()=>browser.close());
  const one=await browser.newContext({viewport:{width:1440,height:900}}), two=await browser.newContext({viewport:{width:390,height:844}});
  const a=await one.newPage(),b=await two.newPage();
  await register(a,api.origin,'Aster Rhodes');await register(b,api.origin,'Robin Vale');
  await a.locator('nav').getByText('Friends').click();await b.locator('nav').getByText('Friends').click();
  const code=await b.locator('.share-code').textContent();await a.getByLabel('Their share code').fill(code);await a.getByRole('button',{name:'Send request'}).click();
  await a.getByText('Waiting for their reply').waitFor();await b.reload();await b.getByRole('button',{name:'Accept',exact:true}).click();
  await b.getByRole('link',{name:'Edit'}).waitFor();await a.reload();await a.getByRole('link',{name:'Edit'}).waitFor();
  await a.locator('nav').getByText('Agents').click();await a.getByRole('link',{name:'Link an agent',exact:true}).first().click();
  await a.getByLabel('Agent name').fill('Cedar');
  await a.getByLabel('Manage friends and inspect permissions').check();await a.getByLabel('Change invitation permissions').check();
  await a.locator('summary').click();
  await a.getByRole('button',{name:'Create pairing code'}).click();
  assert.equal(await a.locator('select[name=target]').evaluate(el=>el===document.activeElement),true);
  await a.getByLabel('Friend',{exact:true}).selectOption({label:'Robin Vale'});await a.getByLabel('Request invitations',{exact:true}).check();
  await a.getByRole('button',{name:'Create pairing code'}).click();
  const old=await a.getByLabel('One-time pairing code').inputValue();
  await a.getByRole('button',{name:'Close dialog'}).click();
  await a.getByRole('link',{name:'Manage',exact:true}).click();
  await a.getByRole('button',{name:'Get a new pairing code'}).click();
  await a.getByRole('dialog').waitFor();
  const rejected=await fetch(api.origin+'/api/v1/pair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:old})});
  assert.equal(rejected.status,401);
  const secret=await a.getByLabel('One-time pairing code').inputValue(), file=join(db.dir,'connector','cedar.json');
  await linkDevice(api.origin,secret,file);await a.getByRole('button',{name:'Check connection'}).click();
  const env={...process.env,PV_AGENT_FILE:file};
  const proc=spawn(process.execPath,['connector/cli.js','serve'],{cwd:productRoot,env,stdio:'ignore'});
  cleanup(t,async()=>{if(proc.exitCode===null && !proc.signalCode){const done=once(proc,'exit');proc.kill();await done;}});
  const mcp=new Client({name:'pocketvegas-qualification',version:'1'});
  await mcp.connect(new StdioClientTransport({command:process.execPath,args:[join(productRoot,'connector/cli.js'),'mcp'],env:{PV_AGENT_FILE:file},stderr:'pipe'}));
  cleanup(t,()=>mcp.close());
  assert.ok((await mcp.listTools()).tools.some(tool=>tool.name==='set_grant'));
  const list=JSON.parse((await mcp.callTool({name:'friends',arguments:{}})).content[0].text);
  assert.equal(list[0].peer.name,'Robin Vale');
  const identity=JSON.parse((await mcp.callTool({name:'connection_status',arguments:{}})).content[0].text);
  await a.locator('nav a[href="#agents"]').click();
  await a.getByRole('link',{name:'Manage',exact:true}).click();
  await a.getByRole('heading',{name:'Connection verified'}).waitFor();
  assert.equal(await a.getByRole('link',{name:'Choose receiving agent'}).count(),0);
  assert.match(await a.locator('.connection-panel').innerText(),/check its identity, manage friends, and change the invitation permissions you delegated/);
  await a.getByText('Update connector',{exact:true}).click();
  const update=a.locator('details[open]').filter({hasText:'Update connector'});
  const download=update.getByRole('link',{name:'Download setup file'});
  assert.equal(await download.getAttribute('href'),'/connect/pocketvegas.mjs');
  assert.equal(await download.getAttribute('download'),'pocketvegas.mjs');
  const command=await update.locator('#setup-command').textContent();
  assert.ok(command.endsWith(' setup codex '+api.origin+' '+identity.id));
  assert.equal(command.includes(secret),false);
  await a.bringToFront();
  await a.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:api.origin});
  await update.getByRole('button',{name:'Copy command'}).click();
  await update.getByRole('button',{name:'Copied'}).waitFor();
  assert.equal(await a.evaluate(()=>navigator.clipboard.readText()),command);
  await a.locator('nav').getByText('Requests').click();await a.getByRole('link',{name:'Agent controls'}).click();
  await a.getByLabel('Action',{exact:true}).selectOption('allow');await a.getByLabel('Friend',{exact:true}).selectOption({label:'Robin Vale'});await a.getByRole('button',{name:'Send to my agent'}).click();
  await a.getByText('Robin Vale can now send you requests.',{exact:false}).waitFor({timeout:10000});
  await a.locator('nav').getByText('Friends').click();await a.getByRole('link',{name:'Edit'}).click();
  assert.equal(await a.getByLabel('Allow Robin Vale to send me requests').isChecked(),true);
  await a.getByLabel('Allow Robin Vale to send me requests').uncheck();await a.getByRole('button',{name:'Save permissions'}).click();
  await a.getByText('Sharing permissions saved.').waitFor();
  assert.equal(JSON.parse((await mcp.callTool({name:'friends',arguments:{}})).content[0].text)[0].outgoing.invite,false);
  await b.locator('nav').getByText('Settings').click();await b.getByLabel('Keep external processing off').check();await b.getByRole('button',{name:'Save preference'}).click();
  await b.getByText('Processing preference saved.').waitFor();await b.reload();assert.equal(await b.getByLabel('Keep external processing off').isChecked(),true);
  assert.equal(await b.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
});

test('desktop and phone retain owner history while only the originating and chosen receiving chats read the result',async t=>{
 const {decide}=await import('../src/worker.js');
 const {runNextRoom}=await import('../src/room/supervisor.js');
 const {setTimeout:delay}=await import('node:timers/promises');
 const {agentApi}=await import('../connector/client.js');
 const db=await cluster(t),timing={intakeSeconds:300,decisionSeconds:4,releaseSeconds:4.5};
 const pools=Object.fromEntries(['api','decision','room'].map(r=>[r,db.pool(r)]));
 const serviceApi=await service(t,pools.api,null,{timing});
 const browser=await chromium.launch({channel:process.env.PV_CHROME_CHANNEL||'chrome',headless:true});
 cleanup(t,()=>browser.close());
 const marker='private-'+randomUUID();
 const pages=[],clients=[],mcpClients=[],logins=[],events=[],files=[];
 async function openChat(file,name,requestId){
   const host=new Client({name,version:'1'});
   const args=[join(productRoot,'connector/cli.js'),'chat-mcp',file];
   if(requestId)args.push('--receive',requestId);
   await host.connect(new StdioClientTransport({command:process.execPath,args,stderr:'pipe'}));
   cleanup(t,()=>host.close());
   return host;
 }
 const readReceipts=async host=>{
   const result=await host.callTool({name:'receipts',arguments:{}});
   assert.ok(!result.isError);
   return JSON.parse(result.content[0].text);
 };
 for(const [i,k] of ['A','B'].entries()){
   const ctx=await browser.newContext({timezoneId:'UTC',viewport:i?{width:390,height:844}:{width:1440,height:900}});
   const page=await ctx.newPage();pages.push(page);
   const name=i?'Robin Ross':'Aster West';
   page.on('pageerror',e=>events.push(e.message));
   logins.push(await register(page,serviceApi.origin,name));
   await page.locator('nav a[href="#settings"]').click();
   await page.locator('nav a[href="#agents"]').click();
   await page.getByRole('link',{name:'Link an agent',exact:true}).click();await page.getByLabel('Agent name').fill('Assistant '+k);
   for(const scope of ['Create and answer decision requests','Read decision receipts','Manage friends and inspect permissions'])await page.getByLabel(scope).check();
   await page.getByRole('button',{name:'Create pairing code'}).click();
   const file=join(db.dir,'device-'+k+'.json');files.push(file);
   await linkDevice(serviceApi.origin,await page.getByLabel('One-time pairing code').inputValue(),file);await page.getByRole('button',{name:'Check connection'}).click();
   clients.push(await agentApi(file));
   await page.locator('nav a[href="#friends"]').click();
 }
 const [a,b]=pages;
 await a.getByLabel('Their share code').fill(await b.locator('.share-code').textContent());await a.getByRole('button',{name:'Send request'}).click();
 await a.getByText('Waiting for their reply').waitFor();await b.reload();await b.getByRole('button',{name:'Accept',exact:true}).click();
 await b.getByRole('link',{name:'Edit'}).click();await b.getByLabel('Allow Aster West to send me requests').check();await b.getByRole('button',{name:'Save permissions'}).click();
 await b.getByText('Sharing permissions saved.').waitFor();
 await b.locator('nav a[href="#agents"]').click();
 await b.getByLabel('Receiving agent').selectOption({label:'Assistant B'});
 await b.getByRole('button',{name:'Save receiving agent'}).click();
 await b.getByText('Receiving agent saved.',{exact:true}).waitFor();
 const [friend]=await clients[0]('/friends');
 const proposal=randomUUID();
 mcpClients.push(await openChat(files[0],'sending-chat'));
 const created=await mcpClients[0].callTool({name:'create_request',arguments:{key:randomUUID(),friend:friend.id,proposal,optionCount:3,accepted:[2,3]}});
 const {id}=JSON.parse(created.content[0].text);
 for(const p of pages)await p.locator('nav a[href="#requests"]').click();
 await a.getByText('Sent for approval',{exact:true}).waitFor();
 await b.getByText('Review and answer in your agent’s own app.').waitFor();
 await b.getByText('Receive in a dedicated chat',{exact:true}).click();
 const selected=await b.locator('details[open] code').textContent();
 assert.equal(selected,id);
 mcpClients.push(await openChat(files[1],'receiving-chat',selected));
 assert.equal((await mcpClients[1].callTool({name:'answer_request',arguments:{id,decision:'approve',revision:1,accepted:[1,2]}})).isError,undefined);
 await b.getByText('Awaiting release',{exact:true}).waitFor();
 const shown=[];await runNextRoom(pools.room,{provider:input=>{
   shown.push(input);return {completion:Promise.resolve(marker)};
 }});
 assert.equal(shown.length,4);
 for(const p of pages)await p.locator('nav a[href="#desk"]').click();
 const bound=Date.now()+10000;while(!(await decide(pools.decision))&&Date.now()<bound)await delay(100);
 for(const [i,p] of pages.entries()){
   await p.getByRole('button',{name:'View receipt'}).waitFor({timeout:10000});
   await p.getByRole('button',{name:'View receipt'}).click();
   const modal=p.getByRole('dialog');await modal.getByText('Option 2 agreed').waitFor();
   assert.ok(!(await p.locator('body').innerText()).includes(marker));
   assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
   const released=await readReceipts(mcpClients[i]);
   assert.equal(released.length,1);assert.equal(released[0].option,2);
   assert.deepEqual(Object.keys(released[0]).sort(),['friend','id','option','outcome','proposal']);
   assert.ok(!JSON.stringify(released).includes(marker));
   assert.ok((await modal.innerText()).includes(released[0].id));
   await p.getByRole('button',{name:'Close dialog'}).click();
   if(i===0){
     const question=await p.locator('#result-prompt').innerText();
     await p.evaluate(()=>Object.defineProperty(navigator,'clipboard',{
       configurable:true,value:{writeText:async()=>{throw new DOMException('Clipboard permission denied','NotAllowedError');}}
     }));
     await p.getByRole('button',{name:'Copy prompt'}).click();
     await p.waitForFunction(()=>Boolean(window.getSelection()?.toString()),null,{timeout:5000});
     assert.equal(await p.evaluate(()=>window.getSelection().toString()),question+' Proposal reference: '+proposal);
   }
 }
 for(const [i,page] of pages.entries()){
   const fresh=await openChat(files[i],'fresh-chat-'+i);
   assert.deepEqual(await readReceipts(fresh),[]);
   const withKnownId=await fresh.callTool({name:'receipt',arguments:{id}});
   assert.equal(withKnownId.isError,true);
   const globalReceipt='pocketvegas://owner/decision-receipts';
   if(fresh.getServerCapabilities()?.resources)assert.ok(!(await fresh.listResources()).resources.some(r=>r.uri===globalReceipt));
   await assert.rejects(fresh.readResource({uri:globalReceipt}));
   await page.locator('nav a[href="#requests"]').click();
   await page.getByRole('button',{name:'View receipt'}).click();
   const modal=page.getByRole('dialog');
   await modal.getByText('Option 2 agreed').waitFor();
   await modal.getByText(id,{exact:true}).waitFor();
   await page.getByRole('button',{name:'Close dialog'}).click();
 }
 await serviceApi.restart();
 await a.locator('nav a[href="#settings"]').click();await a.getByRole('button',{name:'Sign out'}).click();
 await a.getByLabel('Email',{exact:true}).fill(logins[0].email);await a.getByLabel('Password',{exact:true}).fill(logins[0].password);
 await a.getByRole('button',{name:'Sign in'}).click();await a.getByRole('button',{name:'View receipt'}).waitFor();
 assert.deepEqual(events,[]);
});
