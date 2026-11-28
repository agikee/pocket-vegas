"""Launch one private staging browser and its original agent's VM on the pilot Mac."""
import argparse
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import signal
import socket
import ssl
import stat
import subprocess
import sys
import threading
from urllib.request import urlopen
from uuid import UUID

ORIGIN = 'https://127.0.0.1:4443'
CONNECTOR = '/connect/pocketvegas.mjs'
STATE = Path(__file__).resolve().parents[1] / '.local' / 'human-onboarding'
CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
HOSTS = {'a': 'codex', 'b': 'claude'}
MAX_BYTES = 8 * 1024 * 1024


class Seat:
    def __init__(self, side, round_id):
        self.side = side
        self.host = HOSTS[side]
        self.vm = 'pv-pilot-' + side
        self.round_id = str(UUID(round_id))
        self.local = STATE / 'rounds' / self.round_id / side
        self.downloads = self.local / 'Downloads'
        self.browser = self.local / 'browser'
        lima = Path(os.environ.get('LIMA_HOME', Path.home() / '.lima'))
        self.ssh = ['ssh', '-F', str(lima / self.vm / 'ssh.config'), '-S', 'none',
                    '-o', 'BatchMode=yes', '-o', 'ControlMaster=no',
                    '-o', 'StrictHostKeyChecking=yes', '-o', 'ExitOnForwardFailure=yes']

    def remote(self, script, *, forward=False, tty=False):
        flags = ['-R', '127.0.0.1:4443:127.0.0.1:4443'] if forward else []
        # Only the TLS CA and path to installed host tools enter the new profile.
        # Do not source the pilot VM's earlier credential or cafe-menu environment.
        prelude = '''set -eu
base="$HOME/pv-pilot"
profile="$base/study/%s"
umask 077
mkdir -p "$profile/Downloads" "$profile/.codex" "$profile/.claude"
cd "$profile"
exec env -i HOME="$profile" USER="$(id -un)" TERM=xterm-256color LANG=C.UTF-8 HISTFILE=/dev/null \
  PATH="$base/tools/bin:/usr/local/bin:/usr/bin:/bin" NODE_EXTRA_CA_CERTS="$base/stage-ca.crt" \
  CODEX_HOME="$profile/.codex" CLAUDE_CONFIG_DIR="$profile/.claude" bash -c ''' % self.round_id
        return self.ssh + flags + ['-t' if tty else '-T', 'lima-' + self.vm,
                                   prelude + shlex.quote(script)]

    def preflight(self):
        if not os.access(CHROME, os.X_OK):
            raise RuntimeError('Google Chrome is unavailable on the coordinator.')
        ctx = ssl.create_default_context(cafile=str(STATE / 'stage-ca.crt'))
        with urlopen(ORIGIN + '/api/v1/health', context=ctx, timeout=8) as response:
            if json.load(response) != {'ready': True}:
                raise RuntimeError('Staging is unavailable.')
        subprocess.run(['limactl', 'shell', 'pv-product-stage', '--', 'sh', '-ceu',
                        'cd ~/pv-product && docker compose -f deploy/compose.yaml exec -T room '
                        'node -e "if(process.env.PV_OPENAI_API_KEY||process.env.PV_ANTHROPIC_API_KEY)process.exit(1)"'], check=True)
        with urlopen(ORIGIN + CONNECTOR, context=ctx, timeout=10) as response:
            if response.geturl() != ORIGIN + CONNECTOR:
                raise RuntimeError('Unexpected installer URL.')
            body = response.read(MAX_BYTES + 1)
        if not 0 < len(body) <= MAX_BYTES:
            raise RuntimeError('Unexpected installer size.')
        digest = hashlib.sha256(body).hexdigest()
        check = """set -eu
node -e "if(Number(process.versions.node.split('.')[0])<22) process.exit(1)"
node -e "fetch('%s/api/v1/health').then(async r=>{if(!r.ok || !(await r.json()).ready)process.exit(1)}).catch(()=>process.exit(1))"
%s --version
if test -d "$HOME/.config/pocketvegas/connections"; then echo 'Existing agent setup'; else echo 'Unpaired seat'; fi""" % (ORIGIN, self.host)
        subprocess.run(self.remote(check, forward=True), check=True, stdin=subprocess.DEVNULL)
        return digest

    def configure_browser(self):
        self.downloads.mkdir(parents=True, mode=0o700, exist_ok=True)
        default = self.browser / 'Default'
        default.mkdir(parents=True, mode=0o700, exist_ok=True)
        target = default / 'Preferences'
        prefs = json.loads(target.read_text()) if target.exists() else {}
        prefs.setdefault('download', {}).update(default_directory=str(self.downloads),
                                                prompt_for_download=False)
        temp = target.with_suffix('.tmp')
        temp.write_text(json.dumps(prefs))
        temp.replace(target)
        ctx = ssl.create_default_context(cafile=str(STATE / 'stage-ca.crt'))
        with socket.create_connection(('127.0.0.1', 4443), timeout=5) as conn:
            with ctx.wrap_socket(conn, server_hostname='127.0.0.1') as tls:
                der = tls.getpeercert(binary_form=True)
        key = subprocess.check_output(['openssl', 'x509', '-inform', 'DER', '-pubkey', '-noout'], input=der)
        spki = subprocess.check_output(['openssl', 'pkey', '-pubin', '-outform', 'DER'], input=key)
        pin = base64.b64encode(hashlib.sha256(spki).digest()).decode()
        return [CHROME, '--user-data-dir=' + str(self.browser), '--no-first-run', '--no-default-browser-check',
                '--disable-sync', '--disable-background-networking', '--ignore-certificate-errors-spki-list=' + pin]

    def deliver(self, path, digest):
        if not re.fullmatch(r'pocketvegas(?: \(\d+\))?\.mjs', path.name):
            return False
        # Read only regular files inside this seat's own download directory.
        if path.parent != self.downloads:
            return False
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError:
            return False
        with os.fdopen(fd, 'rb') as installer:
            info = os.fstat(installer.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES:
                return False
            data = installer.read(MAX_BYTES + 1)
        if len(data) > MAX_BYTES or hashlib.sha256(data).hexdigest() != digest:
            return False
        script = """set -eu
tmp=$(mktemp "$HOME/Downloads/.connector.XXXXXX")
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
printf '%s  %s\n' """ + shlex.quote(digest) + """ "$tmp" | sha256sum -c --status -
mv "$tmp" "$HOME/Downloads/pocketvegas.mjs" """
        subprocess.run(self.remote(script), input=data, check=True, timeout=20)
        return True

    def relay(self, digest, stop):
        seen = set()
        while not stop.is_set():
            for path in self.downloads.glob('pocketvegas*.mjs'):
                try:
                    info = path.lstat()
                except FileNotFoundError:
                    continue
                if not stat.S_ISREG(info.st_mode):
                    continue
                key = (path.name, info.st_ino, info.st_mtime_ns)
                if key in seen:
                    continue
                try:
                    delivered = self.deliver(path, digest)
                except (OSError, subprocess.SubprocessError):
                    print('Delivery interrupted. Retrying the seat download.', file=sys.stderr, flush=True)
                    stop.wait(1)
                    continue
                seen.add(key)
                print('Setup file ready in guest ~/Downloads.' if delivered else
                      'Ignored a file that did not match the staging installer.', flush=True)
            stop.wait(0.25)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('seat', choices=HOSTS)
    parser.add_argument('--check', action='store_true', help='Check both TLS routes and the assigned host.')
    args = parser.parse_args()
    if not args.check and not sys.stdin.isatty():
        parser.exit(2, 'Open the seat from a participant Terminal window.\n')
    os.umask(0o077)
    seat = Seat(args.seat, (STATE / 'proposal').read_text().strip())
    seat.local.mkdir(parents=True, mode=0o700, exist_ok=True)
    with (seat.local / 'session.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            parser.exit(2, 'That seat already has an open session.\n')
        digest = seat.preflight()
        if args.check:
            print('Verified private staging and seat ' + args.seat.upper() + '.')
            return
        browser = subprocess.Popen(seat.configure_browser() + ['--new-window', ORIGIN],
                                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, start_new_session=True)
        stop = threading.Event()
        relay = threading.Thread(target=seat.relay, args=(digest, stop))
        relay.start()
        try:
            print('Seat ' + args.seat.upper() + ' uses ' + seat.host +
                  '. Wait for “Setup file ready” after downloading. Type exit to close the seat.', flush=True)
            # SSH forwards terminal interrupts to the guest shell.
            shell = subprocess.Popen(seat.remote('exec bash --noprofile --norc -i', forward=True, tty=True))
            previous = signal.signal(signal.SIGINT, signal.SIG_IGN)
            try:
                status = shell.wait()
            finally:
                signal.signal(signal.SIGINT, previous)
            if status:
                raise SystemExit(status)
        finally:
            stop.set()
            relay.join()
            if browser.poll() is None:
                browser.terminate()
                try:
                    browser.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    browser.kill()
                    browser.wait()


if __name__ == '__main__':
    main()
