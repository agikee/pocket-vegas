import { fields,uuid,ensure,choice,bool,version } from './input.js';
import { digest,ownerOnly } from './auth.js';
import { row } from './db.js';
export async function commands(db,who,method,path,b) {
  if(path==='/connector/inbox'&&method==='GET'){
    ensure(who.agent,403,'agent_required');
    return (await db.query(`SELECT id,intent FROM pv.commands WHERE agent_id=$1 AND finished_at IS NULL
      AND expires_at>clock_timestamp() ORDER BY created_at,id LIMIT 8`,[who.agent.id])).rows;
  }
  const finish=/^\/connector\/inbox\/([^/]+)$/.exec(path);
  if(finish&&method==='PUT'){
    ensure(who.agent,403,'agent_required');fields(b,['outcome'],['reference']);
    const outcome=choice(b.outcome,['done','denied','conflict','unavailable']), ref=b.reference==null?null:uuid(b.reference);
    const cmd=await row(db,'SELECT * FROM pv.commands WHERE id=$1 AND agent_id=$2 AND expires_at>now() FOR UPDATE',[uuid(finish[1]),who.agent.id]);
    ensure(cmd,404,'not_found');
    if(!cmd.finished_at) await db.query('UPDATE pv.commands SET outcome=$2,reference=$3,finished_at=now() WHERE id=$1',[cmd.id,outcome,ref]);
    return {acknowledged:true};
  }
  ownerOnly(who);
  if(path==='/commands'&&method==='POST'){
    fields(b,['key','agentId','intent']);
    const id=uuid(b.key),agent=uuid(b.agentId);
    const op=choice(b.intent?.op,['grant','inspect','friends','receipt']);
    const intent={op};
    fields(b.intent,op==='grant'?['op','friend','enabled','revision']:op==='inspect'?['op','friend']:['op']);
    if(op==='grant'||op==='inspect')intent.friend=uuid(b.intent.friend);
    if(op==='grant')Object.assign(intent,{field:'invite',enabled:bool(b.intent.enabled),revision:version(b.intent.revision)});
    const a=await row(db,'SELECT * FROM pv.agents WHERE id=$1 AND owner_id=$2 AND token_hash IS NOT NULL AND revoked_at IS NULL FOR SHARE',[agent,who.owner]);
    ensure(a,409,'connect_agent');
    const fingerprint=digest(JSON.stringify([agent,intent]));
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,5))',[agent]);
    const old=await row(db,'SELECT * FROM pv.commands WHERE id=$1',[id]);
    if(old){ensure(old.owner_id===who.owner&&old.fingerprint===fingerprint,409,'key_conflict');return {id};}
    const required={grant:'access',friends:'friends',inspect:'friends',receipt:'receipts'}[intent.op];
    ensure(a.scopes.includes(required),403,'scope_required');
    if(intent.op==='grant')ensure(a.access_friend===intent.friend&&a.access_fields.includes(intent.field) ,403,'delegation_limit');
    const {rowCount}=await db.query(`SELECT 1 FROM pv.commands WHERE agent_id=$1
      AND finished_at IS NULL AND expires_at>now() LIMIT 1 OFFSET 127`,[agent]);
    ensure(rowCount===0,429,'outstanding_command_limit');
    const inserted=await row(db,'INSERT INTO pv.commands(id,owner_id,agent_id,intent,fingerprint) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id',[id,who.owner,agent,intent,fingerprint]);
    if(!inserted){const replay=await row(db,'SELECT owner_id,fingerprint FROM pv.commands WHERE id=$1',[id]);ensure(replay.owner_id===who.owner&&replay.fingerprint===fingerprint,409,'key_conflict');}
    return {id};
  }
  const get=/^\/commands\/([^/]+)$/.exec(path);
  ensure(get&&method==='GET',404,'not_found');
  const c=await row(db,'SELECT * FROM pv.commands WHERE id=$1 AND owner_id=$2',[uuid(get[1]),who.owner]);ensure(c,404,'not_found');
  return {id:c.id,operation:c.intent.op,outcome:c.outcome??(c.expires_at<new Date()?'expired':'pending'),reference:c.reference,friend:c.intent.friend,field:c.intent.field,enabled:c.intent.enabled};
}
