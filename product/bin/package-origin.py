"""Package the tested, committed product source for the systemd origin."""
import os
from pathlib import Path
import subprocess
from tempfile import NamedTemporaryFile

root = Path(__file__).resolve().parents[1]


def git(*args):
    return subprocess.check_output(['git', *args], cwd=root, text=True).strip()


def revision():
    if git('status', '--porcelain', '--', '.'):
        raise SystemExit(
            'Commit product changes before packaging so the tests and archive use the same source.'
        )
    return git('rev-parse', 'HEAD:product')


tree = revision()
subprocess.run(['cargo', 'fmt', '--check'], cwd=root, check=True)
subprocess.run(['cargo', 'clippy', '--workspace', '--all-targets', '--', '-D', 'warnings'], cwd=root, check=True)
subprocess.run(['cargo', 'build', '-p', 'pv-room-guest'], cwd=root, check=True)
subprocess.run(['cargo', 'test', '--workspace', '--', '--test-threads=1'], cwd=root, check=True)
subprocess.run(['npm', 'run', 'typecheck'], cwd=root / 'web', check=True)
subprocess.run(['npm', 'run', 'build'], cwd=root / 'web', check=True)
if revision() != tree:
    raise SystemExit('Product source changed during qualification. Repeat the release check.')
directory = root / '.local' / 'release'
directory.mkdir(parents=True, exist_ok=True)
target = directory / (tree + '.tar.gz')
with NamedTemporaryFile(dir=directory, delete=False) as out:
    try:
        subprocess.run(
            [
                'git', 'archive', '--format=tar.gz', tree,
                'Cargo.toml', 'Cargo.lock', 'crates', 'db', 'public', 'web',
                'bin/local.py', 'bin/local-db.py', 'deploy/pocketvegas-tunnel.socket',
            ],
            cwd=root.parent,
            stdout=out,
            check=True,
        )
        out.flush()
        os.replace(out.name, target)
    finally:
        Path(out.name).unlink(missing_ok=True)
print(target)
