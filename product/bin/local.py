"""Idempotently start and stop the product's private development processes."""
from pathlib import Path
import fcntl, hashlib, json, os, signal, subprocess, sys, time, urllib.request, resource
resource.setrlimit(resource.RLIMIT_CORE,(0,0))
root=Path(__file__).resolve().parents[1]
os.chdir(root)
state=Path(os.environ.get('PV_STATE_DIR',root/'.local')).resolve()
os.umask(0o077)
state.mkdir(parents=True,exist_ok=True)
registry=state/'services.json'
commands={'api':['node','src/server.js'],**{r:['node','src/worker.js',r] for r in ['room','decision']}}
def matches(pid,role):
    if not isinstance(pid,int):return False
    result=subprocess.run(['ps','-p',str(pid),'-o','command='],capture_output=True,text=True)
    expected=['node','src/worker.js','collector'] if role=='collector' else commands.get(role,[])
    if result.returncode or result.stdout.strip()!=' '.join(expected):return False
    proc=Path('/proc')/str(pid)/'cwd'
    if proc.exists():return proc.resolve()==root
    output=subprocess.run(['lsof','-a','-p',str(pid),'-d','cwd','-Fn'],capture_output=True,text=True)
    return 'n'+str(root) in output.stdout.splitlines()
def write_registry(active):
    tmp=registry.with_suffix('.tmp')
    tmp.write_text(json.dumps(active));tmp.replace(registry)
def run(*args):subprocess.run(args,check=True)
with (state/'services.lock').open('a') as lock:
    fcntl.flock(lock,fcntl.LOCK_EX)
    active=json.loads(registry.read_text()) if registry.exists() else {}
    action=sys.argv[1] if len(sys.argv)==2 else ''
    if action=='status':
        for role in commands:print(role,'running' if matches(active.get(role),role) else 'stopped')
        raise SystemExit()
    if action=='down':
        for role,pid in active.items():
            if matches(pid,role):os.kill(pid,signal.SIGTERM)
        for _ in range(60):
            if not any(matches(pid,r) for r,pid in active.items()):break
            time.sleep(.2)
        if any(matches(pid,r) for r,pid in active.items()):raise SystemExit('Workers are draining. Run down again once their deadlines pass.')
        write_registry({});run('python3','bin/local-db.py','stop');raise SystemExit()
    if action!='up':raise SystemExit('Use up, down, or status')
    # Shut down verified processes from the previous release before migrating.
    if 'collector' in active:
        for role,pid in active.items():
            if matches(pid,role):os.kill(pid,signal.SIGTERM)
        for _ in range(70):
            if not any(matches(pid,r) for r,pid in active.items()):break
            time.sleep(.2)
        if any(matches(pid,r) for r,pid in active.items()):raise SystemExit('Previous release is draining. Retry up.')
        active={};write_registry(active)
    run('python3','bin/build-room.py')
    marker=state/'installed-lock';lockhash=hashlib.sha256(Path('package-lock.json').read_bytes()).hexdigest()
    if not Path('node_modules/pg').is_dir() or not marker.exists() or marker.read_text()!=lockhash:
        run('npm','ci','--no-audit');marker.write_text(lockhash)
    run('node','bin/build-connector.js')
    run('python3','bin/local-db.py','up')
    run('node','--env-file-if-exists=.env','bin/migrate.js')
    # Read only the standalone product configuration and keep the gateway key out
    # of the API and decision process environments.
    script="const fs=require('node:fs');console.log(JSON.stringify(fs.existsSync('.env')?require('node:util').parseEnv(fs.readFileSync('.env','utf8')):{}))"
    env={**json.loads(subprocess.check_output(['node','-e',script])),**os.environ}
    for role,args in commands.items():
        if matches(active.get(role),role):continue
        settings={'PV_STATE_DIR','PV_DB_PORT','PV_'+role.upper()+'_DATABASE_URL'}
        if role=='api':settings.update(['PV_BIND','PV_ORIGIN','PV_PORT','PV_DOTS_PLUGIN_URL','PV_GOOGLE_CLIENT_ID','PV_GOOGLE_CLIENT_SECRET',
                                        'PV_RESEND_API_KEY','PV_EMAIL_FROM','PV_REQUIRE_EMAIL_VERIFICATION','PV_PASSWORD_HASH_CONCURRENCY','PV_EMAIL_DAILY_LIMIT','PV_REQUIRE_SIGNUP_INVITE','PV_OPERATOR_HEALTH_TOKEN'])
        else:settings.add('PV_WORKER_CONCURRENCY')
        if role in ('api','room'):settings.add('PV_MODEL_PROVIDER')
        if role=='room':
            selected_key={'openai':'PV_OPENAI_API_KEY','anthropic':'PV_ANTHROPIC_API_KEY'}.get(env.get('PV_MODEL_PROVIDER','openai'))
            if selected_key:settings.add(selected_key)
        child_env={k:v for k,v in env.items() if not k.startswith('PV_') or k in settings}
        with (state/(role+'.log')).open('a') as log:
            child=subprocess.Popen(args,env=child_env,stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True)
        active[role]=child.pid;write_registry(active)
    url=env.get('PV_ORIGIN','http://127.0.0.1:'+env.get('PV_PORT','4410'))
    for _ in range(40):
        try:
            with urllib.request.urlopen(url+'/api/v1/health',timeout=.5) as res:
                if res.status==200 and all(matches(pid,r) for r,pid in active.items()):break
        except OSError:pass
        time.sleep(.15)
    else:raise SystemExit('Startup incomplete. Inspect the private process logs in '+str(state))
    print('PocketVegas is running at '+url)
