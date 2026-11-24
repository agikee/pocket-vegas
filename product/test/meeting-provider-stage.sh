#!/bin/sh
# Disposable private calendar provider for the one-sentence qualification.
# Run on the staging VM in the product checkout. Never connect real accounts.
set -eu
cd "$(dirname "$0")/.."
umask 077
state=.local/meeting-provider
mkdir -p "$state"
tag=${1:-}
if test -n "$tag"; then
  case "$tag" in *[!a-f0-9]*) exit 2;; esac
  test "${#tag}" -eq 12
fi
name=pv-meeting-qualification-calendar
network=pv-meeting-provider-internal
if ! docker network inspect "$network" >/dev/null 2>&1; then
  docker network create --internal "$network" >/dev/null
fi
test "$(docker network inspect "$network" --format '{{.Internal}}')" = true
if ! docker container inspect "$name" >/dev/null 2>&1; then
  for actor in admin aster robin; do
    if ! test -s "$state/$actor.password"; then openssl rand -hex 32 > "$state/$actor.password"; fi
  done
  docker run -d --name "$name" --label org.pocketvegas.fixture=meeting-provider \
    --network "$network" --memory=768m --pids-limit=128 \
    -e NEXTCLOUD_ADMIN_USER=pilotadmin -e NEXTCLOUD_ADMIN_PASSWORD_FILE=/run/owner/admin.password \
    -e SQLITE_DATABASE=calendar -e NEXTCLOUD_TRUSTED_DOMAINS='127.0.0.1 localhost' \
    -v "$(pwd)/$state/admin.password:/run/owner/admin.password:ro" nextcloud:32-apache >/dev/null
else
  test "$(docker inspect "$name" --format '{{index .Config.Labels "org.pocketvegas.fixture"}}')" = meeting-provider
  docker start "$name" >/dev/null
fi
occ() { docker exec -u www-data "$name" php occ "$@"; }
# Only this fixed-upstream relay has a loopback-published port. The provider
# itself has just the internal network and cannot send external mail.
relay=pv-meeting-qualification-dav-proxy
if ! docker container inspect "$relay" >/dev/null 2>&1; then
  docker create --name "$relay" --label org.pocketvegas.fixture=meeting-provider \
    -p 127.0.0.1:4817:80 caddy:2-alpine caddy reverse-proxy --from :80 --to "http://$name:80" >/dev/null
  docker network connect "$network" "$relay"
fi
test "$(docker inspect "$relay" --format '{{index .Config.Labels "org.pocketvegas.fixture"}}')" = meeting-provider
docker start "$relay" >/dev/null
i=0
until curl -fsS --max-time 2 http://127.0.0.1:4817/status.php 2>/dev/null | python3 -c 'import json,sys; v=json.load(sys.stdin); sys.exit(not v["installed"] or v["maintenance"])' 2>/dev/null; do
  i=$((i+1)); if test "$i" -ge 120; then echo 'Calendar provider startup timed out' >&2; exit 1; fi
  sleep 1
done
for actor in "aster$tag" "robin$tag"; do
  if ! test -s "$state/$actor.password"; then openssl rand -hex 32 > "$state/$actor.password"; fi
  if ! occ user:info "$actor" >/dev/null 2>&1; then
    docker exec -i -u www-data "$name" sh -c 'read -r OC_PASS; export OC_PASS; exec php occ user:add --password-from-env "$1"' sh "$actor" < "$state/$actor.password"
  fi
  occ user:setting "$actor" settings email "$actor@example.invalid"
done
# Use internal CalDAV scheduling. The separate SMTP notification transport
# cannot reach mail servers on this isolated network.
occ config:app:set dav sendInvitations --value=no >/dev/null
occ status --output=json | python3 -c 'import json,sys; v=json.load(sys.stdin); print("Private calendar fixture ready, Nextcloud",v["versionstring"])'
