import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { download, hostNames, newSeat, revoke, startSeat } from './matrix-host.js';

const root = await mkdtemp(join(tmpdir(), 'pv-code-expiry-')),
  seats = [];
try {
  const script = await download(root);
  for (const host of hostNames) seats.push(await newSeat(root, 'expiry-' + host, host));
  console.log('Awaiting natural expiry on three private staging registrations.');
  await delay(601000);
  for (const seat of seats) {
    const start = Date.now();
    await startSeat(seat, script, { expired: true });
    console.log(
      seat.host +
        ' rejected the expired code and verified after renewal in ' +
        (Date.now() - start) +
        ' ms'
    );
  }
} finally {
  try {
    for (const seat of seats) {
      await seat.stop();
      await revoke(seat);
    }
  } finally {
    // Codex may still be finishing a background plugin-cache rename on exit.
    await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  }
}
