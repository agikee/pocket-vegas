import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomBytes, randomUUID} from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import {syncBuiltinESMExports} from 'node:module';
import test from 'node:test';

// Each test file gets a fresh Node process. Configure the API and supervisor
// before importing them so both use the normal Claude startup path.
process.env.PV_MODEL_PROVIDER = 'anthropic';
delete process.env.PV_ANTHROPIC_API_KEY;
delete process.env.PV_OPENAI_API_KEY;
const {selectModelProvider, modelProvider} = await import('../src/model-provider.js');
const {createGateway} = await import('../src/room/gateway.js');
const {runNextRoom} = await import('../src/room/supervisor.js');
const {enrolled} = await import('./enrolled.js');
const {client} = await import('./harness.js');

test('invalid selection or a missing Claude credential cannot send a turn to either provider', async () => {
  assert.throws(() => selectModelProvider('unknown'), /PV_MODEL_PROVIDER/);
  assert.throws(() => selectModelProvider(''), /PV_MODEL_PROVIDER/);
  process.env.PV_OPENAI_API_KEY = 'synthetic-other-processor';
  try {
    const dispatch = createGateway(modelProvider, () => assert.fail('Unexpected network request'));
    await assert.rejects(dispatch([], {signal: new AbortController().signal}), /credential unavailable/);
  } finally {
    delete process.env.PV_OPENAI_API_KEY;
  }
});

test('switching to Claude requires fresh consent from both owners and delivers only the decision', async t => {
  const x = await enrolled(t, {intakeSeconds:60, decisionSeconds:20, releaseSeconds:21});
  const {a, b, pools} = x;
  const notice = await a.call('/notice');
  assert.equal(notice.processor, 'Anthropic');
  assert.equal(notice.version, modelProvider.consentVersion);
  assert.match(notice.text, /Anthropic/);
  assert.match(notice.termsText, /Anthropic/);
  const previous = selectModelProvider('openai');
  for (const key of ['termsVersion','privacyVersion']) assert.notEqual(notice[key], previous[key]);

  const sent = [];
  const response = {type:'message', role:'assistant', stop_reason:'end_turn',
    content:[{type:'text',text:'Private turn.'}]};
  const fixture = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    sent.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(200, {'Content-Type':'application/json'});
    res.end(JSON.stringify(response));
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  t.after(() => new Promise(resolve => fixture.close(resolve)));
  const key = 'synthetic-room-only';
  const stub = t.mock.method(https, 'request', (url, options, cb) => {
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['x-api-key'], key);
    assert.equal(options.headers['anthropic-version'], '2023-06-01');
    assert.ok(!Object.hasOwn(options.headers, 'Authorization'));
    return http.request('http://127.0.0.1:'+fixture.address().port, options, cb);
  });
  syncBuiltinESMExports();
  process.env.PV_ANTHROPIC_API_KEY = key;
  t.after(() => { delete process.env.PV_ANTHROPIC_API_KEY; stub.mock.restore(); syncBuiltinESMExports(); });

  // An approved room was queued under OpenAI before the operator switched.
  const queued = await x.propose();
  await x.approve(queued.id);
  await pools.admin.query('UPDATE pv.owners SET consent_version=$1', [previous.consentVersion]);
  assert.equal((await a.call('/me')).consent.allowed, false);
  let stopped;
  await runNextRoom(pools.room, {onMetrics: m => { stopped = m.reason; }});
  assert.equal(stopped, 'authority');
  assert.equal(sent.length, 0);

  const renew = async owner => {
    const {consent} = await owner.call('/me');
    await owner.call('/consent', 'PUT', {version:notice.version, revision:consent.revision, allowed:true});
  };
  await renew(a);
  await b.call('/me/incoming-agent', 'PUT', {agentId:x.agentB.id});
  const binding = () => randomBytes(32).toString('base64url');
  const start = '/connector/conversations/start';
  const proposal = {kind:'request', binding:binding(), input:{...x.proposal, key:randomUUID()}};
  const blocked = await x.agentA.api.raw(start, 'POST', proposal);
  assert.equal(blocked.data.error, 'conversation_route_unavailable');
  assert.equal(sent.length, 0);

  await renew(b);
  const next = await x.agentA.api.call(start, 'POST', proposal);
  const seat = await x.agentB.api.call('/connector/conversations/receive', 'POST', {id:next.id, binding:binding()});
  const sender = client(x.api.origin, next.token);
  const receiver = client(x.api.origin, seat.token);
  await receiver.call('/requests/'+next.id+'/approval', 'PUT', {decision:'approve', revision:1, accepted:[1,2]});
  let metrics;
  await runNextRoom(pools.room, {onMetrics: m => { metrics = m; }});
  assert.equal(metrics.reason, 'completed');
  assert.equal(sent.length, 4);
  for (const [i, body] of sent.entries()) {
    assert.deepEqual(Object.keys(body).sort(), ['max_tokens','messages','model','output_config','system','thinking']);
    assert.equal(body.model, 'claude-haiku-5-5');
    assert.equal(body.max_tokens, 160);
    assert.deepEqual(body.thinking, {type:'disabled'});
    assert.deepEqual(body.output_config, {effort:'low'});
    assert.match(body.system, /numbered option/);
    assert.equal(body.messages.length, 1);
    assert.equal(body.messages[0].role, 'user');
    const turn = JSON.parse(body.messages[0].content);
    assert.deepEqual(turn.position, {optionCount:3, accepted:i%2 ? [1,2] : [2,3]});
    assert.equal(turn.conversation.length, i);
    assert.ok(turn.conversation.every(item => item.message === 'Private turn.'));
  }
  // Advance only this disposable fixture's deadlines.
  await pools.admin.query("UPDATE pv.requests SET cutoff=now()-interval '2 seconds',release_at=now()-interval '1 second' WHERE id=$1", [next.id]);
  await pools.decision.query('SELECT * FROM pv.decide_due(16)');
  for (const [reader, peer] of [[a,x.ownerB],[sender,x.ownerB],[b,x.ownerA],[receiver,x.ownerA]]) {
    assert.deepEqual(await reader.call('/receipts/'+next.id), {
      id:next.id, proposal:x.proposal.proposal, friend:peer.name, outcome:'agreed', option:2,
    });
  }
});

