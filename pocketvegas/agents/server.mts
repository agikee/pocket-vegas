import { fileURLToPath } from 'node:url';
import { sharedCalendar } from '../friends.mts';
import { demoFriends } from './demo-friends.mts';
import type { DemoPerson } from './demo-friends.mts';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSocket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { setTimeout as pause } from 'node:timers/promises';
import { readJson } from '../http.mts';
import { RequestError, requireThat } from '../protocol.mts';
import { calendarContext, calendarMonth, checkedReply, isCalendarDate, lookupAvailability, matchesAvailabilityReply, owners, peer, requestedCalendar, reviewAvailability, reviewTimes, slots } from './calendars.mts';
import type { Agent } from './calendars.mts';
import { startCalendarBridge } from './calendar-bridge.mts';
import { roomRequest } from './room-slots.mts';
import { ownerInbox, replyFromHermes } from './hermes-chat.mts';
import { liveEvents } from './live-calendars.mts';
import { roomDemo } from './room-demo.mts';

const declines = /\b(?:unavailable|not|cannot|can['’]t|won['’]t|doesn['’]t|don['’]t|busy|conflict|no)\b/i;
const reviewSlots = [
  ['WED', /\bWednesday\s+(?:at\s+)?10(?::00)?\s*a\.?m\.?/i],
  ['THU', /\bThursday\s+(?:at\s+)?3(?::00)?\s*p\.?m\.?/i],
] as const;
const reviewTask = `Find a shared 30-minute time for the design review. The options are ${slots.WED} and ${slots.THU}. Accept the other agent’s latest proposed time if your calendar is free. Otherwise propose a time you can make. Name the time in your reply.`;
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/friends.js', ['friends.js', 'text/javascript; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
] as const);
type AssetPath = '/' | '/style.css' | '/app.js' | '/friends.js';
type ReviewSlot = keyof typeof slots;
type Message = { role: 'user' | 'assistant'; content: string };
type ModelMessage = { role: 'user' | 'assistant' | 'system'; content: string };
type ModelState = 'loading' | 'ready' | 'offline';
type Backend = {
  instance: string;
  sshConfig: string;
  state: ModelState;
  endpoint: string;
  key: string;
  tunnel?: ChildProcess;
};

function messagesFrom(input: unknown): Message[] {
  requireThat(Array.isArray(input) && input.length > 0 && input.length <= 9 && input.length % 2 === 1, 400, 'invalid_chat');
  return input.map((message: unknown, index) => {
    const role = index % 2 === 0 ? 'user' : 'assistant';
    requireThat(message !== null && typeof message === 'object' && 'content' in message && 'role' in message &&
      message.role === role && typeof message.content === 'string' && message.content.trim(), 400, 'invalid_chat');
    return { role, content: message.content };
  });
}

function schedulingPrompt(id: Agent, calendar: string): ModelMessage {
  return {
    role: 'system',
    content: `You are ${owners[id].name}’s scheduling agent. Use your calendar data to answer the question.\n\nCalendar data:\n${calendar}`,
  };
}

function reviewProposal(id: Agent, reply: string): ReviewSlot | undefined {
  if (/\b(?:booked|scheduled for)\b/i.test(reply)) return undefined;
  let proposal: ReviewSlot | undefined;
  for (const clause of reply.split(/(?<=[.!?])\s+|;|\s+but\s+/i)) {
    for (const [slot, pattern] of reviewSlots) {
      if (!pattern.test(clause)) continue;
      const available = owners[id].available.includes(slot);
      const declined = declines.test(clause);
      if (!available && !declined) return undefined;
      if (available && !declined) proposal ??= slot;
    }
  }
  return proposal;
}

const host = '127.0.0.1';
const port = Number(process.env.POCKETVEGAS_CHAT_PORT ?? 4320);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid POCKETVEGAS_CHAT_PORT');
const origin = `http://${host}:${port}`;
const localHosts = [`${host}:${port}`, `localhost:${port}`];

function backend(instance: string, sshConfig: string): Backend {
  return { instance, sshConfig, state: 'loading', endpoint: '', key: randomBytes(32).toString('hex') };
}

