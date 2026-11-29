"""Idempotently start and stop the product's private development processes."""
from pathlib import Path
import fcntl, hashlib, json, os, resource, signal, subprocess, sys, time, urllib.request

resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
root = Path(__file__).resolve().parents[1]
os.chdir(root)
state = Path(os.environ.get('PV_STATE_DIR', root / '.local')).resolve()
os.umask(0o077)
state.mkdir(parents=True, exist_ok=True)
registry = state / 'services.json'


def parse_dotenv(path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    if not path.is_file():
        return out
    for raw in path.read_text(encoding='utf-8').splitlines():
        line = raw.strip()
        if not line or line.startswith('#') or '=' not in line:
            continue
        if line.startswith('export '):
            line = line[7:].strip()
        key, val = line.split('=', 1)
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
            val = val[1:-1]
        out[key] = val
    return out


profile = os.environ.get('PV_BUILD_PROFILE', 'debug')
if profile not in ('debug', 'release'):
    raise SystemExit('PV_BUILD_PROFILE must be debug or release')
target_root = Path(os.environ.get('CARGO_TARGET_DIR', root / 'target')).resolve()
bin_dir = Path(os.environ.get('PV_BIN_DIR', target_root / profile)).resolve()

commands = {
    'api': [str(bin_dir / 'pv-api')],
    'room': [str(bin_dir / 'pv-room'), 'room'],
    'decision': [str(bin_dir / 'pv-room'), 'decision'],
}


def matches(pid, role):
    if not isinstance(pid, int):
        return False
    result = subprocess.run(['ps', '-p', str(pid), '-o', 'command='], capture_output=True, text=True)
    expected = commands.get(role, [])
    if result.returncode or result.stdout.strip() != ' '.join(expected):
        return False
    proc = Path('/proc') / str(pid) / 'cwd'
    if proc.exists():
        return proc.resolve() == root
    output = subprocess.run(['lsof', '-a', '-p', str(pid), '-d', 'cwd', '-Fn'], capture_output=True, text=True)
    return 'n' + str(root) in output.stdout.splitlines()


def write_registry(active):
    tmp = registry.with_suffix('.tmp')
    tmp.write_text(json.dumps(active))
    tmp.replace(registry)


def run(*args, cwd=None, env=None):
    subprocess.run(args, cwd=cwd or root, env=env, check=True)


with (state / 'services.lock').open('a') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    active = json.loads(registry.read_text()) if registry.exists() else {}
    action = sys.argv[1] if len(sys.argv) == 2 else ''
    if action == 'status':
        for role in commands:
            print(role, 'running' if matches(active.get(role), role) else 'stopped')
        raise SystemExit()
    if action == 'down':
        for role, pid in active.items():
            if matches(pid, role):
                os.kill(pid, signal.SIGTERM)
        for _ in range(60):
            if not any(matches(pid, r) for r, pid in active.items()):
                break
            time.sleep(0.2)
        if any(matches(pid, r) for r, pid in active.items()):
            raise SystemExit('Workers are draining. Run down again once their deadlines pass.')
        write_registry({})
        run('python3', 'bin/local-db.py', 'stop')
        raise SystemExit()
    if action != 'up':
        raise SystemExit('Use up, down, or status')

    # Build Rust workspace binaries unless PV_BIN_DIR points at prebuilt binaries.
    if 'PV_BIN_DIR' not in os.environ:
        cargo_args = ['cargo', 'build', '--workspace']
        if profile == 'release':
            cargo_args.append('--release')
        run(*cargo_args)

    # Build strict TypeScript web console bundle into .local/web/assets/app.js.
    web_dir = root / 'web'
    web_lock = web_dir / 'package-lock.json'
    marker = state / 'web-installed-lock'
    if web_lock.is_file():
        lockhash = hashlib.sha256(web_lock.read_bytes()).hexdigest()
        if not (web_dir / 'node_modules' / 'esbuild').is_dir() or not marker.exists() or marker.read_text() != lockhash:
            run('npm', 'ci', '--no-audit', '--no-fund', cwd=web_dir)
            marker.write_text(lockhash)
    elif not (web_dir / 'node_modules' / 'esbuild').is_dir():
        run('npm', 'install', '--no-audit', '--no-fund', cwd=web_dir)
    run('node', 'build.ts', '--out-dir', str(state / 'web' / 'assets'), cwd=web_dir)

    # Build downloadable native connector binary & Claude Desktop .mcpb bundle.
    run(str(bin_dir / 'pocketvegas'), 'build-mcpb', str(state / 'connect'), str(bin_dir / 'pocketvegas'))

    # Start local disposable PostgreSQL and run SQL migrations via pv-admin.
    run('python3', 'bin/local-db.py', 'up')
    env = {**parse_dotenv(root / '.env'), **os.environ}
    env['PV_STATE_DIR'] = str(state)
    env['PV_WEB_DIR'] = str(state / 'web' / 'assets')
    env['PV_CONNECT_DIR'] = str(state / 'connect')
    env['PV_ROOM_GUEST_BIN'] = str(bin_dir / 'pv-room-guest')
    run(str(bin_dir / 'pv-admin'), 'migrate', env=env)

    # Keep model provider API keys strictly isolated to the room supervisor process.
    for role, args in commands.items():
        if matches(active.get(role), role):
            continue
        settings = {'PV_STATE_DIR', 'PV_DB_PORT', 'PV_' + role.upper() + '_DATABASE_URL'}
        if role == 'api':
            settings.update([
                'PV_BIND', 'PV_ORIGIN', 'PV_PORT', 'PV_MODE', 'PV_WEB_DIR', 'PV_CONNECT_DIR',
                'PV_DOTS_PLUGIN_URL', 'PV_GOOGLE_CLIENT_ID', 'PV_GOOGLE_CLIENT_SECRET',
                'PV_RESEND_API_KEY', 'PV_EMAIL_FROM', 'PV_REQUIRE_EMAIL_VERIFICATION',
                'PV_PASSWORD_HASH_CONCURRENCY', 'PV_EMAIL_DAILY_LIMIT',
                'PV_REQUIRE_SIGNUP_INVITE', 'PV_OPERATOR_HEALTH_TOKEN',
            ])
        else:
            settings.add('PV_WORKER_CONCURRENCY')
        if role in ('api', 'room'):
            settings.add('PV_MODEL_PROVIDER')
        if role == 'room':
            settings.add('PV_ROOM_GUEST_BIN')
            selected_key = {
                'openai': 'PV_OPENAI_API_KEY',
                'anthropic': 'PV_ANTHROPIC_API_KEY',
            }.get(env.get('PV_MODEL_PROVIDER', 'openai'))
            if selected_key:
                settings.add(selected_key)
        child_env = {k: v for k, v in env.items() if not k.startswith('PV_') or k in settings}
        with (state / (role + '.log')).open('a') as log:
            child = subprocess.Popen(
                args, env=child_env, stdin=subprocess.DEVNULL,
                stdout=log, stderr=log, start_new_session=True,
            )
        active[role] = child.pid
        write_registry(active)

    url = env.get('PV_ORIGIN', 'http://127.0.0.1:' + env.get('PV_PORT', '4410'))
    for _ in range(40):
        try:
            with urllib.request.urlopen(url + '/api/v1/health', timeout=0.5) as res:
                if res.status == 200 and all(matches(pid, r) for r, pid in active.items()):
                    break
        except OSError:
            pass
        time.sleep(0.15)
    else:
        raise SystemExit('Startup incomplete. Inspect the private process logs in ' + str(state))
    print('PocketVegas is running at ' + url)
