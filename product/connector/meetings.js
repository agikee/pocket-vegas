// Original-agent credentials, proposals, and provider results stay in this host.
import {deliverProfiles} from './profile.js';
import {createHash, randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {isAbsolute, join} from 'node:path';
import {readdir,unlink} from 'node:fs/promises';
import {getPrivate,save} from './private-record.js';
import {createChatBinding,operatorChat,receiveMeetingForWorker} from './conversation.js';
import {setTimeout as delay} from 'node:timers/promises';
import {newMeetingKey, openSlot, sealSlot} from './meeting-privacy.js';
import {dinnerSlots,sendOpening} from './dinner.js';
import {resolveSlot} from './meeting-slot.js';
import {meetingAdvice} from '../public/assets/decision-help.js';

function validateConfig(profile) {
  if (!profile || typeof profile.timeZone!=='string' || !Number.isInteger(profile.durationMinutes) ||
      profile.durationMinutes<1 || profile.durationMinutes>1440 || !profile.adapter ||
      typeof profile.adapter.command!=='string' || !isAbsolute(profile.adapter.command) ||
      !Array.isArray(profile.adapter.args) || !profile.adapter.args.every(a=>typeof a==='string'))
    throw Error('Meeting settings require a time zone, preferred duration and an absolute adapter command with args.');
  new Intl.DateTimeFormat('en',{timeZone:profile.timeZone}).format();
  if(profile.shareRoomOpening!==undefined && typeof profile.shareRoomOpening!=='boolean')throw Error('Invalid room opening preference.');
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
function withNextStep(result,findTime=false){
  const next=meetingAdvice(result?.status,findTime);
  return next?{...result,next}:result;
}
async function activeKey(base) {
  return await getPrivate(join(base,'key.json')) ?? await save(base,'key.json',newMeetingKey());
}

export function meetingHost(api,file,{chat,clientForToken}={}) {
  const base=file+'.meetings', active=join(base,'active'), records=join(base,'records');
  const profile=()=>getPrivate(join(base,'profile.json'));
  const options={clientForToken};
  const recordChat=record=>record.chatNamespace
    ? createChatBinding(api,file,record.chatNamespace,options):null;
  const openings=new Map();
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
      const input={key:create.proposal,friend:create.peer.id,recipientAgent:create.recipientAgent,
        routeVersion:create.routeVersion,envelope:create.envelope};
      if(create.slots)Object.assign(input,{timeOptions:create.slots.length,accepted:create.accepted});
      const room=recordChat(create);
      // Older local journals contain paired legacy requests. They continue on
      // their original protocol; every new draft below has its own chat scope.
      ({id}=room?await room.start('meeting',input):await api('/meetings','POST',input));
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
  async function schedule({person,when,durationMinutes,findTime=false}) {
    const config=await profile();
    if(!config) return {status:'setup_required',message:'Connect your private availability and booking provider on this agent.'};
    const {matches}=await api('/friends/resolve','POST',{query:person.trim()});
    if(matches.length!==1)return friendChoice(matches);
    const peer=matches[0];
    let slot,slots;
    const duration=durationMinutes??config.durationMinutes;
    try{
      if(findTime)slots=dinnerSlots(when,config,duration);
      else slot=resolveSlot(when,config.timeZone,duration);
    }
    catch(error){return {status:'clarify_time',message:error.message};}
    const room=chat??await operatorChat(api,file,options);
    let stem=createHash('sha256').update(JSON.stringify([room.namespace,peer.id,...(findTime?['dinner',slots]:[slot.start,slot.durationMinutes])])).digest('hex');
    // A definitive admission denial finishes this draft. Only a fresh, explicit
    // owner command may start another generation, under freshly read authority.
    while(await getPrivate(join(records,stem+'.rejected')))
      stem=createHash('sha256').update(stem).digest('hex');
    let record=await getPrivate(join(records,stem+'.json'));
    if(!record){
      let accepted;
      try{
        if(findTime){
          accepted=[];
          for(const [i,candidate] of slots.entries())if(await availability(config,candidate,peer))accepted.push(i+1);
          if(!accepted.length)return {status:'declined',reason:'sender_unavailable',friend:peer.name,next:'None of the proposed times work for you. Would you like to try another day?'};
        }else if(!await availability(config,slot,peer))return {status:'declined',reason:'sender_unavailable',friend:peer.name,slot,next:'That time doesn’t work for you. Would you like to suggest another?'};
      }catch{
        return {status:'source_unavailable',next:'Your agent couldn’t check your availability. Reconnect your availability source to this agent, then try again.'};
      }
      const {recipientAgent,publicKey,routeVersion}=await api('/meetings/route/'+peer.id);
      const proposal=randomUUID(), binding={proposal,friend:peer.id,recipientAgent};
      record=await save(records,stem+'.json',{chatNamespace:room.namespace,peer,...(findTime?{slots,accepted}:{slot}),proposal,recipientAgent,routeVersion,envelope:sealSlot(findTime?{slots}:slot,publicKey,binding)});
    }
    await save(active,stem+'.json',{stem});
    const id=await confirm(record,stem);
    if(record.slots){
      await save(join(base,'times'),id+'.json',{slots:record.slots});
      return status({id});
    }
    const result=await room.run(id,'/meetings/'+id);
    return withNextStep({id,friend:peer.name,slot:record.slot,timeZone:config.timeZone,status:result.status});
  }
  async function answerOffer(config,key,item,send){
    const slot=openSlot(item.envelope,key.privateKey,item);
    if(slot.slots){
      const selected=await getPrivate(join(base,'receiving-chat.json'));
      const receiving=selected?createChatBinding(api,file,selected.namespace,options):await operatorChat(api,file,options);
      await receiving.bindIncoming(item.id,'meeting');
      await save(join(base,'times'),item.id+'.json',{slots:slot.slots});
      const accepted=[];
      let opening;
      for(const [i,candidate] of slot.slots.entries()){
        if(Date.parse(candidate.start)<=Date.now())continue;
        const result=await runAdapter(config.adapter,{op:'availability',slot:candidate,peer:{id:item.friend}});
        if(typeof result?.available!=='boolean')throw Error('Private availability has not been confirmed.');
        if(result.available)accepted.push(i+1);
        if(item.allowOpening===true && config.shareRoomOpening===true && !opening && typeof result.roomOpening==='string' &&
            result.roomOpening.trim() && Buffer.byteLength(result.roomOpening)<=512)opening=result.roomOpening;
      }
      const share=Boolean(opening) && openings.size<64;
      await send(item.id,'/meetings/'+item.id+'/answer','PUT',{accepted,opening:share});
      if(share)openings.set(item.id,{send,text:opening,until:Date.now()+65000});
      return;
    }
    // Unknown availability never becomes an approval. The source stays here.
    const available=Date.parse(slot.start)>Date.now() && await availability(config,slot,{id:item.friend});
    await send(item.id,'/meetings/'+item.id+'/answer','PUT',{available});
  }
  async function inbox(config,scoped) {
    const incoming=scoped?await api('/connector/conversations/inbox'):await api('/meetings/inbox');
    if(!incoming.length)return false;
    const key=await activeKey(base);
    for(const item of incoming){
      try{
        if(scoped){
          if(item.kind!=='meeting')continue;
          const {offer,run}=await receiveMeetingForWorker(api,file,item.id,options);
          if(offer && offer.id===item.id)await answerOffer(config,key,offer,run);
        }else await answerOffer(config,key,item,(_id,...args)=>api(...args));
      }catch(error){if(error.status===401)throw error;}
    }
    return incoming.some(item=>!scoped || item.kind==='meeting');
  }
  async function reconcile(config,stem) {
    if(await getPrivate(join(records,stem+'.rejected')))return removeActive(stem);
    const record=await getPrivate(join(records,stem+'.json'));
    if(!record)return;
    const id=await confirm(record,stem), path='/meetings/'+id;
    const room=recordChat(record);
    const call=(...args)=>room?room.run(id,...args):api(...args);
    const {status}=await call(path);
    if(record.slots){
      if(!['pending','deciding'].includes(status))await removeActive(stem);
      return;
    }
    if(status==='agreed'){
      const authorization=await call(path+'/book','POST',{});
      if(authorization.authorized!==true || authorization.key!==id) return;
      let booked=await getPrivate(join(records,stem+'.booked'));
      if(!booked){
        const op=Date.parse(record.slot.start)>Date.now()?'book':'lookup_booking';
        const confirmation=await runAdapter(config.adapter,{op,key:id,slot:record.slot,peer:record.peer});
        if(confirmation?.confirmed!==true || typeof confirmation.eventId!=='string' ||
            !confirmation.eventId.trim() || confirmation.eventId.length>2048) return;
        booked=await save(records,stem+'.booked',{eventId:confirmation.eventId});
      }
      await call(path+'/book','PUT',{confirmed:true});
    } else if(!['booked','declined','withdrawn','expired','unavailable'].includes(status))return;
    await removeActive(stem);
  }
  async function outgoing(config) {
    const entries=await readdir(active).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
    for(const name of entries){
      if(!/^[a-f0-9]{64}\.json$/.test(name))continue;
      const stem=name.slice(0,-5);
      try{await reconcile(config,stem);}
      catch(error){
        if(error.status===401)throw error;
        if([403,404,410].includes(error.status))await removeActive(stem);
      }
    }
    return entries.length>0;
  }
  async function tick() {
    if(!polling)polling=(async()=>{
      const profiles=await deliverProfiles(api,file).catch(error=>{
        if(error.status===401)throw error;
        return 0;
      });
      const config=await profile();
      if(config){
        const jobs=await Promise.allSettled([inbox(config,true),inbox(config,false),outgoing(config)]);
        await Promise.all([...openings].map(async ([id,entry])=>{
          if(config.shareRoomOpening!==true || Date.now()>=entry.until){openings.delete(id);return;}
          try{if(await sendOpening(id,entry.send,entry.text))openings.delete(id);}
          catch(error){if([401,403,404,409,410].includes(error.status))openings.delete(id);}
        }));
        for(const result of jobs)if(result.status==='rejected')throw result.reason;
        return profiles>0 || openings.size>0 || jobs.some(result=>result.value===true);
      }
      return profiles>0;
    })().finally(()=>{polling=undefined;});
    return polling;
  }
  async function status(args){
    const scope=chat??await operatorChat(api,file,options);
    const value=await meetingStatus(api,args,scope,!chat);
    const describe=async item=>{
      if(!item?.findTime)return withNextStep(item);
      const result={id:item.id,friend:item.friend,status:item.status};
      if(item.status==='agreed'){
        const receipt=await scope.run(item.id,'/receipts/'+item.id);
        const mapping=await getPrivate(join(base,'times',item.id+'.json'));
        const slot=mapping?.slots[receipt.option-1];
        const timeZone=(await profile())?.timeZone;
        if(!slot || !timeZone || receipt.outcome!=='agreed')return withNextStep({...result,status:'time_unavailable'},true);
        return {...result,slot,timeZone,localTime:new Intl.DateTimeFormat('en-US',{timeZone,dateStyle:'full',
          timeStyle:'long'}).format(new Date(slot.start))};
      }
      return withNextStep(result,true);
    };
    return Array.isArray(value)?Promise.all(value.map(describe)):describe(value);
  }
  async function receiveDinners(){
    if(!chat)throw Error('Select a dedicated receiving chat.');
    await save(base,'receiving-chat.json',{namespace:chat.namespace},true);
  }
  return {configure,schedule,status,tick,receiveDinners};
}

export async function meetingStatus(api,{person,id,waitSeconds=0}={},chat,includeLegacy=false) {
  let friendId;
  if(person){
    const {matches}=await api('/friends/resolve','POST',{query:person.trim()});
    if(matches.length!==1)return friendChoice(matches);
    friendId=matches[0].id;
  }
  const deadline=Date.now()+Math.min(20,Math.max(0,waitSeconds))*1000;
  for(;;){
    let meetings;
    if(chat && !id){
      const ids=await chat.list('meeting');
      const rows=await Promise.all(ids.slice(0,100).map(async key=>{
        try{return await chat.run(key,'/meetings/'+key);}
        catch(error){if([403,404,410].includes(error.status))return null;throw error;}
      }));
      meetings=rows.filter(Boolean);
      if(includeLegacy)meetings.push(...await api('/meetings'));
    }else if(id){
      const scoped=chat && (!includeLegacy || (await chat.list('meeting')).includes(id));
      meetings=[scoped?await chat.run(id,'/meetings/'+id):await api('/meetings/'+id)];
    }else {
      // Paired legacy history is available only to the trusted operator path.
      meetings=await api('/meetings');
    }
    const items=meetings.filter(item=>!friendId||item.friendId===friendId);
    if(Date.now()>=deadline || !items.length || items.every(item=>item.findTime ? !['pending','deciding'].includes(item.status) : !['pending','deciding','agreed'].includes(item.status)))
      return id?items[0]??{status:'unavailable'}:items;
    await delay(Math.min(750,deadline-Date.now()));
  }
}

function friendChoice(matches){
  return {status:matches.length?'choose_friend':'friend_not_found',matches:matches.map(({name,handle})=>({name,handle})),
    next:matches.length?'Which friend did you mean? Choose their @handle.':'Check the person’s @handle in Friends.'};
}

export function parseMeetingSentence(sentence) {
  const dinner=/^find a time for dinner with (.+?) (today|tomorrow|\d{4}-\d\d-\d\d)[.!?]?$/i.exec(sentence.trim());
  if(dinner)return {person:dinner[1],when:dinner[2],findTime:true};
  const match=/^schedule\s+(?:a\s+)?meeting\s+(?:for\s+)?(.+?)\s+with\s+(.+?)[.!?]?$/i.exec(sentence.trim());
  if(!match)throw Error('Use “Schedule a meeting for tomorrow at 3 PM with Robin.”');
  return {when:match[1],person:match[2]};
}
