import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { googleAvailability, googleRoomCalendar } from '../hosted/calendar.mts';
import { calendarIdFor, readGoogleGrant, refreshGoogleAccess } from '../hosted/google-oauth.mts';
import type { CalendarOwner } from '../hosted/google-oauth.mts';
import { readJson } from '../http.mts';
import { RequestError, requireThat } from '../protocol.mts';
import { googleCalendarEventDetails } from './google-events.mts';

import { roomSlots } from './room-slots.mts';

const guestPort = 4322;
const owners = ['MAYA', 'ALEX'] as const;

function utcTimestamp(value: unknown) {
  requireThat(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value));
  requireThat(Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
  return value;
}

async function serveCalendar(owner: CalendarOwner, calendarId: string, request: IncomingMessage, response: ServerResponse) {
  response.setHeader('Content-Type', 'application/json');
  response.setHeader('Cache-Control', 'no-store');
  try {
    const snapshot = request.url === '/room-calendar';
    const details = request.url === '/events';
    requireThat(request.method === 'POST' && (snapshot || details || request.url === '/availability'), 404);
    requireThat(request.headers.host === `127.0.0.1:${guestPort}` &&
      !request.headers.origin && !request.headers['sec-fetch-site'], 403);
    const body = await readJson(request);
    if (snapshot) {
      requireThat(body && typeof body === 'object' && Object.keys(body).length === 1 && 'starts' in body);
      const grant = await readGoogleGrant(owner, calendarId);
      requireThat(grant, 503);
      response.end(JSON.stringify(await googleRoomCalendar(roomSlots(body.starts), calendarId, () => refreshGoogleAccess(grant))));
      return;
    }
    requireThat(body !== null && typeof body === 'object' && 'start' in body &&
      Object.keys(body).length === (details ? 2 : 1));
    const start = utcTimestamp(body.start);
    const end = details ? utcTimestamp('end' in body ? body.end : undefined) : undefined;
    requireThat(end === undefined || end > start);

    const grant = await readGoogleGrant(owner, calendarId);
    requireThat(grant, 503);
    const token = await refreshGoogleAccess(grant);
    if (end !== undefined) {
      const events = await googleCalendarEventDetails(calendarId, token, { start, end }, AbortSignal.timeout(10_000));
      response.end(JSON.stringify({ events }));
    } else {
      const slots = await googleAvailability([{ id: 'CHECK', start }], calendarId, async () => token);
      response.end(JSON.stringify({ available: slots.includes('CHECK') }));
    }
  } catch (error) {
    response.statusCode = error instanceof RequestError ? error.status : 503;
    response.end(JSON.stringify({
      error: response.statusCode === 400 ? 'Supply valid Calendar lookup times.' : 'Calendar lookup is unavailable.',
    }));
  }
}

export async function startCalendarBridge() {
  const calendars = await Promise.all(owners.map(async owner => {
    const calendarId = calendarIdFor(owner);
    requireThat(await readGoogleGrant(owner, calendarId), 503, `Authorize ${owner}’s Google Calendar first.`);
    return { owner, calendarId };
  }));
  requireThat(new Set(calendars.map(calendar => calendar.calendarId)).size === owners.length,
    400, 'Authorize distinct Google Calendars for Maya and Alex.');

  const directoryPath = fileURLToPath(new URL('./', import.meta.url));
  const install = await readFile(join(directoryPath, 'hermes-owner/install.sh'), 'utf8');
  const archive = execFileSync('tar', ['--no-xattrs', '--no-acls', '-cf', '-', '-C', directoryPath, 'hermes-calendar', 'hermes-owner'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  const directory = await mkdtemp(join(tmpdir(), 'pv-calendar-'));
  const servers: ReturnType<typeof createServer>[] = [];
  const tunnels: ChildProcess[] = [];
  const stopped = Promise.withResolvers<Error | undefined>();
  let closing: Promise<void> | undefined;

  function close() {
    return closing ??= (async () => {
      stopped.resolve(undefined);
      for (const tunnel of tunnels) tunnel.kill();
      await Promise.all(servers.map(server => new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      })));
      await rm(directory, { recursive: true, force: true });
    })();
  }

  try {
    for (const { owner, calendarId } of calendars) {
      const instance = `pocketvegas-${owner.toLowerCase()}`;
      execFileSync('limactl', ['shell', '--start', '--workdir', '/tmp', instance, 'bash', '-c', install], {
        input: archive, stdio: ['pipe', 'ignore', 'inherit'], timeout: 120_000,
      });
      const config = execFileSync('limactl', ['list', '--format', '{{.SSHConfigFile}}', instance], {
        encoding: 'utf8',
      }).trim();
      const socket = join(directory, `${owner.toLowerCase()}.sock`);
      const server = createServer({ requestTimeout: 10_000, headersTimeout: 5000 },
        (request, response) => void serveCalendar(owner, calendarId, request, response));
      servers.push(server);
      server.listen(socket);
      await once(server, 'listening');

      // Each VM's loopback listener reaches exactly one owner-bound socket on the Mac.
      const tunnel = spawn('ssh', ['-F', config, '-N', '-T',
        '-o', 'BatchMode=yes', '-o', 'ControlPath=none', '-o', 'ExitOnForwardFailure=yes',
        '-o', 'ServerAliveInterval=15', '-R', `127.0.0.1:${guestPort}:${socket}`, `lima-${instance}`,
      ], { stdio: ['ignore', 'ignore', 'inherit'] });
      tunnel.once('error', error => stopped.resolve(error));
      tunnel.once('exit', () => stopped.resolve(new Error(`${owner}’s Calendar tunnel closed.`)));
      tunnels.push(tunnel);
    }
    return { closed: stopped.promise, close };
  } catch (error) {
    await close();
    throw error;
  }
}

if (import.meta.main) {
  const bridge = await startCalendarBridge();
  const shutdown = () => void bridge.close();
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  console.log('Calendar bridges started for Maya and Alex. Press Ctrl+C to stop.');
  const error = await bridge.closed;
  await bridge.close();
  if (error) throw error;
}
