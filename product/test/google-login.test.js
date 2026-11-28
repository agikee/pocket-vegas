import {issueInvitation} from '../src/admission.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {generateKeyPair,SignJWT} from 'jose';
import {chromium} from 'playwright';
import {cluster,service,client,cleanup} from './harness.js';

const hash=value=>createHash('sha256').update(value).digest('base64url');
const clientId='test-client.apps.googleusercontent.com';

// Exercise the real code exchange, PKCE and JWT validation with a disposable signing key.
async function provider(){
  const {privateKey,publicKey}=await generateKeyPair('RS256');
  const codes=new Map();
  function allow(url,claims={}){
    assert.equal(url.origin,'https://accounts.google.com');
    assert.equal(url.searchParams.get('scope'),'openid email profile');
    assert.equal(url.searchParams.get('code_challenge_method'),'S256');
    const code=randomUUID();
    codes.set(code,{claims,params:url.searchParams});
    const cb=new URL(url.searchParams.get('redirect_uri'));
    cb.search=new URLSearchParams({code,state:url.searchParams.get('state')});return cb;
  }
  const config={clientId,clientSecret:'local-test',keys:publicKey,transport:async(endpoint,{body})=>{
    assert.equal(endpoint,'https://oauth2.googleapis.com/token');
    const data=codes.get(body.get('code'));codes.delete(body.get('code'));
    assert.equal(hash(body.get('code_verifier')),data.params.get('code_challenge'));
    assert.equal(body.get('redirect_uri'),data.params.get('redirect_uri'));
    assert.equal(body.get('client_secret'),'local-test');
    const idToken=await new SignJWT({iss:'https://accounts.google.com',sub:'first-subject',email:'iris@example.invalid',
      email_verified:true,name:'Iris Park',aud:clientId,nonce:data.params.get('nonce'),...data.claims})
      .setProtectedHeader({alg:'RS256'}).setIssuedAt().setExpirationTime('5m').sign(privateKey);
    return Response.json({id_token:idToken,access_token:'discard-this'});
  }};
  return {config,allow};
}
test('Google signup, password linking and returning sessions work through the owner UI',async t=>{
  const google=await provider(),db=await cluster(t);
  const issue=async()=>(await issueInvitation(db.pool('admin'))).code;
  const api=await service(t,db.pool('api'),null,{google:google.config,mode:'onboarding'});
  const browser=await chromium.launch({channel:process.env.PV_CHROME_CHANNEL||'chrome'});cleanup(t,()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:844}});page.setDefaultTimeout(7000);
  const existing=await client(api.origin).call('/notice');
  assert.equal(existing.googleLogin,true);
  await page.route('https://accounts.google.com/o/oauth2/v2/auth**',async route=>{
    await route.fulfill({status:302,headers:{Location:google.allow(new URL(route.request().url()),claims).href}});
  });
  let claims={};
  await page.goto(api.origin+'/#login');
  const continueWithGoogle=page.getByRole('button',{name:'Continue with Google'});
  await continueWithGoogle.click();
  await page.getByRole('heading',{name:'Finish creating your account'}).waitFor();
  assert.equal(await page.getByLabel('Your name',{exact:true}).inputValue(),'Iris Park');
  assert.equal(await page.getByLabel('Password',{exact:true}).count(),0);
  assert.equal(await page.evaluate(()=>fetch('/api/v1/me').then(r=>r.status)),401);
  await page.getByLabel('Public handle',{exact:true}).fill('irispark');
  const agreement=page.getByRole('checkbox',{name:/I agree/});
  assert.equal(await agreement.isChecked(),false);
  await page.locator('#signup-privacy-link').click();
  await page.getByRole('link',{name:'Back to signup'}).click();
  assert.equal(await page.getByLabel('Public handle',{exact:true}).inputValue(),'irispark');
  assert.equal(await agreement.isChecked(),false);
  await agreement.check();
  await page.getByLabel('Invitation code').fill('wrong');
  await page.getByRole('button',{name:'Create account'}).click();
  await page.getByRole('alert').filter({hasText:'ask for a new invitation'}).waitFor();
  await page.getByLabel('Invitation code').fill(await issue());
  await page.getByRole('button',{name:'Create account'}).click();
  await page.getByRole('heading',{name:'Iris’s desk'}).waitFor();
  const signout=async()=>{await page.locator('nav a[href="#settings"]').click();await page.getByRole('button',{name:'Sign out'}).click();await continueWithGoogle.waitFor();};
  const owner=await page.evaluate(()=>fetch('/api/v1/me').then(r=>r.json()));
  await signout();
  claims.email='renamed@example.invalid';
  await continueWithGoogle.click();
  await page.getByRole('heading',{name:'Iris’s desk'}).waitFor();
  assert.equal(await page.evaluate(()=>fetch('/api/v1/me').then(r=>r.json()).then(o=>o.id)),owner.id);
  await signout();
  const password=randomUUID(),email='existing@example.invalid';
  const user=client(api.origin),n=await user.call('/notice');
  const old=await user.call('/signup','POST',{name:'Existing Owner',email,password,handle:'existingowner',inviteCode:await issue(),
    termsVersion:n.termsVersion,privacyVersion:n.privacyVersion,agreementAccepted:true,consentVersion:n.version,consentAllowed:true});
  claims={sub:'other-subject',email};
  await continueWithGoogle.click();
  await page.getByRole('heading',{name:'Connect Google to your account'}).waitFor();
  await page.getByLabel('Password').fill('incorrect');
  await page.getByRole('button',{name:'Connect and sign in'}).click();
  await page.getByRole('alert').filter({hasText:'password did not match'}).waitFor();
  assert.equal(await page.evaluate(()=>fetch('/api/v1/me').then(r=>r.status)),401);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button',{name:'Connect and sign in'}).click();
  await page.getByRole('heading',{name:'Existing’s desk'}).waitFor();
  assert.equal(await page.evaluate(()=>fetch('/api/v1/me').then(r=>r.json()).then(o=>o.id)),old.id);
  assert.equal((await user.call('/login','POST',{email,password})).id,old.id);
  const {rows}=await db.pool('admin').query('SELECT google_subject,password_hash FROM pv.owners ORDER BY google_subject');
  assert.equal(rows.length,2);assert.equal(rows[0].password_hash,null);
  assert.equal((await db.pool('admin').query('SELECT count(*)::int n FROM pv.google_auth_flows')).rows[0].n,0);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
});
test('Google redirects are single use, browser-bound and reject invalid identities',async t=>{
  const db=await cluster(t),google=await provider(),api=await service(t,db.pool('api'),null,{google:google.config});
  const start=async()=>{
    const res=await fetch(api.origin+'/api/v1/auth/google/start',{method:'POST',headers:{origin:api.origin,'content-type':'application/json'},
      body:JSON.stringify({entry:'login',destination:'desk'})});
    assert.equal(res.status,200);
    return {url:new URL((await res.json()).url),cookie:res.headers.getSetCookie()[0].split(';')[0]};
  };
  const visit=(url,cookie)=>fetch(url,{redirect:'manual',headers:cookie?{cookie}:{}});
  for(const claims of [{aud:'another-client'},{iss:'invalid'},{nonce:'invalid'},{email_verified:false},{azp:'another-client'}]){
    const {url,cookie}=await start(),cb=google.allow(url,claims);
    assert.equal((await visit(cb)).headers.get('location'),'/#login/google-expired');
    const wrong=new URL(cb);wrong.searchParams.set('state','wrong');
    assert.equal((await visit(wrong,cookie)).headers.get('location'),'/#login/google-expired');
    const rejected=await visit(cb,cookie);
    assert.equal(rejected.headers.get('location'),'/#login/google-failed');
    assert.equal((await visit(cb,cookie)).headers.get('location'),'/#login/google-expired');
  }
  const {url,cookie}=await start(),denied=new URL(url.searchParams.get('redirect_uri'));
  denied.search=new URLSearchParams({state:url.searchParams.get('state'),error:'access_denied'});
  assert.equal((await visit(denied,cookie)).headers.get('location'),'/#login/google-cancelled');
  const expired=await start(),cb=google.allow(expired.url);
  await db.pool('admin').query("UPDATE pv.google_auth_flows SET expires_at=now()-interval '1 minute'");
  assert.equal((await visit(cb,expired.cookie)).headers.get('location'),'/#login/google-expired');
  const admin=db.pool('admin');assert.equal((await admin.query('SELECT count(*)::int n FROM pv.sessions')).rows[0].n,0);
  const owner=await client(api.origin).signup('Google suspension fixture');
  await admin.query("UPDATE pv.owners SET google_subject='first-subject' WHERE id=$1",[owner.id]);
  const flow=await start(),callback=google.allow(flow.url,{email:owner.email});
  await admin.query('SELECT pv.set_owner_suspension($1,true)',[owner.id]);
  const suspended=await visit(callback,flow.cookie);
  assert.equal(suspended.headers.get('location'),'/#login/google-failed');
  assert.equal((await admin.query('SELECT 1 FROM pv.sessions WHERE owner_id=$1',[owner.id])).rowCount,0);
  const disabled=await service(t,db.pool('api'),null,{google:{}});
  assert.equal((await client(disabled.origin).call('/notice')).googleLogin,undefined);
  assert.equal((await client(disabled.origin).raw('/auth/google/start','POST',{entry:'login',destination:'desk'})).status,404);
});
test('a second tab changing Google identity clears the draft and requires a new agreement',async t=>{
  const db=await cluster(t),google=await provider();
  const api=await service(t,db.pool('api'),null,{google:google.config});
  const browser=await chromium.launch({channel:process.env.PV_CHROME_CHANNEL||'chrome'});cleanup(t,()=>browser.close());
  const context=await browser.newContext(),first=await context.newPage(),second=await context.newPage();
  let claims={name:'Robin Reed',sub:'robin',email:'robin@example.invalid'};
  await context.route('https://accounts.google.com/o/oauth2/v2/auth**',route=>
    route.fulfill({status:302,headers:{Location:google.allow(new URL(route.request().url()),claims).href}}));
  async function begin(page){
    await page.goto(api.origin+'/#login');
    await page.getByRole('button',{name:'Continue with Google'}).click();
    await page.getByRole('heading',{name:'Finish creating your account'}).waitFor();
  }
  await begin(first);
  const handle=first.getByLabel('Public handle',{exact:true}),agree=first.getByRole('checkbox',{name:/I agree/});
  await handle.fill('robintest');await agree.check();
  await first.locator('#signup-privacy-link').click();
  claims={name:'Sam Reed',sub:'sam',email:'sam@example.invalid'};
  await begin(second);
  await first.getByRole('link',{name:'Back to signup'}).click();
  await first.getByText('sam@example.invalid',{exact:true}).waitFor();
  assert.equal(await first.getByLabel('Your name',{exact:true}).inputValue(),'Sam Reed');
  assert.equal(await handle.inputValue(),'');assert.equal(await agree.isChecked(),false);
  await handle.fill('samtest');await agree.check();
  claims={name:'Lee Reed',sub:'lee',email:'lee@example.invalid'};
  await begin(second);
  await first.getByRole('button',{name:'Create account'}).click();
  await first.getByText('lee@example.invalid',{exact:true}).waitFor();
  assert.equal(await agree.isChecked(),false);assert.equal(await handle.inputValue(),'');
  assert.equal((await db.pool('admin').query('SELECT count(*)::int n FROM pv.owners')).rows[0].n,0);
  await context.clearCookies();
  await first.reload();
  await first.getByRole('heading',{name:'Welcome back'}).waitFor();
  assert.equal(await first.locator('#entry-link').getAttribute('href'),'#signup');
});
