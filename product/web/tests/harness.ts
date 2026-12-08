import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { chromium, type Browser } from 'playwright';

export async function launchBrowser(t: TestContext): Promise<Browser> {
  const channel = process.env.PV_CHROME_CHANNEL?.trim();
  const browser = await chromium.launch(
    channel && channel !== 'chromium'
      ? { channel, headless: true }
      : process.env.CI || channel === 'chromium'
        ? { headless: true }
        : { channel: 'chrome', headless: true },
  );
  t.after(() => browser.close());
  return browser;
}

const here = dirname(fileURLToPath(import.meta.url));
export const PRODUCT_ROOT = resolve(here, '..', '..');

export function binPath(name: string): string {
  const debug = resolve(PRODUCT_ROOT, 'target', 'debug', name);
  return debug;
}

export async function freePort(): Promise<number> {
  return await new Promise((res, rej) => {
    const srv = createNetServer();
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        rej(new Error('Could not determine port'));
        return;
      }
      const { port } = addr;
      srv.close(() => res(port));
    });
  });
}

export interface CapturedEmail {
  to: string;
  subject: string;
  text: string;
  url: URL;
}

export interface RunningStack {
  dir: string;
  origin: string;
  pgPort: number;
  apiProc: ChildProcess;
  emails: CapturedEmail[];
  stop: () => Promise<void>;
}

export interface StartOptions {
  mode?: 'full' | 'onboarding';
  withEmail?: boolean;
  requireInvite?: boolean;
  withDecisionWorker?: boolean;
  decisionSeconds?: number;
  releaseSeconds?: number;
}

