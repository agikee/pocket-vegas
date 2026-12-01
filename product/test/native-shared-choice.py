#!/usr/bin/env python3
"""Run two installed native hosts with disposable PocketVegas accounts and loopback inference.

From product/, run `cargo build --workspace && python3 test/native-shared-choice.py`.
Requires PostgreSQL tools, Node, Codex CLI, and Claude Code on PATH.
"""
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

TESTS = Path(__file__).resolve().parent
PRODUCT = TESTS.parent
spec = importlib.util.spec_from_file_location('isolated_e2e', TESTS / 'isolated-e2e.py')
e2e = importlib.util.module_from_spec(spec)
spec.loader.exec_module(e2e)


def register(origin, notice, host, name, home, binary, env, *, test_hook_upgrade=True):
    handle = name.lower() + '_native'
    user, cookie = e2e.signup_owner(origin, notice, name, handle + '@example.invalid', handle, 'native-test-only-12345')
    status, agent, _ = e2e.api_call(origin, '/agents', 'POST', {
        'name': name + ' test agent', 'host': host, 'scopes': ['friends', 'requests', 'receipts'],
    }, cookie=cookie)
    assert status in (200, 201), agent
    home.mkdir(mode=0o700)
    setup = [binary, 'setup', '--defaults', '--no-daemon', host, origin, agent['id']]
    profile = {**env, 'HOME': str(home), 'CODEX_HOME': str(home), 'CLAUDE_CONFIG_DIR': str(home / '.claude')}
    def install(pairing_code=''):
        subprocess.run(setup, env=profile, cwd=home, input=pairing_code + '\n', text=True, check=True,
                       stdout=subprocess.DEVNULL, timeout=40)
    install(agent['pairingCode'])
    if host == 'claude-code' and test_hook_upgrade:
        settings = home / '.claude' / 'settings.json'
        config = json.loads(settings.read_text())
        hook, = config['hooks']['PreToolUse']
        matcher = hook['matcher']
        # Upgrade a previously installed connector and preserve unrelated hooks.
        previous_tools = ('create_request', 'list_requests', 'answer_request', 'receipt', 'receipts',
                          'schedule_meeting', 'find_dinner_time', 'meeting_status', 'answer_meeting',
                          'practice_decision', 'edit_friend_permission')
        legacy = '^mcp__pocketvegas-' + agent['id'][:12] + '__(' + '|'.join(previous_tools) + ')$'
        hook['matcher'] = legacy
        custom = {'type': 'command', 'command': 'true'}
        hook['hooks'].append(custom)
        settings.write_text(json.dumps(config))
        install()
        hooks = json.loads(settings.read_text())['hooks']['PreToolUse']
        assert [h for h in hooks if h['matcher'] == legacy] == [{'matcher': legacy, 'hooks': [custom]}]
        assert len([h for h in hooks if h['matcher'] == matcher]) == 1
    return user, cookie, {'name': 'pocketvegas-' + agent['id'][:12], 'home': str(home)}


def stop(proc):
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=5)


def main():
    for binary in ('pg_ctl', 'node', 'codex', 'claude'):
        if not shutil.which(binary):
            sys.exit(f'Missing {binary} on PATH')
    bins = e2e.resolve_bin_dir()
    with tempfile.TemporaryDirectory(prefix='pv-choice-', dir='/tmp') as directory, contextlib.ExitStack() as cleanup:
        tmp = Path(directory)
        env = {'HOME': directory, 'PATH': os.environ['PATH'], 'LANG': 'C.UTF-8', 'PV_STATE_DIR': directory,
               'PV_DB_PORT': str(e2e.free_port())}
        db = [sys.executable, str(PRODUCT / 'bin' / 'local-db.py')]
        subprocess.run([*db, 'up'], env=env, check=True, stdout=subprocess.DEVNULL)
        cleanup.callback(subprocess.run, [*db, 'stop'], env=env, stdout=subprocess.DEVNULL, check=True)
        subprocess.run([bins / 'pv-admin', 'migrate'], env=env, check=True, stdout=subprocess.DEVNULL)
        port = e2e.free_port()
        origin = f'http://127.0.0.1:{port}'
        services = {**env, 'PV_BIND': '127.0.0.1', 'PV_PORT': str(port), 'PV_ORIGIN': origin,
                    'PV_ROOM_GUEST_BIN': str(bins / 'pv-room-guest'),
                    'PV_TEST_DECISION_SECONDS': '5', 'PV_TEST_RELEASE_SECONDS': '7'}
        for command in ([bins / 'pv-api'], [bins / 'pv-room', 'room'], [bins / 'pv-room', 'decision']):
            service = subprocess.Popen(command, cwd=tmp, env=services, stdout=subprocess.DEVNULL)
            cleanup.callback(stop, service)
        for attempt in range(100):
            try:
                if e2e.api_call(origin, '/health')[:2] == (200, {'ready': True}):
                    break
            except OSError:
                pass
            time.sleep(.1)
        else:
            raise RuntimeError('Disposable service failed to start')
        _, notice, _ = e2e.api_call(origin, '/notice')
        _, alice_cookie, codex = register(origin, notice, 'codex', 'Alice', tmp / 'codex-home', bins / 'pocketvegas', env)
        robin, robin_cookie, claude = register(origin, notice, 'claude-code', 'Robin', tmp / 'claude-home', bins / 'pocketvegas', env)
        status, friend, _ = e2e.api_call(origin, '/friends', 'POST', {'shareCode': robin['shareCode']}, cookie=alice_cookie)
        assert status in (200, 201), friend
        status, result, _ = e2e.api_call(origin, '/friends/' + friend['id'], 'PUT', {'decision': 'accepted', 'revision': 1}, cookie=robin_cookie)
        assert status == 200, result
        for cookie in (alice_cookie, robin_cookie):
            status, result, _ = e2e.api_call(origin, '/friends/' + friend['id'] + '/access', 'PUT',
                                             {'invite': True, 'revision': 1}, cookie=cookie)
            assert status == 200, result
        subprocess.run(['node', str(TESTS / 'native-shared-choice.mjs'), json.dumps(codex), json.dumps(claude)],
                       env=env, cwd=tmp, check=True, timeout=360)
        journals = []
        for profile, cookie in ((codex, alice_cookie), (claude, robin_cookie)):
            records = list(Path(profile['home']).glob('.config/pocketvegas/connections/*/agent.json.choices/*/chats/*/receipts/*.json'))
            assert len(records) == 1, 'Expected one receipt across all chats on this host'
            record = json.loads(records[0].read_text())
            assert records[0].name == record['id'] + '.json'
            assert records[0].stat().st_mode & 0o777 == 0o600
            status, receipts, _ = e2e.api_call(origin, '/receipts', cookie=cookie)
            assert status == 200 and receipts == [record], (status, receipts)
            journals.append((record['id'], record['proposal'], record['outcome'], record['option']))
        assert journals[0] == journals[1]
        print('Each host retained one private receipt file matching its owner’s server receipt.')


if __name__ == '__main__':
    main()
