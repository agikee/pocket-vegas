import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { newRoundId, reviewTerms } from '../client.mts';
import type { Terms } from '../contract.mts';
import { meeting, pianoOffer } from '../fixtures.mts';
import { hostedClient, HostedRequestError } from './client.mts';
import { oidcIdentity } from './identity.mts';
import { expireRounds, resolveDueRound } from './resolve.mts';
import { assertDatabaseRole } from './database.mts';
import { runNextTerraRoom } from './terra.mts';
import { hostedServer } from './service.mts';

const schema = fileURLToPath(new URL('./schema.sql', import.meta.url));

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}

const iso = (time: number) => new Date(time).toISOString();
const waitUntil = (time: string) => pause(Math.max(0, Date.parse(time) - Date.now()));

test('two independent app identities complete PostgreSQL rounds with isolated receipt privileges', { timeout: 30000 }, async t => {
  const root = await mkdtemp('/tmp/pvpg-');
  const data = join(root, 'data');
  const pools: InstanceType<typeof pg.Pool>[] = [];
  let running = false;
  t.after(async () => {
    await Promise.all(pools.map(pool => pool.end()));
    if (running) execFileSync('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop']);
    await rm(root, { recursive: true, force: true });
  });
  execFileSync('initdb', ['-D', data, '-U', 'pv_admin', '--auth-local=trust', '--auth-host=reject', '--no-locale']);
  execFileSync('pg_ctl', ['-D', data, '-l', join(root, 'postgres.log'), '-o', "-h '' -k " + root, '-w', 'start']);
  running = true;
  execFileSync('psql', ['-X', '-h', root, '-U', 'pv_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-f', schema]);
  const admin = new pg.Pool({ host: root, user: 'pv_admin', database: 'postgres' });
  pools.push(admin);
  await admin.query(`
    CREATE ROLE pv_test_terra LOGIN IN ROLE pv_terra;
    CREATE ROLE pv_test_intake LOGIN IN ROLE pv_intake;
    CREATE ROLE pv_test_worker LOGIN IN ROLE pv_worker;
    CREATE ROLE pv_test_reader LOGIN IN ROLE pv_reader;`);
  const intake = new pg.Pool({ host: root, user: 'pv_test_intake', database: 'postgres' });
  const worker = new pg.Pool({ host: root, user: 'pv_test_worker', database: 'postgres' });
  const reader = new pg.Pool({ host: root, user: 'pv_test_reader', database: 'postgres' });
  const terra = new pg.Pool({ host: root, user: 'pv_test_terra', database: 'postgres' });
  pools.push(intake, worker, reader, terra);
  await assertDatabaseRole(terra, 'pv_terra');
  await assertDatabaseRole(intake, 'pv_intake');
  await assertDatabaseRole(worker, 'pv_worker');
  await assertDatabaseRole(reader, 'pv_reader');
  await assert.rejects(assertDatabaseRole(admin, 'pv_reader'), /pv_reader/);
  await assert.rejects(assertDatabaseRole(intake, 'pv_reader'), /pv_reader/);

  const issuer = 'https://issuer.example';
  const audience = 'https://api.example';
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  const authenticate = oidcIdentity({
    POCKETVEGAS_ISSUER: issuer,
    POCKETVEGAS_AUDIENCE: audience,
    POCKETVEGAS_SCOPE: 'pocketvegas/use',
    POCKETVEGAS_CLIENTS: 'host-a,host-b,owner-ui',
    POCKETVEGAS_OWNER_CLIENT: 'owner-ui',
  }, createLocalJWKSet({ keys: [jwk] }));
  const calendarReads: string[] = [];
  await using api = hostedServer('intake', intake, authenticate, async (owner, _month, access) => {
    calendarReads.push(owner + '/' + access);
    return [{ date: '2026-11-25', time: '10 AM', title: 'Private appointment' }];
  });
  await using receipts = hostedServer('reader', reader, authenticate);
  const writeUrl = await listen(api);
  const readUrl = await listen(receipts);

  async function client(sub: string, app: string, aud = audience) {
    const token = await new SignJWT({ client_id: app, token_use: 'access', scope: 'pocketvegas/use' })
      .setProtectedHeader({ alg: 'RS256' }).setIssuer(issuer).setAudience(aud).setSubject(sub)
      .setJti(newRoundId()).setIssuedAt().setExpirationTime('10m').sign(privateKey);
    return hostedClient(writeUrl, readUrl, async () => token);
  }

  const requester = await client('maya', 'host-a');
  const recipient = await client('alex', 'host-b');
  const forwarded = await client('alex', 'host-a');
  const wrongAudience = await client('maya', 'host-a', 'https://other.example');
  await assert.rejects(wrongAudience.connect(), (error: unknown) => error instanceof HostedRequestError && error.status === 401);
  const a = await requester.connect();
  const b = await recipient.connect();
  await forwarded.connect();
  const refreshed = await client('maya', 'host-a');
  assert.deepEqual(await refreshed.connect(), a);
  assert.equal((await requester.capabilities()).maxChoices, 3);

  const maya = await client('maya', 'owner-ui');
  const alex = await client('alex', 'owner-ui');
  const sam = await client('sam', 'owner-ui');
  await Promise.all([maya.connect(), alex.connect(), sam.connect()]);
  const [{ code: mayaId }, { code: alexId }, { code: samId, friends: samsFriends }] = await Promise.all([maya.friends(), alex.friends(), sam.friends()]);
  assert.deepEqual(samsFriends, []);
  await assert.rejects(requester.friend(alexId).share('titles'), /owner_session_required/);
  await maya.friend(alexId).request();
  assert.equal((await alex.friends()).friends[0]?.status, 'incoming');
  // A pending friend request cannot grant calendar access, even if a future writer bypasses the API.
  await assert.rejects(intake.query(
    "UPDATE pocketvegas.friendships SET state=jsonb_set(state,'{firstShares}',to_jsonb('titles'::text)) WHERE first_id=$1 AND second_id=$2",
    [mayaId, alexId].sort()), (err: unknown) => err instanceof pg.DatabaseError && err.constraint === 'valid_friend_state');
  await assert.rejects(maya.friend(alexId).accept(), /incoming_request_required/);
  await alex.friend(mayaId).accept();
  await assert.rejects(alex.friend(mayaId).calendar('2026-11'), /calendar_private/);
  assert.deepEqual(calendarReads, []);
  await maya.friend(alexId).share('busy');
  assert.deepEqual((await alex.friend(mayaId).calendar('2026-11')).events, [{ date: '2026-11-25', time: '10 AM' }]);
  assert.deepEqual(calendarReads, [mayaId + '/busy']);
  await assert.rejects(maya.friend(alexId).calendar('2026-11'), /calendar_private/);
  await maya.friend(samId).request();
  await sam.friend(mayaId).accept();
  await maya.friend(samId).share('titles');
  assert.equal((await sam.friend(mayaId).calendar('2026-11')).events[0]?.title, 'Private appointment');
  await maya.friend(alexId).remove();
  await assert.rejects(alex.friend(mayaId).calendar('2026-11'), /calendar_private/);
  assert.equal((await sam.friend(mayaId).calendar('2026-11')).access, 'titles');
  await assert.rejects(reader.query('SELECT * FROM pocketvegas.friendships'), /permission denied/);

  const now = Date.now();
  const cutoff = iso(now + 1800);
  const release = iso(now + 3600);
  const nextDay = new Date(Math.ceil((now + 86_400_000) / 900_000) * 900_000).toISOString();
  const terms: Terms = { owners: [a.owner, b.owner], cutoff, release,
    decision: meeting([{ id: 'AFTERNOON', start: nextDay }]) };
  const denied = newRoundId();
  assert.deepEqual(await requester.invite(denied, b.handle, terms), { received: true });
  assert.deepEqual(await recipient.invitations(), { invitations: [] });
  assert.deepEqual(await requester.round(denied).view(), { status: 'pending' });

  await recipient.allowContact(a.handle);
  assert.deepEqual(await requester.invite(denied, b.handle, terms), { received: true });
  assert.deepEqual(await recipient.invitations(), { invitations: [] });

  const meetingId = newRoundId();
  const offerId = newRoundId();
  const pausedId = newRoundId();
  await requester.invite(meetingId, b.handle, terms);
  await requester.invite(offerId, b.handle, { ...terms, decision: pianoOffer });
  await requester.invite(pausedId, b.handle, { ...terms, decision: pianoOffer });
  const inbox = await recipient.invitations();
  assert.equal(inbox.invitations.length, 3);
  const selected = inbox.invitations.find(entry => entry.id === meetingId)!;
  assert.equal(selected.digest, reviewTerms(terms).digest);
  assert.deepEqual(await forwarded.invitations(), { invitations: [] });
  await assert.rejects(forwarded.round(meetingId).approve(selected.digest), /not_found/);
  await assert.rejects(recipient.round(meetingId).approve('wrong digest'), /terms_mismatch/);
  for (const invite of inbox.invitations) assert.deepEqual(await recipient.round(invite.id).approve(invite.digest), { ready: true });

  const meetingA = requester.round(meetingId);
  const meetingB = recipient.round(meetingId);
  const write = { id: newRoundId(), replaces: null, validThrough: cutoff, facts: { requesterAvailable: ['AFTERNOON'] } };
  const replay = await Promise.all([meetingA.submit(write), meetingA.submit(write)]);
  assert.deepEqual(replay, [{ accepted: true }, { accepted: true }]);
  await assert.rejects(meetingA.submit({ ...write, id: newRoundId() }), /submission_conflict/);
  await assert.rejects(meetingA.submit({ ...write, facts: { recipientAvailable: ['AFTERNOON'] } }), /invalid_request/);
  await meetingB.submit({ ...write, id: newRoundId(), facts: { recipientAvailable: ['AFTERNOON'] } });
  await recipient.round(offerId).submit({ ...write, id: newRoundId(), facts: { sellerMinimum: 60_000 } });
  await recipient.round(pausedId).submit({ ...write, id: newRoundId(), facts: { sellerMinimum: 99_000 } });
  assert.deepEqual(await meetingA.view(), { status: 'pending' });
  assert.equal(await resolveDueRound(worker), false);
  await assert.rejects(reader.query('SELECT payload FROM pocketvegas.facts'), { code: '42501' });
  await assert.rejects(reader.query('SELECT canonical FROM pocketvegas.rounds'), { code: '42501' });
  await assert.rejects(intake.query('SELECT answer FROM pocketvegas.receipts'), { code: '42501' });
  await assert.rejects(worker.query("UPDATE pocketvegas.seats SET approved = true"), { code: '42501' });

  const lock = await admin.connect();
  try {
    await lock.query('BEGIN');
    await lock.query('SELECT id FROM pocketvegas.rounds WHERE id = $1 FOR UPDATE', [meetingId]);
    const raced = assert.rejects(meetingA.submit({ ...write, id: newRoundId(), replaces: write.id }), /intake_closed/);
    await waitUntil(cutoff);
    await lock.query('COMMIT');
    await raced;
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
  }
  const resolved = await Promise.all([resolveDueRound(worker), resolveDueRound(worker)]);
  assert.deepEqual(resolved, [true, true]);
  const beforeRelease = await meetingB.view();
  assert.deepEqual(beforeRelease, { status: 'pending' });
  await waitUntil(release);
  await assert.rejects(requester.round(denied).view(), /approval_expired/);
  // Leave one job outstanding to check that an overdue receipt does not resolve it.
  const unresolved = await admin.query<{ id: string }>(
    'SELECT id FROM pocketvegas.rounds WHERE admitted AND resolved_at IS NULL');
  assert.equal(unresolved.rowCount, 1);
  const late = requester.round(unresolved.rows[0]!.id);
  await assert.rejects(late.view(), /receipt_unavailable/);
  const delivery = late.viewAtRelease(release);
  assert.equal(await resolveDueRound(worker), true);
  assert.deepEqual(await delivery, await late.view());
  assert.equal(await resolveDueRound(worker), false);

  assert.deepEqual(await meetingA.view(), { answer: 'AFTERNOON' });
  assert.deepEqual(await meetingB.view(), await meetingA.view());
  assert.deepEqual(await recipient.round(offerId).view(), { answer: 'ACCEPT' });
  assert.deepEqual(await requester.round(pausedId).view(), { answer: 'NO_AGREEMENT' });
  assert.equal((await admin.query('SELECT payload FROM pocketvegas.facts')).rowCount, 0);
  assert.equal((await admin.query('SELECT id FROM pocketvegas.submissions')).rowCount, 0);
  // These fixture conversations run in separate processes without access to
  // the server pool. The stalled process remains live across cutoff and release.
  const replayTerms: Terms = { ...terms, cutoff: iso(Date.now() + 1800), release: iso(Date.now() + 2600) };
  const roomCases = ['interview', 'family errand', 'stall', 'failure'];
  const rounds = await Promise.all(roomCases.map(async scenario => {
    const id = newRoundId();
    await requester.invite(id, b.handle, replayTerms);
    await recipient.round(id).approve(reviewTerms(replayTerms).digest);
    for (const [agent, name] of [
      [requester.round(id), 'requesterAvailable'],
      [recipient.round(id), 'recipientAvailable'],
    ] as const) {
      await agent.submit({
        id: newRoundId(), replaces: null, validThrough: replayTerms.cutoff, facts: { [name]: ['AFTERNOON'] },
      });
    }
    const room = spawn(process.execPath, ['--input-type=module', '-e', `
      const { runDialogue } = await import(process.argv[1]);
      const scenario = process.argv[2];
      const input = { question: 'Approved time?', requester: scenario, recipient: '', cutoff: process.argv[3] };
      await runDialogue(input, async () => {
        if (scenario === 'failure') throw new Error('Synthetic room failed');
        if (scenario === 'stall') await new Promise(resolve => setTimeout(resolve, 8000));
        return scenario;
      }, new AbortController().signal);
    `, new URL('../room/dialogue.mts', import.meta.url).href, scenario, replayTerms.cutoff], {
      stdio: 'ignore', env: {},
    });
    t.after(() => { room.kill(); });
    await once(room, 'spawn');
    return id;
  }));
  const observe = async () => Promise.all(rounds.map(async id => [
    await requester.round(id).view(), await recipient.round(id).view(),
  ]));
  for (const views of await observe()) assert.deepEqual(views, [{ status: 'pending' }, { status: 'pending' }]);
  await waitUntil(replayTerms.cutoff);
  while (await resolveDueRound(worker)) { /* drain the due batch */ }
  await waitUntil(replayTerms.release);
  for (const views of await observe()) assert.deepEqual(views, [{ answer: 'AFTERNOON' }, { answer: 'AFTERNOON' }]);

  // Hosted inference runs only for the processing mode covered by both owners' approved terms.
  const policy = await maya.openaiNotice();
  assert.equal((await maya.openaiConsent()).acceptedAt, null);
  assert.equal((await alex.openaiConsent()).acceptedAt, null);
  await assert.rejects(requester.connect({ openaiConsent: policy.version }), /owner_session_required/);
  await assert.rejects(alex.connect({ openaiConsent: 'stale' }), /review_current_openai_notice/);
  await maya.connect({ openaiConsent: policy.version });
  const acceptedAt = (await maya.openaiConsent()).acceptedAt;
  assert.ok(acceptedAt);
  assert.equal((await maya.acceptOpenAI(policy.version)).acceptedAt, acceptedAt);
  await maya.connect({ openaiConsent: null });
  assert.equal((await maya.openaiConsent()).acceptedAt, null);
  await maya.connect({ openaiConsent: policy.version });
  await assert.rejects(requester.withdrawOpenAI(), /owner_session_required/);
  await assert.rejects(reader.query('SELECT * FROM pocketvegas.openai_consents'), /permission denied/);
  await assert.rejects(terra.query('SELECT * FROM pocketvegas.facts'), /permission denied/);
  await assert.rejects(terra.query('SELECT * FROM pocketvegas.receipts'), /permission denied/);
  await assert.rejects(intake.query('SELECT pocketvegas.claim_terra_room($1,$2)', [policy.version, newRoundId()]), /permission denied/);

  const laterTerms: Terms = { ...terms, cutoff: iso(Date.now() + 2400), release: iso(Date.now() + 3000) };
  const openTerms: Terms = { ...laterTerms, processing: 'openai' };
  assert.notEqual(reviewTerms(openTerms).digest, reviewTerms(laterTerms).digest);
  const setup = async (approved: Terms) => {
    const id = newRoundId();
    await requester.invite(id, b.handle, approved);
    await recipient.round(id).approve(reviewTerms(approved).digest);
    for (const [client, name] of [[requester, 'requesterAvailable'], [recipient, 'recipientAvailable']] as const) {
      await client.round(id).submit({ id: newRoundId(), replaces: null, validThrough: approved.cutoff, facts: { [name]: ['AFTERNOON'] } });
    }
    return id;
  };
  const signal = new AbortController().signal;
  let calls = 0;
  const reply = async () => { calls++; return 'private dialogue marker'; };
  await setup(laterTerms);
  await alex.acceptOpenAI(policy.version);
  assert.equal(await runNextTerraRoom(terra, reply, signal), false);
  await alex.withdrawOpenAI();
  const hosted = await setup(openTerms);
  assert.equal(await runNextTerraRoom(terra, reply, signal), false);
  assert.equal(calls, 0);
  await alex.acceptOpenAI(policy.version);
  const prompts: string[] = [];
  const started = await Promise.all([1, 2].map(() => runNextTerraRoom(terra, async messages => {
    prompts.push(JSON.stringify(messages));
    return reply();
  }, signal)));
  assert.deepEqual(started.sort(), [false, true]);
  assert.equal(calls, 6);
  assert.match(prompts[0]!, /requesterAvailable/);
  assert.doesNotMatch(prompts[0]!, /recipientAvailable/);
  assert.match(prompts[1]!, /recipientAvailable/);
  assert.match(prompts[1]!, /private dialogue marker/);
  assert.doesNotMatch(prompts[1]!, /requesterAvailable/);
  assert.deepEqual(await requester.round(hosted).view(), { status: 'pending' });

  await setup(openTerms);
  let interrupted = 0;
  await runNextTerraRoom(terra, async () => {
    interrupted++;
    if (interrupted === 1) {
      await alex.withdrawOpenAI();
      await alex.acceptOpenAI(policy.version);
    }
    return 'private dialogue marker';
  }, signal);
  assert.equal(interrupted, 1);
  assert.equal(await runNextTerraRoom(terra, reply, signal), false);
  await waitUntil(laterTerms.cutoff);
  while (await resolveDueRound(worker)) { /* drain due test rounds */ }
  await waitUntil(laterTerms.release);
  assert.deepEqual(await requester.round(hosted).view(), { answer: 'AFTERNOON' });
  assert.deepEqual(await recipient.round(hosted).view(), { answer: 'AFTERNOON' });

  await recipient.disconnect();
  await assert.rejects(meetingB.view(), /not_found/);
  assert.deepEqual(await meetingA.view(), { answer: 'AFTERNOON' });
  await admin.query("UPDATE pocketvegas.rounds SET cutoff = clock_timestamp() - interval '2 hour', release_at = clock_timestamp() - interval '1 hour', expires_at = clock_timestamp() - interval '1 second'");
  await expireRounds(worker);
  assert.equal((await admin.query('SELECT * FROM pocketvegas.rounds')).rowCount, 0);
});
