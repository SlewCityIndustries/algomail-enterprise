// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { createTransport } from 'nodemailer';
import { config } from './config.js';
import { audit, count, one, pool, rows, type Row } from './db.js';
import { bounceAddress, signId } from './crypto.js';
import { relay, RelayError } from './backend.js';
import { findRecipient, type Domain } from './domains.js';
import { buildRelay, CHALLENGE_HEADER, compose, signDkim, type Dkim } from './mime.js';
import { adminInviteMail, bounceMail, challengeMail, digestMail, loginMail, type Mail } from './templates.js';
import { quotesFor } from './payments.js';
import { mailMemory, SMALL_MESSAGE } from './memory.js';
import { getSettings } from './settings.js';
import { log } from './log.js';

/**
 * The durable queue. Relays go straight to the backend's smart host, so "sent" means that the backend said 250.
 * Notices for people outside go to our own Postfix, which finds their server and keeps trying for a while.
 */
let postfix: ReturnType<typeof createTransport> | null = null;
const toPostfix = () => (postfix ??= createTransport({
  host: config.postfix.host, port: config.postfix.port, secure: false, ignoreTLS: true, name: 'worker',
  connectionTimeout: 10_000, socketTimeout: 120_000,
}));

/** Minutes to wait after each failed attempt; the last value repeats until the time is up. */
const BACKOFF = [1, 2, 5, 10, 15, 30, 60];
const GIVE_UP_HOURS = { relay: 120, login: 1, challenge: 48, bounce: 48, digest: 12, admin_invite: 48 } as Record<string, number>;

type Job = Row & { id: string; kind: string; rcpt: string; message_id: string | null; size: number };
interface Parcel { raw: Buffer; envFrom: string }

async function build(job: Job, dkim: Dkim): Promise<Parcel | null> {
  const notice = async (mail: Mail, o: { inReplyTo?: string | undefined; headers?: Record<string, string>; from?: string } = {}): Promise<Parcel> => {
    const raw = await compose({
      from: { name: config.siteName, address: `${o.from ?? 'postage'}@${config.host}` }, to: job.rcpt, ...mail, inReplyTo: o.inReplyTo,
      headers: { 'Auto-Submitted': 'auto-generated', 'X-Auto-Response-Suppress': 'All', ...o.headers },
    });
    // Not the empty envelope sender: some relays (Amazon SES) refuse it. Mail to the bounce address is only noted, so no loops.
    return { raw: await signDkim(raw, dkim), envFrom: bounceAddress(job.id) };
  };
  if (job.kind === 'login') return notice(loginMail(job.data));
  if (job.kind === 'admin_invite') return notice(adminInviteMail(job.data));
  if (job.kind === 'digest') return notice(digestMail(job.data));

  const m = await one(pool,
    `SELECT m.*, d.hold_days, d.challenge_note, d.contact_address, c.auth_headers ${job.kind === 'relay' ? ', c.raw' : ''}
       FROM messages m JOIN domains d ON d.id = m.domain_id LEFT JOIN contents c ON c.id = m.content_id WHERE m.id = $1`, [job.message_id]);
  if (!m) return null;
  if (job.kind === 'relay') {
    // The original envelope sender stays, so that bounces and Enhanced Filtering see what they would without us.
    return m.raw ? { raw: buildRelay(m.raw, { authHeaders: m.auth_headers, status: m.release_reason, score: String(m.spam_score) }), envFrom: m.env_from } : null;
  }
  if (job.kind === 'bounce') {
    return notice(bounceMail({ rcptAddr: m.rcpt_addr, subject: m.subject, receivedAt: m.received_at, reason: job.data.reason }),
      { from: 'mailer-daemon', inReplyTo: m.header_msgid ?? undefined, headers: { 'Auto-Submitted': 'auto-replied' } });
  }
  if (m.status !== 'held') return null;   // paid or allowed before the challenge went out
  const quotes = await quotesFor(pool, await getSettings(pool), m.id);
  if (!quotes.length) return null;
  // Its domain may have been removed or switched off since; then mail to it would be refused.
  const contact = (await findRecipient(pool, m.contact_address))?.address ?? '';
  return notice(challengeMail({
    rcptAddr: m.rcpt_addr, subject: m.subject, quotes, holdDays: m.hold_days, note: m.challenge_note, contact, link: `${config.publicUrl}/pay/${signId('pay', m.id)}`,
  }), { inReplyTo: m.header_msgid ?? undefined, headers: { 'Auto-Submitted': 'auto-replied', Precedence: 'bulk', [CHALLENGE_HEADER]: '1' } });
}

