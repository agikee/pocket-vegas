import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { receiptDelivery } from './receipt-delivery.mts';

test('an unavailable VM receives its queued decision after gateway restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pocketvegas-receipt-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const received: string[] = [];
  const receipt = { answer: 'SLOT_1' };
  const first = receiptDelivery(dir, signal, () => {}, async (owner, id, delivered) => {
    if (owner === 'alex') throw new Error('VM offline');
    assert.deepEqual(delivered, receipt);
    received.push(owner + '/' + id);
  });
  try {
    first.record('round', receipt);
    await first.flush();
    assert.deepEqual(first.waiting('round'), ['alex']);
  } finally { await first.close(); }

  const restart = receiptDelivery(dir, signal, () => {}, async (owner, id, delivered) => {
    assert.deepEqual(delivered, receipt);
    received.push(owner + '/' + id);
  });
  try {
    await restart.flush();
    await restart.flush();
    assert.deepEqual(restart.waiting('round'), []);
    assert.deepEqual(received, ['maya/round', 'alex/round']);
  } finally { await restart.close(); }
});
