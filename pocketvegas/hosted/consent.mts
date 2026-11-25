import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { requireThat } from '../protocol.mts';

export const openaiPolicy = {
  version: 'openai-scheduling-v1',
  notice: 'I agree that PocketVegas may send my approved scheduling context and the private room conversation so far to OpenAI to generate replies. This applies when both owners agree and the room terms specify OpenAI. The owners receive only the scheduling result. I can withdraw this permission in settings to stop future requests. Information already sent cannot be recalled.',
} as const;

export async function acceptOpenAI(db: PoolClient, person: string, version: unknown) {
  requireThat(version === openaiPolicy.version, 409, 'review_current_openai_notice');
  await db.query(`
    INSERT INTO pocketvegas.openai_consents(person, version, grant_id) VALUES($1,$2,$3)
    ON CONFLICT (person) DO UPDATE SET version = EXCLUDED.version, grant_id = EXCLUDED.grant_id,
      accepted_at = clock_timestamp(), revoked_at = NULL
    WHERE openai_consents.revoked_at IS NOT NULL OR openai_consents.version <> EXCLUDED.version`,
  [person, version, randomUUID()]);
}

export async function withdrawOpenAI(db: PoolClient, person: string) {
  await db.query('UPDATE pocketvegas.openai_consents SET revoked_at = clock_timestamp() WHERE person = $1 AND revoked_at IS NULL', [person]);
}

export async function openaiStatus(db: PoolClient, person: string) {
  const { rows: [consent] } = await db.query<{ accepted_at: Date }>(`
    SELECT accepted_at FROM pocketvegas.openai_consents WHERE person = $1 AND version = $2 AND revoked_at IS NULL`,
  [person, openaiPolicy.version]);
  return { ...openaiPolicy, acceptedAt: consent?.accepted_at.toISOString() ?? null };
}
