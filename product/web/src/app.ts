import './sandbox-example.ts';
import type {
  Agent,
  ApiError,
  AppState,
  CommandStatusResponse,
  DecisionChangesResponse,
  DecisionTags,
  DelegateProfilePolicy,
  EmailPending,
  Friend,
  GooglePending,
  HostedMintResponse,
  MeetingRow,
  Notice,
  Owner,
  PeerInfo,
  Receipt,
  RequestRow,
  SignedInState,
} from './types.ts';
import {
  captureAccountLink,
  clearAccountLink,
  accountActionPage,
  submitAccountAction,
} from './account-actions.ts';
import {
  receiptLine,
  api,
  h,
  icon,
  link,
  announce,
  modal,
  onModalClose,
  initials,
  message,
  empty,
} from './ui.ts';
import {
  signup,
  emailStep,
  policyPage,
  policyAvailable,
  securityPage,
  desk,
  friendsPage,
  friendDetail,
  agentsPage,
  settings,
  trustPosturePanel,
  permissions,
  personMatch,
  profileKeyPattern,
  profileField,
  profileSummary,
  receivingHelpText,
} from './views.ts';
import {
  cloudUnavailable,
  connectionPanel,
  hostGroup,
  hostGuideMarkup,
  hostName,
  hostNote,
  hostSubmitLabel,
  hosted,
  isHostSlug,
  linkBoundaryNote,
  pairingBody,
  segmentSummary,
  setConnectorPlatforms,
  stateLabel,
  supportsAction,
} from './onboarding.ts';
import {
  requestsPage,
  commandFields,
  syncFriends,
  meetingStatus,
  formatCountdown,
  formatReceiptText,
  formatReceiptJson,
} from './requests.ts';
import { agentHostCapabilities } from './readiness.ts';
import { receiptAdvice } from './decision-help.ts';

interface SignupDraft {
  values: Record<string, string>;
  returnFocus: string;
  agreedVersions: string | null;
  google: string | null;
  email: string | null;
}

interface EmailRequestState {
  body: { email: string; destination: string; inviteCode?: string };
  retryAt: number;
  resent: boolean;
}

interface LoadedDecisions {
  tags: DecisionTags;
  meetings: MeetingRow[];
  requests: RequestRow[];
  receipts: Receipt[];
}

function $<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function $opt<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function formInput(form: HTMLFormElement, name: string): HTMLInputElement | null {
  const el = form.elements.namedItem(name);
  return el instanceof HTMLInputElement ? el : null;
}

function formSelect(form: HTMLFormElement, name: string): HTMLSelectElement | null {
  const el = form.elements.namedItem(name);
  return el instanceof HTMLSelectElement ? el : null;
}

let state: AppState = {};
let generation = 0;
let activeCommand: string | null = null;
let polling = false;
let openDotsAfterLogin = false;
let pendingPostAuthRoute: string | null = null;
let signupDraft: SignupDraft | null = null;
let verificationToken: string | null = null;
let emailRequest: EmailRequestState | null = null;
let resendTimer: ReturnType<typeof setTimeout> | undefined;
let eventStream: EventSource | null = null;
let sseConnected = false;
let sseEverConnected = false;
let sseReconnectTimer: ReturnType<typeof setTimeout> | undefined;
let sseReconnectAttempt = 0;
let sseLastRecoveryAttemptAt = 0;
let liveStatusShown = false;
let liveStatusTimer: ReturnType<typeof setTimeout> | undefined;
const SSE_BACKOFF_INITIAL_MS = 2000;
const SSE_BACKOFF_MAX_MS = 30000;
const SSE_RECOVERY_DEBOUNCE_MS = 350;
const pendingOwnerEvents = new Set<string>();
let countdownTimer: ReturnType<typeof setInterval> | undefined;
const copyResetTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

function currentAuthDestination(fallback = 'desk'): string {
  return pendingPostAuthRoute || (openDotsAfterLogin ? 'agents/link/dots' : fallback);
}

function postAuthRoute(fallback = 'desk'): string {
  const dest = currentAuthDestination(fallback);
  pendingPostAuthRoute = null;
  openDotsAfterLogin = false;
  return dest;
}

function parseInviteHandle(section: string | undefined, rawHandle: string | undefined): string | null {
  if (section !== 'add' || !rawHandle) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawHandle);
  } catch {
    return null;
  }
  const cleaned = decoded.trim().replace(/^@+/, '').toLowerCase();
  return /^[a-z][a-z0-9_]{2,39}$/.test(cleaned) ? cleaned : null;
}

function syncCountdowns(): void {
  if (document.hidden) return;
  const nodes = document.querySelectorAll<HTMLElement>('[data-release-at]');
  if (!nodes.length) {
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = undefined;
    }
    return;
  }
  const now = Date.now();
  for (const node of nodes) {
    const target = node.querySelector<HTMLElement>('[data-countdown-text]');
    if (!target) continue;
    const nextText = formatCountdown(node.dataset.releaseAt, now);
    if (target.textContent !== nextText) target.textContent = nextText;
  }
}

function ensureCountdownTimer(): void {
  const hasCountdowns = Boolean(document.querySelector('[data-release-at]'));
  if (!hasCountdowns) {
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = undefined;
    }
    return;
  }
  syncCountdowns();
  if (!countdownTimer) {
    countdownTimer = setInterval(syncCountdowns, 1000);
  }
}

function policyVersions(notice: Notice): string {
  return JSON.stringify([notice.termsVersion, notice.privacyVersion, notice.version]);
}

function saveSignupDraft(form: HTMLFormElement, returnFocus = 'signup-agreement'): void {
  const values: Record<string, string> = {};
  for (const key of ['name', 'email', 'handle', 'password', 'inviteCode']) {
    const input = formInput(form, key);
    if (input) values[key] = input.value;
  }
  const agreed = formInput(form, 'agreementAccepted');
  const agreedVersions =
    agreed?.checked && state.notice ? policyVersions(state.notice) : null;
  signupDraft = {
    values,
    returnFocus,
    agreedVersions,
    google: form.dataset.googleDraft || null,
    email: form.dataset.emailDraft || null,
  };
}

function forgetSignup(): void {
  signupDraft = null;
  const form = document.querySelector<HTMLFormElement>('[data-op="signup"]');
  if (form) form.reset();
}

window.addEventListener('pagehide', () => {
  forgetSignup();
  clearAccountLink();
  verificationToken = null;
  emailRequest = null;
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) void render();
});

const pilot = (): boolean => state.notice?.mode === 'onboarding';
let updatesStarted = false;
const route = (): string[] => (location.hash.slice(1).split('?')[0] ?? '').split('/');
const routeQuery = (): URLSearchParams =>
  new URLSearchParams(location.hash.slice(1).split('?')[1] ?? '');
const resolveLinkHost = (pathHost: string | undefined): string => {
  const candidate = pathHost || routeQuery().get('host') || undefined;
  return isHostSlug(candidate) ? candidate! : 'codex';
};
const go = (path: string): void => {
  if (location.hash === '#' + path) void render();
  else location.hash = path;
};

function syncNavCounts(): void {
  const signedIn = Boolean(state.me);
  const incomingFriends = signedIn
    ? (state.friends ?? []).filter((f) => f.state === 'pending' && f.direction === 'received').length
    : 0;
  let openRequests = 0;
  if (signedIn && !pilot()) {
    const ids = new Set<string>();
    for (const r of state.requests ?? []) {
      if (r.status === 'pending' || r.status === 'approved') ids.add(r.id);
    }
    for (const m of state.meetings ?? []) {
      if (m.status === 'pending' || m.status === 'approved') ids.add(m.id);
    }
    openRequests = ids.size;
  }
  const update = (key: 'friends' | 'requests', count: number, singular: string, plural: string): void => {
    const badge = document.querySelector<HTMLElement>('[data-nav-count="' + key + '"]');
    const navLink = badge?.closest<HTMLAnchorElement>('a');
    if (!badge) return;
    if (count > 0) {
      badge.textContent = String(count);
      badge.hidden = false;
      if (navLink) navLink.title = count + ' ' + (count === 1 ? singular : plural);
    } else {
      badge.textContent = '';
      badge.hidden = true;
      if (navLink) navLink.removeAttribute('title');
    }
  };
  update('friends', incomingFriends, 'incoming friend request', 'incoming friend requests');
  update('requests', openRequests, 'open request', 'open requests');
}

function setIdentity(me: Owner | null): void {
  const brand = document.querySelector<HTMLAnchorElement>('.wordmark');
  if (brand) {
    brand.href = me ? '#desk' : '#home';
    brand.setAttribute('aria-label', me ? 'PocketVegas desk' : 'PocketVegas home');
  }
  const entry = $<HTMLAnchorElement>('entry-link');
  entry.hidden = Boolean(me);
  const login = route()[0] === 'login';
  entry.href = login ? '#signup' : '#login';
  entry.textContent = login ? 'Create account' : 'Sign in';
  const nav = document.querySelector<HTMLElement>('.nav');
  if (nav) nav.hidden = !me;
  $('profile').hidden = !me;
  $('account-link').hidden = !me;
  if (me) {
    $('profile').innerHTML =
      '<span class="owner-avatar">' +
      h(initials(me.name)) +
      '</span><span>' +
      h(me.name) +
      '</span>' +
      icon('down');
    $('profile').setAttribute('aria-label', me.name + '’s account settings');
  }
  syncNavCounts();
}

async function loadDecisions(previous: AppState = {}): Promise<LoadedDecisions> {
  const tags: DecisionTags = previous.tags ?? { requests: [], receipts: [] };
  const [diff, meetings] = await Promise.all([
    api<DecisionChangesResponse>('/decision-changes', 'POST', tags),
    api<MeetingRow[]>('/meetings'),
  ]);
  const prevMeetings = previous.meetings ?? [];
  const unchanged =
    meetings.length === prevMeetings.length &&
    meetings.every((m, i) => {
      const old = prevMeetings[i];
      return (
        old !== undefined &&
        m.id === old.id &&
        m.status === old.status &&
        m.friend === old.friend &&
        m.direction === old.direction &&
        (m.releaseAt ?? null) === (old.releaseAt ?? null) &&
        (m.expiresAt ?? null) === (old.expiresAt ?? null)
      );
    });

  let reqTags = tags.requests;
  let reqRows = previous.requests ?? [];
  if (diff.requests) {
    const patch = diff.requests;
    reqTags = patch.order.map((i) =>
      i >= 0 ? (tags.requests[i] ?? '') : (patch.changed[-1 - i]?.tag ?? ''),
    );
    reqRows = patch.order.map((i) =>
      i >= 0 ? (reqRows[i] as RequestRow) : (patch.changed[-1 - i]?.row as RequestRow),
    );
  }

  let recTags = tags.receipts;
  let recRows = previous.receipts ?? [];
  if (diff.receipts) {
    const patch = diff.receipts;
    recTags = patch.order.map((i) =>
      i >= 0 ? (tags.receipts[i] ?? '') : (patch.changed[-1 - i]?.tag ?? ''),
    );
    recRows = patch.order.map((i) =>
      i >= 0 ? (recRows[i] as Receipt) : (patch.changed[-1 - i]?.row as Receipt),
    );
  }

  return {
    tags: { requests: reqTags, receipts: recTags },
    meetings: unchanged ? prevMeetings : meetings,
    requests: reqRows,
    receipts: recRows,
  };
}

function asSignedIn(s: AppState): SignedInState | null {
  if (!s.me || !s.notice) return null;
  return {
    me: s.me,
    notice: s.notice,
    agents: s.agents ?? [],
    friends: s.friends ?? [],
    meetings: s.meetings ?? [],
    requests: s.requests ?? [],
    receipts: s.receipts ?? [],
    tags: s.tags,
    profile: s.profile,
    directoryDelegated: s.directoryDelegated,
  };
}

