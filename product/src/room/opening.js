// The host encrypts its delegate's opening line to this job's in-memory key.
// PostgreSQL transports opaque bytes. No table holds a copy of the line.
import {newMeetingKey,openOpening} from '../../connector/meeting-privacy.js';

export async function receiveOpening(db,job,signal,remaining) {
  if(!job.expects_opening || signal.aborted)return;
  const channel='pv_dinner_'+job.id.replaceAll('-','');
  const key=newMeetingKey();
  let finish;
  const received=new Promise(resolve=>{finish=resolve;});
  const stop=()=>finish(undefined);
  const message=event=>{
    if(event.channel!==channel)return;
    try{finish(openOpening(event.payload,key.privateKey,job.id));}catch{/* Ignore invalid envelopes. */}
  };
  db.on('notification',message);
  signal.addEventListener('abort',stop,{once:true});
  const timer=setTimeout(stop,Math.max(0,Math.min(5000,remaining-1000)));
  try{
    await db.query('LISTEN '+channel);
    const result=await db.query('SELECT pv.prepare_opening($1,$2,$3) AS ready',[job.id,job.claim,key.publicKey]);
    if(!result.rows[0]?.ready || signal.aborted)return;
    return await received;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort',stop);
    db.removeListener('notification',message);
    try{await db.query('SELECT pv.prepare_opening($1,$2,NULL)',[job.id,job.claim]);}
    finally{await db.query('UNLISTEN '+channel);}
  }
}
