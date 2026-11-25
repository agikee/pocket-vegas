import assert from 'node:assert/strict';
import { once } from 'node:events';
import { get } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fingerprint, newCredential, newRoundId, roundClient, reviewTerms } from './client.mts';
import type { FactValues, Side, Terms } from './contract.mts';
import { evaluate, parseTerms } from './protocol.mts';
import { meeting, pianoOffer } from './fixtures.mts';
import { roundServer } from './server.mts';

const start = Date.parse('2030-01-01T09:00:00.000Z');
const cutoff = start + 60_000;
const release = start + 120_000;
const iso = (n: number) => new Date(n).toISOString();
const wed = 'WED';
const thu = 'THU';
const fri = 'FRI';
const dates = { WED: '2030-01-02T10:00:00.000Z', THU: '2030-01-03T15:00:00.000Z', FRI: '2030-01-04T11:00:00.000Z' };
type Slot = keyof typeof dates;
const calendar = (slots: readonly Slot[]) => meeting(slots.map(id => ({ id, start: dates[id] })));

async function setup(t: TestContext, decision = calendar([wed, thu]), path = ':memory:') {
  let now = start;
  const [tokenA, tokenB] = [newCredential(), newCredential()];
  const id = newRoundId();
  const terms: Terms = { owners: [fingerprint(tokenA), fingerprint(tokenB)], cutoff: iso(cutoff), release: iso(release), decision };
  async function listen() {
    const server = roundServer(path, () => now);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const close = () => new Promise<void>((resolve, reject) => {
      if (!server.listening) return resolve();
      server.close(e => e ? reject(e) : resolve());
    });
    t.after(close);
    return { a: roundClient(base, id, tokenA), b: roundClient(base, id, tokenB), base, close };
  }
  const hosts = await listen();
  async function open() {
    assert.deepEqual(await hosts.a.approve(terms), { ready: false });
    assert.deepEqual(await hosts.b.approve(terms), { ready: true });
  }
  return { ...hosts, listen, open, terms, id, tokenA, at: (time: number) => { now = time; } };
}

const snapshot = (facts: FactValues, replaces: string | null = null, validThrough = cutoff) =>
  ({ id: newRoundId(), replaces, validThrough: iso(validThrough), facts });
const availability = (side: Side, free: Slot[], replaces: string | null = null, validThrough = cutoff) =>
  snapshot({ [side + 'Available']: free }, replaces, validThrough);

test('both hosts must accept identical bounded terms before submitting availability', async t => {
  const r = await setup(t);
  assert.deepEqual(await r.a.approve(r.terms), { ready: false });
  await assert.rejects(r.a.submit(availability('requester', [wed])), /approval_required/);
  await assert.rejects(r.b.approve({ ...r.terms, decision: calendar([thu, wed]) }), /terms_mismatch/);
  const stranger = roundClient(r.base, r.id, newCredential());
  await assert.rejects(stranger.view(), /404/);
  await assert.rejects(stranger.submit(availability('recipient', [thu])), /404/);
  await assert.rejects(r.b.view(), /404/);
  assert.deepEqual(await r.b.approve(r.terms), { ready: true });
  assert.deepEqual(await r.a.approve(r.terms), { ready: true });
  await assert.rejects(r.a.approve({ ...r.terms, decision: calendar([fri]) }), /terms_mismatch/);
});

