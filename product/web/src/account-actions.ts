import type { ApiError, Notice, Owner } from './types.ts';
import { api, announce, field, h, heading, link, submit } from './ui.ts';

interface ActionToken {
  path: string;
  value: string;
}

let actionToken: ActionToken | null = null;
const resetPath = 'password/reset';
const deletePath = 'account/delete';

export function clearAccountLink(): void {
  actionToken = null;
}

export function captureAccountLink(): void {
  const [view, step, raw, ...extra] = location.hash.slice(1).split('/');
  const path = (view ?? '') + '/' + (step ?? '');
  if (path !== resetPath && path !== deletePath) {
    clearAccountLink();
    return;
  }
  if (raw !== undefined) {
    actionToken = !extra.length && /^[\w-]{43}$/.test(raw) ? { path, value: raw } : null;
    history.replaceState(null, '', '#' + path);
  } else if (actionToken?.path !== path) {
    clearAccountLink();
  }
}

const wrap = (title: string, content: string): string =>
  heading(title) + '<div class="entry-form account-action">' + content + '</div>';

const formHtml = (op: string, content: string): string =>
  '<form class="entry-form account-action" data-op="' + op + '">' + content + '</form>';

const removalCopy =
  '<p>This permanently removes your PocketVegas account, its agent connections and its friendships. Shared requests and receipts disappear from both participants’ PocketVegas histories.</p>' +
  '<p class="note">Your original agents keep their own records. Existing backups expire on their normal schedule.</p>';

export function deletionSettings(me: Owner, available: boolean | undefined): string {
  return (
    '<details class="account-removal" id="account-removal"><summary>Delete account</summary>' +
    '<p>We’ll send a confirmation link to <strong>' +
    h(me.email) +
    '</strong>. You’ll review what gets deleted before confirming.</p>' +
    (available
      ? formHtml('deletion-start', submit('Email me a deletion link', 'secondary'))
      : '<p class="note">Account email is currently unavailable. Try again later.</p>') +
    '</details>'
  );
}

