// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { audit, count, one, rows, type Queryable } from './db.js';
import { parseAddress, ROLE_ADDRESSES } from './address.js';
import { sha256 } from './crypto.js';
import { addCorrespondents, answersOurs, isCorrespondent } from './correspondents.js';
import { ensureMailbox, isContact, postageFor, type Postage, type Recipient } from './domains.js';
import { checkLists, levelOf } from './lists.js';
import { CHALLENGE_HEADER, headerFields, isAutomatic, isList, LOOP_HEADER, messageBody, type AuthResult, type ParsedMail } from './mime.js';
import { config } from './config.js';
import type { Settings } from './settings.js';
import type { SpamResult } from './spam.js';

/** One incoming message, checked, before anybody looked at who it is for. */
export interface Incoming {
  mail: ParsedMail; raw: Buffer; auth: AuthResult; spam: SpamResult; envFrom: string; clientIp: string;
}
export type ReleaseReason =
  | 'allowlist' | 'reply' | 'correspondent' | 'own-domain' | 'role-address' | 'unprotected' | 'monitor' | 'paid' | 'manual' | 'user';

export type Decision =
  | { action: 'relay'; reason: ReleaseReason; detail: string }
  | { action: 'block'; detail: string }
  | { action: 'hold'; detail: string; postage: Postage | null; challenge: string | null };

/** Message-IDs that this mail answers. A bounce carries the header of the returned message instead. */
export function answeredIds(m: Pick<Incoming, 'mail' | 'raw' | 'envFrom'>): string[] {
  const source = m.envFrom ? `${m.mail.header('in-reply-to')} ${m.mail.header('references')}`
    : (m.raw.subarray(0, 200_000).toString('latin1').match(/^(Message-ID|In-Reply-To|References):[^\r\n]*(\r?\n[ \t][^\r\n]*)*/gim) ?? []).join(' ');
  return [...new Set(source.match(/<[^<>\s]{3,500}>/g) ?? [])];
}

/**
 * The rules, in order. The first that applies decides. docs/LISTS.md explains them to administrators; keep both equal.
 */
export async function decide(q: Queryable, s: Settings, to: Recipient, m: Incoming): Promise<Decision> {
  const { mail, auth, spam } = m;
  if (headerFields(m.raw, LOOP_HEADER.toLowerCase()).some((v) => v.toLowerCase() === config.host)) {
    return { action: 'block', detail: 'Mail loop: the backend sends this message back to the gateway' };
  }
  const scope = { domainId: to.domain.id, mailboxId: to.mailbox?.id ?? null };
  const listed = await checkLists(q, scope, { from: mail.fromAddr, envelope: m.envFrom }, auth.ok);
  const naming = (e: NonNullable<typeof listed.entry>) => `${e.value} on the ${levelOf(e)} list`;
  if (listed.action === 'block') return { action: 'block', detail: `Blocked: ${naming(listed.entry!)}` };
  if (listed.action === 'allow') return { action: 'relay', reason: 'allowlist', detail: `Allowed: ${naming(listed.entry!)}` };
  if (to.open || ROLE_ADDRESSES.has(to.base)) return { action: 'relay', reason: 'role-address', detail: 'postmaster@ and abuse@ are always open' };

  // Bounces have no sender to verify. Knowing the Message-ID of our mail is what proves them.
  if ((auth.ok || !m.envFrom) && await answersOurs(q, answeredIds(m))) return { action: 'relay', reason: 'reply', detail: 'Answers mail you sent' };
  if (auth.ok && await isCorrespondent(q, scope.domainId, scope.mailboxId, mail.fromAddr)) return { action: 'relay', reason: 'correspondent', detail: 'You have written to this sender' };
  if (auth.ok && await one(q, 'SELECT 1 FROM domains WHERE name = $1', [mail.fromAddr.split('@')[1] ?? ''])) {
    return { action: 'relay', reason: 'own-domain', detail: 'Verified mail from your own domain, sent by an outside service' };
  }

  if (s.enforceDmarcReject && !auth.ok && auth.dmarc === 'fail' && auth.policy === 'reject') {
    return { action: 'block', detail: 'Failed DMARC, and the owner of the sender domain asks to reject such mail' };
  }
  if (spam.score >= s.spamBlockScore) return { action: 'block', detail: `Spam score ${spam.score}` };
  if (to.mailbox?.postage_mode === 'off') return { action: 'relay', reason: 'unprotected', detail: 'This address takes mail from everybody' };
  // Our payment requests send people here. Nobody can be asked to pay for asking why they have to pay.
  if (await isContact(q, to)) return { action: 'relay', reason: 'unprotected', detail: 'Contact address for senders who ask to be allowed' };

  // A challenge from another gateway that we cannot match to mail of ours: never ask for money for it, or two
  // gateways would each wait for the other to pay.
  if (mail.header(CHALLENGE_HEADER) && isAutomatic(mail)) {
    return { action: 'hold', detail: 'Payment request from another gateway that does not match any mail you sent', postage: null, challenge: 'payment request' };
  }
  const postage = postageFor(to.domain, to.mailbox);
  const payable = !!to.domain.pay_to_algorand && !!(postage.usdc || postage.algo);
  const blocker = payable ? await challengeBlocker(q, s, to, m) : 'payments are not set up';
  return {
    action: 'hold', postage: payable ? postage : null, challenge: blocker,
    detail: listed.unverified ? `${naming(listed.unverified)}, but the sender could not be verified` : 'Unknown sender',
  };
}

