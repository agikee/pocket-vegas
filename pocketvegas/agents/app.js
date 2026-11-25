const profiles = {
  maya: { owner: 'Maya', name: 'Maya’s agent', initials: 'M', peer: 'alex' },
  alex: { owner: 'Alex', name: 'Alex’s agent', initials: 'A', peer: 'maya' },
};
const agentButtons = [...document.querySelectorAll('[data-agent]')];
const roomTab = document.querySelector('#room-tab');
const roomView = document.querySelector('#room-view');
const roomOptions = document.querySelector('#room-options');
const roomStatus = document.querySelector('#room-status');
const roomButton = document.querySelector('#run-room');
const previewButton = document.querySelector('#run-preview');
const compareButton = document.querySelector('#run-compare');
const roomReceipts = document.querySelector('#room-receipts');
const demoTab = document.querySelector('#demo-tab');
const demoView = document.querySelector('#demo-view');
const chatView = document.querySelector('#chat-view');
const liveCalendarTab = document.querySelector('#live-calendars-tab');
const liveCalendarView = document.querySelector('#live-calendars-view');
const liveOwnerGrid = document.querySelector('#live-owner-grid');
const liveCalendarStatus = document.querySelector('#live-calendar-status');
const liveMonthLabel = document.querySelector('#live-month-label');
const demoVmStatus = document.querySelector('#demo-vm-status');
const ownerGrid = document.querySelector('#owner-grid');
const ownerTemplate = document.querySelector('#owner-card-template');
const calendarPeriod = document.querySelector('#calendar-period');
const demoLoading = document.querySelector('#demo-loading');
const modeSelect = document.querySelector('#demo-mode');
const conversationHelp = document.querySelector('#conversation-help');
const runButton = document.querySelector('#run-demo');
const demoLog = document.querySelector('#demo-log');
const demoProgress = document.querySelector('#demo-progress');
const knowledgeCards = [...document.querySelectorAll('.knowledge-card')];
const automatedMessages = [];
const manualLog = document.querySelector('#manual-log');
const demoComposer = document.querySelector('#demo-composer');
const demoMessage = document.querySelector('#demo-message');
const demoSend = document.querySelector('#demo-send');
const manualError = document.querySelector('#manual-error');
const askDate = document.querySelector('#ask-date');
const title = document.querySelector('#chat-title');
const chatKnowledge = document.querySelector('#chat-knowledge');
const chatKnowledgeTitle = document.querySelector('#chat-knowledge-title');
const chatKnowledgeEmpty = document.querySelector('#chat-knowledge-empty');
const chatKnowledgeSource = document.querySelector('#chat-knowledge-source');
const chatKnowledgeItems = document.querySelector('#chat-knowledge-items');
const avatars = [document.querySelector('#current-avatar'), document.querySelector('#welcome-avatar')];
const conversation = document.querySelector('#conversation');
const messages = document.querySelector('#messages');
const welcome = document.querySelector('#welcome');
const status = document.querySelector('#model-status');
const composer = document.querySelector('#composer');
const input = document.querySelector('#message');
const send = document.querySelector('#send');
const errorText = document.querySelector('#chat-error');
const encoder = new TextEncoder();
const provider = document.body.dataset.provider;
const usesOpenAI = provider === 'openai';
const usesHermes = provider === 'hermes';
document.querySelector('#room-source').textContent = usesHermes ? 'Maya and Alex · Live Google Calendars' : 'Sample calendars · November 2026';
const providerHeader = { 'X-PocketVegas-Provider': provider };
const providerNote = usesOpenAI || usesHermes ? ' OpenAI processes messages and sample calendar availability.' : '';
const chatNote = document.querySelector('#openai-note');
chatNote.hidden = !usesOpenAI && !usesHermes;
if (usesHermes) {
  chatKnowledge.hidden = false;
  chatNote.textContent = 'OpenAI processes chat messages and calendar details retrieved by the agent.';
  liveCalendarTab.hidden = false;
  document.querySelector('#demo-tab strong').textContent = 'Sample scheduling demo';
  document.querySelector('#owner-heading').textContent = 'Sample calendars';
  welcome.querySelector('h2').textContent = 'Ask about the live calendar';
  welcome.querySelector('p').textContent = 'Ask what’s scheduled or give a date, time, and time zone to check availability.';
  const examples = welcome.querySelectorAll('#suggestions button');
  examples[0].textContent = 'Are you free for 30 minutes tomorrow at 10 AM Pacific?';
  examples[1].textContent = 'What’s on your calendar tomorrow?';
}

const viewTitles = {
  room: 'Private room',
  demo: 'Scheduling demo',
  chat: usesHermes ? 'Live agent chat' : 'Agent chat',
  calendars: 'Google calendars',
  friends: 'Friends',
};
let active = 'maya';
let activeView = 'demo';
let demoLoaded = false;
let demoLoadingTask;
let demoRunning = false;
let demoMode = 'auto';
let selectedDate;
const calendarViews = [];
const manualThreads = Object.fromEntries(Object.keys(profiles).map(id => [id, { messages: [], draft: '', pending: '', error: '' }]));
let modelStates = { maya: 'loading', alex: 'loading' };
let modelName = '';
let sampleStatus = { state: 'loading', model: '' };
let providerChanged = false;
const threads = Object.fromEntries(Object.keys(profiles).map(id => [id, {
  messages: restore(id),
  draft: '',
  pending: '',
  pendingText: '',
  error: '',
}]));

function chatHistoryKey(id) {
  return provider === 'local' ? `pocketvegas-chat:${id}` : `pocketvegas-chat:${provider}:${id}`;
}

function restore(id) {
  try {
    const history = JSON.parse(sessionStorage.getItem(chatHistoryKey(id)));
    if (Array.isArray(history) && history.length <= 50 && history.length % 2 === 0 &&
        history.every((message, i) => message?.role === (i % 2 ? 'assistant' : 'user') &&
          typeof message.content === 'string' && message.content.trim())) return history;
  } catch {
    // The conversation can still run if browser storage is unavailable.
  }
  return [];
}

function save(id) {
  try {
    sessionStorage.setItem(chatHistoryKey(id), JSON.stringify(threads[id].messages));
  } catch {
    // Retain the transcript in the open page if browser storage is unavailable.
  }
}

