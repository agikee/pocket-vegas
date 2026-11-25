set -euo pipefail
umask 077
dir="$HOME/.local/share/pocketvegas"
unit="$HOME/.config/systemd/user"
plugin="$HOME/.hermes/plugins/pocketvegas-calendar"
mkdir -p "$dir" "$unit" "$plugin"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
tar -xf - -C "$work"
changed=false
for path in hermes-owner/inbox.py hermes-owner/owner.py hermes-owner/owner.sh hermes-owner/pocketvegas-owner.service hermes-calendar/plugin.yaml hermes-calendar/__init__.py; do
  case "$path" in
    *.service) dest="$unit";;
    hermes-calendar/*) dest="$plugin";;
    *) dest="$dir";;
  esac
  target="$dest/${path##*/}"
  if ! cmp -s "$work/$path" "$target"; then install -m 600 "$work/$path" "$target"; changed=true; fi
done
"$HOME/.local/bin/hermes" plugins enable pocketvegas-calendar --no-allow-tool-override >/dev/null
if [[ $(loginctl show-user "$USER" -p Linger --value) != yes ]]; then sudo -n loginctl enable-linger "$USER"; fi
revision=$(git -C "$HOME/.hermes/hermes-agent" rev-parse HEAD)
if [[ ! -f "$dir/revision" || $(cat "$dir/revision") != "$revision" ]]; then changed=true; fi
systemctl --user daemon-reload
systemctl --user enable pocketvegas-owner.service
if "$changed"; then systemctl --user restart pocketvegas-owner; else systemctl --user start pocketvegas-owner; fi
for ((i=0; i<60; i++)); do
  if python3 -c 'import socket,os,json; s=socket.socket(socket.AF_UNIX); s.settimeout(1); s.connect(os.environ["XDG_RUNTIME_DIR"]+"/pocketvegas-owner.sock"); s.sendall(b"{\"op\":\"health\"}\n"); assert json.loads(s.makefile().readline())["ready"]' 2>/dev/null; then printf '%s\n' "$revision" > "$dir/revision"; exit 0; fi
  sleep 1
done
exit 1
