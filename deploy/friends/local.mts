// Local development entry point. Staging continues to use its configured OIDC issuer.
import { generateKeyPairSync, createPublicKey, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createLocalJWKSet, importPKCS8, SignJWT } from 'jose';
import pg from 'pg';
import { fingerprint, opaqueId } from '../../pocketvegas/contract.mts';
import { owners } from '../../pocketvegas/agents/calendars.mts';
import { hostedClient } from '../../pocketvegas/hosted/client.mts';
import { assertDatabaseRole } from '../../pocketvegas/hosted/database.mts';
import { oidcIdentity } from '../../pocketvegas/hosted/identity.mts';
import { hostedServer } from '../../pocketvegas/hosted/service.mts';
import { requireThat } from '../../pocketvegas/protocol.mts';
import { verifyFriends } from './verify.mts';

const state = fileURLToPath(new URL('../../.pocketvegas/friends-backend/', import.meta.url));
const privateFile = join(state, 'local-signing.pem');
const publicFile = join(state, 'local-public.jwk');
const origin = 'http://127.0.0.1:4330';
const issuer = 'https://identity.pocketvegas.invalid';
const audience = 'pocketvegas-local-friends';
const ownerApp = 'local-owner';
const scope = 'pocketvegas/use';

async function initializeKey() {
  // The bootstrapper serializes initializations. Publish a complete key before starting the service.
  let key: string;
  try {
    key = await readFile(privateFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    await writeFile(privateFile + '.new', key, { mode: 0o600 });
    await rename(privateFile + '.new', privateFile);
  }
  await writeFile(publicFile, JSON.stringify(createPublicKey(key).export({ format: 'jwk' })), { mode: 0o600 });
}

function localClient(subject: string) {
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(subject)) throw new Error('Use a lowercase development account name.');
  return hostedClient(origin, origin, async () => {
    const key = await importPKCS8(await readFile(privateFile, 'utf8'), 'RS256');
    return new SignJWT({ client_id: ownerApp, token_use: 'access', scope })
      .setProtectedHeader({ alg: 'RS256' }).setIssuer(issuer).setAudience(audience).setSubject(subject)
      .setJti(randomUUID()).setIssuedAt().setExpirationTime('5m').sign(key);
  });
}

async function serve() {
  const key = JSON.parse(await readFile(publicFile, 'utf8'));
  const authenticate = oidcIdentity({
    POCKETVEGAS_ISSUER: issuer, POCKETVEGAS_AUDIENCE: audience, POCKETVEGAS_SCOPE: scope,
    POCKETVEGAS_CLIENTS: ownerApp, POCKETVEGAS_OWNER_CLIENT: ownerApp,
  }, createLocalJWKSet({ keys: [key] }));
  const pool = new pg.Pool({ host: join(state, 'socket'), port: 5432, user: 'pv_friends_local', database: 'pocketvegas',
    connectionTimeoutMillis: 3000, statement_timeout: 5000 });
  pool.on('error', () => console.error('Local database connection interrupted'));
  await assertDatabaseRole(pool, 'pv_intake');
  const sources = new Map<string, keyof typeof owners>();
  for (const owner of ['maya', 'alex'] as const) {
    for (const account of [owner, 'check-' + owner]) sources.set(fingerprint(JSON.stringify([issuer, account])), owner);
  }
  const server = hostedServer('intake', pool, authenticate, async (code, month, access) => {
    const { rows } = await pool.query<{ person: string }>('SELECT person FROM pocketvegas.friend_accounts WHERE code=$1', [code]);
    const owner = rows[0] && sources.get(rows[0].person);
    requireThat(owner, 503, 'calendar_unconnected');
    return owners[owner].events.filter(event => event.date.startsWith(month + '-')).map(event => ({
      date: event.date, time: event.start + ' – ' + event.end, title: access === 'titles' ? event.title : '',
    }));
  });
  server.listen(4330, '127.0.0.1');
  const stop = () => server.close(() => { void pool.end(); });
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

async function cli(args: string[]) {
  const [subject, action, code, value] = args;
  if (!subject || !action) throw new Error('Usage: npm run friends -- ACCOUNT signup | consent | withdraw-openai | list | request CODE | accept CODE | share CODE LEVEL | calendar CODE YYYY-MM | remove CODE');
  const client = localClient(subject);
  if (args.length === 2 && action === 'signup') {
    const policy = await client.openaiNotice();
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const reply = (await prompt.question(policy.notice + '\nAgree to OpenAI processing? [yes/no] ')).trim().toLowerCase();
      if (reply !== 'yes' && reply !== 'no') throw new Error('Enter yes or no to finish signup.');
      await client.connect({ openaiConsent: reply === 'yes' ? policy.version : null });
      return client.openaiConsent();
    } finally {
      prompt.close();
    }
  }
  if (args.length === 2 && action === 'consent') return client.openaiConsent();
  if (args.length === 2 && action === 'withdraw-openai') return client.withdrawOpenAI();
  if (action === 'list' && args.length === 2) {
    await client.connect();
    return client.friends();
  }
  if (!code || !opaqueId.test(code)) throw new Error('Use the friend code printed by the other account’s list command.');
  const friend = client.friend(code);
  if (args.length === 3 && (action === 'request' || action === 'accept' || action === 'remove')) return friend[action]();
  if (args.length === 4 && action === 'share' && (value === 'private' || value === 'busy' || value === 'titles')) return friend.share(value);
  if (args.length === 4 && action === 'calendar' && value) return friend.calendar(value);
  throw new Error('Choose list, request, accept, share, calendar or remove. Sharing levels are private, busy and titles.');
}

try {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'init') await initializeKey();
  else if (mode === 'serve') await serve();
  else if (mode === 'verify') await verifyFriends(localClient);
  else if (mode === 'cli') console.log(JSON.stringify(await cli(args), null, 2));
  else throw new Error('Unknown local backend command.');
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Local Friends command failed');
  process.exitCode = 1;
}
