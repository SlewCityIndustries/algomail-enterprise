// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { connect as tcp, type Socket } from 'node:net';
import { connect as tls, type ConnectionOptions } from 'node:tls';
import { createTransport } from 'nodemailer';
import { config, loadRelayCert } from './config.js';
import { one, type Queryable } from './db.js';
import { decrypt } from './crypto.js';
import type { Domain, Recipient } from './domains.js';
import { log } from './log.js';

/** Everything that talks to a protected domain's own mail system. */
type Backend = Pick<Domain, 'backend_hosts' | 'backend_port' | 'backend_tls' | 'backend_user' | 'backend_password'>;
const bare = (host: string): string => host.replace(/^\[|\]$/g, '');
let clientCert: ReturnType<typeof loadRelayCert> | undefined;
const tlsOptions = (b: Backend, host: string): ConnectionOptions => ({
  minVersion: 'TLSv1.2', rejectUnauthorized: b.backend_tls === 'verify',
  ...(/^[\d.]+$/.test(host) ? {} : { servername: host }),
  ...((clientCert ??= loadRelayCert()) ?? {}),
});

/** permanent: the backend refused this very message. Anything else (connection, login, connector) is worth a retry. */
export class RelayError extends Error {
  constructor(message: string, readonly permanent: boolean) { super(message); }
}
/**
 * Refusals that are about the gateway, not about the message. Exchange Online answers 5xx when a connector is
 * missing or its IP list is wrong; bouncing (possibly paid) mail for that would be a mistake the admin can still fix.
 */
const CONFIG_PROBLEM = /TenantAttribution|TenantInboundAttribution|5\.7\.(51|64|60[6-9]|6[1-4]\d)\b|relay(ing)? (access )?(denied|not permitted|not allowed)|unable to relay|authentication (is )?required|must issue a STARTTLS|banned sending IP|block ?list/i;
export function isPermanent(e: { responseCode?: number; command?: string; message?: string; response?: string }): boolean {
  return (e.responseCode ?? 0) >= 500 && /^(RCPT TO|DATA)$/.test(e.command ?? '') && !CONFIG_PROBLEM.test(`${e.response ?? ''} ${e.message ?? ''}`);
}

/** Hands one message to the first smart host that takes it; returns the answer. */
export async function relay(b: Backend, envelope: { from: string; to: string }, raw: Buffer): Promise<string> {
  let last: Error | null = null;
  for (const name of b.backend_hosts) {
    const host = bare(name);
    const transport = createTransport({
      host, port: b.backend_port, name: config.host, secure: b.backend_port === 465,
      requireTLS: b.backend_tls !== 'opportunistic', tls: tlsOptions(b, host),
      ...(b.backend_user ? { auth: { user: b.backend_user, pass: decrypt(b.backend_password) } } : {}),
      connectionTimeout: 15_000, greetingTimeout: 30_000, socketTimeout: 180_000,
    });
    try {
      const info = await transport.sendMail({ envelope: { from: envelope.from, to: [envelope.to] }, raw });
      return `${host}: ${info.response}`.slice(0, 500);
    } catch (err) {
      const e = err as Error & { responseCode?: number; command?: string; response?: string };
      const text = `${host}: ${e.response ?? e.message}`.slice(0, 500);
      if (isPermanent(e)) throw new RelayError(text, true);
      last = new RelayError(text, false);
      // After DATA the host may have the message although its answer got lost. Asking another host now would
      // risk a second copy, so leave it to the retry.
      if (e.command === 'DATA') break;
    } finally {
      transport.close();
    }
  }
  throw last ?? new RelayError('No smart host is set', false);
}

