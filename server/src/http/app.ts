// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { z, ZodError } from 'zod';
import { one, pool } from '../db.js';
import { randomToken, sha256 } from '../crypto.js';
import { config } from '../config.js';
import { log } from '../log.js';
import { publicRoutes } from './public.js';
import { authRoutes } from './auth.js';
import { userRoutes } from './user.js';
import { adminRoutes } from './admin.js';
import { addinRoutes } from './addin.js';

export class HttpError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}
export const must = <T>(value: T | null | undefined | false, message = 'Not found'): T => {
  if (value === null || value === undefined || value === false) throw new HttpError(404, message);
  return value;
};
export const uuidParam = (req: FastifyRequest): string => z.object({ id: z.uuid() }).parse(req.params).id;
export const limit = (max: number, timeWindow: string) => ({ config: { rateLimit: { max, timeWindow } } });

/** Administrators and mailbox users are different things: separate tables, cookies and routes. */
export interface AdminSession { id: string | null; name: string; role: 'admin' | 'viewer'; totp: boolean }
export interface UserSession { mailboxId: string; domainId: string; address: string }
declare module 'fastify' {
  interface FastifyRequest { admin: AdminSession | null; mailbox: UserSession | null }
  /** addin: a route for the Outlook add-in, which other origins listed in ADDIN_ORIGINS may call. */
  interface FastifyContextConfig { addin?: boolean }
}

// The __Host- prefix makes browsers refuse the cookie unless it is Secure and bound to this exact host.
const COOKIES = { admin: '__Host-admin', user: '__Host-user' } as const;
const HOURS = { admin: 12, user: 24 * 14 } as const;

export async function startSession(req: FastifyRequest, reply: FastifyReply, kind: 'admin' | 'user', id: string): Promise<void> {
  const token = randomToken();
  await pool.query(
    `INSERT INTO sessions (token_hash, ${kind === 'admin' ? 'admin_id' : 'mailbox_id'}, ip, user_agent, expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(hours => $5))`,
    [sha256(token), id, req.ip, (req.headers['user-agent'] ?? '').slice(0, 300), HOURS[kind]]);
  reply.setCookie(COOKIES[kind], token, { path: '/', httpOnly: true, secure: true, sameSite: 'strict', maxAge: HOURS[kind] * 3600 });
}
export async function endSession(req: FastifyRequest, reply: FastifyReply, kind: 'admin' | 'user'): Promise<void> {
  const token = req.cookies[COOKIES[kind]];
  if (token) await pool.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
  reply.clearCookie(COOKIES[kind], { path: '/', secure: true });
}

export const requireUser = async (req: FastifyRequest): Promise<void> => {
  if (!req.mailbox) throw new HttpError(401, 'Sign in first');
};
/** Viewers may look at everything and change nothing. */
export const requireAdmin = async (req: FastifyRequest): Promise<void> => {
  if (!req.admin) throw new HttpError(401, 'Sign in first');
  if (req.admin.role !== 'admin' && !['GET', 'HEAD'].includes(req.method)) throw new HttpError(403, 'Your account can only view');
};
export const actor = (req: FastifyRequest): string => req.admin?.name ?? req.mailbox?.address ?? 'anonymous';

