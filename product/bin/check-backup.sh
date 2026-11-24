#!/bin/sh
# Creates a protected dump and restores only to a uniquely named drill database.
set -eu
cd "$(dirname "$0")/.."
exec python3 bin/restore-drill.py "$@"
