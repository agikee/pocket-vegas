import assert from 'node:assert/strict';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {chromium} from 'playwright';
import {decide} from '../src/worker.js';
import {cleanup, client, cluster, service} from './harness.js';

// Exercise the owner-facing paths and their real read models. Synthetic agent
// credentials stand in for the two host/provider processes in this browser test.
test('owners claim handles, find each other, route and follow one meeting through booking', async t => {
  const db=await cluster(t);
  const api=await service(t, db.pool('api'), null, {timing:{intakeSeconds:180,decisionSeconds:0.4,releaseSeconds:0.7}});
  const browser=await chromium.launch({channel:process.env.PV_CHROME_CHANNEL||'chrome',headless:true});
  cleanup(t,()=>browser.close());
  const pages=await Promise.all([{width:1280,height:860},{width:320,height:740}].map(viewport=>browser.newPage({viewport})));
  const [a,b]=pages, errors=[];
  const button=(p,name)=>p.getByRole('button',{name,exact:true});
  const nav=(p,path)=>p.locator('nav a[href="#'+path+'"]').click();
  const heading=(p,name)=>p.getByRole('heading',{name,exact:true}).waitFor();
  async function ownerCall(p, path, method='GET', body){
    const result=await p.request.fetch(api.origin+'/api/v1'+path,{method,headers:{Origin:api.origin},data:body});
    assert.equal(result.status(),200,path);
    return result.json();
  }
  async function capture(p, name){
    assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,name);
    if(process.env.PV_CONSOLE_CAPTURE_DIR)await p.screenshot({path:join(process.env.PV_CONSOLE_CAPTURE_DIR,name+'.png'),fullPage:true});
  }
  async function accept(p){
    const agreement=p.getByRole('checkbox',{name:/I agree to the Terms of Service/});
    await agreement.check();
    await button(p,'Create account').click();
  }
  async function signup(p,name,handle){
    p.on('pageerror',e=>errors.push(e.message));
    await p.goto(api.origin+'/#signup');
    assert.equal(await p.getByRole('checkbox',{name:/I agree to the Terms of Service/}).isChecked(),false);
    await p.getByLabel('Your name',{exact:true}).fill(name);
    await p.getByLabel('Public handle',{exact:true}).fill(handle);
    await p.getByLabel('Email',{exact:true}).fill(randomUUID()+'@example.invalid');
    await p.getByLabel('Password',{exact:true}).fill(randomUUID());
    await accept(p);
  }
  await signup(a,'Aster Finch','aster_finch');
  await heading(a,'Aster’s desk');
  await nav(a,'settings');
  const assigned=await a.locator('.handle-text').textContent();
  assert.equal(assigned,'@aster_finch');
  await a.getByText('Change handle',{exact:true}).click();
  await a.getByLabel('Public handle',{exact:true}).fill('@aster');
  await button(a,'Save handle').click();
  await a.getByText('@aster',{exact:true}).waitFor();
  await signup(b,'Robin Reed','@ASTER');
  await b.getByRole('alert').waitFor();
  assert.equal(await b.getByLabel('Public handle',{exact:true}).evaluate(el=>el===document.activeElement),true);
  assert.equal(await b.getByLabel('Your name',{exact:true}).inputValue(),'Robin Reed');
  await b.getByLabel('Public handle',{exact:true}).fill('@Robin');
  await accept(b);
  await heading(b,'Robin’s desk');

  await nav(a,'friends');
  const lookup=a.getByLabel('Their PocketVegas handle');
  await lookup.fill('@rob');
  await button(a,'Find person').click();
  await a.getByText('No other person found.',{exact:false}).waitFor();
  await lookup.fill('@ROBIN');
  await lookup.press('Enter');
  await a.locator('#person-match').getByText('@robin',{exact:true}).waitFor();
  assert.equal((await ownerCall(a,'/friends')).length,0);
  await nav(b,'friends');
  const draft=b.getByLabel('Their PocketVegas handle');
  await draft.fill('@pending_search');
  await draft.focus();
  await button(a,'Send friend request').click();
  const grant=b.getByLabel('Allow Aster Finch to send me requests');
  await grant.waitFor();
  assert.equal(await draft.inputValue(),'@pending_search');
  assert.equal(await draft.evaluate(el=>el===document.activeElement),true);
  assert.equal(await grant.isChecked(),false);
  await grant.check();
  await capture(b,'incoming-permission-phone');
  await lookup.fill('@another_draft');
  await lookup.focus();
  await button(b,'Accept').click();
  await b.getByRole('link',{name:'Edit'}).waitFor();
  await a.getByRole('link',{name:'Edit'}).waitFor();
  assert.equal(await lookup.inputValue(),'@another_draft');
  assert.equal(await lookup.evaluate(el=>el===document.activeElement),true);
  const [friend]=await ownerCall(a,'/friends');
  assert.equal(friend.incoming.invite,true);
  assert.equal(friend.outgoing.invite,false);

  await b.getByRole('link',{name:'Edit'}).click();
  const editor=b.locator('form[data-op="friend-profile"]');
  const baseline=await ownerCall(b,'/friends/'+friend.id+'/profile');
  assert.deepEqual(baseline.fields,[]);
  assert.equal(await editor.getByLabel('Free/busy availability',{exact:false}).isChecked(),false);
  assert.equal(await editor.getByLabel('Private opening statement').isChecked(),false);
  await editor.getByLabel('Private opening statement').check();
  await editor.getByText('Add a field by name',{exact:true}).click();
  await editor.getByLabel('Field name').fill('dining_preferences');
  await editor.getByRole('button',{name:'Add field'}).click();
  await editor.getByLabel('Daily request limit').fill('3');
  assert.match(await editor.locator('[data-profile-summary]').innerText(),/private opening statement, and dining preferences/);
  await capture(b,'friend-delegate-profile-phone');
  await editor.getByRole('button',{name:'Save delegate profile'}).click();
  await b.getByText('Delegate profile saved.',{exact:true}).waitFor();
  const saved=await ownerCall(b,'/friends/'+friend.id+'/profile');
  assert.deepEqual(saved.fields.toSorted(),['dining_preferences','room_opening']);
  assert.equal(saved.dailyLimit,3);
  assert.deepEqual((await ownerCall(a,'/friends/'+friend.id+'/profile')).fields,[]);
  await editor.getByLabel('Daily request limit').fill('4');
  await ownerCall(b,'/friends/'+friend.id+'/profile','PUT',{...saved,dailyLimit:5});
  await editor.getByRole('button',{name:'Save delegate profile'}).click();
  const reload=editor.getByRole('button',{name:'Reload saved settings'});
  await reload.waitFor();
  assert.equal(await editor.getByLabel('Daily request limit').inputValue(),'4');
  await reload.click();
  await editor.locator('[name="dailyLimit"][value="5"]').waitFor();

  async function pair(p,name,scopes){
    const agent=await ownerCall(p,'/agents','POST',{name,scopes});
    const pair=await ownerCall(p,'/pair','POST',{code:agent.pairingCode});
    return {id:agent.id,call:client(api.origin,pair.token).call};
  }
  const scopes=['friends','requests','receipts'];
  const sender=await pair(a,'Aster’s agent',scopes);
  const receiver=await pair(b,'Robin’s agent',scopes);
  await pair(b,'Read only',['receipts']);
  const muse=await ownerCall(b,'/agents','POST',{host:'muse',name:'Hosted Muse',scopes});
  await ownerCall(b,'/agents/'+muse.id+'/hosted','POST',{revision:muse.revision});
  const dots=await ownerCall(b,'/agents','POST',{host:'dots',name:'Hosted Dots',scopes});
  const verifier=randomBytes(32).toString('base64url');
  const oauth={client_id:'pocketvegas-dots',resource:api.origin+'/mcp',redirect_uri:'https://chatgpt.com/connector_platform_oauth_redirect'};
  const localGrant=(path,fields)=>fetch(api.origin+path,{method:'POST',redirect:'manual',headers:{Origin:api.origin},body:new URLSearchParams(fields)});
  const approval=await localGrant('/oauth/authorize',{...oauth,response_type:'code',state:randomUUID(),pair:dots.pairingCode,
    code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')});
  assert.equal(approval.status,303);
  const code=new URL(approval.headers.get('Location')).searchParams.get('code');
  assert.equal((await localGrant('/oauth/token',{...oauth,grant_type:'authorization_code',code_verifier:verifier,code})).status,200);
  const hosted=(await ownerCall(b,'/agents')).filter(item=>[muse.id,dots.id].includes(item.id));
  assert.ok(hosted.length===2&&hosted.every(item=>item.state==='linked'));
  await receiver.call('/meetings/key','PUT',{publicKey:randomBytes(32).toString('base64url')});
  await nav(b,'agents');
  const select=b.getByLabel('Receiving agent');
  await select.waitFor();
  assert.deepEqual(await select.locator('option').allTextContents(),['No agent selected','Robin’s agent']);
  assert.match(await b.locator('#receiving-help').textContent(),/connect your private availability source and keep the PocketVegas connector running/);
  await select.selectOption(receiver.id);
  await button(b,'Save receiving agent').click();
  await b.getByText('Receiving agent saved.',{exact:true}).waitFor();
  await b.reload();
  await select.waitFor();
  assert.equal(await select.inputValue(),receiver.id);
  await capture(b,'receiving-agent-phone');

  const offer=await sender.call('/meetings/route/'+friend.id);
  const input={key:randomUUID(),friend:friend.id,recipientAgent:offer.recipientAgent,routeVersion:offer.routeVersion,envelope:randomBytes(128).toString('base64url')};
  const {id,token}=await sender.call('/connector/conversations/start','POST',{kind:'meeting',binding:randomBytes(32).toString('base64url'),input});
  const participantA=client(api.origin,token);
  await Promise.all(pages.map(p=>nav(p,'requests')));
  await Promise.all(pages.map(p=>heading(p,'Pending')));
  await a.getByRole('button',{name:'Withdraw request'}).focus();
  const selected=await receiver.call('/connector/conversations/receive','POST',{id,kind:'meeting',binding:randomBytes(32).toString('base64url')});
  await client(api.origin,selected.token).call('/meetings/'+id+'/answer','PUT',{available:true});
  await Promise.all(pages.map(p=>heading(p,'Awaiting result')));
  assert.equal(await a.getByRole('button',{name:'Withdraw request'}).evaluate(el=>el===document.activeElement),true);
  await delay(700);
  assert.equal(await decide(db.pool('decision')),true);
  await Promise.all(pages.map(p=>heading(p,'Agreed')));
  await capture(a,'agreement-desktop');
  await participantA.call('/meetings/'+id+'/book','POST',{});
  assert.equal((await ownerCall(b,'/meetings/'+id)).status,'agreed');
  await participantA.call('/meetings/'+id+'/book','PUT',{confirmed:true});
  await Promise.all(pages.map(p=>heading(p,'Booked')));
  await capture(b,'booking-phone');
  for(const p of pages){
    assert.equal((await p.locator('main').innerText()).includes('Option 1'),false);
    assert.equal((await p.locator('main').innerText()).includes(id),false);
    await nav(p,'desk');
    await heading(p,'Booked');
  }
  await nav(b,'agents');
  await select.selectOption('');
  await button(b,'Save receiving agent').click();
  await b.getByText('Receiving agent cleared.',{exact:true}).waitFor();
  assert.equal((await ownerCall(b,'/me')).incomingAgentId,null);
  assert.deepEqual(errors,[]);
});
