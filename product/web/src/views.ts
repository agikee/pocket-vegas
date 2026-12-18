import type {
  Agent,
  EmailPending,
  Friend,
  GooglePending,
  Notice,
  PeerInfo,
  Receipt,
  SignedInState,
} from './types.ts';
import { deletionSettings } from './account-actions.ts';
import {
  receiptLine,
  h,
  icon,
  link,
  submit,
  heading,
  empty,
  check,
  field,
  avatar,
  agentTile,
  consent,
  time,
  friendLabel,
} from './ui.ts';
import {
  nextActionPanel,
  canReceiveRequests,
  cloudUnavailable,
  connectionPanel,
  hosted,
  hostGroup,
  hostGuideMarkup,
  hostName,
  hostSelect,
  hostNote,
  hostSubmitLabel,
  linkBoundaryNote,
  stateLabel,
  supportsAction,
} from './onboarding.ts';
import { countdownMarkup, formatReceiptJson, meetingList } from './requests.ts';
import { agentHostCapabilities } from './readiness.ts';

export const permissions: Record<string, string> = {
  friends: 'Manage friends and inspect permissions',
  access: 'Manage permissions for one friend',
  requests: 'Create and answer decision requests',
  receipts: 'Read decision receipts',
};

const fieldNames: Record<string, string> = {
  invite: 'Request invitations',
  profile: 'Change which details my delegate can use',
};

function publicHandle(value = '', signupMode = false): string {
  const defaultHelp =
    (signupMode ? 'Friends can find you by this handle. You can change it in Settings. ' : '') +
    'Use 3-40 letters, numbers or underscores. Start with a letter.';
  return (
    '<div class="field public-handle"><label for="public-handle">Public handle</label><div class="handle-input"><span aria-hidden="true">@</span>' +
    '<input id="public-handle" name="handle" type="text" required maxlength="41" placeholder="yourname" autocomplete="off" autocapitalize="none" spellcheck="false" value="' +
    h(value) +
    '" aria-describedby="handle-help"></div>' +
    '<p id="handle-help" class="note" data-default-help="' +
    h(defaultHelp) +
    '">' +
    h(defaultHelp) +
    '</p></div>'
  );
}

function personName(peer: PeerInfo): string {
  return (
    '<span class="person-name"><strong>' +
    h(peer.name) +
    '</strong>' +
    (peer.handle ? '<small>@' + h(peer.handle) + '</small>' : '') +
    '</span>'
  );
}

export function policyAvailable(notice: Notice | undefined): boolean {
  if (!notice) return false;
  const populated = (value: unknown): boolean => typeof value === 'string' && value.trim().length > 0;
  return (
    [notice.version, notice.termsVersion, notice.privacyVersion, notice.termsText, notice.text].every(
      populated,
    ) &&
    Array.isArray(notice.privacyParagraphs) &&
    notice.privacyParagraphs.length > 0 &&
    notice.privacyParagraphs.every(populated)
  );
}

function unavailablePolicy(): string {
  return '<div role="alert" class="policy-failure"><p>The current terms and privacy notice are unavailable. Reload to try again.</p><button type="button" class="secondary" data-retry>Reload</button></div>';
}

export type EmailStepKind = 'check' | 'waiting' | 'verify' | 'switch' | 'expired';

export function emailStep(step: EmailStepKind, recipient = ''): string {
  const steps: Record<EmailStepKind, readonly [string, string, string?, string?]> = {
    check: [
      'Check your email',
      'Delivery can take a few minutes. Check your inbox and spam folder. You can open the link on another device.',
      'email-resend',
      'Send another link',
    ],
    waiting: [
      'Check your email',
      'Open the PocketVegas verification link to continue. If you need another link, enter your email again.',
    ],
    verify: [
      'Verify your email',
      'Continue to choose a password and finish creating your account.',
      'email-open',
      'Verify and continue',
    ],
    switch: [
      'Continue with another account?',
      'You’re signed in to PocketVegas. Sign out to use this signup link.',
      'email-switch',
      'Sign out and continue',
    ],
    expired: [
      'This link is no longer available',
      'Request a new link to finish signing up. If you already created your account, you can sign in.',
    ],
  };
  const [title, copy, op, action] = steps[step];
  return (
    heading(title) +
    '<div class="entry-form">' +
    (recipient ? '<p class="google-identity"><strong>' + h(recipient) + '</strong></p>' : '') +
    '<p>' +
    h(copy) +
    '</p>' +
    (op && action ? '<form data-op="' + op + '">' + submit(action) + '</form>' : '') +
    (step === 'check' ? '<p class="note" data-resend-status role="status"></p>' : '') +
    (step === 'switch'
      ? link('Keep using this account', 'desk')
      : link(
          ['expired', 'waiting'].includes(step) ? 'Request a new link' : 'Use a different email',
          'signup',
        )) +
    '</div>'
  );
}

export function signup(
  notice: Notice,
  login = false,
  google: GooglePending | null = null,
  status = '',
  verifiedEmail: EmailPending | null = null,
): string {
  const agreement =
    '<div class="signup-agreement"><input type="checkbox" id="signup-agreement" name="agreementAccepted" required autocomplete="off" aria-label="I agree to the Terms of Service and Privacy Notice.">' +
    '<span><label for="signup-agreement">I agree to the</label> <a id="signup-terms-link" href="#terms/service">Terms of Service</a> and <a id="signup-privacy-link" href="#terms/privacy">Privacy Notice</a>.</span></div>';
  const emailStart = Boolean(notice.emailSignup) && !verifiedEmail && !login && !google;
  const title = google?.link
    ? 'Connect Google to your account'
    : google || verifiedEmail
      ? 'Finish creating your account'
      : login
        ? 'Welcome back'
        : 'Create your account';
  const op = emailStart
    ? 'email-start'
    : google?.link
      ? 'google-link'
      : login
        ? 'login'
        : 'signup';
  const start =
    notice.googleLogin && !google && !verifiedEmail
      ? '<button type="button" class="google-login" data-google-start><img src="/assets/google-g.webp" width="20" height="20" alt="">Continue with Google</button><div class="auth-divider">or use email</div>'
      : '';
  const activeIdentity = google ?? verifiedEmail;
  const identity = activeIdentity
    ? '<p class="google-identity">' +
      (google ? 'Google account' : 'Verified email') +
      ' <strong>' +
      h(activeIdentity.email) +
      '</strong></p>'
    : '';
  const password =
    '<div class="field password-field"><div class="password-label"><label for="login-password">Password</label></div>' +
    '<div class="password-wrap"><input id="login-password" name="password" type="password" autocomplete="current-password" required>' +
    '<button type="button" class="password-toggle" data-toggle-password="login-password" aria-pressed="false" aria-label="Show password">Show</button></div></div>';
  let form: string;
  if (emailStart) {
    form =
      notice.emailSignup === 'unavailable'
        ? '<p role="status">Email signup is temporarily unavailable.</p>'
        : field('Email', 'email', 'email', 'autocomplete="email" maxlength="254" required') +
          (notice.signupInvitation
            ? field('Invitation code', 'inviteCode', 'password', 'required autocomplete="off" spellcheck="false"')
            : '') +
          '<p class="note">You’ll choose your password after you verify your email.</p>' +
          submit('Email me a verification link');
  } else if (google?.link) {
    form =
      '<p>Enter your PocketVegas password to connect this Google account.</p>' +
      password +
      submit('Connect and sign in');
  } else {
    form =
      '<div class="entry-fields">' +
      (!login
        ? field('Your name', 'name', 'text', 'maxlength="70" autocomplete="name" value="' + h(google?.name ?? '') + '" required')
        : '') +
      (!google && !verifiedEmail
        ? field('Email', 'email', 'email', 'autocomplete="username" required')
        : '') +
      '</div>';
    if (login) {
      form += password + '<div class="login-actions">' + submit('Sign in') + link('Forgot password?', 'password') + '</div>';
    } else {
      form += publicHandle('', true);
      if (!google) {
        form +=
          '<div class="field password-field"><div class="password-label"><label for="new-password">Password</label><span class="note" id="password-help">At least 12 characters</span></div>' +
          '<div class="password-wrap"><input id="new-password" name="password" type="password" minlength="12" autocomplete="new-password" required aria-describedby="password-help">' +
          '<button type="button" class="password-toggle" data-toggle-password="new-password" aria-pressed="false" aria-label="Show password">Show</button></div></div>';
      }
      if (notice.signupInvitation && !verifiedEmail) {
        form += field(
          'Invitation code',
          'inviteCode',
          'password',
          'required autocomplete="off" spellcheck="false"',
        );
      }
      form += policyAvailable(notice) ? agreement + submit('Create account') : unavailablePolicy();
    }
  }
  return (
    heading(title) +
    '<div class="entry-layout"><form class="entry-form" data-op="' +
    op +
    '"' +
    (google ? ' data-google-draft="' + h(google.draftId) + '"' : '') +
    (verifiedEmail ? ' data-email-draft="' + h(verifiedEmail.draftId) + '"' : '') +
    '>' +
    (status ? '<p role="status" class="auth-status">' + h(status) + '</p>' : '') +
    start +
    identity +
    form +
    (google
      ? '<button type="button" class="text-button" data-google-start>Use a different Google account</button>'
      : '') +
    '</form><aside class="entry-aside"><h2 class="panel-title">Connect your agent</h2><p>Your agent keeps the private records it consults. You choose which agents can act for you and which friends can send requests.</p><a id="signup-security-link" class="text-button entry-aside-link" href="#security">Security &amp; A2A architecture' +
    icon('arrow') +
    '</a></aside></div>'
  );
}

