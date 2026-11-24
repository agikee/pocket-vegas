"""Prepare the unprivileged guest launcher for local Linux runs."""
from pathlib import Path
from tempfile import TemporaryDirectory
import subprocess
import sys

if sys.platform.startswith('linux'):
    root = Path(__file__).resolve().parents[1]
    launcher = root / '.local/bin/pv-room-node'
    source = root / 'src/room/guest-launch.c'
    if not launcher.exists() or launcher.stat().st_mtime_ns < source.stat().st_mtime_ns:
        launcher.parent.mkdir(exist_ok=True, parents=True)
        with TemporaryDirectory(dir=launcher.parent) as directory:
            temporary = Path(directory) / launcher.name
            subprocess.run(['cc', '-O2', '-Wall', '-Werror', '-o', str(temporary), str(source)], check=True)
            temporary.replace(launcher)
