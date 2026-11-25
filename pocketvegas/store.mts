import { DatabaseSync } from 'node:sqlite';
import { fingerprint, noAgreement, sides } from './contract.mts';
import type { FactValues, Terms } from './contract.mts';
import { evaluate, meetingHorizon, parseSnapshot, parseTerms, requireThat, retention } from './protocol.mts';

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
  withdrawnAt: number | null;
  snapshotId: string | null;
  facts: string | null;
  validThrough: number | null;
}

function ready(seats: Seat[]): boolean {
  return seats.length === 2 && seats.every(seat => seat.approved === 1);
}

// Only public terms and approved decision fields fit this schema.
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
      withdrawnAt INTEGER, snapshotId TEXT, facts TEXT, validThrough INTEGER,
      PRIMARY KEY (round_id, owner)
    );
    CREATE TABLE IF NOT EXISTS submissions (
      round_id TEXT NOT NULL,
      owner TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY (round_id, owner, id),
      FOREIGN KEY (round_id, owner) REFERENCES seats(round_id, owner) ON DELETE CASCADE
    );
  `);
  const get = db.prepare('SELECT * FROM rounds WHERE id = ?');
  const seats = db.prepare('SELECT * FROM seats WHERE round_id = ?');
  const expire = db.prepare('DELETE FROM rounds WHERE release <= ?');
  const due = db.prepare('SELECT * FROM rounds WHERE cutoff <= ? AND answer IS NULL');
  const submission = db.prepare('SELECT digest FROM submissions WHERE round_id = ? AND owner = ? AND id = ?');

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

  // The scheduler and overdue receipt reads use the same transaction and rule.
  function freeze(round: Round, pair: Seat[]): string {
    if (round.answer !== null) return round.answer;
    const { decision }: Terms = JSON.parse(round.terms);
    const facts = new Map<string, FactValues[string]>();
    for (const seat of pair) {
      if (seat.facts !== null && seat.validThrough !== null && seat.validThrough >= round.cutoff) {
        const values: FactValues = JSON.parse(seat.facts);
        for (const [key, value] of Object.entries(values)) facts.set(key, value);
      }
    }
    const withdrewBeforeCutoff = pair.some(seat => seat.withdrawnAt !== null && seat.withdrawnAt < round.cutoff);
    const answer = ready(pair) && !withdrewBeforeCutoff ? evaluate(decision, facts) : noAgreement;
    db.prepare('UPDATE rounds SET answer = ? WHERE id = ?').run(answer, round.id);
    db.prepare('UPDATE seats SET facts = NULL, validThrough = NULL WHERE round_id = ?').run(round.id);
    db.prepare('DELETE FROM submissions WHERE round_id = ?').run(round.id);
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
      const pair = round ? seats.all(id) as unknown as Seat[] : [];
      const own = pair.find(seat => seat.owner === owner);

      if (method === 'PUT' && !action) {
        if (round) requireThat(own && own.withdrawnAt === null, 404, 'not_found');
        const terms = parseTerms(raw);
        const canonical = JSON.stringify(terms);
        requireThat(terms.owners.includes(owner), 404, 'not_found');
        const cutoff = Date.parse(terms.cutoff);
        if (!round) {
          requireThat(now < cutoff && cutoff <= now + retention &&
            terms.decision.candidates.every(candidate => !('start' in candidate) ||
              Date.parse(candidate.start) <= now + meetingHorizon));
          expire.run(now - retention);
          const count = db.prepare('SELECT COUNT(*) AS n FROM rounds').get();
          requireThat(count && Number(count.n) < 512, 503, 'at_capacity');
          db.prepare('INSERT INTO rounds (id, terms, cutoff, release) VALUES (?, ?, ?, ?)')
            .run(id, canonical, cutoff, Date.parse(terms.release));
          const seat = db.prepare('INSERT INTO seats (round_id, owner) VALUES (?, ?)');
          for (const participant of terms.owners) seat.run(id, participant);
        } else {
          requireThat(canonical === round.terms, 409, 'terms_mismatch');
          requireThat(now < round.cutoff, 409, 'intake_closed');
          // Once admitted, a peer's withdrawal must not change the readiness acknowledgment.
          requireThat(ready(pair) || pair.every(seat => seat.withdrawnAt === null), 409, 'approval_expired');
        }
        db.prepare('UPDATE seats SET approved = 1 WHERE round_id = ? AND owner = ?').run(id, owner);
        return { ready: ready(seats.all(id) as unknown as Seat[]) };
      }

      requireThat(round && own?.approved, 404, 'not_found');
      if (method === 'DELETE' && action === 'grant') {
        if (own.withdrawnAt === null) {
          if (now >= round.cutoff) freeze(round, pair);
          db.prepare('UPDATE seats SET withdrawnAt = ?, facts = NULL, validThrough = NULL WHERE round_id = ? AND owner = ?')
            .run(now, id, owner);
          db.prepare('DELETE FROM submissions WHERE round_id = ? AND owner = ?').run(id, owner);
        }
        return { withdrawn: true };
      }

      requireThat(own.withdrawnAt === null, 404, 'not_found');
      if (method === 'PUT' && action === 'facts') {
        requireThat(round.answer === null && now < round.cutoff, 409, 'intake_closed');
        requireThat(ready(pair), 409, 'approval_required');
        const terms: Terms = JSON.parse(round.terms);
        const side = sides[terms.owners.indexOf(owner)]!;
        const next = parseSnapshot(raw, terms.decision, side);
        const digest = fingerprint(JSON.stringify(next));
        const previous = submission.get(id, owner, next.id);
        if (previous) {
          requireThat(previous.digest === digest, 409, 'submission_conflict');
          return { accepted: true };
        }
        requireThat(next.replaces === own.snapshotId, 409, 'submission_conflict');
        db.prepare('INSERT INTO submissions (round_id, owner, id, digest) VALUES (?, ?, ?, ?)')
          .run(id, owner, next.id, digest);
        db.prepare('UPDATE seats SET snapshotId = ?, facts = ?, validThrough = ? WHERE round_id = ? AND owner = ?')
          .run(next.id, JSON.stringify(next.facts), Date.parse(next.validThrough), id, owner);
        return { accepted: true };
      }
      requireThat(method === 'GET' && !action, 404, 'not_found');
      if (now < round.release) return { status: 'pending' };
      requireThat(ready(pair), 410, 'approval_expired');
      return { answer: freeze(round, pair) };
    });
  }

  return { dispatch, sweep, close: () => db.close() };
}
