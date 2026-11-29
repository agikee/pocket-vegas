import { agentHostCapabilities,ownerNextAction,supportsAgentAction } from '../public/assets/readiness.js';
import { chargeOwner } from './admission.js';
import { fields,string,uuid,ensure,bool,current,choice,strings,handle } from './input.js';
import { row } from './db.js';
import { digest,token,scope,ownerOnly,notice } from './auth.js';

export const scopes=['friends','access','requests','receipts'];
const hosts=['generic','codex','claude-desktop','claude-code','antigravity','dots','muse'];
export const grantFields=['invite'];
const emptyGrant = () => ({invite:false,revision:0});
function grant(g) { return g?{invite:g.invite,revision:g.revision}:emptyGrant(); }

export async function relationship(db, owner, id, lock=false) {
  const f=await row(db,`SELECT f.*, peer.id AS peer_id, peer.display_name AS peer_name,peer.handle AS peer_handle,peer.practice_for
    FROM pv.friendships f JOIN pv.owners peer ON peer.id=CASE WHEN f.sender=$1 THEN f.recipient ELSE f.sender END
    WHERE f.id=$2 AND $1 IN(f.sender,f.recipient)`+(lock?' FOR UPDATE OF f':''),[owner,uuid(id)]);
  ensure(f,404,'not_found'); return f;
}
async function describe(db,owner,f) {
  const {rows}=await db.query('SELECT * FROM pv.grants WHERE friendship=$1',[f.id]);
  return {id:f.id,peer:{id:f.peer_id,name:f.peer_name,handle:f.peer_handle},direction:f.sender===owner?'sent':'received',state:f.state,revision:f.revision,
    outgoing:grant(rows.find(g=>g.owner_id===owner)),incoming:grant(rows.find(g=>g.owner_id===f.peer_id))};
}
export async function findPerson(db,actor,b) {
  scope(actor,'friends'); fields(b,['handle']);
  const person=await row(db,'SELECT display_name AS name,handle FROM pv.owners WHERE practice_for IS NULL AND handle=$1 AND id<>$2',[handle(b.handle),actor.owner]);
  ensure(person,404,'not_found');
  return person;
}

