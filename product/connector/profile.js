import {getPrivate,save} from './private-record.js';
import {sealProfile} from './meeting-privacy.js';
import {basename,dirname,isAbsolute} from 'node:path';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {freeBusyField,freeBusyValue,requestedSourceKeys,sourceKeys} from './permission-catalog.js';

function selectProfileFields(source,allowed,readFreeBusy){
  const profile=Object.create(null);
  if(!source||typeof source!=='object'||Array.isArray(source))return profile;
  for(const key of allowed){
    if(!/^[a-z][a-z0-9_]{0,31}$/.test(key)||['room_opening','constructor','prototype'].includes(key)||(key!==freeBusyField&&!Object.hasOwn(source,key)))continue;
    const value=key===freeBusyField?readFreeBusy(source):source[key];
    if(typeof value==='string' && value.trim() && Buffer.byteLength(value)<=512){
      profile[key]=value;
      if(Buffer.byteLength(JSON.stringify(profile))>4096)delete profile[key];
    }
  }
  return profile;
}

export function projectProfile(source,allowed){
  return selectProfileFields(source,allowed,freeBusyValue);
}

// The encrypted copy already contains the derived status. Recheck the exact
// value here, including on copies produced by an older or custom connector.
export function validateProfileCopy(copy,allowed){
  return selectProfileFields(copy,allowed,value=>{
    if(Object.hasOwn(value,freeBusyField)&&['free','busy'].includes(value[freeBusyField]))
      return value[freeBusyField];
  });
}

// Keep a reference to the original owner's source. Read current values only
// when a claimed room has presented its own public key and allowed fields.
export async function configureDelegate(file,path,args){
  if(!isAbsolute(path))throw Error('Provide an absolute owner-side source path.');
  const settings=args?{command:path,args}:{path};
  if(!args){
    const source=await getPrivate(path);
    if(!source||typeof source!=='object'||Array.isArray(source))throw Error('Use an owner-only profile file containing named fields.');
  }
  await save(dirname(file),basename(file)+'.delegate.json',settings,true);
  return {configured:true};
}
async function runProvider(settings,input){
  return new Promise((resolve,reject)=>{
    const child=execFile(settings.command,settings.args,{timeout:2500,maxBuffer:32768,killSignal:'SIGKILL'},(error,stdout)=>{
      if(error)return reject(Error('The local profile source is unavailable.'));
      try{resolve(JSON.parse(stdout));}catch{reject(Error('The local profile source returned invalid fields.'));}
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify(input)+'\n');
  });
}

// An executable may advertise independent field names without returning any
// profile values. Older providers without this operation cannot suggest grants.
export async function permissionCatalog(file,friend){
  const settings=await getPrivate(file+'.delegate.json');
  if(!settings)return;
  const catalog=(keys,declarations)=>{
    const independent=Array.isArray(declarations)?keys.filter(k=>declarations.includes(k)):[];
    return {keys,independent,signature:createHash('sha256').update(JSON.stringify([settings,keys,independent])).digest('hex')};
  };
  if(settings.path){
    const source=await getPrivate(settings.path);
    if(!source || typeof source!=='object'||Array.isArray(source))return;
    const keys=sourceKeys(Object.keys(source).filter(k=>typeof source[k]==='string'&&source[k].trim()&&Buffer.byteLength(source[k])<=512));
    if(freeBusyValue(source))keys.push(freeBusyField);
    return catalog(keys,source.pv_independent_fields);
  }
  const description=await runProvider(settings,{operation:'describe_fields',fields:[],friend});
  if(!Array.isArray(description?.fields)||description.fields.length>256||!description.fields.every(k=>typeof k==='string'))return;
  const keys=sourceKeys(description.fields);
  if(keys.filter(k=>['availability','free_busy','availability_status'].includes(k)).length===1){
    const data=await runProvider(settings,{fields:requestedSourceKeys([freeBusyField]),friend});
    if(data&&typeof data==='object'&&freeBusyValue(data))keys.push(freeBusyField);
  }
  return catalog(keys,description.independent);
}

export async function deliverProfiles(api,file){
  const settings=await getPrivate(file+'.delegate.json');
  if(!settings)return 0;
  const jobs=await api('/connector/profile-handoff');
  for(const job of jobs){
    let source;
    try{source=settings.path?await getPrivate(settings.path):await runProvider(settings,{fields:requestedSourceKeys(job.fields),friend:job.friend});}catch{/* An unavailable private source initializes an empty copy. */}
    const envelope=sealProfile(projectProfile(source,job.fields),job.publicKey,job.id,job.side);
    try{await api('/connector/profile-handoff','POST',{id:job.id,side:job.side,publicKey:job.publicKey,envelope});}
    catch(error){if(error.status!==409)throw error;}
  }
  return jobs.length;
}
