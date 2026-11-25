import type { Pool } from 'pg';
import { opaqueId } from '../contract.mts';
import type { View } from '../contract.mts';
import { requireThat } from '../protocol.mts';

export async function readReceipt(pool: Pool, path: string, actor: string): Promise<View> {
  const id = /^\/rounds\/([^/]+)$/.exec(path)?.[1];
  requireThat(id && opaqueId.test(id), 404, 'not_found');
  const { rows: [receipt] } = await pool.query<{ state: string; answer: string | null }>(
    'SELECT * FROM pocketvegas.read_receipt($1, $2)', [id, actor]);
  requireThat(receipt, 404, 'not_found');
  if (receipt.state === 'pending') return { status: 'pending' };
  requireThat(receipt.state !== 'approval_expired', 410, 'approval_expired');
  requireThat(receipt.state === 'released' && receipt.answer !== null, 503, 'receipt_unavailable');
  return { answer: receipt.answer };
}
