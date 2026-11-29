#!/bin/sh
# Run with COMPOSE_FILE and COMPOSE_PROJECT_NAME pointing at the private Linux deployment.
set -eu
docker compose exec -T room env -i /usr/local/bin/pv-room-guest --selftest
echo 'Linux native Rust guest denied the loopback connection, filesystem access, and environment leaks.'
