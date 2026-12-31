// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { SMTPServer } from 'smtp-server';
import { config } from './config.js';
import { audit, one, pool, rows, tx } from './db.js';
import { readBounceAddress } from './crypto.js';
import { parseAddress, ROLE_ADDRESSES } from './address.js';
import { findRecipient, type Recipient } from './domains.js';
import { isLearnAddress, learnFrom } from './learn.js';
import { acceptIncoming } from './messages.js';
import { checkAuth, dropForged, parseMail, type Dkim, type Resolver } from './mime.js';
import { getSettings } from './settings.js';
import { scoreMail } from './spam.js';
import { log } from './log.js';

const smtpError = (code: number, message: string): Error => Object.assign(new Error(message), { responseCode: code });

/**
 * The before-queue filter behind Postfix. Postfix passes a complete message on while the sending server still waits
 * for its answer, so whatever is said here goes straight back to it: 250 means "stored in the database", a 4xx
 * makes it try again later, and a 5xx makes it tell its own user. The gateway itself never bounces spam.
 */
export function createFilterServer(dkim: Dkim, resolver?: Resolver): SMTPServer {
  return new SMTPServer({
    name: 'gateway', banner: 'AlgoMail', logger: false, disabledCommands: ['AUTH', 'STARTTLS'],
    size: config.maxMessageBytes + 65_536,   // Postfix enforces the limit and then adds a Received field
    maxClients: 50, useXForward: true,       // Postfix reports the real client's address and HELO, which SPF needs

    onData(stream, session, done) {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => { if (!stream.sizeExceeded) chunks.push(c); });
      stream.on('error', (err) => done(err));
      stream.on('end', () => {
        if (stream.sizeExceeded) return done(smtpError(552, '5.3.4 The message is too large'));
        receive(Buffer.concat(chunks)).then((text) => done(null, text), (err: Error & { responseCode?: number }) => {
          if (!err.responseCode) log.error({ err }, 'could not store a message');
          done(err.responseCode ? err : smtpError(451, '4.3.0 Temporary failure, try again later'));
        });
      });

      async function receive(original: Buffer): Promise<string> {
        const envFrom = session.envelope.mailFrom ? session.envelope.mailFrom.address : '';
        const s = await getSettings(pool);
        const recipients = new Map<string, Recipient>();
        let learned = false;
        for (const { address } of session.envelope.rcptTo) {
          const a = parseAddress(address);
          if (a?.domain === config.host) {
            const bounced = readBounceAddress(a.local);
            if (bounced) { await recordBounce(bounced, original); continue; }
            if (await isLearnAddress(a.local)) { if (!learned) await learnFrom(original); learned = true; continue; }
          }
          const open = a?.domain === config.host && ROLE_ADDRESSES.has(a.local);
          const to = await findRecipient(pool, open ? s.postmasterAddress : address);
          // Only possible when a domain was removed between RCPT and DATA.
          if (!to) throw smtpError(554, '5.7.1 Relay access denied');
          recipients.set(to.address, open ? { ...to, open } : to);
        }
        if (!recipients.size) return '2.0.0 Noted';

        const raw = dropForged(original);
        const mail = await parseMail(raw);
        const clientIp = session.remoteAddress.replace(/^::ffff:/, '');
        const auth = await checkAuth(raw, { ip: clientIp, helo: session.hostNameAppearsAs || '', sender: envFrom }, mail.fromAddr, dkim, s.trustedArcSealers, resolver);
        // A DNS hiccup would make a good sender look unverified. Ask for another try, a few times. In monitor mode nothing
        // depends on it, so nobody has to wait.
        const enforcing = [...recipients.values()].some((r) => r.domain.mode === 'enforce');
        if (enforcing && auth.tempError && !auth.ok && !retriedEnough(`${clientIp} ${envFrom} ${mail.messageId}`)) {
          throw smtpError(451, '4.7.24 Temporary DNS failure while checking the sender, try again later');
        }
        const own = (await rows(pool, 'SELECT name FROM domains')).map((d) => d.name as string);
        const spam = scoreMail(mail, auth, own);
        const outcomes = await tx((c) => acceptIncoming(c, s, [...recipients.values()], { mail, raw, auth, spam, envFrom, clientIp }));
        for (const o of outcomes) {
          log.info({ ...o, to: o.address, address: undefined, from: mail.fromAddr, ip: clientIp, score: spam.score, spf: auth.spf, dkim: auth.dkim, dmarc: auth.dmarc, arc: auth.arc }, 'mail received');
        }
        // One answer has to do for all recipients. Refuse only if nobody gets the message; the portal shows the rest.
        if (outcomes.every((o) => o.outcome === 'block')) throw smtpError(550, '5.7.1 The recipient does not accept this message');
        return `2.0.0 ${outcomes.some((o) => o.outcome === 'hold') ? 'Held until the sender is confirmed' : 'Accepted'} ${outcomes.find((o) => o.id)?.id ?? ''}`;
      }
    },
  });
}

const dnsRetries = new Map<string, number>();
function retriedEnough(key: string): boolean {
  if (dnsRetries.size > 10_000) dnsRetries.clear();
  const n = (dnsRetries.get(key) ?? 0) + 1;
  dnsRetries.set(key, n);
  return n > 3;
}

/** A delivery report for one of our notices. The signed address shows which. */
async function recordBounce(outboxId: string, raw: Buffer): Promise<void> {
  const text = raw.toString('latin1');
  if (!/^Action:\s*failed/im.test(text) && /^Action:/im.test(text)) return;   // delayed or delivered: only information
  const reason = /^Diagnostic-Code:\s*(.+(?:\r?\n[ \t].+)*)/im.exec(text)?.[1]?.replace(/\s+/g, ' ').slice(0, 500) ?? 'The message bounced';
  const row = await one(pool,
    `UPDATE outbox SET status = 'bounced', last_error = $2 WHERE id = $1 AND status = 'sent' AND kind <> 'relay' RETURNING message_id, rcpt, kind`, [outboxId, reason]);
  if (row) await audit(pool, 'system', 'notice.bounced', row.message_id ?? outboxId, { kind: row.kind, rcpt: row.rcpt, reason });
}
