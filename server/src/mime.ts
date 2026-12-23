// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { authenticate, dkimSign } from 'mailauth';
import { simpleParser } from 'mailparser';
import MailComposer from 'nodemailer/lib/mail-composer';
import { config } from './config.js';
import { parseAddress } from './address.js';

/** Set on everything this gateway relays. Seen again on incoming mail, it means a routing loop. */
export const LOOP_HEADER = 'X-AlgoMail-Gateway';
/** Set on challenges, so that other gateways recognise them. */
export const CHALLENGE_HEADER = 'X-AlgoMail-Challenge';
export type Resolver = (name: string, rr: string) => Promise<any>;

export interface Attachment { name: string; type: string; size: number }
export interface ParsedMail {
  fromAddr: string; fromName: string; replyTo: string; subject: string; messageId: string | null;
  to: string[]; text: string; html: string; attachments: Attachment[]; nested: Buffer[];
  header: (name: string) => string;
}

export async function parseMail(raw: Buffer): Promise<ParsedMail> {
  // skipHtmlToText: this input is hostile, and converting HTML is the one expensive step. plainText() is enough here.
  const m = await simpleParser(raw, { skipTextToHtml: true, skipHtmlToText: true, skipImageLinks: true });
  const from = m.from?.value ?? [];
  // Several From addresses cannot be tied to one sender, so such mail counts as having none.
  const only = from.length === 1 ? parseAddress(from[0]?.address ?? '') : null;
  const lists = [m.to, m.cc, m.bcc].flat().flatMap((l) => l?.value ?? []);
  return {
    fromAddr: only?.address ?? '',
    fromName: clean(from[0]?.name ?? '', 200),
    replyTo: parseAddress(m.replyTo?.value[0]?.address ?? '')?.address ?? '',
    subject: clean(m.subject ?? '', 500),
    messageId: m.messageId ? clean(m.messageId, 500) : null,
    to: lists.flatMap((a) => [a, ...(a.group ?? [])]).flatMap((a) => parseAddress(a.address ?? '')?.address ?? []),
    text: m.text ?? '',
    html: m.html || '',
    attachments: m.attachments.map((a) => ({ name: clean(a.filename ?? '', 200), type: a.contentType, size: a.size })),
    nested: m.attachments.filter((a) => a.contentType === 'message/rfc822').map((a) => a.content),
    header: (name) => {
      const line = m.headerLines.find((h) => h.key === name.toLowerCase())?.line ?? '';
      return line.slice(line.indexOf(':') + 1).trim();
    },
  };
}

/** One line of printable text: no control characters, no bidi overrides, and no NUL (PostgreSQL rejects it). */
export const clean = (s: string, max: number): string =>
  s.replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim().slice(0, max);

/** A readable extract for the portal. Plain text only: nothing a sender writes is ever shown as HTML. */
export function plainText(m: Pick<ParsedMail, 'text' | 'html'>, max: number): string {
  const text = m.text.trim() ? m.text : stripTags(m.html.slice(0, 300_000))
    .replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#0?39;/g, "'").replace(/&amp;/gi, '&');
  return text.slice(0, 300_000).replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, '').replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n +/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
}
/** One pass from left to right, so that no input, however malformed, takes more than linear time. */
function stripTags(html: string): string {
  const out: string[] = [];
  const lower = html.toLowerCase();
  for (let at = 0; at < html.length;) {
    const open = html.indexOf('<', at);
    out.push(html.slice(at, open < 0 ? html.length : open));
    if (open < 0) break;
    const close = html.indexOf('>', open);
    if (close < 0) break;
    const name = /^<\/?([a-z][a-z0-9]{0,20})/i.exec(html.slice(open, open + 24))?.[1]?.toLowerCase() ?? '';
    const ends = html[open + 1] === '/';
    at = close + 1;
    if (!ends && /^(style|script|head|title)$/.test(name)) {   // nothing in these is text
      at = lower.indexOf(`</${name}`, at);
      if (at < 0) break;
    } else out.push(/^(br|p|div|tr|li|h[1-6])$/.test(name) && (ends || name === 'br') ? '\n' : ' ');
  }
  return out.join('');
}

export const isAutomatic = (m: ParsedMail): boolean => {
  const submitted = m.header('auto-submitted').toLowerCase();
  return (!!submitted && !submitted.startsWith('no')) || /multipart\/report/i.test(m.header('content-type')) || /auto[_-]?reply|junk/i.test(m.header('precedence'));
};
export const isList = (m: ParsedMail): boolean =>
  !!m.header('list-id') || !!m.header('list-unsubscribe') || /bulk|list/i.test(m.header('precedence'));

export interface AuthResult {
  ok: boolean;           // the From domain is proven by DMARC, aligned DKIM, aligned SPF or a trusted ARC seal
  by: string;            // which of these proved it
  policy: string;        // DMARC policy of the From domain, or 'none'
  spf: string; dkim: string; dmarc: string; arc: string;
  tempError: boolean;
  headers: string;       // Authentication-Results, Received-SPF and our ARC set
}
export interface Dkim { key: string }

/**
 * Checks SPF, DKIM, DMARC and ARC, and seals the result with ARC, so that the backend can still see what was true
 * when the mail arrived here. Relaying breaks SPF; the message itself is never changed, so DKIM stays intact.
 */
