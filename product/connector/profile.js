import {getPrivate,save} from './private-record.js';
import {sealProfile} from './meeting-privacy.js';
import {basename,dirname,isAbsolute} from 'node:path';
import {execFile} from 'node:child_process';

export function projectProfile(source,allowed){
  const profile=Object.create(null);
  if(!source||typeof source!=='object'||Array.isArray(source))return profile;
  for(const key of allowed){
    if(!/^[a-z][a-z0-9_]{0,31}$/.test(key)||['room_opening','constructor','prototype'].includes(key)||!Object.hasOwn(source,key))continue;
    const value=source[key];
    if(typeof value==='string' && value.trim() && Buffer.byteLength(value)<=512){
      profile[key]=value;
      if(Buffer.byteLength(JSON.stringify(profile))>4096)delete profile[key];
    }
  }
  return profile;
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
async function readFields(settings,job){
  if(settings.path)return getPrivate(settings.path);
  return new Promise((resolve,reject)=>{
    const child=execFile(settings.command,settings.args,{timeout:2500,maxBuffer:32768,killSignal:'SIGKILL'},(error,stdout)=>{
      if(error)return reject(Error('The local profile source is unavailable.'));
      try{resolve(JSON.parse(stdout));}catch{reject(Error('The local profile source returned invalid fields.'));}
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify({fields:job.fields.filter(k=>k!=='room_opening'),friend:job.friend})+'\n');
  });
}

export async function deliverProfiles(api,file){
  const settings=await getPrivate(file+'.delegate.json');
  if(!settings)return 0;
  const jobs=await api('/connector/profile-handoff');
  for(const job of jobs){
    let source;
    try{source=await readFields(settings,job);}catch{/* An unavailable private source initializes an empty copy. */}
    const envelope=sealProfile(projectProfile(source,job.fields),job.publicKey,job.id,job.side);
    try{await api('/connector/profile-handoff','POST',{id:job.id,side:job.side,publicKey:job.publicKey,envelope});}
    catch(error){if(error.status!==409)throw error;}
  }
  return jobs.length;
}