export function policyPage(
  notice: Notice,
  options: { returnTo?: string; signedIn?: boolean } = {},
): string {
  const { returnTo = '', signedIn = false } = options;
  const destination = returnTo || (signedIn ? 'settings' : 'signup');
  const action = returnTo ? 'Back to signup' : signedIn ? 'Back to Settings' : 'Go to signup';
  const note =
    notice.mode === 'onboarding'
      ? '<p>Your processing permission applies to future conversations. Private requests are unavailable on this installation.</p>'
      : '';
  const title = heading('Terms & Privacy');
  const actions =
    '<div class="policy-actions">' +
    link(action, destination) +
    link('Security & A2A architecture', 'security') +
    '</div>';
  if (!policyAvailable(notice)) return title + unavailablePolicy() + actions;
  return (
    title +
    '<article class="policy-document"><section aria-labelledby="policy-terms"><h2 id="policy-terms" tabindex="-1">Terms of Service</h2>' +
    '<p>' +
    h(notice.termsText) +
    '</p></section>' +
    '<section aria-labelledby="policy-privacy"><h2 id="policy-privacy" tabindex="-1">Privacy Notice</h2>' +
    notice.privacyParagraphs.map((paragraph) => '<p>' + h(paragraph) + '</p>').join('') +
    '<h3>' +
    h(notice.processor || 'External model') +
    ' processing</h3><p>' +
    h(notice.text) +
    '</p>' +
    note +
    '</section><p class="policy-versions">Terms version ' +
    h(notice.termsVersion) +
    ' · Privacy version ' +
    h(notice.privacyVersion) +
    '</p>' +
    actions +
    '</article>'
  );
}

export function securityPage(options: { signedIn?: boolean; returnTo?: string } = {}): string {
  const { signedIn = false, returnTo = '' } = options;
  const origin = typeof location !== 'undefined' ? location.origin : 'https://pocketvegas.dev';
  const sampleReceiptJson = formatReceiptJson({
    id: '9f8c2d10-4b7a-4e21-8c3f-6a1d9e02b415',
    friend: 'Jane',
    proposal: '3c7e5a82-1d94-4f08-b6a2-8e4c1f70a932',
    option: 2,
    outcome: 'agreed',
  });
  const actions = signedIn
    ? link('Back to Desk', 'desk') +
      link('Open Settings', 'settings') +
      link('Read Terms & Privacy', 'terms')
    : returnTo
      ? link('Back to signup', returnTo, 'primary') +
        link('Back to home', 'home') +
        link('Read Terms & Privacy', 'terms')
      : link('Create account', 'signup', 'primary') +
        link('Back to home', 'home') +
        link('Read Terms & Privacy', 'terms');
  return (
    heading(
      'Security & A2A architecture',
      'How PocketVegas isolates temporary agent rooms and limits every outcome to five authorized fields.',
    ) +
    '<div class="columns security-layout">' +
    '<article class="policy-document security-document">' +
    '<section aria-labelledby="security-threat-model">' +
    '<h2 id="security-threat-model" tabindex="-1">A2A threat model</h2>' +
    '<p>When two personal agents coordinate, each agent holds private context its owner never wants disclosed. PocketVegas enforces an explicit containment boundary between what enters a temporary room and what can leave.</p>' +
    '<div class="security-boundary">' +
    '<div>' +
    '<h3 class="boundary-label can-see">' +
    icon('check') +
    'Enters the temporary room</h3>' +
    '<ul class="boundary-list">' +
    '<li>Approved option numbers submitted by each agent</li>' +
    '<li>Optional profile fields or one private opening statement explicitly allowed for that friend</li>' +
    '<li>Room replies exchanged between the two temporary delegates (visible to the configured external model processor only while both owners grant processing consent)</li>' +
    '</ul></div>' +
    '<div>' +
    '<h3 class="boundary-label cannot-see">' +
    icon('lock') +
    'Never leaves the room or your machine</h3>' +
    '<ul class="boundary-list">' +
    '<li>Option labels, private questions, raw calendars, and unpermitted local records stay with your agent</li>' +
    '<li>Room dialogue, accidental overshares, and prompt-injection attempts stay trapped in memory and are discarded on close</li>' +
    '<li>Your friend field allowlist and daily request cap are never revealed to your friend or the room</li>' +
    '</ul></div>' +
    '</div></section>' +
    '<section aria-labelledby="security-isolation">' +
    '<h2 id="security-isolation" tabindex="-1">Kernel room isolation</h2>' +
    '<p>Every conversation runs in a fresh, disposable Linux process compiled in native Rust with no JIT compiler or VM runtime. Before reading sealed room inputs, the guest restricts itself with kernel-enforced boundaries.</p>' +
    '<dl class="security-specs">' +
    '<div><dt>Guest runtime</dt><dd>Compiled native Rust binary (<code class="spec-token">pv-room-guest</code>) starting in about 8&nbsp;ms on production Linux, spawned fresh per room and terminated on close.</dd></div>' +
    '<div><dt>Non-dumpable memory</dt><dd><code class="spec-token">PR_SET_DUMPABLE=0</code> marks guest memory non-dumpable, blocking core dumps and external memory inspection.</dd></div>' +
    '<div><dt>Filesystem confinement</dt><dd><code class="spec-token">Landlock</code> removes filesystem access after startup so the running guest cannot read or write host files.</dd></div>' +
    '<div><dt>Syscall filtering</dt><dd><code class="spec-token">seccomp-BPF</code> blocks network sockets, <code class="spec-token">exec</code>, and <code class="spec-token">ptrace</code> inside the room process.</dd></div>' +
    '<div><dt>Memory zeroization</dt><dd><code class="spec-token">ZeroizeOnDrop</code> explicitly wipes sealed inputs, room tokens, and dialogue from memory when the room closes. Nothing is written to logs or future rooms.</dd></div>' +
    '</dl></section>' +
    '<section aria-labelledby="security-receipt-contract">' +
    '<h2 id="security-receipt-contract" tabindex="-1">Five-field receipt contract</h2>' +
    '<p>An independent decision worker (<code class="spec-token">pv-decision-worker</code>) compares each side’s approved option numbers and picks the lowest overlapping number, or records no agreement. The worker never reads room dialogue, so remarks or prompt injections cannot enter a receipt.</p>' +
    '<dl class="security-specs security-contract">' +
    '<div><dt><code class="spec-token">id</code></dt><dd>Unique identifier for the completed decision request.</dd></div>' +
    '<div><dt><code class="spec-token">friend</code></dt><dd>Display name of the connected friend participating in the room.</dd></div>' +
    '<div><dt><code class="spec-token">proposal</code></dt><dd>Reference UUID linking each owner’s local agent back to its private option meanings.</dd></div>' +
    '<div><dt><code class="spec-token">option</code></dt><dd>Lowest overlapping option number when both sides agree, or <code class="spec-token">null</code> when no agreement is reached.</dd></div>' +
    '<div><dt><code class="spec-token">outcome</code></dt><dd>Authorized decision state only: agreed, no agreement, or unavailable.</dd></div>' +
    '</dl>' +
    '<p>Both owners receive the same five authorized fields. Each personal agent translates <code class="spec-token">option</code> locally using its own private option labels.</p>' +
    '<details class="request-details security-sample-receipt" data-sample-receipt-details>' +
    '<summary>Inspect sample 5-field receipt JSON</summary>' +
    '<pre class="json-block receipt-json"><code id="sample-receipt-json" tabindex="0">' +
    h(sampleReceiptJson) +
    '</code></pre>' +
    '<div class="security-sample-actions">' +
    '<button type="button" class="secondary" data-copy-setup="sample-receipt-json" aria-label="Copy sample 5-field receipt JSON">Copy JSON</button>' +
    '</div></details>' +
    '</section>' +
    '<section aria-labelledby="security-owner-control">' +
    '<h2 id="security-owner-control" tabindex="-1">Owner control and revocability</h2>' +
    '<dl class="security-specs">' +
    '<div><dt>Directional friend grants</dt><dd>Allow or turn off incoming requests per friend independently, with per-friend UTC daily request caps (1 to 256).</dd></div>' +
    '<div><dt>Delegate field allowlists</dt><dd>Set default delegate fields in Settings and override or restrict any friend on their detail page.</dd></div>' +
    '<div><dt>Scoped revocable credentials</dt><dd>OAuth 2.1 tokens, 90-day Bearer tokens, and local connector credentials carry explicit action scopes and revoke immediately on disconnect.</dd></div>' +
    '<div><dt>Withdrawable processor consent</dt><dd>External model processing requires explicit consent from both owners and can be turned off anytime in Settings to stop future model calls.</dd></div>' +
    '</dl></section>' +
    '<section aria-labelledby="security-discovery">' +
    '<h2 id="security-discovery" tabindex="-1">Agent discovery and verified provenance</h2>' +
    '<p>Public discovery endpoints let A2A and MCP clients inspect PocketVegas capabilities and OAuth metadata over HTTPS without guessing URLs. Discovery is strictly separate from trust: an agent cannot reach you unless you approve its owner’s @handle friendship, enable directional invitation grants, and keep scoped credentials active.</p>' +
    '<dl class="security-specs security-endpoints">' +
    '<div><dt>A2A Agent Card</dt><dd><div class="security-endpoint-row">' +
    '<code class="security-endpoint-url" id="discovery-agent-card" tabindex="0">' +
    h(origin + '/.well-known/agent-card.json') +
    '</code>' +
    '<button type="button" class="secondary" data-copy-setup="discovery-agent-card" aria-label="Copy A2A Agent Card URL">Copy</button>' +
    '</div></dd></div>' +
    '<div><dt>OAuth 2.1 metadata</dt><dd><div class="security-endpoint-row">' +
    '<code class="security-endpoint-url" id="discovery-oauth-metadata" tabindex="0">' +
    h(origin + '/.well-known/oauth-authorization-server') +
    '</code>' +
    '<button type="button" class="secondary" data-copy-setup="discovery-oauth-metadata" aria-label="Copy OAuth 2.1 metadata URL">Copy</button>' +
    '</div></dd></div>' +
    '<div><dt>MCP resource metadata</dt><dd><div class="security-endpoint-row">' +
    '<code class="security-endpoint-url" id="discovery-protected-resource" tabindex="0">' +
    h(origin + '/.well-known/oauth-protected-resource/mcp') +
    '</code>' +
    '<button type="button" class="secondary" data-copy-setup="discovery-protected-resource" aria-label="Copy MCP resource metadata URL">Copy</button>' +
    '</div></dd></div>' +
    '<div><dt>Streamable HTTP MCP</dt><dd><div class="security-endpoint-row">' +
    '<code class="security-endpoint-url" id="discovery-mcp-endpoint" tabindex="0">' +
    h(origin + '/mcp') +
    '</code>' +
    '<button type="button" class="secondary" data-copy-setup="discovery-mcp-endpoint" aria-label="Copy Streamable HTTP MCP URL">Copy</button>' +
    '</div></dd></div>' +
    '<div><dt>Security contact</dt><dd><div class="security-endpoint-row">' +
    '<code class="security-endpoint-url" id="discovery-security-txt" tabindex="0">' +
    h(origin + '/.well-known/security.txt') +
    '</code>' +
    '<button type="button" class="secondary" data-copy-setup="discovery-security-txt" aria-label="Copy security.txt URL">Copy</button>' +
    '</div></dd></div>' +
    '</dl>' +
    '<div class="security-verify">' +
    '<div class="security-verify-bar">' +
    '<button type="button" class="secondary" data-verify-agent-card>Verify live card</button>' +
    '<span class="note">Fetches <code class="spec-token">/.well-known/agent-card.json</code>, <code class="spec-token">/.well-known/oauth-authorization-server</code>, <code class="spec-token">/.well-known/oauth-protected-resource/mcp</code>, and <code class="spec-token">/.well-known/security.txt</code> from this origin with credentials omitted.</span>' +
    '</div>' +
    '<div class="security-verify-result" data-verify-card-result role="status" aria-live="polite" hidden></div>' +
    '</div>' +
    '</section>' +
    '<div class="policy-actions">' +
    actions +
    '</div></article>' +
    '<aside class="side security-aside">' +
    '<div><h2 class="panel-title">On this page</h2>' +
    '<nav aria-label="Security sections" class="security-toc">' +
    '<a href="#security/threat-model">A2A threat model</a>' +
    '<a href="#security/isolation">Kernel room isolation</a>' +
    '<a href="#security/receipt-contract">Five-field receipt contract</a>' +
    '<a href="#security/owner-control">Owner control and revocability</a>' +
    '<a href="#security/discovery">Agent discovery and provenance</a>' +
    '</nav></div>' +
    '<div class="security-invariants-block"><h2 class="panel-title">Key invariants</h2>' +
    '<ul class="security-invariants">' +
    '<li>~8&nbsp;ms native Rust guest per room</li>' +
    '<li>0 bytes of room dialogue persisted</li>' +
    '<li>5 authorized receipt fields only</li>' +
    '<li>Consent withdrawable anytime in Settings</li>' +
    '</ul></div>' +
    '</aside></div>'
  );
}

