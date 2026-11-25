import { randomBytes, randomUUID } from 'node:crypto';
import { opaqueId } from './contract.mts';
import type { Snapshot, Terms, View } from './contract.mts';

export { fingerprint } from './contract.mts';
export { reviewTerms } from './protocol.mts';
export type { Snapshot, Terms, View } from './contract.mts';

export const newCredential = () => randomBytes(32).toString('hex');
export const newRoundId = () => randomUUID();

export function roundClient(base: string, id: string, credential: string) {
  const url = new URL(base);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) ||
      url.username || url.password || !opaqueId.test(id)) {
    throw new Error('Expected a local service and round identifier');
  }

  async function call<Result>(method: 'GET' | 'PUT' | 'DELETE', action: string, body?: Terms | Snapshot): Promise<Result> {
    const response = await fetch(`${url.origin}/rounds/${id}${action}`, {
      method,
      redirect: 'error',
      headers: { Authorization: `Bearer ${credential}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(`${response.status} ${data.error}`);
    return data;
  }

  return {
    approve: (terms: Terms) => call<{ ready: boolean }>('PUT', '', terms),
    submit: (snapshot: Snapshot) => call<{ accepted: true }>('PUT', '/facts', snapshot),
    view: () => call<View>('GET', ''),
    withdraw: () => call<{ withdrawn: true }>('DELETE', '/grant'),
  };
}
