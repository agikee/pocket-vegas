import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { deliverReceipt } from './hermes-chat.mts';
import type { Receipt } from './hermes-chat.mts';
import type { Agent } from './calendars.mts';

// Only released public decisions are queued here. Each VM owns its own inbox.
export function receiptDelivery(directory: string, signal: AbortSignal, changed: () => void, sendReceipt = deliverReceipt) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'delivery.sqlite');
  const db = new DatabaseSync(path);
  chmodSync(path, 0o600);
  db.exec('CREATE TABLE IF NOT EXISTS delivery (id TEXT, owner TEXT, answer TEXT NOT NULL, PRIMARY KEY (id, owner))');
  const insert = db.prepare('INSERT INTO delivery VALUES (?, ?, ?)');
  const pending = db.prepare('SELECT id, owner, answer FROM delivery ORDER BY rowid');
  const ack = db.prepare('DELETE FROM delivery WHERE id=? AND owner=?');
  let working: Promise<void> | undefined;
  async function send() {
    // A failed VM stays queued while the other owner can receive its receipt.
    await Promise.all((['maya', 'alex'] as const).map(async agent => {
      for (const row of pending.all().filter(row => row.owner === agent)) {
        try {
          await sendReceipt(agent, String(row.id), { answer: String(row.answer) },
            AbortSignal.any([signal, AbortSignal.timeout(7000)]));
          ack.run(row.id!, agent);
          changed();
        } catch { break; }
      }
    }));
  }
  function flush() {
    if (!working) working = send().finally(() => { working = undefined; });
    return working;
  }
  const timer = setInterval(() => { void flush(); }, 5000);
  timer.unref();
  return {
    record(id: string, receipt: Receipt) {
      db.exec('BEGIN');
      try {
        for (const owner of ['maya', 'alex']) insert.run(id, owner, receipt.answer);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    waiting: (id: string) => pending.all().filter(row => row.id === id).map(row => row.owner as Agent),
    flush,
    close: async () => { clearInterval(timer); await working; db.close(); },
  };
}
