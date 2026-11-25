import type { Sharing, friendView } from '../friends.mts';
import { setTimeout as pause } from 'node:timers/promises';
import { opaqueId } from '../contract.mts';
import type { Snapshot, Terms, View } from '../contract.mts';

function endpoint(raw: string): string {
  const url = new URL(raw);
  const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
  if ((!loopback && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Use the HTTPS service origin, or a loopback HTTP origin for local development');
  }
  return url.origin;
}

function identifier(id: string): string {
  if (!opaqueId.test(id)) throw new Error('Expected an opaque identifier');
  return id;
}

type Token = () => Promise<string>;

export class HostedRequestError extends Error {
  readonly status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

export function hostedClient(intakeUrl: string, receiptUrl: string, getAccessToken: Token) {
  const intake = endpoint(intakeUrl);
  const reader = endpoint(receiptUrl);
  async function call<T>(origin: string, method: 'GET' | 'PUT' | 'DELETE', path: string, body?: object, signal?: AbortSignal): Promise<T> {
    const response = await fetch(origin + path, {
      method,
      redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + await getAccessToken(),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
    });
    const data = await response.json();
    if (!response.ok) throw new HostedRequestError(response.status, data.error ?? 'service_unavailable');
    return data;
  }
  return {
    openaiNotice: () => call<{ version: string; notice: string }>(intake, 'GET', '/signup/openai-notice'),
    connect: (options: { openaiConsent?: string | null } = {}) => call<{ owner: string; handle: string }>(intake, 'PUT', '/account', options),
    openaiConsent: () => call<{ version: string; notice: string; acceptedAt: string | null }>(intake, 'GET', '/account/openai-consent'),
    acceptOpenAI: (version: string) => call<{ acceptedAt: string }>(intake, 'PUT', '/account/openai-consent', { version }),
    withdrawOpenAI: () => call<{ acceptedAt: null }>(intake, 'DELETE', '/account/openai-consent'),
    disconnect: () => call<{ disconnected: true }>(intake, 'DELETE', '/account'),
    capabilities: () => call<{ topics: string[]; operations: string[]; maxChoices: number }>(intake, 'GET', '/capabilities'),
    friends: () => call<{ code: string; friends: ReturnType<typeof friendView>[] }>(intake, 'GET', '/friends'),
    friend: (code: string) => {
      const path = '/friends/' + identifier(code);
      const update = (body: object) => call<ReturnType<typeof friendView>>(intake, 'PUT', path, body);
      return {
        request: () => update({ action: 'request' }), accept: () => update({ action: 'accept' }),
        remove: () => update({ action: 'remove' }), share: (level: Sharing) => update({ action: 'share', level }),
        calendar: (month: string) => call<{ month: string; access: 'busy' | 'titles'; events: {date: string; time: string; title?: string}[] }>(
          intake, 'GET', path + '/calendar?month=' + encodeURIComponent(month)),
      };
    },
    allowContact: (sender: string) => call<{ allowed: true }>(intake, 'PUT', '/contacts/' + identifier(sender), {}),
    denyContact: (sender: string) => call<{ allowed: false }>(intake, 'DELETE', '/contacts/' + identifier(sender)),
    invite: (id: string, recipient: string, terms: Terms) =>
      call<{ received: true }>(intake, 'PUT', '/invitations/' + identifier(id), { recipient, terms }),
    invitations: () => call<{ invitations: Array<{ id: string; digest: string; terms: Terms }> }>(intake, 'GET', '/invitations'),
    round: (id: string) => {
      const path = '/rounds/' + identifier(id);
      return {
        approve: (digest: string) => call<{ ready: boolean }>(intake, 'PUT', path, { digest }),
        submit: (snapshot: Snapshot) => call<{ accepted: true }>(intake, 'PUT', path + '/facts', snapshot),
        withdraw: () => call<{ withdrawn: true }>(intake, 'DELETE', path + '/grant'),
        view: () => call<View>(reader, 'GET', path),
        viewAtRelease: async (release: string, signal?: AbortSignal): Promise<Extract<View, { answer: string }>> => {
          const releaseTime = Date.parse(release);
          if (!Number.isFinite(releaseTime) || new Date(releaseTime).toISOString() !== release) {
            throw new Error('Expected a UTC release timestamp');
          }
          await pause(Math.max(0, releaseTime - Date.now()), undefined, { signal });
          const timeout = AbortSignal.timeout(30_000);
          const stop = signal ? AbortSignal.any([timeout, signal]) : timeout;
          while (!stop.aborted) {
            try {
              const view = await call<View>(reader, 'GET', path, undefined, stop);
              if ('answer' in view) return view;
            } catch (error) {
              stop.throwIfAborted();
              if (!(error instanceof TypeError) &&
                  !(error instanceof DOMException && error.name === 'TimeoutError') &&
                  !(error instanceof HostedRequestError && error.status === 503)) throw error;
            }
            await pause(500, undefined, { signal: stop });
          }
          throw stop.reason;
        },
      };
    },
  };
}
