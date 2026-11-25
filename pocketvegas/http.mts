import type { IncomingMessage } from 'node:http';
import { RequestError, requireThat } from './protocol.mts';

const maxBody = 4096;

export async function readJson(request: IncomingMessage): Promise<unknown> {
  requireThat(request.headers['content-type']?.split(';')[0] === 'application/json', 415, 'json_required');
  requireThat(!(Number(request.headers['content-length']) > maxBody), 413, 'body_too_large');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    requireThat(bytes <= maxBody, 413, 'body_too_large');
    chunks.push(chunk);
  }
  const source = Buffer.concat(chunks).toString('utf8');
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new RequestError(400, 'invalid_json');
  }
  // With syntax checked, a string immediately before a colon is an object key.
  const tokens = source.match(/"(?:\\.|[^"\\])*"|[{}\[\]:]/g) ?? [];
  const containers: Array<Set<string> | null> = [];
  for (const [index, token] of tokens.entries()) {
    if (token === '{') containers.push(new Set());
    else if (token === '[') containers.push(null);
    else if (token === '}' || token === ']') containers.pop();
    else if (token.startsWith('"') && tokens[index + 1] === ':') {
      const key: string = JSON.parse(token);
      const keys = containers.at(-1);
      requireThat(keys && !keys.has(key), 400, 'invalid_json');
      keys.add(key);
    }
  }
  return value;
}

