import assert from 'node:assert/strict';
import { once } from 'node:events';
import { get } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fingerprint, newCredential, newRoundId, slotClient, template } from './client.mts';
import type { Terms } from './client.mts';
import { schedulingServer } from './server.mts';

const start = Date.parse('2030-01-01T09:00:00.000Z');
const cutoff = start + 60_000;
const release = start + 120_000;
const iso = (n: number) => new Date(n).toISOString();
const wed = '2030-01-02T10:00:00.000Z';
const thu = '2030-01-03T15:00:00.000Z';
const fri = '2030-01-04T11:00:00.000Z';

async function setup(t: TestContext, slots = [wed, thu], path = ':memory:') {
  let now = start;
  const [tokenA, tokenB] = [newCredential(), newCredential()];
  const id = newRoundId();
  const terms: Terms = { template, owners: [fingerprint(tokenA), fingerprint(tokenB)], slots, cutoff: iso(cutoff), release: iso(release) };
  async function listen() {
    const server = schedulingServer(path, () => now);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const close = () => new Promise<void>((resolve, reject) => {
      if (!server.listening) return resolve();
      server.close(e => e ? reject(e) : resolve());
    });
    t.after(close);
    return { a: slotClient(base, id, tokenA), b: slotClient(base, id, tokenB), base, close };
  }
  const hosts = await listen();
  async function open() {
    assert.deepEqual(await hosts.a.approve(terms), { ready: false });
    assert.deepEqual(await hosts.b.approve(terms), { ready: true });
  }
  return { ...hosts, listen, open, terms, id, tokenA, at: (time: number) => { now = time; } };
}

const snap = (version: number, free: string[], validThrough = cutoff) => ({ version, free, validThrough: iso(validThrough) });

test('both hosts must accept identical bounded terms before submitting availability', async t => {
  const r = await setup(t);
  assert.deepEqual(await r.a.approve(r.terms), { ready: false });
  await assert.rejects(r.a.submit(snap(1, [wed])), /approval_required/);
  await assert.rejects(r.b.approve({ ...r.terms, slots: [thu, wed] }), /terms_mismatch/);
  const stranger = slotClient(r.base, r.id, newCredential());
  await assert.rejects(stranger.view(), /404/);
  await assert.rejects(stranger.submit(snap(1, [thu])), /404/);
  await assert.rejects(r.b.view(), /404/);
  assert.deepEqual(await r.b.approve(r.terms), { ready: true });
  assert.deepEqual(await r.a.approve(r.terms), { ready: true });
  await assert.rejects(r.a.approve({ ...r.terms, slots: [fri] }), /terms_mismatch/);
});

test('unsupported questions, extra fields, invalid dates and out-of-scope slots are rejected', async t => {
  const r = await setup(t);
  async function put(body: unknown, suffix = '') {
    return fetch(`${r.base}/v2/rounds/${r.id}${suffix}`, {
      method: 'PUT', headers: { Authorization: 'Bearer ' + r.tokenA, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  for (const bad of [
    { ...r.terms, template: 'weekend-plans' }, { ...r.terms, question: 'What are you doing this weekend?' },
    { ...r.terms, slots: [thu, thu] }, { ...r.terms, slots: ['2030-02-30T10:00:00.000Z'] },
    { ...r.terms, release: r.terms.cutoff },
  ]) assert.equal((await put(bad)).status, 400);
  await r.open();
  for (const bad of [{ ...snap(1, [thu]), reason: 'final interview' }, snap(1, [fri]), snap(0, []), snap(1, [wed, wed])]) {
    const response = await put(bad, '/availability');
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
    await r.a.submit(snap(1, r.terms.slots.filter(s => !events.some(e => e.slot === s))));
    await r.b.submit(snap(1, alsoFreeWed ? [wed, thu] : [thu]));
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
  const r = await setup(t, [thu, wed]);
  await r.open();
  const responses = await Promise.all([r.a.submit(snap(2, [wed, thu])), r.a.submit(snap(2, [thu, wed]))]);
  assert.deepEqual(responses, [{ accepted: true }, { accepted: true }]);
  await assert.rejects(r.a.submit(snap(2, [wed])), /version_conflict/);
  await assert.rejects(r.a.submit(snap(1, [])), /version_conflict/);
  await r.b.submit(snap(1, [wed, thu]));
  r.at(release);
  assert.deepEqual(await r.b.view(), { answer: thu });
});

test('a Friday slot can become eligible just before cutoff by independent updates', async t => {
  const r = await setup(t, [wed, thu, fri]);
  await r.open();
  await r.a.submit(snap(1, [wed]));
  await r.b.submit(snap(1, [fri]));
  r.at(cutoff - 1);
  await r.a.submit(snap(2, [fri]));
  r.at(cutoff);
  await assert.rejects(r.a.submit(snap(3, [])), /intake_closed/);
  assert.deepEqual(await r.b.view(), { status: 'pending' });
  r.at(release);
  assert.deepEqual(await r.b.view(), { answer: fri });
});

test('missing, late, stale and withdrawn inputs all release the same no-match answer', async t => {
  for (const mode of ['missing', 'late', 'stale', 'withdrawn']) {
    const r = await setup(t);
    await r.open();
    await r.a.submit(snap(1, [thu]));
    if (mode === 'stale') await r.b.submit(snap(1, [thu], cutoff - 1));
    if (mode === 'withdrawn') {
      await r.b.submit(snap(1, [thu]));
      await r.b.submit(snap(2, []));
    }
    r.at(cutoff);
    if (mode === 'late') await assert.rejects(r.b.submit(snap(1, [thu])), /intake_closed/);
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
  const r = await setup(t, [wed, thu], join(dir, 'state.sqlite'));
  await r.open();
  await r.a.submit(snap(1, [thu]));
  await r.b.submit(snap(1, [thu]));
  await r.close();
  r.at(cutoff + 1);
  const second = await r.listen();
  await assert.rejects(second.a.submit(snap(2, [])), /intake_closed/);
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

  const url = `${base}/v2/rounds/${id}`;
  assert.equal((await fetch(url)).status, 401);
  const oversized = await fetch(url, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
    body: 'x'.repeat(4097),
  });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.headers.get('cache-control'), 'no-store');
});
