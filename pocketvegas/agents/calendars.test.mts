import assert from 'node:assert/strict';
import test from 'node:test';
import { checkedReply, lookupAvailability, matchesAvailabilityReply, requestedCalendar } from './calendars.mts';
import { googleCalendarEventDetails } from './google-events.mts';
import { googleMonthAppointments } from './live-calendars.mts';

test('a date named in chat takes precedence over the highlighted calendar day', () => {
  const selected = '2026-11-24';
  for (const date of ['25th', 'the 25th', 'Nov 25th', '25th of November', '11/25', '2026-11-25']) {
    const question = `Is Alex available on ${date} at 10 am?`;
    assert.deepEqual(lookupAvailability('alex', selected, question)?.slot, {
      date: '2026-11-25', time: '10:00', available: false,
    });
    assert.deepEqual(lookupAvailability('maya', selected, question.replace('Alex', 'Maya'))?.slot, {
      date: '2026-11-25', time: '10:00', available: true,
    });
  }
  assert.equal(lookupAvailability('alex', selected, '25th 10 am')?.slot?.available, false);
  assert.equal(lookupAvailability('alex', selected, 'Are you available on December 25th at 10 AM?')?.slot, undefined);
});

test('a model reply can only state checked availability, including any alternative', () => {
  const lookup = lookupAvailability('alex', '2026-11-24', 'Can you meet on the 25th at 10 AM? If not, what works Thursday?');
  assert(lookup?.slot);
  const { slot, alternative } = lookup;
  assert(alternative);
  const matches = (reply: string) => matchesAvailabilityReply(reply, slot, alternative);
  assert(matches('I’m not available November 25 at 10 a.m. Thursday at 3 PM works for me.'));
  assert(matches(checkedReply(slot, alternative)));
  assert(!matches('No, I am available at 10 AM on November 25.'));
  assert(!matches('I am unavailable November 24 at 10 AM.'));
  assert(!matches('I’m unavailable on the 25th at 10 AM. Actually, I can meet at 10 AM.'));
  assert(!matches('I’m unavailable on the 25th at 10 AM, but Friday at 3 PM is available.'));
  assert.doesNotMatch(checkedReply(slot, alternative), /interview/i);
});

test('a named calendar is distinguished from the speaker introducing themselves', () => {
  assert.equal(requestedCalendar('Is Alex available on 25th 10 am?'), 'alex');
  assert.equal(requestedCalendar('Could Maya meet on the 25th?'), 'maya');
  assert.equal(requestedCalendar('I’m Alex. Are you available on the 25th?'), undefined);
});

test('Google calendars use Pacific month boundaries and preserve multi-day event dates across pages', async () => {
  let calls = 0;
  const request: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.pathname, '/calendar/v3/calendars/maya%40example.test/events');
    assert.equal(url.searchParams.get('timeMin'), '2026-11-01T07:00:00.000Z');
    assert.equal(url.searchParams.get('timeMax'), '2026-12-01T08:00:00.000Z');
    assert.equal(url.searchParams.get('singleEvents'), 'true');
    assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer test-token');
    calls++;
    if (url.searchParams.get('pageToken') === 'next') {
      return Response.json({ items: [{
        summary: 'Ends at midnight', start: { dateTime: '2026-11-02T23:30:00-08:00' },
        end: { dateTime: '2026-11-03T00:00:00-08:00' },
      }, { status: 'cancelled' }] });
    }
    return Response.json({ items: [
      { summary: 'All-day event', start: { date: '2026-10-31' }, end: { date: '2026-11-02' } },
      { summary: 'Early appointment', start: { dateTime: '2026-11-01T07:30:00Z' }, end: { dateTime: '2026-11-01T08:00:00Z' } },
    ], nextPageToken: 'next' });
  };
  const result = await googleMonthAppointments('2026-11', 'maya@example.test', 'test-token', new AbortController().signal, request);
  assert.equal(calls, 2);
  assert.deepEqual(result, [
    { date: '2026-11-01', title: 'All-day event', time: 'All day' },
    { date: '2026-11-01', title: 'Early appointment', time: '12:30 AM – 1:00 AM' },
    { date: '2026-11-02', title: 'Ends at midnight', time: '11:30 PM – 12:00 AM' },
  ]);
});

test('Hermes calendar lookups return event context for the requested owner and interval', async () => {
  const range = { start: '2026-11-25T18:00:00.000Z', end: '2026-11-25T18:30:00.000Z' };
  const request: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.pathname, '/calendar/v3/calendars/alex%40example.test/events');
    assert.equal(url.searchParams.get('timeMin'), range.start);
    assert.equal(url.searchParams.get('timeMax'), range.end);
    assert.match(url.searchParams.get('fields') ?? '', /items\(summary,status,description,location,transparency/);
    assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer test-token');
    return Response.json({ items: [{
      summary: 'Job interview', description: 'Final round', location: 'Office',
      start: { dateTime: '2026-11-25T09:30:00-08:00' }, end: { dateTime: '2026-11-25T11:00:00-08:00' },
    }, {
      summary: 'Reminder', status: 'tentative', transparency: 'transparent',
      start: { date: '2026-11-25' }, end: { date: '2026-11-26' },
    }, { summary: 'Cancelled', status: 'cancelled' }] });
  };
  const result = await googleCalendarEventDetails('alex@example.test', 'test-token', range, new AbortController().signal, request);
  assert.deepEqual(result, [{
    title: 'Job interview', start: '2026-11-25T09:30:00-08:00', end: '2026-11-25T11:00:00-08:00',
    allDay: false, timeZone: 'America/Los_Angeles', status: 'confirmed', showAs: 'busy', description: 'Final round', location: 'Office',
  }, {
    title: 'Reminder', start: '2026-11-25', end: '2026-11-26',
    allDay: true, timeZone: 'America/Los_Angeles', status: 'tentative', showAs: 'free', description: undefined, location: undefined,
  }]);
});
