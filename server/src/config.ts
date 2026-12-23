// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { readFileSync } from 'node:fs';

/** Reads NAME, or the file named by NAME_FILE (how Docker secrets arrive). */
function env(name: string, fallback?: string): string {
  const file = process.env[`${name}_FILE`];
  const value = file ? readFileSync(file, 'utf8').trim() : process.env[name];
  if (value !== undefined && value !== '') return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing setting ${name} (or ${name}_FILE)`);
}

const host = env('GATEWAY_HOST').toLowerCase();

export interface EntraConfig { tenantId: string; clientId: string; keysUrl: string; origins: string[]; autoLink: boolean }
/** Sign-in for the Outlook add-in. Off unless set; half set is a mistake that must not pass silently. */
function readEntra(): EntraConfig | null {
  const tenantId = env('ENTRA_TENANT_ID', '').toLowerCase(), clientId = env('ENTRA_CLIENT_ID', '').toLowerCase();
  const origins = env('ADDIN_ORIGINS', '').split(/[\s,]+/).filter(Boolean);
  if (!tenantId && !clientId && !origins.length) return null;
  const guid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  // A GUID, not "common" or "organizations": those would let every Microsoft customer in.
  if (!guid.test(tenantId) || !guid.test(clientId)) throw new Error('ENTRA_TENANT_ID and ENTRA_CLIENT_ID must both be GUIDs');
  if (!origins.length || !origins.every((o) => URL.canParse(o) && new URL(o).origin === o && o.startsWith('https://'))) {
    throw new Error('ADDIN_ORIGINS must list the addresses of the add-in, such as https://outlook.example.com, without a path');
  }
  return { tenantId, clientId, origins, keysUrl: `https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`, autoLink: env('ENTRA_AUTO_LINK', 'off') === 'on' };
}

export const config = {
  /**
   * The gateway's own name. Other servers connect to it, notices are sent from it (postage@<host>), and it is the
   * d= domain of the DKIM signatures and ARC seals. The protected domains' own SPF and DKIM are never touched.
   */
  host,
  siteName: env('SITE_NAME', 'AlgoMail Enterprise'),
  publicUrl: env('PUBLIC_URL').replace(/\/+$/, ''),
  /** Shown in the setup instructions, for connectors that trust the gateway by address. */
  publicIp: env('PUBLIC_IP', ''),
  db: {
    host: env('DB_HOST', 'db'),
    port: Number(env('DB_PORT', '5432')),
    database: env('DB_NAME', 'algomail'),
    user: env('DB_USER', 'algomail'),
    password: env('DB_PASSWORD'),
    ...(env('DB_SSL', 'off') === 'on' ? { ssl: { rejectUnauthorized: true } } : {}),
  },
  /** Signs links and bounce addresses and encrypts stored passwords. Changing it voids links already sent. */
  appSecret: env('APP_SECRET'),
  httpPort: Number(env('HTTP_PORT', '3000')),
  metricsPort: Number(env('METRICS_PORT', '9100')),
  filterPort: Number(env('FILTER_PORT', '2525')),
  policyPort: Number(env('POLICY_PORT', '10040')),
  /** Our own Postfix, for mail to the internet: challenges and bounces. */
  postfix: { host: env('POSTFIX_HOST', 'postfix'), port: Number(env('POSTFIX_PORT', '10025')) },
  dkimSelector: env('DKIM_SELECTOR', 'gw1'),
  maxMessageBytes: Number(env('MAX_MESSAGE_BYTES', String(36 * 1024 * 1024))),
  logLevel: env('LOG_LEVEL', 'info'),
  entra: readEntra(),
};
if (config.appSecret.length < 32) throw new Error('APP_SECRET must have at least 32 characters');

/** Only gateway and worker get this secret; the API process, which faces the web, has no access to it. */
export const loadDkimKey = (): string => env('DKIM_PRIVATE_KEY');

/** Optional client certificate shown to backends that identify the gateway by certificate. */
export function loadRelayCert(): { cert: string; key: string } | null {
  const cert = env('RELAY_CLIENT_CERT', '');
  const key = env('RELAY_CLIENT_KEY', '');
  return cert && key ? { cert, key } : null;
}
