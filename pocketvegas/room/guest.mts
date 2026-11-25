import { open } from 'node:fs/promises';
import { generateTurn, waitForModel } from './local-model.mts';
import { maxRoomBytes, parseRoomInput, runDialogue } from './dialogue.mts';

try {
  const disk = await open('/dev/vdb', 'r');
  const data = Buffer.alloc(maxRoomBytes);
  try {
    const { bytesRead } = await disk.read(data, 0, data.length, 0);
    if (bytesRead !== data.length) throw new Error('Incomplete context drive');
  } finally {
    await disk.close();
  }
  const input = parseRoomInput(data);
  const signal = AbortSignal.timeout(Date.parse(input.cutoff) - Date.now());
  await waitForModel(signal);
  await runDialogue(input, generateTurn, signal);
} catch {
  // The supervisor has no transcript or error payload channel.
  process.exitCode = 1;
}
