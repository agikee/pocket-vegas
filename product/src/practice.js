import {randomUUID} from 'node:crypto';
import {digest,notice,scope,token} from './auth.js';
import {row} from './db.js';
import {ensure,fields,uuid} from './input.js';
import {conversationControl,roomActor} from './conversations.js';
import {releaseTiming,requests} from './requests.js';

async function partner(db,owner) {
  // One durable synthetic identity per owner, even if two chats start together.
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,31))',[owner]);
  let person=await row(db,'SELECT * FROM pv.owners WHERE practice_for=$1 FOR UPDATE',[owner]);
  ensure(!person?.suspended_at,403,'practice_unavailable');
  if(!person){
    const id=randomUUID();
    person=await row(db,`INSERT INTO pv.owners(id,practice_for,handle,email,display_name,consent_allowed,consent_version)
      VALUES($1,$2,$3,$4,'Practice agent',true,$5) RETURNING *`,
      [id,owner,'pv_p_'+id.replaceAll('-',''),id+'@practice.invalid',notice.version]);
    await db.query('INSERT INTO pv.consent_events(owner_id,revision,version,allowed) VALUES($1,1,$2,true)',[id,notice.version]);
  }else if(!person.consent_allowed || person.consent_version!==notice.version){
    const updated=await row(db,`UPDATE pv.owners SET consent_allowed=true,consent_version=$2,consent_rev=consent_rev+1
      WHERE id=$1 RETURNING consent_rev`,[person.id,notice.version]);
    await db.query('INSERT INTO pv.consent_events(owner_id,revision,version,allowed) VALUES($1,$2,$3,true)',
      [person.id,updated.consent_rev,notice.version]);
  }
  let agent=await row(db,'SELECT * FROM pv.agents WHERE id=$1 AND revoked_at IS NULL',[person.incoming_agent]);
  if(!agent){
    // No bearer is handed out or stored for the synthetic receiver.
    agent=await row(db,`INSERT INTO pv.agents(owner_id,name,scopes,linked_at,token_hash)
      VALUES($1,'Practice agent',ARRAY['requests','receipts'],now(),$2) RETURNING *`,[person.id,digest(token())]);
    await db.query('UPDATE pv.owners SET incoming_agent=$2,incoming_rev=incoming_rev+1 WHERE id=$1',[person.id,agent.id]);
  }
  let friendship=await row(db,'SELECT id FROM pv.friendships WHERE sender=$1 AND recipient=$2',[owner,person.id]);
  if(!friendship){
    friendship=await row(db,"INSERT INTO pv.friendships(sender,recipient,state) VALUES($1,$2,'accepted') RETURNING id",[owner,person.id]);
    await db.query('INSERT INTO pv.grants(friendship,owner_id,invite,daily_limit) VALUES($1,$2,false,5),($1,$3,true,5)',
      [friendship.id,owner,person.id]);
  }else{
    // After recovery all grants were withdrawn. Only the built-in peer's
    // incoming permission can be re-enabled by the owner's next explicit run.
    await db.query('UPDATE pv.grants SET invite=true,revision=revision+1 WHERE friendship=$1 AND owner_id=$2 AND NOT invite',
      [friendship.id,person.id]);
  }
  return {actor:{owner:person.id,agent},friend:friendship.id};
}

export async function startPractice(db,actor,body,timing=releaseTiming) {
  fields(body,['binding','key']);
  ensure(actor.agent?.token_hash && !actor.room && ['codex','claude-code'].includes(actor.agent.host),403,'practice_host_required');
  scope(actor,'requests');scope(actor,'receipts');
  const key=uuid(body.key);
  const practiceTiming={...timing,decisionSeconds:Math.min(timing.decisionSeconds,8),releaseSeconds:Math.min(timing.releaseSeconds,10)};
  const peer=await partner(db,actor.owner);
  const sender=await conversationControl(db,actor,'POST','/connector/conversations/start',{
    kind:'request',binding:body.binding,input:{key,proposal:key,friend:peer.friend,optionCount:3,accepted:[1,2]}
  },practiceTiming,{practice:true});
  const state=await row(db,'SELECT status,revision FROM pv.requests WHERE id=$1',[sender.id]);
  if(state.status==='pending'){
    await db.query('INSERT INTO pv.practice_runs(request_id) VALUES($1)',[sender.id]);
    const receiver=await conversationControl(db,peer.actor,'POST','/connector/conversations/receive',
      {kind:'request',id:sender.id,binding:token()},practiceTiming);
    const scoped=await roomActor(db,{headers:{authorization:'Bearer '+receiver.token}},true);
    await requests(db,scoped,'PUT','/requests/'+sender.id+'/approval',{decision:'approve',revision:state.revision,accepted:[2,3]},practiceTiming);
  }
  return sender;
}
