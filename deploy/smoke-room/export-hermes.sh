#!/usr/bin/env bash
# Stream only the installed software distribution. No files come from the owner's profile.
set -euo pipefail
cd "$HOME/.hermes/hermes-agent"
python=$(python3 -c 'from pathlib import Path; from pm.environments import project_python; print(project_python(Path.cwd()))')
"$python" - <<'PY'
import os
import sys
import sysconfig
import tarfile
from pathlib import Path

packages = Path(sysconfig.get_path("purelib"))
workspace = Path(sys.prefix).parent / "workspace"
if not (workspace / "run_agent.py").is_file():
    raise RuntimeError("Missing installed Hermes workspace")
def software_only(entry):
    parts = Path(entry.name).parts
    if any(p in (".env", ".git", "__pycache__") for p in parts) or entry.name.endswith((".pyc", ".pth")):
        return None
    return entry
with tarfile.open(fileobj=sys.stdout.buffer, mode="w|gz") as archive:
    for source, name in [(sys.base_prefix, "python"), (packages, "packages"), (workspace, "workspace")]:
        archive.add(source, arcname=name, filter=software_only)
PY
