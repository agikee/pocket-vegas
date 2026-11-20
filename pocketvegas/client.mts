import { randomBytes, randomUUID } from 'node:crypto';
import type { Snapshot, Terms, View } from './contract.mts';

export { fingerprint, template } from './contract.mts';
export type { Snapshot, Terms, View } from './contract.mts';

export const newCredential = () => randomBytes(32).toString('hex');
export const newRoundId = () => randomUUID();

export function slotClient(base: string, id: string, credential: string) {
  const url = new URL(base);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) ||
      url.username || url.password || !/^[a-f0-9-]{36}$/.test(id)) {
    throw new Error('Expected a local service and round identifier');
  }

  async function call<Result>(method: 'GET' | 'PUT', action: string, body?: Terms | Snapshot): Promise<Result> {
    const response = await fetch(`${url.origin}/v2/rounds/${id}${action}`, {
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
    submit: (snapshot: Snapshot) => call<{ accepted: true }>('PUT', '/availability', snapshot),
    view: () => call<View>('GET', ''),
  };
}