async function identify(req: FastifyRequest): Promise<void> {
  const bearer = /^Bearer (am_[\w-]{20,100})$/.exec(req.headers.authorization ?? '')?.[1];
  if (bearer) {
    const t = await one(pool, 'UPDATE api_tokens SET used_at = now() WHERE token_hash = $1 AND (expires_at IS NULL OR expires_at > now()) RETURNING name, role', [sha256(bearer)]);
    if (!t) throw new HttpError(401, 'This API token is not valid');
    req.admin = { id: null, name: `token:${t.name}`, role: t.role, totp: false };
    return;
  }
  const admin = req.cookies[COOKIES.admin], user = req.cookies[COOKIES.user];
  if (admin) {
    const a = await one(pool,
      `SELECT a.id, a.email, a.role, a.totp_secret IS NOT NULL AS totp FROM sessions s JOIN admins a ON a.id = s.admin_id
        WHERE s.token_hash = $1 AND s.expires_at > now() AND a.active`, [sha256(admin)]);
    if (a) req.admin = { id: a.id, name: a.email, role: a.role, totp: a.totp };
  }
  if (user) {
    const m = await one(pool,
      `SELECT m.id, m.domain_id, m.local_part || '@' || d.name AS address FROM sessions s JOIN mailboxes m ON m.id = s.mailbox_id JOIN domains d ON d.id = m.domain_id
        WHERE s.token_hash = $1 AND s.expires_at > now() AND m.active AND d.active`, [sha256(user)]);
    if (m) req.mailbox = { mailboxId: m.id, domainId: m.domain_id, address: m.address };
  }
}

/** Entra ID tokens are JWTs, which start with "ey". Our own API tokens start with "am_". */
export const entraToken = (header: string | undefined): string | undefined => /^Bearer (ey[\w-]+\.[\w-]+\.[\w-]+)$/i.exec(header ?? '')?.[1];

/** Lets one path have two routes: GET /api/me/lists answers the add-in (Entra token) differently from the portal (cookie). */
const credential = {
  name: 'credential',
  storage: () => {
    const handlers: Record<string, any> = {};
    return { get: (key: string) => handlers[key] ?? null, set: (key: string, handler: any) => { handlers[key] = handler; } };
  },
  deriveConstraint: (req: { headers: { authorization?: string } }) => (entraToken(req.headers.authorization) ? 'entra' : undefined),
  validate: () => {},
};

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: log as any,
    logController: new LogController({ disableRequestLogging: true }),
    // Only the web container can reach this port, and it passes on the address the edge proxy determined.
    trustProxy: true,
    bodyLimit: 1_800_000,
    routerOptions: { constraints: { credential: credential as any } },
  });
  await app.register(cookie);
  await app.register(rateLimit, { global: true, max: 300, timeWindow: '1 minute' });
  app.decorateRequest('admin', null);
  app.decorateRequest('mailbox', null);

  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const origin = req.headers.origin;
    // The add-in lives on its own origin. Its routes take no cookies, only a token, so the CSRF rule is not needed there.
    if (req.routeOptions.config.addin) {
      reply.header('Vary', 'Origin');
      if (origin && config.entra?.origins.includes(origin)) reply.header('Access-Control-Allow-Origin', origin);
      else if (origin) throw new HttpError(403, 'Request from another site refused');
      return;
    }
    // CSRF, on top of SameSite=Strict: a browser request that changes something must come from our own pages.
    if (origin && !['GET', 'HEAD'].includes(req.method) && !req.url.startsWith('/api/x402/')) {
      let host = '';
      try { host = new URL(origin).host; } catch { /* an unreadable origin stays refused */ }
      if (host !== req.headers.host) throw new HttpError(403, 'Request from another site refused');
    }
    await identify(req);
  });

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, req, reply) => {
    if (err instanceof ZodError) {
      const issue = err.issues[0];
      const field = issue?.path.join('.') ?? '';
      return reply.code(400).send({ error: 'invalid_input', field, message: `${field ? `${field}: ` : ''}${issue?.message ?? 'Invalid input'}` });
    }
    if (err.code === '23505') return reply.code(409).send({ error: 'conflict', message: 'That already exists' });
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err, url: req.routeOptions.url }, 'request failed');
    return reply.code(status).send({ error: 'error', message: status === 500 ? 'Something went wrong on our side' : err.message });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'not_found', message: 'Not found' }));

  app.get('/api/health', async () => { await pool.query('SELECT 1'); return { ok: true }; });
  await app.register(publicRoutes);
  await app.register(authRoutes);
  await app.register(userRoutes);
  await app.register(adminRoutes);
  if (config.entra) await app.register(addinRoutes, config.entra);
  return app;
}
