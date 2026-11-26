import {issueInvitation} from '../src/admission.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chromium} from 'playwright';
import {cluster,service,client,cleanup} from './harness.js';
import {emailVerification} from '../src/email-verification.js';
import {digest} from '../src/auth.js';

function mailbox(dailyLimit=100){
  const mail=[];
  const config={apiKey:'test-key',from:'accounts@example.invalid',dailyLimit,transport:async(url,request)=>{
    assert.equal(url,'https://api.resend.com/emails');
    assert.equal(request.method,'POST');
    assert.equal(request.headers.Authorization,'Bearer test-key');
    assert.equal(request.redirect,'error');
    const payload=JSON.parse(request.body);
    assert.deepEqual(Object.keys(payload).sort(),['from','subject','text','to']);
    assert.equal(payload.from,'PocketVegas <accounts@example.invalid>');
    const link=new URL(payload.text.match(/^http[^\n]+/m)[0]);
    const token=link.hash.split('/').at(-1);
    assert.equal(request.headers['Idempotency-Key'],'signup/'+digest(token));
    mail.push({to:payload.to[0],link:link.href,token});
    return Response.json({id:randomUUID()});
  }};
  return {mail,config};
}
const start=(user,email,extra={})=>user.raw('/auth/email/start','POST',{email,destination:'desk',...extra});
function profile(notice){
  return {handle:'testowner',name:'June',password:randomUUID(),agreementAccepted:true,consentAllowed:true,termsVersion:notice.termsVersion,
    privacyVersion:notice.privacyVersion,consentVersion:notice.version};
}

