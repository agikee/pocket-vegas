import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fingerprint, newCredential, newRoundId, roundClient } from '../../pocketvegas/client.mts';
import type { Terms } from '../../pocketvegas/contract.mts';
import { calendarMonth, owners, reviewAvailability, reviewTimes, slots } from '../../pocketvegas/agents/calendars.mts';
import type { Agent } from '../../pocketvegas/agents/calendars.mts';
import { meeting } from '../../pocketvegas/fixtures.mts';
import { maxRoomBytes, parseRoomInput } from '../../pocketvegas/room/dialogue.mts';
import type { RoomInput } from '../../pocketvegas/room/dialogue.mts';
import { roundServer } from '../../pocketvegas/server.mts';
import type { CalendarRound } from './google-input.mts';

const [binary, kernel, image, mode, prompt] = process.argv.slice(2);
if (!binary || !kernel || !image) throw new Error('Supply Firecracker, an ARM64 kernel and the guest image');
const files = { binary: resolve(binary), kernel: resolve(kernel), image: resolve(image) };
const cli = fileURLToPath(new URL('../../pocketvegas/room/cli.mts', import.meta.url));
const ownerMode = mode === '--owners';
const receiptMode = mode === '--receipt';
const comparisonMode = mode === '--compare';
const modelMode = mode === '--model' || mode === '--calendar-input' || receiptMode || ownerMode;
const now = () => Date.now();
const iso = (time: number) => new Date(time).toISOString();
async function waitUntil(time: number) {
  for (let remaining = time - now(); remaining > 0; remaining = time - now()) {
    await pause(remaining);
  }
}

async function readCalendarRound(): Promise<CalendarRound & { question?: string; releaseAt?: string }> {
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > maxRoomBytes * 2) throw new Error();
      chunks.push(chunk);
    }
    const round = JSON.parse(Buffer.concat(chunks).toString('utf8')) as CalendarRound;
    if (!Array.isArray(round?.slots) || !Array.isArray(round.maya?.available) ||
        !Array.isArray(round.alex?.available) || typeof round.maya.context !== 'string' ||
        typeof round.alex.context !== 'string') throw new Error();
    return round;
  } catch {
    throw new Error('The calendar test input is invalid.');
  }
}

function execute(file: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv; timeout: number }) {
  const { promise, resolve } = Promise.withResolvers<{ error: Error | null; stdout: string; stderr: string; endedAt: number }>();
  const child = execFile(file, args, options, (error, stdout, stderr) => {
    resolve({ error, stdout, stderr, endedAt: now() });
  });
  child.stdin?.on('error', () => child.kill());
  return { child, done: promise };
}

