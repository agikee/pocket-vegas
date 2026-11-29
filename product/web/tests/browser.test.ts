import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import { binPath, issueSignupInvite, linkConnectorDevice, spawnPocketVegas, startStack } from './harness.ts';

async function register(page: Page, origin: string, name: string): Promise<{ email: string; password: string }> {
  const email = `${randomUUID()}@example.invalid`;
  const password = randomUUID();
  await page.goto(origin);
  await page.locator('.landing-primary').click();
  await page.getByLabel('Your name', { exact: true }).fill(name);
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByLabel('Public handle', { exact: true }).fill('owner_' + randomUUID().slice(0, 8));
  await page.getByRole('checkbox', { name: /I agree to the Terms of Service/ }).check();
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByRole('heading', { name: name.split(' ')[0] + '’s desk' }).waitFor();
  return { email, password };
}

class SimpleMcpStdio {
  private proc: ReturnType<typeof spawnPocketVegas>;
  private pending = new Map<number, (v: Record<string, unknown>) => void>();
  private nextId = 1;

  constructor(agentFile: string) {
    this.proc = spawnPocketVegas(['mcp'], { PV_AGENT_FILE: agentFile });
    const rl = createInterface({ input: this.proc.stdout! });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line) as Record<string, unknown>;
      const id = msg.id;
      if (typeof id === 'number') {
        const resolver = this.pending.get(id);
        if (resolver) {
          this.pending.delete(id);
          resolver(msg);
        }
      }
    });
  }

  async request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const promise = new Promise<Record<string, unknown>>((resolve) => {
      this.pending.set(id, resolve);
    });
    this.proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return await promise;
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const resp = await this.request('tools/call', { name, arguments: args });
    const result = resp.result as { content: Array<{ text: string }> };
    return JSON.parse(result.content[0]!.text);
  }

  close(): void {
    this.proc.kill();
  }
}

