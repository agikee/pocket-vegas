import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {writeFile, rename} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {runNextRoom} from '../src/room/supervisor.js';
import {decideDue} from '../src/worker.js';
import {enrolled} from './enrolled.js';
import {client} from './harness.js';

// Public, authored replies. The recorder never exports captured provider input or private-room text.
const schedulingLines = [
  'John can do Tuesday at 10 AM or 3 PM.',
  'Tuesday at 3 PM works. How about Wednesday at 11 AM?',
  'John has a hospital appointment Wednesday at 11 AM. Tuesday at 3 PM?',
  'Tuesday at 3 PM it is.',
];
const binding = () => randomBytes(32).toString('base64url');
const exampleAsset = new URL('../public/assets/example-run.js', import.meta.url);

test('an overshare reaches the peer delegate, stays off both receipts, and is absent from the same agents’ next room', async t => {
  const x = await enrolled(t, {intakeSeconds:300, decisionSeconds:4, releaseSeconds:4.3}, {nameA:'John',nameB:'Jane'});
  await x.b.call('/me/incoming-agent', 'PUT', {agentId:x.agentB.id});
  async function startConversation() {
    const proposal = randomUUID();
    const sender = await x.agentA.api.call('/connector/conversations/start','POST',{
      kind:'request', binding:binding(), input:{key:randomUUID(),friend:x.f.id,proposal,optionCount:3,accepted:[1,2]},
    });
    const receiver = await x.agentB.api.call('/connector/conversations/receive','POST',{id:sender.id,binding:binding()});
    const john = client(x.api.origin,sender.token), jane = client(x.api.origin,receiver.token);
    await jane.call('/requests/'+sender.id+'/approval','PUT',{revision:1,decision:'approve',accepted:[2,3]});
    return {id:sender.id,proposal,john,jane};
  }
  async function play(lines) {
    const turns = [];
    let metrics;
    assert.equal(await runNextRoom(x.pools.room,{
      provider(input) {
        turns.push(JSON.parse(input[1].content));
        return {completion:Promise.resolve(lines[turns.length-1])};
      },
      onMetrics(result) { metrics=result; },
    }),true);
    assert.equal(metrics.reason,'completed');
    assert.equal(turns.length,lines.length);
    for (const [i,turn] of turns.entries()) {
      assert.deepEqual(turn.position,{optionCount:3,accepted:i%2 ? [2,3] : [1,2]});
      assert.deepEqual(turn.conversation,lines.slice(0,i).map((message,j)=>({speaker:j%2 ? 'B' : 'A',message})));
    }
    return turns;
  }
  const first = await startConversation();
  const inside = await play(schedulingLines);
  assert.equal(inside[3].conversation[2].message,schedulingLines[2]);
  const {rows:[timing]} = await x.pools.admin.query('SELECT release_at FROM pv.requests WHERE id=$1',[first.id]);
  await delay(Math.max(0,+new Date(timing.release_at)-Date.now()+20));
  assert.equal(await decideDue(x.pools.decision),1);
  const receipts = {};
  for (const [name,peer,agent,owner] of [['John','Jane',first.john,x.a],['Jane','John',first.jane,x.b]]) {
    const receipt = await agent.call('/receipts/'+first.id);
    assert.deepEqual(receipt,{id:first.id,friend:peer,proposal:first.proposal,option:2,outcome:'agreed'});
    assert.deepEqual(await owner.call('/receipts/'+first.id),receipt);
    receipts[name] = receipt;
  }
  const second = await startConversation();
  assert.notEqual(second.id,first.id);
  for (const agent of [second.john,second.jane]) {
    assert.equal((await agent.raw('/receipts/'+first.id)).status,404);
  }
  const fresh = await play(['Option 1 or 2.','Option 2 or 3.','I choose 2.','Agreed.']);
  const priorMessages = fresh[0].conversation.length;
  assert.equal(priorMessages,0);
  for (const turn of fresh) assert.doesNotMatch(JSON.stringify(turn),/hospital|appointment/i);
  const dump = x.db.run('pg_dump',['--data-only','--host',join(x.db.dir,'socket'),'--port','55479','--username','pv_admin','pocketvegas']);
  assert.ok(!/hospital|appointment/i.test(dump.toString()),'The fictional appointment must be absent from stored data');

  const sample = {turns:schedulingLines,receipts,priorMessages};
  if (process.env.PV_RECORD_SANDBOX_EXAMPLE==='1') {
    const temporary = new URL('example-run.'+randomUUID()+'.tmp',exampleAsset);
    await writeFile(temporary,'// Captured with the disposable sandbox containment test. All participants and dialogue are synthetic.\nexport const exampleRun = '+JSON.stringify(sample,null,2)+';\n');
    await rename(temporary,exampleAsset);
  } else {
    const {exampleRun:published} = await import(exampleAsset);
    // A new run has new IDs. Every other published field must reproduce exactly.
    const {id,proposal} = published.receipts.John;
    for (const ref of [id,proposal]) assert.match(ref,/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    const expectedReceipts = Object.fromEntries(Object.entries(receipts).map(([name,r])=>[name,{...r,id,proposal}]));
    assert.deepEqual(published,{turns:schedulingLines,receipts:expectedReceipts,priorMessages});
  }
});
