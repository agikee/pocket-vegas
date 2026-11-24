// Original-agent credentials, proposals, and provider results stay in this host.
import {createHash, randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {isAbsolute, join} from 'node:path';
import {link, mkdir, open, readFile, readdir, rename, stat, unlink} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {newMeetingKey, openSlot, sealSlot} from './meeting-privacy.js';
import {resolveSlot} from './meeting-slot.js';

async function getPrivate(file) {
  try {
    if ((await stat(file)).mode & 0o077) throw Error('Meeting settings and records must be private (chmod 600).');
    return JSON.parse(await readFile(file,'utf8'));
  } catch (e) {if (e.code === 'ENOENT') return null;throw e;}
}

// Publish complete private files. Parallel workers see the same winner; a
// crash cannot replace a valid private key or invitation with a partial file.
async function save(dir,name,value,replace=false) {
  await mkdir(dir,{recursive:true,mode:0o700});
  const target=join(dir,name), tmp=join(dir,randomUUID()+'.tmp');
  const handle=await open(tmp,'wx',0o600);
  try {
    await handle.writeFile(JSON.stringify(value)+'\n');
    await handle.sync();await handle.close();
    if (replace) await rename(tmp,target);
    else {
      try {await link(tmp,target);} catch (e) {if (e.code!=='EEXIST') throw e;}
    }
    const directory=await open(dir,'r');
    try {await directory.sync();} finally {await directory.close();}
    return await getPrivate(target);
  } finally {
    await handle.close();
    await unlink(tmp).catch(e=>{if(e.code!=='ENOENT')throw e;});
  }
}
function validateConfig(profile) {
  if (!profile || typeof profile.timeZone!=='string' || !Number.isInteger(profile.durationMinutes) ||
      profile.durationMinutes<1 || profile.durationMinutes>1440 || !profile.adapter ||
      typeof profile.adapter.command!=='string' || !isAbsolute(profile.adapter.command) ||
      !Array.isArray(profile.adapter.args) || !profile.adapter.args.every(a=>typeof a==='string'))
    throw Error('Meeting settings require a time zone, preferred duration and an absolute adapter command with args.');
  new Intl.DateTimeFormat('en',{timeZone:profile.timeZone}).format();
  return profile;
}
function runAdapter(adapter, input) {
  return new Promise((resolve,reject)=>{
    const child=execFile(adapter.command,adapter.args,{timeout:15000,maxBuffer:32768,killSignal:'SIGKILL'},(error,stdout)=>{
      if(error) return reject(Error('The owner’s private provider is unavailable.'));
      try {resolve(JSON.parse(stdout));} catch {reject(Error('The private provider returned an invalid result.'));}
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify(input)+'\n');
  });
}
async function availability(config,slot,peer) {
  const result=await runAdapter(config.adapter,{op:'availability',slot,peer});
  if(typeof result?.available!=='boolean') throw Error('Private availability has not been confirmed.');
  return result.available;
}
async function activeKey(base) {
  return await getPrivate(join(base,'key.json')) ?? await save(base,'key.json',newMeetingKey());
}

export function meetingHost(api,file) {
  const base=file+'.meetings', active=join(base,'active'), records=join(base,'records');
  const profile=()=>getPrivate(join(base,'profile.json'));
  let polling;
  async function configure(path) {
    const config=validateConfig(await getPrivate(path));
    const key=await activeKey(base);
    await api('/meetings/key','PUT',{publicKey:key.publicKey});
    await save(base,'profile.json',config,true);
    return {configured:true,timeZone:config.timeZone,durationMinutes:config.durationMinutes};
  }
  async function confirm(create,stem) {
    const file=join(records,stem+'.submitted');
    const saved=await getPrivate(file);
    if(saved) return saved.id;
    let id;
    try {
      if(!create.routeVersion) throw Object.assign(Error('meeting_route_changed'),{status:409});
      ({id}=await api('/meetings','POST',{key:create.proposal,friend:create.peer.id,
        recipientAgent:create.recipientAgent,routeVersion:create.routeVersion,envelope:create.envelope}));
    } catch(error) {
      if([403,404,409].includes(error.status)) {
        await save(records,stem+'.rejected',{reason:'admission_denied'});
        await removeActive(stem);
      }
      throw error;
    }
    await save(records,stem+'.submitted',{id});
    return id;
  }
  function removeActive(stem){
    return unlink(join(active,stem+'.json')).catch(error=>{if(error.code!=='ENOENT')throw error;});
  }
  async function schedule({person,when,durationMinutes}) {
    const config=await profile();
    if(!config) return {status:'setup_required',message:'Connect your private availability and booking provider on this agent.'};
    const {matches}=await api('/friends/resolve','POST',{query:person.trim()});
    if(matches.length!==1)return {status:matches.length?'choose_friend':'friend_not_found',matches:matches.map(({name,handle})=>({name,handle}))};
    const peer=matches[0];
    let slot;
    try{slot=resolveSlot(when,config.timeZone,durationMinutes??config.durationMinutes);}
    catch(error){return {status:'clarify_time',message:error.message};}
    let stem=createHash('sha256').update(JSON.stringify([peer.id,slot.start,slot.durationMinutes])).digest('hex');
    // A definitive admission denial finishes this draft. Only a fresh, explicit
    // owner command may start another generation, under freshly read authority.
    while(await getPrivate(join(records,stem+'.rejected')))
      stem=createHash('sha256').update(stem).digest('hex');
    let record=await getPrivate(join(records,stem+'.json'));
    if(!record){
      if(!await availability(config,slot,peer))return {status:'declined',reason:'sender_unavailable',friend:peer.name,slot};
      const {recipientAgent,publicKey,routeVersion}=await api('/meetings/route/'+peer.id);
      const proposal=randomUUID(), binding={proposal,friend:peer.id,recipientAgent};
      record=await save(records,stem+'.json',{peer,slot,proposal,recipientAgent,routeVersion,envelope:sealSlot(slot,publicKey,binding)});
    }
    await save(active,stem+'.json',{stem});
    const id=await confirm(record,stem);
    const status=await api('/meetings/'+id);
    return {id,friend:peer.name,slot:record.slot,timeZone:config.timeZone,status:status.status};
  }
  async function inbox(config) {
    const incoming=await api('/meetings/inbox');
    if(!incoming.length)return;
    const key=await activeKey(base);
    for(const item of incoming){
      try{
        const slot=openSlot(item.envelope,key.privateKey,item);
        // Do not proceed on unknown/error provider results, stale offers or malformed inputs.
        const available=Date.parse(slot.start)>Date.now() && await availability(config,slot,{id:item.friend});
        await api('/meetings/'+item.id+'/answer','PUT',{available});
      }catch(error){if(error.status===401)throw error;}
    }
  }
  async function reconcile(config,stem) {
    if(await getPrivate(join(records,stem+'.rejected')))return removeActive(stem);
    const record=await getPrivate(join(records,stem+'.json'));
    if(!record)return;
    const id=await confirm(record,stem), path='/meetings/'+id;
    const {status}=await api(path);
    if(status==='agreed'){
      const authorization=await api(path+'/book','POST',{});
      if(authorization.authorized!==true || authorization.key!==id) return;
      let booked=await getPrivate(join(records,stem+'.booked'));
      if(!booked){
        const op=Date.parse(record.slot.start)>Date.now()?'book':'lookup_booking';
        const confirmation=await runAdapter(config.adapter,{op,key:id,slot:record.slot,peer:record.peer});
        if(confirmation?.confirmed!==true || typeof confirmation.eventId!=='string' ||
            !confirmation.eventId.trim() || confirmation.eventId.length>2048) return;
        booked=await save(records,stem+'.booked',{eventId:confirmation.eventId});
      }
      await api(path+'/book','PUT',{confirmed:true});
    } else if(!['booked','declined','withdrawn','expired','unavailable'].includes(status))return;
    await removeActive(stem);
  }
  async function outgoing(config) {
    const entries=await readdir(active).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
    for(const name of entries){
      if(!/^[a-f0-9]{64}\.json$/.test(name))continue;
      const stem=name.slice(0,-5);
      try{await reconcile(config,stem);}
      catch(error){if(error.status===401)throw error;}
    }
  }
  async function tick() {
    if(!polling)polling=(async()=>{
      const config=await profile();
      if(config){
        const jobs=await Promise.allSettled([inbox(config),outgoing(config)]);
        for(const result of jobs)if(result.status==='rejected')throw result.reason;
      }
    })().finally(()=>{polling=undefined;});
    return polling;
  }
  return {configure,schedule,status:args=>meetingStatus(api,args),tick};
}

export async function meetingStatus(api,{person,id,waitSeconds=0}={}) {
  let friendId;
  if(person){
    const {matches}=await api('/friends/resolve','POST',{query:person.trim()});
    if(matches.length!==1)return {status:matches.length?'choose_friend':'friend_not_found',matches:matches.map(({name,handle})=>({name,handle}))};
    friendId=matches[0].id;
  }
  const deadline=Date.now()+Math.min(20,Math.max(0,waitSeconds))*1000;
  for(;;){
    const meetings=id?[await api('/meetings/'+id)]:await api('/meetings');
    const items=meetings.filter(item=>!friendId||item.friendId===friendId);
    if(Date.now()>=deadline || !items.length || items.every(item=>!['pending','deciding','agreed'].includes(item.status)))
      return id?items[0]??{status:'unavailable'}:items;
    await delay(Math.min(750,deadline-Date.now()));
  }
}

export function parseMeetingSentence(sentence) {
  const match=/^schedule\s+(?:a\s+)?meeting\s+(?:for\s+)?(.+?)\s+with\s+(.+?)[.!?]?$/i.exec(sentence.trim());
  if(!match)throw Error('Use “Schedule a meeting for tomorrow at 3 PM with Robin.”');
  return {when:match[1],person:match[2]};
}