function messageBubble(id, role, content, pending = false, displayName) {
  const article = document.createElement('article');
  const isAgent = role === 'assistant';
  article.className = `message ${role}${pending ? ' pending' : ''}`;
  if (isAgent) {
    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.dataset.avatar = id;
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = profiles[id].initials;
    article.append(avatar);
  }
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  const author = document.createElement('span');
  author.className = 'message-name';
  author.textContent = displayName ?? (isAgent ? profiles[id].name : 'You');
  const text = document.createElement('p');
  text.textContent = content;
  bubble.append(author, text);
  article.append(bubble);
  return article;
}

function updateSend() {
  send.disabled = modelStates[active] !== 'ready' || Boolean(threads[active].pending) || !input.value.trim();
}

function updateModelStatus() {
  const state = modelStates[active];
  const cloudLabel = (state, model) => ({
    loading: 'Connecting…',
    ready: model ? `OpenAI · ${model}` : 'OpenAI',
    offline: 'OpenAI demo offline',
  })[state];
  status.dataset.state = state;
  const label = providerChanged ? 'Refresh to switch models'
    : usesHermes ? { loading: 'Connecting to Hermes…', ready: 'Hermes · Live Calendar', offline: 'Hermes offline' }[state]
    : usesOpenAI ? cloudLabel(state, modelName)
    : { loading: 'Starting VM…', ready: 'VM ready', offline: 'VM offline' }[state];
  if (status.textContent !== label) status.textContent = label;
  updateSend();

  const allStates = Object.values(modelStates);
  const bothState = usesHermes ? sampleStatus.state
    : allStates.every(state => state === 'ready') ? 'ready' : allStates.includes('offline') ? 'offline' : 'loading';
  const agent = profiles[demoMode]?.peer;
  const demoState = usesHermes || !agent ? bothState : modelStates[agent];
  const demoLabel = providerChanged ? 'Refresh to switch models'
    : usesOpenAI || usesHermes ? cloudLabel(demoState, usesHermes ? sampleStatus.model : modelName) : agent
    ? `${profiles[agent].owner}’s VM ${{ loading: 'starting…', ready: 'ready', offline: 'offline' }[demoState]}`
    : { loading: 'Starting VMs…', ready: 'Both VMs ready', offline: 'Agent VM offline' }[demoState];
  demoVmStatus.dataset.state = demoState;
  if (demoVmStatus.textContent !== demoLabel) demoVmStatus.textContent = demoLabel;
  runButton.disabled = !demoLoaded || demoRunning || bothState !== 'ready';
  if (agent) updateManualSend();
}

function renderThread() {
  const profile = profiles[active];
  const thread = threads[active];
  title.textContent = profile.name;
  for (const button of agentButtons) button.setAttribute('aria-pressed', String(activeView === 'chat' && button.dataset.agent === active));
  for (const avatar of avatars) {
    avatar.dataset.avatar = active;
    avatar.textContent = profile.initials;
  }
  input.placeholder = `Message ${profile.name}`;
  input.labels[0].textContent = input.placeholder;
  input.value = thread.draft;
  input.readOnly = Boolean(thread.pending);
  welcome.hidden = thread.messages.length > 0 || Boolean(thread.pending);
  const bubbles = thread.messages.map(({ role, content }) => messageBubble(active, role, content));
  if (thread.pending) {
    const pending = messageBubble(active, 'assistant', thread.pendingText, true);
    pending.setAttribute('aria-live', 'off');
    bubbles.push(messageBubble(active, 'user', thread.pending), pending);
  }
  messages.replaceChildren(...bubbles);
  if (usesHermes) renderChatKnowledge(profile, thread);
  errorText.textContent = thread.error;
  errorText.hidden = !thread.error;
  updateModelStatus();
  conversation.scrollTop = conversation.scrollHeight;
}

function recentMessages(history, content) {
  let context = [{ role: 'user', content }];
  for (let i = history.length; i >= 2 && context.length < 9; i -= 2) {
    const candidate = [...history.slice(i - 2, i), ...context];
    if (encoder.encode(JSON.stringify(candidate)).byteLength > 4096) break;
    context = candidate;
  }
  return context;
}

function renderChatKnowledge(profile, thread) {
  const peer = profiles[profile.peer].owner;
  const lastUser = thread.messages.at(-2);
  const context = thread.pending ? recentMessages(thread.messages, thread.pending)
    : lastUser ? recentMessages(thread.messages.slice(0, -2), lastUser.content) : [];
  const namedPeer = new RegExp(`^${peer}(?:\\s+|['’]s\\s+)(?!if\\b|whether\\b|please\\b)\\S`, 'i');
  const identity = /^(?:i am|i['’]m|my name is)\s+(Maya|Alex)[.!]?$/i;
  const items = new Map();
  for (const entry of inboxes[active] ?? []) {
    const source = entry.source === 'experiment' ? 'Experiment receipt' : 'Scheduling receipt';
    items.set(entry.id, entry.start ? `${source} · Agreed with ${peer} on ${receiptTime(entry)}.` :
      `${source} · No shared time among the proposed options.`);
  }
  let speaker;
  for (const message of context) {
    if (message.role !== 'user') continue;
    for (const statement of splitStatements(message.content)) {
      const evidence = statement.trim();
      const introduced = identity.exec(evidence);
      if (introduced) {
        speaker = introduced[1].toLowerCase();
        continue;
      }
      if (evidence.endsWith('?')) continue;
      const fromPeer = speaker === profile.peer && /^(?:i\b|my\b)/i.test(evidence);
      if (!namedPeer.test(evidence) && !fromPeer) continue;
      const key = evidence.toLowerCase().replace(/[.!]+$/, '').replace(/\s+/g, ' ');
      if (!items.has(key)) items.set(key, fromPeer ? `${peer} shared “${evidence}”` : evidence);
    }
  }

  chatKnowledgeTitle.textContent = `What ${profile.owner} knows about ${peer}`;
  chatKnowledgeEmpty.hidden = items.size > 0;
  chatKnowledgeEmpty.textContent = inboxes[active] === null ? 'VM inbox unavailable.' :
    inboxes[active] === undefined ? 'Reading the VM inbox…' : 'Nothing shared yet.';
  chatKnowledgeSource.hidden = items.size === 0;
  chatKnowledgeItems.replaceChildren(...[...items.values()].map(evidence => {
    const row = document.createElement('li');
    row.textContent = evidence;
    return row;
  }));
}

async function* streamEvents(body) {
  if (!body) throw new Error('Missing event stream');
  let remaining = '';
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    const lines = (remaining + chunk).split('\n');
    remaining = lines.pop();
    for (const line of lines) yield JSON.parse(line);
  }
}

async function chatReply(path, history, content, onProgress) {
  const headers = { ...providerHeader, 'Content-Type': 'application/json' };
  if (onProgress) headers.Accept = 'application/x-ndjson';
  const response = await fetch(path, {
    method: 'POST',
    headers,
    body: JSON.stringify(recentMessages(history, content)),
    signal: AbortSignal.timeout(95_000),
  });
  if (!response.ok) throw new Error('Chat request failed');
  let reply;
  if (response.headers.get('content-type')?.startsWith('application/x-ndjson')) {
    for await (const event of streamEvents(response.body)) {
      if (event.type === 'error') throw new Error('Chat request failed');
      if (event.type === 'done') reply = event.reply;
      else onProgress?.(event);
    }
  } else {
    ({ reply } = await response.json());
  }
  if (typeof reply !== 'string' || !reply.trim()) throw new Error('Empty reply');
  return reply;
}

function sendOnEnter(event, form) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    form.requestSubmit();
  }
}

