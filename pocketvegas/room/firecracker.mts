import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { access, mkdtemp, open, unlink, writeFile, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { maxRoomBytes, parseRoomInput } from './dialogue.mts';

export interface GuestFiles {
  binary: string;
  kernel: string;
  image: string;
  runtime?: string;
}

export async function runRoom(data: Buffer, files: GuestFiles, signal?: AbortSignal): Promise<void> {
  const input = parseRoomInput(data);
  if (process.platform !== 'linux') throw new Error('The isolated room needs Linux with KVM');
  await access('/dev/kvm', constants.R_OK | constants.W_OK);
  for (const path of Object.values(files)) {
    if (!isAbsolute(path)) throw new Error('Set absolute Firecracker, kernel and guest-image paths');
    await access(path, constants.R_OK);
  }
  await access(files.binary, constants.X_OK);
  signal?.throwIfAborted();
  const dir = await mkdtemp('/dev/shm/pocketvegas-');
  try {
    const privateDisk = join(dir, 'context.raw');
    const padded = Buffer.alloc(maxRoomBytes);
    Buffer.from(JSON.stringify(input)).copy(padded);
    const config = join(dir, 'machine.json');
    try {
      await writeFile(privateDisk, padded, { mode: 0o600 });
    } finally {
      padded.fill(0);
    }
    await using context = await open(privateDisk, 'r');
    // Pass the read-only descriptor to Firecracker without leaving a named context file.
    await unlink(privateDisk);
    await writeFile(config, JSON.stringify({
      'boot-source': {
        kernel_image_path: files.kernel,
        boot_args: 'root=/dev/vda ro quiet console=ttyS0 reboot=k panic=1',
      },
      drives: [
        { drive_id: 'root', path_on_host: files.image, is_root_device: true, is_read_only: true },
        { drive_id: 'context', path_on_host: '/proc/self/fd/3', is_root_device: false, is_read_only: true },
        ...(files.runtime ? [{ drive_id: 'hermes', path_on_host: files.runtime, is_root_device: false, is_read_only: true }] : []),
      ],
      'machine-config': { vcpu_count: 2, mem_size_mib: 2048 },
    }), { mode: 0o600 });
    const cutoff = Date.parse(input.cutoff);
    if (cutoff <= Date.now()) return;
    // Neither a guest network interface nor a host-guest socket is configured.
    signal?.throwIfAborted();
    const guest = spawn(files.binary, ['--no-api', '--config-file', config], {
      env: {},
      cwd: dir,
      stdio: ['ignore', 'ignore', 'ignore', context.fd],
    });
    // Wait for the public cutoff even when the guest exits on its own.
    const closed = once(guest, 'close').then(() => true, () => false);
    try {
      for (let remaining = cutoff - Date.now(); remaining > 0; remaining = cutoff - Date.now()) {
        await pause(remaining, undefined, { signal });
      }
    } finally {
      if (guest.exitCode === null && guest.signalCode === null) guest.kill('SIGKILL');
      await closed;
    }
    if (!(await closed)) throw new Error('Could not execute Firecracker');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
