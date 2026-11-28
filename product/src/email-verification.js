import { createHmac,randomUUID } from 'node:crypto';
import { useInvitation } from './admission.js';
import { digest, throttle } from './auth.js';
import { row,transaction } from './db.js';
import { choice,ensure,fields,string } from './input.js';
import { resendMailer } from './resend.js';

const cookieName=origin=>origin.startsWith('https:')?'__Host-pv-email':'pv_email_dev';
export const emailCookie=(origin,value)=>cookieName(origin)+'='+value+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+(value?1800:0)+(origin.startsWith('https:')?'; Secure':'');
const tokenFormat=/^[\w-]{43}$/;
export function emailVerification(origin,mode,invitationRequired,settings) {
  const {apiKey,from,required,dailyLimit=100,transport}=settings;
  const local=['localhost','127.0.0.1','[::1]'].includes(new URL(origin).hostname);
  if(local&&!apiKey&&!from&&required!=='true'&&required!==true)return null;
  const limit=Number(dailyLimit);
  ensure(Number.isSafeInteger(limit)&&limit>=1,500,'invalid_email_daily_limit');
  const audience=digest(JSON.stringify([origin,mode,invitationRequired?'invited':'']));
  return {origin,send:resendMailer({apiKey,from,transport}),limit,audience,invitationRequired,
    linkToken:nonce=>createHmac('sha256',apiKey).update('signup:'+audience+':'+nonce).digest('base64url')};
}
export function reserveEmail(db,limit) {
  return row(db,`INSERT INTO pv.auth_limits(bucket,hits,resets_at)
      VALUES($1,1,((now() AT TIME ZONE 'UTC')::date+1)::timestamp AT TIME ZONE 'UTC')
      ON CONFLICT(bucket) DO UPDATE SET hits=CASE WHEN auth_limits.resets_at<=now() THEN 1 ELSE auth_limits.hits+1 END,
      resets_at=excluded.resets_at WHERE auth_limits.resets_at<=now() OR auth_limits.hits<$2 RETURNING hits`,
      [digest('signup-email-daily'),limit]);
}
function cookieSecret(req,origin){
  const prefix=cookieName(origin)+'=';
  return (req.headers.cookie||'').split(';').map(c=>c.trim()).find(c=>c.startsWith(prefix))?.slice(prefix.length);
}
async function lookup(db,config,secret){
  ensure(typeof secret==='string'&&tokenFormat.test(secret),410,'email_link_expired');
  const link=await row(db,'SELECT email,destination,invite_digest FROM pv.signup_email_links WHERE digest=$1 AND audience=$2 AND expires_at>clock_timestamp()',
    [digest(secret),config.audience]);
  ensure(link,410,'email_link_expired');
  ensure(!config.invitationRequired||link.invite_digest,410,'email_link_expired');
  return {...link,draftId:digest('email-draft:'+secret)};
}
async function start(pool,config,body,remote,inviteHash){
  ensure(config.send,503,'email_unavailable');
  fields(body,['email','destination']);
  const email=string(body.email,3,254).toLowerCase();
  ensure(/^[^\s@<>,;:"\\]+@[^\s@<>,;:"\\]+\.[^\s@<>,;:"\\]+$/.test(email));
  choice(body.destination,['desk','agents/link/dots']);
  await throttle(pool,'email-start-ip:'+remote,15);
  await throttle(pool,'email-start-address:'+email,5);
  const reserved=await transaction(pool,async db=>{
    await db.query('DELETE FROM pv.signup_email_links WHERE digest IN (SELECT digest FROM pv.signup_email_links WHERE expires_at<=now() ORDER BY expires_at LIMIT 64)');
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['signup-email:'+email]);
    if(inviteHash)await useInvitation(db,inviteHash,email,false);
    const ready=await row(db,`INSERT INTO pv.auth_limits(bucket,hits,resets_at) VALUES($1,1,now()+interval '1 minute')
      ON CONFLICT(bucket) DO UPDATE SET resets_at=excluded.resets_at WHERE auth_limits.resets_at<=now() RETURNING hits`,
      [digest('signup-email-cooldown:'+email)]);
    if(!ready || await row(db,'SELECT 1 FROM pv.owners WHERE email=$1',[email]))return false;
    const pending=await row(db,`SELECT digest,retry_nonce FROM pv.signup_email_links WHERE email=$1 AND audience=$2
      AND invite_digest IS NOT DISTINCT FROM $3 AND destination=$4 AND NOT delivered AND retry_nonce IS NOT NULL
      AND expires_at>clock_timestamp()+interval '10 seconds' ORDER BY expires_at DESC LIMIT 1`,
      [email,config.audience,inviteHash,body.destination]);
    if(pending){
      const secret=config.linkToken(pending.retry_nonce);
      if(digest(secret)===pending.digest)return {secret,hash:pending.digest,previousAttempt:true};
    }
    // One database-backed daily allowance across API instances, including ambiguous delivery attempts.
    const allowance=await reserveEmail(db,config.limit);
    ensure(allowance,429,'email_capacity');
    const nonce=randomUUID(),secret=config.linkToken(nonce),hash=digest(secret);
    await db.query('INSERT INTO pv.signup_email_links(digest,email,audience,destination,invite_digest,retry_nonce) VALUES($1,$2,$3,$4,$5,$6)',
      [hash,email,config.audience,body.destination,inviteHash,nonce]);
    return {secret,hash};
  });
  if(reserved){
    const {secret,hash}=reserved;
    const url=config.origin+'/#signup/verify/'+secret;
    const outcome=await config.send({to:email,subject:'Verify your email for PocketVegas',
        text:'Use this link to verify your email and choose your PocketVegas password:\n\n'+url+
          '\n\nThis link expires in 30 minutes. If you didn’t request it, you can ignore this email.',
        idempotencyKey:'signup/'+hash});
    await transaction(pool,async db=>{
      const column={accepted:'last_accepted',rejected:'last_rejected',uncertain:'last_uncertain'}[outcome];
      await db.query('UPDATE pv.signup_email_health SET '+column+'=clock_timestamp() WHERE singleton');
      if(outcome==='accepted')await db.query('UPDATE pv.signup_email_links SET delivered=true WHERE digest=$1',[hash]);
      if(outcome==='rejected'&&!reserved.previousAttempt)await db.query('DELETE FROM pv.signup_email_links WHERE digest=$1 AND NOT delivered',[hash]);
    });
    ensure(outcome!=='rejected',503,'email_delivery_failed');
  }
  return {status:202,data:{requested:true}};
}
export async function emailRoute(pool,config,path,req,body,remote,inviteHash=null){
  ensure(config,404,'not_found');
  if(path==='/auth/email/start'&&req.method==='POST')return start(pool,config,body,remote,inviteHash);
  if(path==='/auth/email/open'&&req.method==='POST'){
    fields(body,['token']);
    await lookup(pool,config,body.token);
    return {data:{opened:true},headers:{'Set-Cookie':emailCookie(config.origin,body.token)}};
  }
  ensure(path==='/auth/email/pending'&&req.method==='GET',404,'not_found');
  const {email,destination,draftId}=await lookup(pool,config,cookieSecret(req,config.origin));
  return {data:{email,destination,draftId}};
}
export async function signupProof(pool,config,req,draftId){
  ensure(draftId,403,'email_verification_required');
  const secret=cookieSecret(req,config.origin);
  const pending=await lookup(pool,config,secret);
  ensure(draftId===pending.draftId,409,'email_account_changed');
  return {...pending,async consume(db){
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['signup-email:'+pending.email]);
    if(pending.invite_digest)await useInvitation(db,pending.invite_digest,pending.email,true);
    ensure(await row(db,'DELETE FROM pv.signup_email_links WHERE digest=$1 AND audience=$2 AND expires_at>clock_timestamp() RETURNING digest',
      [digest(secret),config.audience]),410,'email_link_expired');
    await db.query('DELETE FROM pv.signup_email_links WHERE email=$1',[pending.email]);
  }};
}
