import { setTimeout as pause } from 'node:timers/promises';
import { assertDatabaseRole, connectDatabase } from './database.mts';
import { expireRounds, resolveDueRound } from './resolve.mts';

const pool = connectDatabase();
let stopping = false;
const stop = () => { stopping = true; };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

try {
  await assertDatabaseRole(pool, 'pv_worker');
  while (!stopping) {
    try {
      await expireRounds(pool);
      for (let count = 0; count < 32 && !stopping; count++) {
        if (!(await resolveDueRound(pool))) break;
      }
      await pause(100);
    } catch {
      console.error('PocketVegas worker database operation failed');
      await pause(1000);
    }
  }
} finally {
  await pool.end();
}
