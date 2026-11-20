import { DatabaseSync } from 'node:sqlite';
import { parseSnapshot, parseTerms, requireThat, retention, selectSlot } from './protocol.mts';
import { fingerprint, type Terms } from './contract.mts';

interface Round {
  id: string;
  terms: string;
  cutoff: number;
  release: number;
  answer: string | null;
}
interface Seat {
  owner: string;
  approved: number;
  version: number;
  mask: number;
  validThrough: number;
}

// A local, trusted service. Only public terms and approved decision fields fit this schema.
export function openStore(path = ':memory:', clock: () => number = Date.now) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 2000;
    CREATE TABLE IF NOT EXISTS rounds (
      id TEXT PRIMARY KEY, terms TEXT NOT NULL, cutoff INTEGER NOT NULL,
      release INTEGER NOT NULL, answer TEXT
    );
    CREATE TABLE IF NOT EXISTS seats (
      round_id TEXT NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
      owner TEXT NOT NULL, approved INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 0, mask INTEGER NOT NULL DEFAULT 0,
      validThrough INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (round_id, owner)
    );
  `);
  const get = db.prepare('SELECT * FROM rounds WHERE id = ?');
  const seats = db.prepare('SELECT * FROM seats WHERE round_id = ?');
  const expire = db.prepare('DELETE FROM rounds WHERE release <= ?');
  const due = db.prepare('SELECT * FROM rounds WHERE cutoff <= ? AND answer IS NULL');

  function transaction<T>(work: (now: number) => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work(clock());
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // Called by the local scheduler and by a due receipt read after a restart.
  // Intake stops at the same cutoff even if the scheduler was offline.
  function freeze(round: Round, pair: Seat[]): string {
    if (round.answer !== null) return round.answer;
    const terms: Terms = JSON.parse(round.terms);
    const [a, b] = pair;
    if (!a || !b) throw new Error('Incomplete round');
    const eligible = (seat: Seat) => seat.validThrough >= round.cutoff ? seat.mask : 0;
    const answer = a.approved && b.approved
      ? selectSlot(terms.slots, eligible(a), eligible(b)) : 'EXPIRED';
    db.prepare('UPDATE rounds SET answer = ? WHERE id = ?').run(answer, round.id);
    db.prepare('UPDATE seats SET mask = 0, validThrough = 0 WHERE round_id = ?').run(round.id);
    return answer;
  }

  function sweep() {
    transaction(now => {
      expire.run(now - retention);
      for (const row of due.all(now)) {
        const round = row as unknown as Round;
        freeze(round, seats.all(round.id) as unknown as Seat[]);
      }
    });
  }

  function dispatch(method: string, id: string, action: string | undefined, key: string, raw: unknown) {
    const owner = fingerprint(key);
    return transaction(now => {
      const round = get.get(id) as unknown as Round | undefined;
      if (round) requireThat(now < round.release + retention, 404, 'not_found');

      if (method === 'PUT' && !action) {
        const terms = parseTerms(raw);
        requireThat(terms.owners.includes(owner), 404, 'not_found');
        const canonical = JSON.stringify(terms);
        const cutoff = Date.parse(terms.cutoff);
        if (!round) {
          requireThat(now < cutoff && cutoff <= now + retention &&
            terms.slots.every(slot => Date.parse(slot) <= now + 90 * 86_400_000));
          expire.run(now - retention);
          const count = db.prepare('SELECT COUNT(*) AS n FROM rounds').get();
          requireThat(count && Number(count.n) < 512, 503, 'at_capacity');
          db.prepare('INSERT INTO rounds (id, terms, cutoff, release) VALUES (?, ?, ?, ?)')
            .run(id, canonical, cutoff, Date.parse(terms.release));
          const seat = db.prepare('INSERT INTO seats (round_id, owner) VALUES (?, ?)');
          for (const participant of terms.owners) seat.run(id, participant);
        } else {
          requireThat(seats.all(id).some(s => s.owner === owner), 404, 'not_found');
          requireThat(canonical === round.terms, 409, 'terms_mismatch');
          requireThat(round.answer === null && now < cutoff, 409, 'intake_closed');
        }
        db.prepare('UPDATE seats SET approved = 1 WHERE round_id = ? AND owner = ?').run(id, owner);
        return { ready: seats.all(id).every(s => s.approved === 1) };
      }

      requireThat(round, 404, 'not_found');
      const pair = seats.all(id) as unknown as Seat[];
      const own = pair.find(s => s.owner === owner);
      requireThat(own?.approved, 404, 'not_found');
      if (method === 'PUT' && action === 'availability') {
        requireThat(round.answer === null && now < round.cutoff, 409, 'intake_closed');
        requireThat(pair.every(s => s.approved === 1), 409, 'approval_required');
        const terms: Terms = JSON.parse(round.terms);
        const next = parseSnapshot(raw, terms.slots);
        if (next.version === own.version && next.mask === own.mask && next.validThrough === own.validThrough) {
          return { accepted: true };
        }
        requireThat(next.version > own.version, 409, 'version_conflict');
        db.prepare('UPDATE seats SET version = ?, mask = ?, validThrough = ? WHERE round_id = ? AND owner = ?')
          .run(next.version, next.mask, next.validThrough, id, owner);
        return { accepted: true };
      }
      requireThat(method === 'GET' && !action, 404, 'not_found');
      if (now < round.release) return { status: 'pending' };
      requireThat(pair.every(s => s.approved === 1), 410, 'approval_expired');
      return { answer: freeze(round, pair) };
    });
  }

  return { dispatch, sweep, close: () => db.close() };
}
