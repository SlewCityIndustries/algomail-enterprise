// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, must, requireUser, uuidParam } from './app.js';
import { audit, one, pool, rows, tx } from '../db.js';
import { postageFor, type Domain, type Mailbox } from '../domains.js';
import { putEntry, type ListEntry, type NewEntry } from '../lists.js';
import { releaseAllowed, releaseMessage } from '../messages.js';
import { entryBody, like, mailboxPostage, MESSAGE_COLUMNS, paged, paging, preview } from './schemas.js';

const me = (req: FastifyRequest) => req.mailbox!;
const scope = (req: FastifyRequest) => ({ domainId: me(req).domainId, mailboxId: me(req).mailboxId });

// ---- What a user can do, whether from the portal or from the Outlook add-in (addin.ts) ----------------------------
export const own = async (req: FastifyRequest) => ({
  mailbox: (await one(pool, 'SELECT * FROM mailboxes WHERE id = $1', [me(req).mailboxId])) as unknown as Mailbox,
  domain: (await one(pool, 'SELECT * FROM domains WHERE id = $1', [me(req).domainId])) as unknown as Domain,
});
const mine = async (req: FastifyRequest) => must(await one(pool, 'SELECT * FROM messages WHERE id = $1 AND mailbox_id = $2', [uuidParam(req), me(req).mailboxId]));

export async function setPostage(req: FastifyRequest, b: z.infer<typeof mailboxPostage>): Promise<void> {
  if (!(await own(req)).domain.users_can_set_postage) throw new HttpError(403, 'Your administrator sets the postage');
  await pool.query('UPDATE mailboxes SET postage_mode = $2, postage_usdc = $3, postage_algo = $4 WHERE id = $1', [me(req).mailboxId, b.postageMode, b.postageUsdc, b.postageAlgo]);
  await audit(pool, me(req).address, 'mailbox.postage', me(req).address, b, req.ip);
}
export async function releaseMine(req: FastifyRequest, allow: boolean): Promise<{ released: number }> {
  const m = await mine(req);
  if (!(await own(req)).domain.users_can_release) throw new HttpError(403, 'Only administrators can deliver held mail');
  if (m.status !== 'held') throw new HttpError(409, 'This message is not waiting');
  return tx(async (c) => {
    if (!(await releaseMessage(c, m.id, 'user'))) throw new HttpError(409, 'This message cannot be delivered any more');
    const entry = allow && m.from_addr ? await putEntry(c, { ...scope(req), action: 'allow', pattern: m.from_addr, by: me(req).address }) : null;
    await audit(c, me(req).address, 'message.released', m.id, { allowed: entry?.value }, req.ip);
    return { released: 1 + (entry ? await releaseAllowed(c, scope(req)) : 0) };
  });
}
export async function addMine(req: FastifyRequest, b: Pick<NewEntry, 'action' | 'pattern' | 'subdomains' | 'note'>): Promise<{ entry: ListEntry; released: number }> {
  return tx(async (c) => {
    if ((await one(c, 'SELECT count(*)::int AS n FROM list_entries WHERE mailbox_id = $1', [me(req).mailboxId]))!.n >= 5000) throw new HttpError(409, 'Your list is full');
    const entry = await putEntry(c, { ...scope(req), ...b, by: me(req).address });
    if (!entry) throw new HttpError(400, 'Enter an address, a domain, or a pattern such as *@*.example.com');
    await audit(c, me(req).address, `list.${b.action}`, entry.value, { level: 'user' }, req.ip);
    return { entry, released: b.action === 'allow' ? await releaseAllowed(c, scope(req)) : 0 };
  });
}

/** Self-service for one mailbox. Every query is bound to the mailbox of the session. */
export async function userRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (r) => {
    r.addHook('preHandler', requireUser);
    r.get('/api/me', async (req) => {
      const { mailbox: b, domain: d } = await own(req);
      return {
        address: me(req).address, digest: b.digest, digestAvailable: d.digest_enabled, canRelease: d.users_can_release, canSetPostage: d.users_can_set_postage, monitor: d.mode === 'monitor',
        postageMode: b.postage_mode, postageUsdc: b.postage_usdc, postageAlgo: b.postage_algo, domainPostage: postageFor(d, null),
      };
    });
    r.put('/api/me/postage', async (req) => {
      await setPostage(req, mailboxPostage.parse(req.body));
      return { ok: true };
    });
    r.put('/api/me/digest', async (req) => {
      await pool.query('UPDATE mailboxes SET digest = $2 WHERE id = $1', [me(req).mailboxId, z.object({ digest: z.boolean() }).parse(req.body).digest]);
      return { ok: true };
    });

    r.get('/api/me/messages', async (req) => {
      const p = paging.extend({ status: z.enum(['held', 'released', 'blocked', 'all']).default('held') }).parse(req.query);
      return paged(pool,
        `SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.mailbox_id = $1 AND ($2 = 'all' OR m.status = $2) AND ($3 = '%%' OR m.subject ILIKE $3 OR m.from_addr ILIKE $3)
          ORDER BY m.received_at DESC`, [me(req).mailboxId, p.status, like(p.q)], p.page);
    });
    r.get('/api/me/messages/:id', async (req) => ({ preview: await preview(pool, (await mine(req)).id) }));
    r.post('/api/me/messages/:id/release', async (req) => releaseMine(req, z.object({ allow: z.boolean().default(false) }).parse(req.body ?? {}).allow));
    r.post('/api/me/messages/:id/delete', async (req) => {
      const m = await mine(req);
      must(await one(pool, `UPDATE messages SET status = 'deleted' WHERE id = $1 AND status = 'held' RETURNING id`, [m.id]), 'This message is not waiting');
      await audit(pool, me(req).address, 'message.deleted', m.id, {}, req.ip);
      return { ok: true };
    });

    r.get('/api/me/lists', async (req) => ({
      items: await rows(pool, 'SELECT * FROM list_entries WHERE mailbox_id = $1 ORDER BY created_at DESC LIMIT 5000', [me(req).mailboxId]),
    }));
    r.post('/api/me/lists', async (req) => addMine(req, entryBody.parse(req.body)));
    r.delete('/api/me/lists/:id', async (req) => {
      const e = must(await one(pool, 'DELETE FROM list_entries WHERE id = $1 AND mailbox_id = $2 RETURNING value', [uuidParam(req), me(req).mailboxId]));
      await audit(pool, me(req).address, 'list.removed', e.value, { level: 'user' }, req.ip);
      return { ok: true };
    });
  });
}
