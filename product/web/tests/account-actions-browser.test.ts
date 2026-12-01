import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import { startStack } from './harness.ts';

test('email signup, password reset, and owner-confirmed deletion scrub tokens from screen and address bar', async (t) => {
  const stack = await startStack(t, { withEmail: true });

  async function enroll(name: string): Promise<{ address: string; password: string }> {
    const address = `${name}@example.invalid`;
    const password = randomUUID();
    const noticeRes = await fetch(`${stack.origin}/api/v1/notice`);
    const notice = (await noticeRes.json()) as {
      termsVersion: string;
      privacyVersion: string;
      version: string;
      accountEmailAvailable: boolean;
    };
    assert.equal(notice.accountEmailAvailable, true);

    const startRes = await fetch(`${stack.origin}/api/v1/auth/email/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: stack.origin },
      body: JSON.stringify({ email: address, destination: 'desk' }),
    });
    assert.equal(startRes.status, 202);
    const mail = stack.emails.at(-1);
    assert.ok(mail, 'expected verification email');
    const token = mail.url.hash.split('/').at(-1)!;

    const openRes = await fetch(`${stack.origin}/api/v1/auth/email/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: stack.origin },
      body: JSON.stringify({ token }),
    });
    assert.equal(openRes.status, 200);
    const cookie = openRes.headers.get('set-cookie')!.split(';')[0]!;
    const pendRes = await fetch(`${stack.origin}/api/v1/auth/email/pending`, {
      headers: { Cookie: cookie },
    });
    const pending = (await pendRes.json()) as { draftId: string };
    const signupRes = await fetch(`${stack.origin}/api/v1/signup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: stack.origin,
        Cookie: cookie,
      },
      body: JSON.stringify({
        draftId: pending.draftId,
        name,
        handle: name,
        password,
        termsVersion: notice.termsVersion,
        privacyVersion: notice.privacyVersion,
        consentVersion: notice.version,
        agreementAccepted: true,
        consentAllowed: true,
      }),
    });
    assert.equal(signupRes.status, 200);
    return { address, password };
  }

  const first = await enroll('jordan');
  const second = await enroll('robin');

  const browser = await chromium.launch({
    channel: process.env.PV_CHROME_CHANNEL || 'chrome',
    headless: true,
  });
  t.after(() => browser.close());

  const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const phone = await browser.newPage({ viewport: { width: 320, height: 720 } });
  desktop.setDefaultTimeout(10000);
  phone.setDefaultTimeout(10000);

  async function signIn(page: Page, person: { address: string; password: string }): Promise<void> {
    await page.goto(`${stack.origin}/#login`);
    await page.getByLabel('Email', { exact: true }).fill(person.address);
    await page.getByLabel('Password', { exact: true }).fill(person.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('heading', { name: /’s desk$/ }).waitFor();
  }

  async function scrubbed(page: Page, url: URL, route: string): Promise<void> {
    assert.equal(page.url(), `${stack.origin}/#${route}`);
    const secret = url.hash.split('/').at(-1)!;
    const leaked = await page.evaluate((token: string) => {
      return [
        document.body.innerHTML,
        JSON.stringify(localStorage),
        JSON.stringify(sessionStorage),
        JSON.stringify(history.state),
      ].some((value) => value.includes(token));
    }, secret);
    assert.equal(leaked, false);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
  }

  // Password reset flow
  await desktop.goto(`${stack.origin}/#login`);
  await desktop.getByRole('link', { name: 'Forgot password?' }).click();
  await desktop.getByRole('heading', { name: 'Reset your password' }).waitFor();
  await desktop.getByLabel('Email', { exact: true }).fill(first.address);
  await desktop.getByRole('button', { name: 'Email me a reset link' }).click();
  await desktop.getByRole('heading', { name: 'Check your email' }).waitFor();

  // Wait for deferred email delivery (up to 5s)
  for (let i = 0; i < 100 && !stack.emails.at(-1)?.url.hash.startsWith('#password/reset/'); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const reset = stack.emails.at(-1)!.url;
  assert.match(reset.hash, /^#password\/reset\/[\w-]{43}$/);

  const nextPassword = randomUUID();
  await phone.goto(reset.href);
  await phone.getByRole('heading', { name: 'Choose a new password' }).waitFor();
  await scrubbed(phone, reset, 'password/reset');

  // Reloading loses the in-memory token cleanly
  await phone.reload();
  await phone.getByRole('heading', { name: 'Open your reset email' }).waitFor();

  await phone.goto(reset.href);
  const passwordInput = phone.getByLabel('New password');
  await passwordInput.fill('short');
  assert.equal(await passwordInput.evaluate((input: HTMLInputElement) => input.validity.tooShort), true);
  await passwordInput.fill(nextPassword);
  await phone.getByRole('button', { name: 'Save new password' }).focus();
  await phone.keyboard.press('Enter');
  await phone.getByRole('heading', { name: 'Password updated' }).waitFor();
  first.password = nextPassword;

  // Reusing reset link fails as expired
  await phone.goto(reset.href);
  await phone.getByLabel('New password').fill(randomUUID());
  await phone.getByRole('button', { name: 'Save new password' }).click();
  await phone.getByRole('heading', { name: 'Reset link expired' }).waitFor();

  // Owner-confirmed deletion flow with cross-account mismatch guard
  await signIn(desktop, first);
  await desktop.getByRole('navigation').getByRole('link', { name: 'Settings' }).click();
  await desktop.getByText('Delete account', { exact: true }).click();
  await desktop.getByRole('button', { name: 'Email me a deletion link' }).click();
  await desktop.getByRole('heading', { name: 'Check your email' }).waitFor();
  const deletion = stack.emails.at(-1)!.url;
  assert.match(deletion.hash, /^#account\/delete\/[\w-]{43}$/);

  await signIn(phone, second);
  await phone.goto(deletion.href);
  await phone.getByRole('heading', { name: 'Delete your account?' }).waitFor();
  assert.equal(await phone.locator('.account-identity p').innerText(), `Signed in as ${second.address}`);
  await scrubbed(phone, deletion, 'account/delete');
  await phone.getByRole('button', { name: 'Permanently delete account' }).click();
  await phone.getByRole('alert').filter({ hasText: 'different account' }).waitFor();

  // Switch account via popup tab, then confirm deletion
  await phone.getByRole('button', { name: 'Switch account' }).click();
  await phone.getByRole('heading', { name: 'Sign in to review deletion' }).waitFor();
  const popupPromise = phone.waitForEvent('popup');
  await phone.getByRole('link', { name: 'Open sign-in tab' }).click();
  const loginTab = await popupPromise;
  await signIn(loginTab, first);
  await phone.getByRole('button', { name: 'I’ve signed in' }).click();
  await phone.getByRole('heading', { name: 'Delete your account?' }).waitFor();
  assert.equal(await phone.locator('.account-identity p').innerText(), `Signed in as ${first.address}`);
  await phone.getByRole('link', { name: 'Keep my account' }).click();
  await phone.getByRole('heading', { name: 'Settings' }).waitFor();

  await phone.goto(deletion.href);
  const confirm = phone.getByRole('button', { name: 'Permanently delete account' });
  await confirm.focus();
  await phone.keyboard.press('Enter');
  await phone.getByRole('heading', { name: 'Account deleted' }).waitFor();

  const loginAfter = await fetch(`${stack.origin}/api/v1/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: stack.origin },
    body: JSON.stringify({ email: first.address, password: nextPassword }),
  });
  assert.equal(loginAfter.status, 401);
});
