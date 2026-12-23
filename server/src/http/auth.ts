// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { endSession, HttpError, limit, must, startSession } from './app.js';
import { config } from '../config.js';
import { audit, one, pool, tx } from '../db.js';
import { checkPassword, checkTotp, decrypt, encrypt, hashPassword, newTotpSecret, randomToken, sha256 } from '../crypto.js';
import { parseAddress } from '../address.js';
import { recipientExists } from '../backend.js';
import { ensureMailbox, findRecipient } from '../domains.js';

const password = z.string().min(12, 'must have at least 12 characters').max(200);
const code = z.string().trim().regex(/^\d{6}$/, 'has 6 digits');
const tokenParam = (req: { params: unknown }) => z.object({ token: z.string().max(100) }).parse(req.params).token;

export async function authRoutes(app: FastifyInstance): Promise<void> {
  // Two limits: per address against one attacker, and per account against a distributed one.
  const emailOf = (body: unknown) => String((body as any)?.email ?? '').trim().toLowerCase().slice(0, 254);
  const perAdmin = app.createRateLimit({ max: 20, timeWindow: '15 minutes', keyGenerator: (req) => `admin:${emailOf(req.body)}` });
  const perMailbox = app.createRateLimit({ max: 5, timeWindow: '15 minutes', keyGenerator: (req) => `link:${emailOf(req.body)}` });

  app.get('/api/auth/me', async (req) => ({
    admin: req.admin, user: req.mailbox && { address: req.mailbox.address }, siteName: config.siteName, host: config.host,
  }));

  // ---- Administrators: password, and a second factor when set up ---------------------------------------------
  app.post('/api/auth/admin/login', limit(10, '15 minutes'), async (req, reply) => {
    const b = z.object({ email: z.string().max(254), password: z.string().max(200), code: code.or(z.literal('')).default('') }).parse(req.body);
    const email = emailOf(b);
    const limited = await perAdmin(req);
    if (!limited.isAllowed && limited.isExceeded) throw new HttpError(429, 'Too many attempts for this account. Try again in 15 minutes');
    const a = await one(pool, 'SELECT * FROM admins WHERE email = $1 AND active', [email]);
    if (!(await checkPassword(b.password, a?.password_hash)) || !a) {
      await audit(pool, email, 'login.failed', '', {}, req.ip);
      throw new HttpError(401, 'Wrong address or password');
    }
    if (a.totp_secret) {
      if (!b.code) return { needsCode: true };
      const step = checkTotp(decrypt(a.totp_secret), b.code, Number(a.totp_step));
      if (!step || !(await one(pool, 'UPDATE admins SET totp_step = $2 WHERE id = $1 AND totp_step < $2 RETURNING id', [a.id, step]))) {
        await audit(pool, email, 'login.failed', 'code', {}, req.ip);
        throw new HttpError(401, 'The code is not correct');
      }
    }
    await startSession(req, reply, 'admin', a.id);
    await audit(pool, email, 'login', '', {}, req.ip);
    return { ok: true };
  });

  const invited = async (token: string) => must(await one(pool,
    `SELECT i.token_hash, a.id, a.email FROM admin_invites i JOIN admins a ON a.id = i.admin_id WHERE i.token_hash = $1 AND i.expires_at > now() AND a.active`,
    [sha256(token)]), 'This link has expired or was already used. Ask another administrator for a new one');
  app.get('/api/auth/setup/:token', async (req) => ({ email: (await invited(tokenParam(req))).email }));
  app.post('/api/auth/setup/:token', limit(10, '15 minutes'), async (req, reply) => {
    const i = await invited(tokenParam(req));
    const hash = await hashPassword(z.object({ password }).parse(req.body).password);
    await tx(async (c) => {
      must(await one(c, 'DELETE FROM admin_invites WHERE token_hash = $1 RETURNING admin_id', [i.token_hash]), 'This link was already used');
      await c.query('DELETE FROM sessions WHERE admin_id = $1', [i.id]);
      await c.query('UPDATE admins SET password_hash = $2, totp_secret = NULL WHERE id = $1', [i.id, hash]);
      await audit(c, i.email, 'password.set', '', {}, req.ip);
    });
    await startSession(req, reply, 'admin', i.id);
    return { ok: true };
  });

  /** Asked again before changes to credentials, so an open browser is not enough. */
  const self = async (req: { admin: { id: string | null } | null }, given: string) => {
    const a = await one(pool, 'SELECT * FROM admins WHERE id = $1', [req.admin?.id ?? null]);
    if (!a || !(await checkPassword(given, a.password_hash))) throw new HttpError(403, 'The password is not correct');
    return a;
  };
  // Viewers too: everybody manages their own password.
  const signedIn = { preHandler: async (req: FastifyRequest) => { if (!req.admin?.id) throw new HttpError(401, 'Sign in first'); }, ...limit(10, '15 minutes') };
  app.post('/api/auth/admin/password', signedIn, async (req, reply) => {
    const b = z.object({ current: z.string().max(200), password }).parse(req.body);
    const a = await self(req, b.current);
    await pool.query('UPDATE admins SET password_hash = $2 WHERE id = $1', [a.id, await hashPassword(b.password)]);
    await pool.query('DELETE FROM sessions WHERE admin_id = $1', [a.id]);
    await startSession(req, reply, 'admin', a.id);
    await audit(pool, a.email, 'password.changed', '', {}, req.ip);
    return { ok: true };
  });
  /** The secret is only stored once a code shows that the authenticator app has it. Until then it travels encrypted. */
  app.post('/api/auth/admin/totp/start', signedIn, async (req) => {
    const a = await self(req, z.object({ current: z.string().max(200) }).parse(req.body).current);
    const secret = newTotpSecret();
    const issuer = encodeURIComponent(config.siteName);
    return { secret, ticket: encrypt(`${a.id}:${secret}`), uri: `otpauth://totp/${issuer}:${encodeURIComponent(a.email)}?secret=${secret}&issuer=${issuer}` };
  });
  app.post('/api/auth/admin/totp/confirm', signedIn, async (req) => {
    const b = z.object({ ticket: z.string().max(500), code }).parse(req.body);
    let id = '', secret = '';
    try { [id = '', secret = ''] = decrypt(b.ticket).split(':'); } catch { /* refused below */ }
    const step = id === req.admin!.id && secret ? checkTotp(secret, b.code) : null;
    if (!step) throw new HttpError(400, 'The code is not correct. Check the clock of your phone');
    await pool.query('UPDATE admins SET totp_secret = $2, totp_step = $3 WHERE id = $1', [id, encrypt(secret), step]);
    await audit(pool, req.admin!.name, 'totp.enabled', '', {}, req.ip);
    return { ok: true };
  });
  app.post('/api/auth/admin/totp/disable', signedIn, async (req) => {
    const a = await self(req, z.object({ current: z.string().max(200) }).parse(req.body).current);
    await pool.query('UPDATE admins SET totp_secret = NULL WHERE id = $1', [a.id]);
    await audit(pool, a.email, 'totp.disabled', '', {}, req.ip);
    return { ok: true };
  });
  app.post('/api/auth/admin/logout', async (req, reply) => { await endSession(req, reply, 'admin'); return { ok: true }; });

  // ---- Users: a link sent to their own mailbox ----------------------------------------------------------------
  app.post('/api/auth/user/link', limit(10, '15 minutes'), async (req) => {
    const address = parseAddress(z.object({ email: z.string().max(254) }).parse(req.body).email)?.address;
    const limited = await perMailbox(req);
    // The answer is the same whatever happens, so nobody can find out which addresses exist.
    const answer = { ok: true };
    if (!address || (!limited.isAllowed && limited.isExceeded)) return answer;
    void (async () => {
      const to = await findRecipient(pool, address);
      if (!to || (await recipientExists(pool, to)) !== 'yes') return;
      const token = randomToken();
      await tx(async (c) => {
        await c.query(`INSERT INTO login_links (token_hash, address, expires_at) VALUES ($1,$2, now() + interval '15 minutes')`, [sha256(token), `${to.base}@${to.domain.name}`]);
        await c.query(`INSERT INTO outbox (kind, rcpt, data) VALUES ('login',$1,$2)`, [`${to.base}@${to.domain.name}`, JSON.stringify({ link: `${config.publicUrl}/signin/${token}` })]);
      });
    })().catch((err) => req.log.error({ err }, 'could not send a sign-in link'));
    return answer;
  });
  // A POST behind a button, because mail scanners open every link and would use it up.
  app.post('/api/auth/user/signin/:token', limit(20, '15 minutes'), async (req, reply) => {
    const link = must(await one(pool, 'DELETE FROM login_links WHERE token_hash = $1 AND expires_at > now() RETURNING address', [sha256(tokenParam(req))]),
      'This link has expired or was already used. Ask for a new one');
    const mailbox = await tx(async (c) => ensureMailbox(c, must(await findRecipient(c, link.address), 'This address is not protected any more')));
    if (!mailbox.active) throw new HttpError(403, 'This mailbox is switched off');
    await startSession(req, reply, 'user', mailbox.id);
    return { ok: true };
  });
  app.post('/api/auth/user/logout', async (req, reply) => { await endSession(req, reply, 'user'); return { ok: true }; });
}
