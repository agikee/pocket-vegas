import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { cluster,service,client } from './harness.js';
import {row,transaction} from '../src/db.js';
import {startRequest} from '../src/requests.js';
import {startMeeting} from '../src/meetings.js';

// Simulate a request already admitted before the scoped-credential upgrade.
// The normal HTTP service has no test mode or endpoint for making these rows.
export function seedLegacy(pool,agentId,kind,input,timing){
  return transaction(pool,async db=>{
    const agent=await row(db,'SELECT * FROM pv.agents WHERE id=$1',[agentId]);
    const admit=kind==='meeting'?startMeeting:startRequest;
    return admit(db,{agent,owner:agent.owner_id},input,timing);
  });
}

export async function enrolled(t,timing={intakeSeconds:3600,decisionSeconds:4,releaseSeconds:4.4},{nameA='Aster Finch',nameB='Robin Reed'}={}){
  const db=await cluster(t);
  const pools=Object.fromEntries(['api','decision','room','admin'].map(role=>[role,db.pool(role)]));
  const api=await service(t,pools.api,null,{timing});
  const marker='private-'+randomUUID();
  const a=client(api.origin),b=client(api.origin),third=client(api.origin);
  const ownerA=await a.signup(nameA),ownerB=await b.signup(nameB);await third.signup('Third account');
  const enroll=async(c,k)=>{
    const pending=await c.call('/agents','POST',{name:'Assistant '+k,scopes:['friends','requests','receipts']});
    const pair=await c.call('/pair','POST',{code:pending.pairingCode});return {id:pending.id,api:client(api.origin,pair.token)};
  };
  const agentA=await enroll(a,'A'),agentB=await enroll(b,'B');
  const f=await a.call('/friends','POST',{shareCode:ownerB.shareCode});
  await b.call('/friends/'+f.id,'PUT',{decision:'accepted',revision:1});
  const acl='/friends/'+f.id+'/access';
  await b.call(acl,'PUT',{...(await b.call(acl)).outgoing,invite:true});
  const proposal={friend:f.id,proposal:randomUUID(),optionCount:3,accepted:[2,3]};
  const propose=async(changes={})=>{
    const terms={key:randomUUID(),...proposal,...changes};
    const result=await seedLegacy(pools.api,agentA.id,'request',terms,timing);return {id:result.id,terms};
  };
  const approve=(id,accepted=[1,2])=>agentB.api.call('/requests/'+id+'/approval','PUT',{revision:1,accepted,decision:'approve'});
  return {db,api,timing,pools,marker,a,b,third,agentA,agentB,f,acl,ownerA,ownerB,propose,approve,proposal};

}


// Both the live and scripted qualification runs use the same release contract.
// Report the failed surface without copying a private value into test output.
export async function assertReleasedAgreement(fixture,id){
  const {a,b,agentA,agentB,ownerA,ownerB,proposal,third}=fixture;
  const receipt={id,proposal:proposal.proposal,option:2,outcome:'agreed'};
  for(const [owner,agent,peer] of [[a,agentA,ownerB],[b,agentB,ownerA]]){
    const expected={...receipt,friend:peer.name};
    const [desk,chat,lookup]=await Promise.all([
      owner.call('/receipts'),agent.api.call('/receipts'),agent.api.call('/receipts/'+id)
    ]);
    assert.ok(isDeepStrictEqual(desk,[expected]),'Owner received the authorized receipt fields');
    assert.ok(isDeepStrictEqual(chat,[expected]),'Original agent received the same fields');
    assert.ok(isDeepStrictEqual(lookup,expected),'Stable receipt lookup matched');
  }
  assert.equal((await third.raw('/receipts/'+id)).status,404);
  assert.equal((await third.call('/receipts')).length,0);
}
