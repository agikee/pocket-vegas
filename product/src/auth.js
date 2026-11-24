import { randomBytes, createHash, timingSafeEqual, scrypt } from 'node:crypto';
import { promisify } from 'node:util';
import { fields,string,ensure,bool,current,handle,uuid } from './input.js';
import { row, transaction } from './db.js';
const derive = promisify(scrypt);
const options = {N:65536,r:8,p:1,maxmem:96*1024*1024};
export const notice = Object.freeze({
  version:'openai-decisions-1',
  text:'With permission from both owners, OpenAI can process each speaking agent’s accepted option numbers and the private conversation so far. Both owners receive the result. Your agent keeps the underlying records. You can withdraw in Settings to stop future model calls.',
});
export const digest = (secret) => createHash('sha256').update(secret).digest('hex');
export const token = () => randomBytes(32).toString('base64url');
const cookieName = origin => origin.startsWith('https:') ? '__Host-pv' : 'pv_dev';
const cookie = (origin,value,age) => cookieName(origin)+'='+value+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+age+(origin.startsWith('https:')?'; Secure':'');
const fallbackHash = 's1:'+ '00'.repeat(16) + ':' + '00'.repeat(32);
let pendingHashes = 0;
async function hashPassword(password,salt) {
  ensure(typeof password === 'string' && password.length >= 1 && Buffer.byteLength(password) <= 512);
  ensure(pendingHashes < 8,429,'busy');
  pendingHashes++;
  try { return await derive(password,Buffer.from(salt,'hex'),32,options); } finally { pendingHashes--; }
}
async function throttle(pool,bucket,max) {
  const r=await row(pool,`INSERT INTO pv.auth_limits(bucket,hits,resets_at) VALUES($1,1,now()+interval '10 minutes')
    ON CONFLICT(bucket) DO UPDATE SET hits=CASE WHEN auth_limits.resets_at <= now() THEN 1 ELSE auth_limits.hits+1 END,
    resets_at=CASE WHEN auth_limits.resets_at <= now() THEN now()+interval '10 minutes' ELSE auth_limits.resets_at END RETURNING hits`,[digest(bucket)]);
  ensure(r.hits<=max,429,'try_again_later');
}
export function publicOwner(o) {
  return {id:o.id,name:o.display_name,email:o.email,shareCode:o.share_code,handle:o.handle,
    handleClaimed:!o.handle.startsWith('pv_'),incomingAgentId:o.incoming_agent,consent:{version:o.consent_version,allowed:o.consent_allowed && o.consent_version===notice.version,revision:o.consent_rev,effectiveAt:o.decided_at}};
}
export async function entry(pool,path,b,remote,origin) {
  const signup=path==='/signup';
  fields(b,signup?['name','email','password','consentVersion','consentAllowed']:['email','password'],signup?['handle']:[]);
  const claimed=signup && b.handle!==undefined ? handle(b.handle,{claim:true}) : null;
  const email=string(b.email,3,254).toLowerCase(); ensure(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
  await throttle(pool,'ip:'+remote,120);
  await throttle(pool,'email:'+email,30);
  let owner, encoded;
  if (signup) {
    string(b.name,1,70); ensure(typeof b.password==='string'&&b.password.length>=12,400,'password_too_short');
    ensure(b.consentVersion===notice.version,409,'notice_changed'); bool(b.consentAllowed);
    const salt=randomBytes(16).toString('hex');
    encoded='s1:'+salt+':'+(await hashPassword(b.password,salt)).toString('hex');
  } else {
    owner=await row(pool,'SELECT * FROM pv.owners WHERE email=$1',[email]);
    const [,salt,expected]=(owner?.password_hash || fallbackHash).split(':');
    const check=await hashPassword(b.password,salt);
    ensure(timingSafeEqual(check,Buffer.from(expected,'hex')) && owner,401,'invalid_credentials');
  }
  const secret=token();
  const data=await transaction(pool,async db=>{
    if(signup) {
      owner=await row(db,`INSERT INTO pv.owners(display_name,email,password_hash,consent_version,consent_allowed,handle)
        VALUES($1,$2,$3,$4,$5,COALESCE($6,'pv_' || replace(gen_random_uuid()::text,'-','')))
        ON CONFLICT DO NOTHING RETURNING *`,[b.name.trim(),email,encoded,notice.version,b.consentAllowed,claimed]);
      if(!owner && claimed && await row(db,'SELECT 1 FROM pv.owners WHERE handle=$1',[claimed]))ensure(false,409,'handle_taken');
      ensure(owner,409,'registration_unavailable');
      await db.query('INSERT INTO pv.consent_events(owner_id,revision,version,allowed) VALUES($1,1,$2,$3)',[owner.id,notice.version,b.consentAllowed]);
    }
    await db.query("INSERT INTO pv.sessions(digest,owner_id,expires_at) VALUES($1,$2,now()+interval '7 days')",[digest(secret),owner.id]);
    return publicOwner(owner);
  });
  return {data,headers:{'Set-Cookie':cookie(origin,secret,7*86400)}};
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
  await db.query(exclusive ? 'SELECT pg_advisory_xact_lock(hashtextextended($1,0))' : 'SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))',[h]);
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
    fields(b,['handle']);
    const wanted=handle(b.handle,{claim:true});
    const owner=await row(db,'SELECT handle FROM pv.owners WHERE id=$1 FOR UPDATE',[actor.owner]);
    ensure(owner.handle===wanted || owner.handle.startsWith('pv_'),409,'handle_already_claimed');
    try{
      await db.query('UPDATE pv.owners SET handle=$2 WHERE id=$1',[actor.owner,wanted]);
    }catch(error){
      if(error.constraint==='owner_handle_unique')ensure(false,409,'handle_taken');
      throw error;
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