/**
 * Why no payment link may be mailed back, or null if it may. Answering forged or automated mail would make this
 * server send "backscatter" to innocent people, which gets servers blocklisted.
 */
export async function challengeBlocker(q: Queryable, s: Settings, to: Recipient, { mail, auth, envFrom }: Incoming): Promise<string | null> {
  if (!to.domain.challenge_enabled) return 'switched off for this domain';
  if (!auth.ok) return 'sender not verified';
  const from = parseAddress(mail.fromAddr);
  if (!envFrom || !from) return 'no sender to answer';
  if (from.domain === config.host) return 'our own notice';
  if (/^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounces?|notifications?)([+._-]|$)/.test(from.local)) return 'automated sender';
  if (isAutomatic(mail)) return 'automated message';
  if (isList(mail)) return 'mailing list';
  const n = (await one(q,
    `SELECT count(*) FILTER (WHERE from_addr = $1)::int AS sender, count(*) FILTER (WHERE received_at > now() - interval '1 hour')::int AS total
       FROM messages WHERE challenge = 'sent' AND received_at > now() - interval '1 day'`, [from.address]))!;
  return n.sender >= s.challengePerSenderPerDay ? 'daily limit for this sender' : n.total >= s.challengePerHour ? 'hourly limit of this gateway' : null;
}

/** What makes two deliveries the same message. Received fields differ on a retry; the rest does not. */
const fingerprint = (m: Incoming): Buffer => sha256(Buffer.concat([
  Buffer.from(JSON.stringify([m.mail.messageId, m.mail.fromAddr, m.mail.subject, m.mail.header('date'), m.envFrom])), sha256(messageBody(m.raw))]));