test('unsupported questions, extra fields, invalid dates and out-of-scope slots are rejected', async t => {
  const r = await setup(t);
  async function put(body: unknown, suffix = '') {
    return fetch(`${r.base}/rounds/${r.id}${suffix}`, {
      method: 'PUT', headers: { Authorization: 'Bearer ' + r.tokenA, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  for (const bad of [
    { ...r.terms, question: 'What are you doing this weekend?' },
    { ...r.terms, decision: calendar([thu, thu]) },
    { ...r.terms, decision: meeting([{ id: wed, start: '2030-02-30T10:00:00.000Z' }]) },
    { ...r.terms, decision: { ...r.terms.decision, when: { op: 'gte', fact: 'requesterAvailable' } } },
    { ...r.terms, decision: { ...r.terms.decision, when: { op: 'exec', fact: 'requesterAvailable' } } },
    { ...r.terms, release: r.terms.cutoff },
  ]) assert.equal((await put(bad)).status, 400);
  await r.open();
  for (const bad of [
    { ...availability('requester', [thu]), reason: 'final interview' },
    availability('requester', [fri]),
    availability('recipient', [thu]),
    availability('requester', [wed, wed]),
    { ...availability('requester', []), id: 'invalid' },
  ]) {
    const response = await put(bad, '/facts');
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid_request' });
  }
  assert.equal((await put({}, '/ask')).status, 404);
});

test('changed local explanations and irrelevant peer availability yield identical observable results', async t => {
  async function run(reason: string, alsoFreeWed: boolean) {
    const r = await setup(t);
    await r.open();
    // The original calendar is private to A. Its adapter emits approved availability only.
    const events = [{ title: reason, slot: wed }];
    const history = [JSON.stringify(await r.b.view())];
    await r.a.submit(availability('requester', ([wed, thu] as const).filter(slot => !events.some(event => event.slot === slot))));
    await r.b.submit(availability('recipient', alsoFreeWed ? [wed, thu] : [thu]));
    for (const time of [start + 1, cutoff, release - 1, release, release + 1]) {
      r.at(time);
      const [a, b] = await Promise.all([r.a.view(), r.b.view()]);
      assert.equal(JSON.stringify(a), JSON.stringify(b));
      history.push(JSON.stringify(a));
    }
    return history;
  }
  const baseline = await run('Final interview at Meta', true);
  assert.deepEqual(baseline, await run('Grocery pickup', true));
  assert.deepEqual(baseline, await run('', false));
  assert.deepEqual(baseline, [
    ...Array<string>(4).fill('{"status":"pending"}'),
    ...Array<string>(2).fill(JSON.stringify({ answer: thu })),
  ]);
});

test('ties follow the approved order and two deliveries of the same snapshot reuse it', async t => {
  const r = await setup(t, calendar([thu, wed]));
  await r.open();
  const first = availability('requester', [wed, thu]);
  const replay = { ...first, facts: { requesterAvailable: [thu, wed] } };
  const responses = await Promise.all([r.a.submit(first), r.a.submit(replay)]);
  assert.deepEqual(responses, [{ accepted: true }, { accepted: true }]);
  await assert.rejects(r.a.submit({ ...first, facts: { requesterAvailable: [wed] } }), /submission_conflict/);
  const next = availability('requester', [thu], first.id);
  const competing = availability('requester', [wed], first.id);
  assert.deepEqual(await r.a.submit(next), { accepted: true });
  assert.deepEqual(await r.a.submit(first), { accepted: true });
  await assert.rejects(r.a.submit(competing), /submission_conflict/);
  await r.b.submit(availability('recipient', [wed, thu]));
  r.at(release);
  assert.deepEqual(await r.b.view(), { answer: thu });
});

test('a Friday slot can become eligible just before cutoff by independent updates', async t => {
  const r = await setup(t, calendar([wed, thu, fri]));
  await r.open();
  const first = availability('requester', [wed]);
  await r.a.submit(first);
  await r.b.submit(availability('recipient', [fri]));
  r.at(cutoff - 1);
  await r.a.submit(availability('requester', [fri], first.id));
  r.at(cutoff);
  await assert.rejects(r.a.submit(availability('requester', [])), /intake_closed/);
  assert.deepEqual(await r.b.view(), { status: 'pending' });
  r.at(release);
  assert.deepEqual(await r.b.view(), { answer: fri });
});

test('missing, late, stale and withdrawn inputs all release the same no-match answer', async t => {
  for (const mode of ['missing', 'late', 'stale', 'withdrawn']) {
    const r = await setup(t);
    await r.open();
    await r.a.submit(availability('requester', [thu]));
    if (mode === 'stale') await r.b.submit(availability('recipient', [thu], null, cutoff - 1));
    if (mode === 'withdrawn') {
      const first = availability('recipient', [thu]);
      await r.b.submit(first);
      await r.b.submit(availability('recipient', [], first.id));
    }
    r.at(cutoff);
    if (mode === 'late') await assert.rejects(r.b.submit(availability('recipient', [thu])), /intake_closed/);
    assert.deepEqual(await r.a.view(), { status: 'pending' });
    r.at(release);
    assert.deepEqual(await r.a.view(), { answer: 'NO_AGREEMENT' });
    assert.deepEqual(await r.b.view(), { answer: 'NO_AGREEMENT' });
  }
});

test('an unapproved round expires without computing a decision', async t => {
  const r = await setup(t);
  await r.a.approve(r.terms);
  r.at(release);
  await assert.rejects(r.a.view(), /approval_expired/);
  await assert.rejects(r.b.approve(r.terms), /intake_closed/);
  await assert.rejects(r.b.view(), /404/);
});

test('a restart across cutoff or after release preserves the same receipt and retention', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pocketvegas-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const r = await setup(t, calendar([wed, thu]), join(dir, 'state.sqlite'));
  await r.open();
  await r.a.submit(availability('requester', [thu]));
  await r.b.submit(availability('recipient', [thu]));
  await r.close();
  r.at(cutoff + 1);
  const second = await r.listen();
  await assert.rejects(second.a.submit(availability('requester', [])), /intake_closed/);
  assert.deepEqual(await second.b.view(), { status: 'pending' });
  r.at(release);
  assert.deepEqual(await second.b.view(), { answer: thu });
  await second.close();
  const third = await r.listen();
  assert.deepEqual(await third.a.view(), { answer: thu });
  r.at(release + 600_000);
  await assert.rejects(third.a.view(), /404/);
});

test('local HTTP rejects browser requests, unknown hosts, missing credentials and oversized JSON', async t => {
  const { base, id, tokenA } = await setup(t);
  const browser = await fetch(base, { headers: { Origin: 'null' } });
  assert.equal(browser.status, 403);

  const unexpectedHost = get(base, { headers: { Host: 'example.invalid' } });
  const [response] = await once(unexpectedHost, 'response');
  response.resume();
  assert.equal(response.statusCode, 403);

  const url = `${base}/rounds/${id}`;
  assert.equal((await fetch(url)).status, 401);
  const oversized = await fetch(url, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
    body: 'x'.repeat(4097),
  });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.headers.get('cache-control'), 'no-store');
});

test('the canonical meeting terms and consent preview preserve candidate order', async t => {
  const r = await setup(t);
  const first = reviewTerms(r.terms);
  const { decision, owners, cutoff, release } = r.terms;
  const equivalent = reviewTerms({ release, cutoff, decision: { ...decision, facts: [...decision.facts].reverse() }, owners });
  assert.equal(first.canonical, equivalent.canonical);
  assert.equal(first.digest, equivalent.digest);
  assert.deepEqual(first.preview.outcomes.map(option => option.id), [wed, thu, 'NO_AGREEMENT']);
  assert.match(first.preview.rule, /requesterAvailable confirms/);
  const changed = reviewTerms({ ...r.terms, decision: calendar([thu, wed]) });
  assert.notEqual(first.digest, changed.digest);
  assert.deepEqual(await r.a.approve(r.terms), { ready: false });
  assert.deepEqual(await r.b.approve(equivalent.terms), { ready: true });
});

test('the evaluator matches ordered scheduling for every availability combination', async t => {
  const r = await setup(t);
  for (const slots of [[wed], [wed, thu], [thu, wed], [fri, wed, thu]] as const) {
    const { decision } = parseTerms({ ...r.terms, decision: calendar(slots) });
    const count = 1 << slots.length;
    for (let left = 0; left < count; left++) {
      for (let right = 0; right < count; right++) {
        const facts = new Map<string, string[]>([
          ['requesterAvailable', slots.filter((_slot, index) => Boolean(left & (1 << index)))],
          ['recipientAvailable', slots.filter((_slot, index) => Boolean(right & (1 << index)))],
        ]);
        const expected = slots.find((_slot, index) => Boolean((left & right) & (1 << index))) ?? 'NO_AGREEMENT';
        assert.equal(evaluate(decision, facts), expected);
      }
    }
  }
});

test('the same API accepts or declines a committed offer and releases only the result ID', async t => {
  for (const minimum of [60_000, 75_000, 75_001, undefined]) {
    const r = await setup(t, pianoOffer);
    await r.open();
    await assert.rejects(r.a.submit(snapshot({ sellerMinimum: 2 })), /invalid_request/);
    if (minimum !== undefined) await r.b.submit(snapshot({ sellerMinimum: minimum }));
    r.at(release - 1);
    assert.deepEqual(await r.a.view(), { status: 'pending' });
    r.at(release);
    const answer = minimum !== undefined && minimum <= 75_000 ? 'ACCEPT' : 'NO_AGREEMENT';
    assert.deepEqual(await r.a.view(), { answer });
    assert.deepEqual(await r.b.view(), { answer });
  }
});

test('withdrawal ends access and affects the scheduled result only before cutoff', async t => {
  for (const at of [cutoff - 1, cutoff]) {
    const r = await setup(t);
    await r.open();
    const original = availability('requester', [thu]);
    await r.a.submit(original);
    await r.b.submit(availability('recipient', [thu]));
    r.at(at);
    assert.deepEqual(await r.b.withdraw(), { withdrawn: true });
    assert.deepEqual(await r.b.withdraw(), { withdrawn: true });
    await assert.rejects(r.b.view(), /404/);
    await assert.rejects(r.b.approve(r.terms), /404/);
    assert.deepEqual(await r.a.view(), { status: 'pending' });
    if (at < cutoff) {
      assert.deepEqual(await r.a.approve(r.terms), { ready: true });
      assert.deepEqual(await r.a.submit(availability('requester', [thu], original.id)), { accepted: true });
    }
    r.at(release);
    assert.deepEqual(await r.a.view(), { answer: at < cutoff ? 'NO_AGREEMENT' : thu });
  }
});

test('the service rejects oversized rules and duplicate JSON keys before accepting terms', async t => {
  const r = await setup(t);
  const base = r.terms.decision.when;
  let nested = base;
  for (let depth = 0; depth < 8; depth++) nested = { op: 'all', args: [nested] };
  await assert.rejects(r.a.approve({ ...r.terms, decision: { ...r.terms.decision, when: nested } }), /invalid_request/);

  const body = JSON.stringify(r.terms).replace('"cutoff":', '"cutoff":null,"cut\\u006fff":');
  const response = await fetch(`${r.base}/rounds/${r.id}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${r.tokenA}`, 'Content-Type': 'application/json' },
    body,
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'invalid_json' });
  assert.deepEqual(await r.a.approve(r.terms), { ready: false });
});