async function render(focus = false): Promise<void> {
  const stamp = ++generation;
  const main = $('main');
  main.setAttribute('aria-busy', 'true');
  if (location.hash === '#signup/terms') history.replaceState(null, '', '#terms');
  captureAccountLink();
  const [destination, section, fragmentToken] = route();
  verificationToken =
    destination === 'signup' && section === 'verify' && /^[\w-]{43}$/.test(fragmentToken ?? '')
      ? (fragmentToken ?? null)
      : null;
  if (destination !== 'signup' || section !== 'check') emailRequest = null;
  if (destination !== 'friends') friendsFilterQuery = '';
  clearTimeout(resendTimer);
  if (destination !== 'signup' && destination !== 'terms' && destination !== 'security') {
    forgetSignup();
  }
  const details = main.querySelector<HTMLFormElement>('[data-op="signup"]');
  if (destination === 'terms' && details) {
    const returnFocus =
      section === 'service'
        ? 'signup-terms-link'
        : section === 'privacy'
          ? 'signup-privacy-link'
          : 'policy-link';
    saveSignupDraft(details, returnFocus);
  } else if (destination === 'security' && details) {
    const returnFocus =
      document.activeElement?.id === 'security-link' ? 'security-link' : 'signup-security-link';
    saveSignupDraft(details, returnFocus);
  }
  const overlay = $<HTMLDialogElement>('overlay');
  if (overlay.open) overlay.close();
  try {
    const [notice, me] = await Promise.all([
      api<Notice>('/notice'),
      api<Owner>('/me').catch((e: ApiError) => {
        if (e.status === 401) return null;
        throw e;
      }),
    ]);
    if (stamp !== generation) return;
    setConnectorPlatforms(notice.connectorPlatforms);
    let [view, id, host] = route();
    view = view || (me ? 'desk' : 'home');
    if (me && view === 'home') {
      history.replaceState(null, '', '#desk');
      view = 'desk';
      id = undefined;
    }
    const onboarding = notice.mode === 'onboarding';
    if (onboarding && view === 'requests') {
      history.replaceState(null, '', '#desk');
      view = 'desk';
      id = undefined;
    }
    let next: AppState = { me, notice };
    if (me) forgetSignup();
    const openingSignupLink = view === 'signup' && section === 'verify' && Boolean(verificationToken);
    const accountAction =
      view === 'password' ||
      (view === 'account' &&
        ['delete', 'deletion-email', 'deleted', 'expired'].includes(section ?? ''));
    if (me && view !== 'terms' && view !== 'security' && !openingSignupLink && !accountAction) {
      const sameOwner = Boolean(state.me && state.me.id === me.id);
      const needsDecisions =
        !onboarding &&
        (['desk', 'requests', 'signup', 'login'].includes(view) || !sameOwner);
      const [agents, friends, decisions] = await Promise.all([
        api<Agent[]>('/agents'),
        api<Friend[]>('/friends'),
        needsDecisions
          ? loadDecisions(sameOwner ? state : {})
          : Promise.resolve<LoadedDecisions>({
              tags: sameOwner ? (state.tags ?? { requests: [], receipts: [] }) : { requests: [], receipts: [] },
              meetings: sameOwner ? (state.meetings ?? []) : [],
              requests: sameOwner ? (state.requests ?? []) : [],
              receipts: sameOwner ? (state.receipts ?? []) : [],
            }),
      ]);
      next = { ...next, agents, friends, ...decisions };
      if (!onboarding && view === 'friend' && id && friends.some((f) => f.id === id && f.state === 'accepted')) {
        next.profile = await api<DelegateProfilePolicy>('/friends/' + id + '/profile').catch(
          (error: ApiError) => {
            if (error.status === 401) throw error;
            return null;
          },
        );
      }
    } else if (me && (view === 'terms' || view === 'security') && state.me && state.me.id === me.id) {
      next = {
        ...next,
        agents: state.agents,
        friends: state.friends,
        tags: state.tags,
        meetings: state.meetings,
        requests: state.requests,
        receipts: state.receipts,
      };
    }
    if (stamp !== generation) return;
    state = next;
    setIdentity(me);
    const reqLink = document.querySelector<HTMLElement>('.nav a[href="#requests"]');
    if (reqLink) reqLink.hidden = onboarding;
    if (me) {
      if (!updatesStarted) {
        startUpdates();
        updatesStarted = true;
      }
      if (!eventStream && sseReconnectTimer === undefined) {
        startEventStream();
      }
    } else {
      stopEventStream();
    }
    const home = !me && view === 'home';
    main.classList.toggle('landing', home);
    const landingNav = document.querySelector<HTMLElement>('.landing-nav');
    if (landingNav) landingNav.hidden = !home;
    $('footer-label').textContent = home ? 'PocketVegas' : 'Private owner console';
    let restoredFocus: HTMLElement | null = null;
    let agreementChanged = false;

    if (home) {
      const tmpl = $<HTMLTemplateElement>('landing-template');
      main.replaceChildren(tmpl.content.cloneNode(true));
      if (onboarding) {
        for (const cta of main.querySelectorAll<HTMLElement>('[data-landing-signup]')) {
          cta.textContent = 'Use an invitation';
        }
        const setupEl = $opt('landing-setup');
        if (setupEl) {
          setupEl.textContent =
            'With an invitation, you can link an agent and manage friend permissions here. Private requests are unavailable on this installation.';
        }
        const hostsEl = $opt('landing-chat-hosts');
        if (hostsEl) {
          hostsEl.textContent =
            'You can link Codex or Claude Code here to check your connection and manage the permissions you choose.';
        }
      }
      restoredFocus = landingSectionTarget(section);
    } else if (accountAction) {
      if (!me && view === 'account' && section === 'delete') $('entry-link').hidden = true;
      main.innerHTML = accountActionPage(view, section, { me, notice });
    } else if (me && openingSignupLink) {
      main.innerHTML = emailStep('switch', me.email);
    } else if (view === 'terms') {
      main.innerHTML = policyPage(notice, {
        returnTo: signupDraft?.google
          ? 'signup/google'
          : signupDraft?.email
            ? 'signup/email'
            : signupDraft
              ? 'signup'
              : '',
        signedIn: Boolean(me),
      });
      if (section === 'service') restoredFocus = $opt('policy-terms');
      if (section === 'privacy') restoredFocus = $opt('policy-privacy');
    } else if (view === 'security') {
      main.innerHTML = securityPage({
        signedIn: Boolean(me),
        returnTo: signupDraft?.google
          ? 'signup/google'
          : signupDraft?.email
            ? 'signup/email'
            : signupDraft
              ? 'signup'
              : '',
      });
      if (
        section &&
        ['threat-model', 'isolation', 'receipt-contract', 'owner-control', 'discovery'].includes(section)
      ) {
        restoredFocus = $opt('security-' + section);
      }
    } else if (!me) {
      if (view === 'agents' && id === 'link') {
        const linkHost = host || routeQuery().get('host') || undefined;
        if (linkHost === 'dots') openDotsAfterLogin = true;
        pendingPostAuthRoute = isHostSlug(linkHost) ? 'agents/link/' + linkHost : 'agents/link';
      }
      const inviteHandle = view === 'friends' ? parseInviteHandle(id, host) : null;
      if (inviteHandle) pendingPostAuthRoute = 'friends/add/@' + inviteHandle;
      view = view === 'login' ? 'login' : 'signup';
      if (view === 'signup' && destination !== 'signup') history.replaceState(null, '', '#signup');
      const feedback: Record<string, string> = {
        'invitation-needed':
          'This invitation code can’t be used. Request a new invitation to continue.',
        'google-expired': 'Your Google sign-in expired. Start again to continue.',
        'google-cancelled': 'Google sign-in was cancelled.',
        'google-failed': 'Google sign-in could not be verified. Please try again.',
        'google-conflict':
          'This email already uses another sign-in. Use the original method to access your account.',
      };
      let status = (section ? feedback[section] : undefined) ?? '';
      if (view === 'signup' && section === 'email') {
        try {
          next.verifiedEmail = await api<EmailPending>('/auth/email/pending');
        } catch (error) {
          const apiErr = error as ApiError;
          if (!apiErr.status || ![404, 410].includes(apiErr.status)) throw error;
          if (stamp === generation) go('signup/expired');
          return;
        }
        if (stamp !== generation) return;
      } else if (view === 'signup' && section === 'google') {
        try {
          next.google = await api<GooglePending>('/auth/google/pending');
        } catch (error) {
          if (stamp !== generation) return;
          const apiErr = error as ApiError;
          if (!apiErr.status || ![404, 409, 410].includes(apiErr.status)) throw error;
          view = 'login';
          status =
            feedback[apiErr.status === 409 ? 'google-conflict' : 'google-expired'] ?? '';
          history.replaceState(null, '', '#login');
          setIdentity(null);
        }
        if (stamp !== generation) return;
      }
      if (view === 'signup' && section === 'check') {
        main.innerHTML = emailRequest
          ? emailStep('check', emailRequest.body.email)
          : emailStep('waiting');
        if (emailRequest) updateResend();
      } else if (view === 'signup' && (section === 'expired' || section === 'verify')) {
        main.innerHTML = emailStep(section === 'verify' && verificationToken ? 'verify' : 'expired');
      } else {
        main.innerHTML = signup(
          notice,
          view === 'login',
          next.google ?? null,
          status,
          next.verifiedEmail ?? null,
        );
      }
      if (
        signupDraft &&
        (signupDraft.google !== (next.google?.draftId ?? null) ||
          signupDraft.email !== (next.verifiedEmail?.draftId ?? null))
      ) {
        signupDraft = null;
      }
      if (view === 'signup' && signupDraft && !next.google?.link) {
        const form = main.querySelector<HTMLFormElement>('[data-op="signup"]');
        if (form) {
          for (const [name, value] of Object.entries(signupDraft.values)) {
            const inp = formInput(form, name);
            if (inp) inp.value = value;
          }
          if (signupDraft.agreedVersions) {
            agreementChanged = signupDraft.agreedVersions !== policyVersions(notice);
            const agreeBox = formInput(form, 'agreementAccepted');
            if (agreeBox) agreeBox.checked = !agreementChanged;
          }
          restoredFocus =
            $opt(signupDraft.returnFocus) ?? form.querySelector<HTMLElement>('[data-retry]');
        }
        signupDraft = null;
      }
    } else {
      const signed = asSignedIn(state)!;
      if (view === 'signup' || view === 'login') view = 'desk';
      if (view === 'desk') main.innerHTML = desk(signed);
      else if (view === 'friends') {
        main.innerHTML = friendsPage(signed);
        const filterInput = main.querySelector<HTMLInputElement>('[data-friend-filter]');
        if (filterInput) {
          if (friendsFilterQuery) {
            filterInput.value = friendsFilterQuery;
            applyFriendFilter(filterInput);
          }
        } else {
          friendsFilterQuery = '';
        }
        const inviteHandle = parseInviteHandle(id, host);
        if (inviteHandle) {
          const findForm = main.querySelector<HTMLFormElement>('form[data-op="find-friend"]');
          const queryInput = findForm ? formInput(findForm, 'query') : null;
          if (findForm && queryInput) {
            const handleQuery = '@' + inviteHandle;
            queryInput.value = handleQuery;
            restoredFocus = queryInput;
            void lookupFriendHandle(findForm, handleQuery);
          }
        }
      } else if (view === 'friend') main.innerHTML = friendDetail(signed, id);
      else if (view === 'agents' || view === 'agent') {
        const linking = view === 'agents' && id === 'link';
        main.innerHTML = agentsPage(
          signed,
          view === 'agent' ? (id ?? null) : null,
          linking,
          linking ? resolveLinkHost(host) : 'codex',
        );
        const agentForm = main.querySelector<HTMLFormElement>('[data-op="agent"]');
        if (linking && agentForm) updateHostForm(agentForm);
      } else if (view === 'settings') {
        main.innerHTML = settings(signed);
        if (id === 'account') {
          const detail = $opt<HTMLDetailsElement>('account-removal');
          if (detail) {
            detail.open = true;
            restoredFocus = detail.querySelector<HTMLElement>('summary');
          }
        }
      } else if (view === 'requests') {
        main.innerHTML = requestsPage(signed, id === 'agent');
        if (id !== 'agent') applyRequestsFilter(main);
        else requestsSearchQuery = '';
      } else {
        requestsSearchQuery = '';
        main.innerHTML = empty('Page unavailable', 'Return to your desk.', link('Open desk', 'desk'));
      }
      if (view !== 'requests') requestsSearchQuery = '';
    }
    if (view !== 'friends') friendsFilterQuery = '';
    if (stamp !== generation) return;
    for (const a of document.querySelectorAll<HTMLAnchorElement>('.nav a')) {
      const active =
        a.hash.slice(1) === (view === 'friend' ? 'friends' : view === 'agent' ? 'agents' : view);
      if (active) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
    if (view === 'requests' && id === 'agent') {
      const form = main.querySelector<HTMLFormElement>('[data-op=command]');
      const signed = asSignedIn(state);
      if (form && signed) syncFriends(form, signed);
      void refreshAgentReceipt();
    }
    const h1 = main.querySelector<HTMLElement>('h1');
    document.title = (h1?.textContent ?? 'PocketVegas') + ' · PocketVegas';
    if (focus) {
      h1?.focus({ preventScroll: true });
      scrollTo(0, 0);
    }
    const agreeInput = $opt<HTMLInputElement>('signup-agreement');
    if (agreementChanged && agreeInput?.form) {
      report(new Error('review_current_terms'), agreeInput.form);
    } else if (restoredFocus) {
      restoredFocus.focus();
      if (view === 'terms' || view === 'security' || home) restoredFocus.scrollIntoView({ block: 'start' });
    }
    ensureCountdownTimer();
  } catch (e) {
    if (stamp === generation) {
      state = {};
      stopEventStream();
      setIdentity(null);
      main.classList.remove('landing');
      $('footer-label').textContent = 'Private owner console';
      main.innerHTML = empty(
        'Console unavailable',
        message(e),
        '<button class="secondary" data-retry>Try again</button>',
      );
    }
  } finally {
    if (stamp === generation) {
      main.removeAttribute('aria-busy');
      drainPendingOwnerEvents();
    }
  }
}

function report(e: unknown, form?: HTMLFormElement | null): void {
  const err = e as ApiError;
  const code = err?.message ?? '';
  if (
    code === 'stale_revision' &&
    form &&
    ['friend-profile', 'grant', 'default-rules'].includes(form.dataset.op ?? '') &&
    form.isConnected
  ) {
    let feedback = form.querySelector<HTMLElement>('[role="alert"]');
    if (!feedback) {
      feedback = document.createElement('p');
      feedback.className = 'error-line';
      feedback.setAttribute('role', 'alert');
      form.append(feedback);
    }
    feedback.textContent =
      'These settings changed in another session. Reload the saved settings and review them before saving.';
    if (!form.querySelector('[data-retry]')) {
      const reload = document.createElement('button');
      reload.type = 'button';
      reload.className = 'secondary';
      reload.dataset.retry = '';
      reload.textContent = 'Reload saved settings';
      form.append(reload);
    }
    form.querySelector<HTMLElement>('[data-retry]')?.focus();
    return;
  }
  if (code === 'invalid_invitation' && form?.dataset.emailDraft) {
    forgetSignup();
    go('signup/invitation-needed');
    return;
  }
  const accountOp = /^(password|deletion)-/.test(form?.dataset.op ?? '');
  if (accountOp && !form?.isConnected) return;
  if (accountOp && code === 'email_link_expired') {
    clearAccountLink();
    go(form?.dataset.op === 'password-reset' ? 'password/expired' : 'account/expired');
    return;
  }
  if (code === 'email_link_expired') {
    forgetSignup();
    verificationToken = null;
    history.replaceState(null, '', '#signup/expired');
    void render(true);
    return;
  }
  if (code === 'email_account_changed') {
    forgetSignup();
    void render();
    announce('The verified email changed. Review the address before continuing.');
    return;
  }
  if (code === 'google_account_changed') {
    forgetSignup();
    void render();
    announce('The selected Google account changed. Review the account and try again.');
    return;
  }
  if (code === 'google_expired') {
    go('login/google-expired');
    return;
  }
  if (code === 'google_link_conflict') {
    go('login/google-conflict');
    return;
  }
  const accountErrors: Record<string, string> = {
    unauthenticated: 'Sign in to the account that received the deletion email.',
    email_unavailable: 'Account email is temporarily unavailable. Try again later.',
    email_capacity: 'The daily email limit has been reached. Try again tomorrow.',
    email_delivery_failed: 'Email delivery is temporarily unavailable. Try again later.',
    deletion_account_mismatch:
      'This link belongs to a different account. Switch to the account that received the email.',
  };
  const text =
    accountOp && accountErrors[code]
      ? accountErrors[code]
      : form?.dataset.op === 'google-link' && code === 'invalid_credentials'
        ? 'That PocketVegas password did not match.'
        : message(err);
  announce(text);
  if (
    form &&
    ['login', 'google-link'].includes(form.dataset.op ?? '') &&
    code === 'invalid_credentials'
  ) {
    const pw = formInput(form, 'password');
    if (pw) {
      pw.value = '';
      pw.focus();
    }
  } else if (err.status === 401 || code === 'stale_revision' || code === 'notice_changed') {
    void render();
    return;
  }
  if (form?.isConnected) {
    let n = form.querySelector<HTMLElement>('[role="alert"]');
    if (!n) {
      n = document.createElement('p');
      n.className = 'error-line';
      n.setAttribute('role', 'alert');
      form.append(n);
    }
    n.textContent = text;
    if (
      [
        'invalid_invitation',
        'invalid_handle',
        'handle_taken',
        'stale_handle',
        'agreement_required',
        'review_current_terms',
        'registration_unavailable',
        'password_too_short',
      ].includes(code)
    ) {
      const names: Record<string, string> = {
        invalid_invitation: 'inviteCode',
        agreement_required: 'agreementAccepted',
        review_current_terms: 'agreementAccepted',
        registration_unavailable: 'email',
        password_too_short: 'password',
      };
      const targetName = names[code] ?? 'handle';
      const input = formInput(form, targetName) ?? formInput(form, 'query');
      if (input) {
        const disclosure = input.closest<HTMLDetailsElement>('details');
        if (disclosure) disclosure.open = true;
        n.id = input.name + '-error';
        if (input.dataset.description === undefined) {
          input.dataset.description = input.getAttribute('aria-describedby') ?? '';
        }
        input.setAttribute('aria-invalid', 'true');
        input.setAttribute(
          'aria-describedby',
          [input.dataset.description, n.id].filter(Boolean).join(' '),
        );
        input.focus();
      }
    }
  }
}

function syncAccessLimits(form: HTMLFormElement, openOnCheck = false): void {
  const access = formInput(form, 'access');
  const limits = form.querySelector<HTMLDetailsElement>('[data-access-limits]');
  if (!limits) return;
  const enabled = Boolean(access && !access.disabled && access.checked);
  limits.hidden = !enabled;
  if (!enabled) {
    limits.open = false;
    const alert = form.querySelector('[role="alert"]');
    if (alert?.textContent === message(new Error('choose_limits'))) {
      alert.remove();
    }
  } else if (openOnCheck) {
    limits.open = true;
  }
}

function updateHostForm(form: HTMLFormElement): void {
  const hostSelectEl = formSelect(form, 'host');
  if (!hostSelectEl) return;
  const host = hostSelectEl.value;
  const group = hostGroup(host);
  if (group === 'remote') form.dataset.lastRemoteHost = host;
  else form.dataset.lastLocalHost = host;
  for (const btn of form.querySelectorAll<HTMLButtonElement>('[data-host-segment]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.hostSegment === group));
  }
  const summaryEl = form.querySelector<HTMLElement>('[data-segment-summary]');
  if (summaryEl) summaryEl.textContent = segmentSummary(group);
  const noteEl = form.querySelector<HTMLElement>('.host-note');
  if (noteEl) noteEl.textContent = hostNote(host);
  const guideEl = form.querySelector<HTMLElement>('[data-host-guide]');
  if (guideEl) {
    guideEl.innerHTML = hostGuideMarkup(host, pilot());
  }
  const boundaryNoteEl = form.querySelector<HTMLElement>('[data-link-boundary-note]');
  if (boundaryNoteEl) boundaryNoteEl.dataset.linkBoundarySegment = group;
  const boundaryCopyEl = form.querySelector<HTMLElement>('[data-link-boundary-copy]');
  if (boundaryCopyEl) boundaryCopyEl.textContent = linkBoundaryNote(host);
  for (const key of Object.keys(permissions)) {
    const input = formInput(form, key);
    if (!input) continue;
    input.disabled = !supportsAction(host, key);
    const lbl = input.closest<HTMLElement>('label');
    if (lbl) lbl.hidden = input.disabled;
  }
  const profile = formInput(form, 'field-profile');
  if (profile) {
    profile.disabled = !agentHostCapabilities(host).nativeChat;
    const lbl = profile.closest<HTMLElement>('label');
    if (lbl) lbl.hidden = profile.disabled;
    if (profile.disabled) profile.checked = false;
  }
  const button = form.querySelector<HTMLButtonElement>('button[type=submit]');
  if (button) {
    button.textContent = hostSubmitLabel(host);
    button.disabled = cloudUnavailable(host);
  }
  syncAccessLimits(form, false);
}

function selectHostSegment(form: HTMLFormElement, group: 'local' | 'remote'): void {
  const hostSelectEl = formSelect(form, 'host');
  if (!hostSelectEl) return;
  if (hostGroup(hostSelectEl.value) === group) {
    updateHostForm(form);
    return;
  }
  const nextHost =
    group === 'remote'
      ? form.dataset.lastRemoteHost || 'remote-mcp'
      : form.dataset.lastLocalHost || 'codex';
  const name = formInput(form, 'name');
  hostSelectEl.value = nextHost;
  if (name && (!name.value.trim() || name.value === name.defaultValue)) {
    name.defaultValue = hostName(nextHost);
    name.value = name.defaultValue;
  }
  updateHostForm(form);
}

function confirmation(
  title: string,
  text: string,
  label: string,
  action: () => Promise<void>,
  extraHtml = '',
): void {
  modal(
    title,
    '<p>' +
      h(text) +
      '</p>' +
      extraHtml +
      '<div class="form-foot"><button class="secondary" id="cancel-action">Cancel</button><button class="primary" id="confirm-action">' +
      h(label) +
      '</button></div>',
  );
  const overlay = $<HTMLDialogElement>('overlay');
  $('cancel-action').onclick = () => overlay.close();
  const confirmBtn = $<HTMLButtonElement>('confirm-action');
  confirmBtn.onclick = async () => {
    confirmBtn.disabled = true;
    try {
      await action();
      overlay.close();
      await render();
    } catch (err) {
      overlay.close();
      report(err);
    }
  };
}

function showPairing(result: Agent, secret?: string): void {
  const originRoute = location.hash;
  const dialog = $<HTMLDialogElement>('overlay');
  modal('Connect ' + result.name, pairingBody(result, secret, pilot()));
  dialog.addEventListener(
    'close',
    () => {
      if (
        dialog.open ||
        location.hash !== originRoute ||
        !['BODY', 'DIALOG', 'HTML'].includes(document.activeElement?.tagName ?? '')
      ) {
        return;
      }
      const control = document.querySelector<HTMLElement>(
        '#main [data-renew],#main [data-open-muse],#main a[href="#agent/' +
          CSS.escape(result.id) +
          '"]',
      );
      control?.focus({ preventScroll: true });
    },
    { once: true },
  );
  const done = $opt<HTMLButtonElement>('pair-done');
  if (done) {
    done.onclick = async () => {
      done.disabled = true;
      try {
        const agent = (await api<Agent[]>('/agents')).find((a) => a.id === result.id);
        if (!agent) {
          dialog.close();
          go('agents');
          return;
        }
        if (agent.state === 'expired' || agent.state === 'linked') {
          dialog.close();
          go('agent/' + agent.id);
          announce(stateLabel(agent) + '.');
          return;
        }
        announce('Waiting for setup. Complete the connection in your agent app.');
        let status = $opt<HTMLElement>('pair-status');
        if (!status) {
          status = document.createElement('p');
          status.id = 'pair-status';
          status.className = 'note';
          status.setAttribute('role', 'status');
          done.closest('.form-foot')?.before(status);
        }
        status.textContent = 'Still waiting for your agent to pair.';
      } catch (e) {
        report(e);
      } finally {
        if (done.isConnected) done.disabled = false;
      }
    };
  }
}

async function command(body: {
  key: string;
  agentId: string;
  intent: Record<string, unknown>;
}): Promise<void> {
  activeCommand = body.key;
  const job = await api<{ id: string }>('/commands', 'POST', body);
  const output = $opt<HTMLElement>('chat-result');
  if (output) {
    output.dataset.command = 'true';
    output.textContent = 'Waiting for your linked agent…';
  }
  const failMessages: Record<string, string> = {
    denied: 'The agent lacks permission for this action.',
    conflict: 'The settings changed. Review the current permissions.',
    expired: 'This command expired.',
    unavailable: 'The agent could not complete this action.',
  };
  for (let i = 0; i < 30; i++) {
    if (activeCommand !== job.id || !output?.isConnected) return;
    const c = await api<CommandStatusResponse>('/commands/' + job.id);
    if (c.outcome === 'pending') {
      await new Promise((r) => setTimeout(r, 500));
      continue;
    }
    if (c.outcome !== 'done') {
      output.textContent = failMessages[c.outcome] ?? 'The agent could not complete this action.';
      return;
    }
    if (c.operation === 'grant') {
      state.friends = await api<Friend[]>('/friends');
      const friend = state.friends.find((f) => f.id === c.friend);
      output.textContent =
        (friend?.peer.name ?? 'Your friend') +
        (c.enabled ? ' can now send you requests.' : ' can no longer send you requests.');
    }
    if (c.operation === 'inspect' && c.friend) {
      const f = await api<Friend>('/friends/' + c.friend + '/access');
      output.textContent =
        f.peer.name + (f.outgoing.invite ? ' can send you requests.' : ' cannot send you requests.');
    }
    if (c.operation === 'friends') {
      output.textContent =
        (await api<Friend[]>('/friends'))
          .filter((f) => f.state === 'accepted')
          .map((f) => f.peer.name)
          .join(', ') || 'No friends yet.';
    }
    if (c.operation === 'receipt') {
      const r = (await api<Receipt[]>('/receipts')).find((item) => item.id === c.reference);
      output.textContent = r ? (await ownerReceipt(r)).text : 'No released receipt.';
    }
    return;
  }
  if (output?.isConnected) {
    output.textContent =
      'Your agent has not picked this up yet. Check that its connector is running.';
  }
}

function selectedProfileFields(form: HTMLFormElement): string[] {
  return Array.from(
    form.querySelectorAll<HTMLInputElement>('input[name="profileField"]:checked'),
    (input) => input.value,
  );
}

function updateProfilePreview(form: HTMLFormElement): void {
  const summary = form.querySelector<HTMLElement>('[data-profile-summary]');
  if (summary) summary.textContent = profileSummary(selectedProfileFields(form));
  const limitEl = form.querySelector<HTMLElement>('[data-limit-preview]');
  const limitInput = formInput(form, 'dailyLimit');
  if (limitEl && limitInput) {
    const num = Number(limitInput.value);
    if (Number.isFinite(num) && num >= 1 && num <= 256) {
      limitEl.textContent = String(Math.trunc(num));
    }
  }
}

async function lookupFriendHandle(form: HTMLFormElement, query: string): Promise<void> {
  let person: PeerInfo;
  try {
    person = await api<PeerInfo>('/people/lookup', 'POST', { handle: query });
  } catch (e) {
    const queryInput = formInput(form, 'query');
    if (!form.isConnected || queryInput?.value.trim() !== query) return;
    if (e instanceof Error && e.message === 'not_found') {
      const matchEl = $opt('person-match');
      if (matchEl) {
        matchEl.textContent = 'No other person found. Check the full handle with your friend.';
      }
      return;
    }
    throw e;
  }
  const queryInput = formInput(form, 'query');
  const signed = asSignedIn(state);
  if (form.isConnected && queryInput?.value.trim() === query && signed) {
    const matchEl = $opt('person-match');
    if (matchEl) matchEl.innerHTML = personMatch(person, signed);
  }
}

const DIRTY_OPS = new Set([
  'grant',
  'friend-profile',
  'default-rules',
  'consent',
  'incoming-agent',
  'change-handle',
]);

function markFormDirty(form: HTMLFormElement): void {
  form.dataset.edited = 'true';
  const op = form.dataset.op ?? '';
  const tracked = DIRTY_OPS.has(op) || (op === 'agent' && Boolean(form.dataset.id));
  if (!tracked) return;
  const foot = form.querySelector<HTMLElement>('.form-foot');
  if (!foot || foot.querySelector('[data-unsaved-cue]')) return;
  const cue = document.createElement('span');
  cue.className = 'unsaved-cue';
  cue.dataset.unsavedCue = 'true';
  cue.setAttribute('role', 'status');
  cue.textContent = 'Unsaved changes';
  foot.append(cue);
}

function addProfileField(form: HTMLFormElement): boolean {
  const input = formInput(form, 'newField');
  if (!input) return false;
  const key = input.value.trim();
  if (['constructor', 'prototype'].includes(key)) {
    input.setCustomValidity('This field name is reserved. Choose another name.');
    input.reportValidity();
    return false;
  }
  if (!profileKeyPattern.test(key)) {
    input.setCustomValidity(
      'Start with a lowercase letter and use lowercase letters, numbers or underscores.',
    );
    input.reportValidity();
    return false;
  }
  const list = form.querySelector<HTMLElement>('[data-profile-fields]');
  if (!list) return false;
  const checkbox = Array.from(list.querySelectorAll<HTMLInputElement>('input')).find(
    (fld) => fld.value === key,
  );
  if (!checkbox?.checked && selectedProfileFields(form).length >= 12) {
    input.setCustomValidity('Choose up to 12 fields. Clear a field before adding another.');
    input.reportValidity();
    return false;
  }
  if (!checkbox) list.insertAdjacentHTML('beforeend', profileField(key, true));
  else checkbox.checked = true;
  input.value = '';
  input.setCustomValidity('');
  updateProfilePreview(form);
  markFormDirty(form);
  input.focus();
  return true;
}

let requestsFilter: 'all' | 'open' | 'receipts' = 'all';
let requestsSearchQuery = '';
let friendsFilterQuery = '';

function applyRequestsFilter(root: ParentNode): void {
  const buttons = [...root.querySelectorAll<HTMLButtonElement>('[data-requests-filter]')];
  if (!buttons.length) {
    requestsFilter = 'all';
  } else {
    for (const btn of buttons) {
      btn.setAttribute('aria-pressed', String(btn.dataset.requestsFilter === requestsFilter));
    }
  }
  const searchInput = root.querySelector<HTMLInputElement>('[data-requests-search]');
  if (!searchInput) {
    requestsSearchQuery = '';
  } else if (searchInput.value !== requestsSearchQuery) {
    searchInput.value = requestsSearchQuery;
  }
  const raw = searchInput ? searchInput.value.trim() : '';
  const needle = raw.replace(/^@+/, '').toLowerCase();

  const openSection = root.querySelector<HTMLElement>('[data-requests-section="open"]');
  const receiptsSection = root.querySelector<HTMLElement>('[data-requests-section="receipts"]');
  const openItems = openSection
    ? [...openSection.querySelectorAll<HTMLElement>('[data-request-search]')]
    : [];
  const receiptItems = receiptsSection
    ? [...receiptsSection.querySelectorAll<HTMLElement>('[data-request-search]')]
    : [];

  let openShown = 0;
  for (const item of openItems) {
    const hay = item.dataset.requestSearch ?? '';
    const match = !needle || hay.includes(needle);
    item.hidden = !match;
    if (match) openShown += 1;
  }
  let receiptsShown = 0;
  for (const item of receiptItems) {
    const hay = item.dataset.requestSearch ?? '';
    const match = !needle || hay.includes(needle);
    item.hidden = !match;
    if (match) receiptsShown += 1;
  }

  const totalInTab =
    requestsFilter === 'open'
      ? openItems.length
      : requestsFilter === 'receipts'
        ? receiptItems.length
        : openItems.length + receiptItems.length;
  const shownInTab =
    requestsFilter === 'open'
      ? openShown
      : requestsFilter === 'receipts'
        ? receiptsShown
        : openShown + receiptsShown;

  const countEl = root.querySelector<HTMLElement>('[data-requests-search-count]');
  if (countEl) {
    countEl.textContent = needle ? String(shownInTab) + ' of ' + String(totalInTab) : '';
  }

  const noMatches = Boolean(needle) && shownInTab === 0;
  const emptyBox = root.querySelector<HTMLElement>('[data-requests-search-empty]');
  const emptyText = root.querySelector<HTMLElement>('[data-requests-search-empty-text]');
  if (emptyBox) emptyBox.hidden = !noMatches;
  if (emptyText && noMatches) {
    emptyText.textContent =
      requestsFilter === 'open'
        ? 'No open requests match "' + raw + '".'
        : requestsFilter === 'receipts'
          ? 'No receipts match "' + raw + '".'
          : 'No requests match "' + raw + '".';
  }

  if (openSection) {
    openSection.hidden =
      requestsFilter === 'receipts' || noMatches || (Boolean(needle) && openShown === 0);
  }
  if (receiptsSection) {
    receiptsSection.hidden =
      requestsFilter === 'open' || noMatches || (Boolean(needle) && receiptsShown === 0);
  }
}

function applyFriendFilter(input: HTMLInputElement): void {
  const section = input.closest('section') ?? document;
  const rows = [...section.querySelectorAll<HTMLTableRowElement>('tbody tr[data-friend-search]')];
  if (!rows.length) return;
  const raw = input.value.trim();
  const needle = raw.replace(/^@+/, '').toLowerCase();
  let shown = 0;
  for (const row of rows) {
    const hay = row.dataset.friendSearch ?? '';
    const match = !needle || hay.includes(needle);
    row.hidden = !match;
    if (match) shown += 1;
  }
  const countEl = section.querySelector<HTMLElement>('[data-friend-filter-count]');
  if (countEl) {
    countEl.textContent = needle ? String(shown) + ' of ' + String(rows.length) : '';
  }
  const table = section.querySelector<HTMLElement>('table.friend-table');
  const emptyBox = section.querySelector<HTMLElement>('[data-friend-filter-empty]');
  const emptyText = section.querySelector<HTMLElement>('[data-friend-filter-empty-text]');
  if (table) table.hidden = shown === 0;
  if (emptyBox) emptyBox.hidden = shown > 0;
  if (emptyText && shown === 0) {
    emptyText.textContent = 'No friends match "' + raw + '".';
  }
}

const shareCode = (value: string): boolean =>
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value.trim());

function updateLiveValidation(input: HTMLInputElement, blurred: boolean): void {
  if (input.id === 'public-handle') {
    const help = $opt<HTMLElement>('handle-help');
    if (!help) return;
    const defaultText = help.dataset.defaultHelp ?? help.textContent ?? '';
    const clean = input.value.trim().replace(/^@+/, '');
    if (!clean) {
      help.textContent = defaultText;
      delete help.dataset.valid;
      return;
    }
    if (/^pv_/i.test(clean)) {
      help.textContent = 'The pv_ prefix is reserved. Choose another handle.';
      help.dataset.valid = 'warn';
      return;
    }
    if (!/^[a-zA-Z]/.test(clean)) {
      help.textContent = 'Start with a letter.';
      help.dataset.valid = 'warn';
      return;
    }
    if (!/^[a-zA-Z0-9_]+$/.test(clean)) {
      help.textContent = 'Use only letters, numbers, or underscores.';
      help.dataset.valid = 'warn';
      return;
    }
    if (clean.length > 40) {
      help.textContent = 'Use 40 characters or fewer.';
      help.dataset.valid = 'warn';
      return;
    }
    if (clean.length >= 3) {
      help.textContent = '✓ Looks good (@' + clean + ')';
      help.dataset.valid = 'ok';
      return;
    }
    if (blurred) {
      const need = 3 - clean.length;
      help.textContent = 'Add ' + need + ' more ' + (need === 1 ? 'character.' : 'characters.');
      help.dataset.valid = 'warn';
    } else {
      help.textContent = defaultText;
      delete help.dataset.valid;
    }
    return;
  }
  if (input.id === 'new-password' || input.id === 'reset-password') {
    const help = $opt<HTMLElement>(input.id === 'reset-password' ? 'reset-help' : 'password-help');
    if (!help) return;
    const len = input.value.length;
    if (len === 0) {
      help.textContent = 'At least 12 characters';
      delete help.dataset.valid;
      return;
    }
    if (len >= 12) {
      help.textContent = '✓ 12+ characters';
      help.dataset.valid = 'ok';
      return;
    }
    help.textContent = len + ' of 12 characters';
    help.dataset.valid = blurred ? 'warn' : 'progress';
  }
}

document.addEventListener('input', (event) => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement || input instanceof HTMLSelectElement)) return;
  if (input instanceof HTMLInputElement) {
    if (input.hasAttribute('data-friend-filter')) {
      friendsFilterQuery = input.value;
      applyFriendFilter(input);
      return;
    }
    if (input.hasAttribute('data-requests-search')) {
      requestsSearchQuery = input.value;
      applyRequestsFilter($('main'));
      return;
    }
    updateLiveValidation(input, false);
  }
  const form = input.form;
  if (!form) return;
  markFormDirty(form);
  if (form.dataset.op === 'friend-profile') {
    formInput(form, 'newField')?.setCustomValidity('');
    if (input instanceof HTMLInputElement && input.name === 'profileField') {
      if (selectedProfileFields(form).length > 12) {
        input.checked = false;
        announce('Choose up to 12 fields.');
      }
      updateProfilePreview(form);
    } else if (input instanceof HTMLInputElement && input.name === 'dailyLimit') {
      updateProfilePreview(form);
    }
  }
  if (input.getAttribute('aria-invalid') === 'true') {
    announce('');
    input.removeAttribute('aria-invalid');
    if (input.dataset.description) input.setAttribute('aria-describedby', input.dataset.description);
    else input.removeAttribute('aria-describedby');
    document.getElementById(input.name + '-error')?.remove();
  }
  if (form.dataset.op === 'find-friend') {
    $opt('person-match')?.replaceChildren();
    form.querySelector('[role=alert]')?.remove();
    const btn = form.querySelector<HTMLButtonElement>('[type=submit]');
    if (btn) btn.textContent = shareCode(input.value) ? 'Send request' : 'Find person';
  }
});

