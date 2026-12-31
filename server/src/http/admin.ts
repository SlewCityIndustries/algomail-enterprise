// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import algosdk from 'algosdk';
import { z } from 'zod';
import { actor, HttpError, must, requireAdmin, uuidParam } from './app.js';
import { inviteAdmin, putAdmin } from '../accounts.js';
import { HOST, parseAddress, parseDomain } from '../address.js';
import { checkReceiver } from '../algorand.js';
import { probe, recipientExists } from '../backend.js';
import { addCorrespondents } from '../correspondents.js';
import { encrypt, randomToken, sha256 } from '../crypto.js';
import { audit, one, pool, rows, tx, type Queryable } from '../db.js';
import { ensureMailbox, findRecipient, type Domain } from '../domains.js';
import { findProblems } from '../jobs.js';
import { checkLists, levelOf, parsePattern, putEntry } from '../lists.js';
import { releaseAllowed, releaseMessage } from '../messages.js';
import { ALGO, formatAtomic, usdc } from '../pricing.js';
import { listSenders } from '../senders.js';
import { serviceFeeInfo } from '../service-fee.js';
import { algorandCaip2, getSettings, learnToken, NETWORKS, saveSettings, settingsSchema } from '../settings.js';
import { domainSetup, gatewayRecords, learnAddress } from '../setup.js';
import { supportedKinds } from '../x402.js';
import { entryBody, like, mailboxPostage, MESSAGE_COLUMNS, optionalAmount, paged, paging } from './schemas.js';

const algorandAddress = z.string().trim().refine((a) => a === '' || algosdk.isValidAddress(a), 'is not a valid Algorand address');
const domainBody = z.object({
  active: z.boolean(), mode: z.enum(['monitor', 'enforce']),
  backendHosts: z.array(z.string().trim().toLowerCase().regex(HOST, 'must be a host name')).min(1).max(10),
  backendPort: z.number().int().min(1).max(65535), backendTls: z.enum(['verify', 'require', 'opportunistic']),
  backendUser: z.string().trim().max(200),
  backendPassword: z.string().max(500).optional(),     // left out: keep the old one
  recipientCheck: z.enum(['probe', 'list', 'any']),
  payToAlgorand: algorandAddress, postageUsdc: optionalAmount, postageAlgo: optionalAmount,
  challengeEnabled: z.boolean(), challengeNote: z.string().trim().max(1000),
  contactAddress: z.string().trim().max(254).refine((a) => a === '' || parseAddress(a) !== null, 'is not an email address').transform((a) => parseAddress(a)?.address ?? ''),
  holdDays: z.number().int().min(1).max(90),
  learnScope: z.enum(['domain', 'user']), allowAfterPayment: z.boolean(),
  usersCanRelease: z.boolean(), usersCanSetPostage: z.boolean(), digestEnabled: z.boolean(),
}).partial();
const COLUMN: Record<string, string> = Object.fromEntries(Object.keys(domainBody.shape).map((k) => [k, k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)]));
/** Everything but the password, which nobody needs to see again. */
const show = ({ backend_password, ...d }: Record<string, any>) => ({ ...d, has_backend_password: !!backend_password });

