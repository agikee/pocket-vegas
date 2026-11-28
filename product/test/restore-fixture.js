import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import pg from 'pg';
import { cleanup } from './harness.js';

export function restoreFixture(t, db) {
  const clone = 'pv_restore_' + randomUUID().replaceAll('-', '');
  const host = join(db.dir, 'socket'), port = db.env.PV_DB_PORT;
  const args = ['-h', host, '-p', port, '-U', 'pv_admin'];
  const dump = join(db.dir, clone + '.dump');
  function operator(...options) {
    const source = new URL('postgresql://pv_admin@localhost/pocketvegas');
    source.searchParams.set('host', host);
    source.port = port;
    return db.run('env', ['PV_ADMIN_DATABASE_URL=' + source.href,
      process.execPath, 'bin/recover-accounts.js', ...options]).toString().trim();
  }
  function psql(...options) {
    return db.run('psql', [...args, '-XAt', '-v', 'ON_ERROR_STOP=1', '-d', clone, ...options]).toString().trim();
  }
  function pool(role) {
    const p = new pg.Pool({ host, port, database: clone, user: 'pv_' + role + '_local' });
    cleanup(t, () => p.end());
    return p;
  }
  db.run('pg_dump', [...args, '-Fc', '--schema=pv', '-f', dump, 'pocketvegas']);
  db.run('psql', [...args, '-X', '-v', 'ON_ERROR_STOP=1', '-d', 'postgres', '-c',
    'CREATE DATABASE ' + clone + ' ALLOW_CONNECTIONS false', '-c',
    'REVOKE CONNECT ON DATABASE ' + clone + ' FROM PUBLIC,pv_api,pv_room,pv_decision; ' +
    'ALTER DATABASE ' + clone + ' ALLOW_CONNECTIONS true']);
  db.run('pg_restore', [...args, '--exit-on-error', '-d', clone, dump]);
  return { clone, operator, psql, pool };
}
