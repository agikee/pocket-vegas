import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const outFlag = args.indexOf('--out-dir');
const outDir = outFlag >= 0 && args[outFlag + 1]
  ? resolve(args[outFlag + 1]!)
  : resolve(here, '..', '.local', 'web', 'assets');

await mkdir(outDir, { recursive: true });
await build({
  entryPoints: [resolve(here, 'src', 'app.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  outfile: resolve(outDir, 'app.js'),
  tsconfig: resolve(here, 'tsconfig.json'),
});