export interface NewMessage {
  source: 'smtp' | 'x402'; status: 'held' | 'settling' | 'blocked'; reason: string; contentId: string | null; days: number;
  envFrom: string; mail: Pick<ParsedMail, 'fromAddr' | 'fromName' | 'subject' | 'messageId'>; size: number; clientIp: string;
  spam: SpamResult; auth?: AuthResult; fingerprint?: Buffer; postage?: Postage | null; challenge?: string | null;
}
export async function insertMessage(q: Queryable, to: Recipient, m: NewMessage): Promise<string> {
  const { headers: _, ...auth } = m.auth ?? ({} as Partial<AuthResult>);
  return (await one(q,
    `INSERT INTO messages (domain_id, mailbox_id, content_id, source, status, reason, rcpt_addr, rcpt_base, env_from, from_addr, from_name, subject,
       header_msgid, size, client_ip, fingerprint, auth_ok, auth, spam_score, spam_reasons, postage_usdc, postage_algo, challenge, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23, now() + make_interval(days => $24)) RETURNING id`,
    [to.domain.id, to.mailbox?.id ?? null, m.contentId, m.source, m.status, m.reason, to.address, to.base, m.envFrom, m.mail.fromAddr, m.mail.fromName,
      m.mail.subject, m.mail.messageId, m.size, m.clientIp, m.fingerprint ?? null, m.auth?.ok ?? false, JSON.stringify(auth), m.spam.score,
      JSON.stringify(m.spam.reasons), m.postage?.usdc ?? null, m.postage?.algo ?? null, m.challenge ?? null, m.days]))!.id;
}
export const storeContent = async (q: Queryable, raw: Buffer, authHeaders = ''): Promise<string> =>
  (await one(q, 'INSERT INTO contents (raw, auth_headers) VALUES ($1,$2) RETURNING id', [raw, authHeaders]))!.id;

/** Accepted from anybody, so it says nothing about who the sender is. */
const OPEN_TO_ALL: ReleaseReason[] = ['role-address', 'unprotected'];
export interface Outcome {
  address: string; id: string | null; outcome: 'relay' | 'hold' | 'block' | 'duplicate'; detail: string;
  stranger: boolean;   // no list entry or earlier mail speaks for the sender, so the hourly limits apply
}
/**
 * Takes a message for all its recipients in one transaction: either everything is stored when the sender gets its
 * 250, or nothing is and the sender keeps the message and tries again.
 */
export async function acceptIncoming(q: Queryable, s: Settings, recipients: Recipient[], m: Incoming): Promise<Outcome[]> {
  const mark = fingerprint(m);
  // Two deliveries of the same message at the same moment must see each other.
  await q.query('SELECT pg_advisory_xact_lock($1)', [mark.readInt32BE(0)]);
  let content: string | null = null;
  const outcomes: Outcome[] = [];
  for (const to of recipients) {
    count(q, 'received');
    const again = await one(q,
      `SELECT id FROM messages WHERE fingerprint = $1 AND rcpt_addr = $2 AND status <> 'blocked' AND received_at > now() - interval '7 days' LIMIT 1`, [mark, to.address]);
    if (again) { outcomes.push({ address: to.address, id: again.id, outcome: 'duplicate', detail: 'Already here', stranger: false }); continue; }
    if (to.domain.recipient_check !== 'any') await ensureMailbox(q, to);

    let d = await decide(q, s, to, m);
    // Monitor mode never stands in the way of mail; it only writes down what would have happened. A loop is still a loop.
    if (to.domain.mode === 'monitor' && d.action !== 'relay' && !d.detail.startsWith('Mail loop')) {
      d = { action: 'relay', reason: 'monitor', detail: `Would have been ${d.action === 'block' ? 'blocked' : 'held'}: ${d.detail}` };
    }
    const blocked = d.action === 'block';
    // The sender is told about a refusal, so a very large blocked message is not worth keeping.
    if (!blocked || m.raw.length < 5_000_000) content ??= await storeContent(q, m.raw, m.auth.headers);
    const id = await insertMessage(q, to, {
      source: 'smtp', status: blocked ? 'blocked' : 'held', reason: d.detail, contentId: !blocked || m.raw.length < 5_000_000 ? content : null,
      days: blocked ? s.blockedDays : to.domain.hold_days, envFrom: m.envFrom, mail: m.mail, size: m.raw.length, clientIp: m.clientIp,
      spam: m.spam, auth: m.auth, fingerprint: mark, ...(d.action === 'hold' ? { postage: d.postage, challenge: d.challenge ?? 'sent' } : {}),
    });
    if (d.action === 'relay') await releaseMessage(q, id, d.reason);
    else count(q, blocked ? 'blocked' : 'held');
    if (d.action === 'hold' && !d.challenge) {
      await q.query(`INSERT INTO outbox (message_id, kind, rcpt) VALUES ($1, 'challenge', $2)`, [id, m.mail.fromAddr]);
      count(q, 'challenges');
    }
    outcomes.push({ address: to.address, id, outcome: d.action, detail: d.detail, stranger: d.action !== 'relay' || OPEN_TO_ALL.includes(d.reason) });
  }
  return outcomes;
}

