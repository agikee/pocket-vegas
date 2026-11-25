#!/usr/bin/env bash
set -euo pipefail

dir="$HOME/.cache/pocketvegas-agent"
IFS= read -r key
[[ "$key" =~ ^[[:xdigit:]]{64}$ ]]

# EOF on the owning SSH connection stops this VM's model.
exec 3<&0
"$dir/llama-$1/llama-server" \
  --model "$dir/$2" --host 127.0.0.1 --port 4321 --api-key "$key" \
  --ctx-size 4096 --parallel 1 --threads 2 --n-gpu-layers 0 --cache-ram 0 --no-webui --log-disable \
  </dev/null 3<&- &
model_pid=$!
cat <&3 >/dev/null &
lease_pid=$!
exec 3<&-

cleanup() {
  kill "$model_pid" "$lease_pid" 2>/dev/null || true
  wait "$model_pid" 2>/dev/null || true
  wait "$lease_pid" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 0' HUP INT TERM
wait -n "$model_pid" "$lease_pid"
