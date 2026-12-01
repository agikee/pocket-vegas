#!/usr/bin/env python3
"""
Permanent isolated two-seat end-to-end privacy verification for PocketVegas.

Exercises the full compiled Rust stack (`pv-api`, `pv-room`, `pv-room-guest`, `pv-admin`,
and `pocketvegas`) against a disposable local PostgreSQL cluster with two isolated owner
homes (`home-a`, `home-b`) and an outsider (`Carol`):
  1. Guest sandbox self-test (`--selftest` + Linux strict seccomp-BPF `SIGSYS` kill probe).
  2. Linux `bubblewrap` credential/HOME/env isolation via `pocketvegas protected-chat`
     (enforced when `bwrap` user namespaces are available or `PV_REQUIRE_BWRAP=1`),
     plus a self-service `practice_decision` room.
  3. Plain-language in-chat permission elicitation (`edit_friend_permission`) keeping
     unpermitted private fields off the allowlist.
  4. Sealed two-agent dinner search (`find_dinner_time`) across two isolated `pocketvegas serve`
     connectors, verifying the 404 hold before `release_at` and identical 5-field receipts after.
  5. Outsider 404 denial and chat-session isolation on the same paired connector.
  6. Full `pg_dump` secret/plaintext audit and queue/answer drain verification.
  7. `pocketvegas doctor --json`, `/connect/manifest.json`, and `/install.sh` checks.

Zero paid LLM calls, zero production touches, zero persistent DB mutations.
"""
from pathlib import Path
import json
import os
import platform
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parents[1]


def free_port() -> int:
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def resolve_bin_dir() -> Path:
    if 'PV_BIN_DIR' in os.environ and os.environ['PV_BIN_DIR']:
        return Path(os.environ['PV_BIN_DIR']).resolve()
    target_dir = Path(os.environ.get('CARGO_TARGET_DIR', ROOT / 'target')).resolve()
    for profile in ('debug', 'release'):
        cand = target_dir / profile
        if all((cand / b).is_file() for b in ('pv-api', 'pv-room', 'pv-room-guest', 'pv-admin', 'pocketvegas')):
            return cand
    subprocess.run(['cargo', 'build', '--workspace'], cwd=ROOT, check=True)
    return target_dir / 'debug'


def api_call(origin, path, method='GET', body=None, cookie=None, bearer=None):
    data = json.dumps(body).encode() if body is not None else None
    headers = {'Origin': origin}
    if data is not None:
        headers['Content-Type'] = 'application/json'
    if cookie:
        headers['Cookie'] = cookie
    if bearer:
        headers['Authorization'] = f'Bearer {bearer}'
    req = urllib.request.Request(origin + '/api/v1' + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            raw = r.read().decode()
            set_cookie = r.headers.get('Set-Cookie')
            return r.status, (json.loads(raw) if raw else None), set_cookie
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        return e.code, (json.loads(raw) if raw else None), None


def cookie_val(set_cookie):
    assert set_cookie, 'missing Set-Cookie header'
    return set_cookie.split(';', 1)[0]


def signup_owner(origin, notice, name, email, handle, password):
    st, data, sc = api_call(origin, '/signup', 'POST', {
        'name': name,
        'email': email,
        'handle': handle,
        'password': password,
        'agreementAccepted': True,
        'consentAllowed': True,
        'termsVersion': notice['termsVersion'],
        'privacyVersion': notice['privacyVersion'],
        'consentVersion': notice['version'],
    })
    assert st in (200, 201), (st, data)
    return data, cookie_val(sc)


def bwrap_usable() -> bool:
    if platform.system() != 'Linux':
        return False
    bwrap = Path('/usr/bin/bwrap')
    if not bwrap.is_file():
        return False
    probe = subprocess.run(
        [str(bwrap), '--unshare-all', '--ro-bind', '/', '/', 'true'],
        capture_output=True,
    )
    return probe.returncode == 0


def run_guest_selftest(bin_dir: Path) -> None:
    guest = bin_dir / 'pv-room-guest'
    if platform.system() == 'Darwin':
        out = subprocess.run(
            ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)(deny network*)(deny file-write*)',
             str(guest), '--selftest'],
            env={},
            capture_output=True,
            text=True,
        )
        assert out.returncode == 0, f'macOS guest selftest failed: {out.stderr}'
        assert 'Guest sandbox self-test passed.' in out.stdout
    elif platform.system() == 'Linux':
        out = subprocess.run([str(guest), '--selftest'], env={}, capture_output=True, text=True)
        assert out.returncode == 0, f'Linux guest selftest failed: {out.stderr}'
        assert 'Guest sandbox self-test passed.' in out.stdout
        kill = subprocess.run([str(guest), '--selftest-seccomp-kill'], env={}, capture_output=True)
        assert kill.returncode == -signal.SIGSYS, (
            f'Expected strict seccomp allowlist to kill with -SIGSYS ({-signal.SIGSYS}), got {kill.returncode}'
        )


