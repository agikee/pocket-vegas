#!/usr/bin/env bash
set -euo pipefail

if [[ $(uname -s) != Darwin || $(uname -m) != arm64 ]]; then
  printf 'Run this from a native Apple Silicon macOS terminal.\n' >&2
  exit 1
fi
if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 24 || (major === 24 && minor >= 12) ? 0 : 1)'; then
  printf 'Use Node.js 24.12 or later to start PocketVegas.\n' >&2
  exit 1
fi
if ! command -v limactl >/dev/null; then
  if ! command -v brew >/dev/null; then
    printf 'Install Homebrew from https://brew.sh or put limactl on your PATH, then rerun.\n' >&2
    exit 1
  fi
  brew install lima
fi

here=$(cd -- "$(dirname -- "$0")" && pwd)
cache=${XDG_CACHE_HOME:-$HOME/.cache}/pocketvegas-agents
mkdir -p -- "$cache"
cache=$(cd -- "$cache" && pwd)
setup=$(mktemp -d "$cache/.setup.XXXXXXXX")
trap 'find "$setup" -depth -delete' EXIT

download() {
  local name=$1 url=$2 digest=$3
  if [[ -f "$cache/$name" ]] && printf '%s  %s\n' "$digest" "$cache/$name" | shasum -a 256 -c --status; then
    return
  fi

  curl --fail --location --progress-bar --retry 2 --connect-timeout 15 --max-time 900 \
    --output "$setup/$name" "$url"
  printf '%s  %s\n' "$digest" "$setup/$name" | shasum -a 256 -c
  mv -f -- "$setup/$name" "$cache/$name"
}

release=b12599
archive="llama-$release-bin-ubuntu-arm64.tar.gz"
model=qwen2.5-1.5b-instruct-q4_k_m.gguf

download "$archive" "https://github.com/ggml-org/llama.cpp/releases/download/$release/$archive" \
  c02d0dc0a216077d051d6bbe0df33401937d564ac535599c861a9b583b597d06

if [[ ! -f "$cache/$model" ]]; then
  printf 'Downloading the on-device model (1.1 GB on the first run)\n'
fi
download "$model" "https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/$model" \
  6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e

guest() {
  local instance=$1
  shift
  limactl shell --workdir /tmp -- "$instance" "$@"
}

prepare_vm() {
  local instance=$1 status
  status=$(awk -v name="$instance" '$1 == name {print $2}' <<< "$instances")
  case "$status" in
    Running) ;;
    '') limactl start --yes --name="$instance" --vm-type=vz --plain \
          --cpus=2 --memory=3 --disk=12 template:ubuntu-24.04 ;;
    *) limactl start --yes -- "$instance" ;;
  esac

  guest "$instance" bash -c '
    set -e
    if [[ $(dpkg-query -W -f="\${db:Status-Status}" libgomp1 2>/dev/null || true) != installed ]]; then
      printf "Installing the inference runtime dependency\n"
      sudo -n apt-get -qq update
      sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -qq install -y --no-install-recommends libgomp1
    fi
  '

  if ! guest "$instance" bash -c 'dir="$HOME/.cache/pocketvegas-agent"
      test -x "$dir/llama-$1/llama-server" && test -s "$dir/$2"' bash "$release" "$model"; then
    printf 'Installing the model and runtime in %s\n' "$instance"
    COPYFILE_DISABLE=1 tar --no-xattrs --no-acls --no-fflags -C "$cache" -cf - "$archive" "$model" |
      guest "$instance" bash -c '
        set -euo pipefail
        dir="$HOME/.cache/pocketvegas-agent"
        mkdir -p "$dir"
        work=$(mktemp -d "$dir/.setup.XXXXXXXX")
        trap '\''find "$work" -depth -delete'\'' EXIT
        tar -xf - -C "$work"
        tar -xzf "$work/$2" -C "$work"
        test -x "$work/llama-$1/llama-server"
        mv -n "$work/llama-$1" "$dir/"
        mv -f "$work/$3" "$dir/$3"
      ' bash "$release" "$archive" "$model"
  fi

  guest "$instance" bash -c '
    set -e
    dir="$HOME/.cache/pocketvegas-agent"
    script=$(mktemp "$dir/.guest.XXXXXXXX")
    cat > "$script"
    mv -f "$script" "$dir/guest.sh"
  ' < "$here/guest.sh"
}

instances=$(limactl list --format '{{.Name}} {{.Status}}')
prepare_vm pocketvegas-maya &
maya_setup=$!
prepare_vm pocketvegas-alex &
alex_setup=$!
failed=0
wait "$maya_setup" || failed=1
wait "$alex_setup" || failed=1
if (( failed )); then
  printf 'Could not prepare both agent VMs. Check the Lima output above and rerun.\n' >&2
  exit 1
fi

maya_ssh=$(limactl list --format '{{.SSHConfigFile}}' pocketvegas-maya)
alex_ssh=$(limactl list --format '{{.SSHConfigFile}}' pocketvegas-alex)
find "$setup" -depth -delete
trap - EXIT
exec node "$here/server.mts" "$maya_ssh" "$alex_ssh" "$release" "$model"
