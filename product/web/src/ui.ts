import type { ApiError, Friend, Notice, Receipt } from './types.ts';

const escapeMap: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export const h = (value: unknown): string =>
  String(value ?? '').replace(/[&<>"']/g, (c) => escapeMap[c] ?? c);

export const icon = (name: string): string =>
  '<svg class="icon" aria-hidden="true"><use href="#i-' + name + '"></use></svg>';

export const link = (label: string, path: string, css = 'text-button'): string =>
  '<a class="' + css + '" href="#' + h(path) + '">' + h(label) + icon('arrow') + '</a>';

export const submit = (label: string, css = 'primary'): string =>
  '<button type="submit" class="' + css + '">' + h(label) + '</button>';

export function heading(title: string, sub = '', action = ''): string {
  return (
    '<div class="welcome page-heading"><div><h1 tabindex="-1">' +
    h(title) +
    '</h1>' +
    (sub ? '<p class="summary">' + h(sub) + '</p>' : '') +
    '</div>' +
    action +
    '</div>'
  );
}

export function empty(title: string, copy: string, action = ''): string {
  return (
    '<div class="empty-state"><h3>' +
    h(title) +
    '</h3><p class="note">' +
    h(copy) +
    '</p>' +
    action +
    '</div>'
  );
}

export const check = (name: string, label: string, checked = false, detail = ''): string =>
  '<label class="checkline"><input type="checkbox" name="' +
  h(name) +
  '" ' +
  (checked ? 'checked' : '') +
  '><span>' +
  h(label) +
  (detail ? '<small>' + h(detail) + '</small>' : '') +
  '</span></label>';

export const field = (label: string, name: string, type = 'text', attr = ''): string =>
  '<label class="field">' + h(label) + '<input type="' + type + '" name="' + name + '" ' + attr + '></label>';

export const initials = (name: string): string =>
  name
    .trim()
    .split(/\s+/)
    .map((s) => Array.from(s)[0] ?? '')
    .slice(0, 2)
    .join('')
    .toUpperCase();

export function friendLabel(friend: Friend, people: Friend[]): string {
  const duplicate = people.some(
    (other) => other.id !== friend.id && other.peer.name.toLowerCase() === friend.peer.name.toLowerCase(),
  );
  return duplicate && friend.peer.handle
    ? friend.peer.name + ' (@' + friend.peer.handle + ')'
    : friend.peer.name;
}

export const avatar = (name: string, i = 0): string =>
  '<span class="avatar av' + (i % 3) + '" aria-hidden="true">' + h(initials(name)) + '</span>';

export const agentTile = (remote = false): string =>
  '<span class="agent-tile ' +
  (remote ? 'remote' : 'local') +
  '" aria-hidden="true"><svg class="icon" aria-hidden="true"><use href="#i-' +
  (remote ? 'agent-b' : 'agent-a') +
  '"></use></svg></span>';

export function consent(notice: Notice, active: 'on' | 'off' | null): string {
  const processor = h(notice.processor || 'external model');
  const option = (v: 'on' | 'off', title: string): string =>
    '<label class="option"><input required type="radio" name="consent" value="' +
    v +
    '" ' +
    (active === v ? 'checked' : '') +
    '><span>' +
    title +
    '</span></label>';
  const pilotNote =
    notice.mode === 'onboarding'
      ? '<p class="note">This preference applies to future private conversations. Private requests are unavailable on this installation.</p>'
      : '';
  return (
    '<fieldset class="block processing-choice"><legend>Allow ' +
    processor +
    ' processing?</legend>' +
    pilotNote +
    '<p class="note">' +
    h(notice.text) +
    '</p><div class="choices">' +
    option('off', 'Keep <span class="sr-only">external processing </span>off') +
    option('on', 'Allow ' + processor + '<span class="sr-only"> processing</span>') +
    '</div></fieldset>'
  );
}

export async function api<T = unknown>(
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<T> {
  const init: RequestInit = {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
  };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }
  const r = await fetch('/api/v1' + path, init);
  const data = (await r.json()) as { error?: string } & T;
  if (!r.ok) {
    const err: ApiError = new Error(data.error ?? 'request_failed');
    err.status = r.status;
    throw err;
  }
  return data;
}

export function message(e: unknown): string {
  const code = e instanceof Error ? e.message : String(e ?? '');
  const emailErrors: Record<string, string> = {
    email_unavailable: 'Email signup is temporarily unavailable.',
    email_delivery_failed: 'We couldn’t send the verification email. Try again in a few minutes.',
    email_capacity: 'Email signup has reached its daily sending limit. Try again tomorrow.',
    email_verification_required: 'Verify your email before creating an account.',
  };
  if (code === 'friend_daily_limit') {
    return 'You’ve reached your daily limit for sending friend requests. Try again after midnight UTC.';
  }
  if (code === 'conversation_daily_limit') {
    return 'You’ve reached your daily limit for starting private conversations. Try again after midnight UTC.';
  }
  if (emailErrors[code]) return emailErrors[code];
  const identityErrors: Record<string, string> = {
    invalid_handle:
      'Use 3–40 letters, numbers or underscores. Start with a letter. The pv_ prefix is reserved.',
    handle_taken: 'That handle is unavailable. Try another.',
    stale_handle:
      'Your handle changed in another session. Review your current handle above, then save again.',
    incoming_agent_unavailable:
      'Choose a linked local or remote MCP agent with permission to create and answer decision requests and read receipts.',
  };
  if (identityErrors[code]) return identityErrors[code];
  const messages: Record<string, string> = {
    profile_fields_limit: 'Choose up to 12 delegate profile fields.',
    friend_request_limit: 'This friendship has reached its daily request limit.',
    review_current_terms: 'The terms or privacy notice changed. Please confirm your agreement again.',
    agreement_required: 'Agree to the Terms of Service and Privacy Notice to create your account.',
    invalid_invitation:
      'This invitation code can’t be used. Check the code or ask for a new invitation.',
    signup_unavailable: 'Invitations are temporarily unavailable.',
    choose_limits: 'Choose an accepted friend and at least one field to delegate.',
    invalid_credentials: 'The email or password did not match.',
    registration_unavailable: 'This login is unavailable. Try signing in.',
    password_too_short: 'Choose a password with at least 12 characters.',
    stale_revision: 'These settings changed. Review the latest values before saving.',
    scope_required: 'This agent needs permission for that action.',
    delegation_limit: 'This action is outside the agent’s delegation.',
    unknown_command: 'Choose a supported agent action.',
    choose_exact_friend: 'Use the full name of one accepted friend.',
    invalid_input: 'Check the fields and try again.',
    not_found: 'That item is unavailable to this account.',
    notice_changed: 'The processing notice changed. Read the current version.',
    consent_required: 'The request cannot proceed with the current permissions.',
    connect_agent: 'Link an agent with the required permissions first.',
    intake_closed: 'The approval window has closed.',
    request_closed: 'This request is closed.',
    invitation_disabled: 'Request invitations are unavailable for this friend.',
    try_again_later: 'Too many attempts. Try again later.',
  };
  return messages[code] ?? 'The service could not complete this request. Try again.';
}

let timer: ReturnType<typeof setTimeout> | undefined;
export function announce(text: string): void {
  const n = document.querySelector<HTMLElement>('#notice');
  if (!n) return;
  n.textContent = text;
  clearTimeout(timer);
  timer = setTimeout(() => {
    n.textContent = '';
  }, 6500);
}

let modalTrigger: HTMLElement | null = null;
let modalOriginRoute = '';
let replacingModal = false;

export function modal(title: string, html: string): void {
  const d = document.querySelector<HTMLDialogElement>('#overlay');
  const titleEl = document.querySelector<HTMLElement>('#dialog-title');
  const bodyEl = document.querySelector<HTMLElement>('#dialog-body');
  if (!d || !titleEl || !bodyEl) return;
  if (d.open) {
    replacingModal = true;
    d.close();
    replacingModal = false;
  } else {
    const active = document.activeElement;
    modalTrigger = active instanceof HTMLElement && !d.contains(active) ? active : null;
    modalOriginRoute = location.hash;
  }
  titleEl.textContent = title;
  bodyEl.innerHTML = '<div class="dialog-content">' + html + '</div>';
  d.showModal();
}

export function onModalClose(): void {
  const d = document.querySelector<HTMLDialogElement>('#overlay');
  const bodyEl = document.querySelector<HTMLElement>('#dialog-body');
  if (d && !d.open && bodyEl) bodyEl.replaceChildren();
  if (replacingModal) return;
  const trigger = modalTrigger;
  const origin = modalOriginRoute;
  modalTrigger = null;
  if (
    location.hash === origin &&
    trigger?.isConnected &&
    !(trigger instanceof HTMLButtonElement && trigger.disabled)
  ) {
    trigger.focus({ preventScroll: true });
  }
}

export function time(value: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(value),
  );
}

export function receiptLine(r: Pick<Receipt, 'outcome' | 'option'>): string {
  if (r.outcome === 'agreed') return 'Option ' + String(r.option) + ' agreed';
  return r.outcome === 'unavailable' ? 'Unavailable' : 'No agreement';
}
