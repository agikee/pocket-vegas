import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash,randomBytes } from 'node:crypto';
import { client } from './harness.js';
import { enrolled } from './enrolled.js';

const cb='https://chatgpt.com/connector_platform_oauth_redirect';
test('remote credentials are owner-, agent-, resource- and transport-scoped',async t=>{
  let x,origin=process.env.PV_QUALIFICATION_ORIGIN;
  if(origin){
    assert.match(origin,/^https:\/\/127\.0\.0\.1:\d+$/);
    x={a:client(origin),b:client(origin)};
    await x.a.signup('Hosted qualification A');await x.b.signup('Hosted qualification B');
  }else{x=await enrolled(t);origin=x.api.origin;}
  const resource=origin+'/mcp';
  const register=host=>x.a.call('/agents','POST',{name:host,host,scopes:['receipts']});
  const call=(token,tool='connection_status')=>fetch(resource,{method:'POST',headers:{
    Authorization:'Bearer '+token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:tool,arguments:{}}})});
  const verified=async id=>(await x.a.call('/agents')).find(a=>a.id===id).verifiedAt;
  const muse=await register('muse');
  assert.equal((await x.b.raw('/agents/'+muse.id+'/hosted','POST',{revision:1})).status,404);
  const credential=await x.a.call('/agents/'+muse.id+'/hosted','POST',{revision:1});
  assert.equal(await verified(muse.id),null);
  const status=await (await call(credential.token)).json();
  assert.equal(JSON.parse(status.result.content[0].text).id,muse.id);
  assert.ok(await verified(muse.id));
  const tools=await fetch(resource,{method:'POST',headers:{Authorization:'Bearer '+credential.token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list',params:{}})});
  const advertised=(await tools.json()).result.tools.map(t=>t.name);
  for(const hidden of ['receipt','receipts','list_requests','answer_request','create_request','meeting_status','schedule_meeting'])
    assert.ok(!advertised.includes(hidden),hidden);

  assert.equal((await (await call(credential.token,'friends')).json()).result.isError,true);
  assert.equal((await fetch(origin+'/api/v1/receipts',{headers:{Authorization:'Bearer '+credential.token}})).status,401);
  await x.a.call('/agents/'+muse.id,'DELETE',{revision:credential.agent.revision});assert.equal((await call(credential.token)).status,401);
  const dots=await register('dots'),verifier=randomBytes(32).toString('base64url');
  const params={client_id:'pocketvegas-dots',resource,redirect_uri:cb,state:'state-for-test',
    response_type:'code',code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')};
  const post=(path,fields)=>fetch(origin+path,{method:'POST',redirect:'manual',headers:{Origin:origin},body:new URLSearchParams(fields)});
  assert.equal((await fetch(resource,{method:'POST'})).status,401);
  assert.equal((await (await fetch(origin+'/.well-known/oauth-protected-resource/mcp')).json()).resource,resource);
  assert.equal((await post('/oauth/authorize',{...params,redirect_uri:origin,pair:dots.pairingCode})).status,400);
  const authorized=await post('/oauth/authorize',{...params,pair:dots.pairingCode});
  assert.equal(authorized.status,303);
  const location=new URL(authorized.headers.get('location'));assert.equal(location.searchParams.get('iss'),origin);
  const tokenParams={grant_type:'authorization_code',client_id:params.client_id,resource,redirect_uri:cb,
    code_verifier:verifier,code:location.searchParams.get('code')};
  assert.equal((await post('/oauth/token',{...tokenParams,code_verifier:randomBytes(32).toString('base64url')})).status,400);
  const tokens=await (await post('/oauth/token',tokenParams)).json();assert.ok(tokens.access_token);
  assert.equal((await post('/oauth/token',tokenParams)).status,400);
  assert.equal((await call(tokens.access_token)).status,200);
  assert.ok(await verified(dots.id));
  const refresh={resource,client_id:params.client_id,grant_type:'refresh_token',refresh_token:tokens.refresh_token};
  assert.equal((await post('/oauth/token',{...refresh,resource:origin})).status,400);
  const rotated=await (await post('/oauth/token',refresh)).json();assert.ok(rotated.access_token);
  assert.equal((await post('/oauth/token',refresh)).status,400);
  assert.equal((await call(tokens.access_token)).status,401);assert.equal((await call(rotated.access_token)).status,200);
  const agent=(await x.a.call('/agents')).find(a=>a.id===dots.id);
  await x.a.call('/agents/'+dots.id,'DELETE',{revision:agent.revision});
  assert.equal((await call(rotated.access_token)).status,401);
  assert.equal((await post('/oauth/token',{...refresh,refresh_token:rotated.refresh_token})).status,400);
});

test('expired and replaced pairing codes cannot connect a host',async t=>{
  const x=await enrolled(t);
  for(const host of ['codex','claude-code','claude-desktop','antigravity','muse','dots']){
    const a=await x.a.call('/agents','POST',{name:'Expired '+host,host,scopes:[]});
    await x.pools.admin.query("UPDATE pv.agents SET pairing_until=clock_timestamp()-interval '1 second' WHERE id=$1",[a.id]);
    if(host==='muse'){
      assert.equal((await x.a.raw('/agents/'+a.id+'/hosted','POST',{revision:1})).status,409);
    }else if(host==='dots'){
      const params={client_id:'pocketvegas-dots',redirect_uri:cb,resource:x.api.origin+'/mcp',state:'test',response_type:'code',
        code_challenge_method:'S256',code_challenge:randomBytes(32).toString('base64url'),pair:a.pairingCode};
      const response=await fetch(x.api.origin+'/oauth/authorize',{method:'POST',headers:{Origin:x.api.origin},body:new URLSearchParams(params)});
      assert.equal(response.status,401);
    }else{
      assert.equal((await x.a.raw('/pair','POST',{code:a.pairingCode,host,agentId:a.id})).status,401);
      const fresh=await x.a.call('/agents/'+a.id+'/pairing','POST',{revision:1});
      assert.equal((await x.a.raw('/pair','POST',{code:fresh.pairingCode,host:'generic',agentId:a.id})).status,401);
      assert.equal((await x.a.raw('/pair','POST',{code:fresh.pairingCode,host,agentId:a.id})).status,200);
    }
  }
});