export async function resolveFriend(db,actor,b) {
  scope(actor,'friends'); fields(b,['query']);
  const query=string(b.query,1,70);
  const byHandle=query.startsWith('@');
  const {rows}=await db.query(`SELECT f.id,p.display_name AS name,p.handle FROM pv.friendships f
    JOIN pv.owners p ON p.id=CASE WHEN f.sender=$1 THEN f.recipient ELSE f.sender END
    WHERE p.practice_for IS NULL AND $1 IN (f.sender,f.recipient) AND f.state='accepted'
      AND ${byHandle?'p.handle=$2':"(lower(p.display_name)=lower($2) OR lower(split_part(p.display_name,' ',1))=lower($2))"}
    ORDER BY p.handle`,[actor.owner,byHandle?handle(query):query]);
  return {matches:rows};
}
export async function friends(db,actor,method,id,action,b) {
  if(['access','field'].includes(action) && method==='PUT') {
    scope(actor,'access');
    if(actor.agent) ensure(actor.agent.access_friend===id&&actor.agent.access_fields.includes('invite'),403,'delegation_limit');
  } else scope(actor,'friends');
  if(!id && method==='GET'){
    const {rows}=await db.query(`SELECT f.*,p.id AS peer_id,p.display_name AS peer_name,p.handle AS peer_handle FROM pv.friendships f
      JOIN pv.owners p ON p.id=CASE WHEN f.sender=$1 THEN f.recipient ELSE f.sender END
      WHERE p.practice_for IS NULL AND $1 IN(f.sender,f.recipient) AND f.state<>'declined' ORDER BY p.display_name,f.id`,[actor.owner]);
    const {rows:grants}=await db.query('SELECT * FROM pv.grants WHERE friendship=ANY($1::uuid[])',[rows.map(f=>f.id)]);
    const byOwner=new Map(grants.map(g=>[g.friendship+'/'+g.owner_id,g]));
    return rows.map(f=>({id:f.id,peer:{id:f.peer_id,name:f.peer_name,handle:f.peer_handle},direction:f.sender===actor.owner?'sent':'received',state:f.state,revision:f.revision,
      outgoing:grant(byOwner.get(f.id+'/'+actor.owner)),incoming:grant(byOwner.get(f.id+'/'+f.peer_id))}));
  }
  if(!id && method==='POST'){
    fields(b,[],['shareCode','handle']);
    ensure(Object.hasOwn(b,'shareCode')!==Object.hasOwn(b,'handle'));
    const p=Object.hasOwn(b,'handle')
      ?await row(db,'SELECT id FROM pv.owners WHERE practice_for IS NULL AND handle=$1',[handle(b.handle)])
      :await row(db,'SELECT id FROM pv.owners WHERE practice_for IS NULL AND share_code=$1',[uuid(b.shareCode)]);ensure(p&&p.id!==actor.owner,404,'not_found');
    const pair=[actor.owner,p.id].sort().join('/');
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1))',[pair]);
    const existing=await row(db,'SELECT id,state FROM pv.friendships WHERE least(sender,recipient)=least($1::uuid,$2::uuid) AND greatest(sender,recipient)=greatest($1::uuid,$2::uuid) FOR UPDATE',[actor.owner,p.id]);
    let fid=existing?.id;
    if(!existing){
      await chargeOwner(db,actor.owner,'friend');
      fid=(await row(db,'INSERT INTO pv.friendships(sender,recipient) VALUES($1,$2) RETURNING id',[actor.owner,p.id])).id;
    }
    else if(existing.state==='declined') ensure(false,409,'request_closed');
    return describe(db,actor.owner,await relationship(db,actor.owner,fid));
  }
  ensure(id,404,'not_found');
  const f=await relationship(db,actor.owner,id,method!=='GET');
  if(!action && method==='PUT'){
    fields(b,['decision','revision'],['invite']); choice(b.decision,['accepted','declined']);
    if(b.invite!==undefined){
      ensure(b.decision==='accepted'); bool(b.invite);
      if(b.invite && actor.agent){
        scope(actor,'access');
        ensure(actor.agent.access_friend===id && actor.agent.access_fields.includes('invite'),403,'delegation_limit');
      }
    }
    ensure(f.recipient===actor.owner,403,'recipient_required'); current(f.revision,b.revision); ensure(f.state==='pending',409,'request_closed');
    await db.query('UPDATE pv.friendships SET state=$2,revision=revision+1 WHERE id=$1',[id,b.decision]);
    if(b.decision==='accepted') await db.query('INSERT INTO pv.grants(friendship,owner_id,invite) VALUES($1,$2,false),($1,$3,$4)',[id,f.sender,f.recipient,b.invite??false]);
    return describe(db,actor.owner,await relationship(db,actor.owner,id));
  }
  if(action==='field'&&method==='PUT'){
    ensure(f.state==='accepted',404,'not_found');fields(b,['revision','field','enabled']);
    const field=choice(b.field,grantFields),enabled=bool(b.enabled);
    if(actor.agent)ensure(actor.agent.access_fields.includes(field),403,'delegation_limit');
    const before=await row(db,'SELECT * FROM pv.grants WHERE friendship=$1 AND owner_id=$2 FOR UPDATE',[id,actor.owner]);
    current(before.revision,b.revision);
    if(before[field]!==enabled)await db.query('UPDATE pv.grants SET '+field+'=$3,revision=revision+1 WHERE friendship=$1 AND owner_id=$2',[id,actor.owner,enabled]);
    return {saved:true};
  }
  ensure(f.state==='accepted'&&action==='access',404,'not_found');
  if(method==='GET') return describe(db,actor.owner,f);
  ensure(method==='PUT',404,'not_found'); fields(b,[...grantFields,'revision']);
  const before=await row(db,'SELECT * FROM pv.grants WHERE friendship=$1 AND owner_id=$2 FOR UPDATE',[id,actor.owner]); current(before.revision,b.revision);
  for(const field of grantFields) {
    bool(b[field]);
    if(actor.agent && b[field]!==before[field]) ensure(actor.agent.access_friend===id && actor.agent.access_fields.includes(field),403,'delegation_limit');
  }
  if(grantFields.some(k=>before[k]!==b[k])) await db.query(`UPDATE pv.grants SET invite=$3,revision=revision+1
    WHERE friendship=$1 AND owner_id=$2`,[id,actor.owner,b.invite]);
  if(actor.agent&&!actor.agent.scopes.includes('friends'))return {saved:true};
  return describe(db,actor.owner,f);
}

