// Connection credentials belong to the host dispatcher. A chat gets a bearer
// for one participant and one request; the independent renewal proof stays local.
import {createHmac} from 'node:crypto';
import {digest,notice,scope,token} from './auth.js';
import {row} from './db.js';
import {choice,ensure,fields,uuid} from './input.js';
import {meetingInbox,startMeeting} from './meetings.js';
import {startRequest} from './requests.js';

const prefix='pvr_';
// A 43-character legacy bearer may coincidentally start with "pvr_".
const roomAuthorization=/^Bearer (pvr_[A-Za-z0-9_-]{43})$/;
export const hasRoomBearer=req=>roomAuthorization.test(req.headers.authorization??'');
function binding(value){
  ensure(typeof value==='string' && /^[A-Za-z0-9_-]{43}$/.test(value)
    && Buffer.from(value,'base64url').toString('base64url')===value);
  return value;
}
function derive(proof,nonce,id,agent,side){
  return prefix+createHmac('sha256',Buffer.from(proof,'base64url'))
    .update(JSON.stringify(['pocketvegas.room.1',nonce,id,agent,side])).digest('base64url');
}
async function requestLock(db,id,agent,write){
  const request=await row(db,`SELECT id,agent_a,agent_b,status,expires_at>clock_timestamp() AS accepting
    FROM pv.requests WHERE id=$1 AND conversation_scoped AND $2 IN(agent_a,agent_b)`+
    (write?' FOR UPDATE':' FOR SHARE'),[id,agent]);
  ensure(request,404,'not_found');
  return request;
}
async function authority(db,id){
  const room=await row(db,'SELECT * FROM pv.conversation_authority($1,$2)',[id,notice.version]);
  ensure(room,403,'conversation_unavailable');
  return room;
}
// Serialize issuance with the request lock. Replaying a lost response recovers
// the active token with the original proof, without storing any bearer in clear.
async function credential(db,id,agent,side,proof,{create=false}={}){
  const before=await row(db,`SELECT *,expires_at>clock_timestamp() AS live FROM pv.conversation_seats
    WHERE request_id=$1 AND side=$2 FOR UPDATE`,[id,side]);
  const bindingHash=digest('binding/'+proof);
  if(before){
    ensure(before.agent===agent && before.binding_hash===bindingHash,404,'not_found');
    ensure(!before.revoked_at,403,'conversation_revoked');
    if(before.live)return {id,token:derive(proof,before.nonce,id,agent,side),expiresAt:before.expires_at};
  }else ensure(create,404,'not_found');
  const nonce=token(),bearer=derive(proof,nonce,id,agent,side);
  const seat=await row(db,`INSERT INTO pv.conversation_seats(request_id,agent,side,binding_hash,nonce,token_hash,expires_at)
    SELECT c.request_id,$2,$3,$4,$5,$6,least(c.expires_at,clock_timestamp()+interval '15 minutes')
    FROM pv.conversation_rooms c WHERE c.request_id=$1 AND c.expires_at>clock_timestamp()
    ON CONFLICT(request_id,side) DO UPDATE SET nonce=excluded.nonce,token_hash=excluded.token_hash,expires_at=excluded.expires_at
    RETURNING expires_at`,[id,agent,side,bindingHash,nonce,digest(bearer)]).catch(error=>{
      if(error.constraint==='conversation_binding_unique')ensure(false,409,'binding_conflict');
      throw error;
    });
  ensure(seat,403,'conversation_unavailable');
  return {id,token:bearer,expiresAt:seat.expires_at};
}
async function start(db,actor,body,timing,options){
  fields(body,['kind','binding','input']);
  const kind=choice(body.kind,['meeting','request']),proof=binding(body.binding),key=uuid(body.input?.key);
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,3))',[actor.owner+'/'+key]);
  const existing=await row(db,`SELECT r.id,r.conversation_scoped,c.kind,s.binding_hash
    FROM pv.requests r LEFT JOIN pv.conversation_rooms c ON c.request_id=r.id
    LEFT JOIN pv.conversation_seats s ON s.request_id=r.id AND s.side='sender' AND s.agent=$3
    WHERE r.sender=$1 AND r.key=$2 FOR UPDATE OF r`,[actor.owner,key,actor.agent.id]);
  if(existing)ensure(existing.conversation_scoped && existing.kind===kind && existing.binding_hash===digest('binding/'+proof),409,'key_conflict');
  const admit=kind==='meeting'?startMeeting:startRequest;
  const creator=existing?{...actor,room:{id:existing.id}}:actor;
  const {id}=await admit(db,creator,body.input,timing,options);
  if(!existing){
    const dest=await row(db,'SELECT * FROM pv.conversation_destination($1,$2,$3)',
      [actor.agent.id,uuid(body.input.friend),notice.version]);
    ensure(dest,409,'conversation_route_unavailable');
    if(kind==='meeting')ensure(dest.agent_b===body.input.recipientAgent.toLowerCase(),409,'meeting_route_changed');
    await db.query('UPDATE pv.requests SET conversation_scoped=true,agent_b=$2 WHERE id=$1',[id,dest.agent_b]);
    await db.query(`INSERT INTO pv.conversation_rooms(request_id,kind,notice,consent_b,incoming_rev,grant_rev,sender_rev,receiver_rev)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[id,kind,dest.notice,dest.consent_b,dest.incoming_rev,dest.grant_rev,dest.sender_rev,dest.receiver_rev]);
  }
  await authority(db,id);
  return credential(db,id,actor.agent.id,'sender',proof,{create:!existing});
}
async function inbox(db,actor){
  const {rows}=await db.query(`SELECT r.id,v.kind FROM pv.authorized_conversations v
    JOIN pv.requests r ON r.id=v.request_id
    WHERE v.agent_b=$1 AND v.recipient=$2 AND v.notice=$3 AND v.expires_at>statement_timestamp()
    AND r.status='pending' AND r.expires_at>statement_timestamp()
    AND NOT EXISTS(SELECT 1 FROM pv.conversation_seats s WHERE s.request_id=r.id AND s.side='receiver' AND s.revoked_at IS NOT NULL)
    ORDER BY r.created_at,r.id LIMIT 128`,[actor.agent.id,actor.owner,notice.version]);
  return rows;
}
export async function conversationControl(db,actor,method,path,body,timing,options){
  ensure(actor.agent?.token_hash && !actor.room,403,'paired_connection_required');
  scope(actor,'requests'); scope(actor,'receipts');
  const root='/connector/conversations/';
  if(path===root+'start' && method==='POST')return start(db,actor,body,timing,options);
  if(path===root+'inbox' && method==='GET')return inbox(db,actor);
  const receive=path===root+'receive' && method==='POST';
  const remove=method==='DELETE' && /^\/connector\/conversations\/[^/]+$/.test(path);
  ensure(receive || remove || path===root+'renew' && method==='POST',404,'not_found');
  fields(body,remove?['binding']:['id','binding'],receive?['kind']:[]);
  const expectedKind=receive && body.kind!==undefined ? choice(body.kind,['request','meeting']) : null;
  const proof=binding(body.binding),id=uuid(remove?path.slice(root.length):body.id);
  const r=await requestLock(db,id,actor.agent.id,true);
  const side=r.agent_a===actor.agent.id?'sender':'receiver';
  if(remove){
    const result=await db.query(`UPDATE pv.conversation_seats SET revoked_at=coalesce(revoked_at,clock_timestamp())
      WHERE request_id=$1 AND side=$2 AND agent=$3 AND binding_hash=$4`,[id,side,actor.agent.id,digest('binding/'+proof)]);
    ensure(result.rowCount===1,404,'not_found');return {revoked:true};
  }
  if(receive)ensure(side==='receiver',404,'not_found');
  const room=await authority(db,id);
  if(expectedKind)ensure(expectedKind===room.kind,404,'not_found');
  const result=await credential(db,id,actor.agent.id,side,proof,{create:receive&&r.status==='pending'&&r.accepting});
  if(receive && room.kind==='meeting'){
    const [offer]=await meetingInbox(db,actor,id);
    if(offer){
      const seat=await row(db,"SELECT 'room_opening'=ANY(fields) AS permitted FROM pv.delegate_seats WHERE request_id=$1 AND side='receiver' AND pv.profile_current($1)",[id]);
      result.offer={...offer,allowOpening:seat?.permitted===true};
    }
  }
  return result;
}
export async function roomActor(db,req,write){
  const auth=roomAuthorization.exec(req.headers.authorization);
  ensure(auth,401,'unauthenticated');
  const hash=digest(auth[1]);
  const seat=await row(db,`SELECT request_id,agent,side FROM pv.conversation_seats
    WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()`,[hash]);
  ensure(seat,401,'unauthenticated');
  await requestLock(db,seat.request_id,seat.agent,write);
  const agent=await row(db,`SELECT a.* FROM pv.conversation_seats s JOIN pv.agents a ON a.id=s.agent
    WHERE s.token_hash=$1 AND s.expires_at>clock_timestamp() AND s.revoked_at IS NULL
    AND a.revoked_at IS NULL AND a.token_hash IS NOT NULL FOR SHARE OF s,a`,[hash]);
  ensure(agent,401,'unauthenticated');
  const room=await authority(db,seat.request_id);
  return {agent,owner:agent.owner_id,room:{id:seat.request_id,kind:room.kind,side:seat.side}};
}
export function checkRoomRoute(actor,method,path,body){
  const room=actor.room;
  if(method==='GET' && ['/requests','/meetings','/receipts'].includes(path))return;
  const item=/^\/(requests|meetings|receipts)\/([a-fA-F0-9-]+)(?:\/(approval|answer|book|opening))?$/.exec(path);
  ensure(item && item[2].toLowerCase()===room.id,404,'not_found');
  const [,type,,action]=item;
  if(type==='meetings')ensure(room.kind==='meeting',404,'not_found');
  if(method==='GET' && !action && ['meetings','receipts'].includes(type))return;
  if(type==='requests' && action==='approval' && method==='PUT'){
    if(room.side==='sender')ensure(body?.decision==='withdraw',403,'receiver_required');
    return;
  }
  if(type==='meetings' && action==='opening' && ['GET','POST'].includes(method)){
    ensure(room.side==='receiver',403,'receiver_required');return;
  }
  if(type==='meetings' && action==='answer' && method==='PUT'){
    ensure(room.side==='receiver',403,'receiver_required');return;
  }
  if(type==='meetings' && action==='book' && ['POST','PUT'].includes(method)){
    ensure(room.side==='sender',403,'sender_required');return;
  }
  ensure(false,404,'not_found');
}