const csv = (list: Record<string, unknown>[]): string => {
  // A leading = + - @ would run as a formula in a spreadsheet, and these values come from strangers.
  const cell = (v: unknown) => { const t = v instanceof Date ? v.toISOString() : String(v ?? ''); return `"${(/^[=+\-@\t\r]/.test(t) ? `'${t}` : t).replace(/"/g, '""')}"`; };
  const keys = Object.keys(list[0] ?? {});
  return [keys.join(','), ...list.map((r) => keys.map((k) => cell(r[k])).join(','))].join('\r\n') + '\r\n';
};

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (r) => {
    r.addHook('preHandler', requireAdmin);
    const note = (req: FastifyRequest, action: string, target = '', detail: object = {}) => audit(pool, actor(req), action, target, detail, req.ip);

    // ---- Overview --------------------------------------------------------------------------------------------
    r.get('/api/admin/overview', async () => {
      const [problems, days, now, reasons] = await Promise.all([
        findProblems(),
        rows(pool, `SELECT d::date::text AS day, COALESCE(json_object_agg(c.key, c.n) FILTER (WHERE c.key IS NOT NULL), '{}') AS n
                      FROM generate_series(current_date - 29, current_date, interval '1 day') d LEFT JOIN counters c ON c.day = d::date GROUP BY d ORDER BY d`),
        one(pool, `SELECT (SELECT count(*) FROM messages WHERE status = 'held')::int AS held, (SELECT count(*) FROM messages WHERE status = 'held' AND challenge = 'sent')::int AS awaiting_payment,
                     (SELECT count(*) FROM outbox WHERE kind = 'relay' AND status = 'queued')::int AS relay_queue, (SELECT count(*) FROM domains WHERE active)::int AS domains,
                     (SELECT count(*) FROM correspondents)::int AS correspondents, (SELECT max(at) FROM sent_refs) AS last_learned`),
        rows(pool, `SELECT release_reason AS reason, count(*)::int AS n FROM messages WHERE status = 'released' AND released_at > now() - interval '30 days' GROUP BY 1 ORDER BY 2 DESC`),
      ]);
      const income = await rows(pool, `SELECT symbol, sum(amount)::text AS amount, max(decimals) AS decimals, count(*)::int AS n FROM payments WHERE status = 'confirmed' AND created_at > now() - interval '30 days' GROUP BY symbol`);
      return { problems, days, now, reasons, income: income.map((i) => ({ symbol: i.symbol, n: i.n, amount: formatAtomic(i.amount, i.decimals) })) };
    });

    // ---- Domains ---------------------------------------------------------------------------------------------
    const domain = async (req: FastifyRequest) => must(await one(pool, 'SELECT * FROM domains WHERE id = $1', [uuidParam(req)])) as unknown as Domain;
    const write = (b: z.infer<typeof domainBody>) => Object.entries(b).filter(([, v]) => v !== undefined)
      .map(([k, v]) => [COLUMN[k]!, k === 'backendPassword' ? encrypt(v as string) : v] as const);
    /** Strangers are sent to this address, so it must work. Runs after the change, inside its transaction, and sees the new backend. */
    const checkContact = async (q: Queryable, address: string) => {
      if (!address) return;
      const to = await findRecipient(q, address);
      if (!to) throw new HttpError(400, 'The contact address must be at a protected domain');
      await q.query('DELETE FROM recipient_checks WHERE address = $1 AND NOT found', [address]);   // it may have been created just now
      if (await recipientExists(q, to) === 'no') throw new HttpError(400, `There is no mailbox ${address}. Create it first`);
    };
    r.get('/api/admin/domains', async () => ({
      items: (await rows(pool, `SELECT d.*, (SELECT count(*) FROM mailboxes m WHERE m.domain_id = d.id)::int AS mailboxes,
        (SELECT count(*) FROM messages m WHERE m.domain_id = d.id AND m.status = 'held')::int AS held FROM domains d ORDER BY name`)).map(show),
    }));
    r.post('/api/admin/domains', async (req) => {
      const name = must(parseDomain(z.object({ name: z.string().max(253) }).parse(req.body).name), 'Enter a domain name such as example.com');
      const fields = [['name', name] as const, ...write(domainBody.required({ backendHosts: true }).parse(req.body))];
      const d = await tx(async (c) => {
        const added = await one(c, `INSERT INTO domains (${fields.map(([k]) => k).join(', ')}) VALUES (${fields.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`, fields.map(([, v]) => v));
        await checkContact(c, added!.contact_address);
        return added;
      });
      await note(req, 'domain.added', name);
      return show(d!);
    });
    r.get('/api/admin/domains/:id', async (req) => {
      const d = await domain(req);
      const setup = await domainSetup(d);
      // The address for copies is a secret, and viewers cannot use it anyway.
      return { ...show(d), setup: req.admin!.role === 'admin' ? setup : { ...setup, learnAddress: null, scripts: null } };
    });
    r.patch('/api/admin/domains/:id', async (req) => {
      const old = await domain(req);
      const fields = write(domainBody.parse(req.body));
      if (!fields.length) return show(old);
      const d = await tx(async (c) => {
        const changed = await one(c, `UPDATE domains SET ${fields.map(([k], i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING *`, [old.id, ...fields.map(([, v]) => v)]);
        if (changed!.contact_address !== old.contact_address) await checkContact(c, changed!.contact_address);
        return changed;
      });
      await note(req, 'domain.changed', old.name, Object.fromEntries(fields.map(([k, v]) => [k, k === 'backend_password' ? '(changed)' : v])));
      // A new backend deserves an immediate try, not the next step of the old one's waiting time.
      if (fields.some(([k]) => k.startsWith('backend_'))) {
        await pool.query(`UPDATE outbox o SET next_attempt_at = now() FROM messages m WHERE m.id = o.message_id AND m.domain_id = $1 AND o.kind = 'relay' AND o.status = 'queued' AND o.attempts > 0
          AND o.last_error IS NOT NULL`, [old.id]);
      }
      return show(d!);
    });
    r.delete('/api/admin/domains/:id', async (req) => {
      const d = await domain(req);
      if (z.object({ confirm: z.string() }).parse(req.body).confirm !== d.name) throw new HttpError(400, 'Type the domain name to confirm');
      await pool.query('DELETE FROM domains WHERE id = $1', [d.id]);
      await note(req, 'domain.removed', d.name);
      return { ok: true };
    });
    /** Talks to the backend now: reachable, TLS, sign-in, and if asked, whether it takes a recipient. */
    r.post('/api/admin/domains/:id/test', async (req) => {
      const d = await domain(req);
      const { recipient } = z.object({ recipient: z.string().trim().max(254).default('') }).parse(req.body ?? {});
      if (recipient && parseAddress(recipient)?.domain !== d.name) throw new HttpError(400, `Enter an address at ${d.name}`);
      try {
        const p = await probe(d, recipient || null);
        return { ok: p.code < 400, code: p.code, text: p.text, tls: p.tls, host: p.host };
      } catch (err) { return { ok: false, text: (err as Error).message }; }
    });
    r.get('/api/admin/domains/:id/payment-check', async (req) => {
      const d = await domain(req);
      if (!d.pay_to_algorand) return { problems: ['No Algorand address is set'] };
      const s = await getSettings(pool);
      const wanted = [...(d.postage_usdc ? [usdc(s)] : []), ...(d.postage_algo ? [ALGO] : [])];
      if (!wanted.length) return { problems: ['No postage is set'] };
      try { return { problems: (await checkReceiver(s, d.pay_to_algorand, wanted)).flatMap((x) => (x.problem ? [`${x.symbol}: ${x.problem}`] : [])) }; }
      catch (err) { return { problems: [`The Algorand node did not answer: ${(err as Error).message}`] }; }
    });

    /** Who has written to this domain, by sender domain, or with ?of= the addresses at one sender domain. The choice is saved with /lists/import. */
    r.get('/api/admin/domains/:id/senders', async (req) => {
      const p = paging.extend({ show: z.enum(['open', 'stopped', 'all']).default('open'), of: z.string().trim().toLowerCase().max(253).optional() }).parse(req.query);
      const d = await domain(req);
      return { name: d.name, mode: d.mode, ...(await listSenders(pool, d.id, p)) };
    });

    // ---- Mailboxes -------------------------------------------------------------------------------------------
    r.get('/api/admin/mailboxes', async (req) => {
      const p = paging.extend({ domain: z.uuid().optional() }).parse(req.query);
      return paged(pool,
        `SELECT b.*, b.local_part || '@' || d.name AS address, (SELECT count(*) FROM list_entries e WHERE e.mailbox_id = b.id)::int AS entries,
           (SELECT count(*) FROM messages m WHERE m.mailbox_id = b.id AND m.status = 'held')::int AS held
           FROM mailboxes b JOIN domains d ON d.id = b.domain_id WHERE ($1::uuid IS NULL OR d.id = $1) AND b.local_part || '@' || d.name ILIKE $2 ORDER BY d.name, b.local_part`,
        [p.domain ?? null, like(p.q)], p.page);
    });
    /** Adds many addresses at once, for "list" domains or to set users up ahead of time. */
    r.post('/api/admin/mailboxes', async (req) => {
      const { addresses } = z.object({ addresses: z.array(z.string().max(254)).min(1).max(20_000) }).parse(req.body);
      const refused: string[] = [];
      let added = 0;
      const domains = new Map((await rows(pool, 'SELECT id, name FROM domains')).map((d) => [d.name as string, d.id as string]));
      const wanted = new Map<string, Set<string>>();
      for (const text of addresses) {
        const a = parseAddress(text); const id = a && domains.get(a.domain);
        if (!a || !id) { if (text.trim()) refused.push(text.slice(0, 254)); continue; }
        wanted.set(id, (wanted.get(id) ?? new Set()).add(a.local));
      }
      for (const [id, locals] of wanted) {
        added += (await rows(pool, `INSERT INTO mailboxes (domain_id, local_part, source) SELECT $1, l, 'import' FROM unnest($2::text[]) l ON CONFLICT DO NOTHING RETURNING id`, [id, [...locals]])).length;
      }
      await note(req, 'mailboxes.added', '', { added, refused: refused.length });
      return { added, refused: refused.slice(0, 100) };
    });
    /**
     * Who may open which mailbox from Outlook: object IDs of Entra ID users, exported from Exchange (docs/OUTLOOK.md).
     * Can be repeated at any time. A person or an address that moved gets the new link instead of the old one.
     */
    r.post('/api/admin/mailboxes/entra', async (req) => {
      const { links } = z.object({ links: z.array(z.object({ address: z.string().max(254), oid: z.guid() })).min(1).max(10_000) }).parse(req.body);
      const domains = new Map((await rows(pool, 'SELECT id, name FROM domains')).map((d) => [d.name as string, d.id as string]));
      const refused: string[] = [], good: { domain: string; local: string; oid: string }[] = [];
      for (const l of links) {
        const a = parseAddress(l.address), domain = a && domains.get(a.domain);
        if (a && domain) good.push({ domain, local: a.local, oid: l.oid.toLowerCase() }); else refused.push(l.address);
      }
      if (new Set(good.map((g) => g.oid)).size !== good.length || new Set(good.map((g) => `${g.local}@${g.domain}`)).size !== good.length) {
        throw new HttpError(400, 'An address or an object ID is in the list twice');
      }
      const columns = [good.map((g) => g.domain), good.map((g) => g.local), good.map((g) => g.oid)];
      await tx(async (c) => {
        await c.query('UPDATE mailboxes SET entra_oid = NULL WHERE entra_oid = ANY($1::uuid[])', [columns[2]]);
        await c.query(
          `INSERT INTO mailboxes (domain_id, local_part, entra_oid, source) SELECT d, l, o, 'import' FROM unnest($1::uuid[], $2::text[], $3::uuid[]) AS t(d, l, o)
             ON CONFLICT (domain_id, local_part) DO UPDATE SET entra_oid = EXCLUDED.entra_oid`, columns);
        // Mail that arrived before the row existed belongs to it.
        await c.query('UPDATE messages m SET mailbox_id = b.id FROM mailboxes b WHERE m.mailbox_id IS NULL AND b.domain_id = m.domain_id AND b.local_part = m.rcpt_base AND b.entra_oid = ANY($1::uuid[])', [columns[2]]);
      });
      await note(req, 'mailboxes.entra_linked', '', { linked: good.length, refused: refused.length });
      return { linked: good.length, refused: refused.slice(0, 100) };
    });
    r.patch('/api/admin/mailboxes/:id', async (req) => {
      const b = z.object({ active: z.boolean().optional(), digest: z.boolean().optional(), postage: mailboxPostage.optional(), entraOid: z.guid().nullable().optional() }).parse(req.body);
      const m = must(await one(pool,
        `UPDATE mailboxes SET active = COALESCE($2, active), digest = COALESCE($3, digest), postage_mode = COALESCE($4, postage_mode),
           postage_usdc = CASE WHEN $4 IS NULL THEN postage_usdc ELSE $5::numeric END, postage_algo = CASE WHEN $4 IS NULL THEN postage_algo ELSE $6::numeric END,
           entra_oid = CASE WHEN $7 THEN $8::uuid ELSE entra_oid END WHERE id = $1 RETURNING *`,
        [uuidParam(req), b.active ?? null, b.digest ?? null, b.postage?.postageMode ?? null, b.postage?.postageUsdc ?? null, b.postage?.postageAlgo ?? null, b.entraOid !== undefined, b.entraOid ?? null]));
      await note(req, 'mailbox.changed', m.local_part, b);
      return m;
    });
    r.delete('/api/admin/mailboxes/:id', async (req) => {
      const m = must(await one(pool, 'DELETE FROM mailboxes WHERE id = $1 RETURNING local_part', [uuidParam(req)]));
      await note(req, 'mailbox.removed', m.local_part);
      return { ok: true };
    });

    // ---- Lists -----------------------------------------------------------------------------------------------
    const scopeSchema = z.object({ domainId: z.uuid().nullable().default(null), mailboxId: z.uuid().nullable().default(null), mailbox: z.string().trim().max(254).default('') });
    /** A mailbox implies its domain, so nobody can file an entry under the wrong one. */
    const scopeOf = async (s: z.infer<typeof scopeSchema>) => {
      if (s.mailbox) {   // by address; the mailbox need not have received mail yet
        const to = must(await findRecipient(pool, s.mailbox), 'That address is not at a protected domain');
        s.mailboxId = (await ensureMailbox(pool, to)).id;
      }
      return s.mailboxId
      ? { mailboxId: s.mailboxId, domainId: must(await one(pool, 'SELECT domain_id FROM mailboxes WHERE id = $1', [s.mailboxId]), 'No such mailbox').domain_id as string } : { domainId: s.domainId, mailboxId: null };
    };
    r.get('/api/admin/lists', async (req) => {
      const p = paging.extend({
        level: z.enum(['organization', 'domain', 'user', 'all']).default('all'), action: z.enum(['allow', 'block', 'all']).default('all'),
        domain: z.uuid().optional(), mailbox: z.uuid().optional(),
      }).parse(req.query);
      return paged(pool,
        `SELECT e.*, d.name AS domain, b.local_part || '@' || d.name AS mailbox FROM list_entries e LEFT JOIN domains d ON d.id = e.domain_id LEFT JOIN mailboxes b ON b.id = e.mailbox_id
          WHERE ($1 = 'all' OR $1 = CASE WHEN e.mailbox_id IS NOT NULL THEN 'user' WHEN e.domain_id IS NOT NULL THEN 'domain' ELSE 'organization' END)
            AND ($2 = 'all' OR e.action = $2) AND ($3::uuid IS NULL OR e.domain_id = $3) AND ($4::uuid IS NULL OR e.mailbox_id = $4)
            AND (e.value ILIKE $5 OR e.note ILIKE $5) ORDER BY e.created_at DESC`, [p.level, p.action, p.domain ?? null, p.mailbox ?? null, like(p.q)], p.page);
    });
    const adminEntry = entryBody.extend({ allowUnauthenticated: z.boolean().default(false), locked: z.boolean().default(false) });
    r.post('/api/admin/lists', async (req) => {
      const scope = await scopeOf(scopeSchema.parse(req.body));
      const b = adminEntry.parse(req.body);
      return tx(async (c) => {
        const entry = await putEntry(c, { ...scope, ...b, by: actor(req) });
        if (!entry) throw new HttpError(400, 'Enter an address, a domain, or a pattern such as *@*.example.com');
        await audit(c, actor(req), `list.${b.action}`, entry.value, { level: levelOf(entry), locked: entry.locked }, req.ip);
        return { entry, released: b.action === 'allow' ? await releaseAllowed(c, scope) : 0 };
      });
    });
    /** Many at once: one pattern per line, optionally followed by a comma and a note. */
    r.post('/api/admin/lists/import', async (req) => {
      const scope = await scopeOf(scopeSchema.parse(req.body));
      const b = z.object({ action: z.enum(['allow', 'block']), text: z.string().max(1_500_000) }).parse(req.body);
      const refused: string[] = [];
      let added = 0;
      return tx(async (c) => {
        for (const line of b.text.split(/\r?\n/)) {
          const [pattern = '', ...rest] = line.split(',');
          if (!pattern.trim() || pattern.startsWith('#')) continue;
          if (parsePattern(pattern) && await putEntry(c, { ...scope, action: b.action, pattern, note: rest.join(',').trim().slice(0, 300), by: actor(req) })) added++;
          else refused.push(pattern.slice(0, 254));
        }
        await audit(c, actor(req), 'list.imported', b.action, { added, refused: refused.length }, req.ip);
        return { added, refused: refused.slice(0, 100), released: b.action === 'allow' ? await releaseAllowed(c, scope) : 0 };
      });
    });
    r.delete('/api/admin/lists/:id', async (req) => {
      const e = must(await one(pool, 'DELETE FROM list_entries WHERE id = $1 RETURNING *', [uuidParam(req)]));
      await note(req, 'list.removed', e.value, { level: levelOf(e as any), action: e.action });
      return { ok: true };
    });
    /** "What happens if X writes to Y?" */
    r.post('/api/admin/lists/test', async (req) => {
      const b = z.object({ sender: z.string().max(254), recipient: z.string().max(254), verified: z.boolean().default(true) }).parse(req.body);
      const from = must(parseAddress(b.sender), 'The sender is not a valid address').address;
      const to = must(await findRecipient(pool, b.recipient), 'The recipient is not at a protected domain');
      const scope = { domainId: to.domain.id, mailboxId: to.mailbox?.id ?? null };
      const v = await checkLists(pool, scope, { from, envelope: from }, b.verified);
      const known = await rows(pool, 'SELECT source FROM correspondents WHERE address = $1 AND domain_id = $2 AND (mailbox_id IS NULL OR mailbox_id = $3)', [from, scope.domainId, scope.mailboxId]);
      return {
        action: v.action !== 'none' ? v.action : known.length && b.verified ? 'allow' : 'none', correspondent: known.length > 0,
        entry: v.entry ? { ...v.entry, level: levelOf(v.entry) } : null, unverified: v.unverified ? { ...v.unverified, level: levelOf(v.unverified) } : null,
      };
    });
    r.get('/api/admin/correspondents', async (req) => {
      const p = paging.parse(req.query);
      return paged(pool, `SELECT c.*, d.name AS domain, b.local_part || '@' || d.name AS mailbox FROM correspondents c JOIN domains d ON d.id = c.domain_id LEFT JOIN mailboxes b ON b.id = c.mailbox_id
        WHERE c.address ILIKE $1 ORDER BY c.last_at DESC`, [like(p.q)], p.page);
    });
    /** For a message trace export, a CRM, or a script that reports sent mail. */
    r.post('/api/admin/correspondents', async (req) => {
      const b = z.object({ domainId: z.uuid(), addresses: z.array(z.string().max(254)).min(1).max(20_000) }).parse(req.body);
      must(await one(pool, 'SELECT 1 FROM domains WHERE id = $1', [b.domainId]), 'No such domain');
      const good = b.addresses.flatMap((a) => parseAddress(a)?.address ?? []);
      const added = await addCorrespondents(pool, b.domainId, null, good, 'import');
      await note(req, 'correspondents.imported', '', { added });
      return { added, refused: b.addresses.length - good.length };
    });
    r.delete('/api/admin/correspondents/:id', async (req) => {
      const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
      const c = must(await one(pool, 'DELETE FROM correspondents WHERE id = $1 RETURNING address', [id]));
      await note(req, 'correspondent.removed', c.address);
      return { ok: true };
    });

    // ---- Mail: who wrote to whom, and why. The contents stay private to the recipient. -----------------------------
    r.get('/api/admin/messages', async (req) => {
      const p = paging.extend({
        status: z.enum(['held', 'settling', 'released', 'blocked', 'expired', 'deleted', 'undelivered', 'all']).default('all'), domain: z.uuid().optional(),
      }).parse(req.query);
      return paged(pool,
        `SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE ($1::uuid IS NULL OR m.domain_id = $1)
           AND CASE $2 WHEN 'all' THEN true WHEN 'undelivered' THEN m.status = 'released' AND EXISTS (SELECT 1 FROM outbox o WHERE o.message_id = m.id AND o.kind = 'relay' AND o.status <> 'sent') ELSE m.status = $2 END
           AND ($3 = '%%' OR m.subject ILIKE $3 OR m.from_addr ILIKE $3 OR m.rcpt_addr ILIKE $3 OR m.env_from ILIKE $3) ORDER BY m.received_at DESC`,
        [p.domain ?? null, p.status, like(p.q)], p.page);
    });
    r.post('/api/admin/messages/:id/release', async (req) => {
      const id = uuidParam(req);
      if (!(await releaseMessage(pool, id, 'manual'))) throw new HttpError(409, 'This message cannot be delivered (any more)');
      await note(req, 'message.released', id);
      return { ok: true };
    });
    r.post('/api/admin/messages/:id/retry', async (req) => {
      const id = uuidParam(req);
      must(await one(pool, `UPDATE outbox o SET status = 'queued', attempts = 0, queued_at = now(), next_attempt_at = now(), last_error = NULL FROM messages m
        WHERE m.id = o.message_id AND o.message_id = $1 AND o.kind = 'relay' AND m.content_id IS NOT NULL AND (o.status = 'failed' OR (o.status = 'queued' AND o.last_error IS NOT NULL)) RETURNING o.id`, [id]),
      'Only a message that the backend has not taken can be tried again');
      await note(req, 'message.retried', id);
      return { ok: true };
    });
    r.post('/api/admin/messages/:id/delete', async (req) => {
      const id = uuidParam(req);
      must(await one(pool, `UPDATE messages SET status = 'deleted' WHERE id = $1 AND status IN ('held','blocked','expired') RETURNING id`, [id]), 'This message cannot be deleted');
      await note(req, 'message.deleted', id);
      return { ok: true };
    });

    // ---- Payments --------------------------------------------------------------------------------------------
    const PAYMENTS = `SELECT p.created_at, p.confirmed_at, p.method, p.status, p.symbol, p.amount, p.decimals, p.payer, p.pay_to, p.txid, p.network, p.error, m.id AS message_id, m.from_addr, m.rcpt_addr, m.subject, m.status AS message_status
      FROM payments p LEFT JOIN messages m ON m.id = p.message_id
      WHERE ($1 = '%%' OR p.payer ILIKE $1 OR p.txid ILIKE $1 OR m.from_addr ILIKE $1 OR m.rcpt_addr ILIKE $1) AND ($2 = 'all' OR p.status = $2) ORDER BY p.created_at DESC`;
    const payments = paging.extend({ status: z.enum(['settling', 'confirmed', 'failed', 'all']).default('all') });
    const readable = (p: Record<string, any>) => ({ ...p, amount: formatAtomic(p.amount, p.decimals), url: Object.values(NETWORKS).find((n) => n.caip2 === p.network && p.txid)?.explorer.concat(p.txid) ?? null });
    r.get('/api/admin/payments', async (req) => {
      const p = payments.parse(req.query);
      const found = await paged(pool, PAYMENTS, [like(p.q), p.status], p.page);
      return { ...found, items: found.items.map(readable) };
    });
    r.get('/api/admin/payments.csv', async (req, reply) => {
      const p = payments.parse(req.query);
      const found = await rows(pool, `${PAYMENTS} LIMIT 100000`, [like(p.q), p.status]);
      return reply.type('text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="algomail-payments.csv"').send(csv(found.map(readable).map(({ decimals, ...x }: any) => x)));
    });

    // ---- Settings --------------------------------------------------------------------------------------------
    r.get('/api/admin/settings', async (req) => ({
      settings: await getSettings(pool), serviceFee: serviceFeeInfo(), records: await gatewayRecords(), learnAddress: req.admin!.role === 'admin' ? await learnAddress() : null,
    }));
    r.put('/api/admin/settings', async (req) => {
      const old = await getSettings(pool);
      const next = settingsSchema.parse({ ...old, ...z.record(z.string(), z.unknown()).parse(req.body) });
      if (next.postmasterAddress && !(await findRecipient(pool, next.postmasterAddress))) throw new HttpError(400, 'The postmaster address must be at a protected domain');
      await saveSettings(pool, next);
      const changed = Object.fromEntries(Object.entries(next).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(old[k as keyof typeof old])));
      await note(req, 'settings.changed', '', changed);
      return { settings: next };
    });
    r.post('/api/admin/learn-address/rotate', async (req) => {
      await learnToken(pool, true);
      await note(req, 'learn_address.rotated');
      return { learnAddress: await learnAddress() };
    });
    r.get('/api/admin/x402-check', async () => {
      const s = await getSettings(pool);
      if (!s.x402Enabled) return { ok: false, text: 'Switched off' };
      try { const ok = (await supportedKinds(s)).kinds.some((k) => algorandCaip2(s).startsWith(k.network.slice(0, 41))); return { ok, text: ok ? 'Ready' : 'The facilitator does not support this network' }; }
      catch (err) { return { ok: false, text: (err as Error).message }; }
    });

    // ---- Administrators and API tokens -------------------------------------------------------------------------
    /** A stolen API token must not be able to make itself permanent by creating accounts or more tokens. */
    const person = { preHandler: async (req: FastifyRequest) => { if (!req.admin?.id) throw new HttpError(403, 'Sign in to the portal for this; an API token is not enough'); } };
    const role = z.enum(['admin', 'viewer']).default('admin');
    r.get('/api/admin/admins', async () => ({ items: await rows(pool, `SELECT id, email, display_name, role, active, password_hash IS NOT NULL AS ready, totp_secret IS NOT NULL AS totp, created_at FROM admins ORDER BY email`) }));
    r.post('/api/admin/admins', person, async (req) => {
      const b = z.object({ email: z.string().max(254), role, name: z.string().trim().max(100).default('') }).parse(req.body);
      const email = must(parseAddress(b.email), 'Enter an email address').address;
      if (await one(pool, 'SELECT 1 FROM admins WHERE email = $1', [email])) throw new HttpError(409, 'That administrator exists already');
      const link = await tx(async (c) => inviteAdmin(c, await putAdmin(c, email, b.role, b.name)));
      await note(req, 'admin.invited', email, { role: b.role });
      return { link };
    });
    /** Mails the link too, but shows it as well, in case mail is what is broken. */
    r.post('/api/admin/admins/:id/reset', person, async (req) => {
      const a = must(await one(pool, 'SELECT id, email FROM admins WHERE id = $1', [uuidParam(req)]));
      const link = await inviteAdmin(pool, a.id);
      await pool.query(`INSERT INTO outbox (kind, rcpt, data) VALUES ('admin_invite',$1,$2)`, [a.email, JSON.stringify({ link, email: a.email })]);
      await note(req, 'admin.reset', a.email);
      return { link };
    });
    r.patch('/api/admin/admins/:id', person, async (req) => {
      const id = uuidParam(req);
      const b = z.object({ role: z.enum(['admin', 'viewer']).optional(), active: z.boolean().optional() }).parse(req.body);
      if (id === req.admin!.id) throw new HttpError(409, 'You cannot change your own role');
      const a = must(await one(pool, 'UPDATE admins SET role = COALESCE($2, role), active = COALESCE($3, active) WHERE id = $1 RETURNING email', [id, b.role ?? null, b.active ?? null]));
      if (b.active === false) await pool.query('DELETE FROM sessions WHERE admin_id = $1', [id]);
      await note(req, 'admin.changed', a.email, b);
      return { ok: true };
    });
    r.get('/api/admin/tokens', async () => ({ items: await rows(pool, 'SELECT id, name, role, created_by, created_at, expires_at, used_at FROM api_tokens ORDER BY created_at DESC') }));
    r.post('/api/admin/tokens', person, async (req) => {
      const b = z.object({ name: z.string().trim().min(1).max(60), role, days: z.number().int().min(1).max(3650).nullable().default(365) }).parse(req.body);
      const token = `am_${randomToken()}`;
      await pool.query(`INSERT INTO api_tokens (name, token_hash, role, created_by, expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(days => $5))`, [b.name, sha256(token), b.role, actor(req), b.days]);
      await note(req, 'token.created', b.name, { role: b.role });
      return { token };
    });
    r.delete('/api/admin/tokens/:id', async (req) => {
      const t = must(await one(pool, 'DELETE FROM api_tokens WHERE id = $1 RETURNING name', [uuidParam(req)]));
      await note(req, 'token.revoked', t.name);
      return { ok: true };
    });
    r.get('/api/admin/audit', async (req) => {
      const p = paging.parse(req.query);
      return paged(pool, `SELECT * FROM audit_log WHERE $1 = '%%' OR actor ILIKE $1 OR action ILIKE $1 OR target ILIKE $1 ORDER BY id DESC`, [like(p.q)], p.page);
    });
  });
}
