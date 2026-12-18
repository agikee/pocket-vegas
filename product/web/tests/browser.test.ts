import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import type { Page } from 'playwright';
import { pairingBody } from '../src/onboarding.ts';
import { formatReceiptJson, formatReceiptText } from '../src/requests.ts';
import { agentsPage, friendPromptStarter, incomingFriendStrip } from '../src/views.ts';
import { binPath, issueSignupInvite, launchBrowser, linkConnectorDevice, spawnPocketVegas, startStack } from './harness.ts';

async function assertDesignInvariants(page: Page, label: string, scope = 'main'): Promise<void> {
  const result = await page.evaluate((sel) => {
    const root = document.querySelector(sel) ?? document.body;
    const minViolations: Array<{ tag: string; cls: string; size: number; text: string }> = [];
    const emDashHits: string[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const txt = (node.textContent ?? '').trim();
      if (!txt) continue;
      const el = node.parentElement;
      if (!el) continue;
      if (el.closest('[hidden], .sr-only, .icons, script, style')) continue;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      const size = Number.parseFloat(style.fontSize);
      if (size < 13) {
        minViolations.push({
          tag: el.tagName.toLowerCase(),
          cls: el.className.toString().slice(0, 40),
          size,
          text: txt.slice(0, 40),
        });
      }
      if (txt.includes('—') && !el.classList.contains('matrix-dash')) {
        emDashHits.push(txt.slice(0, 80));
      }
    }
    return {
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      minViolations,
      emDashHits,
    };
  }, scope);
  assert.equal(result.overflow, false, `Horizontal overflow on ${label}`);
  assert.deepEqual(result.minViolations, [], `Sub-13px text found on ${label}`);
  assert.deepEqual(result.emDashHits, [], `Em-dash found in customer copy on ${label}`);
}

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

  constructor(agentFile: string, dedicatedChat = false) {
    this.proc = spawnPocketVegas(
      dedicatedChat ? ['chat-mcp', agentFile] : ['mcp'],
      dedicatedChat ? {} : { PV_AGENT_FILE: agentFile },
    );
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
  const browser = await launchBrowser(t);

  const one = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const two = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const a = await one.newPage();
  const b = await two.newPage();

  // Verify landing page sandbox walkthrough and chapters work cleanly with zero JS console errors
  const pageErrors: string[] = [];
  a.on('pageerror', (err) => pageErrors.push(err.message));
  await a.goto(stack.origin);
  await a.getByRole('heading', { name: /Privacy is essential/ }).waitFor();
  await a.getByRole('heading', { name: 'How a private decision works' }).waitFor();
  await a.getByRole('heading', { name: 'Works with your agents' }).waitFor();
  await a.getByRole('heading', { name: 'Security and privacy' }).waitFor();
  assert.equal(await a.locator('.landing-nav a').count(), 3);
  assert.equal(await a.locator('main.landing code:not(.landing-qa code)').count(), 0, 'Marketing prose must not scatter inline <code> boxes');
  await assertDesignInvariants(a, 'landing-1440');
  const landingChecks = await a.evaluate(() => {
    const header = document.querySelector<HTMLElement>('.topbar');
    const setup = document.querySelector<HTMLElement>('#landing-setup');
    const heroCtas = document.querySelectorAll('.landing-hero .landing-primary').length;
    const heroLinks = document.querySelectorAll('.landing-hero .landing-actions a').length;
    const words = (setup?.textContent ?? '').trim().split(/\s+/).filter(Boolean).length;
    return {
      borderBottom: header ? getComputedStyle(header).borderBottomWidth : '',
      words,
      heroCtas,
      heroLinks,
    };
  });
  assert.equal(landingChecks.borderBottom, '0px', 'Landing header must be borderless');
  assert.ok(landingChecks.words > 0 && landingChecks.words <= 25, `Hero copy exceeded 25 words: ${landingChecks.words}`);
  assert.equal(landingChecks.heroCtas, 1, 'Hero must have exactly one primary CTA');
  assert.equal(landingChecks.heroLinks, 1, 'Hero actions must not add a competing secondary link');
  // Verify play bar is removed and sandbox auto-advances without stealing focus or shifting layout
  assert.equal(await a.locator('[data-play]').count(), 0, 'Play button must be removed');
  assert.equal(await a.locator('.sandbox-controls').count(), 0, 'Bottom sandbox controls bar must be removed');
  const initialSandboxHeight = await a
    .locator('pv-sandbox-example')
    .evaluate((el) => Math.round(el.getBoundingClientRect().height));
  await a.locator('.landing-primary').focus();
  await a.locator('pv-sandbox-example[data-step="2"]').waitFor({ timeout: 10000 });
  assert.equal(
    await a.evaluate(() => document.activeElement?.classList.contains('landing-primary') ?? false),
    true,
    'Auto-advancing sandbox must never steal keyboard focus',
  );
  await a.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  // Wait for auto-progression through all 4 turns and into Both receipts with zero layout shift
  await a.locator('pv-sandbox-example[data-step="4"]').waitFor({ timeout: 12000 });
  const aboveFoldTurn4 = await a.evaluate(() => {
    const items = [...document.querySelectorAll<HTMLElement>('.sandbox-dialogue li')];
    const t3 = items[2]?.getBoundingClientRect().bottom ?? 9999;
    const t4 = items[3]?.getBoundingClientRect().bottom ?? 9999;
    const stage = document.querySelector<HTMLElement>('.landing-stage')?.getBoundingClientRect().bottom ?? 9999;
    return { t3: Math.round(t3), t4: Math.round(t4), stage: Math.round(stage) };
  });
  assert.ok(
    aboveFoldTurn4.t3 <= 900 && aboveFoldTurn4.t4 <= 900 && aboveFoldTurn4.stage <= 900,
    `Expected Turn 3 (${aboveFoldTurn4.t3}px), Turn 4 (${aboveFoldTurn4.t4}px), and .landing-stage (${aboveFoldTurn4.stage}px) above 900px fold`,
  );
  // Verify redesigned 6-band structure (3 steps, 2 compatibility tracks, 4 privacy pillars, 6 collapsed Q&As, closing CTA)
  assert.equal(await a.locator('.landing-steps li').count(), 3);
  assert.equal(await a.locator('.compat-track').count(), 2);
  assert.equal(await a.locator('.privacy-pillars > div').count(), 4);
  assert.equal(await a.locator('.landing-qa details').count(), 6);
  assert.equal(await a.locator('.landing-qa details[open]').count(), 0);
  assert.equal(await a.locator('.landing-close-cta[data-landing-signup]').count(), 1);
  if (process.env.PV_CAPTURE_SCREENSHOT_DIR) {
    await a.evaluate(() => {
      document.documentElement.style.scrollBehavior = 'auto';
      window.scrollTo(0, 0);
    });
    await a.screenshot({
      path: join(process.env.PV_CAPTURE_SCREENSHOT_DIR, 'landing-1440-top.png'),
      fullPage: false,
    });
    await a.screenshot({
      path: join(process.env.PV_CAPTURE_SCREENSHOT_DIR, 'landing-1440-full.png'),
      fullPage: true,
      animations: 'disabled',
    });
  }
  await a.locator('pv-sandbox-example[data-active-view="receipt"]').waitFor({ timeout: 10000 });
  await a.getByText('Room closed · Dialogue discarded').waitFor();
  const receiptSandboxHeight = await a
    .locator('pv-sandbox-example')
    .evaluate((el) => Math.round(el.getBoundingClientRect().height));
  assert.equal(
    receiptSandboxHeight,
    initialSandboxHeight,
    'Auto-cycling to Both receipts must not shift sandbox height',
  );
  const receiptBottom = await a
    .locator('.sandbox-output .sandbox-time')
    .evaluate((el) => Math.round(el.getBoundingClientRect().bottom));
  assert.ok(
    receiptBottom <= 900,
    `Expected full Both receipts panel above 900px fold, got bottom=${receiptBottom}px`,
  );
  if (process.env.PV_CAPTURE_SCREENSHOT_DIR) {
    await a.screenshot({
      path: join(process.env.PV_CAPTURE_SCREENSHOT_DIR, 'landing-1440-receipts.png'),
      fullPage: false,
    });
  }
  // Exercise collapsible Privacy Q&A accordions
  await a.locator('.landing-qa summary').nth(0).click();
  await a.locator('.landing-qa summary').nth(2).click();
  assert.equal(await a.locator('.landing-qa details[open]').count(), 2);
  await assertDesignInvariants(a, 'landing-1440-qa-open');
  if (process.env.PV_CAPTURE_SCREENSHOT_DIR) {
    await a.locator('#landing-privacy').scrollIntoViewIfNeeded();
    await a.screenshot({
      path: join(process.env.PV_CAPTURE_SCREENSHOT_DIR, 'landing-1440-qa-open.png'),
      fullPage: false,
      animations: 'disabled',
    });
    await a.evaluate(() => window.scrollTo(0, 0));
  }
  await a.locator('.landing-qa summary').nth(0).click();
  await a.locator('.landing-qa summary').nth(2).click();
  // Manual tab clicks still work cleanly and keep height steady
  await a.getByRole('button', { name: 'Next room', exact: true }).click();
  await a.getByText('prior messages', { exact: true }).waitFor();
  const freshSandboxHeight = await a
    .locator('pv-sandbox-example')
    .evaluate((el) => Math.round(el.getBoundingClientRect().height));
  assert.equal(
    freshSandboxHeight,
    initialSandboxHeight,
    'Switching to Next room must not shift sandbox height',
  );
  if (process.env.PV_CAPTURE_SCREENSHOT_DIR) {
    await a.evaluate(() => window.scrollTo(0, 0));
    await a.screenshot({
      path: join(process.env.PV_CAPTURE_SCREENSHOT_DIR, 'landing-1440-fresh.png'),
      fullPage: false,
      animations: 'disabled',
    });
  }
  await a.getByRole('button', { name: 'Inside the room', exact: true }).click();
  assert.equal(
    await a.locator('.sandbox-dialogue li[data-waiting]').count(),
    0,
    'Manual click on Inside the room must show all four dialogue replies immediately',
  );
  // Clicking the external decision-only exit gate jumps straight to Both receipts
  await a.locator('button.sandbox-exit-gate').click();
  assert.equal(
    await a.locator('pv-sandbox-example').getAttribute('data-active-view'),
    'receipt',
    'Clicking the external exit gate must switch to Both receipts',
  );
  await a.getByRole('button', { name: 'Inside the room', exact: true }).click();

  // Check 390px and 320px phone landing layouts for zero horizontal overflow & >= 13px text
  await b.goto(stack.origin);
  await b.getByRole('heading', { name: /Privacy is essential/ }).waitFor();
  await b.locator('pv-sandbox-example[data-step="2"]').waitFor({ timeout: 10000 });
  await b.getByRole('button', { name: 'Inside the room', exact: true }).click();
  await assertDesignInvariants(b, 'landing-390');
  if (process.env.PV_CAPTURE_SCREENSHOT_DIR) {
    await b.evaluate(() => {
      document.documentElement.style.scrollBehavior = 'auto';
      window.scrollTo(0, 0);
    });
    await b.screenshot({
      path: join(process.env.PV_CAPTURE_SCREENSHOT_DIR, 'landing-390.png'),
      fullPage: true,
      animations: 'disabled',
    });
  }
  await b.setViewportSize({ width: 320, height: 680 });
  await assertDesignInvariants(b, 'landing-320');
  if (process.env.PV_CAPTURE_SCREENSHOT_DIR) {
    await b.evaluate(async () => {
      document.documentElement.style.scrollBehavior = 'auto';
      window.scrollTo(0, 0);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    const fullHeight = await b.evaluate(() => document.documentElement.scrollHeight);
    await b.setViewportSize({ width: 320, height: Math.min(fullHeight, 6000) });
    await b.screenshot({
      path: join(process.env.PV_CAPTURE_SCREENSHOT_DIR, 'landing-320.png'),
      fullPage: false,
      animations: 'disabled',
    });
    await b.setViewportSize({ width: 320, height: 680 });
  }
  await b.setViewportSize({ width: 390, height: 844 });

  // Verify prefers-reduced-motion: reduce shows all 4 dialogue lines at rest without auto-switching
  const reducedCtx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: 'reduce',
  });
  const reducedPage = await reducedCtx.newPage();
  await reducedPage.goto(stack.origin);
  await reducedPage.getByRole('heading', { name: /Privacy is essential/ }).waitFor();
  assert.equal(await reducedPage.locator('.sandbox-dialogue li[data-waiting]').count(), 0);
  assert.equal(await reducedPage.locator('pv-sandbox-example').getAttribute('data-step'), '0');
  await reducedCtx.close();

  // Verify Signup preserves single unchecked Terms & Privacy checkbox + visible .entry-aside on mobile
  await b.locator('.landing-primary').click();
  await b.getByRole('heading', { name: 'Create your account' }).waitFor();
  assert.equal(await b.locator('#signup-agreement').isChecked(), false);
  assert.equal(await b.locator('input[name="consent"]').count(), 0, 'Signup must not render separate processor radios');
  assert.equal(await b.locator('.entry-aside').isVisible(), true, 'Mobile signup must keep privacy aside visible');
  await assertDesignInvariants(b, 'signup-390');
  const signupInputSize = await b.locator('.entry-form input[name="email"]').evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
  assert.ok(signupInputSize >= 16, `Signup input font-size must be >= 16px on mobile, got ${signupInputSize}`);
  if (process.env.PV_CAPTURE_SCREENSHOT_DIR) {
    await b.screenshot({
      path: join(process.env.PV_CAPTURE_SCREENSHOT_DIR, 'signup-390.png'),
      fullPage: true,
    });
  }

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

  // Link a management-only Codex agent and verify delegation UI & pairing code renewal
  await a.locator('nav.nav').getByText('Agents').click();
  await a.getByRole('link', { name: 'Link an agent', exact: true }).first().click();
  await a.getByLabel('Agent name').fill('Cedar');
  await a.getByLabel('Create and answer decision requests').uncheck();
  await a.getByLabel('Read decision receipts').uncheck();
  assert.equal(await a.locator('[data-access-limits]').isHidden(), true);
  await a.getByLabel('Manage friends and inspect permissions').check();
  await a.getByLabel('Manage permissions for one friend').check();
  assert.equal(await a.locator('[data-access-limits]').isVisible(), true);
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
  await a.locator('summary').filter({ hasText: 'Update connector' }).click();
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
  await a.getByLabel('Field name').fill('neighborhood');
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
  const browser = await launchBrowser(t);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

  await page.goto(stack.origin);
  assert.equal(await page.getByRole('link', { name: 'Use an invitation' }).count(), 2);
  await page.locator('.landing-hero .landing-primary').click();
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

test('signed-in usability polish: checklist, invite deep link, delegate matrix, live SSE, countdowns, and immutable hashed assets', async (t) => {
  const stack = await startStack(t, {
    withDecisionWorker: true,
    decisionSeconds: 8,
    releaseSeconds: 10,
  });
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const browser = await launchBrowser(t);

  // 1. Verify HTML is no-store and references content-hashed immutable CSS & JS assets
  const htmlResp = await fetch(stack.origin + '/');
  assert.equal(htmlResp.status, 200);
  assert.equal(htmlResp.headers.get('cache-control'), 'no-store');
  const htmlText = await htmlResp.text();
  const hashedMatches = [...htmlText.matchAll(/\/assets\/(?:app|overlap|landing)\.[0-9a-f]{8}\.(?:js|css)/g)].map(
    (m) => m[0],
  );
  assert.equal(hashedMatches.length, 3, `Expected 3 hashed asset references in index.html, got ${hashedMatches.join(', ')}`);
  for (const assetPath of hashedMatches) {
    const assetResp = await fetch(stack.origin + assetPath);
    assert.equal(assetResp.status, 200);
    assert.equal(assetResp.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  }

  const desktopCtx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const phoneCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const a = await desktopCtx.newPage();
  const b = await phoneCtx.newPage();
  const pageErrors: string[] = [];
  a.on('pageerror', (err) => pageErrors.push(err.message));
  b.on('pageerror', (err) => pageErrors.push(err.message));

  async function capture(page: Page, name: string): Promise<void> {
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
      false,
      `Horizontal overflow on ${name}`,
    );
    if (captureDir) {
      await page.screenshot({ path: join(captureDir, `${name}.png`), fullPage: true });
    }
  }

  // 1b. Verify live inline signup validation (#public-handle & #new-password) + #terms reading sheet
  await a.goto(`${stack.origin}/#signup`);
  await a.locator('#public-handle').waitFor();
  await a.locator('#public-handle').fill('pv_reserved');
  await a.locator('#handle-help[data-valid="warn"]').waitFor();
  assert.match((await a.locator('#handle-help').textContent()) ?? '', /pv_ prefix is reserved/);
  await a.locator('#public-handle').fill('aster_demo');
  await a.locator('#handle-help[data-valid="ok"]').waitFor();
  assert.equal(await a.locator('#handle-help').textContent(), '✓ Looks good (@aster_demo)');
  await a.locator('#new-password').fill('shortpass');
  await a.locator('#password-help[data-valid="progress"]').waitFor();
  assert.equal(await a.locator('#password-help').textContent(), '9 of 12 characters');
  await a.locator('#new-password').fill('long-enough-passphrase');
  await a.locator('#password-help[data-valid="ok"]').waitFor();
  assert.equal(await a.locator('#password-help').textContent(), '✓ 12+ characters');
  const pwToggle = a.locator('[data-toggle-password="new-password"]');
  await pwToggle.click();
  assert.equal(await a.locator('#new-password').getAttribute('type'), 'text');
  assert.equal(await pwToggle.getAttribute('aria-pressed'), 'true');
  assert.equal(await pwToggle.textContent(), 'Hide');
  await assertDesignInvariants(a, 'signup-password-toggle-1440');
  await capture(a, 'signup-password-toggle-1440');
  await a.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(a, 'signup-password-toggle-390');
  await capture(a, 'signup-password-toggle-390');
  await pwToggle.click();
  assert.equal(await a.locator('#new-password').getAttribute('type'), 'password');
  assert.equal(await pwToggle.textContent(), 'Show');
  await a.setViewportSize({ width: 1440, height: 900 });
  await assertDesignInvariants(a, 'signup-validation-1440');
  await capture(a, 'signup-validation-1440');
  await a.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(a, 'signup-validation-390');
  await capture(a, 'signup-validation-390');
  await a.setViewportSize({ width: 1440, height: 900 });

  await a.goto(`${stack.origin}/#terms`);
  await a.locator('.policy-document').waitFor();
  await assertDesignInvariants(a, 'terms-1440');
  await capture(a, 'terms-1440');
  await a.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(a, 'terms-390');
  await capture(a, 'terms-390');
  await a.setViewportSize({ width: 1440, height: 900 });

  // 2. Register Owner A (desktop) -> verify 3-step checklist starts at "0 of 3" & 1-click Desk invite copy
  await register(a, stack.origin, 'Aster Rhodes');
  await a.locator('.setup-checklist').waitFor();
  assert.equal(await a.locator('.checklist-count').textContent(), '0 of 3');
  await capture(a, 'desk-new-1440');
  const deskInviteBtn = a.locator('button.desk-handle-btn[data-copy-invite]');
  await deskInviteBtn.click();
  await a.locator('button.desk-handle-btn[data-copied="true"]').waitFor({ timeout: 5000 });
  assert.equal(await deskInviteBtn.locator('[data-invite-cue]').textContent(), 'Invite link copied ✓');
  await assertDesignInvariants(a, 'desk-handle-copy-1440');
  await capture(a, 'desk-handle-copy-1440');

  // Capture phone new desk at 390px and 320px (including 1-click Desk invite copy)
  await register(b, stack.origin, 'Robin Vale');
  await b.locator('.setup-checklist').waitFor();
  await capture(b, 'desk-new-390');
  await b.locator('button.desk-handle-btn[data-copy-invite]').click();
  await b.locator('button.desk-handle-btn[data-copied="true"]').waitFor({ timeout: 5000 });
  await assertDesignInvariants(b, 'desk-handle-copy-390');
  await capture(b, 'desk-handle-copy-390');
  await b.setViewportSize({ width: 320, height: 680 });
  await assertDesignInvariants(b, 'desk-handle-copy-320');
  await capture(b, 'desk-new-320');
  await capture(b, 'desk-handle-copy-320');
  await b.setViewportSize({ width: 390, height: 844 });

  // 3. With 0 accepted friends, per-friend delegation is deferred and recommended defaults allow 1-click pairing
  await a.locator('nav a[href="#agents"]').click();
  await a.getByRole('link', { name: 'Link an agent', exact: true }).first().click();
  await a.getByRole('heading', { name: 'Link an agent' }).waitFor();
  assert.equal(await a.getByLabel('Manage permissions for one friend').count(), 0);
  assert.equal(await a.locator('[data-access-limits]').count(), 0);
  assert.equal(await a.locator('.scope-after-note').isVisible(), true);
  assert.equal(await a.getByLabel('Manage friends and inspect permissions').isChecked(), true);
  assert.equal(await a.getByLabel('Create and answer decision requests').isChecked(), true);
  assert.equal(await a.getByLabel('Read decision receipts').isChecked(), true);
  await capture(a, 'agents-link-0friends-codex-1440');

  // Verify Dots zero-friend view too (desktop & phone)
  await a.getByLabel('Agent app').selectOption('dots');
  assert.equal(await a.getByLabel('Manage friends and inspect permissions').isChecked(), true);
  assert.equal(await a.getByLabel('Manage permissions for one friend').count(), 0);
  await capture(a, 'agents-link-0friends-dots-1440');
  await a.getByLabel('Agent app').selectOption('codex');

  await b.locator('nav a[href="#agents"]').click();
  await b.getByRole('link', { name: 'Link an agent', exact: true }).first().click();
  await b.getByRole('heading', { name: 'Link an agent' }).waitFor();
  await capture(b, 'agents-link-0friends-390');
  await b.locator('nav a[href="#desk"]').click();

  await a.getByLabel('Agent name').fill('Cedar');
  await a.getByRole('button', { name: 'Create pairing code' }).click();
  await a.getByRole('dialog').waitFor();
  assert.equal(await a.locator('.pair-steps .pair-step').count(), 3);
  assert.match(
    (await a.locator('#setup-command').textContent()) ?? '',
    /^curl -fsSL .*\/install\.sh \| sh -s -- setup codex /,
  );
  await capture(a, 'agents-pairing-1440');
  await a.locator('.manual-fallback > summary').click();
  await capture(a, 'agents-pairing-manual-1440');
  await a.locator('.manual-fallback > summary').click();

  const pairingCode = await a.getByLabel('One-time pairing code').inputValue();
  const agentFile = join(stack.dir, 'connector', 'cedar-polish.json');
  await linkConnectorDevice(stack.origin, pairingCode, agentFile);
  await a.getByRole('dialog').getByRole('button', { name: 'Check connection' }).click();
  await a.getByRole('heading', { name: 'Paired · verification pending' }).waitFor();

  // Trigger connection_status via MCP -> verify live SSE updates #agent/:id to "Connection verified" without clicking!
  const mcp = new SimpleMcpStdio(agentFile, true);
  t.after(() => mcp.close());
  await mcp.request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'playwright-polish', version: '1.0' },
  });
  await mcp.callTool('connection_status');
  await a.getByRole('heading', { name: 'Connection verified' }).waitFor({ timeout: 10000 });
  assert.equal(await a.locator('.readiness-bar .readiness-chip[data-ready="ok"]').first().textContent(), 'MCP verified');
  assert.match((await a.locator('.readiness-bar').textContent()) ?? '', /Receiving requests/);
  const chipBorder = await a
    .locator('.readiness-bar .readiness-chip')
    .first()
    .evaluate((el) => getComputedStyle(el).borderTopWidth);
  assert.equal(chipBorder, '0px', '.readiness-chip must be unboxed typographic status');
  await assertDesignInvariants(a, 'agent-manage-1440');
  const copyAgentIdBtn = a.locator('[data-copy-setup="agent-id-copy"]');
  await copyAgentIdBtn.click();
  await a.locator('[data-copy-setup="agent-id-copy"][data-copied="true"]').waitFor({ timeout: 5000 });
  assert.equal(await copyAgentIdBtn.textContent(), 'Copied ✓');
  await capture(a, 'agent-manage-1440');
  await a.setViewportSize({ width: 390, height: 844 });
  await capture(a, 'agent-manage-390');
  await a.setViewportSize({ width: 320, height: 680 });
  await capture(a, 'agent-manage-320');
  await a.setViewportSize({ width: 1440, height: 900 });

  // Verify Desk checklist advanced to "1 of 3" and Copy prompt shows "Copied ✓"
  await a.locator('nav a[href="#desk"]').click();
  await a.locator('.checklist-count').filter({ hasText: '1 of 3' }).waitFor();
  const copyPromptBtn = a.locator('[data-copy-setup="next-prompt"]');
  await copyPromptBtn.click();
  await a.locator('[data-copy-setup="next-prompt"][data-copied="true"]').waitFor({ timeout: 5000 });
  assert.equal(await copyPromptBtn.textContent(), 'Copied ✓');

  // 3b. Actionable "No receipts yet" empty state on #requests when practice-ready agent is verified
  await a.locator('nav a[href="#requests"]').click();
  const reqPracticeBtn = a.locator('[data-copy-setup="requests-practice-prompt"]');
  await reqPracticeBtn.waitFor({ timeout: 10000 });
  await reqPracticeBtn.click();
  await a.locator('[data-copy-setup="requests-practice-prompt"][data-copied="true"]').waitFor({ timeout: 5000 });
  assert.equal(await reqPracticeBtn.textContent(), 'Copied ✓');
  await assertDesignInvariants(a, 'requests-practice-empty-1440');
  await capture(a, 'requests-practice-empty-1440');

  // 4. Start a REAL practice decision via MCP -> live countdown on Requests & Desk -> live SSE receipt arrival!
  const practicePromise = mcp.callTool('practice_decision', {});
  await a.locator('[data-release-at]').waitFor({ timeout: 10000 });
  const countdownText = (await a.locator('[data-countdown-text]').textContent()) ?? '';
  assert.match(countdownText, /^Decision releases in \d+s|^Releasing decision…/);
  await capture(a, 'requests-countdown-1440');

  // Wait for REAL decision worker release -> live SSE replaces open request with released receipt without reload!
  await a.getByRole('button', { name: 'View receipt' }).waitFor({ timeout: 20000 });
  await practicePromise;
  await capture(a, 'requests-released-1440');

  // Verify 1-click Copy receipt on #requests row and inside Decision receipt modal
  await a.setViewportSize({ width: 1280, height: 900 });
  const rowCopyBtn = a.locator('.report-actions button[data-copy-receipt]').first();
  await rowCopyBtn.waitFor();
  await rowCopyBtn.click();
  await a.locator('.report-actions button[data-copy-receipt][data-copied="true"]').first().waitFor({ timeout: 5000 });
  const rowCopiedText = await a.evaluate(() => navigator.clipboard.readText());
  assert.match(rowCopiedText, /^PocketVegas decision receipt\nResult: .+\nWith: .+\nProposal reference: .+\nReceipt ID: .+$/);
  assert.equal(/[—–]/.test(rowCopiedText), false, 'Copied receipt text must not contain em-dashes');
  await assertDesignInvariants(a, 'requests-receipt-copy-1280');
  await capture(a, 'requests-receipt-copy-1280');
  await a.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(a, 'requests-receipt-copy-390');
  await capture(a, 'requests-receipt-copy-390');
  await a.setViewportSize({ width: 320, height: 680 });
  await assertDesignInvariants(a, 'requests-receipt-copy-320');
  await a.setViewportSize({ width: 1280, height: 900 });

  await a.getByRole('button', { name: 'View receipt' }).first().click();
  await a.getByRole('dialog').waitFor();
  const modalCopyBtn = a.locator('dialog[open] .form-foot.left button.secondary[data-copy-receipt]');
  await modalCopyBtn.waitFor();
  await modalCopyBtn.click();
  await a.locator('dialog[open] button.secondary[data-copy-receipt][data-copied="true"]').waitFor({ timeout: 5000 });
  const modalCopiedText = await a.evaluate(() => navigator.clipboard.readText());
  assert.equal(modalCopiedText, rowCopiedText);
  await assertDesignInvariants(a, 'receipt-modal-copy-1280', 'dialog[open]');
  await capture(a, 'receipt-modal-copy-1280');
  await a.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(a, 'receipt-modal-copy-390', 'dialog[open]');
  await capture(a, 'receipt-modal-copy-390');
  await a.locator('dialog[open] button.close').click();
  await a.setViewportSize({ width: 1440, height: 900 });

  // Desk now shows released receipt card AND checklist moved to aside at "2 of 3"
  await a.locator('nav a[href="#desk"]').click();
  await a.getByRole('heading', { name: 'Latest decision' }).waitFor();
  await a.locator('.desk-aside .setup-checklist .checklist-count').filter({ hasText: '2 of 3' }).waitFor();
  const deskProgress = await a.locator('.desk-aside .checklist-progress').getAttribute('data-progress');
  assert.equal(deskProgress, '2');
  await assertDesignInvariants(a, 'desk-post-practice-1440');
  const deskCopyBtn = a.locator('.ticket [data-copy-receipt]').first();
  await deskCopyBtn.click();
  await a.locator('.ticket [data-copy-receipt][data-copied="true"]').first().waitFor({ timeout: 5000 });
  assert.equal(await deskCopyBtn.textContent(), 'Copied ✓');
  await capture(a, 'desk-post-practice-1440');

  // 5. Shareable invite link (#friends/add/@handle) + Copy link feedback + deep-link lookup + live SSE acceptance!
  await a.locator('nav a[href="#friends"]').click();
  const inviteLink = ((await a.locator('#invite-link-value').textContent()) ?? '').trim();
  assert.ok(inviteLink.includes('/#friends/add/@'), `Unexpected invite link: ${inviteLink}`);
  const copyLinkBtn = a.locator('[data-copy-setup="invite-link-value"]');
  await copyLinkBtn.click();
  await a.locator('[data-copy-setup="invite-link-value"][data-copied="true"]').waitFor({ timeout: 5000 });
  assert.equal(await copyLinkBtn.textContent(), 'Copied ✓');
  await capture(a, 'friends-1440');

  // Owner B opens Owner A's shareable invite deep link on phone -> auto-lookup shows Send friend request (no auto-send!)
  await b.goto(inviteLink);
  await b.getByRole('button', { name: 'Send friend request' }).waitFor({ timeout: 10000 });
  await capture(b, 'friends-deeplink-390');
  await b.getByRole('button', { name: 'Send friend request' }).click();
  await b.getByText('Friend request saved.').waitFor();

  // Owner A's #friends tab receives incoming request LIVE via SSE without reload!
  await a.getByRole('button', { name: 'Accept', exact: true }).waitFor({ timeout: 10000 });
  assert.equal(await a.locator('.incoming-friend input[name="allow-invites"]').isChecked(), true);
  assert.match(
    (await a.locator('.incoming-default-note').textContent()) ?? '',
    /Uses your default sharing rules/,
  );
  await capture(a, 'friends-incoming-1440');
  await a.getByRole('button', { name: 'Accept', exact: true }).click();
  await a.getByRole('link', { name: 'Edit' }).waitFor();

  // Owner B's #friends tab updates LIVE via SSE without reload!
  await b.getByRole('link', { name: 'Edit' }).waitFor({ timeout: 10000 });

  // Desk checklist automatically disappears once all 3 steps are done!
  await a.locator('nav a[href="#desk"]').click();
  await a.getByRole('heading', { name: 'Latest decision' }).waitFor();
  assert.equal(await a.locator('.setup-checklist').count(), 0, 'Checklist must auto-hide once 3/3 complete');
  await capture(a, 'desk-complete-1440');

  // 6. Per-friend allow-by-default inheritance -> custom restrictions -> reset to defaults!
  await a.locator('nav a[href="#friends"]').click();
  await a.getByRole('link', { name: 'Edit' }).click();
  await a.locator('.delegate-matrix').waitFor();
  assert.equal(
    await a.locator('.delegate-header .state-label').textContent(),
    'Using default rules',
  );
  const stateLabelBorder = await a
    .locator('.delegate-header .state-label')
    .evaluate((el) => getComputedStyle(el).borderTopWidth);
  assert.equal(stateLabelBorder, '0px', '.state-label must be unboxed typographic status');
  await assertDesignInvariants(a, 'friend-default-1440');
  assert.equal(await a.locator('[data-reset-friend-profile]').count(), 0);
  assert.match(
    (await a.locator('[data-profile-summary]').textContent()) ?? '',
    /dining preferences.*free\/busy availability/i,
  );
  await capture(a, 'friend-default-1440');

  // Restrict this friend by unchecking Budget & Free/busy availability
  await a.getByLabel(/Budget/).uncheck();
  await a.getByLabel(/Free\/busy availability/).uncheck();
  await a.getByLabel('Daily request limit').fill('12');
  assert.equal(await a.locator('[data-limit-preview]').textContent(), '12');
  await a.getByRole('button', { name: 'Save delegate profile' }).click();
  await a.getByText('Delegate profile saved.').waitFor();
  await a.locator('.delegate-header .state-label.custom').filter({ hasText: /^Custom restrictions$/ }).waitFor();
  assert.equal(await a.locator('[data-reset-friend-profile]').isVisible(), true);
  await capture(a, 'friend-custom-1440');

  // Reset back to default rules in one click
  await a.locator('[data-reset-friend-profile]').click();
  await a.getByText('Reset to default sharing rules.').waitFor();
  await a.locator('.delegate-header .state-label').filter({ hasText: /^Using default rules$/ }).waitFor();
  assert.equal(await a.getByLabel(/Budget/).isChecked(), true);

  // Phone captures for Friend Detail (default + custom), Pairing modal, Agents, Requests, and Settings (390px + 320px)
  await b.getByRole('link', { name: 'Edit' }).click();
  await b.locator('.delegate-matrix').waitFor();
  await b.getByLabel(/Budget/).uncheck();
  await b.getByRole('button', { name: 'Save delegate profile' }).click();
  await b.getByText('Delegate profile saved.').waitFor();
  await capture(b, 'friend-custom-390');
  await b.setViewportSize({ width: 320, height: 680 });
  await capture(b, 'friend-custom-320');
  await b.setViewportSize({ width: 390, height: 844 });

  await a.locator('nav a[href="#agents"]').click();
  await a.getByRole('heading', { name: 'Agents' }).waitFor();
  await capture(a, 'agents-list-1440');

  // Verify Calendar & availability setup disclosure on verified local agent (Google Calendar free/busy, macOS, CalDAV, agent)
  await a.getByRole('link', { name: 'Manage' }).first().click();
  await a.locator('.availability-guide > summary').waitFor();
  await a.locator('.availability-guide > summary').click();
  await a.getByText('Google Calendar (read-only free/busy)').waitFor();
  await a.getByText('pocketvegas init-google-calendar').waitFor();
  await capture(a, 'agent-verified-calendar-1440');
  await a.setViewportSize({ width: 390, height: 844 });
  await capture(a, 'agent-verified-calendar-390');
  await a.setViewportSize({ width: 320, height: 680 });
  await capture(a, 'agent-verified-calendar-320');
  await a.setViewportSize({ width: 1440, height: 900 });

  await a.locator('nav a[href="#agents"]').click();
  await a.getByRole('link', { name: 'Link an agent', exact: true }).first().click();
  await a.getByRole('heading', { name: 'Link an agent' }).waitFor();
  assert.equal(await a.locator('select[name="host"] optgroup').count(), 2);
  assert.equal(await a.locator('[data-access-limits]').isHidden(), true);
  await capture(a, 'agents-link-with-friend-unchecked-1440');

  // Exercise grouped hosts: cursor, generic, and remote-mcp on #agents/link
  await a.getByLabel('Agent app').selectOption('cursor');
  await a.getByText('registers ~/.cursor/mcp.json automatically').waitFor();
  await capture(a, 'agents-link-cursor-1440');
  await a.getByLabel('Agent app').selectOption('generic');
  await a.getByText('standard mcpServers JSON snippet').waitFor();
  await capture(a, 'agents-link-generic-1440');
  await a.getByLabel('Agent app').selectOption('remote-mcp');
  await a.getByText('Remote MCP agents connect over HTTPS').waitFor();
  await a.locator('.dots-guide > summary').click();
  await capture(a, 'agents-link-remote-mcp-1440');
  await a.getByLabel('Agent app').selectOption('cursor');
  await a.getByRole('button', { name: 'Create pairing code' }).click();
  await a.getByRole('dialog').waitFor();
  await a.getByText('Reload Cursor').waitFor();
  await a.locator('.manual-fallback > summary').click();
  await a.locator('dialog .json-block').waitFor();
  await capture(a, 'agents-pairing-cursor-1440');
  await a.locator('dialog .close').click();

  await a.locator('nav a[href="#agents"]').click();
  await a.getByRole('link', { name: 'Link an agent', exact: true }).first().click();
  await a.getByLabel('Agent app').selectOption('generic');
  await a.getByRole('button', { name: 'Create pairing code' }).click();
  await a.getByRole('dialog').waitFor();
  await a.getByText('Paste this MCP config into your host').waitFor();
  await a.locator('dialog .json-block').waitFor();
  await capture(a, 'agents-pairing-generic-1440');
  await a.setViewportSize({ width: 390, height: 844 });
  await capture(a, 'agents-pairing-generic-390');
  await a.setViewportSize({ width: 320, height: 680 });
  await capture(a, 'agents-pairing-generic-320');
  await a.setViewportSize({ width: 1440, height: 900 });
  await a.locator('dialog .close').click();

  // Exercise /oauth/authorize for a dynamically registered generic remote MCP client (1440 / 390 / 320)
  const dcrRes = await fetch(`${stack.origin}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Claude Web',
      redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
    }),
  });
  assert.equal(dcrRes.status, 201);
  const dcr = (await dcrRes.json()) as { client_id: string };
  const authUrl =
    `${stack.origin}/oauth/authorize?client_id=${encodeURIComponent(dcr.client_id)}` +
    `&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/auth_callback')}` +
    `&response_type=code&code_challenge_method=S256` +
    `&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&state=ui-check`;
  const oauthPage = await desktopCtx.newPage();
  oauthPage.on('pageerror', (err) => pageErrors.push(err.message));
  await oauthPage.goto(authUrl);
  await oauthPage.getByRole('heading', { name: 'Connect Claude Web' }).waitFor();
  await oauthPage.getByText('claude.ai').waitFor();
  assert.equal(await oauthPage.locator('a[href="/#agents"]').getAttribute('target'), '_blank');
  await oauthPage.getByRole('button', { name: 'Show code' }).click();
  assert.equal(await oauthPage.locator('#pair-input').getAttribute('type'), 'text');
  await oauthPage.getByRole('button', { name: 'Hide code' }).click();
  assert.equal(await oauthPage.locator('#pair-input').getAttribute('type'), 'password');
  await capture(oauthPage, 'oauth-authorize-generic-1440');
  await oauthPage.setViewportSize({ width: 390, height: 844 });
  await capture(oauthPage, 'oauth-authorize-generic-390');
  await oauthPage.setViewportSize({ width: 320, height: 680 });
  await capture(oauthPage, 'oauth-authorize-generic-320');
  await oauthPage.close();

  await a.locator('nav a[href="#agents"]').click();
  await a.getByRole('link', { name: 'Link an agent', exact: true }).first().click();
  await a.getByRole('heading', { name: 'Link an agent' }).waitFor();
  await a.getByLabel('Manage permissions for one friend').check();
  assert.equal(await a.locator('[data-access-limits]').isVisible(), true);
  await capture(a, 'agents-link-with-friend-checked-1440');
  await a.getByLabel('Manage permissions for one friend').uncheck();
  assert.equal(await a.locator('[data-access-limits]').isHidden(), true);

  // Phone pairing modal capture (390px + 320px)
  await b.locator('nav a[href="#agents"]').click();
  await b.getByRole('link', { name: 'Link an agent', exact: true }).first().click();
  await b.getByLabel('Agent app').selectOption('cursor');
  await capture(b, 'agents-link-cursor-390');
  await b.setViewportSize({ width: 320, height: 680 });
  await capture(b, 'agents-link-cursor-320');
  await b.setViewportSize({ width: 390, height: 844 });
  await b.getByLabel('Agent app').selectOption('claude-desktop');
  await b.getByRole('button', { name: 'Create pairing code' }).click();
  await b.getByRole('dialog').waitFor();
  // Verify mobile tap targets (>= 44px) and pairing input font-size (>= 16px)
  const mobileMetrics = await b.evaluate(() => {
    const navHeights = [...document.querySelectorAll<HTMLElement>('.nav a')].map((a) => ({
      text: a.textContent?.trim() ?? '',
      h: Math.round(a.getBoundingClientRect().height),
      visible: getComputedStyle(a).display !== 'none',
    }));
    const closeBtn = document.querySelector<HTMLElement>('dialog .close');
    const copyCmdBtn = document.querySelector<HTMLElement>('dialog .command-label .text-button');
    const pairInput = document.querySelector<HTMLElement>('dialog .connect-copy input');
    return {
      navHeights,
      closeH: closeBtn ? Math.round(closeBtn.getBoundingClientRect().height) : 0,
      copyCmdH: copyCmdBtn ? Math.round(copyCmdBtn.getBoundingClientRect().height) : 0,
      pairInputSize: pairInput ? Number.parseFloat(getComputedStyle(pairInput).fontSize) : 0,
    };
  });
  for (const item of mobileMetrics.navHeights) {
    assert.equal(item.visible, true, `Mobile nav link ${item.text} must stay visible at 390px`);
    assert.ok(item.h >= 44, `Mobile nav link ${item.text} height must be >= 44px, got ${item.h}`);
  }
  assert.ok(mobileMetrics.closeH >= 44, `Dialog close height must be >= 44px, got ${mobileMetrics.closeH}`);
  assert.ok(mobileMetrics.copyCmdH >= 44, `Copy command button height must be >= 44px, got ${mobileMetrics.copyCmdH}`);
  assert.ok(mobileMetrics.pairInputSize >= 16, `Pairing input font-size must be >= 16px, got ${mobileMetrics.pairInputSize}`);
  await assertDesignInvariants(b, 'agents-pairing-390', 'dialog');
  await capture(b, 'agents-pairing-390');
  await b.setViewportSize({ width: 320, height: 680 });
  await capture(b, 'agents-pairing-320');
  await b.setViewportSize({ width: 390, height: 844 });
  await b.locator('dialog .close').click();

  await b.locator('nav a[href="#agents"]').click();
  await b.getByRole('heading', { name: 'Agents' }).waitFor();
  await capture(b, 'agents-list-390');

  await b.locator('nav a[href="#requests"]').click();
  await b.getByRole('heading', { name: 'Requests' }).waitFor();
  await capture(b, 'requests-390');

  // 7. Settings: Default sharing rules card + External model processing
  await a.locator('nav a[href="#settings"]').click();
  await a.getByRole('heading', { name: 'Settings' }).waitFor();
  assert.equal(
    await a.locator('form[data-op="default-rules"] .panel-head .state-label').textContent(),
    'Requests on',
  );
  assert.equal(
    await a.locator('form[data-op="consent"] .panel-head .state-label').textContent(),
    'On',
  );
  await capture(a, 'settings-1440');
  await a.locator('form[data-op="default-rules"]').getByLabel(/Budget/).uncheck();
  await a.locator('form[data-op="default-rules"]').getByText('Add a default field by name').click();
  await a.locator('form[data-op="default-rules"]').getByLabel('Field name').fill('neighborhood');
  await a.locator('form[data-op="default-rules"]').getByRole('button', { name: 'Add field' }).click();
  await a.locator('form[data-op="default-rules"]').getByRole('button', { name: 'Save default rules' }).click();
  await a.getByText('Default sharing rules saved.').waitFor();

  await b.locator('nav a[href="#settings"]').click();
  await b.getByRole('heading', { name: 'Settings' }).waitFor();
  await b.getByLabel('Keep external processing off').check();
  await b.getByRole('button', { name: 'Save preference' }).click();
  await b.getByText('Processing preference saved.').waitFor();
  await b.locator('form[data-op="consent"] .panel-head .state-label').filter({ hasText: /^Off$/ }).waitFor();
  await capture(b, 'settings-390');
  await b.setViewportSize({ width: 320, height: 680 });
  await capture(b, 'settings-320');
  await b.setViewportSize({ width: 390, height: 844 });

  // 8. Verify host-aware Desk checklist for Muse-only owner (never shows unsupported practice prompt)
  const museCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const musePage = await museCtx.newPage();
  musePage.on('pageerror', (err) => pageErrors.push(err.message));
  await register(musePage, stack.origin, 'Muse Tester');
  await musePage.evaluate(async () => {
    const r = await fetch('/api/v1/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'My Muse', host: 'muse', scopes: ['friends'] }),
    });
    if (!r.ok) throw new Error('failed to create muse agent');
  });
  // Verify Muse-only desk state by simulating verified Muse via direct DB insert on agent_checks & linked_at
  const museAgentsResp = await musePage.evaluate(async () => {
    const r = await fetch('/api/v1/agents');
    return (await r.json()) as Array<{ id: string }>;
  });
  const museId = museAgentsResp[0]!.id;
  const { execFileSync } = await import('node:child_process');
  execFileSync(
    'psql',
    [
      '-h',
      join(stack.dir, 'socket'),
      '-p',
      String(stack.pgPort),
      '-U',
      'pv_admin',
      '-d',
      'pocketvegas',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      `UPDATE pv.agents SET linked_at=now() WHERE id='${museId}'; INSERT INTO pv.agent_checks(agent) VALUES('${museId}');`,
    ],
    { stdio: 'pipe' },
  );
  await musePage.goto(stack.origin + '/#desk');
  await musePage.reload();
  await musePage.locator('.setup-checklist').waitFor();
  assert.equal(await musePage.locator('.checklist-count').textContent(), '1 of 3');
  assert.equal(
    (await musePage.locator('.setup-checklist').textContent())?.includes(
      'Pick a dinner spot with the practice agent.',
    ),
    false,
    'Muse-only Desk checklist must not show unsupported practice prompt',
  );
  assert.equal(await musePage.locator('.step-actions a[href="#agents/link"]').isVisible(), true);
  await capture(musePage, 'desk-muse-1440');
  await musePage.setViewportSize({ width: 390, height: 844 });
  await capture(musePage, 'desk-muse-390');
  await museCtx.close();

  assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join('; ')}`);
});

test('remoteMcpPairSteps keeps only Step 1 active initially and contains zero em-dashes', () => {
  const prevLocation = globalThis.location;
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { origin: 'https://pocketvegas.dev', hostname: 'pocketvegas.dev', protocol: 'https:' },
  });
  try {
    const html = pairingBody(
      {
        id: '00000000-0000-0000-0000-000000000001',
        name: 'Claude Web',
        host: 'remote-mcp',
        state: 'pending',
        scopes: ['friends', 'requests', 'receipts'],
        accessFriend: null,
        accessFields: [],
        verifiedAt: null,
        revision: 1,
        pairingCode: 'a'.repeat(43),
      },
      undefined,
      false,
    );
    assert.match(html, /data-pair-step="1" data-step-state="active"/);
    assert.match(html, /data-pair-step="2" data-step-state="upcoming"/);
    assert.match(html, /data-pair-step="3" data-step-state="upcoming"/);
    assert.equal(html.includes('—'), false, 'Remote MCP pairing markup must not contain em-dashes');
  } finally {
    Object.defineProperty(globalThis, 'location', { configurable: true, value: prevLocation });
  }
});

test('remote-to-local receiving-agent routing: #agents eligibility, dynamic help, #agent/:id set/clear, and mobile ergonomics', async (t) => {
  const stack = await startStack(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const browser = await launchBrowser(t);

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Aster Rhodes');

  // 1. Create & link a remote-mcp agent first (Slice 1 auto-selects it as incomingAgentId), verify via real POST /mcp
  const remoteAgent = await page.evaluate(async () => {
    const createRes = await fetch('/api/v1/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Claude Web',
        host: 'remote-mcp',
        scopes: ['friends', 'requests', 'receipts'],
      }),
    });
    if (!createRes.ok) throw new Error('create remote-mcp failed');
    const created = (await createRes.json()) as { id: string; revision: number };
    const mintRes = await fetch(`/api/v1/agents/${created.id}/hosted`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: created.revision }),
    });
    if (!mintRes.ok) throw new Error('mint remote-mcp failed');
    const minted = (await mintRes.json()) as { token: string };
    return { id: created.id, token: minted.token };
  });
  const mcpCheck = await fetch(`${stack.origin}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${remoteAgent.token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'connection_status', arguments: {} },
    }),
  });
  assert.equal(mcpCheck.status, 200);

  // 2. Create & link a local Codex connector + verify via MCP
  const localAgent = await page.evaluate(async () => {
    const createRes = await fetch('/api/v1/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Cedar',
        host: 'codex',
        scopes: ['friends', 'requests', 'receipts'],
      }),
    });
    if (!createRes.ok) throw new Error('create codex failed');
    return (await createRes.json()) as { id: string; pairingCode: string };
  });
  const agentFile = join(stack.dir, 'connector', 'cedar-routing.json');
  await linkConnectorDevice(stack.origin, localAgent.pairingCode, agentFile);
  const localMcp = new SimpleMcpStdio(agentFile, true);
  t.after(() => localMcp.close());
  await localMcp.request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'playwright-routing', version: '1.0' },
  });
  await localMcp.callTool('connection_status');

  // 3. Create & link a Meta Muse agent (must be excluded from incoming-agent eligibility)
  await page.evaluate(async () => {
    const createRes = await fetch('/api/v1/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'My Muse', host: 'muse', scopes: ['friends'] }),
    });
    if (!createRes.ok) throw new Error('create muse failed');
    const created = (await createRes.json()) as { id: string; revision: number };
    const mintRes = await fetch(`/api/v1/agents/${created.id}/hosted`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: created.revision }),
    });
    if (!mintRes.ok) throw new Error('mint muse failed');
  });

  // 4. Inspect #agents: eligibility, auto-selected remote receiver, unboxed row status, dynamic #receiving-help
  await page.goto(`${stack.origin}/#agents`);
  await page.reload();
  await page.getByRole('heading', { name: 'Agents' }).waitFor();
  await page.locator(`[data-agent-row="${remoteAgent.id}"]`).waitFor({ timeout: 10000 });
  const options = await page
    .locator('form[data-op="incoming-agent"] select[name="agent"] option')
    .allTextContents();
  assert.ok(options.some((t) => t.includes('Claude Web') && t.includes('remote')));
  assert.ok(options.some((t) => t.includes('Cedar') && t.includes('local')));
  assert.equal(options.some((t) => t.includes('My Muse')), false, 'Meta Muse must be excluded');

  assert.equal(
    await page.locator('form[data-op="incoming-agent"] select[name="agent"]').inputValue(),
    remoteAgent.id,
    'First linked remote-mcp agent should be auto-selected as incoming receiver',
  );
  assert.match(
    (await page.locator('#receiving-help').textContent()) ?? '',
    /numbered friend decisions over HTTPS.*local connector/i,
  );
  const rowBadge = page.locator(`[data-agent-row="${remoteAgent.id}"] .state-label.on`);
  assert.equal(await rowBadge.textContent(), 'Receiving numbered decisions');
  assert.equal(
    await rowBadge.evaluate((el) => getComputedStyle(el).borderTopWidth),
    '0px',
    'Active receiver indicator on #agents must be unboxed',
  );
  await assertDesignInvariants(page, 'agents-list-remote-receiver-1440');
  if (captureDir) {
    await page.screenshot({ path: join(captureDir, 'agents-list-remote-receiver-1440.png'), fullPage: true });
  }

  // Dynamic #receiving-help switches cleanly between local, none, and remote
  await page.locator('form[data-op="incoming-agent"] select[name="agent"]').selectOption(localAgent.id);
  assert.match(
    (await page.locator('#receiving-help').textContent()) ?? '',
    /numbered friend decisions, shared shortlists, and local calendar free\/busy meetings/i,
  );
  await page.locator('form[data-op="incoming-agent"] select[name="agent"]').selectOption('');
  assert.match(
    (await page.locator('#receiving-help').textContent()) ?? '',
    /Choose a local connector.*or a remote MCP agent/i,
  );
  await page.locator('form[data-op="incoming-agent"] select[name="agent"]').selectOption(remoteAgent.id);
  await page.getByRole('button', { name: 'Save receiving agent' }).click();
  await page.getByText('Receiving agent saved.').waitFor();
  await page.reload();
  assert.equal(
    await page.locator('form[data-op="incoming-agent"] select[name="agent"]').inputValue(),
    remoteAgent.id,
  );

  // Mobile #agents capture
  await page.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(page, 'agents-list-remote-receiver-390');
  if (captureDir) {
    await page.screenshot({ path: join(captureDir, 'agents-list-remote-receiver-390.png'), fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // 5. Inspect #agent/:id for remote-mcp: unboxed readiness + direct Stop/Set controls
  await page.goto(`${stack.origin}/#agent/${remoteAgent.id}`);
  await page.getByRole('heading', { name: 'Connection verified' }).waitFor();
  const remoteReadiness = (await page.locator('.readiness-bar').textContent()) ?? '';
  assert.match(remoteReadiness, /MCP verified/);
  assert.match(remoteReadiness, /Receiving requests/);
  assert.match(remoteReadiness, /Numbered decisions over HTTPS/);
  assert.equal(/Availability|Standard chat/.test(remoteReadiness), false);
  assert.equal(
    await page.locator('.readiness-bar .readiness-chip').first().evaluate((el) => getComputedStyle(el).borderTopWidth),
    '0px',
  );
  assert.equal(
    await page.locator('.connection-routing').getAttribute('data-routing-state'),
    'active',
  );
  assert.equal(await page.locator('.connection-routing .state-label.on').textContent(), 'Active receiver');
  assert.equal(
    await page.locator('.connection-routing .state-label.on').evaluate((el) => getComputedStyle(el).borderTopWidth),
    '0px',
  );
  await assertDesignInvariants(page, 'agent-remote-routing-active-1440');
  if (captureDir) {
    await page.screenshot({ path: join(captureDir, 'agent-remote-routing-active-1440.png'), fullPage: true });
  }

  // Mobile 390x844 capture + >= 44px tap target + direct Stop -> Set round-trip
  await page.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(page, 'agent-remote-routing-active-390');
  const stopBtn = page.getByRole('button', { name: 'Stop receiving here' });
  const stopH = await stopBtn.evaluate((el) => Math.round(el.getBoundingClientRect().height));
  assert.ok(stopH >= 44, `Stop receiving button height must be >= 44px on mobile, got ${stopH}`);
  if (captureDir) {
    await page.screenshot({ path: join(captureDir, 'agent-remote-routing-active-390.png'), fullPage: true });
  }

  await stopBtn.click();
  await page.getByText('Receiving agent cleared.').waitFor();
  await page.locator('.connection-routing[data-routing-state="inactive"]').waitFor();
  assert.equal(await page.locator('.connection-routing .state-label').textContent(), 'Not receiving');
  assert.match((await page.locator('.readiness-bar').textContent()) ?? '', /Not receiving requests/);
  const setBtn = page.getByRole('button', { name: 'Set as receiving agent' });
  const setH = await setBtn.evaluate((el) => Math.round(el.getBoundingClientRect().height));
  assert.ok(setH >= 44, `Set as receiving agent button height must be >= 44px on mobile, got ${setH}`);
  await assertDesignInvariants(page, 'agent-remote-routing-inactive-390');
  if (captureDir) {
    await page.screenshot({ path: join(captureDir, 'agent-remote-routing-inactive-390.png'), fullPage: true });
  }

  await setBtn.click();
  await page.getByText('Receiving agent saved.').waitFor();
  await page.locator('.connection-routing[data-routing-state="active"]').waitFor();

  // 6. Switch directly to local connector on #agent/:localId
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${stack.origin}/#agent/${localAgent.id}`);
  await page.getByRole('heading', { name: 'Cedar' }).waitFor();
  await page.getByRole('heading', { name: 'Connection verified' }).waitFor();
  await page.locator('.connection-routing[data-routing-state="inactive"]').waitFor();
  await page.getByRole('button', { name: 'Set as receiving agent' }).click();
  await page.getByText('Receiving agent saved.').waitFor();
  await page.locator('.connection-routing[data-routing-state="active"]').waitFor();
  assert.match(
    (await page.locator('.connection-routing').textContent()) ?? '',
    /numbered decisions, shared shortlists, and local calendar free\/busy meetings/i,
  );
  await assertDesignInvariants(page, 'agent-local-routing-1440');
  if (captureDir) {
    await page.screenshot({ path: join(captureDir, 'agent-local-routing-1440.png'), fullPage: true });
  }

  assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join('; ')}`);
});

test('segmented local vs. remote host picker on #agents/link: segments, capabilities, scopes, deep links, and mobile layout', async (t) => {
  // First verify initial HTML render (before updateHostForm) fixes submit CTA, muse scopes, and Dots copy
  const prevLoc = globalThis.location;
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { origin: 'https://pocketvegas.dev', hostname: 'pocketvegas.dev', protocol: 'https:' },
  });
  try {
    const baseState = {
      me: {
        id: 'owner-1',
        name: 'Aster Rhodes',
        email: 'aster@example.invalid',
        handle: 'aster',
        shareCode: 'CODE123',
        consent: { version: 'v1', allowed: true, revision: 1, effectiveAt: '2026-12-05T00:00:00Z' },
      },
      notice: {
        mode: 'full' as const,
        version: 'v1',
        termsVersion: 't1',
        privacyVersion: 'p1',
        termsText: 'Terms',
        text: 'Notice',
        privacyParagraphs: ['Privacy'],
      },
      agents: [],
      friends: [],
      meetings: [],
      requests: [],
      receipts: [],
    };
    const museHtml = agentsPage(baseState, null, true, 'muse');
    assert.match(museHtml, /data-host-segment="remote" aria-pressed="true"/);
    assert.match(museHtml, />Prepare connector<\/button>/);
    assert.match(museHtml, /name="requests"[^>]*disabled/);
    assert.match(museHtml, /name="receipts"[^>]*disabled/);
    assert.equal(museHtml.includes('—'), false);

    const dotsHtml = agentsPage(baseState, null, true, 'dots');
    assert.match(dotsHtml, /data-host-segment="remote" aria-pressed="true"/);
    assert.match(dotsHtml, />Connect OpenAI Dots<\/button>/);
    assert.match(dotsHtml, /numbered friend decisions/);
    assert.equal(/name="requests"[^>]*disabled/.test(dotsHtml), false);
    assert.equal(dotsHtml.includes('—'), false);
  } finally {
    Object.defineProperty(globalThis, 'location', { configurable: true, value: prevLoc });
  }

  const stack = await startStack(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const browser = await launchBrowser(t);

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Aster Rhodes');
  await page.goto(`${stack.origin}/#agents/link`);
  await page.getByRole('heading', { name: 'Link an agent' }).waitFor();

  const localSeg = page.locator('[data-host-segment="local"]');
  const remoteSeg = page.locator('[data-host-segment="remote"]');
  const hostSelectEl = page.locator('select[name="host"]');
  const summaryEl = page.locator('[data-segment-summary]');
  const submitBtn = page.locator('form[data-op="agent"] button[type="submit"]');

  // 1. Default Local CLI & IDE segment (codex)
  assert.equal(await localSeg.getAttribute('aria-pressed'), 'true');
  assert.equal(await remoteSeg.getAttribute('aria-pressed'), 'false');
  assert.equal(await hostSelectEl.inputValue(), 'codex');
  assert.match(
    (await summaryEl.textContent()) ?? '',
    /Single-binary local connector.*one-sentence private meetings, encrypted shortlists/i,
  );
  assert.equal(await submitBtn.textContent(), 'Create pairing code');
  await assertDesignInvariants(page, 'host-picker-local-1440');
  if (captureDir) {
    await page.screenshot({ path: join(captureDir, 'host-picker-local-1440.png'), fullPage: true });
  }

  // 2. Click Remote web & mobile MCP segment -> switches to remote-mcp, updates summary, name, CTA & guide
  await remoteSeg.click();
  assert.equal(await remoteSeg.getAttribute('aria-pressed'), 'true');
  assert.equal(await localSeg.getAttribute('aria-pressed'), 'false');
  assert.equal(await hostSelectEl.inputValue(), 'remote-mcp');
  assert.equal(await page.getByLabel('Agent name').inputValue(), 'Any remote MCP agent');
  assert.match(
    (await summaryEl.textContent()) ?? '',
    /Zero-install HTTPS connection.*numbered friend decisions and receipts over HTTPS/i,
  );
  assert.equal(await submitBtn.textContent(), 'Prepare remote MCP');
  assert.equal(await page.getByLabel('Create and answer decision requests').isVisible(), true);
  assert.equal(await page.getByLabel('Read decision receipts').isVisible(), true);
  await page.locator('[data-host-guide] summary').waitFor();
  await assertDesignInvariants(page, 'host-picker-remote-1440');
  if (captureDir) {
    await page.screenshot({ path: join(captureDir, 'host-picker-remote-1440.png'), fullPage: true });
  }

  // 3. Select Dots -> accurate numbered friend decisions copy + CTA; select Muse -> hides decision scopes
  await hostSelectEl.selectOption('dots');
  assert.equal(await submitBtn.textContent(), 'Connect OpenAI Dots');
  await page.locator('[data-host-guide] summary').click();
  assert.match(
    (await page.locator('[data-host-guide]').textContent()) ?? '',
    /send and answer numbered friend decisions over HTTPS.*local connector/i,
  );

  await hostSelectEl.selectOption('muse');
  assert.equal(await submitBtn.textContent(), 'Prepare connector');
  assert.equal(await page.getByLabel('Create and answer decision requests').isVisible(), false);
  assert.equal(await page.getByLabel('Read decision receipts').isVisible(), false);
  assert.equal(await page.getByLabel('Manage friends and inspect permissions').isVisible(), true);

  // 4. Keyboard ArrowLeft from Remote segment switches back to Local CLI & IDE and restores codex + scopes
  await remoteSeg.focus();
  await page.keyboard.press('ArrowLeft');
  assert.equal(await localSeg.getAttribute('aria-pressed'), 'true');
  assert.equal(await hostSelectEl.inputValue(), 'codex');
  assert.equal(await submitBtn.textContent(), 'Create pairing code');
  assert.equal(await page.getByLabel('Create and answer decision requests').isVisible(), true);
  assert.equal(await page.getByLabel('Read decision receipts').isVisible(), true);

  // 5. Direct deep links (#agents/link/dots, #agents/link/muse, #agents/link?host=remote-mcp, #agents/link/cursor)
  await page.goto(`${stack.origin}/#agents/link/dots`);
  await submitBtn.filter({ hasText: 'Connect OpenAI Dots' }).waitFor();
  assert.equal(await remoteSeg.getAttribute('aria-pressed'), 'true');
  assert.equal(await hostSelectEl.inputValue(), 'dots');
  await page.locator('[data-host-guide] summary').filter({ hasText: 'View Dots setup' }).waitFor();

  await page.goto(`${stack.origin}/#agents/link/muse`);
  await submitBtn.filter({ hasText: 'Prepare connector' }).waitFor();
  assert.equal(await remoteSeg.getAttribute('aria-pressed'), 'true');
  assert.equal(await hostSelectEl.inputValue(), 'muse');
  assert.equal(await page.getByLabel('Create and answer decision requests').isVisible(), false);

  await page.goto(`${stack.origin}/#agents/link?host=remote-mcp`);
  await submitBtn.filter({ hasText: 'Prepare remote MCP' }).waitFor();
  assert.equal(await remoteSeg.getAttribute('aria-pressed'), 'true');
  assert.equal(await hostSelectEl.inputValue(), 'remote-mcp');

  await page.goto(`${stack.origin}/#agents/link/cursor`);
  await page.locator('[data-host-segment="local"][aria-pressed="true"]').waitFor();
  await submitBtn.filter({ hasText: 'Create pairing code' }).waitFor();
  assert.equal(await hostSelectEl.inputValue(), 'cursor');

  // 6. Mobile 390x844 and 320x680 layout & >= 44px segment tap targets (both Local and Remote segments)
  for (const [w, h, tag] of [
    [390, 844, '390'],
    [320, 680, '320'],
  ] as const) {
    await page.setViewportSize({ width: w, height: h });
    await localSeg.click();
    const localH = await localSeg.evaluate((el) => Math.round(el.getBoundingClientRect().height));
    const remoteH = await remoteSeg.evaluate((el) => Math.round(el.getBoundingClientRect().height));
    assert.ok(localH >= 44, `Local segment height at ${tag}px must be >= 44px, got ${localH}`);
    assert.ok(remoteH >= 44, `Remote segment height at ${tag}px must be >= 44px, got ${remoteH}`);
    await assertDesignInvariants(page, `host-picker-local-${tag}`);
    if (captureDir) {
      await page.screenshot({ path: join(captureDir, `host-picker-local-${tag}.png`), fullPage: true });
    }
    await remoteSeg.click();
    await assertDesignInvariants(page, `host-picker-remote-${tag}`);
    if (captureDir) {
      await page.screenshot({ path: join(captureDir, `host-picker-remote-${tag}.png`), fullPage: true });
    }
  }

  assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join('; ')}`);
});

test('signed-out deep links (#agents/link/cursor and #friends/add/@handle) survive email-verification signup', async (t) => {
  const stack = await startStack(t, { withEmail: true });
  const browser = await launchBrowser(t);

  async function completeEmailSignupFromDeepLink(
    deepLinkHash: string,
    name: string,
    handle: string,
  ): Promise<{ page: Page; pageErrors: string[] }> {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const startPage = await ctx.newPage();
    startPage.setDefaultTimeout(10000);
    const pageErrors: string[] = [];
    startPage.on('pageerror', (err) => pageErrors.push(err.message));

    await startPage.goto(`${stack.origin}/#${deepLinkHash}`);
    await startPage.getByRole('heading', { name: 'Create your account' }).waitFor();
    const email = `${handle}@example.invalid`;
    await startPage.getByLabel('Email', { exact: true }).fill(email);
    await startPage.getByRole('button', { name: 'Email me a verification link' }).click();
    await startPage.getByRole('heading', { name: 'Check your email' }).waitFor();

    const mail = stack.emails.at(-1);
    assert.ok(mail, `expected verification email for ${email}`);
    assert.equal(mail.to, email);

    // Open the emailed link in a brand-new tab (without in-memory pendingPostAuthRoute)
    // to verify server-side destination preservation end-to-end.
    const verifyPage = await ctx.newPage();
    verifyPage.setDefaultTimeout(10000);
    verifyPage.on('pageerror', (err) => pageErrors.push(err.message));
    await verifyPage.goto(mail.url.toString());
    await verifyPage.getByRole('button', { name: 'Verify and continue' }).click();
    await verifyPage.getByRole('heading', { name: 'Finish creating your account' }).waitFor();
    await verifyPage.getByLabel('Your name', { exact: true }).fill(name);
    await verifyPage.getByLabel('Public handle', { exact: true }).fill(handle);
    await verifyPage.getByLabel('Password', { exact: true }).fill('deep-link-passphrase-1234');
    await verifyPage.getByRole('checkbox', { name: /I agree to the Terms of Service/ }).check();
    await verifyPage.getByRole('button', { name: 'Create account' }).click();
    return { page: verifyPage, pageErrors };
  }

  // 1. Signed-out #agents/link/cursor -> email verification signup -> lands on #agents/link/cursor
  const cursorOwner = await completeEmailSignupFromDeepLink(
    'agents/link/cursor',
    'Casey Rivera',
    'casey_cursor',
  );
  await cursorOwner.page.getByRole('heading', { name: 'Link an agent' }).waitFor();
  assert.equal(cursorOwner.page.url(), `${stack.origin}/#agents/link/cursor`);
  assert.equal(
    await cursorOwner.page.locator('[data-host-segment="local"]').getAttribute('aria-pressed'),
    'true',
  );
  assert.equal(await cursorOwner.page.locator('select[name="host"]').inputValue(), 'cursor');
  assert.deepEqual(cursorOwner.pageErrors, []);

  // 2. Signed-out #friends/add/@Casey_Cursor (mixed case) -> canonicalized -> survives email signup -> lands on #friends/add/@casey_cursor
  const invitedOwner = await completeEmailSignupFromDeepLink(
    'friends/add/@Casey_Cursor',
    'Devon Park',
    'devon_invite',
  );
  await invitedOwner.page.getByRole('heading', { name: 'Friends', exact: true }).waitFor();
  assert.equal(invitedOwner.page.url(), `${stack.origin}/#friends/add/@casey_cursor`);
  assert.equal(
    await invitedOwner.page.locator('form[data-op="find-friend"] input[name="query"]').inputValue(),
    '@casey_cursor',
  );
  await invitedOwner.page.getByText('Casey Rivera').waitFor();
  assert.deepEqual(invitedOwner.pageErrors, []);
});

test('verified #agent/:id surfaces host-appropriate MCP prompts, read-only resources, and updated CLI helpers', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  async function snap(name: string): Promise<void> {
    if (!captureDir) return;
    await page.evaluate(() => {
      document.documentElement.style.scrollBehavior = 'auto';
      window.scrollTo(0, 0);
    });
    await page.screenshot({ path: join(captureDir, `${name}.png`), fullPage: true, animations: 'disabled' });
  }

  await register(page, stack.origin, 'Morgan Ellis');

  // 1. Pair & verify a local codex agent
  await page.locator('nav a[href="#agents"]').click();
  await page.getByRole('heading', { name: 'Agents', exact: true }).waitFor();
  await page.getByRole('link', { name: 'Link an agent' }).click();
  await page.getByLabel('Agent name').fill('Morgan Codex');
  await page.getByRole('button', { name: 'Create pairing code' }).click();
  await page.getByRole('dialog').waitFor();
  const code = await page.getByLabel('One-time pairing code').inputValue();
  const agentFile = join(stack.dir, 'connector', 'morgan-codex.json');
  await linkConnectorDevice(stack.origin, code, agentFile);
  await page.getByRole('dialog').getByRole('button', { name: 'Check connection' }).click();
  await page.getByRole('heading', { name: 'Paired · verification pending' }).waitFor();

  const mcp = new SimpleMcpStdio(agentFile, false);
  t.after(() => mcp.close());
  await mcp.request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'playwright-discovery', version: '1.0' },
  });
  await mcp.callTool('connection_status');
  await page.getByRole('heading', { name: 'Connection verified' }).waitFor({ timeout: 10000 });

  // Resting state: disclosures must be collapsed by default
  const discovery = page.locator('details.mcp-discovery');
  const cliHelpers = page.locator('details.cli-helpers');
  assert.equal(await discovery.count(), 1);
  assert.equal(await discovery.getAttribute('open'), null, 'MCP discovery disclosure must be collapsed by default');
  assert.equal(await cliHelpers.count(), 1);
  assert.equal(await cliHelpers.getAttribute('open'), null, 'CLI helpers disclosure must be collapsed by default');
  await assertDesignInvariants(page, 'local-agent-resting-1280');
  await snap('local-resting-1280');

  // Expand MCP discovery on local agent -> 4 prompts + 4 resources, local decide_with_friend wording
  await discovery.locator('> summary').click();
  assert.equal(await discovery.locator('.mcp-row').count(), 8);
  const localText = (await discovery.textContent()) ?? '';
  assert.match(localText, /practice_decision/);
  assert.match(localText, /check_readiness/);
  assert.match(localText, /decide_with_friend/);
  assert.match(localText, /shared shortlist, or local free\/busy meeting/);
  assert.match(localText, /check_receipts/);
  assert.match(localText, /pocketvegas:\/\/privacy\/contract/);
  assert.match(localText, /pocketvegas:\/\/connection\/status/);
  assert.match(localText, /pocketvegas:\/\/readiness\/practice/);
  assert.match(localText, /pocketvegas:\/\/readiness\/friend/);
  await assertDesignInvariants(page, 'local-agent-mcp-expanded-1280');
  await snap('local-mcp-expanded-1280');

  // Expand Terminal commands & diagnostics -> 10 ordered commands starting with status, list, next-action & receipts and ending with per-agent unlink
  const localAgentId = new URL(page.url()).hash.replace(/^#agent\//, '');
  assert.match(localAgentId, /^[0-9a-f-]{36}$/);
  await cliHelpers.locator('> summary').click();
  const cliCodes = await cliHelpers.locator('dd code').allTextContents();
  assert.deepEqual(cliCodes, [
    'pocketvegas status',
    'pocketvegas list',
    'pocketvegas next-action friend',
    'pocketvegas receipts',
    'pocketvegas doctor',
    'pocketvegas init-profile',
    'pocketvegas init-availability',
    'pocketvegas daemon install',
    'pocketvegas update',
    `pocketvegas unlink ${localAgentId}`,
  ]);
  assert.equal(
    await cliHelpers.getByRole('button', { name: 'Copy pocketvegas status' }).count(),
    1,
  );
  assert.equal(
    await cliHelpers.getByRole('button', { name: 'Copy pocketvegas list' }).count(),
    1,
  );
  assert.equal(
    await cliHelpers.getByRole('button', { name: 'Copy pocketvegas receipts' }).count(),
    1,
  );
  assert.equal(
    await cliHelpers.getByRole('button', { name: `Copy pocketvegas unlink ${localAgentId}` }).count(),
    1,
  );
  if (captureDir) {
    // Capture unstitched 1440/390/320 renders focused on Terminal commands & diagnostics with pocketvegas receipts centered in view
    await discovery.locator('> summary').click(); // collapse MCP discovery so CLI helpers sit cleanly near the top
    const receiptsViewports: Array<[number, number, string, boolean]> = [
      [390, 844, 'agent-cli-receipts-390', false],
      [320, 680, 'agent-cli-receipts-320', false],
      [1440, 900, 'agent-cli-receipts-1440', true],
    ];
    for (const [width, height, snapName, showCopied] of receiptsViewports) {
      await page.setViewportSize({ width, height });
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            const row = document.getElementById('agent-cli-cli-receipts')?.closest('div');
            if (row) {
              row.scrollIntoView({ block: 'center', behavior: 'instant' });
            }
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }),
      );
      if (showCopied) {
        await cliHelpers.getByRole('button', { name: 'Copy pocketvegas receipts' }).click();
        await cliHelpers
          .locator('button[aria-label="Copy pocketvegas receipts"][data-copied="true"]')
          .waitFor({ timeout: 5000 });
      }
      await page.screenshot({
        path: join(captureDir, `${snapName}.png`),
        fullPage: false,
        animations: 'disabled',
      });
    }
    await discovery.locator('> summary').click(); // restore MCP discovery open for downstream mobile checks
    await page.setViewportSize({ width: 1280, height: 900 });
  }
  await cliHelpers.getByRole('button', { name: 'Copy pocketvegas status' }).click();
  await cliHelpers
    .locator('button[aria-label="Copy pocketvegas status"][data-copied="true"]')
    .waitFor({ timeout: 5000 });
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    'pocketvegas status',
  );
  await cliHelpers.getByRole('button', { name: 'Copy pocketvegas list' }).click();
  await cliHelpers
    .locator('button[aria-label="Copy pocketvegas list"][data-copied="true"]')
    .waitFor({ timeout: 5000 });
  await cliHelpers.getByRole('button', { name: 'Copy pocketvegas receipts' }).click();
  await cliHelpers
    .locator('button[aria-label="Copy pocketvegas receipts"][data-copied="true"]')
    .waitFor({ timeout: 5000 });
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    'pocketvegas receipts',
  );
  await assertDesignInvariants(page, 'local-agent-cli-expanded-1280');
  await snap('local-cli-expanded-1280');

  // Local Disconnect modal surfaces Optional local cleanup command with live Copy feedback
  await page.locator('button[data-disconnect]').click();
  await page.getByRole('dialog').waitFor();
  assert.equal(await page.locator('dialog[open] .disconnect-unlink').count(), 1);
  assert.equal(
    await page.locator('dialog[open] #disconnect-unlink-cmd').textContent(),
    `pocketvegas unlink ${localAgentId}`,
  );
  await page.locator('dialog[open] button[data-copy-setup="disconnect-unlink-cmd"]').click();
  await page
    .locator('dialog[open] button[data-copy-setup="disconnect-unlink-cmd"][data-copied="true"]')
    .waitFor({ timeout: 5000 });
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    `pocketvegas unlink ${localAgentId}`,
  );
  await assertDesignInvariants(page, 'local-disconnect-modal-1280', 'dialog[open]');
  await snap('local-disconnect-modal-1280');
  await page.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(page, 'local-disconnect-modal-390', 'dialog[open]');
  await snap('local-disconnect-modal-390');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.locator('dialog[open] #cancel-action').click();

  // Mobile 390px & 320px checks
  await page.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(page, 'local-agent-expanded-390');
  await snap('local-expanded-390');
  await page.setViewportSize({ width: 320, height: 680 });
  await assertDesignInvariants(page, 'local-agent-expanded-320');
  await page.setViewportSize({ width: 1280, height: 900 });

  // 2. Verify remote-mcp agent via hosted token + /mcp connection_status
  const remoteAgent = await page.evaluate(async () => {
    const r = await fetch('/api/v1/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Morgan Claude Web',
        host: 'remote-mcp',
        scopes: ['friends', 'requests', 'receipts'],
      }),
    });
    const ag = (await r.json()) as { id: string; revision: number };
    const m = await fetch(`/api/v1/agents/${ag.id}/hosted`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: ag.revision }),
    });
    const tok = ((await m.json()) as { token: string }).token;
    return { id: ag.id, tok };
  });
  const remoteCheck = await fetch(`${stack.origin}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${remoteAgent.tok}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'connection_status', arguments: {} },
    }),
  });
  assert.equal(remoteCheck.status, 200);

  await page.goto(`${stack.origin}/#agent/${remoteAgent.id}`);
  await page.getByRole('heading', { name: 'Morgan Claude Web' }).waitFor({ timeout: 10000 });
  await page.getByRole('heading', { name: 'Connection verified' }).waitFor({ timeout: 10000 });
  assert.equal(await page.locator('details.cli-helpers').count(), 0, 'Remote host must not render local CLI helpers');
  assert.equal(await page.locator('details.mcp-discovery').getAttribute('open'), null);
  await snap('remote-resting-1280');
  await page.locator('details.mcp-discovery > summary').click();
  assert.equal(await page.locator('details.mcp-discovery .mcp-row').count(), 8);
  const remoteText = (await page.locator('details.mcp-discovery').textContent()) ?? '';
  assert.match(remoteText, /numbered friend decision over HTTPS/);
  await assertDesignInvariants(page, 'remote-agent-mcp-expanded-1280');
  await snap('remote-mcp-expanded-1280');
  await page.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(page, 'remote-agent-mcp-expanded-390');
  await snap('remote-mcp-expanded-390');
  await page.setViewportSize({ width: 1280, height: 900 });

  // Remote Disconnect modal must NOT render local unlink guidance
  await page.locator('button[data-disconnect]').click();
  await page.getByRole('dialog').waitFor();
  assert.equal(await page.locator('dialog[open] .disconnect-unlink').count(), 0);
  await assertDesignInvariants(page, 'remote-disconnect-modal-1280', 'dialog[open]');
  await snap('remote-disconnect-modal-1280');
  await page.locator('dialog[open] #cancel-action').click();

  // 3. Verify muse agent -> strictly 1 prompt (check_readiness) + 2 resources
  const museAgent = await page.evaluate(async () => {
    const r = await fetch('/api/v1/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Morgan Muse',
        host: 'muse',
        scopes: ['friends'],
      }),
    });
    const ag = (await r.json()) as { id: string; revision: number };
    const m = await fetch(`/api/v1/agents/${ag.id}/hosted`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: ag.revision }),
    });
    const tok = ((await m.json()) as { token: string }).token;
    return { id: ag.id, tok };
  });
  const museCheck = await fetch(`${stack.origin}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${museAgent.tok}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'connection_status', arguments: {} },
    }),
  });
  assert.equal(museCheck.status, 200);

  await page.goto(`${stack.origin}/#agent/${museAgent.id}`);
  await page.getByRole('heading', { name: 'Morgan Muse' }).waitFor({ timeout: 10000 });
  await page.getByRole('heading', { name: 'Connection verified' }).waitFor({ timeout: 10000 });
  await page.locator('details.mcp-discovery > summary').click();
  const museIds = await page.locator('details.mcp-discovery .mcp-id').allTextContents();
  assert.deepEqual(museIds, [
    'check_readiness',
    'pocketvegas://privacy/contract',
    'pocketvegas://connection/status',
  ]);
  await assertDesignInvariants(page, 'muse-agent-mcp-expanded-1280');
  await snap('muse-mcp-expanded-1280');
  await page.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(page, 'muse-agent-mcp-expanded-390');
  await snap('muse-mcp-expanded-390');

  assert.deepEqual(pageErrors, []);
});

test('friends client-side filter, / keyboard shortcut, and requests segmented filter ergonomics', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Quinn Harper');

  const fourFriends = [
    {
      id: 'f1',
      state: 'accepted',
      direction: 'sent',
      peer: { name: 'Ada Lovelace', handle: 'ada_love' },
      outgoing: { invite: true },
      incoming: { invite: true },
    },
    {
      id: 'f2',
      state: 'accepted',
      direction: 'sent',
      peer: { name: 'Grace Hopper', handle: 'grace_h' },
      outgoing: { invite: true },
      incoming: { invite: false },
    },
    {
      id: 'f3',
      state: 'accepted',
      direction: 'received',
      peer: { name: 'Linus Torvalds', handle: 'linus_t' },
      outgoing: { invite: false },
      incoming: { invite: true },
    },
    {
      id: 'f4',
      state: 'accepted',
      direction: 'sent',
      peer: { name: 'Margaret Hamilton', handle: 'margaret_h' },
      outgoing: { invite: true },
      incoming: { invite: true },
    },
  ];
  const sampleRequests = [
    {
      id: 'req-open-1',
      proposal: '11111111-2222-3333-4444-555555555555',
      friend: 'Ada Lovelace',
      status: 'approved',
      direction: 'sent',
      optionCount: 3,
      releaseAt: new Date(Date.now() + 55000).toISOString(),
    },
  ];
  const sampleReceipts = [
    {
      id: 'rec-1',
      proposal: 'aaaaaaaa-1111-2222-3333-444444444444',
      friend: 'Grace Hopper',
      option: 2,
      outcome: 'agreed',
    },
    {
      id: 'rec-2',
      proposal: 'bbbbbbbb-1111-2222-3333-444444444444',
      friend: 'Margaret Hamilton',
      option: 1,
      outcome: 'agreed',
    },
  ];

  await page.route('**/api/v1/friends', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fourFriends) }),
  );
  await page.route('**/api/v1/decision-changes', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        requests: {
          order: sampleRequests.map((_, idx) => -1 - idx),
          changed: sampleRequests.map((row, idx) => ({ tag: `req-${idx}`, row })),
        },
        receipts: {
          order: sampleReceipts.map((_, idx) => -1 - idx),
          changed: sampleReceipts.map((row, idx) => ({ tag: `rec-${idx}`, row })),
        },
      }),
    }),
  );

  // 1. Friends filter (>= 4 friends) + "/" keyboard focus + live count + zero-match + Escape clear
  await page.locator('nav a[href="#friends"]').click();
  await page.locator('[data-friend-filter]').waitFor({ timeout: 10000 });
  await page.locator('h1').click();
  await page.keyboard.press('/');
  const focusedId = await page.evaluate(() => document.activeElement?.id ?? '');
  assert.equal(focusedId, 'friend-filter-input', '"/" shortcut must focus friend filter input');
  await page.locator('[data-friend-filter]').fill('grace');
  assert.equal(await page.locator('[data-friend-filter-count]').textContent(), '1 of 4');
  assert.equal(await page.locator('table.friend-table tbody tr:not([hidden])').count(), 1);
  await assertDesignInvariants(page, 'friends-filter-1440');
  if (captureDir) {
    await page.screenshot({ path: join(captureDir, 'friends-filter-1440.png'), fullPage: true });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(page, 'friends-filter-390');
  if (captureDir) {
    await page.screenshot({ path: join(captureDir, 'friends-filter-390.png'), fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // Live refresh on #friends preserves active filter query, match count, focus, and caret position
  await page.evaluate(() => {
    const input = document.getElementById('friend-filter-input') as HTMLInputElement | null;
    input?.focus();
    input?.setSelectionRange(3, 3);
  });
  const fiveFriends = [
    ...fourFriends,
    {
      id: 'f5',
      state: 'accepted',
      direction: 'received',
      peer: { name: 'Grace Kelly', handle: 'grace_k' },
      outgoing: { invite: true },
      incoming: { invite: true },
    },
  ];
  await page.unroute('**/api/v1/friends');
  await page.route('**/api/v1/friends', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fiveFriends) }),
  );
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(
    () => document.querySelector('[data-friend-filter-count]')?.textContent === '2 of 5',
    { timeout: 10000 },
  );
  assert.equal(await page.locator('table.friend-table tbody tr:not([hidden])').count(), 2);
  const preservedFriendFilter = await page.evaluate(() => {
    const input = document.getElementById('friend-filter-input') as HTMLInputElement | null;
    return {
      activeId: document.activeElement?.id ?? '',
      value: input?.value ?? '',
      selStart: input?.selectionStart ?? -1,
      selEnd: input?.selectionEnd ?? -1,
    };
  });
  assert.deepEqual(preservedFriendFilter, {
    activeId: 'friend-filter-input',
    value: 'grace',
    selStart: 3,
    selEnd: 3,
  });

  // Navigating away from #friends and back clears the transient filter query
  await page.locator('nav a[href="#desk"]').click();
  await page.locator('nav a[href="#desk"][aria-current="page"]').waitFor({ timeout: 10000 });
  await page.locator('nav a[href="#friends"]').click();
  await page.locator('nav a[href="#friends"][aria-current="page"]').waitFor({ timeout: 10000 });
  await page.locator('[data-friend-filter]').waitFor({ timeout: 10000 });
  assert.equal(await page.locator('[data-friend-filter]').inputValue(), '');
  assert.equal(await page.locator('[data-friend-filter-count]').textContent(), '');
  assert.equal(await page.locator('table.friend-table tbody tr:not([hidden])').count(), 5);

  await page.locator('[data-friend-filter]').fill('zzz_nomatch');
  await page.locator('[data-friend-filter-empty]:not([hidden])').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('[data-friend-filter]').inputValue(), '');
  assert.equal(await page.locator('table.friend-table tbody tr:not([hidden])').count(), 5);

  // 2. Requests segmented filter (All / Open / Receipts) — < 4 items keeps search hidden
  await page.locator('nav a[href="#requests"]').click();
  await page.locator('[data-requests-filter="all"]').waitFor({ timeout: 10000 });
  assert.equal(
    await page.locator('[data-requests-search]').count(),
    0,
    '#requests search bar must stay hidden when total open + receipt items < 4',
  );
  await assertDesignInvariants(page, 'requests-filter-1440');
  if (captureDir) {
    await page.screenshot({ path: join(captureDir, 'requests-filter-1440.png'), fullPage: true });
  }
  await page.locator('[data-requests-filter="open"]').click();
  assert.equal(await page.locator('[data-requests-section="open"]').isVisible(), true);
  assert.equal(await page.locator('[data-requests-section="receipts"]').isVisible(), false);
  await page.locator('[data-requests-filter="receipts"]').click();
  assert.equal(await page.locator('[data-requests-section="open"]').isVisible(), false);
  assert.equal(await page.locator('[data-requests-section="receipts"]').isVisible(), true);
  await page.locator('[data-requests-filter="all"]').click();
  assert.equal(await page.locator('[data-requests-section="open"]').isVisible(), true);
  assert.equal(await page.locator('[data-requests-section="receipts"]').isVisible(), true);

  // 3. Requests instant search filter (>= 4 items) + tabs + "/" focus + empty state + Escape clear
  const expandedRequests = [
    ...sampleRequests,
    {
      id: 'req-open-2',
      proposal: '22222222-3333-4444-5555-666666666666',
      friend: 'Linus Torvalds',
      status: 'pending',
      direction: 'received',
      optionCount: 2,
    },
  ];
  const expandedReceipts = [
    ...sampleReceipts,
    {
      id: 'rec-3',
      proposal: 'cccccccc-1111-2222-3333-444444444444',
      friend: 'Ada Lovelace',
      option: null,
      outcome: 'no_agreement',
    },
    {
      id: 'rec-4',
      proposal: 'dddddddd-1111-2222-3333-444444444444',
      friend: 'Linus Torvalds',
      option: null,
      outcome: 'unavailable',
    },
  ];
  await page.unroute('**/api/v1/decision-changes');
  await page.route('**/api/v1/decision-changes', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        requests: {
          order: expandedRequests.map((_, idx) => -1 - idx),
          changed: expandedRequests.map((row, idx) => ({ tag: `req-exp-${idx}`, row })),
        },
        receipts: {
          order: expandedReceipts.map((_, idx) => -1 - idx),
          changed: expandedReceipts.map((row, idx) => ({ tag: `rec-exp-${idx}`, row })),
        },
      }),
    }),
  );
  await page.locator('nav a[href="#friends"]').click();
  await page.locator('[data-friend-filter]').waitFor({ timeout: 10000 });
  await page.locator('nav a[href="#requests"]').click();
  await page.locator('[data-requests-search]').waitFor({ timeout: 10000 });
  assert.equal(
    await page.locator('[data-requests-search]').getAttribute('placeholder'),
    'Filter by friend, @handle, or ID',
    '#requests search placeholder must advertise friend, @handle, or ID',
  );

  // "/" shortcut focuses #requests-filter-input
  await page.locator('h1').click();
  await page.keyboard.press('/');
  const reqFocusedId = await page.evaluate(() => document.activeElement?.id ?? '');
  assert.equal(reqFocusedId, 'requests-filter-input', '"/" shortcut must focus requests search input');

  // Filter by @handle (handle differs from display name) across open + receipts
  await page.locator('[data-requests-search]').fill('@ada_love');
  assert.equal(await page.locator('[data-requests-search-count]').textContent(), '2 of 6');
  assert.equal(
    await page.locator('[data-requests-section="open"] [data-request-search]:not([hidden])').count(),
    1,
  );
  assert.equal(
    await page.locator('[data-requests-section="receipts"] [data-request-search]:not([hidden])').count(),
    1,
  );
  await assertDesignInvariants(page, 'requests-handle-filter-1440');
  if (captureDir) {
    await page.screenshot({
      path: join(captureDir, 'requests-handle-filter-1440.png'),
      animations: 'disabled',
    });
  }

  // Mobile 390px and 320px captures with active @handle filter + stacked toolbar
  await page.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(page, 'requests-handle-filter-390');
  if (captureDir) {
    await page.screenshot({
      path: join(captureDir, 'requests-handle-filter-390.png'),
      animations: 'disabled',
    });
  }
  await page.setViewportSize({ width: 320, height: 680 });
  await assertDesignInvariants(page, 'requests-handle-filter-320');
  if (captureDir) {
    await page.screenshot({
      path: join(captureDir, 'requests-handle-filter-320.png'),
      animations: 'disabled',
    });
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // Filter by @handle matching a receipt only, and handle without leading "@"
  await page.locator('[data-requests-search]').fill('@grace_h');
  assert.equal(await page.locator('[data-requests-search-count]').textContent(), '1 of 6');
  assert.equal(await page.locator('[data-requests-section="open"]').isVisible(), false);
  assert.equal(await page.locator('[data-requests-section="receipts"]').isVisible(), true);
  await page.locator('[data-requests-search]').fill('linus_t');
  assert.equal(await page.locator('[data-requests-search-count]').textContent(), '2 of 6');

  // Filter by friend name across open + receipts
  await page.locator('[data-requests-search]').fill('ada');
  assert.equal(await page.locator('[data-requests-search-count]').textContent(), '2 of 6');
  assert.equal(
    await page.locator('[data-requests-section="open"] [data-request-search]:not([hidden])').count(),
    1,
  );
  assert.equal(
    await page.locator('[data-requests-section="receipts"] [data-request-search]:not([hidden])').count(),
    1,
  );
  await assertDesignInvariants(page, 'requests-search-1440');
  if (captureDir) {
    await page.screenshot({ path: join(captureDir, 'requests-search-1440.png'), animations: 'disabled' });
  }

  // Mobile 390px and 320px captures with active search + stacked toolbar
  await page.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(page, 'requests-search-390');
  if (captureDir) {
    await page.screenshot({ path: join(captureDir, 'requests-search-390.png'), animations: 'disabled' });
  }
  await page.setViewportSize({ width: 320, height: 680 });
  await assertDesignInvariants(page, 'requests-search-320');
  if (captureDir) {
    await page.screenshot({ path: join(captureDir, 'requests-search-320.png'), animations: 'disabled' });
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // Filter by outcome ("no agreement" and "unavailable") hides empty open section
  await page.locator('[data-requests-search]').fill('no agreement');
  assert.equal(await page.locator('[data-requests-search-count]').textContent(), '1 of 6');
  assert.equal(await page.locator('[data-requests-section="open"]').isVisible(), false);
  assert.equal(await page.locator('[data-requests-section="receipts"]').isVisible(), true);

  await page.locator('[data-requests-search]').fill('unavailable');
  assert.equal(await page.locator('[data-requests-search-count]').textContent(), '1 of 6');

  // Filter by proposal/receipt ID
  await page.locator('[data-requests-search]').fill('bbbbbbbb');
  assert.equal(await page.locator('[data-requests-search-count]').textContent(), '1 of 6');
  await page.locator('[data-requests-search]').fill('rec-3');
  assert.equal(await page.locator('[data-requests-search-count]').textContent(), '1 of 6');

  // Tab scoping: Open tab with "agreed" shows 0 of 2 and tab-specific empty state
  await page.locator('[data-requests-search]').fill('agreed');
  assert.equal(await page.locator('[data-requests-search-count]').textContent(), '2 of 6');
  await page.locator('[data-requests-filter="receipts"]').click();
  assert.equal(await page.locator('[data-requests-search-count]').textContent(), '2 of 4');
  await page.locator('[data-requests-filter="open"]').click();
  assert.equal(await page.locator('[data-requests-search-count]').textContent(), '0 of 2');
  assert.equal(
    await page.locator('[data-requests-search-empty-text]').textContent(),
    'No open requests match "agreed".',
  );
  await page.locator('[data-requests-filter="all"]').click();

  // Zero-match empty state with @handle preserves raw "@unknown_handle" text
  await page.locator('[data-requests-search]').fill('@unknown_handle');
  await page.locator('[data-requests-search-empty]:not([hidden])').waitFor();
  assert.equal(
    await page.locator('[data-requests-search-empty-text]').textContent(),
    'No requests match "@unknown_handle".',
  );

  // Zero-match empty state on All tab + Clear filter button
  await page.locator('[data-requests-search]').fill('zzz_nomatch');
  await page.locator('[data-requests-search-empty]:not([hidden])').waitFor();
  assert.equal(await page.locator('[data-requests-search-count]').textContent(), '0 of 6');
  assert.equal(
    await page.locator('[data-requests-search-empty-text]').textContent(),
    'No requests match "zzz_nomatch".',
  );
  assert.equal(await page.locator('[data-requests-section="open"]').isVisible(), false);
  assert.equal(await page.locator('[data-requests-section="receipts"]').isVisible(), false);
  await assertDesignInvariants(page, 'requests-search-empty-1440');
  if (captureDir) {
    await page.screenshot({
      path: join(captureDir, 'requests-search-empty-1440.png'),
      animations: 'disabled',
    });
  }
  await page.locator('[data-clear-requests-search]').click();
  assert.equal(await page.locator('[data-requests-search]').inputValue(), '');
  assert.equal(await page.locator('[data-requests-search-count]').textContent(), '');
  assert.equal(await page.evaluate(() => document.activeElement?.id ?? ''), 'requests-filter-input');
  assert.equal(await page.locator('[data-requests-section="open"]').isVisible(), true);
  assert.equal(await page.locator('[data-requests-section="receipts"]').isVisible(), true);

  // Live refresh preserves active @handle query, focus, and caret position
  await page.locator('[data-requests-search]').fill('@ada_love');
  await page.evaluate(() => {
    const input = document.getElementById('requests-filter-input') as HTMLInputElement | null;
    input?.focus();
    input?.setSelectionRange(4, 4);
  });
  const liveReceipts = [
    ...expandedReceipts,
    {
      id: 'rec-5',
      proposal: 'eeeeeeee-1111-2222-3333-444444444444',
      friend: 'Ada Lovelace',
      option: 3,
      outcome: 'agreed',
    },
  ];
  await page.unroute('**/api/v1/decision-changes');
  await page.route('**/api/v1/decision-changes', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        requests: {
          order: expandedRequests.map((_, idx) => -1 - idx),
          changed: expandedRequests.map((row, idx) => ({ tag: `req-live-${idx}`, row })),
        },
        receipts: {
          order: liveReceipts.map((_, idx) => -1 - idx),
          changed: liveReceipts.map((row, idx) => ({ tag: `rec-live-${idx}`, row })),
        },
      }),
    }),
  );
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(
    () => document.querySelector('[data-requests-search-count]')?.textContent === '3 of 7',
    { timeout: 10000 },
  );
  const preservedState = await page.evaluate(() => {
    const input = document.getElementById('requests-filter-input') as HTMLInputElement | null;
    return {
      activeId: document.activeElement?.id ?? '',
      value: input?.value ?? '',
      selStart: input?.selectionStart ?? -1,
      selEnd: input?.selectionEnd ?? -1,
    };
  });
  assert.deepEqual(preservedState, {
    activeId: 'requests-filter-input',
    value: '@ada_love',
    selStart: 4,
    selEnd: 4,
  });

  // Escape clears non-empty query
  await page.locator('[data-requests-search]').fill('linus');
  assert.equal(await page.locator('[data-requests-search-count]').textContent(), '2 of 7');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('[data-requests-search]').inputValue(), '');
  assert.equal(await page.locator('[data-requests-search-count]').textContent(), '');

  assert.deepEqual(pageErrors, []);
});

test('mobile #friends add jump, inline #agents check connection, and resilient live-status banner work cleanly', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  async function snap(name: string): Promise<void> {
    if (!captureDir) return;
    await page.evaluate(() => {
      document.documentElement.style.scrollBehavior = 'auto';
      window.scrollTo(0, 0);
    });
    await page.screenshot({ path: join(captureDir, `${name}.png`), fullPage: true, animations: 'disabled' });
  }

  await register(page, stack.origin, 'Jordan Reyes');

  // Live-status bar must stay hidden on healthy signed-in load
  assert.equal(await page.locator('#live-status').isHidden(), true, '#live-status must stay hidden when online');

  // 1. Mobile #friends header "Add a friend" quick-jump
  await page.locator('nav a[href="#friends"]').click();
  await page.getByRole('heading', { name: 'Friends', exact: true }).waitFor();
  const mobileAddBtn = page.locator('button.mobile-add-friend');
  assert.equal(await mobileAddBtn.isVisible(), false, 'mobile Add a friend button must be hidden on desktop');

  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await mobileAddBtn.isVisible(), true, 'mobile Add a friend button must be visible at 390px');
  await assertDesignInvariants(page, 'friends-mobile-add-390');
  await snap('friends-mobile-add-390');
  await mobileAddBtn.click();
  const focusedName = await page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.name ?? '');
  assert.equal(focusedName, 'query', 'clicking mobile Add a friend must focus handle lookup input');

  await page.setViewportSize({ width: 320, height: 680 });
  await assertDesignInvariants(page, 'friends-mobile-add-320');
  await snap('friends-mobile-add-320');
  await page.setViewportSize({ width: 1440, height: 900 });

  // 2. Inline "Check connection" on unverified #agents rows
  const remoteAgent = await page.evaluate(async () => {
    const r = await fetch('/api/v1/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Jordan Claude',
        host: 'remote-mcp',
        scopes: ['friends', 'requests', 'receipts'],
      }),
    });
    const ag = (await r.json()) as { id: string; revision: number };
    const m = await fetch(`/api/v1/agents/${ag.id}/hosted`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: ag.revision }),
    });
    const tok = ((await m.json()) as { token: string }).token;
    return { id: ag.id, tok };
  });

  await page.goto(`${stack.origin}/#agents`);
  await page.reload();
  const agentRow = page.locator(`[data-agent-row="${remoteAgent.id}"]`);
  await agentRow.waitFor({ timeout: 10000 });
  const inlineCheck = agentRow.locator(`button[data-check-agent="${remoteAgent.id}"]`);
  assert.equal(await inlineCheck.isVisible(), true, 'unverified agent row must show inline Check connection');

  await assertDesignInvariants(page, 'agents-inline-check-1440');
  await snap('agents-inline-check-1440');
  await page.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(page, 'agents-inline-check-390');
  await snap('agents-inline-check-390');
  await page.setViewportSize({ width: 320, height: 680 });
  await assertDesignInvariants(page, 'agents-inline-check-320');
  await page.setViewportSize({ width: 1440, height: 900 });

  // Click while still unverified -> stays pending with clear announcement
  await inlineCheck.click();
  await page.getByText('Still waiting for Jordan Claude to connect.').waitFor({ timeout: 5000 });
  assert.equal(await inlineCheck.isVisible(), true);

  // Verify via real /mcp connection_status -> row flips to verified and inline Check connection disappears
  const mcpRes = await fetch(`${stack.origin}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${remoteAgent.tok}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'connection_status', arguments: {} },
    }),
  });
  assert.equal(mcpRes.status, 200);
  await inlineCheck.click({ timeout: 1500 }).catch(() => {});
  await inlineCheck.waitFor({ state: 'detached', timeout: 10000 });
  await agentRow.getByText(/Connection verified/).waitFor({ timeout: 5000 });

  // 3. Resilient live-status bar on #desk when offline -> recovers on Reconnect
  await page.locator('nav a[href="#desk"]').click();
  await page.getByRole('heading', { name: /Jordan’s desk/ }).waitFor();
  await ctx.setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  const liveStatus = page.locator('#live-status');
  await liveStatus.waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await page.locator('#live-status-text').textContent(), 'Offline. Waiting for network...');
  await assertDesignInvariants(page, 'live-status-offline-1440');
  await snap('live-status-offline-1440');

  await page.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(page, 'live-status-offline-390');
  await snap('live-status-offline-390');
  await page.setViewportSize({ width: 320, height: 680 });
  await assertDesignInvariants(page, 'live-status-offline-320');
  await page.setViewportSize({ width: 1440, height: 900 });

  // Returning online auto-recovers and hides #live-status
  await ctx.setOffline(false);
  await liveStatus.waitFor({ state: 'hidden', timeout: 10000 });
  await page.getByText('Back online.').waitFor({ timeout: 5000 });

  // Manual Reconnect button also recovers immediately when banner is shown
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await liveStatus.waitFor({ state: 'visible', timeout: 5000 });
  await page.locator('button[data-reconnect-live]').click();
  await liveStatus.waitFor({ state: 'hidden', timeout: 10000 });
  await page.getByText('Back online.').waitFor({ timeout: 5000 });

  assert.deepEqual(pageErrors, []);
});

test('topbar pending counts, dirty form Unsaved changes cue, and 1-click #friend/:id handle copy work cleanly', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  async function snap(name: string): Promise<void> {
    if (!captureDir) return;
    await page.evaluate(() => {
      document.documentElement.style.scrollBehavior = 'auto';
      window.scrollTo(0, 0);
    });
    await page.screenshot({ path: join(captureDir, `${name}.png`), fullPage: true, animations: 'disabled' });
  }

  await register(page, stack.origin, 'Taylor Brooks');

  // With 0 pending invites and 0 open requests, nav count spans stay hidden
  assert.equal(await page.locator('[data-nav-count="friends"]').isHidden(), true);
  assert.equal(await page.locator('[data-nav-count="requests"]').isHidden(), true);

  // Route 1 incoming pending friend, 1 accepted friend, and 1 open request (+ matching meeting ID to verify dedupe)
  const acceptedFriendId = '11111111-1111-4111-8111-111111111111';
  const openId = '22222222-2222-4222-8222-222222222222';
  await page.route('**/api/v1/friends', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        {
          id: acceptedFriendId,
          state: 'accepted',
          direction: 'received',
          peer: { name: 'Ada Lovelace', handle: 'ada_lovelace' },
          outgoing: { invite: true, revision: 1 },
          incoming: { invite: true },
        },
        {
          id: '11111111-2222-4333-8444-555555555555',
          state: 'pending',
          direction: 'received',
          peer: { name: 'Grace Hopper', handle: 'grace_hopper' },
          outgoing: { invite: false, revision: 1 },
          incoming: { invite: false },
        },
        {
          id: '11111111-3333-4444-8555-666666666666',
          state: 'pending',
          direction: 'sent',
          peer: { name: 'Alan Turing', handle: 'alan_turing' },
          outgoing: { invite: false, revision: 1 },
          incoming: { invite: false },
        },
      ]),
    });
  });
  await page.route(`**/api/v1/friends/${acceptedFriendId}/profile`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        fields: ['dining_preferences', 'cuisine', 'budget'],
        dailyLimit: 24,
        revision: 1,
        inheritsDefault: true,
      }),
    }),
  );
  await page.route('**/api/v1/decision-changes', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        requests: {
          order: [-1],
          changed: [
            {
              tag: 'req-open-1',
              row: {
                id: openId,
                friend: 'Ada Lovelace',
                status: 'approved',
                direction: 'outgoing',
                releaseAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
                optionCount: 3,
              },
            },
          ],
        },
        receipts: { order: [], changed: [] },
      }),
    }),
  );
  await page.route('**/api/v1/meetings', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        {
          id: openId,
          friend: 'Ada Lovelace',
          status: 'approved',
          direction: 'outgoing',
          releaseAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
        },
      ]),
    }),
  );

  // 1. Quiet topbar pending-action counts (1440px & 320px single-row fit + dedupe)
  await page.reload();
  await page.getByRole('heading', { name: /Taylor’s desk/ }).waitFor({ timeout: 10000 });
  assert.equal(await page.locator('[data-nav-count="friends"]').textContent(), '1');
  assert.equal(await page.locator('[data-nav-count="requests"]').textContent(), '1');
  assert.equal(await page.locator('[data-nav-count="friends"]').isVisible(), true);
  assert.equal(await page.locator('[data-nav-count="requests"]').isVisible(), true);
  await assertDesignInvariants(page, 'nav-counts-1440');
  await snap('nav-counts-1440');

  await page.setViewportSize({ width: 320, height: 680 });
  await assertDesignInvariants(page, 'nav-counts-320');
  await snap('nav-counts-320');
  await page.setViewportSize({ width: 1440, height: 900 });

  // 2. Calm "Unsaved changes" cue on #settings (and clears on save)
  await page.locator('nav a[href="#settings"]').click();
  await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor();
  assert.equal(await page.locator('[data-unsaved-cue]').count(), 0);
  const defaultRulesForm = page.locator('form[data-op="default-rules"]');
  await defaultRulesForm.locator('input[name="profileField"]').first().click();
  await defaultRulesForm.locator('[data-unsaved-cue]').waitFor({ state: 'visible' });
  assert.equal(await defaultRulesForm.locator('[data-unsaved-cue]').textContent(), 'Unsaved changes');
  const consentForm = page.locator('form[data-op="consent"]');
  await consentForm.locator('input[name="consent"][value="off"]').check();
  await consentForm.locator('[data-unsaved-cue]').waitFor({ state: 'visible' });
  await assertDesignInvariants(page, 'dirty-cue-settings-1440');
  await snap('dirty-cue-settings-1440');

  // Saving clears the Unsaved changes cue
  await defaultRulesForm.getByRole('button', { name: 'Save default rules' }).click();
  await page.getByText('Default sharing rules saved.').waitFor({ timeout: 10000 });
  assert.equal(await page.locator('form[data-op="default-rules"] [data-unsaved-cue]').count(), 0);

  // Non-tracked forms (e.g. #agents/link creation) must NOT show Unsaved changes
  await page.locator('nav a[href="#agents"]').click();
  await page.getByRole('heading', { name: 'Agents', exact: true }).waitFor();
  await page.getByRole('link', { name: 'Link an agent' }).click();
  await page.getByLabel('Agent name').fill('Test Agent');
  assert.equal(await page.locator('[data-unsaved-cue]').count(), 0);

  // 3. 1-click copy @handle + dirty cue on #friend/:id
  await page.goto(`${stack.origin}/#friend/${acceptedFriendId}`);
  await page.getByRole('heading', { name: 'Ada Lovelace', exact: true }).waitFor({ timeout: 10000 });
  const handleBtn = page.locator('button[data-copy-handle="@ada_lovelace"]');
  assert.equal(await handleBtn.isVisible(), true);

  // Capture 390px before clicking copy so resting "Copy handle" is verified cleanly
  await page.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(page, 'friend-handle-copy-390');
  await snap('friend-handle-copy-390');

  // Toggle permissions on #friend/:id at 390px -> verify Unsaved changes cue wraps cleanly
  const grantForm = page.locator('form[data-op="grant"]');
  await grantForm.locator('input[name="invite"]').click();
  await grantForm.locator('[data-unsaved-cue]').waitFor({ state: 'visible' });
  const profileForm = page.locator('form[data-op="friend-profile"]');
  await profileForm.locator('input[name="profileField"]').first().click();
  await profileForm.locator('[data-unsaved-cue]').waitFor({ state: 'visible' });
  await assertDesignInvariants(page, 'dirty-cue-friend-390');
  await snap('dirty-cue-friend-390');

  // Desktop 1440px click 1-click Copy handle -> clipboard + live confirmation + toast
  await page.setViewportSize({ width: 1440, height: 900 });
  await handleBtn.click();
  await page.locator('button[data-copy-handle="@ada_lovelace"][data-copied="true"]').waitFor({ timeout: 5000 });
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '@ada_lovelace');
  await page.getByText('Handle copied to clipboard.').waitFor({ timeout: 5000 });
  await assertDesignInvariants(page, 'friend-handle-copy-1440');
  await snap('friend-handle-copy-1440');

  assert.deepEqual(pageErrors, []);
});

test('#settings 1-click Copy handle and modal Escape/backdrop/focus-return ergonomics work across views', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  async function snap(name: string): Promise<void> {
    if (!captureDir) return;
    const orig = page.viewportSize();
    const fullHeight = await page.evaluate(() => {
      document.documentElement.style.scrollBehavior = 'auto';
      window.scrollTo(0, 0);
      return Math.ceil(document.documentElement.scrollHeight);
    });
    if (orig && fullHeight > orig.height) {
      await page.setViewportSize({ width: orig.width, height: fullHeight });
    }
    await page.screenshot({
      path: join(captureDir, `${name}.png`),
      fullPage: true,
      animations: 'disabled',
    });
    if (orig && fullHeight > orig.height) {
      await page.setViewportSize(orig);
    }
  }

  await register(page, stack.origin, 'Morgan Ellis');

  // 1. #settings 1-click Copy handle parity + responsive layout at 390px / 320px / 1440px
  await page.locator('nav a[href="#settings"]').click();
  await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor();
  const settingsHandleBtn = page.locator('button.desk-handle-btn.settings-handle-btn[data-copy-handle]');
  await settingsHandleBtn.waitFor({ state: 'visible' });
  const expectedHandle = (await page.locator('#current-handle').textContent())?.trim() ?? '';
  assert.match(expectedHandle, /^@.+/, '#current-handle must display @handle');
  assert.equal(await settingsHandleBtn.getAttribute('data-copy-handle'), expectedHandle);

  const btnBox = await settingsHandleBtn.boundingBox();
  assert.ok(btnBox && btnBox.height >= 44, 'settings handle copy button must be >= 44px tall');

  await page.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(page, 'settings-handle-copy-390');
  await snap('settings-handle-copy-390');

  await page.setViewportSize({ width: 320, height: 680 });
  await assertDesignInvariants(page, 'settings-handle-copy-320');
  await snap('settings-handle-copy-320');

  await page.setViewportSize({ width: 1440, height: 900 });
  await settingsHandleBtn.click();
  await page.locator('button.settings-handle-btn[data-copied="true"]').waitFor({ timeout: 5000 });
  assert.equal(
    await settingsHandleBtn.locator('[data-handle-cue]').textContent(),
    'Handle copied ✓',
  );
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), expectedHandle);
  await page.getByText('Handle copied to clipboard.').waitFor({ timeout: 5000 });
  await assertDesignInvariants(page, 'settings-handle-copy-1440');
  await snap('settings-handle-copy-1440');

  // 2. #requests modal Escape, drag-safeguard, backdrop click, and focus return
  const sampleReceipt = {
    id: 'rec-focus-0001-aaaa-bbbb-cccc',
    proposal: 'prop-focus-0001-aaaa-bbbb-cccc',
    friend: 'Ada Lovelace',
    outcome: 'agreed',
    option: 2,
    createdAt: new Date().toISOString(),
  };
  await page.route('**/api/v1/receipts', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([sampleReceipt]),
    }),
  );
  await page.route('**/api/v1/decision-changes*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        requests: { order: [], changed: [] },
        receipts: { order: [-1], changed: [{ tag: 'rec-0', row: sampleReceipt }] },
      }),
    }),
  );

  await page.locator('nav a[href="#requests"]').click();
  const viewReceiptBtn = page.locator(`button[data-receipt="${sampleReceipt.id}"]`);
  await viewReceiptBtn.waitFor({ state: 'visible', timeout: 10000 });
  await viewReceiptBtn.click();
  const overlay = page.locator('dialog#overlay[open]');
  await overlay.waitFor({ state: 'visible' });

  // Drag starting inside dialog and releasing on backdrop must NOT close dialog
  const titleBox = await page.locator('#dialog-title').boundingBox();
  assert.ok(titleBox, '#dialog-title bounding box must exist');
  await page.mouse.move(titleBox.x + 10, titleBox.y + 10);
  await page.mouse.down();
  await page.mouse.move(8, 8);
  await page.mouse.up();
  assert.equal(await overlay.isVisible(), true, 'drag from modal content to backdrop must not close modal');

  // Escape closes dialog and returns focus to View receipt button
  await page.keyboard.press('Escape');
  await overlay.waitFor({ state: 'hidden' });
  const focusedAfterEsc = await page.evaluate(
    () => (document.activeElement as HTMLElement | null)?.dataset.receipt ?? '',
  );
  assert.equal(
    focusedAfterEsc,
    sampleReceipt.id,
    'Escape must return focus to the View receipt trigger button',
  );
  await snap('modal-focus-return-1440');

  // Re-open and dismiss via backdrop click -> returns focus to View receipt button
  await viewReceiptBtn.click();
  await overlay.waitFor({ state: 'visible' });
  await page.mouse.click(8, 8);
  await overlay.waitFor({ state: 'hidden' });
  const focusedAfterBackdrop = await page.evaluate(
    () => (document.activeElement as HTMLElement | null)?.dataset.receipt ?? '',
  );
  assert.equal(
    focusedAfterBackdrop,
    sampleReceipt.id,
    'backdrop click must return focus to the View receipt trigger button',
  );

  // 3. #agent/:id Disconnect confirmation modal Escape & Cancel focus return
  const createdAgent = await page.evaluate(async () => {
    const r = await fetch('/api/v1/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Morgan Codex',
        host: 'codex',
        scopes: ['friends', 'requests', 'receipts'],
      }),
    });
    return (await r.json()) as { id: string };
  });
  await page.goto(`${stack.origin}/#agent/${createdAgent.id}`);
  const disconnectBtn = page.locator(`button[data-disconnect="${createdAgent.id}"]`);
  await disconnectBtn.waitFor({ state: 'visible', timeout: 10000 });

  await disconnectBtn.click();
  await overlay.waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await overlay.waitFor({ state: 'hidden' });
  const focusedAfterAgentEsc = await page.evaluate(
    () => (document.activeElement as HTMLElement | null)?.dataset.disconnect ?? '',
  );
  assert.equal(
    focusedAfterAgentEsc,
    createdAgent.id,
    'Escape on Disconnect modal must return focus to Disconnect button',
  );

  await disconnectBtn.click();
  await overlay.waitFor({ state: 'visible' });
  await page.locator('#cancel-action').click();
  await overlay.waitFor({ state: 'hidden' });
  const focusedAfterCancel = await page.evaluate(
    () => (document.activeElement as HTMLElement | null)?.dataset.disconnect ?? '',
  );
  assert.equal(
    focusedAfterCancel,
    createdAgent.id,
    'Cancel on Disconnect modal must return focus to Disconnect button',
  );

  assert.deepEqual(pageErrors, []);
});

test('#friends 1-click Copy handle parity works across desktop and mobile viewports', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  async function snap(name: string): Promise<void> {
    if (!captureDir) return;
    const orig = page.viewportSize();
    const fullHeight = await page.evaluate(() => {
      document.documentElement.style.scrollBehavior = 'auto';
      window.scrollTo(0, 0);
      return Math.ceil(document.documentElement.scrollHeight);
    });
    if (orig && fullHeight > orig.height) {
      await page.setViewportSize({ width: orig.width, height: fullHeight });
    }
    await page.screenshot({
      path: join(captureDir, `${name}.png`),
      fullPage: true,
      animations: 'disabled',
    });
    if (orig && fullHeight > orig.height) {
      await page.setViewportSize(orig);
    }
  }

  await register(page, stack.origin, 'Morgan Ellis');

  await page.locator('nav a[href="#friends"]').click();
  await page.getByRole('heading', { name: 'Friends', exact: true }).waitFor();

  const friendsHandleBtn = page.locator(
    '.your-handle button.desk-handle-btn.friends-handle-btn[data-copy-handle]',
  );
  await friendsHandleBtn.waitFor({ state: 'visible' });
  const expectedHandle =
    (await friendsHandleBtn.locator('.desk-handle-tag').textContent())?.trim() ?? '';
  assert.match(expectedHandle, /^@.+/, 'friends handle button must display @handle');
  assert.equal(await friendsHandleBtn.getAttribute('data-copy-handle'), expectedHandle);
  assert.equal(await friendsHandleBtn.getAttribute('aria-label'), `Copy handle ${expectedHandle}`);

  const btnBox = await friendsHandleBtn.boundingBox();
  assert.ok(btnBox && btnBox.height >= 44, 'friends handle copy button must be >= 44px tall');
  const changeLink = page.locator('.your-handle a[href="#settings"]');
  const linkBox = await changeLink.boundingBox();
  assert.ok(
    btnBox && linkBox && linkBox.y >= btnBox.y + btnBox.height,
    'Change public handle link must sit below the handle copy button',
  );

  await page.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(page, 'friends-handle-copy-390');
  await snap('friends-handle-copy-390');

  await page.setViewportSize({ width: 320, height: 680 });
  await assertDesignInvariants(page, 'friends-handle-copy-320');
  await snap('friends-handle-copy-320');

  await page.setViewportSize({ width: 1440, height: 900 });
  await friendsHandleBtn.click();
  await page.locator('button.friends-handle-btn[data-copied="true"]').waitFor({ timeout: 5000 });
  assert.equal(
    await friendsHandleBtn.locator('[data-handle-cue]').textContent(),
    'Handle copied ✓',
  );
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), expectedHandle);
  await page.getByText('Handle copied to clipboard.').waitFor({ timeout: 5000 });
  await assertDesignInvariants(page, 'friends-handle-copy-1440');
  await snap('friends-handle-copy-1440');

  assert.deepEqual(pageErrors, []);
});

test('formatReceiptText formats 5-field receipts cleanly with zero em-dashes', () => {
  const agreed = formatReceiptText({
    id: '8a71e03a-1111-4222-8333-444444444444',
    friend: 'Robin Flynn',
    proposal: '4d2f9b1c-5555-4666-8777-888888888888',
    option: 2,
    outcome: 'agreed',
  });
  assert.equal(
    agreed,
    [
      'PocketVegas decision receipt',
      'Result: Option 2 agreed',
      'With: Robin Flynn',
      'Proposal reference: 4d2f9b1c-5555-4666-8777-888888888888',
      'Receipt ID: 8a71e03a-1111-4222-8333-444444444444',
    ].join('\n'),
  );
  assert.equal(/[—–]/.test(agreed), false);

  const noAgreement = formatReceiptText({
    id: '8a71e03a-1111-4222-8333-444444444444',
    friend: 'Robin Flynn',
    proposal: '4d2f9b1c-5555-4666-8777-888888888888',
    option: null,
    outcome: 'no_agreement',
  });
  assert.equal(
    noAgreement,
    [
      'PocketVegas decision receipt',
      'Result: No agreement',
      'With: Robin Flynn',
      'Proposal reference: 4d2f9b1c-5555-4666-8777-888888888888',
      'Receipt ID: 8a71e03a-1111-4222-8333-444444444444',
    ].join('\n'),
  );
  assert.equal(/[—–]/.test(noAgreement), false);
});

test('formatReceiptJson serializes the strict 5-field receipt contract', () => {
  const agreedJson = formatReceiptJson({
    id: '8a71e03a-1111-4222-8333-444444444444',
    friend: 'Robin Flynn',
    proposal: '4d2f9b1c-5555-4666-8777-888888888888',
    option: 2,
    outcome: 'agreed',
    kind: 'generic',
  } as Parameters<typeof formatReceiptJson>[0]);
  const agreedParsed = JSON.parse(agreedJson) as Record<string, unknown>;
  assert.deepEqual(Object.keys(agreedParsed), ['id', 'friend', 'proposal', 'option', 'outcome']);
  assert.deepEqual(agreedParsed, {
    id: '8a71e03a-1111-4222-8333-444444444444',
    friend: 'Robin Flynn',
    proposal: '4d2f9b1c-5555-4666-8777-888888888888',
    option: 2,
    outcome: 'agreed',
  });

  const noAgreementJson = formatReceiptJson({
    id: '8a71e03a-1111-4222-8333-444444444444',
    friend: 'Robin Flynn',
    proposal: '4d2f9b1c-5555-4666-8777-888888888888',
    option: null,
    outcome: 'no_agreement',
  });
  const noAgreementParsed = JSON.parse(noAgreementJson) as Record<string, unknown>;
  assert.deepEqual(Object.keys(noAgreementParsed), ['id', 'friend', 'proposal', 'option', 'outcome']);
  assert.equal(noAgreementParsed.option, null);
  assert.equal(noAgreementParsed.outcome, 'no_agreement');
});

test('friendPromptStarter selects host-aware wording and hides cleanly on ineligible states', () => {
  const baseState = {
    notice: {
      mode: 'full' as const,
      version: 'v1',
      termsVersion: 'v1',
      privacyVersion: 'v1',
      termsText: 'Terms',
      text: 'Notice',
      privacyParagraphs: ['Privacy'],
    },
    me: {
      id: 'me-1',
      name: 'Taylor Brooks',
      email: 'taylor@example.com',
      handle: 'taylor_b',
      handleClaimed: true,
      shareCode: 'CODE1234',
      consent: { allowed: true, version: 'v1', revision: 1 },
    },
    friends: [],
    agents: [],
    requests: [],
    meetings: [],
    receipts: [],
  } as Parameters<typeof friendPromptStarter>[0];

  const allowedFriend = {
    id: 'f-1',
    state: 'accepted' as const,
    direction: 'received' as const,
    revision: 1,
    peer: { name: 'Ada Lovelace', handle: 'ada_lovelace' },
    outgoing: { invite: true, revision: 1 },
    incoming: { invite: true, revision: 1 },
    canRouteMeeting: true,
  };

  // Hidden when no agents or unverified/unscoped agents
  assert.equal(friendPromptStarter(baseState, allowedFriend), '');
  assert.equal(
    friendPromptStarter(
      {
        ...baseState,
        agents: [
          {
            id: 'a-1',
            name: 'Codex',
            host: 'codex',
            state: 'linked',
            verifiedAt: null,
            scopes: ['requests', 'receipts'],
            accessFields: [],
            revision: 1,
          },
        ],
      },
      allowedFriend,
    ),
    '',
  );

  // Hidden in onboarding mode or when incoming.invite is false
  const verifiedCodex = {
    id: 'a-local',
    name: 'Codex',
    host: 'codex',
    state: 'linked' as const,
    verifiedAt: '2026-12-16T00:00:00Z',
    scopes: ['requests', 'receipts'],
    accessFields: [],
    revision: 1,
  };
  const verifiedRemote = {
    id: 'a-remote',
    name: 'Claude Remote',
    host: 'remote-mcp',
    state: 'linked' as const,
    verifiedAt: '2026-12-16T00:00:00Z',
    scopes: ['requests', 'receipts'],
    accessFields: [],
    revision: 1,
  };
  assert.equal(
    friendPromptStarter(
      { ...baseState, notice: { ...baseState.notice, mode: 'onboarding' }, agents: [verifiedCodex] },
      allowedFriend,
    ),
    '',
  );
  assert.equal(
    friendPromptStarter(
      { ...baseState, agents: [verifiedCodex] },
      { ...allowedFriend, incoming: { invite: false, revision: 1 } },
    ),
    '',
  );

  // Local native-chat preferred over remote MCP; meeting-routable prompt
  const localMeetingHtml = friendPromptStarter(
    { ...baseState, agents: [verifiedRemote, verifiedCodex] },
    allowedFriend,
  );
  assert.match(localMeetingHtml, /Ask Codex in chat to coordinate with Ada Lovelace:/);
  assert.match(localMeetingHtml, /Find a time for dinner with @ada_lovelace tomorrow\./);
  assert.equal(/[—–]/.test(localMeetingHtml), false);

  // Local connector without meeting routing -> numbered decision prompt
  const localNumberedHtml = friendPromptStarter(
    { ...baseState, agents: [verifiedCodex] },
    { ...allowedFriend, canRouteMeeting: false },
  );
  assert.match(localNumberedHtml, /Ask Codex in chat to start a numbered decision with Ada Lovelace:/);
  assert.match(
    localNumberedHtml,
    /Start a PocketVegas decision with @ada_lovelace to pick between 3 dinner spots\./,
  );

  // Remote MCP host -> HTTPS numbered decision prompt; peer name fallback when handle missing
  const remoteHtml = friendPromptStarter(
    { ...baseState, agents: [verifiedRemote] },
    { ...allowedFriend, peer: { name: 'Ada Lovelace', handle: '' } },
  );
  assert.match(remoteHtml, /Ask Claude Remote to start a numbered decision over HTTPS:/);
  assert.match(
    remoteHtml,
    /Start a PocketVegas decision with Ada Lovelace to pick between 3 dinner spots\./,
  );
});

test('#friend/:id shows 1-click decision prompt starter when allowed and hides when off', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  async function snap(name: string): Promise<void> {
    if (!captureDir) return;
    const orig = page.viewportSize();
    const fullHeight = await page.evaluate(() => {
      document.documentElement.style.scrollBehavior = 'auto';
      window.scrollTo(0, 0);
      return Math.ceil(document.documentElement.scrollHeight);
    });
    if (orig && fullHeight > orig.height) {
      await page.setViewportSize({ width: orig.width, height: fullHeight });
    }
    await page.screenshot({
      path: join(captureDir, `${name}.png`),
      fullPage: true,
      animations: 'disabled',
    });
    if (orig) await page.setViewportSize(orig);
  }

  await register(page, stack.origin, 'Morgan Chase');

  const allowedFriendId = 'aaaa1111-1111-4111-8111-111111111111';
  const offFriendId = 'bbbb2222-2222-4222-8222-222222222222';
  await page.route('**/api/v1/agents', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        {
          id: 'agent-local-1',
          name: 'Codex',
          host: 'codex',
          state: 'linked',
          verifiedAt: '2026-12-16T10:00:00Z',
          scopes: ['friends', 'requests', 'receipts'],
          accessFields: [],
          revision: 1,
          sourceReady: true,
          isolationVerified: true,
        },
      ]),
    });
  });
  await page.route('**/api/v1/friends', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        {
          id: allowedFriendId,
          state: 'accepted',
          direction: 'received',
          peer: { name: 'Ada Lovelace', handle: 'ada_lovelace' },
          outgoing: { invite: true, revision: 1 },
          incoming: { invite: true },
          canRouteMeeting: true,
        },
        {
          id: offFriendId,
          state: 'accepted',
          direction: 'sent',
          peer: { name: 'Grace Hopper', handle: 'grace_hopper' },
          outgoing: { invite: true, revision: 1 },
          incoming: { invite: false },
          canRouteMeeting: false,
        },
      ]),
    });
  });
  await page.route('**/api/v1/friends/*/profile', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        fields: ['dining_preferences', 'cuisine', 'budget'],
        dailyLimit: 24,
        revision: 1,
        inheritsDefault: true,
      }),
    }),
  );

  // 1. Allowed friend -> prompt starter visible on 390px and 320px resting state
  await page.goto(`${stack.origin}/#friend/${allowedFriendId}`);
  await page.getByRole('heading', { name: 'Ada Lovelace', exact: true }).waitFor({ timeout: 10000 });
  const starter = page.locator('[data-reverse-grant] .friend-prompt-starter');
  assert.equal(await starter.isVisible(), true);
  assert.equal(
    await page.locator('#friend-start-prompt').textContent(),
    'Find a time for dinner with @ada_lovelace tomorrow.',
  );

  await page.setViewportSize({ width: 390, height: 844 });
  await assertDesignInvariants(page, 'friend-prompt-390');
  await snap('friend-prompt-390');

  await page.setViewportSize({ width: 320, height: 680 });
  await assertDesignInvariants(page, 'friend-prompt-320');
  await snap('friend-prompt-320');

  // 2. Desktop 1440px click Copy prompt -> Copied ✓ + clipboard + floating toast
  await page.setViewportSize({ width: 1440, height: 900 });
  const copyBtn = page.locator('button[data-copy-setup="friend-start-prompt"]');
  await copyBtn.click();
  await page.locator('button[data-copy-setup="friend-start-prompt"][data-copied="true"]').waitFor({ timeout: 5000 });
  assert.equal(await copyBtn.textContent(), 'Copied ✓');
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    'Find a time for dinner with @ada_lovelace tomorrow.',
  );
  await page.getByText('Copied to clipboard.').waitFor({ timeout: 5000 });
  await assertDesignInvariants(page, 'friend-prompt-1440');
  await snap('friend-prompt-1440');

  // 3. Friend with incoming.invite = false -> starter stays cleanly hidden
  await page.goto(`${stack.origin}/#friend/${offFriendId}`);
  await page.getByRole('heading', { name: 'Grace Hopper', exact: true }).waitFor({ timeout: 10000 });
  assert.equal(await page.locator('.friend-prompt-starter').count(), 0);
  await assertDesignInvariants(page, 'friend-prompt-off-1440');
  await snap('friend-prompt-off-1440');

  assert.deepEqual(pageErrors, []);
});

test('closed Owner Console SSE stream auto-reconnects with backoff, visibility recovery, and zero post-signout leaks', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Devon Brooks');

  // Part A: SSE opens, then drops with HTTP 503 (EventSource.CLOSED) twice -> live-status banner ->
  // automatic bounded backoff recovery to live SSE without clicking Reconnect.
  let phase: 'backoff' | 'visibility-and-logout' = 'backoff';
  let eventReqCount = 0;
  let phaseBReqCount = 0;
  await page.route('**/api/v1/events', (route) => {
    eventReqCount += 1;
    if (phase === 'backoff') {
      if (eventReqCount === 1) {
        return route.fulfill({
          status: 200,
          headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
          body: 'retry: 100\n: connected\n\n',
        });
      }
      if (eventReqCount === 2 || eventReqCount === 3) {
        return route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'service_unavailable' }),
        });
      }
      return route.continue();
    }
    phaseBReqCount += 1;
    return route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'service_unavailable' }),
    });
  });

  // Reload onto #desk so the route handler controls /api/v1/events from request #1.
  await page.goto(`${stack.origin}/#desk`);
  await page.reload();
  await page.getByRole('heading', { name: /Devon’s desk/ }).waitFor({ timeout: 10000 });

  const liveStatus = page.locator('#live-status');
  await liveStatus.waitFor({ state: 'visible', timeout: 8000 });
  assert.equal(await page.locator('#live-status-text').textContent(), 'Live updates paused. Reconnecting...');

  // Wait for automatic recovery via bounded backoff (no manual click on Reconnect).
  await liveStatus.waitFor({ state: 'hidden', timeout: 12000 });
  await page.getByText('Back online.').waitFor({ timeout: 5000 });
  assert.ok(eventReqCount >= 4, `expected at least 4 /api/v1/events attempts across 503 + recovery, got ${eventReqCount}`);

  // Part B: Visibility recovery triggers immediate debounced reconnect, and sign-out cancels pending timers.
  phase = 'visibility-and-logout';
  phaseBReqCount = 0;
  await page.goto(`${stack.origin}/#settings`);
  await page.reload();
  await page.locator('button[data-logout]').waitFor({ state: 'visible', timeout: 10000 });

  // Wait for initial SSE 503 to close and schedule backoff.
  await page.waitForFunction(() => true);
  const waitForCount = async (target: number, timeoutMs: number): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (phaseBReqCount < target && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  await waitForCount(1, 5000);
  assert.equal(phaseBReqCount, 1, 'initial post-reload SSE attempt should fire once');

  // Dispatch visibilitychange while disconnected -> immediate reconnect (< 800ms), and rapid second event is debounced.
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await waitForCount(2, 1000);
  assert.equal(phaseBReqCount, 2, 'debounced visibilitychange should trigger exactly one immediate reconnect');

  // Sign out while backoff timer is pending -> zero further /api/v1/events attempts even after backoff + visibility/online.
  await page.locator('button[data-logout]').click();
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor({ timeout: 10000 });
  const countAfterLogout = phaseBReqCount;
  await new Promise((r) => setTimeout(r, 2600));
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
  });
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(phaseBReqCount, countAfterLogout, 'must not issue any /api/v1/events reconnect after sign-out');

  assert.deepEqual(pageErrors, []);
});

test('#security A2A Trust & Architecture page works signed-out and signed-in with strict CSP and mobile invariants', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  async function snapUnstitched(name: string, width: number, minHeight: number): Promise<void> {
    if (!captureDir) return;
    await page.setViewportSize({ width, height: minHeight });
    await page.evaluate(() => window.scrollTo(0, 0));
    const fullHeight = await page.evaluate(() => Math.ceil(document.documentElement.scrollHeight));
    await page.setViewportSize({ width, height: Math.max(minHeight, fullHeight) });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({
      path: join(captureDir, `${name}.png`),
      fullPage: false,
      animations: 'disabled',
    });
    await page.setViewportSize({ width, height: minHeight });
  }

  // 1. Signed-out visitor: landing #landing-privacy link -> #security
  await page.goto(`${stack.origin}/`);
  const landingSecurityLink = page.locator('#landing-privacy .landing-security-foot a[href="#security"]');
  await landingSecurityLink.waitFor({ state: 'visible', timeout: 10000 });
  await landingSecurityLink.click();

  await page.getByRole('heading', { level: 1, name: 'Security & A2A architecture' }).waitFor({ timeout: 10000 });
  assert.equal(await page.evaluate(() => location.hash), '#security');
  assert.match(await page.title(), /^Security & A2A architecture/);

  // Verify all 5 sections, 5-field contract, discovery endpoints, TOC, and signed-out actions.
  for (const id of [
    'security-threat-model',
    'security-isolation',
    'security-receipt-contract',
    'security-owner-control',
    'security-discovery',
  ]) {
    await page.locator(`#${id}`).waitFor({ state: 'visible' });
  }
  const contractFields = await page.locator('.security-contract dt .spec-token').allTextContents();
  assert.deepEqual(contractFields, ['id', 'friend', 'proposal', 'option', 'outcome']);
  assert.match(
    (await page.locator('section[aria-labelledby="security-receipt-contract"]').textContent()) ?? '',
    /translates option locally/,
  );

  const discoveryLabels = await page.locator('.security-endpoints > div > dt').allTextContents();
  assert.deepEqual(discoveryLabels, [
    'A2A Agent Card',
    'OAuth 2.1 metadata',
    'MCP resource metadata',
    'Streamable HTTP MCP',
    'Security contact',
  ]);
  assert.equal(
    await page.locator('#discovery-agent-card').textContent(),
    `${stack.origin}/.well-known/agent-card.json`,
  );
  assert.equal(
    await page.locator('#discovery-oauth-metadata').textContent(),
    `${stack.origin}/.well-known/oauth-authorization-server`,
  );
  await page.locator('#discovery-protected-resource').waitFor({ state: 'visible' });
  assert.equal(
    await page.locator('#discovery-protected-resource').textContent(),
    `${stack.origin}/.well-known/oauth-protected-resource/mcp`,
  );
  assert.equal(
    await page.locator('#discovery-mcp-endpoint').textContent(),
    `${stack.origin}/mcp`,
  );
  await page.locator('#discovery-security-txt').waitFor({ state: 'visible' });
  assert.equal(
    await page.locator('#discovery-security-txt').textContent(),
    `${stack.origin}/.well-known/security.txt`,
  );

  const signedOutActions = await page.locator('.security-document .policy-actions a').allTextContents();
  assert.deepEqual(signedOutActions, ['Create account', 'Back to home', 'Read Terms & Privacy']);

  // Verify sub-anchor jump focuses target heading.
  await page.locator('.security-toc a[href="#security/isolation"]').click();
  await page.waitForFunction(() => document.activeElement?.id === 'security-isolation');
  await page.locator('.security-toc a[href="#security/discovery"]').click();
  await page.waitForFunction(() => document.activeElement?.id === 'security-discovery');

  // Verify 1-click Copy on A2A Agent Card URL writes exact URL to clipboard and shows Copied state.
  const copyAgentCardBtn = page.locator('button[data-copy-setup="discovery-agent-card"]');
  await copyAgentCardBtn.click();
  await page.waitForFunction(
    () =>
      document.querySelector('button[data-copy-setup="discovery-agent-card"]')?.getAttribute('data-copied') ===
      'true',
  );
  const copiedDiscoveryUrl = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(copiedDiscoveryUrl, `${stack.origin}/.well-known/agent-card.json`);

  // Verify 1-click Copy on MCP Protected Resource Metadata URL writes exact URL to clipboard and shows Copied state.
  const copyProtectedResourceBtn = page.locator('button[data-copy-setup="discovery-protected-resource"]');
  assert.equal(
    await copyProtectedResourceBtn.getAttribute('aria-label'),
    'Copy MCP resource metadata URL',
  );
  await copyProtectedResourceBtn.click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('button[data-copy-setup="discovery-protected-resource"]')
        ?.getAttribute('data-copied') === 'true',
  );
  assert.match((await copyProtectedResourceBtn.textContent()) ?? '', /Copied/);
  const copiedProtectedResourceUrl = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(copiedProtectedResourceUrl, `${stack.origin}/.well-known/oauth-protected-resource/mcp`);

  // Verify 1-click Copy on Security contact (security.txt) URL writes exact URL to clipboard and shows Copied state.
  const copySecurityTxtBtn = page.locator('button[data-copy-setup="discovery-security-txt"]');
  assert.equal(
    await copySecurityTxtBtn.getAttribute('aria-label'),
    'Copy security.txt URL',
  );
  await copySecurityTxtBtn.click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('button[data-copy-setup="discovery-security-txt"]')
        ?.getAttribute('data-copied') === 'true',
  );
  assert.match((await copySecurityTxtBtn.textContent()) ?? '', /Copied/);
  const copiedSecurityTxtUrl = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(copiedSecurityTxtUrl, `${stack.origin}/.well-known/security.txt`);

  // Capture focused #security/discovery renders showing row 5 (Security contact) + Verify live card + policy actions.
  if (captureDir) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => {
      document.querySelector('.security-endpoints')?.scrollIntoView({ block: 'center', behavior: 'instant' });
    });
    await page.screenshot({
      path: join(captureDir, 'security-txt-row-1440.png'),
      fullPage: false,
      animations: 'disabled',
    });
    for (const [w, h, fname] of [
      [390, 844, 'security-txt-row-390.png'],
      [320, 680, 'security-txt-row-320.png'],
    ] as const) {
      await page.setViewportSize({ width: w, height: h });
      await page.evaluate(() => {
        document.querySelector('.security-endpoints')?.scrollIntoView({ block: 'center', behavior: 'instant' });
      });
      await page.screenshot({
        path: join(captureDir, fname),
        fullPage: false,
        animations: 'disabled',
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  }

  // Capture #security/discovery at 1440px while Copied state + toast are visible.
  await snapUnstitched('security-discovery-1440', 1440, 900);

  // Return to top of #security for invariants & screenshots.
  await page.goto(`${stack.origin}/#security`);
  await page.getByRole('heading', { level: 1, name: 'Security & A2A architecture' }).waitFor({ timeout: 10000 });

  // Strict CSP, zero em-dashes, font size >= 13px, tap targets >= 44px, 0px horizontal overflow across 1440 / 390 / 320.
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
    [320, 680],
  ] as const) {
    await page.setViewportSize({ width, height });
    const metrics = await page.evaluate(() => {
      const mainText = document.querySelector('main')?.textContent ?? '';
      const hasEmDash = /[—–]/.test(mainText);
      const inlineStyles = document.querySelectorAll('main [style], footer [style]').length;
      const dataUris = document.querySelectorAll('[src^="data:"], [href^="data:"]').length;
      const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      const minFontPx = Math.min(
        ...Array.from(document.querySelectorAll<HTMLElement>('main p, main li, main dt, main dd, main a, main code, footer a'))
          .filter((el) => el.offsetParent !== null)
          .map((el) => parseFloat(getComputedStyle(el).fontSize)),
      );
      const minTapPx = Math.min(
        ...Array.from(
          document.querySelectorAll<HTMLElement>(
            '.security-toc a, .security-endpoint-row .secondary, .security-document .policy-actions a, .footer a',
          ),
        )
          .filter((el) => el.offsetParent !== null)
          .map((el) => el.getBoundingClientRect().height),
      );
      return { hasEmDash, inlineStyles, dataUris, overflowPx, minFontPx, minTapPx };
    });
    assert.equal(metrics.hasEmDash, false, `em-dash found at ${width}px`);
    assert.equal(metrics.inlineStyles, 0, `inline style found at ${width}px`);
    assert.equal(metrics.dataUris, 0, `data: URI found at ${width}px`);
    assert.equal(metrics.overflowPx, 0, `horizontal overflow ${metrics.overflowPx}px at ${width}px`);
    assert.ok(metrics.minFontPx >= 13, `font size ${metrics.minFontPx}px < 13px at ${width}px`);
    assert.ok(metrics.minTapPx >= 43.5, `tap target ${metrics.minTapPx}px < 44px at ${width}px`);
  }

  await snapUnstitched('security-signed-out-1440', 1440, 900);
  await snapUnstitched('security-discovery-390', 390, 844);
  await snapUnstitched('security-discovery-320', 320, 680);

  // 2. Signed-in owner: footer #security-link -> #security keeps topbar nav & shows signed-in actions.
  await page.setViewportSize({ width: 1440, height: 900 });
  await register(page, stack.origin, 'Avery Quinn');
  const footerSecurityLink = page.locator('#security-link');
  await footerSecurityLink.waitFor({ state: 'visible' });
  await footerSecurityLink.click();

  await page.getByRole('heading', { level: 1, name: 'Security & A2A architecture' }).waitFor({ timeout: 10000 });
  assert.equal(await page.locator('.nav').isVisible(), true);
  assert.equal(await page.locator('#profile').isVisible(), true);
  const signedInActions = await page.locator('.security-document .policy-actions a').allTextContents();
  assert.deepEqual(signedInActions, ['Back to Desk', 'Open Settings', 'Read Terms & Privacy']);

  await snapUnstitched('security-signed-in-1440', 1440, 900);

  // 3. #agents/link surfaces Agent discovery reference in How linking works and deep-links cleanly to #security/discovery.
  await page.goto(`${stack.origin}/#agents/link`);
  await page.getByRole('heading', { level: 1, name: 'Link an agent' }).waitFor({ timeout: 10000 });
  const linkAsideText = (await page.locator('.link-aside').textContent()) ?? '';
  assert.match(linkAsideText, /Agent discovery/);
  assert.match(linkAsideText, /\/\.well-known\/agent-card\.json/);
  assert.match(linkAsideText, /\/mcp/);
  await snapUnstitched('agents-link-discovery-1440', 1440, 900);

  await page.setViewportSize({ width: 320, height: 680 });
  const linkOverflow320 = await page.evaluate(() =>
    Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
  );
  assert.equal(linkOverflow320, 0, 'horizontal overflow on #agents/link at 320px');

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('.link-aside a[href="#security/discovery"]').click();
  await page.waitForFunction(() => document.activeElement?.id === 'security-discovery');
  assert.equal(await page.evaluate(() => location.hash), '#security/discovery');

  assert.deepEqual(pageErrors, []);
});

test('Decision receipt modal shows 5-field exit boundary proof and Copy JSON across viewports', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Avery Quinn');

  const sampleReceipt = {
    id: '8a71e03a-1111-4222-8333-444444444444',
    proposal: '4d2f9b1c-5555-4666-8777-888888888888',
    friend: 'Robin Flynn',
    outcome: 'agreed' as const,
    option: 2,
    kind: 'generic',
    createdAt: new Date().toISOString(),
  };
  await page.route('**/api/v1/receipts', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([sampleReceipt]),
    }),
  );
  await page.route('**/api/v1/decision-changes*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        requests: { order: [], changed: [] },
        receipts: { order: [-1], changed: [{ tag: 'rec-proof-0', row: sampleReceipt }] },
      }),
    }),
  );

  await page.locator('nav a[href="#requests"]').click();
  const viewReceiptBtn = page.locator(`button[data-receipt="${sampleReceipt.id}"]`);
  await viewReceiptBtn.waitFor({ state: 'visible', timeout: 10000 });
  await viewReceiptBtn.click();

  const overlay = page.locator('dialog#overlay[open]');
  await overlay.waitFor({ state: 'visible' });

  // Verify 5-field exit boundary proof callout and exact field tokens.
  const proofHead = ((await overlay.locator('.receipt-proof-head').textContent()) ?? '').trim();
  assert.equal(proofHead, '5-field exit boundary');
  const proofTokens = await overlay.locator('.receipt-proof .spec-token').allTextContents();
  assert.deepEqual(proofTokens, ['id', 'friend', 'proposal', 'option', 'outcome']);

  // Click Copy JSON -> live Copied ✓ + toast + exact 5-field JSON payload (no extra keys).
  const copyJsonBtn = overlay.locator(`button.secondary[data-copy-receipt-json="${sampleReceipt.id}"]`);
  await copyJsonBtn.waitFor({ state: 'visible' });
  await copyJsonBtn.click();
  await overlay.locator(`button.secondary[data-copy-receipt-json="${sampleReceipt.id}"][data-copied="true"]`).waitFor({ timeout: 5000 });
  assert.equal(((await copyJsonBtn.textContent()) ?? '').trim(), 'Copied ✓');
  await page.locator('.notice').filter({ hasText: 'Receipt JSON copied to clipboard.' }).waitFor({ state: 'visible', timeout: 5000 });

  const copiedJson = await page.evaluate(() => navigator.clipboard.readText());
  const expectedJson = formatReceiptJson(sampleReceipt);
  assert.equal(copiedJson, expectedJson);
  const parsed = JSON.parse(copiedJson) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed), ['id', 'friend', 'proposal', 'option', 'outcome']);

  await assertDesignInvariants(page, 'receipt-modal-proof-1440', 'dialog[open]');
  if (captureDir) {
    await page.screenshot({
      path: join(captureDir, 'receipt-modal-proof-1440.png'),
      fullPage: false,
      animations: 'disabled',
    });
  }

  // Expand Technical details and confirm Proposal reference, Receipt ID, and exact 5-field JSON block.
  const techDetails = overlay.locator('details.request-details');
  await techDetails.locator('summary').click();
  await techDetails.locator('pre.receipt-json').waitFor({ state: 'visible' });
  assert.equal(await techDetails.locator('pre.receipt-json').textContent(), expectedJson);

  await assertDesignInvariants(page, 'receipt-modal-json-open-1440', 'dialog[open]');
  if (captureDir) {
    await page.screenshot({
      path: join(captureDir, 'receipt-modal-json-open-1440.png'),
      fullPage: false,
      animations: 'disabled',
    });
  }

  // Verify responsive metrics (tap targets >= 44px, >= 13px text, 0 inline styles, 0px overflow) at 1440, 390, 320.
  for (const [width, height, openDetails, snapName] of [
    [390, 844, false, 'receipt-modal-proof-390'],
    [320, 680, false, 'receipt-modal-proof-320'],
  ] as const) {
    await page.setViewportSize({ width, height });
    // Verify both expanded and collapsed Technical details have 0px overflow at narrow widths.
    await page.evaluate(() => {
      const d = document.querySelector<HTMLDetailsElement>('dialog[open] details.request-details');
      if (d) d.open = true;
    });
    await assertDesignInvariants(page, `${snapName}-open`, 'dialog[open]');
    await page.evaluate((shouldOpen) => {
      const d = document.querySelector<HTMLDetailsElement>('dialog[open] details.request-details');
      if (d) d.open = shouldOpen;
    }, openDetails);
    await assertDesignInvariants(page, snapName, 'dialog[open]');
    const metrics = await page.evaluate(() => {
      const dialog = document.querySelector('dialog[open]');
      const inlineStyles = dialog ? dialog.querySelectorAll('[style]').length : 0;
      const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      const minTapPx = Math.min(
        ...Array.from(document.querySelectorAll<HTMLElement>('dialog[open] .receipt-modal-actions button, dialog[open] button.close'))
          .filter((el) => el.offsetParent !== null)
          .map((el) => el.getBoundingClientRect().height),
      );
      return { inlineStyles, overflowPx, minTapPx };
    });
    assert.equal(metrics.inlineStyles, 0, `inline style found in modal at ${width}px`);
    assert.equal(metrics.overflowPx, 0, `horizontal overflow ${metrics.overflowPx}px at ${width}px`);
    assert.ok(metrics.minTapPx >= 43.5, `tap target ${metrics.minTapPx}px < 44px at ${width}px`);
    if (captureDir) {
      await page.screenshot({
        path: join(captureDir, `${snapName}.png`),
        fullPage: false,
        animations: 'disabled',
      });
    }
  }

  assert.deepEqual(pageErrors, []);
});

test('#settings renders live A2A Trust & Access Posture summary with jump links and responsive ergonomics (issue #15)', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Jordan Park');
  await page.locator('nav a[href="#settings"]').click();
  await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor();

  // 1. Fresh/empty posture: zero agents, zero friends.
  const posture = page.locator('section.trust-posture');
  await posture.waitFor({ state: 'visible' });
  const emptyText = (await posture.textContent()) ?? '';
  assert.match(emptyText, /A2A trust posture/);
  assert.match(emptyText, /None linked/);
  assert.match(emptyText, /Not configured/);
  assert.match(emptyText, /No friends yet/);
  assert.equal(await posture.locator('a[href="#security"]').count(), 1);
  assert.equal(await posture.locator('a[href="#friends"]').count(), 1);
  assert.ok((await posture.locator('a[href="#agents/link"]').count()) >= 1);

  await assertDesignInvariants(page, 'settings-posture-empty-1440');
  if (captureDir) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({
      path: join(captureDir, 'settings-posture-empty-1440.png'),
      fullPage: false,
      animations: 'disabled',
    });
  }

  // 2. Populated posture: 1 local + 1 remote verified agent, active incoming receiver,
  // 2 accepted friends (1 allowed, 1 off), external model processing consent On.
  const localId = '11111111-2222-4333-8444-555555555551';
  const remoteId = '11111111-2222-4333-8444-555555555552';
  const nowIso = new Date().toISOString();

  await page.route('**/api/v1/agents', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        {
          id: localId,
          name: 'Jordan Codex',
          host: 'codex',
          state: 'linked',
          revision: 2,
          scopes: ['friends', 'requests', 'receipts'],
          accessFields: [],
          verifiedAt: nowIso,
          isolationVerified: true,
          sourceReady: true,
        },
        {
          id: remoteId,
          name: 'Claude Web',
          host: 'remote-mcp',
          state: 'linked',
          revision: 2,
          scopes: ['friends', 'requests', 'receipts'],
          accessFields: [],
          verifiedAt: nowIso,
        },
      ]),
    });
  });

  await page.route('**/api/v1/friends', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        {
          id: 'fr-1',
          state: 'accepted',
          direction: 'sent',
          revision: 1,
          peer: { name: 'Maya Chen', handle: 'maya' },
          outgoing: { invite: true, revision: 1 },
          incoming: { invite: true, revision: 1 },
        },
        {
          id: 'fr-2',
          state: 'accepted',
          direction: 'received',
          revision: 1,
          peer: { name: 'Sam Patel', handle: 'sam' },
          outgoing: { invite: false, revision: 1 },
          incoming: { invite: true, revision: 1 },
        },
      ]),
    });
  });

  await page.route('**/api/v1/me', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const upstream = await route.fetch();
    const data = (await upstream.json()) as Record<string, unknown>;
    data.incomingAgentId = localId;
    const consentObj = (data.consent ?? {}) as Record<string, unknown>;
    data.consent = { ...consentObj, allowed: true, effectiveAt: nowIso };
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(data),
    });
  });

  // Reload #settings so live state reflects the populated posture.
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor();
  await posture.waitFor({ state: 'visible' });

  const populatedText = (await posture.textContent()) ?? '';
  assert.match(populatedText, /2 verified/);
  assert.match(populatedText, /1 local, 1 remote/);
  assert.match(populatedText, /Jordan Codex/);
  assert.match(populatedText, /Local connector · decisions and meetings/);
  assert.match(populatedText, /1 of 2 allowed/);
  assert.match(populatedText, /Directional per-friend rules and daily caps active\./);
  assert.match(populatedText, /withdrawable anytime below\./);
  assert.equal(await posture.locator('a[href="#agents"]').count(), 1);
  assert.equal(await posture.locator(`a[href="#agent/${localId}"]`).count(), 1);
  assert.equal(await posture.locator('a[href="#friends"]').count(), 1);
  assert.equal(await posture.locator('a[href="#security"]').count(), 1);
  assert.ok(!populatedText.includes('—'), 'em-dash found in trust posture summary');

  // Verify Review preference button focuses the consent radio without altering hash route.
  await posture.locator('button[data-focus-consent]').click();
  assert.equal(new URL(page.url()).hash, '#settings');
  const focusedName = await page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.name ?? '');
  assert.equal(focusedName, 'consent');

  await page.evaluate(() => window.scrollTo(0, 0));
  await assertDesignInvariants(page, 'settings-posture-populated-1440');
  if (captureDir) {
    await page.screenshot({
      path: join(captureDir, 'settings-posture-populated-1440.png'),
      fullPage: false,
      animations: 'disabled',
    });
  }

  // Verify responsive ergonomics (0 inline styles, 0px overflow, >= 44px tap targets) at 1440, 390, 320.
  for (const [width, height, snapName] of [
    [1440, 900, ''],
    [390, 844, 'settings-posture-390'],
    [320, 680, 'settings-posture-320'],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => window.scrollTo(0, 0));
    await assertDesignInvariants(page, snapName || 'settings-posture-1440-metrics');
    const metrics = await page.evaluate(() => {
      const panel = document.querySelector('section.trust-posture');
      const inlineStyles = panel ? panel.querySelectorAll('[style]').length : 0;
      const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      const minTapPx = Math.min(
        ...Array.from(document.querySelectorAll<HTMLElement>('section.trust-posture a, section.trust-posture button'))
          .filter((el) => el.offsetParent !== null)
          .map((el) => el.getBoundingClientRect().height),
      );
      return { inlineStyles, overflowPx, minTapPx };
    });
    assert.equal(metrics.inlineStyles, 0, `inline style found in trust posture at ${width}px`);
    assert.equal(metrics.overflowPx, 0, `horizontal overflow ${metrics.overflowPx}px at ${width}px`);
    assert.ok(metrics.minTapPx >= 43.5, `tap target ${metrics.minTapPx}px < 44px at ${width}px`);
    if (captureDir && snapName) {
      await page.screenshot({
        path: join(captureDir, `${snapName}.png`),
        fullPage: false,
        animations: 'disabled',
      });
    }
  }

  // Verify Security architecture jump link routes cleanly to #security.
  await page.setViewportSize({ width: 1440, height: 900 });
  await posture.locator('a[href="#security"]').click();
  await page.getByRole('heading', { name: 'Security & A2A architecture', exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '#security');

  assert.deepEqual(pageErrors, []);
});

test('#signup links to #security in .entry-aside and preserves signup draft and focus across round-trip', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  t.after(() => ctx.close());
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  async function snapUnstitched(name: string, width: number, minHeight: number): Promise<void> {
    if (!captureDir) return;
    await page.setViewportSize({ width, height: minHeight });
    await page.evaluate(() => window.scrollTo(0, 0));
    const docHeight = await page.evaluate(() => document.documentElement.scrollHeight);
    await page.setViewportSize({ width, height: Math.max(minHeight, docHeight) });
    await page.screenshot({
      path: join(captureDir, `${name}.png`),
      fullPage: false,
      animations: 'disabled',
    });
    await page.setViewportSize({ width, height: minHeight });
  }

  // 1. Open #signup and verify .entry-aside has Security & A2A architecture link.
  await page.goto(`${stack.origin}/#signup`);
  await page.getByRole('heading', { level: 1, name: 'Create your account' }).waitFor({ timeout: 10000 });
  const asideLink = page.locator('#signup-security-link');
  await asideLink.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal((await asideLink.textContent())?.trim(), 'Security & A2A architecture');
  assert.equal(await asideLink.getAttribute('href'), '#security');

  // Fill signup draft fields and check agreement.
  await page.locator('[data-op="signup"] input[name="name"]').fill('Morgan Lane');
  await page.locator('[data-op="signup"] input[name="email"]').fill('morgan@example.test');
  await page.locator('[data-op="signup"] input[name="handle"]').fill('morganlane');
  await page.locator('[data-op="signup"] input[name="password"]').fill('correct horse battery staple');
  await page.locator('#signup-agreement').check();

  // Verify strict CSP, zero em-dashes, tap targets >= 44px, font >= 13px, 0px overflow across 1440 / 390 / 320.
  for (const [width, height, snapName] of [
    [1440, 900, ''],
    [390, 844, 'signup-security-link-390'],
    [320, 680, 'signup-security-link-320'],
  ] as const) {
    await page.setViewportSize({ width, height });
    await assertDesignInvariants(page, snapName || 'signup-security-link-1440-metrics');
    const metrics = await page.evaluate(() => {
      const linkEl = document.getElementById('signup-security-link');
      const rect = linkEl?.getBoundingClientRect();
      const fontSize = linkEl ? parseFloat(getComputedStyle(linkEl).fontSize) : 0;
      const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      const inlineStyles = document.querySelectorAll('.entry-aside [style]').length;
      const asideText = document.querySelector('.entry-aside')?.textContent ?? '';
      return {
        visible: Boolean(linkEl && rect && rect.width > 0 && rect.height > 0),
        tapHeight: rect?.height ?? 0,
        fontSize,
        overflowPx,
        inlineStyles,
        hasEmDash: asideText.includes('—'),
      };
    });
    assert.equal(metrics.visible, true, `#signup-security-link must be visible at ${width}px`);
    assert.ok(metrics.tapHeight >= 43.5, `tap height ${metrics.tapHeight}px < 44px at ${width}px`);
    assert.ok(metrics.fontSize >= 13, `font size ${metrics.fontSize}px < 13px at ${width}px`);
    assert.equal(metrics.overflowPx, 0, `horizontal overflow ${metrics.overflowPx}px at ${width}px`);
    assert.equal(metrics.inlineStyles, 0, `inline style found in .entry-aside at ${width}px`);
    assert.equal(metrics.hasEmDash, false, `em-dash found in .entry-aside at ${width}px`);
    if (snapName) {
      await snapUnstitched(snapName, width, height);
    }
  }

  // 2. Click #signup-security-link -> #security and verify Back to signup primary action.
  await page.setViewportSize({ width: 1440, height: 900 });
  await asideLink.click();
  await page.getByRole('heading', { level: 1, name: 'Security & A2A architecture' }).waitFor({ timeout: 10000 });
  assert.equal(await page.evaluate(() => location.hash), '#security');
  const actions = await page.locator('.security-document .policy-actions a').allTextContents();
  assert.deepEqual(actions, ['Back to signup', 'Back to home', 'Read Terms & Privacy']);
  const backBtn = page.locator('.security-document .policy-actions a.primary');
  assert.equal((await backBtn.textContent())?.trim(), 'Back to signup');
  assert.equal(await backBtn.getAttribute('href'), '#signup');

  if (captureDir) {
    await backBtn.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: join(captureDir, 'security-back-to-signup-1440.png'),
      fullPage: false,
      animations: 'disabled',
    });
  }

  // 3. Return to #signup via Back to signup -> verify all fields + checkbox + focus on #signup-security-link.
  await backBtn.click();
  await page.getByRole('heading', { level: 1, name: 'Create your account' }).waitFor({ timeout: 10000 });
  assert.equal(await page.evaluate(() => location.hash), '#signup');
  assert.equal(await page.locator('[data-op="signup"] input[name="name"]').inputValue(), 'Morgan Lane');
  assert.equal(await page.locator('[data-op="signup"] input[name="email"]').inputValue(), 'morgan@example.test');
  assert.equal(await page.locator('[data-op="signup"] input[name="handle"]').inputValue(), 'morganlane');
  assert.equal(
    await page.locator('[data-op="signup"] input[name="password"]').inputValue(),
    'correct horse battery staple',
  );
  assert.equal(await page.locator('#signup-agreement').isChecked(), true);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'signup-security-link');

  if (captureDir) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({
      path: join(captureDir, 'signup-security-link-1440.png'),
      fullPage: false,
      animations: 'disabled',
    });
  }

  // 4. Footer #security-link round-trip from #signup preserves draft and returns focus to #security-link.
  await page.locator('#security-link').click();
  await page.getByRole('heading', { level: 1, name: 'Security & A2A architecture' }).waitFor({ timeout: 10000 });
  await page.locator('.security-document .policy-actions a.primary').click();
  await page.getByRole('heading', { level: 1, name: 'Create your account' }).waitFor({ timeout: 10000 });
  assert.equal(await page.locator('[data-op="signup"] input[name="name"]').inputValue(), 'Morgan Lane');
  assert.equal(await page.locator('#signup-agreement').isChecked(), true);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'security-link');

  // 5. #login also renders #signup-security-link inside .entry-aside.
  await page.goto(`${stack.origin}/#login`);
  await page.getByRole('heading', { level: 1, name: 'Welcome back' }).waitFor({ timeout: 10000 });
  await page.locator('#signup-security-link').waitFor({ state: 'visible', timeout: 10000 });

  assert.deepEqual(pageErrors, []);
});

test('incomingFriendStrip formats 0, 1, 2, and 3+ incoming invites with zero em-dashes', () => {
  const mkFriend = (
    id: string,
    name: string,
    handle: string | undefined,
    state: 'accepted' | 'pending' | 'declined',
    direction?: 'sent' | 'received',
  ) => ({
    id,
    revision: 1,
    state,
    direction,
    peer: { id: 'p-' + id, name, ...(handle ? { handle } : {}) },
    outgoing: { invite: false, revision: 1 },
    incoming: { invite: false, revision: 1 },
  });

  // 0 incoming (only accepted and sent pending)
  assert.equal(
    incomingFriendStrip([
      mkFriend('1', 'Maya Lin', 'maya', 'accepted'),
      mkFriend('2', 'Devon Park', 'devon', 'pending', 'sent'),
    ]),
    '',
  );

  // 1 incoming with handle
  const one = incomingFriendStrip([mkFriend('1', 'Maya Lin', 'maya', 'pending', 'received')]);
  assert.match(one, /data-incoming-invites/);
  assert.match(one, /1 incoming friend request/);
  assert.match(one, /Maya Lin \(@maya\) wants to connect\./);
  assert.match(one, /href="#friends">Review in Friends/);
  assert.equal(/[—–]/.test(one), false);
  assert.equal(/style=/.test(one), false);

  // 1 incoming without handle
  const oneNoHandle = incomingFriendStrip([mkFriend('1', 'Maya Lin', undefined, 'pending', 'received')]);
  assert.match(oneNoHandle, /Maya Lin wants to connect\./);
  assert.equal(oneNoHandle.includes('(@'), false);

  // 2 incoming
  const two = incomingFriendStrip([
    mkFriend('1', 'Maya Lin', 'maya', 'pending', 'received'),
    mkFriend('2', 'Devon Park', 'devon', 'pending', 'received'),
  ]);
  assert.match(two, /2 incoming friend requests/);
  assert.match(two, /Maya Lin and Devon Park want to connect\./);

  // 3 incoming (1 other)
  const three = incomingFriendStrip([
    mkFriend('1', 'Maya Lin', 'maya', 'pending', 'received'),
    mkFriend('2', 'Devon Park', 'devon', 'pending', 'received'),
    mkFriend('3', 'Priya Patel', 'priya', 'pending', 'received'),
  ]);
  assert.match(three, /3 incoming friend requests/);
  assert.match(three, /Maya Lin, Devon Park, and 1 other want to connect\./);

  // 4 incoming (2 others)
  const four = incomingFriendStrip([
    mkFriend('1', 'Maya Lin', 'maya', 'pending', 'received'),
    mkFriend('2', 'Devon Park', 'devon', 'pending', 'received'),
    mkFriend('3', 'Priya Patel', 'priya', 'pending', 'received'),
    mkFriend('4', 'Samira Okafor', 'samira', 'pending', 'received'),
  ]);
  assert.match(four, /4 incoming friend requests/);
  assert.match(four, /Maya Lin, Devon Park, and 2 others want to connect\./);
  assert.equal(/[—–]/.test(four), false);
});

test('#desk surfaces calm incoming friend request strip with live SSE updates and responsive ergonomics', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  t.after(() => ctx.close());
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  async function snapUnstitched(name: string, width: number, minHeight: number): Promise<void> {
    if (!captureDir) return;
    await page.setViewportSize({ width, height: minHeight });
    await page.evaluate(() => window.scrollTo(0, 0));
    const docHeight = await page.evaluate(() => document.documentElement.scrollHeight);
    await page.setViewportSize({ width, height: Math.max(minHeight, docHeight) });
    await page.screenshot({
      path: join(captureDir, `${name}.png`),
      fullPage: false,
      animations: 'disabled',
    });
    await page.setViewportSize({ width, height: minHeight });
  }

  async function createSenderAndInvite(name: string, handle: string, targetHandle: string): Promise<void> {
    const senderCtx = await browser.newContext();
    try {
      const noticeResp = await senderCtx.request.get(`${stack.origin}/api/v1/notice`);
      assert.equal(noticeResp.status(), 200);
      const notice = (await noticeResp.json()) as {
        version: string;
        termsVersion: string;
        privacyVersion: string;
      };
      const signupResp = await senderCtx.request.post(`${stack.origin}/api/v1/signup`, {
        headers: { origin: stack.origin },
        data: {
          name,
          handle,
          email: `${handle}_${randomUUID().slice(0, 6)}@example.invalid`,
          password: 'correct horse battery staple',
          consentVersion: notice.version,
          consentAllowed: true,
          agreementAccepted: true,
          termsVersion: notice.termsVersion,
          privacyVersion: notice.privacyVersion,
        },
      });
      assert.ok(signupResp.ok(), `signup failed for ${handle}: ${signupResp.status()}`);
      const inviteResp = await senderCtx.request.post(`${stack.origin}/api/v1/friends`, {
        headers: { origin: stack.origin },
        data: { handle: targetHandle },
      });
      assert.ok(inviteResp.ok(), `friend invite failed for ${handle}: ${inviteResp.status()}`);
    } finally {
      await senderCtx.close();
    }
  }

  // 1. Register primary owner and verify strip is hidden when 0 incoming invites exist.
  await register(page, stack.origin, 'Morgan Lane');
  const ownHandleTag = (await page.locator('.desk-handle-tag').textContent())?.trim() ?? '';
  const ownHandle = ownHandleTag.replace(/^@/, '');
  assert.ok(ownHandle.length >= 3);
  assert.equal(await page.locator('[data-incoming-invites]').count(), 0);
  // Setup checklist stays intact.
  await page.locator('.setup-checklist').waitFor({ state: 'visible', timeout: 10000 });

  // 2. First sender sends a friend request -> #desk updates in-place via live SSE (no reload).
  await createSenderAndInvite('Maya Lin', 'maya_lin', ownHandle);
  const strip = page.locator('[data-incoming-invites]');
  await strip.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal((await strip.locator('strong').textContent())?.trim(), '1 incoming friend request');
  assert.equal(
    (await strip.locator('.note').textContent())?.trim(),
    'Maya Lin (@maya_lin) wants to connect.',
  );
  const reviewLink = strip.locator('a[href="#friends"]');
  assert.equal((await reviewLink.textContent())?.trim(), 'Review in Friends');
  // Setup checklist is not collapsed by the incoming invite strip.
  assert.equal(await page.locator('.setup-checklist').isVisible(), true);

  // Capture desktop 1440px (1 incoming invite) and check desktop + mobile invariants.
  for (const [width, height, snapName] of [
    [1440, 900, 'desk-incoming-invite-1-1440'],
    [390, 844, 'desk-incoming-invite-390'],
    [320, 680, 'desk-incoming-invite-320'],
  ] as const) {
    await page.setViewportSize({ width, height });
    await assertDesignInvariants(page, snapName);
    const metrics = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('[data-incoming-invites]');
      const linkEl = el?.querySelector<HTMLElement>('a[href="#friends"]');
      const rect = linkEl?.getBoundingClientRect();
      const titleEl = el?.querySelector<HTMLElement>('strong');
      const noteEl = el?.querySelector<HTMLElement>('.note');
      return {
        tapHeight: rect?.height ?? 0,
        titleSize: titleEl ? parseFloat(getComputedStyle(titleEl).fontSize) : 0,
        noteSize: noteEl ? parseFloat(getComputedStyle(noteEl).fontSize) : 0,
        linkSize: linkEl ? parseFloat(getComputedStyle(linkEl).fontSize) : 0,
        overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
        inlineStyles: el ? el.querySelectorAll('[style]').length + (el.hasAttribute('style') ? 1 : 0) : -1,
        hasEmDash: (el?.textContent ?? '').includes('—'),
      };
    });
    assert.ok(metrics.tapHeight >= 43.5, `Review in Friends tap height ${metrics.tapHeight}px < 44px at ${width}px`);
    assert.ok(metrics.titleSize >= 13, `title font size ${metrics.titleSize}px < 13px at ${width}px`);
    assert.ok(metrics.noteSize >= 13, `note font size ${metrics.noteSize}px < 13px at ${width}px`);
    assert.ok(metrics.linkSize >= 13, `link font size ${metrics.linkSize}px < 13px at ${width}px`);
    assert.equal(metrics.overflowPx, 0, `horizontal overflow ${metrics.overflowPx}px at ${width}px`);
    assert.equal(metrics.inlineStyles, 0, `inline style found in incoming strip at ${width}px`);
    assert.equal(metrics.hasEmDash, false, `em-dash found in incoming strip at ${width}px`);
    await snapUnstitched(snapName, width, height);
  }

  // 3. Two more senders send friend requests -> #desk updates in-place via live SSE to 3 incoming invites.
  await page.setViewportSize({ width: 1440, height: 900 });
  await createSenderAndInvite('Devon Park', 'devon_park', ownHandle);
  await createSenderAndInvite('Priya Patel', 'priya_patel', ownHandle);
  await page.waitForFunction(
    () =>
      document.querySelector('[data-incoming-invites] strong')?.textContent?.trim() ===
      '3 incoming friend requests',
    undefined,
    { timeout: 10000 },
  );
  const multiNote = (await strip.locator('.note').textContent())?.trim() ?? '';
  assert.match(multiNote, /^.+, .+, and 1 other want to connect\.$/);
  await assertDesignInvariants(page, 'desk-incoming-invite-multi-1440');
  await snapUnstitched('desk-incoming-invite-multi-1440', 1440, 900);

  // 4. Click Review in Friends -> navigate to #friends, resolve all 3 invites, return to #desk -> strip hidden.
  await reviewLink.click();
  await page.getByRole('heading', { level: 1, name: 'Friends' }).waitFor({ timeout: 10000 });
  assert.equal(await page.evaluate(() => location.hash), '#friends');
  for (let i = 0; i < 3; i++) {
    const declineBtn = page.locator('[data-decision="declined"]').first();
    await declineBtn.waitFor({ state: 'visible', timeout: 10000 });
    await declineBtn.click();
    await page.waitForFunction(
      (expected) => document.querySelectorAll('[data-decision="declined"]').length === expected,
      2 - i,
      { timeout: 10000 },
    );
  }
  await page.goto(`${stack.origin}/#desk`);
  await page.getByRole('heading', { level: 1, name: 'Morgan’s desk' }).waitFor({ timeout: 10000 });
  assert.equal(await page.locator('[data-incoming-invites]').count(), 0);

  assert.deepEqual(pageErrors, []);
});

test('#security/discovery live Verify Agent Card check verifies 200 card, expandable JSON, mismatch, and 404/network fallbacks', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  t.after(() => ctx.close());
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  async function snapUnstitched(name: string, width: number, minHeight: number): Promise<void> {
    if (!captureDir) return;
    await page.setViewportSize({ width, height: minHeight });
    await page.evaluate(() => window.scrollTo(0, 0));
    const docHeight = await page.evaluate(() => document.documentElement.scrollHeight);
    await page.setViewportSize({ width, height: Math.max(minHeight, docHeight) });
    await page.screenshot({
      path: join(captureDir, `${name}.png`),
      fullPage: false,
      animations: 'disabled',
    });
    await page.setViewportSize({ width, height: minHeight });
  }

  // Sign in first so the browser holds a session cookie, proving Verify live card omits credentials.
  await register(page, stack.origin, 'Quinn Ellis');
  await page.goto(`${stack.origin}/#security/discovery`);
  await page.waitForFunction(() => document.activeElement?.id === 'security-discovery');

  const verifyBtn = page.locator('button[data-verify-agent-card]');
  await verifyBtn.waitFor({ state: 'visible', timeout: 10000 });
  const resultEl = page.locator('[data-verify-card-result]');
  assert.equal(await resultEl.isHidden(), true);

  // 1. Live 200 verification against local pv-api with credentials omitted on all four well-known endpoints.
  const cardRequests: { cookie: string | undefined; auth: string | undefined }[] = [];
  const oauthMetaRequests: { cookie: string | undefined; auth: string | undefined }[] = [];
  const mcpMetaRequests: { cookie: string | undefined; auth: string | undefined }[] = [];
  const securityTxtRequests: { cookie: string | undefined; auth: string | undefined }[] = [];
  const onRequest = (req: import('playwright').Request) => {
    const pathname = new URL(req.url()).pathname;
    if (pathname === '/.well-known/agent-card.json') {
      const hdrs = req.headers();
      cardRequests.push({ cookie: hdrs['cookie'], auth: hdrs['authorization'] });
    } else if (pathname === '/.well-known/oauth-authorization-server') {
      const hdrs = req.headers();
      oauthMetaRequests.push({ cookie: hdrs['cookie'], auth: hdrs['authorization'] });
    } else if (pathname === '/.well-known/oauth-protected-resource/mcp') {
      const hdrs = req.headers();
      mcpMetaRequests.push({ cookie: hdrs['cookie'], auth: hdrs['authorization'] });
    } else if (pathname === '/.well-known/security.txt') {
      const hdrs = req.headers();
      securityTxtRequests.push({ cookie: hdrs['cookie'], auth: hdrs['authorization'] });
    }
  };
  page.on('request', onRequest);

  await verifyBtn.click();
  const verifiedPanel = page.locator('[data-verify-state="verified"]');
  await verifiedPanel.waitFor({ state: 'visible', timeout: 10000 });
  page.off('request', onRequest);

  assert.equal(cardRequests.length, 1, 'expected exactly one agent-card.json fetch');
  assert.equal(cardRequests[0]?.cookie, undefined, 'agent-card.json fetch must omit Cookie header');
  assert.equal(cardRequests[0]?.auth, undefined, 'agent-card.json fetch must omit Authorization header');
  assert.equal(oauthMetaRequests.length, 1, 'expected exactly one oauth-authorization-server fetch');
  assert.equal(
    oauthMetaRequests[0]?.cookie,
    undefined,
    'oauth-authorization-server fetch must omit Cookie header',
  );
  assert.equal(
    oauthMetaRequests[0]?.auth,
    undefined,
    'oauth-authorization-server fetch must omit Authorization header',
  );
  assert.equal(mcpMetaRequests.length, 1, 'expected exactly one oauth-protected-resource/mcp fetch');
  assert.equal(
    mcpMetaRequests[0]?.cookie,
    undefined,
    'oauth-protected-resource/mcp fetch must omit Cookie header',
  );
  assert.equal(
    mcpMetaRequests[0]?.auth,
    undefined,
    'oauth-protected-resource/mcp fetch must omit Authorization header',
  );
  assert.equal(securityTxtRequests.length, 1, 'expected exactly one security.txt fetch');
  assert.equal(
    securityTxtRequests[0]?.cookie,
    undefined,
    'security.txt fetch must omit Cookie header',
  );
  assert.equal(
    securityTxtRequests[0]?.auth,
    undefined,
    'security.txt fetch must omit Authorization header',
  );

  const verifiedText = (await verifiedPanel.textContent()) ?? '';
  assert.match(verifiedText, /Live Agent Card verified/);
  assert.match(verifiedText, /PocketVegas/);
  assert.ok(verifiedText.includes(stack.origin), 'expected origin match in verified panel');
  assert.match(verifiedText, /Transcript retention:\s*none/);
  assert.match(verifiedText, /id,\s*friend,\s*proposal,\s*option,\s*outcome/);
  assert.ok(
    verifiedText.includes(`MCP resource metadata: ${stack.origin}/mcp (issuer ${stack.origin})`),
    'expected RFC 9728 MCP resource metadata bullet in verified panel',
  );
  assert.ok(
    verifiedText.includes(`OAuth 2.1 metadata: ${stack.origin} (PKCE S256)`),
    'expected RFC 8414 OAuth 2.1 metadata bullet in verified panel',
  );
  assert.ok(
    verifiedText.includes(`Security contact: ${stack.origin}/.well-known/security.txt (expires 2027-12-15)`),
    'expected RFC 9116 security.txt bullet in verified panel',
  );
  assert.equal(await verifiedPanel.locator('.verify-card-checks li').count(), 7);

  // Strict CSP, zero em-dashes, font >= 13px, tap >= 44px, 0px overflow across 1440 / 390 / 320.
  for (const [width, height, snapName, focusSnapName] of [
    [1440, 900, 'security-verify-verified-1440', 'verify-rfc9116-1440'],
    [390, 844, 'security-verify-390', 'verify-rfc9116-390'],
    [320, 680, 'security-verify-320', 'verify-rfc9116-320'],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => {
      document.querySelector('.security-verify')?.scrollIntoView({ block: 'center', behavior: 'instant' });
    });
    if (captureDir) {
      await page.screenshot({
        path: join(captureDir, `${focusSnapName}.png`),
        fullPage: false,
        animations: 'disabled',
      });
    }
    await assertDesignInvariants(page, snapName);
    const metrics = await page.evaluate(() => {
      const box = document.querySelector<HTMLElement>('.security-verify');
      const btn = box?.querySelector<HTMLElement>('button[data-verify-agent-card]');
      const summary = box?.querySelector<HTMLElement>('.verify-card-json > summary');
      const texts = Array.from(
        box?.querySelectorAll<HTMLElement>('p, li, span, code, button, summary') ?? [],
      ).filter((el) => el.offsetParent !== null);
      return {
        btnHeight: btn?.getBoundingClientRect().height ?? 0,
        summaryHeight: summary?.getBoundingClientRect().height ?? 0,
        minFontPx: Math.min(...texts.map((el) => parseFloat(getComputedStyle(el).fontSize))),
        overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
        inlineStyles: box ? box.querySelectorAll('[style]').length + (box.hasAttribute('style') ? 1 : 0) : -1,
        hasEmDash: /[—–]/.test(box?.textContent ?? ''),
      };
    });
    assert.ok(metrics.btnHeight >= 43.5, `Verify button height ${metrics.btnHeight}px < 44px at ${width}px`);
    assert.ok(metrics.summaryHeight >= 43.5, `Raw JSON summary height ${metrics.summaryHeight}px < 44px at ${width}px`);
    assert.ok(metrics.minFontPx >= 13, `font size ${metrics.minFontPx}px < 13px at ${width}px`);
    assert.equal(metrics.overflowPx, 0, `horizontal overflow ${metrics.overflowPx}px at ${width}px`);
    assert.equal(metrics.inlineStyles, 0, `inline style found at ${width}px`);
    assert.equal(metrics.hasEmDash, false, `em-dash found at ${width}px`);
    await snapUnstitched(snapName, width, height);
  }

  // 2. Expand raw Agent Card JSON disclosure, test 1-click Copy JSON, and capture 1440 / 390 / 320 renders.
  await page.setViewportSize({ width: 1440, height: 900 });
  const jsonDetails = verifiedPanel.locator('details.verify-card-json');
  assert.equal(await jsonDetails.evaluate((el) => (el as HTMLDetailsElement).open), false);
  await jsonDetails.locator('summary').click();
  assert.equal(await jsonDetails.evaluate((el) => (el as HTMLDetailsElement).open), true);
  const codeEl = jsonDetails.locator('#verify-card-json-code');
  await codeEl.waitFor({ state: 'visible', timeout: 10000 });
  const rawJsonText = (await codeEl.textContent()) ?? '';
  assert.match(rawJsonText, /"name": "PocketVegas"/);
  assert.match(rawJsonText, /"transcriptRetention": "none"/);

  const copyJsonBtn = jsonDetails.locator('button[data-copy-setup="verify-card-json-code"]');
  assert.equal(await copyJsonBtn.getAttribute('aria-label'), 'Copy live Agent Card JSON');
  assert.equal(((await copyJsonBtn.textContent()) ?? '').trim(), 'Copy JSON');
  await copyJsonBtn.click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('button[data-copy-setup="verify-card-json-code"]')
        ?.getAttribute('data-copied') === 'true',
  );
  assert.match((await copyJsonBtn.textContent()) ?? '', /Copied/);
  const copiedLiveJson = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(copiedLiveJson, rawJsonText);

  for (const [width, height, snapName] of [
    [1440, 900, 'verify-card-copy-1440'],
    [390, 844, 'verify-card-copy-390'],
    [320, 680, 'verify-card-copy-320'],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => {
      document
        .querySelector('details.verify-card-json')
        ?.scrollIntoView({ block: 'center', behavior: 'instant' });
    });
    if (captureDir) {
      await page.screenshot({
        path: join(captureDir, `${snapName}.png`),
        fullPage: false,
        animations: 'disabled',
      });
    }
    await assertDesignInvariants(page, snapName);
    const openMetrics = await page.evaluate(() => {
      const box = document.querySelector<HTMLElement>('.security-verify');
      const copyBtn = box?.querySelector<HTMLElement>(
        'button[data-copy-setup="verify-card-json-code"]',
      );
      const codeNode = box?.querySelector<HTMLElement>('#verify-card-json-code');
      const dataUris = document.querySelectorAll('[src^="data:"], [href^="data:"]').length;
      return {
        copyHeight: copyBtn?.getBoundingClientRect().height ?? 0,
        copyFontSize: copyBtn ? parseFloat(getComputedStyle(copyBtn).fontSize) : 0,
        codeFontSize: codeNode ? parseFloat(getComputedStyle(codeNode).fontSize) : 0,
        overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
        inlineStyles: box
          ? box.querySelectorAll('[style]').length + (box.hasAttribute('style') ? 1 : 0)
          : -1,
        dataUris,
        hasEmDash: /[—–]/.test(box?.textContent ?? ''),
      };
    });
    assert.ok(openMetrics.copyHeight >= 43.5, `Copy JSON height ${openMetrics.copyHeight}px < 44px at ${width}px`);
    assert.ok(openMetrics.copyFontSize >= 13, `Copy JSON font ${openMetrics.copyFontSize}px < 13px at ${width}px`);
    assert.ok(openMetrics.codeFontSize >= 13, `JSON code font ${openMetrics.codeFontSize}px < 13px at ${width}px`);
    assert.equal(openMetrics.overflowPx, 0, `horizontal overflow ${openMetrics.overflowPx}px at ${width}px`);
    assert.equal(openMetrics.inlineStyles, 0, `inline style found at ${width}px`);
    assert.equal(openMetrics.dataUris, 0, `data: URI found at ${width}px`);
    assert.equal(openMetrics.hasEmDash, false, `em-dash found at ${width}px`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // 3. Mismatch state via page.route (non-matching retention & receipt fields).
  await page.route('**/.well-known/agent-card.json', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        name: 'OtherService',
        url: 'https://wrong.example',
        capabilities: {
          extensions: [
            {
              params: {
                transcriptRetention: 'full',
                receiptFields: ['id', 'transcript'],
              },
            },
          ],
        },
      }),
    });
  });
  await verifyBtn.click();
  const mismatchPanel = page.locator('[data-verify-state="mismatch"]');
  await mismatchPanel.waitFor({ state: 'visible', timeout: 10000 });
  const mismatchText = (await mismatchPanel.textContent()) ?? '';
  assert.match(mismatchText, /Agent Card check found differences/);
  assert.match(mismatchText, /Service name is not "PocketVegas"/);
  assert.match(mismatchText, /Missing transcriptRetention: "none"/);
  assert.match(mismatchText, /Missing exact 5-field receipt boundary/);
  assert.equal(/[—–]/.test(mismatchText), false);
  const mismatchDetails = mismatchPanel.locator('details.verify-card-json');
  await mismatchDetails.locator('summary').click();
  const mismatchRawJson = (await mismatchDetails.locator('#verify-card-json-code').textContent()) ?? '';
  assert.match(mismatchRawJson, /"name": "OtherService"/);
  const mismatchCopyBtn = mismatchDetails.locator('button[data-copy-setup="verify-card-json-code"]');
  await mismatchCopyBtn.click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-verify-state="mismatch"] button[data-copy-setup="verify-card-json-code"]')
        ?.getAttribute('data-copied') === 'true',
  );
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), mismatchRawJson);
  await page.unroute('**/.well-known/agent-card.json');

  // 3b. Mismatch state when RFC 9728 MCP resource metadata is drifted (resource + authorization_servers).
  await page.route('**/.well-known/oauth-protected-resource/mcp', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        resource: 'https://wrong.example/mcp',
        authorization_servers: ['https://wrong.example'],
      }),
    });
  });
  await verifyBtn.click();
  await mismatchPanel.waitFor({ state: 'visible', timeout: 10000 });
  const driftedMcpText = (await mismatchPanel.textContent()) ?? '';
  assert.match(driftedMcpText, /Agent Card check found differences/);
  assert.ok(
    driftedMcpText.includes(`MCP resource metadata resource does not match ${stack.origin}/mcp.`),
    'expected resource mismatch bullet',
  );
  assert.ok(
    driftedMcpText.includes(`MCP resource metadata authorization_servers does not include ${stack.origin}.`),
    'expected authorization_servers mismatch bullet',
  );
  assert.equal(/[—–]/.test(driftedMcpText), false);
  await page.unroute('**/.well-known/oauth-protected-resource/mcp');

  // 3c. Mismatch state when RFC 9728 MCP resource metadata returns HTTP 404.
  await page.route('**/.well-known/oauth-protected-resource/mcp', async (route) => {
    await route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
  });
  await verifyBtn.click();
  await mismatchPanel.waitFor({ state: 'visible', timeout: 10000 });
  const mcp404Text = (await mismatchPanel.textContent()) ?? '';
  assert.match(mcp404Text, /Agent Card check found differences/);
  assert.match(
    mcp404Text,
    /MCP resource metadata \(\/\.well-known\/oauth-protected-resource\/mcp\) returned HTTP 404\./,
  );
  assert.equal(/[—–]/.test(mcp404Text), false);
  await page.unroute('**/.well-known/oauth-protected-resource/mcp');

  // 3d. Mismatch state when RFC 8414 OAuth 2.1 metadata is drifted (issuer, endpoints, PKCE S256).
  await page.route('**/.well-known/oauth-authorization-server', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        issuer: 'https://wrong.example',
        authorization_endpoint: 'https://wrong.example/oauth/authorize',
        code_challenge_methods_supported: ['plain'],
      }),
    });
  });
  await verifyBtn.click();
  await mismatchPanel.waitFor({ state: 'visible', timeout: 10000 });
  const driftedOauthText = (await mismatchPanel.textContent()) ?? '';
  assert.match(driftedOauthText, /Agent Card check found differences/);
  assert.ok(
    driftedOauthText.includes(`OAuth 2.1 metadata issuer does not match ${stack.origin}.`),
    'expected OAuth issuer mismatch bullet',
  );
  assert.ok(
    driftedOauthText.includes('OAuth 2.1 metadata is missing authorization_endpoint or token_endpoint.'),
    'expected OAuth missing endpoint bullet',
  );
  assert.ok(
    driftedOauthText.includes(
      'OAuth 2.1 metadata does not advertise PKCE S256 in code_challenge_methods_supported.',
    ),
    'expected OAuth PKCE S256 mismatch bullet',
  );
  assert.equal(/[—–]/.test(driftedOauthText), false);
  await page.unroute('**/.well-known/oauth-authorization-server');

  // 3e. Mismatch state when RFC 8414 OAuth 2.1 metadata returns HTTP 404.
  await page.route('**/.well-known/oauth-authorization-server', async (route) => {
    await route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
  });
  await verifyBtn.click();
  await mismatchPanel.waitFor({ state: 'visible', timeout: 10000 });
  const oauth404Text = (await mismatchPanel.textContent()) ?? '';
  assert.match(oauth404Text, /Agent Card check found differences/);
  assert.match(
    oauth404Text,
    /OAuth 2.1 metadata \(\/\.well-known\/oauth-authorization-server\) returned HTTP 404\./,
  );
  assert.equal(/[—–]/.test(oauth404Text), false);
  await page.unroute('**/.well-known/oauth-authorization-server');

  // 3f. Mismatch state when RFC 8414 OAuth 2.1 metadata fails with a network error.
  await page.route('**/.well-known/oauth-authorization-server', async (route) => {
    await route.abort('failed');
  });
  await verifyBtn.click();
  await mismatchPanel.waitFor({ state: 'visible', timeout: 10000 });
  const oauthNetErrText = (await mismatchPanel.textContent()) ?? '';
  assert.match(oauthNetErrText, /Agent Card check found differences/);
  assert.match(
    oauthNetErrText,
    /Could not reach OAuth 2.1 metadata \(\/\.well-known\/oauth-authorization-server\) from this browser\./,
  );
  assert.equal(/[—–]/.test(oauthNetErrText), false);
  await page.unroute('**/.well-known/oauth-authorization-server');

  // 3g. Mismatch state when RFC 9116 security.txt has missing Contact, drifted Canonical, and expired Expires.
  await page.route('**/.well-known/security.txt', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/plain; charset=utf-8',
      body: [
        'Canonical: https://wrong.example/.well-known/security.txt',
        'Expires: 2020-01-01T00:00:00Z',
        '',
      ].join('\n'),
    });
  });
  await verifyBtn.click();
  await mismatchPanel.waitFor({ state: 'visible', timeout: 10000 });
  const driftedSecText = (await mismatchPanel.textContent()) ?? '';
  assert.match(driftedSecText, /Agent Card check found differences/);
  assert.ok(
    driftedSecText.includes('Security contact (/.well-known/security.txt) is missing a Contact field.'),
    'expected missing Contact mismatch bullet',
  );
  assert.ok(
    driftedSecText.includes(
      `Security contact (/.well-known/security.txt) Canonical does not match ${stack.origin}/.well-known/security.txt.`,
    ),
    'expected drifted Canonical mismatch bullet',
  );
  assert.ok(
    driftedSecText.includes(
      'Security contact (/.well-known/security.txt) Expires timestamp (2020-01-01T00:00:00Z) is in the past.',
    ),
    'expected expired Expires mismatch bullet',
  );
  assert.equal(await mismatchPanel.locator('details.verify-card-json').isVisible(), true);
  assert.equal(/[—–]/.test(driftedSecText), false);
  await page.unroute('**/.well-known/security.txt');

  // 3h. Mismatch state when RFC 9116 security.txt has an invalid Expires timestamp.
  await page.route('**/.well-known/security.txt', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/plain; charset=utf-8',
      body: [
        `Contact: ${stack.origin}/#security`,
        `Canonical: ${stack.origin}/.well-known/security.txt`,
        'Expires: not-a-timestamp',
        '',
      ].join('\n'),
    });
  });
  await verifyBtn.click();
  await mismatchPanel.waitFor({ state: 'visible', timeout: 10000 });
  const invalidExpSecText = (await mismatchPanel.textContent()) ?? '';
  assert.match(invalidExpSecText, /Agent Card check found differences/);
  assert.ok(
    invalidExpSecText.includes(
      'Security contact (/.well-known/security.txt) is missing a valid Expires timestamp.',
    ),
    'expected invalid Expires mismatch bullet',
  );
  assert.equal(await mismatchPanel.locator('details.verify-card-json').isVisible(), true);
  assert.equal(/[—–]/.test(invalidExpSecText), false);
  await page.unroute('**/.well-known/security.txt');

  // 3i. Mismatch state when RFC 9116 security.txt returns HTTP 404.
  await page.route('**/.well-known/security.txt', async (route) => {
    await route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
  });
  await verifyBtn.click();
  await mismatchPanel.waitFor({ state: 'visible', timeout: 10000 });
  const sec404Text = (await mismatchPanel.textContent()) ?? '';
  assert.match(sec404Text, /Agent Card check found differences/);
  assert.match(
    sec404Text,
    /Security contact \(\/\.well-known\/security\.txt\) returned HTTP 404\./,
  );
  assert.equal(await mismatchPanel.locator('details.verify-card-json').isVisible(), true);
  assert.equal(/[—–]/.test(sec404Text), false);
  await page.unroute('**/.well-known/security.txt');

  // 3j. Mismatch state when RFC 9116 security.txt fails with a network error.
  await page.route('**/.well-known/security.txt', async (route) => {
    await route.abort('failed');
  });
  await verifyBtn.click();
  await mismatchPanel.waitFor({ state: 'visible', timeout: 10000 });
  const secNetErrText = (await mismatchPanel.textContent()) ?? '';
  assert.match(secNetErrText, /Agent Card check found differences/);
  assert.match(
    secNetErrText,
    /Could not reach security contact \(\/\.well-known\/security\.txt\) from this browser\./,
  );
  assert.equal(await mismatchPanel.locator('details.verify-card-json').isVisible(), true);
  assert.equal(/[—–]/.test(secNetErrText), false);
  await page.unroute('**/.well-known/security.txt');

  // 4. 404 fallback via page.route.
  await page.route('**/.well-known/agent-card.json', async (route) => {
    await route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
  });
  await verifyBtn.click();
  const errorPanel = page.locator('[data-verify-state="error"]');
  await errorPanel.waitFor({ state: 'visible', timeout: 10000 });
  const err404Text = (await errorPanel.textContent()) ?? '';
  assert.match(err404Text, /Live Agent Card unavailable/);
  assert.match(err404Text, /HTTP 404/);
  assert.equal(/[—–]/.test(err404Text), false);
  await page.unroute('**/.well-known/agent-card.json');

  // 5. Network failure fallback via page.route.
  await page.route('**/.well-known/agent-card.json', async (route) => {
    await route.abort('failed');
  });
  await verifyBtn.click();
  await page.waitForFunction(
    () =>
      (document.querySelector('[data-verify-state="error"]')?.textContent ?? '').includes(
        'Could not reach',
      ),
    undefined,
    { timeout: 10000 },
  );
  const netErrText = (await errorPanel.textContent()) ?? '';
  assert.match(netErrText, /Live Agent Card unavailable/);
  assert.match(netErrText, /Could not reach/);
  await page.unroute('**/.well-known/agent-card.json');

  assert.deepEqual(pageErrors, []);
});

test('#friend/:id surfaces private allowlist & daily-cap boundary note and links to #security/owner-control', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  t.after(() => ctx.close());
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  async function snapUnstitched(name: string, width: number, minHeight: number): Promise<void> {
    if (!captureDir) return;
    await page.setViewportSize({ width, height: minHeight });
    await page.evaluate(() => window.scrollTo(0, 0));
    const docHeight = await page.evaluate(() => Math.ceil(document.documentElement.scrollHeight));
    await page.setViewportSize({ width, height: Math.max(minHeight, docHeight) });
    await page.screenshot({
      path: join(captureDir, `${name}.png`),
      fullPage: false,
      animations: 'disabled',
    });
    await page.setViewportSize({ width, height: minHeight });
  }

  await register(page, stack.origin, 'Morgan Chase');

  const friendId = 'cccc3333-3333-4333-8333-333333333333';
  await page.route('**/api/v1/friends', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        {
          id: friendId,
          state: 'accepted',
          direction: 'received',
          peer: { name: 'Ada Lovelace', handle: 'ada_lovelace' },
          outgoing: { invite: true, revision: 1 },
          incoming: { invite: true },
          canRouteMeeting: true,
        },
      ]),
    });
  });
  let failProfile = false;
  await page.route('**/api/v1/friends/*/profile', (route) => {
    if (failProfile) {
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'profile unavailable' }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        fields: ['dining_preferences', 'cuisine', 'budget'],
        dailyLimit: 24,
        revision: 1,
        inheritsDefault: true,
      }),
    });
  });

  // 1. Open #friend/:id and verify boundary note inside .visibility-summary.
  await page.goto(`${stack.origin}/#friend/${friendId}`);
  await page.getByRole('heading', { name: 'Ada Lovelace', exact: true }).waitFor({ timeout: 10000 });
  const boundaryNote = page.locator('.visibility-summary [data-friend-boundary-note]');
  await boundaryNote.waitFor({ state: 'visible', timeout: 10000 });
  const noteText = (await boundaryNote.textContent()) ?? '';
  assert.match(
    noteText,
    /Neither Ada Lovelace nor any temporary room sees your allowlist, daily cap, or unpermitted local records\./,
  );
  const ownerControlLink = boundaryNote.locator('a[href="#security/owner-control"]');
  assert.equal(await ownerControlLink.count(), 1);
  assert.equal((await ownerControlLink.textContent())?.trim(), 'Owner control and revocability');
  assert.equal(noteText.includes('—'), false, 'em-dash found in friend boundary note');

  // 2. Verify strict CSP, typography >= 13px, tap target >= 44px, and 0px horizontal overflow at 1440, 390, 320.
  for (const [width, height, snapName] of [
    [1440, 900, 'friend-boundary-1440'],
    [390, 844, 'friend-boundary-390'],
    [320, 680, 'friend-boundary-320'],
  ] as const) {
    await page.setViewportSize({ width, height });
    await assertDesignInvariants(page, snapName);
    const metrics = await page.evaluate(() => {
      const box = document.querySelector<HTMLElement>('.visibility-summary [data-friend-boundary-note]');
      const p = box?.querySelector<HTMLElement>('p.note');
      const a = box?.querySelector<HTMLElement>('a[href="#security/owner-control"]');
      const inlineStyles = document.querySelectorAll('.visibility-summary [style]').length;
      const dataUris = Array.from(document.querySelectorAll('img[src], [href]')).filter((el) =>
        (el.getAttribute('src') ?? el.getAttribute('href') ?? '').startsWith('data:'),
      ).length;
      const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      return {
        pFontSize: p ? parseFloat(getComputedStyle(p).fontSize) : 0,
        aFontSize: a ? parseFloat(getComputedStyle(a).fontSize) : 0,
        tapHeight: a ? a.getBoundingClientRect().height : 0,
        inlineStyles,
        dataUris,
        overflowPx,
      };
    });
    assert.ok(metrics.pFontSize >= 13, `boundary copy ${metrics.pFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.aFontSize >= 13, `boundary link ${metrics.aFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.tapHeight >= 43.5, `boundary link tap height ${metrics.tapHeight}px < 44px at ${width}px`);
    assert.equal(metrics.inlineStyles, 0, `inline style found in .visibility-summary at ${width}px`);
    assert.equal(metrics.dataUris, 0, `data: URI found at ${width}px`);
    assert.equal(metrics.overflowPx, 0, `horizontal overflow ${metrics.overflowPx}px at ${width}px`);
    await snapUnstitched(snapName, width, height);
  }

  // 3. Click Owner control and revocability -> navigates to #security/owner-control and focuses heading.
  await page.setViewportSize({ width: 1440, height: 900 });
  await ownerControlLink.click();
  const ownerControlHeading = page.locator('#security-owner-control');
  await ownerControlHeading.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await page.evaluate(() => location.hash), '#security/owner-control');
  assert.equal((await ownerControlHeading.textContent())?.trim(), 'Owner control and revocability');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'security-owner-control');

  // 4. Fallback boundary card renders cleanly when profile policy is unavailable.
  failProfile = true;
  await page.goto(`${stack.origin}/#friend/${friendId}`);
  const fallbackRegion = page.locator('.friend-boundary-fallback');
  await fallbackRegion.waitFor({ state: 'visible', timeout: 10000 });
  assert.match(
    (await fallbackRegion.textContent()) ?? '',
    /Private permission boundary.*Neither Ada Lovelace nor any temporary room sees your allowlist, daily cap, or unpermitted local records\./,
  );
  assert.equal(await fallbackRegion.locator('a[href="#security/owner-control"]').count(), 1);
  assert.equal(await page.evaluate(() => document.querySelectorAll('.friend-boundary-fallback [style]').length), 0);

  assert.deepEqual(pageErrors, []);
});

test('#agent/:id surfaces credential scope & instant-revocation boundary note for local and remote MCP agents and links to #security/owner-control', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  t.after(() => ctx.close());
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  async function snapUnstitched(name: string, width: number, minHeight: number): Promise<void> {
    if (!captureDir) return;
    await page.setViewportSize({ width, height: minHeight });
    await page.evaluate(() => window.scrollTo(0, 0));
    const docHeight = await page.evaluate(() => Math.ceil(document.documentElement.scrollHeight));
    await page.setViewportSize({ width, height: Math.max(minHeight, docHeight) });
    await page.screenshot({
      path: join(captureDir, `${name}.png`),
      fullPage: false,
      animations: 'disabled',
    });
    await page.setViewportSize({ width, height: minHeight });
  }

  await register(page, stack.origin, 'Devon Lane');

  const agents = await page.evaluate(async () => {
    const createLocal = await fetch('/api/v1/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Codex Desk',
        host: 'codex',
        scopes: ['friends', 'requests', 'receipts'],
      }),
    });
    if (!createLocal.ok) throw new Error('create local agent failed');
    const local = (await createLocal.json()) as { id: string };

    const createRemote = await fetch('/api/v1/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Claude Web',
        host: 'remote-mcp',
        scopes: ['friends', 'requests', 'receipts'],
      }),
    });
    if (!createRemote.ok) throw new Error('create remote-mcp agent failed');
    const remote = (await createRemote.json()) as { id: string };

    return { localId: local.id, remoteId: remote.id };
  });

  // 1. Local agent #agent/:id displays inline boundary note directly below .form-foot.
  await page.goto(`${stack.origin}/#agent/${agents.localId}`);
  await page.getByRole('heading', { name: 'Codex Desk', exact: true }).waitFor({ timeout: 10000 });
  const localNote = page.locator('form[data-op="agent"] .agent-boundary-note[data-agent-boundary-note]');
  await localNote.waitFor({ state: 'visible', timeout: 10000 });
  const localText = (await localNote.textContent()) ?? '';
  assert.match(localText, /Credential scope and revocation/);
  assert.match(
    localText,
    /This agent can only perform the checked actions above\. Disconnecting revokes its credential immediately without touching your private local files or past five-field receipts\./,
  );
  assert.equal(localText.includes('—'), false, 'em-dash found in agent boundary note');
  const localOwnerLink = localNote.locator('a[href="#security/owner-control"]');
  assert.equal(await localOwnerLink.count(), 1);
  assert.equal((await localOwnerLink.textContent())?.trim(), 'Owner control and revocability');

  // Verify placement directly after .form-foot inside form[data-op="agent"].
  const placedAfterFoot = await page.evaluate(() => {
    const foot = document.querySelector('form[data-op="agent"] .form-foot');
    const note = document.querySelector('form[data-op="agent"] [data-agent-boundary-note]');
    return Boolean(foot && note && foot.nextElementSibling === note);
  });
  assert.equal(placedAfterFoot, true, 'expected .agent-boundary-note immediately after .form-foot');

  // 2. Verify strict CSP, typography >= 13px, tap target >= 44px, and 0px horizontal overflow at 1440, 390, 320.
  assert.equal(
    await page.evaluate(() => document.querySelectorAll('form[data-op="agent"] [style]').length),
    0,
    'inline style found in agent form before screenshot capture',
  );
  for (const [width, height, snapName] of [
    [1440, 900, 'agent-boundary-1440'],
    [390, 844, 'agent-boundary-390'],
    [320, 680, 'agent-boundary-320'],
  ] as const) {
    await page.setViewportSize({ width, height });
    await assertDesignInvariants(page, snapName);
    const metrics = await page.evaluate(() => {
      const box = document.querySelector<HTMLElement>('form[data-op="agent"] [data-agent-boundary-note]');
      const label = box?.querySelector<HTMLElement>('.boundary-label');
      const p = box?.querySelector<HTMLElement>('p.note');
      const a = box?.querySelector<HTMLElement>('a[href="#security/owner-control"]');
      const inlineStyles =
        (box?.hasAttribute('style') ? 1 : 0) +
        (box ? box.querySelectorAll('[style]').length : 0);
      const dataUris = Array.from(document.querySelectorAll('img[src], [href]')).filter((el) =>
        (el.getAttribute('src') ?? el.getAttribute('href') ?? '').startsWith('data:'),
      ).length;
      const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      return {
        labelFontSize: label ? parseFloat(getComputedStyle(label).fontSize) : 0,
        pFontSize: p ? parseFloat(getComputedStyle(p).fontSize) : 0,
        aFontSize: a ? parseFloat(getComputedStyle(a).fontSize) : 0,
        tapHeight: a ? a.getBoundingClientRect().height : 0,
        inlineStyles,
        dataUris,
        overflowPx,
      };
    });
    assert.ok(metrics.labelFontSize >= 13, `boundary label ${metrics.labelFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.pFontSize >= 13, `boundary copy ${metrics.pFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.aFontSize >= 13, `boundary link ${metrics.aFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.tapHeight >= 43.5, `boundary link tap height ${metrics.tapHeight}px < 44px at ${width}px`);
    assert.equal(metrics.inlineStyles, 0, `inline style found in agent boundary note at ${width}px`);
    assert.equal(metrics.dataUris, 0, `data: URI found at ${width}px`);
    assert.equal(metrics.overflowPx, 0, `horizontal overflow ${metrics.overflowPx}px at ${width}px`);
    await snapUnstitched(snapName, width, height);
  }

  // 3. Remote MCP #agent/:id also renders the same inline boundary note and navigates to #security/owner-control.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${stack.origin}/#agent/${agents.remoteId}`);
  await page.getByRole('heading', { name: 'Claude Web', exact: true }).waitFor({ timeout: 10000 });
  const remoteNote = page.locator('form[data-op="agent"] .agent-boundary-note[data-agent-boundary-note]');
  await remoteNote.waitFor({ state: 'visible', timeout: 10000 });
  const remoteOwnerLink = remoteNote.locator('a[href="#security/owner-control"]');
  assert.equal(await remoteOwnerLink.count(), 1);
  await remoteOwnerLink.click();
  const ownerControlHeading = page.locator('#security-owner-control');
  await ownerControlHeading.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await page.evaluate(() => location.hash), '#security/owner-control');
  assert.equal((await ownerControlHeading.textContent())?.trim(), 'Owner control and revocability');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'security-owner-control');

  // 4. #agents/link does not duplicate the boundary note (it uses the How linking works aside).
  await page.goto(`${stack.origin}/#agents/link`);
  await page.getByRole('heading', { name: 'Link an agent', exact: true }).waitFor({ timeout: 10000 });
  assert.equal(await page.locator('[data-agent-boundary-note]').count(), 0);

  assert.deepEqual(pageErrors, []);
});

test('Decision Receipt modal links 5-field proof directly to #security/receipt-contract with clean close and focus (issue #27)', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Maya Lin');

  const sampleReceipt = {
    id: '8a71e03a-2727-4222-8333-444444444444',
    proposal: '4d2f9b1c-2727-4666-8777-888888888888',
    friend: 'Sam Rivera',
    outcome: 'agreed' as const,
    option: 1,
    kind: 'generic',
    createdAt: new Date().toISOString(),
  };

  await page.route('**/api/v1/receipts', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([sampleReceipt]),
    }),
  );
  await page.route('**/api/v1/decision-changes*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        requests: { order: [], changed: [] },
        receipts: { order: [-1], changed: [{ tag: 'rec-contract-0', row: sampleReceipt }] },
      }),
    }),
  );

  await page.locator('nav a[href="#requests"]').click();
  const viewReceiptBtn = page.locator(`button[data-receipt="${sampleReceipt.id}"]`);
  await viewReceiptBtn.waitFor({ state: 'visible', timeout: 10000 });
  await viewReceiptBtn.click();

  const overlay = page.locator('dialog#overlay[open]');
  await overlay.waitFor({ state: 'visible', timeout: 10000 });

  const contractLink = overlay.locator('.receipt-proof a.text-button.receipt-proof-link[href="#security/receipt-contract"]');
  await contractLink.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(((await contractLink.textContent()) ?? '').trim(), 'Five-field receipt contract');

  const proofText = (await overlay.locator('.receipt-proof').textContent()) ?? '';
  assert.equal(proofText.includes('—'), false, 'em-dash found in receipt proof');

  // Verify placement directly after .receipt-proof-copy inside .receipt-proof.
  const placedAfterCopy = await page.evaluate(() => {
    const copy = document.querySelector('dialog[open] .receipt-proof .receipt-proof-copy');
    const link = document.querySelector('dialog[open] .receipt-proof .receipt-proof-link');
    return Boolean(copy && link && copy.nextElementSibling === link);
  });
  assert.equal(placedAfterCopy, true, 'expected .receipt-proof-link immediately after .receipt-proof-copy');

  // Verify strict CSP, >= 13px text, >= 44px tap targets, and 0px horizontal overflow at 1440, 390, 320.
  for (const [width, height, snapName] of [
    [1440, 900, 'receipt-modal-contract-link-1440'],
    [390, 844, 'receipt-modal-contract-link-390'],
    [320, 680, 'receipt-modal-contract-link-320'],
  ] as const) {
    await page.setViewportSize({ width, height });
    await assertDesignInvariants(page, snapName, 'dialog[open]');
    const metrics = await page.evaluate(() => {
      const dialog = document.querySelector<HTMLElement>('dialog[open]');
      const head = dialog?.querySelector<HTMLElement>('.receipt-proof-head');
      const copy = dialog?.querySelector<HTMLElement>('.receipt-proof-copy');
      const link = dialog?.querySelector<HTMLElement>('.receipt-proof-link');
      const inlineStyles = dialog ? dialog.querySelectorAll('[style]').length : 0;
      const dataUris = Array.from(document.querySelectorAll('img[src], [href]')).filter((el) =>
        (el.getAttribute('src') ?? el.getAttribute('href') ?? '').startsWith('data:'),
      ).length;
      const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      const minTapPx = Math.min(
        ...Array.from(
          document.querySelectorAll<HTMLElement>(
            'dialog[open] .receipt-proof-link, dialog[open] .receipt-modal-actions button, dialog[open] button.close',
          ),
        )
          .filter((el) => el.offsetParent !== null)
          .map((el) => el.getBoundingClientRect().height),
      );
      return {
        headFontSize: head ? parseFloat(getComputedStyle(head).fontSize) : 0,
        copyFontSize: copy ? parseFloat(getComputedStyle(copy).fontSize) : 0,
        linkFontSize: link ? parseFloat(getComputedStyle(link).fontSize) : 0,
        linkHeight: link ? link.getBoundingClientRect().height : 0,
        minTapPx,
        inlineStyles,
        dataUris,
        overflowPx,
      };
    });
    assert.ok(metrics.headFontSize >= 13, `receipt proof head ${metrics.headFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.copyFontSize >= 13, `receipt proof copy ${metrics.copyFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.linkFontSize >= 13, `receipt proof link ${metrics.linkFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.linkHeight >= 43.5, `receipt proof link tap height ${metrics.linkHeight}px < 44px at ${width}px`);
    assert.ok(metrics.minTapPx >= 43.5, `modal tap target ${metrics.minTapPx}px < 44px at ${width}px`);
    assert.equal(metrics.inlineStyles, 0, `inline style found in modal at ${width}px`);
    assert.equal(metrics.dataUris, 0, `data: URI found at ${width}px`);
    assert.equal(metrics.overflowPx, 0, `horizontal overflow ${metrics.overflowPx}px at ${width}px`);
    if (captureDir) {
      await page.screenshot({
        path: join(captureDir, `${snapName}.png`),
        fullPage: false,
        animations: 'disabled',
      });
    }
  }

  // Click Five-field receipt contract -> closes modal cleanly, navigates to #security/receipt-contract, focuses heading.
  await page.setViewportSize({ width: 1440, height: 900 });
  await contractLink.click();

  const contractHeading = page.locator('#security-receipt-contract');
  await contractHeading.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(
    await page.evaluate(() => Boolean(document.querySelector<HTMLDialogElement>('dialog#overlay')?.open)),
    false,
    'expected dialog#overlay to be closed after clicking Five-field receipt contract',
  );
  assert.equal(await page.evaluate(() => location.hash), '#security/receipt-contract');
  assert.equal((await contractHeading.textContent())?.trim(), 'Five-field receipt contract');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'security-receipt-contract');

  assert.deepEqual(pageErrors, []);
});

test('#requests surfaces temporary-room isolation boundary note linking to #security/isolation (Issue #28)', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Morgan Ellis');

  // 1. Empty #requests state: temporary-room isolation note is visible inside aside.side below .owner-next.
  await page.locator('nav a[href="#requests"]').click();
  await page.getByRole('heading', { name: 'Requests', exact: true }).waitFor({ state: 'visible', timeout: 10000 });

  const isolationNote = page.locator('aside.side section.boundary-assurance.requests-boundary-note[data-requests-boundary-note]');
  await isolationNote.waitFor({ state: 'visible', timeout: 10000 });
  const emptyNoteText = (await isolationNote.textContent()) ?? '';
  assert.match(emptyNoteText, /Temporary room isolation/);
  assert.match(emptyNoteText, /disposable kernel-isolated room with no network access/i);
  assert.match(emptyNoteText, /discarded on close and never written to receipts or logs/i);
  assert.equal(emptyNoteText.includes('—'), false, 'em-dash found in requests isolation boundary note');

  const placedAfterNext = await page.evaluate(() => {
    const next = document.querySelector('aside.side .owner-next');
    const note = document.querySelector('aside.side [data-requests-boundary-note]');
    return Boolean(next && note && next.nextElementSibling === note);
  });
  assert.equal(placedAfterNext, true, 'expected [data-requests-boundary-note] directly after .owner-next in aside.side');

  // 2. Populated #requests state: mock a receipt and verify note stays visible across viewports + strict CSP invariants.
  const sampleReceipt = {
    id: 'rec_isolation_demo_01',
    friend: 'Samira Chen',
    proposal: 'prop_isolation_demo_01',
    outcome: 'agreed' as const,
    option: 2,
    kind: 'generic',
    createdAt: new Date().toISOString(),
  };
  await page.route('**/api/v1/receipts', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([sampleReceipt]),
    }),
  );
  await page.route('**/api/v1/decision-changes*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        requests: { order: [], changed: [] },
        receipts: { order: [-1], changed: [{ tag: 'rec-iso-0', row: sampleReceipt }] },
      }),
    }),
  );

  await page.locator('nav a[href="#desk"]').click();
  await page.locator('nav a[href="#requests"]').click();
  await page.locator(`button[data-receipt="${sampleReceipt.id}"]`).waitFor({ state: 'visible', timeout: 10000 });
  await isolationNote.waitFor({ state: 'visible', timeout: 10000 });

  const isolationLink = isolationNote.locator('a.text-button[href="#security/isolation"]');
  await isolationLink.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(((await isolationLink.textContent()) ?? '').trim(), 'Kernel room isolation');

  for (const [width, height, snapName] of [
    [1440, 900, 'requests-isolation-1440'],
    [390, 844, 'requests-isolation-390'],
    [320, 680, 'requests-isolation-320'],
  ] as const) {
    await page.setViewportSize({ width, height });
    await assertDesignInvariants(page, snapName);
    const metrics = await page.evaluate(() => {
      const note = document.querySelector<HTMLElement>('[data-requests-boundary-note]');
      const label = note?.querySelector<HTMLElement>('.boundary-label');
      const copy = note?.querySelector<HTMLElement>('.note');
      const link = note?.querySelector<HTMLElement>('a.text-button');
      const inlineStyles = document.querySelectorAll('[style]').length;
      const dataUris = Array.from(document.querySelectorAll('img[src], [href]')).filter((el) =>
        (el.getAttribute('src') ?? el.getAttribute('href') ?? '').startsWith('data:'),
      ).length;
      const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      return {
        labelFontSize: label ? parseFloat(getComputedStyle(label).fontSize) : 0,
        copyFontSize: copy ? parseFloat(getComputedStyle(copy).fontSize) : 0,
        linkFontSize: link ? parseFloat(getComputedStyle(link).fontSize) : 0,
        linkHeight: link ? link.getBoundingClientRect().height : 0,
        inlineStyles,
        dataUris,
        overflowPx,
      };
    });
    assert.ok(metrics.labelFontSize >= 13, `label font ${metrics.labelFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.copyFontSize >= 13, `copy font ${metrics.copyFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.linkFontSize >= 13, `link font ${metrics.linkFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.linkHeight >= 43.5, `Kernel room isolation tap height ${metrics.linkHeight}px < 44px at ${width}px`);
    assert.equal(metrics.inlineStyles, 0, `inline style found at ${width}px`);
    assert.equal(metrics.dataUris, 0, `data: URI found at ${width}px`);
    assert.equal(metrics.overflowPx, 0, `horizontal overflow ${metrics.overflowPx}px at ${width}px`);
    if (captureDir) {
      if (width < 1440) {
        await isolationNote.scrollIntoViewIfNeeded();
      }
      await page.screenshot({
        path: join(captureDir, `${snapName}.png`),
        fullPage: false,
        animations: 'disabled',
      });
    }
  }

  // 3. Click Kernel room isolation -> navigates to #security/isolation and focuses #security-isolation.
  await page.setViewportSize({ width: 1440, height: 900 });
  await isolationLink.click();

  const isolationHeading = page.locator('#security-isolation');
  await isolationHeading.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await page.evaluate(() => location.hash), '#security/isolation');
  assert.equal((await isolationHeading.textContent())?.trim(), 'Kernel room isolation');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'security-isolation');

  assert.deepEqual(pageErrors, []);
});

test('landing #landing-privacy surfaces A2A Agent Card discovery Q&A and links Verify live Agent Card to #security/discovery (Issue #29)', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(stack.origin);
  await page.locator('#landing-privacy').waitFor({ state: 'visible', timeout: 10000 });

  // 1. Verify 6th Q&A disclosure expands cleanly with calm, zero-em-dash A2A discovery copy.
  const qaItems = page.locator('#landing-privacy .landing-qa details');
  assert.equal(await qaItems.count(), 6, 'expected 6 Q&A disclosures in #landing-privacy .landing-qa');

  const discoveryDetails = qaItems.nth(5);
  const discoverySummary = discoveryDetails.locator('summary');
  assert.equal(((await discoverySummary.textContent()) ?? '').trim(), 'How does agent discovery work without exposing me?');
  assert.equal(await discoveryDetails.evaluate((el: HTMLDetailsElement) => el.open), false);

  await discoverySummary.click();
  assert.equal(await discoveryDetails.evaluate((el: HTMLDetailsElement) => el.open), true);

  const discoveryBody = discoveryDetails.locator('p');
  await discoveryBody.waitFor({ state: 'visible', timeout: 10000 });
  const discoveryText = (await discoveryDetails.textContent()) ?? '';
  assert.match(discoveryText, /\/\.well-known\/agent-card\.json/);
  assert.match(discoveryText, /\/mcp/);
  assert.match(discoveryText, /@handle/);
  assert.match(discoveryText, /Discovery is strictly separate from trust/i);
  assert.equal(discoveryText.includes('—'), false, 'em-dash found in A2A discovery Q&A');

  // 2. Verify paired .landing-security-foot links and responsive / strict CSP invariants across 1440px, 390px, 320px.
  const securityFoot = page.locator('#landing-privacy .landing-security-foot');
  const fullArchLink = securityFoot.locator('a.landing-jump[href="#security"]');
  const verifyCardLink = securityFoot.locator('a.landing-jump.landing-jump-secondary[href="#security/discovery"]');
  await fullArchLink.waitFor({ state: 'visible', timeout: 10000 });
  await verifyCardLink.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(((await fullArchLink.textContent()) ?? '').trim(), 'Read the full security and A2A architecture');
  assert.equal(((await verifyCardLink.textContent()) ?? '').trim(), 'Verify live Agent Card');

  for (const [width, height, snapName] of [
    [1440, 900, 'landing-privacy-discovery-1440'],
    [390, 844, 'landing-privacy-discovery-390'],
    [320, 680, 'landing-privacy-discovery-320'],
  ] as const) {
    await page.setViewportSize({ width, height });
    await discoveryDetails.scrollIntoViewIfNeeded();
    await assertDesignInvariants(page, snapName);

    const metrics = await page.evaluate(() => {
      const qa = document.querySelectorAll<HTMLDetailsElement>('#landing-privacy .landing-qa details')[5];
      const summary = qa?.querySelector<HTMLElement>('summary');
      const body = qa?.querySelector<HTMLElement>('p');
      const code = qa?.querySelector<HTMLElement>('code');
      const foot = document.querySelector<HTMLElement>('#landing-privacy .landing-security-foot');
      const links = foot ? Array.from(foot.querySelectorAll<HTMLElement>('a.landing-jump')) : [];
      const inlineStyles = document.querySelectorAll('[style]').length;
      const dataUris = Array.from(document.querySelectorAll('img[src], [href]')).filter((el) =>
        (el.getAttribute('src') ?? el.getAttribute('href') ?? '').startsWith('data:'),
      ).length;
      const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      return {
        summaryFontSize: summary ? parseFloat(getComputedStyle(summary).fontSize) : 0,
        summaryHeight: summary ? summary.getBoundingClientRect().height : 0,
        bodyFontSize: body ? parseFloat(getComputedStyle(body).fontSize) : 0,
        codeFontSize: code ? parseFloat(getComputedStyle(code).fontSize) : 0,
        linkCount: links.length,
        minLinkFontSize: links.length ? Math.min(...links.map((el) => parseFloat(getComputedStyle(el).fontSize))) : 0,
        minLinkHeight: links.length ? Math.min(...links.map((el) => el.getBoundingClientRect().height)) : 0,
        inlineStyles,
        dataUris,
        overflowPx,
      };
    });

    assert.ok(metrics.summaryFontSize >= 13, `summary font ${metrics.summaryFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.summaryHeight >= 43.5, `summary tap height ${metrics.summaryHeight}px < 44px at ${width}px`);
    assert.ok(metrics.bodyFontSize >= 13, `body font ${metrics.bodyFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.codeFontSize >= 13, `code font ${metrics.codeFontSize}px < 13px at ${width}px`);
    assert.equal(metrics.linkCount, 2, `expected 2 footer links at ${width}px`);
    assert.ok(metrics.minLinkFontSize >= 13, `link font ${metrics.minLinkFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.minLinkHeight >= 43.5, `link tap height ${metrics.minLinkHeight}px < 44px at ${width}px`);
    assert.equal(metrics.inlineStyles, 0, `inline style found at ${width}px`);
    assert.equal(metrics.dataUris, 0, `data: URI found at ${width}px`);
    assert.equal(metrics.overflowPx, 0, `horizontal overflow ${metrics.overflowPx}px at ${width}px`);

    if (captureDir) {
      await verifyCardLink.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: join(captureDir, `${snapName}.png`),
        fullPage: false,
        animations: 'disabled',
      });
    }
  }

  // 3. Click Verify live Agent Card -> navigates to #security/discovery and focuses #security-discovery.
  await page.setViewportSize({ width: 1440, height: 900 });
  await verifyCardLink.click();

  const discoveryHeading = page.locator('#security-discovery');
  await discoveryHeading.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await page.evaluate(() => location.hash), '#security/discovery');
  assert.equal((await discoveryHeading.textContent())?.trim(), 'Agent discovery and verified provenance');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'security-discovery');

  assert.deepEqual(pageErrors, []);
});

test('#friends surfaces mutual-trust boundary note linking to #security/owner-control (Issue #30)', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Morgan Ellis');

  // 1. Empty #friends state: mutual-trust boundary note is visible inside aside.side directly after .your-handle.
  await page.locator('nav a[href="#friends"]').click();
  await page.getByRole('heading', { name: 'Friends', exact: true }).waitFor({ state: 'visible', timeout: 10000 });

  const boundaryNote = page.locator('aside.side section.boundary-assurance.friends-boundary-note[data-friends-boundary-note]');
  await boundaryNote.waitFor({ state: 'visible', timeout: 10000 });
  const emptyNoteText = (await boundaryNote.textContent()) ?? '';
  assert.match(emptyNoteText, /Mutual trust & permissions/);
  assert.match(emptyNoteText, /Adding or accepting a friend never exposes your private local files/i);
  assert.match(emptyNoteText, /Incoming requests stay off unless you allow them, and you can revoke access anytime/i);
  assert.equal(emptyNoteText.includes('—'), false, 'em-dash found in friends mutual-trust boundary note');

  const placedAfterOwn = await page.evaluate(() => {
    const own = document.querySelector('aside.side .your-handle');
    const note = document.querySelector('aside.side [data-friends-boundary-note]');
    return Boolean(own && note && own.nextElementSibling === note);
  });
  assert.equal(placedAfterOwn, true, 'expected [data-friends-boundary-note] directly after .your-handle in aside.side');

  // 2. Populated #friends state: mock an accepted friend and verify note stays visible across viewports + strict CSP invariants.
  const sampleFriend = {
    id: 'fr_boundary_demo_01',
    state: 'accepted' as const,
    direction: 'sent' as const,
    peer: {
      name: 'Samira Chen',
      handle: 'samira_chen',
    },
    outgoing: { invite: true },
    incoming: { invite: false },
  };
  await page.route('**/api/v1/friends', (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([sampleFriend]),
      });
    }
    return route.continue();
  });

  await page.locator('nav a[href="#desk"]').click();
  await page.locator('nav a[href="#friends"]').click();
  await page.locator(`a[href="#friend/${sampleFriend.id}"]`).first().waitFor({ state: 'visible', timeout: 10000 });
  await boundaryNote.waitFor({ state: 'visible', timeout: 10000 });

  const ownerControlLink = boundaryNote.locator('a.text-button[href="#security/owner-control"]');
  await ownerControlLink.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(((await ownerControlLink.textContent()) ?? '').trim(), 'Owner control and revocability');

  const viewports = [
    [1440, 900, 'friends-boundary-1440'],
    [390, 844, 'friends-boundary-390'],
    [320, 680, 'friends-boundary-320'],
  ] as const;

  for (const [width, height, snapName] of viewports) {
    await page.setViewportSize({ width, height });
    await assertDesignInvariants(page, snapName);
    const metrics = await page.evaluate(() => {
      const note = document.querySelector<HTMLElement>('[data-friends-boundary-note]');
      const label = note?.querySelector<HTMLElement>('.boundary-label');
      const copy = note?.querySelector<HTMLElement>('.note');
      const linkEl = note?.querySelector<HTMLElement>('a.text-button');
      const inlineStyles = document.querySelectorAll('[style]').length;
      const dataUris = Array.from(document.querySelectorAll('img[src], [href]')).filter((el) =>
        (el.getAttribute('src') ?? el.getAttribute('href') ?? '').startsWith('data:'),
      ).length;
      const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      return {
        labelFontSize: label ? parseFloat(getComputedStyle(label).fontSize) : 0,
        copyFontSize: copy ? parseFloat(getComputedStyle(copy).fontSize) : 0,
        linkFontSize: linkEl ? parseFloat(getComputedStyle(linkEl).fontSize) : 0,
        linkHeight: linkEl ? linkEl.getBoundingClientRect().height : 0,
        inlineStyles,
        dataUris,
        overflowPx,
      };
    });
    assert.ok(metrics.labelFontSize >= 13, `label font ${metrics.labelFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.copyFontSize >= 13, `copy font ${metrics.copyFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.linkFontSize >= 13, `link font ${metrics.linkFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.linkHeight >= 43.5, `Owner control and revocability tap height ${metrics.linkHeight}px < 44px at ${width}px`);
    assert.equal(metrics.inlineStyles, 0, `inline style found at ${width}px`);
    assert.equal(metrics.dataUris, 0, `data: URI found at ${width}px`);
    assert.equal(metrics.overflowPx, 0, `horizontal overflow ${metrics.overflowPx}px at ${width}px`);
  }

  if (captureDir) {
    for (const [width, height, snapName] of viewports) {
      await page.setViewportSize({ width, height });
      if (width >= 1440) {
        const fullHeight = await page.evaluate(() => Math.max(900, document.documentElement.scrollHeight));
        await page.setViewportSize({ width, height: fullHeight });
        await page.evaluate(() => window.scrollTo(0, 0));
      } else {
        await boundaryNote.scrollIntoViewIfNeeded();
      }
      await page.screenshot({
        path: join(captureDir, `${snapName}.png`),
        fullPage: false,
        animations: 'disabled',
      });
    }
  }

  // 3. Click Owner control and revocability -> navigates to #security/owner-control and focuses #security-owner-control.
  await page.setViewportSize({ width: 1440, height: 900 });
  await ownerControlLink.click();

  const ownerControlHeading = page.locator('#security-owner-control');
  await ownerControlHeading.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await page.evaluate(() => location.hash), '#security/owner-control');
  assert.equal((await ownerControlHeading.textContent())?.trim(), 'Owner control and revocability');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'security-owner-control');

  assert.deepEqual(pageErrors, []);
});

test('#terms and #terms/privacy cross-link to #security in .policy-actions (Issue #31)', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // 1. Signed-out #terms and #terms/privacy render Go to signup + Security & A2A architecture.
  await page.goto(`${stack.origin}/#terms`);
  await page.getByRole('heading', { level: 1, name: 'Terms & Privacy' }).waitFor({ state: 'visible', timeout: 10000 });
  const termsLinks = page.locator('.policy-document .policy-actions a');
  assert.deepEqual(
    (await termsLinks.allTextContents()).map((s) => s.trim()),
    ['Go to signup', 'Security & A2A architecture'],
  );
  assert.equal(await termsLinks.nth(0).getAttribute('href'), '#signup');
  assert.equal(await termsLinks.nth(1).getAttribute('href'), '#security');

  await page.goto(`${stack.origin}/#terms/privacy`);
  await page.locator('#policy-privacy').waitFor({ state: 'visible', timeout: 10000 });
  assert.deepEqual(
    (await termsLinks.allTextContents()).map((s) => s.trim()),
    ['Go to signup', 'Security & A2A architecture'],
  );
  const actionsText = (await page.locator('.policy-document .policy-actions').textContent()) ?? '';
  assert.equal(actionsText.includes('—'), false, 'em-dash found in .policy-actions');

  const viewports = [
    [1440, 900, 'terms-security-link-1440'],
    [390, 844, 'terms-security-link-390'],
    [320, 680, 'terms-security-link-320'],
  ] as const;

  for (const [width, height, snapName] of viewports) {
    await page.setViewportSize({ width, height });
    await assertDesignInvariants(page, snapName);
    const metrics = await page.evaluate(() => {
      const links = Array.from(document.querySelectorAll<HTMLElement>('.policy-document .policy-actions a'));
      const fontSizes = links.map((el) => parseFloat(getComputedStyle(el).fontSize));
      const tapHeights = links.map((el) => el.getBoundingClientRect().height);
      const inlineStyles = document.querySelectorAll('[style]').length;
      const dataUris = Array.from(document.querySelectorAll('img[src], [href]')).filter((el) =>
        (el.getAttribute('src') ?? el.getAttribute('href') ?? '').startsWith('data:'),
      ).length;
      const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      return { fontSizes, tapHeights, inlineStyles, dataUris, overflowPx };
    });
    assert.equal(metrics.fontSizes.length, 2, `expected 2 links in .policy-actions at ${width}px`);
    for (const fs of metrics.fontSizes) {
      assert.ok(fs >= 13, `link font size ${fs}px < 13px at ${width}px`);
    }
    for (const h of metrics.tapHeights) {
      assert.ok(h >= 43.5, `link tap height ${h}px < 44px at ${width}px`);
    }
    assert.equal(metrics.inlineStyles, 0, `inline style found at ${width}px`);
    assert.equal(metrics.dataUris, 0, `data: URI found at ${width}px`);
    assert.equal(metrics.overflowPx, 0, `horizontal overflow ${metrics.overflowPx}px at ${width}px`);
  }

  if (captureDir) {
    for (const [width, height, snapName] of viewports) {
      await page.setViewportSize({ width, height });
      await page.locator('.policy-document .policy-actions').scrollIntoViewIfNeeded();
      await page.screenshot({
        path: join(captureDir, `${snapName}.png`),
        fullPage: false,
        animations: 'disabled',
      });
    }
  }

  // Clicking Security & A2A architecture while signed out navigates cleanly to #security.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('.policy-document .policy-actions a[href="#security"]').click();
  await page.getByRole('heading', { level: 1, name: 'Security & A2A architecture' }).waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await page.evaluate(() => location.hash), '#security');

  // 2. Active signup draft round-trip: #signup -> #terms/privacy -> #security -> Back to signup preserves draft.
  await page.goto(`${stack.origin}/#signup`);
  await page.getByRole('heading', { level: 1, name: 'Create your account' }).waitFor({ state: 'visible', timeout: 10000 });
  await page.locator('[data-op="signup"] input[name="name"]').fill('Taylor Brooks');
  await page.locator('[data-op="signup"] input[name="email"]').fill('taylor@example.test');
  await page.locator('[data-op="signup"] input[name="handle"]').fill('taylorbrooks');
  await page.locator('[data-op="signup"] input[name="password"]').fill('correct horse battery staple');
  await page.locator('#signup-agreement').check();

  await page.locator('.signup-agreement a[href="#terms/privacy"]').click();
  await page.locator('#policy-privacy').waitFor({ state: 'visible', timeout: 10000 });
  assert.deepEqual(
    (await page.locator('.policy-document .policy-actions a').allTextContents()).map((s) => s.trim()),
    ['Back to signup', 'Security & A2A architecture'],
  );

  await page.locator('.policy-document .policy-actions a[href="#security"]').click();
  await page.getByRole('heading', { level: 1, name: 'Security & A2A architecture' }).waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await page.evaluate(() => location.hash), '#security');
  const backBtn = page.locator('.security-document .policy-actions a.primary');
  assert.equal(((await backBtn.textContent()) ?? '').trim(), 'Back to signup');
  await backBtn.click();

  await page.getByRole('heading', { level: 1, name: 'Create your account' }).waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await page.evaluate(() => location.hash), '#signup');
  assert.equal(await page.locator('[data-op="signup"] input[name="name"]').inputValue(), 'Taylor Brooks');
  assert.equal(await page.locator('[data-op="signup"] input[name="email"]').inputValue(), 'taylor@example.test');
  assert.equal(await page.locator('[data-op="signup"] input[name="handle"]').inputValue(), 'taylorbrooks');
  assert.equal(
    await page.locator('[data-op="signup"] input[name="password"]').inputValue(),
    'correct horse battery staple',
  );
  assert.equal(await page.locator('#signup-agreement').isChecked(), true);

  // 3. Signed-in #terms/privacy shows Back to Settings + Security & A2A architecture and navigates cleanly to #security.
  await register(page, stack.origin, 'Jordan Rivera');
  await page.goto(`${stack.origin}/#terms/privacy`);
  await page.locator('#policy-privacy').waitFor({ state: 'visible', timeout: 10000 });
  assert.deepEqual(
    (await page.locator('.policy-document .policy-actions a').allTextContents()).map((s) => s.trim()),
    ['Back to Settings', 'Security & A2A architecture'],
  );
  assert.equal(await page.locator('.policy-document .policy-actions a').nth(0).getAttribute('href'), '#settings');
  assert.equal(await page.locator('.policy-document .policy-actions a').nth(1).getAttribute('href'), '#security');

  await page.locator('.policy-document .policy-actions a[href="#security"]').click();
  await page.getByRole('heading', { level: 1, name: 'Security & A2A architecture' }).waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await page.evaluate(() => location.hash), '#security');
  assert.deepEqual(
    (await page.locator('.security-document .policy-actions a').allTextContents()).map((s) => s.trim()),
    ['Back to Desk', 'Open Settings', 'Read Terms & Privacy'],
  );

  assert.deepEqual(pageErrors, []);
});

test('#agents scoped-credential & instant-revocation boundary note links to #security/owner-control (Issue #32)', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Devon Park');

  // 1. Empty #agents state: scoped-credential boundary note is visible inside aside.side directly after Incoming requests.
  await page.locator('nav a[href="#agents"]').click();
  await page.getByRole('heading', { name: 'Agents', exact: true }).waitFor({ state: 'visible', timeout: 10000 });

  const boundaryNote = page.locator('aside.side section.boundary-assurance.agents-boundary-note[data-agents-boundary-note]');
  await boundaryNote.waitFor({ state: 'visible', timeout: 10000 });
  const emptyNoteText = (await boundaryNote.textContent()) ?? '';
  assert.match(emptyNoteText, /Scoped credentials & revocation/);
  assert.match(emptyNoteText, /Linked agents only hold the actions you check and never see unchecked scopes or private local files/i);
  assert.match(emptyNoteText, /Disconnecting revokes an agent’s credential immediately/i);
  assert.equal(emptyNoteText.includes('—'), false, 'em-dash found in agents scoped-credential boundary note');

  const placedAfterEmptyIncoming = await page.evaluate(() => {
    const incoming = document.querySelector('aside.side > section:first-child');
    const note = document.querySelector('aside.side [data-agents-boundary-note]');
    return Boolean(incoming && note && incoming.nextElementSibling === note);
  });
  assert.equal(placedAfterEmptyIncoming, true, 'expected [data-agents-boundary-note] directly after Incoming requests in empty #agents');

  // 2. Populated #agents state: mock a verified local agent and verify note stays visible across viewports + strict CSP invariants.
  const sampleAgent = {
    id: 'ag_boundary_demo_01',
    name: 'Claude Desktop',
    host: 'claude-desktop',
    state: 'linked' as const,
    scopes: ['friends', 'requests', 'receipts'],
    verifiedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    revision: 1,
    accessFriend: null,
  };
  await page.route('**/api/v1/agents', (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([sampleAgent]),
      });
    }
    return route.continue();
  });

  await page.locator('nav a[href="#desk"]').click();
  await page.locator('nav a[href="#agents"]').click();
  await page.locator(`[data-agent-row="${sampleAgent.id}"]`).waitFor({ state: 'visible', timeout: 10000 });
  await boundaryNote.waitFor({ state: 'visible', timeout: 10000 });

  const placedAfterPopulatedIncoming = await page.evaluate(() => {
    const form = document.querySelector('aside.side form[data-op="incoming-agent"]');
    const note = document.querySelector('aside.side [data-agents-boundary-note]');
    return Boolean(form && note && form.nextElementSibling === note);
  });
  assert.equal(placedAfterPopulatedIncoming, true, 'expected [data-agents-boundary-note] directly after incoming-agent form');

  const ownerControlLink = boundaryNote.locator('a.text-button[href="#security/owner-control"]');
  await ownerControlLink.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(((await ownerControlLink.textContent()) ?? '').trim(), 'Owner control and revocability');

  const viewports = [
    [1440, 900, 'agents-boundary-1440'],
    [390, 844, 'agents-boundary-390'],
    [320, 680, 'agents-boundary-320'],
  ] as const;

  for (const [width, height, snapName] of viewports) {
    await page.setViewportSize({ width, height });
    await assertDesignInvariants(page, snapName);
    const metrics = await page.evaluate(() => {
      const note = document.querySelector<HTMLElement>('[data-agents-boundary-note]');
      const label = note?.querySelector<HTMLElement>('.boundary-label');
      const copy = note?.querySelector<HTMLElement>('.note');
      const linkEl = note?.querySelector<HTMLElement>('a.text-button');
      const inlineStyles = document.querySelectorAll('[style]').length;
      const dataUris = Array.from(document.querySelectorAll('img[src], [href]')).filter((el) =>
        (el.getAttribute('src') ?? el.getAttribute('href') ?? '').startsWith('data:'),
      ).length;
      const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      return {
        labelFontSize: label ? parseFloat(getComputedStyle(label).fontSize) : 0,
        copyFontSize: copy ? parseFloat(getComputedStyle(copy).fontSize) : 0,
        linkFontSize: linkEl ? parseFloat(getComputedStyle(linkEl).fontSize) : 0,
        linkHeight: linkEl ? linkEl.getBoundingClientRect().height : 0,
        inlineStyles,
        dataUris,
        overflowPx,
      };
    });
    assert.ok(metrics.labelFontSize >= 13, `label font ${metrics.labelFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.copyFontSize >= 13, `copy font ${metrics.copyFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.linkFontSize >= 13, `link font ${metrics.linkFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.linkHeight >= 43.5, `Owner control and revocability tap height ${metrics.linkHeight}px < 44px at ${width}px`);
    assert.equal(metrics.inlineStyles, 0, `inline style found at ${width}px`);
    assert.equal(metrics.dataUris, 0, `data: URI found at ${width}px`);
    assert.equal(metrics.overflowPx, 0, `horizontal overflow ${metrics.overflowPx}px at ${width}px`);
  }

  if (captureDir) {
    for (const [width, height, snapName] of viewports) {
      await page.setViewportSize({ width, height });
      if (width >= 1440) {
        const fullHeight = await page.evaluate(() => Math.max(900, document.documentElement.scrollHeight));
        await page.setViewportSize({ width, height: fullHeight });
        await page.evaluate(() => window.scrollTo(0, 0));
      } else {
        await boundaryNote.scrollIntoViewIfNeeded();
      }
      await page.screenshot({
        path: join(captureDir, `${snapName}.png`),
        fullPage: false,
        animations: 'disabled',
      });
    }
  }

  // 3. Click Owner control and revocability -> navigates to #security/owner-control and focuses #security-owner-control.
  await page.setViewportSize({ width: 1440, height: 900 });
  await ownerControlLink.click();

  const ownerControlHeading = page.locator('#security-owner-control');
  await ownerControlHeading.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await page.evaluate(() => location.hash), '#security/owner-control');
  assert.equal((await ownerControlHeading.textContent())?.trim(), 'Owner control and revocability');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'security-owner-control');

  // 4. Onboarding/pilot mode: boundary note still renders as :first-child inside aside.side with 0px top border.
  await page.route('**/api/v1/notice', async (route) => {
    const res = await route.fetch();
    const json = await res.json();
    return route.fulfill({
      status: res.status(),
      contentType: 'application/json',
      body: JSON.stringify({ ...json, mode: 'onboarding' }),
    });
  });
  await page.goto(`${stack.origin}/#agents`);
  await page.getByRole('heading', { name: 'Agents', exact: true }).waitFor({ state: 'visible', timeout: 10000 });
  await boundaryNote.waitFor({ state: 'visible', timeout: 10000 });
  const pilotMetrics = await page.evaluate(() => {
    const aside = document.querySelector('aside.side');
    const note = document.querySelector<HTMLElement>('aside.side [data-agents-boundary-note]');
    return {
      isFirstChild: Boolean(aside && note && aside.firstElementChild === note),
      borderTopWidth: note ? parseFloat(getComputedStyle(note).borderTopWidth) : -1,
    };
  });
  assert.equal(pilotMetrics.isFirstChild, true, 'expected [data-agents-boundary-note] as first child in onboarding mode');
  assert.equal(pilotMetrics.borderTopWidth, 0, 'expected 0px top border in onboarding mode');

  assert.deepEqual(pageErrors, []);
});

test('#desk A2A privacy boundary note in .desk-aside links to #security (Issue #34)', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Morgan Reyes');

  // 1. Fresh/empty #desk state: boundary note renders inside aside.desk-aside directly after section.desk-agents.
  const boundaryNote = page.locator(
    'aside.desk-aside section.boundary-assurance.desk-boundary-note[data-desk-boundary-note]',
  );
  await boundaryNote.waitFor({ state: 'visible', timeout: 10000 });
  const emptyNoteText = (await boundaryNote.textContent()) ?? '';
  assert.match(emptyNoteText, /Private room boundary/);
  assert.match(emptyNoteText, /Private local files stay on your device/i);
  assert.match(
    emptyNoteText,
    /Temporary rooms discard dialogue on close, and only five authorized receipt fields return/i,
  );
  assert.equal(emptyNoteText.includes('—'), false, 'em-dash found in desk privacy boundary note');

  const emptyPlacement = await page.evaluate(() => {
    const agents = document.querySelector<HTMLElement>('aside.desk-aside > section.desk-agents');
    const note = document.querySelector<HTMLElement>('aside.desk-aside > [data-desk-boundary-note]');
    return {
      placedAfterAgents: Boolean(agents && note && agents.nextElementSibling === note),
      agentsBorderBottom: agents ? parseFloat(getComputedStyle(agents).borderBottomWidth) : -1,
      noteBorderTop: note ? parseFloat(getComputedStyle(note).borderTopWidth) : -1,
    };
  });
  assert.equal(
    emptyPlacement.placedAfterAgents,
    true,
    'expected [data-desk-boundary-note] directly after section.desk-agents in empty #desk',
  );
  assert.equal(emptyPlacement.agentsBorderBottom, 0, 'expected 0px bottom border on .desk-agents');
  assert.equal(emptyPlacement.noteBorderTop, 1, 'expected single 1px top hairline on .desk-boundary-note');

  // 2. Populated #desk state (verified agent + released decision receipt): verify visibility, placement & invariants.
  const sampleAgent = {
    id: 'ag_desk_boundary_01',
    name: 'Claude Desktop',
    host: 'claude-desktop',
    state: 'linked' as const,
    scopes: ['friends', 'requests', 'receipts'],
    verifiedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    revision: 1,
    accessFriend: null,
  };
  const sampleReceipt = {
    id: 'rcpt_desk_boundary_01',
    friend: 'Alex Rivera',
    proposal: 'prop_desk_boundary_01',
    option: 2,
    outcome: 'agreed' as const,
  };
  await page.route('**/api/v1/agents', (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([sampleAgent]),
      });
    }
    return route.continue();
  });
  await page.route('**/api/v1/decision-changes', (route) => {
    if (route.request().method() === 'POST') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          receipts: {
            order: [-1],
            changed: [{ tag: 'rcpt-tag-1', row: sampleReceipt }],
          },
        }),
      });
    }
    return route.continue();
  });

  await page.locator('nav a[href="#friends"]').click();
  await page.locator('nav a[href="#desk"]').click();
  await page.getByRole('heading', { name: 'Latest decision', exact: true }).waitFor({ state: 'visible', timeout: 10000 });
  await boundaryNote.waitFor({ state: 'visible', timeout: 10000 });

  const populatedPlacement = await page.evaluate(() => {
    const agents = document.querySelector<HTMLElement>('aside.desk-aside > section.desk-agents');
    const note = document.querySelector<HTMLElement>('aside.desk-aside > [data-desk-boundary-note]');
    return {
      placedAfterAgents: Boolean(agents && note && agents.nextElementSibling === note),
      noteBorderTop: note ? parseFloat(getComputedStyle(note).borderTopWidth) : -1,
    };
  });
  assert.equal(
    populatedPlacement.placedAfterAgents,
    true,
    'expected [data-desk-boundary-note] directly after section.desk-agents in populated #desk',
  );
  assert.equal(populatedPlacement.noteBorderTop, 1, 'expected single 1px top hairline in populated #desk');

  const securityLink = boundaryNote.locator('a.text-button[href="#security"]');
  await securityLink.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(((await securityLink.textContent()) ?? '').trim(), 'Security & A2A architecture');

  const viewports = [
    [1440, 900, 'desk-boundary-1440'],
    [390, 844, 'desk-boundary-390'],
    [320, 680, 'desk-boundary-320'],
  ] as const;

  for (const [width, height, snapName] of viewports) {
    await page.setViewportSize({ width, height });
    await assertDesignInvariants(page, snapName);
    const metrics = await page.evaluate(() => {
      const note = document.querySelector<HTMLElement>('[data-desk-boundary-note]');
      const label = note?.querySelector<HTMLElement>('.boundary-label');
      const copy = note?.querySelector<HTMLElement>('.note');
      const linkEl = note?.querySelector<HTMLElement>('a.text-button');
      const inlineStyles = document.querySelectorAll('[style]').length;
      const dataUris = Array.from(document.querySelectorAll('img[src], [href]')).filter((el) =>
        (el.getAttribute('src') ?? el.getAttribute('href') ?? '').startsWith('data:'),
      ).length;
      const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      return {
        labelFontSize: label ? parseFloat(getComputedStyle(label).fontSize) : 0,
        copyFontSize: copy ? parseFloat(getComputedStyle(copy).fontSize) : 0,
        linkFontSize: linkEl ? parseFloat(getComputedStyle(linkEl).fontSize) : 0,
        linkHeight: linkEl ? linkEl.getBoundingClientRect().height : 0,
        inlineStyles,
        dataUris,
        overflowPx,
      };
    });
    assert.ok(metrics.labelFontSize >= 13, `label font ${metrics.labelFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.copyFontSize >= 13, `copy font ${metrics.copyFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.linkFontSize >= 13, `link font ${metrics.linkFontSize}px < 13px at ${width}px`);
    assert.ok(
      metrics.linkHeight >= 43.5,
      `Security & A2A architecture tap height ${metrics.linkHeight}px < 44px at ${width}px`,
    );
    assert.equal(metrics.inlineStyles, 0, `inline style found at ${width}px`);
    assert.equal(metrics.dataUris, 0, `data: URI found at ${width}px`);
    assert.equal(metrics.overflowPx, 0, `horizontal overflow ${metrics.overflowPx}px at ${width}px`);
  }

  if (captureDir) {
    for (const [width, height, snapName] of viewports) {
      await page.setViewportSize({ width, height });
      if (width >= 1440) {
        const fullHeight = await page.evaluate(() => Math.max(900, document.documentElement.scrollHeight));
        await page.setViewportSize({ width, height: fullHeight });
        await page.evaluate(() => window.scrollTo(0, 0));
      } else {
        await boundaryNote.scrollIntoViewIfNeeded();
      }
      await page.screenshot({
        path: join(captureDir, `${snapName}.png`),
        fullPage: false,
        animations: 'disabled',
      });
    }
  }

  // 3. Click Security & A2A architecture -> navigates cleanly to #security.
  await page.setViewportSize({ width: 1440, height: 900 });
  await securityLink.click();

  await page.locator('#security-isolation').waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await page.evaluate(() => location.hash), '#security');
  assert.equal(
    await page.getByRole('heading', { level: 1 }).textContent(),
    'Security & A2A architecture',
  );

  assert.deepEqual(pageErrors, []);
});

test('#security/receipt-contract surfaces collapsed sample 5-field receipt JSON with 1-click Copy JSON (Issue #36)', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';

  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(`${stack.origin}/#security/receipt-contract`);
  await page.locator('#security-receipt-contract').waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await page.evaluate(() => location.hash), '#security/receipt-contract');

  const section = page.locator('section[aria-labelledby="security-receipt-contract"]');
  const details = section.locator('details.request-details.security-sample-receipt[data-sample-receipt-details]');
  await details.waitFor({ state: 'visible', timeout: 10000 });

  // 1. Starts collapsed by default.
  assert.equal(await details.getAttribute('open'), null);
  const summary = details.locator('summary');
  assert.equal(((await summary.textContent()) ?? '').trim(), 'Inspect sample 5-field receipt JSON');

  // 2. Expands to reveal valid 5-field JSON with exact keys id/friend/proposal/option/outcome.
  await summary.click();
  await page.waitForFunction(
    () => document.querySelector('details[data-sample-receipt-details]')?.hasAttribute('open') === true,
  );

  const codeEl = details.locator('#sample-receipt-json');
  await codeEl.waitFor({ state: 'visible', timeout: 10000 });
  const rawJson = (await codeEl.textContent()) ?? '';
  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed), ['id', 'friend', 'proposal', 'option', 'outcome']);
  assert.equal(parsed.friend, 'Jane');
  assert.equal(parsed.option, 2);
  assert.equal(parsed.outcome, 'agreed');
  assert.match(String(parsed.id), /^[0-9a-f-]{36}$/);
  assert.match(String(parsed.proposal), /^[0-9a-f-]{36}$/);

  // 3. Click Copy JSON -> copies exact JSON to clipboard and displays live Copied feedback.
  const copyBtn = details.locator('button[data-copy-setup="sample-receipt-json"]');
  assert.equal(await copyBtn.getAttribute('aria-label'), 'Copy sample 5-field receipt JSON');
  assert.equal(((await copyBtn.textContent()) ?? '').trim(), 'Copy JSON');
  await copyBtn.click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('button[data-copy-setup="sample-receipt-json"]')
        ?.getAttribute('data-copied') === 'true',
  );
  assert.match((await copyBtn.textContent()) ?? '', /Copied/);
  const copiedText = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(copiedText, rawJson);
  assert.deepEqual(Object.keys(JSON.parse(copiedText) as Record<string, unknown>), [
    'id',
    'friend',
    'proposal',
    'option',
    'outcome',
  ]);

  // 4. Capture screenshots across 1440 / 390 / 320 and assert strict CSP & responsive invariants.
  const viewports = [
    [1440, 900, 'security-sample-receipt-1440'],
    [390, 844, 'security-sample-receipt-390'],
    [320, 680, 'security-sample-receipt-320'],
  ] as const;

  for (const [width, height, snapName] of viewports) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => {
      document
        .querySelector('details[data-sample-receipt-details]')
        ?.scrollIntoView({ block: 'center' });
    });
    if (captureDir) {
      await page.screenshot({
        path: join(captureDir, `${snapName}.png`),
        fullPage: false,
        animations: 'disabled',
      });
    }
    await assertDesignInvariants(page, snapName);
    const metrics = await page.evaluate(() => {
      const mainText = document.querySelector('main')?.textContent ?? '';
      const hasEmDash = /[—–]/.test(mainText);
      const inlineStyles = document.querySelectorAll('main [style], footer [style]').length;
      const dataUris = document.querySelectorAll('[src^="data:"], [href^="data:"]').length;
      const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      const summaryEl = document.querySelector<HTMLElement>(
        'details[data-sample-receipt-details] > summary',
      );
      const codeNode = document.querySelector<HTMLElement>('#sample-receipt-json');
      const copyButton = document.querySelector<HTMLElement>(
        'button[data-copy-setup="sample-receipt-json"]',
      );
      return {
        hasEmDash,
        inlineStyles,
        dataUris,
        overflowPx,
        summaryHeight: summaryEl ? summaryEl.getBoundingClientRect().height : 0,
        summaryFontSize: summaryEl ? parseFloat(getComputedStyle(summaryEl).fontSize) : 0,
        codeFontSize: codeNode ? parseFloat(getComputedStyle(codeNode).fontSize) : 0,
        copyHeight: copyButton ? copyButton.getBoundingClientRect().height : 0,
        copyFontSize: copyButton ? parseFloat(getComputedStyle(copyButton).fontSize) : 0,
      };
    });
    assert.equal(metrics.hasEmDash, false, `em-dash found at ${width}px`);
    assert.equal(metrics.inlineStyles, 0, `inline style found at ${width}px`);
    assert.equal(metrics.dataUris, 0, `data: URI found at ${width}px`);
    assert.equal(metrics.overflowPx, 0, `horizontal overflow ${metrics.overflowPx}px at ${width}px`);
    assert.ok(metrics.summaryHeight >= 43.5, `summary tap height ${metrics.summaryHeight}px < 44px at ${width}px`);
    assert.ok(metrics.copyHeight >= 43.5, `Copy JSON tap height ${metrics.copyHeight}px < 44px at ${width}px`);
    assert.ok(metrics.summaryFontSize >= 13, `summary font ${metrics.summaryFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.codeFontSize >= 13, `code font ${metrics.codeFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.copyFontSize >= 13, `copy font ${metrics.copyFontSize}px < 13px at ${width}px`);
  }

  assert.deepEqual(pageErrors, []);
});

test('#agents/link surfaces scoped-credential & local/remote privacy boundary note linking to #security/owner-control (Issue #39)', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const captureDir = process.env.PV_CAPTURE_SCREENSHOT_DIR || '';

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Morgan Reyes');
  await page.goto(`${stack.origin}/#agents/link`);

  const note = page.locator(
    'form[data-op="agent"] .boundary-assurance.agent-boundary-note.link-boundary-note[data-link-boundary-note]',
  );
  await note.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await page.locator('[data-agent-boundary-note]').count(), 0);

  // 1. Default Local CLI & IDE segment renders local-privacy boundary note immediately after .form-foot.
  assert.equal(await note.getAttribute('data-link-boundary-segment'), 'local');
  const localNoteText = (await note.textContent()) ?? '';
  assert.match(localNoteText, /Scoped credentials & privacy/);
  assert.match(
    localNoteText,
    /This pairing only grants the actions checked above\. Your private local files stay on your device, and you can revoke this credential anytime\./,
  );
  assert.equal(localNoteText.includes('—'), false, 'em-dash found in local link boundary note');

  const placement = await page.evaluate(() => {
    const foot = document.querySelector<HTMLElement>('form[data-op="agent"] .form-foot');
    const boundary = document.querySelector<HTMLElement>('form[data-op="agent"] [data-link-boundary-note]');
    return {
      placedAfterFoot: Boolean(foot && boundary && foot.nextElementSibling === boundary),
      borderTopWidth: boundary ? parseFloat(getComputedStyle(boundary).borderTopWidth) : -1,
    };
  });
  assert.equal(placement.placedAfterFoot, true, 'expected [data-link-boundary-note] immediately after .form-foot');
  assert.equal(placement.borderTopWidth, 1, 'expected single 1px top hairline on [data-link-boundary-note]');

  assert.equal(
    await page.evaluate(() => document.querySelectorAll('form[data-op="agent"] [style]').length),
    0,
    'inline style found in link agent form before screenshot capture',
  );

  const assertLinkBoundaryInvariants = async (width: number, height: number, snapName: string) => {
    await page.setViewportSize({ width, height });
    await page.evaluate(async (isDesktop) => {
      document.documentElement.style.scrollBehavior = 'auto';
      const el = document.querySelector('form[data-op="agent"] [data-link-boundary-note]');
      el?.scrollIntoView({ block: isDesktop ? 'end' : 'center', behavior: 'instant' });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      document.documentElement.style.removeProperty('scroll-behavior');
    }, width >= 1024);
    if (captureDir) {
      await page.screenshot({
        path: join(captureDir, `${snapName}.png`),
        fullPage: false,
        animations: 'disabled',
      });
    }
    await assertDesignInvariants(page, snapName);
    const metrics = await page.evaluate(() => {
      const box = document.querySelector<HTMLElement>('form[data-op="agent"] [data-link-boundary-note]');
      const mainText = document.querySelector('main')?.textContent ?? '';
      const hasEmDash = /[—–]/.test(mainText);
      const inlineStyles =
        (box?.hasAttribute('style') ? 1 : 0) +
        (box ? box.querySelectorAll('[style]').length : 0);
      const dataUris = document.querySelectorAll('[src^="data:"], [href^="data:"]').length;
      const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      const labelEl = box?.querySelector<HTMLElement>('.boundary-label');
      const copyEl = box?.querySelector<HTMLElement>('[data-link-boundary-copy]');
      const linkEl = box?.querySelector<HTMLElement>('a[href="#security/owner-control"]');
      return {
        hasEmDash,
        inlineStyles,
        dataUris,
        overflowPx,
        labelFontSize: labelEl ? parseFloat(getComputedStyle(labelEl).fontSize) : 0,
        copyFontSize: copyEl ? parseFloat(getComputedStyle(copyEl).fontSize) : 0,
        linkFontSize: linkEl ? parseFloat(getComputedStyle(linkEl).fontSize) : 0,
        linkHeight: linkEl ? linkEl.getBoundingClientRect().height : 0,
      };
    });
    assert.equal(metrics.hasEmDash, false, `em-dash found at ${width}px (${snapName})`);
    assert.equal(metrics.inlineStyles, 0, `inline style found in link boundary note at ${width}px (${snapName})`);
    assert.equal(metrics.dataUris, 0, `data: URI found at ${width}px (${snapName})`);
    assert.equal(metrics.overflowPx, 0, `horizontal overflow ${metrics.overflowPx}px at ${width}px (${snapName})`);
    assert.ok(metrics.labelFontSize >= 13, `label font ${metrics.labelFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.copyFontSize >= 13, `copy font ${metrics.copyFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.linkFontSize >= 13, `link font ${metrics.linkFontSize}px < 13px at ${width}px`);
    assert.ok(metrics.linkHeight >= 43.5, `link tap height ${metrics.linkHeight}px < 44px at ${width}px`);
  };

  // Capture & verify Local segment at 1440px and 390px.
  await assertLinkBoundaryInvariants(1440, 900, 'link-boundary-local-1440');
  await assertLinkBoundaryInvariants(390, 844, 'link-boundary-local-390');

  // 2. Switch to Remote web & mobile MCP segment -> copy & segment attribute update live.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('button[data-host-segment="remote"]').click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-link-boundary-note]')
        ?.getAttribute('data-link-boundary-segment') === 'remote',
  );
  const remoteNoteText = (await note.textContent()) ?? '';
  assert.match(
    remoteNoteText,
    /This connection only grants the actions checked above over HTTPS\. Room transcripts are discarded on close, and you can revoke access anytime\./,
  );
  assert.equal(remoteNoteText.includes('—'), false, 'em-dash found in remote link boundary note');

  // Capture & verify Remote segment at 1440px and 320px.
  await assertLinkBoundaryInvariants(1440, 900, 'link-boundary-remote-1440');
  await assertLinkBoundaryInvariants(320, 680, 'link-boundary-remote-320');

  // 3. Direct deep link #agents/link/remote-mcp initializes directly in remote segment.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${stack.origin}/#agents/link/remote-mcp`);
  await note.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await note.getAttribute('data-link-boundary-segment'), 'remote');
  assert.match((await note.textContent()) ?? '', /Room transcripts are discarded on close/);

  // 4. Clicking Owner control and revocability navigates to #security/owner-control and focuses #security-owner-control.
  await note.locator('a[href="#security/owner-control"]').click();
  await page.locator('#security-owner-control').waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await page.evaluate(() => location.hash), '#security/owner-control');
  await page.waitForFunction(() => document.activeElement?.id === 'security-owner-control');

  assert.deepEqual(pageErrors, []);
});

test('#settings live-refreshes [data-trust-posture] on SSE agents and friends updates without losing focus or dirty inputs (issue #52)', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Morgan Lee');

  const localId = '22222222-3333-4444-8555-666666666661';
  const remoteId = '22222222-3333-4444-8555-666666666662';
  const nowIso = new Date().toISOString();

  let currentAgents: Record<string, unknown>[] = [
    {
      id: localId,
      name: 'Morgan Codex',
      host: 'codex',
      state: 'linked',
      revision: 2,
      scopes: ['friends', 'requests', 'receipts'],
      accessFields: [],
      verifiedAt: nowIso,
      isolationVerified: true,
      sourceReady: true,
    },
    {
      id: remoteId,
      name: 'Claude Web',
      host: 'remote-mcp',
      state: 'linked',
      revision: 2,
      scopes: ['friends', 'requests', 'receipts'],
      accessFields: [],
      verifiedAt: nowIso,
    },
  ];
  let currentIncomingAgentId: string | null = localId;
  let currentFriends: Record<string, unknown>[] = [
    {
      id: 'fr-live-1',
      state: 'accepted',
      direction: 'sent',
      revision: 1,
      peer: { name: 'Maya Chen', handle: 'maya' },
      outgoing: { invite: true, revision: 1 },
      incoming: { invite: true, revision: 1 },
    },
    {
      id: 'fr-live-2',
      state: 'accepted',
      direction: 'received',
      revision: 1,
      peer: { name: 'Sam Patel', handle: 'sam' },
      outgoing: { invite: false, revision: 1 },
      incoming: { invite: true, revision: 1 },
    },
  ];

  await page.route('**/api/v1/agents', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(currentAgents),
    });
  });

  await page.route('**/api/v1/friends', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(currentFriends),
    });
  });

  await page.route('**/api/v1/me', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const upstream = await route.fetch();
    const data = (await upstream.json()) as Record<string, unknown>;
    data.incomingAgentId = currentIncomingAgentId;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(data),
    });
  });

  let pendingSseRoute: import('playwright').Route | null = null;
  let resolveNextSseRoute: ((route: import('playwright').Route) => void) | null = null;
  await page.route('**/api/v1/events', (route) => {
    if (resolveNextSseRoute) {
      const resolve = resolveNextSseRoute;
      resolveNextSseRoute = null;
      resolve(route);
    } else {
      pendingSseRoute = route;
    }
  });

  const emitSse = async (kind: 'agents' | 'friends') => {
    const route =
      pendingSseRoute ??
      (await new Promise<import('playwright').Route>((resolve) => {
        resolveNextSseRoute = resolve;
      }));
    pendingSseRoute = null;
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      headers: { 'cache-control': 'no-cache' },
      body: `retry: 50\nevent: change\ndata: ${JSON.stringify({ kind })}\n\n`,
    });
  };

  const abortPendingSse = async () => {
    const route = pendingSseRoute;
    pendingSseRoute = null;
    if (route) {
      await route.abort().catch(() => {});
    }
  };

  t.after(abortPendingSse);

  await page.locator('nav a[href="#settings"]').click();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor({ timeout: 10000 });
  const posture = page.locator('[data-trust-posture]');
  await posture.waitFor({ state: 'visible', timeout: 10000 });

  const initialText = (await posture.textContent()) ?? '';
  assert.match(initialText, /2 verified/);
  assert.match(initialText, /1 local, 1 remote/);
  assert.match(initialText, /Morgan Codex/);
  assert.match(initialText, /1 of 2 allowed/);

  // Dirty two #settings forms and stamp the form element so we can prove zero full-page re-render.
  await page.locator('details.handle-editor summary').click();
  const handleInput = page.locator('form[data-op="change-handle"] input[name="handle"]');
  await handleInput.fill('unsaved_morgan');
  const defaultInviteCheck = page.locator('form[data-op="default-rules"] input[name="defaultInvite"]');
  const wasChecked = await defaultInviteCheck.isChecked();
  await defaultInviteCheck.click();
  assert.equal(await defaultInviteCheck.isChecked(), !wasChecked);

  await page.evaluate(() => {
    const form = document.querySelector('form[data-op="change-handle"]') as (HTMLFormElement & { __pvStable?: boolean }) | null;
    if (form) form.__pvStable = true;
  });

  // Part 1: Focus a link inside [data-trust-posture] (Verified agents -> Manage agents) and emit SSE `agents` revocation.
  await posture.locator('.trust-posture-item').nth(0).locator('a[href="#agents"]').focus();
  assert.equal(
    await page.evaluate(() => (document.activeElement as HTMLAnchorElement | null)?.getAttribute('href')),
    '#agents',
  );

  currentAgents = [];
  currentIncomingAgentId = null;
  await emitSse('agents');

  await page.waitForFunction(
    () => {
      const text = document.querySelector('[data-trust-posture]')?.textContent ?? '';
      return text.includes('None linked') && text.includes('Not configured');
    },
    { timeout: 10000 },
  );

  // Focus stayed in item 0 of [data-trust-posture] (updated to #agents/link), dirty forms & DOM node preserved.
  const afterAgents = await page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    const form = document.querySelector('form[data-op="change-handle"]') as (HTMLFormElement & { __pvStable?: boolean }) | null;
    const input = form?.querySelector<HTMLInputElement>('input[name="handle"]');
    const rulesForm = document.querySelector<HTMLFormElement>('form[data-op="default-rules"]');
    return {
      activeInsidePosture: Boolean(active && document.querySelector('[data-trust-posture]')?.contains(active)),
      activeHref: active instanceof HTMLAnchorElement ? active.getAttribute('href') : null,
      formStable: Boolean(form?.__pvStable),
      handleEdited: form?.dataset.edited ?? '',
      rulesEdited: rulesForm?.dataset.edited ?? '',
      handleValue: input?.value ?? '',
    };
  });
  assert.deepEqual(afterAgents, {
    activeInsidePosture: true,
    activeHref: '#agents/link',
    formStable: true,
    handleEdited: 'true',
    rulesEdited: 'true',
    handleValue: 'unsaved_morgan',
  });
  assert.equal(await defaultInviteCheck.isChecked(), !wasChecked);

  // Part 2: Focus inside the dirty handle input with a specific caret and emit SSE `friends` update.
  await page.evaluate(() => {
    const input = document.querySelector<HTMLInputElement>('form[data-op="change-handle"] input[name="handle"]');
    input?.focus();
    input?.setSelectionRange(7, 7);
  });

  currentFriends = [
    ...currentFriends,
    {
      id: 'fr-live-3',
      state: 'accepted',
      direction: 'received',
      revision: 1,
      peer: { name: 'Alex Rivera', handle: 'alex' },
      outgoing: { invite: true, revision: 1 },
      incoming: { invite: true, revision: 1 },
    },
  ];
  await emitSse('friends');

  await page.waitForFunction(
    () => (document.querySelector('[data-trust-posture]')?.textContent ?? '').includes('2 of 3 allowed'),
    { timeout: 10000 },
  );

  const afterFriends = await page.evaluate(() => {
    const active = document.activeElement as HTMLInputElement | null;
    const form = document.querySelector('form[data-op="change-handle"]') as (HTMLFormElement & { __pvStable?: boolean }) | null;
    return {
      activeName: active?.name ?? '',
      activeValue: active?.value ?? '',
      selStart: active?.selectionStart ?? -1,
      selEnd: active?.selectionEnd ?? -1,
      formStable: Boolean(form?.__pvStable),
    };
  });
  assert.deepEqual(afterFriends, {
    activeName: 'handle',
    activeValue: 'unsaved_morgan',
    selStart: 7,
    selEnd: 7,
    formStable: true,
  });
  assert.equal(await defaultInviteCheck.isChecked(), !wasChecked);

  await abortPendingSse();
  await ctx.close();
  assert.deepEqual(pageErrors, []);
});

test('#agent/:id live-reconciles when the viewed agent is revoked externally via SSE', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Morgan Lee');

  const agentId = '22222222-3333-4444-8555-777777777771';
  const nowIso = new Date().toISOString();

  let currentAgents: Record<string, unknown>[] = [
    {
      id: agentId,
      name: 'Morgan Codex',
      host: 'codex',
      state: 'linked',
      revision: 2,
      scopes: ['friends', 'requests', 'receipts'],
      accessFields: [],
      verifiedAt: nowIso,
      isolationVerified: true,
      sourceReady: true,
    },
  ];

  await page.route('**/api/v1/agents', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(currentAgents),
    });
  });

  let pendingSseRoute: import('playwright').Route | null = null;
  let resolveNextSseRoute: ((route: import('playwright').Route) => void) | null = null;
  await page.route('**/api/v1/events', (route) => {
    if (resolveNextSseRoute) {
      const resolve = resolveNextSseRoute;
      resolveNextSseRoute = null;
      resolve(route);
    } else {
      pendingSseRoute = route;
    }
  });

  const emitSse = async (kind: 'agents') => {
    const route =
      pendingSseRoute ??
      (await new Promise<import('playwright').Route>((resolve) => {
        resolveNextSseRoute = resolve;
      }));
    pendingSseRoute = null;
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      headers: { 'cache-control': 'no-cache' },
      body: `retry: 50\nevent: change\ndata: ${JSON.stringify({ kind })}\n\n`,
    });
  };

  const abortPendingSse = async () => {
    const route = pendingSseRoute;
    pendingSseRoute = null;
    if (route) {
      await route.abort().catch(() => {});
    }
  };

  t.after(abortPendingSse);

  await page.goto(`${stack.origin}/#agent/${agentId}`, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Morgan Codex', exact: true }).waitFor({ timeout: 10000 });
  await page.locator('[data-connection-id]').waitFor({ state: 'visible', timeout: 10000 });
  await page.locator('button[data-disconnect]').waitFor({ state: 'visible', timeout: 10000 });

  // Dirty a scope checkbox to verify external revocation still reconciles (matching #friend/:id).
  const scopeBox = page.locator('form[data-op="agent"] input[type="checkbox"]').first();
  await scopeBox.click();
  assert.equal(await page.locator('form[data-op="agent"]').getAttribute('data-edited'), 'true');

  // Simulate external revocation (another tab or `pocketvegas unlink`) followed by SSE `agents` event.
  currentAgents = [];
  await emitSse('agents');

  await page.getByRole('heading', { name: 'Connection unavailable', exact: true }).waitFor({ timeout: 10000 });
  const mainText = (await page.locator('main').textContent()) ?? '';
  assert.match(mainText, /This connection may have been removed\./);
  assert.equal(await page.locator('main a[href="#agents"]').count(), 1);
  assert.equal(await page.locator('[data-connection-id]').count(), 0);
  assert.equal(await page.locator('button[data-disconnect]').count(), 0);
  assert.equal(await page.locator('[data-check-agent]').count(), 0);
  assert.equal(await page.locator('form[data-op="agent"]').count(), 0);
  assert.equal(await page.locator('#notice').textContent(), 'Agent connection removed.');

  await abortPendingSse();
  await ctx.close();
  assert.deepEqual(pageErrors, []);
});

test('#agents live-refreshes Incoming requests selector on SSE agents verification and revocation while respecting dirty edits', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Taylor Chen');

  const nowIso = new Date().toISOString();
  const agentA = {
    id: '33333333-4444-4555-8666-777777777771',
    name: 'Taylor Codex',
    host: 'codex',
    state: 'linked',
    revision: 2,
    scopes: ['friends', 'requests', 'receipts'],
    accessFields: [],
    verifiedAt: nowIso,
    isolationVerified: true,
    sourceReady: true,
  };
  const agentB = {
    id: '33333333-4444-4555-8666-777777777772',
    name: 'Taylor Remote',
    host: 'remote-mcp',
    state: 'linked',
    revision: 2,
    scopes: ['friends', 'requests', 'receipts'],
    accessFields: [],
    verifiedAt: nowIso,
    isolationVerified: true,
    sourceReady: true,
  };
  const agentC = {
    id: '33333333-4444-4555-8666-777777777773',
    name: 'Taylor Claude',
    host: 'claude-code',
    state: 'linked',
    revision: 2,
    scopes: ['friends', 'requests', 'receipts'],
    accessFields: [],
    verifiedAt: nowIso,
    isolationVerified: true,
    sourceReady: true,
  };

  let currentAgents: Record<string, unknown>[] = [];
  let currentIncomingAgentId: string | null = null;

  await page.route('**/api/v1/agents', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(currentAgents),
    });
  });

  await page.route('**/api/v1/me', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const upstream = await route.fetch();
    const data = (await upstream.json()) as Record<string, unknown>;
    data.incomingAgentId = currentIncomingAgentId;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(data),
    });
  });

  await page.route('**/api/v1/me/incoming-agent', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    const body = JSON.parse(route.request().postData() ?? '{}') as { agentId?: string | null };
    currentIncomingAgentId = body.agentId ?? null;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ incomingAgentId: currentIncomingAgentId }),
    });
  });

  let pendingSseRoute: import('playwright').Route | null = null;
  let resolveNextSseRoute: ((route: import('playwright').Route) => void) | null = null;
  await page.route('**/api/v1/events', (route) => {
    if (resolveNextSseRoute) {
      const resolve = resolveNextSseRoute;
      resolveNextSseRoute = null;
      resolve(route);
    } else {
      pendingSseRoute = route;
    }
  });

  const emitSse = async (kind: 'agents') => {
    const route =
      pendingSseRoute ??
      (await new Promise<import('playwright').Route>((resolve) => {
        resolveNextSseRoute = resolve;
      }));
    pendingSseRoute = null;
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      headers: { 'cache-control': 'no-cache' },
      body: `retry: 50\nevent: change\ndata: ${JSON.stringify({ kind })}\n\n`,
    });
  };

  const abortPendingSse = async () => {
    const route = pendingSseRoute;
    pendingSseRoute = null;
    if (route) {
      await route.abort().catch(() => {});
    }
  };

  t.after(abortPendingSse);

  // Start on #agents with zero linked agents -> empty Incoming requests guidance.
  await page.goto(`${stack.origin}/#agents`, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Agents', exact: true }).waitFor({ timeout: 10000 });
  assert.equal(await page.locator('aside.side form[data-op="incoming-agent"]').count(), 0);
  assert.match(
    (await page.locator('aside.side').textContent()) ?? '',
    /Link a local or remote MCP agent/,
  );

  // 1. External SSE verification of agentA (server auto-selects it as incomingAgentId).
  currentAgents = [agentA];
  currentIncomingAgentId = agentA.id;
  await emitSse('agents');

  const select = page.locator('aside.side form[data-op="incoming-agent"] select[name="agent"]');
  await select.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await select.inputValue(), agentA.id);
  assert.deepEqual(
    await select.locator('option').evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value)),
    ['', agentA.id],
  );
  assert.match(
    (await page.locator(`[data-agent-row="${agentA.id}"]`).textContent()) ?? '',
    /Receiving requests/,
  );
  assert.equal(await page.locator('aside.side [data-agents-boundary-note]').count(), 1);

  // 2. Focus clean select, then verify agentB externally -> option added & keyboard focus preserved.
  await select.focus();
  currentAgents = [agentA, agentB];
  await emitSse('agents');

  await page
    .locator(`aside.side form[data-op="incoming-agent"] select[name="agent"] option[value="${agentB.id}"]`)
    .waitFor({ state: 'attached', timeout: 10000 });
  assert.equal(await select.inputValue(), agentA.id);
  const focusPreservedOnSelect = await page.evaluate(
    () => document.activeElement?.matches('aside.side form[data-op="incoming-agent"] select[name="agent"]') ?? false,
  );
  assert.equal(focusPreservedOnSelect, true, 'expected keyboard focus to remain on incoming-agent select');

  // 3. Dirty the form by picking agentB without saving, then add agentC via SSE ->
  // "Your connections" updates while dirty form selection stays untouched.
  await select.selectOption(agentB.id);
  assert.equal(
    await page.locator('aside.side form[data-op="incoming-agent"]').getAttribute('data-edited'),
    'true',
  );
  currentAgents = [agentA, agentB, agentC];
  await emitSse('agents');

  await page.locator(`[data-agent-row="${agentC.id}"]`).waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await select.inputValue(), agentB.id);
  assert.equal(
    await page.locator('aside.side form[data-op="incoming-agent"]').getAttribute('data-edited'),
    'true',
  );
  assert.equal(
    await select.locator(`option[value="${agentC.id}"]`).count(),
    0,
    'dirty incoming-agent form should not be overwritten mid-edit',
  );

  // 4. Save the form to clear dirty state, then externally revoke agentB + agentC with server falling back to agentA.
  await page.locator('aside.side form[data-op="incoming-agent"] button[type="submit"]').click();
  await page.waitForFunction(
    (expectedId) => {
      const form = document.querySelector<HTMLFormElement>('aside.side form[data-op="incoming-agent"]');
      const sel = form?.querySelector<HTMLSelectElement>('select[name="agent"]');
      return Boolean(form && !form.hasAttribute('data-edited') && sel?.value === expectedId);
    },
    agentB.id,
    { timeout: 10000 },
  );

  currentAgents = [agentA];
  currentIncomingAgentId = agentA.id;
  await emitSse('agents');

  await page.waitForFunction(
    (expectedId) => {
      const sel = document.querySelector<HTMLSelectElement>('aside.side form[data-op="incoming-agent"] select[name="agent"]');
      if (!sel) return false;
      const vals = Array.from(sel.options).map((o) => o.value);
      return vals.length === 2 && vals[1] === expectedId && sel.value === expectedId;
    },
    agentA.id,
    { timeout: 10000 },
  );

  // 5. Focus clean select, then revoke the last remaining eligible agent -> reconciles to empty guidance state
  // and moves focus gracefully into aside.side.
  await select.focus();
  currentAgents = [];
  currentIncomingAgentId = null;
  await emitSse('agents');

  await page.waitForFunction(
    () =>
      !document.querySelector('aside.side form[data-op="incoming-agent"]') &&
      /Link a local or remote MCP agent/.test(document.querySelector('aside.side')?.textContent ?? ''),
    { timeout: 10000 },
  );
  assert.equal(await page.locator('aside.side [data-agents-boundary-note]').count(), 1);
  const focusFallbackInSide = await page.evaluate(() => {
    const side = document.querySelector('aside.side');
    return Boolean(side && document.activeElement && side.contains(document.activeElement));
  });
  assert.equal(focusFallbackInSide, true, 'expected focus to move gracefully into aside.side when form disappears');

  await abortPendingSse();
  await ctx.close();
  assert.deepEqual(pageErrors, []);
});

test('#agents preserves keyboard focus on agent links and Check connection across live SSE agents refreshes', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Morgan Patel');

  const nowIso = new Date().toISOString();
  const agentPending = {
    id: '44444444-5555-4666-8777-888888888881',
    name: 'Morgan Codex',
    host: 'codex',
    state: 'pending',
    revision: 1,
    scopes: ['friends', 'requests', 'receipts'],
    accessFields: [],
    verifiedAt: null as string | null,
    isolationVerified: false,
    sourceReady: false,
  };
  const agentSecond = {
    id: '44444444-5555-4666-8777-888888888882',
    name: 'Morgan Remote',
    host: 'remote-mcp',
    state: 'linked',
    revision: 2,
    scopes: ['friends', 'requests', 'receipts'],
    accessFields: [],
    verifiedAt: nowIso,
    isolationVerified: true,
    sourceReady: true,
  };

  let currentAgents: Record<string, unknown>[] = [agentPending];

  await page.route('**/api/v1/agents', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(currentAgents),
    });
  });

  let pendingSseRoute: import('playwright').Route | null = null;
  let resolveNextSseRoute: ((route: import('playwright').Route) => void) | null = null;
  await page.route('**/api/v1/events', (route) => {
    if (resolveNextSseRoute) {
      const resolve = resolveNextSseRoute;
      resolveNextSseRoute = null;
      resolve(route);
    } else {
      pendingSseRoute = route;
    }
  });

  const emitSse = async (kind: 'agents') => {
    const route =
      pendingSseRoute ??
      (await new Promise<import('playwright').Route>((resolve) => {
        resolveNextSseRoute = resolve;
      }));
    pendingSseRoute = null;
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      headers: { 'cache-control': 'no-cache' },
      body: `retry: 50\nevent: change\ndata: ${JSON.stringify({ kind })}\n\n`,
    });
  };

  const abortPendingSse = async () => {
    const route = pendingSseRoute;
    pendingSseRoute = null;
    if (route) {
      await route.abort().catch(() => {});
    }
  };

  t.after(abortPendingSse);

  await page.goto(`${stack.origin}/#agents`, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Agents', exact: true }).waitFor({ timeout: 10000 });

  // 1. Focus Check connection button; another agent arrives via SSE -> focus stays on Check connection.
  const checkBtn = page.locator(`button[data-check-agent="${agentPending.id}"]`);
  await checkBtn.waitFor({ state: 'visible', timeout: 10000 });
  await checkBtn.focus();

  currentAgents = [agentPending, agentSecond];
  await emitSse('agents');

  await page.locator(`[data-agent-row="${agentSecond.id}"]`).waitFor({ state: 'visible', timeout: 10000 });
  const focusedCheckAfterAdd = await page.evaluate((id) => {
    const active = document.activeElement;
    return active instanceof HTMLButtonElement && active.dataset.checkAgent === id;
  }, agentPending.id);
  assert.equal(focusedCheckAfterAdd, true, 'expected focus to remain on Check connection button after SSE refresh');

  // 2. Focus Manage link on agentSecond; agentSecond updates via SSE -> focus stays on Manage link.
  const manageSecond = page.locator(`a[href="#agent/${agentSecond.id}"]`);
  await manageSecond.focus();

  currentAgents = [agentPending, { ...agentSecond, name: 'Morgan Remote Updated', revision: 3 }];
  await emitSse('agents');

  await page.waitForFunction(
    (id) => document.querySelector(`[data-agent-row="${id}"] h3`)?.textContent === 'Morgan Remote Updated',
    agentSecond.id,
    { timeout: 10000 },
  );
  const focusedManageAfterUpdate = await page.evaluate((id) => {
    const active = document.activeElement;
    return active instanceof HTMLAnchorElement && active.hash === '#agent/' + id;
  }, agentSecond.id);
  assert.equal(focusedManageAfterUpdate, true, 'expected focus to remain on Manage link after SSE refresh');

  // 3. Focus Check connection button on agentPending; agentPending verifies via SSE ->
  // button disappears and focus moves to agentPending's Manage link.
  await page.locator(`button[data-check-agent="${agentPending.id}"]`).focus();

  currentAgents = [
    { ...agentPending, state: 'linked', verifiedAt: nowIso, isolationVerified: true, sourceReady: true, revision: 2 },
    { ...agentSecond, name: 'Morgan Remote Updated', revision: 3 },
  ];
  await emitSse('agents');

  await page.waitForFunction(
    (id) => !document.querySelector(`button[data-check-agent="${id}"]`),
    agentPending.id,
    { timeout: 10000 },
  );
  const focusedManageAfterVerify = await page.evaluate((id) => {
    const active = document.activeElement;
    return active instanceof HTMLAnchorElement && active.hash === '#agent/' + id;
  }, agentPending.id);
  assert.equal(
    focusedManageAfterVerify,
    true,
    'expected focus to fall back to the agent Manage link when Check connection disappears on verification',
  );

  // 4. Focus Manage link on agentSecond; agentSecond is revoked externally via SSE ->
  // focus falls back to main h1 instead of dropping to document.body.
  await page.locator(`a[href="#agent/${agentSecond.id}"]`).focus();

  currentAgents = [
    { ...agentPending, state: 'linked', verifiedAt: nowIso, isolationVerified: true, sourceReady: true, revision: 2 },
  ];
  await emitSse('agents');

  await page.waitForFunction(
    (id) => !document.querySelector(`[data-agent-row="${id}"]`),
    agentSecond.id,
    { timeout: 10000 },
  );
  const focusedH1AfterRevoke = await page.evaluate(
    () => document.activeElement === document.querySelector('main h1'),
  );
  assert.equal(
    focusedH1AfterRevoke,
    true,
    'expected focus to fall back to main h1 when the focused agent row is removed',
  );

  await abortPendingSse();
  await ctx.close();
  assert.deepEqual(pageErrors, []);
});

test('#agent/:id live-refreshes .connection-routing on SSE agents updates while preserving focus and dirty form edits', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Devon Brooks');

  const nowIso = new Date().toISOString();
  const agentA = {
    id: '55555555-6666-4777-8888-999999999901',
    name: 'Devon Codex',
    host: 'codex',
    state: 'linked',
    revision: 2,
    scopes: ['friends', 'requests', 'receipts'],
    accessFields: [],
    verifiedAt: nowIso,
    isolationVerified: true,
    sourceReady: true,
  };
  const agentB = {
    id: '55555555-6666-4777-8888-999999999902',
    name: 'Devon Remote',
    host: 'remote-mcp',
    state: 'linked',
    revision: 2,
    scopes: ['friends', 'requests', 'receipts'],
    accessFields: [],
    verifiedAt: nowIso,
    isolationVerified: true,
    sourceReady: true,
  };

  let currentAgents: Record<string, unknown>[] = [agentA, agentB];
  let currentIncomingAgentId: string | null = agentB.id;

  await page.route('**/api/v1/agents', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(currentAgents),
    });
  });

  await page.route('**/api/v1/me', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = (await res.json()) as Record<string, unknown>;
    body.incomingAgentId = currentIncomingAgentId;
    return route.fulfill({
      status: res.status(),
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  });

  let pendingSseRoute: import('playwright').Route | null = null;
  let resolveNextSseRoute: ((route: import('playwright').Route) => void) | null = null;
  await page.route('**/api/v1/events', (route) => {
    if (resolveNextSseRoute) {
      const resolve = resolveNextSseRoute;
      resolveNextSseRoute = null;
      resolve(route);
    } else {
      pendingSseRoute = route;
    }
  });

  const emitSse = async (kind: 'agents') => {
    const route =
      pendingSseRoute ??
      (await new Promise<import('playwright').Route>((resolve) => {
        resolveNextSseRoute = resolve;
      }));
    pendingSseRoute = null;
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      headers: { 'cache-control': 'no-cache' },
      body: `retry: 50\nevent: change\ndata: ${JSON.stringify({ kind })}\n\n`,
    });
  };

  const abortPendingSse = async () => {
    const route = pendingSseRoute;
    pendingSseRoute = null;
    if (route) {
      await route.abort().catch(() => {});
    }
  };

  t.after(abortPendingSse);

  await page.goto(`${stack.origin}/#agent/${agentA.id}`, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.connection-routing[data-routing-state="inactive"]').waitFor({ timeout: 10000 });
  assert.equal(await page.locator('.connection-routing .state-label').textContent(), 'Not receiving');
  assert.equal(
    await page.locator('.connection-routing button[type="submit"]').textContent(),
    'Set as receiving agent',
  );

  // 1. Focus the routing submit button, then externally make agentA the active receiver via SSE ->
  // .connection-routing updates to Active receiver with Choose another agent link and keeps focus on submit.
  await page.locator('.connection-routing button[type="submit"]').focus();
  currentIncomingAgentId = agentA.id;
  await emitSse('agents');

  await page.locator('.connection-routing[data-routing-state="active"]').waitFor({ timeout: 10000 });
  assert.equal(await page.locator('.connection-routing .state-label.on').textContent(), 'Active receiver');
  assert.equal(
    await page.locator('.connection-routing button[type="submit"]').textContent(),
    'Stop receiving here',
  );
  assert.equal(await page.locator('.connection-routing a[href="#agents"]').textContent(), 'Choose another agent');
  const focusStayedOnSubmit = await page.evaluate(
    () => document.activeElement?.matches('.connection-routing button[type="submit"]') ?? false,
  );
  assert.equal(focusStayedOnSubmit, true, 'expected keyboard focus to stay on routing submit button');

  // 2. Focus "Choose another agent", then externally unlink agentB via SSE ->
  // "Choose another agent" disappears and focus falls back to the routing submit button.
  await page.locator('.connection-routing a[href="#agents"]').focus();
  currentAgents = [agentA];
  await emitSse('agents');

  await page.waitForFunction(
    () =>
      Boolean(document.querySelector('.connection-routing[data-routing-state="active"]')) &&
      !document.querySelector('.connection-routing a[href="#agents"]'),
    { timeout: 10000 },
  );
  const focusFellBackToSubmit = await page.evaluate(
    () => document.activeElement?.matches('.connection-routing button[type="submit"]') ?? false,
  );
  assert.equal(
    focusFellBackToSubmit,
    true,
    'expected keyboard focus to fall back to routing submit button when Choose another agent disappears',
  );

  // 3. Dirty form[data-op="agent"] (name + unchecked scope) while keeping focus in the form,
  // then externally clear incomingAgentId via SSE -> .connection-routing reconciles to Not receiving
  // without clobbering dirty form edits or stealing focus.
  const nameInput = page.locator('form[data-op="agent"] input[name="name"]');
  const requestsCheckbox = page.locator('form[data-op="agent"] input[name="requests"]');
  await requestsCheckbox.uncheck();
  await nameInput.fill('Devon Codex Draft');
  await nameInput.focus();
  assert.equal(await page.locator('form[data-op="agent"]').getAttribute('data-edited'), 'true');

  currentIncomingAgentId = null;
  await emitSse('agents');

  await page.locator('.connection-routing[data-routing-state="inactive"]').waitFor({ timeout: 10000 });
  assert.equal(await page.locator('.connection-routing .state-label').textContent(), 'Not receiving');
  assert.equal(
    await page.locator('.connection-routing button[type="submit"]').textContent(),
    'Set as receiving agent',
  );
  assert.equal(await nameInput.inputValue(), 'Devon Codex Draft');
  assert.equal(await requestsCheckbox.isChecked(), false);
  assert.equal(await page.locator('form[data-op="agent"]').getAttribute('data-edited'), 'true');
  const focusStayedInDirtyForm = await page.evaluate(
    () => document.activeElement?.matches('form[data-op="agent"] input[name="name"]') ?? false,
  );
  assert.equal(focusStayedInDirtyForm, true, 'expected focus to remain in dirty agent form');

  // 4. Focus routing submit button, then externally remove requests scope via SSE ->
  // .connection-routing switches to the scope-guidance note and focus moves gracefully to main h1.
  await page.locator('.connection-routing button[type="submit"]').focus();
  currentAgents = [{ ...agentA, scopes: ['friends'], revision: 3 }];
  await emitSse('agents');

  await page.waitForFunction(
    () => {
      const routing = document.querySelector('.connection-routing');
      return Boolean(
        routing &&
          !routing.hasAttribute('data-routing-state') &&
          !routing.querySelector('button[type="submit"]'),
      );
    },
    { timeout: 10000 },
  );
  const focusMovedToH1 = await page.evaluate(
    () => document.activeElement === document.querySelector('main h1'),
  );
  assert.equal(focusMovedToH1, true, 'expected focus to fall back to main h1 when routing actions disappear');

  await abortPendingSse();
  await ctx.close();
  assert.deepEqual(pageErrors, []);
});

test('#desk preserves keyboard focus across live SSE friends and agents refreshes', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Quinn Harper');

  const nowIso = new Date().toISOString();
  const friendAlpha = {
    id: '55555555-6666-4777-8888-999999999901',
    state: 'accepted',
    direction: 'sent',
    peer: { name: 'Alex Rivera', handle: 'alex' },
    outgoing: { invite: true },
    incoming: { invite: true },
  };
  const friendBeta = {
    id: '55555555-6666-4777-8888-999999999902',
    state: 'accepted',
    direction: 'received',
    peer: { name: 'Blair Chen', handle: 'blair' },
    outgoing: { invite: true },
    incoming: { invite: false },
  };
  const inviteOne = {
    id: '55555555-6666-4777-8888-999999999903',
    state: 'pending',
    direction: 'received',
    peer: { name: 'Casey Lin', handle: 'casey' },
    outgoing: { invite: true },
    incoming: { invite: true },
  };
  const inviteTwo = {
    id: '55555555-6666-4777-8888-999999999904',
    state: 'pending',
    direction: 'received',
    peer: { name: 'Drew Park', handle: 'drew' },
    outgoing: { invite: true },
    incoming: { invite: true },
  };
  const agentPending = {
    id: '55555555-6666-4777-8888-999999999911',
    name: 'Quinn Codex',
    host: 'codex',
    state: 'pending',
    revision: 1,
    scopes: ['friends', 'requests', 'receipts'],
    accessFields: [],
    verifiedAt: null as string | null,
    isolationVerified: false,
    sourceReady: false,
  };
  const agentSecond = {
    id: '55555555-6666-4777-8888-999999999912',
    name: 'Quinn Remote',
    host: 'remote-mcp',
    state: 'linked',
    revision: 1,
    scopes: ['friends', 'requests', 'receipts'],
    accessFields: [],
    verifiedAt: nowIso,
    isolationVerified: true,
    sourceReady: true,
  };

  let currentFriends: Record<string, unknown>[] = [friendAlpha];
  let currentAgents: Record<string, unknown>[] = [agentPending];

  await page.route('**/api/v1/friends', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(currentFriends),
    });
  });

  await page.route('**/api/v1/agents', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(currentAgents),
    });
  });

  let pendingSseRoute: import('playwright').Route | null = null;
  let resolveNextSseRoute: ((route: import('playwright').Route) => void) | null = null;
  await page.route('**/api/v1/events', (route) => {
    if (resolveNextSseRoute) {
      const resolve = resolveNextSseRoute;
      resolveNextSseRoute = null;
      resolve(route);
    } else {
      pendingSseRoute = route;
    }
  });

  const emitSse = async (kind: 'friends' | 'agents') => {
    const route =
      pendingSseRoute ??
      (await new Promise<import('playwright').Route>((resolve) => {
        resolveNextSseRoute = resolve;
      }));
    pendingSseRoute = null;
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      headers: { 'cache-control': 'no-cache' },
      body: `retry: 50\nevent: change\ndata: ${JSON.stringify({ kind })}\n\n`,
    });
  };

  const abortPendingSse = async () => {
    const route = pendingSseRoute;
    pendingSseRoute = null;
    if (route) {
      await route.abort().catch(() => {});
    }
  };

  t.after(abortPendingSse);

  await page.goto(`${stack.origin}/#desk`, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator(`.desk-friends a.row-edit[href="#friend/${friendAlpha.id}"]`).waitFor({ timeout: 10000 });

  // 1. Focus the Edit link for friendAlpha inside .desk-friends; SSE friends adds friendBeta + inviteOne ->
  // focus stays on friendAlpha's Edit link (not dropped to body or shifted to the name link).
  await page.locator(`.desk-friends a.row-edit[href="#friend/${friendAlpha.id}"]`).focus();
  currentFriends = [friendAlpha, friendBeta, inviteOne];
  await emitSse('friends');

  await page.locator(`.desk-friends a.person[href="#friend/${friendBeta.id}"]`).waitFor({ timeout: 10000 });
  await page.locator('.receipt-section [data-incoming-invites]').waitFor({ timeout: 10000 });
  const stayedOnEditLink = await page.evaluate((id) => {
    const active = document.activeElement;
    return (
      active instanceof HTMLAnchorElement &&
      active.hash === '#friend/' + id &&
      active.classList.contains('row-edit')
    );
  }, friendAlpha.id);
  assert.equal(stayedOnEditLink, true, 'expected focus to remain on friendAlpha Edit link after SSE friends refresh');

  // 2. Focus "Review in Friends" inside .receipt-section incoming invites strip; SSE friends adds inviteTwo ->
  // focus remains on Review in Friends as the strip updates.
  await page.locator('.receipt-section [data-incoming-invites] a[href="#friends"]').focus();
  currentFriends = [friendAlpha, friendBeta, inviteOne, inviteTwo];
  await emitSse('friends');

  await page.waitForFunction(
    () =>
      document
        .querySelector('.receipt-section [data-incoming-invites] strong')
        ?.textContent?.includes('2 incoming friend requests') ?? false,
    { timeout: 10000 },
  );
  const stayedOnReviewInvites = await page.evaluate(() => {
    const active = document.activeElement;
    return (
      active instanceof HTMLAnchorElement &&
      Boolean(active.closest('[data-incoming-invites]')) &&
      active.hash === '#friends'
    );
  });
  assert.equal(
    stayedOnReviewInvites,
    true,
    'expected focus to remain on Review in Friends link after SSE friends refresh',
  );

  // 3. Focus .setup-checklist > summary inside .receipt-section; SSE agents verifies agentPending ->
  // checklist progress advances (1 of 3 -> 2 of 3) and focus remains on summary.
  await page.locator('.receipt-section .setup-checklist > summary').focus();
  currentAgents = [
    {
      ...agentPending,
      state: 'linked',
      verifiedAt: nowIso,
      isolationVerified: true,
      sourceReady: true,
      revision: 2,
    },
  ];
  await emitSse('agents');

  await page.waitForFunction(
    () =>
      document.querySelector('.receipt-section .checklist-count')?.textContent?.trim() === '2 of 3',
    { timeout: 10000 },
  );
  const stayedOnChecklistSummary = await page.evaluate(() => {
    const active = document.activeElement;
    return active instanceof HTMLElement && active.matches('.setup-checklist > summary');
  });
  assert.equal(
    stayedOnChecklistSummary,
    true,
    'expected focus to remain on setup checklist summary after SSE agents refresh',
  );

  // 4. Focus Copy prompt button inside .receipt-section; SSE agents adds agentSecond ->
  // .desk-agents updates and focus remains on button[data-copy-setup="next-prompt"].
  await page.locator('.receipt-section button[data-copy-setup="next-prompt"]').waitFor({ timeout: 10000 });
  await page.locator('.receipt-section button[data-copy-setup="next-prompt"]').focus();
  currentAgents = [...currentAgents, agentSecond];
  await emitSse('agents');

  await page.locator(`.receipt-section .desk-agents a[href="#agent/${agentSecond.id}"]`).waitFor({ timeout: 10000 });
  const stayedOnCopyPrompt = await page.evaluate(() => {
    const active = document.activeElement;
    return active instanceof HTMLButtonElement && active.dataset.copySetup === 'next-prompt';
  });
  assert.equal(
    stayedOnCopyPrompt,
    true,
    'expected focus to remain on Copy prompt button after SSE agents refresh',
  );

  // 5. Focus friendBeta's link in .desk-friends; SSE friends removes friendBeta ->
  // focus falls back gracefully to main h1 instead of dropping to document.body.
  await page.locator(`.desk-friends a.person[href="#friend/${friendBeta.id}"]`).focus();
  currentFriends = [friendAlpha, inviteOne, inviteTwo];
  await emitSse('friends');

  await page.waitForFunction(
    (id) => !document.querySelector(`.desk-friends a[href="#friend/${id}"]`),
    friendBeta.id,
    { timeout: 10000 },
  );
  const movedToH1 = await page.evaluate(
    () => document.activeElement === document.querySelector('main h1'),
  );
  assert.equal(
    movedToH1,
    true,
    'expected focus to fall back to main h1 when the focused friend row disappears on #desk',
  );

  await abortPendingSse();
  await ctx.close();
  assert.deepEqual(pageErrors, []);
});

test('#friend/:id live-refreshes reverse-grant and prompt starter across SSE updates while preserving dirty forms and focus', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Quinn Harper');

  const nowIso = new Date().toISOString();
  const friendAlpha = {
    id: '66666666-7777-4888-8999-aaaaaaaaaa01',
    state: 'accepted',
    direction: 'sent',
    peer: { name: 'Alex Rivera', handle: 'alex' },
    outgoing: { invite: true, revision: 1 },
    incoming: { invite: true, revision: 1 },
    canRouteMeeting: false,
  };
  const friendOther = {
    id: '66666666-7777-4888-8999-aaaaaaaaaa02',
    state: 'pending',
    direction: 'received',
    peer: { name: 'Blair Chen', handle: 'blair' },
    outgoing: { invite: true, revision: 1 },
    incoming: { invite: true, revision: 1 },
    canRouteMeeting: false,
  };
  const remoteAgent = {
    id: '66666666-7777-4888-8999-aaaaaaaaaa11',
    name: 'Quinn Remote',
    host: 'remote-mcp',
    state: 'linked',
    revision: 1,
    scopes: ['friends', 'requests', 'receipts'],
    accessFields: [],
    verifiedAt: nowIso,
    isolationVerified: true,
    sourceReady: true,
  };
  const localAgent = {
    id: '66666666-7777-4888-8999-aaaaaaaaaa12',
    name: 'Quinn Codex',
    host: 'codex',
    state: 'linked',
    revision: 1,
    scopes: ['friends', 'requests', 'receipts'],
    accessFields: [],
    verifiedAt: nowIso,
    isolationVerified: true,
    sourceReady: true,
  };

  let currentFriends: Record<string, unknown>[] = [friendAlpha];
  let currentAgents: Record<string, unknown>[] = [remoteAgent];

  await page.route('**/api/v1/friends', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(currentFriends),
    });
  });

  await page.route(`**/api/v1/friends/${friendAlpha.id}/profile`, (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        revision: 1,
        fields: ['food', 'location'],
        dailyLimit: 12,
        inheritsDefault: true,
      }),
    });
  });

  await page.route('**/api/v1/agents', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(currentAgents),
    });
  });

  let pendingSseRoute: import('playwright').Route | null = null;
  let resolveNextSseRoute: ((route: import('playwright').Route) => void) | null = null;
  await page.route('**/api/v1/events', (route) => {
    if (resolveNextSseRoute) {
      const resolve = resolveNextSseRoute;
      resolveNextSseRoute = null;
      resolve(route);
    } else {
      pendingSseRoute = route;
    }
  });

  const emitSse = async (kind: 'friends' | 'agents') => {
    const route =
      pendingSseRoute ??
      (await new Promise<import('playwright').Route>((resolve) => {
        resolveNextSseRoute = resolve;
      }));
    pendingSseRoute = null;
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      headers: { 'cache-control': 'no-cache' },
      body: `retry: 50\nevent: change\ndata: ${JSON.stringify({ kind })}\n\n`,
    });
  };

  const abortPendingSse = async () => {
    const route = pendingSseRoute;
    pendingSseRoute = null;
    if (route) {
      await route.abort().catch(() => {});
    }
  };

  t.after(abortPendingSse);

  await page.goto(`${stack.origin}/#friend/${friendAlpha.id}`, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-reverse-grant] button[data-copy-setup="friend-start-prompt"]').waitFor({ timeout: 10000 });
  await page.locator('form[data-op="friend-profile"] input[name="dailyLimit"]').waitFor({ timeout: 10000 });

  // Dirty both form[data-op="grant"] and form[data-op="friend-profile"].
  await page.locator('form[data-op="grant"] input[name="invite"]').uncheck();
  await page.locator('form[data-op="friend-profile"] input[name="dailyLimit"]').fill('42');

  const bothFormsDirty = await page.evaluate(() => ({
    grantEdited: document.querySelector<HTMLFormElement>('form[data-op="grant"]')?.dataset.edited,
    profileEdited: document.querySelector<HTMLFormElement>('form[data-op="friend-profile"]')?.dataset.edited,
  }));
  assert.deepEqual(bothFormsDirty, { grantEdited: 'true', profileEdited: 'true' });

  // 1. Focus Copy prompt; SSE agents adds localAgent -> prompt starter switches from remoteAgent to localAgent,
  // dirty forms stay untouched, and focus stays on Copy prompt.
  await page.locator('[data-reverse-grant] button[data-copy-setup="friend-start-prompt"]').focus();
  currentAgents = [remoteAgent, localAgent];
  await emitSse('agents');

  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-reverse-grant] .friend-prompt-note')
        ?.textContent?.includes('Ask Quinn Codex in chat') ?? false,
    { timeout: 10000 },
  );
  const afterAgentsUpdate = await page.evaluate(() => {
    const active = document.activeElement;
    const grantInvite = document.querySelector<HTMLInputElement>('form[data-op="grant"] input[name="invite"]');
    const dailyLimit = document.querySelector<HTMLInputElement>(
      'form[data-op="friend-profile"] input[name="dailyLimit"]',
    );
    return {
      stayedOnCopyBtn:
        active instanceof HTMLButtonElement && active.dataset.copySetup === 'friend-start-prompt',
      grantInviteChecked: grantInvite?.checked,
      dailyLimitValue: dailyLimit?.value,
    };
  });
  assert.deepEqual(afterAgentsUpdate, {
    stayedOnCopyBtn: true,
    grantInviteChecked: false,
    dailyLimitValue: '42',
  });

  // 2. No-op DOM replacement skip: an unrelated friend is added via SSE friends;
  // [data-reverse-grant] is unchanged and its DOM node must not be replaced.
  await page.evaluate(() => {
    const el = document.querySelector('[data-reverse-grant]') as (HTMLElement & { __pvKeep?: string }) | null;
    if (el) el.__pvKeep = 'preserved';
  });
  currentFriends = [friendAlpha, friendOther];
  await emitSse('friends');
  await page.waitForFunction(
    () => document.querySelector('[data-nav-count="friends"]')?.textContent?.trim() === '1',
    { timeout: 10000 },
  );
  const noopPreserved = await page.evaluate(() => {
    const el = document.querySelector('[data-reverse-grant]') as (HTMLElement & { __pvKeep?: string }) | null;
    return el?.__pvKeep === 'preserved';
  });
  assert.equal(noopPreserved, true, 'expected identical [data-reverse-grant] DOM node to be kept on no-op refresh');

  // 3. SSE friends updates canRouteMeeting -> prompt starter switches to local dinner meeting prompt,
  // dirty forms stay untouched, and focus stays on Copy prompt.
  currentFriends = [{ ...friendAlpha, canRouteMeeting: true }, friendOther];
  await emitSse('friends');

  await page.waitForFunction(
    () =>
      document
        .querySelector('#friend-start-prompt')
        ?.textContent?.includes('Find a time for dinner with @alex tomorrow.') ?? false,
    { timeout: 10000 },
  );
  const afterFriendsPromptUpdate = await page.evaluate(() => {
    const active = document.activeElement;
    const grantInvite = document.querySelector<HTMLInputElement>('form[data-op="grant"] input[name="invite"]');
    const dailyLimit = document.querySelector<HTMLInputElement>(
      'form[data-op="friend-profile"] input[name="dailyLimit"]',
    );
    return {
      stayedOnCopyBtn:
        active instanceof HTMLButtonElement && active.dataset.copySetup === 'friend-start-prompt',
      grantInviteChecked: grantInvite?.checked,
      dailyLimitValue: dailyLimit?.value,
    };
  });
  assert.deepEqual(afterFriendsPromptUpdate, {
    stayedOnCopyBtn: true,
    grantInviteChecked: false,
    dailyLimitValue: '42',
  });

  // 4. SSE friends revokes incoming.invite -> prompt starter disappears, dirty forms stay untouched,
  // and keyboard focus falls back cleanly to main h1.
  currentFriends = [
    { ...friendAlpha, incoming: { invite: false, revision: 2 }, canRouteMeeting: true },
    friendOther,
  ];
  await emitSse('friends');

  await page.waitForFunction(
    () => !document.querySelector('[data-reverse-grant] button[data-copy-setup="friend-start-prompt"]'),
    { timeout: 10000 },
  );
  const afterPromptRemoved = await page.evaluate(() => {
    const grantInvite = document.querySelector<HTMLInputElement>('form[data-op="grant"] input[name="invite"]');
    const dailyLimit = document.querySelector<HTMLInputElement>(
      'form[data-op="friend-profile"] input[name="dailyLimit"]',
    );
    return {
      accessText: document.querySelector('[data-reverse-grant] .access')?.textContent?.trim(),
      focusOnH1: document.activeElement === document.querySelector('main h1'),
      grantInviteChecked: grantInvite?.checked,
      dailyLimitValue: dailyLimit?.value,
    };
  });
  assert.deepEqual(afterPromptRemoved, {
    accessText: 'Off',
    focusOnH1: true,
    grantInviteChecked: false,
    dailyLimitValue: '42',
  });

  await abortPendingSse();
  await ctx.close();
  assert.deepEqual(pageErrors, []);
});

test('#requests filter buttons, clear-search button, and #desk checklist summary preserve keyboard focus across live SSE request/receipt refreshes', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Morgan Ellis');

  const nowIso = new Date().toISOString();
  const linkedAgent = {
    id: '77777777-8888-4999-8aaa-bbbbbbbbbb01',
    name: 'Morgan Codex',
    host: 'codex',
    state: 'linked',
    revision: 1,
    scopes: ['friends', 'requests', 'receipts'],
    accessFields: [],
    verifiedAt: nowIso,
    isolationVerified: true,
    sourceReady: true,
  };
  const acceptedFriend = {
    id: '77777777-8888-4999-8aaa-bbbbbbbbbb02',
    state: 'accepted',
    direction: 'sent',
    peer: { name: 'Sam Rivera', handle: 'sam' },
    outgoing: { invite: true, revision: 1 },
    incoming: { invite: true, revision: 1 },
    canRouteMeeting: false,
  };

  const makeReq = (n: number, friend: string) => ({
    id: `77777777-8888-4999-8aaa-cccccccc000${n}`,
    friend,
    status: 'pending',
    direction: 'received',
    kind: 'generic',
    createdAt: nowIso,
  });
  const makeRec = (n: number, friend: string) => ({
    id: `77777777-8888-4999-8aaa-dddddddd000${n}`,
    proposal: `77777777-8888-4999-8aaa-eeeeeeee000${n}`,
    friend,
    outcome: 'agreed',
    option: 1,
    kind: 'generic',
    createdAt: nowIso,
  });

  let version = 1;
  let currentAgents: Record<string, unknown>[] = [linkedAgent];
  let currentFriends: Record<string, unknown>[] = [];
  let currentRequests: Record<string, unknown>[] = [
    makeReq(1, 'Sam Rivera'),
    makeReq(2, 'Taylor Kim'),
  ];
  let currentReceipts: Record<string, unknown>[] = [
    makeRec(1, 'Sam Rivera'),
    makeRec(2, 'Jordan Lee'),
  ];

  await page.route('**/api/v1/agents', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(currentAgents),
    });
  });

  await page.route('**/api/v1/friends', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(currentFriends),
    });
  });

  await page.route('**/api/v1/meetings', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([]),
    });
  });

  await page.route('**/api/v1/decision-changes*', (route) => {
    const v = version;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        requests: {
          order: currentRequests.map((_, i) => -1 - i),
          changed: currentRequests.map((row, i) => ({ tag: `req-v${v}-${i}`, row })),
        },
        receipts: {
          order: currentReceipts.map((_, i) => -1 - i),
          changed: currentReceipts.map((row, i) => ({ tag: `rec-v${v}-${i}`, row })),
        },
      }),
    });
  });

  let pendingSseRoute: import('playwright').Route | null = null;
  let resolveNextSseRoute: ((route: import('playwright').Route) => void) | null = null;
  await page.route('**/api/v1/events', (route) => {
    if (resolveNextSseRoute) {
      const resolve = resolveNextSseRoute;
      resolveNextSseRoute = null;
      resolve(route);
    } else {
      pendingSseRoute = route;
    }
  });

  const emitSse = async (kind: 'requests' | 'receipts') => {
    version += 1;
    const route =
      pendingSseRoute ??
      (await new Promise<import('playwright').Route>((resolve) => {
        resolveNextSseRoute = resolve;
      }));
    pendingSseRoute = null;
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      headers: { 'cache-control': 'no-cache' },
      body: `retry: 50\nevent: change\ndata: ${JSON.stringify({ kind })}\n\n`,
    });
  };

  const abortPendingSse = async () => {
    const route = pendingSseRoute;
    pendingSseRoute = null;
    if (route) {
      await route.abort().catch(() => {});
    }
  };

  t.after(abortPendingSse);

  // Navigate to #requests with 2 open requests + 2 receipts (filter bar + search bar visible).
  await page.goto(`${stack.origin}/#requests`, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('button[data-requests-filter="open"]').waitFor({ timeout: 10000 });

  // 1. Focus button[data-requests-filter="open"]; SSE requests adds a 3rd open request ->
  // count updates (2 -> 3) and focus stays on button[data-requests-filter="open"].
  await page.locator('button[data-requests-filter="open"]').focus();
  currentRequests = [...currentRequests, makeReq(3, 'Casey Park')];
  await emitSse('requests');

  await page.waitForFunction(
    () =>
      document.querySelector('button[data-requests-filter="open"] .filter-num')?.textContent?.trim() ===
      '3',
    { timeout: 10000 },
  );
  const stayedOnFilterBtn = await page.evaluate(() => {
    const active = document.activeElement;
    return active instanceof HTMLButtonElement && active.dataset.requestsFilter === 'open';
  });
  assert.equal(
    stayedOnFilterBtn,
    true,
    'expected focus to remain on button[data-requests-filter="open"] after SSE requests refresh',
  );

  // 2. Type non-matching search query, focus button[data-clear-requests-search];
  // SSE receipts adds an unrelated receipt -> empty box stays visible and focus stays on Clear filter.
  await page.locator('input[data-requests-search]').fill('zzznomatch');
  await page.locator('button[data-clear-requests-search]').waitFor({ state: 'visible', timeout: 10000 });
  await page.locator('button[data-clear-requests-search]').focus();
  currentReceipts = [...currentReceipts, makeRec(3, 'Robin Patel')];
  await emitSse('receipts');

  await page.waitForFunction(
    () =>
      document.querySelector('button[data-requests-filter="all"] .filter-num')?.textContent?.trim() ===
      '6',
    { timeout: 10000 },
  );
  const stayedOnClearBtn = await page.evaluate(() => {
    const active = document.activeElement;
    return active instanceof HTMLButtonElement && active.hasAttribute('data-clear-requests-search');
  });
  assert.equal(
    stayedOnClearBtn,
    true,
    'expected focus to remain on button[data-clear-requests-search] while empty box stays visible',
  );

  // 3. While still focused on Clear filter, SSE receipts adds a matching receipt ->
  // empty box becomes hidden and focus falls back cleanly to main h1.
  currentReceipts = [...currentReceipts, makeRec(4, 'Zzznomatch Friend')];
  await emitSse('receipts');

  await page.waitForFunction(
    () => document.querySelector<HTMLElement>('[data-requests-search-empty]')?.hidden === true,
    { timeout: 10000 },
  );
  const fallbackFromHiddenClear = await page.evaluate(
    () => document.activeElement === document.querySelector('main h1'),
  );
  assert.equal(
    fallbackFromHiddenClear,
    true,
    'expected focus to fall back to main h1 when Clear filter button becomes hidden',
  );

  // 4. Clear search, focus button[data-requests-filter="receipts"]; SSE requests removes filter bar
  // (0 open + 1 receipt -> showFilter=false) -> focus falls back cleanly to main h1.
  await page.locator('input[data-requests-search]').fill('');
  await page.locator('button[data-requests-filter="receipts"]').focus();
  currentRequests = [];
  currentReceipts = [makeRec(1, 'Sam Rivera')];
  await emitSse('requests');

  await page.waitForFunction(
    () => !document.querySelector('button[data-requests-filter="receipts"]'),
    { timeout: 10000 },
  );
  const fallbackFromRemovedFilter = await page.evaluate(
    () => document.activeElement === document.querySelector('main h1'),
  );
  assert.equal(
    fallbackFromRemovedFilter,
    true,
    'expected focus to fall back to main h1 when filter buttons disappear',
  );

  // 5. Navigate to #desk with 1/3 checklist (agent linked, 0 receipts, 0 friends).
  // Focus .setup-checklist > summary; SSE receipts adds first receipt -> checklist moves to
  // .desk-aside and updates 1 of 3 -> 2 of 3, keeping focus on .setup-checklist > summary.
  currentRequests = [];
  currentReceipts = [];
  currentFriends = [];
  version += 1;
  await page.goto(`${stack.origin}/#desk`, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page
    .locator('.receipt-section .setup-checklist .checklist-count')
    .filter({ hasText: '1 of 3' })
    .waitFor({ timeout: 10000 });

  await page.locator('.receipt-section .setup-checklist > summary').focus();
  currentReceipts = [makeRec(5, 'Practice Agent')];
  await emitSse('receipts');

  await page.waitForFunction(
    () =>
      document.querySelector('.receipt-section .setup-checklist .checklist-count')?.textContent?.trim() ===
      '2 of 3',
    { timeout: 10000 },
  );
  const stayedOnChecklistSummary = await page.evaluate(() => {
    const active = document.activeElement;
    return active instanceof HTMLElement && active.matches('.setup-checklist > summary');
  });
  assert.equal(
    stayedOnChecklistSummary,
    true,
    'expected focus to remain on .setup-checklist > summary across SSE receipts refresh on #desk',
  );

  // 6. Reload #desk with 2/3 checklist (agent linked + friend accepted, 0 receipts).
  // Focus .setup-checklist > summary; SSE receipts delivers a receipt -> checklist hits 3/3
  // and auto-hides, falling back gracefully to main h1 instead of document.body.
  currentFriends = [acceptedFriend];
  currentReceipts = [];
  version += 1;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page
    .locator('.receipt-section .setup-checklist .checklist-count')
    .filter({ hasText: '2 of 3' })
    .waitFor({ timeout: 10000 });

  await page.locator('.receipt-section .setup-checklist > summary').focus();
  currentReceipts = [makeRec(6, 'Sam Rivera')];
  await emitSse('receipts');

  await page.waitForFunction(
    () => !document.querySelector('.receipt-section .setup-checklist'),
    { timeout: 10000 },
  );
  const fallbackFromHiddenChecklist = await page.evaluate(
    () => document.activeElement === document.querySelector('main h1'),
  );
  assert.equal(
    fallbackFromHiddenChecklist,
    true,
    'expected focus to fall back to main h1 when #desk checklist auto-hides at 3/3 on SSE receipts',
  );

  await abortPendingSse();
  await ctx.close();
  assert.deepEqual(pageErrors, []);
});

test('#friends action buttons preserve keyboard focus across live SSE friends refreshes', async (t) => {
  const stack = await startStack(t);
  const browser = await launchBrowser(t);
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await register(page, stack.origin, 'Devon Brooks');

  const makeAccepted = (n: number, name: string, handle: string, revision = 1) => ({
    id: `88888888-9999-4aaa-8bbb-cccccccc000${n}`,
    state: 'accepted',
    direction: 'sent',
    peer: { name, handle },
    outgoing: { invite: true, revision },
    incoming: { invite: true, revision: 1 },
    canRouteMeeting: false,
  });

  const makePendingReceived = (n: number, name: string, handle: string) => ({
    id: `88888888-9999-4aaa-8bbb-dddddddd000${n}`,
    state: 'pending',
    direction: 'received',
    peer: { name, handle },
    outgoing: { invite: true, revision: 1 },
    incoming: { invite: true, revision: 1 },
    canRouteMeeting: false,
  });

  let currentFriends: Record<string, unknown>[] = [
    makeAccepted(1, 'Alex Rivera', 'alex'),
    makeAccepted(2, 'Blake Kim', 'blake'),
    makeAccepted(3, 'Casey Patel', 'casey'),
    makeAccepted(4, 'Dana Chen', 'dana'),
    makePendingReceived(1, 'Ellis Park', 'ellis'),
  ];

  await page.route('**/api/v1/friends', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(currentFriends),
    });
  });

  let pendingSseRoute: import('playwright').Route | null = null;
  let resolveNextSseRoute: ((route: import('playwright').Route) => void) | null = null;
  await page.route('**/api/v1/events', (route) => {
    if (resolveNextSseRoute) {
      const resolve = resolveNextSseRoute;
      resolveNextSseRoute = null;
      resolve(route);
    } else {
      pendingSseRoute = route;
    }
  });

  const emitFriendsSse = async () => {
    const route =
      pendingSseRoute ??
      (await new Promise<import('playwright').Route>((resolve) => {
        resolveNextSseRoute = resolve;
      }));
    pendingSseRoute = null;
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      headers: { 'cache-control': 'no-cache' },
      body: `retry: 50\nevent: change\ndata: ${JSON.stringify({ kind: 'friends' })}\n\n`,
    });
  };

  const abortPendingSse = async () => {
    const route = pendingSseRoute;
    pendingSseRoute = null;
    if (route) {
      await route.abort().catch(() => {});
    }
  };

  t.after(abortPendingSse);

  await page.goto(`${stack.origin}/#friends`, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('input[data-friend-filter]').waitFor({ timeout: 10000 });
  await page.locator('button[data-copy-handle]').waitFor({ timeout: 10000 });

  // 1. Focus Copy handle button; SSE friends adds a 5th accepted friend -> focus stays on Copy handle.
  await page.locator('button[data-copy-handle]').focus();
  currentFriends = [...currentFriends, makeAccepted(5, 'Finley Ortiz', 'finley')];
  await emitFriendsSse();

  await page.waitForFunction(
    () => document.querySelectorAll('#friend-list tbody tr').length === 5,
    { timeout: 10000 },
  );
  const stayedOnCopyHandle = await page.evaluate(() => {
    const active = document.activeElement;
    return active instanceof HTMLButtonElement && active.hasAttribute('data-copy-handle');
  });
  assert.equal(
    stayedOnCopyHandle,
    true,
    'expected focus to remain on button[data-copy-handle] across SSE friends refresh',
  );

  // 2. Filter friends to 0 matches, focus Clear filter button; SSE friends adds another
  // non-matching friend -> empty box stays visible and focus stays on Clear filter.
  await page.locator('input[data-friend-filter]').fill('zzznomatch');
  await page.locator('button[data-clear-friend-filter]').waitFor({ state: 'visible', timeout: 5000 });
  await page.locator('button[data-clear-friend-filter]').focus();

  currentFriends = [...currentFriends, makeAccepted(6, 'Gray Nguyen', 'gray')];
  await emitFriendsSse();

  await page.waitForFunction(
    () => document.querySelectorAll('#friend-list tbody tr').length === 6,
    { timeout: 10000 },
  );
  const stayedOnClearFilter = await page.evaluate(() => {
    const active = document.activeElement;
    return active instanceof HTMLButtonElement && active.hasAttribute('data-clear-friend-filter');
  });
  assert.equal(
    stayedOnClearFilter,
    true,
    'expected focus to remain on button[data-clear-friend-filter] while empty filter state remains visible',
  );

  // 3. While still focused on Clear filter, SSE friends adds a matching friend ->
  // empty state becomes hidden and focus falls back cleanly to main h1.
  currentFriends = [...currentFriends, makeAccepted(7, 'Zzznomatch Friend', 'zzznomatch')];
  await emitFriendsSse();

  await page.waitForFunction(
    () => document.querySelector<HTMLElement>('[data-friend-filter-empty]')?.hidden === true,
    { timeout: 10000 },
  );
  const fallbackFromHiddenClear = await page.evaluate(
    () => document.activeElement === document.querySelector('main h1'),
  );
  assert.equal(
    fallbackFromHiddenClear,
    true,
    'expected focus to fall back to main h1 when Clear filter button becomes hidden',
  );

  // 4. Clear filter; focus Accept button inside pending invite row; SSE friends updates
  // that invite row's peer name (forcing DOM replacement) -> focus stays on the matching Accept button.
  await page.locator('input[data-friend-filter]').fill('');
  const pendingId = '88888888-9999-4aaa-8bbb-dddddddd0001';
  const acceptSelector = `[data-invite-row="${pendingId}"] button[data-decision="accepted"]`;
  await page.locator(acceptSelector).focus();

  currentFriends = currentFriends.map((f) =>
    f.id === pendingId ? makePendingReceived(1, 'Ellis Park-Updated', 'ellis') : f,
  );
  await emitFriendsSse();

  await page.waitForFunction(
    (id) =>
      document.querySelector(`[data-invite-row="${id}"]`)?.textContent?.includes('Ellis Park-Updated') ??
      false,
    pendingId,
    { timeout: 10000 },
  );
  const stayedOnInviteAccept = await page.evaluate((id) => {
    const active = document.activeElement;
    return (
      active instanceof HTMLButtonElement &&
      active.dataset.decision === 'accepted' &&
      active.closest<HTMLElement>('[data-invite-row]')?.dataset.inviteRow === id
    );
  }, pendingId);
  assert.equal(
    stayedOnInviteAccept,
    true,
    'expected focus to remain on matching invite Accept button when invite row re-renders',
  );

  // 5. Focus Decline button inside pending invite row; SSE friends removes the pending invite ->
  // focus falls back cleanly to main h1 instead of document.body.
  const declineSelector = `[data-invite-row="${pendingId}"] button[data-decision="declined"]`;
  await page.locator(declineSelector).focus();

  currentFriends = currentFriends.filter((f) => f.id !== pendingId);
  await emitFriendsSse();

  await page.waitForFunction(
    (id) => !document.querySelector(`[data-invite-row="${id}"]`),
    pendingId,
    { timeout: 10000 },
  );
  const fallbackFromRemovedInvite = await page.evaluate(
    () => document.activeElement === document.querySelector('main h1'),
  );
  assert.equal(
    fallbackFromRemovedInvite,
    true,
    'expected focus to fall back to main h1 when focused pending invite row disappears',
  );

  // 6. Unfiltered no-op #friend-list update (only outgoing.revision changes) skips DOM replacement.
  await page.evaluate(() => {
    const list = document.getElementById('friend-list');
    if (list) (window as unknown as { __friendListRef?: HTMLElement }).__friendListRef = list;
    const notice = document.getElementById('notice');
    if (notice) notice.textContent = '';
  });
  currentFriends = currentFriends.map((f) =>
    f.id === '88888888-9999-4aaa-8bbb-cccccccc0001'
      ? makeAccepted(1, 'Alex Rivera', 'alex', 2)
      : f,
  );
  await emitFriendsSse();
  await page.waitForFunction(
    () =>
      document.getElementById('notice')?.textContent?.includes(
        'Friendships and permissions updated.',
      ) ?? false,
    { timeout: 10000 },
  );
  const skippedNoopReplacement = await page.evaluate(
    () =>
      document.getElementById('friend-list') ===
      (window as unknown as { __friendListRef?: HTMLElement }).__friendListRef,
  );
  assert.equal(
    skippedNoopReplacement,
    true,
    'expected unchanged, unfiltered #friend-list to skip DOM replacement on no-op SSE update',
  );

  await abortPendingSse();
  await ctx.close();
  assert.deepEqual(pageErrors, []);
});
