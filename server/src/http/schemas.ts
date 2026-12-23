// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { z } from 'zod';
import { rows, type Queryable, type Row } from '../db.js';
import { plainText, parseMail } from '../mime.js';
import { one } from '../db.js';

/** Shapes shared by the administrator and the user routes. */
export const amount = z.union([z.string(), z.number()]).transform((v) => String(v).trim())
  .refine((v) => /^\d{1,9}(\.\d{1,6})?$/.test(v) && Number(v) > 0, 'must be an amount above 0 with up to 6 decimals');
/** Empty means "not offered". */
export const optionalAmount = z.union([z.null(), z.literal('').transform(() => null), amount]);

export const paging = z.object({ page: z.coerce.number().int().min(1).max(10_000).default(1), q: z.string().trim().max(200).default('') });
export const PAGE = 50;
export async function paged(q: Queryable, sql: string, params: unknown[], page: number): Promise<{ items: Row[]; more: boolean }> {
  const found = await rows(q, `${sql} LIMIT ${PAGE + 1} OFFSET ${(page - 1) * PAGE}`, params);
  return { items: found.slice(0, PAGE), more: found.length > PAGE };
}
/** Search text for ILIKE, with its wildcards taken literally. */
export const like = (q: string): string => `%${q.replace(/[\\%_]/g, '\\$&')}%`;

export const entryBody = z.object({
  action: z.enum(['allow', 'block']), pattern: z.string().trim().min(1).max(254), subdomains: z.boolean().default(false),
  note: z.string().trim().max(300).default(''),
});
export const mailboxPostage = z.object({ postageMode: z.enum(['inherit', 'custom', 'off']), postageUsdc: optionalAmount.default(null), postageAlgo: optionalAmount.default(null) })
  .refine((b) => b.postageMode !== 'custom' || b.postageUsdc || b.postageAlgo, { message: 'needs at least one amount', path: ['postageUsdc'] })
  .transform((b) => (b.postageMode === 'custom' ? b : { ...b, postageUsdc: null, postageAlgo: null }));

export const MESSAGE_COLUMNS = `m.id, m.source, m.status, m.reason, m.release_reason, m.rcpt_addr, m.from_addr, m.from_name, m.env_from, m.subject, m.size, m.client_ip,
  m.auth_ok, m.auth, m.spam_score, m.spam_reasons, m.postage_usdc, m.postage_algo, m.challenge, m.received_at, m.expires_at, m.released_at, m.content_id IS NOT NULL AS has_content,
  (SELECT json_build_object('status', o.status, 'error', o.last_error, 'response', o.response, 'attempts', o.attempts, 'next', o.next_attempt_at) FROM outbox o WHERE o.message_id = m.id AND o.kind = 'relay') AS relay`;

/** The text of a message, for its recipient only. */
export async function preview(q: Queryable, messageId: string): Promise<{ text: string; attachments: { name: string; size: number }[] } | null> {
  const c = await one(q, 'SELECT c.raw FROM messages m JOIN contents c ON c.id = m.content_id WHERE m.id = $1', [messageId]);
  if (!c) return null;
  const mail = await parseMail(c.raw);
  return { text: plainText(mail, 20_000), attachments: mail.attachments.map(({ name, size }) => ({ name, size })) };
}
