import {ownerOnly,scope,notice} from './auth.js';
import {current,ensure,fields,Problem,uuid} from './input.js';
import {row} from './db.js';
import {agentHostCapabilities} from '../public/assets/readiness.js';

const name=/^[a-z][a-z0-9_]{0,31}$/;
export async function friendProfile(db,actor,method,friendId,body,{fieldsOnly=false}={}){
  const id=uuid(friendId);
  if(fieldsOnly){
    const agent=actor.agent;
    ensure(agent?.token_hash&&!actor.room&&agentHostCapabilities(agent.host).nativeChat,403,'paired_connection_required');
    scope(actor,'access');
    ensure(agent.access_friend===id&&agent.access_fields.includes('profile'),403,'delegation_limit');
  }else ownerOnly(actor);
  const projection='profile_fields AS fields,profile_revision AS revision'+(fieldsOnly?'':',daily_limit AS "dailyLimit"');
  const before=await row(db,`SELECT ${projection} FROM pv.grants g WHERE friendship=$1 AND owner_id=$2
    AND EXISTS(SELECT FROM pv.friendships f JOIN pv.owners peer
      ON peer.id=CASE WHEN f.sender=$2 THEN f.recipient ELSE f.sender END
      WHERE f.id=g.friendship AND f.state='accepted' AND peer.practice_for IS NULL)`+
    (method==='PUT'?' FOR UPDATE':''),[id,actor.owner]);
  ensure(before,404,'not_found');
  if(method==='GET')return before;
  ensure(method==='PUT',405,'method');
  fields(body,fieldsOnly?['revision','fields']:['revision','fields','dailyLimit']);
  current(before.revision,body.revision);
  ensure(Array.isArray(body.fields)&&body.fields.length<=12&&body.fields.every(k=>typeof k==='string'&&name.test(k)&&k!=='constructor'&&k!=='prototype')
    &&new Set(body.fields).size===body.fields.length);
  if(!fieldsOnly)ensure(Number.isInteger(body.dailyLimit)&&body.dailyLimit>=1&&body.dailyLimit<=256);
  const allowed=body.fields.toSorted();
  if(allowed.join()===before.fields.join()&&(fieldsOnly||body.dailyLimit===before.dailyLimit))return before;
  return row(db,`UPDATE pv.grants SET profile_fields=$3,daily_limit=coalesce($4,daily_limit),profile_revision=profile_revision+1
    WHERE friendship=$1 AND owner_id=$2 RETURNING ${projection}`,[id,actor.owner,allowed,fieldsOnly?null:body.dailyLimit]);
}

export async function chargeFriend(db,friend,recipient,limit){
  const admitted=await row(db,`INSERT INTO pv.friend_request_usage AS u (friendship,owner_id,usage_day,daily_requests)
    VALUES ($1,$2,(clock_timestamp() AT TIME ZONE 'UTC')::date,1)
    ON CONFLICT (friendship,owner_id) DO UPDATE SET usage_day=excluded.usage_day,
      daily_requests=CASE WHEN u.usage_day=excluded.usage_day THEN u.daily_requests+1 ELSE 1 END
    WHERE u.usage_day<excluded.usage_day OR (u.usage_day=excluded.usage_day AND u.daily_requests<$3)
    RETURNING true`,[friend,recipient,limit]);
  if(!admitted){
    const error=new Problem(429,'friend_request_limit');
    error.retryAfter=86400-Math.floor(Date.now()/1000)%86400;
    throw error;
  }
}

export async function profileHandoff(db,actor,method,body){
  ensure(actor.agent?.token_hash&&!actor.room,403,'paired_connection_required');
  scope(actor,'requests');scope(actor,'receipts');
  if(method==='GET'){
    return (await db.query(`SELECT d.request_id AS id,d.friendship AS friend,d.side,d.fields,d.public_key AS "publicKey"
      FROM pv.delegate_seats d JOIN pv.room_jobs j USING(request_id)
      JOIN pv.grants g ON (g.friendship,g.owner_id)=(d.friendship,d.owner_id)
      WHERE d.agent=$1 AND d.owner_id=$2 AND d.public_key IS NOT NULL AND NOT d.sent
        AND g.profile_revision=d.revision AND EXISTS(SELECT FROM pv.conversation_authority(d.request_id,$3)) ORDER BY d.request_id LIMIT 16`,[actor.agent.id,actor.owner,notice.version])).rows;
  }
  ensure(method==='POST',405,'method');
  fields(body,['id','side','publicKey','envelope']);
  ensure(['sender','receiver'].includes(body.side)&&/^[A-Za-z0-9_-]{43}$/.test(body.publicKey));
  ensure(typeof body.envelope==='string'&&body.envelope.length<=7000&&/^[A-Za-z0-9_-]+$/.test(body.envelope));
  const id=uuid(body.id);
  const claimed=await row(db,`UPDATE pv.delegate_seats SET sent=true WHERE request_id=$1 AND side=$2
    AND agent=$3 AND owner_id=$4 AND public_key=$5 AND NOT sent AND pv.profile_current($1) AND EXISTS(SELECT FROM pv.conversation_authority($1,$6))
    RETURNING side`,[id,body.side,actor.agent.id,actor.owner,body.publicKey,notice.version]);
  ensure(claimed,409,'room_closed');
  await db.query('SELECT pg_notify($1,$2)',['pv_profile_'+id.replaceAll('-',''),JSON.stringify([body.side,body.envelope])]);
  return {forwarded:true};
}
