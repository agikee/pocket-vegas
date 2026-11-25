import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { applyPreviewEvent, newPreview } from './preview-events.mts';

const [binary, kernel, image, runtime, code] = process.argv.slice(2);
if (!binary || !kernel || !image) throw new Error('Missing public chat artifacts');
if (runtime && !/^\d{6}$/.test(code ?? '')) throw new Error('Invalid public fixture code');
const dir = await mkdtemp('/dev/shm/pocketvegas-public-');
try {
  const config = join(dir, 'machine.json');
  // This VM has only a public image. There is no calendar or private context drive.
  await writeFile(config, JSON.stringify({
    'boot-source': { kernel_image_path: kernel, boot_args: 'root=/dev/vda ro quiet console=ttyS0 reboot=k panic=1' + (runtime ? ' pvtest=' + code : '') },
    drives: [{ drive_id: 'root', path_on_host: image, is_root_device: true, is_read_only: true },
      ...(runtime ? [{ drive_id: 'hermes', path_on_host: runtime, is_root_device: false, is_read_only: true }] : [])],
    'machine-config': { vcpu_count: 2, mem_size_mib: 2048 },
  }));
  const vm = spawn(binary, ['--no-api', '--config-file', config], {
    cwd: dir, env: {}, stdio: ['ignore', 'pipe', 'ignore'], timeout: 600_000, killSignal: 'SIGKILL',
  });
  const closed = once(vm, 'close').catch(() => {});
  const stalled = setTimeout(() => vm.kill('SIGKILL'), runtime ? 240_000 : 150_000);
  try {
    const chat = newPreview();
    let finished = false;
    for await (const line of createInterface({ input: vm.stdout, crlfDelay: Infinity })) {
      if (line === 'PV_CHAT_DONE') {
        finished = true;
        break;
      }
      if (!line.startsWith('PV_CHAT ')) continue;
      const event = applyPreviewEvent(chat, JSON.parse(line.slice(8)));
      stalled.refresh();
      process.stdout.write(JSON.stringify(event) + '\n');
    }
    if (!finished || chat.writing || chat.turns.length !== (runtime ? 2 : 4)) throw new Error('Public chat ended early');
  } finally {
    clearTimeout(stalled);
    vm.kill('SIGKILL');
    await closed;
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
