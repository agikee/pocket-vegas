import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {client,cluster,service} from './harness.js';
import {agentApi,linkDevice} from '../connector/client.js';
import {createChatBinding} from '../connector/conversation.js';
import {practiceDecision} from '../connector/practice.js';
import {runNextRoom} from '../src/room/supervisor.js';
import {decideDue} from '../src/worker.js';

const secret=()=>randomBytes(32).toString('base64url');

test('a person reaches a real scripted decision in one chat without a second login or private source',async t=>{
  const db=await cluster(t);
  const api=db.pool('api'),worker=db.pool('room'),decision=db.pool('decision'),admin=db.pool('admin');
  const apiServer=await service(t,api,null,{timing:{intakeSeconds:3600,decisionSeconds:4,releaseSeconds:4.1}});
  const origin=apiServer.origin;
  async function participant(name,host='codex'){
    const browser=client(origin),owner=await browser.signup(name);
    const agent=await browser.call('/agents','POST',{host,name,scopes:['friends','requests','receipts']});
    const file=join(db.dir,agent.id+'.json');
    await linkDevice(origin,agent.pairingCode,file);
    const api=await agentApi(file);
    return {owner,browser,api,chat:()=>createChatBinding(api,file,secret())};
  }
  const person=await participant('John');
  const chat=person.chat(),otherChat=person.chat();
  await assert.rejects(person.api('/connector/practice','POST',{key:randomUUID(),binding:secret(),opening:'arbitrary'}),{status:400});
  assert.equal((await person.browser.raw('/connector/practice','POST',{key:randomUUID(),binding:secret()})).status,403);
  const [[first,retry],second]=await Promise.all([
    Promise.all([chat.startPractice(),chat.startPractice()]),otherChat.startPractice()
  ]);
  assert.equal(first.id,retry.id);assert.notEqual(first.id,second.id);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM pv.owners WHERE practice_for IS NOT NULL')).rows[0].n,1);
  assert.deepEqual(await person.browser.call('/friends'),[]);
  const {rows:[peer]}=await admin.query('SELECT * FROM pv.owners WHERE practice_for=$1',[person.owner.id]);
  assert.equal(peer.password_hash,null);assert.equal(peer.google_subject,null);
  const other=await participant('Jane','claude-code');
  assert.equal((await other.browser.raw('/people/lookup','POST',{handle:peer.handle})).status,404);
  assert.equal((await other.browser.raw('/friends','POST',{shareCode:peer.share_code})).status,404);
  assert.deepEqual(await other.browser.call('/receipts'),[]);
  const otherRun=await other.chat().startPractice();
  assert.notEqual(otherRun.id,first.id);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM pv.owners WHERE practice_for IS NOT NULL')).rows[0].n,2);
  const {rows:[r]}=await admin.query('SELECT * FROM pv.requests WHERE id=$1',[first.id]);
  assert.equal((await person.browser.raw('/friends/'+r.friend+'/profile')).status,404);
  assert.equal((await person.browser.raw('/friends/'+r.friend+'/profile','PUT',{fields:['name'],dailyLimit:10,revision:1})).status,404);
  await assert.rejects(person.api('/connector/conversations/start','POST',{kind:'request',binding:secret(),
    input:{key:randomUUID(),friend:r.friend,proposal:randomUUID(),accepted:[1],optionCount:1}}),{status:404});
  await assert.rejects(otherChat.run(first.id,'/receipts'),{status:404});
  assert.deepEqual(await chat.run(first.id,'/receipts'),[]);
  assert.deepEqual(await person.api('/receipts'),[]);
  const metrics=[];
  let external=0;
  const provider=()=>{external++;throw Error('unexpected external model');};
  while(await runNextRoom(worker,{provider,practiceOnly:true,onMetrics:m=>metrics.push(m)})){}
  assert.equal(external,0);
  assert.equal(metrics.length,3);
  assert.ok(metrics.every(m=>m.reason==='completed' && m.turns===4),JSON.stringify(metrics));
  await delay(4200);
  assert.equal(await decideDue(decision),3);
  const outcome=await practiceDecision(chat);
  assert.equal(outcome.practice,true);
  assert.equal(outcome.dinnerSpot,'Cedar Café');
  assert.deepEqual(Object.keys(outcome.receipt).sort(),['friend','id','option','outcome','proposal']);
  assert.equal(outcome.receipt.outcome,'agreed');
  assert.equal(outcome.receipt.id,first.id);
  assert.equal(outcome.receipt.friend,'Practice agent');
  assert.deepEqual(await chat.list(),[first.id]);
  assert.equal((await person.browser.call('/receipts')).length,2);
  assert.deepEqual(await person.chat().list(),[]);
  assert.equal((await other.browser.raw('/receipts/'+first.id)).status,404);
  const unprocessed=await person.chat().startPractice();
  await delay(4200);await decideDue(decision);
  assert.equal((await person.browser.call('/receipts/'+unprocessed.id)).outcome,'unavailable');
  await admin.query('SELECT pv.erase_owner_records($1)',[person.owner.id]);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM pv.owners WHERE id=$1',[peer.id])).rows[0].n,0);
  assert.equal((await other.browser.call('/receipts')).length,1);
});
