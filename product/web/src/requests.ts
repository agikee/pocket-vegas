import type { Friend, MeetingRow, Receipt, RequestRow, SignedInState } from './types.ts';
import { hosted, nextActionPanel } from './onboarding.ts';
import { receiptLine, h, icon, link, heading, empty, submit, friendLabel, time } from './ui.ts';
import { meetingAdvice } from './decision-help.ts';
import { agentHostCapabilities } from './readiness.ts';

export function formatReceiptText(r: Receipt & { releasedAt?: string | null }): string {
  const lines = [
    'PocketVegas decision receipt',
    'Result: ' + receiptLine(r),
    'With: ' + r.friend,
    'Proposal reference: ' + r.proposal,
    'Receipt ID: ' + r.id,
  ];
  if (r.releasedAt) {
    lines.push('Released: ' + time(r.releasedAt));
  }
  return lines.join('\n');
}

export function formatReceiptJson(
  r: Pick<Receipt, 'id' | 'friend' | 'proposal' | 'option' | 'outcome'>,
): string {
  return JSON.stringify(
    {
      id: r.id,
      friend: r.friend,
      proposal: r.proposal,
      option: r.option ?? null,
      outcome: r.outcome,
    },
    null,
    2,
  );
}

export function formatCountdown(releaseAt: string | null | undefined, nowMs = Date.now()): string {
  if (!releaseAt) return 'Awaiting release';
  const target = Date.parse(releaseAt);
  if (Number.isNaN(target)) return 'Awaiting release';
  const diff = Math.ceil((target - nowMs) / 1000);
  if (diff <= 0) return 'Releasing decision…';
  if (diff >= 60) {
    const mins = Math.floor(diff / 60);
    const secs = diff % 60;
    return 'Decision releases in ' + mins + 'm ' + secs + 's';
  }
  return 'Decision releases in ' + diff + 's';
}

export function countdownMarkup(releaseAt: string | null | undefined): string {
  if (!releaseAt || Number.isNaN(Date.parse(releaseAt))) {
    return '<p class="note">Awaiting release</p>';
  }
  return (
    '<p class="countdown" data-release-at="' +
    h(releaseAt) +
    '">' +
    icon('clock') +
    '<span data-countdown-text>' +
    h(formatCountdown(releaseAt)) +
    '</span></p>'
  );
}

export function commandFields(s: SignedInState, agentId: string): string {
  const agent = s.agents.find((a) => a.id === agentId);
  const people = s.friends.filter((f) => f.state === 'accepted');
  const target = people.find((f) => f.id === agent?.accessFriend);
  const actions: Array<[string, string]> = [];
  if (agent?.scopes.includes('receipts')) actions.push(['receipt', 'Show my latest receipt']);
  if (agent?.scopes.includes('friends')) {
    actions.push(['friends', 'List my friends']);
    if (people.length) actions.push(['inspect', 'Check invitation permission']);
  }
  if (agent?.scopes.includes('access') && agent.accessFields.includes('invite') && target) {
    actions.push(['allow', 'Allow invitations'], ['stop', 'Stop invitations']);
  }
  if (!actions.length) {
    return '<p class="note">This agent has no configuration or receipt actions. Manage its permissions in Agents.</p>';
  }
  const firstAction = actions[0]?.[0] ?? '';
  const needFriend = ['inspect', 'allow', 'stop'].includes(firstAction);
  return (
    '<label class="field">Action<select name="action" aria-label="Action">' +
    actions.map(([value, label]) => '<option value="' + value + '">' + label + '</option>').join('') +
    '</select></label>' +
    (people.length
      ? '<label class="field" data-command-friend ' +
        (needFriend ? '' : 'hidden') +
        '>Friend<select name="friend" aria-label="Friend"></select></label>'
      : '') +
    '<div class="form-foot">' +
    submit('Send to my agent') +
    '</div>'
  );
}

export function syncFriends(form: HTMLFormElement, s: SignedInState): void {
  const label = form.querySelector<HTMLElement>('[data-command-friend]');
  if (!label) return;
  const actionSelect = form.elements.namedItem('action') as HTMLSelectElement | null;
  const agentSelect = form.elements.namedItem('agent') as HTMLSelectElement | null;
  const friendSelect = form.elements.namedItem('friend') as HTMLSelectElement | null;
  if (!actionSelect || !agentSelect || !friendSelect) return;

  const action = actionSelect.value;
  const agent = s.agents.find((a) => a.id === agentSelect.value);
  label.hidden = !['inspect', 'allow', 'stop'].includes(action);
  const choices = s.friends.filter(
    (f) => f.state === 'accepted' && (action === 'inspect' || f.id === agent?.accessFriend),
  );
  friendSelect.replaceChildren(
    ...choices.map((f) => new Option(friendLabel(f, s.friends), f.id)),
  );
}

