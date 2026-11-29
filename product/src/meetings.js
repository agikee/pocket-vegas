// Agent hosts encrypt the one authorized proposal for the selected receiver.
// Private records, proposed times and provider responses stay on the hosts.
import { createHash } from 'node:crypto';
import { notice, scope } from './auth.js';
import { row } from './db.js';
import { bool, ensure, fields, uuid } from './input.js';
import { requests,startRequest } from './requests.js';

function bytes(value, min, max) {
  ensure(typeof value === 'string' && value.length <= 4 * Math.ceil(max / 3));
  const data = Buffer.from(value, 'base64url');
  ensure(data.length >= min && data.length <= max && data.toString('base64url') === value);
  return data;
}

async function registerKey(db, agent, body) {
  fields(body, ['publicKey']);
  const key = bytes(body.publicKey, 32, 32);
  ensure(!key.equals(Buffer.alloc(32)));
  await db.query('INSERT INTO pv.meeting_keys(agent,public_key) VALUES($1,$2) ON CONFLICT DO NOTHING', [agent, key]);
  const stored = await row(db, 'SELECT public_key FROM pv.meeting_keys WHERE agent=$1', [agent]);
  ensure(stored.public_key.equals(key), 409, 'meeting_key_conflict');
  return {registered: true};
}

async function route(db, actor, friend) {
  const target = await row(db, 'SELECT * FROM pv.lock_meeting_route($1,$2,$3)',
    [actor.agent.id, uuid(friend), notice.version]);
  ensure(target, 409, 'meeting_route_unavailable');
  return target;
}

// An optimistic concurrency token, never an authorization credential. Owners
// may revoke and restore consent or routing while an unsent draft is offline.
function routeVersion(v) {
  const revision = [v.friend,v.agent_a,v.agent_b,v.notice,v.consent_a,v.consent_b,
    v.incoming_rev,v.grant_rev,v.sender_rev,v.receiver_rev];
  return createHash('sha256').update(JSON.stringify(revision)).digest('hex');
}

