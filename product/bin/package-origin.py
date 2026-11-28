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
        raise SystemExit('Commit product changes before packaging so the tests and archive use the same source.')
    return git('rev-parse', 'HEAD:product')

tree = revision()
subprocess.run(['npm', 'run', 'verify:privacy'], cwd=root, check=True)
subprocess.run(['npm', 'run', 'verify:recovery'], cwd=root, check=True)
if revision() != tree:
    raise SystemExit('Product source changed during qualification. Repeat the release check.')
directory = root/'.local'/'release'
directory.mkdir(parents=True, exist_ok=True)
target = directory/(tree+'.tar.gz')
with NamedTemporaryFile(dir=directory,delete=False) as out:
    try:
        subprocess.run(['git','archive','--format=tar.gz',tree,'bin/migrate.js','bin/recover-accounts.js','bin/moderate-owner.js','connector','db','public','src','deploy/pocketvegas-tunnel.socket',
                        'package.json','package-lock.json'],cwd=root.parent,stdout=out,check=True)
        out.flush()
        os.replace(out.name,target)
    finally:
        Path(out.name).unlink(missing_ok=True)
print(target)
