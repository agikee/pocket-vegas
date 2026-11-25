import type { Side } from '../contract.mts';

export const maxRoomBytes = 8192;
const maxTextBytes = 2048;
const maxTurns = 6;
export interface RoomInput {
  question: string;
  requester: string;
  recipient: string;
  cutoff: string;
}
interface Message {
  role: 'user' | 'assistant' | 'system';
  content: string;
}
export type Model = (messages: Message[], signal: AbortSignal, speaker: Side) => Promise<string>;

export function parseRoomInput(data: Buffer, now = Date.now()): RoomInput {
  if (data.length > maxRoomBytes) throw new Error('Room input exceeds limit');
  const raw: unknown = JSON.parse(data.toString('utf8').replace(/\0+$/, ''));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid room input');
  const fields = raw as Record<string, unknown>;
  const keys = ['question', 'requester', 'recipient', 'cutoff'] as const;
  if (Object.keys(fields).length !== keys.length || keys.some(key =>
    !Object.hasOwn(fields, key) || typeof fields[key] !== 'string' || Buffer.byteLength(fields[key]) > maxTextBytes)) {
    throw new Error('Invalid room input fields');
  }
  const input = fields as unknown as RoomInput;
  const cutoff = Date.parse(input.cutoff);
  if (!Number.isFinite(cutoff) || new Date(cutoff).toISOString() !== input.cutoff ||
      cutoff <= now || cutoff > now + 600_000 || input.question.length === 0) {
    throw new Error('Invalid room deadline or question');
  }
  return input;
}

// Each call receives one seat's context and the utterances already shared in this room.
export async function runDialogue(input: RoomInput, model: Model, signal: AbortSignal): Promise<void> {
  const history: Array<{ side: Side; text: string }> = [];
  for (let turn = 0; turn < maxTurns; turn++) {
    if (signal.aborted || Date.now() >= Date.parse(input.cutoff)) return;
    const side: Side = turn % 2 === 0 ? 'requester' : 'recipient';
    const messages: Message[] = [
      { role: 'system', content: 'You are a scheduling assistant. Talk to the other participant using your own calendar context and the conversation so far.' },
      { role: 'user', content: JSON.stringify({ question: input.question, privateContext: input[side] }) },
      ...history.map(({ side: speaker, text }): Message => ({ role: speaker === side ? 'assistant' : 'user', content: text })),
    ];
    const text = await model(messages, signal, side);
    if (signal.aborted || Date.now() >= Date.parse(input.cutoff) || !text || Buffer.byteLength(text) > maxTextBytes) return;
    history.push({ side, text });
  }
}
