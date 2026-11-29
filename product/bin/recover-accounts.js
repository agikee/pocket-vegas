// Operator-only. The source and the offline clone are distinct databases on the same server.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

const [mode, clone, checkpoint, ...extra] = process.argv.slice(2);
const opening = mode === 'open' && /^pv_restore_[0-9a-f]{32}$/.test(clone) && /^[a-f0-9]{64}$/.test(checkpoint);
if (extra.length || !(opening || (mode === 'checkpoint' && !clone))) {
  console.error('Use recover-accounts.js checkpoint, or open <restore database> <current checkpoint>.');
  process.exit(2);
}

const url = process.env.PV_ADMIN_DATABASE_URL;
function connection(name) {
  let settings = { database: name };
  if (url) {
    const address = new URL(url);
    if (address.pathname !== '/pocketvegas') throw Error('The admin URL must select the original pocketvegas database.');
    address.pathname = '/' + name;
    settings = { connectionString: address.href };
  }
  return new pg.Client({ ...settings, connectionTimeoutMillis: 5000, application_name: 'pv-account-recovery' });
}

// A cursor keeps process memory bounded. Include row boundaries and the dataset name in the hash.
async function transfer(source, target, hash, table, select, columns) {
  hash.update(table + '\n');
  await source.query('DECLARE evidence NO SCROLL CURSOR FOR ' + select);
  for (;;) {
    const { rows } = await source.query('FETCH FORWARD 256 FROM evidence');
    if (!rows.length) break;
    const batch = JSON.stringify(rows);
    hash.update(batch + '\n');
    if (target) {
      await target.query('INSERT INTO pg_temp.' + table +
        ' SELECT * FROM jsonb_to_recordset($1::jsonb) AS batch(' + columns + ')', [batch]);
    }
  }
  await source.query('CLOSE evidence');
}

async function run() {
  const source = connection('pocketvegas');
  const target = opening ? connection(clone) : null;
  try {
    await source.connect();
    await source.query("BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL row_security=off; SET LOCAL search_path=pg_catalog,pg_temp");
    const { rows: [origin] } = await source.query(`
      SELECT current_database() AS db, pg_is_in_recovery() AS replica, r.lineage,
        s.system_identifier::text AS cluster, d.oid::text AS database_id,
        left(pg_walfile_name(pg_current_wal_lsn()),8) AS timeline
      FROM pv.recovery_origin r, pg_control_system() s, pg_database d WHERE d.datname=current_database()
       AND r.source_database=d.oid AND r.source_cluster=s.system_identifier::text`);
    if (origin?.db !== 'pocketvegas' || origin.replica) throw Error('A current original primary is required.');
    // Hold through the clone's commit. No reset, deletion, signup or handle reservation can cross this check.
    await source.query('LOCK TABLE pv.owners, pv.reserved_handles IN SHARE MODE');
    const hash = createHash('sha256').update(JSON.stringify(origin) + '\n');
    if (target) {
      await target.connect();
      await target.query("BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL row_security=off; SET LOCAL search_path=pg_catalog,pg_temp; SET LOCAL log_parameter_max_length=0; SET LOCAL log_parameter_max_length_on_error=0");
      await target.query('SELECT pv.assert_restore_isolated()');
      const { rows: [restored] } = await target.query(
        'SELECT current_database() AS db,lineage FROM pv.recovery_origin WHERE source_cluster=$1', [origin.cluster]);
      if (restored?.db !== clone || restored.lineage !== origin.lineage) throw Error('Restore has no matching backup lineage.');
      await target.query(`CREATE TEMP TABLE current_owners (id uuid PRIMARY KEY,email_digest text NOT NULL,
        password_hash text,google_subject text,verified_at timestamptz,suspended_at timestamptz,handle text NOT NULL) ON COMMIT DROP;
        CREATE TEMP TABLE current_handles(handle text PRIMARY KEY) ON COMMIT DROP`);
    }

    await transfer(source, target, hash, 'current_owners', `SELECT id,encode(sha256(convert_to(email,'UTF8')),'hex') AS email_digest,
      password_hash,google_subject,to_char(password_email_verified_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS verified_at,
      to_char(suspended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS suspended_at,
      handle FROM pv.owners ORDER BY id`, 'id uuid,email_digest text,password_hash text,google_subject text,verified_at timestamptz,suspended_at timestamptz,handle text');
    await transfer(source, target, hash, 'current_handles', 'SELECT handle FROM pv.reserved_handles ORDER BY handle COLLATE "C"', 'handle text');
    // Prevent restoration of an older snapshot from replenishing today's external turns.
    let allowance;
    if ((await source.query("SELECT to_regclass('pv.model_allowance') AS relation")).rows[0].relation) {
      await source.query('LOCK TABLE pv.model_allowance IN SHARE MODE');
      allowance=(await source.query('SELECT daily_turn_limit,usage_day::text AS usage_day,reserved FROM pv.model_allowance WHERE singleton')).rows[0];
      if(!allowance)throw Error('Missing model budget state');
      hash.update(JSON.stringify(allowance)+'\n');
    }
    const actual = hash.digest('hex');
    if (!target) {
      console.log(actual);
      return;
    }
    if (actual !== checkpoint) throw Error('Checkpoint differs from the current primary. Restore remains offline.');
    await target.query(await readFile(new URL('../db/restore-quarantine.sql', import.meta.url), 'utf8'));
    if ((await target.query("SELECT to_regclass('pv.model_allowance') AS relation")).rows[0].relation) {
      if(allowance)await target.query('UPDATE pv.model_allowance SET daily_turn_limit=$1,usage_day=$2,reserved=$3 WHERE singleton',
        [allowance.daily_turn_limit,allowance.usage_day,allowance.reserved]);
      else await target.query('UPDATE pv.model_allowance SET daily_turn_limit=0 WHERE singleton');
    }
    // Runtime permissions and reconciliation commit together. The name is strictly validated above.
    // A future cutover can rename this verified clone to pocketvegas. Its PostgreSQL OID survives the rename.
    await target.query('UPDATE pv.recovery_origin SET source_database=(SELECT oid FROM pg_database WHERE datname=current_database())');
    await target.query('GRANT CONNECT ON DATABASE ' + clone + ' TO pv_api,pv_decision,pv_room');
    await source.query('SELECT 1');
    await target.query('COMMIT');
    console.log('Account changes reconciled, receipts verified and restored runtime connections enabled.');
  } finally {
    // Closing an unfinished transaction releases locks and rolls it back.
    await Promise.allSettled([target?.end(), source.end()]);
  }
}
run().catch(error => {
  // A PostgreSQL detail or a URL can include credentials or account data.
  const safe = ['Checkpoint differs from the current primary. Restore remains offline.',
    'Restore has no matching backup lineage.', 'A current original primary is required.',
    'Expected an isolated restore database with runtime connections disabled',
    'Restored authority or queued work remains after quarantine',
    'Recovered account state or receipts differ from expected state', 'Account identity mismatch'];
  console.error(safe.includes(error.message) ? error.message : 'Recovery check failed. Verify the source, clone access and database configuration.');
  process.exitCode = 1;
});
