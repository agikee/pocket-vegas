// Produces a private, inspectable Build Output API v3 artifact without contacting Vercel.
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve, sep } from 'node:path';
import { build } from 'esbuild';
import './build-connector.js';

// Qualification builds use a new directory so they cannot replace a running preview.
const output = process.argv[2] ? pathToFileURL(resolve(process.argv[2])+sep) : new URL('../.vercel/output/', import.meta.url);
const fn = new URL('functions/pilot.func/', output);
async function json(path, value) {
  await writeFile(new URL(path, output), JSON.stringify(value, null, 2) + '\n');
}
if(process.argv[2])await mkdir(output);
else await rm(output, { recursive: true, force: true });
await mkdir(fn, { recursive: true });
await cp(new URL('../public/', import.meta.url), new URL('static/', output), { recursive: true });
await mkdir(new URL('static/connect/', output));
for (const name of ['pocketvegas.mjs', 'pocketvegas.mcpb']) {
  await cp(new URL('../.local/connect/' + name, import.meta.url), new URL('static/connect/' + name, output));
}
await build({
  entryPoints: ['deploy/vercel/handler.js'], outdir: fileURLToPath(fn), entryNames: 'index',
  splitting: true, chunkNames: 'chunks/[name]-[hash]', outExtension: { '.js': '.mjs' },
  format: 'esm', platform: 'node', target: 'node24', bundle: true, external: ['pg-native'],
  define: { 'import.meta.main': 'false' },
  banner: { js: "import {createRequire} from 'node:module'; const require=createRequire(import.meta.url);" },
});
await json('functions/pilot.func/.vc-config.json', {
  runtime: 'nodejs24.x', regions: ['iad1'], handler: 'index.mjs', launcherType: 'Nodejs', shouldAddHelpers: false, maxDuration: 30,
});
await json('config.json', {
  version: 3, routes: [
    { src: '/(?:index\\.html|assets/.*|connect/.*)?', headers: { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'" }, continue: true },
    { src: '/(api/v1/.*|mcp|oauth/.*|\\.well-known/.*)', dest: '/pilot' },
    { src: '/', dest: '/index.html' }, { handle: 'filesystem' }, { src: '/.*', status: 404 },
  ],
});
