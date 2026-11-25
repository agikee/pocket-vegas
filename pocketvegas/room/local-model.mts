import { setTimeout as pause } from 'node:timers/promises';
import type { Model } from './dialogue.mts';

const api = 'http://127.0.0.1:8080';

export async function waitForModel(signal: AbortSignal) {
  while (true) {
    try {
      const response = await fetch(api + '/health', { signal, redirect: 'error' });
      await response.body?.cancel();
      if (response.ok) break;
    } catch {
      signal.throwIfAborted();
    }
    await pause(250, undefined, { signal });
  }
}

export const generateTurn: Model = async (messages, signal) => {
  const response = await fetch(api + '/v1/chat/completions', {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({ messages, stream: false, max_tokens: 96, cache_prompt: false }),
  });
  if (!response.ok) throw new Error('Room inference failed');
  const result = await response.json();
  const content = result.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new Error('Room inference returned no message');
  return content;
};

// llama.cpp sends one SSE data line per generation update.
export async function streamPublicTurn(messages: Parameters<Model>[0], signal: AbortSignal, onText: (text: string) => void) {
  const response = await fetch(api + '/v1/chat/completions', {
    method: 'POST', redirect: 'error', signal, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages, stream: true, max_tokens: 48, cache_prompt: false }),
  });
  if (!response.ok || !response.body) throw new Error('Public inference failed');
  let pending = '';
  let text = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return text.trim();
      const part = JSON.parse(data).choices?.[0]?.delta?.content;
      if (typeof part === 'string' && part) {
        text += part;
        if (Buffer.byteLength(text) > 2048) throw new Error('Public reply too large');
        onText(part);
      }
    }
  }
  throw new Error('Incomplete inference stream');
}