function friendTable(s: SignedInState, onFriends = false): string {
  const list = s.friends.filter((f) => f.state === 'accepted');
  if (!list.length) {
    return empty(
      'No friends yet',
      s.notice.mode === 'onboarding'
        ? 'Find a friend by handle to save your sharing permissions.'
        : 'Send a friend request to coordinate through your agents.',
      onFriends
        ? '<button type="button" class="text-button" data-add-friend>Add a friend</button>'
        : link('Open Friends', 'friends'),
    );
  }
  const access = (g: { invite: boolean }): string =>
    '<span class="access ' +
    (g.invite ? 'yes' : '') +
    '"><i aria-hidden="true"></i>' +
    (g.invite ? 'Allowed' : 'Off') +
    '</span>';
  const filterBar =
    onFriends && list.length >= 4
      ? '<div class="friend-filter-bar"><label class="sr-only" for="friend-filter-input">Filter friends by name or handle</label>' +
        '<input id="friend-filter-input" type="search" class="friend-filter-input" data-friend-filter placeholder="Filter friends by name or @handle" autocomplete="off" spellcheck="false">' +
        '<span class="friend-filter-count" data-friend-filter-count aria-live="polite"></span></div>'
      : '';
  const filterEmpty =
    onFriends && list.length >= 4
      ? '<div class="empty-state friend-filter-empty" data-friend-filter-empty hidden><p class="note" data-friend-filter-empty-text></p>' +
        '<button type="button" class="text-button" data-clear-friend-filter>Clear filter</button></div>'
      : '';
  return (
    filterBar +
    '<table class="friend-table"><thead><tr><th>Friend</th><th>They can ask you</th><th>You can ask them</th><th><span class="sr-only">Manage</span></th></tr></thead><tbody>' +
    list
      .map(
        (f, i) =>
          '<tr data-friend-search="' +
          h((f.peer.name + ' ' + (f.peer.handle ?? '')).toLowerCase()) +
          '"><td><a class="person entry-link" href="#friend/' +
          f.id +
          '">' +
          avatar(f.peer.name, i) +
          personName(f.peer) +
          '</a></td><td><span class="cell-label">They can ask you</span>' +
          access(f.outgoing) +
          '</td><td><span class="cell-label">You can ask them</span>' +
          access(f.incoming) +
          '</td><td class="edit-cell">' +
          link('Edit', 'friend/' + f.id, 'text-button row-edit') +
          '</td></tr>',
      )
      .join('') +
    '</tbody></table>' +
    filterEmpty
  );
}

function receiptCard(r: Receipt): string {
  const summary = receiptLine(r);
  return (
    '<article class="ticket"><div class="ticket-visual"><div class="ticket-top"><span class="confirmed">' +
    icon('check') +
    'Released</span><span class="ticket-meta">5 fields · Dialogue discarded</span></div>' +
    '<svg class="ticket-watermark" viewBox="0 0 180 130" aria-hidden="true"><g transform="rotate(-28 90 65)" fill="none" stroke="currentColor" stroke-width="2">' +
    '<rect x="20" y="29" width="88" height="64" rx="32"/><rect x="64" y="29" width="88" height="64" rx="32"/></g></svg>' +
    '<div class="ticket-info"><h3 class="ticket-day">' +
    h(summary) +
    '</h3><p class="ticket-person">With ' +
    h(r.friend) +
    '</p><p class="ticket-ref">Proposal ' +
    h(r.proposal.slice(0, 8)) +
    ' · Receipt ' +
    h(r.id.slice(0, 8)) +
    '</p></div></div>' +
    '<div class="ticket-bottom"><p>' +
    icon('lock') +
    'Only the outcome is shared</p><div class="ticket-actions">' +
    '<button type="button" class="text-button" data-copy-receipt="' +
    h(r.id) +
    '" aria-label="Copy receipt for ' +
    h(summary) +
    ' with ' +
    h(r.friend) +
    '">Copy receipt</button>' +
    '<button type="button" class="text-button" data-receipt="' +
    h(r.id) +
    '">View receipt ' +
    icon('arrow') +
    '</button></div></div></article>'
  );
}

function deskAgents(s: SignedInState): string {
  return (
    '<section class="desk-agents"><h2 class="section-title">' +
    (s.agents.length === 1 ? 'Your agent' : 'Your agents') +
    '</h2>' +
    (s.agents.length
      ? s.agents
          .map(
            (a) =>
              '<div class="desk-connection">' +
              agentTile(hosted(a.host)) +
              '<div><a class="entry-link" href="#agent/' +
              h(a.id) +
              '">' +
              h(a.name) +
              '</a><p class="note">' +
              h(stateLabel(a)) +
              (a.host && a.host !== 'generic' ? ' · ' + h(hostName(a.host)) : '') +
              '</p></div></div>',
          )
          .join('') + link('Manage connections', 'agents')
      : '<p class="note">No agent connected yet. Pair a local or remote MCP agent to start decisions.</p>' +
        link('Link an agent', 'agents/link')) +
    '</section>'
  );
}

function resultGuide(r: Receipt): string {
  const prompt = 'What was the outcome of my request with ' + r.friend + '?';
  return (
    '<section class="result-guide"><h2 class="section-title">Understand this result</h2>' +
    '<p>Return to the chat that handled this request. Your agent holds what this option means.</p>' +
    '<div class="prompt-line"><span id="result-prompt" tabindex="-1"><span class="prompt-question">' +
    h(prompt) +
    '</span></span><button type="button" class="secondary" data-copy-setup="result-prompt" data-proposal="' +
    h(r.proposal) +
    '">Copy prompt</button></div></section>'
  );
}

