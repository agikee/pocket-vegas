import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { fingerprint, newCredential, newRoundId, roundClient } from './client.mts';
import type { FactValues, Terms } from './contract.mts';
import { meeting, pianoOffer } from './fixtures.mts';
import { roundServer } from './server.mts';

type Round = { id: string; terms: Terms };
type Handoff = { base: string; rounds: Round[] };

function nextWednesday(): number {
  const day = new Date();
  day.setUTCDate(day.getUTCDate() + ((3 - day.getUTCDay() + 7) % 7 || 7));
  day.setUTCHours(10, 0, 0, 0);
  return day.getTime();
}

async function recipient() {
  const token = newCredential();
  const handoff = once(process, 'message', { signal: AbortSignal.timeout(15_000) });
  process.send!({ owner: fingerprint(token) });
  const [{ base, rounds }] = await handoff as [Handoff];
  const results = await Promise.all(rounds.map(async ({ id, terms }) => {
    const agent = roundClient(base, id, token);
    // The host approves only known fixtures here. A real host needs owner consent.
    assert.equal(terms.owners[1], fingerprint(token));
    assert.deepEqual(await agent.approve(terms), { ready: true });
    const facts: FactValues = terms.decision.candidates.some(c => 'start' in c)
      ? { recipientAvailable: ['THU'] } : { sellerMinimum: 60_000 };
    await agent.submit({ id: newRoundId(), replaces: null, facts, validThrough: terms.cutoff });
    await wait(Math.max(0, Date.parse(terms.release) - Date.now()));
    return agent.view();
  }));
  process.send!(results);
}

async function requester() {
  const existingUrl = process.env.POCKETVEGAS_URL ?? process.env.SIDEROOM_URL;
  const server = existingUrl ? undefined : roundServer();
  const peer = fork(import.meta.filename, ['--recipient'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const stopped = once(peer, 'exit').then(() => { throw new Error('Recipient stopped before the exchange finished'); });
  const message = () => Promise.race([once(peer, 'message', { signal: AbortSignal.timeout(15_000) }), stopped]);
  try {
    const hello = message();
    if (server) {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
    }
    const [{ owner }] = await hello;
    const base = existingUrl ?? `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    const token = newCredential();
    const wed = nextWednesday();
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    const decisions = [
      meeting([{ id: 'WED', start: iso(wed) }, { id: 'THU', start: iso(wed + 29 * 3_600_000) }]),
      pianoOffer,
    ];
    const rounds: Round[] = decisions.map(decision => ({
      id: newRoundId(),
      terms: { owners: [fingerprint(token), owner], cutoff: iso(now + 3000), release: iso(now + 4000), decision },
    }));
    const clients = rounds.map(({ id, terms }) => ({ agent: roundClient(base, id, token), terms }));
    for (const { agent, terms } of clients) assert.deepEqual(await agent.approve(terms), { ready: false });

    const final = message();
    peer.send({ base, rounds } satisfies Handoff);
    await Promise.all(clients.map(async ({ agent, terms }) => {
      while (!(await agent.approve(terms)).ready) await wait(50);
      if (terms.decision.facts.some(f => f.owner === 'requester')) {
        await agent.submit({
          id: newRoundId(), replaces: null, facts: { requesterAvailable: ['WED', 'THU'] }, validThrough: terms.cutoff,
        });
      }
      assert.deepEqual(await agent.view(), { status: 'pending' });
    }));
    console.log('Both rounds are pending before release.');
    const [theirs] = await final;
    const ours = await Promise.all(clients.map(({ agent }) => agent.view()));
    assert.deepEqual(ours, [{ answer: 'THU' }, { answer: 'ACCEPT' }]);
    assert.deepEqual(ours, theirs);
    const approvedTime = decisions[0]!.candidates[1]!;
    assert.ok('start' in approvedTime);
    console.log('Both agents receive the approved meeting slot:', JSON.stringify(ours[0]), '(' + approvedTime.start + ')');
    console.log('Both agents receive the committed offer decision:', JSON.stringify(ours[1]), '($750)');
  } finally {
    if (peer.exitCode === null) peer.kill();
    if (server?.listening) await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
}

if (process.argv[2] === '--recipient') await recipient();
else await requester();