document.addEventListener('focusout', (event) => {
  const input = event.target;
  if (input instanceof HTMLInputElement) {
    updateLiveValidation(input, true);
  }
});

document.addEventListener('change', (event) => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement || input instanceof HTMLSelectElement)) return;
  const form = input.form;
  if (form) markFormDirty(form);
  if (
    input.name === 'handle' &&
    ['signup', 'change-handle'].includes(form?.dataset.op ?? '')
  ) {
    input.value = input.value.trim().replace(/^@/, '');
  }
  if (form?.dataset.op === 'command' && ['agent', 'action'].includes(input.name)) {
    const signed = asSignedIn(state);
    if (signed) {
      if (input.name === 'agent') {
        const container = form.querySelector<HTMLElement>('[data-command-fields]');
        if (container) container.innerHTML = commandFields(signed, input.value);
      }
      syncFriends(form, signed);
    }
  }
  if (form?.dataset.op === 'incoming-agent' && input instanceof HTMLSelectElement && input.name === 'agent') {
    const help = form.querySelector<HTMLElement>('#receiving-help');
    const selected = input.selectedOptions[0];
    const kind = selected?.dataset.hostKind;
    if (help) {
      help.textContent = receivingHelpText(
        kind === 'local' || kind === 'remote' ? kind : 'none',
      );
    }
  }
  if (input.name === 'host' && form?.dataset.op === 'agent') {
    const name = formInput(form, 'name');
    if (name && (!name.value.trim() || name.value === name.defaultValue)) {
      name.defaultValue = hostName(input.value);
      name.value = name.defaultValue;
    }
    updateHostForm(form);
  }
  if (input instanceof HTMLInputElement && input.name === 'access' && form?.dataset.op === 'agent') {
    syncAccessLimits(form, input.checked);
  }
  if (input.matches('form[data-op=command] select[name=agent]')) {
    const output = $opt<HTMLElement>('chat-result');
    if (output) {
      output.textContent = '';
      delete output.dataset.command;
      delete output.dataset.receipt;
      delete output.dataset.recheck;
    }
    void refreshAgentReceipt();
  }
});

