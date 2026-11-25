import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {chromium} from 'playwright';
import {chatgptCallback,chatgptClient,dotsClientRegistry,sharedPluginLink} from '../src/dots.js';
import {cleanup,client,cluster,service} from './harness.js';

const metadata={client_id:chatgptClient,redirect_uris:[chatgptCallback],response_types:['code'],
  grant_types:['authorization_code','refresh_token'],token_endpoint_auth_methods_supported:['none','private_key_jwt']};
const plugin='https://chatgpt.com/plugins/example-workspace-plugin';

test('Dots accepts only the pinned public client and owner-configured ChatGPT links',async()=>{
  for(const value of ['http://chatgpt.com/plugins/x','https://chatgpt.com.example.org/x','blob:https://chatgpt.com/x','https://user@chatgpt.com/x'])
    assert.throws(()=>sharedPluginLink(value),{message:'invalid_dots_plugin_url'});
  assert.equal(sharedPluginLink(''),null);
  let reads=0;
  const validate=dotsClientRegistry(async(url,options)=>{
    assert.equal(url,chatgptClient);assert.equal(options.redirect,'error');reads++;
    return Response.json(metadata,{headers:{'Cache-Control':'max-age=300'}});
  });
  await assert.rejects(validate('https://example.invalid/client.json'),{message:'invalid_client'});
  await validate('pocketvegas-dots');assert.equal(reads,0);
  await Promise.all([validate(chatgptClient),validate(chatgptClient)]);
  await validate(chatgptClient);assert.equal(reads,1);
  for(const changes of [{redirect_uris:[]},{client_id:'other'},{token_endpoint_auth_methods_supported:['private_key_jwt']}]){
    await assert.rejects(dotsClientRegistry(async()=>Response.json({...metadata,...changes}))(chatgptClient),{message:'invalid_client'});
  }
  await assert.rejects(dotsClientRegistry(async()=>new Response(null,{status:503}))(chatgptClient),{message:'dots_metadata_unavailable'});
});

