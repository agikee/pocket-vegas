import type { Pool } from 'pg';
import { noAgreement } from '../contract.mts';
import type { FactValues, Terms } from '../contract.mts';
import { evaluate } from '../protocol.mts';
import { transaction } from './database.mts';

export async function resolveDueRound(pool: Pool): Promise<boolean> {
  return transaction(pool, async db => {
    const { rows: [round] } = await db.query<{ id: string; canonical: string; cutoff: Date }>(`
      SELECT id, canonical, cutoff FROM pocketvegas.rounds
      WHERE admitted AND resolved_at IS NULL AND cutoff <= statement_timestamp() AND expires_at > statement_timestamp()
      ORDER BY cutoff, id LIMIT 1 FOR UPDATE SKIP LOCKED`);
    if (!round) return false;
    const { rows: seats } = await db.query<{ withdrawn_at: Date | null; payload: FactValues | null }>(`
      SELECT s.withdrawn_at, f.payload FROM pocketvegas.seats s
      LEFT JOIN pocketvegas.facts f ON s.round_id = f.round_id AND s.actor = f.actor AND f.valid_through >= $2
      WHERE s.round_id = $1 AND s.approved`, [round.id, round.cutoff]);
    const terms: Terms = JSON.parse(round.canonical);
    const facts = new Map(seats.flatMap(row => Object.entries(row.payload ?? {})));
    const withdrawn = seats.some(seat => seat.withdrawn_at !== null && seat.withdrawn_at < round.cutoff);
    const answer = seats.length === 2 && !withdrawn ? evaluate(terms.decision, facts) : noAgreement;
    await db.query('INSERT INTO pocketvegas.receipts(round_id, answer) VALUES ($1, $2)', [round.id, answer]);
    await db.query('UPDATE pocketvegas.rounds SET resolved_at = clock_timestamp() WHERE id = $1', [round.id]);
    await db.query('DELETE FROM pocketvegas.submissions WHERE round_id = $1', [round.id]);
    await db.query('DELETE FROM pocketvegas.facts WHERE round_id = $1', [round.id]);
    return true;
  });
}

export async function expireRounds(pool: Pool): Promise<void> {
  await pool.query(`
    DELETE FROM pocketvegas.rounds WHERE id IN (
      SELECT id FROM pocketvegas.rounds WHERE expires_at <= statement_timestamp()
      ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
    )`);
}