function updateResend(): void {
  const button = document.querySelector<HTMLButtonElement>('[data-op="email-resend"] button');
  if (!button || !emailRequest) return;
  const remaining = emailRequest.retryAt - Date.now();
  button.disabled = remaining > 0;
  const status = document.querySelector<HTMLElement>('[data-resend-status]');
  if (status) {
    status.textContent =
      remaining > 0
        ? (emailRequest.resent ? 'Another link requested. ' : '') +
          'You can request another link after one minute.'
        : '';
  }
  clearTimeout(resendTimer);
  if (remaining > 0) resendTimer = setTimeout(updateResend, remaining);
}

document.addEventListener('submit', async (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || !form.dataset.op) return;
  event.preventDefault();
  const button =
    event.submitter instanceof HTMLButtonElement ? event.submitter : null;
  if (button) button.disabled = true;
  const d = new FormData(form);
  const op = form.dataset.op;
  const val = (k: string): string => String(d.get(k) ?? '');
  try {
    if (/^(password|deletion)-/.test(op)) {
      await submitAccountAction(form, go, render);
      return;
    }
    if (op === 'email-start' || op === 'email-resend') {
      const inviteInput = formInput(form, 'inviteCode');
      const body =
        op === 'email-resend'
          ? emailRequest?.body
          : {
              email: val('email').trim(),
              destination: currentAuthDestination('desk'),
              ...(inviteInput ? { inviteCode: val('inviteCode').trim() } : {}),
            };
      if (!body) return;
      await api('/auth/email/start', 'POST', body);
      if (!form.isConnected) return;
      emailRequest = { body, retryAt: Date.now() + 60000, resent: op === 'email-resend' };
      go('signup/check');
      return;
    }
    if (op === 'email-open') {
      await api('/auth/email/open', 'POST', { token: verificationToken });
      if (form.isConnected) {
        verificationToken = null;
        history.replaceState(null, '', '#signup/email');
        await render(true);
      }
      return;
    }
    if (op === 'email-switch') {
      await api('/logout', 'POST', {});
      activeCommand = null;
      await render(true);
      return;
    }
    if (op === 'signup') {
      const input = formInput(form, 'handle');
      const candidate = (input?.value ?? '').trim().replace(/^@/, '');
      if (!/^[a-z][a-z0-9_]{2,39}$/i.test(candidate) || /^pv_/i.test(candidate)) {
        throw new Error('invalid_handle');
      }
      const notice = state.notice;
      if (!notice || !policyAvailable(notice)) return;
      if (!d.has('agreementAccepted')) throw new Error('agreement_required');
      const body: Record<string, unknown> = {
        name: val('name'),
        handle: candidate,
        consentVersion: notice.version,
        consentAllowed: true,
        agreementAccepted: true,
        termsVersion: notice.termsVersion,
        privacyVersion: notice.privacyVersion,
      };
      if (form.dataset.googleDraft) body.draftId = form.dataset.googleDraft;
      else if (form.dataset.emailDraft) {
        Object.assign(body, { draftId: form.dataset.emailDraft, password: val('password') });
      } else {
        Object.assign(body, { email: val('email'), password: val('password') });
      }
      if (formInput(form, 'inviteCode')) body.inviteCode = val('inviteCode').trim();
      let completed: { destination?: string };
      try {
        completed = await api<{ destination?: string }>(
          form.dataset.googleDraft ? '/auth/google/signup' : '/signup',
          'POST',
          body,
        );
      } catch (error) {
        if (!form.isConnected || route()[0] !== 'signup') return;
        if (error instanceof Error && error.message === 'notice_changed') {
          const agreeBox = formInput(form, 'agreementAccepted');
          if (agreeBox) agreeBox.checked = false;
          saveSignupDraft(form);
          await render();
          const checkbox = $opt<HTMLInputElement>('signup-agreement');
          if (checkbox?.form) report(new Error('review_current_terms'), checkbox.form);
          return;
        }
        throw error;
      }
      forgetSignup();
      const fallbackRoute = postAuthRoute('desk');
      go(completed.destination || fallbackRoute);
      return;
    }
    if (op === 'google-link') {
      const completed = await api<{ destination: string }>('/auth/google/link', 'POST', {
        password: val('password'),
        draftId: form.dataset.googleDraft,
      });
      const fallbackRoute = postAuthRoute('desk');
      go(completed.destination || fallbackRoute);
      return;
    }
    if (op === 'login') {
      await api('/login', 'POST', { email: val('email'), password: val('password') });
      go(postAuthRoute('desk'));
      return;
    }
    if (op === 'find-friend') {
      const query = val('query').trim();
      if (shareCode(query)) {
        await api('/friends', 'POST', { shareCode: query });
        announce('Friend request saved.');
      } else {
        await lookupFriendHandle(form, query);
        return;
      }
    }
    if (op === 'change-handle') {
      try {
        await api('/me/handle', 'PUT', {
          handle: val('handle').trim(),
          previousHandle: form.dataset.previousHandle,
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'stale_handle' && form.isConnected) {
          const me = await api<Owner>('/me');
          if (!form.isConnected) return;
          state.me = me;
          form.dataset.previousHandle = me.handle;
          const curHandle = $opt('current-handle');
          if (curHandle) {
            curHandle.textContent = '@' + me.handle;
            const btn = curHandle.closest<HTMLButtonElement>('[data-copy-handle]');
            if (btn) {
              btn.dataset.copyHandle = '@' + me.handle;
              btn.setAttribute('aria-label', 'Copy handle @' + me.handle);
            }
          }
        }
        throw error;
      }
      announce('Your public handle is saved.');
      await render();
      document.querySelector<HTMLElement>('.handle-editor summary')?.focus();
      return;
    }
    if (op === 'incoming-agent') {
      await api('/me/incoming-agent', 'PUT', { agentId: val('agent') || null });
      announce(val('agent') ? 'Receiving agent saved.' : 'Receiving agent cleared.');
    }
    if (op === 'default-rules') {
      const newField = formInput(form, 'newField');
      if (newField?.value.trim() && !addProfileField(form)) return;
      const fields = selectedProfileFields(form);
      if (fields.length > 12) {
        report(new Error('profile_fields_limit'), form);
        return;
      }
      await api('/me/defaults', 'PUT', {
        revision: Number(form.dataset.revision),
        invite: d.has('defaultInvite'),
        fields,
      });
      announce('Default sharing rules saved.');
    }
    if (op === 'friend-profile') {
      const newField = formInput(form, 'newField');
      if (newField?.value.trim() && !addProfileField(form)) return;
      const fields = selectedProfileFields(form);
      if (fields.length > 12) {
        report(new Error('profile_fields_limit'), form);
        return;
      }
      await api('/friends/' + form.dataset.id + '/profile', 'PUT', {
        revision: Number(form.dataset.revision),
        fields,
        dailyLimit: Number(val('dailyLimit')),
      });
      announce('Delegate profile saved.');
    }
    if (op === 'grant') {
      await api('/friends/' + form.dataset.id + '/access', 'PUT', {
        revision: Number(form.dataset.revision),
        invite: d.has('invite'),
      });
      announce('Sharing permissions saved.');
    }
    if (op === 'consent' && state.notice) {
      await api('/consent', 'PUT', {
        revision: Number(form.dataset.revision),
        version: state.notice.version,
        allowed: val('consent') === 'on',
      });
      announce('Processing preference saved.');
    }
    if (op === 'agent') {
      const scopes = Object.keys(permissions).filter((k) => d.has(k));
      const accessFriend = scopes.includes('access') ? val('target') || null : null;
      const accessFields = scopes.includes('access')
        ? ['invite', 'profile'].filter((k) => d.has('field-' + k))
        : [];
      const b: Record<string, unknown> = {
        name: val('name'),
        scopes,
        accessFriend,
        accessFields,
      };
      if (scopes.includes('access') && (!accessFriend || !accessFields.length)) {
        const limits = form.querySelector<HTMLDetailsElement>('[data-access-limits]');
        if (limits) {
          limits.hidden = false;
          limits.open = true;
        }
        const focusEl = form.elements.namedItem(accessFriend ? 'field-invite' : 'target');
        if (focusEl instanceof HTMLElement) focusEl.focus();
        const err: ApiError = new Error('choose_limits');
        err.status = 400;
        throw err;
      }
      const id = form.dataset.id;
      if (id) {
        b.revision = Number(form.dataset.revision);
      } else {
        const hostVal = val('host');
        b.host = hostVal;
        if (cloudUnavailable(hostVal)) return;
      }
      const result = await api<Agent>(id ? '/agents/' + id : '/agents', id ? 'PUT' : 'POST', b);
      if (id) {
        announce('Agent permissions saved.');
        await render();
        return;
      }
      history.replaceState(null, '', '#agents');
      await render();
      showPairing(result);
      return;
    }
    if (op === 'command') {
      const action = val('action');
      const friend = state.friends?.find((f) => f.id === val('friend'));
      let intent: Record<string, unknown> = { op: action };
      if (action === 'inspect' && friend) intent.friend = friend.id;
      if ((action === 'allow' || action === 'stop') && friend) {
        intent = {
          op: 'grant',
          friend: friend.id,
          revision: friend.outgoing.revision,
          enabled: action === 'allow',
        };
      }
      await command({ key: crypto.randomUUID(), agentId: val('agent'), intent });
      return;
    }
    await render();
    document
      .querySelector<HTMLElement>('form[data-op="' + op + '"] button[type=submit]')
      ?.focus({ preventScroll: true });
  } catch (e) {
    report(e, form);
  } finally {
    if (button?.isConnected) {
      button.disabled = op === 'agent' && cloudUnavailable(formSelect(form, 'host')?.value);
    }
  }
});

