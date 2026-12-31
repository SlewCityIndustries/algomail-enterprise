// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { createServer, type Server } from 'node:net';
import { count, pool } from './db.js';
import { config } from './config.js';
import { readBounceAddress } from './crypto.js';
import { parseAddress, ROLE_ADDRESSES } from './address.js';
import { recipientExists } from './backend.js';
import { findRecipient } from './domains.js';
import { isLearnAddress } from './learn.js';
import { getSettings, type Settings } from './settings.js';
import { log } from './log.js';

/** Counts events per key in fixed one-hour windows, per gateway process. */
export class HourlyLimit {
  private window = 0;
  private hits = new Map<string, number>();
  /** Whether the limit is used up. If not, takes n from it; the last one may go past it, or it could never pass. */
  over(key: string, max: number, now = Date.now(), n = 1): boolean {
    const window = Math.floor(now / 3600_000);
    if (window !== this.window || this.hits.size > 200_000) { this.window = window; this.hits.clear(); }
    const used = this.hits.get(key) ?? 0;
    if (used >= max) return true;
    if (n) this.hits.set(key, used + n);
    return false;
  }
}
const guessesPerIp = new HourlyLimit();
const strangersPerIp = new HourlyLimit();
const strangersPerSender = new HourlyLimit();

/**
 * Whether a message from somebody unknown is one too many. Asked after the message was checked (smtp-in.ts), because only then
 * is it known who sent it. Large providers send the mail of many companies from the same address, so counting all mail
 * there would delay senders that the company allowed or wrote to.
 */
export function tooManyStrangers(ip: string, sender: string, recipients: number, s: Settings): boolean {
  return strangersPerIp.over(ip, s.smtpPerIpPerHour, undefined, recipients)
    || (!!sender && strangersPerSender.over(sender.toLowerCase(), s.smtpPerSenderPerHour, undefined, recipients));
}
export const TOO_MUCH = '4.7.1 Too much mail from you right now, try again later';

// Whole replies with a number: in this place Postfix would turn DEFER_IF_PERMIT into a permanent refusal.
const TEMPORARY = '451 4.3.0 Temporary failure, try again later';

/** Accept, if Postfix's own checks of the sending server agree: a restriction class in postfix/entrypoint.sh. */
const STRICT = 'strict_checks';

/**
 * Answers Postfix for each RCPT TO, so that mail for unknown recipients is refused at once and never bounced.
 * Servers that ask for many unknown recipients are slowed down, or they could find out which addresses exist.
 * In monitor mode the unknown recipient is the only refusal: no limits and no strict checks, as if the gateway were not there.
 */
export async function checkRecipient(a: Record<string, string>): Promise<string> {
  const address = parseAddress(a.recipient ?? '');
  if (!address) return '553 5.1.3 The recipient address is not valid';
  const s = await getSettings(pool);
  if (address.domain === config.host) {
    if (readBounceAddress(address.local) || await isLearnAddress(address.local)) return 'OK';
    if (!ROLE_ADDRESSES.has(address.local) || !s.postmasterAddress) {
      return `550 5.1.1 Nobody reads mail to this address. To deliver a held email, use the link in our message`;
    }
  }
  const to = address.domain === config.host ? null : await findRecipient(pool, address.address);
  const monitor = to?.domain.mode === 'monitor';
  if (address.domain === config.host) return STRICT;
  if (!to) return '554 5.7.1 Relay access denied';
  const ip = a.client_address ?? '';
  if (!monitor && guessesPerIp.over(ip, s.smtpPerIpPerHour, undefined, 0)) {
    count(pool, 'rate_limited');
    return `450 ${TOO_MUCH}`;
  }
  const exists = await recipientExists(pool, to);
  if (exists === 'unknown') return TEMPORARY;
  if (exists === 'no') {
    count(pool, 'unknown_recipient');
    if (!monitor) guessesPerIp.over(ip, s.smtpPerIpPerHour);
    return '550 5.1.1 No such mailbox';
  }
  return monitor ? 'OK' : STRICT;
}

/** Postfix policy protocol: name=value lines, an empty line, one "action=" answer. */
export function createPolicyServer(): Server {
  return createServer((socket) => {
    let buffer = '';
    let queue = Promise.resolve();
    socket.setTimeout(600_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 100_000) return socket.destroy();
      for (let end; (end = buffer.indexOf('\n\n')) >= 0;) {
        const attributes = Object.fromEntries(buffer.slice(0, end).split('\n').map((line) => {
          const eq = line.indexOf('=');
          return [line.slice(0, eq), line.slice(eq + 1)];
        }));
        buffer = buffer.slice(end + 2);
        queue = queue.then(() => checkRecipient(attributes)).catch((err) => {
          log.error({ err }, 'policy check failed');
          return TEMPORARY;
        }).then((action) => { socket.write(`action=${action}\n\n`); });
      }
    });
  });
}