async function submit(db, actor, body, timing, allowNew) {
  fields(body, ['key', 'friend', 'recipientAgent', 'routeVersion', 'envelope'], ['timeOptions','accepted']);
  const findTime = body.timeOptions !== undefined;
  ensure(findTime ? Number.isInteger(body.timeOptions) && body.timeOptions>=1 && body.timeOptions<=6 && Array.isArray(body.accepted) : body.accepted === undefined);
  const key = uuid(body.key), friend = uuid(body.friend), recipient = uuid(body.recipientAgent);
  ensure(typeof body.routeVersion === 'string' && /^[a-f0-9]{64}$/.test(body.routeVersion));
  const envelope = bytes(body.envelope, 61, 512);
  const hash = createHash('sha256').update(envelope).digest();
  // Use the same lock and uniqueness boundary as the existing decision API.
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,3))', [actor.owner + '/' + key]);
  const before = await row(db, `SELECT r.id,r.conversation_scoped,r.agent_a,r.friend,m.recipient_agent AS agent_b,m.envelope_digest,r.option_count,m.find_time,
      r.consent_a,m.consent_b,m.notice,m.incoming_rev,m.grant_rev,m.sender_rev,m.receiver_rev
    FROM pv.requests r LEFT JOIN pv.meeting_routes m ON m.request_id=r.id
    WHERE r.sender=$1 AND r.key=$2`, [actor.owner, key]);
  if (before) {
    ensure(!before.conversation_scoped || actor.room?.id === before.id, 409, 'key_conflict');
    ensure(before.agent_a === actor.agent.id && before.friend === friend && before.agent_b === recipient &&
      before.find_time === findTime && before.option_count === (body.timeOptions ?? 1) && before.envelope_digest?.equals(hash) && routeVersion(before) === body.routeVersion, 409, 'key_conflict');
    if(findTime)await startRequest(db,actor,{key,friend,proposal:key,optionCount:body.timeOptions,accepted:body.accepted},timing);
    return {id: before.id};
  }
  ensure(allowNew, 409, 'connector_update_required');
  // Ordinary admission locks the friendship for update. Take that lock first
  // so simultaneous offers never have to upgrade competing shared route locks.
  const {id} = await startRequest(db, actor, {
    key, friend, proposal: key, optionCount: body.timeOptions ?? 1, accepted: body.accepted ?? [1]
  }, timing);
  const v = await route(db, actor, friend);
  ensure(v.agent_b === recipient && routeVersion(v) === body.routeVersion, 409, 'meeting_route_changed');
  // Pin before the recipient acts so a different connection cannot answer a
  // routed request via either the original decisions API or the meeting tools.
  await db.query('UPDATE pv.requests SET agent_b=$2 WHERE id=$1', [id, recipient]);
  await db.query(`INSERT INTO pv.meeting_routes
    (request_id,recipient_agent,envelope,envelope_digest,consent_b,notice,incoming_rev,grant_rev,sender_rev,receiver_rev,find_time)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [
    id,recipient,envelope,hash,v.consent_b,v.notice,v.incoming_rev,v.grant_rev,v.sender_rev,v.receiver_rev,findTime
  ]);
  return {id};
}

export function startMeeting(db,actor,input,timing){return submit(db,actor,input,timing,true);}

export async function meetingInbox(db, actor, room=null) {
  const {rows} = await db.query(`SELECT r.id,r.proposal,r.friend,m.recipient_agent,m.envelope
    FROM pv.meeting_routes m JOIN pv.requests r ON r.id=m.request_id
    WHERE m.recipient_agent=$1 AND r.recipient=$2 AND r.status='pending' AND m.envelope IS NOT NULL
    AND r.expires_at>statement_timestamp() AND pv.meeting_permitted(r.id,$3)
    AND pv.conversation_visible(r.id,r.conversation_scoped,$1,$4)
    ORDER BY r.created_at,r.id LIMIT 128`, [actor.agent.id, actor.owner, notice.version, room]);
  return rows.map(r => ({
    id: r.id, proposal: r.proposal, friend: r.friend, recipientAgent: r.recipient_agent,
    envelope: r.envelope.toString('base64url')
  }));
}

// A historical confirmation describes an action which already happened. A
// fresh booking always needs current authority, even if agreement was released.
async function projection(db, actor, id) {
  const {rows} = await db.query(`SELECT r.id,r.friend AS "friendId",peer.display_name AS friend,
    CASE WHEN r.sender=$1 THEN 'sent' ELSE 'received' END AS direction,m.find_time AS "findTime",
    CASE WHEN m.booked_at IS NOT NULL THEN 'booked'
         WHEN r.status IN ('withdrawn','declined') THEN r.status
         WHEN r.status='pending' AND r.expires_at<=statement_timestamp() THEN 'expired'
         WHEN t.outcome='unavailable' OR live.request_id IS NULL THEN 'unavailable'
         WHEN t.outcome='agreed' THEN 'agreed'
         WHEN t.outcome='no_agreement' THEN 'declined'
         WHEN r.status='approved' THEN 'deciding'
         ELSE 'pending' END AS status
    FROM pv.requests r JOIN pv.meeting_routes m ON m.request_id=r.id
    JOIN pv.owners peer ON peer.id=CASE WHEN r.sender=$1 THEN r.recipient ELSE r.sender END
    LEFT JOIN pv.authorized_meetings live ON live.request_id=r.id AND live.notice=$4
    LEFT JOIN LATERAL pv.released_receipt($1,$2,r.id,$5) t ON true
    WHERE $1 IN (r.sender,r.recipient)
      AND ($2::uuid IS NULL OR $2=CASE WHEN r.sender=$1 THEN r.agent_a ELSE m.recipient_agent END)
      AND ($3::uuid IS NULL OR r.id=$3)
      AND pv.conversation_visible(r.id,r.conversation_scoped,$2,$5)
    ORDER BY r.created_at DESC,r.id LIMIT 100`, [actor.owner, actor.agent?.id ?? null, id, notice.version, actor.room?.id ?? null]);
  for (const result of rows) if (!result.findTime) delete result.findTime;
  if (id === null) return rows;
  ensure(rows.length, 404, 'not_found');
  return rows[0];
}

async function answer(db, actor, id, body, timing) {
  const found = await row(db, `SELECT m.find_time FROM pv.meeting_routes m JOIN pv.requests r ON r.id=m.request_id
    WHERE r.id=$1 AND m.recipient_agent=$2 AND r.recipient=$3 FOR UPDATE OF r`, [id, actor.agent.id, actor.owner]);
  ensure(found, 404, 'not_found');
  let accepted;
  if (found.find_time) {
    fields(body, ['accepted'], ['opening']);
    if (body.opening !== undefined) bool(body.opening);
    accepted=body.accepted;
  } else {
    fields(body, ['available']);
    accepted=bool(body.available) ? [1] : [];
  }
  const result=await requests(db, actor, 'PUT', '/requests/' + id + '/approval', {
    decision:'approve', revision:1, accepted
  }, timing);
  if (found.find_time && body.opening === true)
    await db.query(`UPDATE pv.room_jobs SET expects_opening=true WHERE request_id=$1 AND EXISTS
      (SELECT FROM pv.delegate_seats d WHERE d.request_id=$1 AND d.side='receiver' AND 'room_opening'=ANY(d.fields))`,[id]);
  return result;
}

async function booking(db, actor, id, method, body) {
  const confirm = method === 'PUT';
  fields(body, confirm ? ['confirmed'] : []);
  if (confirm) ensure(body.confirmed === true);
  const m = await row(db, `SELECT m.find_time,m.booked_at,m.booking_authorized_at FROM pv.meeting_routes m
    JOIN pv.requests r ON r.id=m.request_id WHERE r.id=$1 AND r.agent_a=$2 AND r.sender=$3
    AND pv.conversation_visible(r.id,r.conversation_scoped,$2,$4) FOR UPDATE OF r,m`, [id, actor.agent.id, actor.owner, actor.room?.id ?? null]);
  ensure(m, 404, 'not_found');
  ensure(!m.find_time,409,'time_search_only');
  if (m.booked_at) return {booked: true};
  const receipt = await row(db, 'SELECT outcome FROM pv.released_receipt($1,$2,$3,$4)', [actor.owner, actor.agent.id, id, actor.room?.id ?? null]);
  ensure(receipt?.outcome === 'agreed', 409, 'agreement_required');
  const {allowed} = await row(db, 'SELECT pv.meeting_permitted($1,$2) AS allowed', [id, notice.version]);
  ensure(allowed, 403, 'meeting_authority_revoked');
  if (confirm) {
    ensure(m.booking_authorized_at, 409, 'booking_authorization_required');
    await db.query('UPDATE pv.meeting_routes SET booked_at=statement_timestamp() WHERE request_id=$1', [id]);
    return {booked: true};
  }
  if (!m.booking_authorized_at)
    await db.query('UPDATE pv.meeting_routes SET booking_authorized_at=statement_timestamp() WHERE request_id=$1', [id]);
  return {authorized: true, key: id};
}

export async function meetings(db, actor, method, path, body, timing) {
  scope(actor, 'requests');
  scope(actor, 'receipts');
  const opening = /^\/meetings\/([^/]+)\/opening$/.exec(path);
  if (opening) {
    const id=uuid(opening[1]);
    ensure(actor.room?.id===id && actor.room.side==='receiver',404,'not_found');
    ensure(await row(db,"SELECT 1 FROM pv.delegate_seats WHERE request_id=$1 AND side='receiver' AND 'room_opening'=ANY(fields) AND pv.profile_current($1)",[id]),403,'profile_field_disabled');
    if (method==='GET') {
      const job=await row(db,'SELECT opening_key FROM pv.room_jobs WHERE request_id=$1 AND NOT opening_sent',[id]);
      return {publicKey:job?.opening_key ?? null};
    }
    ensure(method==='POST',404,'not_found');
    fields(body,['envelope']);
    bytes(body.envelope,61,3200);
    const job=await row(db,'UPDATE pv.room_jobs SET opening_sent=true WHERE request_id=$1 AND opening_key IS NOT NULL AND NOT opening_sent RETURNING opening_key',[id]);
    ensure(job,409,'room_closed');
    await db.query('SELECT pg_notify($1,$2)',['pv_dinner_'+id.replaceAll('-',''),body.envelope]);
    return {forwarded:true};
  }
  const target = /^\/meetings\/([^/]+)(?:\/(answer|book))?$/.exec(path);
  if (path === '/meetings' && method === 'GET') return projection(db, actor, null);
  if (target && !target[2] && method === 'GET' && target[1] !== 'inbox') return projection(db, actor, uuid(target[1]));
  ensure(actor.agent, 403, 'agent_required');
  if (path === '/meetings/key' && method === 'PUT') return registerKey(db, actor.agent.id, body);
  const address = /^\/meetings\/route\/([^/]+)$/.exec(path);
  if (address && method === 'GET') {
    const v = await route(db, actor, address[1]);
    return {friend: v.friend, recipientAgent: v.agent_b, publicKey: v.public_key.toString('base64url'), routeVersion: routeVersion(v)};
  }
  if (path === '/meetings' && method === 'POST') return submit(db, actor, body, timing, false);
  if (path === '/meetings/inbox' && method === 'GET') return meetingInbox(db, actor);
  if (target?.[2] === 'answer' && method === 'PUT') return answer(db, actor, uuid(target[1]), body, timing);
  if (target?.[2] === 'book' && ['PUT','POST'].includes(method)) return booking(db, actor, uuid(target[1]), method, body);
  ensure(false, 404, 'not_found');
}
