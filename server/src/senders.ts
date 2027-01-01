// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { one, pool, rows, tx, type Queryable, type Row } from './db.js';
import { like, paged } from './http/schemas.js';

/** Anybody can get an address at these, so allowing the whole domain lets nearly everybody in for free. */
const PUBLIC_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'msn.com', 'aol.com', 'icloud.com', 'me.com', 'mac.com', 'ymail.com', 'rocketmail.com', 'proton.me', 'protonmail.com', 'pm.me',
  'mail.com', 'email.com', 'zoho.com', 'zohomail.com', 'fastmail.com', 'hey.com', 'tutanota.com', 'tuta.io', 'tuta.com', 'web.de', 'freenet.de', 't-online.de',
  'orange.fr', 'wanadoo.fr', 'free.fr', 'sfr.fr', 'laposte.net', 'libero.it', 'virgilio.it', 'btinternet.com', 'sky.com', 'comcast.net', 'verizon.net', 'att.net',
  'sbcglobal.net', 'bellsouth.net', 'cox.net', 'charter.net', 'earthlink.net', 'rogers.com', 'shaw.ca', 'bigpond.com', 'uol.com.br', 'bol.com.br',
  'mail.ru', 'yandex.ru', 'yandex.com', 'ukr.net', 'qq.com', '163.com', '126.com', 'sina.com', 'naver.com', 'daum.net', 'rediffmail.com',
]);
export const isPublicMail = (domain: string): boolean =>
  PUBLIC_MAIL.has(domain) || /^(yahoo|hotmail|outlook|live|gmx)\.([a-z]{2,3}|com?\.[a-z]{2})$/.test(domain);

/** Accepted without anybody paying or stepping in. All other mail was stopped, or would have been in monitor mode. */
const FREE = ['allowlist', 'reply', 'correspondent', 'own-domain', 'role-address', 'unprotected'];

/** Records stay for a year by default, which is more than this choice needs. */
export const SENDER_DAYS = 90;

/**
 * Counts who wrote to each protected domain, for listSenders(). With millions of messages this takes a while, so the worker
 * does it in the background: every minute when it is quick, and otherwise so rarely that it runs 3 % of the time.
 */
export async function countSenders(now = false): Promise<void> {
  for (const d of await rows(pool, `SELECT d.id FROM domains d LEFT JOIN sender_count_runs r ON r.domain_id = d.id WHERE $1 OR r.next_at IS NULL OR r.next_at < now()`, [now])) {
    const plan = (q: Queryable, seconds: number, done: boolean) => q.query(
      `INSERT INTO sender_count_runs (domain_id, next_at, counted_at) SELECT id, now() + make_interval(secs => $2), CASE WHEN $3 THEN now() END FROM domains WHERE id = $1
       ON CONFLICT (domain_id) DO UPDATE SET next_at = excluded.next_at, counted_at = COALESCE(excluded.counted_at, sender_count_runs.counted_at)`, [d.id, seconds, done]);
    await plan(pool, 600, false);   // should this fail, it is not tried again at once
    const started = Date.now();
    await tx(async (c) => {
      await c.query(`SET LOCAL statement_timeout = '15min'`);
      await c.query(`SET LOCAL work_mem = '64MB'`);
      await c.query('CREATE TEMP TABLE fresh (LIKE sender_counts) ON COMMIT DROP');
      await c.query(
        `WITH pairs AS MATERIALIZED (
           SELECT split_part(from_addr, '@', 2) AS sender_domain, from_addr, rcpt_base, count(*) AS messages, count(*) FILTER (WHERE auth_ok) AS verified,
                  count(*) FILTER (WHERE status <> 'released' OR release_reason <> ALL($2)) AS stopped,
                  count(*) FILTER (WHERE status = 'blocked' OR reason LIKE 'Would have been blocked%') AS refused, max(received_at) AS last_at
             FROM messages WHERE domain_id = $1 AND source = 'smtp' AND from_addr <> '' AND received_at > now() - interval '${SENDER_DAYS} days' GROUP BY from_addr, rcpt_base),
         addresses AS MATERIALIZED (
           SELECT sender_domain, from_addr, sum(messages) AS messages, sum(verified) AS verified, sum(stopped) AS stopped, sum(refused) AS refused, count(*) AS recipients, max(last_at) AS last_at
             FROM pairs GROUP BY 1, 2),
         readers AS (SELECT sender_domain, count(*) AS recipients FROM (SELECT DISTINCT sender_domain, rcpt_base FROM pairs) p GROUP BY 1)
         INSERT INTO fresh (domain_id, sender_domain, address, messages, verified, stopped, refused, senders, recipients, examples, last_at)
         SELECT $1::uuid, sender_domain, from_addr, messages, verified, stopped, refused, 1, recipients, ARRAY[from_addr], last_at FROM addresses
         UNION ALL
         SELECT $1::uuid, sender_domain, '', sum(a.messages), sum(a.verified), sum(a.stopped), sum(a.refused), count(*), min(r.recipients), (array_agg(a.from_addr ORDER BY a.from_addr))[1:3], max(a.last_at)
           FROM addresses a JOIN readers r USING (sender_domain) GROUP BY 2`, [d.id, FREE]);
      // Most senders are the same as last time. Writing only the differences saves the disk a lot of work.
      await c.query('ANALYZE fresh');
      await c.query(`DELETE FROM sender_counts s WHERE domain_id = $1 AND NOT EXISTS (SELECT 1 FROM fresh f WHERE f.sender_domain = s.sender_domain AND f.address = s.address)`, [d.id]);
      const values = ['messages', 'verified', 'stopped', 'refused', 'senders', 'recipients', 'examples', 'last_at'];
      const all = (row: string) => `(${values.map((v) => `${row}.${v}`).join(', ')})`;
      await c.query(
        `INSERT INTO sender_counts SELECT f.* FROM fresh f LEFT JOIN sender_counts s ON s.domain_id = $1 AND s.sender_domain = f.sender_domain AND s.address = f.address
          WHERE s.domain_id IS NULL OR ${all('f')} IS DISTINCT FROM ${all('s')}
         ON CONFLICT (domain_id, sender_domain, address) DO UPDATE SET (${values.join(', ')}) = ${all('excluded')}`, [d.id]);
      await plan(c, Math.max(60, (Date.now() - started) / 1000 * 30), true);
    });
  }
}