export async function delegation(db,actor){
  ensure(actor.agent,403,'agent_required');
  const a=actor.agent;
  if(!a.scopes.includes('access')||!a.access_friend)return {id:a.id,target:null};
  const friend=await relationship(db,actor.owner,a.access_friend);
  const g=await row(db,'SELECT * FROM pv.grants WHERE friendship=$1 AND owner_id=$2',[friend.id,actor.owner]);
  if(friend.state!=='accepted'||!g)return {id:a.id,target:null};
  const editsProfile=a.access_fields.includes('profile')&&agentHostCapabilities(a.host).nativeChat;
  return {id:a.id,target:{id:friend.id,state:friend.state,
    peer:{name:friend.peer_name,...(editsProfile?{handle:friend.peer_handle}:{})},
    outgoing:{revision:g.revision,...Object.fromEntries(grantFields.filter(k=>a.access_fields.includes(k)).map(k=>[k,g[k]]))},
    ...(editsProfile?{profileEditing:true}:{})}};
}
function publicAgent(a) {
  return {id:a.id,name:a.name,scopes:a.scopes.filter(key=>supportsAgentAction(a.host,key)),accessFriend:a.access_friend,accessFields:a.access_fields,revision:a.revision,
    host:a.host,verifiedAt:a.verified_at??null,isolationVerified:Boolean(a.protected_live),sourceReady:Boolean(a.source_ready),
    state:a.revoked_at?'revoked':a.linked_at?'linked':new Date(a.pairing_until)>new Date()?'pairing':'expired'};
}
const readinessColumns=`c.verified_at,a.isolation_checked_at>now()-interval '90 seconds' AS protected_live,
  EXISTS(SELECT FROM pv.meeting_keys k WHERE k.agent=a.id) AS source_ready`;

