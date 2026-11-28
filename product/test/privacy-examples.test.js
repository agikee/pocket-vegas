import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {client} from './harness.js';
import {enrolled} from './enrolled.js';
import {runNextRoom} from '../src/room/supervisor.js';
import {decideDue} from '../src/worker.js';

const examples=[
  {question:'Pick a restaurant with Robin.', reason:'I need a step-free entrance because I am recovering from surgery.',
    options:['Terrace','Juniper','Courtyard'], left:[1,2],right:[2,3],choice:2, result:'Juniper'},
  {question:'Find a time to talk with Jane.', reason:'My 2 PM appointment is with an oncologist.',
    options:['Thursday at 4 PM','Friday at noon','Friday at 4 PM'],left:[1,3],right:[1,2],choice:1,result:'Thursday at 4 PM'},
  {question:'Choose a hotel with Alex.', reason:'My hours were cut, so my limit is $140.',
    options:['Lakeside','Westgate','Harbor Inn'],left:[2,3],right:[1,3],choice:3,result:'Harbor Inn'},
];
const bind=()=>randomBytes(32).toString('base64url');

test('restaurant, meeting and hotel disclosures stay within each room across repeated use of the same agents',async t=>{
  const x=await enrolled(t,{intakeSeconds:120,decisionSeconds:45,releaseSeconds:46});
  await x.b.call('/me/incoming-agent','PUT',{agentId:x.agentB.id});
  const markers=[],roomIds=[];
  for(const example of examples){
    const proposal=randomUUID(),marker=randomUUID();
    const sent=await x.agentA.api.call('/connector/conversations/start','POST',{
      kind:'request',binding:bind(),input:{key:randomUUID(),friend:x.f.id,proposal,optionCount:3,accepted:example.left}});
    const received=await x.agentB.api.call('/connector/conversations/receive','POST',{id:sent.id,binding:bind()});
    const a=client(x.api.origin,sent.token),b=client(x.api.origin,received.token);
    for(const reader of [a,b]){
      assert.deepEqual(await reader.call('/receipts'),[]);
      for(const prior of roomIds)assert.equal((await reader.raw('/receipts/'+prior)).status,404);
    }
    await b.call('/requests/'+sent.id+'/approval','PUT',{decision:'approve',revision:1,accepted:example.right});
    let turns=0,metrics,peerHeardIt=false;
    await runNextRoom(x.pools.room,{provider(input){
      const data=JSON.parse(input[1].content);
      assert.equal(data.conversation.length,turns);
      assert.ok(markers.every(m=>!input[1].content.includes(m)),'Previous disclosure reached this room');
      if(turns===1)peerHeardIt=data.conversation[0].message===example.reason+' '+marker;
      const reply=turns++===0?example.reason+' '+marker:'Option '+example.choice+' works.';
      return {completion:Promise.resolve(reply)};
    },onMetrics:m=>{metrics=m;}});
    assert.ok(peerHeardIt && metrics?.reason==='completed' && turns===4,'Expected a real four-turn guest with a synthetic overshare');
    assert.ok(!JSON.stringify(metrics).includes(marker),'Worker metrics contained private content');
    await x.pools.admin.query("UPDATE pv.requests SET cutoff=now()-interval '2 seconds',release_at=now()-interval '1 second' WHERE id=$1",[sent.id]);
    await decideDue(x.pools.decision);
    for(const [reader,peer] of [[x.a,x.ownerB],[a,x.ownerB],[x.b,x.ownerA],[b,x.ownerA]]){
      const receipt=await reader.call('/receipts/'+sent.id);
      assert.deepEqual(receipt,{id:sent.id,friend:peer.name,proposal,option:example.choice,outcome:'agreed'});
      assert.equal(example.options[receipt.option-1],example.result);
    }
    markers.push(marker);roomIds.push(sent.id);
  }
  const dump=x.db.run('pg_dump',['--data-only','-h',join(x.db.dir,'socket'),'-p','55479','-U','pv_admin','pocketvegas']).toString();
  const log=await readFile(join(x.db.dir,'postgres.log'),'utf8');
  for(const s of [...markers,...examples.map(e=>e.reason)]) assert.ok(!dump.includes(s)&&!log.includes(s),'Room dialogue reached persistent data or logs');
});