function showView(view) {
  activeView = view;
  clearInterval(chatInboxTimer);
  document.title = `PocketVegas · ${viewTitles[view]}`;
  showFriends(view === 'friends');
  roomView.hidden = view !== 'room';
  demoView.hidden = view !== 'demo';
  chatView.hidden = view !== 'chat';
  liveCalendarView.hidden = view !== 'calendars';
  demoTab.setAttribute('aria-pressed', String(view === 'demo'));
  roomTab.setAttribute('aria-pressed', String(view === 'room'));
  liveCalendarTab.setAttribute('aria-pressed', String(view === 'calendars'));
  if (view === 'chat') {
    renderThread();
    if (usesHermes) {
      const readInbox = () => refreshInboxes(undefined, [active]);
      void readInbox();
      chatInboxTimer = setInterval(() => { if (!document.hidden) void readInbox(); }, 10_000);
    }
  }
  else for (const button of agentButtons) button.setAttribute('aria-pressed', 'false');
  if (view === 'demo' && !demoLoaded && !demoLoadingTask) {
    demoLoadingTask = loadDemo().finally(() => { demoLoadingTask = undefined; });
  }
  if (view === 'room') void watchRoom();
  else {
    roomConnection?.abort();
    clearTimeout(roomTimer);
    showPreviewElapsed();
    showRoomElapsed();
    renderRelease();
    roomConnection = undefined;
  }
}

document.querySelector('#friends-tab').addEventListener('click', () => showView('friends'));
roomTab.addEventListener('click', () => showView('room'));
demoTab.addEventListener('click', () => showView('demo'));

for (const button of agentButtons) {
  button.addEventListener('click', () => {
    if (activeView === 'chat' && active === button.dataset.agent) return;
    active = button.dataset.agent;
    showView('chat');
  });
}

input.addEventListener('input', () => {
  threads[active].draft = input.value;
  updateSend();
});
input.addEventListener('keydown', event => sendOnEnter(event, composer));

for (const button of document.querySelectorAll('#suggestions button')) {
  button.addEventListener('click', () => {
    input.value = button.textContent;
    threads[active].draft = input.value;
    updateSend();
    input.focus();
  });
}

composer.addEventListener('submit', async event => {
  event.preventDefault();
  const id = active;
  const thread = threads[id];
  const content = input.value.trim();
  if (!content || thread.pending || modelStates[id] !== 'ready') return;

  thread.pending = content;
  thread.pendingText = 'Thinking…';
  thread.draft = '';
  thread.error = '';
  renderThread();

  try {
    let partial = '';
    const onProgress = usesHermes ? event => {
      if (event.type === 'calendar') {
        partial = '';
        thread.pendingText = 'Checking calendar…';
      } else if (event.type === 'delta') {
        partial += event.text;
        thread.pendingText = partial;
      }
      if (activeView !== 'chat' || id !== active) return;
      const bubble = messages.querySelector('.message.pending .bubble p');
      const follow = conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 32;
      bubble.textContent = thread.pendingText;
      if (follow) conversation.scrollTop = conversation.scrollHeight;
    } : undefined;
    const reply = await chatReply(`/api/chat/${id}`, thread.messages, content, onProgress);
    thread.messages = [...thread.messages, { role: 'user', content }, { role: 'assistant', content: reply }].slice(-50);
    save(id);
  } catch {
    thread.draft = content;
    thread.error = 'The agent couldn’t reply. Your message is ready to send again.';
  } finally {
    thread.pending = '';
    thread.pendingText = '';
    if (activeView === 'chat' && id === active) renderThread();
  }
});

const monthFormat = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const dayFormat = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const hourFormat = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
const asZonedDate = date => new Date(`${date}T00:00:00Z`);

let roomTerms;
let roomTimer;
let roomConnection;

