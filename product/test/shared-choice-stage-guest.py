"""Process controller for the disposable ARM64 staging rehearsal. Called over SSH by the test."""

import contextlib
import json
from pathlib import Path
import socket
import subprocess
import sys
import time
import uuid


def emit(value):
    print(json.dumps(value), flush=True)


def main():
    root = Path.cwd()
    assert root.parent == Path('/tmp') and root.name.startswith('pv-choices-')
    host_port = int(sys.argv[1])
    container = 'pv-rehearsal-' + uuid.uuid4().hex
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        guest_port = sock.getsockname()[1]
    # The coordinator opens a private SSH forward for this port.
    emit({'port': guest_port})
    env = {
        'HOME': str(root),
        'PATH': '/usr/bin:/bin',
        'PV_BIND': '127.0.0.1',
        'PV_PORT': str(guest_port),
        'PV_ORIGIN': f'http://127.0.0.1:{host_port}',
        'PV_DB_PORT': '5432',
        'PV_STATE_DIR': str(root),
        'PV_TEST_DECISION_SECONDS': '3',
        'PV_TEST_RELEASE_SECONDS': '14',
    }
    (root / 'socket').mkdir(mode=0o700)

    def sql(statement):
        return subprocess.check_output(
            [
                'docker',
                'exec',
                container,
                'psql',
                '-XAtq',
                '-v',
                'ON_ERROR_STOP=1',
                '-U',
                'pv_admin',
                '-d',
                'pocketvegas',
                '-c',
                statement,
            ],
            text=True,
        ).strip()

    procs = {}

    def stop(role):
        p = procs.pop(role, None)
        if p is not None:
            p.terminate()
            try:
                p.wait(8)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()

    def stop_all():
        for role in ('api', 'room', 'decision'):
            stop(role)

    def start(version, roles=('room', 'decision', 'api')):
        path = root / version
        service_env = {**env, 'PV_PRODUCT_ROOT': str(path), 'PV_ROOM_GUEST_BIN': str(path / 'pv-room-guest')}
        for role in roles:
            assert role not in procs
            args = [path / 'pv-api'] if role == 'api' else [path / 'pv-room', role]
            procs[role] = subprocess.Popen(
                args, cwd=path, env=service_env, stdin=subprocess.DEVNULL, stdout=log, stderr=log
            )

    def migrate(version):
        path = root / version
        subprocess.run(
            [path / 'pv-admin', 'migrate'],
            cwd=path,
            env={**env, 'PV_PRODUCT_ROOT': str(path)},
            stdout=log,
            stderr=log,
            check=True,
        )

    with contextlib.ExitStack() as cleanup:
        log = cleanup.enter_context((root / 'service.log').open('ab'))
        subprocess.run(
            [
                'docker',
                'run',
                '--rm',
                '--pull=never',
                '-d',
                '--name',
                container,
                '--network',
                'none',
                '--tmpfs',
                '/var/lib/postgresql/data:rw,size=192m',
                '-v',
                f'{root}/socket:/var/run/postgresql',
                '-e',
                'POSTGRES_DB=pocketvegas',
                '-e',
                'POSTGRES_USER=pv_admin',
                '-e',
                'POSTGRES_HOST_AUTH_METHOD=trust',
                'postgres:17-alpine',
                'postgres',
                '-c',
                'listen_addresses=',
            ],
            stdout=log,
            check=True,
        )
        cleanup.callback(
            subprocess.run, ['docker', 'stop', '--time', '15', container], stdout=log, check=True
        )
        cleanup.callback(stop_all)
        for _ in range(120):
            comm = subprocess.run(
                ['docker', 'exec', container, 'cat', '/proc/1/comm'], capture_output=True, text=True
            )
            if (
                comm.stdout.strip() == 'postgres'
                and subprocess.run(
                    ['docker', 'exec', container, 'pg_isready', '-U', 'pv_admin', '-d', 'pocketvegas'],
                    stdout=log,
                ).returncode
                == 0
            ):
                break
            time.sleep(0.2)
        else:
            raise RuntimeError('Disposable PostgreSQL did not start')
        for role in ('api', 'decision', 'room'):
            sql(f'CREATE ROLE pv_{role}; CREATE ROLE pv_{role}_local LOGIN IN ROLE pv_{role}')
        migrate('old')
        start('old')
        version = 'old'
        for command in sys.stdin:
            command = command.strip()
            if command == 'upgrade' and version == 'old':
                stop_all()
                migrate('new')
                version = 'new'
                start(version)
            elif command == 'rollback' and version == 'new':
                # Freeze all admission before sampling so a new offer cannot race the check.
                stop('api')
                unresolved = int(sql((root / 'rollback-pending.sql').read_text()))
                if unresolved:
                    start('new', roles=('api',))
                    emit({'held': unresolved})
                    continue
                stop_all()
                version = 'old'
                start(version)
            elif command == 'stats':
                pass
            elif command == 'finish':
                break
            else:
                raise RuntimeError('Unexpected rehearsal phase')
            emit(
                {
                    'version': version,
                    'schema': sql('SELECT max(name) FROM pv.migrations')[:3],
                    'receipts': int(sql('SELECT count(*) FROM pv.receipts')),
                    'workers': all(p.poll() is None for p in procs.values()),
                }
            )


if __name__ == '__main__':
    main()
