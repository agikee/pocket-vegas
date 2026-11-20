import { existsSync, mkdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer, type IncomingMessage } from 'node:http';
import { RequestError, requireThat } from './protocol.mts';
import { template } from './contract.mts';
import { openStore } from './store.mts';

const routes = /^\/v2\/rounds\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?:\/(availability))?$/;

const maxBody = 4096;

async function readJson(request: IncomingMessage): Promise<unknown> {
  requireThat(request.headers['content-type']?.split(';')[0] === 'application/json', 415, 'json_required');
  requireThat(!(Number(request.headers['content-length']) > maxBody), 413, 'body_too_large');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    requireThat(bytes <= maxBody, 413, 'body_too_large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, 'invalid_json');
  }
}

export function schedulingServer(path = ':memory:', clock: () => number = Date.now) {
  const store = openStore(path, clock);
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 10_000 }, async (req, res) => {
    let status = 200;
    let output;
    try {
      const port = req.socket.localPort;
      requireThat([`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host ?? ''), 403, 'local_only');
      requireThat(req.headers.origin === undefined, 403, 'agent_clients_only');
      if (req.url === '/' && req.method === 'GET') {
        output = { service: 'PocketVegas', version: 2, template };
      } else {
        const match = routes.exec(req.url ?? '');
        const id = match?.[1];
        requireThat(id, 404, 'not_found');
        const credential = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? '')?.[1];
        requireThat(credential, 401, 'credential_required');
        const method = req.method;
        let input: unknown;
        if (method === 'PUT' || method === 'POST') input = await readJson(req);
        else requireThat(method === 'GET' && !req.headers['transfer-encoding'] && !Number(req.headers['content-length']), 400);
        output = store.dispatch(method, id, match?.[2], credential, input);
      }
    } catch (error) {
      status = error instanceof RequestError ? error.status : 500;
      output = { error: error instanceof RequestError ? error.message : 'internal_error' };
      req.resume();
    }
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify(output));
  });
  const timer = setInterval(() => store.sweep(), 1000).unref();
  server.once('close', () => {
    clearInterval(timer);
    store.close();
  });
  return server;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const freshDir = join(homedir(), '.pocketvegas');
  const previousDir = join(homedir(), '.sideroom');
  const usePrevious = !existsSync(join(freshDir, 'scheduling.sqlite')) && existsSync(join(previousDir, 'scheduling.sqlite'));
  const dir = process.env.POCKETVEGAS_DATA_DIR ?? process.env.SIDEROOM_DATA_DIR ?? (usePrevious ? previousDir : freshDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const port = Number(process.env.POCKETVEGAS_PORT ?? process.env.SIDEROOM_PORT ?? 4318);
  const server = schedulingServer(join(dir, 'scheduling.sqlite'));
  server.listen(port, '127.0.0.1', () => console.log(`PocketVegas listening on http://127.0.0.1:${(server.address() as AddressInfo).port}`));
}
