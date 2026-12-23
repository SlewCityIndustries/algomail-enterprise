// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { argon2, createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';

export const sha256 = (data: string | Buffer): Buffer => createHash('sha256').update(data).digest();
export const randomToken = (): string => randomBytes(32).toString('base64url');

const mac = (purpose: string, id: string): Buffer =>
  createHmac('sha256', config.appSecret).update(`${purpose}:${id}`).digest();
export const safeEqual = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);

/** A pay link token: the message's uuid plus an HMAC. Nothing secret has to be stored, and ids seen on chain are useless. */
export function signId(purpose: 'pay', id: string): string {
  const raw = Buffer.from(id.replaceAll('-', ''), 'hex');
  return Buffer.concat([raw, mac(purpose, id).subarray(0, 18)]).toString('base64url');
}
export function readSignedId(purpose: 'pay', token: string): string | null {
  const buf = Buffer.from(token, 'base64url');
  if (buf.length !== 34) return null;
  const id = hexToUuid(buf.subarray(0, 16).toString('hex'));
  return safeEqual(buf.subarray(16), mac(purpose, id).subarray(0, 18)) ? id : null;
}

/** Envelope sender of our notices, so that a bounce can be traced to one. Hex: mail systems may change case. */
export const bounceAddress = (outboxId: string): string =>
  `bounce+${outboxId.replaceAll('-', '')}${mac('bounce', outboxId).toString('hex').slice(0, 16)}@${config.host}`;
export function readBounceAddress(localPart: string): string | null {
  const m = /^bounce\+([0-9a-f]{32})([0-9a-f]{16})$/.exec(localPart.toLowerCase());
  if (!m) return null;
  const id = hexToUuid(m[1]!);
  return safeEqual(Buffer.from(m[2]!), Buffer.from(mac('bounce', id).toString('hex').slice(0, 16))) ? id : null;
}
const hexToUuid = (h: string): string => h.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

/** AES-256-GCM for the few secrets that must be readable again: smart host passwords and TOTP seeds. */
const boxKey = (): Buffer => createHmac('sha256', config.appSecret).update('secret-box').digest();
export function encrypt(text: string): string {
  if (!text) return '';
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', boxKey(), iv);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}
export function decrypt(sealed: string): string {
  if (!sealed) return '';
  const buf = Buffer.from(sealed, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', boxKey(), buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}

/** Argon2id in the standard text format. */
const COST = { memory: 19456, passes: 2, parallelism: 1 };
const derive = (password: string, nonce: Buffer): Promise<Buffer> =>
  new Promise((ok, fail) => argon2('argon2id', { message: password, nonce, tagLength: 32, ...COST }, (err, key) => (err ? fail(err) : ok(key))));
const b64 = (b: Buffer): string => b.toString('base64').replace(/=+$/, '');
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `$argon2id$v=19$m=${COST.memory},t=${COST.passes},p=${COST.parallelism}$${b64(salt)}$${b64(await derive(password, salt))}`;
}
const DUMMY = `$argon2id$v=19$$${b64(Buffer.alloc(16))}$${b64(Buffer.alloc(32))}`;
/** Does the same work for unknown accounts, so that response time does not reveal which exist. */
export async function checkPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const [, , , , salt, key] = (stored || DUMMY).split('$');
  const same = safeEqual(await derive(password, Buffer.from(salt!, 'base64')), Buffer.from(key!, 'base64'));
  return same && !!stored;
}

// ---- Time-based one-time passwords (RFC 6238: SHA-1, 6 digits, 30 seconds) ----------------------------------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function newTotpSecret(): string {
  return [...randomBytes(32)].map((b) => B32[b & 31]).join('');
}
function unbase32(text: string): Buffer {
  const bits = [...text].map((c) => B32.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
}
export function totpCode(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', unbase32(secret)).update(counter).digest();
  return String((h.readUInt32BE(h[19]! & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
/** The time step a code belongs to, allowing one step of clock difference, or null. Codes up to `lastStep` are used up. */
export function checkTotp(secret: string, code: string, lastStep = 0, now = Date.now()): number | null {
  const step = Math.floor(now / 30_000);
  return [step, step - 1, step + 1].find((s) => s > lastStep && safeEqual(Buffer.from(totpCode(secret, s)), Buffer.from(code))) ?? null;
}
