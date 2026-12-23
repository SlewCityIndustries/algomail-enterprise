// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { config } from './config.js';
import { pool } from './db.js';
import type { Domain } from './domains.js';
import { getValue, learnToken } from './settings.js';

/** The gateway's own DNS records, and per domain what to change in DNS and at the backend, with real values filled in. */
export const learnAddress = async (): Promise<string> => `learn+${await learnToken(pool)}@${config.host}`;

export async function gatewayRecords(): Promise<{ type: string; name: string; value: string; note: string }[]> {
  const ip = config.publicIp || 'YOUR.SERVER.IP';
  const portal = new URL(config.publicUrl).hostname;
  return [
    { type: 'A', name: config.host, value: ip, note: 'Never through a web proxy (Cloudflare: DNS only)' },
    { type: 'A', name: portal, value: ip, note: 'The portal and the payment pages' },
    { type: 'PTR', name: ip, value: config.host, note: 'Reverse DNS, set by the provider of the server' },
    { type: 'MX', name: config.host, value: `10 ${config.host}`, note: 'Brings bounces of notices back' },
    { type: 'TXT', name: config.host, value: 'v=spf1 a -all', note: 'Notices are sent from this name' },
    { type: 'TXT', name: `_dmarc.${config.host}`, value: 'v=DMARC1; p=reject', note: '' },
    { type: 'TXT', name: `${config.dkimSelector}._domainkey.${config.host}`, value: `v=DKIM1; k=rsa; p=${(await getValue<string>(pool, 'dkim_public')) ?? '(start the gateway first)'}`, note: 'Signs notices and ARC seals' },
  ];
}

export type BackendKind = 'microsoft365' | 'google' | 'other';
export const backendKind = (d: Pick<Domain, 'backend_hosts'>): BackendKind =>
  (/\.mail\.protection\.outlook\.com$|\.mx\.microsoft$/.test(d.backend_hosts[0] ?? '') ? 'microsoft365' : /\.google(mail)?\.com$/.test(d.backend_hosts[0] ?? '') ? 'google' : 'other');

export async function domainSetup(d: Domain): Promise<{ kind: BackendKind; mx: string; learnAddress: string; scripts: { prepare: string; lock: string } | null }> {
  const kind = backendKind(d);
  const learn = await learnAddress();
  const run = (stage: string) => `./scripts/Set-AlgoMailConnector.ps1 -Stage ${stage} -GatewayIP ${config.publicIp || 'YOUR.SERVER.IP'} -GatewayHost ${config.host}`;
  return {
    kind, learnAddress: learn, mx: `${d.name}.  MX  10 ${config.host}.`,
    scripts: kind !== 'microsoft365' ? null : { prepare: `${run('Prepare')} -LearnAddress '${learn}' -WhatIf`, lock: `${run('Lock')} -WhatIf` },
  };
}