function agentPanel(s: SignedInState): string {
  const linked = s.agents.filter((a) => a.state === 'linked' && !hosted(a.host));
  const firstLinked = linked[0];
  return (
    heading(
      'Agent controls',
      'Send a PocketVegas instruction to your linked agent.',
      link('All requests', 'requests'),
    ) +
    '<div class="columns"><section>' +
    (firstLinked
      ? '<form class="paper-panel" data-op="command"><label class="field">Your agent<select name="agent" aria-label="Your agent">' +
        linked.map((a) => '<option value="' + h(a.id) + '">' + h(a.name) + '</option>').join('') +
        '</select></label><div data-command-fields>' +
        commandFields(s, firstLinked.id) +
        '</div></form>'
      : empty(
          'Link a local agent',
          'The console sends instructions to a local connector. In remote MCP apps such as Claude.ai, ChatGPT, or Meta Muse, ask your agent directly.',
          link('Link an agent', 'agents/link'),
        )) +
    '<div id="chat-result" role="status"></div></section><aside class="side"><h2 class="panel-title">Starting a decision?</h2><p class="note">Ask in your agent’s own app. Your agent can use your private information there and send the options you approve.</p></aside></div>'
  );
}

function pendingExpiryNote(expiresAt: string | null | undefined): string {
  if (!expiresAt) return 'Awaiting reply';
  const target = Date.parse(expiresAt);
  if (Number.isNaN(target)) return 'Awaiting reply';
  const mins = Math.ceil((target - Date.now()) / 60000);
  if (mins > 0 && mins <= 10) {
    return 'Waiting for reply · expires in ' + mins + 'm';
  }
  return 'Awaiting reply';
}

function friendHandlesByName(friends: Friend[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const f of friends) {
    const nameKey = f.peer.name.trim().toLowerCase();
    const handle = f.peer.handle?.trim().replace(/^@+/, '').toLowerCase();
    if (!nameKey || !handle) continue;
    const list = map.get(nameKey);
    if (list) {
      if (!list.includes(handle)) list.push(handle);
    } else {
      map.set(nameKey, [handle]);
    }
  }
  return map;
}

function requestCard(r: RequestRow, handles: string[] = []): string {
  const statusBadge =
    r.status === 'approved'
      ? 'Awaiting release'
      : r.direction === 'received'
        ? 'Incoming'
        : 'Sent for approval';
  const expiryNote =
    r.status === 'pending' && r.direction !== 'received' ? pendingExpiryNote(r.expiresAt) : '';
  const timing =
    r.status === 'approved'
      ? countdownMarkup(r.releaseAt)
      : expiryNote
        ? '<p class="note">' + h(expiryNote) + '</p>'
        : '';
  const meta =
    '<p class="request-meta">' +
    r.optionCount +
    ' numbered option' +
    (r.optionCount === 1 ? '' : 's') +
    ' · Proposal <code class="share-code">' +
    h(r.proposal) +
    '</code></p>';
  let actions = '';
  if (r.status === 'pending' && r.direction === 'received') {
    const reqIdEl = 'req-id-' + r.id.replace(/[^a-zA-Z0-9_-]/g, '');
    actions =
      '<p class="note">Review and answer in your agent’s own app.</p>' +
      '<details class="request-details"><summary data-chat-choice="' +
      h(r.id) +
      '">Receive in a dedicated chat</summary><p>Using a local connector in a dedicated chat? Use this request ID when starting chat-mcp. If your receiving agent is a remote MCP app (such as Claude.ai or ChatGPT), ask it directly to check pending requests.</p>' +
      '<div class="share-code-row"><code id="' +
      h(reqIdEl) +
      '">' +
      h(r.id) +
      '</code><button type="button" class="text-button" data-copy-setup="' +
      h(reqIdEl) +
      '">Copy ID</button></div></details><div class="request-actions"><button class="secondary" data-decline="' +
      h(r.id) +
      '">Decline</button></div>';
  } else if (r.status === 'pending' || r.status === 'approved') {
    actions =
      '<div class="request-actions"><button class="text-button" data-withdraw="' +
      h(r.id) +
      '">Withdraw</button></div>';
  }
  const searchText = [r.friend, ...handles, r.status, statusBadge, expiryNote, r.proposal, r.id]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return (
    '<article class="request-panel" data-request-search="' +
    h(searchText) +
    '"><div class="request-head"><h3>' +
    h(r.friend) +
    '</h3><span class="request-status" data-status="' +
    h(r.status) +
    '">' +
    h(statusBadge) +
    '</span></div>' +
    timing +
    meta +
    actions +
    '</article>'
  );
}

