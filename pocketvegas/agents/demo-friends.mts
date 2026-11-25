import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { friendView, pair, updateFriend } from '../friends.mts';
import type { Friendship } from '../friends.mts';

export const demoPeople = { maya: 'Maya', alex: 'Alex', sam: 'Sam' } as const;
export type DemoPerson = keyof typeof demoPeople;
export function demoFriends(directory: string, source: 'google' | 'sample') {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, 'friends-' + source + '.sqlite'));
  db.exec('PRAGMA busy_timeout = 3000; CREATE TABLE IF NOT EXISTS friends (first TEXT, second TEXT, state TEXT NOT NULL, PRIMARY KEY(first, second))');
  const get = db.prepare('SELECT state FROM friends WHERE first = ? AND second = ?');
  const save = db.prepare('INSERT INTO friends VALUES (?, ?, ?) ON CONFLICT(first,second) DO UPDATE SET state=excluded.state');
  const erase = db.prepare('DELETE FROM friends WHERE first = ? AND second = ?');
  function current(owner: string, peer: string): Friendship | undefined {
    const row = get.get(...pair(owner, peer));
    return row ? JSON.parse(String(row.state)) : undefined;
  }
  function list(owner: DemoPerson) {
    return Object.entries(demoPeople).filter(([id]) => id !== owner).map(([id, name]) =>
      ({ ...friendView(owner, id, current(owner, id)), name }));
  }
  return { current, list, close: () => db.close(), update(owner: DemoPerson, peer: DemoPerson, raw: unknown) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const next = updateFriend(owner, peer, current(owner, peer), raw);
      if (next) save.run(...pair(owner, peer), JSON.stringify(next));
      else erase.run(...pair(owner, peer));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } };
}