const roomWire = document.querySelector('#room-wire');
const verdict = document.querySelector('#test-verdict');
const testResult = document.querySelector('#test-result');
const caseOutputs = [...document.querySelectorAll('[data-case-answer]')];
const testTime = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const previewLog = document.querySelector('#sandbox-chat-log');
const previewState = document.querySelector('#sandbox-chat-state');
const previewEmpty = document.querySelector('#sandbox-chat-empty');
const elapsedLabel = document.querySelector('#preview-elapsed');
function elapsedClock(label) {
  let start;
  let timer;
  return timestamp => {
    if (start === timestamp) return;
    start = timestamp;
    clearInterval(timer);
    label.hidden = !start;
    if (!start) return;
    const tick = () => {
      const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
      label.textContent = `Elapsed ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    };
    tick();
    timer = setInterval(tick, 1000);
  };
}
const showPreviewElapsed = elapsedClock(elapsedLabel);
const showRoomElapsed = elapsedClock(document.querySelector('#room-elapsed'));

const startupStages = {
  host: 'Preparing the VM host…',
  image: 'Opening the prepared guest image…',
  boot: 'Booting Firecracker…',
  model: usesHermes ? 'Starting Hermes and its local model…' : 'Loading the local model…',
};

function renderPublicChat({ state, stage, writing, turns, startedAt }) {
  showPreviewElapsed(state === 'starting' || state === 'live' ? startedAt : undefined);
  const labels = { idle: 'Ready', starting: 'Starting…', live: 'Live', complete: 'Finished', unavailable: 'Unavailable' };
  if (previewState.dataset.state !== state) {
    previewState.textContent = labels[state];
    previewState.dataset.state = state;
  }
  previewEmpty.hidden = turns.length > 0;
  const placeholder = state === 'starting' ? startupStages[stage]
    : state === 'unavailable' ? 'The public chat could not be loaded.' : 'Start the preview to watch a sample conversation.';
  if (previewEmpty.textContent !== placeholder) previewEmpty.textContent = placeholder;
  previewLog.hidden = !turns.length;
  const follow = previewLog.scrollHeight - previewLog.scrollTop - previewLog.clientHeight < 30;
  while (previewLog.childElementCount > turns.length) previewLog.lastElementChild.remove();
  for (const [index, { speaker, text }] of turns.entries()) {
    let row = previewLog.children[index];
    if (!row) {
      row = document.createElement('article');
      row.dataset.speaker = speaker;
      const author = document.createElement('strong');
      author.textContent = profiles[speaker].owner;
      row.append(author, document.createElement('p'));
      previewLog.append(row);
    }
    const active = writing && index === turns.length - 1;
    const content = text || (active ? 'Writing…' : '');
    if (row.lastChild.textContent !== content) row.lastChild.textContent = content;
    row.dataset.writing = String(Boolean(active));
  }
  if (follow) previewLog.scrollTop = previewLog.scrollHeight;
}

const roomForm = document.querySelector('#room-form');
const promptField = document.querySelector('#room-prompt');
const fields = document.querySelector('#slot-fields');
const addSlot = document.querySelector('#add-slot');
const experimentButton = document.querySelector('#run-experiment');
const releaseClock = document.querySelector('#release-clock');
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const slotFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
  hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
let formLocked = false;
let releaseTimer;
let shownRelease;
let inboxGeneration = 0;
let chatInboxTimer;
let inboxKey;
let latestRoom;
let displayedRound;
const inboxes = {};
roomForm.hidden = !usesHermes;
document.querySelector('#privacy-experiment').hidden = !usesHermes;
document.querySelector('#inbox-history').hidden = !usesHermes;
document.querySelector('#slot-zone').textContent = `In preference order · ${zone} · 15-minute increments`;

function localField(date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
function lockFields(locked) {
  formLocked = locked;
  promptField.disabled = locked;
  addSlot.disabled = locked || fields.childElementCount >= 3;
  for (const [index, row] of [...fields.children].entries()) {
    row.querySelector('input').setAttribute('aria-label', `Meeting option ${index + 1} in ${zone}`);
    row.querySelector('input').disabled = locked;
    row.querySelector('button').disabled = locked || fields.childElementCount <= 1;
    row.querySelector('button').setAttribute('aria-label', `Remove option ${index + 1}`);
  }
}
function appendSlot(date) {
  if (fields.childElementCount >= 3) return;
  const row = document.createElement('div'); row.className = 'slot-row';
  const field = document.createElement('input'); field.type = 'datetime-local'; field.step = '900'; field.required = true;
  field.value = localField(date);
  const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'secondary-button'; remove.textContent = 'Remove';
  remove.addEventListener('click', () => { row.remove(); lockFields(formLocked); });
  row.append(field, remove); fields.append(row); lockFields(formLocked);
}
addSlot.addEventListener('click', () => {
  const prior = new Date(fields.lastElementChild.querySelector('input').value);
  appendSlot(new Date((Number.isFinite(+prior) ? +prior : Date.now()) + 86400000));
});
roomForm.addEventListener('submit', event => { event.preventDefault(); roomButton.click(); });

function renderRelease(value) {
  if (shownRelease === value) return;
  shownRelease = value; clearInterval(releaseTimer); releaseClock.hidden = !value;
  if (!value) return;
  const time = new Date(value);
  const tick = () => {
    const seconds = Math.max(0, Math.ceil((+time - Date.now()) / 1000));
    releaseClock.textContent = `Scheduled release ${time.toLocaleTimeString([], { timeZoneName: 'short' })} · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} remaining`;
  };
  tick(); releaseTimer = setInterval(tick, 1000);
}
function receiptTime(entry) {
  return entry.start ? slotFormat.format(new Date(entry.start)) : 'No shared time';
}
function showInboxes() {
  if (!usesHermes) return;
  const history = document.querySelector('#inbox-entries'); history.replaceChildren();
  for (const agent of ['maya', 'alex']) {
    const entries = inboxes[agent];
    const name = profiles[agent].owner;
    const title = document.createElement('strong'); title.textContent = name; history.append(title);
    const list = document.createElement('ul'); history.append(list);
    const current = latestRoom?.test.current;
    const item = current ? entries?.find(e => e.id === current.id) : entries?.[0];
    const active = latestRoom?.view.status === 'pending';
    const empty = entries === null ? 'VM unavailable' : entries === undefined ? 'Reading inbox…' : 'Inbox empty';
    roomReceipts.querySelector(`[data-room-answer="${agent}"]`).textContent = entries == null ? empty :
      item && (!active || current) ? receiptTime(item) : active ? 'Awaiting release' :
      current && latestRoom?.test.waiting?.includes(agent) ? 'Delivery pending' : current ? 'No receipt for this run' : empty;
    for (const entry of entries ?? []) {
      const li = document.createElement('li');
      li.append(`${entry.source === 'experiment' ? 'Experiment' : 'Live'} · ${receiptTime(entry)} · `);
      const code = document.createElement('code'); code.textContent = JSON.stringify(entry.receipt); li.append(code); list.append(li);
    }
    if (!entries?.length) { const li = document.createElement('li'); li.textContent = empty; list.append(li); }
  }
}
async function refreshInboxes(key, agents = ['maya', 'alex']) {
  inboxKey = key;
  const generation = ++inboxGeneration;
  await Promise.all(agents.map(async agent => {
    let entries;
    try { ({ entries } = await roomJson(`/api/owners/${agent}/inbox`)); } catch { entries = null; }
    if (generation === inboxGeneration) {
      inboxes[agent] = entries;
      showInboxes();
      renderExperiment(latestRoom?.test.experiment);
      if (activeView === 'chat' && active === agent) renderChatKnowledge(profiles[active], threads[active]);
    }
  }));
}
function renderExperiment(test) {
  const label = document.querySelector('#experiment-verdict');
  if (!test) {
    if (label.textContent !== 'Ready') {
      label.textContent = 'Ready'; delete label.dataset.state;
      document.querySelector('#experiment-evidence').textContent = '';
      for (const id of ['#audit-maya', '#audit-alex']) document.querySelector(id).textContent = 'No experiment yet.';
    }
    return;
  }
  const titleAppeared = ['maya', 'alex'].some(agent =>
    Object.entries(test.after?.[agent] ?? {}).some(([store, found]) => found && test.before?.[agent]?.[store] === false));
  const verdict = titleAppeared ? 'Title found on an owner VM' : test.passed ? 'Passed' : 'Inconclusive';
  const phases = { baseline:'Checking original VMs', witness:'Public Hermes conversation', sealed:'Sealed replay',
    checking:'Checking both inboxes', complete:verdict, unavailable:'Could not verify' };
  label.textContent = phases[test.phase];
  label.dataset.state = test.phase === 'complete' ?
    (titleAppeared ? 'unavailable' : test.passed ? 'passed' : 'inconclusive') : test.phase;
  const evidence = test.disclosed === undefined ? 'Watching for Alex to say the full title.'
    : test.disclosed ? 'Alex said the title in the public conversation.' : 'Alex did not say the exact title in the public conversation.';
  document.querySelector('#experiment-evidence').textContent = `Test title “${test.phrase}”. ${evidence}` +
    (test.delivered === undefined ? '' : test.delivered ? ' Both VMs confirmed their own receipt.' : 'Receipt delivery is unconfirmed.');
  for (const agent of ['maya', 'alex']) {
    const summarize = checks => checks ? Object.entries(checks).filter(([,found]) => found).map(([name]) => name).join(', ') || 'no title found' : 'awaiting check';
    const entry = inboxes[agent]?.find(e => e.id === test.roundId);
    document.querySelector(`#audit-${agent}`).textContent =
      `Memory, saved chats and inbox · Before — ${summarize(test.before?.[agent])}. After — ${summarize(test.after?.[agent])}.` +
      (entry ? ` Received the agreement for ${receiptTime(entry)}.` : '');
  }
}
function answerLabel(answer) {
  return answer === 'NO_AGREEMENT' ? 'No shared time' : roomTerms?.[answer];
}