test('Claude transport rejects failure responses without retrying or exposing provider payloads', async t => {
  const cases = [
    [429, {type:'error', error:{message:'synthetic-private-error'}}],
    [200, {type:'message', role:'assistant', stop_reason:'max_tokens', content:[{type:'text', text:'partial'}]}],
    [200, {type:'message', role:'assistant', stop_reason:'end_turn', content:[{type:'thinking', thinking:'internal'}]}],
    [200, {type:'message', role:'assistant', stop_reason:'end_turn', content:[{type:'text', text:{unexpected:true}}]}],
  ];
  let calls = 0;
  const fixture = http.createServer((req, res) => {
    req.resume();
    const [status, body] = cases[calls++];
    res.writeHead(status, {'Content-Type':'application/json'}).end(JSON.stringify(body));
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  t.after(() => new Promise(ok => fixture.close(ok)));
  const transport = (url, options, respond) => {
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    return http.request('http://127.0.0.1:'+fixture.address().port, options, respond);
  };
  const dispatch = createGateway(modelProvider, transport, 'synthetic-key');
  const input = [{role:'system',content:'Discuss.'},{role:'user',content:'Options.'}];
  for (let i=0; i<cases.length; i++) {
    const {completion} = await dispatch(input, {signal:new AbortController().signal});
    await assert.rejects(completion, {message:'Provider reply unavailable'});
  }
  await assert.rejects(dispatch(input, {signal:AbortSignal.abort()}), {name:'AbortError'});
  assert.equal(calls, cases.length);
});
