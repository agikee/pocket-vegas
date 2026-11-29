// Both transports call the same scoped operations inside a database transaction.
import { agentNextAction,connectionStatus,delegation,friends,findPerson,resolveFriend } from './directory.js';
import { meetings } from './meetings.js';
import { requests } from './requests.js';
import {friendProfile,profileHandoff} from './delegate-profiles.js';
import {ensure,fields} from './input.js';
import { Problem } from './input.js';

export async function agentRoute(db,actor,method,path,body,timing){
  if(path==='/connector/next-action/practice'&&method==='GET')return agentNextAction(db,actor,'practice');
  if(path==='/connector/next-action/protected-friend'&&method==='GET')return agentNextAction(db,actor,'friend',true);
  if(path==='/connector/next-action/friend'&&method==='GET')return agentNextAction(db,actor,'friend');
  if(path==='/connector/status'&&method==='GET')return connectionStatus(db,actor);
  if(path==='/connector/delegation'&&method==='GET')return delegation(db,actor);
  if(path==='/people/lookup'&&method==='POST')return findPerson(db,actor,body);
  if(path==='/friends/resolve'&&method==='POST')return resolveFriend(db,actor,body);
  if(path==='/meetings'||path.startsWith('/meetings/'))return meetings(db,actor,method,path,body,timing);
  if(path==='/connector/isolation'&&method==='PUT'){
    ensure(actor.agent?.token_hash&&!actor.room&&['codex','claude-code'].includes(actor.agent.host),403,'paired_connection_required');
    fields(body,['verified']);ensure(body.verified===true);
    await db.query('UPDATE pv.agents SET isolation_checked_at=now() WHERE id=$1',[actor.agent.id]);
    return {validForSeconds:90};
  }
  if(path==='/connector/profile-handoff')return profileHandoff(db,actor,method,body);
  const profile=/^\/friends\/([^/]+)\/(profile|profile-fields)$/.exec(path);
  if(profile)return friendProfile(db,actor,method,profile[1],body,{fieldsOnly:profile[2]==='profile-fields'});
  const friend=/^\/friends(?:\/([^/]+)(?:\/(access|field))?)?$/.exec(path);
  if(friend)return friends(db,actor,method,friend[1],friend[2],body);
  if(path.startsWith('/receipts')||path.startsWith('/requests'))return requests(db,actor,method,path,body,timing);
  throw new Problem(404,'not_found');
}
