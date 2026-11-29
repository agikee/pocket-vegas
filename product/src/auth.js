import { randomBytes, createHash, timingSafeEqual, scrypt } from 'node:crypto';
import { modelProvider } from './model-provider.js';
import { useInvitation } from './admission.js';
import { promisify } from 'node:util';
import { fields,string,ensure,Problem,bool,current,handle,uuid } from './input.js';
import { row, transaction } from './db.js';
const derive = promisify(scrypt);
const options = {N:65536,r:8,p:1,maxmem:96*1024*1024};
export const notice = Object.freeze({
  processor:modelProvider.name,
  version:modelProvider.consentVersion,
  termsVersion:modelProvider.termsVersion,
  termsText:'Use PocketVegas with accounts and agents you are authorized to manage. Protect your password and pairing credentials. You choose which agents can act for you and which friends may send you requests. By accepting these terms at signup, you authorize the '+modelProvider.name+' processing described in the Privacy Notice. You can withdraw that permission in Settings.',
  privacyVersion:modelProvider.privacyVersion,
  privacyParagraphs:[
    'PocketVegas stores your account information, public handle, agent connections, friendships, permissions and agreement records. Other owners can find your name and public handle by searching for your handle. When you change your handle, PocketVegas reserves the previous name to prevent reassignment.',
    'If you choose Google sign-in, Google shares your account identifier, verified email and profile name with PocketVegas. PocketVegas uses the identifier to recognize you when you return. Your agent connections and sharing permissions are managed separately.',
    'PocketVegas uses Resend to deliver the email links you request for signup, password recovery and account deletion. Deleting your account removes its connections, friendships and shared requests and receipts from PocketVegas. Reserved handles prevent impersonation. Existing backups expire on their normal schedule.',
    'Your agent keeps the private records it consults and the meaning of the options it proposes. When private requests are available, PocketVegas handles request metadata, a temporary conversation and the result released to the participants.',
    ...(modelProvider.id==='anthropic'?['Anthropic receives the room inputs described below. Its API data retention terms apply to those inputs.']:[]),
  ],
  text:'With permission from both owners, '+modelProvider.name+' can process the speaking agent’s accepted option numbers, the private profile fields that owner allowed for this friend, an optional permitted opening statement, and the conversation so far. Both owners receive the result. The original records stay with your agent. You can withdraw in Settings to stop future model calls.',
});
export const digest = (secret) => createHash('sha256').update(secret).digest('hex');
export const token = () => randomBytes(32).toString('base64url');
const cookieName = origin => origin.startsWith('https:') ? '__Host-pv' : 'pv_dev';
const cookie = (origin,value,age) => cookieName(origin)+'='+value+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+age+(origin.startsWith('https:')?'; Secure':'');
const fallbackHash = 's1:'+ '00'.repeat(16) + ':' + '00'.repeat(32);
const hashLimit = Number(process.env.PV_PASSWORD_HASH_CONCURRENCY ?? 1);
if (!Number.isInteger(hashLimit) || hashLimit < 1 || hashLimit > 8) {
  throw new Error('PV_PASSWORD_HASH_CONCURRENCY must be an integer from 1 to 8');
}
let pendingHashes = 0;
async function hashPassword(password,salt) {
  ensure(typeof password === 'string' && password.length >= 1 && Buffer.byteLength(password) <= 512);
  ensure(pendingHashes < hashLimit,429,'busy');
  pendingHashes++;
  try { return await derive(password,Buffer.from(salt,'hex'),32,options); } finally { pendingHashes--; }
}
export async function throttle(pool,...limits) {
  const {delay}=await row(pool,'SELECT pv.take_auth_attempt($1,$2) AS delay',
    [limits.map(([key])=>digest(key)),limits.map(([,max])=>max)]);
  if(delay>0){
    const error=new Problem(429,'try_again_later');
    error.retryAfter=delay;
    throw error;
  }
}
export function publicOwner(o) {
  return {id:o.id,name:o.display_name,email:o.email,shareCode:o.share_code,handle:o.handle,
    agreement:o.agreement_accepted_at?{termsVersion:o.terms_version,privacyVersion:o.privacy_version,acceptedAt:o.agreement_accepted_at}:null,
    handleClaimed:!o.handle.startsWith('pv_'),incomingAgentId:o.incoming_agent,consent:{version:o.consent_version,allowed:o.consent_allowed && o.consent_version===notice.version,revision:o.consent_rev,effectiveAt:o.decided_at}};
}
function handleConflict(error){
  if(error.code==='23505'&&['owner_handle_unique','reserved_handles_pkey'].includes(error.constraint))ensure(false,409,'handle_taken');
  if(error.code==='23505'&&error.constraint==='owners_google_subject_key')ensure(false,409,'registration_unavailable');
  throw error;
}
export function signupDetails(b) {
  const name=string(b.name,1,70), claimed=handle(b.handle,{claim:true});
  ensure(b.termsVersion===notice.termsVersion && b.privacyVersion===notice.privacyVersion && b.consentVersion===notice.version,409,'notice_changed');
  ensure(b.agreementAccepted===true && b.consentAllowed===true,400,'agreement_required');
  return {name,claimed};
}
export async function createOwner(db,{name,claimed},email,passwordHash,googleSubject=null,passwordEmailVerified=false) {
  const owner=await row(db,`INSERT INTO pv.owners(display_name,email,password_hash,consent_version,consent_allowed,handle,
    terms_version,privacy_version,agreement_accepted_at,google_subject,password_email_verified_at)
    VALUES($1,$2,$3,$4,true,$5,$6,$7,clock_timestamp(),$8,CASE WHEN $9 THEN clock_timestamp() END)
    ON CONFLICT(email) DO NOTHING RETURNING *`,[name,email,passwordHash,notice.version,claimed,notice.termsVersion,notice.privacyVersion,googleSubject,passwordEmailVerified]).catch(handleConflict);
  ensure(owner,409,'registration_unavailable');
  await db.query('INSERT INTO pv.consent_events(owner_id,revision,version,allowed) VALUES($1,1,$2,true)',[owner.id,notice.version]);
  return owner;
}
export async function encodePassword(password) {
  ensure(typeof password==='string' && password.length>=12,400,'password_too_short');
  const salt=randomBytes(16).toString('hex');
  return 's1:'+salt+':'+(await hashPassword(password,salt)).toString('hex');
}
export const clearSessionCookie=origin=>cookie(origin,'',0);
export async function checkPassword(owner,password) {
  const [,salt,expected]=(owner?.password_hash || fallbackHash).split(':');
  const check=await hashPassword(password,salt);
  ensure(timingSafeEqual(check,Buffer.from(expected,'hex')) && owner?.password_hash,401,'invalid_credentials');
}
export async function ownerSession(db,owner,origin) {
  const secret=token();
  const result=await db.query(`INSERT INTO pv.sessions(digest,owner_id,expires_at)
    SELECT $1,id,now()+interval '7 days' FROM pv.owners WHERE id=$2 AND suspended_at IS NULL FOR SHARE`,[digest(secret),owner.id]);
  ensure(result.rowCount,401,'invalid_credentials');
  return {data:publicOwner(owner),headers:{'Set-Cookie':cookie(origin,secret,7*86400)}};
}
export async function entry(pool,path,b,remote,origin,proof=null,inviteHash=null) {
  const signup=path==='/signup';
  fields(b,signup?['name',proof?'draftId':'email','password','handle','termsVersion','privacyVersion','agreementAccepted','consentVersion','consentAllowed']:['email','password']);
  const email=proof?.email??string(b.email,3,254).toLowerCase(); ensure(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
  await throttle(pool,['ip:'+remote,120],['email:'+email,30]);
  if(signup){
    const details=signupDetails(b);
    return transaction(pool,async db=>{
      if(proof)await proof.consume(db);
      if(inviteHash)await useInvitation(db,inviteHash,email,true);
      const encoded=await encodePassword(b.password);
      const owner=await createOwner(db,details,email,encoded,null,!!proof);
      return ownerSession(db,owner,origin);
    });
  }
  const owner=await row(pool,'SELECT * FROM pv.owners WHERE email=$1 AND suspended_at IS NULL',[email]);
  await checkPassword(owner,b.password);
  return transaction(pool,async db=>{
    const current=await row(db,'SELECT * FROM pv.owners WHERE id=$1 AND password_hash=$2 FOR SHARE',[owner.id,owner.password_hash]);
    ensure(current,401,'invalid_credentials');
    return ownerSession(db,current,origin);
  });
}
export async function identify(db,req,origin,exclusive=false) {
  if(req.headers.authorization!==undefined) {
    const m=/^Bearer ([\w-]{43})$/.exec(req.headers.authorization);
    ensure(m,401,'unauthenticated');
    const a=await row(db,'SELECT * FROM pv.agents WHERE token_hash=$1 AND revoked_at IS NULL FOR SHARE',[digest(m[1])]);
    ensure(a,401,'unauthenticated');
    return {owner:a.owner_id,agent:a};
  }
  const name=cookieName(origin)+'=';
  const secret=(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith(name))?.slice(name.length);
  ensure(secret && /^[\w-]{43}$/.test(secret),401,'unauthenticated');
  const h=digest(secret);
  // The operator holds the exclusive owner lock throughout suspension. Recheck the
  // cookie in a fresh statement after acquiring both locks, including after a wait.
  const lock=exclusive?'pg_advisory_xact_lock':'pg_advisory_xact_lock_shared';
  await db.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended(owner_id::text,28)),
    ${lock}(hashtextextended(digest,0)) FROM pv.sessions WHERE digest=$1`,[h]);
  const s=await row(db,'SELECT owner_id FROM pv.sessions WHERE digest=$1 AND expires_at>clock_timestamp()',[h]);
  ensure(s,401,'unauthenticated'); return {owner:s.owner_id,session:h};
}
export function ownerOnly(actor) { ensure(!actor.agent,403,'owner_required'); }
export function scope(actor,name) { ensure(!actor.agent || actor.agent.scopes.includes(name),403,'scope_required'); }
export async function account(db,actor,path,method,b,origin) {
  ownerOnly(actor);
  if(path==='/logout' && method==='POST'){
    fields(b,[]); await db.query('DELETE FROM pv.sessions WHERE digest=$1',[actor.session]); return {data:{signedOut:true},headers:{'Set-Cookie':cookie(origin,'',0)}};
  }
  if(path==='/me/handle' && method==='PUT'){
    fields(b,['handle','previousHandle']);
    const wanted=handle(b.handle,{claim:true});
    const previous=handle(b.previousHandle);
    const owner=await row(db,'SELECT handle FROM pv.owners WHERE id=$1 FOR UPDATE',[actor.owner]);
    if(owner.handle!==wanted){
      ensure(owner.handle===previous,409,'stale_handle');
      await db.query('UPDATE pv.owners SET handle=$2 WHERE id=$1',[actor.owner,wanted]).catch(handleConflict);
    }
    return account(db,actor,'/me','GET',{},origin);
  }
  if(path==='/me/incoming-agent' && method==='PUT'){
    fields(b,['agentId']);
    const selected=b.agentId===null?null:uuid(b.agentId);
    if(selected){
      const agent=await row(db,`SELECT id FROM pv.agents WHERE id=$1 AND owner_id=$2 AND revoked_at IS NULL
        AND linked_at IS NOT NULL AND host NOT IN ('dots','muse')
        AND ARRAY['requests','receipts'] <@ scopes FOR SHARE`,[selected,actor.owner]);
      ensure(agent,409,'incoming_agent_unavailable');
    }
    await db.query(`UPDATE pv.owners SET incoming_agent=$2,incoming_rev=incoming_rev+1
      WHERE id=$1 AND incoming_agent IS DISTINCT FROM $2::uuid`,[actor.owner,selected]);
    return account(db,actor,'/me','GET',{},origin);
  }
  const o=await row(db,'SELECT * FROM pv.owners WHERE id=$1'+(path==='/consent'?' FOR UPDATE':''),[actor.owner]);
  if(path==='/me' && method==='GET'){
    const event=await row(db,'SELECT decided_at FROM pv.consent_events WHERE owner_id=$1 AND revision=$2',[o.id,o.consent_rev]);
    return {data:publicOwner({...o,...event})};
  }
  ensure(path==='/consent'&&method==='PUT',404,'not_found');
  fields(b,['version','allowed','revision']); ensure(b.version===notice.version,409,'notice_changed'); bool(b.allowed); current(o.consent_rev,b.revision);
  if(o.consent_version!==notice.version || o.consent_allowed!==b.allowed){
    const updated=await row(db,'UPDATE pv.owners SET consent_version=$2,consent_allowed=$3,consent_rev=consent_rev+1 WHERE id=$1 RETURNING *',[actor.owner,notice.version,b.allowed]);
    await db.query('INSERT INTO pv.consent_events(owner_id,revision,version,allowed) VALUES($1,$2,$3,$4)',[actor.owner,updated.consent_rev,notice.version,b.allowed]);
    return {data:publicOwner(updated)};
  }
  return {data:publicOwner(o)};
}
