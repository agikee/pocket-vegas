import { accountAction } from './account-actions.js';
import { signupHealth } from './signup-health.js';
import { roomHealth } from './room/health.js';
import { checkInvitation,invitationDigest } from './admission.js';
import { checkPilotRoute, checkPilotBody, prunePilotLogins } from './onboarding.js';
import { hostedRoute,createHostedCredential } from './hosted.js';
import { dotsClientRegistry,sharedPluginLink } from './dots.js';
import { agentRoute } from './agent-routes.js';
import { checkRoomRoute,conversationControl,hasRoomBearer,roomActor } from './conversations.js';
import { startPractice } from './practice.js';
import { decisionChanges } from './decision-changes.js';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { hasTunnelSocket,listenTunnel,tunnelClientAddress } from './tunnel.js';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { database,productRoot,transaction,verifyRole } from './db.js';
import { entry,identify,account,notice } from './auth.js';
import { googleProvider,googleCallback,googleEntry } from './google-login.js';
import { emailCookie,emailRoute,emailVerification,signupProof } from './email-verification.js';
import { agentDelivery } from './requests.js';
import { commands } from './commands.js';
import { agents,pair,renewPairing } from './directory.js';
import { ensure,Problem,readBody } from './input.js';

const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.woff2':'font/woff2','.webp':'image/webp'};
async function asset(path,res) {
  if(['/connect/pocketvegas.mjs','/connect/pocketvegas.mcpb'].includes(path)){
    const name=path.slice(9);
    let bytes;
    try{bytes=await readFile(resolve(productRoot,'.local/connect',name));}catch{throw new Problem(503,'connector_build_required');}
    res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="'+name+'"'});
    res.end(bytes);return;
  }
  const file=path==='/'?'index.html':/^\/assets\/[a-z0-9._-]+$/.test(path)?path.slice(1):null;
  ensure(file && types[extname(file)],404,'not_found');
  let bytes;
  try {bytes=await readFile(resolve(productRoot,'public',file));} catch {throw new Problem(404,'not_found');}
  res.writeHead(200,{'Content-Type':types[extname(file)]});res.end(bytes);
}
export function createHandler({pool,origin,extra,timing,dotsPluginUrl,fetchDotsMetadata,google,email,defer=promise=>{void promise;},mode='full',operatorToken=process.env.PV_OPERATOR_HEALTH_TOKEN,requireInvite=process.env.PV_REQUIRE_SIGNUP_INVITE==='true',clientAddress=req=>req.socket.remoteAddress}) {
  ensure(['full','onboarding'].includes(mode),500,'invalid_mode');
  const pilot=mode==='onboarding';
  const invitationRequired=pilot||requireInvite;
  const site=new URL(origin);
  const verification=emailVerification(origin,mode,invitationRequired,email??{apiKey:process.env.PV_RESEND_API_KEY,from:process.env.PV_EMAIL_FROM,
    required:process.env.PV_REQUIRE_EMAIL_VERIFICATION,dailyLimit:process.env.PV_EMAIL_DAILY_LIMIT});
  const signIn=googleProvider(google??{clientId:process.env.PV_GOOGLE_CLIENT_ID,clientSecret:process.env.PV_GOOGLE_CLIENT_SECRET});
  const pluginLink=sharedPluginLink(dotsPluginUrl);
  const validateClient=dotsClientRegistry(fetchDotsMetadata);
  function withSetup(agent){
    return agent.host==='dots'&&pluginLink?{...agent,pluginUrl:pluginLink}:agent;
  }
  let previousReadiness, nextLoginPrune=0;
  ensure(site.origin===origin && (site.protocol==='https:' || site.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(site.hostname)),500,'invalid_public_origin');
  return async(req,res)=>{
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
    try {
      ensure(req.headers.host===site.host,400,'invalid_host');
      const remote=clientAddress(req);
      const url=new URL(req.url,origin);
      const scoped=hasRoomBearer(req);
      if(req.method==='GET'&&url.pathname==='/api/v1/auth/google/callback'&&!req.headers.authorization)
        return await googleCallback(signIn,pool,req,res,url,origin);
      if(!scoped && await hostedRoute(pool,req,res,url,origin,timing,validateClient))return;
      if(!scoped && req.method==='GET' && !url.pathname.startsWith('/api/v1/')) return await asset(url.pathname,res);
      ensure(url.pathname.startsWith('/api/v1/'),404,'not_found');
      const path=url.pathname.slice(7), method=req.method;
      if(pilot)checkPilotRoute(path,scoped);
      if(method!=='GET'){
        ensure(['POST','PUT','DELETE'].includes(method),405,'method');
        const browser=req.headers.origin;
        if(browser!==undefined || (!req.headers.authorization && path!=='/pair')) ensure(browser===origin,403,'origin_required');
      }
      const body=method==='GET'?undefined:await readBody(req);
      let b=pilot?checkPilotBody(path,method,body):body;
      let inviteHash=null;
      if(invitationRequired && method==='POST' && (path==='/auth/email/start'||path==='/auth/google/signup'||path==='/signup'&&!verification)){
        inviteHash=invitationDigest(b?.inviteCode);
        await checkInvitation(pool,inviteHash);
        const {inviteCode,...rest}=b;
        b=rest;
      }
      let result;
      if(scoped)result=await transaction(pool,async db=>{
        const who=await roomActor(db,req,method!=='GET');
        checkRoomRoute(who,method,path,b);
        return {data:await agentRoute(db,who,method,path,b,timing)};
      });
      else if(!pilot && path==='/ops/room-health'&&method==='GET')result=await roomHealth(pool,operatorToken,req.headers.authorization);
      else if(path==='/ops/signup-health'&&method==='GET')result=await signupHealth(pool,verification,operatorToken,req.headers.authorization);
      else if(path==='/notice'&&method==='GET') result={data:{...notice,accountEmailAvailable:!!verification?.send,...(pilot?{mode}:{}),...(signIn?{googleLogin:true}:{}),
        ...(invitationRequired?{signupInvitation:true}:{}),...(verification?{emailSignup:verification.send?'verify':'unavailable'}:{})}};
      else if(['/auth/password/start','/auth/password/reset','/me/deletion/start','/me/deletion/confirm'].includes(path))
        result=await accountAction(pool,verification,origin,path,req,b,remote,defer);
      else if(path.startsWith('/auth/email/')){
        ensure(!req.headers.authorization,403,'owner_required');
        result=await emailRoute(pool,verification,path,req,b,remote,inviteHash);
      }
      else if(path.startsWith('/auth/google/')){
        ensure(!req.headers.authorization,403,'owner_required');
        result=await googleEntry(signIn,pool,req,origin,path,b,remote,inviteHash);
      }
      else if(pilot && path==='/health' && method==='GET')result={data:{mode,ready:true,check:'http'}};
      else if(path==='/health'&&method==='GET'){const health=await pool.query('SELECT pv.receipts_ready() AS ready');
        const ready=health.rows[0].ready;
        if(ready!==previousReadiness){
          if(!ready)console.warn('Receipt processing alert: decision worker heartbeat or due queue outside threshold');
          else if(previousReadiness===false)console.info('Receipt processing recovered');
          previousReadiness=ready;
        }
        result={status:ready?200:503,data:{ready}};}
      else if(['/signup','/login'].includes(path)&&method==='POST') {
        if(pilot && performance.now()>=nextLoginPrune){
          // Expiry is checked on every read. Only one request in this warm
          // handler needs to reclaim a batch, even under concurrent retries.
          nextLoginPrune=Infinity;
          try{await prunePilotLogins(pool);}
          catch{console.warn('Expired login cleanup deferred');}
          finally{nextLoginPrune=performance.now()+10000;}
        }
        const verifiedSignup=path==='/signup'&&verification;
        ensure(!req.headers.authorization,403,'owner_required');
        const proof=verifiedSignup?await signupProof(pool,verification,req,b?.draftId):null;
        result=await entry(pool,path,b,remote,origin,proof,inviteHash);
        if(proof){
          result.headers['Set-Cookie']=[result.headers['Set-Cookie'],emailCookie(origin,'')];
          result.data.destination=proof.destination;
        }
      }
      else if(pilot && path!=='/pair' && !req.headers.authorization && !req.headers.cookie)throw new Problem(401,'unauthenticated');
      else result=await transaction(pool,async db=>{
        if(path==='/pair'&&method==='POST')return {data:await pair(db,b)};
        const who=await identify(db,req,origin,path==='/logout');
        if(path==='/connector/practice'&&method==='POST')return {data:await startPractice(db,who,b,timing)};
        if(path.startsWith('/connector/conversations/'))return {data:await conversationControl(db,who,method,path,b,timing)};
        if(['/me','/me/handle','/me/incoming-agent','/consent','/logout'].includes(path))return account(db,who,path,method,b,origin);
        if(path==='/meetings'||path.startsWith('/meetings/'))return {data:await agentRoute(db,who,method,path,b,timing)};
        if(path.startsWith('/connector/deliveries')||/^\/agents\/[^/]+\/last-delivery$/.test(path))return {data:await agentDelivery(db,who,method,path,b)};
        if(path.startsWith('/connector/next-action/')||path==='/connector/profile-handoff'||path==='/connector/isolation'||path==='/people/lookup'||path==='/connector/status'||path==='/connector/delegation'||/^\/friends(?:\/|$)/.test(path)||path.startsWith('/receipts')||path.startsWith('/requests'))
          return {data:await agentRoute(db,who,method,path,b,timing)};
        const hosted=/^\/agents\/([^/]+)\/hosted$/.exec(path);
        if(hosted&&method==='POST')return {data:await createHostedCredential(db,who,hosted[1],b,origin)};
        const renewal=/^\/agents\/([^/]+)\/pairing$/.exec(path);
        if(renewal&&method==='POST')return {data:withSetup(await renewPairing(db,who,renewal[1],b))};
        const a=/^\/agents(?:\/([^/]+))?$/.exec(path);
        if(a){
          const data=await agents(db,who,method,a[1],b);
          return {data:method==='POST'?withSetup(data):data};
        }
        if(path.startsWith('/commands')||path.startsWith('/connector/inbox'))return {data:await commands(db,who,method,path,b)};
        if(path==='/decision-changes'&&method==='POST')return {data:await decisionChanges(db,who,b)};
        if(extra)return {data:await extra(db,who,method,path,b,url)};
        throw new Problem(404,'not_found');
      });
      res.writeHead(result.status??200,{'Content-Type':'application/json',...result.headers});res.end(JSON.stringify(result.data));
    } catch(error) {
      const known=error instanceof Problem;
      if(!known) console.error('API request failed', /^[A-Z0-9]{5}$/.test(error?.code||'')?error.code:'internal');
      if(error.status===429)res.setHeader('Retry-After',String(error.retryAfter||1));
      req.resume();res.writeHead(known?error.status:503,{'Content-Type':'application/json'});res.end(JSON.stringify({error:known?error.message:'temporarily_unavailable'}));
    }
  };
}
export function createApp(options){
  return createServer({requestTimeout:20000,headersTimeout:10000,maxHeaderSize:16384},createHandler(options));
}
if(import.meta.main){
  const pool=database();await verifyRole(pool,'api');
  const port=Number(process.env.PV_PORT||4410);const origin=process.env.PV_ORIGIN||'http://127.0.0.1:'+port;
  const options={pool,origin,dotsPluginUrl:process.env.PV_DOTS_PLUGIN_URL,mode:process.env.PV_MODE};
  const bind=process.env.PV_BIND||'127.0.0.1';
  const app=createApp(options);
  const listeners=[app];
  if(hasTunnelSocket()){
    if(!['127.0.0.1','::1'].includes(bind))throw new Error('Tunnel mode requires a loopback TCP bind');
    const tunnel=createApp({...options,clientAddress:tunnelClientAddress});
    await listenTunnel(tunnel);
    listeners.push(tunnel);
  }
  app.listen(port,bind);
  await once(app,'listening');
  console.log('PocketVegas console '+origin);
  let shutdown;
  const stop=()=>shutdown??=Promise.all(listeners.map(server=>new Promise(done=>server.close(done)))).then(()=>pool.end());
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
}