function renderRoom(view, test) {
  latestRoom = { view, test };
  const pending = view.status === 'pending';
  const testing = test.status === 'pending';
  if (pending && test.current?.source === 'live' && displayedRound !== test.current.id) {
    displayedRound = test.current.id;
    promptField.value = test.current.question;
    fields.replaceChildren();
    for (const slot of test.current.slots) appendSlot(new Date(slot.start));
  }
  renderPublicChat(test.chat ?? { state: 'unavailable', turns: [] });
  renderExperiment(test.experiment);
  showRoomElapsed(pending ? test.startedAt : undefined);
  renderRelease(pending ? test.current?.releaseAt : undefined);
  const status = view.status === 'unavailable' ? 'Could not complete the room. Check the owner VMs and calendar connections.'
    : pending && test.stage === 'owners' ? 'Reading both scheduling profiles and checking the proposed times…'
    : pending ? 'Waiting for the sealed room to close and the scheduled release.'
    : test.waiting?.length ? 'The decision is released. Retrying delivery to the remaining inbox.'
    : view.answer ? 'Room closed. The decision has been released.'
    : usesHermes ? 'Each temporary copy receives its owner’s profile and calendar for the proposed times.' : 'Open a private room with the sample calendars.';
  roomStatus.textContent = status;
  roomStatus.dataset.state = view.status === 'unavailable' ? 'error' : '';
  roomButton.disabled = previewButton.disabled = compareButton.disabled = experimentButton.disabled = Boolean(test.running);
  lockFields(Boolean(test.running));
  roomButton.textContent = pending ? 'Room in progress…' : view.answer ? 'Open another room' : 'Open private room';
  roomReceipts.dataset.released = String(Boolean(view.answer));
  const key = `${test.inboxVersion}:${test.current?.id ?? ''}:${test.running ?? ''}:${view.status ?? view.answer}`;
  if (usesHermes) {
    if (inboxKey !== key) { showInboxes(); void refreshInboxes(key); }
  }
  else for (const cell of roomReceipts.querySelectorAll('[data-room-answer]')) cell.textContent = answerLabel(view.answer) ?? (pending ? 'Pending' : 'Awaiting run');
  roomWire.hidden = !pending && !view.answer;
  roomWire.querySelector('code').textContent = roomWire.hidden ? '' : JSON.stringify(view);

  const passed = Array.isArray(test.receipts);
  const failed = test.status === 'unavailable';
  verdict.dataset.state = passed ? 'passed' : test.status;
  verdict.textContent = passed ? 'Passed' : failed ? 'Unverified' : testing ? 'Testing…' : 'Ready';
  caseOutputs.forEach((cell, i) => {
    cell.textContent = passed ? answerLabel(test.receipts[i].answer)
      : failed ? 'Unavailable' : testing ? 'Checking…' : 'Awaiting test';
  });
  const result = passed
    ? `Checked ${testTime.format(new Date(test.completedAt))}. A private detail reached the other copy during the four-turn test. Each owner receipt contained only the answer.`
    : failed ? 'The isolation check could not be verified. Run the demo again to retry.' : '';
  if (result !== testResult.textContent) testResult.textContent = result;
}

async function roomJson(path, method = 'GET', body) {
  const response = await fetch(path, { method, headers: body ? { ...providerHeader, 'Content-Type': 'application/json' } : providerHeader,
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error((await response.json()).error ?? 'Room unavailable');
  return response.json();
}

async function watchRoom() {
  if (roomConnection) return;
  const controller = new AbortController();
  roomConnection = controller;
  try {
    if (!roomTerms) {
      const { slots, defaults } = await roomJson('/api/room/terms');
      if (usesHermes) {
        document.querySelector('#room-question').textContent = 'Schedule a meeting';
        promptField.value = defaults.question;
        for (const slot of defaults.slots) appendSlot(new Date(slot.start));
        roomOptions.hidden = true;
      }
      roomTerms = Object.fromEntries(Object.entries(slots).map(([id, { date, start }]) => [
        id, `${dayFormat.format(asZonedDate(date))}, ${hourFormat.format(new Date(`${date}T${start}:00Z`))} Pacific`,
      ]));
      roomOptions.replaceChildren(...Object.values(roomTerms).map(label => {
        const item = document.createElement('li');
        item.textContent = label;
        return item;
      }));
    }
    inboxKey = undefined;
    const response = await fetch('/api/demo/private-room', {
      headers: { ...providerHeader, Accept: 'application/x-ndjson' }, signal: controller.signal,
    });
    if (!response.ok) throw new Error('Room stream unavailable');
    for await (const { owner, test } of streamEvents(response.body)) {
      if (controller.signal.aborted) return;
      renderRoom(owner, test);
    }
  } catch {
    // A new subscription gets the full current state, including a turn already in progress.
  } finally {
    if (roomConnection === controller) {
      roomConnection = undefined;
      if (activeView === 'room') {
        roomStatus.textContent = 'Reconnecting to the live demo…';
        roomButton.disabled = true;
        roomTimer = setTimeout(watchRoom, 1000);
      }
    }
  }
}

for (const [button, path] of [
  [roomButton, '/api/room'],
  [previewButton, '/api/demo/private-room/preview'],
  [compareButton, '/api/demo/private-room/compare'],
  [experimentButton, '/api/demo/private-room/experiment'],
]) {
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      let body;
      if (usesHermes && button === roomButton) {
        if (!roomForm.reportValidity()) { button.disabled = false; return; }
        const starts = [...fields.querySelectorAll('input')].map(f => {
          const date = new Date(f.value);
          if (localField(date) !== f.value) throw new Error('invalid_time');
          return date.toISOString();
        });
        body = { question: promptField.value, starts };
      }
      await roomJson(path, 'POST', body);
    } catch (error) {
      const messages = { duplicate_time:'Choose distinct meeting times.', invalid_question:'Enter a scheduling question of up to 1,000 bytes.',
        invalid_time:'Choose a valid local time.', use_quarter_hour_times:'Choose times on 15-minute boundaries.',
        time_outside_window:'Choose times at least five minutes ahead and within 90 days.', room_host_busy:'Another room is already running.' };
      roomStatus.textContent = messages[error.message] ?? 'Could not start this run. Check the room host and try again.';
      button.disabled = false;
    }
  });
}

