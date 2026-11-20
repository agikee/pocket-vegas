import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { fingerprint, newCredential, newRoundId, slotClient, template } from './client.mts';
import type { Terms } from './client.mts';
import { schedulingServer } from './server.mts';

type Handoff = { base: string; id: string; terms: Terms };

function nextWednesday(): number {
  const day = new Date();
  day.setUTCDate(day.getUTCDate() + ((3 - day.getUTCDay() + 7) % 7 || 7));
  day.setUTCHours(10, 0, 0, 0);
  return day.getTime();
}

async function alex() {
  const token = newCredential();
  const handoff = once(process, 'message', { signal: AbortSignal.timeout(10_000) });
  process.send!({ owner: fingerprint(token) });
  const [publicRequest] = await handoff as [Handoff];
  const { base, id, terms } = publicRequest;
  const agent = slotClient(base, id, token);
  // The demo host approves the known fixture. A real host must obtain owner consent.
  assert.equal(terms.owners[1], fingerprint(token));
  assert.equal((await agent.approve(terms)).ready, true);
  const interview = { title: 'Final interview at Meta', start: terms.slots[0] };
  await agent.submit({ version: 1, free: terms.slots.filter(s => s !== interview.start), validThrough: terms.cutoff });
  await wait(Math.max(0, Date.parse(terms.release) - Date.now()));
  process.send!(await agent.view());
}

async function maya() {
  const existingUrl = process.env.POCKETVEGAS_URL ?? process.env.SIDEROOM_URL;
  const server = existingUrl ? undefined : schedulingServer();
  const peer = fork(import.meta.filename, ['--alex'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const stopped = once(peer, 'exit').then(() => { throw new Error('Alex stopped before the exchange finished'); });
  const message = () => Promise.race([once(peer, 'message', { signal: AbortSignal.timeout(15_000) }), stopped]);
  try {
    const first = message();
    if (server) {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
    }
    const [{ owner }] = await first;
    const base = existingUrl ?? `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    const token = newCredential();
    const id = newRoundId();
    const wed = nextWednesday();
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    const terms: Terms = {
      template, owners: [fingerprint(token), owner],
      slots: [iso(wed), iso(wed + 29 * 3_600_000)], // Wednesday 10:00 and Thursday 15:00 UTC.
      cutoff: iso(now + 3000), release: iso(now + 4000),
    };
    const agent = slotClient(base, id, token);
    assert.equal((await agent.approve(terms)).ready, false);
    const final = message();
    peer.send({ base, id, terms } satisfies Handoff);
    while (!(await agent.approve(terms)).ready) await wait(50);
    await agent.submit({ version: 1, free: terms.slots, validThrough: terms.cutoff });
    assert.deepEqual(await agent.view(), { status: 'pending' });
    console.log('Both agents approved Wednesday at 10:00 or Thursday at 15:00 UTC. Before release: pending.');
    const [theirs] = await final;
    const ours = await agent.view();
    assert.deepEqual(ours, { answer: terms.slots[1] });
    assert.deepEqual(ours, theirs);
    console.log('Maya receives:', JSON.stringify(ours));
    console.log('Alex receives:', JSON.stringify(theirs));
  } finally {
    if (peer.exitCode === null) peer.kill();
    if (server?.listening) await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
}

if (process.argv[2] === '--alex') await alex();
else await maya();
