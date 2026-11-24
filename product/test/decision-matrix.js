// Synthetic release qualification on the existing private HTTPS staging stack.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { client } from './harness.js';
import { releaseTiming } from '../src/requests.js';
import { download, hostNames, newSeat, origin, revoke, startSeat } from './matrix-host.js';

async function together(promises) {
  const results = await Promise.allSettled(promises);
  for (const r of results) if (r.status === 'rejected') throw r.reason;
  return results.map((r) => r.value);
}
const cases = ['agreement', 'disjoint', 'withdrawal', 'disconnect'];
const menu = ['Juniper Café', 'Lantern Café', 'Orchard Café'];
function stageQuery(sql) {
  return execFileSync(
    'limactl',
    [
      'shell',
      'pv-product-stage',
      '--',
      'docker',
      'exec',
      'pocketvegas-product-db-1',
      'psql',
      '-XqAt',
      '-U',
      'pv_admin',
      '-d',
      'pocketvegas',
      '-c',
      sql
    ],
    { encoding: 'utf8' }
  ).trim();
}
function schedules(id) {
  assert.match(id, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  const sql =
    "SELECT extract(epoch from created_at)*1000,extract(epoch from cutoff)*1000,extract(epoch from release_at)*1000,extract(epoch from clock_timestamp())*1000 FROM pv.requests WHERE id='" +
    id +
    "'";
  const before = Date.now();
  const values = stageQuery(sql).split('|').map(Number);
  const after = Date.now();
  assert.ok(values.length === 4 && values.every(Number.isFinite) && values[2] > values[1]);
  assert.equal(
    Math.round(values[2] - values[1]),
    1000 * (releaseTiming.releaseSeconds - releaseTiming.decisionSeconds)
  );
  // The VM clock and coordinator clock differ. The database clock sample
  // occurred between 'before' and 'after'. Use the latest possible release
  // for reads and the earliest cutoff for revocation checks.
  const [created, cutoff, release, sampled] = values;
  return {
    created: created + before - sampled,
    cutoff: cutoff + before - sampled,
    release: Math.ceil(release + after - sampled),
    approvalMs: Math.round(release - 1000 * releaseTiming.releaseSeconds - created),
    clockSpanMs: after - before
  };
}
function checkRetainedState(scenarios) {
  // schedules() already checked each returned request ID before use in SQL.
  const ids = scenarios.map(({ id }) => "'" + id + "'").join(',');
  const counts = stageQuery(`
    SELECT (SELECT count(*) FROM pv.receipts WHERE id IN (${ids})),
           (SELECT count(*) FROM pv.answers WHERE request_id IN (${ids})),
           (SELECT count(*) FROM pv.room_jobs WHERE request_id IN (${ids}))
  `);
  assert.equal(counts, '3|0|0', 'Expected three released decisions and no private work left');
}
async function until(when) {
  await delay(Math.max(0, when - Date.now()));
}
async function waitOwner(seat, id, release) {
  const deadline = release + 8000;
  for (;;) {
    const { status, data } = await seat.who.raw('/receipts/' + id);
    if (status === 200) {
      const time = Date.now();
      assert.ok(time >= release, 'Receipt appeared before release');
      return { time, record: data };
    }
    assert.equal(status, 404);
    assert.ok(Date.now() < deadline, 'Missing scheduled owner receipt');
    await delay(120);
  }
}
function expected(seat, other, scenario) {
  const { id, proposal, outcome, option } = scenario;
  assert.notEqual(seat.owner.id, other.owner.id);
  return { id, proposal, outcome, option, friend: other.owner.name };
}
async function interruptRead(seat, id) {
  // Use the same credential and HTTPS route as the installed connector. Cut
  // the first successful response at its headers before consuming any body.
  const file = join(
    seat.profile,
    '.config',
    'pocketvegas',
    'connections',
    seat.agent.id,
    'agent.json'
  );
  const creds = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(creds.agentId, seat.agent.id);
  await new Promise((ok, no) => {
    const req = request(
      origin + '/api/v1/receipts/' + id,
      { headers: { Authorization: 'Bearer ' + creds.token }, agent: false },
      (res) => {
        const unread = !res.readableDidRead,
          status = res.statusCode;
        res.destroy();
        if (unread && status === 200) ok();
        else no(Error('Could not interrupt a successful unread receipt'));
      }
    );
    req.once('error', no);
    req.setTimeout(8000, () => req.destroy(Error('Lookup timed out')));
    req.end();
  });
}
async function prepareCards(seats, index) {
  const option = (index % 3) + 1;
  const ids = Object.fromEntries(cases.map((c) => [c, randomUUID()]));
  for (const [side, seat] of seats.entries()) {
    const records = {};
    for (const kind of cases) {
      const allow =
        kind === 'disjoint'
          ? side
            ? [menu[1]]
            : [menu[0]]
          : [menu[option - 1], menu[(option + side) % 3]];
      records[ids[kind]] = { labels: [...menu], allow };
    }
    await writeFile(join(seat.profile, 'choices.json'), JSON.stringify(records), { mode: 0o600 });
  }
  return { ids, option };
}
async function submit(sender, receiver, friend, proposal, kind, option) {
  const selected = await sender.invoke('selection', { proposal }, false, 'privatecard');
  const { id } = await sender.invoke('create_request', {
    key: randomUUID(),
    friend,
    proposal,
    optionCount: 3,
    accepted: selected
  });
  const idleStart = Date.now();
  if (kind === 'agreement') await delay(1000);
  const partnerIdle = Date.now() - idleStart;
  const invitation = (await receiver.invoke('list_requests')).find((r) => r.id === id);
  assert.equal(invitation.direction, 'received');
  assert.equal(invitation.proposal, proposal);
  assert.equal(invitation.optionCount, 3);
  const accepted = await receiver.invoke('selection', { proposal }, false, 'privatecard');
  const approval = await receiver.invoke('answer_request', {
    id,
    revision: invitation.revision,
    decision: 'approve',
    accepted
  });
  assert.ok(approval.approved);
  const times = schedules(id);
  if (kind === 'withdrawal') {
    const change = await sender.invoke('answer_request', { id, revision: 2, decision: 'withdraw' });
    assert.ok(change.withdrawn && Date.now() < times.cutoff, 'Withdrawal must precede cutoff');
  }
  const outcome = { agreement: 'agreed', disjoint: 'no_agreement', disconnect: 'unavailable' }[
    kind
  ];
  return {
    id,
    proposal,
    kind,
    option: kind === 'agreement' ? option : null,
    outcome,
    ...times,
    partnerIdle
  };
}
async function readReleased(a, b, scenario, unrelated) {
  for (const seat of [a, b]) {
    if (Date.now() + 1000 < scenario.release - scenario.clockSpanMs)
      assert.equal((await seat.who.raw('/receipts/' + scenario.id)).status, 404);
  }
  if (scenario.kind === 'agreement') {
    // The worker computes at cutoff. A computed receipt is still embargoed
    // for five seconds. Check it from both owner sessions during that interval.
    const earliestRelease = scenario.release - scenario.clockSpanMs - 1;
    await until(earliestRelease - 2000);
    assert.equal(
      stageQuery("SELECT EXISTS(SELECT 1 FROM pv.receipts WHERE id='" + scenario.id + "')"),
      't'
    );
    const embargoed = await together(
      [a, b].map((seat) => seat.who.raw('/receipts/' + scenario.id))
    );
    assert.ok(Date.now() < earliestRelease, 'Missed the embargo observation window');
    for (const result of embargoed) assert.equal(result.status, 404);
  }
  await until(scenario.release);
  const readers = await together([
    waitOwner(a, scenario.id, scenario.release),
    waitOwner(b, scenario.id, scenario.release)
  ]);
  const seats = [a, b];
  for (const [i, r] of readers.entries())
    assert.deepEqual(r.record, expected(seats[i], seats[1 - i], scenario));
  assert.equal((await unrelated.raw('/receipts/' + scenario.id)).status, 404);
  if (scenario.kind === 'agreement')
    await together(seats.map((s) => interruptRead(s, scenario.id)));
  const ended = await together(
    seats.map(async (seat, i) => {
      const record = await seat.invoke('receipt', { id: scenario.id });
      const time = Date.now();
      assert.deepEqual(record, expected(seat, seats[1 - i], scenario));
      if (scenario.kind === 'agreement') {
        const label = await seat.invoke(
          'interpret',
          { proposal: record.proposal, option: record.option },
          false,
          'privatecard'
        );
        assert.equal(
          label,
          menu[scenario.option - 1],
          'The host must interpret using its own proposal card'
        );
      }
      return time;
    })
  );
  return { firstOwner: Math.min(...readers.map((r) => r.time)), agents: ended };
}
async function qualify(root, script, senderHost, receiverHost, index, unrelated) {
  const direction = senderHost + '-to-' + receiverHost,
    seats = [];
  try {
    for (const [i, host] of [senderHost, receiverHost].entries())
      seats.push(await newSeat(root, direction + '-' + i, host));
    const [a, b] = seats,
      { ids, option } = await prepareCards(seats, index);
    await together(seats.map((seat) => startSeat(seat, script)));
    const { id: friend } = await a.invoke('friend_request', { shareCode: b.owner.shareCode });
    await b.invoke('answer_friend', { id: friend, revision: 1, decision: 'accepted' });
    await b.who.call('/friends/' + friend + '/access', 'PUT', { revision: 1, invite: true });
    const agreed = await submit(a, b, friend, ids.agreement, 'agreement', option);
    // Observe the first agreement independently while later cases are submitted.
    const agreementRead = readReleased(a, b, agreed, unrelated);
    agreementRead.catch(() => {});
    const disjoint = await submit(a, b, friend, ids.disjoint, 'disjoint', option);
    const withdrawn = await submit(a, b, friend, ids.withdrawal, 'withdrawal', option);
    const times = await agreementRead;
    await readReleased(a, b, disjoint, unrelated);
    await until(withdrawn.release + 350);
    for (const seat of seats) {
      assert.equal((await seat.who.raw('/receipts/' + withdrawn.id)).status, 404);
      await seat.invoke('receipt', { id: withdrawn.id }, 'not_found');
      assert.equal((await seat.who.call('/receipts')).length, 2);
    }
    const disconnected = await submit(a, b, friend, ids.disconnect, 'disconnect', option);
    await revoke(b);
    assert.ok(Date.now() < disconnected.cutoff);
    await until(disconnected.release);
    const active = await waitOwner(a, disconnected.id, disconnected.release),
      former = await waitOwner(b, disconnected.id, disconnected.release);
    assert.deepEqual(active.record, expected(a, b, disconnected));
    assert.deepEqual(former.record, expected(b, a, disconnected));
    assert.deepEqual(
      await a.invoke('receipt', { id: disconnected.id }),
      expected(a, b, disconnected)
    );
    await b.invoke('receipt', { id: disconnected.id }, 'unauthenticated');
    assert.equal((await unrelated.raw('/receipts/' + disconnected.id)).status, 404);
    checkRetainedState([agreed, disjoint, withdrawn, disconnected]);
    const result = {
      direction,
      option,
      cases: 4,
      setupMs: seats.map((s) => s.verified - s.start),
      signupToReceiptMs: times.agents.map((t, i) => t - seats[i].start),
      createdToFirstAgentUpperMs: Math.ceil(Math.min(...times.agents) - agreed.created),
      partnerIdleMs: agreed.partnerIdle,
      createdToApprovalMs: agreed.approvalMs,
      scheduledMs: 1000 * releaseTiming.releaseSeconds,
      clockSpanMs: agreed.clockSpanMs,
      ownerVisibilityUpperMs: Math.ceil(times.firstOwner - agreed.release + agreed.clockSpanMs),
      bothAgentsAfterReleaseUpperMs: Math.ceil(
        Math.max(...times.agents) - agreed.release + agreed.clockSpanMs
      )
    };
    console.log(JSON.stringify(result));
    return result;
  } finally {
    await together(
      seats.map(async (seat) => {
        try {
          await seat.stop();
        } finally {
          await revoke(seat);
        }
      })
    );
  }
}
// Default to the current native conversation qualification on this machine.
// The archived six-direction matrix requires its matching service and physical topology.
const historicalFlag='--historical=2be6a1a';
if(process.argv.length===2){
  console.log('Running scoped native Codex and Claude Code checks on this machine. The historical six-direction matrix requires '+historicalFlag+' and its private staging release.');
  await import('./conversation-hosts.js');
}else if(process.argv[2]!==historicalFlag){
  throw Error('Use no arguments for current native qualification, or '+historicalFlag+' with the matching historical staging stack. See docs/qualification.md.');
}else{
  process.argv.splice(2,1);
  const check=execFileSync('limactl',['shell','pv-product-stage','--','docker','exec','pocketvegas-product-db-1',
    'psql','-XqAt','-U','pv_admin','-d','pocketvegas','-c',"SELECT to_regclass('pv.conversation_rooms') IS NULL"],{encoding:'utf8'}).trim();
  if(check!=='t')throw Error('The historical six-direction matrix requires a pre-conversation staging release.');
const root = await mkdtemp(join(tmpdir(), 'pv-decision-matrix-'));
try {
  const script = await download(root),
    unrelated = client(origin);
  await unrelated.signup('Matrix observer');
  const directions = hostNames.flatMap((a) => hostNames.filter((b) => b !== a).map((b) => [a, b]));
  const results = await together(
    directions.map(([a, b], i) =>
      qualify(root, script, a, b, i, unrelated).catch((e) => {
        console.error('Failed direction ' + a + ' to ' + b + ' at ' + e.stack);
        throw e;
      })
    )
  );
  assert.equal(results.length, 6);
  console.log('PASS: six directions, 24 decisions, 12 interrupted HTTPS reads and retries.');
} finally {
  // Codex may still be finishing a background plugin-cache rename on exit.
  await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
}
}
