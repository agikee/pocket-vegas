import { maxRoomBytes } from './dialogue.mts';
import { runRoom } from './firecracker.mts';

const controller = new AbortController();
const stop = () => {
  controller.abort();
  process.stdin.destroy();
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
const chunks: Buffer[] = [];
let bytes = 0;
try {
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > maxRoomBytes) throw new Error('Room input exceeds limit');
    chunks.push(chunk);
  }
  const input = Buffer.concat(chunks);
  try {
    await runRoom(input, {
      binary: process.env.POCKETVEGAS_FIRECRACKER ?? '',
      kernel: process.env.POCKETVEGAS_ROOM_KERNEL ?? '',
      image: process.env.POCKETVEGAS_ROOM_IMAGE ?? '',
      ...(process.env.POCKETVEGAS_ROOM_RUNTIME && { runtime: process.env.POCKETVEGAS_ROOM_RUNTIME }),
    }, controller.signal);
  } finally {
    input.fill(0);
  }
} catch {
  console.error('Room could not run. Check the synthetic room prerequisites and guest image.');
  process.exitCode = 1;
} finally {
  for (const chunk of chunks) chunk.fill(0);
}
