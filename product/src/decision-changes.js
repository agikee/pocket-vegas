import { createHash } from 'node:crypto';
import { ensure,fields } from './input.js';
import { requests } from './requests.js';

// The client keeps the ordered fingerprints from its previous authorized view.
// Always compute today's visible projection, including expiry and timed release.
function delta(rows, previous){
  const positions=new Map(previous.map((tag,index)=>[tag,index]));
  const changed=[];
  const order=rows.map(row=>{
    const tag=createHash('sha256').update(JSON.stringify(row)).digest('hex').slice(0,32);
    if(positions.has(tag))return positions.get(tag);
    changed.push({tag,row});
    return -changed.length;
  });
  if(order.length===previous.length&&order.every((position,i)=>position===i))return null;
  return {order,changed};
}
export async function decisionChanges(db,actor,body){
  fields(body,['requests','receipts']);
  for(const tags of [body.requests,body.receipts]){
    ensure(Array.isArray(tags)&&tags.length<=100&&tags.every(t=>typeof t==='string'&&/^[0-9a-f]{32}$/.test(t)));
  }
  const changes={};
  for(const name of ['requests','receipts']){
    const rows=await requests(db,actor,'GET','/'+name);
    // Only annotate the console's read model. The released receipt API and
    // agent delivery journal keep their fixed five-field contract.
    if(!actor.agent && rows.length){
      const routes=await db.query('SELECT request_id FROM pv.meeting_routes WHERE request_id=ANY($1::uuid[])',
        [rows.map(r=>r.id)]);
      const meetings=new Set(routes.rows.map(r=>r.request_id));
      for(const r of rows)if(meetings.has(r.id))r.kind='meeting';
    }
    changes[name]=delta(rows,body[name]);
  }
  return changes;
}