/** open: no rule covers the sender yet. stopped: of those, the ones with mail that was, or would have been, held or refused. */
export type SenderFilter = 'open' | 'stopped' | 'all';

/**
 * Who wrote to one protected domain, to choose from before enforcing: the sender domains, or with "of" the addresses at
 * one of them. "rule" is the entry that decides for the whole row, in the order of rank() in lists.ts, and is always
 * up to date. Entries for single mailboxes do not count, nor do entries for single addresses when the row is a domain.
 */
export async function listSenders(q: Queryable, domainId: string, p: { show: SenderFilter; q: string; page: number; of?: string | undefined }): Promise<{ items: Row[]; more: boolean; days: number; counted_at: Date | null }> {
  // The inner ORDER BY lets PostgreSQL look up rules from the top of the list and stop when the page is full.
  const order = 's.stopped DESC, s.messages DESC, s.sender';
  const found = await paged(q,
    `WITH patterns AS MATERIALIZED (
       SELECT * FROM list_entries WHERE kind = 'pattern' AND mailbox_id IS NULL AND (domain_id IS NULL OR domain_id = $1)${p.of ? '' : ` AND left(like_value, 2) = '%@'`})
     SELECT s.*, r.rule FROM (
       SELECT * FROM (SELECT ${p.of ? 'address' : 'sender_domain'} AS sender, sender_domain AS domain, messages, senders, recipients, verified, stopped, refused, examples, last_at
                        FROM sender_counts WHERE domain_id = $1 AND ${p.of ? `address <> '' AND sender_domain = $4` : `address = '' AND $4::text IS NULL`}) s
        WHERE s.sender ILIKE $2 AND s.domain NOT IN (SELECT name FROM domains) AND ($3 <> 'stopped' OR s.stopped > 0) ORDER BY ${order}) s
     LEFT JOIN LATERAL (
       SELECT json_build_object('action', e.action, 'value', e.value, 'level', CASE WHEN e.domain_id IS NULL THEN 'organization' ELSE 'domain' END) AS rule
         FROM (
           -- Looked up by value, because lists can have thousands of entries: the address, its domain and every domain above it.
           SELECT * FROM list_entries l WHERE l.mailbox_id IS NULL AND (l.domain_id IS NULL OR l.domain_id = $1)
              AND l.value = ANY(ARRAY(SELECT array_to_string(d.parts[i:], '.') FROM (SELECT string_to_array(s.domain, '.') AS parts) d, generate_subscripts(d.parts, 1) i) || s.sender)
              AND ((l.kind = 'domain' AND (l.value = s.domain OR l.include_subdomains))${p.of ? ` OR (l.kind = 'address' AND l.value = s.sender)` : ''})
           UNION ALL
           SELECT * FROM patterns t WHERE ${p.of ? 's.sender' : `'x@' || s.domain`} LIKE t.like_value) e
        ORDER BY e.locked DESC, e.domain_id IS NULL, array_position(ARRAY['address', 'pattern', 'domain'], e.kind),
                 CASE e.kind WHEN 'domain' THEN length(e.value) END DESC, e.action = 'allow' LIMIT 1) r ON true
      WHERE $3 = 'all' OR r.rule IS NULL
      ORDER BY ${order}`,
    [domainId, like(p.q), p.show, p.of ?? null], p.page);
  const run = await one(q, 'SELECT counted_at FROM sender_count_runs WHERE domain_id = $1', [domainId]);
  return { ...found, items: found.items.map((i) => ({ ...i, public: !p.of && isPublicMail(i.domain) })), days: SENDER_DAYS, counted_at: run?.counted_at ?? null };
}
