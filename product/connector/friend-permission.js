// Drafts and source discovery stay in the owner connector. The API receives
// only a saved allowlist and the revision the owner actually reviewed.
import {permissionCatalog} from './profile.js';
import {fieldLabel,freeBusyField,knownCategory,resolveCategory} from './permission-catalog.js';

const hint='Open Agents, manage this connection, select the friend and allow it to edit your delegate profile.';
const contextHelp='This setting applies to future decisions with this friend until you change it. Would you like a standing permission?';
const clean=s=>s.trim().toLowerCase();
const byHandle=(person,peer)=>clean(person)===('@'+peer.handle).toLowerCase();
const blocked=(status,message)=>({status,message});
const stale=()=>blocked('review_again','The permission or its source changed during review. Ask me to show the current permission again.');
const scopedGrant=()=>blocked('setup_required',hint);
const unclear=()=>blocked('needs_separate_field','Your agent cannot safely separate those categories. Your current permissions still apply. Review them in Friends, or ask your agent to provide the information separately.');
function describe(fields){return fields.length?fields.map(fieldLabel).join(', '):'no optional profile information';}
async function targetFor(api,person){
  const {target}=await api('/connector/delegation');
  if(!target?.profileEditing || target.state!=='accepted')return scopedGrant();
  if(byHandle(person,target.peer))return {target};
  if(person.trim().startsWith('@'))return scopedGrant();
  let matches;
  try{({matches}=await api('/friends/resolve','POST',{query:person}));}
  catch(error){
    if(error.status!==403)throw error;
    return blocked('confirm_friend','Use the exact handle to choose this friend. This connection can edit permissions for @'+target.peer.handle+'.');
  }
  if(matches.length>1)return {status:'choose_friend',message:'Which friend did you mean? Use their @handle.',handles:matches.map(m=>'@'+m.handle)};
  if(!matches.length)return blocked('friend_not_found','I couldn’t find that friend. Check the name or use their exact @handle.');
  return matches[0].id===target.id?{target}:scopedGrant();
}
export async function preparePermission(api,file,args){
  const {person,allow,keepPrivate,appliesTo}=args;
  if(appliesTo!=='future_decisions')return blocked('clarify_scope',contextHelp);
  if(!allow.length&&!keepPrivate.length)return blocked('clarify_categories','Which information should your delegate be able to use with this friend?');
  const resolution=await targetFor(api,person);
  if(!resolution.target)return resolution;
  const {id,peer}=resolution.target;
  const path='/friends/'+id+'/profile-fields';
  const current=await api(path);
  // An owner can always narrow an old permission, including when its original
  // source is offline. A new grant must resolve against today's actual source.
  const source=allow.length?await permissionCatalog(file,id).catch(()=>null):null;
  const catalog=source?.keys;
  if(allow.length&&!catalog)return blocked('source_unavailable','Your agent could not read its profile categories. Reconnect your local profile source, then ask again. Your current permissions still apply.');
  const selected=new Set(current.fields), added=new Set(), removed=new Set();
  for(const phrase of allow){
    const match=resolveCategory(phrase,catalog);
    if(match.length!==1 || match[0]==='room_opening')return unclear();
    added.add(match[0]);
  }
  const known=[...new Set([...current.fields,...(catalog??[])])];
  const clearAll=keepPrivate.some(phrase=>['everything','all optional information','all profile information','all profile fields'].includes(clean(phrase)));
  if(clearAll&&allow.length)return unclear();
  let unmappedExclusion=false;
  for(const phrase of keepPrivate){
    // Clear every synonymous field, even if the source used to have a
    // different key. Never infer that a broader, combined field is safe.
    if(clearAll){
      for(const key of current.fields)removed.add(key);
      break;
    }
    const match=resolveCategory(phrase,known,{remove:true});
    if(!match.length){
      if(!knownCategory(phrase)&&(allow.length||current.fields.length))return unclear();
      unmappedExclusion=true;
    }
    for(const key of match)removed.add(key);
  }
  if([...added].some(key=>removed.has(key)))return unclear();
  if(added.has(freeBusyField)){
    for(const k of resolveCategory('availability',current.fields,{remove:true})){
      if(k!==freeBusyField)removed.add(k);
    }
  }
  for(const key of removed)selected.delete(key);
  for(const key of added)selected.add(key);
  // A generic field like "notes" or "availability_and_events" could already
  // include the excluded category. Its name cannot establish otherwise.
  if(keepPrivate.length && allow.length && [...selected].some(key=>key!==freeBusyField&&!knownCategory(fieldLabel(key))&&!source?.independent.includes(key)))return unclear();
  if(unmappedExclusion && [...selected].some(k=>k!==freeBusyField) && (allow.length || [...selected].some(k=>!knownCategory(fieldLabel(k)))))return unclear();
  if(selected.size>12)return blocked('too_many_categories','This permission can include up to 12 fields. Remove one before adding another.');
  const fields=[...selected].sort();
  const friend='@'+peer.handle;
  if(JSON.stringify(fields)===JSON.stringify([...current.fields].sort()))return blocked('unchanged','Your delegate permission for '+friend+' already allows '+describe(fields)+'.');
  const previouslyAllowed=[...removed].filter(k=>current.fields.includes(k));
  const omitted=[...removed].filter(k=>!selected.has(k)&&!previouslyAllowed.includes(k));
  const message='For future decisions with '+friend+', your delegate may use '+describe(fields)+'.'+
    (previouslyAllowed.length?' This removes '+describe(previouslyAllowed)+'.':'')+
    (omitted.length?' The copy will omit '+describe(omitted)+'.':'')+
    ' This permission lasts until you change it.';
  return {status:'review',message,path,revision:current.revision,fields,friend,source:source?.signature};
}
export async function applyReviewedPermission(api,file,args,review){
  const current=await preparePermission(api,file,args);
  if(current.status!=='review'||JSON.stringify(current)!==JSON.stringify(review))return stale();
  try{await api(review.path,'PUT',{revision:review.revision,fields:review.fields});}
  catch(error){
    if(error.status===409)return stale();
    if([403,404].includes(error.status))return scopedGrant();
    throw error;
  }
  return {status:'saved',message:'Saved. For future decisions with '+review.friend+', your delegate may use '+describe(review.fields)+'.'};
}
export function consoleReview(review){return {status:'review_in_friends',message:review.message+' To save it, open Friends in PocketVegas and select '+review.friend+'.'};}