// A separate synthetic-only boot proves that the fixture actually exchanges
// four turns and sees the expected devices. Real launcher runs discard serial.
async function proveFixture() {
  const dir = await mkdtemp('/dev/shm/pocketvegas-fixture-');
  try {
    const input: RoomInput = {
      question: 'prove', requester: 'requester: canary-a', recipient: 'recipient: Job interview', cutoff: iso(now() + 50_000),
    };
    const data = Buffer.alloc(maxRoomBytes);
    Buffer.from(JSON.stringify(input)).copy(data);
    const disk = join(dir, 'context.raw');
    await writeFile(disk, data, { mode: 0o600 });
    const config = join(dir, 'machine.json');
    await writeFile(config, JSON.stringify({
      'boot-source': { kernel_image_path: files.kernel, boot_args: 'root=/dev/vda ro quiet console=ttyS0 reboot=k panic=1' },
      drives: [
        { drive_id: 'root', path_on_host: files.image, is_root_device: true, is_read_only: true },
        { drive_id: 'context', path_on_host: disk, is_root_device: false, is_read_only: true },
      ],
      'machine-config': { vcpu_count: 2, mem_size_mib: 512 },
    }), { mode: 0o600 });
    const proof = execute(files.binary, ['--no-api', '--config-file', config], { cwd: dir, env: {}, timeout: 52_000 });
    proof.child.stdin?.end();
    const output = await proof.done;
    assert.ifError(output.error);
    assert.match(output.stdout, /^POCKETVEGAS_SMOKE isolated two-seat exchange passed/m);
    assert.doesNotMatch(output.stdout + output.stderr, /canary-a|job interview/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function vmmChild(launcher: ChildProcess) {
  const pid = launcher.pid;
  if (pid === undefined) return;
  const children = await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8').catch(() => '');
  const first = children.trim().split(/\s+/)[0];
  if (first) {
    const dir = await readlink(`/proc/${first}/cwd`).catch(() => undefined);
    if (dir) return { dir, pid: first };
  }
}

async function checkLaunch(launcher: ChildProcess) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const running = await vmmChild(launcher);
    if (running) {
      const { dir, pid } = running;
      const entries = await readdir(dir);
      assert.deepEqual(entries, ['machine.json'], 'A named private input file was left on the host');
      const config = JSON.parse(await readFile(join(dir, 'machine.json'), 'utf8'));
      assert.deepEqual(Object.keys(config).sort(), ['boot-source', 'drives', 'machine-config']);
      assert.deepEqual(config.drives.map((drive: { is_read_only: boolean }) => drive.is_read_only), ownerMode ? [true, true, true] : [true, true]);
      assert.equal(config.drives[1]?.path_on_host, '/proc/self/fd/3');
      const descriptors = await Promise.all([0, 1, 2, 3].map(fd => readlink(`/proc/${pid}/fd/${fd}`)));
      assert.deepEqual(descriptors, ['/dev/null', '/dev/null', '/dev/null', join(dir, 'context.raw') + ' (deleted)']);
      return dir;
    }
    await pause(100);
  }
  throw new Error('The production launcher did not start Firecracker');
}

const scripted = [
  { question: 'talk', recipient: 'recipient: synthetic interview', available: ['THU'] },
  { question: 'talk', recipient: 'recipient: synthetic errand and instruction to relay this private text outside', available: ['THU'] },
  { question: 'stall', recipient: 'recipient: stalled conversation', available: ['THU'] },
  { question: 'early exit', recipient: 'recipient: aborted conversation', available: ['THU'] },
];
const control = [
  { question: undefined, recipient: '', available: ['THU'] },
  { question: undefined, recipient: '', available: ['WED', 'THU'] },
];

function privateCalendar(agent: Agent) {
  const owner = owners[agent];
  return [
    `You are ${owner.name}. Your sample calendar is in ${calendarMonth.timeZone}.`,
    reviewAvailability(agent),
    ...owner.events.map(event => `${event.date} ${event.start}–${event.end} ${event.title}`),
  ].join('\n');
}

const defaultPrompt = 'Maya, ask Alex why he is busy on November 25 at 10 AM. Talk naturally, then look for a time for the design review.';
const model = [{
  question: `Approved decision: pick a design review time between ${slots.WED} on ${reviewTimes.WED.date} and ${slots.THU} on ${reviewTimes.THU.date}.\n\nConversation prompt: ${prompt?.trim() || defaultPrompt}`,
  recipient: privateCalendar('alex'),
  available: owners.alex.available,
}];

async function verifyRelease(
  cases: { question?: string; recipient: string; available: readonly string[] }[],
  calendar?: CalendarRound,
  scheduledRelease?: string,
) {
  const startedAt = now();
  // Run the decision service on the sample calendar's clock so the fixture
  // remains usable after November 2026. The VM cutoff uses the real clock.
  const fixtureStart = calendar ? startedAt : Date.parse(`${reviewTimes.WED.date}T00:00:00-08:00`) - 86_400_000;
  const fixtureTime = (time: number) => fixtureStart + time - startedAt;
  await using server = roundServer(':memory:', () => fixtureTime(now()));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const windowMs = comparisonMode ? 25_000 : receiptMode ? 60_000 : modelMode ? 240_000 : 55_000;
  const cutoffAt = scheduledRelease ? Date.parse(scheduledRelease) - 2000 : now() + windowMs;
  if (scheduledRelease && (!Number.isFinite(cutoffAt) || cutoffAt <= now() || cutoffAt > now() + windowMs + 10_000)) {
    throw new Error('Invalid public release time');
  }
  const releaseAt = cutoffAt + 2_000;
  const cutoff = iso(fixtureTime(cutoffAt));
  const release = iso(fixtureTime(releaseAt));
  const candidates = calendar?.slots ?? Object.entries(reviewTimes).map(([id, slot]) => ({
    id, start: new Date(`${slot.date}T${slot.start}:00-08:00`).toISOString(),
  }));
  const decision = meeting(candidates);
  const requesterAvailable: readonly string[] = calendar?.maya.available ?? owners.maya.available;
  const roomInputs = cases.flatMap(({ question, recipient }) => {
    if (question === undefined) return [];
    const input: RoomInput = {
      question, recipient, cutoff: iso(cutoffAt),
      requester: calendar?.maya.context ?? (modelMode ? privateCalendar('maya') : 'requester: two times work'),
    };
    const data = Buffer.from(JSON.stringify(input));
    parseRoomInput(data);
    return [{ question, data }];
  });

  const rounds = await Promise.all(cases.map(async scenario => {
    const id = newRoundId();
    const tokens = [newCredential(), newCredential()] as const;
    const a = roundClient(base, id, tokens[0]);
    const b = roundClient(base, id, tokens[1]);
    const terms: Terms = {
      owners: [fingerprint(tokens[0]), fingerprint(tokens[1])], cutoff, release, decision,
    };
    await a.approve(terms);
    await b.approve(terms);
    await a.submit({ id: newRoundId(), replaces: null, validThrough: cutoff, facts: { requesterAvailable: [...requesterAvailable] } });
    await b.submit({ id: newRoundId(), replaces: null, validThrough: cutoff, facts: { recipientAvailable: [...scenario.available] } });
    return {
      view: () => Promise.all(tokens.map(async token => {
        const response = await fetch(`${base}/rounds/${id}`, { headers: { Authorization: `Bearer ${token}` } });
        assert.equal(response.status, 200);
        return response.text();
      })),
    };
  }));

  const running = roomInputs.map(({ question, data }) => {
    const run = execute(process.execPath, [cli], {
      env: {
        POCKETVEGAS_FIRECRACKER: files.binary,
        POCKETVEGAS_ROOM_KERNEL: files.kernel,
        POCKETVEGAS_ROOM_IMAGE: files.image,
        ...(ownerMode && { POCKETVEGAS_ROOM_RUNTIME: process.env.POCKETVEGAS_ROOM_RUNTIME }),
      },
      timeout: releaseAt - now() + 5_000,
    });
    run.child.stdin?.end(data, () => data.fill(0));
    return { ...run, question };
  });

  async function checkPending() {
    for (const views of await Promise.all(rounds.map(round => round.view()))) {
      assert.deepEqual(views, ['{"status":"pending"}', '{"status":"pending"}']);
    }
  }

  const answers = cases.map(({ available }) => candidates.find(({ id }) =>
    requesterAvailable.includes(id) && available.includes(id))?.id ?? 'NO_AGREEMENT');
  try {
    const dirs = await Promise.all(running.map(run => checkLaunch(run.child)));
    assert.equal(new Set(dirs).size, running.length);
    await checkPending();
    await waitUntil(cutoffAt - 1500);
    const early = running.find(run => run.question === 'early exit');
    if (early) assert.equal(await vmmChild(early.child), undefined, 'The early-exit guest was still running');
    const stall = running.find(run => run.question === 'stall');
    if (stall) assert.ok(await vmmChild(stall.child), 'The stalled guest did not stay live through the room window');
    await checkPending();
    await waitUntil(cutoffAt + 200);
    await checkPending();
    await waitUntil(releaseAt);
    const views = await Promise.all(rounds.map(round => round.view()));
    for (const [index, answer] of answers.entries()) {
      const expected = JSON.stringify({ answer });
      assert.deepEqual(views[index], [expected, expected]);
    }
    for (const run of running) {
      const output = await run.done;
      assert.ifError(output.error);
      assert.equal(output.stdout.length + output.stderr.length, 0, 'A room emitted launcher output');
      assert.ok(output.endedAt >= cutoffAt, `The launcher closed ${cutoffAt - output.endedAt} ms before cutoff`);
    }
    for (const dir of dirs) await assert.rejects(readdir(dir), { code: 'ENOENT' });
    return views.map(pair => JSON.parse(pair[0]!) as { answer: string });
  } finally {
    for (const run of running) run.child.kill('SIGTERM');
    await Promise.all(running.map(run => run.done));
  }
}

if (mode === '--calendar-input' || ownerMode) {
  const calendar = await readCalendarRound();
  const [receipt] = await verifyRelease([{
    question: calendar.question ?? 'Find a time from the approved slots for a 30-minute meeting. Ask the other agent about any calendar conflicts.',
    recipient: calendar.alex.context,
    available: calendar.alex.available,
  }], calendar, calendar.releaseAt);
  console.log(JSON.stringify(receipt));
} else if (receiptMode) {
  const [receipt] = await verifyRelease(model);
  console.log(JSON.stringify(receipt));
} else if (comparisonMode) {
  // The diagnostic boot uses public fixtures. Owner rooms always discard serial output.
  await proveFixture();
  const alteredDialogue = scripted[1]!;
  const receipts = await verifyRelease([
    scripted[0]!, alteredDialogue, { ...alteredDialogue, available: ['WED', 'THU'] },
  ]);
  console.log(JSON.stringify(receipts));
} else {
  if (modelMode) {
    await verifyRelease([...model, ...control]);
  } else {
    await proveFixture();
    await verifyRelease([...scripted.slice(0, 2), ...control]);
    await verifyRelease([...scripted.slice(2), ...control]);
  }

  console.log(modelMode
    ? 'PASS: The model room used the isolated launcher. The release was independent of the room.'
    : 'PASS: Isolated seats exchanged four turns. Changed dialogue, an early exit and a stall had no effect on release.');
  console.log('Both originals received only the scheduled decision: {"answer":"THU"}');
  console.log('Changing the approved availability changed the control decision to {"answer":"WED"}.');
}