function modelConfig([mayaSsh, alexSsh, release, model]: string[]) {
  if (mayaSsh === '--openai' || mayaSsh === '--hermes') {
    const key = process.env.OPENAI_API_KEY?.trim();
    const model = process.env.OPENAI_MODEL?.trim() || 'gpt-5.4-mini';
    if (!key && mayaSsh === '--openai') throw new Error('Set OPENAI_API_KEY in .env to start OpenAI agent chats.');
    if (!/^[\w.:-]{1,128}$/.test(model)) throw new Error('Invalid OPENAI_MODEL');
    return { provider: 'openai' as const, key, model };
  }

  if (!mayaSsh || !alexSsh || !release || !/^b\d+$/.test(release) || !model || !/^[\w.-]+\.gguf$/.test(model)) {
    throw new Error('Start the chat with npm run agents or npm run agents:local.');
  }
  return { provider: 'local' as const, release, model, backends: {
    maya: backend('pocketvegas-maya', mayaSsh),
    alex: backend('pocketvegas-alex', alexSsh),
  } };
}

const config = modelConfig(process.argv.slice(2));
const usesHermes = process.argv[2] === '--hermes';
const provider = usesHermes ? 'hermes' : config.provider;
const localBackends = config.provider === 'local' ? Object.values(config.backends) : [];
let calendarBridge: Awaited<ReturnType<typeof startCalendarBridge>> | undefined;
let hermesState: ModelState = 'loading';
let stopping = false;
const room = roomDemo(usesHermes);
const friends = demoFriends(process.env.POCKETVEGAS_DATA_DIR ?? fileURLToPath(new URL('../../.pocketvegas', import.meta.url)), usesHermes ? 'google' : 'sample');

function modelState(id: Agent): ModelState {
  return config.provider === 'local' ? config.backends[id].state : config.key ? 'ready' : 'offline';
}

function chatState(id: Agent): ModelState {
  return usesHermes ? hermesState : modelState(id);
}

type OpenAIResponse = {
  status: string;
  output?: { type: string; role?: string; content?: { type: string; text?: string }[] }[];
};

