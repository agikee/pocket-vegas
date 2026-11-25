import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { fingerprint } from '../contract.mts';
import { RequestError, requireThat } from '../protocol.mts';

export interface Identity {
  actor: string;
  person: string;
  ownerSession?: boolean;
}

export type Authenticate = (authorization: string | undefined) => Promise<Identity>;

export function oidcIdentity(env = process.env, testKey?: JWTVerifyGetKey): Authenticate {
  const issuer = env.POCKETVEGAS_ISSUER;
  const audience = env.POCKETVEGAS_AUDIENCE;
  const ownerClient = env.POCKETVEGAS_OWNER_CLIENT;
  const scope = env.POCKETVEGAS_SCOPE;
  const clients = new Set(env.POCKETVEGAS_CLIENTS?.split(',').map(id => id.trim()).filter(Boolean));
  if (!issuer || !audience || !scope || clients.size === 0) throw new Error('Configure issuer, audience, scope and allowed app clients');
  requireThat(new URL(issuer).protocol === 'https:', 500, 'invalid_issuer_configuration');
  const jwks = testKey ?? createRemoteJWKSet(new URL(issuer.replace(/\/$/, '') + '/.well-known/jwks.json'));

  return async authorization => {
    const token = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1];
    requireThat(token, 401, 'credential_required');
    let payload;
    try {
      ({ payload } = await jwtVerify(token, jwks, {
        issuer, audience, algorithms: ['RS256'], requiredClaims: ['sub', 'exp', 'iat'],
      }));
    } catch {
      throw new RequestError(401, 'invalid_credential');
    }
    const app = payload.client_id;
    requireThat(payload.token_use === 'access' && typeof app === 'string' && clients.has(app) &&
      typeof payload.sub === 'string' && payload.sub.length > 0 &&
      typeof payload.scope === 'string' && payload.scope.split(' ').includes(scope), 401, 'invalid_credential');
    return {
      ownerSession: Boolean(ownerClient && app === ownerClient),
      actor: fingerprint(JSON.stringify([issuer, payload.sub, app])),
      person: fingerprint(JSON.stringify([issuer, payload.sub])),
    };
  };
}
