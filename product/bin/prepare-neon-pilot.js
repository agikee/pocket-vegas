// Run only against a dedicated Neon pilot project, using its direct migration login.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { productRoot, verifyRole } from '../src/db.js';

const directUrl = process.env.PV_ADMIN_DATABASE_URL || (await readFile('/dev/stdin', 'utf8')).trim();
const admin = new URL(directUrl);
const origin = new URL(process.env.PV_ORIGIN);
if (!admin.hostname.endsWith('.neon.tech') || admin.hostname.split('.')[0].endsWith('-pooler') ||
    admin.pathname !== '/pocketvegas' || admin.username !== 'pv_migration_owner' ||
    admin.searchParams.get('sslmode') !== 'verify-full') throw Error('Expected a dedicated direct Neon migration connection with TLS verification');
const dir = resolve(productRoot, '.local/neon-pilot');
await mkdir(dir, { recursive: true, mode: 0o700 });
const secrets = resolve(dir, 'secrets.json');
let config;
try {
  config = JSON.parse(await readFile(secrets, 'utf8'));
} catch (err) {
  if (err.code !== 'ENOENT') throw err;
  config = { endpoint: admin.hostname, password: randomBytes(32).toString('hex'), invite: randomBytes(32).toString('base64url') };
  await writeFile(secrets, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
}
if (config.endpoint !== admin.hostname || !/^[a-f0-9]{64}$/.test(config.password)) throw Error('Pilot credentials belong to another project');
const client = new pg.Client({ connectionString: admin.toString() });
await client.connect();
try {
  await client.query('BEGIN');
  await client.query('SELECT pg_advisory_xact_lock(317881143)');
  const existing = await client.query("SELECT rolname FROM pg_roles WHERE rolname IN ('pv_api','pv_room','pv_decision','pv_pilot_login')");
  if (!existing.rowCount) {
    const tables = await client.query("SELECT tablename FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema','neon')");
    if (tables.rowCount) throw Error('Expected an empty pilot database');
    for (const role of ['pv_api', 'pv_room', 'pv_decision']) await client.query('CREATE ROLE ' + role + ' NOLOGIN');
    await client.query("CREATE ROLE pv_pilot_login LOGIN IN ROLE pv_api PASSWORD '" + config.password + "'");
    await client.query("ALTER ROLE pv_pilot_login SET statement_timeout='8s'");
    await client.query("ALTER ROLE pv_pilot_login SET idle_in_transaction_session_timeout='15s'");
    await client.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  } else if (existing.rowCount !== 4) throw Error('Incomplete pilot roles in this database');
  await client.query('COMMIT');
} finally { await client.end(); }
const url = new URL(admin);
url.hostname = url.hostname.replace('.', '-pooler.');
url.username = 'pv_pilot_login';
url.password = config.password;
const pool = new pg.Pool({ connectionString: url.toString() });
try { await verifyRole(pool, 'api'); } finally { await pool.end(); }
const migration = spawnSync(process.execPath, ['bin/migrate.js'], {
  cwd: productRoot, stdio: 'inherit', env: { ...process.env, PV_ADMIN_DATABASE_URL: directUrl },
});
if (migration.status !== 0) throw Error('Pilot migration failed');
await writeFile(resolve(dir, 'runtime.env'), [
  'PV_MODE=onboarding', 'PV_ORIGIN='+origin.origin, 'PV_API_DATABASE_URL='+url.toString(),
  'PV_ONBOARDING_INVITE='+config.invite, '',
].join('\n'), { mode: 0o600 });
console.log('Pilot runtime role verified. Private settings saved in .local/neon-pilot/runtime.env');