document.addEventListener('keydown', (event) => {
  const target = event.target;
  if (
    event.key === 'Escape' &&
    target instanceof HTMLInputElement &&
    target.hasAttribute('data-friend-filter') &&
    target.value
  ) {
    event.preventDefault();
    target.value = '';
    friendsFilterQuery = '';
    applyFriendFilter(target);
    return;
  }
  if (
    event.key === 'Escape' &&
    target instanceof HTMLInputElement &&
    target.hasAttribute('data-requests-search') &&
    target.value
  ) {
    event.preventDefault();
    target.value = '';
    requestsSearchQuery = '';
    applyRequestsFilter($('main'));
    return;
  }
  if (
    event.key === '/' &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !document.querySelector('dialog[open]')
  ) {
    const editable =
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement ||
      (target instanceof HTMLElement && target.isContentEditable);
    if (!editable) {
      const searchTarget =
        document.querySelector<HTMLInputElement>('[data-friend-filter]') ??
        document.querySelector<HTMLInputElement>('[data-requests-search]') ??
        document.querySelector<HTMLInputElement>('form[data-op="find-friend"] input[name="query"]');
      if (searchTarget) {
        event.preventDefault();
        searchTarget.focus();
        return;
      }
    }
  }
  if (!(target instanceof HTMLButtonElement) || !target.dataset.hostSegment) return;
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const group = target.closest<HTMLElement>('[data-host-segments]');
  const form = target.closest<HTMLFormElement>('form[data-op="agent"]');
  if (!group || !form) return;
  const buttons = [...group.querySelectorAll<HTMLButtonElement>('[data-host-segment]')];
  if (buttons.length < 2) return;
  event.preventDefault();
  const idx = buttons.indexOf(target);
  const nextIdx =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? buttons.length - 1
        : (idx + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
  const nextBtn = buttons[nextIdx];
  const seg = nextBtn?.dataset.hostSegment;
  if (nextBtn && (seg === 'local' || seg === 'remote')) {
    nextBtn.focus();
    selectHostSegment(form, seg);
  }
});

const EXPECTED_RECEIPT_FIELDS = ['id', 'friend', 'proposal', 'option', 'outcome'] as const;

function hasExpectedReceiptFields(value: unknown): boolean {
  if (!Array.isArray(value) || value.length !== EXPECTED_RECEIPT_FIELDS.length) return false;
  const fields = value.filter((item): item is string => typeof item === 'string');
  if (fields.length !== EXPECTED_RECEIPT_FIELDS.length) return false;
  return EXPECTED_RECEIPT_FIELDS.every((expected) => fields.includes(expected));
}

async function verifyLiveAgentCard(button: HTMLButtonElement): Promise<void> {
  const container = button.closest<HTMLElement>('.security-verify');
  const resultEl = container?.querySelector<HTMLElement>('[data-verify-card-result]');
  if (!resultEl) return;

  button.disabled = true;
  button.textContent = 'Verifying...';
  resultEl.hidden = false;
  resultEl.innerHTML =
    '<div class="receipt-proof verify-card-panel" data-verify-state="loading">' +
    '<p class="boundary-label">Checking live Agent Card...</p>' +
    '<p class="verify-card-summary">Fetching <code class="spec-token">/.well-known/agent-card.json</code>, <code class="spec-token">/.well-known/oauth-authorization-server</code>, <code class="spec-token">/.well-known/oauth-protected-resource/mcp</code>, and <code class="spec-token">/.well-known/security.txt</code> without credentials.</p>' +
    '</div>';

  const renderError = (summaryHtml: string): void => {
    if (!resultEl.isConnected) return;
    resultEl.innerHTML =
      '<div class="receipt-proof verify-card-panel" data-verify-state="error">' +
      '<p class="boundary-label verify-warn">' +
      icon('lock') +
      'Live Agent Card unavailable</p>' +
      '<p class="verify-card-summary">' +
      summaryHtml +
      '</p>' +
      '</div>';
    announce('Live Agent Card unavailable.');
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const fetchOpts: RequestInit = {
      method: 'GET',
      credentials: 'omit',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    };
    const fetchWellKnownJson = (
      path: string,
      label: string,
    ): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; issue: string }> =>
      fetch(path, fetchOpts).then(
        async (metaRes) => {
          if (!metaRes.ok) {
            return {
              ok: false as const,
              issue: label + ' (' + path + ') returned HTTP ' + metaRes.status + '.',
            };
          }
          let parsedMeta: unknown;
          try {
            parsedMeta = await metaRes.json();
          } catch {
            return {
              ok: false as const,
              issue: label + ' (' + path + ') returned unreadable JSON.',
            };
          }
          if (!parsedMeta || typeof parsedMeta !== 'object' || Array.isArray(parsedMeta)) {
            return {
              ok: false as const,
              issue: label + ' (' + path + ') returned unreadable JSON.',
            };
          }
          return { ok: true as const, data: parsedMeta as Record<string, unknown> };
        },
        () => ({
          ok: false as const,
          issue: 'Could not reach ' + label + ' (' + path + ') from this browser.',
        }),
      );

    const fetchTextOpts: RequestInit = {
      method: 'GET',
      credentials: 'omit',
      headers: { Accept: 'text/plain' },
      signal: controller.signal,
    };
    const fetchSecurityTxt = (): Promise<{ ok: true; text: string } | { ok: false; issue: string }> =>
      fetch('/.well-known/security.txt', fetchTextOpts).then(
        async (secRes) => {
          if (!secRes.ok) {
            return {
              ok: false as const,
              issue: 'Security contact (/.well-known/security.txt) returned HTTP ' + secRes.status + '.',
            };
          }
          try {
            return { ok: true as const, text: await secRes.text() };
          } catch {
            return {
              ok: false as const,
              issue: 'Could not reach security contact (/.well-known/security.txt) from this browser.',
            };
          }
        },
        () => ({
          ok: false as const,
          issue: 'Could not reach security contact (/.well-known/security.txt) from this browser.',
        }),
      );

    const [res, oauthMetaResult, mcpMetaResult, securityTxtResult] = await Promise.all([
      fetch('/.well-known/agent-card.json', fetchOpts),
      fetchWellKnownJson('/.well-known/oauth-authorization-server', 'OAuth 2.1 metadata'),
      fetchWellKnownJson('/.well-known/oauth-protected-resource/mcp', 'MCP resource metadata'),
      fetchSecurityTxt(),
    ]);
    if (!res.ok) {
      renderError(
        'Could not verify <code class="spec-token">/.well-known/agent-card.json</code> (HTTP ' +
          h(String(res.status)) +
          '). Try again in a moment.',
      );
      return;
    }
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      renderError('The live endpoint returned unreadable JSON. Try again in a moment.');
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      renderError('The live endpoint returned unreadable JSON. Try again in a moment.');
      return;
    }
    const card = parsed as Record<string, unknown>;
    const expectedOrigin = location.origin.replace(/\/+$/, '');
    const expectedResource = expectedOrigin + '/mcp';
    const issues: string[] = [];

    if (card.name !== 'PocketVegas') {
      issues.push('Service name is not "PocketVegas".');
    }
    const cardUrl = typeof card.url === 'string' ? card.url.replace(/\/+$/, '') : '';
    if (cardUrl !== expectedOrigin) {
      issues.push('Card origin URL does not match ' + expectedOrigin + '.');
    }

    const capabilities =
      card.capabilities && typeof card.capabilities === 'object' && !Array.isArray(card.capabilities)
        ? (card.capabilities as Record<string, unknown>)
        : null;
    const extensions = Array.isArray(capabilities?.extensions) ? capabilities.extensions : [];

    let hasRetentionNone = false;
    let hasExactReceiptFields = false;
    let boundaryVerified = false;
    for (const ext of extensions) {
      if (!ext || typeof ext !== 'object' || Array.isArray(ext)) continue;
      const params = (ext as Record<string, unknown>).params;
      if (!params || typeof params !== 'object' || Array.isArray(params)) continue;
      const rec = params as Record<string, unknown>;
      const retentionOk = rec.transcriptRetention === 'none';
      const fieldsOk = hasExpectedReceiptFields(rec.receiptFields);
      if (retentionOk) hasRetentionNone = true;
      if (fieldsOk) hasExactReceiptFields = true;
      if (retentionOk && fieldsOk) {
        boundaryVerified = true;
        break;
      }
    }
    if (!boundaryVerified) {
      if (!hasRetentionNone) {
        issues.push('Missing transcriptRetention: "none" in capabilities.extensions.');
      }
      if (!hasExactReceiptFields) {
        issues.push('Missing exact 5-field receipt boundary (id, friend, proposal, option, outcome).');
      }
    }

    if (!mcpMetaResult.ok) {
      issues.push(mcpMetaResult.issue);
    } else {
      const mcpMeta = mcpMetaResult.data;
      if (mcpMeta.resource !== expectedResource) {
        issues.push('MCP resource metadata resource does not match ' + expectedResource + '.');
      }
      const authServers = Array.isArray(mcpMeta.authorization_servers) ? mcpMeta.authorization_servers : [];
      const hasExpectedIssuer = authServers.some(
        (server) => typeof server === 'string' && server.replace(/\/+$/, '') === expectedOrigin,
      );
      if (!hasExpectedIssuer) {
        issues.push('MCP resource metadata authorization_servers does not include ' + expectedOrigin + '.');
      }
    }

    if (!oauthMetaResult.ok) {
      issues.push(oauthMetaResult.issue);
    } else {
      const oauthMeta = oauthMetaResult.data;
      const oauthIssuer =
        typeof oauthMeta.issuer === 'string' ? oauthMeta.issuer.replace(/\/+$/, '') : '';
      if (oauthIssuer !== expectedOrigin) {
        issues.push('OAuth 2.1 metadata issuer does not match ' + expectedOrigin + '.');
      }
      const hasAuthEndpoint =
        typeof oauthMeta.authorization_endpoint === 'string' &&
        oauthMeta.authorization_endpoint.trim().length > 0;
      const hasTokenEndpoint =
        typeof oauthMeta.token_endpoint === 'string' && oauthMeta.token_endpoint.trim().length > 0;
      if (!hasAuthEndpoint || !hasTokenEndpoint) {
        issues.push('OAuth 2.1 metadata is missing authorization_endpoint or token_endpoint.');
      }
      const challengeMethods = Array.isArray(oauthMeta.code_challenge_methods_supported)
        ? oauthMeta.code_challenge_methods_supported
        : [];
      if (!challengeMethods.includes('S256')) {
        issues.push(
          'OAuth 2.1 metadata does not advertise PKCE S256 in code_challenge_methods_supported.',
        );
      }
    }

    const expectedSecurityCanonical = expectedOrigin + '/.well-known/security.txt';
    let securityExpiresDate = '';
    if (!securityTxtResult.ok) {
      issues.push(securityTxtResult.issue);
    } else {
      const contacts: string[] = [];
      const canonicals: string[] = [];
      const expiresValues: string[] = [];
      for (const rawLine of securityTxtResult.text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const match = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
        if (!match) continue;
        const field = (match[1] ?? '').toLowerCase();
        const value = (match[2] ?? '').trim();
        if (!value) continue;
        if (field === 'contact') contacts.push(value);
        else if (field === 'canonical') canonicals.push(value);
        else if (field === 'expires') expiresValues.push(value);
      }
      if (contacts.length === 0) {
        issues.push('Security contact (/.well-known/security.txt) is missing a Contact field.');
      }
      if (!canonicals.includes(expectedSecurityCanonical)) {
        issues.push(
          'Security contact (/.well-known/security.txt) Canonical does not match ' +
            expectedSecurityCanonical +
            '.',
        );
      }
      const expiresRaw = expiresValues[0] ?? '';
      const isoTimestampPattern =
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;
      const expiresMs = isoTimestampPattern.test(expiresRaw) ? Date.parse(expiresRaw) : Number.NaN;
      if (!Number.isFinite(expiresMs)) {
        issues.push('Security contact (/.well-known/security.txt) is missing a valid Expires timestamp.');
      } else if (expiresMs <= Date.now()) {
        issues.push(
          'Security contact (/.well-known/security.txt) Expires timestamp (' +
            expiresRaw +
            ') is in the past.',
        );
      } else {
        securityExpiresDate = new Date(expiresMs).toISOString().slice(0, 10);
      }
    }

    const prettyJson = JSON.stringify(card, null, 2);
    if (!resultEl.isConnected) return;
    if (issues.length === 0) {
      resultEl.innerHTML =
        '<div class="receipt-proof verify-card-panel" data-verify-state="verified">' +
        '<p class="boundary-label can-see">' +
        icon('check') +
        'Live Agent Card verified</p>' +
        '<ul class="boundary-list verify-card-checks">' +
        '<li>Service identity: <code class="spec-token">PocketVegas</code></li>' +
        '<li>Origin match: <code class="spec-token">' +
        h(expectedOrigin) +
        '</code></li>' +
        '<li>Transcript retention: <code class="spec-token">none</code></li>' +
        '<li>Authorized receipt fields: <code class="spec-token">id</code>, <code class="spec-token">friend</code>, <code class="spec-token">proposal</code>, <code class="spec-token">option</code>, <code class="spec-token">outcome</code></li>' +
        '<li>MCP resource metadata: <code class="spec-token">' +
        h(expectedResource) +
        '</code> (issuer <code class="spec-token">' +
        h(expectedOrigin) +
        '</code>)</li>' +
        '<li>OAuth 2.1 metadata: <code class="spec-token">' +
        h(expectedOrigin) +
        '</code> (PKCE <code class="spec-token">S256</code>)</li>' +
        '<li>Security contact: <code class="spec-token">' +
        h(expectedSecurityCanonical) +
        '</code> (expires <code class="spec-token">' +
        h(securityExpiresDate) +
        '</code>)</li>' +
        '</ul>' +
        '<details class="request-details verify-card-json">' +
        '<summary>Inspect raw Agent Card JSON</summary>' +
        '<pre class="json-block receipt-json"><code id="verify-card-json-code" tabindex="0">' +
        h(prettyJson) +
        '</code></pre>' +
        '<div class="security-sample-actions">' +
        '<button type="button" class="secondary" data-copy-setup="verify-card-json-code" aria-label="Copy live Agent Card JSON">Copy JSON</button>' +
        '</div>' +
        '</details>' +
        '</div>';
      announce('Live Agent Card verified.');
    } else {
      resultEl.innerHTML =
        '<div class="receipt-proof verify-card-panel" data-verify-state="mismatch">' +
        '<p class="boundary-label verify-warn">' +
        icon('lock') +
        'Agent Card check found differences</p>' +
        '<p class="verify-card-summary">The live document responded, but one or more expected boundary fields differed:</p>' +
        '<ul class="boundary-list verify-card-checks">' +
        issues.map((item) => '<li>' + h(item) + '</li>').join('') +
        '</ul>' +
        '<details class="request-details verify-card-json">' +
        '<summary>Inspect raw Agent Card JSON</summary>' +
        '<pre class="json-block receipt-json"><code id="verify-card-json-code" tabindex="0">' +
        h(prettyJson) +
        '</code></pre>' +
        '<div class="security-sample-actions">' +
        '<button type="button" class="secondary" data-copy-setup="verify-card-json-code" aria-label="Copy live Agent Card JSON">Copy JSON</button>' +
        '</div>' +
        '</details>' +
        '</div>';
      announce('Agent Card check found differences.');
    }
  } catch {
    renderError(
      'Could not reach <code class="spec-token">/.well-known/agent-card.json</code> from this browser. Check your connection and try again.',
    );
  } finally {
    clearTimeout(timeout);
    if (button.isConnected) {
      button.disabled = false;
      button.textContent = 'Verify live card';
    }
  }
}

