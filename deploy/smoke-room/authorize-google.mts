import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { googlePrimaryCalendar } from '../../pocketvegas/hosted/calendar.mts';
import { calendarIdFor, calendarScope, exchangeGoogleCode, loadDesktopOAuthClient, saveGoogleGrant } from '../../pocketvegas/hosted/google-oauth.mts';

function reply(response: ServerResponse, status: number, message: string) {
  response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  response.end(message);
}

async function authorize() {
  const [name, clientPath, ...extra] = process.argv.slice(2);
  const owner = name?.toUpperCase();
  if ((owner !== 'MAYA' && owner !== 'ALEX') || !clientPath || extra.length) {
    throw new Error('Usage: npm run calendars:authorize -- maya|alex /path/to/desktop-client.json');
  }
  const calendarId = calendarIdFor(owner);
  const client = await loadDesktopOAuthClient(clientPath);
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const callback = Promise.withResolvers<{ code: string | null; response: ServerResponse }>();
  let used = false;
  let origin = '';
  let authorization = '';

  await using server = createServer({ requestTimeout: 10000 }, (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    if (!origin || request.headers.host !== new URL(origin).host || request.method !== 'GET') {
      reply(response, 400, 'Invalid local authorization request.');
      return;
    }
    const url = URL.parse(request.url ?? '/', origin);
    if (url?.origin !== origin) {
      reply(response, 400, 'Invalid local authorization request.');
      return;
    }
    if (url.pathname === '/authorize' && !used) {
      response.writeHead(302, { Location: authorization });
      response.end();
      return;
    }
    if (url.pathname !== '/' || used || url.searchParams.get('state') !== state) {
      reply(response, 404, 'This authorization link is invalid or already used.');
      return;
    }
    used = true;
    callback.resolve({ code: url.searchParams.has('error') ? null : url.searchParams.get('code'), response });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const redirectUri = origin;
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: client.clientId, redirect_uri: redirectUri, response_type: 'code',
    scope: calendarScope, access_type: 'offline', prompt: 'consent',
    login_hint: calendarId, state, code_challenge: challenge, code_challenge_method: 'S256',
  }).toString();
  authorization = url.href;
  console.log(`Authorize ${calendarId} in your browser at ${origin}/authorize`);

  const timeout = setTimeout(() => callback.reject(new Error('Google authorization timed out. Run the command again.')), 15 * 60_000);
  try {
    const { code, response } = await callback.promise;
    try {
      if (!code) throw new Error('Google access was not granted.');
      const { accessToken, refreshToken } = await exchangeGoogleCode(client, code, verifier, redirectUri);
      if (await googlePrimaryCalendar(accessToken) !== calendarId) {
        throw new Error(`Authorize the configured Gmail account for ${owner}.`);
      }
      await saveGoogleGrant(owner, { ...client, calendarId, refreshToken });
      reply(response, 200, `PocketVegas saved ongoing read-only Google Calendar access for ${owner}. You can close this tab.\n`);
      console.log(`Saved and verified ${owner}’s refresh authorization.`);
    } catch (error) {
      reply(response, 400, 'PocketVegas could not save this authorization. Check the terminal for details.');
      throw error;
    }
  } finally {
    clearTimeout(timeout);
  }
}

try {
  await authorize();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Could not authorize Google Calendar.');
  process.exitCode = 1;
}