export interface Probe { code: number; text: string; tls: string | null; host: string }
/** A short SMTP conversation without a message: is the backend there, does it do TLS, would it take this recipient? */
async function converse(b: Backend, host: string, rcpt: string | null): Promise<Probe> {
  let socket: Socket = b.backend_port === 465 ? tls({ host, port: b.backend_port, ...tlsOptions(b, host) }) : tcp(b.backend_port, host);
  let onLine: ((line: string) => void) | null = null, onFail: ((e: Error) => void) | null = null, failed: Error | null = null;
  let buffer = '';
  const lines: string[] = [];
  const listen = (s: Socket) => {
    s.setTimeout(15_000, () => s.destroy(new Error('No answer within 15 seconds')));
    s.on('error', (e) => { failed = e; onFail?.(e); });
    s.on('close', () => { failed ??= new Error('The connection was closed'); onFail?.(failed); });
    s.on('data', (d: Buffer) => {
      buffer += d.toString('latin1');
      if (buffer.length > 100_000) return void s.destroy(new Error('The answer is too long'));
      for (let end; (end = buffer.indexOf('\n')) >= 0;) { lines.push(buffer.slice(0, end).trim()); buffer = buffer.slice(end + 1); }
      while (lines.length && onLine) onLine(lines.shift()!);
    });
  };
  const answer = (): Promise<{ code: number; text: string }> => new Promise((ok, fail) => {
    const got: string[] = [];
    const stop = () => { onLine = null; onFail = null; };
    onFail = (e) => { stop(); fail(e); };
    onLine = (line) => {
      got.push(line.slice(4));
      if (/^\d{3}-/.test(line)) return;
      stop(); ok({ code: Number(line.slice(0, 3)) || 0, text: got.join('\n') });
    };
    while (lines.length && onLine) onLine(lines.shift()!);
    if (failed && onFail) onFail(failed);
  });
  const say = (command: string) => { socket.write(`${command}\r\n`); return answer(); };
  const expect = (r: { code: number; text: string }, what: string) => {
    if (r.code >= 400 || !r.code) throw new Error(`${what}: ${r.code} ${r.text}`.slice(0, 400));
    return r;
  };
  listen(socket);
  try {
    expect(await answer(), 'Greeting');
    let hello = expect(await say(`EHLO ${config.host}`), 'EHLO');
    let secured = b.backend_port === 465 ? 'TLS' : null;
    if (!secured && /^STARTTLS$/im.test(hello.text)) {
      expect(await say('STARTTLS'), 'STARTTLS');
      socket.removeAllListeners(); buffer = ''; lines.length = 0;
      const plain = socket;
      socket = await new Promise<Socket>((ok, fail) => {
        const s = tls({ socket: plain, ...tlsOptions(b, host) }, () => { s.off('error', fail); ok(s); });
        s.once('error', fail);
        s.setTimeout(15_000, () => s.destroy(new Error('No answer within 15 seconds')));
      });
      listen(socket);
      secured = (socket as unknown as { getProtocol(): string | null }).getProtocol();
      hello = expect(await say(`EHLO ${config.host}`), 'EHLO');
    }
    if (!secured && b.backend_tls !== 'opportunistic') throw new Error('The backend does not offer STARTTLS');
    if (b.backend_user) {
      expect(await say(`AUTH PLAIN ${Buffer.from(`\0${b.backend_user}\0${decrypt(b.backend_password)}`).toString('base64')}`), 'Sign-in');
    }
    let result = { code: 250, text: 'Ready' };
    if (rcpt) {
      expect(await say(`MAIL FROM:<postage@${config.host}>`), 'MAIL FROM');
      result = await say(`RCPT TO:<${rcpt}>`);
    }
    socket.end('QUIT\r\n');
    return { ...result, text: result.text.slice(0, 400), tls: secured, host };
  } finally {
    socket.setTimeout(2000, () => socket.destroy());
    if (failed) socket.destroy();
  }
}
/** Tries the smart hosts in order until one gives an answer. */
export async function probe(b: Backend, rcpt: string | null): Promise<Probe> {
  let last: Error = new Error('No smart host is set');
  for (const host of b.backend_hosts) {
    try { return await converse(b, bare(host), rcpt); } catch (e) { last = new Error(`${host}: ${(e as Error).message}`); }
  }
  throw last;
}

export type Existence = 'yes' | 'no' | 'unknown';
/** Whether the backend has this recipient. A backend that is down makes nobody disappear: old answers stay good. */
export async function recipientExists(q: Queryable, r: Recipient): Promise<Existence> {
  if (r.mailbox) {
    if (!r.mailbox.active) return 'no';
    if (r.domain.recipient_check !== 'probe') return 'yes';
  }
  if (r.domain.recipient_check !== 'probe') return r.domain.recipient_check === 'any' ? 'yes' : 'no';
  const known = await one(q,
    `SELECT found, checked_at > now() - CASE WHEN found THEN interval '1 day' ELSE interval '10 minutes' END AS fresh FROM recipient_checks WHERE address = $1`, [r.address]);
  if (known?.fresh) return known.found ? 'yes' : 'no';
  try {
    const p = await probe(r.domain, r.address);
    if (p.code >= 400 && p.code < 500 || CONFIG_PROBLEM.test(p.text)) throw new Error(`${p.code} ${p.text}`);
    const found = p.code < 400;
    await q.query('INSERT INTO recipient_checks (address, found) VALUES ($1,$2) ON CONFLICT (address) DO UPDATE SET found = $2, checked_at = now()', [r.address, found]);
    return found ? 'yes' : 'no';
  } catch (err) {
    log.warn({ err, domain: r.domain.name }, 'could not ask the backend about a recipient');
    return known?.found || r.mailbox ? 'yes' : 'unknown';
  }
}
