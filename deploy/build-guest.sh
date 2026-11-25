#!/bin/sh
set -eu

if [ "$#" -ne 5 ]; then
  printf 'Usage: sh deploy/build-guest.sh BASE_ROOTFS NODE LLAMA_SERVER MODEL OUTPUT_EXT4\n' >&2
  exit 2
fi

base=$1
node=$2
llama=$3
model=$4
output=$5

if [ "$base" -ef / ] || [ ! -d "$base/etc" ] || [ ! -d "$base/usr" ] || [ -e "$output" ]; then
  printf 'Supply a clean Linux guest root filesystem and a new output path.\n' >&2
  exit 2
fi
for file in "$node" "$llama" "$model"; do
  if [ ! -f "$file" ]; then
    printf 'A guest executable or model is missing.\n' >&2
    exit 2
  fi
done

repo=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
stage=$(mktemp -d)
image=
trap 'rm -rf -- "$stage"; if [ -n "$image" ]; then rm -f -- "$image"; fi' EXIT
image=$(mktemp "$(dirname -- "$output")/.pocketvegas-image.XXXXXX")
trap 'exit 1' HUP INT TERM
cp -a "$base/." "$stage/"
for dir in usr usr/local usr/local/bin etc etc/systemd etc/systemd/system etc/systemd/system/multi-user.target.wants opt; do
  if [ -L "$stage/$dir" ]; then
    printf 'Guest install directories must not be symlinks.\n' >&2
    exit 2
  fi
  mkdir -p "$stage/$dir"
done
for path in usr/local/bin/node usr/local/bin/llama-server opt/pocketvegas etc/systemd/system/pocketvegas-room.service etc/systemd/system/pocketvegas-inference.service; do
  if [ -e "$stage/$path" ] || [ -L "$stage/$path" ]; then
    printf 'The base already contains a PocketVegas guest artifact.\n' >&2
    exit 2
  fi
done
mkdir -p "$stage/opt/pocketvegas/pocketvegas/room"
install -m 0755 "$node" "$stage/usr/local/bin/node"
install -m 0755 "$llama" "$stage/usr/local/bin/llama-server"
install -m 0644 "$model" "$stage/opt/pocketvegas/model.gguf"
install -m 0644 "$repo"/pocketvegas/room/dialogue.mts "$repo"/pocketvegas/room/guest.mts "$stage/opt/pocketvegas/pocketvegas/room/"
install -m 0644 "$repo"/pocketvegas/contract.mts "$stage/opt/pocketvegas/pocketvegas/"
install -m 0644 "$repo"/deploy/guest/*.service "$stage/etc/systemd/system/"
ln -s ../pocketvegas-room.service "$stage/etc/systemd/system/multi-user.target.wants/pocketvegas-room.service"

# Leave space for filesystem metadata as well as the copied base and model.
size_kib=$(du -sk "$stage" | cut -f 1)
mke2fs -q -t ext4 -m 0 -d "$stage" "$image" "$((size_kib + size_kib / 4 + 262144))K"
ln -- "$image" "$output"
printf 'Guest image built at %s\n' "$output"
