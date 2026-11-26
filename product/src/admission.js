import {createHash,randomBytes} from 'node:crypto';
import {ensure,Problem} from './input.js';
import {row} from './db.js';

const sha=value=>createHash('sha256').update(value).digest('hex');
export function invitationDigest(code){
  ensure(typeof code==='string' && /^[\w-]{43}$/.test(code),403,'invalid_invitation');
  return sha(code);
}
export async function issueInvitation(admin){
  const code=randomBytes(32).toString('base64url');
  const {id,expires_at:expiresAt}=await row(admin,'INSERT INTO pv.signup_invitations(digest) VALUES($1) RETURNING id,expires_at',[sha(code)]);
  return {id,expiresAt,code};
}
export async function checkInvitation(db,hash){
  ensure(await row(db,`SELECT 1 FROM pv.signup_invitations WHERE digest=$1 AND used_at IS NULL
    AND revoked_at IS NULL AND expires_at>clock_timestamp()`,[hash]),403,'invalid_invitation');
}
// Reserve an invitation for one mailbox on first use. Final redemption runs
// in the owner's creation transaction, including on the Google signup path.
export async function useInvitation(db,hash,email,consume){
  const ok=await row(db,`UPDATE pv.signup_invitations SET email_digest=$2,
    used_at=CASE WHEN $3 THEN clock_timestamp() ELSE NULL END
    WHERE digest=$1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at>clock_timestamp()
      AND (email_digest IS NULL OR email_digest=$2) RETURNING id`,[hash,sha(email),consume]);
  ensure(ok,403,'invalid_invitation');
}
export async function chargeOwner(db,id,operation){
  const usage=await row(db,`INSERT INTO pv.owner_daily_usage(owner_id,operation,day,hits)
    VALUES($1,$2,(clock_timestamp() AT TIME ZONE 'UTC')::date,1)
    ON CONFLICT(owner_id,operation) DO UPDATE SET day=excluded.day,
      hits=CASE WHEN owner_daily_usage.day<>excluded.day THEN 1 ELSE owner_daily_usage.hits+1 END
    WHERE owner_daily_usage.day<>excluded.day OR owner_daily_usage.hits<
      (SELECT ceiling FROM pv.owner_daily_limits WHERE operation=$2) RETURNING hits`,[id,operation]);
  if(!usage){
    const error=new Problem(429,operation+'_daily_limit');
    error.retryAfter=86400-Math.floor(Date.now()/1000)%86400;
    throw error;
  }
}
