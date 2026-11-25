import assert from 'node:assert/strict';
import { HostedRequestError, type hostedClient } from '../../pocketvegas/hosted/client.mts';

export async function verifyFriends(client: (name: string) => ReturnType<typeof hostedClient>) {
  const maya = client('check-maya');
  const alex = client('check-alex');
  const sam = client('check-sam');
  await Promise.all([maya.connect(), alex.connect(), sam.connect()]);
  const [a, b, c] = await Promise.all([maya.friends(), alex.friends(), sam.friends()]);
  const alexToMaya = alex.friend(a.code);
  const mayaToAlex = maya.friend(b.code);
  const samToAlex = sam.friend(b.code);
  const alexToSam = alex.friend(c.code);
  const denied = (code: string) => (err: unknown) => err instanceof HostedRequestError && err.status === 403 && err.message === code;
  async function clearProbePairs() {
    await Promise.all([alexToMaya.remove(), alexToSam.remove()]);
  }
  await clearProbePairs();
  try {
    await mayaToAlex.request();
    assert.equal((await alex.friends()).friends.find(entry => entry.peer === a.code)?.status, 'incoming');
    await assert.rejects(mayaToAlex.accept(), denied('incoming_request_required'));
    await alexToMaya.accept();
    await assert.rejects(mayaToAlex.calendar('2026-11'), denied('calendar_private'));
    await samToAlex.request();
    await alexToSam.accept();
    await Promise.all([alexToMaya.share('busy'), alexToSam.share('titles')]);
    const busy = await mayaToAlex.calendar('2026-11');
    const titles = await samToAlex.calendar('2026-11');
    assert.equal(busy.access, 'busy');
    assert.equal(titles.access, 'titles');
    assert(titles.events.some(event => event.title === 'Job interview'));
    assert.deepEqual(busy.events, titles.events.map(({ date, time }) => ({ date, time })));
    await assert.rejects(alexToMaya.calendar('2026-11'), denied('calendar_private'));
    await Promise.all([alexToMaya.share('titles'), mayaToAlex.share('busy')]);
    const updated = (await maya.friends()).friends.find(friend => friend.peer === b.code);
    assert.equal(updated?.sharing, 'busy');
    assert.equal(updated?.sharedWithMe, 'titles');
    await alexToMaya.remove();
    await assert.rejects(mayaToAlex.calendar('2026-11'), denied('calendar_private'));
    assert.equal((await samToAlex.calendar('2026-11')).access, 'titles');
  } finally {
    await clearProbePairs();
  }
  console.log('Passed on the running API: requests, recipient-only acceptance, private defaults, independent sharing levels, calendar filtering and revocation.');
}
