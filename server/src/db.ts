// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import pg from 'pg';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { log } from './log.js';

export const pool = new pg.Pool({ ...config.db, max: 10, statement_timeout: 30_000 });
pool.on('error', (err) => log.error({ err }, 'idle database connection failed'));

export type Queryable = { query: pg.Pool['query'] };
export type Row = Record<string, any>;

export async function rows<T extends Row = Row>(q: Queryable, sql: string, params: unknown[] = []): Promise<T[]> {
  return (await q.query(sql, params)).rows as T[];
}
export async function one<T extends Row = Row>(q: Queryable, sql: string, params: unknown[] = []): Promise<T | undefined> {
  return (await rows<T>(q, sql, params))[0];
}

export async function tx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const counted: string[] = [];
    uncommitted.set(client, counted);
    const result = await fn(client);
    await client.query('COMMIT');
    for (const key of counted) add(key);
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    uncommitted.delete(client);
    client.release();
  }
}

/** Applies migrations/*.sql in order, each once. The lock lets api and mailer start together. */
export async function migrate(dir = process.env.MIGRATIONS_DIR ?? 'migrations'): Promise<void> {
  await tx(async (c) => {
    await c.query('SET LOCAL statement_timeout = 0');   // an index on a large table takes its time
    await c.query('SELECT pg_advisory_xact_lock(7305402)');
    await c.query('CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, at timestamptz DEFAULT now())');
    const done = new Set((await rows(c, 'SELECT name FROM migrations')).map((r) => r.name));
    for (const name of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(name)) continue;
      log.info({ name }, 'applying migration');
      await c.query(readFileSync(path.join(dir, name), 'utf8'));
      await c.query('INSERT INTO migrations (name) VALUES ($1)', [name]);
    }
  });
}

export async function waitForDb(): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      if (i >= 30) throw err;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/**
 * Statistics. Every message counts, so writing them in the message's own transaction would make all messages, on all
 * gateways, wait in line for the same row. They are added up here and written once a second instead; a crash loses
 * that second of statistics, never mail. What is counted in a transaction counts only if it commits.
 */
const uncommitted = new WeakMap<object, string[]>();
let counts = new Map<string, number>();
let countTimer: NodeJS.Timeout | undefined;
export function count(q: Queryable, key: string): void {
  const inTransaction = uncommitted.get(q);
  if (inTransaction) inTransaction.push(key); else add(key);
}
function add(key: string, n = 1): void {
  counts.set(key, (counts.get(key) ?? 0) + n);
  countTimer ??= setTimeout(() => { flushCounts().catch((err) => log.error({ err }, 'could not write the statistics')); }, 1000).unref();
}
export async function flushCounts(): Promise<void> {
  clearTimeout(countTimer);
  countTimer = undefined;
  if (!counts.size) return;
  // Always in the same order, so that two processes cannot block each other.
  const batch = [...counts].sort(([a], [b]) => (a < b ? -1 : 1));
  counts = new Map();
  try {
    await pool.query(
      `INSERT INTO counters (key, n) SELECT * FROM unnest($1::text[], $2::bigint[])
       ON CONFLICT (day, key) DO UPDATE SET n = counters.n + excluded.n`, [batch.map(([key]) => key), batch.map(([, n]) => n)]);
  } catch (err) {
    for (const [key, n] of batch) add(key, n);
    throw err;
  }
}
/** For a clean exit. */
export async function closeDb(): Promise<void> {
  await flushCounts().catch((err) => log.error({ err }, 'could not write the statistics'));
  await pool.end();
}

export async function audit(
  q: Queryable, actor: string, action: string, target = '', detail: object = {}, ip?: string,
): Promise<void> {
  await q.query('INSERT INTO audit_log (actor, action, target, detail, ip) VALUES ($1,$2,$3,$4,$5)',
    [actor, action, target, JSON.stringify(detail), ip ?? null]);
}
