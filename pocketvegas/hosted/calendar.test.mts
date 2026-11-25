import assert from 'node:assert/strict';
import test from 'node:test';
import { googleAvailability, googleRoomCalendar } from './calendar.mts';
import { calendarScope, exchangeGoogleCode, refreshGoogleAccess } from './google-oauth.mts';

test('calendar adapter derives only approved slot IDs from free/busy ranges', async () => {
  const start = '2030-01-02T10:00:00.000Z';
  const next = '2030-01-02T10:30:00.000Z';
  const end = '2030-01-02T11:00:00.000Z';
  const slots = [{ id: 'FIRST', start }, { id: 'SECOND', start: next }];
  const request: typeof fetch = async (url, options) => {
    assert.equal(url, 'https://www.googleapis.com/calendar/v3/freeBusy');
    assert.deepEqual(JSON.parse(String(options?.body)), { timeMin: start, timeMax: end, items: [{ id: 'primary' }] });
    return Response.json({ timeMin: start, timeMax: end,
      calendars: { primary: { busy: [{ start, end: next }] } } });
  };
  assert.deepEqual(await googleAvailability(slots, 'primary', async () => 'test-token', request), ['SECOND']);
  await assert.rejects(googleAvailability(slots, 'primary', async () => 'test-token', async () =>
    Response.json({ calendars: { primary: { errors: [{ reason: 'notFound' }] } } })), /incomplete/);
});

test('Google Calendar access is renewed with the matching client and refresh token', async () => {
  const grant = {
    calendarId: 'maya.test@gmail.com',
    clientId: 'test-desktop.apps.googleusercontent.com',
    clientSecret: 'test-secret',
    refreshToken: 'test-refresh',
  };
  const request: typeof fetch = async (url, options) => {
    assert.equal(url, 'https://oauth2.googleapis.com/token');
    assert.equal(options?.method, 'POST');
    assert.equal(options?.redirect, 'error');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(String(options?.body))), {
      grant_type: 'refresh_token', refresh_token: 'test-refresh',
      client_id: grant.clientId, client_secret: grant.clientSecret,
    });
    return Response.json({ access_token: 'test-renewed', scope: calendarScope });
  };
  assert.equal(await refreshGoogleAccess(grant, request), 'test-renewed');
  await assert.rejects(refreshGoogleAccess(grant, async () => Response.json({
    error: 'invalid_grant', error_description: 'test-refresh',
  }, { status: 400 })), { message: 'Google declined the OAuth token request.' });
});

test('Google authorization requires a PKCE exchange and an ongoing read-only grant', async () => {
  const client = { clientId: 'test-desktop.apps.googleusercontent.com', clientSecret: 'test-secret' };
  const redirect = 'http://127.0.0.1:49152/callback';
  const request: typeof fetch = async (url, options) => {
    assert.equal(url, 'https://oauth2.googleapis.com/token');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(String(options?.body))), {
      grant_type: 'authorization_code', code: 'test-code', code_verifier: 'test-verifier',
      redirect_uri: redirect, client_id: client.clientId, client_secret: client.clientSecret,
    });
    return Response.json({ access_token: 'test-access', refresh_token: 'test-refresh', scope: calendarScope });
  };
  const exchange = (fetchTokens: typeof fetch) => exchangeGoogleCode(client, 'test-code', 'test-verifier', redirect, fetchTokens);
  assert.deepEqual(await exchange(request), { accessToken: 'test-access', refreshToken: 'test-refresh' });
  await assert.rejects(exchange(async () => Response.json({ access_token: 'test-access' })), /did not grant offline/);
  await assert.rejects(exchange(async () => Response.json({
    access_token: 'test-access', refresh_token: 'test-refresh', refresh_token_expires_in: 86400,
  })), /time-limited/);
  await assert.rejects(exchange(async () => Response.json({
    access_token: 'test-access', refresh_token: 'test-refresh', scope: 'https://www.googleapis.com/auth/calendar',
  })), /read-only/);
});

test('room calendar reads titles only for approved conflicts and keeps them separate from availability', async () => {
  const start = '2030-01-02T10:00:00.000Z';
  const next = '2030-01-02T10:30:00.000Z';
  const slots = [{ id: 'FIRST', start }, { id: 'SECOND', start: next }];
  let detailCalls = 0;
  const request: typeof fetch = async (input, options) => {
    assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer test-token');
    const url = new URL(String(input));
    if (url.pathname.endsWith('/freeBusy')) {
      const body = JSON.parse(String(options?.body));
      return Response.json({
        timeMin: body.timeMin, timeMax: body.timeMax,
        calendars: { 'owner@example.test': { busy: [{ start, end: next }] } },
      });
    }
    detailCalls++;
    assert.equal(url.pathname, '/calendar/v3/calendars/owner%40example.test/events');
    assert.equal(url.searchParams.get('timeMin'), start);
    assert.equal(url.searchParams.get('timeMax'), next);
    assert.equal(url.searchParams.get('fields'), 'items(summary,status,transparency),nextPageToken');
    if (url.searchParams.get('pageToken') === 'next') return Response.json({ items: [{ summary: 'Another conflict' }] });
    return Response.json({ items: [
      { summary: 'Private appointment' },
      { summary: 'Ignored free event', transparency: 'transparent' },
      { summary: 'Ignored cancellation', status: 'cancelled' },
    ], nextPageToken: 'next' });
  };
  const result = await googleRoomCalendar(slots, 'owner@example.test', async () => 'test-token', request);
  assert.equal(detailCalls, 2);
  assert.deepEqual(result.available, ['SECOND']);
  assert.match(result.context, /FIRST.*Private appointment.*Another conflict/u);
  assert.match(result.context, /SECOND.*available/u);
  assert.doesNotMatch(result.context, /Ignored|test-token|owner@example/u);
});