export async function startStack(t: TestContext, opts: StartOptions = {}): Promise<RunningStack> {
  const short = randomUUID().replace(/-/g, '').slice(0, 8);
  const dir = `/tmp/pv-web-${short}`;
  mkdirSync(dir, { recursive: true });
  const pgPort = await freePort();
  const apiPort = await freePort();
  const origin = `http://127.0.0.1:${apiPort}`;

  const up = spawnSync('python3', ['bin/local-db.py', 'up'], {
    cwd: PRODUCT_ROOT,
    env: { ...process.env, PV_STATE_DIR: dir, PV_DB_PORT: String(pgPort) },
    encoding: 'utf8',
  });
  if (up.status !== 0) {
    throw new Error(`local-db up failed: ${up.stderr || up.stdout}`);
  }

  const dbEnv = {
    ...process.env,
    PV_STATE_DIR: dir,
    PV_DB_PORT: String(pgPort),
    PGHOST: resolve(dir, 'socket'),
    PGPORT: String(pgPort),
    PGDATABASE: 'pocketvegas',
    PGUSER: 'pv_admin',
  };

  const mig = spawnSync(binPath('pv-admin'), ['migrate'], {
    cwd: PRODUCT_ROOT,
    env: dbEnv,
    encoding: 'utf8',
  });
  if (mig.status !== 0) {
    throw new Error(`pv-admin migrate failed: ${mig.stderr || mig.stdout}`);
  }

  const connectDir = resolve(dir, 'connect');
  const buildMcpb = spawnSync(
    binPath('pocketvegas'),
    ['build-mcpb', connectDir, binPath('pocketvegas')],
    { cwd: PRODUCT_ROOT, encoding: 'utf8' },
  );
  if (buildMcpb.status !== 0) {
    throw new Error(`build-mcpb failed: ${buildMcpb.stderr || buildMcpb.stdout}`);
  }

  const emails: CapturedEmail[] = [];
  let mailServer: Server | null = null;
  let resendEndpoint = '';
  if (opts.withEmail) {
    const mailPort = await freePort();
    mailServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          to: string[];
          subject: string;
          text: string;
        };
        const match = /^http[^\s]+/m.exec(body.text);
        if (match && body.to[0]) {
          emails.push({
            to: body.to[0],
            subject: body.subject,
            text: body.text,
            url: new URL(match[0]),
          });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: randomUUID() }));
      });
    });
    await new Promise<void>((res) => mailServer!.listen(mailPort, '127.0.0.1', () => res()));
    resendEndpoint = `http://127.0.0.1:${mailPort}/emails`;
  }

  const apiEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PV_STATE_DIR: dir,
    PV_DB_PORT: String(pgPort),
    PGHOST: resolve(dir, 'socket'),
    PGPORT: String(pgPort),
    PGDATABASE: 'pocketvegas',
    PGUSER: 'pv_api',
    PV_BIND: '127.0.0.1',
    PV_PORT: String(apiPort),
    PV_ORIGIN: origin,
    PV_MODE: opts.mode ?? 'full',
    PV_WEB_DIR: resolve(PRODUCT_ROOT, '.local', 'web', 'assets'),
    PV_CONNECT_DIR: connectDir,
    PV_PASSWORD_HASH_CONCURRENCY: '2',
  };
  if (opts.requireInvite) {
    apiEnv.PV_REQUIRE_SIGNUP_INVITE = 'true';
  }
  if (opts.withEmail) {
    apiEnv.PV_RESEND_API_KEY = 're_test_key_1234567890';
    apiEnv.PV_EMAIL_FROM = 'accounts@example.invalid';
    apiEnv.PV_REQUIRE_EMAIL_VERIFICATION = 'true';
    apiEnv.PV_RESEND_ENDPOINT = resendEndpoint;
  }
  if (opts.decisionSeconds !== undefined) {
    apiEnv.PV_TEST_DECISION_SECONDS = String(opts.decisionSeconds);
  }
  if (opts.releaseSeconds !== undefined) {
    apiEnv.PV_TEST_RELEASE_SECONDS = String(opts.releaseSeconds);
  }

  let decisionProc: ChildProcess | null = null;
  if (opts.withDecisionWorker) {
    decisionProc = spawn(binPath('pv-room'), ['decision'], {
      cwd: PRODUCT_ROOT,
      env: {
        ...process.env,
        PV_STATE_DIR: dir,
        PV_DB_PORT: String(pgPort),
        PGHOST: resolve(dir, 'socket'),
        PGPORT: String(pgPort),
        PGDATABASE: 'pocketvegas',
        PGUSER: 'pv_decision',
      },
      stdio: ['ignore', 'ignore', 'ignore'],
    });
  }

  const apiProc = spawn(binPath('pv-api'), [], {
    cwd: PRODUCT_ROOT,
    env: apiEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let apiStderr = '';
  apiProc.stderr?.on('data', (d: Buffer) => {
    apiStderr += d.toString();
  });

  // Wait for /api/v1/notice to answer 200
  const deadline = Date.now() + 15000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${origin}/api/v1/notice`);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {
      // Wait for bind
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  if (!ready) {
    apiProc.kill();
    throw new Error(`pv-api failed to become ready on ${origin}: ${apiStderr}`);
  }

  const stop = async (): Promise<void> => {
    if (decisionProc && decisionProc.exitCode === null && !decisionProc.signalCode) {
      decisionProc.kill('SIGTERM');
      await new Promise<void>((res) => {
        decisionProc!.once('exit', () => res());
        setTimeout(() => {
          decisionProc?.kill('SIGKILL');
          res();
        }, 2000);
      });
    }
    if (apiProc.exitCode === null && !apiProc.signalCode) {
      apiProc.kill('SIGTERM');
      await new Promise<void>((res) => {
        apiProc.once('exit', () => res());
        setTimeout(() => {
          apiProc.kill('SIGKILL');
          res();
        }, 2000);
      });
    }
    if (mailServer) {
      await new Promise<void>((res) => mailServer!.close(() => res()));
    }
    spawnSync('python3', ['bin/local-db.py', 'stop'], {
      cwd: PRODUCT_ROOT,
      env: { ...process.env, PV_STATE_DIR: dir, PV_DB_PORT: String(pgPort) },
    });
    rmSync(dir, { recursive: true, force: true });
  };

  t.after(stop);
  return { dir, origin, pgPort, apiProc, emails, stop };
}

export function spawnPocketVegas(args: string[], env: NodeJS.ProcessEnv = {}): ChildProcess {
  return spawn(binPath('pocketvegas'), args, {
    cwd: PRODUCT_ROOT,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export async function linkConnectorDevice(
  origin: string,
  code: string,
  file: string,
): Promise<void> {
  const res = spawnSync(binPath('pocketvegas'), ['pair', origin], {
    cwd: PRODUCT_ROOT,
    env: { ...process.env, PV_AGENT_FILE: file },
    input: `${code}\n`,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(`pocketvegas pair failed: ${res.stderr || res.stdout}`);
  }
}

export function issueSignupInvite(stack: RunningStack): string {
  const res = spawnSync(binPath('pv-admin'), ['signup-invite', 'issue'], {
    cwd: PRODUCT_ROOT,
    env: {
      ...process.env,
      PV_PRINT_INVITE: '1',
      PV_STATE_DIR: stack.dir,
      PV_DB_PORT: String(stack.pgPort),
    },
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(`signup-invite failed: ${res.stderr || res.stdout}`);
  }
  const match = /([A-Za-z0-9_-]{43})/.exec(res.stdout);
  if (!match?.[1]) {
    throw new Error(`Could not parse invite code from: ${res.stdout}`);
  }
  return match[1];
}
