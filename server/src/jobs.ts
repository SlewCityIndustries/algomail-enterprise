// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { hostname } from 'node:os';
import { one, pool, rows } from './db.js';
import { config } from './config.js';
import { getSettings, getValue, putValue } from './settings.js';
import { log } from './log.js';

/** Runs a job on only one worker at a time, however many there are. The lock dies with its connection. */
export async function alone(name: string, job: () => Promise<unknown>): Promise<void> {
  const client = await pool.connect();
  try {
    const got = (await client.query('SELECT pg_try_advisory_lock(7305403, hashtext($1)) AS ok', [name])).rows[0].ok;
    if (!got) return;
    try { await job(); } finally { await client.query('SELECT pg_advisory_unlock(7305403, hashtext($1))', [name]); }
  } finally {
    client.release();
  }
}
export async function beat(name: string, error: string | null = null): Promise<void> {
  await pool.query('INSERT INTO heartbeats (name, error) VALUES ($1,$2) ON CONFLICT (name) DO UPDATE SET at = now(), error = $2', [name, error]);
}

/** Once a day each user with new held mail gets a list of it. Senders who cannot be challenged would wait unseen otherwise. */
export async function sendDigests(): Promise<void> {
  const due = await rows(pool,
    `SELECT b.id, b.local_part || '@' || d.name AS address, COALESCE(b.digest_at, now() - interval '1 day') AS since
       FROM mailboxes b JOIN domains d ON d.id = b.domain_id
      WHERE d.active AND d.digest_enabled AND d.mode = 'enforce' AND b.active AND b.digest AND (b.digest_at IS NULL OR b.digest_at < now() - interval '23 hours')
        AND EXISTS (SELECT 1 FROM messages m WHERE m.mailbox_id = b.id AND m.status = 'held' AND m.received_at > COALESCE(b.digest_at, now() - interval '1 day')
                      AND m.received_at < now() - interval '1 hour')
      LIMIT 500`);
  for (const b of due) {
    const held = await rows(pool,
      `SELECT from_addr, subject, reason, count(*) OVER ()::int AS n FROM messages WHERE mailbox_id = $1 AND status = 'held' AND received_at > $2 ORDER BY received_at DESC LIMIT 25`, [b.id, b.since]);
    if (!held.length) continue;
    await pool.query('UPDATE mailboxes SET digest_at = now() WHERE id = $1', [b.id]);
    await pool.query(`INSERT INTO outbox (kind, rcpt, data) VALUES ('digest', $1, $2)`, [b.address, JSON.stringify({
      address: b.address, items: held.map((h) => ({ from: h.from_addr || '(unknown sender)', subject: h.subject, reason: h.reason })), more: held[0]!.n - held.length,
    })]);
  }
}

export interface Problem { key: string; text: string }
/** What an administrator should look at now. Shown in the portal, exported as a metric, and posted to the webhook. */
export async function findProblems(): Promise<Problem[]> {
  const problems: Problem[] = [];
  for (const r of await rows(pool,
    `SELECT split_part(rcpt, '@', 2) AS domain, count(*)::int AS n, max(last_error) AS error FROM outbox
      WHERE kind = 'relay' AND status = 'queued' AND attempts >= 3 GROUP BY 1`)) {
    problems.push({ key: `relay:${r.domain}`, text: `${r.n} accepted ${r.n === 1 ? 'email' : 'emails'} for ${r.domain} cannot be handed to the backend: ${r.error ?? 'no answer'}` });
  }
  const failed = await one(pool, `SELECT count(*)::int AS n FROM outbox WHERE kind = 'relay' AND status = 'failed' AND next_attempt_at > now() - interval '1 day'`);
  if (failed!.n) problems.push({ key: 'refused', text: `The backend refused ${failed!.n} ${failed!.n === 1 ? 'email' : 'emails'} for good in the last day` });
  for (const h of await rows(pool, `SELECT name, at, error FROM heartbeats WHERE name LIKE 'job:%' AND at > now() - interval '7 days'
      AND (error IS NOT NULL OR at < now() - CASE name WHEN 'job:cleanup' THEN interval '3 hours' WHEN 'job:senders' THEN interval '3 hours' WHEN 'job:digest' THEN interval '1 hour' ELSE interval '10 minutes' END)`)) {
    problems.push({ key: h.name, text: h.error ? `The background job "${h.name.slice(4)}" fails: ${h.error}` : `The background job "${h.name.slice(4)}" has not run since ${h.at.toISOString()}` });
  }
  for (const d of await rows(pool, `SELECT name FROM domains WHERE active AND mode = 'enforce' AND (pay_to_algorand = '' OR (postage_usdc IS NULL AND postage_algo IS NULL))`)) {
    problems.push({ key: `payments:${d.name}`, text: `${d.name} has no payment address or no postage, so unknown senders are held without a payment link` });
  }
  const s = await getSettings(pool);
  if (!s.postmasterAddress) problems.push({ key: 'postmaster', text: `Nobody reads mail to postmaster@${config.host}. Set the postmaster address in the settings` });
  return problems;
}

/** Tells the webhook about new and solved problems, once each. */
export async function alert(): Promise<void> {
  const { alertWebhookUrl } = await getSettings(pool);
  if (!alertWebhookUrl) return;
  const now = await findProblems();
  const before = (await getValue<Problem[]>(pool, 'alerts')) ?? [];
  const events = [
    ...now.filter((p) => !before.some((b) => b.key === p.key)).map((p) => ({ status: 'firing', ...p })),
    ...before.filter((b) => !now.some((p) => p.key === b.key)).map((p) => ({ status: 'resolved', ...p })),
  ];
  if (!events.length) return;
  const res = await fetch(alertWebhookUrl, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000), redirect: 'error',
    // "text" makes the same body work with Slack and Teams style webhooks.
    body: JSON.stringify({ gateway: config.host, node: hostname(), text: events.map((e) => `[${e.status}] ${e.text}`).join('\n'), events }),
  });
  if (!res.ok) throw new Error(`The alert webhook answered HTTP ${res.status}`);
  await putValue(pool, 'alerts', now);
  log.info({ events: events.length }, 'alerts posted');
}
