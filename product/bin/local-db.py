"""Manage only the product's private Unix-socket development cluster."""
import os
import pathlib
import subprocess
import sys
import fcntl

root = pathlib.Path(os.environ.get("PV_STATE_DIR", pathlib.Path(__file__).resolve().parents[1] / ".local")).resolve()
data = root / "database"
sock = root / "socket"
port = os.environ.get("PV_DB_PORT", "55479")
if not port.isdigit() or not 1 <= int(port) <= 65535:
    sys.exit("Invalid PV_DB_PORT")
os.umask(0o077)
root.mkdir(mode=0o700, parents=True, exist_ok=True)
env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
env.update(PGHOST=str(sock), PGPORT=port, PGUSER="pv_admin", PGDATABASE="postgres")

def run(args, **kwargs):
    return subprocess.run(args, env=env, check=True, **kwargs)

def scalar(sql):
    return run(["psql", "-XAt", "-v", "ON_ERROR_STOP=1", "-c", sql], capture_output=True, text=True).stdout.strip()

with (root / "bootstrap.lock").open("a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    alive = (data / "PG_VERSION").exists() and subprocess.run(["pg_ctl","-D",str(data),"status"],stdout=subprocess.DEVNULL,env=env).returncode == 0
    if sys.argv[1:] == ["stop"]:
        if alive:
            run(["pg_ctl", "-D", str(data), "-m", "fast", "-w", "stop"])
    elif sys.argv[1:] == ["up"]:
        sock.mkdir(mode=0o700, exist_ok=True)
        if not (data / "PG_VERSION").exists():
            run(["initdb","-D",str(data),"-U","pv_admin","--auth-local=trust","--auth-host=reject","--no-locale","--encoding=UTF8"], stdout=subprocess.DEVNULL)
        if not alive:
            run(["pg_ctl","-D",str(data),"-l",str(root/"postgres.log"),"-o",f"-h '' -p {port} -k '{str(sock)}' -c unix_socket_permissions=0700","-w","start"])
        if not scalar("SELECT 1 FROM pg_database WHERE datname='pocketvegas'"):
            run(["createdb","pocketvegas"])
        for role in ["pv_api","pv_decision","pv_room"]:
            if not scalar(f"SELECT 1 FROM pg_roles WHERE rolname='{role}'"):
                scalar(f"CREATE ROLE {role} NOLOGIN")
            if not scalar(f"SELECT 1 FROM pg_roles WHERE rolname='{role}_local'"):
                scalar(f"CREATE ROLE {role}_local LOGIN IN ROLE {role}")
        print("Product PostgreSQL ready", flush=True)
    else:
        sys.exit("Use up or stop")
