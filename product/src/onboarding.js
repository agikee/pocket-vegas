import { createHash, timingSafeEqual } from 'node:crypto';
import { ensure } from './input.js';

const routes = new Set(['/notice', '/health', '/signup', '/login', '/logout', '/pair', '/me',
  '/me/handle', '/consent', '/connector/status', '/connector/delegation', '/people/lookup',
  '/friends', '/friends/resolve', '/agents']);
const record = /^\/(?:agents\/[\da-f-]+(?:\/(?:pairing|hosted))?|friends\/[\da-f-]+(?:\/(?:access|field))?)$/i;

export function checkPilotRoute(path, scoped) {
  ensure(!scoped && (routes.has(path) || record.test(path)), 404, 'unavailable_in_pilot');
}

const hash = value => createHash('sha256').update(value).digest();
export function checkPilotBody(path, method, body, invite) {
  if (path === '/signup' && method === 'POST') {
    ensure(typeof invite === 'string' && invite.length >= 32, 503, 'signup_unavailable');
    ensure(typeof body?.inviteCode === 'string' && timingSafeEqual(hash(body.inviteCode), hash(invite)), 403, 'invalid_invitation');
    const { inviteCode, ...signup } = body;
    return signup;
  }
  if (path.startsWith('/agents') && Array.isArray(body?.scopes)) {
    ensure(body.scopes.every(scope => ['friends', 'access'].includes(scope)), 400, 'unavailable_in_pilot');
  }
  return body;
}

// Expiration is enforced at read time. Reclaim old rows in bounded batches while
// users sign in, so a suspended project never needs a periodic cleanup connection.
export async function prunePilotLogins(pool) {
  await pool.query(`WITH sessions AS (
    DELETE FROM pv.sessions WHERE expires_at <= now() AND digest IN (
      SELECT digest FROM pv.sessions WHERE expires_at <= now() ORDER BY expires_at LIMIT 32
    )
  ) DELETE FROM pv.auth_limits WHERE resets_at <= now() AND bucket IN (
    SELECT bucket FROM pv.auth_limits WHERE resets_at <= now() ORDER BY resets_at LIMIT 64
  )`);
}
