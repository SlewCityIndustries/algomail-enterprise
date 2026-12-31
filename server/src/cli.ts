// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { parseArgs } from 'node:util';
import { audit, closeDb, migrate, one, pool, tx, waitForDb } from './db.js';
import { inviteAdmin, putAdmin } from './accounts.js';
import { parseAddress, parseDomain, HOST } from './address.js';
import { gatewayRecords, domainSetup } from './setup.js';
import type { Domain } from './domains.js';

const USAGE = `Commands:
  create-admin <email>                         Creates an administrator, or makes a new password link (also removes the second factor)
  add-domain <domain> --backend host[,host]    Protects a domain, in monitor mode   [--port 25] [--tls verify|require|opportunistic]
             [--algorand ADDRESS] [--usdc 0.05] [--algo 0.3]
  domains                                      Lists the protected domains
  dns                                          Prints the gateway's DNS records
  setup <domain>                               Prints what to change for a domain`;

const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  backend: { type: 'string' }, port: { type: 'string', default: '25' }, tls: { type: 'string', default: 'verify' },
  algorand: { type: 'string', default: '' }, usdc: { type: 'string' }, algo: { type: 'string' },
} });
const [command, name = ''] = positionals;
const fail = (message: string): never => { console.error(message); process.exit(2); };

await waitForDb();
await migrate();
if (command === 'create-admin') {
  const email = parseAddress(name)?.address ?? fail('Give the email address of the administrator.');
  const link = await tx(async (c) => {
    const id = await putAdmin(c, email);
    await audit(c, 'cli', 'admin.invited', email);
    return inviteAdmin(c, id);
  });
  console.log(`Administrator: ${email}\nOpen this link within 3 days to choose a password:\n\n  ${link}\n`);
} else if (command === 'add-domain') {
  const domain = parseDomain(name) ?? fail('Give a domain name, such as example.com.');
  const hosts = (values.backend ?? '').toLowerCase().split(',').map((h) => h.trim()).filter(Boolean);
  if (!hosts.length || !hosts.every((h) => HOST.test(h))) fail('--backend needs one or more host names, separated by commas.');
  if (values.algorand && !(await import('algosdk')).default.isValidAddress(values.algorand)) fail('--algorand is not a valid Algorand address.');
  await pool.query(
    `INSERT INTO domains (name, backend_hosts, backend_port, backend_tls, pay_to_algorand, postage_usdc, postage_algo) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [domain, hosts, Number(values.port), values.tls, values.algorand, values.usdc ?? null, values.algo ?? null]);
  await audit(pool, 'cli', 'domain.added', domain);
  console.log(`${domain} is protected, in monitor mode. Next: test the backend in the portal, then see "setup ${domain}".`);
} else if (command === 'domains') {
  for (const d of (await pool.query('SELECT name FROM domains WHERE active ORDER BY name')).rows) console.log(d.name);
} else if (command === 'dns') {
  for (const r of await gatewayRecords()) console.log(`${r.type.padEnd(4)} ${r.name}\n     ${r.value}${r.note ? `\n     (${r.note})` : ''}\n`);
} else if (command === 'setup') {
  const d = (await one(pool, 'SELECT * FROM domains WHERE name = $1', [name.toLowerCase()])) as unknown as Domain | undefined ?? fail(`${name} is not protected here.`);
  const s = await domainSetup(d);
  console.log(`MX record, when everything else is ready:\n  ${s.mx}\n\nAddress for copies of outgoing mail (keep it secret):\n  ${s.learnAddress}\n${s.scripts ? `\nMicrosoft 365, in PowerShell (remove -WhatIf to apply):\n  Before the MX change:     ${s.scripts.prepare}\n  A day after the MX change: ${s.scripts.lock}\n` : ''}`);
} else fail(USAGE);
await closeDb();
