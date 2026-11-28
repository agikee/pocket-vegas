#!/bin/sh
# Run on pv-product-stage from the production directory with the candidate image built.
set -eu
umask 077
src=$(pwd)
case "${1:-soak}" in
  soak) suite=room-soak.py ;;
  fairness) suite=room-fairness.py ;;
  *) echo 'Use soak or fairness' >&2; exit 2 ;;
esac
mkdir -p "$src/.local"
run=$(mktemp -d "$src/.local/room-soak-XXXXXXXX")
project=$(basename "$run" | tr '[:upper:]' '[:lower:]')
mkdir -p "$run/deploy" "$run/bin" "$run/test" "$run/db"
cp db/restore-quarantine.sql "$run/db/"
cp deploy/db-init.sh "$run/deploy/"
chmod 755 "$run/deploy/db-init.sh"
cp bin/stage-env.py "$run/bin/"
cp test/soak-room.js "test/$suite" test/stage_client.py "$run/test/"
chmod a+r "$run/test/soak-room.js"
sed 's/4443/4444/g' deploy/Caddyfile > "$run/deploy/Caddyfile"
sed 's/4443/4444/g' deploy/compose.yaml > "$run/deploy/compose.yaml"
cd "$run"
env -u PV_OPENAI_API_KEY -u PV_ANTHROPIC_API_KEY python3 bin/stage-env.py
sed -i '/^PV_ORIGIN=/s/:4443$/:4444/' .local/staging/api.env
cat > deploy/soak.yaml <<'YAML'
services:
  room:
    networks: !override [data]
    environment:
      PV_SYNTHETIC_SOAK: "1"
    volumes:
      - ../test/soak-room.js:/app/soak-room.js:ro
    command: ["node","/app/soak-room.js"]
YAML
export COMPOSE_PROJECT_NAME="$project"
export COMPOSE_FILE="$run/deploy/compose.yaml:$run/deploy/soak.yaml"
# Unique private staging project and volumes. Retain evidence on disk.
trap 'docker compose down >&2' EXIT
docker compose up --no-build -d --wait --scale room=2
sh "$src/test/guest-boundary.sh"
mkdir -p .local/staging/qualification
docker compose exec -T tls cat /data/caddy/pki/authorities/local/root.crt > .local/staging/qualification/product-ca.crt
python3 -u "test/$suite" | tee qualification.log
test -s result.json
# Restore the eligible receipts from this run while its disposable database is available.
python3 "$src/bin/restore-drill.py"