/**
 * Sends a waiting message on its way, exactly once. The status check in the UPDATE lets only one caller through, and
 * the unique index on the outbox allows one relay job per message, so the watcher, the pay page and an impatient
 * administrator can all call this at the same time.
 */
export async function releaseMessage(q: Queryable, id: string, reason: ReleaseReason): Promise<boolean> {
  const m = await one(q,
    `UPDATE messages SET status = 'released', release_reason = $2, released_at = now(), expires_at = NULL
      WHERE id = $1 AND status IN ('held','settling','blocked','expired') AND content_id IS NOT NULL
     RETURNING id, domain_id, mailbox_id, rcpt_addr, from_addr, auth_ok, source`, [id, reason]);
  if (!m) return false;
  await q.query(`INSERT INTO outbox (message_id, kind, rcpt) VALUES ($1, 'relay', $2) ON CONFLICT DO NOTHING`, [m.id, m.rcpt_addr]);
  count(q, `released_${reason}`);
  if (reason === 'paid' && m.source === 'smtp' && m.auth_ok && m.from_addr
    && await one(q, 'SELECT 1 FROM domains WHERE id = $1 AND allow_after_payment', [m.domain_id])) {
    await addCorrespondents(q, m.domain_id, m.mailbox_id, [m.from_addr], 'paid');
  }
  return true;
}

/** After a list changed: held mail that is allowed now goes out, under the same rules as new mail. */
export async function releaseAllowed(q: Queryable, scope: { domainId: string | null; mailboxId: string | null }): Promise<number> {
  const held = await rows(q,
    `SELECT id, domain_id, mailbox_id, from_addr, env_from, auth_ok FROM messages WHERE status = 'held' AND source = 'smtp'
       AND ($1::uuid IS NULL OR domain_id = $1) AND ($2::uuid IS NULL OR mailbox_id = $2) ORDER BY received_at DESC LIMIT 5000`,
    [scope.domainId, scope.mailboxId]);
  let released = 0;
  for (const m of held) {
    const v = await checkLists(q, { domainId: m.domain_id, mailboxId: m.mailbox_id }, { from: m.from_addr, envelope: m.env_from }, m.auth_ok);
    if (v.action === 'allow' && await releaseMessage(q, m.id, 'allowlist')) released++;
  }
  return released;
}

/**
 * Periodic cleanup. Records stay for a while for the statistics; the content goes first. Everything happens in steps of
 * about a second that are each final, so a backlog of any size, after an outage or a shorter retention, is worked off
 * without running into the statement timeout, and a restart in the middle loses nothing.
 */