test('Resend verification supports another browser, requires proof before signup, and preserves account and session boundaries',async t=>{
  const {mail,config}=mailbox();
  const db=await cluster(t),admin=db.pool('admin');
  const invite=(await issueInvitation(admin)).code;
  const api=await service(t,db.pool('api'),null,{email:config,mode:'onboarding'});
  const user=client(api.origin),notice=await user.call('/notice');
  assert.equal(notice.emailSignup,'verify');
  const email='june@example.invalid';
  assert.equal((await user.raw('/signup','POST',{...profile(notice),email})).status,403);
  assert.equal((await start(user,email,{inviteCode:'wrong'})).status,403);
  assert.equal(mail.length,0);

  const browser=await chromium.launch({channel:process.env.PV_CHROME_CHANNEL||'chrome'});cleanup(t,()=>browser.close());
  const original=await browser.newPage(),receiving=await browser.newPage({viewport:{width:320,height:760}});
  for(const page of [original,receiving])page.setDefaultTimeout(6000);
  await original.goto(api.origin+'/#signup');
  await original.getByLabel('Email',{exact:true}).fill(email);
  await original.getByLabel('Invitation code').fill(invite);
  assert.equal(await original.getByLabel('Password',{exact:true}).count(),0);
  await original.getByRole('button',{name:'Email me a verification link'}).click();
  await original.getByRole('heading',{name:'Check your email'}).waitFor();
  assert.equal(await original.getByRole('button',{name:'Send another link'}).isDisabled(),true);
  await original.reload();
  await original.getByRole('heading',{name:'Check your email'}).waitFor();
  await original.getByRole('link',{name:'Request a new link'}).waitFor();
  assert.equal((await start(user,email,{inviteCode:invite})).status,202);
  assert.deepEqual(mail.map(m=>m.to),[email]);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM pv.owners')).rows[0].n,0);
  assert.equal((await admin.query('SELECT digest FROM pv.signup_email_links')).rows[0].digest,digest(mail[0].token));

  await receiving.goto(mail[0].link);
  await receiving.getByRole('heading',{name:'Verify your email'}).waitFor();
  await receiving.reload();
  await receiving.getByRole('heading',{name:'Verify your email'}).waitFor();
  assert.equal((await receiving.context().cookies()).length,0);
  await receiving.getByRole('button',{name:'Verify and continue'}).click();
  await receiving.getByRole('heading',{name:'Finish creating your account'}).waitFor();
  assert.equal(receiving.url(),api.origin+'/#signup/email');
  assert.equal(await receiving.getByText(email,{exact:true}).count(),1);
  assert.equal(await receiving.getByLabel('Invitation code').count(),0);
  const password=randomUUID();
  await receiving.getByLabel('Your name',{exact:true}).fill('June');
  await receiving.getByLabel('Public handle',{exact:true}).fill('junetest');
  await receiving.getByLabel('Password',{exact:true}).fill(password);
  await receiving.locator('#signup-privacy-link').click();
  await receiving.getByRole('link',{name:'Back to signup'}).click();
  assert.equal(await receiving.getByLabel('Public handle',{exact:true}).inputValue(),'junetest');
  const agreement=receiving.getByRole('checkbox',{name:/I agree/});
  assert.equal(await agreement.isChecked(),false);
  await agreement.check();
  assert.equal(await receiving.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await receiving.getByRole('button',{name:'Create account'}).click();
  await receiving.getByRole('heading',{name:'June’s desk'}).waitFor();
  assert.equal(await original.evaluate(()=>fetch('/api/v1/me').then(r=>r.status)),401);
  const saved=(await admin.query('SELECT email,password_email_verified_at FROM pv.owners')).rows[0];
  assert.equal(saved.email,email);
  assert.ok(saved.password_email_verified_at);
  assert.equal((await user.raw('/auth/email/open','POST',{token:mail[0].token})).status,410);
  assert.equal((await start(user,email,{inviteCode:invite})).status,403);
  assert.equal(mail.length,1);
  assert.equal((await user.raw('/login','POST',{email,password})).status,200);
  assert.equal((await start(user,'second@example.invalid',{inviteCode:(await issueInvitation(admin)).code})).status,202);
  await receiving.goto(mail[1].link);
  await receiving.getByRole('heading',{name:'Continue with another account?'}).waitFor();
  await receiving.getByRole('link',{name:'Keep using this account'}).click();
  await receiving.getByRole('heading',{name:'June’s desk'}).waitFor();
  await receiving.goto(mail[1].link);
  await receiving.getByRole('button',{name:'Sign out and continue'}).click();
  await receiving.getByRole('button',{name:'Verify and continue'}).click();
  await receiving.getByRole('heading',{name:'Finish creating your account'}).waitFor();
  assert.equal(await receiving.getByText('second@example.invalid',{exact:true}).count(),1);
  assert.equal(await receiving.evaluate(()=>fetch('/api/v1/me').then(r=>r.status)),401);
});

test('email delivery limits, temporary failures, expiry, concurrent finishes, and configuration',async t=>{
  assert.equal(emailVerification('http://localhost:4410','full',null,{}),null);
  assert.equal(emailVerification('https://owners.example','full',null,{}).send,null);
  assert.equal(emailVerification('http://localhost:4410','full',null,{apiKey:'partial'}).send,null);
  const {mail,config}=mailbox(5);
  const db=await cluster(t),admin=db.pool('admin');
  const missing=await service(t,db.pool('api'),null,{email:{required:true}});
  const disabled=client(missing.origin);
  assert.equal((await disabled.call('/notice')).emailSignup,'unavailable');
  assert.equal((await start(disabled,'one@example.invalid')).status,503);
  assert.equal((await disabled.raw('/signup','POST',{})).status,403);
  const api=await service(t,db.pool('api'),null,{email:config});
  const a=client(api.origin),email='first@example.invalid';
  const details=profile(await a.call('/notice'));
  assert.deepEqual((await Promise.all([start(a,email),start(a,email)])).map(r=>r.status),[202,202]);
  assert.equal(mail.length,1);
  await a.call('/auth/email/open','POST',{token:mail[0].token});
  const first=await a.call('/auth/email/pending');
  await admin.query("UPDATE pv.signup_email_links SET expires_at=now()-interval '1 minute' WHERE email=$1",[email]);
  assert.equal((await a.raw('/signup','POST',{...details,draftId:first.draftId})).status,410);

  assert.equal((await start(a,'second@example.invalid')).status,202);
  await a.call('/auth/email/open','POST',{token:mail[1].token});
  assert.equal((await a.raw('/signup','POST',{...details,draftId:first.draftId})).status,409);
  const second=await a.call('/auth/email/pending');
  const finish={...details,draftId:second.draftId};
  assert.equal((await a.raw('/signup','POST',{...finish,agreementAccepted:false})).status,400);
  const results=await Promise.all([a.raw('/signup','POST',finish),a.raw('/signup','POST',finish)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,410]);
  const denied=await service(t,db.pool('api'),null,{email:{...config,transport:async()=>Response.json({message:'private provider detail'},{status:403})}});
  assert.deepEqual(await start(client(denied.origin),'third@example.invalid'),{status:503,data:{error:'email_delivery_failed'}});
  assert.equal((await admin.query('SELECT count(*)::int n FROM pv.signup_email_links')).rows[0].n,0);
  const invalid='Two <user@example.invalid>';
  assert.equal((await start(a,invalid)).status,400);
  for(const name of ['four','five'])assert.equal((await start(a,name+'@example.invalid')).status,202);
  assert.deepEqual(await start(a,'over@example.invalid'),{status:429,data:{error:'email_capacity'}});
});
