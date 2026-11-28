import {clearSessionCookie,digest,encodePassword,identify,ownerOnly,throttle,token} from './auth.js';
import {row,transaction} from './db.js';
import {reserveEmail} from './email-verification.js';
import {ensure,fields,string} from './input.js';

const accepted={status:202,data:{requested:true}};
const validLink=secret=>typeof secret==='string' && /^[A-Za-z0-9_-]{43}$/.test(secret);
const expired=()=>ensure(false,410,'email_link_expired');

async function reserve(db,owner,purpose,config) {
  await db.query(`DELETE FROM pv.account_action_links WHERE digest IN
    (SELECT digest FROM pv.account_action_links WHERE expires_at<=now() ORDER BY expires_at LIMIT 64)`);
  // Caller holds the owner row lock. Repeated starts cannot invalidate an email already in transit.
  if (await row(db,`SELECT 1 FROM pv.account_action_links WHERE owner_id=$1 AND purpose=$2
    AND created_at>clock_timestamp()-interval '1 minute'`,[owner.id,purpose]))return null;
  if (!await reserveEmail(db,config.limit)) {
    ensure(purpose==='password',429,'email_capacity');
    return null;
  }
  const secret=token(), hash=digest(secret);
  await db.query('INSERT INTO pv.account_action_links(owner_id,purpose,digest,audience) VALUES($1,$2,$3,$4)',
    [owner.id,purpose,hash,config.audience]);
  const password=purpose==='password';
  const url=config.origin+(password?'/#password/reset/':'/#account/delete/')+secret;
  return {to:owner.email,idempotencyKey:purpose+'/'+hash,
    subject:password?'Reset your PocketVegas password':'Confirm your PocketVegas account deletion',
    text:(password?'Choose a new password for PocketVegas.':'Sign in to the same PocketVegas account and confirm to permanently delete it.')+
      '\n\n'+url+'\n\nThis link expires in 20 minutes. If you didn’t request it, you can ignore this email.'};
}

async function deliver(pool,config,mail) {
  const outcome=await config.send(mail);
  if(outcome==='rejected'){
    await pool.query('DELETE FROM pv.account_action_links WHERE digest=$1',[mail.idempotencyKey.split('/')[1]]);
  }
  return outcome;
}

async function lookup(db,config,purpose,secret) {
  if(!validLink(secret))expired();
  const link=await row(db,`SELECT owner_id FROM pv.account_action_links WHERE digest=$1
    AND audience=$2 AND purpose=$3 AND expires_at>clock_timestamp()`,[digest(secret),config.audience,purpose]);
  if(!link)expired();
  return link.owner_id;
}

export async function accountAction(pool,config,origin,path,req,body,remote,defer) {
  ensure(req.method==='POST',404,'not_found');
  ensure(!req.headers.authorization,403,'owner_required');
  ensure(config?.send,503,'email_unavailable');
  if(path==='/auth/password/start'){
    fields(body,['email']);
    const email=string(body.email,3,254).toLowerCase();
    ensure(/^[^\s@<>,;:"\\]+@[^\s@<>,;:"\\]+\.[^\s@<>,;:"\\]+$/.test(email));
    await throttle(pool,['reset-ip:'+remote,30],['reset-email:'+email,5]);
    const mail=await transaction(pool,async db=>{
      const owner=await row(db,`SELECT id,email FROM pv.owners WHERE email=$1 AND suspended_at IS NULL AND password_hash IS NOT NULL
        AND (password_email_verified_at IS NOT NULL OR google_subject IS NOT NULL) FOR UPDATE`,[email]);
      return owner?reserve(db,owner,'password',config):null;
    });
    // Do not expose account existence through a provider error or a wait for external mail.
    if(mail)defer(deliver(pool,config,mail).catch(()=>{}));
    return accepted;
  }
  if(path==='/auth/password/reset'){
    fields(body,['token','password']);
    await throttle(pool,['reset-confirm:'+remote,60]);
    await transaction(pool,async db=>{
      const id=await lookup(db,config,'password',body.token);
      // Serialize all reset links for one owner before allocating memory for scrypt.
      await db.query('SELECT id FROM pv.owners WHERE id=$1 FOR UPDATE',[id]);
      await lookup(db,config,'password',body.token);
      const encoded=await encodePassword(body.password);
      const result=await row(db,'SELECT pv.reset_confirmed_password($1,$2,$3) AS reset',
        [digest(body.token),config.audience,encoded]);
      if(!result.reset)expired();
    });
    return {data:{reset:true},headers:{'Set-Cookie':clearSessionCookie(origin)}};
  }
  if(path==='/me/deletion/start'){
    fields(body,[]);
    const mail=await transaction(pool,async db=>{
      const actor=await identify(db,req,origin);ownerOnly(actor);
      const owner=await row(db,'SELECT id,email FROM pv.owners WHERE id=$1 FOR UPDATE',[actor.owner]);
      ensure(owner,401,'unauthenticated');
      await throttle(db,['deletion-start:'+actor.owner,5]);
      return reserve(db,owner,'deletion',config);
    });
    if(mail)ensure(await deliver(pool,config,mail)!=='rejected',503,'email_delivery_failed');
    return accepted;
  }
  ensure(path==='/me/deletion/confirm',404,'not_found');
  fields(body,['token']);
  return transaction(pool,async db=>{
    const actor=await identify(db,req,origin,true);ownerOnly(actor);
    ensure(await lookup(db,config,'deletion',body.token)===actor.owner,403,'deletion_account_mismatch');
    const result=await row(db,'SELECT pv.erase_confirmed_owner($1,$2,$3) AS erased',
      [actor.session,digest(body.token),config.audience]);
    if(!result.erased)expired();
    return {data:{deleted:true},headers:{'Set-Cookie':clearSessionCookie(origin)}};
  });
}
