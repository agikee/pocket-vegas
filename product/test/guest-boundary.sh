#!/bin/sh
# Run with COMPOSE_FILE and COMPOSE_PROJECT_NAME pointing at the private Linux deployment.
set -eu
docker compose exec -T room env -i /usr/local/bin/pv-room-node /usr/local/bin/node \
  --permission --allow-fs-read=/app/src/room/policy.js --input-type=module - <<'JS'
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
assert.deepEqual(Object.keys(process.env),[]);
assert.ok((await readFile('/app/src/room/policy.js')).length);
await assert.rejects(readFile('/etc/hostname'),{code:'ERR_ACCESS_DENIED'});
await assert.rejects(new Promise((resolve,reject)=>{
  const socket=connect(9,'127.0.0.1');
  socket.once('error',reject);
  socket.once('connect',()=>{socket.end();resolve();});
}),{code:'EPERM'});
console.log('Linux guest launcher denied the loopback connection and out-of-scope file read.');
JS