const meetingStates: Record<string, readonly [string, string]> = {
  pending: ['Pending', 'Waiting for the receiving agent to answer. Check this request in the same chat.'],
  deciding: ['Awaiting result', 'The receiving agent answered.'],
  agreed: ['Agreed', 'Both agents agreed. An invitation has yet to be confirmed.'],
  booked: ['Booked', 'The sending agent confirmed the invitation with its provider.'],
  declined: ['Declined', 'This request ended without an agreement.'],
  withdrawn: ['Withdrawn', 'An owner withdrew this request.'],
  expired: ['Expired', 'The time to answer this request has passed.'],
  unavailable: ['Unavailable', 'This request could not continue.'],
};

export function meetingStatus(m: MeetingRow): string {
  if (m.findTime && m.status === 'agreed') return 'Time agreed';
  return meetingStates[m.status]?.[0] ?? 'Status unavailable';
}

export function meetingList(
  meetings: MeetingRow[],
  latest = false,
  requests: RequestRow[] = [],
  friends: Friend[] = [],
): string {
  if (!meetings.length) return '';
  const items = latest ? meetings.slice(0, 1) : meetings;
  const rows = items
    .map((m) => {
      const detail =
        m.status === 'pending'
          ? meetingStates.pending![1]
          : m.status === 'deciding'
            ? meetingStates.deciding![1]
            : m.findTime && m.status === 'agreed'
              ? 'Ask your agent for the time in your time zone.'
              : meetingAdvice(m.status, Boolean(m.findTime)) ||
                meetingStates[m.status]?.[1] ||
                'Check again for an update.';
      const countdown = m.status === 'deciding' ? countdownMarkup(m.releaseAt) : '';
      let action = '';
      if (
        !latest &&
        requests.some((r) => r.id === m.id && ['pending', 'approved'].includes(r.status))
      ) {
        if (m.status === 'pending' && m.direction === 'received') {
          action = '<button class="text-button" data-decline="' + h(m.id) + '">Decline request</button>';
        } else if (m.status === 'pending' || m.status === 'deciding') {
          action = '<button class="text-button" data-withdraw="' + h(m.id) + '">Withdraw request</button>';
        }
      }
      const person = friends.find((friend) => friend.id === m.friendId);
      const name = person ? friendLabel(person, friends) : m.friend;
      return (
        '<article class="meeting-row" data-meeting-state="' +
        h(m.status) +
        '"><div class="meeting-meta"><p>' +
        h((m.direction === 'sent' ? 'To ' : 'From ') + name) +
        '</p><h3>' +
        h(meetingStatus(m)) +
        '</h3></div><p class="note">' +
        h(detail) +
        '</p>' +
        countdown +
        action +
        '</article>'
      );
    })
    .join('');
  const title = latest ? 'Latest meeting request' : 'Meeting requests';
  return (
    '<section class="meeting-section"><div class="meeting-heading"><h2 class="' +
    (latest ? 'section-title' : 'panel-title') +
    '">' +
    title +
    '</h2>' +
    (latest ? link('All requests', 'requests') : '') +
    '</div>' +
    rows +
    '</section>'
  );
}

