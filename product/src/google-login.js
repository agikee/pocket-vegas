import { useInvitation } from './admission.js';
import { createHash } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { digest, token, throttle, checkPassword, createOwner, ownerSession, signupDetails } from './auth.js';
import { row, transaction } from './db.js';
import { choice, ensure, fields } from './input.js';

const route='/api/v1/auth/google/callback';
const googleKeys=createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const sha256=value=>createHash('sha256').update(value).digest('base64url');
const flowSeconds=600;
const flowCookieName=origin=>origin.startsWith('https:')?'__Host-pv-google':'pv_google_dev';
function flowCookie(origin,secret){
  return flowCookieName(origin)+'='+secret+'; Path=/; HttpOnly; SameSite=Lax; Max-Age='+(secret?flowSeconds:0)+(origin.startsWith('https:')?'; Secure':'');
}
function browserSecret(req,origin){
  const prefix=flowCookieName(origin)+'=';
  const value=(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(prefix))?.slice(prefix.length);
  return typeof value==='string'&&/^[\w-]{43}$/.test(value)?value:null;
}
export function googleProvider({clientId,clientSecret,keys=googleKeys,transport=fetch}={}){
  if(!clientId||!clientSecret)return null;
  return {
    authorize(origin,secret){
      const url=new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.search=new URLSearchParams({client_id:clientId,redirect_uri:origin+route,response_type:'code',scope:'openid email profile',
        state:sha256('state:'+secret),nonce:sha256('nonce:'+secret),code_challenge:sha256(sha256('verifier:'+secret)),code_challenge_method:'S256',
        prompt:'select_account'}).toString();
      return url.href;
    },
    async identity(origin,secret,code){
      const response=await transport('https://oauth2.googleapis.com/token',{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
        body:new URLSearchParams({grant_type:'authorization_code',client_id:clientId,client_secret:clientSecret,code,
          redirect_uri:origin+route,code_verifier:sha256('verifier:'+secret)})});
      ensure(response.ok,401,'google_failed');
      const {id_token:idToken}=await response.json();
      const {payload}=await jwtVerify(idToken,keys,{algorithms:['RS256'],issuer:['https://accounts.google.com','accounts.google.com'],
        audience:clientId,requiredClaims:['exp','iat','sub','nonce'],maxTokenAge:'10 minutes',clockTolerance:5});
      ensure(payload.nonce===sha256('nonce:'+secret) && (!payload.azp||payload.azp===clientId) &&
        (!Array.isArray(payload.aud)||payload.aud.length===1||payload.azp===clientId),401,'google_failed');
      ensure(typeof payload.sub==='string' && payload.sub.length>0 && payload.sub.length<=255 &&
        payload.email_verified===true && typeof payload.email==='string' && payload.email.length<=254 &&
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email),401,'google_failed');
      return {subject:payload.sub,email:payload.email.toLowerCase(),name:typeof payload.name==='string'?payload.name.trim().slice(0,70):''};
    },
  };
}
async function insertFlow(db,origin,entry,destination,identity={}){
  const secret=token();
  await db.query('INSERT INTO pv.google_auth_flows(digest,entry,destination,subject,email,display_name) VALUES($1,$2,$3,$4,$5,$6)',
    [digest(secret),entry,destination,identity.subject,identity.email,identity.name]);
  return {secret,cookie:flowCookie(origin,secret)};
}
function redirect(res,fragment,cookies){
  res.writeHead(303,{Location:'/#'+fragment,...(cookies?{'Set-Cookie':cookies}:{})});res.end();
}
export async function googleCallback(provider,pool,req,res,url,origin){
  const secret=browserSecret(req,origin);
  if(!provider||!secret||url.searchParams.get('state')!==sha256('state:'+secret))return redirect(res,'login/google-expired');
  const flow=await row(pool,'DELETE FROM pv.google_auth_flows WHERE digest=$1 AND subject IS NULL AND expires_at>clock_timestamp() RETURNING *',[digest(secret)]);
  if(!flow)return redirect(res,'login/google-expired');
  const clear=flowCookie(origin,'');
  if(url.searchParams.get('error')==='access_denied')return redirect(res,flow.entry+'/google-cancelled',clear);
  const code=url.searchParams.get('code');
  if(!code||code.length>4096)return redirect(res,flow.entry+'/google-failed',clear);
  let identity;
  try{identity=await provider.identity(origin,secret,code);}
  catch{return redirect(res,flow.entry+'/google-failed',clear);}
  const result=await transaction(pool,async db=>{
    const owner=await row(db,'SELECT * FROM pv.owners WHERE google_subject=$1',[identity.subject]);
    if(owner){
      const session=await ownerSession(db,owner,origin);
      return {target:flow.destination,cookies:[session.headers['Set-Cookie'],clear]};
    }
    const pending=await insertFlow(db,origin,flow.entry,flow.destination,identity);
    return {target:'signup/google',cookies:pending.cookie};
  }).catch(error=>{
    if(error.status===401 && error.message==='invalid_credentials')return {target:flow.entry+'/google-failed',cookies:clear};
    throw error;
  });
  redirect(res,result.target,result.cookies);
}
export async function googleEntry(provider,pool,req,origin,path,body,remote,inviteHash=null){
  ensure(provider,404,'google_unavailable');
  if(path==='/auth/google/start'&&req.method==='POST'){
    fields(body,['entry','destination']);
    choice(body.entry,['login','signup']);choice(body.destination,['desk','agents/link/dots']);
    await throttle(pool,['google-start:'+remote,120]);
    await pool.query('DELETE FROM pv.google_auth_flows WHERE digest IN (SELECT digest FROM pv.google_auth_flows WHERE expires_at<=now() ORDER BY expires_at LIMIT 64)');
    const flow=await insertFlow(pool,origin,body.entry,body.destination);
    return {data:{url:provider.authorize(origin,flow.secret)},headers:{'Set-Cookie':flow.cookie}};
  }
  const secret=browserSecret(req,origin);
  ensure(secret,410,'google_expired');
  const hash=digest(secret);
  const lookup='FROM pv.google_auth_flows WHERE digest=$1 AND subject IS NOT NULL AND expires_at>clock_timestamp()';
  const pending=await row(pool,'SELECT * '+lookup,[hash]);
  ensure(pending,410,'google_expired');
  const draftId=sha256('draft:'+secret);
  const owner=await row(pool,'SELECT * FROM pv.owners WHERE email=$1',[pending.email]);
  if(path==='/auth/google/pending'&&req.method==='GET'){
    ensure(!owner?.google_subject||owner.google_subject===pending.subject,409,'google_link_conflict');
    return {data:{email:pending.email,name:pending.display_name,link:!!owner,destination:pending.destination,draftId}};
  }
  ensure(req.method==='POST'&&['/auth/google/link','/auth/google/signup'].includes(path),404,'not_found');
  ensure(body?.draftId===draftId,409,'google_account_changed');
  let details;
  if(path==='/auth/google/link'){
    fields(body,['password','draftId']);
    await throttle(pool,['ip:'+remote,120],['email:'+pending.email,30]);
    await checkPassword(owner,body.password);
  }else{
    fields(body,['name','handle','termsVersion','privacyVersion','agreementAccepted','consentVersion','consentAllowed','draftId']);
    details=signupDetails(body);
  }
  return transaction(pool,async db=>{
    ensure(await row(db,'DELETE '+lookup+' RETURNING digest',[hash]),410,'google_expired');
    let account;
    if(details){
      if(inviteHash)await useInvitation(db,inviteHash,pending.email,true);
      account=await createOwner(db,details,pending.email,null,pending.subject);
    }else{
      account=await row(db,'UPDATE pv.owners SET google_subject=$1 WHERE id=$2 AND password_hash=$3 AND (google_subject IS NULL OR google_subject=$1) RETURNING *',
        [pending.subject,owner.id,owner.password_hash]).catch(error=>{
          if(error.code==='23505')ensure(false,409,'google_link_conflict');
          throw error;
        });
      ensure(account,409,'google_link_conflict');
    }
    const session=await ownerSession(db,account,origin);
    return {data:{destination:pending.destination},headers:{'Set-Cookie':[session.headers['Set-Cookie'],flowCookie(origin,'')]}};
  });
}
