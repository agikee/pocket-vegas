#!/bin/sh
set -eu

if [ "$#" -ne 3 ] && [ "$#" -ne 5 ] && { [ "$#" -ne 6 ] || [ "${6:-}" != --public-chat ]; }; then
  printf 'Usage: sh deploy/smoke-room/build.sh LINUX_NODE STATIC_BUSYBOX NEW_EXT4_IMAGE [LLAMA_DIR MODEL [--public-chat]]\n' >&2
  exit 2
fi
node=$1
busybox=$2
image=$3
test ! -e "$image"
repo=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
stage=$(mktemp -d)
trap 'find "$stage" -depth -delete' EXIT
mkdir -p "$stage/bin" "$stage/dev" "$stage/proc" "$stage/sys" "$stage/sbin" "$stage/app/pocketvegas/room"
install -m 0755 "$node" "$stage/bin/node"
install -m 0755 "$busybox" "$stage/bin/busybox"
install -m 0644 "$repo/pocketvegas/room/dialogue.mts" "$stage/app/pocketvegas/room/"

if [ "$#" -ge 5 ]; then
  llama=$4
  mkdir -p "$stage/opt/llama"
  install -m 0644 "$repo/pocketvegas/room/local-model.mts" "$stage/app/pocketvegas/room/"
  mkdir -p "$stage/opt/hermes" "$stage/tmp"
  mkdir -p "$stage/lib/aarch64-linux-gnu"
  cp -L /lib/aarch64-linux-gnu/libutil.so.1 /lib/aarch64-linux-gnu/librt.so.1 "$stage/lib/aarch64-linux-gnu/"
  install -m 0644 "$repo/deploy/smoke-room/hermes-room.py" "$stage/app/"
  if [ "${6:-}" = --public-chat ]; then
    install -m 0644 "$repo/deploy/smoke-room/public-hermes.py" "$repo/deploy/smoke-room/public-fixture.json" "$stage/app/"
    install -m 0644 "$repo/deploy/smoke-room/public-chat.mts" "$stage/app/pocketvegas/room/guest.mts"
    install -m 0755 "$repo/deploy/smoke-room/model-init" "$stage/sbin/model-init"
    # Only this public fixture image grants its chat process a console descriptor.
    printf '%s\n' '#!/bin/busybox sh' 'exec 3>&1' 'exec /sbin/model-init' > "$stage/sbin/init"
    chmod 0755 "$stage/sbin/init"
  else
    install -m 0755 "$repo/deploy/smoke-room/model-init" "$stage/sbin/init"
    install -m 0644 "$repo/pocketvegas/room/guest.mts" "$stage/app/pocketvegas/room/"
  fi
  cp -P "$llama/llama-server" "$llama"/lib*.so* "$stage/opt/llama/"
  install -m 0644 "$5" "$stage/opt/model.gguf"
  deps=$(LD_LIBRARY_PATH="$llama" ldd "$node" "$llama/llama-server" "$llama"/lib*.so*)
else
  mkdir -p "$stage/app/deploy/smoke-room"
  install -m 0755 "$repo/deploy/smoke-room/init" "$stage/sbin/init"
  install -m 0644 "$repo/deploy/smoke-room/guest.mts" "$repo/deploy/smoke-room/seat.mts" "$stage/app/deploy/smoke-room/"
  deps=$(ldd "$node")
fi

printf '%s\n' "$deps" | awk '/ not found$/ { print; missing = 1 } END { exit missing }'
printf '%s\n' "$deps" | awk '/=> \// {print $3} $1 ~ /^\// && $1 !~ /:$/ {print $1}' | sort -u | while IFS= read -r lib; do
  if [ "$#" -ge 5 ]; then case "$lib" in "$llama"/*) continue ;; esac; fi
  mkdir -p "$stage$(dirname "$lib")"
  cp -L "$lib" "$stage$lib"
done
size_kib=$(du -sk "$stage" | cut -f 1)
mke2fs -q -t ext4 -m 0 -d "$stage" "$image" "$((size_kib + size_kib / 4 + 65536))K"
