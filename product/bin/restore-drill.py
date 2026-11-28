"""Rehearse migration and service recovery from one consistent staging snapshot."""
import json
import os
from pathlib import Path
import subprocess
import sys
import uuid

os.umask(0o077)
# Read once before starting Compose. Its interactive exec commands may consume stdin.
probe = sys.stdin.read() if '--probe' in sys.argv else '{}'
if '--probe' in sys.argv and not all(json.loads(probe).get(k) for k in ('id','ownerAgent','outsider')):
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

def container(service, script, data=''):
    subprocess.run([*compose,'run','--rm','-T','--no-deps','-e','DRILL_DB='+clone,
                    service,'node','--input-type=module','-e',script],input=data,text=True,check=True)

# The manifest and dump must see the same committed data even during traffic.
with subprocess.Popen([*psql,'-d','pocketvegas'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True) as tx:
    try:
        tx.stdin.write('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\nSELECT pg_export_snapshot();\n'+fingerprint+';\n')
        tx.stdin.flush()
        snapshot=tx.stdout.readline().strip()
        manifest=tx.stdout.readline().strip()
        if not snapshot or not manifest:
            raise RuntimeError('Could not capture staging snapshot')
        with backup.open('xb') as stream:
            subprocess.run([*db,'pg_dump','-U','pv_admin','--schema=pv','--snapshot='+snapshot,
                            '-Fc','pocketvegas'],stdout=stream,check=True)
    finally:
        tx.stdin.close()
sql('postgres',f'CREATE DATABASE {clone} ALLOW_CONNECTIONS false')
try:
    sql('postgres',f'REVOKE CONNECT ON DATABASE {clone} FROM PUBLIC,pv_api,pv_room,pv_decision; '
        f'ALTER DATABASE {clone} ALLOW_CONNECTIONS true')
    with backup.open('rb') as stream:
        subprocess.run([*db,'pg_restore','--exit-on-error','-U','pv_admin','-d',clone],stdin=stream,check=True)
    if sql(clone,fingerprint)!=manifest:
        raise RuntimeError('The restored receipt set differs from the protected snapshot')
    redirect = """const url=new URL(process.env[variable]);
      if(!/^pv_restore_[0-9a-f]{32}$/.test(process.env.DRILL_DB))throw Error('Invalid drill database');
      url.pathname='/'+process.env.DRILL_DB;process.env[variable]=url.href;"""
    container('migrate',"const variable='PV_ADMIN_DATABASE_URL';"+redirect+"await import('./bin/migrate.js');")
    if sql(clone,fingerprint)!=manifest:
        raise RuntimeError('The restored receipt set differs from the protected snapshot')
    mismatch=sql(clone,"""WITH expected AS (SELECT id FROM pv.requests r WHERE status='approved'
      AND NOT EXISTS(SELECT 1 FROM pv.receipts t WHERE t.id=r.id))
      SELECT count(*) FROM expected FULL JOIN pv.decision_jobs j ON j.request_id=id WHERE id IS NULL OR request_id IS NULL""")
    if mismatch!='0':
        raise RuntimeError('Restored decision queue does not match open requests')
    if sql(clone,"SELECT has_table_privilege('decision_login','pv.agents','select') OR has_table_privilege('api_login','pv.decision_jobs','select')")!='f':
        raise RuntimeError('Restored service roles have unexpected privileges')
    # Pin the current original primary, independently of the restored snapshot.
    operator = [*compose, 'run', '--rm', '-T', '--no-deps', 'migrate', 'node', 'bin/recover-accounts.js']
    checkpoint = subprocess.check_output([*operator, 'checkpoint'], text=True).strip()
    subprocess.run([*operator, 'open', clone, checkpoint], check=True)
    remaining = sql(clone,'SELECT count(*) FROM pv.receipts')
    # Start a real loopback HTTP listener using the restored database and the API login.
    # Optional stdin contains only credentials for the synthetic qualification actors.
    container('api',"const variable='PV_API_DATABASE_URL';"+redirect+"""
      const {database,verifyRole}=await import('./src/db.js');
      const {createApp}=await import('./src/server.js');
      const {once}=await import('node:events');
      const {readFileSync}=await import('node:fs');
      const assert=(await import('node:assert/strict')).default;
      const pool=database('api');await verifyRole(pool,'api');
      const origin='http://127.0.0.1:19410', app=createApp({pool,origin});
      app.listen(19410,'127.0.0.1');await once(app,'listening');
      try {
        const response=await fetch(origin+'/api/v1/notice');assert.equal(response.status,200);
        const fixture=JSON.parse(readFileSync(0,'utf8'));
        if(fixture.id){
          for(const [token,status] of [[fixture.ownerAgent,401],[fixture.outsider,401]]){
            const result=await fetch(origin+'/api/v1/receipts/'+fixture.id,{headers:{Authorization:'Bearer '+token}});
            assert.equal(result.status,status);
          }
        }
      } finally {await new Promise(resolve=>app.close(resolve));await pool.end();}
    """,probe)
    print('Restored service with '+remaining+' retained receipts after account reconciliation; verified queue and role boundaries.',flush=True)
finally:
    subprocess.run([*db,'dropdb','-U','pv_admin',clone],check=True)