function setupChecklist(s: SignedInState, compact: boolean): string {
  if (s.notice.mode === 'onboarding') return '';
  const verifiedAgent = s.agents.find((a) => a.state === 'linked' && Boolean(a.verifiedAt));
  const pendingAgent = s.agents.find((a) => a.state === 'linked' || a.state === 'pending');
  const step1Done = Boolean(verifiedAgent);
  const step2Done = s.receipts.length > 0 || s.meetings.length > 0;
  const step3Done = s.friends.some((f) => f.state === 'accepted');
  const doneCount = Number(step1Done) + Number(step2Done) + Number(step3Done);
  if (doneCount >= 3) return '';

  const active = !step1Done ? 1 : !step2Done ? 2 : 3;
  const ctaClass = compact ? 'text-button' : 'primary';

  const step1Body = step1Done
    ? '<p class="note">Verified · ' + h(verifiedAgent!.name) + '</p>'
    : active === 1
      ? '<p class="note">' +
        (pendingAgent
          ? 'Finish pairing ' + h(pendingAgent.name) + ' and run the connection check.'
          : 'Pair a local agent (Codex, Claude, Cursor, Windsurf, VS Code, Gemini CLI, Antigravity) or connect a remote MCP agent.') +
        '</p>' +
        (pendingAgent
          ? link('Finish connecting ' + pendingAgent.name, 'agent/' + pendingAgent.id, ctaClass)
          : link('Link an agent', 'agents/link', ctaClass))
      : '<p class="note">Pair a local agent on this computer or connect a remote MCP agent.</p>';

  const practiceAgent = s.agents.find(
    (a) => a.state === 'linked' && Boolean(a.verifiedAt) && agentHostCapabilities(a.host).practice,
  );
  const practiceHasScopes = Boolean(
    practiceAgent &&
      practiceAgent.scopes.includes('requests') &&
      practiceAgent.scopes.includes('receipts'),
  );
  const step2Body = step2Done
    ? '<p class="note">First decision completed.</p>'
    : active === 2
      ? practiceAgent
        ? !practiceHasScopes
          ? '<p class="note">Allow ' +
            h(practiceAgent.name) +
            ' to start requests and read receipts to run a practice room.</p>' +
            link('Review allowed actions', 'agent/' + practiceAgent.id, ctaClass)
          : '<p class="note">Ask ' +
            h(practiceAgent.name) +
            ' in chat. A synthetic partner returns a real five-field receipt.</p>' +
            '<div class="prompt-line"><span id="next-prompt" tabindex="-1">Pick a dinner spot with the practice agent.</span><button type="button" class="secondary" data-copy-setup="next-prompt">Copy prompt</button></div>'
        : '<p class="note">Muse handles identity and friend settings. To try a practice room, link any local or remote MCP agent, or skip ahead and add a friend.</p>' +
          '<div class="step-actions">' +
          link('Link a practice-ready agent', 'agents/link', ctaClass) +
          link('Add a friend', 'friends', 'text-button') +
          '</div>'
      : '<p class="note">Run a private practice decision before adding friends.</p>';

  const step3Body = step3Done
    ? '<p class="note">Friend connected.</p>'
    : active === 3
      ? '<p class="note">Find someone by handle or share your invite link.</p>' +
        link('Add a friend', 'friends', ctaClass)
      : '<p class="note">Find someone by handle or share your invite link.</p>';

  const stepRow = (num: number, title: string, done: boolean, body: string): string => {
    const state = done ? 'done' : active === num ? 'active' : 'upcoming';
    const mark = done ? icon('check') : String(num);
    return (
      '<li class="checklist-step" data-step-state="' +
      state +
      '"><span class="step-mark" aria-hidden="true">' +
      mark +
      '</span><div class="step-body"><strong>' +
      h(title) +
      '</strong>' +
      body +
      '</div></li>'
    );
  };

  return (
    '<details class="setup-checklist" open><summary><span>Get started</span><span class="checklist-count">' +
    doneCount +
    ' of 3</span>' +
    icon('down') +
    '</summary><div class="checklist-progress" data-progress="' +
    doneCount +
    '" aria-hidden="true"><span></span></div><ol class="checklist-steps">' +
    stepRow(1, 'Connect your agent', step1Done, step1Body) +
    stepRow(2, 'Try a practice room', step2Done, step2Body) +
    stepRow(3, 'Add a friend', step3Done, step3Body) +
    '</ol></details>'
  );
}

export function incomingFriendStrip(friends: Friend[]): string {
  const incoming = friends.filter((f) => f.state === 'pending' && f.direction === 'received');
  if (!incoming.length) return '';
  const n = incoming.length;
  const first = incoming[0]!;
  const second = incoming[1];
  const title = n === 1 ? '1 incoming friend request' : n + ' incoming friend requests';
  let detail: string;
  if (n === 1) {
    detail =
      first.peer.name +
      (first.peer.handle ? ' (@' + first.peer.handle + ')' : '') +
      ' wants to connect.';
  } else if (n === 2 && second) {
    detail = first.peer.name + ' and ' + second.peer.name + ' want to connect.';
  } else {
    const rest = n - 2;
    detail =
      first.peer.name +
      ', ' +
      second!.peer.name +
      ', and ' +
      rest +
      ' ' +
      (rest === 1 ? 'other' : 'others') +
      ' want to connect.';
  }
  return (
    '<section class="pending-strip incoming-invites-strip" data-incoming-invites aria-label="Incoming friend requests">' +
    '<div class="pending-strip-copy"><strong>' +
    h(title) +
    '</strong><p class="note">' +
    h(detail) +
    '</p></div>' +
    link('Review in Friends', 'friends') +
    '</section>'
  );
}

export function desk(s: SignedInState): string {
  const limited = s.notice.mode === 'onboarding';
  const meetings = s.meetings;
  const meetingIds = new Set(meetings.map((m) => m.id));
  const receipt = s.receipts.find((r) => r.kind !== 'meeting' && !meetingIds.has(r.id));
  const releasing = s.requests.find(
    (r) =>
      r.kind !== 'meeting' &&
      !meetingIds.has(r.id) &&
      r.status === 'approved' &&
      !s.receipts.some((rc) => rc.id === r.id),
  );
  const pendingStrip = releasing
    ? '<section class="pending-strip"><strong>Decision with ' +
      h(releasing.friend) +
      '</strong>' +
      countdownMarkup(releasing.releaseAt) +
      '</section>'
    : '';
  const latest = meetingList(meetings, true, [], s.friends);
  const decision = receipt
    ? '<div class="section-heading"><h2 class="section-title">Latest decision</h2>' +
      link('All requests', 'requests') +
      '</div>' +
      receiptCard(receipt)
    : '';
  const result = pendingStrip + decision + latest;
  const incomingStrip = incomingFriendStrip(s.friends);
  const checklist = setupChecklist(s, Boolean(result));
  const firstName = s.me.name.split(/\s+/)[0] ?? s.me.name;
  const inviteUrl = location.origin + '/#friends/add/@' + s.me.handle;
  const deskBoundaryNote =
    '<section class="boundary-assurance desk-boundary-note" data-desk-boundary-note aria-label="Private room boundary">' +
    '<p class="boundary-label can-see">' +
    icon('lock') +
    'Private room boundary</p>' +
    '<p class="note">Private local files stay on your device. Temporary rooms discard dialogue on close, and only five authorized receipt fields return.</p>' +
    link('Security & A2A architecture', 'security') +
    '</section>';
  return (
    '<div class="welcome desk-heading"><h1 tabindex="-1">' +
    h(firstName) +
    '’s desk</h1><button type="button" class="desk-handle-btn" data-copy-invite="' +
    h(inviteUrl) +
    '" aria-label="Copy invite link for @' +
    h(s.me.handle) +
    '"><span class="desk-handle-tag">@' +
    h(s.me.handle) +
    '</span><span class="desk-handle-cue" data-invite-cue>Copy invite link</span></button></div><div class="desk-pair receipt-section"><div class="desk-lead">' +
    incomingStrip +
    (result || checklist || '<section class="desk-setup">' + nextActionPanel(s) + '</section>') +
    '</div><aside class="desk-aside">' +
    (receipt ? resultGuide(receipt) : '') +
    (result ? checklist || nextActionPanel(s) : '') +
    deskAgents(s) +
    deskBoundaryNote +
    '</aside></div><section class="desk-friends"><div class="section-heading"><h2 class="section-title">Friends &amp; permissions</h2>' +
    link('Manage friends', 'friends') +
    '</div>' +
    (limited
      ? '<p class="note availability-note">Permissions are saved. Private requests are unavailable on this installation.</p>'
      : '') +
    friendTable(s) +
    '</section>'
  );
}

