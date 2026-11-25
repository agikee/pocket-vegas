// Run the built Vercel function and its static assets on loopback for private qualification.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function pilotPreview() {
  const output = new URL('../.vercel/output/', import.meta.url);
  const { default: handler } = await import(new URL('functions/pilot.func/index.mjs', output));
  const { routes } = JSON.parse(await readFile(new URL('config.json', output), 'utf8'));
  const headers = routes.find(route => route.headers).headers;
  const route = new RegExp('^' + routes.find(route => route.dest === '/pilot').src + '$');
  const types = { '.html':'text/html', '.css':'text/css', '.js':'text/javascript', '.woff2':'font/woff2', '.webp':'image/webp' };
  return createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (route.test(path)) return handler(req, res);
    const name = path === '/' ? 'index.html' : path.slice(1);
    if (req.method === 'GET' && /^(?:index\.html|assets\/[\w.-]+|connect\/pocketvegas\.(?:mjs|mcpb))$/.test(name)) {
      try {
        const bytes = await readFile(new URL('static/' + name, output));
        res.writeHead(200, { ...headers, 'Content-Type': types[extname(name)] || 'application/octet-stream' });
        res.end(bytes); return;
      } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    res.writeHead(404); res.end();
  });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const site = new URL(process.env.PV_ORIGIN);
  if (site.protocol !== 'http:' || site.hostname !== '127.0.0.1' || !site.port) throw Error('Expected an explicit IPv4 loopback origin and port for the preview');
  const app = await pilotPreview();
  app.listen(Number(site.port), site.hostname, () => console.log('Onboarding pilot ' + site.origin));
}
