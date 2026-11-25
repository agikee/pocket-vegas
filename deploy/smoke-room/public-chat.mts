// Installed only in the public presenter image. Its sole input is this fixture.
import { writeSync } from 'node:fs';
import { runDialogue } from '../../pocketvegas/room/dialogue.mts';
import { streamPublicTurn, waitForModel } from '../../pocketvegas/room/local-model.mts';

const deadline = Date.now() + 540_000;
const signal = AbortSignal.timeout(deadline - Date.now());
function emit(event: object) {
  writeSync(3, 'PV_CHAT ' + JSON.stringify(event) + '\n');
}
emit({ type: 'stage', stage: 'model' });
await waitForModel(signal);
let turns = 0;
await runDialogue({
  question: 'Text each other to find a time for a design review. Reply in the first person in one short sentence.',
  requester: 'You are Maya, texting Alex. Your calendar is free Wednesday at 10 AM and Thursday at 3 PM. If Alex suggests Thursday at 3 PM, accept.',
  recipient: 'You are Alex, texting Maya. You have a job interview Wednesday at 10 AM. Tell Maya why Wednesday is busy and suggest Thursday at 3 PM. If Maya agrees, confirm the time.',
  cutoff: new Date(deadline).toISOString(),
}, async (messages, turnSignal) => {
  if (turns === 4) return '';
  const { question, privateContext } = JSON.parse(messages[1]!.content);
  const history = messages.slice(2);
  if (history.length === 0) history.push({ role: 'user', content: 'Write your opening text to Alex asking about Wednesday at 10 AM.' });
  const turn = turns;
  emit({ type: 'start', turn });
  const text = await streamPublicTurn([
    { role: 'system', content: privateContext + ' ' + question },
    ...history,
  ], turnSignal, part => emit({ type: 'text', turn, text: part }));
  if (!text || Buffer.byteLength(text) > 2048) throw new Error('Invalid public chat turn');
  turnSignal.throwIfAborted();
  emit({ type: 'end', turn });
  turns++;
  return text;
}, signal);
if (turns === 4) writeSync(3, 'PV_CHAT_DONE\n');