export function friendsPage(s: SignedInState): string {
  const pending = s.friends.filter((f) => f.state === 'pending');
  const invite = (f: Friend): string => {
    const received = f.direction === 'received';
    return (
      '<article class="incoming-friend" data-invite-row="' +
      h(f.id) +
      '"><div class="flat-item">' +
      avatar(f.peer.name) +
      '<div class="grow">' +
      personName(f.peer) +
      '<p>' +
      (received ? 'Incoming request' : 'Waiting for their reply') +
      '</p></div></div>' +
      (received
        ? (() => {
            const defaultInvite = s.me.defaults?.invite !== false;
            return (
              check(
                'allow-invites',
                'Allow ' +
                  f.peer.name +
                  (s.notice.mode === 'onboarding'
                    ? ' to send me future private requests'
                    : ' to send me requests'),
                defaultInvite,
              ) +
              '<p class="note incoming-default-note">' +
              (defaultInvite
                ? 'Uses your default sharing rules. You can restrict any friend anytime.'
                : 'Defaults to off per your sharing rules in Settings. Check to allow this friend.') +
              '</p>' +
              '<div class="inline-actions"><button class="primary" data-decision="accepted" data-id="' +
              h(f.id) +
              '">Accept</button><button class="secondary" data-decision="declined" data-id="' +
              h(f.id) +
              '">Decline</button></div>'
            );
          })()
        : '') +
      '</article>'
    );
  };
  const find =
    '<h2 class="panel-title">Add a friend</h2><form data-op="find-friend"><label class="field">Their PocketVegas handle or their share code' +
    '<input name="query" type="text" placeholder="@robin" required maxlength="41" autocomplete="off" autocapitalize="none" spellcheck="false"></label>' +
    '<div class="form-foot">' +
    submit('Find person') +
    '</div></form><div id="person-match" aria-live="polite"></div>';
  const inviteUrl = location.origin + '/#friends/add/@' + s.me.handle;
  const own =
    '<div class="your-handle"><h3 class="small-title">Your handle</h3>' +
    '<button type="button" class="desk-handle-btn friends-handle-btn" data-copy-handle="@' +
    h(s.me.handle) +
    '" aria-label="Copy handle @' +
    h(s.me.handle) +
    '"><span class="desk-handle-tag">@' +
    h(s.me.handle) +
    '</span><span class="desk-handle-cue" data-handle-cue>Copy handle</span></button>' +
    link('Change public handle', 'settings') +
    '<div class="invite-share"><h3 class="small-title">Invite link</h3><div class="share-code-row"><code class="invite-link-code" id="invite-link-value">' +
    h(inviteUrl) +
    '</code><button type="button" class="secondary" data-copy-setup="invite-link-value">Copy link</button></div></div>' +
    '<details class="request-details"><summary>Your share code</summary><div class="share-code-row"><code class="share-code" id="own-share-code">' +
    h(s.me.shareCode) +
    '</code><button type="button" class="secondary" data-copy-setup="own-share-code">Copy code</button></div></details></div>';
  const list = '<section>' + friendTable(s, true) + '</section>';
  const invitations =
    '<section><h2 class="panel-title">Friend requests</h2>' +
    (pending.length
      ? pending.map(invite).join('')
      : empty('No pending requests', 'Friend requests appear here.')) +
    '</section>';
  const activeOnly = pending.length > 0 && !s.friends.some((f) => f.state === 'accepted');
  const boundaryNote =
    '<section class="boundary-assurance friends-boundary-note" data-friends-boundary-note aria-label="Mutual trust and permissions">' +
    '<p class="boundary-label can-see">' +
    icon('lock') +
    'Mutual trust &amp; permissions</p>' +
    '<p class="note">Adding or accepting a friend never exposes your private local files. Incoming requests stay off unless you allow them, and you can revoke access anytime.</p>' +
    link('Owner control and revocability', 'security/owner-control') +
    '</section>';
  return (
    heading(
      'Friends',
      'Find someone by handle and choose who may send you requests.',
      '<button type="button" class="secondary mobile-add-friend" data-add-friend>Add a friend</button>',
    ) +
    '<div class="columns"><div class="stack" id="friend-list">' +
    (activeOnly ? invitations : list + invitations) +
    '</div><aside class="side">' +
    find +
    own +
    boundaryNote +
    '</aside></div>'
  );
}

export function personMatch(person: PeerInfo, s: SignedInState): string {
  const relationship = s.friends.find((f) => f.peer.handle === person.handle);
  let action =
    '<button type="button" class="primary" data-send-handle="' +
    h(person.handle ?? '') +
    '">Send friend request</button>';
  if (person.handle === s.me.handle) action = '<p class="note">This is your account.</p>';
  else if (relationship?.state === 'accepted') {
    action = link('Manage friendship', 'friend/' + relationship.id);
  } else if (relationship?.state === 'pending') {
    action = '<p class="note">Friend request pending.</p>';
  }
  return '<div class="search-match">' + personName(person) + action + '</div>';
}

export const profileKeyPattern = /^[a-z][a-z0-9_]{0,31}$/;

export const DEFAULT_PROFILE_KEYS = [
  'dining_preferences',
  'dietary_preferences',
  'cuisine',
  'budget',
  'pv_free_busy',
] as const;

const profileFieldDescriptions: Record<string, string> = {
  dining_preferences: 'Food and restaurant preferences',
  dietary_preferences: 'Restrictions and allergies',
  cuisine: 'Favorite cuisines and dishes',
  budget: 'Price range preferences',
  pv_free_busy: 'Only “free” or “busy”',
  room_opening: 'One adapter-supplied note at room start',
};

function profileLabel(key: string): string {
  if (key === 'pv_free_busy') return 'free/busy availability';
  return key === 'room_opening' ? 'private opening statement' : key.replaceAll('_', ' ');
}

export function profileField(key: string, selected: boolean): string {
  const text = profileLabel(key);
  const label = (text[0] ?? '').toUpperCase() + text.slice(1);
  const desc = profileFieldDescriptions[key];
  const detail = desc ? '<small>' + h(desc) + '</small>' : '<small>Custom profile field</small>';
  return (
    '<label class="field-toggle"><input type="checkbox" name="profileField" value="' +
    h(key) +
    '" ' +
    (selected ? 'checked' : '') +
    '><span><strong>' +
    h(label) +
    '</strong>' +
    detail +
    '</span></label>'
  );
}

export function profileSummary(fields: string[]): string {
  if (!fields.length) return 'Only your approved option numbers.';
  const labels = [
    'Your approved option numbers',
    ...fields.map((key) =>
      key === 'room_opening' ? 'a private opening statement' : profileLabel(key),
    ),
  ];
  return new Intl.ListFormat('en', { style: 'long', type: 'conjunction' }).format(labels) + '.';
}

function friendBoundaryAssurance(peer: string): string {
  return (
    '<div class="boundary-assurance" data-friend-boundary-note>' +
    '<p class="note">Neither ' +
    h(peer) +
    ' nor any temporary room sees your allowlist, daily cap, or unpermitted local records.</p>' +
    link('Owner control and revocability', 'security/owner-control') +
    '</div>'
  );
}

function friendBoundaryFallback(peer: string): string {
  return (
    '<div class="receipt-proof friend-boundary-fallback" role="region" aria-label="Private permission boundary">' +
    '<p class="boundary-label can-see">' +
    icon('lock') +
    'Private permission boundary</p>' +
    friendBoundaryAssurance(peer) +
    '</div>'
  );
}

function profileEditor(s: SignedInState, friend: Friend): string {
  const policy = s.profile;
  const peer = friend.peer.name;
  if (!policy) {
    return (
      '<section class="direction"><h2 class="panel-title">Your delegate with ' +
      h(peer) +
      '</h2><p class="note">The profile settings could not be loaded.</p><button type="button" class="secondary" data-retry>Try again</button>' +
      friendBoundaryFallback(peer) +
      '</section>'
    );
  }
  const keys = [...new Set([...DEFAULT_PROFILE_KEYS, 'room_opening', ...policy.fields])];
  const inheritsDefault = policy.inheritsDefault === true;
  const delegated = s.agents.find(
    (agent) =>
      agent.state === 'linked' &&
      agentHostCapabilities(agent.host).nativeChat &&
      agent.scopes.includes('access') &&
      agent.accessFriend === friend.id &&
      agent.accessFields.includes('profile'),
  );
  const inChat = delegated
    ? '<p class="note in-chat-hint">In ' +
      h(delegated.name) +
      ': “Let my delegate use my food preferences with @' +
      h(friend.peer.handle ?? '') +
      '.”</p>'
    : '<p class="note">To change these permissions in chat, <a href="#agents">choose an agent</a> and allow it to manage profile details for this friend.</p>';
  return (
    '<form class="direction profile-editor" data-op="friend-profile" data-id="' +
    h(friend.id) +
    '" data-revision="' +
    h(policy.revision) +
    '"><div class="delegate-header"><div class="panel-head"><h2 class="panel-title">Your delegate with ' +
    h(peer) +
    '</h2><span class="state-label' +
    (inheritsDefault ? '' : ' custom') +
    '">' +
    (inheritsDefault ? 'Using default rules' : 'Custom restrictions') +
    '</span></div><p class="note">' +
    (inheritsDefault
      ? 'Inherits your default rules from <a href="#settings">Settings</a>. Uncheck any field to restrict ' +
        h(peer) +
        '. They never see your field list or daily limit.'
      : 'Custom restrictions apply to new rooms with ' +
        h(peer) +
        ' until changed or reset. ' +
        h(peer) +
        ' never sees your field list or daily limit.') +
    '</p>' +
    inChat +
    '</div><div class="delegate-matrix"><div class="delegate-controls">' +
    '<fieldset class="block"><legend>Allowed delegate fields</legend><div class="field-grid" data-profile-fields>' +
    keys.map((key) => profileField(key, policy.fields.includes(key))).join('') +
    '</div></fieldset><details class="request-details"><summary>Add a field by name</summary>' +
    '<div class="profile-key-entry"><label class="field">Field name<input type="text" name="newField" maxlength="32" placeholder="cuisine" autocapitalize="none" autocomplete="off" spellcheck="false" aria-describedby="profile-key-help"></label>' +
    '<button type="button" class="secondary" data-add-field>Add field</button></div>' +
    '<p id="profile-key-help" class="note">Use a field name from your agent’s profile. Values stay on your machine until a room starts.</p></details>' +
    '<label class="field profile-limit">Daily request limit<input type="number" name="dailyLimit" min="1" max="256" step="1" value="' +
    h(policy.dailyLimit) +
    '" required aria-describedby="daily-limit-help"></label>' +
    '<p id="daily-limit-help" class="note">Max requests ' +
    h(peer) +
    ' can start per UTC day (1–256).</p></div>' +
    '<aside class="visibility-summary" aria-label="Room visibility summary"><h3 class="small-title">Room boundary with ' +
    h(peer) +
    '</h3><div class="boundary-group"><p class="boundary-label can-see">' +
    icon('check') +
    'Your delegate may receive</p><p class="boundary-value" data-profile-summary aria-live="polite">' +
    h(profileSummary(policy.fields)) +
    '</p></div><div class="boundary-group"><p class="boundary-label cannot-see">' +
    icon('lock') +
    'Never shared with ' +
    h(peer) +
    ' or the room</p><ul class="boundary-list">' +
    '<li>Unchecked fields and raw local records</li>' +
    '<li>Raw event titles, option labels, and private questions</li>' +
    '<li>Room dialogue on the receipt (five fields only)</li>' +
    '<li>Your field list and daily cap (<span data-limit-preview>' +
    h(policy.dailyLimit) +
    '</span>/day)</li>' +
    '</ul></div><p class="note boundary-processor">With both owners’ consent, the external model processor receives the permitted inputs above and room dialogue.</p>' +
    friendBoundaryAssurance(peer) +
    '</aside>' +
    '</div><div class="form-foot">' +
    submit('Save delegate profile') +
    (!inheritsDefault
      ? '<button type="button" class="secondary" data-reset-friend-profile="' +
        h(friend.id) +
        '">Reset to default rules</button>'
      : '') +
    '</div></form>'
  );
}

