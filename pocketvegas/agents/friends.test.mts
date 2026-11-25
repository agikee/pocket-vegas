import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { demoFriends } from './demo-friends.mts';
import { sharedCalendar } from '../friends.mts';
import { googleMonthAppointments } from './live-calendars.mts';

test('friend grants require acceptance, persist per owner and peer, and reset on removal', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pv-friends-'));
  let friends = demoFriends(dir, 'sample');
  t.after(() => { friends.close(); rmSync(dir, { recursive: true, force: true }); });
  let loads = 0;
  const event = { date: '2026-11-25', time: '10 AM – 11 AM', title: 'Job interview', location: 'private' };
  const calendar = (viewer: string, owner: string) => sharedCalendar(viewer, owner, '2026-11',
    () => friends.current(viewer, owner), async () => { loads++; return [event]; });
  friends.update('maya', 'alex', { action: 'request' });
  assert.throws(() => friends.update('maya', 'alex', { action: 'accept' }), /incoming_request_required/);
  assert.throws(() => friends.update('alex', 'maya', { action: 'share', level: 'titles' }), /friendship_required/);
  await assert.rejects(calendar('alex', 'maya'), /calendar_private/);
  friends.update('alex', 'maya', { action: 'accept' });
  await assert.rejects(calendar('alex', 'maya'), /calendar_private/);
  assert.equal(loads, 0);
  friends.update('maya', 'alex', { action: 'share', level: 'busy' });
  assert.deepEqual((await calendar('alex', 'maya')).events, [{ date: event.date, time: event.time }]);
  await assert.rejects(calendar('maya', 'alex'), /calendar_private/);
  friends.update('sam', 'maya', { action: 'request' });
  friends.update('maya', 'sam', { action: 'accept' });
  friends.update('maya', 'sam', { action: 'share', level: 'titles' });
  friends.close();
  friends = demoFriends(dir, 'sample');
  assert.deepEqual((await calendar('sam', 'maya')).events, [{ date: event.date, time: event.time, title: event.title }]);
  assert.deepEqual((await calendar('alex', 'maya')).events, [{ date: event.date, time: event.time }]);
  const live = demoFriends(dir, 'google');
  assert.equal(live.list('maya').every(row => row.status === 'none'), true);
  live.close();
  await assert.rejects(sharedCalendar('sam', 'maya', '2026-11', () => friends.current('sam', 'maya'), async () => {
    friends.update('maya', 'sam', { action: 'share', level: 'busy' });
    return [event];
  }), /sharing_changed/);
  friends.update('maya', 'alex', { action: 'remove' });
  await assert.rejects(calendar('alex', 'maya'), /calendar_private/);
  friends.update('alex', 'maya', { action: 'request' });
  friends.update('maya', 'alex', { action: 'accept' });
  await assert.rejects(calendar('alex', 'maya'), /calendar_private/);
});

test('Google busy sharing reads only the free/busy endpoint', async () => {
  const fake: typeof fetch = async (url, init) => {
    assert.equal(String(url), 'https://www.googleapis.com/calendar/v3/freeBusy');
    const { timeMin, timeMax } = JSON.parse(String(init?.body));
    return Response.json({ timeMin, timeMax, calendars: { owner: { busy: [
      { start: '2026-11-25T18:00:00Z', end: '2026-11-25T19:00:00Z' },
    ] } } });
  };
  const events = await googleMonthAppointments('2026-11', 'owner', 'fixture', AbortSignal.timeout(500), fake, 'busy');
  assert.equal(events.length, 1);
  assert.equal(events[0]!.time, '10:00 AM – 11:00 AM');
});
