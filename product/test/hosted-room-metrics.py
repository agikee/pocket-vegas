"""Read only aggregate evidence on the systemd origin. No request bodies or journal lines leave the host."""
import json, pathlib, subprocess, sys, time, uuid


def command(*args):
    return subprocess.check_output(args, text=True, stderr=subprocess.DEVNULL)


def scalar(sql):
    return command('sudo', '-n', '-u', 'postgres', 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-d', 'pocketvegas', '-c', sql).strip()


if len(sys.argv) == 1:
    root = pathlib.Path(command('systemctl', 'show', 'pocketvegas-room', '-p', 'WorkingDirectory', '--value').strip())
    summary = command(
        'sudo', '-n', 'awk', '-F=',
        '/^PV_MODEL_PROVIDER=/{print "provider=" $2} /^PV_(OPENAI|ANTHROPIC)_API_KEY=./{print $1}',
        '/etc/pocketvegas/room.env',
    ).splitlines()
    provider = next((line.removeprefix('provider=') for line in summary if line.startswith('provider=')), 'openai')
    model = {'openai': 'gpt-6.1-terra', 'anthropic': 'claude-haiku-5-5'}[provider]
    policy = (root / 'crates/pv-core/src/room_policy.rs').read_text()
    gateway = (root / 'crates/pv-room/src/gateway.rs').read_text()
    provider_src = (root / 'crates/pv-core/src/model_provider.rs').read_text()
    assert command('systemctl', 'is-active', 'pocketvegas-room').strip() == 'active'
    assert {'openai': 'PV_OPENAI_API_KEY', 'anthropic': 'PV_ANTHROPIC_API_KEY'}[provider] in summary
    assert model in provider_src
    assert ('max_output_tokens' if provider == 'openai' else 'max_tokens') in gateway
    assert 'ROOM_TURNS: usize = 4' in policy and 'ROOM_MAX_REPLY_CHARS: usize = 2400' in policy
    assert scalar('SELECT count(*) FROM pv.room_jobs') == '0'
    print(json.dumps({'since': int(time.time()), 'provider': provider, 'model': model}))
else:
    since = int(sys.argv[1])
    room = str(uuid.UUID(sys.argv[2]))
    assert 0 <= time.time() - since < 600
    unique = scalar(
        f"""SELECT count(*)=1 AND bool_and(id='{room}'::uuid) FROM pv.requests
        WHERE cutoff BETWEEN to_timestamp({since})-interval '65 seconds' AND clock_timestamp()+interval '65 seconds'"""
    )
    lines = command('sudo', '-n', 'journalctl', '-u', 'pocketvegas-room', '--since', '@' + str(since), '-o', 'cat', '--no-pager')
    jobs = turns = completed = queue_ms = 0
    for line in lines.splitlines():
        if not line.startswith('{'):
            continue
        item = json.loads(line)
        if item.get('role') != 'room':
            continue
        jobs += item['jobs']
        turns += item['turns']
        completed += item.get('completed', 0)
        queue_ms = max(queue_ms, item.get('maxQueueMs', 0))
    print(json.dumps({'onlyThisRoom': unique == 't', 'jobs': jobs, 'turns': turns, 'completed': completed, 'queueMs': queue_ms}))