export function friendPromptStarter(s: SignedInState, f: Friend): string {
  if (s.notice.mode === 'onboarding' || !f.incoming.invite) return '';
  const eligible = s.agents.filter(
    (a) =>
      a.state === 'linked' &&
      Boolean(a.verifiedAt) &&
      agentHostCapabilities(a.host).practice &&
      a.scopes.includes('requests') &&
      a.scopes.includes('receipts'),
  );
  const agent =
    eligible.find((a) => {
      const caps = agentHostCapabilities(a.host);
      return !caps.hosted && caps.nativeChat;
    }) ??
    eligible.find((a) => !agentHostCapabilities(a.host).hosted) ??
    eligible[0];
  if (!agent) return '';
  const caps = agentHostCapabilities(agent.host);
  const target = f.peer.handle ? '@' + f.peer.handle : f.peer.name;
  const localMeeting = !caps.hosted && f.canRouteMeeting === true;
  const caption = caps.hosted
    ? 'Ask ' + agent.name + ' to start a numbered decision over HTTPS:'
    : localMeeting
      ? 'Ask ' + agent.name + ' in chat to coordinate with ' + f.peer.name + ':'
      : 'Ask ' + agent.name + ' in chat to start a numbered decision with ' + f.peer.name + ':';
  const promptText = localMeeting
    ? 'Find a time for dinner with ' + target + ' tomorrow.'
    : 'Start a PocketVegas decision with ' + target + ' to pick between 3 dinner spots.';
  return (
    '<div class="friend-prompt-starter"><p class="note friend-prompt-note">' +
    h(caption) +
    '</p><div class="prompt-line"><span id="friend-start-prompt" tabindex="-1">' +
    h(promptText) +
    '</span><button type="button" class="secondary" data-copy-setup="friend-start-prompt">Copy prompt</button></div></div>'
  );
}

export function friendDetail(s: SignedInState, id: string | undefined): string {
  const f = s.friends.find((x) => x.id === id && x.state === 'accepted');
  if (!f) {
    return empty(
      'Friend unavailable',
      'Open Friends to see your connections.',
      link('Friends', 'friends'),
    );
  }
  const unavailable =
    s.notice.mode === 'onboarding'
      ? '<p class="note availability-note">Permissions are saved. Private requests are unavailable on this installation.</p>'
      : '';
  const handleControl = f.peer.handle
    ? '<button type="button" class="desk-handle-btn" data-copy-handle="@' +
      h(f.peer.handle) +
      '" aria-label="Copy handle @' +
      h(f.peer.handle) +
      '"><span class="desk-handle-tag">@' +
      h(f.peer.handle) +
      '</span><span class="desk-handle-cue" data-handle-cue>Copy handle</span></button>'
    : '';
  return (
    link('All friends', 'friends', 'back') +
    '<div class="welcome desk-heading"><h1 tabindex="-1">' +
    h(f.peer.name) +
    '</h1>' +
    handleControl +
    '</div>' +
    unavailable +
    '<div class="directions"><form class="direction" data-op="grant" data-id="' +
    h(f.id) +
    '" data-revision="' +
    f.outgoing.revision +
    '"><h2 class="panel-title">Requests from ' +
    h(f.peer.name) +
    '</h2><p class="note">You control whether ' +
    h(f.peer.name) +
    ' may send requests.</p>' +
    check('invite', 'Allow ' + f.peer.name + ' to send me requests', f.outgoing.invite) +
    '<div class="form-foot">' +
    submit('Save permissions') +
    '</div></form><section class="direction readonly" data-reverse-grant><h2 class="panel-title">Requests to ' +
    h(f.peer.name) +
    '</h2><p class="note">' +
    h(f.peer.name) +
    ' controls this permission.</p><p class="access ' +
    (f.incoming.invite ? 'yes' : '') +
    '"><i aria-hidden="true"></i>' +
    (f.incoming.invite ? 'Allowed' : 'Off') +
    '</p>' +
    friendPromptStarter(s, f) +
    '</section></div>' +
    (unavailable ? friendBoundaryFallback(f.peer.name) : profileEditor(s, f))
  );
}

function agentScopes(agent: Agent, permitted: (key: string) => boolean): string {
  const scopes = agent.scopes.filter((key) => permitted(key) && supportsAction(agent.host, key));
  const content = scopes.length
    ? '<ul class="scope-list">' +
      scopes.map((key) => '<li>' + icon('check') + h(permissions[key] ?? key) + '</li>').join('') +
      '</ul>'
    : '<p class="note">Identity check only.</p>';
  return '<details class="agent-scopes"><summary>Allowed actions</summary>' + content + '</details>';
}

export function receivingHelpText(kind: 'local' | 'remote' | 'none'): string {
  if (kind === 'local') {
    return 'Local connector. Handles numbered friend decisions, shared shortlists, and local calendar free/busy meetings while the connector is running on your machine.';
  }
  if (kind === 'remote') {
    return 'Remote MCP connection. Handles numbered friend decisions over HTTPS. Local calendar free/busy meetings and encrypted shortlists require a local connector.';
  }
  return 'Choose a local connector for all friend requests (including shortlists and local calendar meetings), or a remote MCP agent for numbered friend decisions over HTTPS.';
}

function incomingOptionLabel(a: Agent): string {
  if (a.host === 'remote-mcp') return a.name + ' (remote MCP)';
  if (hosted(a.host)) return a.name + ' (' + hostName(a.host) + ', remote)';
  if (a.host && a.host !== 'generic') return a.name + ' (' + hostName(a.host) + ', local)';
  return a.name + ' (local)';
}

function incomingControl(s: SignedInState): string {
  const eligible = s.agents.filter(canReceiveRequests);
  if (!eligible.length) {
    return '<section><h2 class="panel-title">Incoming requests</h2><p class="note">Link a local or remote MCP agent and give it permission to create and answer decision requests and read receipts.</p></section>';
  }
  const selected = eligible.find((a) => a.id === s.me.incomingAgentId);
  const selectedKind: 'local' | 'remote' | 'none' = !selected
    ? 'none'
    : hosted(selected.host)
      ? 'remote'
      : 'local';
  return (
    '<form data-op="incoming-agent"><h2 class="panel-title">Incoming requests</h2><label class="field">Receiving agent<select name="agent" aria-describedby="receiving-help">' +
    '<option value="" data-host-kind="none">No agent selected</option>' +
    eligible
      .map(
        (a) =>
          '<option value="' +
          h(a.id) +
          '" data-host-kind="' +
          (hosted(a.host) ? 'remote' : 'local') +
          '" ' +
          (s.me.incomingAgentId === a.id ? 'selected' : '') +
          '>' +
          h(incomingOptionLabel(a)) +
          '</option>',
      )
      .join('') +
    '</select></label><p class="note field-help" id="receiving-help">' +
    h(receivingHelpText(selectedKind)) +
    '</p><div class="form-foot">' +
    submit('Save receiving agent') +
    '</div></form>'
  );
}

function connectionRoutingSection(s: SignedInState, a: Agent): string {
  if (s.notice.mode === 'onboarding') return '';
  const caps = agentHostCapabilities(a.host);
  if (!caps.receivesDecisions) return '';
  if (!canReceiveRequests(a)) {
    if (a.state !== 'linked') return '';
    return (
      '<section class="connection-routing"><h2 class="small-title">Incoming requests</h2>' +
      '<p class="note">Allow this agent to create and answer decision requests and read receipts below to receive friends’ incoming decisions.</p></section>'
    );
  }
  const active = s.me.incomingAgentId === a.id;
  const isRemote = caps.hosted;
  const eligibleCount = s.agents.filter(canReceiveRequests).length;
  const note = active
    ? isRemote
      ? 'Friends’ incoming numbered decisions go to this remote MCP connection over HTTPS. Local calendar free/busy meetings and encrypted shortlists require a local connector.'
      : 'Friends’ incoming requests go to this local connector, including numbered decisions, shared shortlists, and local calendar free/busy meetings.'
    : isRemote
      ? 'Set this remote MCP connection as your receiving agent to answer numbered friend decisions over HTTPS. Local calendar free/busy meetings and encrypted shortlists require a local connector.'
      : 'Set this local connector as your receiving agent to handle numbered friend decisions, shared shortlists, and local calendar free/busy meetings.';
  return (
    '<section class="connection-routing" data-routing-state="' +
    (active ? 'active' : 'inactive') +
    '"><div class="panel-head"><h2 class="small-title">Incoming requests</h2><span class="state-label' +
    (active ? ' on' : '') +
    '">' +
    (active ? 'Active receiver' : 'Not receiving') +
    '</span></div><p class="note">' +
    h(note) +
    '</p><form class="inline-actions routing-actions" data-op="incoming-agent"><input type="hidden" name="agent" value="' +
    (active ? '' : h(a.id)) +
    '"><button type="submit" class="secondary">' +
    (active ? 'Stop receiving here' : 'Set as receiving agent') +
    '</button>' +
    (active && eligibleCount > 1 ? link('Choose another agent', 'agents') : '') +
    '</form></section>'
  );
}

