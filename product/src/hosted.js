import { createHash } from 'node:crypto';
import { digest,token,ownerOnly } from './auth.js';
import { transaction,row } from './db.js';
import { ensure,fields,uuid,current,readBody,Problem } from './input.js';
import { agentRoute } from './agent-routes.js';
import { chatgptCallback as callback } from './dots.js';

const accessSeconds=3600;
const secretPattern=/^[A-Za-z0-9_-]{43}$/;
const grantScope='pocketvegas';
const json=(res,data,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(data));};
const escapeHtml=value=>value.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function form(req){
  ensure(req.headers['content-type']?.split(';')[0]==='application/x-www-form-urlencoded',415,'form_required');
  const chunks=[];let size=0;
  for await(const chunk of req.iterator({destroyOnReturn:false})){
    size+=chunk.length;ensure(size<=8192,413,'body_too_large');chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString());
}

export async function createHostedCredential(db,actor,id,body,origin){
  ownerOnly(actor);fields(body,['revision']);
  const agent=await row(db,"SELECT * FROM pv.agents WHERE id=$1 AND owner_id=$2 AND host='muse' AND revoked_at IS NULL FOR UPDATE",[uuid(id),actor.owner]);
  ensure(agent,404,'not_found');current(agent.revision,body.revision);
  ensure(!agent.linked_at&&+agent.pairing_until>Date.now(),409,'renew_pairing');
  const key=token();
  await db.query("INSERT INTO pv.hosted_grants(agent,client_id,resource,access_hash,access_until) VALUES($1,'muse',$2,$3,clock_timestamp()+interval '90 days')",[id,origin+'/mcp',digest(key)]);
  const updated=await row(db,'UPDATE pv.agents SET linked_at=clock_timestamp(),revision=revision+1,pairing_until=NULL,pairing_hash=NULL WHERE id=$1 RETURNING revision',[id]);
  return {token:key,agent:{id,name:agent.name,host:agent.host,revision:updated.revision,state:'linked',verifiedAt:null}};
}

