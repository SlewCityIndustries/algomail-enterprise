// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { type Queryable, type Row } from './db.js';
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

/** open: no rule covers the sender yet. stopped: of those, the ones with mail that was, or would have been, held or refused. */
export type SenderFilter = 'open' | 'stopped' | 'all';

/**
 * Who wrote to one protected domain, to choose from before enforcing: the sender domains, or with "of" the addresses at
 * one of them. "rule" is the entry that decides for the whole row, in the order of rank() in lists.ts. Entries for single
 * mailboxes do not count, nor do entries for single addresses when the row is a domain.
 */
export async function listSenders(q: Queryable, domainId: string, p: { show: SenderFilter; q: string; page: number; of?: string | undefined }): Promise<{ items: Row[]; more: boolean }> {
  const key = p.of ? 'from_addr' : `split_part(from_addr, '@', 2)`;
  const covers = p.of
    ? `(e.kind = 'address' AND e.value = s.sender) OR (e.kind = 'pattern' AND s.sender LIKE e.like_value)`
    : `(e.kind = 'pattern' AND left(e.like_value, 2) = '%@' AND 'x@' || s.domain LIKE e.like_value)`;
  const found = await paged(q,
    `WITH seen AS (
       SELECT ${key} AS sender, split_part(min(from_addr), '@', 2) AS domain, count(*)::int AS messages, count(DISTINCT from_addr)::int AS senders,
              count(DISTINCT rcpt_base)::int AS recipients, count(*) FILTER (WHERE auth_ok)::int AS verified,
              count(*) FILTER (WHERE status <> 'released' OR release_reason <> ALL($2))::int AS stopped,
              count(*) FILTER (WHERE status = 'blocked' OR reason LIKE 'Would have been blocked%')::int AS refused,
              (array_agg(DISTINCT from_addr))[1:3] AS examples, max(received_at) AS last_at
         FROM messages WHERE domain_id = $1 AND source = 'smtp' AND from_addr <> '' AND ($5::text IS NULL OR split_part(from_addr, '@', 2) = $5) GROUP BY 1)
     SELECT s.*, r.rule FROM seen s LEFT JOIN LATERAL (
       SELECT json_build_object('action', e.action, 'value', e.value, 'level', CASE WHEN e.domain_id IS NULL THEN 'organization' ELSE 'domain' END) AS rule
         FROM list_entries e WHERE e.mailbox_id IS NULL AND (e.domain_id IS NULL OR e.domain_id = $1) AND (${covers} OR
           (e.kind = 'domain' AND (e.value = s.domain OR (e.include_subdomains AND right(s.domain, length(e.value) + 1) = '.' || e.value))))
        ORDER BY e.locked DESC, e.domain_id IS NULL, array_position(ARRAY['address', 'pattern', 'domain'], e.kind),
                 CASE e.kind WHEN 'domain' THEN length(e.value) END DESC, e.action = 'allow' LIMIT 1) r ON true
      WHERE s.sender ILIKE $3 AND s.domain NOT IN (SELECT name FROM domains)
        AND ($4 = 'all' OR (r.rule IS NULL AND ($4 = 'open' OR s.stopped > 0)))
      ORDER BY s.stopped DESC, s.messages DESC, s.sender`,
    [domainId, FREE, like(p.q), p.show, p.of ?? null], p.page);
  return { ...found, items: found.items.map((i) => ({ ...i, public: !p.of && isPublicMail(i.domain) })) };
}
