#!/usr/bin/env bash
set -euo pipefail
mode=${1:---scripted}
repo=$(cd -- "$(dirname -- "$0")/../.." && pwd)
cache=${XDG_CACHE_HOME:-$HOME/.cache}/pocketvegas-smoke
node_release=node-v24.22.1-linux-arm64
firecracker_release=v1.18.0-aarch64
guest_kernel=vmlinux-6.18.62
prepared="$cache/prepared"
if [[ $(uname -s) != Linux || $(uname -m) != aarch64 || ! -c /dev/kvm ]]; then
  printf 'This room needs ARM64 Linux and /dev/kvm.\n' >&2
  exit 1
fi

with_kvm() {
  if [[ -r /dev/kvm && -w /dev/kvm ]]; then
    "$@"
  else
    sudo -n runuser -u "$(id -un)" -g kvm -- "$@"
  fi
}

download() {
  local file=$1 url=$2 sha256=$3
  if [[ -f "$cache/$file" ]] && printf '%s  %s\n' "$sha256" "$cache/$file" | sha256sum --check --status; then
    return
  fi
  printf 'Downloading %s\n' "$file"
  curl --fail --silent --show-error --location --retry 3 --connect-timeout 15 --max-time 900 \
    --output "$work/$file" "$url"
  printf '%s  %s\n' "$sha256" "$work/$file" | sha256sum --check
  mv -f -- "$work/$file" "$cache/$file"
}

# Change the software layout independently of the owner’s Hermes source revision.
runtime_image() {
  [[ $1 =~ ^[0-9a-f]{40}$ ]] || return 2
  printf '%s/hermes-compiled-v1-%s.ext4' "$cache" "$1"
}

