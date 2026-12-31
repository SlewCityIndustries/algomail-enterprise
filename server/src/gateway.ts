// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { createPublicKey } from 'node:crypto';
import { hostname } from 'node:os';
import { config, loadDkimKey } from './config.js';
import { closeDb, migrate, pool, waitForDb } from './db.js';
import { beat } from './jobs.js';
import { log } from './log.js';
import { createPolicyServer } from './policy.js';
import { learnToken, putValue } from './settings.js';
import { createFilterServer } from './smtp-in.js';

/** The receiving process: answers Postfix about recipients, checks messages and stores them. Holds no state of its own. */
const dkim = { key: loadDkimKey() };
await waitForDb();
await migrate();
await learnToken(pool);
// The API shows this in the DNS instructions; it never sees the private key.
await putValue(pool, 'dkim_public', (createPublicKey(dkim.key).export({ type: 'spki', format: 'der' }) as Buffer).toString('base64'));

const filter = createFilterServer(dkim);
filter.on('error', (err) => log.error({ err }, 'filter listener error'));
filter.listen(config.filterPort, '0.0.0.0');
const policy = createPolicyServer().listen(config.policyPort, '0.0.0.0');
const report = () => void beat(`gateway:${hostname()}`).catch((err) => log.error({ err }, 'heartbeat failed'));
report();
const timer = setInterval(report, 60_000);
log.info('gateway is running');

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    clearInterval(timer);
    policy.close();
    filter.close(() => void closeDb().then(() => process.exit(0)));
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