export async function cleanup(q: Queryable, s: Settings, goOn: () => boolean = () => true): Promise<void> {
  /** Repeats a statement whose last parameter is the size of a step. "done" tells from the result whether that was the last one. */
  const steps = async (run: (size: number) => Promise<{ done: boolean }>): Promise<void> => {
    for (let size = 500; goOn();) {
      const started = Date.now();
      try {
        if ((await run(size)).done) return;
      } catch (err) {
        if ((err as { code?: string }).code !== '57014' || size === 1) throw err;   // 57014: the statement timeout
        size = Math.max(1, Math.floor(size / 10));
        continue;
      }
      const ms = Date.now() - started;
      if (ms < 500) size = Math.min(10_000, size * 2); else if (ms > 2000) size = Math.max(1, Math.floor(size / 2));
    }
  };
  /**
   * Changes the rows that "where" finds. They are locked while they are looked up, which checks the condition again:
   * a payment that releases a message at this very moment must win. Rows somebody else works on wait for the next run.
   */
  const each = async (change: string, table: string, where: string, params: unknown[] = [], key = 'id'): Promise<number> => {
    let total = 0;
    await steps(async (size) => {
      const n = (await q.query(`${change} WHERE ${key} = ANY(ARRAY(SELECT ${key} FROM ${table} t WHERE ${where} LIMIT $${params.length + 1} FOR UPDATE SKIP LOCKED))`, [...params, size])).rowCount ?? 0;
      total += n;
      return { done: n < size };
    });
    return total;
  };
  const expired = await each(`UPDATE messages SET status = 'expired'`, 'messages', `status IN ('held','blocked') AND expires_at < now()`);
  if (expired) await audit(q, 'system', 'messages.expired', '', { count: expired });
  // Expired content is kept one more week, so a payment that arrives late still delivers the message. Content that
  // the backend has not taken is kept until an administrator has dealt with it, or for 90 days.
  const drop = `UPDATE messages SET content_id = NULL`;
  await each(drop, 'messages', `content_id IS NOT NULL AND status IN ('expired','deleted') AND (status = 'deleted' OR expires_at < now() - interval '7 days')`);
  await each(drop, 'messages', `content_id IS NOT NULL AND status = 'released' AND released_at < now() - make_interval(days => $1)
    AND (released_at < now() - interval '90 days' OR EXISTS (SELECT 1 FROM outbox o WHERE o.message_id = t.id AND o.kind = 'relay' AND o.status = 'sent'))`, [s.releasedDays]);
  await each('DELETE FROM messages', 'messages', `received_at < now() - make_interval(days => $1) AND status NOT IN ('held','settling')`, [s.recordDays]);
  // Content without a message. This walks through all of it once, oldest first, and remembers where it is. Deleting takes as
  // long as the content is large, so a step also ends after 100 MB.
  let at = '-infinity', id = '00000000-0000-0000-0000-000000000000';
  await steps(async (size) => {
    const r = await one(q,
      `WITH page AS MATERIALIZED (
         SELECT id, created_at, CASE WHEN NOT EXISTS (SELECT 1 FROM messages m WHERE m.content_id = c.id) THEN octet_length(raw) END AS orphaned
           FROM contents c WHERE created_at < now() - interval '1 hour' AND (created_at, id) > ($1::timestamptz, $2::uuid) ORDER BY created_at, id LIMIT $3),
       step AS MATERIALIZED (SELECT * FROM (
         SELECT *, sum(orphaned) OVER (ORDER BY created_at, id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS before FROM page) p WHERE COALESCE(before, 0) < 100000000),
       gone AS (DELETE FROM contents WHERE id = ANY(ARRAY(SELECT id FROM step WHERE orphaned IS NOT NULL)))
       SELECT created_at::text AS at, id, (SELECT count(*)::int FROM step) AS n FROM step ORDER BY created_at DESC, id DESC LIMIT 1`, [at, id, size]);
    if (!r) return { done: true };
    ({ at, id } = r as { at: string; id: string });
    return { done: false };
  });
  await each('DELETE FROM outbox', 'outbox', `message_id IS NULL AND created_at < now() - interval '30 days'`);
  await each('DELETE FROM sent_refs', 'sent_refs', `at < now() - interval '180 days'`, [], 'ref');
  await q.query(`DELETE FROM recipient_checks WHERE checked_at < now() - interval '30 days'`);
  for (const table of ['sessions', 'admin_invites', 'login_links']) await q.query(`DELETE FROM ${table} WHERE expires_at < now()`);
}