function authorizeParams(params,origin){
  const expected={redirect_uri:callback,response_type:'code',code_challenge_method:'S256',resource:origin+'/mcp'};
  for(const [key,value] of Object.entries(expected))ensure(params.get(key)===value,400,'invalid_request');
  ensure(!params.has('scope')||params.get('scope')===grantScope,400,'invalid_scope');
  ensure(secretPattern.test(params.get('code_challenge')||''),400,'invalid_challenge');
  const state=params.get('state');ensure(state&&state.length<=1024,400,'invalid_state');
}
function authorizationPage(res,params,status=200){
  const hidden=[...params].filter(([k])=>['client_id','redirect_uri','response_type','code_challenge_method','resource','code_challenge','state','scope'].includes(k))
    .map(([k,v])=>'<input type="hidden" name="'+k+'" value="'+escapeHtml(v)+'">').join('');
  res.writeHead(status,{'Content-Type':'text/html; charset=utf-8','Referrer-Policy':'no-referrer','Cache-Control':'no-store',
    'Content-Security-Policy':"default-src 'none'; style-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' "+callback});
  res.end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark"><meta name="theme-color" content="#0b1012"><title>Connect OpenAI Dots · PocketVegas</title>
<link rel="stylesheet" href="/assets/overlap.css"></head><body class="host-authorization">
<header class="topbar"><div class="container"><span class="wordmark"><svg class="mark" viewBox="0 0 42 33" aria-hidden="true">
<g transform="rotate(-31 21 17)"><rect x="3" y="7" width="24" height="18" rx="9"/><rect x="15" y="7" width="24" height="18" rx="9"/></g></svg>PocketVegas</span></div></header>
<main><h1>Connect OpenAI Dots</h1>
<p class="authorization-intro">Your dot will be able to use the PocketVegas permissions you selected for this connection.</p>
<form class="paper-panel" method="post" action="/oauth/authorize">${hidden}
${status===200?'':'<p class="error-line" role="alert" id="pair-error">This code could not be used. In your PocketVegas tab, open Agents → Manage → Get a new pairing code. Enter the fresh code here.</p>'}
<label class="field">One-time pairing code<input type="password" name="pair" autocomplete="off" autocapitalize="none" spellcheck="false"
  maxlength="43" minlength="43" required aria-describedby="pair-help${status===200?'':' pair-error'}"></label>
<p class="note" id="pair-help">Paste the code from the Dots setup screen in your PocketVegas console. Codes expire after ten minutes.</p>
<button class="primary" type="submit">Authorize this connection</button>
<p class="note">You’ll return to ChatGPT to finish connecting your dot.</p></form>
<a class="text-button" href="/#agents">Back to Agents</a></main></body></html>`);
}
function pairingError(req,res,params,status){
  if(req.headers.accept?.includes('text/html'))return authorizationPage(res,params,status);
  throw new Problem(status,'invalid_pairing');
}
async function authorize(pool,req,res,url,origin,validateClient){
  ensure(['GET','POST'].includes(req.method),405,'method');
  const params=req.method==='GET'?url.searchParams:await form(req);
  authorizeParams(params,origin);
  const clientId=params.get('client_id');await validateClient(clientId);
  if(req.method==='GET')return authorizationPage(res,params);
  ensure(req.headers.origin===origin,403,'origin_required');
  const pair=params.get('pair');
  if(!secretPattern.test(pair||''))return pairingError(req,res,params,400);
  const code=token();
  const accepted=await transaction(pool,async db=>{
    const a=await row(db,`UPDATE pv.agents SET pairing_hash=NULL,pairing_until=NULL,revision=revision+1
      WHERE host='dots' AND revoked_at IS NULL AND pairing_hash=$1 AND pairing_until>clock_timestamp() RETURNING id`,[digest(pair)]);
    if(!a)return false;
    await db.query(`INSERT INTO pv.hosted_grants(agent,resource,client_id,redirect_uri,code_hash,challenge,code_until)
      VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '2 minutes') ON CONFLICT(agent) DO UPDATE
      SET client_id=excluded.client_id,code_hash=excluded.code_hash,challenge=excluded.challenge,code_until=excluded.code_until`,
      [a.id,origin+'/mcp',clientId,callback,digest(code),params.get('code_challenge')]);
    return true;
  });
  if(!accepted)return pairingError(req,res,params,401);
  const target=new URL(callback);target.search=new URLSearchParams({code,state:params.get('state'),iss:origin});
  res.writeHead(303,{Location:target.href});res.end();
}
async function exchange(pool,req,res,origin,validateClient){
  ensure(req.method==='POST',405,'method');const p=await form(req);
  const clientId=p.get('client_id');
  ensure(!req.headers.authorization&&!['client_secret','client_assertion','client_assertion_type'].some(key=>p.has(key)),400,'invalid_client');
  ensure(p.get('resource')===origin+'/mcp',400,'invalid_target');
  const refresh=p.get('grant_type')==='refresh_token';
  ensure(refresh||p.get('grant_type')==='authorization_code',400,'unsupported_grant_type');
  const credential=p.get(refresh?'refresh_token':'code');
  ensure(secretPattern.test(credential||''),400,'invalid_grant');
  const verifier=p.get('code_verifier');
  if(!refresh)ensure(p.get('redirect_uri')===callback&&/^[A-Za-z0-9._~-]{43,128}$/.test(verifier||''),400,'invalid_grant');
  await validateClient(clientId);
  const access=token(),nextRefresh=token();
  await transaction(pool,async db=>{
    const match=refresh?'refresh_hash=$1 AND refresh_until>clock_timestamp()':'code_hash=$1 AND code_until>clock_timestamp()';
    const grant=await row(db,`SELECT g.* FROM pv.hosted_grants g JOIN pv.agents a ON a.id=g.agent
      WHERE ${match} AND g.resource=$2 AND g.client_id=$3 AND a.revoked_at IS NULL FOR UPDATE OF a,g`,
      [digest(credential),origin+'/mcp',clientId]);
    ensure(grant,400,'invalid_grant');
    if(!refresh)ensure(createHash('sha256').update(verifier).digest('base64url')===grant.challenge,400,'invalid_grant');
    await db.query(`UPDATE pv.hosted_grants SET code_hash=NULL,challenge=NULL,code_until=NULL,access_hash=$2,
      access_until=clock_timestamp()+interval '1 hour',refresh_hash=$3,refresh_until=clock_timestamp()+interval '30 days' WHERE agent=$1`,
      [grant.agent,digest(access),digest(nextRefresh)]);
    if(!refresh)await db.query('UPDATE pv.agents SET linked_at=clock_timestamp(),revision=revision+1 WHERE id=$1',[grant.agent]);
  });
  json(res,{access_token:access,token_type:'Bearer',expires_in:accessSeconds,refresh_token:nextRefresh,scope:grantScope});
}
async function hostedActor(db,req,origin){
  const auth=/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization||'');
  ensure(auth,401,'unauthenticated');
  const agent=await row(db,`SELECT a.* FROM pv.agents a JOIN pv.hosted_grants g ON g.agent=a.id
    WHERE g.access_hash=$1 AND g.resource=$2 AND g.access_until>clock_timestamp()
    AND a.linked_at IS NOT NULL AND a.revoked_at IS NULL FOR SHARE OF a,g`,[digest(auth[1]),origin+'/mcp']);
  ensure(agent,401,'unauthenticated');return {agent,owner:agent.owner_id};
}
export async function hostedRoute(pool,req,res,url,origin,timing,validateClient){
  const path=url.pathname,resource=origin+'/mcp';
  if(path==='/.well-known/oauth-protected-resource/mcp' || path==='/.well-known/oauth-protected-resource'){
    ensure(req.method==='GET',405,'method');json(res,{resource,authorization_servers:[origin],scopes_supported:[grantScope]});return true;
  }
  if(path==='/.well-known/oauth-authorization-server'){
    ensure(req.method==='GET',405,'method');json(res,{issuer:origin,authorization_endpoint:origin+'/oauth/authorize',
      token_endpoint:origin+'/oauth/token',response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],
      code_challenge_methods_supported:['S256'],token_endpoint_auth_methods_supported:['none'],authorization_response_iss_parameter_supported:true,
      client_id_metadata_document_supported:true,scopes_supported:[grantScope]});return true;
  }
  if(path==='/oauth/authorize'){await authorize(pool,req,res,url,origin,validateClient);return true;}
  if(path==='/oauth/token'){await exchange(pool,req,res,origin,validateClient);return true;}
  if(path!=='/mcp')return false;
  ensure(req.method==='POST',405,'method');
  ensure(req.headers.origin===undefined||req.headers.origin===origin,403,'origin_required');
  try{
    ensure(/^Bearer [A-Za-z0-9_-]{43}$/.test(req.headers.authorization||''),401,'unauthenticated');
    await transaction(pool,db=>hostedActor(db,req,origin));
  }
  catch(e){if(e.status===401)res.setHeader('WWW-Authenticate','Bearer resource_metadata="'+origin+'/.well-known/oauth-protected-resource/mcp"');throw e;}
  const body=await readBody(req);
  const api=(path,method='GET',data)=>transaction(pool,async db=>agentRoute(db,await hostedActor(db,req,origin),method,path,data,timing));
  const {respondMcp}=await import('./hosted-mcp.js');
  await respondMcp(api,req,res,resource,body);
  return true;
}