export async function agentNextAction(db,actor,intent,protectedLaunch=false){
  ensure(actor.agent && !actor.room,403,'paired_connection_required');
  // This is a pairing-level read. It never inspects a receipt, conversation,
  // another connection, or the friend's profile. Friend names need delegation.
  const a=await row(db,`SELECT a.*,${readinessColumns},
    (o.consent_allowed AND o.consent_version=$2) AS consent_current
    FROM pv.agents a JOIN pv.owners o ON o.id=a.owner_id
    LEFT JOIN pv.agent_checks c ON c.agent=a.id
    WHERE a.id=$1 AND a.owner_id=$3 AND a.revoked_at IS NULL`,[actor.agent.id,notice.version,actor.owner]);
  ensure(a,403,'paired_connection_required');
  const directoryDelegated=a.scopes.includes('friends');
  const canCoordinate=a.protected_live && a.consent_current && ['requests','receipts'].every(k=>a.scopes.includes(k));
  const permittedFriends=intent==='friend'&&directoryDelegated&&canCoordinate?await friends(db,actor,'GET'):[];
  a.protected_live=Boolean(protectedLaunch&&a.protected_live);
  const peer=permittedFriends.find(f=>f.state==='accepted' && f.incoming.invite);
  if(peer && a.source_ready){
    const route=await row(db,'SELECT EXISTS(SELECT FROM pv.lock_meeting_route($1,$2,$3)) AS available',[a.id,peer.id,notice.version]);
    peer.canRouteMeeting=route.available;
  }
  return ownerNextAction({agents:[publicAgent(a)],friends:permittedFriends,directoryDelegated,me:{consent:{allowed:a.consent_current}}},intent);
}
export async function agents(db,actor,method,id,b) {
  ownerOnly(actor);
  if(method==='GET'&&!id) return (await db.query(`SELECT a.*,${readinessColumns} FROM pv.agents a LEFT JOIN pv.agent_checks c ON c.agent=a.id WHERE owner_id=$1 AND revoked_at IS NULL ORDER BY name,id`,[actor.owner])).rows.map(publicAgent);
  let a;
  if(id) {
    a=await row(db,'SELECT * FROM pv.agents WHERE id=$1 AND owner_id=$2 AND revoked_at IS NULL FOR UPDATE',[uuid(id),actor.owner]);ensure(a,404,'not_found');
    if(method==='DELETE'){
      fields(b,['revision']);current(a.revision,b.revision);
      await db.query('UPDATE pv.agents SET token_hash=NULL,pairing_hash=NULL,revoked_at=clock_timestamp(),revision=revision+1 WHERE id=$1',[id]);
      if(['dots','muse'].includes(a.host))await db.query('DELETE FROM pv.hosted_grants WHERE agent=$1',[id]);
      await clearIncoming(db,actor.owner,id);
      return {disconnected:true};
    }
  }
  ensure((!id&&method==='POST')||(id&&method==='PUT'),404,'not_found');
  fields(b,id?['name','scopes','revision']:['name','scopes'],id?['accessFriend','accessFields']:['accessFriend','accessFields','host']);
  if(a) current(a.revision,b.revision);
  const host=a?.host??choice(b.host??'generic',hosts);
  const name=string(b.name,1,60),caps=strings(b.scopes,scopes).filter(key=>supportsAgentAction(host,key));
  const target=b.accessFriend==null?null:uuid(b.accessFriend);
  const allowed=strings(b.accessFields??[],agentHostCapabilities(host).nativeChat?[...grantFields,'profile']:grantFields);
  ensure(caps.includes('access') ? Boolean(target&&allowed.length) : target===null&&!allowed.length);
  if(target){
    const friend=await relationship(db,actor.owner,target);
    ensure(friend.state==='accepted'&&!friend.practice_for);
  }
  if(a){
    if(!caps.includes('requests') || !caps.includes('receipts'))await clearIncoming(db,actor.owner,id);
    return publicAgent(await row(db,`UPDATE pv.agents SET name=$2,scopes=$3,access_friend=$4,access_fields=$5,revision=revision+1 WHERE id=$1 RETURNING *,(SELECT verified_at FROM pv.agent_checks WHERE agent=$1) AS verified_at`,[id,name,caps,target,allowed]));
  }
  const code=token();
  a=await row(db,`INSERT INTO pv.agents(owner_id,name,scopes,access_friend,access_fields,pairing_hash,host,pairing_until)
    VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+interval '10 minutes') RETURNING *`,[actor.owner,name,caps,target,allowed,digest(code),host]);
  return {...publicAgent(a),pairingCode:code};
}
async function clearIncoming(db,owner,agent){
  await db.query('UPDATE pv.owners SET incoming_agent=NULL,incoming_rev=incoming_rev+1 WHERE id=$1 AND incoming_agent=$2',[owner,agent]);
}
export async function renewPairing(db,actor,id,body) {
  ownerOnly(actor);
  fields(body,['revision']);
  const agent=await row(db,'SELECT * FROM pv.agents WHERE id=$1 AND owner_id=$2 AND revoked_at IS NULL FOR UPDATE',[uuid(id),actor.owner]);
  ensure(agent,404,'not_found');
  current(agent.revision,body.revision);
  ensure(!agent.linked_at,409,'already_linked');
  if(agent.host==='dots')await db.query('DELETE FROM pv.hosted_grants WHERE agent=$1',[id]);
  const code=token();
  const updated=await row(db,`UPDATE pv.agents SET pairing_hash=$2,pairing_until=clock_timestamp()+interval '10 minutes',
    revision=revision+1 WHERE id=$1 RETURNING *`,[agent.id,digest(code)]);
  return {...publicAgent(updated),pairingCode:code};
}
export async function pair(db,b) {
  fields(b,['code'],['agentId','host']); ensure(typeof b.code==='string'&&/^[\w-]{43}$/.test(b.code),401,'invalid_pairing');
  const secret=token();
  const a=await row(db,`UPDATE pv.agents SET pairing_hash=NULL,pairing_until=NULL,linked_at=clock_timestamp(),token_hash=$2,revision=revision+1
    WHERE pairing_hash=$1 AND pairing_until>clock_timestamp() AND revoked_at IS NULL AND host NOT IN ('dots','muse')
    AND ($3::uuid IS NULL OR id=$3) AND ($4::text IS NULL OR host=$4) RETURNING *`,[digest(b.code),digest(secret),b.agentId===undefined?null:uuid(b.agentId),b.host===undefined?null:choice(b.host,hosts)]);
  ensure(a,401,'invalid_pairing'); return {agent:publicAgent(a),ownerId:a.owner_id,token:secret};
}

export async function connectionStatus(db,actor){
  ensure(actor.agent,403,'agent_required');
  await db.query('INSERT INTO pv.agent_checks(agent) VALUES($1) ON CONFLICT DO NOTHING',[actor.agent.id]);
  const owner=await row(db,'SELECT handle FROM pv.owners WHERE id=$1',[actor.owner]);
  return {id:actor.agent.id,name:actor.agent.name,host:actor.agent.host,handle:owner.handle,connected:true};
}
