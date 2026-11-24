#!/bin/sh
# Run inside the dedicated staging machine from the product directory.
set -eu
umask 077
compose() { docker compose -f deploy/compose.yaml "$@"; }
name="pv_restore_$(date +%s)_$$"
backup=".local/staging/$name.dump"
compose exec -T db pg_dump -U pv_admin --schema=pv -Fc pocketvegas > "$backup"
compose exec -T db createdb -U pv_admin "$name"
# Only the uniquely named verification database is dropped; the backup is kept.
cleanup() { compose exec -T db dropdb -U pv_admin "$name"; }
trap cleanup EXIT
compose exec -T db pg_restore --exit-on-error -U pv_admin -d "$name" < "$backup"
sql="select count(*), count(distinct id) from pv.receipts"
original=$(compose exec -T db psql -U pv_admin -d pocketvegas -Atc "$sql")
restored=$(compose exec -T db psql -U pv_admin -d "$name" -Atc "$sql")
test "$original" = "$restored"
compose exec -T db psql -U pv_admin -d "$name" -Atc "select count(*) from pv.migrations; select has_table_privilege('decision_login','pv.agents','select');"
echo "Restored the independent database backup and checked receipt counts and decision-role privileges."
