// Only the trusted owner host can open this module. Tool arguments may specify
// existing proposal IDs; they cannot specify a namespace, binding or bearer.
import {createHash,createHmac,randomBytes} from 'node:crypto';
import {readdir,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {apiClient} from './client.js';
import {getPrivate,save} from './private-record.js';

const uuid=/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const secret=()=>randomBytes(32).toString('base64url');
const hash=value=>createHash('sha256').update(value).digest('hex');
const denied=()=>Object.assign(Error('not_found'),{status:404});
function validSecret(value){
  return typeof value==='string' && /^[a-zA-Z0-9_-]{43}$/.test(value) && Buffer.from(value,'base64url').toString('base64url')===value;
}
function derive(namespace,label){
  return createHmac('sha256',Buffer.from(namespace,'base64url')).update(label).digest();
}
function scopedKey(namespace,key){
  const bytes=derive(namespace,'request-key/'+key.toLowerCase()).subarray(0,16);
  bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;
  const h=bytes.toString('hex');
  return [h.slice(0,8),h.slice(8,12),h.slice(12,16),h.slice(16,20),h.slice(20)].join('-');
}
function checkAddress(id,path){
  if(!uuid.test(id))throw denied();
  const allowed=/^\/(requests|receipts|meetings)(?:\/([\da-f-]+)(?:\/(answer|approval|book|opening))?)?$/.exec(path);
  if(!allowed || (allowed[2] && allowed[2]!==id))throw denied();
}
function checkGrant(grant,id){
  if(!uuid.test(grant?.id) || (id && id!==grant.id) ||
     !/^pvr_[A-Za-z0-9_-]{43}$/.test(grant.token) || !Number.isFinite(Date.parse(grant.expiresAt)))
    throw Error('Invalid participant credential');
  return {id:grant.id,token:grant.token,expiresAt:grant.expiresAt};
}
async function storedSecret(dir,name){
  const old=await getPrivate(join(dir,name));
  const value=old??await save(dir,name,{secret:secret()});
  if(!validSecret(value.secret))throw Error('Invalid local binding');
  return value.secret;
}
async function incomingProof(file,id){
  if(!uuid.test(id))throw denied();
  return storedSecret(join(file+'.conversations','incoming'),id+'.proof');
}
async function receiverGrant(api,file,id,kind){
  const binding=await incomingProof(file,id);
  const result=await api('/connector/conversations/receive','POST',{id,binding,kind});
  return {binding,grant:checkGrant(result,id),offer:result.offer};
}

async function pairingAudience(api,file,injectedClient){
  if(injectedClient)return null;
  const device=await getPrivate(file);
  if(!device || !uuid.test(device.agentId) || typeof device.origin!=='string')throw denied();
  const audience={origin:device.origin,agentId:device.agentId};
  if(api.pairedAudience && !sameAudience(api.pairedAudience,audience))throw denied();
  return audience;
}
function sameAudience(stored,current){
  return stored?.origin===current?.origin && stored?.agentId===current?.agentId;
}
async function removePrivate(file){
  await unlink(file).catch(error=>{if(error.code!=='ENOENT')throw error;});
}

async function storeGrant(rooms,kind,binding,grant,audience){
  const {id}=grant;
  const current=await getPrivate(join(rooms,id+'.json'))??
    await save(rooms,id+'.json',{id,kind,binding,audience,createdAt:Date.now()});
  if(current.kind!==kind || current.binding!==binding || !sameAudience(current.audience,audience))throw denied();
  const lease=await getPrivate(join(rooms,id+'.lease'));
  if(lease?.token!==grant.token || lease?.expiresAt!==grant.expiresAt)
    await save(rooms,id+'.lease',grant,true);
}

export function createChatBinding(api,file,namespace,{clientForToken}={}){
  if(!validSecret(namespace))throw Error('A trusted chat binding is required.');
  const root=file+'.conversations', label=hash(namespace);
  const rooms=join(root,'chats',label,'rooms');
  const ref=id=>{
    if(!uuid.test(id))throw denied();
    return getPrivate(join(rooms,id+'.json'));
  };
  async function start(kind,input){
    if(!['request','meeting'].includes(kind) || !uuid.test(input?.key))throw Error('Invalid conversation start');
    // Generic tool callers can choose/reuse keys. Namespace them locally.
    // The meeting connector instead creates its own private UUID before
    // sealing the offer; changing it here would invalidate authenticated data.
    const key=kind==='request'?scopedKey(namespace,input.key):input.key;
    const binding=derive(namespace,kind+'/'+key).toString('base64url');
    const audience=await pairingAudience(api,file,clientForToken);
    const result=await api('/connector/conversations/start','POST',{kind,binding,input:{...input,key}});
    const grant=checkGrant(result);
    await storeGrant(rooms,kind,binding,grant,audience);
    return {id:grant.id};
  }
  async function startPractice(){
    const key=scopedKey(namespace,'practice-dinner-v1');
    const binding=derive(namespace,'practice/'+key).toString('base64url');
    const audience=await pairingAudience(api,file,clientForToken);
    const grant=checkGrant(await api('/connector/practice','POST',{key,binding}));
    await storeGrant(rooms,'practice',binding,grant,audience);
    return {id:grant.id};
  }
  async function bindIncoming(id,kind='request'){
    if(!['request','meeting'].includes(kind) || !uuid.test(id))throw denied();
    const folder=join(root,'incoming');
    const previous=await getPrivate(join(folder,id+'.chat'));
    if(previous && previous.label!==label)throw denied();
    const audience=await pairingAudience(api,file,clientForToken);
    const {binding,grant}=await receiverGrant(api,file,id,kind);
    const claim=await save(folder,id+'.chat',{label});
    if(claim.label!==label)throw denied();
    await storeGrant(rooms,kind,binding,grant,audience);
    return {id};
  }
  async function run(id,path,method='GET',body){
    checkAddress(id,path);
    const record=await ref(id);
    if(!record || await getPrivate(join(rooms,id+'.revoked')))throw denied();
    // Replacing the pairing file cannot redirect a cached bearer to another
    // service or let a different connection use this participant's proof.
    const current=await pairingAudience(api,file,clientForToken);
    if(!sameAudience(record.audience,current))throw denied();
    const leaseFile=join(rooms,id+'.lease');
    async function renew(){
      const response=await api('/connector/conversations/renew','POST',{id,binding:record.binding});
      const lease=checkGrant(response,id);
      await save(rooms,id+'.lease',lease,true);
      return lease;
    }
    const transport=clientForToken??(token=>apiClient(record.audience.origin,token));
    const call=async lease=>(await transport(lease.token))(path,method,body);
    let lease=await getPrivate(leaseFile);
    if(!lease || Date.parse(lease.expiresAt)<=Date.now()){
      if(lease)await removePrivate(leaseFile);
      lease=await renew();
    }
    try{return await call(lease);}
    catch(error){
      if(error.status!==401)throw error;
      // The server clock is authoritative. An expired bearer can be renewed
      // once with this participant's own proof; never fall back to the pairing.
      await removePrivate(leaseFile);
      return call(await renew());
    }
  }
  async function list(kind){
    const files=await readdir(rooms).catch(error=>{if(error.code==='ENOENT')return [];throw error;});
    const revoked=new Set(files.filter(name=>name.endsWith('.revoked')).map(name=>name.slice(0,-8)));
    const entries=[];
    // Bound simultaneous file opens for long-lived chats with many proposals.
    for(const name of files){
      const id=name.slice(0,-5);
      if(!name.endsWith('.json') || !uuid.test(id) || revoked.has(id))continue;
      const entry=await getPrivate(join(rooms,name));
      if(entry && (!kind || entry.kind===kind))entries.push(entry);
    }
    return entries.sort((a,b)=>b.createdAt-a.createdAt || a.id.localeCompare(b.id)).map(entry=>entry.id);
  }
  async function revoke(id){
    const record=await ref(id);
    if(!record){
      if(await getPrivate(join(rooms,id+'.revoked')))return {revoked:true};
      throw denied();
    }
    if(!sameAudience(record.audience,await pairingAudience(api,file,clientForToken)))throw denied();
    await api('/connector/conversations/'+id,'DELETE',{binding:record.binding});
    await save(rooms,id+'.revoked',{revoked:true});
    await removePrivate(join(rooms,id+'.lease'));
    await removePrivate(join(rooms,id+'.json'));
    return {revoked:true};
  }
  // Retain the host-only context without including it in JSON or tool output.
  return Object.defineProperty({start,startPractice,bindIncoming,run,list,revoke},'namespace',{value:namespace});
}

export async function operatorChat(api,file,options){
  const namespace=await storedSecret(file+'.conversations','operator.json');
  return createChatBinding(api,file,namespace,options);
}

export async function receiveMeetingForWorker(api,file,id,options){
  // Background receipt handling has a per-room private namespace, independent
  // of any interactive chat claim. It never enrolls arbitrary generic requests.
  const audience=await pairingAudience(api,file,options?.clientForToken);
  const {binding,grant,offer}=await receiverGrant(api,file,id,'meeting');
  const namespace=derive(binding,'incoming-meeting-worker').toString('base64url');
  const chat=createChatBinding(api,file,namespace,options);
  const rooms=join(file+'.conversations','chats',hash(namespace),'rooms');
  await storeGrant(rooms,'meeting',binding,grant,audience);
  return {offer,run:chat.run};
}
