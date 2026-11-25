import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { opaqueId } from '../contract.mts';
import { friendView, pair, sharedCalendar, updateFriend } from '../friends.mts';
import type { CalendarSource, Friendship } from '../friends.mts';
import { requireThat } from '../protocol.mts';
import { transaction } from './database.mts';
import type { Identity } from './identity.mts';

// This owner-facing API is separate from both agent admission and the receipt reader.
export function friendDirectory(pool: Pool, calendar?: CalendarSource) {
  return async (method: string, path: string, identity: Identity, raw: unknown) => {
    requireThat(identity.ownerSession, 403, 'owner_session_required');
    const owner = await transaction(pool, async db => {
      const registered = await db.query('SELECT 1 FROM pocketvegas.accounts WHERE actor=$1 AND disabled_at IS NULL', [identity.actor]);
      requireThat(registered.rowCount, 404, 'not_found');
      await db.query('INSERT INTO pocketvegas.friend_accounts(person,code) VALUES($1,$2) ON CONFLICT(person) DO NOTHING',
        [identity.person, randomUUID()]);
      const { rows } = await db.query<{ code: string }>('SELECT code FROM pocketvegas.friend_accounts WHERE person=$1', [identity.person]);
      return rows[0]!.code;
    });
    if (method === 'GET' && path === '/friends') {
      const { rows } = await pool.query<{ first_id: string; second_id: string; state: Friendship }>(`
        SELECT first_id,second_id,state FROM pocketvegas.friendships WHERE first_id=$1 OR second_id=$1
        ORDER BY first_id,second_id`, [owner]);
      return { code: owner, friends: rows.map(row => friendView(owner, row.first_id === owner ? row.second_id : row.first_id, row.state)) };
    }
    const match = /^\/friends\/([^/]+)(?:\/calendar\?month=([0-9-]+))?$/.exec(path);
    const peer = match?.[1];
    requireThat(peer && opaqueId.test(peer) && peer === peer.toLowerCase(), 404, 'not_found');
    const ids = pair(owner, peer);
    const select = 'SELECT state FROM pocketvegas.friendships WHERE first_id=$1 AND second_id=$2';
    if (method === 'GET' && match?.[2]) {
      return sharedCalendar(owner, peer, match[2], async () =>
        (await pool.query<{ state: Friendship }>(select, ids)).rows[0]?.state,
      async (code, month, access) => {
        requireThat(calendar, 503, 'calendar_unconnected');
        return calendar(code, month, access);
      });
    }
    requireThat(method === 'PUT' && !match?.[2], 404, 'not_found');
    return transaction(pool, async db => {
      const found = await db.query('SELECT 1 FROM pocketvegas.friend_accounts WHERE code=$1', [peer]);
      requireThat(found.rowCount, 404, 'not_found');
      // Serialize requests in both directions, including when no row exists yet.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [ids.join('/')]);
      const current = (await db.query<{ state: Friendship }>(select, ids)).rows[0]?.state;
      const next = updateFriend(owner, peer, current, raw);
      if (next) {
        await db.query(`INSERT INTO pocketvegas.friendships(first_id,second_id,state) VALUES ($1,$2,$3)
          ON CONFLICT(first_id,second_id) DO UPDATE SET state=excluded.state`, [...ids, next]);
      } else await db.query('DELETE FROM pocketvegas.friendships WHERE first_id=$1 AND second_id=$2', ids);
      return friendView(owner, peer, next);
    });
  };
}
