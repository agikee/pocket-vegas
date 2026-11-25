import pg from 'pg';
import type { Pool, PoolClient } from 'pg';

export function connectDatabase(env = process.env) {
  const connectionString = env.POCKETVEGAS_DATABASE_URL;
  if (!connectionString) throw new Error('Set POCKETVEGAS_DATABASE_URL for this process');
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  pool.on('error', () => console.error('PocketVegas idle database connection failed'));
  return pool;
}

export async function transaction<T>(pool: Pool, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export async function databaseTime(db: PoolClient): Promise<Date> {
  const { rows } = await db.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  return rows[0]!.now;
}

const roles = ['pv_intake', 'pv_reader', 'pv_worker', 'pv_terra'] as const;

export async function assertDatabaseRole(pool: Pool, expected: typeof roles[number]): Promise<void> {
  const { rows: [row] } = await pool.query<{ elevated: boolean; memberships: string[] }>(`
    SELECT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb) AS elevated,
      ARRAY(SELECT role FROM unnest($1::text[]) AS allowed(role)
        WHERE pg_has_role(current_user, role, 'MEMBER')) AS memberships
    FROM pg_roles r WHERE r.rolname = current_user`, [roles]);
  if (!row || row.elevated || row.memberships.length !== 1 || row.memberships[0] !== expected) {
    throw new Error('Database credentials must belong to the ' + expected + ' runtime role');
  }
}
