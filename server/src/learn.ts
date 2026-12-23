// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { count, tx, pool } from './db.js';
import { config } from './config.js';
import { safeEqual } from './crypto.js';
import { parseAddress } from './address.js';
import { addCorrespondents, addSentRef } from './correspondents.js';
import { ensureMailbox, findRecipient, type Recipient } from './domains.js';
import { isAutomatic, isList, parseMail, type ParsedMail } from './mime.js';
import { learnToken } from './settings.js';
import { log } from './log.js';

/**
 * How answers stay free. The backend sends a copy of outgoing mail to learn+<secret>@<gateway>: a mail flow rule in
 * Microsoft 365, a routing rule in Google Workspace, or a journal rule in Exchange. The gateway notes who was
 * written to and the Message-ID, and throws the copy away. It never relays outgoing mail itself.
 */
export async function isLearnAddress(local: string): Promise<boolean> {
  const m = /^learn\+([0-9a-f]{24})$/.exec(local.toLowerCase());
  return !!m && safeEqual(Buffer.from(m[1]!), Buffer.from(await learnToken(pool)));
}

/** An Exchange journal report: the envelope as text, and the original message attached. It also shows Bcc recipients. */
function readJournal(mail: ParsedMail): { sender: string; to: string[] } | null {
  if (!mail.nested.length || !/^Sender:/im.test(mail.text)) return null;
  const sender = /^Sender:\s*<?([^\s<>,]+@[^\s<>,]+)/im.exec(mail.text)?.[1] ?? '';
  return { sender, to: [...mail.text.matchAll(/^(?:To|Cc|Bcc|Recipient|On-Behalf-Of-Recipient):\s*<?([^\s<>,]+@[^\s<>,]+)/gim)].map((m) => m[1]!) };
}

export async function learnFrom(raw: Buffer): Promise<number> {
  const outer = await parseMail(raw);
  const journal = readJournal(outer);
  const mail = journal ? await parseMail(outer.nested[0]!) : outer;
  // An out-of-office answer to a spammer must not put the spammer on the list.
  if (isAutomatic(mail) || isList(mail)) return 0;
  const author = await findRecipient(pool, journal?.sender || mail.fromAddr);
  if (!author) { log.warn('a copy for learning was not from a protected domain'); return 0; }
  return learnRecipients(author, journal?.to ?? mail.to, mail.messageId);
}

export async function learnRecipients(author: Recipient, to: string[], messageId: string | null): Promise<number> {
  return tx(async (c) => {
    const outside: string[] = [];
    for (const address of new Set(to.slice(0, 500))) {
      const a = parseAddress(address);
      if (a && a.domain !== config.host && !(await findRecipient(c, a.address))) outside.push(a.address);
    }
    if (!outside.length) return 0;
    const mailbox = author.domain.learn_scope === 'user' ? (await ensureMailbox(c, author)).id : null;
    await addSentRef(c, messageId);
    await count(c, 'learned_mail');
    return addCorrespondents(c, author.domain.id, mailbox, outside, 'sent');
  });
}