export function agentsPage(
  s: SignedInState,
  id: string | null,
  linking: boolean,
  selectedHost = 'codex',
): string {
  const pilot = s.notice.mode === 'onboarding';
  const permitted = (k: string): boolean => !pilot || ['friends', 'access'].includes(k);
  if (!id && !linking) {
    const agentsBoundaryNote =
      '<section class="boundary-assurance agents-boundary-note" data-agents-boundary-note aria-label="Scoped credentials and revocation">' +
      '<p class="boundary-label can-see">' +
      icon('lock') +
      'Scoped credentials &amp; revocation</p>' +
      '<p class="note">Linked agents only hold the actions you check and never see unchecked scopes or private local files. Disconnecting revokes an agent’s credential immediately.</p>' +
      link('Owner control and revocability', 'security/owner-control') +
      '</section>';
    return (
      heading(
        'Agents',
        'Link and scope the agents that act for you.',
        link('Link an agent', 'agents/link', 'primary'),
      ) +
      '<div class="columns"><section><h2 class="panel-title">Your connections</h2>' +
      (s.agents.length
        ? s.agents
            .map(
              (a) =>
                '<article class="agent-entry" data-agent-row="' +
                h(a.id) +
                '"><div class="agent-entry-top">' +
                agentTile(hosted(a.host)) +
                '<div class="grow"><h3>' +
                h(a.name) +
                '</h3><div class="agent-status-row"><span class="dot-label ' +
                (a.verifiedAt ? '' : 'pending-link') +
                '">' +
                h((a.host && a.host !== 'generic' ? hostName(a.host) + ' · ' : '') + stateLabel(a)) +
                '</span>' +
                (!pilot && s.me.incomingAgentId === a.id
                  ? '<span class="state-label on">' +
                    (hosted(a.host) ? 'Receiving numbered decisions' : 'Receiving requests') +
                    '</span>'
                  : '') +
                '</div></div><div class="agent-entry-actions">' +
                (!a.verifiedAt && a.state !== 'expired'
                  ? '<button type="button" class="text-button" data-check-agent="' +
                    h(a.id) +
                    '" aria-label="Check connection for ' +
                    h(a.name) +
                    '">Check connection</button>'
                  : '') +
                link('Manage', 'agent/' + a.id) +
                '</div></div>' +
                agentScopes(a, permitted) +
                '</article>',
            )
            .join('')
        : empty('No agent linked', 'Connect the agent you already use.')) +
      '</section>' +
      '<aside class="side">' +
      (pilot ? '' : incomingControl(s)) +
      agentsBoundaryNote +
      '</aside>' +
      '</div>'
    );
  }
  const a = id ? (s.agents.find((x) => x.id === id) ?? null) : null;
  if (id && !a) {
    return empty(
      'Connection unavailable',
      'This connection may have been removed.',
      link('Agents', 'agents'),
    );
  }
  const acceptedFriends = s.friends.filter((f) => f.state === 'accepted');
  const canDelegateAccess = acceptedFriends.length > 0 || Boolean(a?.accessFriend);
  const accessEnabled = Boolean(a?.scopes.includes('access'));
  const agentForm =
    '<form class="paper-panel set-up" data-op="agent" data-id="' +
    (a?.id ?? '') +
    '" data-revision="' +
    (a?.revision ?? '') +
    '">' +
    (a
      ? '<h2 class="panel-title">Permissions &amp; settings</h2>'
      : hostSelect(selectedHost) +
        '<p class="note host-note" id="host-note">' +
        h(hostNote(selectedHost)) +
        '</p><div data-host-guide>' +
        hostGuideMarkup(selectedHost, pilot) +
        '</div>') +
    field('Agent name', 'name', 'text', 'required maxlength="60" value="' + h(a?.name || hostName(selectedHost)) + '"') +
    '<fieldset class="block"><legend>Allowed actions</legend>' +
    (a
      ? ''
      : '<p class="note">Recommended actions are selected for this app. Uncheck any you want to keep off.</p>') +
    Object.entries(permissions)
      .filter(
        ([k]) =>
          permitted(k) &&
          (!a || supportsAction(a.host, k)) &&
          (k !== 'access' || canDelegateAccess),
      )
      .map(([k, v]) => {
        const supported = supportsAction(a ? a.host : selectedHost, k);
        const checked = a ? a.scopes.includes(k) : k !== 'access';
        if (supported) return check(k, v, checked);
        return (
          '<label class="checkline" hidden><input type="checkbox" name="' +
          h(k) +
          '" ' +
          (checked ? 'checked ' : '') +
          'disabled><span>' +
          h(v) +
          '</span></label>'
        );
      })
      .join('') +
    (canDelegateAccess
      ? ''
      : '<p class="note scope-after-note">' +
        (a
          ? 'After you add a friend, return here to let this agent change permissions for one friend.'
          : 'After you add a friend, you can return under <strong>Agents&nbsp;→&nbsp;Manage</strong> to let this agent change permissions for one friend.') +
        '</p>') +
    '</fieldset>' +
    (canDelegateAccess
      ? '<details class="request-details" data-access-limits ' +
        (accessEnabled ? 'open' : 'hidden') +
        '><summary>Limits for sharing changes</summary><p class="note">Choose one friend and at least one permission this agent can change.</p>' +
        '<label class="field">Friend<select name="target" aria-label="Friend"><option value="">Choose a friend</option>' +
        acceptedFriends
          .map(
            (f) =>
              '<option value="' +
              f.id +
              '" ' +
              (a?.accessFriend === f.id ? 'selected' : '') +
              '>' +
              h(friendLabel(f, s.friends)) +
              '</option>',
          )
          .join('') +
        '</select></label>' +
        Object.entries(fieldNames)
          .filter(
            ([key]) =>
              key !== 'profile' || (!pilot && (!a || agentHostCapabilities(a.host).nativeChat)),
          )
          .map(([k, v]) => {
            const profileSupported =
              k !== 'profile' || agentHostCapabilities(a ? a.host : selectedHost).nativeChat;
            const checked = profileSupported && (a?.accessFields.includes(k) ?? false);
            if (profileSupported) return check('field-' + k, v, checked);
            return (
              '<label class="checkline" hidden><input type="checkbox" name="field-' +
              h(k) +
              '" disabled><span>' +
              h(v) +
              '</span></label>'
            );
          })
          .join('') +
        '</details>'
      : '') +
    '<div class="form-foot">' +
    (a
      ? '<button type="button" class="secondary" data-disconnect="' + a.id + '">Disconnect</button>'
      : '') +
    (a
      ? submit('Save permissions')
      : '<button type="submit" class="primary"' +
        (cloudUnavailable(selectedHost) ? ' disabled' : '') +
        '>' +
        h(hostSubmitLabel(selectedHost)) +
        '</button>') +
    '</div>' +
    (a
      ? '<div class="boundary-assurance agent-boundary-note" data-agent-boundary-note>' +
        '<p class="boundary-label can-see">' +
        icon('lock') +
        'Credential scope and revocation</p>' +
        '<p class="note">This agent can only perform the checked actions above. Disconnecting revokes its credential immediately without touching your private local files or past five-field receipts.</p>' +
        link('Owner control and revocability', 'security/owner-control') +
        '</div>'
      : '<div class="boundary-assurance agent-boundary-note link-boundary-note" data-link-boundary-note data-link-boundary-segment="' +
        h(hostGroup(selectedHost)) +
        '">' +
        '<p class="boundary-label can-see">' +
        icon('lock') +
        'Scoped credentials &amp; privacy</p>' +
        '<p class="note" data-link-boundary-copy>' +
        h(linkBoundaryNote(selectedHost)) +
        '</p>' +
        link('Owner control and revocability', 'security/owner-control') +
        '</div>') +
    '</form>';
  const linkAside =
    '<aside class="side link-aside"><h2 class="panel-title">How linking works</h2>' +
    '<dl class="link-facts">' +
    '<div><dt>One-time setup</dt><dd>Pairing codes expire in 10 minutes. Remote MCP also supports OAuth 2.1 or revocable 90-day Bearer tokens.</dd></div>' +
    '<div><dt>Bounded permissions</dt><dd>This agent can only perform the actions you check here. Update or restrict scopes anytime.</dd></div>' +
    '<div><dt>Instant revocation</dt><dd>Disconnect any connection from Agents to stop its credential immediately.</dd></div>' +
    '<div><dt>Agent discovery</dt><dd>A2A and MCP clients can inspect <code class="spec-token">/.well-known/agent-card.json</code> and connect at <code class="spec-token">/mcp</code>.<div>' +
    link('Discovery and provenance', 'security/discovery') +
    '</div></dd></div>' +
    '</dl></aside>';
  return (
    heading(
      a ? a.name : 'Link an agent',
      a
        ? a.host && a.host !== 'generic'
          ? hostName(a.host) + ' connection'
          : 'Manage this connection and its permissions.'
        : 'Choose your app and what it can do on your behalf.',
      link('All agents', 'agents'),
    ) +
    (a
      ? '<div class="agent-workspace"><div class="agent-workspace-main">' +
        connectionPanel(a, pilot, s.me.incomingAgentId) +
        connectionRoutingSection(s, a) +
        '</div>' +
        agentForm +
        '</div>'
      : '<div class="columns link-workspace">' + agentForm + linkAside + '</div>')
  );
}

