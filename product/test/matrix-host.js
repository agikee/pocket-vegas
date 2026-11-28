// Real host component drivers for the loopback staging qualification.
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { client } from './harness.js';
import { startHost } from './codex-app-server.js';
import { claudeTool } from './claude-host.js';
import { antigravityTool } from './antigravity-host.js';

export const hostNames = ['codex', 'claude-code', 'antigravity'];
export const origin = 'https://127.0.0.1:4443';
export async function download(root) {
  // Verify the staging CA and the disabled provider before creating accounts.
  const cert = execFileSync('limactl', [
    'shell',
    'pv-product-stage',
    '--',
    'sh',
    '-ceu',
    'cd ~/pv-product && docker compose -f deploy/compose.yaml exec -T room node -e "if(process.env.PV_OPENAI_API_KEY||process.env.PV_ANTHROPIC_API_KEY)process.exit(1)" && cat .local/staging/qualification/product-ca.crt'
  ]);
  const fingerprint = (b) => createHash('sha256').update(b).digest('hex');
  assert.equal(fingerprint(await readFile(process.env.NODE_EXTRA_CA_CERTS)), fingerprint(cert));
  const res = await fetch(origin + '/connect/pocketvegas.mjs', { redirect: 'error' });
  assert.equal(res.status, 200);
  const file = join(root, 'pocketvegas.mjs');
  await writeFile(file, new Uint8Array(await res.arrayBuffer()));
  return file;
}
function install(script, seat, code) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [script, 'setup', seat.host, origin, seat.agent.id], {
      cwd: seat.profile,
      env: seat.env,
      stdio: ['pipe', 'ignore', 'pipe']
    });
    let err = '';
    proc.stderr.on('data', (chunk) => {
      err += chunk;
    });
    proc.once('error', reject);
    proc.once('close', (status) => resolve({ status, invalid: err.includes('invalid_pairing') }));
    proc.stdin.on('error', () => {});
    proc.stdin.end(code + '\n');
  });
}
export async function newSeat(root, label, host, displayName = 'Pilot ' + label) {
  const profile = join(root, label);
  await mkdir(profile);
  const who = client(origin),
    start = Date.now(),
    owner = await who.signup(displayName);
  const agent = await who.call('/agents', 'POST', {
    name: 'Pilot ' + host,
    host,
    scopes: ['friends', 'requests', 'receipts']
  });
  const env = {
    HOME: profile,
    CODEX_HOME: profile,
    CLAUDE_CONFIG_DIR: profile,
    PATH: process.env.PATH,
    LANG: 'C.UTF-8',
    NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS
  };
  return { profile, env, who, owner, host, agent, start, stop: async () => {} };
}
export async function startSeat(seat, script, { expired = false, privateCard = true } = {}) {
  if (expired) {
    const listing = await seat.who.call('/agents');
    assert.equal(listing.find((a) => a.id === seat.agent.id).state, 'expired');
    assert.deepEqual(await install(script, seat, seat.agent.pairingCode), {
      status: 1,
      invalid: true
    });
    seat.agent = await seat.who.call('/agents/' + seat.agent.id + '/pairing', 'POST', {
      revision: seat.agent.revision
    });
  }
  assert.equal((await install(script, seat, seat.agent.pairingCode)).status, 0);
  assert.equal(
    (await seat.who.call('/agents')).find((a) => a.id === seat.agent.id).verifiedAt,
    null
  );
  const name = 'pocketvegas-' + seat.agent.id.slice(0, 12);
  const card = join(seat.profile, 'choices.json');
  if (!expired && privateCard) {
    const entry = fileURLToPath(new URL('./matrix-seat-card.js', import.meta.url));
    const args = [entry, card],
      options = { cwd: seat.profile, env: seat.env, stdio: 'pipe' };
    if (seat.host === 'codex')
      execFileSync(
        'codex',
        ['mcp', 'add', 'privatecard', '--', process.execPath, ...args],
        options
      );
    if (seat.host === 'antigravity')
      execFileSync('agy', ['mcp', 'add', 'privatecard', '--', process.execPath, ...args], options);
    if (seat.host === 'claude-code')
      execFileSync(
        'claude',
        [
          'mcp',
          'add-json',
          '--scope',
          'user',
          'privatecard',
          JSON.stringify({ command: process.execPath, args })
        ],
        options
      );
  }
  if (seat.host === 'codex') {
    const driver = await startHost(seat.profile, null, { registeredServer: name });
    seat.stop = driver.close;
    seat.invoke = driver.invoke;
  } else if (seat.host === 'claude-code') {
    seat.invoke = (tool, args = {}, error, server = name) =>
      claudeTool(seat.profile, seat.env, server, tool, args, error);
  } else {
    seat.invoke = (tool, args = {}, error, server = name) =>
      antigravityTool(seat.profile, seat.env, seat.agent.id, tool, args, error, server);
  }
  // Headless invocations on the same profile must keep their host settings in
  // order, even when a scheduled receipt becomes visible during another case.
  const call = seat.invoke;
  let tail = Promise.resolve();
  seat.invoke = (...args) => {
    const result = tail.then(() => call(...args));
    tail = result.catch(() => {});
    return result;
  };
  const actual = await seat.invoke('connection_status');
  assert.equal(actual.id, seat.agent.id);
  assert.equal(actual.host, seat.host);
  assert.ok((await seat.who.call('/agents')).find((a) => a.id === seat.agent.id).verifiedAt);
  seat.verified = Date.now();
}
export async function revoke(seat) {
  const list = await seat.who.call('/agents'),
    a = list.find((row) => row.id === seat.agent.id);
  if (a) await seat.who.call('/agents/' + a.id, 'DELETE', { revision: a.revision });
}
