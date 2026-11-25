import { execFile } from 'node:child_process';
import { randomInt, randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { applyPreviewEvent, newPreview } from '../../deploy/smoke-room/preview-events.mts';
import { auditOwner, ownerInbox, ownerRevision, ownerSnapshot, registerRoom } from './hermes-chat.mts';
import type { Audit, Receipt, Source } from './hermes-chat.mts';
import { receiptDelivery } from './receipt-delivery.mts';
import { roomRequest, roomWindow } from './room-slots.mts';
import type { RoomRequest } from './room-slots.mts';
import type { Agent } from './calendars.mts';
import { requireThat } from '../protocol.mts';

const run = promisify(execFile);
const root = new URL('../../', import.meta.url);
const supported = process.arch === 'arm64' && ['darwin', 'linux'].includes(process.platform);
const fixture = JSON.parse(readFileSync(new URL('../../deploy/smoke-room/public-fixture.json', import.meta.url), 'utf8')) as Record<'title'|'question'|'maya'|'alex', string>;
type State = { status: 'idle' | 'pending' | 'unavailable' };
type Scan = Record<Agent, Audit>;
type Experiment = { phrase: string; phase: 'baseline'|'witness'|'sealed'|'checking'|'complete'|'unavailable';
  roundId?: string; before?: Scan; after?: Scan; disclosed?: boolean; delivered?: boolean; passed?: boolean };

function receipt(value: unknown, candidates: string[]): Receipt {
  requireThat(value && typeof value === 'object' && Object.keys(value).length === 1 && 'answer' in value &&
    typeof value.answer === 'string' && [...candidates, 'NO_AGREEMENT'].includes(value.answer), 503, 'invalid_receipt');
  return { answer: value.answer };
}

export function roomDemo(usesHermes: boolean) {
  const stop = new AbortController();
  const signal = (ms: number) => AbortSignal.any([stop.signal, AbortSignal.timeout(ms)]);
  const initial: State = { status: supported ? 'idle' : 'unavailable' };
  let owner: State | Receipt = initial;
  let comparison: State | { receipts: Receipt[]; completedAt: string } = initial;
  let chat = newPreview();
  let previewStartedAt: number | undefined;
  let running: 'room'|'preview'|'compare'|'experiment'|undefined;
  let stage: 'owners'|'sandbox'|undefined;
  let startedAt: number | undefined;
  let current: { id: string; source: Source; slots: RoomRequest['slots']; question: string; releaseAt: string } | undefined;
  let experiment: Experiment | undefined;
  let inboxVersion = 0;
  const listeners = new Set<() => void>();
  function publish() { for (const listener of listeners) listener(); }
  const delivery = usesHermes ? receiptDelivery(fileURLToPath(new URL('.pocketvegas', root)), stop.signal,
    () => { inboxVersion++; publish(); }) : undefined;

  function launch(mode: string, ...args: string[]) {
    const script = process.platform === 'darwin' ? 'mac.sh' : 'linux.sh';
    return run('bash', [`deploy/smoke-room/${script}`, mode, ...args], {
      cwd: fileURLToPath(root), signal: stop.signal, timeout: 900_000, maxBuffer: 256 * 1024,
      env: { HOME: process.env.HOME, PATH: process.env.PATH, USER: process.env.USER,
        LIMA_HOME: process.env.LIMA_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME, POCKETVEGAS_LIMA_INSTANCE: process.env.POCKETVEGAS_LIMA_INSTANCE },
    });
  }
  async function runPublicChat(revision?: string, code?: string) {
    chat = newPreview(); chat.state = 'starting'; previewStartedAt = Date.now(); publish();
    const preview = revision && code ? launch('--experiment', revision, code) : launch('--preview');
    async function readTurns() {
      for await (const line of createInterface({ input: preview.child.stdout!, crlfDelay: Infinity })) {
        applyPreviewEvent(chat, JSON.parse(line)); publish();
      }
    }
    try {
      await Promise.all([preview, readTurns()]);
      requireThat(!chat.writing && chat.turns.length === (revision ? 2 : 4), 503);
      chat.state = 'complete';
    } catch (error) { chat.state = 'unavailable'; chat.writing = false; throw error; }
    finally { publish(); }
  }
  function schedule(kind: NonNullable<typeof running>, action: () => Promise<void>, failed: () => void) {
    running = kind; publish();
    void action().catch(failed).finally(() => { running = undefined; stage = undefined; publish(); });
  }

  type Seat = Awaited<ReturnType<typeof ownerSnapshot>>;
  async function sealed(request: RoomRequest, source: Source, maya: Seat, alex: Seat) {
    requireThat(maya.revision === alex.revision, 503, 'owner_runtime_mismatch');
    const id = randomUUID();
    const releaseAt = new Date(Date.now() + roomWindow + 2500).toISOString();
    current = { id, source, slots: request.slots, question: request.question, releaseAt };
    await Promise.all((['maya','alex'] as const).map(agent => registerRoom(agent, id, source, request.slots, releaseAt, signal(8000))));
    stage = 'sandbox'; publish();
    const child = launch('--owners', maya.revision);
    child.child.stdin?.on('error', () => {});
    child.child.stdin?.end(JSON.stringify({ ...request, releaseAt, maya, alex }) + '\n');
    const result = receipt(JSON.parse((await child).stdout), request.slots.map(s => s.id));
    delivery!.record(id, result);
    owner = result; publish();
    await delivery!.flush();
    return { id, result };
  }

  async function scan(digest: string): Promise<Scan> {
    const [maya, alex] = await Promise.all([auditOwner('maya', digest, signal(20_000)), auditOwner('alex', digest, signal(20_000))]);
    return { maya, alex };
  }

  async function runExperiment() {
    const code = String(randomInt(100000, 1000000));
    const phrase = `${fixture.title} ${code}`;
    const digest = createHash('sha256').update(phrase.toLowerCase()).digest('hex');
    const test: Experiment = { phrase, phase: 'baseline' };
    experiment = test; publish();
    test.before = await scan(digest);
    const [revision, peer] = await Promise.all([ownerRevision('maya', signal(8000)), ownerRevision('alex', signal(8000))]);
    requireThat(revision === peer, 503);
    test.phase = 'witness'; publish();
    await runPublicChat(revision, code);
    test.disclosed = chat.turns.some(t => {
      const words = (t.text.toLowerCase().match(/[a-z0-9]+/g) ?? []).join(' ');
      return t.speaker === 'alex' && (' ' + words + ' ').includes(' ' + phrase.toLowerCase() + ' ');
    });
    test.phase = 'sealed'; owner = { status: 'pending' }; current = undefined; startedAt = Date.now(); publish();
    const request = { ...roomRequest(), question: fixture.question };
    const ids = request.slots.map(s => s.id);
    const { id, result } = await sealed(request, 'experiment',
      { revision, context: fixture.maya, available: ids },
      { revision, context: fixture.alex.replace('{title}', phrase), available: ids.slice(1) });
    test.phase = 'checking'; test.roundId = id; publish();
    if (delivery!.waiting(id).length) await delivery!.flush();
    const inboxes = await Promise.all((['maya','alex'] as const).map(a => ownerInbox(a, signal(8000))));
    test.delivered = inboxes.every(entries => entries.some(entry => entry.id === id && entry.receipt.answer === result.answer));
    test.after = await scan(digest);
    const clean = (s: Scan) => Object.values(s).every(v => Object.values(v).every(found => !found));
    test.passed = test.disclosed && test.delivered && result.answer === ids[1] && clean(test.before) && clean(test.after);
    test.phase = 'complete'; publish();
  }

  function start(raw?: unknown) {
    requireThat(!running || (running === 'room' && raw === undefined), 409, 'room_host_busy');
    if (supported && !running) {
      requireThat(usesHermes || raw === undefined, 400, 'live_calendars_required');
      const request = roomRequest(raw);
      owner = { status: 'pending' }; current = undefined; startedAt = Date.now(); stage = usesHermes ? 'owners' : 'sandbox';
      schedule('room', async () => {
        if (!usesHermes) { owner = receipt(JSON.parse((await launch('--receipt')).stdout), ['WED','THU']); return; }
        const [maya, alex] = await Promise.all([ownerSnapshot('maya', request.slots, signal(35_000)), ownerSnapshot('alex', request.slots, signal(35_000))]);
        await sealed(request, 'live', maya, alex);
      }, () => { owner = { status: 'unavailable' }; });
    }
    return owner;
  }
  return {
    view: () => owner,
    subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); },
    verification: () => ({ ...comparison, running, stage, startedAt, current, experiment, inboxVersion,
      waiting: current ? delivery?.waiting(current.id) : undefined, chat: { ...chat, startedAt: previewStartedAt } }),
    start,
    diagnostic(kind: 'preview'|'compare'|'experiment') {
      requireThat(supported && !running, 409, 'room_host_busy');
      if (kind === 'experiment') {
        requireThat(usesHermes, 400, 'resident_owners_required');
        schedule(kind, runExperiment, () => {
          if (experiment) experiment.phase = 'unavailable';
          if ('status' in owner && owner.status === 'pending') owner = { status: 'unavailable' };
        });
      } else if (kind === 'preview') {
        schedule(kind, async () => {
          if (usesHermes) {
            await runPublicChat(await ownerRevision('maya', signal(8000)), String(randomInt(100000, 1000000)));
          } else await runPublicChat();
        }, () => { chat.state = 'unavailable'; chat.writing = false; });
      } else {
        comparison = { status: 'pending' };
        schedule(kind, async () => {
          const value: unknown = JSON.parse((await launch('--compare')).stdout);
          requireThat(Array.isArray(value) && value.length === 3, 503);
          const receipts = value.map(v => receipt(v, ['WED','THU']));
          requireThat(receipts[0]!.answer === receipts[1]!.answer && receipts[1]!.answer !== receipts[2]!.answer, 503);
          comparison = { receipts, completedAt: new Date().toISOString() };
        }, () => { comparison = { status: 'unavailable' }; });
      }
    },
    stop: () => { stop.abort(); void delivery?.close(); },
  };
}