async function complete(id: Agent, messages: ModelMessage[], signal: AbortSignal, maxTokens = 220): Promise<string> {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  if (config.provider === 'openai') {
    requireThat(config.key, 503, 'model_unavailable');
    const [system, ...input] = messages;
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${config.key}`, 'Content-Type': 'application/json' },
      signal: requestSignal,
      body: JSON.stringify({
        model: config.model,
        instructions: system?.content,
        input,
        max_output_tokens: maxTokens,
        store: false,
      }),
    });
    if (!response.ok) {
      console.error(`OpenAI inference returned HTTP ${response.status}.`);
      await response.body?.cancel();
      throw new RequestError(503, 'model_unavailable');
    }
    const result = await response.json() as OpenAIResponse;
    const text = result.output?.filter(item => item.type === 'message' && item.role === 'assistant')
      .flatMap(item => item.content ?? [])
      .filter(part => part.type === 'output_text')
      .map(part => part.text).join('').trim();
    requireThat(result.status === 'completed' && text, 503, 'model_unavailable');
    return text;
  }

  const vm = config.backends[id];
  requireThat(vm.state === 'ready', 503, 'model_unavailable');
  const response = await fetch(`${vm.endpoint}/v1/chat/completions`, {
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: `Bearer ${vm.key}`, 'Content-Type': 'application/json' },
    signal: requestSignal,
    body: JSON.stringify({
      messages,
      cache_prompt: false,
      max_tokens: maxTokens,
      temperature: 0.2,
      stream: false,
    }),
  });
  requireThat(response.ok, 503, 'model_unavailable');
  const result = await response.json();
  const reply: unknown = result.choices?.[0]?.message?.content;
  requireThat(typeof reply === 'string' && reply.trim(), 503, 'model_unavailable');
  return reply.trim();
}

async function groundedReply(
  agent: Agent, messages: ModelMessage[], signal: AbortSignal,
  valid: (reply: string) => boolean, correction: string, options?: { maxTokens?: number; fallback?: string },
): Promise<string> {
  const first = await complete(agent, messages, signal, options?.maxTokens);
  if (valid(first)) return first;
  const last = messages.at(-1)!;
  const retry = await complete(agent, [...messages.slice(0, -1), { ...last, content: `${last.content}\n${correction}` }], signal, options?.maxTokens);
  if (valid(retry)) return retry;
  requireThat(options?.fallback, 503, 'inconsistent_calendar_reply');
  return options.fallback;
}

const server = createServer({ headersTimeout: 5000, requestTimeout: 10_000 }, async (req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  const json = (status: number, value: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
  };

  try {
    requireThat(req.headers.host && localHosts.includes(req.headers.host), 403, 'local_only');
    const asset = assets.get(req.url as AssetPath);
    if ((req.method === 'GET' || req.method === 'HEAD') && asset) {
      const body = await readFile(new URL(asset[0], import.meta.url), 'utf8');
      res.writeHead(200, { 'Content-Type': asset[1] });
      res.end(asset[0] === 'index.html' ? body.replace('data-provider="local"', `data-provider="${provider}"`) : body);
      return;
    }
    if (req.method === 'GET' && req.url === '/api/status') {
      const maya = chatState('maya');
      const alex = chatState('alex');
      const state = maya === alex ? maya : 'loading';
      json(200, {
        state, agents: { maya, alex }, model: usesHermes ? 'Hermes' : config.model, provider,
        ...(usesHermes ? { demo: { state: modelState('maya'), model: config.model } } : {}),
      });
      return;
    }
    if (req.method === 'GET' && req.url === '/api/demo') {
      json(200, { slots, owners, calendar: calendarMonth });
      return;
    }
    if (req.method === 'GET' && req.url === '/api/room/terms') {
      json(200, { slots: reviewTimes, defaults: roomRequest() });
      return;
    }
    const inbox = /^\/api\/owners\/(maya|alex)\/inbox$/.exec(req.url ?? '')?.[1] as Agent | undefined;
    if (req.method === 'GET' && inbox) {
      requireThat(usesHermes && req.headers['x-pocketvegas-provider'] === 'hermes' &&
        (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin'), 403, 'local_inbox_only');
      json(200, { entries: await ownerInbox(inbox, AbortSignal.timeout(8000)) });
      return;
    }
    const liveMonth = /^\/api\/calendars\?month=([1-9]\d{3}-(?:0[1-9]|1[0-2]))$/.exec(req.url ?? '')?.[1];
    if (req.method === 'GET' && liveMonth) {
      requireThat(usesHermes, 404, 'not_found');
      requireThat(req.headers['x-pocketvegas-provider'] === 'hermes' &&
        (!req.headers.origin || req.headers.origin === `http://${req.headers.host}`) &&
        (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin'), 403, 'local_calendar_only');
      requireThat(liveMonth !== '9999-12', 400, 'invalid_calendar_month');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      const signal = AbortSignal.timeout(18_000);
      const calendars = await Promise.all((['maya', 'alex'] as const).map(async agent => {
        const events = await liveEvents(agent, liveMonth, signal);
        return [agent, { name: owners[agent].name, events }] as const;
      }));
      json(200, { owners: Object.fromEntries(calendars) });
      return;
    }

    if (req.method === 'POST') {
      requireThat(req.headers.origin === `http://${req.headers.host}`, 403, 'local_chat_only');
      // A tab opened in local mode may still hold chats from that mode.
      const selectedProvider = req.headers['x-pocketvegas-provider'];
      if (provider !== 'local' || selectedProvider !== undefined) {
        requireThat(selectedProvider === provider, 409, 'refresh_for_provider');
      }
    }
    const friendPath = /^\/api\/demo\/friends\/(maya|alex|sam)(?:\/(maya|alex|sam)(?:\/calendar\?month=([0-9-]+))?)?$/.exec(req.url ?? '');
    if (friendPath) {
      requireThat(req.headers['x-pocketvegas-provider'] === provider &&
        (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin'), 403, 'local_only');
      const viewer = friendPath[1] as DemoPerson;
      const other = friendPath[2] as DemoPerson | undefined;
      const month = friendPath[3];
      if (req.method === 'GET' && other && month) {
        const calendar = await sharedCalendar(viewer, other, month, () => friends.current(viewer, other), async (_, selected, access) => {
          requireThat(other !== 'sam', 404, 'calendar_unconnected');
          if (usesHermes) return liveEvents(other, selected, AbortSignal.timeout(18_000), access);
          return owners[other].events.filter(e => e.date.startsWith(selected + '-')).map(e =>
            ({ date: e.date, time: e.start + ' – ' + e.end, title: e.title }));
        });
        json(200, calendar);
      } else {
        if (req.method === 'POST' && other && !month) friends.update(viewer, other, await readJson(req));
        else requireThat(req.method === 'GET' && !other, 404, 'not_found');
        json(200, { friends: friends.list(viewer) });
      }
      return;
    }
    const diagnostic = req.method === 'POST' && /^\/api\/demo\/private-room\/(preview|compare|experiment)$/.exec(req.url ?? '')?.[1];
    if ((diagnostic || req.url === '/api/room' || req.url === '/api/demo/private-room') && (req.method === 'GET' || req.method === 'POST')) {
      requireThat(req.headers['x-pocketvegas-provider'] === provider &&
        (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin'), 403, 'local_room_only');
      if (req.method === 'GET' && req.url === '/api/demo/private-room' && req.headers.accept === 'application/x-ndjson') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
        let blocked = false;
        const send = () => {
          if (!res.destroyed && !blocked) {
            blocked = !res.write(JSON.stringify({ owner: room.view(), test: room.verification() }) + '\n');
          }
        };
        const unsubscribe = room.subscribe(send);
        res.on('drain', () => { blocked = false; send(); });
        res.once('close', unsubscribe);
        send();
        return;
      }
      if (req.method === 'POST') {
        const hasBody = Boolean(req.headers['transfer-encoding'] || Number(req.headers['content-length']));
        if (diagnostic === 'preview' || diagnostic === 'compare' || diagnostic === 'experiment') {
          requireThat(!hasBody, 400, 'unexpected_body');
          room.diagnostic(diagnostic);
          json(202, room.verification());
        } else json(202, room.start(hasBody ? await readJson(req) : undefined));
      } else {
        json(200, req.url === '/api/room' ? room.view() : room.verification());
      }
      return;
    }
    const cancel = new AbortController();
    res.once('close', () => cancel.abort());

    if (req.method === 'POST' && req.url === '/api/demo/conversation') {
      requireThat(!req.headers['transfer-encoding'] && !Number(req.headers['content-length']), 400, 'unexpected_body');
      requireThat(modelState('maya') === 'ready' && modelState('alex') === 'ready', 503, 'model_unavailable');
      const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(90_000)]);
      const dialogue: Array<{ agent: Agent; text: string; proposal: ReviewSlot }> = [];
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
      for (const agent of ['maya', 'alex', 'maya', 'alex'] as const) {
        signal.throwIfAborted();
        res.write(JSON.stringify({ type: 'thinking', agent }) + '\n');
        const sharedDialogue = dialogue.map(turn => `${owners[turn.agent].name}: ${turn.text}`).join('\n');
        const proposed = dialogue.at(-1)?.proposal;
        const accept = proposed !== undefined && owners[agent].available.includes(proposed);
        const currentOffer = proposed
          ? `\nLatest proposal: ${slots[proposed]}. Your calendar is ${accept ? 'free' : 'busy'} at that time.`
          : '';
        const text = await groundedReply(agent, [
          schedulingPrompt(agent, reviewAvailability(agent) + currentOffer),
          { role: 'user', content: `${reviewTask}\n${sharedDialogue}\nSpeak directly to ${owners[peer[agent]].name}.` },
        ], signal, reply => {
          const next = reviewProposal(agent, reply);
          return next !== undefined && (!accept || next === proposed);
        }, accept ? 'Confirm the latest proposal, which is free on your calendar.' : 'Name a time marked available on your calendar.', { maxTokens: 72 });
        signal.throwIfAborted();
        dialogue.push({ agent, text, proposal: reviewProposal(agent, text)! });
        res.write(JSON.stringify({ type: 'turn', agent, text }) + '\n');
      }
      res.end(JSON.stringify({ type: 'done' }) + '\n');
      return;
    }

    const manual = /^\/api\/demo\/chat\/(maya|alex)\?date=(\d{4}-\d{2}-\d{2})$/.exec(req.url ?? '');
    const speaker = manual?.[1] as Agent | undefined;
    const agent = speaker ? peer[speaker] : /^\/api\/chat\/(maya|alex)$/.exec(req.url ?? '')?.[1] as Agent | undefined;
    requireThat(req.method === 'POST' && agent, 404, 'not_found');
    if (speaker) requireThat(manual?.[2] && isCalendarDate(manual[2]), 400, 'invalid_calendar_date');
    const live = usesHermes && !speaker;
    requireThat((live ? chatState(agent) : modelState(agent)) === 'ready', 503, 'model_unavailable');
    const messages = messagesFrom(await readJson(req));
    if (live) {
      if (req.headers.accept === 'application/x-ndjson') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
        res.flushHeaders();
        const reply = await replyFromHermes(agent, messages, cancel.signal, event => {
          if (!res.destroyed) res.write(JSON.stringify(event) + '\n');
        });
        res.end(JSON.stringify({ type: 'done', reply }) + '\n');
      } else {
        json(200, { reply: await replyFromHermes(agent, messages, cancel.signal) });
      }
      return;
    }
    const question = messages.at(-1)!.content;
    const namedOwner = requestedCalendar(question);
    if (namedOwner && namedOwner !== agent) {
      json(200, { reply: `This is ${owners[agent].name}’s agent. Ask ${owners[namedOwner].name}’s agent to check that calendar.` });
      return;
    }
    const date = manual?.[2] ?? calendarMonth.selectedDate;
    const checked = lookupAvailability(agent, date, question);
    const calendar = calendarContext(agent, checked?.date ?? date);
    const context = checked ? `${calendar}\nVerified lookup for this question: ${checked.facts}` : calendar;
    const modelMessages = [schedulingPrompt(agent, context), ...messages];
    const slot = checked?.slot;
    const reply = slot
      ? await groundedReply(agent, modelMessages, cancel.signal, text => matchesAvailabilityReply(text, slot, checked.alternative),
        `In your first sentence, give the checked date and time and say whether you are available. Checked result: ${checked.facts}`,
        { fallback: checkedReply(slot, checked.alternative) })
      : await complete(agent, modelMessages, cancel.signal);
    json(200, { reply });
  } catch (error) {
    if (!res.destroyed) {
      if (res.headersSent) res.end(JSON.stringify({ type: 'error' }) + '\n');
      else json(error instanceof RequestError ? error.status : 503, {
        error: error instanceof RequestError ? error.message : 'model_unavailable',
      });
    }
    req.resume();
  }
});

