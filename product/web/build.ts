import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = resolve(here, '..', 'public');
const args = process.argv.slice(2);
const outFlag = args.indexOf('--out-dir');
const outDir = outFlag >= 0 && args[outFlag + 1]
  ? resolve(args[outFlag + 1]!)
  : resolve(here, '..', '.local', 'web', 'assets');

function shortHash(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex').slice(0, 8);
}

async function pruneOldHashed(dir: string, base: string, ext: string, keep: string): Promise<void> {
  const pattern = new RegExp(`^${base}\\.[0-9a-f]{8}\\.${ext}$`);
  for (const name of await readdir(dir)) {
    if (name !== keep && pattern.test(name)) {
      await rm(resolve(dir, name), { force: true });
    }
  }
}

await mkdir(outDir, { recursive: true });
const appJsPath = resolve(outDir, 'app.js');
await build({
  entryPoints: [resolve(here, 'src', 'app.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  outfile: appJsPath,
  tsconfig: resolve(here, 'tsconfig.json'),
});

const appBytes = await readFile(appJsPath);
const appHashed = `app.${shortHash(appBytes)}.js`;
await writeFile(resolve(outDir, appHashed), appBytes);
await pruneOldHashed(outDir, 'app', 'js', appHashed);

const manifest: Record<string, string> = {
  'app.js': `/assets/${appHashed}`,
};

for (const cssBase of ['overlap', 'landing'] as const) {
  const srcPath = resolve(publicDir, 'assets', `${cssBase}.css`);
  const cssBytes = await readFile(srcPath);
  const hashedName = `${cssBase}.${shortHash(cssBytes)}.css`;
  await writeFile(resolve(outDir, `${cssBase}.css`), cssBytes);
  await writeFile(resolve(outDir, hashedName), cssBytes);
  await pruneOldHashed(outDir, cssBase, 'css', hashedName);
  manifest[`${cssBase}.css`] = `/assets/${hashedName}`;
}

const rawHtml = await readFile(resolve(publicDir, 'index.html'), 'utf8');
const hashedHtml = rawHtml
  .replace('/assets/overlap.css', manifest['overlap.css']!)
  .replace('/assets/landing.css', manifest['landing.css']!)
  .replace('/assets/app.js', manifest['app.js']!);

await writeFile(resolve(outDir, 'index.html'), hashedHtml, 'utf8');
for (const rootAsset of ['favicon.svg', 'og-card.png'] as const) {
  const bytes = await readFile(resolve(publicDir, rootAsset));
  await writeFile(resolve(outDir, rootAsset), bytes);
}
await writeFile(resolve(outDir, 'asset-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