export async function checkAuth(
  raw: Buffer, env: { ip: string; helo: string; sender: string }, fromAddr: string, dkim: Dkim | null,
  trustedSealers: string[] = [], resolver?: Resolver,
): Promise<AuthResult> {
  const r = await authenticate(raw, {
    ip: env.ip, helo: env.helo, sender: env.sender, mta: config.host,
    rejectRsaSha1: true, disableBimi: true,
    ...(dkim ? { seal: { signingDomain: config.host, selector: config.dkimSelector, privateKey: dkim.key } } : {}),
    ...(resolver ? { resolver } : {}),
  } as Parameters<typeof authenticate>[1]);
  const fromDomain = parseAddress(fromAddr)?.domain ?? '';
  const spf = (r.spf && r.spf.status.result) || 'none';
  const dmarc = (r.dmarc && r.dmarc.status.result) || 'none';
  const arc = (r.arc && r.arc.status.result) || 'none';
  const signatures = r.dkim?.results ?? [];
  // underSized: the l= tag leaves part of the body unsigned, so anyone could have appended text.
  const dkimAligned = signatures.some((d) => d.status.result === 'pass' && d.status.aligned && !d.status.underSized);
  const envDomain = parseAddress(env.sender)?.domain ?? '';
  const spfAligned = spf === 'pass' && !!envDomain &&
    (envDomain === fromDomain || envDomain.endsWith(`.${fromDomain}`) || fromDomain.endsWith(`.${envDomain}`));
  // The chain says what the forwarder saw. Every seal must be from a sealer we trust: anybody can write a valid seal.
  const seen = r.arc && arc === 'pass' ? r.arc.authenticationResults?.dmarc : null;
  const sealers = headerFields(raw, 'arc-seal').map((h) => /(?:^|;)\s*d\s*=\s*([^;\s]+)/i.exec(h)?.[1]?.toLowerCase() ?? '');
  const arcOk = seen?.result === 'pass' && seen.header?.from?.toLowerCase() === fromDomain && sealers.length > 0 && sealers.every((d) => trustedSealers.includes(d));
  const by = !fromDomain ? '' : dmarc === 'pass' ? 'dmarc' : dkimAligned ? 'dkim' : dmarc === 'none' && spfAligned ? 'spf' : arcOk ? 'arc' : '';
  return {
    ok: !!by, by, policy: (r.dmarc && r.dmarc.policy) || 'none',
    spf, dmarc, arc, dkim: signatures.map((d) => d.status.result).join(',') || 'none',
    tempError: [spf, dmarc, ...signatures.map((d) => d.status.result)].includes('temperror'),
    headers: r.headers ?? '',
  };
}

export async function signDkim(raw: Buffer, dkim: Dkim): Promise<Buffer> {
  const { signatures, errors } = await dkimSign(raw, {
    signatureData: [{ signingDomain: config.host, selector: config.dkimSelector, privateKey: dkim.key }],
  });
  if (!signatures) throw new Error(`DKIM signing failed: ${errors.map((e) => e.err?.message).join('; ')}`);
  return Buffer.concat([Buffer.from(signatures), raw]);
}

export interface Compose {
  from: { name: string; address: string }; to: string; subject: string; text: string; html?: string | undefined;
  replyTo?: string | undefined; inReplyTo?: string | undefined; headers?: Record<string, string>;
}
export async function compose(m: Compose): Promise<Buffer> {
  return new Promise((ok, fail) => new MailComposer({
    from: m.from, to: m.to, subject: m.subject, text: m.text,
    ...(m.html ? { html: m.html } : {}),
    ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    ...(m.inReplyTo ? { inReplyTo: m.inReplyTo, references: m.inReplyTo } : {}),
    headers: m.headers ?? {},
    messageId: `<${crypto.randomUUID()}@${config.host}>`,
    newline: '\r\n',
    // Never let message content make the composer read local files or fetch URLs.
    disableFileAccess: true, disableUrlAccess: true,
  } as ConstructorParameters<typeof MailComposer>[0]).compile().build((err: Error | null, buf: Buffer) => (err ? fail(err) : ok(buf))));
}

/** The original, byte for byte, with our findings on top. */
export function buildRelay(raw: Buffer, m: { authHeaders: string; status: string; score: string }): Buffer {
  return Buffer.concat([Buffer.from(
    `${LOOP_HEADER}: ${config.host}\r\nX-AlgoMail-Status: ${m.status}\r\nX-AlgoMail-Spam-Score: ${m.score}\r\n${m.authHeaders}`, 'latin1'), raw]);
}

/** Removes header fields that only this gateway may write. Otherwise a sender could fake our verdict to the backend. */
export function dropForged(raw: Buffer): Buffer {
  const { fields, body } = splitMessage(raw);
  const forged = (f: string) => /^x-algomail-(status|spam-score)$/.test(fieldName(f)) ||
    (fieldName(f) === 'authentication-results' && f.slice(f.indexOf(':') + 1).trim().toLowerCase().split(/[;\s]/)[0] === config.host);
  return fields.some(forged) ? Buffer.concat([Buffer.from(fields.filter((f) => !forged(f)).join('\r\n') + '\r\n\r\n', 'latin1'), body]) : raw;
}

/** All fields of that name, unfolded, newest first. */
export const headerFields = (raw: Buffer, name: string): string[] =>
  splitMessage(raw).fields.filter((f) => fieldName(f) === name).map((f) => f.slice(f.indexOf(':') + 1).replace(/\r\n[ \t]+/g, ' ').trim());
export const messageBody = (raw: Buffer): Buffer => splitMessage(raw).body;

const fieldName = (f: string): string => f.slice(0, f.indexOf(':')).trim().toLowerCase();
/** latin1 keeps every byte as it was, whatever the charset. */
function splitMessage(raw: Buffer): { fields: string[]; body: Buffer } {
  const end = raw.indexOf('\r\n\r\n');
  const head = raw.subarray(0, end < 0 ? raw.length : end).toString('latin1');
  return { fields: head.split(/\r\n(?![ \t])/).filter((f) => f.includes(':')), body: end < 0 ? Buffer.alloc(0) : raw.subarray(end + 4) };
}
