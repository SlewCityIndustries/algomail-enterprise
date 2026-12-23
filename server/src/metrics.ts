// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { createServer, type Server } from 'node:http';
import { pool, rows, one } from './db.js';
import { findProblems } from './jobs.js';
import { log } from './log.js';

/** Prometheus text format, on a port of its own that the web proxy does not reach. */
export async function renderMetrics(): Promise<string> {
  const out: string[] = [];
  const metric = (name: string, type: string, help: string, values: [string, number | string][]) =>
    out.push(`# HELP algomail_${name} ${help}`, `# TYPE algomail_${name} ${type}`, ...values.map(([labels, v]) => `algomail_${name}${labels} ${v}`));
  const esc = (v: string) => v.replace(/[\\"\n]/g, '_');
  metric('events_total', 'counter', 'Events since installation.', (await rows(pool, 'SELECT key, sum(n)::text AS n FROM counters GROUP BY key ORDER BY key')).map((r) => [`{event="${esc(r.key)}"}`, r.n]));
  metric('messages', 'gauge', 'Messages waiting, by status.', (await rows(pool, `SELECT status, count(*)::int AS n FROM messages WHERE status IN ('held','settling') GROUP BY status`)).map((r) => [`{status="${r.status}"}`, r.n]));
  const queue = await rows(pool, `SELECT kind, count(*)::int AS n, COALESCE(extract(epoch FROM now() - min(queued_at)), 0)::int AS age FROM outbox WHERE status = 'queued' GROUP BY kind`);
  metric('outbox_queued', 'gauge', 'Jobs waiting to be handed over.', queue.map((r) => [`{kind="${r.kind}"}`, r.n]));
  metric('outbox_oldest_seconds', 'gauge', 'Age of the oldest waiting job.', queue.map((r) => [`{kind="${r.kind}"}`, r.age]));
  metric('heartbeat_age_seconds', 'gauge', 'Time since each process or job last reported.', (await rows(pool, `SELECT name, extract(epoch FROM now() - at)::int AS age FROM heartbeats WHERE at > now() - interval '1 day'`)).map((r) => [`{name="${esc(r.name)}"}`, r.age]));
  metric('problems', 'gauge', 'Conditions that need an administrator.', [['', (await findProblems()).length]]);
  return `${out.join('\n')}\n`;
}

export function createMetricsServer(): Server {
  return createServer((req, res) => {
    const answer = (status: number, body: string) => { res.writeHead(status, { 'content-type': 'text/plain; version=0.0.4' }); res.end(body); };
    if (req.url === '/metrics') renderMetrics().then((t) => answer(200, t), (err) => { log.error({ err }, 'metrics failed'); answer(500, 'failed\n'); });
    else if (req.url === '/healthz') one(pool, 'SELECT 1 AS ok').then(() => answer(200, 'ok\n'), () => answer(503, 'no database\n'));
    else answer(404, 'not found\n');
  });
}
