#!/bin/bash
set -euo pipefail
repo="$HOME/.hermes/hermes-agent"
cd "$repo"
python=$(python3 -c 'from pathlib import Path; from pm.environments import project_python; print(project_python(Path.cwd()))')
cd /tmp
exec "$python" "$HOME/.local/share/pocketvegas/owner.py"