document.addEventListener('click', async (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const el = target.closest<HTMLElement>('button,a');
  if (!el) return;
  if (el.matches('.skip')) {
    event.preventDefault();
    $('main').focus();
    return;
  }
  if (
    el instanceof HTMLAnchorElement &&
    el.matches('.landing-jump, .landing-nav a') &&
    el.hash === location.hash &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    !event.altKey
  ) {
    event.preventDefault();
    focusLandingSection(route()[1]);
    return;
  }
  try {
    if (el instanceof HTMLButtonElement && el.dataset.togglePassword) {
      const input = $opt<HTMLInputElement>(el.dataset.togglePassword);
      if (input) {
        const showing = input.type === 'password';
        input.type = showing ? 'text' : 'password';
        el.setAttribute('aria-pressed', String(showing));
        el.setAttribute('aria-label', showing ? 'Hide password' : 'Show password');
        el.textContent = showing ? 'Hide' : 'Show';
      }
      return;
    }
    if (el instanceof HTMLButtonElement && el.hasAttribute('data-clear-friend-filter')) {
      const input = document.querySelector<HTMLInputElement>('[data-friend-filter]');
      if (input) {
        input.value = '';
        friendsFilterQuery = '';
        applyFriendFilter(input);
        input.focus();
      }
      return;
    }
    if (el instanceof HTMLButtonElement && el.hasAttribute('data-clear-requests-search')) {
      const input = document.querySelector<HTMLInputElement>('[data-requests-search]');
      if (input) {
        input.value = '';
        requestsSearchQuery = '';
        applyRequestsFilter($('main'));
        input.focus();
      }
      return;
    }
    if (el instanceof HTMLButtonElement && el.dataset.requestsFilter) {
      const next = el.dataset.requestsFilter;
      if (next === 'all' || next === 'open' || next === 'receipts') {
        requestsFilter = next;
        applyRequestsFilter($('main'));
      }
      return;
    }
    if (el instanceof HTMLButtonElement && el.dataset.hostSegment) {
      const form = el.closest<HTMLFormElement>('form[data-op="agent"]');
      const seg = el.dataset.hostSegment;
      if (form && (seg === 'local' || seg === 'remote')) {
        selectHostSegment(form, seg);
      }
      return;
    }
    if (el instanceof HTMLButtonElement && el.hasAttribute('data-add-field') && el.form) {
      addProfileField(el.form);
      return;
    }
    if (el instanceof HTMLButtonElement && el.dataset.resetFriendProfile && el.form) {
      const friendId = el.dataset.resetFriendProfile;
      const rev = Number(el.form.dataset.revision);
      el.disabled = true;
      try {
        await api('/friends/' + friendId + '/profile', 'PUT', {
          revision: rev,
          resetToDefaults: true,
        });
        announce('Reset to default sharing rules.');
        await render();
        document
          .querySelector<HTMLElement>('form[data-op="friend-profile"] button[type=submit]')
          ?.focus({ preventScroll: true });
      } finally {
        if (el.isConnected) el.disabled = false;
      }
      return;
    }
    if (el instanceof HTMLButtonElement && el.hasAttribute('data-google-start')) {
      el.disabled = true;
      try {
        const entry = route()[0] === 'login' ? 'login' : 'signup';
        const destination =
          state.google?.destination ||
          state.verifiedEmail?.destination ||
          currentAuthDestination('desk');
        const start = await api<{ url: string }>('/auth/google/start', 'POST', {
          entry,
          destination,
        });
        location.assign(start.url);
      } catch (error) {
        el.disabled = false;
        report(error, el.form);
      }
      return;
    }
    if (el.dataset.jumpView === 'receipt') {
      $opt<HTMLButtonElement>('example-receipts-tab')?.click();
      return;
    }
    if (el.matches('[data-add-friend]')) {
      const input = document.querySelector<HTMLInputElement>('input[name=query]');
      const target = input?.closest<HTMLElement>('.side') ?? input?.form ?? input;
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      target?.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
      input?.focus({ preventScroll: true });
      return;
    }
    if (el.matches('[data-focus-consent]')) {
      const form = document.querySelector<HTMLFormElement>('form[data-op="consent"]');
      const choice =
        form?.querySelector<HTMLInputElement>('input[name="consent"]:checked') ??
        form?.querySelector<HTMLInputElement>('input[name="consent"]');
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      form?.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
      choice?.focus({ preventScroll: true });
      return;
    }
    if (el instanceof HTMLButtonElement && el.dataset.sendHandle) {
      el.disabled = true;
      try {
        await api('/friends', 'POST', { handle: el.dataset.sendHandle });
        announce('Friend request saved.');
        await render();
      } finally {
        if (el.isConnected) el.disabled = false;
      }
      return;
    }
    const markCopied = (btn: HTMLElement, defaultLabel: string, announcement: string): void => {
      if (!btn.dataset.copyLabel) {
        btn.dataset.copyLabel = btn.textContent?.trim() || defaultLabel;
      }
      btn.dataset.copied = 'true';
      btn.textContent = 'Copied ✓';
      const prev = copyResetTimers.get(btn);
      if (prev) clearTimeout(prev);
      copyResetTimers.set(
        btn,
        setTimeout(() => {
          if (btn.isConnected && btn.dataset.copyLabel) {
            btn.textContent = btn.dataset.copyLabel;
            delete btn.dataset.copied;
          }
        }, 2200),
      );
      announce(announcement);
    };
    if (el.dataset.copyInvite) {
      const cue = el.querySelector<HTMLElement>('[data-invite-cue]');
      try {
        await navigator.clipboard.writeText(el.dataset.copyInvite);
        el.dataset.copied = 'true';
        if (cue) cue.textContent = 'Invite link copied ✓';
        const prev = copyResetTimers.get(el);
        if (prev) clearTimeout(prev);
        copyResetTimers.set(
          el,
          setTimeout(() => {
            if (el.isConnected) {
              if (cue) cue.textContent = 'Copy invite link';
              delete el.dataset.copied;
            }
          }, 2200),
        );
        announce('Invite link copied to clipboard.');
      } catch {
        announce('Unable to copy invite link to clipboard.');
      }
      return;
    }
    if (el.dataset.copyHandle) {
      const cue = el.querySelector<HTMLElement>('[data-handle-cue]');
      try {
        await navigator.clipboard.writeText(el.dataset.copyHandle);
        el.dataset.copied = 'true';
        if (cue) cue.textContent = 'Handle copied ✓';
        const prev = copyResetTimers.get(el);
        if (prev) clearTimeout(prev);
        copyResetTimers.set(
          el,
          setTimeout(() => {
            if (el.isConnected) {
              if (cue) cue.textContent = 'Copy handle';
              delete el.dataset.copied;
            }
          }, 2200),
        );
        announce('Handle copied to clipboard.');
      } catch {
        announce('Unable to copy handle to clipboard.');
      }
      return;
    }
    if (el.dataset.copyReceipt) {
      const r = state.receipts?.find((item) => item.id === el.dataset.copyReceipt);
      if (!r) return;
      try {
        await navigator.clipboard.writeText(formatReceiptText(r));
        markCopied(el, 'Copy receipt', 'Receipt copied to clipboard.');
      } catch {
        announce('Unable to copy receipt to clipboard.');
      }
      return;
    }
    if (el.dataset.copyReceiptJson) {
      const r = state.receipts?.find((item) => item.id === el.dataset.copyReceiptJson);
      if (!r) return;
      try {
        await navigator.clipboard.writeText(formatReceiptJson(r));
        markCopied(el, 'Copy JSON', 'Receipt JSON copied to clipboard.');
      } catch {
        announce('Unable to copy receipt JSON to clipboard.');
      }
      return;
    }
    if (el instanceof HTMLButtonElement && el.hasAttribute('data-verify-agent-card')) {
      await verifyLiveAgentCard(el);
      return;
    }
    if (el.dataset.copySetup) {
      const input = $opt<HTMLElement>(el.dataset.copySetup);
      if (!input?.isConnected) return;
      const reference = el.dataset.proposal ? ' Proposal reference: ' + el.dataset.proposal : '';
      const question = input.querySelector<HTMLElement>('.prompt-question');
      const copyVal =
        input instanceof HTMLInputElement
          ? input.value
          : (question?.textContent ?? input.textContent ?? '');
      try {
        await navigator.clipboard.writeText(copyVal + reference);
        markCopied(el, 'Copy', 'Copied to clipboard.');
        if (el.dataset.copySetup === 'setup-mcp-server-url') {
          const list = el.closest('.pair-steps');
          const step1 = list?.querySelector<HTMLElement>('[data-pair-step="1"]');
          const step2 = list?.querySelector<HTMLElement>('[data-pair-step="2"]');
          if (step1?.dataset.stepState === 'active' && step2?.dataset.stepState === 'upcoming') {
            step1.dataset.stepState = 'done';
            const mark = step1.querySelector<HTMLElement>('.step-mark');
            if (mark) mark.innerHTML = icon('check');
            step2.dataset.stepState = 'active';
          }
        }
      } catch {
        if (reference && !input.querySelector('.manual-reference')) {
          const detail = document.createElement('span');
          detail.className = 'manual-reference';
          detail.textContent = reference;
          input.append(detail);
        }
        input.focus();
        if (input instanceof HTMLInputElement) {
          input.select();
        } else {
          const range = document.createRange();
          range.selectNodeContents(input);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        }
        announce('Selection ready. Use your copy shortcut.');
      }
      return;
    }
    if (el.dataset.openMuse) {
      const agent = state.agents?.find((a) => a.id === el.dataset.openMuse);
      if (agent) showPairing(agent);
      return;
    }
    if (el instanceof HTMLButtonElement && el.dataset.issueToken) {
      const agent = state.agents?.find((a) => a.id === el.dataset.issueToken);
      if (!agent || (agent.host !== 'muse' && agent.host !== 'remote-mcp') || cloudUnavailable(agent.host)) return;
      el.disabled = true;
      try {
        const { agent: paired, token } = await api<HostedMintResponse>(
          '/agents/' + agent.id + '/hosted',
          'POST',
          { revision: agent.revision },
        );
        state.agents = state.agents?.map((a) => (a.id === agent.id ? { ...a, ...paired } : a));
        showPairing(paired, token);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'renew_pairing') throw error;
        $<HTMLDialogElement>('overlay').close();
        go('agent/' + agent.id);
        announce('Setup expired. Generate a new code to continue.');
      } finally {
        if (el.isConnected) el.disabled = false;
      }
      return;
    }
    if (el instanceof HTMLButtonElement && el.dataset.recheckProtection) {
      const panel = el.closest<HTMLElement>('[data-connection-id]');
      if (!panel) return;
      el.disabled = true;
      try {
        const agents = await api<Agent[]>('/agents');
        if (!panel.isConnected) return;
        const agent = agents.find((a) => a.id === panel.dataset.connectionId);
        if (!agent) {
          await render();
          return;
        }
        state.agents = agents;
        const open = panel.querySelector<HTMLDetailsElement>('.protected-chat')?.open ?? false;
        panel.outerHTML = connectionPanel(agent, pilot(), state.me?.incomingAgentId);
        const next = document.querySelector<HTMLElement>('.connection-panel');
        const prot = next?.querySelector<HTMLDetailsElement>('.protected-chat');
        if (open && prot) prot.open = true;
        next?.querySelector<HTMLElement>('[data-recheck-protection]')?.focus({ preventScroll: true });
        announce(
          agent.isolationVerified
            ? 'Credential isolation verified.'
            : 'Waiting for a protected connector.',
        );
      } finally {
        if (el.isConnected) el.disabled = false;
      }
      return;
    }
    if (el instanceof HTMLButtonElement && el.hasAttribute('data-reconnect-live')) {
      if (!state.me) {
        syncLiveStatus('hidden', false);
        return;
      }
      el.disabled = true;
      const prevLabel = el.textContent?.trim() || 'Reconnect';
      el.textContent = 'Reconnecting...';
      try {
        clearEventStreamReconnectTimer();
        sseReconnectAttempt = 0;
        sseLastRecoveryAttemptAt = Date.now();
        if (eventStream) {
          eventStream.close();
          eventStream = null;
        }
        sseConnected = false;
        startEventStream();
        const res = await refreshVisibleView();
        if (navigator.onLine && (sseConnected || res !== undefined)) {
          syncLiveStatus('hidden', true);
        } else {
          syncLiveStatus(navigator.onLine ? 'reconnecting' : 'offline', false);
        }
      } finally {
        if (el.isConnected) {
          el.disabled = false;
          el.textContent = prevLabel;
        }
      }
      return;
    }
    if (el.dataset.checkAgent) {
      const id = el.dataset.checkAgent;
      const inList = Boolean(el.closest('[data-agent-row]'));
      const btn = el instanceof HTMLButtonElement ? el : null;
      const prevLabel = btn?.textContent?.trim() || 'Check connection';
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Checking...';
      }
      try {
        const agents = await api<Agent[]>('/agents');
        const agent = agents.find((a) => a.id === id);
        if (!agent) {
          go('agents');
          return;
        }
        state.agents = agents;
        if (agent.verifiedAt) {
          refreshConnectionPanel(agent);
          const [view, viewId] = route();
          const signed = asSignedIn(state);
          if (inList && view === 'agents' && !viewId && signed) {
            const template = document.createElement('template');
            template.innerHTML = agentsPage(signed, null, false);
            const curCol = $('main').querySelector<HTMLElement>('.columns > section');
            const nextCol = template.content.querySelector<HTMLElement>('.columns > section');
            if (curCol && nextCol) {
              curCol.replaceWith(nextCol);
              document
                .querySelector<HTMLElement>(
                  '[data-agent-row="' +
                    CSS.escape(agent.id) +
                    '"] a[href="#agent/' +
                    CSS.escape(agent.id) +
                    '"]',
                )
                ?.focus({ preventScroll: true });
            }
          }
        }
        announce(
          agent.verifiedAt
            ? 'Connection verified for ' + agent.name + '.'
            : inList
              ? 'Still waiting for ' + agent.name + ' to connect.'
              : 'Waiting for ' + agent.name + ' to call PocketVegas.',
        );
      } finally {
        if (btn && btn.isConnected) {
          btn.disabled = false;
          btn.textContent = prevLabel;
        }
      }
      return;
    }
    if (el.dataset.renew) {
      const a = state.agents?.find((item) => item.id === el.dataset.renew);
      if (!a) return;
      const result = await api<Agent>('/agents/' + a.id + '/pairing', 'POST', {
        revision: a.revision,
      });
      await render();
      showPairing(result);
      return;
    }
    if (el.matches('[data-retry]')) {
      const details = el.closest<HTMLFormElement>('[data-op="signup"]');
      if (details) saveSignupDraft(details);
      await render();
      return;
    }
    if (el.matches('.close')) $<HTMLDialogElement>('overlay').close();
    if (el.matches('[data-logout]')) {
      stopEventStream();
      state = { ...state, me: undefined };
      await api('/logout', 'POST', {});
      activeCommand = null;
      go('login');
    }
    if (el instanceof HTMLButtonElement && el.dataset.decision) {
      const f = state.friends?.find((item) => item.id === el.dataset.id);
      if (!f) return;
      const decision = el.dataset.decision;
      const body: Record<string, unknown> = { decision, revision: f.revision };
      if (decision === 'accepted') {
        const allowBox = el
          .closest('.incoming-friend')
          ?.querySelector<HTMLInputElement>('[name=allow-invites]');
        body.invite = Boolean(allowBox?.checked);
      }
      el.disabled = true;
      try {
        await api('/friends/' + f.id, 'PUT', body);
        announce(
          decision === 'accepted' ? 'Friend request accepted.' : 'Friend request declined.',
        );
        await render();
      } finally {
        if (el.isConnected) el.disabled = false;
      }
    }
    if (el.dataset.disconnect) {
      const a = state.agents?.find((item) => item.id === el.dataset.disconnect);
      if (a) {
        const unlinkCmd = 'pocketvegas unlink ' + a.id;
        const localCleanupHtml = !hosted(a.host)
          ? '<div class="connect-value disconnect-unlink">' +
            '<div class="command-label"><span class="field-label">Optional local cleanup</span>' +
            '<button type="button" class="text-button" data-copy-setup="disconnect-unlink-cmd" aria-label="Copy ' +
            h(unlinkCmd) +
            '">Copy</button></div>' +
            '<code id="disconnect-unlink-cmd" tabindex="0">' +
            h(unlinkCmd) +
            '</code>' +
            '<p class="note">Run in Terminal after disconnecting to remove saved files and host MCP config on this computer.</p>' +
            '</div>'
          : '';
        confirmation(
          'Disconnect ' + a.name + '?',
          'Its credential will stop working immediately.',
          'Disconnect',
          async () => {
            await api('/agents/' + a.id, 'DELETE', { revision: a.revision });
            history.replaceState(null, '', '#agents');
          },
          localCleanupHtml,
        );
      }
    }
    if (el.dataset.receipt) {
      const r = state.receipts?.find((item) => item.id === el.dataset.receipt);
      if (r) {
        const next = receiptAdvice(r.outcome, 'console');
        const line = receiptLine(r);
        const copyLabel = 'Copy receipt for ' + line + ' with ' + r.friend;
        const copyJsonLabel = 'Copy 5-field JSON for ' + line + ' with ' + r.friend;
        const detailsHtml = (rows: Array<[string, string]>): string =>
          '<dl class="receipt-details">' +
          rows.map(([k, v]) => '<div><dt>' + k + '</dt><dd>' + h(v) + '</dd></div>').join('') +
          '</dl>';
        modal(
          'Decision receipt',
          detailsHtml([
            ['Result', line],
            ['With', r.friend],
          ]) +
            (next ? '<p class="receipt-advice">' + h(next) + '</p>' : '') +
            '<div class="receipt-proof">' +
            '<p class="receipt-proof-head">' +
            icon('lock') +
            '<span>5-field exit boundary</span></p>' +
            '<p class="receipt-proof-copy">Only these 5 authorized fields left the sandbox: <code class="spec-token">id</code>, <code class="spec-token">friend</code>, <code class="spec-token">proposal</code>, <code class="spec-token">option</code>, <code class="spec-token">outcome</code>. Room dialogue was discarded on close and zero private records were stored.</p>' +
            link(
              'Five-field receipt contract',
              'security/receipt-contract',
              'text-button receipt-proof-link',
            ) +
            '</div>' +
            '<details class="request-details"><summary>Technical details</summary>' +
            detailsHtml([
              ['Proposal reference', r.proposal],
              ['Receipt ID', r.id],
            ]) +
            '<pre class="json-block receipt-json">' +
            h(formatReceiptJson(r)) +
            '</pre></details>' +
            '<div class="form-foot left receipt-modal-actions"><button type="button" class="secondary" data-copy-receipt="' +
            h(r.id) +
            '" aria-label="' +
            h(copyLabel) +
            '">Copy receipt</button><button type="button" class="secondary" data-copy-receipt-json="' +
            h(r.id) +
            '" aria-label="' +
            h(copyJsonLabel) +
            '">Copy JSON</button></div>',
        );
      }
    }
    if (el.dataset.decline || el.dataset.withdraw) {
      const id = el.dataset.decline || el.dataset.withdraw;
      const r = state.requests?.find((q) => q.id === id);
      if (id && r) {
        const action = el.dataset.decline ? 'decline' : 'withdraw';
        await api('/requests/' + id + '/approval', 'PUT', {
          revision: r.revision,
          decision: action,
        });
        await render();
      }
    }
  } catch (e) {
    report(e);
  }
});

function refreshConnectionPanel(agent: Agent): void {
  const panel = document.querySelector<HTMLElement>('[data-connection-id]');
  if (panel?.dataset.connectionId !== agent.id || panel.dataset.connectionState === stateLabel(agent)) {
    return;
  }
  const checking = panel.querySelector('[data-check-agent]') === document.activeElement;
  panel.outerHTML = connectionPanel(agent, pilot(), state.me?.incomingAgentId);
  if (checking) {
    const title = document.querySelector<HTMLElement>('.connection-panel h2');
    if (title) {
      title.tabIndex = -1;
      title.focus({ preventScroll: true });
    }
  }
}

let watchingConnection = false;
async function watchConnection(): Promise<void> {
  const panel = document.querySelector<HTMLElement>('[data-connection-id]');
  if (!panel || document.hidden || $<HTMLDialogElement>('overlay').open || watchingConnection) {
    return;
  }
  const previous = state.agents?.find((a) => a.id === panel.dataset.connectionId);
  if (!previous || previous.verifiedAt || previous.state !== 'linked') return;
  watchingConnection = true;
  try {
    const agent = (await api<Agent[]>('/agents')).find((a) => a.id === previous.id);
    if (!panel.isConnected || !agent?.verifiedAt) return;
    state.agents = state.agents?.map((a) => (a.id === agent.id ? agent : a));
    refreshConnectionPanel(agent);
    announce('Connection verified for ' + agent.name + '.');
  } catch {
    // The manual check can display the API error.
  } finally {
    watchingConnection = false;
  }
}

function landingSectionTarget(section: string | undefined): HTMLElement | null {
  if (section === 'example' || section === 'receipts') {
    const button = $opt<HTMLButtonElement>(
      section === 'receipts' ? 'example-receipts-tab' : 'example-start',
    );
    button?.click();
    return button;
  }
  if (section === 'schedule' || section === 'dinner') return $opt('schedule');
  if (section === 'how') return $opt('first-decision');
  if (section === 'agents') return $opt('agent-compatibility');
  if (section === 'privacy') return $opt('privacy-summary');
  return null;
}

function focusLandingSection(section: string | undefined): void {
  const target = landingSectionTarget(section) ?? $opt('landing-title');
  if (!target) return;
  target.focus({ preventScroll: true });
  if (target.id === 'landing-title') scrollTo(0, 0);
  else target.scrollIntoView({ block: 'start' });
}

window.addEventListener('hashchange', () => {
  const [view, section] = route();
  const main = $('main');
  if (
    main.classList.contains('landing') &&
    !main.hasAttribute('aria-busy') &&
    (!view || view === 'home')
  ) {
    focusLandingSection(section);
    return;
  }
  void render(true);
});

let readingAgentReceipt = false;
async function ownerReceipt(r: Receipt): Promise<{ text: string; recheck: boolean }> {
  const known = state.receipts?.find((item) => item.id === r.id);
  if (!known || known.kind === 'meeting' || state.meetings?.some((m) => m.id === r.id)) {
    try {
      const m = await api<MeetingRow>('/meetings/' + r.id);
      return {
        text: meetingStatus(m) + ' · ' + m.friend,
        recheck: m.status === 'agreed' && !m.findTime,
      };
    } catch (e) {
      if ((e as ApiError).status !== 404) throw e;
    }
  }
  return { text: receiptLine(r) + ' · ' + r.friend, recheck: false };
}

async function refreshAgentReceipt(): Promise<void> {
  const output = $opt<HTMLElement>('chat-result');
  const agent = document.querySelector<HTMLSelectElement>('form[data-op=command] select[name=agent]')?.value;
  if (!output || !agent || readingAgentReceipt || output.dataset.command) return;
  readingAgentReceipt = true;
  try {
    const receipt = await api<Receipt | null>('/agents/' + agent + '/last-delivery');
    const recheck = Boolean(output.dataset.recheck) && Date.now() >= Number(output.dataset.recheck);
    const currentAgent = document.querySelector<HTMLSelectElement>('form[data-op=command] select')?.value;
    if (
      receipt &&
      output.isConnected &&
      !output.dataset.command &&
      currentAgent === agent &&
      (output.dataset.receipt !== receipt.id || recheck)
    ) {
      const summary = await ownerReceipt(receipt);
      const stillSame = document.querySelector<HTMLSelectElement>('form[data-op=command] select')?.value === agent;
      if (output.isConnected && !output.dataset.command && stillSame) {
        if (output.textContent !== summary.text) output.textContent = summary.text;
        output.dataset.receipt = receipt.id;
        if (summary.recheck) output.dataset.recheck = String(Date.now() + 5000);
        else delete output.dataset.recheck;
      }
    }
  } catch {
    // Ignore transient polling failures
  } finally {
    readingAgentReceipt = false;
  }
}

function canQuietlyPatchIgnoringForms(): boolean {
  return Boolean(
    state.me &&
      !document.hidden &&
      !document.querySelector('dialog[open]') &&
      !$('main').hasAttribute('aria-busy'),
  );
}

function canQuietlyPatch(): boolean {
  return canQuietlyPatchIgnoringForms() && !document.querySelector('form[data-edited="true"]');
}

function patchTrustPosture(signed: SignedInState): boolean {
  const cur = $('main').querySelector<HTMLElement>('[data-trust-posture]');
  if (!cur) return false;
  const fresh = document.createElement('template');
  fresh.innerHTML = trustPosturePanel(signed);
  const next = fresh.content.querySelector<HTMLElement>('[data-trust-posture]');
  if (!next || cur.isEqualNode(next)) return false;

  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const wasInside = Boolean(focused && cur.contains(focused));
  const focusedConsent = Boolean(wasInside && focused?.hasAttribute('data-focus-consent'));
  const focusedLink = wasInside ? focused?.closest<HTMLAnchorElement>('a[href]') ?? null : null;
  const focusedItem = wasInside ? focused?.closest<HTMLElement>('.trust-posture-item') ?? null : null;
  const itemIndex = focusedItem
    ? Array.from(cur.querySelectorAll<HTMLElement>('.trust-posture-item')).indexOf(focusedItem)
    : -1;

  cur.replaceWith(next);

  if (wasInside) {
    let target: HTMLElement | null = null;
    if (focusedConsent) {
      target = next.querySelector<HTMLElement>('[data-focus-consent]');
    } else if (itemIndex >= 0) {
      const nextItem = next.querySelectorAll<HTMLElement>('.trust-posture-item')[itemIndex];
      target = nextItem?.querySelector<HTMLElement>('a[href], button') ?? null;
    } else if (focusedLink) {
      target =
        Array.from(next.querySelectorAll<HTMLAnchorElement>('a[href]')).find(
          (a) => a.hash === focusedLink.hash,
        ) ?? null;
    }
    (target ?? next.querySelector<HTMLElement>('a[href], button') ?? $('main').querySelector<HTMLElement>('h1'))?.focus({
      preventScroll: true,
    });
  }
  return true;
}

function preserveChecklistOpen(currentRoot: Element, freshRoot: Element): void {
  const prevChecklist = currentRoot.querySelector<HTMLDetailsElement>('.setup-checklist');
  const nextChecklist = freshRoot.querySelector<HTMLDetailsElement>('.setup-checklist');
  if (prevChecklist && nextChecklist) {
    nextChecklist.open = prevChecklist.open;
  }
}

