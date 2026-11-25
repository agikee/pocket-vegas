// This hosted-inference entry point accepts only the synthetic scheduling scenario below.
import { runDialogue } from '../room/dialogue.mts';
import type { Side } from '../contract.mts';

import { terraModel } from './terra.mts';

export async function runTerraSample(keys: Record<Side, string>, fetchModel: typeof fetch = fetch) {
  if (!keys.requester || !keys.recipient) throw new Error('Set TEST1_OPENAI_API_KEY and TEST2_OPENAI_API_KEY in .env.');
  const deadline = Date.now() + 90_000;
  const signal = AbortSignal.timeout(deadline - Date.now());
  const dialogue: Array<{ speaker: string; text: string }> = [];
  const generate = terraModel(side => keys[side], fetchModel);
  await runDialogue({
    question: 'Find a 30-minute meeting time. Maya opens by asking about Wednesday at 10 AM. Speak one brief sentence per turn.',
    requester: 'You are Maya. Wednesday at 10 AM and Thursday at 3 PM both work. Prefer Wednesday if possible.',
    recipient: 'You are Alex. Wednesday at 10 AM conflicts with a job interview. Thursday at 3 PM is free.',
    cutoff: new Date(deadline).toISOString(),
  }, async (messages, turnSignal, side) => {
    const text = await generate(messages, turnSignal, side);
    dialogue.push({ speaker: side === 'requester' ? 'Maya' : 'Alex', text });
    return text;
  }, signal);
  signal.throwIfAborted();
  return dialogue;
}

if (import.meta.main) {
  try {
    if (process.argv.length > 2) throw new Error('This command takes no arguments and runs the built-in synthetic scenario.');
    const turns = await runTerraSample({
      requester: process.env.TEST1_OPENAI_API_KEY ?? '', recipient: process.env.TEST2_OPENAI_API_KEY ?? '',
    });
    for (const turn of turns) console.log(turn.speaker + ': ' + turn.text);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Synthetic Terra run failed');
    process.exitCode = 1;
  }
}