def mcp_session(pocketvegas: Path, agent_file: Path, home: Path, extra_args=None):
    env = os.environ.copy()
    env['HOME'] = str(home)
    env['PV_AGENT_FILE'] = str(agent_file)
    cmd = [str(pocketvegas), *(extra_args or ['host-mcp', str(agent_file), 'codex'])]
    return subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)


def main() -> None:
    bin_dir = resolve_bin_dir()
    pocketvegas = bin_dir / 'pocketvegas'
    tmp = Path(tempfile.mkdtemp(prefix='pv-iso-e2e-', dir='/tmp'))
    db_port = free_port()
    api_port = free_port()
    origin = f'http://127.0.0.1:{api_port}'
    thread_bwrap = str(uuid.uuid4())
    thread_alice_1 = str(uuid.uuid4())
    thread_alice_fresh = str(uuid.uuid4())
    procs = []

    base_env = {k: v for k, v in os.environ.items() if not k.startswith(('PV_', 'PG'))}
    base_env['PV_STATE_DIR'] = str(tmp)
    base_env['PV_DB_PORT'] = str(db_port)

    try:
        print('[1/7] Verifying native pv-room-guest sandbox self-test...')
        run_guest_selftest(bin_dir)
        print(f'   OK: pv-room-guest sandbox verified on {platform.system()} {platform.machine()}')

        print(f'[2/7] Starting disposable PostgreSQL (port {db_port}) and Rust stack ({origin})...')
        subprocess.run(['python3', str(ROOT / 'bin' / 'local-db.py'), 'up'], env=base_env, check=True, capture_output=True)
        subprocess.run([str(bin_dir / 'pv-admin'), 'migrate'], env=base_env, check=True, capture_output=True)

        connect_dir = tmp / 'connect'
        subprocess.run([str(pocketvegas), 'build-mcpb', str(connect_dir), str(pocketvegas)], check=True, capture_output=True)

        svc_env = base_env.copy()
        svc_env.update({
            'PV_BIND': '127.0.0.1',
            'PV_PORT': str(api_port),
            'PV_ORIGIN': origin,
            'PV_WEB_DIR': str(ROOT / '.local' / 'web' / 'assets'),
            'PV_CONNECT_DIR': str(connect_dir),
            'PV_ROOM_GUEST_BIN': str(bin_dir / 'pv-room-guest'),
            'PV_TEST_DECISION_SECONDS': '5',
            'PV_TEST_RELEASE_SECONDS': '9',
        })
        for role, cmd in [
            ('api', [str(bin_dir / 'pv-api')]),
            ('room', [str(bin_dir / 'pv-room'), 'room']),
            ('decision', [str(bin_dir / 'pv-room'), 'decision']),
        ]:
            log_f = (tmp / f'{role}.log').open('wb')
            p = subprocess.Popen(cmd, env=svc_env, stdout=log_f, stderr=log_f)
            procs.append((role, p, log_f))

        notice = None
        for _ in range(100):
            try:
                st, h, _ = api_call(origin, '/health')
                if st == 200 and h == {'ready': True}:
                    _, notice, _ = api_call(origin, '/notice')
                    break
            except Exception:
                pass
            time.sleep(0.1)
        assert notice is not None, f'API/decision stack did not become ready; check {tmp}'

        # Verify manifest.json & /install.sh endpoints
        with urllib.request.urlopen(origin + '/connect/manifest.json', timeout=5) as r:
            manifest = json.load(r)
            assert 'artifacts' in manifest and 'default' in manifest['artifacts'], manifest
        with urllib.request.urlopen(origin + '/install.sh', timeout=5) as r:
            install_sh = r.read().decode()
            assert '#!/bin/sh' in install_sh and 'sha256' in install_sh

        print('[3/7] Creating isolated owners (Alice, Robin, Outsider Carol) & pairing Seat A...')
        alice, cookie_a = signup_owner(origin, notice, 'Alice Mercer', 'alice@example.invalid', 'alice_iso', 'pass-alice-12345')
        robin, cookie_b = signup_owner(origin, notice, 'Robin Vale', 'robin@example.invalid', 'robin_iso', 'pass-robin-12345')
        carol, cookie_c = signup_owner(origin, notice, 'Carol Outsider', 'carol@example.invalid', 'carol_iso', 'pass-carol-12345')

        st, fr, _ = api_call(origin, '/friends', 'POST', {'shareCode': robin['shareCode']}, cookie=cookie_a)
        assert st in (200, 201), (st, fr)
        friend_id = fr['id']
        assert api_call(origin, f'/friends/{friend_id}', 'PUT', {'decision': 'accepted', 'revision': 1}, cookie=cookie_b)[0] == 200
        assert api_call(origin, f'/friends/{friend_id}/access', 'PUT', {'invite': True, 'revision': 1}, cookie=cookie_b)[0] == 200
        assert api_call(origin, f'/friends/{friend_id}/access', 'PUT', {'invite': True, 'revision': 1}, cookie=cookie_a)[0] == 200

        st, ag_a, _ = api_call(origin, '/agents', 'POST', {
            'name': 'Alice Seat A',
            'host': 'codex',
            'scopes': ['friends', 'access', 'requests', 'receipts'],
            'accessFriend': friend_id,
            'accessFields': ['invite', 'profile'],
        }, cookie=cookie_a)
        assert st in (200, 201), (st, ag_a)

        st, ag_b, _ = api_call(origin, '/agents', 'POST', {
            'name': 'Robin Seat B',
            'host': 'claude-code',
            'scopes': ['friends', 'requests', 'receipts'],
        }, cookie=cookie_b)
        assert st in (200, 201), (st, ag_b)

        st, prof_b, _ = api_call(origin, f'/friends/{friend_id}/profile', 'GET', cookie=cookie_b)
        assert st == 200
        assert api_call(origin, f'/friends/{friend_id}/profile', 'PUT', {
            'fields': ['budget'],
            'dailyLimit': 20,
            'revision': prof_b['revision'],
        }, cookie=cookie_b)[0] == 200

        home_a = tmp / 'home-a'
        home_b = tmp / 'home-b'
        (home_a / 'bin').mkdir(parents=True, mode=0o700)
        (home_b / 'bin').mkdir(parents=True, mode=0o700)
        canary = home_a / 'secret-canary.txt'
        canary.write_text('TOP_SECRET_HOME_CANARY_991\n')
        os.chmod(canary, 0o600)

        require_bwrap = os.environ.get('PV_REQUIRE_BWRAP') == '1'
        use_bwrap = bwrap_usable()
        if require_bwrap and not use_bwrap:
            raise RuntimeError('PV_REQUIRE_BWRAP=1 but /usr/bin/bwrap user namespaces are unavailable')

        if use_bwrap:
            agent_a_file = home_a / '.config' / 'pocketvegas' / 'connections' / ag_a['id'] / 'agent.json'
            fake_codex = home_a / 'bin' / 'codex'
            fake_codex.write_text(f"""#!/usr/bin/env python3
import json, os, subprocess
assert os.environ.get('PV_PARENT_SECRET') is None, 'parent env leaked into bwrap!'
for forbidden in [{str(canary)!r}, {str(agent_a_file)!r}]:
    try:
        open(forbidden).read()
        raise AssertionError(f'host file readable inside bwrap: {{forbidden}}')
    except OSError:
        pass
p = subprocess.Popen(['/pv/pocketvegas', '_relay', 'mcp'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
def rpc(mid, method, params):
    p.stdin.write(json.dumps({{'jsonrpc':'2.0','id':mid,'method':method,'params':params}}) + '\\n')
    p.stdin.flush()
    return json.loads(p.stdout.readline())
assert 'result' in rpc(1, 'initialize', {{'protocolVersion':'2025-03-26','capabilities':{{}},'clientInfo':{{'name':'bwrap-codex','version':'1.0'}}}})
st = json.loads(rpc(2, 'tools/call', {{'name':'connection_status','arguments':{{}}}})['result']['content'][0]['text'])
assert st['id'] == {ag_a['id']!r}, st
prac = json.loads(rpc(3, 'tools/call', {{'name':'practice_decision','arguments':{{}},'_meta':{{'threadId':{thread_bwrap!r}}}}})['result']['content'][0]['text'])
assert prac.get('practice') is True and prac.get('dinnerSpot') == 'Cedar Café', prac
p.stdin.close(); p.wait(timeout=5)
print('BWRAP_PRACTICE_OK')
""")
            os.chmod(fake_codex, 0o755)
            bwrap_env = {
                'HOME': str(home_a),
                'PV_PARENT_SECRET': 'SHOULD_NOT_LEAK',
                'PATH': f"{home_a / 'bin'}:/usr/local/bin:/usr/bin:/bin",
            }
            bw = subprocess.run(
                [str(pocketvegas), 'protected-chat', 'codex', origin, ag_a['id']],
                input=ag_a['pairingCode'] + '\n',
                env=bwrap_env,
                capture_output=True,
                text=True,
                check=False,
            )
            assert bw.returncode == 0 and 'BWRAP_PRACTICE_OK' in bw.stdout, f'bwrap failed:\n{bw.stdout}\n{bw.stderr}'
            st, agents_a, _ = api_call(origin, '/agents', cookie=cookie_a)
            a_rec = next(x for x in agents_a if x['id'] == ag_a['id'])
            assert a_rec.get('verifiedAt') and a_rec.get('isolationVerified') is True, a_rec
            print('   OK: Linux bubblewrap credential/HOME/env isolation + practice room verified (isolationVerified=true)')
        else:
            agent_a_file = home_a / '.config' / 'pocketvegas' / 'agent.json'
            pair_a = subprocess.run(
                [str(pocketvegas), 'pair', origin],
                input=ag_a['pairingCode'] + '\n',
                env={'HOME': str(home_a), 'PV_AGENT_FILE': str(agent_a_file), 'PATH': os.environ.get('PATH', '')},
                capture_output=True,
                text=True,
                check=False,
            )
            assert pair_a.returncode == 0, f'pair A failed: {pair_a.stderr}'
            p = mcp_session(pocketvegas, agent_a_file, home_a)
            def rpc_a(mid, method, params):
                p.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': mid, 'method': method, 'params': params}) + '\n')
                p.stdin.flush()
                return json.loads(p.stdout.readline())
            assert 'result' in rpc_a(1, 'initialize', {'protocolVersion': '2025-03-26', 'capabilities': {}, 'clientInfo': {'name': 'codex', 'version': '1.0'}})
            st_obj = json.loads(rpc_a(2, 'tools/call', {'name': 'connection_status', 'arguments': {}})['result']['content'][0]['text'])
            assert st_obj['id'] == ag_a['id']
            prac_obj = json.loads(rpc_a(3, 'tools/call', {'name': 'practice_decision', 'arguments': {}, '_meta': {'threadId': thread_bwrap}})['result']['content'][0]['text'])
            assert prac_obj.get('practice') is True and prac_obj.get('dinnerSpot') == 'Cedar Café', prac_obj
            p.stdin.close()
            p.wait(timeout=5)
            print('   OK: Seat A paired & practice room verified (non-bwrap host)')

        print('[4/7] Configuring isolated profiles + availability adapters & testing in-chat permission elicitation...')
        prof_a_path = home_a / 'profile.json'
        prof_a_path.write_text(json.dumps({'cuisine': 'ramen and sushi', 'free_busy': 'free', 'appointment_details': 'SECRET_A_HOSPITAL_491'}))
        os.chmod(prof_a_path, 0o600)
        subprocess.run([str(pocketvegas), 'delegate-configure', str(agent_a_file), str(prof_a_path)], env={'HOME': str(home_a), 'PATH': os.environ.get('PATH', '')}, check=True, capture_output=True)

        avail_a_py = home_a / 'avail_a.py'
        avail_a_py.write_text("import json,sys\nd=json.load(sys.stdin)\ns=d['slot']['start']\nprint(json.dumps({'available':('T18:00' in s or 'T19:00' in s)}))\n")
        meet_a_cfg = home_a / 'meetings_a.json'
        meet_a_cfg.write_text(json.dumps({'timeZone': 'UTC', 'durationMinutes': 90, 'dinnerTimes': ['18:00', '19:00', '20:00'], 'adapter': {'command': sys.executable, 'args': [str(avail_a_py)]}}))
        os.chmod(meet_a_cfg, 0o600)
        subprocess.run([str(pocketvegas), 'meetings-configure', str(agent_a_file), str(meet_a_cfg)], env={'HOME': str(home_a), 'PATH': os.environ.get('PATH', '')}, check=True, capture_output=True)

        agent_b_file = home_b / '.config' / 'pocketvegas' / 'agent.json'
        pair_b = subprocess.run(
            [str(pocketvegas), 'pair', origin],
            input=ag_b['pairingCode'] + '\n',
            env={'HOME': str(home_b), 'PV_AGENT_FILE': str(agent_b_file), 'PATH': os.environ.get('PATH', '')},
            capture_output=True,
            text=True,
            check=False,
        )
        assert pair_b.returncode == 0, f'pair B failed: {pair_b.stderr}'
        prof_b_path = home_b / 'profile.json'
        prof_b_path.write_text(json.dumps({'budget': 'under $40', 'therapy_note': 'SECRET_B_THERAPY_882'}))
        os.chmod(prof_b_path, 0o600)
        subprocess.run([str(pocketvegas), 'delegate-configure', str(agent_b_file), str(prof_b_path)], env={'HOME': str(home_b), 'PATH': os.environ.get('PATH', '')}, check=True, capture_output=True)

        avail_b_py = home_b / 'avail_b.py'
        avail_b_py.write_text("import json,sys\nd=json.load(sys.stdin)\ns=d['slot']['start']\nprint(json.dumps({'available':('T19:00' in s or 'T20:00' in s)}))\n")
        meet_b_cfg = home_b / 'meetings_b.json'
        meet_b_cfg.write_text(json.dumps({'timeZone': 'UTC', 'durationMinutes': 90, 'dinnerTimes': ['18:00', '19:00', '20:00'], 'adapter': {'command': sys.executable, 'args': [str(avail_b_py)]}}))
        os.chmod(meet_b_cfg, 0o600)
        subprocess.run([str(pocketvegas), 'meetings-configure', str(agent_b_file), str(meet_b_cfg)], env={'HOME': str(home_b), 'PATH': os.environ.get('PATH', '')}, check=True, capture_output=True)
        assert api_call(origin, '/me/incoming-agent', 'PUT', {'agentId': ag_b['id']}, cookie=cookie_b)[0] == 200

        # Elicitation + start sealed dinner search in thread_alice_1
        p_a = mcp_session(pocketvegas, agent_a_file, home_a)
        def send_a(msg):
            p_a.stdin.write(json.dumps(msg) + '\n')
            p_a.stdin.flush()
        send_a({'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2025-03-26', 'capabilities': {'elicitation': {}}, 'clientInfo': {'name': 'codex', 'version': '1.0'}}})
        assert 'result' in json.loads(p_a.stdout.readline())

        # Verify allow-by-default inheritance, then restrict via in-chat elicitation!
        st0, prof_a_initial, _ = api_call(origin, f'/friends/{friend_id}/profile', 'GET', cookie=cookie_a)
        assert st0 == 200 and prof_a_initial.get('inheritsDefault') is True, prof_a_initial
        assert 'cuisine' in prof_a_initial['fields'] and 'pv_free_busy' in prof_a_initial['fields'], prof_a_initial

        send_a({'jsonrpc': '2.0', 'id': 2, 'method': 'tools/call', 'params': {
            'name': 'edit_friend_permission',
            'arguments': {
                'person': '@robin_iso',
                'allow': ['cuisine'],
                'keepPrivate': ['free/busy', 'appointment details'],
                'appliesTo': 'future_decisions',
            },
            '_meta': {'threadId': thread_alice_1},
        }})
        elicit = json.loads(p_a.stdout.readline())
        assert elicit.get('method') == 'elicitation/create', elicit
        assert 'Robin' in elicit['params']['message'] or 'robin_iso' in elicit['params']['message']
        send_a({'jsonrpc': '2.0', 'id': elicit['id'], 'result': {'action': 'accept', 'content': {'save': True}}})
        perm_res = json.loads(json.loads(p_a.stdout.readline())['result']['content'][0]['text'])
        assert perm_res.get('status') == 'saved', perm_res
        st, prof_a_saved, _ = api_call(origin, f'/friends/{friend_id}/profile', 'GET', cookie=cookie_a)
        assert st == 200 and prof_a_saved.get('inheritsDefault') is False, prof_a_saved
        assert 'cuisine' in prof_a_saved['fields'] and 'pv_free_busy' not in prof_a_saved['fields'], prof_a_saved

        send_a({'jsonrpc': '2.0', 'id': 3, 'method': 'tools/call', 'params': {
            'name': 'find_dinner_time',
            'arguments': {'person': '@robin_iso', 'day': '2030-06-15'},
            '_meta': {'threadId': thread_alice_1},
        }})
        dinner_res = json.loads(p_a.stdout.readline())
        assert not dinner_res['result'].get('isError'), dinner_res
        dinner_id = json.loads(dinner_res['result']['content'][0]['text'])['id']
        p_a.stdin.close()
        p_a.wait(timeout=5)
        print(f'   OK: Elicitation saved fields={prof_a_saved["fields"]} & started sealed dinner {dinner_id}')

        print('[5/7] Running isolated Seat A & Seat B `pocketvegas serve` daemons & verifying 404 hold -> release...')
        for label, home, af in (('serve-a', home_a, agent_a_file), ('serve-b', home_b, agent_b_file)):
            log_f = (tmp / f'{label}.log').open('wb')
            env_s = {'HOME': str(home), 'PV_AGENT_FILE': str(af), 'PATH': os.environ.get('PATH', '')}
            procs.append((label, subprocess.Popen([str(pocketvegas), 'serve'], env=env_s, stdout=log_f, stderr=log_f), log_f))

        approved = False
        saw_hold_404 = False
        for _ in range(200):
            st, reqs_a, _ = api_call(origin, '/requests', cookie=cookie_a)
            if st == 200:
                row = next((x for x in reqs_a if x['id'] == dinner_id), None)
                if row and row.get('status') in ('approved', 'decided', 'released'):
                    approved = True
                    st_hold, _, _ = api_call(origin, f'/receipts/{dinner_id}', cookie=cookie_a)
                    if st_hold == 404:
                        saw_hold_404 = True
                    break
            time.sleep(0.1)
        assert approved, 'Seat B did not open sealed slots & approve in time'

        rec_a = rec_b = None
        deadline = time.time() + 35
        while time.time() < deadline:
            st_a, data_a, _ = api_call(origin, f'/receipts/{dinner_id}', cookie=cookie_a)
            if st_a == 404:
                saw_hold_404 = True
            elif st_a == 200:
                rec_a = data_a
                st_b, data_b, _ = api_call(origin, f'/receipts/{dinner_id}', cookie=cookie_b)
                assert st_b == 200, (st_b, data_b)
                rec_b = data_b
                break
            time.sleep(0.25)
        assert saw_hold_404, 'Expected 404 hold before scheduled release_at'
        assert rec_a and rec_b and rec_a['outcome'] == 'agreed' and rec_a['option'] == 2, (rec_a, rec_b)
        assert rec_b['outcome'] == 'agreed' and rec_b['option'] == 2
        assert rec_a['id'] == rec_b['id'] == dinner_id and rec_a['proposal'] == rec_b['proposal']
        print('   OK: 404 hold enforced; both seats received identical 5-field receipt (option 2 -> 19:00 UTC)')

        print('[6/7] Verifying outsider denial, chat-session isolation, and connector doctor...')
        assert api_call(origin, f'/receipts/{dinner_id}', cookie=cookie_c)[0] == 404
        assert api_call(origin, '/receipts', cookie=cookie_c) == (200, [], None)

        p_iso = mcp_session(pocketvegas, agent_a_file, home_a)
        def rpc_iso(mid, method, params):
            p_iso.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': mid, 'method': method, 'params': params}) + '\n')
            p_iso.stdin.flush()
            return json.loads(p_iso.stdout.readline())
        rpc_iso(1, 'initialize', {'protocolVersion': '2025-03-26', 'capabilities': {}, 'clientInfo': {'name': 'codex', 'version': '1.0'}})
        orig = json.loads(rpc_iso(2, 'tools/call', {'name': 'meeting_status', 'arguments': {'id': dinner_id}, '_meta': {'threadId': thread_alice_1}})['result']['content'][0]['text'])
        assert orig.get('status') == 'agreed' and '19:00' in json.dumps(orig), orig
        fresh_list = json.loads(rpc_iso(3, 'tools/call', {'name': 'receipts', 'arguments': {}, '_meta': {'threadId': thread_alice_fresh}})['result']['content'][0]['text'])
        assert fresh_list == [], fresh_list
        fresh_read = rpc_iso(4, 'tools/call', {'name': 'receipt', 'arguments': {'id': dinner_id}, '_meta': {'threadId': thread_alice_fresh}})
        assert fresh_read['result'].get('isError') is True, fresh_read
        p_iso.stdin.close()
        p_iso.wait(timeout=5)

        doc = subprocess.run(
            [str(pocketvegas), 'doctor', '--json', str(agent_a_file)],
            env={'HOME': str(home_a), 'PV_DAEMON_DIR': str(tmp / 'daemons'), 'PV_DAEMON_NO_SERVICE_MGR': '1', 'PATH': os.environ.get('PATH', '')},
            capture_output=True,
            text=True,
            check=False,
        )
        assert doc.returncode == 0, f'doctor failed: {doc.stdout}\n{doc.stderr}'
        assert json.loads(doc.stdout)['ok'] is True
        print('   OK: Outsider denied, chat-session isolation confirmed, and `pocketvegas doctor` passed')

        print('[7/7] Running full PostgreSQL pg_dump privacy & queue-drain audit...')
        dump = subprocess.check_output(
            ['pg_dump', '-h', str(tmp / 'socket'), '-p', str(db_port), '-U', 'pv_admin', 'pocketvegas'],
            text=True,
        )
        for forbidden in ('SECRET_A_HOSPITAL_491', 'SECRET_B_THERAPY_882', 'TOP_SECRET_HOME_CANARY_991', 'ramen and sushi', 'under $40', 'Cedar Café'):
            assert forbidden not in dump, f'PRIVACY VIOLATION: {forbidden!r} found in pg_dump!'
        counts = subprocess.check_output(
            ['psql', '-XqAt', '-h', str(tmp / 'socket'), '-p', str(db_port), '-U', 'pv_admin', '-d', 'pocketvegas',
             '-c', "SELECT (SELECT count(*) FROM pv.answers) || ',' || (SELECT count(*) FROM pv.room_jobs) || ',' || (SELECT count(*) FROM pv.decision_jobs) || ',' || (SELECT count(*) FROM pv.room_slots WHERE backend IS NOT NULL)"],
            text=True,
        ).strip()
        assert counts == '0,0,0,0', f'Expected drained tables (0,0,0,0), got {counts}'
        print('   OK: pg_dump contains zero secrets/private values; answers/room_jobs/decision_jobs/active_slots = 0,0,0,0')
        print('\n=== ISOLATED TWO-SEAT E2E PRIVACY VERIFICATION PASSED ===')

    finally:
        for _, p, f in procs:
            p.terminate()
            try:
                p.wait(timeout=5)
            except Exception:
                p.kill()
            if f:
                f.close()
        subprocess.run(['python3', str(ROOT / 'bin' / 'local-db.py'), 'stop'], env=base_env, capture_output=True)
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == '__main__':
    main()