async function refreshRequests(): Promise<boolean | undefined> {
  const [rawView, id] = route();
  const view = rawView || 'desk';
  if (polling || !['desk', 'requests'].includes(view) || id || !canQuietlyPatch()) {
    return;
  }
  const stamp = generation;
  polling = true;
  try {
    const decisions = await loadDecisions(state);
    const { requests, receipts, meetings } = decisions;
    if (stamp !== generation || !canQuietlyPatch()) return;
    if (
      requests === state.requests &&
      receipts === state.receipts &&
      meetings === state.meetings
    ) {
      return false;
    }
    const meetingIds = new Set(meetings.map((m) => m.id));
    const arrived = receipts.filter(
      (r) =>
        r.kind !== 'meeting' &&
        !meetingIds.has(r.id) &&
        !(state.receipts ?? []).some((old) => old.id === r.id),
    );
    const changedMeetings = meetings.filter(
      (m) => !(state.meetings ?? []).some((old) => old.id === m.id && old.status === m.status),
    );
    state = { ...state, ...decisions };
    syncNavCounts();
    const signed = asSignedIn(state);
    if (!signed) return;
    const template = document.createElement('template');
    template.innerHTML = view === 'desk' ? desk(signed) : requestsPage(signed, false);
    const selector = view === 'desk' ? '.receipt-section' : '.columns > .stack';
    const current = $('main').querySelector<HTMLElement>(selector);
    const fresh = template.content.querySelector<HTMLElement>(selector);
    if (!current || !fresh) return;
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const searchFocused = Boolean(
      focused instanceof HTMLInputElement &&
        focused.hasAttribute('data-requests-search') &&
        current.contains(focused),
    );
    const searchSelStart =
      searchFocused && focused instanceof HTMLInputElement ? focused.selectionStart : null;
    const searchSelEnd =
      searchFocused && focused instanceof HTMLInputElement ? focused.selectionEnd : null;
    preserveChecklistOpen(current, fresh);
    for (const summary of current.querySelectorAll<HTMLElement>('details[open] > [data-chat-choice]')) {
      const choiceId = summary.dataset.chatChoice ?? '';
      const copy = fresh.querySelector<HTMLElement>(
        '[data-chat-choice="' + CSS.escape(choiceId) + '"]',
      );
      if (copy?.parentElement instanceof HTMLDetailsElement) copy.parentElement.open = true;
    }
    const controls =
      'a[href],button[data-receipt],button[data-copy-receipt],button[data-withdraw],button[data-decline],button[data-copy-setup],button[data-requests-filter],button[data-clear-requests-search],[data-chat-choice],summary';
    const focusedControl =
      focused && current.contains(focused) ? focused.closest<HTMLElement>(controls) : null;
    const wasInside = Boolean(focusedControl);
    const focusedSummaryParentClass =
      focusedControl?.tagName === 'SUMMARY' ? (focusedControl.parentElement?.className ?? '') : '';
    current.replaceWith(fresh);
    if (view === 'requests') {
      applyRequestsFilter($('main'));
      const hint = $('main').querySelector<HTMLElement>('.owner-next');
      const updated = template.content.querySelector<HTMLElement>('.owner-next');
      if (hint && updated && !hint.isEqualNode(updated)) {
        const restore = Boolean(focused && hint.contains(focused));
        hint.replaceWith(updated);
        if (restore) {
          (
            updated.querySelector<HTMLElement>('a,button') ??
            $('main').querySelector<HTMLElement>('h1')
          )?.focus({ preventScroll: true });
        }
      }
    }
    ensureCountdownTimer();
    if (arrived.length) {
      announce(
        arrived.length === 1
          ? 'Decision receipt ready for ' + (arrived[0]?.friend ?? '') + '.'
          : 'New decision receipts are ready.',
      );
    } else if (changedMeetings.length) {
      const m = changedMeetings[0];
      announce(
        changedMeetings.length === 1 && m
          ? 'Meeting with ' + m.friend + '. ' + meetingStatus(m) + '.'
          : 'Meeting requests updated.',
      );
    }
    if (searchFocused) {
      const nextSearch = fresh.querySelector<HTMLInputElement>('[data-requests-search]');
      if (nextSearch) {
        nextSearch.focus({ preventScroll: true });
        if (searchSelStart !== null && searchSelEnd !== null) {
          nextSearch.setSelectionRange(searchSelStart, searchSelEnd);
        }
      } else {
        $('main').querySelector<HTMLElement>('h1')?.focus({ preventScroll: true });
      }
    } else if (focused?.isConnected && focused !== document.body) {
      focused.focus({ preventScroll: true });
    } else if (wasInside && focusedControl) {
      const candidates = [...fresh.querySelectorAll<HTMLElement>(controls)].filter(
        (el) => !el.hidden && !el.closest('[hidden]'),
      );
      const control = candidates.find((el) =>
        focusedControl.dataset.requestsFilter
          ? el.dataset.requestsFilter === focusedControl.dataset.requestsFilter
          : focusedControl.hasAttribute('data-clear-requests-search')
            ? el.hasAttribute('data-clear-requests-search')
            : focusedControl.dataset.copySetup
              ? el.dataset.copySetup === focusedControl.dataset.copySetup
              : focusedControl.dataset.copyReceipt
                ? el.dataset.copyReceipt === focusedControl.dataset.copyReceipt
                : focusedControl.dataset.receipt
                  ? el.dataset.receipt === focusedControl.dataset.receipt
                  : focusedControl.dataset.withdraw
                    ? el.dataset.withdraw === focusedControl.dataset.withdraw
                    : focusedControl.dataset.decline
                      ? el.dataset.decline === focusedControl.dataset.decline
                      : focusedControl.dataset.chatChoice
                        ? el.dataset.chatChoice === focusedControl.dataset.chatChoice
                        : focusedControl.tagName === 'SUMMARY'
                          ? el.tagName === 'SUMMARY' &&
                            ((Boolean(focusedSummaryParentClass) &&
                              el.parentElement?.className === focusedSummaryParentClass) ||
                              el.isEqualNode(focusedControl))
                          : el.isEqualNode(focusedControl),
      );
      (control ?? $('main').querySelector<HTMLElement>('h1'))?.focus({ preventScroll: true });
    }
    return true;
  } catch (e) {
    if ((e as ApiError).status === 401) void render();
    return undefined;
  } finally {
    polling = false;
    drainPendingOwnerEvents();
  }
}

function patchDeskSection(current: HTMLElement, next: HTMLElement): void {
  if (current.isEqualNode(next)) return;
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const wasInside = Boolean(focused && current.contains(focused));
  const focusedReceiptBtn = wasInside
    ? (focused?.closest<HTMLButtonElement>('button[data-receipt]') ?? null)
    : null;
  const receiptId = focusedReceiptBtn?.dataset.receipt ?? null;
  const focusedCopyReceiptBtn = wasInside
    ? (focused?.closest<HTMLButtonElement>('button[data-copy-receipt]') ?? null)
    : null;
  const copyReceiptId = focusedCopyReceiptBtn?.dataset.copyReceipt ?? null;
  const focusedCopySetupBtn = wasInside
    ? (focused?.closest<HTMLButtonElement>('button[data-copy-setup]') ?? null)
    : null;
  const copySetupId = focusedCopySetupBtn?.dataset.copySetup ?? null;
  const focusedSummary = wasInside ? (focused?.closest<HTMLElement>('summary') ?? null) : null;
  const focusedSummaryParentClass = focusedSummary?.parentElement?.className ?? null;
  const focusedLink = wasInside ? (focused?.closest<HTMLAnchorElement>('a[href]') ?? null) : null;

  current.replaceWith(next);

  if (wasInside) {
    let target: HTMLElement | null = null;
    if (receiptId) {
      target =
        Array.from(next.querySelectorAll<HTMLButtonElement>('button[data-receipt]')).find(
          (btn) => btn.dataset.receipt === receiptId,
        ) ?? null;
    } else if (copyReceiptId) {
      target =
        Array.from(next.querySelectorAll<HTMLButtonElement>('button[data-copy-receipt]')).find(
          (btn) => btn.dataset.copyReceipt === copyReceiptId,
        ) ?? null;
    } else if (copySetupId) {
      target =
        Array.from(next.querySelectorAll<HTMLButtonElement>('button[data-copy-setup]')).find(
          (btn) => btn.dataset.copySetup === copySetupId,
        ) ?? null;
    } else if (focusedSummary) {
      target =
        Array.from(next.querySelectorAll<HTMLElement>('summary')).find(
          (el) =>
            (focusedSummaryParentClass &&
              el.parentElement?.className === focusedSummaryParentClass) ||
            el.isEqualNode(focusedSummary),
        ) ??
        next.querySelector<HTMLElement>('summary') ??
        null;
    } else if (focusedLink) {
      const links = Array.from(next.querySelectorAll<HTMLAnchorElement>('a[href]'));
      target =
        links.find(
          (a) =>
            a.hash === focusedLink.hash &&
            a.className === focusedLink.className &&
            a.textContent === focusedLink.textContent,
        ) ??
        links.find(
          (a) => a.hash === focusedLink.hash && a.className === focusedLink.className,
        ) ??
        links.find((a) => a.hash === focusedLink.hash) ??
        null;
    } else if (focused) {
      target =
        Array.from(next.querySelectorAll<HTMLElement>('a[href], button, summary')).find((el) =>
          el.isEqualNode(focused),
        ) ?? null;
    }
    (target ?? $('main').querySelector<HTMLElement>('h1'))?.focus({ preventScroll: true });
  }
}

function patchFriendReverseGrant(current: HTMLElement, next: HTMLElement): void {
  if (current.isEqualNode(next)) return;
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const wasInside = Boolean(focused && current.contains(focused));
  const focusedCopySetupBtn = wasInside
    ? (focused?.closest<HTMLButtonElement>('button[data-copy-setup]') ?? null)
    : null;
  const copySetupId = focusedCopySetupBtn?.dataset.copySetup ?? null;
  const focusedId = wasInside && focused?.id ? focused.id : null;

  current.replaceWith(next);

  if (wasInside) {
    let target: HTMLElement | null = null;
    if (copySetupId) {
      target =
        Array.from(next.querySelectorAll<HTMLButtonElement>('button[data-copy-setup]')).find(
          (btn) => btn.dataset.copySetup === copySetupId,
        ) ?? null;
    } else if (focusedId) {
      target = next.querySelector<HTMLElement>('#' + CSS.escape(focusedId));
    } else if (focused) {
      target =
        Array.from(next.querySelectorAll<HTMLElement>('button, a[href], [tabindex]')).find((el) =>
          el.isEqualNode(focused),
        ) ?? null;
    }
    (target ?? $('main').querySelector<HTMLElement>('h1'))?.focus({ preventScroll: true });
  }
}

async function refreshFriendship(): Promise<boolean | undefined> {
  const [rawView, id] = route();
  const view = rawView || 'desk';
  if (
    !['friends', 'friend', 'desk', 'settings'].includes(view) ||
    !state.me ||
    polling ||
    document.hidden ||
    document.querySelector('dialog[open]') ||
    $('main').hasAttribute('aria-busy')
  ) {
    return;
  }
  const stamp = generation;
  polling = true;
  try {
    const friends = await api<Friend[]>('/friends');
    if (
      stamp !== generation ||
      (location.hash.slice(1).split('/')[0] || 'desk') !== view ||
      (view === 'friend' && route()[1] !== id) ||
      document.querySelector('dialog[open]')
    ) {
      return;
    }
    const before = state.friends;
    if (JSON.stringify(friends) === JSON.stringify(before)) return false;
    state = { ...state, friends };
    syncNavCounts();
    const signed = asSignedIn(state);
    if (!signed) return;
    const fresh = document.createElement('template');
    if (view === 'desk') {
      fresh.innerHTML = desk(signed);
      const curFriends = $('main').querySelector<HTMLElement>('.desk-friends');
      const nextFriends = fresh.content.querySelector<HTMLElement>('.desk-friends');
      if (curFriends && nextFriends) patchDeskSection(curFriends, nextFriends);
      const curPair = $('main').querySelector<HTMLElement>('.receipt-section');
      const nextPair = fresh.content.querySelector<HTMLElement>('.receipt-section');
      if (curPair && nextPair) {
        preserveChecklistOpen(curPair, nextPair);
        patchDeskSection(curPair, nextPair);
      }
      ensureCountdownTimer();
    } else if (view === 'friends') {
      fresh.innerHTML = friendsPage(signed);
      const list = $opt<HTMLElement>('friend-list');
      const next = fresh.content.querySelector<HTMLElement>('#friend-list');
      if (!list || !next) return;
      if (friendsFilterQuery || !list.isEqualNode(next)) {
        const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const filterFocused = Boolean(
          focused instanceof HTMLInputElement &&
            focused.hasAttribute('data-friend-filter') &&
            list.contains(focused),
        );
        const filterSelStart =
          filterFocused && focused instanceof HTMLInputElement ? focused.selectionStart : null;
        const filterSelEnd =
          filterFocused && focused instanceof HTMLInputElement ? focused.selectionEnd : null;
        const wasInside = Boolean(focused && list.contains(focused));
        const controls =
          'a[href],button[data-copy-handle],button[data-clear-friend-filter],button[data-add-friend],button[data-decision],button[data-accept],button[data-decline],button[data-cancel],input[name="allow-invites"]';
        const focusedControl = wasInside && focused ? focused.closest<HTMLElement>(controls) : null;
        const focusedInviteRowId =
          focusedControl?.closest<HTMLElement>('[data-invite-row]')?.dataset.inviteRow ?? '';
        for (const candidate of next.querySelectorAll<HTMLElement>('[data-invite-row]')) {
          const rowId = candidate.dataset.inviteRow ?? '';
          const old = list.querySelector<HTMLElement>('[data-invite-row="' + CSS.escape(rowId) + '"]');
          if (old && old.isEqualNode(candidate)) candidate.replaceWith(old);
        }
        list.replaceWith(next);
        const nextFilter = next.querySelector<HTMLInputElement>('[data-friend-filter]');
        if (nextFilter) {
          if (friendsFilterQuery) {
            nextFilter.value = friendsFilterQuery;
            applyFriendFilter(nextFilter);
          }
        } else {
          friendsFilterQuery = '';
        }
        if (filterFocused && nextFilter) {
          nextFilter.focus({ preventScroll: true });
          if (filterSelStart !== null && filterSelEnd !== null) {
            nextFilter.setSelectionRange(filterSelStart, filterSelEnd);
          }
        } else if (wasInside && focused) {
          const visible = (el: HTMLElement): boolean => !el.hidden && !el.closest('[hidden]');
          const candidates = [...next.querySelectorAll<HTMLElement>(controls)].filter(visible);
          const control =
            focused.isConnected && visible(focused)
              ? focused
              : focusedControl
                ? candidates.find((el) => {
                    if (focusedControl.dataset.copyHandle) {
                      return el.dataset.copyHandle === focusedControl.dataset.copyHandle;
                    }
                    if (focusedControl.hasAttribute('data-clear-friend-filter')) {
                      return el.hasAttribute('data-clear-friend-filter');
                    }
                    if (focusedControl.hasAttribute('data-add-friend')) {
                      return el.hasAttribute('data-add-friend');
                    }
                    if (focusedInviteRowId) {
                      const rowId =
                        el.closest<HTMLElement>('[data-invite-row]')?.dataset.inviteRow ?? '';
                      if (rowId !== focusedInviteRowId) return false;
                      if (focusedControl.dataset.decision) {
                        return el.dataset.decision === focusedControl.dataset.decision;
                      }
                      if (focusedControl.hasAttribute('data-accept')) {
                        return el.hasAttribute('data-accept');
                      }
                      if (focusedControl.hasAttribute('data-decline')) {
                        return el.hasAttribute('data-decline');
                      }
                      if (focusedControl.hasAttribute('data-cancel')) {
                        return el.hasAttribute('data-cancel');
                      }
                      if (
                        focusedControl instanceof HTMLInputElement &&
                        focusedControl.name === 'allow-invites'
                      ) {
                        return el instanceof HTMLInputElement && el.name === 'allow-invites';
                      }
                      return el.isEqualNode(focusedControl);
                    }
                    if (focusedControl instanceof HTMLAnchorElement) {
                      return (
                        el instanceof HTMLAnchorElement &&
                        el.hash === focusedControl.hash &&
                        el.textContent === focusedControl.textContent
                      );
                    }
                    return el.isEqualNode(focusedControl);
                  })
                : null;
          (control ?? $('main').querySelector<HTMLElement>('h1'))?.focus({ preventScroll: true });
        }
      }
    } else if (view === 'settings') {
      patchTrustPosture(signed);
    } else {
      const current = friends.find((f) => f.id === id && f.state === 'accepted');
      if (!current) {
        await render();
        return true;
      }
      fresh.innerHTML = friendDetail(signed, id);
      const reverse = $('main').querySelector<HTMLElement>('[data-reverse-grant]');
      const freshRev = fresh.content.querySelector<HTMLElement>('[data-reverse-grant]');
      if (reverse && freshRev) patchFriendReverseGrant(reverse, freshRev);
      const form = document.querySelector<HTMLFormElement>('[data-op="grant"]');
      if (form && !form.dataset.edited) {
        const inv = formInput(form, 'invite');
        if (inv) inv.checked = current.outgoing.invite;
        form.dataset.revision = String(current.outgoing.revision);
      }
    }
    announce('Friendships and permissions updated.');
    return true;
  } catch (error) {
    if ((error as ApiError).status === 401) void render();
    return undefined;
  } finally {
    polling = false;
    drainPendingOwnerEvents();
  }
}

