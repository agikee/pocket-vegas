import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';

export type CalendarOwner = 'MAYA' | 'ALEX';
export type DesktopOAuthClient = { clientId: string; clientSecret: string };
type Grant = DesktopOAuthClient & { calendarId: string; refreshToken: string };

export const calendarScope = 'https://www.googleapis.com/auth/calendar.readonly';
const tokenUrl = 'https://oauth2.googleapis.com/token';
const grantDir = new URL('../../.pocketvegas/google-calendar/', import.meta.url);

export function calendarIdFor(owner: CalendarOwner): string {
  const id = process.env[`POCKETVEGAS_${owner}_CALENDAR_ID`]?.trim().toLowerCase();
  if (!id || !/^[a-z0-9.]+@gmail\.com$/.test(id)) {
    throw new Error(`Set POCKETVEGAS_${owner}_CALENDAR_ID to the test Gmail address.`);
  }
  return id;
}

function isToken(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 8192 && /^[A-Za-z0-9._~+/-]+=*$/.test(value);
}

export async function loadDesktopOAuthClient(path: string): Promise<DesktopOAuthClient> {
  try {
    const { installed } = JSON.parse(await readFile(path, 'utf8'));
    if (typeof installed?.client_id !== 'string' ||
        !/^[\w-]+\.apps\.googleusercontent\.com$/.test(installed.client_id) ||
        !isToken(installed.client_secret)) throw new Error();
    return { clientId: installed.client_id, clientSecret: installed.client_secret };
  } catch {
    throw new Error('Supply the downloaded Google Desktop OAuth client JSON file.');
  }
}

function grantFile(owner: CalendarOwner) {
  return new URL(`${owner.toLowerCase()}.json`, grantDir);
}

export async function readGoogleGrant(owner: CalendarOwner, calendarId: string): Promise<Grant | null> {
  let raw;
  try {
    raw = await readFile(grantFile(owner), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Could not read ${owner}’s local Google authorization.`);
  }
  try {
    const grant = JSON.parse(raw) as Grant;
    if (grant.calendarId !== calendarId || typeof grant.clientId !== 'string' ||
        !/^[\w-]+\.apps\.googleusercontent\.com$/.test(grant.clientId) ||
        !isToken(grant.clientSecret) || !isToken(grant.refreshToken)) throw new Error();
    return grant;
  } catch {
    throw new Error(`Reauthorize ${owner} for the configured primary Google Calendar.`);
  }
}

export async function saveGoogleGrant(owner: CalendarOwner, grant: Grant): Promise<void> {
  await mkdir(grantDir, { recursive: true, mode: 0o700 });
  const stage = new URL(`.${randomUUID()}.tmp`, grantDir);
  try {
    await writeFile(stage, JSON.stringify(grant) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(stage, grantFile(owner));
  } catch {
    throw new Error(`Could not save ${owner}’s local Google authorization.`);
  } finally {
    await unlink(stage).catch(() => {});
  }
}

type TokenResponse = {
  access_token?: unknown;
  refresh_token?: unknown;
  refresh_token_expires_in?: unknown;
  scope?: unknown;
};

async function requestTokens(
  client: DesktopOAuthClient,
  params: Record<string, string>,
  request: typeof fetch,
): Promise<TokenResponse & { access_token: string }> {
  const response = await request(tokenUrl, {
    method: 'POST',
    redirect: 'error',
    body: new URLSearchParams({ ...params, client_id: client.clientId, client_secret: client.clientSecret }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('Google declined the OAuth token request.');
  const tokens = await response.json().catch(() => null) as TokenResponse | null;
  if (!isToken(tokens?.access_token)) throw new Error('Google did not return a usable access token.');
  if (tokens.scope !== undefined && tokens.scope !== calendarScope) throw new Error('The Google grant must be Calendar read-only.');
  return { ...tokens, access_token: tokens.access_token };
}

export async function exchangeGoogleCode(
  client: DesktopOAuthClient,
  code: string,
  verifier: string,
  redirectUri: string,
  request: typeof fetch = fetch,
): Promise<{ accessToken: string; refreshToken: string }> {
  const tokens = await requestTokens(client, {
    grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri,
  }, request);
  if (!isToken(tokens.refresh_token)) throw new Error('Google did not grant offline Calendar access.');
  if (tokens.refresh_token_expires_in !== undefined) {
    throw new Error('Google granted time-limited access. Authorize again for ongoing access.');
  }
  return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token };
}

export async function refreshGoogleAccess(grant: Grant, request: typeof fetch = fetch): Promise<string> {
  const tokens = await requestTokens(grant, { grant_type: 'refresh_token', refresh_token: grant.refreshToken }, request);
  return tokens.access_token;
}
