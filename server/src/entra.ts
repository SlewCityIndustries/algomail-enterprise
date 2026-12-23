// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { createRemoteJWKSet, errors, jwtVerify } from 'jose';
import type { EntraConfig } from './config.js';

export interface EntraUser {
  /** The object ID: never changes and is never given to somebody else. */
  oid: string;
  /** The sign-in name. Can change and be reassigned, so it is no proof of anything. */
  username: string;
}
export class BadToken extends Error {}

/**
 * Checks access tokens that Entra ID issued for the add-in: signature, issuer, audience, time, permission and kind of
 * user. Throws BadToken for a token that is not good, and other errors when Microsoft's keys cannot be fetched.
 */
export function entraVerifier(c: EntraConfig): (token: string) => Promise<EntraUser> {
  // Keeps the keys in memory, and fetches them again for an unknown one, but at most every 30 seconds.
  const keys = createRemoteJWKSet(new URL(c.keysUrl));
  return async (token) => {
    const { payload: p } = await jwtVerify(token, keys, {
      algorithms: ['RS256'], issuer: `https://login.microsoftonline.com/${c.tenantId}/v2.0`, audience: c.clientId,
      requiredClaims: ['exp', 'nbf', 'oid', 'tid', 'scp'], clockTolerance: 60,
    }).catch((err) => {
      const ours = err instanceof errors.JOSEError && !(err instanceof errors.JWKSTimeout || err instanceof errors.JWKSInvalid || err.code === 'ERR_JOSE_GENERIC');
      throw ours ? new BadToken(err.message, { cause: err }) : err;
    });
    const demand = (ok: boolean, what: string) => { if (!ok) throw new BadToken(what); };
    demand(p.tid === c.tenantId, 'wrong tenant');
    // Only the add-in itself: another app of the company could have been given the same permission.
    demand(p.azp === c.clientId, 'issued to another app');
    // Programs without a user have "roles" instead of "scp".
    demand(typeof p.scp === 'string' && p.scp.split(' ').includes('access_as_user'), 'permission missing');
    // Guests sign in at another organization, which "idp" names.
    demand(p.idp === undefined || (typeof p.idp === 'string' && p.idp.includes(c.tenantId)), 'guest account');
    demand(typeof p.oid === 'string' && /^[0-9a-f-]{36}$/i.test(p.oid), 'no object ID');
    return { oid: (p.oid as string).toLowerCase(), username: typeof p.preferred_username === 'string' ? p.preferred_username : '' };
  };
}