function incomingSectionInSide(side: HTMLElement): HTMLElement | null {
  const first = side.firstElementChild;
  if (first instanceof HTMLElement && !first.hasAttribute('data-agents-boundary-note')) {
    return first;
  }
  return null;
}

function patchAgentsListSection(curCol: HTMLElement, nextCol: HTMLElement): void {
  if (curCol.isEqualNode(nextCol)) return;
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const wasInside = Boolean(focused && curCol.contains(focused));
  const focusedCheckBtn = wasInside
    ? (focused?.closest<HTMLButtonElement>('button[data-check-agent]') ?? null)
    : null;
  const checkAgentId = focusedCheckBtn?.dataset.checkAgent ?? null;
  const focusedLink = wasInside ? (focused?.closest<HTMLAnchorElement>('a[href]') ?? null) : null;

  curCol.replaceWith(nextCol);

  if (wasInside) {
    let target: HTMLElement | null = null;
    if (checkAgentId) {
      target =
        Array.from(nextCol.querySelectorAll<HTMLButtonElement>('button[data-check-agent]')).find(
          (btn) => btn.dataset.checkAgent === checkAgentId,
        ) ??
        Array.from(nextCol.querySelectorAll<HTMLAnchorElement>('a[href]')).find(
          (a) => a.hash === '#agent/' + checkAgentId,
        ) ??
        null;
    } else if (focusedLink) {
      target =
        Array.from(nextCol.querySelectorAll<HTMLAnchorElement>('a[href]')).find(
          (a) => a.hash === focusedLink.hash,
        ) ?? null;
    } else if (focused) {
      target =
        Array.from(nextCol.querySelectorAll<HTMLElement>('a[href], button')).find((el) =>
          el.isEqualNode(focused),
        ) ?? null;
    }
    (target ?? $('main').querySelector<HTMLElement>('h1'))?.focus({ preventScroll: true });
  }
}

function patchAgentsIncomingControl(curSide: HTMLElement, nextSide: HTMLElement): void {
  const curIncoming = incomingSectionInSide(curSide);
  const nextIncoming = incomingSectionInSide(nextSide);
  if (curIncoming?.matches('form[data-op="incoming-agent"][data-edited="true"]')) {
    return;
  }
  if (curIncoming && nextIncoming && curIncoming.isEqualNode(nextIncoming)) {
    return;
  }

  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const wasInside = Boolean(focused && curIncoming?.contains(focused));
  const focusedSelect = Boolean(wasInside && focused?.matches('select[name="agent"]'));
  const focusedSubmit = Boolean(wasInside && focused?.matches('button[type="submit"]'));

  if (curIncoming && nextIncoming) {
    curIncoming.replaceWith(nextIncoming);
  } else if (nextIncoming) {
    const boundary = curSide.querySelector<HTMLElement>('[data-agents-boundary-note]');
    if (boundary) curSide.insertBefore(nextIncoming, boundary);
    else curSide.prepend(nextIncoming);
  } else if (curIncoming) {
    curIncoming.remove();
  }

  if (wasInside) {
    let target: HTMLElement | null = null;
    if (nextIncoming) {
      if (focusedSelect) {
        target = nextIncoming.querySelector<HTMLElement>('select[name="agent"]');
      } else if (focusedSubmit) {
        target = nextIncoming.querySelector<HTMLElement>('button[type="submit"]');
      }
      target ??= nextIncoming.querySelector<HTMLElement>('select, button, a[href]');
    }
    (
      target ??
      curSide.querySelector<HTMLElement>('a[href], button') ??
      $('main').querySelector<HTMLElement>('h1')
    )?.focus({
      preventScroll: true,
    });
  }
}

function patchAgentConnectionRouting(
  workspaceMain: HTMLElement,
  nextRouting: HTMLElement | null,
): void {
  const curRouting = workspaceMain.querySelector<HTMLElement>('.connection-routing');
  if (!curRouting && !nextRouting) return;
  if (curRouting && nextRouting && curRouting.isEqualNode(nextRouting)) return;

  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const wasInside = Boolean(focused && curRouting?.contains(focused));
  const focusedSubmit = Boolean(wasInside && focused?.matches('button[type="submit"]'));
  const focusedLink = wasInside ? (focused?.closest<HTMLAnchorElement>('a[href]') ?? null) : null;

  if (curRouting && nextRouting) {
    curRouting.replaceWith(nextRouting);
  } else if (nextRouting) {
    workspaceMain.append(nextRouting);
  } else if (curRouting) {
    curRouting.remove();
  }

  if (wasInside) {
    let target: HTMLElement | null = null;
    if (nextRouting) {
      if (focusedSubmit) {
        target = nextRouting.querySelector<HTMLElement>('button[type="submit"]');
      } else if (focusedLink) {
        target =
          Array.from(nextRouting.querySelectorAll<HTMLAnchorElement>('a[href]')).find(
            (a) => a.hash === focusedLink.hash,
          ) ?? null;
      }
      target ??= nextRouting.querySelector<HTMLElement>('button, a[href]');
    }
    (target ?? $('main').querySelector<HTMLElement>('h1'))?.focus({
      preventScroll: true,
    });
  }
}

async function refreshAgentsLive(): Promise<boolean | undefined> {
  const [rawView, id] = route();
  const view = rawView || 'desk';
  const settingsView = view === 'settings' && !id;
  const agentsListView = view === 'agents' && !id;
  const agentDetailView = view === 'agent' && Boolean(id);
  const friendDetailView = view === 'friend' && Boolean(id);
  if (
    polling ||
    (settingsView || agentsListView || agentDetailView || friendDetailView
      ? !canQuietlyPatchIgnoringForms()
      : !canQuietlyPatch())
  ) {
    return;
  }
  const stamp = generation;
  polling = true;
  try {
    const [agents, me] =
      settingsView || agentsListView || agentDetailView
        ? await Promise.all([api<Agent[]>('/agents'), api<Owner>('/me')])
        : [await api<Agent[]>('/agents'), null];
    if (
      stamp !== generation ||
      (location.hash.slice(1).split('/')[0] || 'desk') !== view ||
      ((agentDetailView || friendDetailView) && route()[1] !== id) ||
      (settingsView || agentsListView || agentDetailView || friendDetailView
        ? !canQuietlyPatchIgnoringForms()
        : !canQuietlyPatch())
    ) {
      return;
    }
    if (
      JSON.stringify(agents) === JSON.stringify(state.agents) &&
      (!me || JSON.stringify(me) === JSON.stringify(state.me))
    ) {
      return false;
    }
    const newlyVerified = agents.find(
      (a) => a.verifiedAt && !state.agents?.some((old) => old.id === a.id && old.verifiedAt),
    );
    state = me ? { ...state, agents, me } : { ...state, agents };
    const signed = asSignedIn(state);
    if (!signed) return;
    if (view === 'agent' && id) {
      const agent = agents.find((a) => a.id === id);
      if (!agent) {
        await render();
        announce('Agent connection removed.');
        return true;
      }
      refreshConnectionPanel(agent);
      const workspaceMain = $('main').querySelector<HTMLElement>('.agent-workspace-main');
      if (workspaceMain) {
        const template = document.createElement('template');
        template.innerHTML = agentsPage(signed, id, false);
        const nextRouting = template.content.querySelector<HTMLElement>('.connection-routing');
        patchAgentConnectionRouting(workspaceMain, nextRouting);
      }
    } else if (agentsListView) {
      const template = document.createElement('template');
      template.innerHTML = agentsPage(signed, null, false);
      const curCol = $('main').querySelector<HTMLElement>('.columns > section');
      const nextCol = template.content.querySelector<HTMLElement>('.columns > section');
      if (curCol && nextCol) patchAgentsListSection(curCol, nextCol);
      const curSide = $('main').querySelector<HTMLElement>('.columns > aside.side');
      const nextSide = template.content.querySelector<HTMLElement>('.columns > aside.side');
      if (curSide && nextSide) patchAgentsIncomingControl(curSide, nextSide);
    } else if (view === 'desk') {
      const template = document.createElement('template');
      template.innerHTML = desk(signed);
      const curPair = $('main').querySelector<HTMLElement>('.receipt-section');
      const nextPair = template.content.querySelector<HTMLElement>('.receipt-section');
      if (curPair && nextPair) {
        preserveChecklistOpen(curPair, nextPair);
        patchDeskSection(curPair, nextPair);
        ensureCountdownTimer();
      }
    } else if (friendDetailView && id) {
      const template = document.createElement('template');
      template.innerHTML = friendDetail(signed, id);
      const reverse = $('main').querySelector<HTMLElement>('[data-reverse-grant]');
      const freshRev = template.content.querySelector<HTMLElement>('[data-reverse-grant]');
      if (reverse && freshRev) patchFriendReverseGrant(reverse, freshRev);
    } else if (settingsView) {
      patchTrustPosture(signed);
    }
    if (newlyVerified) {
      announce('Connection verified for ' + newlyVerified.name + '.');
    }
    return true;
  } catch (error) {
    if ((error as ApiError).status === 401) void render();
    return undefined;
  } finally {
    polling = false;
    drainPendingOwnerEvents();
  }
}

function syncLiveStatus(mode: 'hidden' | 'reconnecting' | 'offline', announceRecovery = true): void {
  if (liveStatusTimer) {
    clearTimeout(liveStatusTimer);
    liveStatusTimer = undefined;
  }
  const bar = $opt<HTMLElement>('live-status');
  const text = $opt<HTMLElement>('live-status-text');
  if (mode === 'hidden' || !state.me) {
    const wasShown = liveStatusShown;
    liveStatusShown = false;
    if (bar) {
      bar.hidden = true;
      delete bar.dataset.liveState;
    }
    if (wasShown && announceRecovery && state.me) {
      announce('Back online.');
    }
    return;
  }
  liveStatusShown = true;
  if (bar) {
    bar.hidden = false;
    bar.dataset.liveState = mode;
  }
  if (text) {
    text.textContent =
      mode === 'offline' ? 'Offline. Waiting for network...' : 'Live updates paused. Reconnecting...';
  }
}

function clearEventStreamReconnectTimer(): void {
  if (sseReconnectTimer !== undefined) {
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = undefined;
  }
}

function nextEventStreamBackoffMs(attempt: number): number {
  const base = Math.min(SSE_BACKOFF_MAX_MS, SSE_BACKOFF_INITIAL_MS * 2 ** Math.min(attempt, 4));
  const jittered = Math.round(base * (0.85 + Math.random() * 0.3));
  return Math.min(SSE_BACKOFF_MAX_MS, Math.max(500, jittered));
}

function scheduleEventStreamReconnect(): void {
  if (!state.me || eventStream || sseConnected || sseReconnectTimer !== undefined) return;
  if (typeof navigator !== 'undefined' && !navigator.onLine) return;
  const delay = nextEventStreamBackoffMs(sseReconnectAttempt);
  sseReconnectAttempt += 1;
  sseReconnectTimer = setTimeout(() => {
    sseReconnectTimer = undefined;
    if (!state.me || eventStream || sseConnected) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    startEventStream();
  }, delay);
}

function recoverEventStreamNow(): void {
  if (!state.me || sseConnected) return;
  if (typeof navigator !== 'undefined' && !navigator.onLine) return;
  const now = Date.now();
  if (now - sseLastRecoveryAttemptAt < SSE_RECOVERY_DEBOUNCE_MS) return;
  sseLastRecoveryAttemptAt = now;
  clearEventStreamReconnectTimer();
  if (eventStream && eventStream.readyState === EventSource.CLOSED) {
    eventStream = null;
  }
  if (!eventStream) {
    startEventStream();
  }
}

function stopEventStream(): void {
  clearEventStreamReconnectTimer();
  sseReconnectAttempt = 0;
  sseLastRecoveryAttemptAt = 0;
  if (eventStream) {
    eventStream.close();
    eventStream = null;
  }
  sseConnected = false;
  sseEverConnected = false;
  syncLiveStatus('hidden', false);
  pendingOwnerEvents.clear();
}

function drainPendingOwnerEvents(): void {
  if (!state.me || polling || $('main').hasAttribute('aria-busy') || pendingOwnerEvents.size === 0) {
    return;
  }
  const queued = [...pendingOwnerEvents];
  pendingOwnerEvents.clear();
  queueMicrotask(() => {
    for (const kind of queued) {
      handleOwnerEvent(kind);
    }
  });
}

function handleOwnerEvent(kind: string): void {
  if (!state.me) return;
  if (polling || $('main').hasAttribute('aria-busy')) {
    pendingOwnerEvents.add(kind);
    return;
  }
  if (kind === 'friends' || kind === 'friend' || kind === 'grant') {
    void refreshFriendship();
  } else if (kind === 'agents' || kind === 'agent') {
    void refreshAgentsLive();
  } else if (kind === 'requests' || kind === 'request' || kind === 'receipts' || kind === 'receipt') {
    if (!pilot()) {
      void refreshRequests();
      void refreshAgentReceipt();
    }
  } else if (kind === 'all') {
    void refreshVisibleView();
  }
}

function startEventStream(): void {
  if (eventStream || typeof EventSource === 'undefined' || !state.me) return;
  clearEventStreamReconnectTimer();
  const es = new EventSource('/api/v1/events');
  eventStream = es;
  es.addEventListener('open', () => {
    if (eventStream !== es) return;
    const wasReconnect = sseEverConnected;
    sseConnected = true;
    sseEverConnected = true;
    sseReconnectAttempt = 0;
    clearEventStreamReconnectTimer();
    syncLiveStatus('hidden', true);
    if (wasReconnect) {
      void refreshVisibleView();
    }
  });
  es.addEventListener('change', (ev: MessageEvent) => {
    if (eventStream !== es) return;
    try {
      const payload = JSON.parse(String(ev.data)) as { kind?: string };
      if (payload.kind) handleOwnerEvent(payload.kind);
    } catch {
      // Ignore malformed notification frames
    }
  });
  es.addEventListener('error', () => {
    if (eventStream !== es) return;
    sseConnected = false;
    const closed = es.readyState === EventSource.CLOSED;
    if (closed) {
      eventStream = null;
    }
    if (!state.me) {
      clearEventStreamReconnectTimer();
      syncLiveStatus('hidden', false);
    } else if (!navigator.onLine) {
      clearEventStreamReconnectTimer();
      syncLiveStatus('offline', false);
    } else {
      if (closed) {
        scheduleEventStreamReconnect();
      }
      if (sseEverConnected && !liveStatusShown && !liveStatusTimer) {
        liveStatusTimer = setTimeout(() => {
          liveStatusTimer = undefined;
          if (!sseConnected && state.me) {
            syncLiveStatus(navigator.onLine ? 'reconnecting' : 'offline', false);
          }
        }, 1800);
      }
    }
  });
}

function refreshVisibleView(): Promise<boolean | undefined> {
  const [rawView] = route();
  const view = rawView || 'desk';
  if (['friends', 'friend'].includes(view)) return refreshFriendship();
  if (['agents', 'agent'].includes(view)) return refreshAgentsLive();
  if (view === 'settings') {
    return refreshAgentsLive().then((a) =>
      refreshFriendship().then((f) => (a || f ? true : a === false && f === false ? false : undefined)),
    );
  }
  if (pilot()) return refreshFriendship();
  return refreshRequests();
}

let idleDelay = 1200;
async function scheduleRefresh(): Promise<void> {
  if (!sseConnected) {
    const changed = await refreshVisibleView();
    idleDelay = changed ? 1200 : Math.min(5000, idleDelay * 1.4);
  } else {
    idleDelay = 30000;
  }
  setTimeout(() => {
    void scheduleRefresh();
  }, idleDelay * (0.8 + Math.random() * 0.4));
}

function startUpdates(): void {
  setInterval(() => {
    if (!sseConnected) void watchConnection();
  }, 3000);
  setInterval(() => {
    if (!document.hidden && !sseConnected) void refreshAgentReceipt();
  }, 1500);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      syncCountdowns();
      recoverEventStreamNow();
      void refreshVisibleView();
    }
  });
  window.addEventListener('focus', () => {
    syncCountdowns();
    recoverEventStreamNow();
    void refreshVisibleView();
  });
  window.addEventListener('offline', () => {
    clearEventStreamReconnectTimer();
    if (state.me) syncLiveStatus('offline', false);
  });
  window.addEventListener('online', () => {
    if (!state.me) return;
    recoverEventStreamNow();
    void refreshVisibleView().then((res) => {
      if (navigator.onLine && (sseConnected || res !== undefined)) {
        syncLiveStatus('hidden', true);
      }
    });
  });
  setTimeout(() => {
    void scheduleRefresh();
  }, 1200);
}

void render();
const overlayEl = $<HTMLDialogElement>('overlay');
let backdropPointerDown = false;
overlayEl.addEventListener('pointerdown', (event) => {
  backdropPointerDown = event.target === overlayEl;
});
overlayEl.addEventListener('click', (event) => {
  const dismiss = backdropPointerDown && event.target === overlayEl;
  backdropPointerDown = false;
  if (dismiss) overlayEl.close();
});
overlayEl.addEventListener('close', () => {
  onModalClose();
});
