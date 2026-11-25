// This protocol belongs only to the public presenter. A turn is committed on "end".
export interface PublicChat {
  state: 'idle' | 'starting' | 'live' | 'complete' | 'unavailable';
  stage: 'host' | 'image' | 'boot' | 'model';
  writing: boolean;
  turns: { speaker: 'maya' | 'alex'; text: string }[];
}

export function newPreview(): PublicChat {
  return { state: 'idle', stage: 'host', writing: false, turns: [] };
}

export function applyPreviewEvent(chat: PublicChat, value: unknown) {
  if (!value || typeof value !== 'object' || !('type' in value)) throw new Error('Invalid preview event');
  if (value.type === 'stage' && 'stage' in value) {
    const { stage } = value;
    if (chat.turns.length || (stage !== 'image' && stage !== 'boot' && stage !== 'model')) throw new Error('Invalid stage');
    chat.stage = stage;
    return { type: 'stage', stage };
  }
  const index = chat.writing ? chat.turns.length - 1 : chat.turns.length;
  if (!('turn' in value) || value.turn !== index || index >= 4) throw new Error('Unexpected preview turn');
  if (value.type === 'start' && !chat.writing) {
    chat.turns.push({ speaker: index % 2 ? 'alex' : 'maya', text: '' });
    chat.writing = true;
    chat.state = 'live';
    return { type: 'start', turn: index };
  }
  const current = chat.turns[index];
  if (!chat.writing || !current) throw new Error('No active turn');
  if (value.type === 'text' && 'text' in value && typeof value.text === 'string' && value.text &&
      Buffer.byteLength(current.text + value.text) <= 2048) {
    current.text += value.text;
    return { type: 'text', turn: index, text: value.text };
  }
  if (value.type === 'end') {
    const final = 'text' in value ? value.text : current.text;
    if (typeof final !== 'string' || !final.trim() || Buffer.byteLength(final) > 2048) throw new Error('Invalid completed turn');
    current.text = final.trim();
    chat.writing = false;
    return { type: 'end', turn: index, text: current.text };
  }
  throw new Error('Invalid preview update');
}
