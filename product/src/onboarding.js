import { ensure } from './input.js';

const routes = new Set(['/ops/signup-health', '/notice', '/health', '/signup', '/login', '/logout', '/pair', '/me',
  '/auth/google/start','/auth/google/pending','/auth/google/signup','/auth/google/link',
  '/auth/password/start','/auth/password/reset','/me/deletion/start','/me/deletion/confirm',
  '/auth/email/start','/auth/email/open','/auth/email/pending',
  '/me/handle', '/consent', '/connector/status', '/connector/delegation', '/people/lookup',
  '/friends', '/friends/resolve', '/agents']);
const record = /^\/(?:agents\/[\da-f-]+(?:\/(?:pairing|hosted))?|friends\/[\da-f-]+(?:\/(?:access|field))?)$/i;

export function checkPilotRoute(path, scoped) {
  ensure(!scoped && (routes.has(path) || record.test(path)), 404, 'unavailable_in_pilot');
}

export function checkPilotBody(path, method, body) {
  if (path.startsWith('/agents') && Array.isArray(body?.scopes)) {
    ensure(body.scopes.every(scope => ['friends', 'access'].includes(scope)), 400, 'unavailable_in_pilot');
    ensure(!(Array.isArray(body.accessFields)&&body.accessFields.includes('profile')),400,'unavailable_in_pilot');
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