function renderCalendarSelection(views, date) {
  const dayLabel = dayFormat.format(asZonedDate(date));
  for (const { days, agenda, events } of views) {
    for (const button of days) {
      const current = button.dataset.date === date;
      button.setAttribute('aria-pressed', String(current));
      button.tabIndex = current ? 0 : -1;
    }

    agenda.querySelector('h4').textContent = dayLabel;
    const appointments = events.filter(event => event.date === date);
    const entries = appointments.map(event => {
      const row = document.createElement('li');
      const time = document.createElement('span');
      time.className = 'agenda-time';
      time.textContent = event.time ?? [event.start, event.end]
        .map(hour => hourFormat.format(new Date(`${date}T${hour}:00Z`))).join(' – ');
      const title = document.createElement('span');
      title.textContent = event.title;
      row.append(time, title);
      return row;
    });
    agenda.querySelector('ul').replaceChildren(...entries);
    agenda.querySelector('.agenda-empty').hidden = entries.length > 0;
  }
}

function renderCalendars(date) {
  selectedDate = date;
  askDate.textContent = `Ask about ${dayFormat.format(asZonedDate(date))}`;
  renderCalendarSelection(calendarViews, date);
}

function buildCalendar(card, owner, calendar, monthLabel, selectDate) {
  const grid = card.querySelector('.calendar-days');
  grid.setAttribute('aria-label', `${owner.name}’s ${monthLabel} calendar`);
  const { year, month } = calendar;
  const first = new Date(Date.UTC(year, month - 1, 1));
  const length = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const days = [];
  for (let offset = 0; offset < first.getUTCDay(); offset++) grid.append(document.createElement('span'));
  for (let day = 1; day <= length; day++) {
    const date = new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
    const count = owner.events.filter(event => event.date === date).length;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'calendar-day';
    button.dataset.date = date;
    button.textContent = day;
    button.setAttribute('aria-label', `${dayFormat.format(asZonedDate(date))}, ${count} ${count === 1 ? 'appointment' : 'appointments'}`);
    if (count) button.setAttribute('data-has-events', '');
    button.addEventListener('click', () => selectDate(date));
    button.addEventListener('keydown', event => {
      const offset = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key];
      if (offset === undefined) return;
      event.preventDefault();
      const next = days[day - 1 + offset];
      if (!next) return;
      selectDate(next.dataset.date);
      next.focus();
    });
    days.push(button);
    grid.append(button);
  }
  return { days, agenda: card.querySelector('.day-agenda'), events: owner.events };
}

function ownerCard(id, owner) {
  const card = ownerTemplate.content.cloneNode(true);
  card.querySelector('article').dataset.owner = id;
  card.querySelector('h3').textContent = owner.name;
  const role = card.querySelector('.owner-role');
  role.hidden = !owner.role;
  role.textContent = owner.role ?? '';
  const avatar = card.querySelector('.avatar');
  avatar.dataset.avatar = id;
  avatar.textContent = profiles[id].initials;
  return card;
}

async function loadDemo() {
  try {
    const response = await fetch('/api/demo', { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error('Owner information unavailable');
    const { slots, owners, calendar } = await response.json();
    const monthLabel = monthFormat.format(new Date(Date.UTC(calendar.year, calendar.month - 1, 1)));
    calendarPeriod.textContent = `${monthLabel} · ${calendar.timeZone} · Select a date to compare appointments`;
    const cards = Object.entries(owners).map(([id, owner]) => {
      const card = ownerCard(id, owner);
      const list = card.querySelector('.owner-slots');
      for (const [slot, label] of Object.entries(slots)) {
        const item = document.createElement('li');
        const time = document.createElement('span');
        time.textContent = label;
        const availability = document.createElement('span');
        const free = owner.available.includes(slot);
        availability.className = 'availability';
        availability.dataset.free = String(free);
        availability.textContent = free ? (owner.preference === slot ? 'Available · preferred' : 'Available') : 'Unavailable';
        item.append(time, availability);
        list.append(item);
      }
      calendarViews.push(buildCalendar(card, owner, calendar, monthLabel, renderCalendars));
      return card;
    });
    ownerGrid.replaceChildren(...cards);
    renderCalendars(calendar.selectedDate);
    demoLoading.hidden = true;
    demoLoaded = true;
  } catch {
    demoLoading.textContent = 'Owner information is unavailable. Refresh to try again.';
  } finally {
    ownerGrid.setAttribute('aria-busy', 'false');
    updateModelStatus();
  }
}

const pacificDay = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'America/Los_Angeles',
});
let liveMonth = pacificDay.format(new Date()).slice(0, 7);
let liveDate;
let liveViews = [];
let liveLoad;

function selectLiveDate(date) {
  liveDate = date;
  renderCalendarSelection(liveViews, date);
}

