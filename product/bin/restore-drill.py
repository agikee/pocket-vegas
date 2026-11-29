"""Rehearse migration and service recovery from one consistent staging snapshot."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import uuid

os.umask(0o077)
probe = sys.stdin.read() if '--probe' in sys.argv else '{}'
if '--probe' in sys.argv and not all(json.loads(probe).get(k) for k in ('id', 'ownerAgent', 'outsider')):
    raise ValueError('Restored API probe requires both synthetic actors and a receipt')
compose = ['docker', 'compose', '-f', 'deploy/compose.yaml']
db = [*compose, 'exec', '-T', 'db']
clone = 'pv_restore_' + uuid.uuid4().hex
backup = Path('.local/staging') / (clone + '.dump')
fingerprint = """SELECT count(*)::text || '/' || md5(coalesce(string_agg(md5(t::text),'' ORDER BY id),''))
 FROM pv.receipts t"""
psql = [*db, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'pv_admin']


def sql(database, query):
    return subprocess.check_output([*psql, '-d', database, '-c', query], text=True).strip()


def redirect_env_url(env_file: Path, var_name: str, db_name: str) -> str:
    if not re.fullmatch(r'pv_restore_[0-9a-f]{32}', db_name):
        raise ValueError('Invalid drill database')
    for line in env_file.read_text(encoding='utf-8').splitlines():
        if line.startswith(var_name + '='):
            raw = line.split('=', 1)[1].strip()
            return re.sub(r'/[^/?]+(\?|$)', f'/{db_name}\\1', raw, count=1)
    raise RuntimeError(f'Missing {var_name} in {env_file}')


with subprocess.Popen([*psql, '-d', 'pocketvegas'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as tx:
    try:
        tx.stdin.write(
            'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\nSELECT pg_export_snapshot();\n'
            + fingerprint
            + ';\n'
        )
        tx.stdin.flush()
        snapshot = tx.stdout.readline().strip()
        manifest = tx.stdout.readline().strip()
        if not snapshot or not manifest:
            raise RuntimeError('Could not capture staging snapshot')
        with backup.open('xb') as stream:
            subprocess.run(
                [*db, 'pg_dump', '-U', 'pv_admin', '--schema=pv', '--snapshot=' + snapshot, '-Fc', 'pocketvegas'],
                stdout=stream,
                check=True,
            )
    finally:
        tx.stdin.close()

sql('postgres', f'CREATE DATABASE {clone} ALLOW_CONNECTIONS false')
try:
    sql(
        'postgres',
        f'REVOKE CONNECT ON DATABASE {clone} FROM PUBLIC,pv_api,pv_room,pv_decision; '
        f'ALTER DATABASE {clone} ALLOW_CONNECTIONS true',
    )
    with backup.open('rb') as stream:
        subprocess.run([*db, 'pg_restore', '--exit-on-error', '-U', 'pv_admin', '-d', clone], stdin=stream, check=True)
    if sql(clone, fingerprint) != manifest:
        raise RuntimeError('The restored receipt set differs from the protected snapshot')

    admin_url = redirect_env_url(Path('.local/staging/admin.env'), 'PV_ADMIN_DATABASE_URL', clone)
    subprocess.run(
        [*compose, 'run', '--rm', '-T', '--no-deps', '-e', 'PV_ADMIN_DATABASE_URL=' + admin_url,
         'migrate', '/usr/local/bin/pv-admin', 'migrate'],
        check=True,
    )
    if sql(clone, fingerprint) != manifest:
        raise RuntimeError('The restored receipt set differs from the protected snapshot')

    mismatch = sql(
        clone,
        """WITH expected AS (SELECT id FROM pv.requests r WHERE status='approved'
      AND NOT EXISTS(SELECT 1 FROM pv.receipts t WHERE t.id=r.id))
      SELECT count(*) FROM expected FULL JOIN pv.decision_jobs j ON j.request_id=id WHERE id IS NULL OR request_id IS NULL""",
    )
    if mismatch != '0':
        raise RuntimeError('Restored decision queue does not match open requests')
    if (
        sql(
            clone,
            "SELECT has_table_privilege('decision_login','pv.agents','select') OR has_table_privilege('api_login','pv.decision_jobs','select')",
        )
        != 'f'
    ):
        raise RuntimeError('Restored service roles have unexpected privileges')

    operator = [*compose, 'run', '--rm', '-T', '--no-deps', 'migrate', '/usr/local/bin/pv-admin', 'recover-accounts']
    checkpoint = subprocess.check_output([*operator, 'checkpoint'], text=True).strip()
    subprocess.run([*operator, 'open', clone, checkpoint], check=True)
    remaining = sql(clone, 'SELECT count(*) FROM pv.receipts')
    print(
        'Restored service with ' + remaining + ' retained receipts after account reconciliation; verified queue and role boundaries.',
        flush=True,
    )
finally:
    subprocess.run([*db, 'dropdb', '-U', 'pv_admin', clone], check=True)