test('landing walkthrough, two owners, native connector pairing, commands, delegate profiles, and mobile layout', async (t) => {
  const stack = await startStack(t);
  const browser = await chromium.launch({
    channel: process.env.PV_CHROME_CHANNEL || 'chrome',
    headless: true,
  });
  t.after(() => browser.close());

  const one = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const two = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const a = await one.newPage();
  const b = await two.newPage();

  // Verify landing page sandbox walkthrough and chapters work cleanly with zero JS console errors
  const pageErrors: string[] = [];
  a.on('pageerror', (err) => pageErrors.push(err.message));
  await a.goto(stack.origin);
  await a.getByRole('heading', { name: /Privacy is essential/ }).waitFor();
  await a.getByRole('heading', { name: 'First decision and permissions' }).waitFor();
  await a.getByRole('heading', { name: 'Can I use my agent?' }).waitFor();
  await a.getByRole('heading', { name: 'Privacy and processing' }).waitFor();
  const desktopOverflow = await a.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  assert.equal(desktopOverflow, false, 'Landing page must not overflow horizontally at 1440px');
  if (process.env.PV_CAPTURE_SCREENSHOT_DIR) {
    await a.screenshot({
      path: join(process.env.PV_CAPTURE_SCREENSHOT_DIR, 'landing-1440.png'),
      fullPage: true,
    });
  }
  await a.getByRole('button', { name: 'Both receipts' }).click();
  await a.getByText('Room closed · Dialogue discarded').waitFor();
  await a.getByRole('button', { name: 'Next room', exact: true }).click();
  await a.getByText('prior messages', { exact: true }).waitFor();

  // Check 320px narrow phone landing layout for zero horizontal overflow
  await b.setViewportSize({ width: 320, height: 680 });
  await b.goto(stack.origin);
  await b.getByRole('heading', { name: /Privacy is essential/ }).waitFor();
  const phoneOverflow = await b.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  assert.equal(phoneOverflow, false, 'Landing page must not overflow horizontally at 320px');
  if (process.env.PV_CAPTURE_SCREENSHOT_DIR) {
    await b.screenshot({
      path: join(process.env.PV_CAPTURE_SCREENSHOT_DIR, 'landing-320.png'),
      fullPage: true,
    });
  }
  await b.setViewportSize({ width: 390, height: 844 });

  // Verify HTTP HEAD support on connector download & static assets
  const headConn = await fetch(stack.origin + '/connect/pocketvegas', { method: 'HEAD' });
  assert.equal(headConn.status, 200);
  assert.ok(Number(headConn.headers.get('content-length')) > 0);
  assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join('; ')}`);

  // Register two owners (desktop + phone viewport)
  await register(a, stack.origin, 'Aster Rhodes');
  await register(b, stack.origin, 'Robin Vale');

  // Connect as friends via share code
  await a.locator('nav').getByText('Friends').click();
  await b.locator('nav').getByText('Friends').click();
  const code = (await b.locator('.share-code').textContent()) ?? '';
  await a.getByLabel('Their PocketVegas handle or their share code').fill(code);
  await a.getByRole('button', { name: 'Send request' }).click();
  await a.getByText('Waiting for their reply').waitFor();
  await b.reload();
  await b.getByRole('button', { name: 'Accept', exact: true }).click();
  await b.getByRole('link', { name: 'Edit' }).waitFor();
  await a.reload();
  await a.getByRole('link', { name: 'Edit' }).waitFor();

  // Link a Codex agent and verify delegation UI & pairing code renewal
  await a.locator('nav').getByText('Agents').click();
  await a.getByRole('link', { name: 'Link an agent', exact: true }).first().click();
  await a.getByLabel('Agent name').fill('Cedar');
  await a.getByLabel('Manage friends and inspect permissions').check();
  await a.getByLabel('Manage permissions for one friend').check();
  await a.locator('summary').click();
  await a.getByRole('button', { name: 'Create pairing code' }).click();
  assert.equal(
    await a.locator('select[name=target]').evaluate((el) => el === document.activeElement),
    true,
  );
  await a.getByLabel('Friend', { exact: true }).selectOption({ label: 'Robin Vale' });
  await a.getByLabel('Request invitations', { exact: true }).check();

  // Switching to Muse hides delegate profile editing, switching back resets it unchecked
  const changeDetails = a.getByLabel('Change which details my delegate can use');
  assert.equal(await changeDetails.isChecked(), false);
  await changeDetails.check();
  await a.getByLabel('Agent app').selectOption('muse');
  assert.equal(await changeDetails.isVisible(), false);
  await a.getByLabel('Agent app').selectOption('codex');
  assert.equal(await changeDetails.isChecked(), false);

  await a.getByRole('button', { name: 'Create pairing code' }).click();
  const oldCode = await a.getByLabel('One-time pairing code').inputValue();
  await a.getByRole('button', { name: 'Close dialog' }).click();
  await a.getByRole('link', { name: 'Manage', exact: true }).click();
  await a.getByRole('button', { name: 'Get a new pairing code' }).click();
  await a.getByRole('dialog').waitFor();

  // Renewing invalidated old pairing code
  const rejected = await fetch(`${stack.origin}/api/v1/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: oldCode }),
  });
  assert.equal(rejected.status, 401);

  // Pair real native Rust pocketvegas connector!
  const secret = await a.getByLabel('One-time pairing code').inputValue();
  const agentFile = join(stack.dir, 'connector', 'cedar.json');
  await linkConnectorDevice(stack.origin, secret, agentFile);
  await a.getByRole('button', { name: 'Check connection' }).click();

  // Start native `pocketvegas serve` + MCP stdio client
  const serveProc = spawnPocketVegas(['serve'], { PV_AGENT_FILE: agentFile });
  t.after(() => serveProc.kill());

  const mcp = new SimpleMcpStdio(agentFile);
  t.after(() => mcp.close());
  await mcp.request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'playwright-test', version: '1.0' },
  });
  const listRes = (await mcp.callTool('friends')) as Array<{ peer: { name: string }; outgoing: { invite: boolean } }>;
  assert.equal(listRes[0]!.peer.name, 'Robin Vale');
  const identity = (await mcp.callTool('connection_status')) as { id: string; name: string };
  assert.equal(identity.name, 'Cedar');

  // Console verifies connection and exposes native binary download + setup command
  await a.locator('nav a[href="#agents"]').click();
  await a.getByRole('link', { name: 'Manage', exact: true }).click();
  await a.getByRole('heading', { name: 'Connection verified' }).waitFor();
  assert.match(
    await a.locator('.connection-panel').innerText(),
    /check its identity, manage friends, and change the invitation permission you delegated/,
  );
  await a.getByText('Update connector', { exact: true }).click();
  const update = a.locator('details[open]').filter({ hasText: 'Update connector' });
  const download = update.getByRole('link', { name: 'Download setup file' });
  assert.equal(await download.getAttribute('href'), '/connect/pocketvegas');
  assert.equal(await download.getAttribute('download'), 'pocketvegas');
  const dlResp = await fetch(`${stack.origin}/connect/pocketvegas`);
  assert.equal(dlResp.status, 200);
  const command = (await update.locator('#setup-command').textContent()) ?? '';
  assert.ok(command.endsWith(` setup codex ${stack.origin} ${identity.id}`));
  assert.equal(command.includes(secret), false);

  // Send command from Agent controls -> processed by native `pocketvegas serve`!
  await a.locator('nav').getByText('Requests').click();
  await a.getByRole('link', { name: 'Agent controls' }).click();
  await a.getByLabel('Action', { exact: true }).selectOption('allow');
  await a.getByLabel('Friend', { exact: true }).selectOption({ label: 'Robin Vale' });
  await a.getByRole('button', { name: 'Send to my agent' }).click();
  await a.getByText('Robin Vale can now send you requests.', { exact: false }).waitFor({ timeout: 10000 });

  // Verify permission updated in Friends UI, then toggle off and check MCP reflects it
  await a.locator('nav').getByText('Friends').click();
  await a.getByRole('link', { name: 'Edit' }).click();
  assert.equal(await a.getByLabel('Allow Robin Vale to send me requests').isChecked(), true);
  await a.getByLabel('Allow Robin Vale to send me requests').uncheck();
  await a.getByRole('button', { name: 'Save permissions' }).click();
  await a.getByText('Sharing permissions saved.').waitFor();
  const afterToggle = (await mcp.callTool('friends')) as Array<{ outgoing: { invite: boolean } }>;
  assert.equal(afterToggle[0]!.outgoing.invite, false);

  // Edit delegate profile fields in Friends -> Edit
  await a.getByText('Add a field by name').click();
  await a.getByLabel('Field name').fill('cuisine');
  await a.getByRole('button', { name: 'Add field' }).click();
  await a.getByRole('button', { name: 'Save delegate profile' }).click();
  await a.getByText('Delegate profile saved.').waitFor();

  // Verify mobile phone layout has zero horizontal overflow
  await b.locator('nav').getByText('Settings').click();
  await b.getByLabel('Keep external processing off').check();
  await b.getByRole('button', { name: 'Save preference' }).click();
  await b.getByText('Processing preference saved.').waitFor();
  assert.equal(await b.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.equal(pageErrors.length, 0, `Page errors occurred: ${pageErrors.join('; ')}`);
  void binPath;
});

test('onboarding pilot mode enforces signup invitation and hides Requests nav', async (t) => {
  const stack = await startStack(t, { mode: 'onboarding', requireInvite: true });
  const invite = issueSignupInvite(stack);
  const browser = await chromium.launch({
    channel: process.env.PV_CHROME_CHANNEL || 'chrome',
    headless: true,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

  await page.goto(stack.origin);
  await page.getByRole('link', { name: 'Use an invitation' }).click();
  await page.getByLabel('Your name', { exact: true }).fill('Pilot Owner');
  await page.getByLabel('Email', { exact: true }).fill(`${randomUUID()}@example.invalid`);
  await page.getByLabel('Public handle', { exact: true }).fill('pilot_' + randomUUID().slice(0, 8));
  await page.getByLabel('Password', { exact: true }).fill(randomUUID());
  await page.getByLabel('Invitation code', { exact: true }).fill(invite);
  await page.getByRole('checkbox', { name: /I agree to the Terms of Service/ }).check();
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByRole('heading', { name: 'Pilot’s desk' }).waitFor();
  assert.equal(await page.locator('nav a[href="#requests"]').isHidden(), true);
});