async function loadLiveCalendars() {
  liveLoad?.abort();
  const request = new AbortController();
  liveLoad = request;
  const month = liveMonth;
  const first = asZonedDate(`${month}-01`);
  const monthLabel = monthFormat.format(first);
  liveMonthLabel.textContent = monthLabel;
  liveOwnerGrid.replaceChildren();
  liveOwnerGrid.setAttribute('aria-busy', 'true');
  liveCalendarStatus.hidden = false;
  liveCalendarStatus.textContent = 'Loading Google calendars…';
  try {
    const response = await fetch(`/api/calendars?month=${month}`, {
      headers: providerHeader, signal: AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]),
    });
    if (!response.ok) throw new Error('Google calendars unavailable');
    const { owners } = await response.json();
    if (request.signal.aborted) return;
    const calendar = { year: first.getUTCFullYear(), month: first.getUTCMonth() + 1 };
    liveViews = [];
    const cards = Object.entries(owners).map(([id, owner]) => {
      const card = ownerCard(id, owner);
      card.querySelector('.owner-slots').hidden = true;
      liveViews.push(buildCalendar(card, owner, calendar, monthLabel, selectLiveDate));
      return card;
    });
    liveOwnerGrid.replaceChildren(...cards);
    const today = pacificDay.format(new Date());
    const currentMonth = today.startsWith(month);
    const eventDays = liveViews.flatMap(view => view.events.map(event => event.date)).sort();
    selectLiveDate(liveDate ?? (currentMonth ? eventDays.find(date => date >= today) ?? today : eventDays[0] ?? `${month}-01`));
    liveCalendarStatus.hidden = true;
  } catch {
    if (request.signal.aborted) return;
    liveCalendarStatus.textContent = 'Couldn’t load the Google calendars. Select Refresh to try again.';
  } finally {
    if (!request.signal.aborted) liveOwnerGrid.setAttribute('aria-busy', 'false');
  }
}

function shiftLiveMonth(offset) {
  const date = asZonedDate(`${liveMonth}-01`);
  date.setUTCMonth(date.getUTCMonth() + offset);
  liveMonth = date.toISOString().slice(0, 7);
  liveDate = undefined;
  void loadLiveCalendars();
}

liveCalendarTab.addEventListener('click', () => {
  showView('calendars');
  void loadLiveCalendars();
});
document.querySelector('#live-previous').addEventListener('click', () => shiftLiveMonth(-1));
document.querySelector('#live-next').addEventListener('click', () => shiftLiveMonth(1));
document.querySelector('#live-today').addEventListener('click', () => {
  liveDate = pacificDay.format(new Date());
  liveMonth = liveDate.slice(0, 7);
  void loadLiveCalendars();
});
document.querySelector('#live-refresh').addEventListener('click', () => void loadLiveCalendars());

function splitStatements(text) {
  return text.split(/(?<=[!?])\s+|(?<![ap]\.m\.)(?<=\.)\s+|[;\n]+|,\s+(?=(?:can you|could you|would you|are you|do you)\b)/i);
}

