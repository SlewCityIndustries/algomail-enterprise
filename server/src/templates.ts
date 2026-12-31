// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { config } from './config.js';
import { formatAtomic } from './pricing.js';
import type { Quote } from './payments.js';

/** The texts of everything the gateway writes itself. */
const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export interface Mail { subject: string; text: string; html: string }

function page(heading: string, paragraphs: string[], button: { label: string; url: string } | null, footer: string): string {
  return `<!doctype html><html><body style="margin:0;background:#f4f5f7;padding:24px 12px;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1c2230">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center">
<table role="presentation" width="100%" style="max-width:560px;background:#fff;border:1px solid #dfe2e8;border-radius:10px" cellspacing="0" cellpadding="0"><tr><td style="padding:28px">
<h1 style="font-size:20px;line-height:1.3;margin:0 0 16px">${esc(heading)}</h1>
${paragraphs.map((p) => `<p style="margin:0 0 16px">${p}</p>`).join('\n')}
${button ? `<p style="margin:24px 0"><a href="${esc(button.url)}" style="display:inline-block;background:#1d3fbb;color:#fff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:8px">${esc(button.label)}</a></p>` : ''}
<p style="margin:0;font-size:13px;color:#5b6475">${footer}</p>
</td></tr></table></td></tr></table></body></html>`;
}
const about = (subject: string) => (subject ? `"${subject}"` : 'without a subject');

export function challengeMail(m: { rcptAddr: string; subject: string; quotes: Quote[]; holdDays: number; link: string; note: string; contact: string }): Mail {
  const prices = m.quotes.map((q) => `${formatAtomic(q.amount, q.decimals)} ${q.symbol}`).join(' or ');
  const mistake = (address: string) => `If you believe you received this request in error, please contact ${address} and request to be added to the whitelist.`;
  return {
    subject: `Your email to ${m.rcptAddr} is waiting`,
    text: `Your email ${about(m.subject)} to ${m.rcptAddr} has arrived, but it has not been delivered yet.

${m.rcptAddr} asks new senders for a small payment to keep spam out: ${prices}, paid on Algorand, plus a 0.1 ALGO service fee.
${m.note ? `\n${m.note}\n` : ''}
Pay and deliver your email:
${m.link}

Delivery is automatic once the payment confirms, usually within seconds. You do not need to send the email again. Unpaid mail is deleted after ${m.holdDays} days.
${m.contact ? `\n${mistake(m.contact)}\n` : ''}
If you did not write to ${m.rcptAddr}, ignore this message.
`,
    html: page('Your email is waiting', [
      `Your email ${esc(about(m.subject))} to <strong>${esc(m.rcptAddr)}</strong> has arrived, but it has not been delivered yet.`,
      `${esc(m.rcptAddr)} asks new senders for a small payment to keep spam out: <strong>${esc(prices)}</strong>, paid on Algorand, plus a 0.1 ALGO service fee.`,
      ...(m.note ? [esc(m.note).replace(/\n/g, '<br>')] : []),
      'Delivery is automatic once the payment confirms, usually within seconds. You do not need to send the email again.',
      ...(m.contact ? [mistake(`<a href="mailto:${esc(encodeURI(m.contact))}" style="color:#1d3fbb">${esc(m.contact)}</a>`)] : []),
    ], { label: 'Pay and deliver my email', url: m.link },
    `Unpaid mail is deleted after ${m.holdDays} days. If you did not write to ${esc(m.rcptAddr)}, ignore this message.`),
  };
}

export function bounceMail(m: { rcptAddr: string; subject: string; receivedAt: Date; reason: string }): Mail {
  return {
    subject: `Not delivered: ${m.subject}`,
    text: `Your email ${about(m.subject)} to ${m.rcptAddr}, sent ${m.receivedAt.toUTCString()}, could not be delivered.

The recipient's mail system said:
${m.reason}
`,
    html: page('Your email could not be delivered', [
      `Your email ${esc(about(m.subject))} to <strong>${esc(m.rcptAddr)}</strong>, sent ${esc(m.receivedAt.toUTCString())}, could not be delivered.`,
      `The recipient's mail system said:<br>${esc(m.reason)}`], null, 'This message was written automatically.'),
  };
}

export function loginMail(d: { link: string }): Mail {
  return {
    subject: `Sign in to ${config.siteName}`,
    text: `Open this link within 15 minutes to see your held mail and settings:
${d.link}

If you did not ask for it, ignore this message. Nobody can sign in without the link.
`,
    html: page(`Sign in to ${config.siteName}`, ['See your held mail, your lists and your postage.'], { label: 'Sign in', url: d.link },
      'The link works once, within 15 minutes. If you did not ask for it, ignore this message.'),
  };
}

export function adminInviteMail(d: { link: string; email: string }): Mail {
  return {
    subject: `Your administrator account on ${config.siteName}`,
    text: `Choose a password for ${d.email}:
${d.link}

The link works once and expires in 3 days.
`,
    html: page('Your administrator account', [`Choose a password for ${esc(d.email)}.`], { label: 'Choose a password', url: d.link }, 'The link works once and expires in 3 days.'),
  };
}

export function digestMail(d: { address: string; items: { from: string; subject: string; reason: string }[]; more: number }): Mail {
  const n = d.items.length + d.more;
  const link = `${config.publicUrl}/login`;
  return {
    subject: `${n} held ${n === 1 ? 'email' : 'emails'} for you`,
    text: `These emails to ${d.address} arrived since yesterday and are waiting:

${d.items.map((i) => `- ${i.from}: ${i.subject || '(no subject)'}\n  ${i.reason}`).join('\n')}
${d.more ? `\nand ${d.more} more.\n` : ''}
Deliver or delete them, or allow a sender for good:
${link}
`,
    html: page(`${n} held ${n === 1 ? 'email' : 'emails'} for you`, [
      `These emails to ${esc(d.address)} arrived since yesterday and are waiting:`,
      `<table role="presentation" width="100%" cellspacing="0" cellpadding="0">${d.items.map((i) =>
        `<tr><td style="padding:8px 0;border-top:1px solid #dfe2e8"><strong>${esc(i.subject || '(no subject)')}</strong><br><span style="font-size:14px;color:#5b6475">${esc(i.from)} · ${esc(i.reason)}</span></td></tr>`).join('')}</table>`,
      ...(d.more ? [`and ${d.more} more.`] : []),
    ], { label: 'Open my held mail', url: link }, 'You can switch this summary off in the portal under Settings.'),
  };
}
