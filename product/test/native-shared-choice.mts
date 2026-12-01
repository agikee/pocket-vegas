// Native hosts for native-shared-choice.py. All model responses are scripted on loopback.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const [codex, claude] = process.argv.slice(2).map(JSON.parse);
const rehearsingRollback = process.env.PV_TEST_REHEARSE_ROLLBACK === '1';

async function stagingCheckpoint(request, confirmation) {
  const control = createInterface({input: process.stdin});
  try {
    const next = once(control, 'line', {signal: AbortSignal.timeout(90_000)});
    console.log(request);
    assert.deepEqual(await next, [confirmation]);
  } finally { control.close(); }
}

const envFor = home => ({ PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: home });

async function codexHost() {
  const child = spawn('codex', ['app-server', '--listen', 'stdio://'], {
    cwd: codex.home, env: { ...envFor(codex.home), CODEX_HOME: codex.home }, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const closed = once(child, 'close');
  const pending = new Map();
  let seq = 0;
  const write = obj => child.stdin.write(JSON.stringify(obj) + '\n');
  createInterface({ input: child.stdout }).on('line', line => {
    const msg = JSON.parse(line);
    if (pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  child.once('exit', () => {
    for (const finish of pending.values()) finish({error: 'Codex terminated'});
    pending.clear();
  });
  const close = async () => { child.stdin.end(); child.kill(); await closed; };
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timeout = setTimeout(() => { pending.delete(id); reject(Error(`Codex timed out on ${method}`)); }, 30_000);
    pending.set(id, msg => {
      clearTimeout(timeout);
      if (msg.error) reject(Error(`Codex ${method}: ${JSON.stringify(msg.error)}`));
      else resolve(msg.result);
    });
    write({id, method, params});
  });
  try {
    await rpc('initialize', {clientInfo: {name: 'pv_shared_choice_check', version: '1.0'}, capabilities: {experimentalApi: true}});
    write({method: 'initialized', params: {}});
    const chat = async () => {
      const {thread} = await rpc('thread/start', {cwd: codex.home, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never'});
      return async (tool, args = {}) => {
        const r = await rpc('mcpServer/tool/call', {threadId: thread.id, server: codex.name, tool, arguments: args});
        assert.ok(!r.isError, `Codex ${tool}: ${JSON.stringify(r.content)}`);
        return JSON.parse(r.content[0].text);
      };
    };
    return {chat, close};
  } catch (err) { await close(); throw err; }
}

// Claude Code starts a new native process for each call. --resume reopens the original chat on disk.
function claudeChat() {
  const session = randomUUID();
  let started = false;
  return async (prompt, tool, args = {}) => {
    const qualified = `mcp__${claude.name}__${tool}`;
    const useId = 'toolu_' + randomUUID().replaceAll('-', '');
    let dispatched = false, result, error;
    const server = createServer(async (req, res) => {
      try {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        const input = JSON.parse(Buffer.concat(chunks));
        if (req.url.includes('count_tokens')) { res.setHeader('Content-Type', 'application/json'); res.end('{"input_tokens":20}'); return; }
        const content = input.messages.flatMap(m => Array.isArray(m.content) ? m.content : [{type: 'text', text: m.content}]);
        const reply = content.find(p => p.type === 'tool_result' && p.tool_use_id === useId);
        if (reply) {
          const body = Array.isArray(reply.content) ? reply.content.find(p => p.type === 'text').text : reply.content;
          assert.ok(!reply.is_error, `Claude ${tool}: ${body}`);
          result = JSON.parse(body);
        }
        const sendTool = !dispatched && content.some(p => p.type === 'text' && p.text.trim() === prompt) && input.tools?.some(t => t.name === qualified);
        if (sendTool) dispatched = true;
        const block = sendTool ? {type: 'tool_use', id: useId, name: qualified, input: args} : {type: 'text', text: 'Done.'};
        const msg = {id: 'msg_test', type: 'message', role: 'assistant', model: input.model,
          content: [block], stop_reason: sendTool ? 'tool_use' : 'end_turn', stop_sequence: null, usage: {input_tokens: 16, output_tokens: 6}};
        if (!input.stream) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(msg)); return; }
        res.writeHead(200, {'Content-Type': 'text/event-stream'});
        const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({type, ...data})}\n\n`);
        event('message_start', {message: {...msg, content: [], stop_reason: null}});
        event('content_block_start', {index: 0, content_block: sendTool ? {...block, input: {}} : {type: 'text', text: ''}});
        event('content_block_delta', {index: 0, delta: sendTool ? {type: 'input_json_delta', partial_json: JSON.stringify(args)} : {type: 'text_delta', text: block.text}});
        event('content_block_stop', {index: 0});
        event('message_delta', {delta: {stop_reason: msg.stop_reason, stop_sequence: null}, usage: {output_tokens: 6}});
        event('message_stop', {}); res.end();
      } catch (err) { error = err; res.writeHead(400); res.end(); }
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      await exec('claude', ['-p', prompt, '--model', 'sonnet', '--output-format', 'json', started ? '--resume' : '--session-id', session,
        '--tools', '', '--allowedTools', qualified], {cwd: claude.home, timeout: 45_000,
        env: {...envFor(claude.home), CLAUDE_CONFIG_DIR: claude.home + '/.claude',
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: 'loopback-fixture',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', ENABLE_TOOL_SEARCH: 'false'}});
      if (error) throw error;
      assert.ok(dispatched && result !== undefined, `Claude failed to execute ${tool} and return its result`);
      started = true;
      return result;
    } finally { server.closeAllConnections(); await new Promise(r => server.close(r)); }
  };
}

const alice = await codexHost();
try {
  const dinner = await alice.chat();
  const books = await alice.chat();
  const outsider = await alice.chat();
  const robin = claudeChat();
  const otherRobinChat = claudeChat();
  assert.ok((await dinner('connection_status')).id);
  assert.ok((await robin('Is my PocketVegas account connected?', 'connection_status')).id);
  const person = '@robin_native';
  const options = ['Thai', 'Sushi', 'Tacos'];
  const otherOptions = ['Bookshop', 'Museum'];
  const reasons = 'my private clinic visit is nearby';
  const hiddenFrom = (value, labels) => {
    for (const label of labels) assert.ok(!JSON.stringify(value).includes(label), `Unexpected disclosure: ${label}`);
  };
  const designated = await robin('Use this chat for choices from Alice.', 'receive_choices', {person: '@alice_native'});
  assert.equal(designated.status, 'receiving');
  const sent = await dinner('propose_choice', {person, choices: options});
  assert.equal(sent.status, 'pending');
  assert.deepEqual(sent.choices, options);
  console.log('Codex sent the ordered shortlist to the selected friend.');

  const other = await books('propose_choice', {person, choices: otherOptions});
  assert.equal(other.status, 'pending');
  const unrelated = await outsider('choice_status');
  assert.equal(unrelated.status, 'none');
  hiddenFrom(unrelated, [...options, ...otherOptions]);
  assert.deepEqual((await dinner('choice_status')).choices, options);
  assert.deepEqual((await books('choice_status')).choices, otherOptions);
  const cancelled = await books('cancel_choice');
  assert.equal(cancelled.status, 'withdrawn');
  console.log('Two native Codex chats kept their choices separate. The second cancelled while Claude was offline.');

  const otherAttempt = await otherRobinChat('Receive choices from Alice in this chat.', 'receive_choices', {person: '@alice_native'});
  assert.equal(otherAttempt.status, 'none');
  hiddenFrom(otherAttempt, [...options, ...otherOptions]);
  const offered = await robin('What did Alice send me?', 'choice_status');
  assert.deepEqual(offered.choices, options);
  assert.equal(JSON.stringify(offered).includes(otherOptions[0]), false);
  const answer = await robin(`Sushi works for me because ${reasons}.`, 'answer_choice', {accepted: ['Sushi']});
  assert.ok(['approved', 'agreed'].includes(answer.status), JSON.stringify(answer));
  if (rehearsingRollback) {
    assert.equal(answer.status, 'approved');
    await stagingCheckpoint('CHECK_UNRELEASED_OFFER', 'CONTINUE');
  }
  const scopeCheck = await otherRobinChat('What did we decide?', 'choice_status');
  assert.equal(scopeCheck.status, 'none');
  hiddenFrom(scopeCheck, [...options, ...otherOptions, reasons]);
  const deadline = Date.now() + 65_000;
  let result;
  do {
    result = await dinner('choice_status');
    if (result.status === 'agreed') break;
    await delay(500);
  } while (Date.now() < deadline);
  assert.equal(result.status, 'agreed');
  assert.equal(result.choice, 'Sushi');
  hiddenFrom(result, [reasons]);
  const resumed = await robin('What did we decide?', 'choice_status');
  assert.equal(resumed.status, 'agreed');
  assert.equal(resumed.choice, result.choice);
  assert.deepEqual(await dinner('choice_status'), result);
  assert.equal((await books('choice_status')).status, 'withdrawn');
  assert.equal((await outsider('choice_status')).status, 'none');
  const aliceReceipts = await dinner('receipts');
  const robinReceipts = await robin('Show my receipts in this chat.', 'receipts');
  for (const rows of [aliceReceipts, robinReceipts]) {
    assert.equal(rows.length, 1);
    assert.deepEqual(Object.keys(rows[0]).sort(), ['friend', 'id', 'option', 'outcome', 'proposal']);
    assert.equal(rows[0].option, 2);
    assert.equal(rows[0].outcome, 'agreed');
  }
  assert.equal(aliceReceipts[0].id, robinReceipts[0].id);
  assert.equal(aliceReceipts[0].proposal, robinReceipts[0].proposal);
  assert.deepEqual(await outsider('receipts'), []);
  assert.deepEqual(await otherRobinChat('Are there any receipts in this chat?', 'receipts'), []);
  console.log('Both original chats named Sushi and recovered one matching receipt. Unrelated chats had zero receipts.');

  // The staging driver switches binaries while these original native sessions are closed or idle.
  if (rehearsingRollback) {
    await stagingCheckpoint('READY_FOR_BINARY_ROLLBACK', 'ROLLED_BACK');
    assert.deepEqual(await dinner('receipts'), aliceReceipts);
    assert.deepEqual(await robin('Read my receipt after the upgrade rehearsal.', 'receipts'), robinReceipts);
    assert.deepEqual(await outsider('receipts'), []);
    assert.deepEqual(await otherRobinChat('Read receipts in this chat after rollback.', 'receipts'), []);
    console.log('After rollback, original native chats read their prior receipts and unrelated chats stayed empty.');
  }
} finally { await alice.close(); }
