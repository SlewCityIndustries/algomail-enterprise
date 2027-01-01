// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { hostname } from 'node:os';
import { loadDkimKey } from './config.js';
import { closeDb, migrate, pool, waitForDb } from './db.js';
import { alert, alone, beat, sendDigests } from './jobs.js';
import { log } from './log.js';
import { cleanup } from './messages.js';
import { runOutbox } from './outbox.js';
import { reconcileX402, watchPayments } from './payments.js';
import { countSenders } from './senders.js';
import { getSettings } from './settings.js';

/** The sending process: relays to the backends, writes notices, watches the chain. Run as many as you like. */
const dkim = { key: loadDkimKey() };
await waitForDb();
await migrate();

let stopping = false;
const timers = new Set<NodeJS.Timeout>();
const running = new Set<Promise<unknown>>();
/** Runs a job again and again, never overlapping itself. A failure is recorded and does not stop the next run. */
function every(name: string, seconds: number, job: () => Promise<unknown>): void {
  let noted = 0, failing = false;
  const run = async () => {
    const started = Date.now();
    let error: string | null = null, again = false;
    try { again = (await job()) === true; } catch (err) { error = String((err as Error).message).slice(0, 300); log.error({ err, job: name }, 'background job failed'); }
    if (error || failing || started - noted > 60_000) { noted = started; failing = !!error; await beat(`job:${name}`, error).catch(() => {}); }
    if (stopping) return;
    const timer = setTimeout(() => { timers.delete(timer); go(); }, again ? 0 : Math.max(250, seconds * 1000 - (Date.now() - started)));
    timers.add(timer);
  };
  const go = () => { const p = run().finally(() => running.delete(p)); running.add(p); };
  go();
}
every('outbox', 1, async () => (await runOutbox(dkim)) >= 20);
// Algorand is final in about 3 seconds. The pay page books its own payments at once; this is for all other wallets.
every('payments', 4, () => alone('payments', watchPayments));
every('x402', 15, () => alone('x402', reconcileX402));
every('digest', 900, () => alone('digest', sendDigests));
every('alerts', 60, () => alone('alerts', alert));
every('cleanup', 3600, () => alone('cleanup', async () => cleanup(pool, await getSettings(pool), () => !stopping)));
every('senders', 30, () => alone('senders', countSenders));
every('heartbeat', 60, () => beat(`worker:${hostname()}`));
log.info('worker is running');

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    stopping = true;
    timers.forEach(clearTimeout);
    // Let a delivery in progress finish, so that its result is written down.
    void Promise.allSettled([...running]).then(closeDb).then(() => process.exit(0));
    setTimeout(() => process.exit(0), 25_000).unref();
  });
}
