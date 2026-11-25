import { liveEvents } from '../agents/live-calendars.mts';
import type { CalendarSource } from '../friends.mts';
import { friendDirectory } from './friends.mts';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { readJson } from '../http.mts';
import { RequestError, requireThat } from '../protocol.mts';
import { assertDatabaseRole, connectDatabase } from './database.mts';
import { intake } from './intake.mts';
import { oidcIdentity } from './identity.mts';
import type { Authenticate } from './identity.mts';
import { readReceipt } from './read.mts';

export function hostedServer(role: 'intake' | 'reader', pool: Pool, authenticate: Authenticate, calendar?: CalendarSource) {
  const mutate = intake(pool);
  const friends = friendDirectory(pool, calendar);
  return createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (req, res) => {
    let status = 200;
    let body: unknown;
    try {
      requireThat(req.headers.origin === undefined, 403, 'agent_clients_only');
      const method = req.method ?? '';
      const route = req.url ?? '';
      if (method === 'GET' && route === '/health') {
        await pool.query('SELECT 1');
        body = { ok: true };
      } else {
        const identity = await authenticate(req.headers.authorization);
        if (role === 'reader') {
          requireThat(method === 'GET', 404, 'not_found');
          body = await readReceipt(pool, route, identity.actor);
        } else {
          const input = method === 'PUT' ? await readJson(req) : undefined;
          const handle = route === '/friends' || route.startsWith('/friends/') ? friends : mutate;
          body = await handle(method, route, identity, input);
        }
      }
    } catch (error) {
      status = error instanceof RequestError ? error.status : 503;
      body = { error: error instanceof RequestError ? error.message : 'service_unavailable' };
      req.resume();
    }
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify(body));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const role = process.argv[2];
  if (role !== 'intake' && role !== 'reader') throw new Error('Choose intake or reader');
  const authenticate = oidcIdentity();
  const pool = connectDatabase();
  await assertDatabaseRole(pool, role === 'intake' ? 'pv_intake' : 'pv_reader');
  const maya = process.env.POCKETVEGAS_MAYA_FRIEND_CODE;
  const alex = process.env.POCKETVEGAS_ALEX_FRIEND_CODE;
  if (maya && maya === alex) throw new Error('Bind the two pilot calendars to different PocketVegas people');
  const pilotCalendar: CalendarSource = async (code, month, access) => {
    const agent = code === maya ? 'maya' : code === alex ? 'alex' : undefined;
    requireThat(agent, 503, 'calendar_unconnected');
    return liveEvents(agent, month, AbortSignal.timeout(18000), access);
  };
  const server = hostedServer(role, pool, authenticate, pilotCalendar);
  server.listen(Number(process.env.POCKETVEGAS_PORT ?? 4318), process.env.POCKETVEGAS_BIND ?? '127.0.0.1');
  const stop = () => server.close(() => { void pool.end(); });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
