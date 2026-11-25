import type { Model } from '../room/dialogue.mts';
import type { Side } from '../contract.mts';

export const model = 'gpt-6.1-terra';
type OutputItem = { type: string; content?: Array<{ type: string; text?: string }> };

export function terraModel(keyFor: (side: Side) => string, fetchModel: typeof fetch = fetch): Model {
  return async (messages, turnSignal, side) => {
    const response = await fetchModel('https://api.openai.com/v1/responses', {
      method: 'POST', redirect: 'error', signal: turnSignal,
      headers: { Authorization: 'Bearer ' + keyFor(side), 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, reasoning: { effort: 'none' }, store: false, input: messages, max_output_tokens: 96 }),
    });
    if (!response.ok) throw new Error('OpenAI Terra returned HTTP ' + response.status);
    const data = await response.json() as { status?: string; output?: OutputItem[] };
    if (data.status !== 'completed' || !Array.isArray(data.output)) throw new Error('Incomplete Terra response');
    const text = data.output.filter(item => item.type === 'message').flatMap(item => item.content ?? [])
      .filter(part => part.type === 'output_text').map(part => part.text ?? '').join('').trim();
    if (!text || Buffer.byteLength(text) > 2048) throw new Error('Invalid Terra turn');
    return text;
  };
}
