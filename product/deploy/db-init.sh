#!/bin/sh
set -eu
psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set ON_ERROR_STOP=1 \
 --set api="$PV_API_PASSWORD" --set room="$PV_ROOM_PASSWORD" --set decision="$PV_DECISION_PASSWORD" <<'SQL'
CREATE ROLE pv_api NOLOGIN;
CREATE ROLE pv_room NOLOGIN;
CREATE ROLE pv_decision NOLOGIN;
CREATE ROLE api_login LOGIN PASSWORD :'api' IN ROLE pv_api;
CREATE ROLE room_login LOGIN PASSWORD :'room' IN ROLE pv_room;
CREATE ROLE decision_login LOGIN PASSWORD :'decision' IN ROLE pv_decision;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SQL