server.listen(port, host);
await once(server, 'listening');
console.log(`PocketVegas agent chats are open at ${origin}`);

function stop() {
  if (stopping) return;
  stopping = true;
  room.stop();
  friends.close();
  void calendarBridge?.close();
  for (const vm of localBackends) vm.tunnel?.stdin?.end();
  server.close();
  server.closeAllConnections();
  setTimeout(() => {
    for (const vm of localBackends) vm.tunnel?.kill();
  }, 5000).unref();
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

async function startBackend(vm: Backend, release: string, model: string) {
  function offline() {
    if (vm.state !== 'offline' && !stopping) {
      vm.state = 'offline';
      console.error(`${vm.instance} went offline. Restart with npm run agents:local to try again.`);
    }
  }

  try {
    const reservation = createSocket();
    reservation.listen(0, host);
    await once(reservation, 'listening');
    const modelPort = (reservation.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    if (stopping) return;

    vm.endpoint = `http://${host}:${modelPort}`;
    // A dedicated SSH connection owns both the local-only tunnel and the guest process.
    const tunnel = spawn('ssh', [
      '-T', '-F', vm.sshConfig, '-o', 'BatchMode=yes', '-o', 'ForwardAgent=no',
      '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=3',
      '-L', `${host}:${modelPort}:127.0.0.1:4321`, `lima-${vm.instance}`,
      `exec bash "$HOME/.cache/pocketvegas-agent/guest.sh" ${release} ${model}`,
    ], { stdio: ['pipe', 'ignore', 'inherit'] });
    vm.tunnel = tunnel;
    tunnel.once('error', offline);
    tunnel.once('exit', offline);
    tunnel.stdin.on('error', offline);
    tunnel.stdin.write(`${vm.key}\n`);

    const startupDeadline = Date.now() + 90_000;
    while (vm.state === 'loading' && !stopping && Date.now() < startupDeadline) {
      const response = await fetch(`${vm.endpoint}/health`, {
        headers: { Authorization: `Bearer ${vm.key}` },
        signal: AbortSignal.timeout(1000),
      }).catch(() => undefined);
      await response?.body?.cancel().catch(() => undefined);
      if (response?.ok && vm.state === 'loading' && !stopping) {
        vm.state = 'ready';
        console.log(`${vm.instance} is ready.`);
        return;
      }
      await pause(500);
    }
  } catch {
    offline();
  }
  vm.tunnel?.stdin?.end();
  offline();
}

if (config.provider === 'local') {
  const { release, model } = config;
  await Promise.all(localBackends.map(vm => startBackend(vm, release, model)));
} else if (usesHermes) {
  try {
    const bridge = await startCalendarBridge();
    if (stopping) {
      await bridge.close();
    } else {
      calendarBridge = bridge;
      hermesState = 'ready';
      console.log('Hermes chats are ready for Maya and Alex.');
      const error = await bridge.closed;
      await bridge.close();
      if (error) throw error;
    }
  } catch (error) {
    hermesState = 'offline';
    console.error(`Hermes chat is unavailable. ${error instanceof Error ? error.message : 'Calendar setup failed.'}`);
  }
}
