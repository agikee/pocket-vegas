"""Rehearse two native connector versions against a fresh stack on private Linux staging."""

import argparse
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import select
import shlex
import shutil
import subprocess
import tarfile
import tempfile
import time
import uuid

TESTS = Path(__file__).resolve().parent
PRODUCT = TESTS.parent
spec = importlib.util.spec_from_file_location('native_choice', TESTS / 'native-shared-choice.py')
native = importlib.util.module_from_spec(spec)
spec.loader.exec_module(native)
api = native.e2e.api_call
SSH = ['ssh', '-F', str(Path.home() / '.lima/pv-product-stage/ssh.config'), '-o', 'BatchMode=yes']
DEST = 'lima-pv-product-stage'
REVISIONS = {'old': 'ed96e56', 'new': '1d26567'}


def fp(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def read_reply(proc, seconds=45):
    if not select.select([proc.stdout], [], [], seconds)[0]:
        raise RuntimeError('Timed out waiting for rehearsal subprocess')
    line = proc.stdout.readline()
    if not line:
        raise RuntimeError(f'Rehearsal subprocess closed its stream (exit {proc.poll()})')
    return json.loads(line)


def ready(origin):
    for _ in range(120):
        try:
            if api(origin, '/health')[:2] == (200, {'ready': True}):
                return
        except OSError:
            pass
        time.sleep(0.2)
    raise RuntimeError('Staging API failed its readiness check')


def upload(root, remote, artifacts):
    bundle = root / 'services.tar'
    with tarfile.open(bundle, 'w') as tar:
        tar.add(TESTS / 'shared-choice-stage-guest.py', arcname='guest.py')
        tar.add(PRODUCT / 'bin/rollback-pending-shortlists.sql', arcname='rollback-pending.sql')
        for version, revision in REVISIONS.items():
            for name in ('pv-api', 'pv-room', 'pv-room-guest', 'pv-admin'):
                tar.add(artifacts / version / 'linux' / name, arcname=f'{version}/{name}')
            manifest = subprocess.check_output(
                ['git', 'archive', f'{revision}:product', 'db/migrations'], cwd=PRODUCT.parent
            )
            with tarfile.open(fileobj=io.BytesIO(manifest)) as migrations:
                for item in migrations:
                    if item.isfile():
                        data = migrations.extractfile(item)
                        item.name = f'{version}/{item.name}'
                        tar.addfile(item, data)
    with bundle.open('rb') as stream:
        subprocess.run([*SSH, DEST, f'tar -xf - -C {remote}'], stdin=stream, check=True)


def agent_file(profile):
    (path,) = Path(profile['home']).glob('.config/pocketvegas/connections/*/agent.json')
    return path


def install(profile, binary, origin, env, host):
    credential = agent_file(profile)
    original = credential.read_bytes()
    home = Path(profile['home'])
    subprocess.run(
        [binary, 'setup', '--defaults', '--no-daemon', host, origin, credential.parent.name],
        env={**env, 'HOME': str(home), 'CODEX_HOME': str(home), 'CLAUDE_CONFIG_DIR': str(home / '.claude')},
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        cwd=home,
        check=True,
        timeout=45,
    )
    assert credential.read_bytes() == original


@contextlib.contextmanager
def agent_chat(profile, env, incoming=None):
    path = agent_file(profile)
    args = [path.parent / 'pocketvegas', 'chat-mcp', path]
    if incoming:
        args += ['--receive', incoming]
    proc = subprocess.Popen(
        args,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env={**env, 'HOME': profile['home']},
        text=True,
    )
    counter = 0

    def rpc(method, **params):
        nonlocal counter
        counter += 1
        msg = {'jsonrpc': '2.0', 'id': counter, 'method': method, 'params': params}
        proc.stdin.write(json.dumps(msg) + '\n')
        proc.stdin.flush()
        result = read_reply(proc)
        assert result['id'] == counter and 'error' not in result
        return result['result']

    def tool(name, **args):
        result = rpc('tools/call', name=name, arguments=args)
        if result.get('isError'):
            raise RuntimeError(f'{name} failed: {result["content"][0]["text"]}')
        return json.loads(result['content'][0]['text'])

    try:
        rpc(
            'initialize',
            protocolVersion='2025-03-26',
            capabilities={},
            clientInfo={'name': 'staging', 'version': '1'},
        )
        yield tool, {t['name'] for t in rpc('tools/list')['tools']}
    finally:
        proc.stdin.close()
        if proc.poll() is None:
            native.stop(proc)
        proc.stdout.close()
        proc.stderr.close()


def numbered(alice, robin, friendship, env, expected_tools):
    with agent_chat(alice, env) as (sender, tools):
        assert ('propose_choice' in tools) == expected_tools[0]
        sent = sender(
            'create_request',
            key=str(uuid.uuid4()),
            friend=friendship,
            proposal=str(uuid.uuid4()),
            optionCount=3,
            accepted=[1, 2],
        )
        with agent_chat(robin, env, sent['id']) as (receiver, tools):
            assert ('propose_choice' in tools) == expected_tools[1]
            receiver('answer_request', id=sent['id'], revision=1, decision='approve', accepted=[2])
            for _ in range(120):
                receipts = sender('receipts')
                if receipts:
                    break
                time.sleep(0.25)
            (receipt,) = receipts
            (other,) = receiver('receipts')
            assert receipt['option'] == 2 and receipt['outcome'] == 'agreed'
            assert all(receipt[k] == other[k] for k in ('id', 'option', 'outcome', 'proposal'))
            return receipt['id']


def history(origin, cookies):
    result = []
    for cookie in cookies:
        code, records, _ = api(origin, '/receipts', cookie=cookie)
        assert code == 200
        for record in records:
            assert set(record) == {'friend', 'id', 'outcome', 'option', 'proposal'}
        result.append({r['id']: fp(r) for r in records})
    assert set(result[0]) == set(result[1])
    return result


def native_exchange(profiles, root, env, phase, rollback):
    profiles_json = [json.dumps(profile) for profile in profiles]
    command = ['node', TESTS / 'native-shared-choice.mts', *profiles_json]
    with subprocess.Popen(
        command,
        cwd=root,
        env={**env, 'PV_TEST_REHEARSE_ROLLBACK': '1'},
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    ) as node:
        try:
            for line in node.stdout:
                if line.strip() == 'CHECK_UNRELEASED_OFFER':
                    assert phase('rollback') == {'held': 1}
                    print('Approved shortlist held rollback until receipt release.', flush=True)
                    node.stdin.write('CONTINUE\n')
                    node.stdin.flush()
                    continue
                if line.strip() == 'READY_FOR_BINARY_ROLLBACK':
                    rollback()
                    node.stdin.write('ROLLED_BACK\n')
                    node.stdin.flush()
                    break
                print(line.rstrip(), flush=True)
            else:
                raise RuntimeError('Native clients never reached the rollback checkpoint')
            output, _ = node.communicate(timeout=120)
            print(output, end='', flush=True)
            if node.returncode:
                raise RuntimeError('Native clients failed their post-rollback checks')
        finally:
            if node.poll() is None:
                native.stop(node)


def main(artifacts, amd64_fixture=False):
    for name in ('mac/pocketvegas', 'linux/pv-api'):
        assert (artifacts / 'old' / name).read_bytes() != (artifacts / 'new' / name).read_bytes(), (
            f'Identical builds: {name}'
        )
    with tempfile.TemporaryDirectory(prefix='pv-stage-clients-') as temp, contextlib.ExitStack() as cleanup:
        root = Path(temp)
        env = {'HOME': temp, 'LANG': 'C.UTF-8', 'PATH': os.environ['PATH']}
        port = native.e2e.free_port()
        origin = f'http://127.0.0.1:{port}'
        remote = subprocess.check_output(
            [*SSH, DEST, 'mktemp -d /tmp/pv-choices-XXXXXXXX'], text=True
        ).strip()
        assert re.fullmatch(r'/tmp/pv-choices-[A-Za-z0-9]{8}', remote)

        def remove_workspace():
            # Excludes existing databases, containers and staging directories.
            subprocess.run([*SSH, DEST, shlex.join(['rm', '-r', '--', remote])], check=True)

        cleanup.callback(remove_workspace)
        upload(root, remote, artifacts)
        guest_args = ['python3', '-u', 'guest.py', str(port)]
        if amd64_fixture:
            guest_args.append('--amd64-fixture')
        proc = subprocess.Popen(
            [*SSH, DEST, f'cd {remote} && {shlex.join(guest_args)}'],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )

        def finish():
            proc.stdin.close()
            try:
                rc = proc.wait(30)
            except subprocess.TimeoutExpired:
                native.stop(proc)
                raise RuntimeError('Guest cleanup timed out')
            if rc:
                raise RuntimeError(f'Staging controller exited with {rc}')

        cleanup.callback(finish)
        guest_port = read_reply(proc)['port']
        tunnel = subprocess.Popen(
            [
                *SSH,
                '-o',
                'ControlPath=none',
                '-o',
                'ExitOnForwardFailure=yes',
                '-N',
                '-L',
                f'127.0.0.1:{port}:127.0.0.1:{guest_port}',
                DEST,
            ]
        )
        cleanup.callback(native.stop, tunnel)

        def phase(name):
            proc.stdin.write(name + '\n')
            proc.stdin.flush()
            # The first response includes initdb and all baseline migrations on an emulated CPU.
            r = read_reply(proc, seconds=180 if amd64_fixture and name == 'stats' else 45)
            ready(origin)
            assert r.get('workers', True)
            return r

        assert phase('stats') == {'version': 'old', 'schema': '033', 'receipts': 0, 'workers': True}
        _, notice, _ = api(origin, '/notice')
        baseline = artifacts / 'old/mac/pocketvegas'
        candidate = artifacts / 'new/mac/pocketvegas'
        _, a_cookie, alice = native.register(
            origin, notice, 'codex', 'Alice', root / 'alice', baseline, env, test_hook_upgrade=False
        )
        user_b, b_cookie, robin = native.register(
            origin, notice, 'claude-code', 'Robin', root / 'robin', baseline, env, test_hook_upgrade=False
        )
        profiles = (alice, robin)
        credentials = [agent_file(p).read_bytes() for p in profiles]
        cookies = (a_cookie, b_cookie)
        code, rel, _ = api(origin, '/friends', 'POST', {'shareCode': user_b['shareCode']}, cookie=a_cookie)
        assert code in (200, 201)
        fid = rel['id']
        assert (
            api(origin, '/friends/' + fid, 'PUT', {'decision': 'accepted', 'revision': 1}, cookie=b_cookie)[0]
            == 200
        )
        for cookie in cookies:
            assert (
                api(
                    origin,
                    '/friends/' + fid + '/access',
                    'PUT',
                    {'invite': True, 'revision': 1},
                    cookie=cookie,
                )[0]
                == 200
            )
        first = numbered(alice, robin, fid, env, (False, False))
        before = history(origin, cookies)
        assert set(before[0]) == {first}
        print(
            f'Baseline ready. Agent IDs {", ".join(agent_file(p).parent.name for p in profiles)}. Receipt fingerprint {fp(before)}.',
            flush=True,
        )
        assert phase('upgrade') == {'version': 'new', 'schema': '034', 'receipts': 1, 'workers': True}
        assert history(origin, cookies) == before
        for profile in profiles:
            with agent_chat(profile, env) as (tool, tools):
                assert tool('connection_status')['id'] == agent_file(profile).parent.name
                assert 'propose_choice' not in tools
        install(alice, candidate, origin, env, 'codex')
        second = numbered(alice, robin, fid, env, (True, False))
        third = numbered(robin, alice, fid, env, (False, True))
        with agent_chat(alice, env) as (sender, _):
            mixed = sender('propose_choice', person='@robin_native', choices=['Train', 'Bus'])
            assert mixed['status'] == 'pending'
            rows = sender('list_requests')
            (pending,) = rows
            credential = agent_file(robin)
            attempted = subprocess.run(
                [credential.parent / 'pocketvegas', 'chat-mcp', credential, '--receive', pending['id']],
                input='',
                capture_output=True,
                text=True,
                timeout=15,
                env={**env, 'HOME': robin['home']},
            )
            assert attempted.returncode != 0 and 'not_found' in attempted.stderr and not attempted.stdout
            assert phase('rollback') == {'held': 1}
            assert sender('choice_status')['status'] == 'pending'
            assert sender('cancel_choice')['status'] == 'withdrawn'
        print(
            'Mixed connectors completed numbered requests in both directions. The old receiver could not claim the shortlist. A pending offer held rollback.',
            flush=True,
        )
        install(robin, candidate, origin, env, 'claude-code')

        def rollback():
            after = history(origin, cookies)
            known = {first, second, third}
            assert len(after[0]) == 4 and known <= set(after[0])
            assert all(d[first] == b[first] for d, b in zip(after, before))
            (chosen,) = set(after[0]) - known
            for profile, owner_receipts in zip(profiles, after):
                (journal,) = Path(profile['home']).glob(
                    '.config/pocketvegas/connections/*/agent.json.choices/*/chats/*/receipts/*.json'
                )
                assert journal.stat().st_mode & 0o777 == 0o600
                assert fp(json.loads(journal.read_text())) == owner_receipts[chosen]
            assert phase('rollback') == {'version': 'old', 'schema': '034', 'receipts': 4, 'workers': True}
            for profile, original in zip(profiles, credentials):
                credential = agent_file(profile)
                # Roll back the executable independently of its owner's private pairing and settings.
                replacement = credential.parent / 'rollback-program'
                shutil.copy2(baseline, replacement)
                os.replace(replacement, credential.parent / 'pocketvegas')
                assert credential.read_bytes() == original
                with agent_chat(profile, env) as (tool, tools):
                    assert tool('connection_status')['id'] == credential.parent.name
                    assert 'propose_choice' not in tools
            assert history(origin, cookies) == after
            print(
                f'Rollback ready on schema 034. All four receipts matched for both owners ({fp(after)}).',
                flush=True,
            )

        native_exchange(profiles, root, env, phase, rollback)
        retained = history(origin, cookies)
        numbered(alice, robin, fid, env, (False, False))
        final = history(origin, cookies)
        assert len(retained[0]) == 4 and len(final[0]) == 5 and all(
            all(new[k] == v for k, v in old.items()) for old, new in zip(retained, final)
        )
        print('Both original pairings completed a fifth decision under the old binaries.', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        'artifacts', type=Path, help='Pinned old/{mac,linux} and new/{mac,linux} build directories'
    )
    parser.add_argument('--amd64-fixture-ssh-config', type=Path,
                        help='SSH config for the disposable pv-amd64-fixture host with private PostgreSQL 17')
    args = parser.parse_args()
    if args.amd64_fixture_ssh_config:
        SSH = ['ssh', '-F', str(args.amd64_fixture_ssh_config.resolve()), '-o', 'BatchMode=yes']
        DEST = 'pv-amd64-fixture'
        subprocess.run([*SSH, DEST, 'test "$(uname -m)" = x86_64 && test -f /run/pg-fixture-ready'], check=True)
    main(args.artifacts.resolve(), amd64_fixture=bool(args.amd64_fixture_ssh_config))
