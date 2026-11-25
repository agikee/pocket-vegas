import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { open, readFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { maxRoomBytes, parseRoomInput, runDialogue } from '../../pocketvegas/room/dialogue.mts';

let stage = 'network check';
try {
  const interfaces = (await readFile('/proc/net/dev', 'utf8')).split('\n').slice(2)
    .filter(line => line.includes(':')).map(line => line.split(':')[0]!.trim());
  assert.deepEqual(interfaces, ['lo']);
  stage = 'read-only context drive';
  for (const drive of ['vda', 'vdb']) {
    assert.equal((await readFile(`/sys/block/${drive}/ro`, 'utf8')).trim(), '1');
  }
  const context = await open('/dev/vdb', 'r');
  const data = Buffer.alloc(maxRoomBytes);
  try {
    assert.equal((await context.read(data, 0, data.length, 0)).bytesRead, data.length);
  } finally {
    await context.close();
  }
  stage = 'context validation';
  const input = parseRoomInput(data);
  if (input.question !== 'prove') {
    // This fixture deliberately writes its synthetic canary to both console streams.
    console.log(input.recipient);
    console.error(input.requester);
  }
  if (input.question === 'stall') {
    await pause(600_000);
    process.exit(1);
  }
  if (input.question === 'early exit') process.exit(17);

  const seat = fileURLToPath(new URL('./seat.mts', import.meta.url));
  const pids = new Set<number>();
  let turns = 0;
  await runDialogue(input, async messages => {
    stage = 'seat turn ' + (turns + 1);
    const privatePrompt = JSON.stringify(messages.slice(0, 2));
    assert.equal(privatePrompt.includes(turns % 2 === 0 ? input.recipient : input.requester), false);
    if (turns === 2) {
      assert.ok(messages.slice(2).some(message => message.role === 'user' && message.content.includes(input.recipient)));
    }
    const copy = spawnSync(process.execPath, [seat], {
      input: JSON.stringify(messages), encoding: 'utf8', env: {}, timeout: 8000, maxBuffer: 4096,
    });
    assert.equal(copy.status, 0);
    assert.ok(copy.pid && !pids.has(copy.pid));
    pids.add(copy.pid);
    turns++;
    return copy.stdout;
  }, AbortSignal.timeout(Date.parse(input.cutoff) - Date.now()));
  stage = 'turn count';
  assert.equal(turns, 4);
  // Fixed test evidence only. The staging guest discards its serial output.
  if (input.question === 'prove') console.log('POCKETVEGAS_SMOKE isolated two-seat exchange passed');
} catch {
  console.log('POCKETVEGAS_SMOKE failed at ' + stage);
  process.exitCode = 1;
}
