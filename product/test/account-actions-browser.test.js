import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {chromium} from 'playwright';
import {cleanup,client,cluster,service} from './harness.js';

test('a password reset and a deletion require a deliberate submit and keep the email token off the screen and address bar',async t=>{
  const mail=[];
  const email={apiKey:'fake-resend',from:'accounts@example.invalid',transport:async(_url,{body})=>{
    const {text,to}=JSON.parse(body);
    mail.push({to:to[0],url:new URL(text.match(/^http[^\s]+/m)[0])});
    return Response.json({id:randomUUID()});
  }};
  const db=await cluster(t),api=await service(t,db.pool('api'),null,{email});
  const owner=client(api.origin),other=client(api.origin);
  const notice=await owner.call('/notice');
  assert.equal(notice.accountEmailAvailable,true);
  async function enroll(agent,name){
    const address=name+'@example.invalid',password=randomUUID();
    assert.equal((await agent.raw('/auth/email/start','POST',{email:address,destination:'desk'})).status,202);
    const {url}=mail.at(-1);
    await agent.call('/auth/email/open','POST',{token:url.hash.split('/').at(-1)});
    const {draftId}=await agent.call('/auth/email/pending');
    await agent.call('/signup','POST',{draftId,name,handle:name,password,termsVersion:notice.termsVersion,
      privacyVersion:notice.privacyVersion,consentVersion:notice.version,agreementAccepted:true,consentAllowed:true});
    return {address,password};
  }
  const first=await enroll(owner,'jordan'),second=await enroll(other,'robin');
  const browser=await chromium.launch({channel:process.env.PV_CHROME_CHANNEL||'chrome'});
  cleanup(t,()=>browser.close());
  const desktop=await browser.newPage({viewport:{width:1280,height:800}});
  const phone=await browser.newPage({viewport:{width:320,height:720}});
  for(const page of [desktop,phone])page.setDefaultTimeout(4000);
  async function signIn(page,person){
    await page.goto(api.origin+'/#login');
    await page.getByLabel('Email',{exact:true}).fill(person.address);
    await page.getByLabel('Password',{exact:true}).fill(person.password);
    await page.getByRole('button',{name:'Sign in',exact:true}).click();
    await page.getByRole('heading',{name:/’s desk$/}).waitFor();
  }
  async function scrubbed(page,url,route){
    assert.equal(page.url(),api.origin+'/#'+route);
    const secret=url.hash.split('/').at(-1);
    assert.equal(await page.evaluate(token=>{
      return [document.body.innerHTML,JSON.stringify(localStorage),JSON.stringify(sessionStorage),JSON.stringify(history.state)].some(value=>value.includes(token));
    },secret),false);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  }
  await desktop.goto(api.origin+'/#login');
  await desktop.getByRole('link',{name:'Forgot password?'}).click();
  await desktop.getByRole('heading',{name:'Reset your password'}).waitFor();
  await desktop.getByLabel('Email',{exact:true}).fill(first.address);
  await desktop.getByRole('button',{name:'Email me a reset link'}).click();
  await desktop.getByRole('heading',{name:'Check your email'}).waitFor();
  const reset=mail.at(-1).url;
  assert.match(reset.hash,/^#password\/reset\/[\w-]{43}$/);
  const nextPassword=randomUUID();
  await phone.goto(reset.href);
  await phone.getByRole('heading',{name:'Choose a new password'}).waitFor();
  await scrubbed(phone,reset,'password/reset');
  await phone.reload();
  await phone.getByRole('heading',{name:'Open your reset email'}).waitFor();
  await phone.goto(reset.href);
  const passwordInput=phone.getByLabel('New password');
  await passwordInput.fill('short');
  assert.equal(await passwordInput.evaluate(input=>input.validity.tooShort),true);
  await passwordInput.fill(nextPassword);
  await phone.getByRole('button',{name:'Save new password'}).focus();
  await phone.keyboard.press('Enter');
  await phone.getByRole('heading',{name:'Password updated'}).waitFor();
  assert.equal((await owner.raw('/me')).status,401);
  assert.equal((await owner.raw('/login','POST',{email:first.address,password:first.password})).status,401);
  first.password=nextPassword;
  await phone.goto(reset.href);
  await phone.getByLabel('New password').fill(randomUUID());
  await phone.getByRole('button',{name:'Save new password'}).click();
  await phone.getByRole('heading',{name:'Reset link expired'}).waitFor();
  await signIn(desktop,first);
  await desktop.getByRole('navigation').getByRole('link',{name:'Settings'}).click();
  await desktop.getByText('Delete account',{exact:true}).click();
  await desktop.getByRole('button',{name:'Email me a deletion link'}).click();
  await desktop.getByRole('heading',{name:'Check your email'}).waitFor();
  const deletion=mail.at(-1).url;
  assert.match(deletion.hash,/^#account\/delete\/[\w-]{43}$/);
  await signIn(phone,second);
  await phone.goto(deletion.href);
  await phone.getByRole('heading',{name:'Delete your account?'}).waitFor();
  assert.equal(await phone.locator('.account-identity p').innerText(),'Signed in as '+second.address);
  await scrubbed(phone,deletion,'account/delete');
  await phone.getByRole('button',{name:'Permanently delete account'}).click();
  await phone.getByRole('alert').filter({hasText:'different account'}).waitFor();
  assert.equal((await other.raw('/me')).status,200);
  await phone.getByRole('button',{name:'Switch account'}).click();
  await phone.getByRole('heading',{name:'Sign in to review deletion'}).waitFor();
  const popup=phone.waitForEvent('popup');
  await phone.getByRole('link',{name:'Open sign-in tab'}).click();
  const login=await popup;
  await signIn(login,first);
  await phone.getByRole('button',{name:'I’ve signed in'}).click();
  await phone.getByRole('heading',{name:'Delete your account?'}).waitFor();
  assert.equal(await phone.locator('.account-identity p').innerText(),'Signed in as '+first.address);
  await phone.getByRole('link',{name:'Keep my account'}).click();
  await phone.getByRole('heading',{name:'Settings'}).waitFor();
  await phone.goto(deletion.href);
  const confirm=phone.getByRole('button',{name:'Permanently delete account'});
  await confirm.focus();
  await phone.keyboard.press('Enter');
  await phone.getByRole('heading',{name:'Account deleted'}).waitFor();
  assert.equal((await owner.raw('/login','POST',{email:first.address,password:nextPassword})).status,401);
  assert.equal((await other.raw('/me')).status,200);
});