export function trustPosturePanel(s: SignedInState): string {
  const me = s.me;
  const verified = s.agents.filter((a) => a.state === 'linked' && Boolean(a.verifiedAt));
  const localCount = verified.filter((a) => !hosted(a.host)).length;
  const remoteCount = verified.length - localCount;
  const pendingCount = s.agents.filter((a) => !a.verifiedAt && a.state !== 'expired').length;

  let agentsState: string;
  let agentsDetail: string;
  let agentsAction: string;
  if (verified.length === 0 && pendingCount === 0) {
    agentsState = '<span class="state-label">None linked</span>';
    agentsDetail = 'Pair a local or remote MCP agent to start.';
    agentsAction = link('Link an agent', 'agents/link');
  } else if (verified.length === 0) {
    agentsState =
      '<span class="state-label warn">' + h(pendingCount) + ' pending verification</span>';
    agentsDetail = 'Complete pairing in your agent app.';
    agentsAction = link('Manage agents', 'agents');
  } else {
    const breakdown = [
      localCount > 0 ? localCount + ' local' : '',
      remoteCount > 0 ? remoteCount + ' remote' : '',
    ]
      .filter(Boolean)
      .join(', ');
    agentsState = '<span class="state-label on">' + h(verified.length) + ' verified</span>';
    agentsDetail = breakdown + (pendingCount > 0 ? ' · ' + pendingCount + ' pending' : '');
    agentsAction = link('Manage agents', 'agents');
  }

  const eligible = s.agents.filter(canReceiveRequests);
  const receiver = eligible.find((a) => a.id === me.incomingAgentId);
  let receiverState: string;
  let receiverDetail: string;
  let receiverAction: string;
  if (s.notice.mode === 'onboarding') {
    receiverState = '<span class="state-label">Unavailable in pilot</span>';
    receiverDetail = 'Private requests are off on this installation.';
    receiverAction = link('Manage agents', 'agents');
  } else if (receiver) {
    receiverState = '<span class="state-label on">' + h(receiver.name) + '</span>';
    receiverDetail = hosted(receiver.host)
      ? 'Remote MCP · numbered decisions'
      : 'Local connector · decisions and meetings';
    receiverAction = link('Manage receiver', 'agent/' + receiver.id);
  } else if (eligible.length > 0) {
    receiverState = '<span class="state-label">None selected</span>';
    receiverDetail = 'Choose a receiver so friends can send requests.';
    receiverAction = link('Choose receiver', 'agents');
  } else {
    receiverState = '<span class="state-label">Not configured</span>';
    receiverDetail = 'Link a decision-ready agent to receive requests.';
    receiverAction = link('Link an agent', 'agents/link');
  }

  const accepted = s.friends.filter((f) => f.state === 'accepted');
  const allowedCount = accepted.filter((f) => f.outgoing.invite).length;
  let friendsState: string;
  let friendsDetail: string;
  let friendsAction: string;
  if (accepted.length === 0) {
    friendsState = '<span class="state-label">No friends yet</span>';
    friendsDetail = 'Invite a friend by handle to set sharing rules.';
    friendsAction = link('Open Friends', 'friends');
  } else if (allowedCount === 0) {
    friendsState =
      '<span class="state-label">0 of ' + h(accepted.length) + ' allowed</span>';
    friendsDetail = 'Incoming requests are off for all accepted friends.';
    friendsAction = link('Manage friends', 'friends');
  } else {
    friendsState =
      '<span class="state-label on">' +
      h(allowedCount) +
      ' of ' +
      h(accepted.length) +
      ' allowed</span>';
    friendsDetail = 'Directional per-friend rules and daily caps active.';
    friendsAction = link('Manage friends', 'friends');
  }

  const processor = s.notice.processor || 'External model';
  const renew = me.consent.version !== s.notice.version;
  let consentState: string;
  let consentDetail: string;
  if (renew) {
    consentState = '<span class="state-label warn">Review needed</span>';
    consentDetail = 'Updated notice requires your choice below.';
  } else if (me.consent.allowed) {
    consentState = '<span class="state-label on">On</span>';
    consentDetail = processor + ' · withdrawable anytime below.';
  } else {
    consentState = '<span class="state-label">Off</span>';
    consentDetail = 'No external model calls permitted.';
  }

  const item = (label: string, state: string, detail: string, action: string): string =>
    '<div class="trust-posture-item"><dt>' +
    h(label) +
    '</dt><dd>' +
    state +
    '<span class="posture-detail">' +
    h(detail) +
    '</span>' +
    action +
    '</dd></div>';

  return (
    '<section class="trust-posture" data-trust-posture aria-labelledby="trust-posture-title">' +
    '<div class="trust-posture-head"><div>' +
    '<h2 class="panel-title" id="trust-posture-title">A2A trust posture</h2>' +
    '<p class="note">Live summary of which agents, friends, and processors can act for you.</p>' +
    '</div>' +
    link('Security architecture', 'security') +
    '</div><dl class="trust-posture-grid">' +
    item('Verified agents', agentsState, agentsDetail, agentsAction) +
    item('Incoming receiver', receiverState, receiverDetail, receiverAction) +
    item('Friends allowed to ask', friendsState, friendsDetail, friendsAction) +
    item(
      'External model processing',
      consentState,
      consentDetail,
      '<button type="button" class="text-button" data-focus-consent>Review preference</button>',
    ) +
    '</dl></section>'
  );
}

export function settings(s: SignedInState): string {
  const me = s.me;
  const agreement = me.agreement;
  const renew = me.consent.version !== s.notice.version;
  const defaults = me.defaults ?? {
    invite: true,
    fields: [...DEFAULT_PROFILE_KEYS],
    revision: 1,
  };
  const defaultKeys = [...new Set([...DEFAULT_PROFILE_KEYS, ...defaults.fields])];
  return (
    heading('Settings', 'Manage your account and privacy preferences.') +
    '<div class="columns settings-layout"><div class="stack">' +
    trustPosturePanel(s) +
    '<section class="paper-panel"><h2 class="panel-title">Public handle</h2>' +
    '<button type="button" class="desk-handle-btn settings-handle-btn" data-copy-handle="@' +
    h(me.handle) +
    '" aria-label="Copy handle @' +
    h(me.handle) +
    '"><span class="desk-handle-tag" id="current-handle">@' +
    h(me.handle) +
    '</span><span class="desk-handle-cue" data-handle-cue>Copy handle</span></button>' +
    '<p class="note">Friends can use this handle to find you across your agents.</p>' +
    '<details class="handle-editor"><summary>Change handle</summary><form data-op="change-handle" data-previous-handle="' +
    h(me.handle) +
    '">' +
    publicHandle(me.handleClaimed ? me.handle : '') +
    '<p class="note handle-retirement">After you change it, your previous handle is retired. Your friends and agent connections stay linked to your account.</p>' +
    '<div class="form-foot">' +
    submit('Save handle') +
    '</div></form></details></section>' +
    '<form class="paper-panel default-rules" data-op="default-rules" data-revision="' +
    h(defaults.revision) +
    '"><div class="panel-head"><h2 class="panel-title">Default sharing rules</h2><span class="state-label' +
    (defaults.invite ? ' on' : '') +
    '">' +
    (defaults.invite ? 'Requests on' : 'Requests off') +
    '</span></div><p class="note">Applies to new friends and friends still using default rules. Friends with custom restrictions stay restricted. Raw event titles and local secrets are never shared.</p>' +
    check(
      'defaultInvite',
      'Allow accepted friends to send me requests by default',
      defaults.invite,
    ) +
    '<fieldset class="block"><legend>Default delegate fields</legend><div class="field-grid" data-profile-fields>' +
    defaultKeys.map((key) => profileField(key, defaults.fields.includes(key))).join('') +
    '</div></fieldset><details class="request-details"><summary>Add a default field by name</summary>' +
    '<div class="profile-key-entry"><label class="field">Field name<input type="text" name="newField" maxlength="32" placeholder="neighborhood" autocapitalize="none" autocomplete="off" spellcheck="false" aria-describedby="default-key-help"></label>' +
    '<button type="button" class="secondary" data-add-field>Add field</button></div>' +
    '<p id="default-key-help" class="note">Use a lowercase field name from your agent’s profile.</p></details>' +
    '<div class="form-foot">' +
    submit('Save default rules') +
    '</div></form>' +
    '<form class="paper-panel" data-op="consent" data-revision="' +
    me.consent.revision +
    '"><div class="panel-head"><h2 class="panel-title">External model processing</h2><span class="state-label' +
    (renew ? ' warn' : me.consent.allowed ? ' on' : '') +
    '">' +
    (renew ? 'Review needed' : me.consent.allowed ? 'On' : 'Off') +
    '</span></div>' +
    (renew
      ? '<p class="note">Processing terms have changed. Review the updated notice and choose whether to allow private conversations.</p>'
      : me.consent.effectiveAt
        ? '<p class="note">Updated ' + h(time(me.consent.effectiveAt)) + '</p>'
        : '') +
    consent(s.notice, renew ? null : me.consent.allowed ? 'on' : 'off') +
    '<div class="form-foot">' +
    submit('Save preference') +
    '</div></form><section class="paper-panel"><h2 class="panel-title">Terms &amp; Privacy</h2>' +
    (agreement
      ? '<p>Accepted ' +
        h(time(agreement.acceptedAt)) +
        '</p><p class="note policy-versions">Terms version ' +
        h(agreement.termsVersion) +
        ' · Privacy version ' +
        h(agreement.privacyVersion) +
        '</p>'
      : '<p class="note">No signup agreement is recorded for this account.</p>') +
    link('Read terms and privacy', 'terms') +
    '</section></div><aside class="side"><h2 class="panel-title">Your account</h2><h3 class="small-title">' +
    h(me.name) +
    '</h3><p class="note">' +
    h(me.email) +
    '</p><button class="secondary" data-logout>Sign out</button>' +
    deletionSettings(me, s.notice.accountEmailAvailable) +
    '</aside></div>'
  );
}
