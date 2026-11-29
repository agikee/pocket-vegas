import {chargeFriend} from './delegate-profiles.js';
import { chargeOwner } from './admission.js';
import { scope,notice,ownerOnly } from './auth.js';
import { ensure,uuid,fields,choice,current } from './input.js';
import { row } from './db.js';
import { relationship } from './directory.js';

export const releaseTiming={intakeSeconds:3600,decisionSeconds:60,releaseSeconds:65};

function answers(value,count){
  ensure(Array.isArray(value)&&value.length<=count&&new Set(value).size===value.length);
  ensure(value.every(n=>Number.isInteger(n)&&n>=1&&n<=count));
  return [...value].sort((a,b)=>a-b);
}
async function seat(db,owner,id){
  const agent=await row(db,`SELECT o.consent_rev,o.consent_allowed,o.consent_version FROM pv.agents a
    JOIN pv.owners o ON o.id=a.owner_id WHERE a.owner_id=$1 AND a.id=$2 AND a.linked_at IS NOT NULL
    AND a.revoked_at IS NULL AND 'requests'=ANY(a.scopes) FOR SHARE OF a,o`,[owner,id]);
  ensure(agent,403,'scope_required');
  ensure(agent.consent_allowed&&agent.consent_version===notice.version,409,'consent_required');
  return agent;
}
async function invitation(db,friend,recipient){
  const grant=await row(db,'SELECT invite,daily_limit FROM pv.grants WHERE friendship=$1 AND owner_id=$2 FOR SHARE',[friend,recipient]);
  ensure(grant?.invite,403,'invitation_disabled');
  return grant.daily_limit;
}
async function checkReplay(db,id,agent,accepted){
  const before=await row(db,'SELECT options FROM pv.answers WHERE request_id=$1 AND agent_id=$2',[id,agent]);
  // After release the inputs have been erased. A replay can only retrieve the original ID.
  if(before)ensure(JSON.stringify(before.options)===JSON.stringify(accepted),409,'key_conflict');
}
// Serialize admissions for one connection across API replicas. Released and
// cancelled work has no answers. Expired pending work stops counting immediately.
async function admit(db, agent) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4))',[agent]);
  const {rows}=await db.query(`SELECT 1 FROM pv.answers a JOIN pv.requests r ON r.id=a.request_id
    WHERE a.agent_id=$1 AND (r.status='approved' OR r.status='pending' AND r.expires_at>now())
    LIMIT 1 OFFSET 127`,[agent]);
  ensure(!rows.length,429,'outstanding_request_limit');
}
async function create(db,actor,b,timing,allowNew,{practice=false}={}){
  ensure(actor.agent,403,'agent_required');
  fields(b,['key','friend','proposal','optionCount','accepted']);
  const key=uuid(b.key),friend=uuid(b.friend),proposal=uuid(b.proposal),count=b.optionCount;
  ensure(Number.isInteger(count)&&count>=1&&count<=8);
  const accepted=answers(b.accepted,count);
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,3))',[actor.owner+'/'+key]);
  const existing=await row(db,'SELECT * FROM pv.requests WHERE sender=$1 AND key=$2 FOR SHARE',[actor.owner,key]);
  if(existing){
    ensure(!existing.conversation_scoped || actor.room?.id===existing.id,409,'key_conflict');
    ensure(existing.agent_a===actor.agent.id&&existing.friend===friend&&existing.proposal===proposal&&existing.option_count===count,409,'key_conflict');
    await checkReplay(db,existing.id,actor.agent.id,accepted);return {id:existing.id};
  }
  ensure(allowNew,409,'connector_update_required');
  const f=await relationship(db,actor.owner,friend,true);ensure(f.state==='accepted',403,'invitation_disabled');
  ensure(practice ? f.practice_for===actor.owner : !f.practice_for,404,'not_found');
  const friendLimit=await invitation(db,f.id,f.peer_id);
  const sender=await seat(db,actor.owner,actor.agent.id);
  await admit(db,actor.agent.id);
  await chargeFriend(db,f.id,f.peer_id,friendLimit);
  await chargeOwner(db,actor.owner,'conversation');
  const request=await row(db,`INSERT INTO pv.requests(key,friend,proposal,option_count,sender,recipient,agent_a,consent_a,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+$9*interval '1 second') RETURNING id`,
    [key,friend,proposal,count,actor.owner,f.peer_id,actor.agent.id,sender.consent_rev,timing.intakeSeconds]);
  await db.query('INSERT INTO pv.answers(request_id,agent_id,options) VALUES($1,$2,$3)',[request.id,actor.agent.id,accepted]);
  return request;
}
// New requests are provisional until the scoped dispatcher stores the sender
// seat in this transaction. Public POST /requests only recovers an existing ID.
export function startRequest(db,actor,b,timing=releaseTiming,options){return create(db,actor,b,timing,true,options);}
async function approve(db,actor,id,b,timing){
  const decision=choice(b?.decision,['approve','decline','withdraw']);
  fields(b,decision==='approve'?['decision','revision','accepted']:['decision','revision']);
  if(decision==='approve')ensure(actor.agent,403,'agent_required');
  const r=await row(db,`SELECT *,expires_at>clock_timestamp() AS open,coalesce(cutoff>clock_timestamp(),true) AS reversible
    FROM pv.requests WHERE id=$1 AND $2 IN(sender,recipient) FOR UPDATE`,[uuid(id),actor.owner]);
  ensure(r,404,'not_found');
  if(actor.agent)ensure(!r.conversation_scoped || actor.room?.id===r.id,404,'not_found');
  if(r.agent_b && actor.agent && actor.owner===r.recipient){
    const guard=await row(db,`SELECT recipient_agent,CASE WHEN $3 THEN pv.meeting_permitted(request_id,$2) END AS allowed
      FROM pv.meeting_routes WHERE request_id=$1`,[r.id,notice.version,decision==='approve']);
    if(guard){
      ensure(guard.recipient_agent===actor.agent.id,404,'not_found');
      if(decision==='approve')ensure(guard.allowed,403,'meeting_authority_revoked');
    }
  }
  const accepted=decision==='approve'?answers(b.accepted,r.option_count):null;
  if(r.revision===b.revision+1){
    if(decision==='approve'&&r.status==='approved'&&actor.owner===r.recipient&&r.agent_b===actor.agent.id){
      await checkReplay(db,id,actor.agent.id,accepted);return {approved:true};
    }
    if(decision==='withdraw'&&r.status==='withdrawn'&&r.withdrawn_by===actor.owner&&
       r.withdrawing_agent===(actor.agent?.id??null))return {withdrawn:true};
    if(decision==='decline'&&r.status==='declined'&&actor.owner===r.recipient)return {declined:true};
  }
  current(r.revision,b.revision);
  if(decision==='withdraw'){
    ensure(r.status==='approved'&&r.reversible||r.status==='pending'&&r.sender===actor.owner,409,'request_closed');
    if(actor.agent)ensure(actor.agent.id===(r.sender===actor.owner?r.agent_a:r.agent_b),403,'scope_required');
  }else{
    ensure(r.recipient===actor.owner,403,'recipient_required');ensure(r.status==='pending'&&r.open,409,'intake_closed');
  }
  if(decision!=='approve'){
    const status=decision==='withdraw'?'withdrawn':'declined';
    const withdrawing=decision==='withdraw';
    await db.query(`UPDATE pv.requests SET status=$2,revision=revision+1,
      withdrawn_by=$3,withdrawing_agent=$4 WHERE id=$1`,
      [id,status,withdrawing?actor.owner:null,withdrawing?(actor.agent?.id??null):null]);
    await db.query('DELETE FROM pv.answers WHERE request_id=$1',[id]);return {[status]:true};
  }
  await invitation(db,r.friend,r.recipient);
  const sender=await seat(db,r.sender,r.agent_a),recipient=await seat(db,r.recipient,actor.agent.id);
  ensure(sender.consent_rev===r.consent_a,409,'consent_required');
  await admit(db,actor.agent.id);
  await db.query(`UPDATE pv.requests SET status='approved',revision=revision+1,agent_b=$2,consent_b=$3,
    cutoff=statement_timestamp()+$4*interval '1 second',release_at=statement_timestamp()+$5*interval '1 second' WHERE id=$1`,
    [id,actor.agent.id,recipient.consent_rev,timing.decisionSeconds,timing.releaseSeconds]);
  await db.query('INSERT INTO pv.answers(request_id,agent_id,options) VALUES($1,$2,$3)',[id,actor.agent.id,accepted]);
  await db.query('INSERT INTO pv.room_jobs(request_id) VALUES($1)',[id]);return {approved:true};
}
export async function requests(db,actor,method,path,b,timing=releaseTiming){
  if(path==='/receipts'&&method==='GET'){
    scope(actor,'receipts');
    if(actor.room)return (await db.query('SELECT * FROM pv.released_receipt($1,$2,$3,$3)',[actor.owner,actor.agent.id,actor.room.id])).rows;
    return (await db.query('SELECT * FROM pv.released_receipts($1,$2)',[actor.owner,actor.agent?.id??null])).rows;
  }
  const receipt=/^\/receipts\/([^/]+)$/.exec(path);
  if(receipt&&method==='GET'){
    scope(actor,'receipts');
    const value=await row(db,'SELECT * FROM pv.released_receipt($1,$2,$3,$4)',[actor.owner,actor.agent?.id??null,uuid(receipt[1]),actor.room?.id??null]);
    ensure(value,404,'not_found');return value;
  }
  scope(actor,'requests');
  if(path==='/requests'&&method==='POST')return create(db,actor,b,timing,false);
  const action=/^\/requests\/([^/]+)\/approval$/.exec(path);
  if(action&&method==='PUT')return approve(db,actor,action[1],b,timing);
  if(path==='/requests'&&method==='GET'){
    return (await db.query(`SELECT r.id,o.display_name AS friend,r.proposal,r.option_count AS "optionCount",r.revision,
      CASE WHEN r.sender=$1 THEN 'sent' ELSE 'received' END AS direction,
      CASE WHEN status='pending' AND expires_at<=clock_timestamp() THEN 'expired' ELSE status END AS status
      FROM pv.requests r JOIN pv.owners o ON o.id=CASE WHEN r.sender=$1 THEN r.recipient ELSE r.sender END
      WHERE $1 IN (r.sender,r.recipient) AND ($2::uuid IS NULL OR $2 IN(agent_a,agent_b) OR (status='pending' AND r.agent_b IS NULL AND r.recipient=$1))
      AND pv.conversation_visible(r.id,r.conversation_scoped,$2,$3)
      ORDER BY r.created_at DESC,r.id LIMIT 100`,[actor.owner,actor.agent?.id??null,actor.room?.id??null])).rows;
  }
  ensure(false,404,'not_found');
}

export async function agentDelivery(db,actor,method,path,b){
  const latest=/^\/agents\/([^/]+)\/last-delivery$/.exec(path);
  if(latest&&method==='GET'){
    ownerOnly(actor);
    return (await row(db,'SELECT * FROM pv.agent_deliveries($1,$2,true) LIMIT 1',[actor.owner,uuid(latest[1])]))??null;
  }
  ensure(actor.agent,403,'agent_required');
  if(path==='/connector/deliveries'&&method==='GET')return (await db.query('SELECT * FROM pv.agent_deliveries($1,$2,false)',[actor.owner,actor.agent.id])).rows;
  const ack=/^\/connector\/deliveries\/([^/]+)$/.exec(path);
  ensure(ack&&method==='PUT',404,'not_found');fields(b,[]);scope(actor,'receipts');
  const saved=await row(db,'SELECT pv.ack_delivery($1,$2,$3) AS accepted',[actor.owner,actor.agent.id,uuid(ack[1])]);
  ensure(saved.accepted,404,'not_found');return saved;
}
