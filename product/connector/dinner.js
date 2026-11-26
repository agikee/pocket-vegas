// Resolve the owner's proposed dinner times locally. Only the selected time
// is shown after the conversation-scoped receipt has been released.
import {sealOpening} from './meeting-privacy.js';
import {resolveSlot} from './meeting-slot.js';

export function dinnerSlots(day, config, duration) {
  if(!/^(tomorrow|today|\d{4}-\d\d-\d\d)$/i.test(day))
    throw Error('Choose a dinner date, such as tomorrow.');
  const times=config.dinnerTimes ?? ['18:00','19:00','20:00'];
  if(!Array.isArray(times) || times.length<1 || times.length>6 || new Set(times).size!==times.length ||
     !times.every(time=>typeof time==='string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)))
    throw Error('Choose one to six distinct local dinner times in HH:mm format.');
  const slots=[];
  for(const time of times){
    try{slots.push(resolveSlot(day+' at '+time,config.timeZone,duration));}
    catch(error){if(error.message!=='Choose a future start time.')throw error;}
  }
  if(!slots.length)throw Error('Choose a date with a future dinner time.');
  return slots;
}

export async function sendOpening(id,run,text) {
  const path='/meetings/'+id+'/opening';
  const {publicKey}=await run(id,path);
  if(!publicKey)return false;
  await run(id,path,'POST',{envelope:sealOpening(text,publicKey,id)});
  return true;
}
