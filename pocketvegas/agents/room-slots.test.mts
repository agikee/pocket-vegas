import assert from 'node:assert/strict';
import test from 'node:test';
import { liveRoomSlots, roomRequest, roomSlots } from './room-slots.mts';

const now = Date.parse('2026-11-22T18:00:00Z');
const wed = '2026-11-25T18:00:00.000Z';
const fri = '2026-11-27T22:15:00.000Z';
const thu = '2026-11-26T23:00:00.000Z';

test('candidate IDs retain preference order for a mix of seeded and custom slots', () => {
  assert.deepEqual(roomSlots([wed, fri, thu], now), [
    { id: 'WED', start: wed }, { id: 'SLOT_2', start: fri }, { id: 'THU', start: thu },
  ]);
  assert.deepEqual(roomSlots([fri], now), [{ id: 'SLOT_1', start: fri }]);
});

test('room options must be distinct canonical future quarter-hours within the horizon', () => {
  for (const starts of [[], [wed, wed], [wed, fri, thu, wed], [null], [fri.replace('15:', '16:')],
    ['2026-11-27T14:15:00-08:00'], ['2026-11-22T18:00:00.000Z'], ['2027-03-01T00:00:00.000Z']]) {
    assert.throws(() => roomSlots(starts, now));
  }
  assert.throws(() => roomRequest({ question: ' ', starts: [wed] }));
  assert.throws(() => roomRequest({ question: '🕛'.repeat(251), starts: [wed] }));
});

test('suggested times roll forward after the fixture month', () => {
  const later = Date.parse('2028-03-12T10:00:00Z');
  const slots = liveRoomSlots(later);
  assert.deepEqual(roomSlots(slots.map(s => s.start), later), slots);
  assert.deepEqual(slots.map(s => s.id), ['SLOT_1', 'SLOT_2']);
});