export function requestsPage(s: SignedInState, controls: boolean): string {
  if (controls) return agentPanel(s);
  const meetings = s.meetings;
  const meetingIds = new Set(meetings.map((m) => m.id));
  const receipts = s.receipts.filter((r) => r.kind !== 'meeting' && !meetingIds.has(r.id));
  const open = s.requests.filter(
    (r) =>
      r.kind !== 'meeting' &&
      !meetingIds.has(r.id) &&
      ['pending', 'approved'].includes(r.status) &&
      !receipts.some((v) => v.id === r.id),
  );
  const generic = !meetings.length || open.length > 0 || receipts.length > 0;
  const totalItems = open.length + receipts.length;
  const showFilter = (open.length > 0 && receipts.length > 0) || receipts.length >= 3;
  const showSearch = totalItems >= 4;
  const filterTabs = showFilter
    ? '<div class="requests-filter" role="group" aria-label="Filter requests">' +
      '<button type="button" class="requests-filter-btn" data-requests-filter="all" aria-pressed="true">All <span class="filter-num">' +
      totalItems +
      '</span></button>' +
      '<button type="button" class="requests-filter-btn" data-requests-filter="open" aria-pressed="false">Open <span class="filter-num">' +
      open.length +
      '</span></button>' +
      '<button type="button" class="requests-filter-btn" data-requests-filter="receipts" aria-pressed="false">Receipts <span class="filter-num">' +
      receipts.length +
      '</span></button></div>'
    : '';
  const handlesByName = friendHandlesByName(s.friends);
  const searchBar = showSearch
    ? '<div class="friend-filter-bar requests-search-bar">' +
      '<label class="sr-only" for="requests-filter-input">Filter requests and receipts by friend, @handle, outcome, or ID</label>' +
      '<input id="requests-filter-input" type="search" class="friend-filter-input" data-requests-search placeholder="Filter by friend, @handle, or ID" autocomplete="off" spellcheck="false">' +
      '<span class="friend-filter-count" data-requests-search-count aria-live="polite"></span></div>'
    : '';
  const filterBar =
    showFilter || showSearch
      ? '<div class="requests-toolbar">' +
        filterTabs +
        searchBar +
        '</div>' +
        (showSearch
          ? '<div class="empty-state requests-filter-empty" data-requests-search-empty hidden>' +
            '<p class="note" data-requests-search-empty-text></p>' +
            '<button type="button" class="text-button" data-clear-requests-search>Clear filter</button></div>'
          : '')
      : '';
  const practiceReady =
    receipts.length === 0 &&
    open.length === 0 &&
    s.agents.some(
      (a) =>
        a.state === 'linked' &&
        Boolean(a.verifiedAt) &&
        agentHostCapabilities(a.host).practice &&
        a.scopes.includes('requests') &&
        a.scopes.includes('receipts'),
    );
  const practiceEmptyAction = practiceReady
    ? '<div class="empty-practice-action"><span class="sr-only" id="requests-practice-prompt">Pick a dinner spot with the practice agent.</span>' +
      '<button type="button" class="secondary" data-copy-setup="requests-practice-prompt">Copy practice prompt</button></div>'
    : '';
  const roomIsolationNote =
    '<section class="boundary-assurance requests-boundary-note" data-requests-boundary-note aria-label="Temporary room isolation">' +
    '<p class="boundary-label can-see">' +
    icon('lock') +
    'Temporary room isolation</p>' +
    '<p class="note">Every decision runs inside a disposable kernel-isolated room with no network access. Room dialogue is discarded on close and never written to receipts or logs.</p>' +
    link('Kernel room isolation', 'security/isolation') +
    '</section>';
  return (
    heading(
      'Requests',
      'Review decisions between your agent and a friend’s agent.',
      link('Agent controls', 'requests/agent'),
    ) +
    '<div class="columns"><div class="stack">' +
    meetingList(meetings, false, s.requests, s.friends) +
    (generic
      ? filterBar +
        '<section data-requests-section="open"><h2 class="panel-title">Open requests</h2>' +
        (open.length
          ? open
              .map((r) => requestCard(r, handlesByName.get(r.friend.trim().toLowerCase()) ?? []))
              .join('')
          : empty('No open requests', 'When an agent sends a proposal, you’ll see it here.')) +
        '</section><section data-requests-section="receipts"><h2 class="panel-title">Decision receipts</h2>' +
        (receipts.length
          ? receipts
              .map((r) => {
                const line = receiptLine(r);
                const label = 'Copy receipt for ' + line + ' with ' + r.friend;
                const handles = handlesByName.get(r.friend.trim().toLowerCase()) ?? [];
                const searchText = [r.friend, ...handles, line, r.outcome, r.proposal, r.id]
                  .filter(Boolean)
                  .join(' ')
                  .toLowerCase();
                return (
                  '<div class="report-line" data-request-search="' +
                  h(searchText) +
                  '"><div><strong>' +
                  h(line) +
                  '</strong><p>With ' +
                  h(r.friend) +
                  '</p></div><div class="report-actions"><button type="button" class="text-button" data-copy-receipt="' +
                  h(r.id) +
                  '" aria-label="' +
                  h(label) +
                  '">Copy receipt</button><button type="button" class="text-button" data-receipt="' +
                  h(r.id) +
                  '">View receipt</button></div></div>'
                );
              })
              .join('')
          : empty(
              'No receipts yet',
              'After a decision, both owners can see the outcome here.',
              practiceEmptyAction,
            )) +
        '</section>'
      : '') +
    '</div><aside class="side">' +
    nextActionPanel(s) +
    roomIsolationNote +
    '</aside></div>'
  );
}
