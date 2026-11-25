"""Run the local Friends API with a dedicated, persistent PostgreSQL cluster."""
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
STATE = ROOT / ".pocketvegas" / "friends-backend"
DATA = STATE / "postgres"
SOCKET = STATE / "socket"
ENTRY = ROOT / "deploy" / "friends" / "local.mts"
PID_FILE = STATE / "api.pid"
PORT = 4330
HEALTH = f"http://127.0.0.1:{PORT}/health"
# Local cluster tools must always use this cluster, even in a configured psql shell.
PG_ENV = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
PG_ENV.update(PGHOST=str(SOCKET), PGPORT="5432", PGUSER="pv_admin", PGDATABASE="pocketvegas", PGOPTIONS="-c client_min_messages=warning")


def pg(*args, **options):
    return subprocess.run(args, env=PG_ENV, check=True, **options)


def db_running():
    if not (DATA / "PG_VERSION").exists():
        return False
    return subprocess.run(["pg_ctl", "-D", DATA, "status"], env=PG_ENV, stdout=subprocess.DEVNULL).returncode == 0


def api_pid():
    if not PID_FILE.exists():
        return None
    pid = int(PID_FILE.read_text())
    result = subprocess.run(["ps", "-p", str(pid), "-o", "command="], capture_output=True, text=True)
    return pid if result.returncode == 0 and result.stdout.rstrip().endswith(f" {ENTRY} serve") else None


def healthy():
    try:
        with urllib.request.urlopen(HEALTH, timeout=1) as res:
            return json.load(res) == {"ok": True}
    except (OSError, ValueError):
        return False


def provision():
    SOCKET.mkdir(mode=0o700, exist_ok=True)
    if not DATA.exists():
        stage = Path(tempfile.mkdtemp(prefix="initialize-", dir=STATE))
        try:
            pg("initdb", "-D", stage, "-U", "pv_admin", "--auth-local=trust", "--auth-host=reject",
               "--no-locale", "--encoding=UTF8", stdout=subprocess.DEVNULL)
            # The private directory and socket are accessible only to this OS account.
            quoted_socket = str(SOCKET).replace("'", "''").replace("\\", "\\\\")
            with (stage / "postgresql.conf").open("a") as conf:
                conf.write(f"\nlisten_addresses = ''\nunix_socket_directories = '{quoted_socket}'\nunix_socket_permissions = 0700\nport = 5432\n")
            stage.rename(DATA)
        finally:
            if stage.exists():
                shutil.rmtree(stage)
    if not db_running():
        pg("pg_ctl", "-D", DATA, "-l", STATE / "postgres.log", "-w", "start")
    def exists(database, query):
        return pg("psql", "-XAt", "-d", database, "-c", query, capture_output=True, text=True).stdout.strip() == "1"
    if not exists("postgres", "SELECT 1 FROM pg_database WHERE datname='pocketvegas'"):
        pg("createdb", "pocketvegas")
    pg("psql", "-Xq", "-v", "ON_ERROR_STOP=1", "-f", ROOT / "pocketvegas/hosted/schema.sql", stdout=subprocess.DEVNULL)
    if not exists("pocketvegas", "SELECT 1 FROM pg_roles WHERE rolname='pv_friends_local'"):
        pg("psql", "-Xq", "-v", "ON_ERROR_STOP=1", "-c", "CREATE ROLE pv_friends_local LOGIN IN ROLE pv_intake")


def up():
    if api_pid() and db_running() and healthy():
        print(f"Friends API and PostgreSQL are ready. {HEALTH}")
        return
    if not api_pid():
        with socket.socket() as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            s.bind(("127.0.0.1", PORT))
    provision()
    if not api_pid():
        subprocess.run(["node", ENTRY, "init"], cwd=ROOT, check=True)
        with (STATE / "api.log").open("ab") as log:
            proc = subprocess.Popen(["node", ENTRY, "serve"], cwd=ROOT, stdin=subprocess.DEVNULL,
                                    stdout=log, stderr=log, start_new_session=True)
        PID_FILE.write_text(str(proc.pid))
    for _ in range(100):
        if api_pid() and healthy():
            print(f"Friends API and PostgreSQL are ready. {HEALTH}")
            return
        time.sleep(.1)
    raise RuntimeError(f"API did not become ready. See {STATE / 'api.log'}")


def down():
    pid = api_pid()
    if pid:
        os.kill(pid, signal.SIGTERM)
        for _ in range(100):
            if not api_pid():
                break
            time.sleep(.1)
        else:
            raise RuntimeError("API is still draining. Retry down in a moment.")
    PID_FILE.unlink(missing_ok=True)
    if db_running():
        pg("pg_ctl", "-D", DATA, "-w", "-m", "fast", "stop")
    print("Friends API and database stopped. Data retained.")


def main():
    command = sys.argv[1:] or ["status"]
    if command not in (["up"], ["down"], ["status"], ["verify"]):
        raise ValueError("Choose up, status, down, or verify")
    os.umask(0o077)
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (STATE / "lifecycle.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if command == ["up"]:
            up()
        elif command == ["down"]:
            down()
        elif command == ["verify"]:
            if not api_pid() or not healthy():
                raise RuntimeError("Run npm run friends:up first")
            subprocess.run(["node", ENTRY, "verify"], cwd=ROOT, check=True)
        else:
            db = db_running()
            api = bool(api_pid()) and healthy()
            print(f"PostgreSQL {'running' if db else 'stopped'} · Friends API {'ready' if api else 'offline'} · {HEALTH}")
            return 0 if db and api else 1
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        sys.exit(f"Friends backend: {error}")