export function accountActionPage(
  view: string,
  step: string | undefined,
  ctx: { me?: Owner | null; notice: Notice },
): string {
  const { me, notice } = ctx;
  if (view === 'password') {
    if (step === 'check') {
      return wrap(
        'Check your email',
        '<p>If this address is verified on a PocketVegas password account, you’ll receive a reset link. If you usually sign in with Google, use that on the sign-in page.</p>' +
          link('Back to sign in', 'login'),
      );
    }
    if (step === 'updated') {
      return wrap(
        'Password updated',
        '<p>Your account is signed out on all devices. Sign in with your new password.</p>' +
          link('Sign in', 'login', 'primary'),
      );
    }
    if (step === 'reset' && actionToken) {
      return wrap(
        'Choose a new password',
        formHtml(
          'password-reset',
          '<div class="field password-field"><div class="password-label"><label for="reset-password">New password</label><span class="note" id="reset-help">At least 12 characters</span></div>' +
            '<div class="password-wrap"><input id="reset-password" name="password" type="password" autocomplete="new-password" minlength="12" required aria-describedby="reset-help">' +
            '<button type="button" class="password-toggle" data-toggle-password="reset-password" aria-pressed="false" aria-label="Show password">Show</button></div></div>' +
            submit('Save new password'),
        ),
      );
    }
    if (step === 'expired') {
      return wrap(
        'Reset link expired',
        '<p>Request a fresh link to change your password.</p>' +
          link('Request a new link', 'password', 'primary'),
      );
    }
    if (step === 'reset') {
      return wrap(
        'Open your reset email',
        '<p>Reopen the full link from your email or request a fresh password reset link.</p>' +
          link('Request a new link', 'password', 'primary'),
      );
    }
    return wrap(
      'Reset your password',
      notice.accountEmailAvailable
        ? '<p>Enter the email you use for PocketVegas.</p>' +
            formHtml(
              'password-start',
              field('Email', 'email', 'email', 'autocomplete="email" maxlength="254" required') +
                submit('Email me a reset link'),
            ) +
            link('Back to sign in', 'login')
        : '<p>Password reset email is temporarily unavailable. Try again later.</p>' +
            link('Back to sign in', 'login'),
    );
  }
  if (step === 'deleted') {
    return wrap(
      'Account deleted',
      '<p>Your PocketVegas account has been deleted.</p>' + link('Return home', 'home'),
    );
  }
  if (step === 'deletion-email' && me) {
    return wrap(
      'Check your email',
      '<p>Open the deletion link sent to <strong>' +
        h(me.email) +
        '</strong> to review and confirm.</p>' +
        link('Back to Settings', 'settings'),
    );
  }
  if (step === 'delete' && actionToken) {
    if (!me) {
      return wrap(
        'Sign in to review deletion',
        '<p>Sign in to the PocketVegas account that received this email. Keep this tab open and return here afterward.</p>' +
          '<div class="form-foot"><a href="#login" class="primary" target="_blank" rel="noopener">Open sign-in tab</a></div>' +
          formHtml('deletion-check', submit('I’ve signed in', 'secondary')),
      );
    }
    return wrap(
      'Delete your account?',
      '<div class="account-identity"><p>Signed in as <strong>' +
        h(me.email) +
        '</strong></p>' +
        '<form data-op="deletion-switch">' +
        submit('Switch account', 'text-button') +
        '</form></div>' +
        removalCopy +
        '<form data-op="deletion-confirm" data-owner="' +
        h(me.id) +
        '"><div class="form-foot"><a href="#settings" class="secondary">Keep my account</a>' +
        submit('Permanently delete account', 'secondary destructive') +
        '</div></form>',
    );
  }
  if (step === 'expired') {
    return wrap(
      'Deletion link expired',
      '<p>Request a fresh confirmation link from Settings.</p>' +
        link(me ? 'Back to Settings' : 'Sign in', me ? 'settings/account' : 'login'),
    );
  }
  return wrap(
    'Open your deletion email',
    '<p>Reopen the full link from your email. If it has expired, request another in Settings.</p>' +
      link(me ? 'Back to Settings' : 'Sign in', me ? 'settings/account' : 'login'),
  );
}

export async function submitAccountAction(
  form: HTMLFormElement,
  go: (path: string) => void,
  render: (focus?: boolean) => Promise<void>,
): Promise<void> {
  const op = form.dataset.op;
  if (op === 'password-start' || op === 'deletion-start') {
    const reset = op === 'password-start';
    const emailInput = form.elements.namedItem('email') as HTMLInputElement | null;
    await api(
      reset ? '/auth/password/start' : '/me/deletion/start',
      'POST',
      reset ? { email: (emailInput?.value ?? '').trim() } : {},
    );
    if (form.isConnected) go(reset ? 'password/check' : 'account/deletion-email');
  } else if (op === 'deletion-switch') {
    await api('/logout', 'POST', {});
    await render(true);
  } else if (op === 'deletion-check') {
    const me = await api<Owner>('/me').catch((error: ApiError) => {
      if (error.status === 401) return null;
      throw error;
    });
    if (!me) {
      announce('Finish signing in, then return to this tab.');
      return;
    }
    await render(true);
  } else {
    const reset = op === 'password-reset';
    const current = actionToken;
    if (current?.path !== (reset ? resetPath : deletePath)) {
      throw new Error('email_link_expired');
    }
    if (!reset) {
      const me = await api<Owner>('/me');
      if (me.id !== form.dataset.owner) {
        await render(true);
        announce('Your signed-in account changed. Review the email address before confirming.');
        return;
      }
    }
    if (!form.isConnected || current !== actionToken) return;
    const pwInput = form.elements.namedItem('password') as HTMLInputElement | null;
    const body = reset
      ? { token: current.value, password: pwInput?.value ?? '' }
      : { token: current.value };
    await api(reset ? '/auth/password/reset' : '/me/deletion/confirm', 'POST', body);
    if (current !== actionToken) return;
    if (reset) form.reset();
    clearAccountLink();
    go(reset ? 'password/updated' : 'account/deleted');
  }
}