if [[ $mode == --has-runtime ]]; then
  [[ $# == 2 ]] && test -s "$(runtime_image "$2")"
  exit
fi

if [[ $mode == --install-runtime ]]; then
  [[ $# == 2 && $2 =~ ^[0-9a-f]{40}$ ]]
  mkdir -p "$cache"
  exec 9>"$cache/runtime.lock"
  flock -x 9
  image=$(runtime_image "$2")
  if [[ -s $image ]]; then cat >/dev/null; exit 0; fi
  work=$(mktemp -d "$cache/.runtime.XXXXXXXX")
  trap 'rm -rf -- "$work"' EXIT
  mkdir "$work/software"
  tar xzf - -C "$work/software"
  test -x "$work/software/python/bin/python3"
  test -f "$work/software/workspace/run_agent.py"
  # Compile ordinary software in the preparation VM so room startup avoids parsing the
  # Hermes and Python dependency trees on nested ARM. No owner profile enters this tree.
  tree="$work/software"
  stdlib=$("$tree/python/bin/python3" -c 'import sysconfig; print(sysconfig.get_path("stdlib"))')
  "$tree/python/bin/python3" -m compileall -q -q -j 2 --invalidation-mode unchecked-hash \
    -s "$tree" -p /opt/hermes -x '/(tests?|testdata|fixtures|optional-skills|skills)/' \
    "$tree/workspace" "$tree/packages" "$stdlib"
  size=$(du -sk "$work/software" | cut -f1)
  mke2fs -q -t ext4 -m 0 -d "$work/software" "$work/image" "$((size + size/4 + 65536))K"
  chmod 0444 "$work/image"
  mv "$work/image" "$image"
  exit
fi

if [[ $mode == --prepare ]]; then
  mkdir -p "$prepared"
  exec 9>"$cache/prepare.lock"
  flock -x 9
  work=$(mktemp -d "$cache/.prepare.XXXXXXXX")
  trap 'rm -rf -- "$work"' EXIT
  packages=(busybox-static ca-certificates curl e2fsprogs xz-utils libgomp1)
  missing=()
  for package in "${packages[@]}"; do
    if [[ $(dpkg-query -W -f='${db:Status-Status}' "$package" 2>/dev/null || true) != installed ]]; then missing+=("$package"); fi
  done
  if (( ${#missing[@]} )); then
    sudo -n apt-get update
    sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${missing[@]}"
  fi
  download "$node_release.tar.xz" "https://nodejs.org/dist/v24.22.1/$node_release.tar.xz" \
    dbabf7a1cbf947e6059ffad2c27b80041db97dea1e553b62afdee7f13fca336e
  download "firecracker-$firecracker_release.tgz" \
    "https://github.com/firecracker-microvm/firecracker/releases/download/v1.18.0/firecracker-$firecracker_release.tgz" \
    2a6130ff0338901ff9d7fbd73ce046c6b1c6123889dc84a34d678aa53bd0c0c2
  download "$guest_kernel" \
    "https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/20261118-6d7cfa9c6b53-0/aarch64/$guest_kernel" \
    510e97008b7e08e8d36a74cbd0e67f56bafdfd59aa25eff15bbdee26c49275f8

  llama_release=b12599
  archive="llama-$llama_release-bin-ubuntu-arm64.tar.gz"
  model=qwen2.5-0.5b-instruct-q4_k_m.gguf
  download "$archive" "https://github.com/ggml-org/llama.cpp/releases/download/$llama_release/$archive" \
    c02d0dc0a216077d051d6bbe0df33401937d564ac535599c861a9b583b597d06
  download "$model" "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/$model" \
    74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db

  for tool in node firecracker; do
    if [[ ! -x "$prepared/$tool-$node_release-$firecracker_release" ]]; then
      if [[ $tool == node ]]; then tar -xJOf "$cache/$node_release.tar.xz" "$node_release/bin/node" > "$work/$tool"
      else tar -xzOf "$cache/firecracker-$firecracker_release.tgz" "release-$firecracker_release/firecracker-$firecracker_release" > "$work/$tool"; fi
      chmod 0555 "$work/$tool"
      mv "$work/$tool" "$prepared/$tool-$node_release-$firecracker_release"
    fi
  done
  cd "$repo"
  for kind in fixture model public; do
    sources=(deploy/smoke-room/build.sh pocketvegas/room/dialogue.mts)
    case $kind in
      fixture) sources+=(deploy/smoke-room/{init,seat.mts,guest.mts});;
      model) sources+=(deploy/smoke-room/{model-init,hermes-room.py} pocketvegas/room/{guest,local-model}.mts);;
      public) sources+=(deploy/smoke-room/{model-init,public-chat.mts,public-fixture.json,hermes-room.py,public-hermes.py} pocketvegas/room/local-model.mts);;
    esac
    key=$({ sha256sum "${sources[@]}"; dpkg-query -W; echo "$node_release $llama_release $model"; } | sha256sum | cut -d' ' -f1)
    image="$cache/$kind-$key.ext4"
    if [[ ! -s $image ]]; then
      args=()
      if [[ $kind != fixture ]]; then
        if [[ ! -d "$work/llama-$llama_release" ]]; then tar xzf "$cache/$archive" -C "$work"; fi
        args+=("$work/llama-$llama_release" "$cache/$model")
        if [[ $kind == public ]]; then args+=(--public-chat); fi
      fi
      printf 'Preparing %s read-only image\n' "$kind" >&2
      sh deploy/smoke-room/build.sh "$prepared/node-$node_release-$firecracker_release" "$(command -v busybox)" "$work/new.ext4" "${args[@]}"
      chmod 0444 "$work/new.ext4"
      mv "$work/new.ext4" "$image"
    fi
    ln -s "$image" "$work/$kind"
    mv -Tf "$work/$kind" "$prepared/$kind"
  done
  exit
fi

node="$prepared/node-$node_release-$firecracker_release"
vmm="$prepared/firecracker-$node_release-$firecracker_release"
case $mode in
  --compare|--scripted) kind=fixture;;
  --preview|--experiment) kind=public;;
  --model|--receipt|--owners|--calendar-input) kind=model;;
  *) exit 2;;
esac
image=$(readlink -e "$prepared/$kind") || { echo 'Prepare the room host with --prepare first.' >&2; exit 1; }
if [[ $mode == --owners ]]; then
  [[ $# == 2 && $2 =~ ^[0-9a-f]{40}$ ]]
  POCKETVEGAS_ROOM_RUNTIME=$(runtime_image "$2")
  export POCKETVEGAS_ROOM_RUNTIME
  test -s "$POCKETVEGAS_ROOM_RUNTIME"
fi
if [[ $mode == --preview || $mode == --experiment ]]; then
  extra=()
  if [[ $mode == --experiment ]]; then
    [[ $# == 3 && $3 =~ ^[0-9]{6}$ ]]
    runtime=$(runtime_image "$2")
    test -s "$runtime"
    extra+=("$runtime" "$3")
  fi
  printf '%s\n' '{"type":"stage","stage":"image"}' '{"type":"stage","stage":"boot"}'
  with_kvm "$node" "$repo/deploy/smoke-room/watch-public-chat.mts" "$vmm" "$cache/$guest_kernel" "$image" "${extra[@]}"
else
  with_kvm env POCKETVEGAS_ROOM_RUNTIME="${POCKETVEGAS_ROOM_RUNTIME:-}" "$node" "$repo/deploy/smoke-room/check.mts" "$vmm" "$cache/$guest_kernel" "$image" "$@"
fi
