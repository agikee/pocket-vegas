import {waitUntil} from '@vercel/functions';
import pg from 'pg';
import { attachDatabasePool } from '@vercel/functions/db-connections';
import { isIP } from 'node:net';
import { createHandler } from '../../src/server.js';
import { verifyRole } from '../../src/db.js';

// Public metadata and rejected requests can be served while Neon is suspended.
let handler, pool, checked;
function checkedPool() {
  if (!checked) {
    const connectionString = process.env.PV_API_DATABASE_URL;
    if (!connectionString) throw Error('Missing pilot API database URL');
    if (!pool) {
      pool = new pg.Pool({ connectionString, max: 2, idleTimeoutMillis: 5000,
        allowExitOnIdle: true, connectionTimeoutMillis: 10000 });
      pool.on('error', () => console.error('Pilot database connection interrupted'));
      attachDatabasePool(pool);
    }
    checked = verifyRole(pool, 'api').then(() => pool).catch(err => { checked = undefined; throw err; });
  }
  return checked;
}
const db = {
  async connect() { return (await checkedPool()).connect(); },
  async query(...args) { return (await checkedPool()).query(...args); },
};
export default function serve(req, res) {
  handler ??= createHandler({
    mode: 'onboarding', defer:waitUntil, origin: process.env.PV_ORIGIN, pool: db,
    dotsPluginUrl: process.env.PV_DOTS_PLUGIN_URL,
    clientAddress(request) {
      const address = request.headers['x-vercel-forwarded-for'];
      return typeof address === 'string' && isIP(address) ? address : request.socket.remoteAddress;
    },
  });
  return handler(req, res);
}
