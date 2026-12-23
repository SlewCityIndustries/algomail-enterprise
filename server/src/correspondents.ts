// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { one, rows, type Queryable } from './db.js';
import { sha256 } from './crypto.js';

/** People the company has written to, and the traces of that mail. Both make answers free. */
export type Source = 'sent' | 'import' | 'paid';

/** Remembers addresses; returns how many are new. */
export async function addCorrespondents(q: Queryable, domainId: string, mailboxId: string | null, addresses: string[], source: Source): Promise<number> {
  if (!addresses.length) return 0;
  const added = await rows(q,
    `INSERT INTO correspondents (domain_id, mailbox_id, address, source) SELECT $1, $2, a, $4 FROM unnest($3::text[]) a
     ON CONFLICT (domain_id, mailbox_id, address) DO UPDATE SET last_at = now() RETURNING (xmax = 0) AS new`,
    [domainId, mailboxId, [...new Set(addresses)], source]);
  return added.filter((r) => r.new).length;
}
export async function isCorrespondent(q: Queryable, domainId: string, mailboxId: string | null, address: string): Promise<boolean> {
  return !!address && !!(await one(q,
    'SELECT 1 FROM correspondents WHERE address = $3 AND domain_id = $1 AND (mailbox_id IS NULL OR mailbox_id = $2) LIMIT 1',
    [domainId, mailboxId, address]));
}

const refHash = (messageId: string): Buffer => sha256(messageId.trim().replace(/^<|>$/g, ''));
export async function addSentRef(q: Queryable, messageId: string | null): Promise<void> {
  if (messageId) await q.query('INSERT INTO sent_refs (ref) VALUES ($1) ON CONFLICT DO NOTHING', [refHash(messageId)]);
}
/** Whether any of these Message-IDs belongs to mail the company sent. Only somebody who received that mail knows it. */
export async function answersOurs(q: Queryable, messageIds: string[]): Promise<boolean> {
  if (!messageIds.length) return false;
  return !!(await one(q, `SELECT 1 FROM sent_refs WHERE ref = ANY($1) AND at > now() - interval '180 days' LIMIT 1`, [messageIds.slice(0, 50).map(refHash)]));
}