/** Mail for protected domains goes to their smart host whatever it is; asking the public MX would lead back here. */
async function send(job: Job, p: Parcel): Promise<string> {
  const own: Domain | undefined = job.message_id && job.kind === 'relay'
    ? await one(pool, 'SELECT d.* FROM messages m JOIN domains d ON d.id = m.domain_id WHERE m.id = $1', [job.message_id]) as unknown as Domain
    : (await findRecipient(pool, job.rcpt))?.domain;
  if (own) return relay(own, { from: p.envFrom, to: job.rcpt }, p.raw);
  return (await toPostfix().sendMail({ envelope: { from: p.envFrom, to: [job.rcpt] }, raw: p.raw })).response;
}

async function run(job: Job, dkim: Dkim): Promise<void> {
  const large = job.kind === 'relay' && job.size > SMALL_MESSAGE;
  const lease = large ? await mailMemory.take(job.size, 5 * 60_000) : null;
  if (large && !lease) {   // others are slow today; not this message's fault, so not an attempt
    await pool.query(`UPDATE outbox SET attempts = attempts - 1, next_attempt_at = now() WHERE id = $1`, [job.id]);
    return;
  }
  try { await handOver(job, dkim); } finally { lease?.release(); }
}
async function handOver(job: Job, dkim: Dkim): Promise<void> {
  try {
    const parcel = await build(job, dkim);
    if (!parcel) {
      await pool.query(`UPDATE outbox SET status = 'failed', last_error = 'No longer needed, or the content is gone' WHERE id = $1`, [job.id]);
      return;
    }
    const response = await send(job, parcel);
    await pool.query(`UPDATE outbox SET status = 'sent', sent_at = now(), last_error = NULL, response = $2, data = data - 'link' WHERE id = $1`, [job.id, response.slice(0, 500)]);
    if (job.kind === 'relay') count(pool, 'relayed');
    log.info({ job: job.id, kind: job.kind, message: job.message_id, response }, 'handed over');
  } catch (err) {
    const e = err as Error & { responseCode?: number };
    const permanent = err instanceof RelayError ? err.permanent : (e.responseCode ?? 0) >= 500;
    const late = Date.now() - new Date(job.queued_at).getTime() > (GIVE_UP_HOURS[job.kind] ?? 48) * 3600_000;
    const giveUp = permanent || late;
    const text = String(e.message).slice(0, 500);
    await pool.query(`UPDATE outbox SET status = $2, last_error = $3, next_attempt_at = now() + make_interval(mins => $4) WHERE id = $1`,
      [job.id, giveUp ? 'failed' : 'queued', text, BACKOFF[Math.min(job.attempts, BACKOFF.length) - 1] ?? 60]);
    log[giveUp ? 'error' : 'warn']({ err, job: job.id, kind: job.kind, giveUp }, 'could not hand over mail');
    if (giveUp && job.kind === 'relay') await relayFailed(job, text);
  }
}

/** The backend refused for good. The message stays here for the administrator; a verified sender is told. */
async function relayFailed(job: Job, reason: string): Promise<void> {
  await audit(pool, 'system', 'relay.failed', job.message_id ?? '', { rcpt: job.rcpt, reason });
  count(pool, 'relay_failed');
  const m = await one(pool, `SELECT env_from, auth_ok, from_addr, source FROM messages WHERE id = $1`, [job.message_id]);
  const to = m?.source === 'x402' ? m.from_addr : m?.auth_ok ? m.env_from : '';
  if (to) await pool.query(`INSERT INTO outbox (message_id, kind, rcpt, data) VALUES ($1,'bounce',$2,$3) ON CONFLICT DO NOTHING`, [job.message_id, to, JSON.stringify({ reason })]);
}

/**
 * Takes due jobs and works on them side by side. SKIP LOCKED lets several workers share the queue. A job is given
 * out for 15 minutes; if a worker dies in the middle, the job comes back after that. If it died between the
 * backend's 250 and our note of it, the backend gets the message again with the same Message-ID.
 */
export async function runOutbox(dkim: Dkim, max = 20): Promise<number> {
  const jobs = await rows<Job>(pool,
    `UPDATE outbox SET attempts = attempts + 1, next_attempt_at = now() + interval '15 minutes' WHERE id IN (
       SELECT id FROM outbox WHERE status = 'queued' AND next_attempt_at <= now() ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
     RETURNING *, COALESCE((SELECT size FROM messages m WHERE m.id = outbox.message_id), 0) AS size`, [max]);
  await Promise.all(jobs.map((job) => run(job, dkim)));
  return jobs.length;
}