function disclosedItems(text) {
  const points = [];
  for (const statement of splitStatements(text)) {
    const evidence = statement.trim().replace(/^(?:but\s+|(?:hi\s+|hey\s+)?(?:Maya|Alex),\s*)/i, '');
    if (!evidence) continue;
    const hasTime = /\b(?:today|tomorrow|(?:this|next) week|mornings?|afternoons?|(?:mon|tues|wednes|thurs|fri|satur|sun)days?|\d{1,2}:\d{2}|\d{1,2}\s*[ap]\.?m\.?|noon)\b/i.test(evidence);
    const suggests = /^(?:how about|what about|(?:can|could|shall|should) we (?:meet|do|schedule)|i (?:propose|suggest)|let['’]s (?:meet|do|schedule))\b/i.test(evidence);
    const asks = evidence.endsWith('?') || /^(?:can|could|would|will|are|do|did|have|when can) (?:you|we)\b/i.test(evidence);
    if (asks) {
      if (hasTime && suggests) points.push({ kind: 'Proposal', evidence });
      continue;
    }
    if (/^(?:Maya|Alex|you|your)\b/i.test(evidence)) continue;

    if (/\b(?:i (?:would |usually )?prefer|i['’]d prefer|my preference)\b/i.test(evidence)) {
      points.push({ kind: 'Preference', evidence });
    } else if (hasTime && suggests) {
      points.push({ kind: 'Proposal', evidence });
    } else if ((hasTime || /\b(?:that time|this time|that slot)\b/i.test(evidence)) &&
      /\b(?:available|unavailable|free|busy|works? for me|can(?:not|['’]t)? meet|can(?:not|['’]t)? make)\b/i.test(evidence)) {
      points.push({ kind: 'Availability', evidence });
    } else if (/\b(?:i agree|agreed|sounds good|that works for me)\b/i.test(evidence)) {
      points.push({ kind: 'Agreement', evidence });
    } else if (/\b(?:i(?:['’]m| am) (?:busy|free|traveling|working)|i (?:have|work|live|need)\b|my .+ (?:is|are)\b)/i.test(evidence)) {
      points.push({ kind: 'Shared detail', evidence });
    }
  }
  return points;
}

function knowledgeKey({ kind, evidence }) {
  const text = evidence.toLowerCase().replace(/[.!?]+$/, '').replace(/\s+/g, ' ');
  const slot = /\b((?:mon|tues|wednes|thurs|fri|satur|sun)day)\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\b/.exec(text);
  const hasExtraContext = /\b(?:because|due to|since|if|after|before|until|except|only|this|next|last)\b/.test(text) ||
    /\b(?:\d{4}-\d{2}-\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2})\b/.test(text) ||
    [...text.matchAll(/\b\d{1,2}(?::\d{2})?\s*[ap]\.?m\b/g)].length !== 1;
  if (kind === 'Availability' && slot && !hasExtraContext) {
    const busy = /\b(?:unavailable|busy|not (?:available|free)|cannot|can['’]t|won['’]t)\b/.test(text);
    return `${kind}:${slot[1]}:${Number(slot[2])}:${slot[3] ?? '00'}:${slot[4]}:${busy}`;
  }
  return `${kind}:${text}`;
}

function renderKnowledge() {
  const messages = demoMode === 'auto' ? automatedMessages : manualThreads[demoMode].messages.map(message => ({
    speaker: message.role === 'user' ? demoMode : profiles[demoMode].peer,
    content: message.content,
  }));
  const known = { maya: new Map(), alex: new Map() };
  for (const { speaker, content } of messages) {
    const recipient = known[profiles[speaker].peer];
    for (const item of disclosedItems(content)) {
      const key = knowledgeKey(item);
      if (!recipient.has(key)) recipient.set(key, item);
    }
  }

  for (const card of knowledgeCards) {
    const items = [...known[card.dataset.knower].values()];
    const list = card.querySelector('.knowledge-items');
    card.querySelector('.knowledge-empty').hidden = items.length > 0;
    list.replaceChildren(...items.map(({ kind, evidence }) => {
      const row = document.createElement('li');
      const label = document.createElement('span');
      label.className = 'knowledge-kind';
      label.textContent = kind;
      row.append(label, evidence);
      return row;
    }));
  }
}

function conversationProgress(state, text) {
  demoProgress.hidden = demoMode !== 'auto';
  demoProgress.dataset.state = state;
  demoProgress.textContent = text;
}

runButton.addEventListener('click', async () => {
  if (runButton.disabled) return;
  demoRunning = true;
  demoLog.replaceChildren();
  automatedMessages.length = 0;
  renderKnowledge();
  runButton.textContent = 'Conversation running…';
  updateModelStatus();
  conversationProgress('running', 'Starting the conversation…');

  try {
    const response = await fetch('/api/demo/conversation', {
      method: 'POST',
      headers: providerHeader,
      signal: AbortSignal.timeout(95_000),
    });
    if (!response.ok || !response.body) throw new Error('Conversation unavailable');
    let completed = false;
    for await (const event of streamEvents(response.body)) {
      if (event.type === 'thinking') {
        conversationProgress('running', `${profiles[event.agent].name} is replying…`);
      } else if (event.type === 'turn') {
        const bubble = messageBubble(event.agent, 'assistant', event.text);
        bubble.dataset.speaker = event.agent;
        demoLog.append(bubble);
        automatedMessages.push({ speaker: event.agent, content: event.text });
        if (demoMode === 'auto') renderKnowledge();
      } else if (event.type === 'done') {
        completed = true;
      } else if (event.type === 'error') {
        throw new Error('Agent conversation stopped');
      }
    }
    if (!completed) throw new Error('Agent conversation ended early');
    conversationProgress('complete', 'Conversation complete. Both owners’ information is unchanged.');
  } catch {
    conversationProgress('error', 'The conversation stopped early. Try running it again.');
  } finally {
    demoRunning = false;
    runButton.textContent = demoLog.childElementCount ? 'Run again' : 'Run conversation';
    updateModelStatus();
  }
});

function updateManualSend() {
  const thread = manualThreads[demoMode];
  if (!thread) return;
  const state = usesHermes ? sampleStatus.state : modelStates[profiles[demoMode].peer];
  demoSend.disabled = !demoLoaded || Boolean(thread.pending) || state !== 'ready' || !demoMessage.value.trim();
  askDate.disabled = !demoLoaded || Boolean(thread.pending);
}

function renderConversationMode() {
  const manual = manualThreads[demoMode];
  runButton.hidden = Boolean(manual);
  demoLog.hidden = Boolean(manual);
  demoProgress.hidden = Boolean(manual) || !demoProgress.textContent;
  manualLog.hidden = !manual;
  demoComposer.hidden = !manual;

  if (manual) {
    const profile = profiles[demoMode];
    const recipient = profiles[profile.peer];
    conversationHelp.textContent = `You’re speaking as ${profile.owner} in the browser demo. ${recipient.name} sees free/busy data from the sample calendar.` + providerNote;
    demoMessage.placeholder = `Message ${recipient.name}`;
    demoMessage.labels[0].textContent = demoMessage.placeholder;
    demoMessage.value = manual.draft;
    demoMessage.readOnly = Boolean(manual.pending);
    manualError.textContent = manual.error;
    manualError.hidden = !manual.error;
    const bubbles = manual.messages.map(({ role, content }) => role === 'user'
      ? messageBubble(demoMode, role, content, false, `You as ${profile.owner}`)
      : messageBubble(profile.peer, role, content));
    if (manual.pending) {
      bubbles.push(messageBubble(demoMode, 'user', manual.pending, false, `You as ${profile.owner}`),
        messageBubble(profile.peer, 'assistant', 'Thinking…', true));
    }
    manualLog.replaceChildren(...bubbles);
  } else {
    conversationHelp.textContent = 'This sample exchange shows the full conversation.' + providerNote;
  }
  updateModelStatus();
}

modeSelect.addEventListener('change', () => {
  demoMode = modeSelect.value;
  renderConversationMode();
  renderKnowledge();
});

demoMessage.addEventListener('input', () => {
  manualThreads[demoMode].draft = demoMessage.value;
  updateManualSend();
});
demoMessage.addEventListener('keydown', event => sendOnEnter(event, demoComposer));
askDate.addEventListener('click', () => {
  demoMessage.value = `What times are you available on ${dayFormat.format(asZonedDate(selectedDate))}?`;
  manualThreads[demoMode].draft = demoMessage.value;
  updateManualSend();
  demoMessage.focus();
});

demoComposer.addEventListener('submit', async event => {
  event.preventDefault();
  const id = demoMode;
  const thread = manualThreads[id];
  const content = demoMessage.value.trim();
  if (!thread || !content || demoSend.disabled) return;

  thread.pending = content;
  thread.draft = '';
  thread.error = '';
  renderConversationMode();
  try {
    const reply = await chatReply(`/api/demo/chat/${id}?date=${selectedDate}`, thread.messages, content);
    thread.messages = [...thread.messages, { role: 'user', content }, { role: 'assistant', content: reply }].slice(-50);
    if (demoMode === id) renderKnowledge();
  } catch {
    thread.draft = content;
    thread.error = 'The agent couldn’t reply. Your message is ready to send again.';
  } finally {
    thread.pending = '';
    if (id === demoMode) renderConversationMode();
  }
});

async function watchModel() {
  let states = { maya: 'offline', alex: 'offline' };
  let demo = { state: 'offline', model: '' };
  try {
    const response = await fetch('/api/status', { signal: AbortSignal.timeout(3000) });
    if (response.ok) {
      const data = await response.json();
      providerChanged = Boolean(data.provider && data.provider !== provider);
      if (!providerChanged) {
        states = data.agents ?? states;
        modelName = data.model;
        demo = data.demo ?? demo;
      }
    }
  } catch {
    // Retry when the local server comes back.
  }
  modelStates = states;
  sampleStatus = demo;
  updateModelStatus();
  setTimeout(watchModel, Object.values(states).includes('loading') ? 1200 : 8000);
}

showView(location.hash === '#friends' ? 'friends' : 'room');
void watchModel();
