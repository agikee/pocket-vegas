import pg from 'pg';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const productRoot = fileURLToPath(new URL('../', import.meta.url));
export const stateDir = resolve(process.env.PV_STATE_DIR || resolve(productRoot, '.local'));

export function database(role = 'api') {
  const connectionString = process.env['PV_' + role.toUpperCase() + '_DATABASE_URL'];
  if (process.env.NODE_ENV === 'production' && !connectionString) throw new Error('Configure the database URL for ' + role);
  const pool = new pg.Pool({
    ...(connectionString ? { connectionString } : {
      host: resolve(stateDir, 'socket'), database: 'pocketvegas',
      port: Number(process.env.PV_DB_PORT || 55479), user: role === 'admin' ? 'pv_admin' : 'pv_' + role + '_local',
    }),
    connectionTimeoutMillis: 4000, statement_timeout: 8000, idle_in_transaction_session_timeout: 15000,
  });
  pool.on('error', () => console.error('Database connection interrupted'));
  return pool;
}

export async function transaction(pool, run) {
  const db = await pool.connect();
  let committing=false,discard=false;
  try {
    await db.query('BEGIN');
    const result = await run(db);
    committing=true;
    await db.query('COMMIT');
    return result;
  } catch (error) {
    if(committing)discard=true;
    else{try{await db.query('ROLLBACK');}catch{discard=true;}}
    throw error;
  } finally {
    db.release(discard);
  }
}

export async function row(db, sql, args = []) {
  return (await db.query(sql, args)).rows[0];
}

export async function verifyRole(pool, role) {
  const { rows: [account] } = await pool.query(`
    SELECT r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolbypassrls AS elevated,
      ARRAY(SELECT p.rolname::text FROM pg_roles p WHERE p.rolname IN ('pv_api','pv_decision','pv_room') AND pg_has_role(current_user,p.oid,'MEMBER')) AS roles
    FROM pg_roles r WHERE rolname=current_user`);
  if (account.elevated || String(account.roles) !== 'pv_' + role) throw new Error('Use a dedicated ' + role + ' database login');
}
