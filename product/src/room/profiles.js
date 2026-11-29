import {newMeetingKey,openProfile} from '../../connector/meeting-privacy.js';
import {validateProfileCopy} from '../../connector/profile.js';

// Wait only for explicitly configured fields. Refilter the decrypted payload
// against this seat's original allowlist before initializing either delegate.
export async function receiveProfiles(db,job,policies,signal,remaining){
  const result={};
  const waiting=new Map(policies.filter(p=>p.fields.some(k=>k!=='room_opening')).map(p=>[p.side,p.fields]));
  if(!waiting.size||signal.aborted)return result;
  const key=newMeetingKey(),channel='pv_profile_'+job.id.replaceAll('-','');
  const {promise,resolve}=Promise.withResolvers();
  const message=event=>{
    if(event.channel!==channel)return;
    try{
      const [side,box]=JSON.parse(event.payload);
      if(!waiting.has(side))return;
      const value=openProfile(box,key.privateKey,job.id,side);
      if(!value || Array.isArray(value)||typeof value!=='object')return;
      result[side]=validateProfileCopy(value,waiting.get(side));
      waiting.delete(side);
      if(!waiting.size)resolve();
    }catch{/* An invalid envelope supplies no private fields. */}
  };
  const stop=()=>resolve();
  db.on('notification',message);signal.addEventListener('abort',stop,{once:true});
  const timer=setTimeout(stop,Math.max(0,Math.min(18000,remaining-1200)));
  try{
    await db.query('LISTEN '+channel);
    await db.query('SELECT pv.profile_key($1,$2,$3)',[job.id,job.claim,key.publicKey]);
    if(!signal.aborted)await promise;
  }finally{
    clearTimeout(timer);db.removeListener('notification',message);signal.removeEventListener('abort',stop);
    try{await db.query('SELECT pv.profile_key($1,$2,NULL)',[job.id,job.claim]);}
    finally{await db.query('UNLISTEN '+channel);}
  }
  return result;
}