test('Dots setup supports local preview, private plugin creation and shared workspace installation',async t=>{
  const db=await cluster(t),pool=db.pool('api');
  const browser=await chromium.launch({channel:process.env.PV_CHROME_CHANNEL||'chrome',headless:true});
  cleanup(t,()=>browser.close());
  for(const mode of ['preview','private','shared']){
    const api=await service(t,pool,null,{dotsPluginUrl:mode==='shared'?plugin:null,fetchDotsMetadata:async()=>Response.json(metadata)});
    const page=await browser.newPage({viewport:{width:360,height:800}});
    const base=mode==='preview'?api.origin:'https://pv-test.example';
    // Drive the hosted UI through the real API without exposing a listener to ChatGPT.
    if(mode!=='preview')await page.route(base+'/**',async route=>{
      const req=route.request(),path=new URL(req.url()).pathname;
      const headers={Origin:api.origin};
      if(req.postData())headers['Content-Type']=req.headers()['content-type'];
      const response=await page.request.fetch(api.origin+path,{method:req.method(),headers,data:req.postDataBuffer()??undefined});
      await route.fulfill({response});
    });
    const owner=client(api.origin);
    const account=await owner.signup('Dots owner');
    await page.goto(base+'/#agents/link/dots');
    await page.getByRole('link',{name:'Sign in'}).click();
    await page.getByRole('heading',{name:'Welcome back'}).waitFor();
    await page.getByLabel('Email',{exact:true}).fill(account.email);
    await page.getByLabel('Password',{exact:true}).fill(account.password);
    await page.getByRole('button',{name:'Sign in'}).click();
    const select=page.getByLabel('Agent app');
    await select.waitFor();assert.equal(await select.inputValue(),'dots');
    const connect=page.getByRole('button',{name:'Connect OpenAI Dots'});
    assert.equal(await page.getByLabel('Read decision receipts').isVisible(),false);
    if(mode==='preview'){
      await page.getByText('View Dots setup').click();
      assert.equal(await connect.isDisabled(),true);
      assert.equal(await page.getByText(/In ChatGPT Plugins, install/).isVisible(),true);
      assert.equal(await page.getByLabel('One-time pairing code').count(),0);
      assert.deepEqual(await owner.call('/agents'),[]);
      await select.selectOption('codex');
      assert.equal(await page.getByLabel('Read decision receipts').isVisible(),true);
      assert.equal(await page.getByRole('button',{name:'Create pairing code'}).isEnabled(),true);
      await page.close();continue;
    }
    await connect.click();
    const dialog=page.getByRole('dialog');await dialog.waitFor();
    const link=dialog.getByRole('link',{name:'Open PocketVegas in ChatGPT'});
    if(mode==='shared'){
      assert.equal(await link.getAttribute('href'),plugin);
      assert.equal(await link.getAttribute('rel'),'noopener noreferrer');
      await dialog.getByText('Set up a private plugin instead').click();
    }else assert.equal(await link.count(),0);
    assert.equal(await dialog.getByRole('link',{name:'Open ChatGPT Plugins'}).getAttribute('href'),'https://chatgpt.com/plugins');
    assert.equal(await dialog.getByLabel('Server URL',{exact:true}).inputValue(),base+'/mcp');
    assert.equal(await dialog.getByLabel('One-time pairing code').getAttribute('type'),'password');
    assert.ok(await dialog.getByText(/CIMD/).isVisible());
    assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth));
    const [agent]=await owner.call('/agents');
    assert.equal(agent.verifiedAt,null);
    if(mode==='private'){
      const verifier=randomBytes(32).toString('base64url'),resource=api.origin+'/mcp';
      const post=(path,data)=>fetch(api.origin+path,{method:'POST',redirect:'manual',headers:{Origin:api.origin},body:new URLSearchParams(data)});
      const discovery=await (await fetch(api.origin+'/.well-known/oauth-authorization-server')).json();
      assert.equal(discovery.client_id_metadata_document_supported,true);
      const request={client_id:chatgptClient,redirect_uri:chatgptCallback,resource,state:'dot-setup',scope:'pocketvegas',
        response_type:'code',code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')};
      const oldCode=randomBytes(32).toString('base64url');
      const retry=await fetch(api.origin+'/oauth/authorize',{method:'POST',headers:{Origin:api.origin,Accept:'text/html'},
        body:new URLSearchParams({...request,pair:oldCode})});
      assert.equal(retry.status,401);
      const pageHtml=await retry.text();
      assert.ok(pageHtml.includes('Get a new pairing code')&&pageHtml.includes('name="state" value="dot-setup"'));
      assert.ok(!pageHtml.includes(oldCode));
      const auth=await post('/oauth/authorize',{...request,pair:await dialog.getByLabel('One-time pairing code').inputValue()});
      assert.equal(auth.status,303);
      const callback=new URL(auth.headers.get('location'));assert.equal(callback.origin+callback.pathname,chatgptCallback);
      const exchange={client_id:chatgptClient,redirect_uri:chatgptCallback,resource,grant_type:'authorization_code',
        code:callback.searchParams.get('code'),code_verifier:verifier};
      assert.equal((await post('/oauth/token',{...exchange,client_id:'pocketvegas-dots'})).status,400);
      const grant=await post('/oauth/token',exchange);assert.equal(grant.status,200);
      const {access_token,refresh_token}=await grant.json();
      const mcp=async(method,params)=>(await (await fetch(resource,{method:'POST',headers:{Authorization:'Bearer '+access_token,
        'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})).json()).result;
      const tools=await mcp('tools/list',{});
      assert.ok(!tools.tools.some(t=>['receipt','receipts','schedule_meeting','list_requests'].includes(t.name)));
      const status=await mcp('tools/call',{name:'connection_status',arguments:{}});
      assert.equal(JSON.parse(status.content[0].text).id,agent.id);
      await dialog.getByRole('button',{name:'Check connection'}).click();
      await page.getByRole('heading',{name:'Connection verified'}).waitFor();
      const refresh={grant_type:'refresh_token',resource,refresh_token};
      assert.equal((await post('/oauth/token',{...refresh,client_id:'pocketvegas-dots'})).status,400);
      assert.equal((await post('/oauth/token',{...refresh,client_id:chatgptClient})).status,200);
    }else{
      const renewed=await owner.call('/agents/'+agent.id+'/pairing','POST',{revision:agent.revision});
      assert.equal(renewed.pluginUrl,plugin);
    }
    await page.close();
  }
});
