// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { one, type Queryable } from './db.js';
import { baseLocal, parseAddress } from './address.js';

export interface Domain {
  id: string; name: string; active: boolean; mode: 'monitor' | 'enforce';
  backend_hosts: string[]; backend_port: number; backend_tls: 'verify' | 'require' | 'opportunistic'; backend_user: string; backend_password: string;
  recipient_check: 'probe' | 'list' | 'any'; pay_to_algorand: string; postage_usdc: string | null; postage_algo: string | null;
  challenge_enabled: boolean; challenge_note: string; contact_address: string; hold_days: number; learn_scope: 'domain' | 'user'; allow_after_payment: boolean;
  users_can_release: boolean; users_can_set_postage: boolean; digest_enabled: boolean;
}
export interface Mailbox {
  id: string; domain_id: string; local_part: string; display_name: string; active: boolean;
  postage_mode: 'inherit' | 'custom' | 'off'; postage_usdc: string | null; postage_algo: string | null; digest: boolean; entra_oid: string | null;
}
export interface Recipient {
  address: string; base: string; domain: Domain; mailbox: Mailbox | null;
  /** Mail to postmaster@ or abuse@ the gateway itself: never held. */
  open?: boolean;
}

export const findDomain = (q: Queryable, name: string): Promise<Domain | undefined> =>
  one(q, 'SELECT * FROM domains WHERE name = $1 AND active', [name]) as Promise<Domain | undefined>;

/** The protected domain and, if we know it, the mailbox behind an address. Says nothing about whether the backend has it. */
export async function findRecipient(q: Queryable, address: string): Promise<Recipient | null> {
  const a = parseAddress(address);
  const domain = a && await findDomain(q, a.domain);
  if (!a || !domain) return null;
  const base = baseLocal(a.local);
  // An address that contains a plus sign itself wins over the tag reading.
  const mailbox = await one(q,
    'SELECT * FROM mailboxes WHERE domain_id = $1 AND local_part = ANY($2) ORDER BY local_part = $3 DESC LIMIT 1',
    [domain.id, [a.local, base], a.local]) as unknown as Mailbox | undefined;
  return { address: a.address, base: mailbox?.local_part ?? base, domain, mailbox: mailbox ?? null };
}

/** Whether a protected domain names this address in its payment requests, for senders who ask to be allowed. */
export const isContact = async (q: Queryable, r: Recipient): Promise<boolean> =>
  !!await one(q, 'SELECT 1 FROM domains WHERE active AND contact_address = ANY($1)', [[r.address, `${r.base}@${r.domain.name}`]]);

/** Creates the mailbox row for a confirmed address, and hands it the messages that arrived before the row existed. */
export async function ensureMailbox(q: Queryable, r: Recipient, source: 'manual' | 'import' | 'discovered' = 'discovered'): Promise<Mailbox> {
  if (r.mailbox) return r.mailbox;
  const row = await one(q,
    `INSERT INTO mailboxes (domain_id, local_part, source) VALUES ($1,$2,$3) ON CONFLICT (domain_id, local_part) DO NOTHING RETURNING *`,
    [r.domain.id, r.base, source]);
  if (row) await q.query('UPDATE messages SET mailbox_id = $1 WHERE domain_id = $2 AND rcpt_base = $3 AND mailbox_id IS NULL', [row.id, r.domain.id, r.base]);
  r.mailbox = (row ?? await one(q, 'SELECT * FROM mailboxes WHERE domain_id = $1 AND local_part = $2', [r.domain.id, r.base])) as unknown as Mailbox;
  return r.mailbox;
}

export interface Postage { usdc: string | null; algo: string | null }
/**
 * What a stranger pays to write to this recipient. A user's own postage replaces the domain's as a whole: with only
 * one of the two set, the other is not offered. Otherwise a sender could always pick the cheaper leftover.
 */
export function postageFor(d: Pick<Domain, 'postage_usdc' | 'postage_algo'>, m: Pick<Mailbox, 'postage_mode' | 'postage_usdc' | 'postage_algo'> | null): Postage {
  return m?.postage_mode === 'custom' ? { usdc: m.postage_usdc, algo: m.postage_algo } : { usdc: d.postage_usdc, algo: d.postage_algo };
}
