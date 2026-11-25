// The provider worker can read only the approved inputs for its claimed conversation.
// The decision worker and receipt service run separately.
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { runDialogue, type Model } from '../room/dialogue.mts';
import type { Candidate, FactValues } from '../contract.mts';
import { transaction } from './database.mts';
import { openaiPolicy } from './consent.mts';

interface Context {
  cutoff: Date;
  candidates: Candidate[];
  requester_facts: FactValues;
  recipient_facts: FactValues;
}

export async function runNextTerraRoom(pool: Pool, model: Model, stop: AbortSignal): Promise<boolean> {
  stop.throwIfAborted();
  const claim = randomUUID();
  const { rows: [job] } = await pool.query<{ id: string | null }>(
    'SELECT pocketvegas.claim_terra_room($1,$2) AS id', [openaiPolicy.version, claim]);
  if (!job?.id) return false;

  const projection = 'pocketvegas.terra_room_input($1,$2,$3)';
  const params = [job.id, claim, openaiPolicy.version];
  const { rows: [input] } = await pool.query<Context>('SELECT * FROM ' + projection, params);
  if (!input) return true;
  const remaining = Math.min(90_000, input.cutoff.getTime() - Date.now());
  if (remaining <= 0) return true;
  const signal = AbortSignal.any([stop, AbortSignal.timeout(remaining)]);
  await runDialogue({
    question: 'Find an approved 30-minute design review time. Candidate times in UTC: ' + JSON.stringify(input.candidates),
    requester: JSON.stringify(input.requester_facts), recipient: JSON.stringify(input.recipient_facts),
    cutoff: input.cutoff.toISOString(),
  }, async (messages, turnSignal, side) => {
    const turn = await transaction(pool, async db => {
      const authorized = await db.query('SELECT 1 FROM ' + projection, params);
      if (!authorized.rowCount || turnSignal.aborted || Date.now() >= input.cutoff.getTime()) return;
      // Dispatch while the two consent rows are share-locked. Commit before waiting on the network.
      // A withdrawal that commits first blocks dispatch. A dispatched request is already in flight.
      const reply = model(messages, turnSignal, side).catch(() => '');
      return { reply };
    });
    return turn ? await turn.reply : '';
  }, signal);
  return true;
}
