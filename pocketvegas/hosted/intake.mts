import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { fingerprint, opaqueId } from '../contract.mts';
import type { Terms } from '../contract.mts';
import { meetingHorizon, parseSnapshot, requireThat, retention, reviewTerms } from '../protocol.mts';
import { acceptOpenAI, openaiPolicy, openaiStatus, withdrawOpenAI } from './consent.mts';
import { databaseTime, transaction } from './database.mts';
import type { Identity } from './identity.mts';

interface Account {
  actor: string;
  person: string;
  handle: string;
  disabled_at: Date | null;
}
interface Round {
  id: string;
  requester: string;
  recipient_handle: string;
  canonical: string;
  digest: string;
  cutoff: Date;
  expires_at: Date;
  admitted: boolean;
}
interface Seat {
  approved: boolean;
  withdrawn_at: Date | null;
}

function object(raw: unknown, fields: string[]): Record<string, unknown> {
  requireThat(raw !== null && typeof raw === 'object' && !Array.isArray(raw) &&
    Object.keys(raw).length === fields.length && fields.every(key => Object.hasOwn(raw, key)));
  return raw as Record<string, unknown>;
}

export function intake(pool: Pool) {
  return async (method: string, path: string, identity: Identity, raw: unknown): Promise<unknown> => {
    const actor = identity.actor;
    return transaction(pool, async db => {
      if (method === 'GET' && path === '/signup/openai-notice') return openaiPolicy;
      const signupConsent = method === 'PUT' && path === '/account' && raw !== null && typeof raw === 'object' && Object.hasOwn(raw, 'openaiConsent');
      if (method === 'PUT' && path === '/account') {
        object(raw, signupConsent ? ['openaiConsent'] : []);
        await db.query('INSERT INTO pocketvegas.accounts(actor, person, handle) VALUES($1, $2, $3) ON CONFLICT (actor) DO NOTHING',
          [actor, identity.person, randomUUID()]);
      }
      // Lock the caller across mutations so invitation retries and disconnects are serialized.
      const { rows: [account] } = await db.query<Account>('SELECT * FROM pocketvegas.accounts WHERE actor = $1 FOR UPDATE', [actor]);
      requireThat(account?.disabled_at === null, 404, 'not_found');

      if (signupConsent || path === '/account/openai-consent') {
        requireThat(identity.ownerSession, 403, 'owner_session_required');
        if (signupConsent) {
          const choice = object(raw, ['openaiConsent']).openaiConsent;
          if (choice === null) await withdrawOpenAI(db, account.person);
          else await acceptOpenAI(db, account.person, choice);
        } else {
          if (method === 'DELETE') await withdrawOpenAI(db, account.person);
          else if (method === 'PUT') await acceptOpenAI(db, account.person, object(raw, ['version']).version);
          else requireThat(method === 'GET', 404, 'not_found');
          return openaiStatus(db, account.person);
        }
      }
      if (path === '/account') {
        if (method === 'DELETE') {
          if (identity.ownerSession) await withdrawOpenAI(db, account.person);
          await db.query('UPDATE pocketvegas.accounts SET disabled_at = clock_timestamp() WHERE actor = $1', [actor]);
          return { disconnected: true };
        }
        requireThat(method === 'GET' || method === 'PUT', 404, 'not_found');
        return { owner: actor, handle: account.handle };
      }
      if (path === '/capabilities' && method === 'GET') {
        return { topics: ['designReview', 'committedUsdOffer'], operations: ['all', 'contains', 'gte', 'isTrue'], maxChoices: 3 };
      }
      const contact = /^\/contacts\/([^/]+)$/.exec(path)?.[1];
      if (contact && opaqueId.test(contact)) {
        if (method === 'PUT') {
          object(raw, []);
          await db.query('INSERT INTO pocketvegas.contacts (recipient, sender_handle) VALUES ($1, $2) ON CONFLICT DO NOTHING',
            [actor, contact]);
          return { allowed: true };
        }
        requireThat(method === 'DELETE', 404, 'not_found');
        await db.query('DELETE FROM pocketvegas.contacts WHERE recipient = $1 AND sender_handle = $2', [actor, contact]);
        return { allowed: false };
      }

      if (method === 'GET' && path === '/invitations') {
        const { rows } = await db.query<Pick<Round, 'id' | 'digest' | 'canonical'>>(`
          SELECT r.id, r.digest, r.canonical FROM pocketvegas.rounds r
          JOIN pocketvegas.seats s ON s.round_id = r.id
          WHERE s.actor = $1 AND NOT s.approved AND s.withdrawn_at IS NULL AND r.cutoff > clock_timestamp()
          ORDER BY r.cutoff, r.id LIMIT 100`, [actor]);
        return { invitations: rows.map(({ id, digest, canonical }) => ({ id, digest, terms: JSON.parse(canonical) })) };
      }
      const invitation = /^\/invitations\/([^/]+)$/.exec(path)?.[1];
      if (method === 'PUT' && invitation && opaqueId.test(invitation)) {
        const body = object(raw, ['recipient', 'terms']);
        const handle = body.recipient;
        requireThat(typeof handle === 'string' && opaqueId.test(handle));
        const { terms, canonical, digest } = reviewTerms(body.terms);
        requireThat(terms.owners[0] === actor && handle !== account.handle);
        const { rows: [existing] } = await db.query<Round>('SELECT * FROM pocketvegas.rounds WHERE id = $1', [invitation]);
        if (existing) {
          requireThat(existing.requester === actor, 404, 'not_found');
          requireThat(existing.digest === digest && existing.recipient_handle === handle, 409, 'terms_mismatch');
          return { received: true };
        }
        const now = (await databaseTime(db)).getTime();
        const cutoff = Date.parse(terms.cutoff);
        requireThat(now < cutoff && cutoff <= now + retention &&
          terms.decision.candidates.every(c => !('start' in c) || Date.parse(c.start) <= now + meetingHorizon));
        const { rows: [counts] } = await db.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM pocketvegas.rounds WHERE requester = $1 AND expires_at > clock_timestamp()', [actor]);
        requireThat(counts && counts.count < 32, 429, 'request_limit');
        const inserted = await db.query(`
          INSERT INTO pocketvegas.rounds(id, requester, recipient_handle, canonical, digest, cutoff, release_at, expires_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING`,
        [invitation, actor, handle, canonical, digest, terms.cutoff, terms.release, new Date(Date.parse(terms.release) + retention)]);
        requireThat(inserted.rowCount === 1, 404, 'not_found');
        await db.query('INSERT INTO pocketvegas.seats(round_id, actor, approved) VALUES ($1, $2, true)', [invitation, actor]);
        // An unpermitted invite has the same requester-facing receipt lifecycle as an ignored invite.
        await db.query(`
          INSERT INTO pocketvegas.seats(round_id, actor, approved)
          SELECT $1, a.actor, false FROM pocketvegas.accounts a
          JOIN pocketvegas.contacts c ON c.recipient = a.actor
          WHERE a.handle = $2 AND a.actor = $3 AND a.person <> $4
            AND a.disabled_at IS NULL AND c.sender_handle = $5`,
        [invitation, handle, terms.owners[1], identity.person, account.handle]);
        return { received: true };
      }

      const match = /^\/rounds\/([^/]+)(?:\/(facts|grant))?$/.exec(path);
      const id = match?.[1];
      const action = match?.[2];
      requireThat(id && opaqueId.test(id), 404, 'not_found');
      const { rows: [round] } = await db.query<Round>('SELECT * FROM pocketvegas.rounds WHERE id = $1 FOR UPDATE', [id]);
      const now = await databaseTime(db);
      requireThat(round && now < round.expires_at, 404, 'not_found');
      const { rows: [seat] } = await db.query<Seat>(
        'SELECT approved, withdrawn_at FROM pocketvegas.seats WHERE round_id = $1 AND actor = $2', [id, actor]);
      requireThat(seat, 404, 'not_found');

      if (method === 'DELETE' && action === 'grant') {
        await db.query('UPDATE pocketvegas.seats SET withdrawn_at = COALESCE(withdrawn_at, $3) WHERE round_id = $1 AND actor = $2',
          [id, actor, now]);
        if (now < round.cutoff) await db.query('DELETE FROM pocketvegas.facts WHERE round_id = $1 AND actor = $2', [id, actor]);
        return { withdrawn: true };
      }

      requireThat(seat.withdrawn_at === null, 404, 'not_found');
      requireThat(method === 'PUT', 404, 'not_found');
      requireThat(now < round.cutoff, 409, 'intake_closed');

      if (!action) {
        const { digest } = object(raw, ['digest']);
        requireThat(digest === round.digest, 409, 'terms_mismatch');
        if (!seat.approved) {
          const { rows: [permitted] } = await db.query(`
            SELECT 1 FROM pocketvegas.accounts a
            JOIN pocketvegas.contacts c ON c.sender_handle = a.handle
            JOIN pocketvegas.seats s ON s.actor = a.actor AND s.round_id = $1
            WHERE a.actor = $2 AND c.recipient = $3 AND a.disabled_at IS NULL AND s.withdrawn_at IS NULL`,
          [id, round.requester, actor]);
          requireThat(permitted, 404, 'not_found');
          await db.query('UPDATE pocketvegas.seats SET approved = true WHERE round_id = $1 AND actor = $2', [id, actor]);
          await db.query('UPDATE pocketvegas.rounds SET admitted = true WHERE id = $1', [id]);
        }
        return { ready: round.admitted || !seat.approved };
      }

      requireThat(action === 'facts' && seat.approved, 404, 'not_found');
      requireThat(round.admitted, 409, 'approval_required');
      const terms: Terms = JSON.parse(round.canonical);
      const snapshot = parseSnapshot(raw, terms.decision, actor === round.requester ? 'requester' : 'recipient');
      const digest = fingerprint(JSON.stringify(snapshot));
      const { rows: [replay] } = await db.query<{ digest: string }>(
        'SELECT digest FROM pocketvegas.submissions WHERE round_id = $1 AND actor = $2 AND id = $3', [id, actor, snapshot.id]);
      if (replay) {
        requireThat(replay.digest === digest, 409, 'submission_conflict');
        return { accepted: true };
      }
      const { rows: [current] } = await db.query<{ submission_id: string }>(
        'SELECT submission_id FROM pocketvegas.facts WHERE round_id = $1 AND actor = $2', [id, actor]);
      requireThat((current?.submission_id ?? null) === snapshot.replaces, 409, 'submission_conflict');
      await db.query('INSERT INTO pocketvegas.submissions (round_id, actor, id, digest) VALUES ($1,$2,$3,$4)',
        [id, actor, snapshot.id, digest]);
      await db.query(`
        INSERT INTO pocketvegas.facts (round_id, actor, submission_id, payload, valid_through) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (round_id, actor) DO UPDATE
        SET submission_id = EXCLUDED.submission_id, payload = EXCLUDED.payload, valid_through = EXCLUDED.valid_through`,
      [id, actor, snapshot.id, JSON.stringify(snapshot.facts), snapshot.validThrough]);
      return { accepted: true };
    });
  };
}
