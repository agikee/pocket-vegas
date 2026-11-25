#!/usr/bin/env bash
set -euo pipefail

mode=${1:---scripted}
case $mode in
  --scripted|--prepare|--prepare-hermes|--receipt|--preview|--compare) (( $# <= 1 )) || exit 2;;
  --experiment) [[ $# == 3 && $2 =~ ^[0-9a-f]{40}$ && $3 =~ ^[0-9]{6}$ ]] || exit 2;;
  --owners) [[ $# == 2 && $2 =~ ^[0-9a-f]{40}$ ]] || exit 2;;
  --google) (( $# >= 2 && $# <= 4 )) || exit 2;;
  --model) (( $# <= 2 )) || exit 2;;
  *) echo 'Unknown room command.' >&2; exit 2;;
esac

if [[ $(uname -s) != Darwin || $(uname -m) != arm64 ]]; then
  printf 'Run this from a native Apple Silicon macOS terminal.\n' >&2
  exit 1
fi
macos=$(sw_vers -productVersion)
if (( ${macos%%.*} < 15 )); then
  printf 'Firecracker needs an M3 or later Mac with macOS 15 or later for nested virtualization.\n' >&2
  exit 1
fi

if ! command -v limactl >/dev/null; then
  if [[ $mode != --prepare && $mode != --prepare-hermes ]]; then echo "Prepare the room host first." >&2; exit 1; fi
  if ! command -v brew >/dev/null; then
    printf 'Install Homebrew from https://brew.sh or put limactl on your PATH, then rerun.\n' >&2
    exit 1
  fi
  brew install lima >&2
fi

repo=$(cd -- "$(dirname -- "$0")/../.." && pwd)
room_args=("$mode" "${@:2}")
if [[ $mode == --google ]]; then
  calendar_input=$(node --env-file-if-exists="$repo/.env" "$repo/deploy/smoke-room/google-input.mts" "${@:2}")
  room_args=(--calendar-input)
fi
instance=${POCKETVEGAS_LIMA_INSTANCE:-pocketvegas-smoke}
remote() { limactl shell --workdir /tmp -- "$instance" "$@"; }
installed='runner="$HOME/.cache/pocketvegas-smoke/source/current/deploy/smoke-room/linux.sh"
  test -r "$runner" || { echo "Prepare the room host first." >&2; exit 1; }
  exec bash "$runner" "$@"' 
if [[ $mode != --prepare && $mode != --prepare-hermes ]]; then
  if [[ $mode == --google ]]; then
    printf '%s\n' "$calendar_input" | remote bash -c "$installed" bash "${room_args[@]}"
  else
    remote bash -c "$installed" bash "${room_args[@]}"
  fi
  exit
fi
instances=$(limactl list --format '{{.Name}} {{.Status}}')
status=$(awk -v name="$instance" '$1 == name {print $2}' <<< "$instances")
case "$status" in
  Running) ;;
  '') limactl start --yes --name="$instance" --vm-type=vz --nested-virt --plain \
        --cpus=4 --memory=4 --disk=12 template:ubuntu-24.04 >&2 ;;
  *) limactl start --yes -- "$instance" >&2 ;;
esac

# Publish the source tree only after setup succeeds. Running rooms retain the resolved release.
cd "$repo"
files=(deploy/smoke-room/*.sh deploy/smoke-room/*.mts deploy/smoke-room/*.py deploy/smoke-room/public-fixture.json deploy/smoke-room/init deploy/smoke-room/model-init
       pocketvegas/*.mts pocketvegas/room/*.mts pocketvegas/agents/calendars.mts)
source_id=$(shasum -a 256 "${files[@]}" | shasum -a 256 | cut -d' ' -f1)
if ! remote bash -c '
    base="$HOME/.cache/pocketvegas-smoke"
    [[ $(readlink "$base/source/current") == "$base/source/$1" && -s "$base/prepared/model" &&
       -s "$base/prepared/public" && -s "$base/prepared/fixture" ]]
  ' bash "$source_id"; then
  COPYFILE_DISABLE=1 tar --no-xattrs --no-acls --no-fflags -cf - "${files[@]}" | remote bash -c '
    set -euo pipefail
    source="$HOME/.cache/pocketvegas-smoke/source"
    mkdir -p "$source"
    exec 8>"$source/install.lock"
    flock -x 8
    work=$(mktemp -d "$source/.setup.XXXXXXXX")
    cleanup() { rm -rf -- "$work"; }
    trap cleanup EXIT
    tar xf - -C "$work"
    if [[ ! -d "$source/$1" ]]; then mv "$work" "$source/$1"; fi
    bash "$source/$1/deploy/smoke-room/linux.sh" --prepare
    ln -sfn "$source/$1" "$source/current.new"
    mv -Tf "$source/current.new" "$source/current"
  ' bash "$source_id"
fi
if [[ $mode == --prepare-hermes ]]; then
  rev() { limactl shell --start --workdir /tmp "pocketvegas-$1" bash -c 'git -C "$HOME/.hermes/hermes-agent" rev-parse HEAD'; }
  revision=$(rev maya)
  [[ $revision =~ ^[0-9a-f]{40}$ && $revision == "$(rev alex)" ]] || { echo 'Both VMs need the same Hermes revision.' >&2; exit 1; }
  if ! remote bash -c "$installed" bash --has-runtime "$revision"; then
    limactl shell --workdir /tmp pocketvegas-maya bash -s < deploy/smoke-room/export-hermes.sh |
      remote bash -c "$installed" bash --install-runtime "$revision"
  fi
fi
