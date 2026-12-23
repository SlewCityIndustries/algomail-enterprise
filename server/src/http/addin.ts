// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { entraToken, HttpError, limit } from './app.js';
import type { EntraConfig } from '../config.js';
import { audit, one, pool, rows, tx } from '../db.js';
import { recipientExists } from '../backend.js';
import { parseAddress } from '../address.js';
import { ensureMailbox, findRecipient, postageFor } from '../domains.js';
import { BadToken, entraVerifier, type EntraUser } from '../entra.js';
import { parsePattern, type ListEntry } from '../lists.js';
import { addMine, own, releaseMine, setPostage } from './user.js';
import { mailboxPostage, PAGE } from './schemas.js';

const LISTS = { whitelist: 'allow', blacklist: 'block' } as const;
const NOT_LINKED = 'Your Microsoft account is not linked to a mailbox in AlgoMail yet. Please ask your administrator';

/** The API of the Outlook add-in (docs/OUTLOOK.md). The mailbox always comes from the Entra ID token, never from the request. */
export async function addinRoutes(app: FastifyInstance, entra: EntraConfig): Promise<void> {
  const verify = entraVerifier(entra);
  const perUser = app.createRateLimit({ max: 120, timeWindow: '1 minute', keyGenerator: (req) => `addin:${req.mailbox!.mailboxId}` });

  const findLinked = (oid: string) => one(pool,
    `SELECT m.id, m.domain_id, m.local_part || '@' || d.name AS address, m.active AND d.active AS active FROM mailboxes m JOIN domains d ON d.id = m.domain_id WHERE m.entra_oid = $1`, [oid]);

  /**
   * Only with ENTRA_AUTO_LINK: takes the sign-in name for the mail address, once. Afterwards only the object ID counts,
   * so whoever gets the name later does not get the mailbox.
   */
  async function linkByName(req: FastifyRequest, user: EntraUser): Promise<void> {
    const name = parseAddress(user.username);
    const to = name && await findRecipient(pool, name.address);
    // "bob+x" is a way to write to bob, not the name of a person.
    if (!to || to.base !== name.local) return;
    const exists = await recipientExists(pool, to);
    if (exists === 'unknown') throw new HttpError(503, 'Your mail system does not answer right now. Please try again later');
    if (exists === 'no') return;
    await tx(async (c) => {
      const mailbox = await ensureMailbox(c, to);
      const linked = await one(c, 'UPDATE mailboxes SET entra_oid = $2 WHERE id = $1 AND entra_oid IS NULL RETURNING id', [mailbox.id, user.oid]);
      if (linked) await audit(c, name.address, 'mailbox.entra_linked', name.address, { oid: user.oid }, req.ip);
    });
  }

  const requireEntra = async (req: FastifyRequest): Promise<void> => {
    const token = entraToken(req.headers.authorization);
    if (!token) throw new HttpError(401, 'Sign in first');
    let user: EntraUser;
    try { user = await verify(token); } catch (err) {
      if (err instanceof BadToken) { req.log.info({ reason: err.message }, 'add-in token refused'); throw new HttpError(401, 'Your sign-in is not valid'); }
      req.log.error({ err }, 'could not fetch the signing keys of Entra ID');
      throw new HttpError(503, 'Microsoft sign-in cannot be checked right now');
    }
    let m = await findLinked(user.oid);
    if (!m && entra.autoLink) { await linkByName(req, user); m = await findLinked(user.oid); }
    if (!m) { req.log.info({ oid: user.oid }, 'add-in user without a mailbox'); throw new HttpError(404, NOT_LINKED); }
    if (!m.active) throw new HttpError(403, 'This mailbox is switched off');
    req.mailbox = { mailboxId: m.id, domainId: m.domain_id, address: m.address };
    const limited = await perUser(req);
    if (!limited.isAllowed && limited.isExceeded) throw new HttpError(429, 'Too many requests. Wait a minute and try again');
  };

  // The browser asks first, without a token. The origin was checked in app.ts.
  app.options('/api/me/*', { config: { addin: true, rateLimit: { max: 3000, timeWindow: '1 minute' } } }, async (_req, reply) => reply.code(204).headers({
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '7200',
  }).send());

  // A whole office can share one address, so that limit is high; each user has one of their own.
  const route = { preHandler: requireEntra, config: { addin: true, ...limit(3000, '1 minute').config } };
  const show = (e: Pick<ListEntry, 'value' | 'kind' | 'include_subdomains' | 'note'> & { created_at?: Date }) => ({
    value: e.value, type: e.kind, addedAt: e.created_at, ...(e.include_subdomains ? { includesSubdomains: true } : {}), ...(e.note ? { note: e.note } : {}),
  });

  app.get('/api/me/lists', { ...route, constraints: { credential: 'entra' } }, async (req) => {
    const entries = await rows(pool, 'SELECT * FROM list_entries WHERE mailbox_id = $1 ORDER BY created_at DESC LIMIT 5000', [req.mailbox!.mailboxId]);
    const of = (action: string) => entries.filter((e) => e.action === action).map((e) => show(e as any));
    return { whitelist: of('allow'), blacklist: of('block') };
  });

  for (const [name, action] of Object.entries(LISTS)) {
    app.post(`/api/me/${name}`, route, async (req) => {
      const p = parsePattern(z.object({ value: z.string().max(254) }).parse(req.body).value);
      if (!p || p.kind === 'pattern') throw new HttpError(400, 'Enter an address such as alice@example.com, or a domain such as example.com');
      // Already there: keep it as it is, with the note and subdomains it may have from the portal.
      const known = await one(pool, 'SELECT * FROM list_entries WHERE mailbox_id = $1 AND kind = $2 AND value = $3 AND action = $4', [req.mailbox!.mailboxId, p.kind, p.value, action]);
      if (known) return { entry: show(known as any), released: 0 };
      const { entry, released } = await addMine(req, { action, pattern: p.value, subdomains: p.subdomains });
      return { entry: show(entry), released };
    });
    app.delete(`/api/me/${name}`, route, async (req, reply) => {
      const { value } = z.object({ value: z.string().min(1).max(254) }).parse(req.query);
      const removed = await one(pool, 'DELETE FROM list_entries WHERE mailbox_id = $1 AND action = $2 AND value = $3 RETURNING value',
        [req.mailbox!.mailboxId, action, parsePattern(value)?.value ?? value.trim().toLowerCase()]);
      if (removed) await audit(pool, req.mailbox!.address, 'list.removed', removed.value, { level: 'user' }, req.ip);
      return reply.code(204).send();
    });
  }

  app.get('/api/me/held', route, async (req) => {
    const { cursor } = z.object({ cursor: z.uuid().optional() }).parse(req.query);
    const canRelease = (await own(req)).domain.users_can_release;
    // The cursor is the last message already shown. It keeps its place even if it was released meanwhile.
    const found = await rows(pool,
      `SELECT m.id, m.status, m.from_addr, m.from_name, m.env_from, m.subject, m.received_at, m.expires_at, m.auth_ok, m.content_id IS NOT NULL AS has_content,
         CASE WHEN m.status = 'settling' OR EXISTS (SELECT 1 FROM payments p WHERE p.message_id = m.id AND p.status = 'settling') THEN 'confirming'
              WHEN EXISTS (SELECT 1 FROM payments p WHERE p.message_id = m.id AND p.status = 'confirmed') OR EXISTS (SELECT 1 FROM service_fees f WHERE f.message_id = m.id) THEN 'partial'
              WHEN m.challenge = 'sent' THEN 'unpaid' ELSE 'not_requested' END AS payment
         FROM messages m WHERE m.mailbox_id = $1 AND (m.status = 'held' OR (m.status = 'settling' AND m.source = 'smtp'))
          AND ($2::uuid IS NULL OR (m.received_at, m.id) < (SELECT c.received_at, c.id FROM messages c WHERE c.id = $2 AND c.mailbox_id = $1))
        ORDER BY m.received_at DESC, m.id DESC LIMIT ${PAGE + 1}`, [req.mailbox!.mailboxId, cursor ?? null]);
    const page = found.slice(0, PAGE);
    return {
      items: page.map((m) => ({
        id: m.id, sender: m.from_addr || m.env_from || 'unknown sender', ...(m.from_name ? { senderName: m.from_name } : {}), subject: m.subject,
        receivedAt: m.received_at, ...(m.expires_at ? { expiresAt: m.expires_at } : {}), paymentStatus: m.payment, senderVerified: m.auth_ok,
        canRelease: canRelease && m.status === 'held' && m.has_content,
      })),
      nextCursor: found.length > PAGE ? page.at(-1)!.id : null,
    };
  });
  app.post('/api/me/held/:id/release', route, async (req) => ({ status: 'released', ...await releaseMine(req, false) }));

  const settings = async (req: FastifyRequest) => {
    const { mailbox: b, domain: d } = await own(req);
    return {
      address: req.mailbox!.address, postage: { mode: b.postage_mode, usdc: b.postage_usdc, algo: b.postage_algo },
      domainPostage: postageFor(d, null), canEditPostage: d.users_can_set_postage,
    };
  };
  app.get('/api/me/settings', route, settings);
  app.put('/api/me/settings', route, async (req) => {
    const { postage: p } = z.object({ postage: z.object({ mode: z.string(), usdc: z.unknown().optional(), algo: z.unknown().optional() }) }).parse(req.body);
    await setPostage(req, mailboxPostage.parse({ postageMode: p.mode, postageUsdc: p.usdc, postageAlgo: p.algo }));
    return settings(req);
  });
}
