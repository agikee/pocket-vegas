import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { terraModel } from '../delegates/terra.mts';
import { assertDatabaseRole, connectDatabase } from './database.mts';
import { runNextTerraRoom } from './terra.mts';

const key = process.env.POCKETVEGAS_TERRA_API_KEY;
const url = process.env.POCKETVEGAS_DATABASE_URL;
if (!key || !url) throw new Error('Configure the Terra service key and the pv_terra database connection.');
const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
process.once('SIGINT', () => stop.abort());

if (process.argv[2] === '--session') {
  const pool = connectDatabase();
  try {
    await assertDatabaseRole(pool, 'pv_terra');
    const generate = terraModel(() => key);
    while (!stop.signal.aborted && !(await runNextTerraRoom(pool, generate, stop.signal))) {
      await pause(500, undefined, { signal: stop.signal });
    }
  } catch {
    if (!stop.signal.aborted) process.exitCode = 1;
  } finally {
    await pool.end();
  }
} else {
  // One fresh process holds one conversation. Only the supervisor survives between rooms.
  while (!stop.signal.aborted) {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--session'], {
      env: { POCKETVEGAS_TERRA_API_KEY: key, POCKETVEGAS_DATABASE_URL: url },
      stdio: 'ignore',
    });
    const cancel = () => child.kill('SIGTERM');
    stop.signal.addEventListener('abort', cancel, { once: true });
    try {
      const [code] = await once(child, 'exit');
      if (code !== 0 && !stop.signal.aborted) await pause(1000);
    } finally {
      stop.signal.removeEventListener('abort', cancel);
    }
  }
}
