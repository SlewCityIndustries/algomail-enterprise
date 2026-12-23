// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { z } from 'zod';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse, SupportedResponse } from '@x402/core/types';
import type { PoolClient } from 'pg';
import { config } from './config.js';
import { one, pool, tx } from './db.js';
import { sha256, signId } from './crypto.js';
import { clean, compose } from './mime.js';
import { scoreMail } from './spam.js';
import { recipientExists } from './backend.js';
import { ensureMailbox, findRecipient, postageFor } from './domains.js';
import { checkLists } from './lists.js';
import { insertMessage, storeContent } from './messages.js';
import { offers, type Offer } from './pricing.js';
import { algorandCaip2, getSettings, type Settings } from './settings.js';
import { decodeSigned, sameNetwork } from './algorand.js';
import { markX402Confirmed, markX402Failed } from './payments.js';
import { parseAddress } from './address.js';
import { log } from './log.js';

/**
 * Payments by software agents over HTTP (x402). An agent can post an email and its postage in one request, or pay
 * for an email that is already held. x402's Algorand scheme moves ASAs only, so agents pay in USDC.
 */
const email = z.string().max(254).refine((v) => parseAddress(v) !== null, 'is not a valid email address');
export const sendSchema = z.object({
  to: email,
  subject: z.string().trim().min(1).max(300),
  text: z.string().max(500_000).default(''),
  html: z.string().max(1_000_000).optional(),
  from_name: z.string().trim().max(100).default(''),
  reply_to: email,
}).refine((m) => m.text.trim() || m.html?.trim(), { message: 'needs text or html', path: ['text'] });
export type SendBody = z.infer<typeof sendSchema>;

const facilitator = (s: Settings) => new HTTPFacilitatorClient({ url: s.facilitatorUrl, timeoutMs: 45_000 });
let supportedCache: { url: string; at: number; value: SupportedResponse } | null = null;
export async function supportedKinds(s: Settings): Promise<SupportedResponse> {
  if (supportedCache?.url === s.facilitatorUrl && Date.now() - supportedCache.at < 600_000) return supportedCache.value;
  const value = await facilitator(s).getSupported();
  supportedCache = { url: s.facilitatorUrl, at: Date.now(), value };
  return value;
}

export interface Reply { status: number; headers?: Record<string, string>; body: object }
interface Sale {
  url: string; description: string; payTo: string; offer: Offer | undefined;
  /** What the payment is for. The same payment may be repeated for the same thing, not for another. */
  contentHash: Buffer;
  /** Puts the message into 'settling' before any money moves; null if somebody else was faster. */
  reserve: (c: PoolClient) => Promise<string | null>;
}

export async function handleSend(body: SendBody, header: string | undefined, ip: string): Promise<Reply> {
  const s = await getSettings(pool);
  if (!s.x402Enabled) return { status: 404, body: { error: 'disabled', message: 'This server takes no x402 payments.' } };
  const to = await findRecipient(pool, body.to);
  const exists = to ? await recipientExists(pool, to) : 'no';
  if (!to || exists === 'no') return { status: 404, body: { error: 'unknown_recipient', message: 'There is no such mailbox here.' } };
  if (exists === 'unknown') return { status: 503, headers: { 'Retry-After': '300' }, body: { error: 'backend_unavailable', message: 'Nothing was charged. Try again later.' } };
  const from = parseAddress(body.reply_to)!.address;
  // reply_to proves nothing, so allow entries do not count here, but block entries do.
  const listed = await checkLists(pool, { domainId: to.domain.id, mailboxId: to.mailbox?.id ?? null }, { from }, false);
  const spam = scoreMail({ subject: body.subject, text: body.text, html: body.html ?? '', fromAddr: from, fromName: body.from_name, replyTo: '', attachments: [] });
  if (listed.action === 'block' || spam.score >= s.spamBlockScore) return { status: 422, body: { error: 'refused', message: 'The recipient does not accept this message.' } };

  const postage = postageFor(to.domain, to.mailbox);
  return sell(s, header, {
    url: `${config.publicUrl}/api/x402/send`, description: `Deliver one email to ${to.address}`, payTo: to.domain.pay_to_algorand,
    offer: offers(s, postage).find((o) => o.symbol === 'USDC'),
    contentHash: sha256(JSON.stringify([to.address, body.subject, body.text, body.html ?? '', body.from_name, from])),
    reserve: async (c) => {
      const mail = { fromAddr: from, fromName: clean(body.from_name, 100), subject: clean(body.subject, 300), messageId: null };
      const raw = await compose({
        from: { name: `${mail.fromName || from} via ${config.siteName}`, address: `agent@${config.host}` },
        to: to.address, replyTo: from, subject: mail.subject, text: body.text || 'This message is in HTML format.', html: body.html,
      });
      if (to.domain.recipient_check !== 'any') await ensureMailbox(c, to);
      return insertMessage(c, to, {
        source: 'x402', status: 'settling', reason: 'Payment is settling', contentId: await storeContent(c, raw), days: to.domain.hold_days,
        envFrom: '', mail, size: raw.length, clientIp: ip, spam, postage,
      });
    },
  });
}

export async function handleRelease(messageId: string, header: string | undefined): Promise<Reply> {
  const s = await getSettings(pool);
  if (!s.x402Enabled) return { status: 404, body: { error: 'disabled', message: 'This server takes no x402 payments.' } };
  const m = await one(pool,
    `SELECT m.*, d.pay_to_algorand FROM messages m JOIN domains d ON d.id = m.domain_id WHERE m.id = $1`, [messageId]);
  if (!m || !['held', 'settling', 'released'].includes(m.status)) return { status: 410, body: { error: 'not_payable', message: 'This message can no longer be delivered.' } };
  if (!header && m.status !== 'held') return { status: 200, body: { status: m.status === 'released' ? 'accepted' : 'settling' } };
  return sell(s, header, {
    url: `${config.publicUrl}/api/x402/pay/${signId('pay', m.id)}`, description: `Deliver the held email to ${m.rcpt_addr}`, payTo: m.pay_to_algorand,
    offer: offers(s, { usdc: m.postage_usdc, algo: null })[0], contentHash: sha256(m.id),
    reserve: async (c) => (await one(c, `UPDATE messages SET status = 'settling' WHERE id = $1 AND status = 'held' RETURNING id`, [m.id]))?.id ?? null,
  });
}

/** The x402 "exact" exchange: ask, verify, reserve, settle. */
async function sell(s: Settings, header: string | undefined, sale: Sale): Promise<Reply> {
  const { offer } = sale;
  const network = algorandCaip2(s);
  const kind = offer && sale.payTo ? (await supportedKinds(s).catch(() => null))?.kinds.find((k) => k.x402Version === 2 && k.scheme === 'exact' && sameNetwork(k.network, network)) : undefined;
  if (!offer || !kind) return { status: 503, body: { error: 'payments_not_available', message: 'No x402 payment option is available right now. Nothing was charged.' } };
  const req: PaymentRequirements = {
    scheme: 'exact', network: network as PaymentRequirements['network'], asset: offer.assetId, amount: String(offer.amount), payTo: sale.payTo, maxTimeoutSeconds: 120,
    // feePayer lets the facilitator sponsor the network fee, so agents need no ALGO.
    extra: { ...(kind.extra?.feePayer ? { feePayer: kind.extra.feePayer } : {}) },
  };
  const paymentRequired = (error: string): Reply => {
    const required: PaymentRequired = { x402Version: 2, error, resource: { url: sale.url, description: sale.description, mimeType: 'application/json' }, accepts: [req] };
    return { status: 402, headers: { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(required) }, body: required };
  };
  if (!header) return paymentRequired('PAYMENT-SIGNATURE header is required');

  let payload: PaymentPayload;
  let expected: ReturnType<typeof decodeSigned>;
  try {
    payload = decodePaymentSignatureHeader(header);
    if (payload.x402Version !== 2 || !payload.accepted || typeof payload.payload !== 'object') throw new Error('not an x402 v2 payload');
  } catch {
    return { status: 400, body: { error: 'malformed_payment', message: 'PAYMENT-SIGNATURE is not a valid x402 v2 payload.' } };
  }
  const payloadHash = sha256(JSON.stringify(payload.payload));
  const statusOf = (id: string) => ({ id, status_url: `${config.publicUrl}/api/public/pay/${signId('pay', id)}` });
  const earlier = await one(pool, `SELECT * FROM payments WHERE payload_hash = $1`, [payloadHash]);
  if (earlier) {
    // A retry after a lost response gets the same answer. The same payment for something else does not.
    if (earlier.receipt?.contentHash !== sale.contentHash.toString('hex')) return { status: 409, body: { error: 'payment_already_used' } };
    if (earlier.status === 'failed') return paymentRequired(earlier.error ?? 'This payment failed');
    const done = earlier.status === 'confirmed';
    return { status: done ? 200 : 202, body: { status: done ? 'accepted' : 'settling', ...statusOf(earlier.message_id) } };
  }
  const a = payload.accepted;
  if (a.scheme !== req.scheme || !sameNetwork(a.network, req.network) || a.asset !== req.asset || a.payTo !== req.payTo || a.amount !== req.amount) {
    return paymentRequired('The payment does not match the offer');
  }
  // Our own look at the signed transaction. It also gives the txid before settlement, which is what makes recovery
  // possible if the facilitator's answer never reaches us.
  try {
    const { paymentGroup, paymentIndex } = payload.payload as { paymentGroup: string[]; paymentIndex: number };
    expected = decodeSigned(Buffer.from(paymentGroup[paymentIndex]!, 'base64'));
  } catch {
    return paymentRequired('The payment group cannot be read');
  }
  if (expected.receiver !== req.payTo || expected.assetId !== req.asset || expected.amount < BigInt(req.amount) || !sameNetwork(expected.network, network)) {
    return paymentRequired('The signed transfer does not match the payment requirements');
  }

  const fac = facilitator(s);
  try {
    const verified = await fac.verify(payload, req);
    if (!verified.isValid) return paymentRequired(verified.invalidMessage ?? verified.invalidReason ?? 'Payment verification failed');
  } catch (err) {
    const e = err as { invalidReason?: string; invalidMessage?: string };
    if (e.invalidReason) return paymentRequired(e.invalidMessage ?? e.invalidReason);
    log.error({ err }, 'facilitator verify failed');
    return { status: 503, headers: { 'Retry-After': '30' }, body: { error: 'facilitator_unavailable', message: 'Nothing was charged. Try again shortly.' } };
  }

  // Store the message and the payment before any money moves.
  const payment = await tx(async (c) => {
    const id = await sale.reserve(c);
    return id && (await one(c,
      `INSERT INTO payments (message_id, method, status, network, asset_id, symbol, decimals, amount, payer, pay_to, txid, payload_hash, receipt)
       VALUES ($1,'x402','settling',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [id, network, req.asset, offer.symbol, offer.decimals, req.amount, expected.payer, req.payTo, expected.txid, payloadHash,
        JSON.stringify({ lastValid: expected.lastValid, contentHash: sale.contentHash.toString('hex') })]))!;
  }).catch((err: { code?: string }) => {
    if (err.code === '23505') return null;   // the same payment raced in on another request
    throw err;
  });
  if (!payment) return { status: 409, body: { error: 'already_being_paid', message: 'Nothing was charged for this request.' } };

  let settled: SettleResponse | null = null;
  let problem = '';
  try {
    settled = await fac.settle(payload, req);
    if (!settled.success) problem = settled.errorReason ?? 'settlement failed';
  } catch (err) {
    problem = (err as { errorReason?: string }).errorReason ?? (err as Error).message;
  }
  if (settled?.success) {
    await tx((c) => markX402Confirmed(c, payment, { facilitator: s.facilitatorUrl, settlement: settled }, null));
    return {
      status: 200, headers: { 'PAYMENT-RESPONSE': encodePaymentResponseHeader(settled) },
      body: { status: 'accepted', ...statusOf(payment.message_id), transaction: settled.transaction },
    };
  }
  log.warn({ payment: payment.id, problem }, 'x402 settlement did not succeed');
  // These reasons mean the facilitator refused before sending anything to the chain.
  if (/^invalid_/.test(problem) && !/settlement_failed|confirmation_failed/.test(problem)) {
    await tx((c) => markX402Failed(c, payment, problem));
    return paymentRequired(problem);
  }
  // Otherwise the transfer may still confirm. The reconciler watches the chain and delivers if it does.
  return { status: 202, body: { status: 'settling', ...statusOf(payment.message_id), message: 'The payment outcome is not known yet. Do not pay again; check status_url.' } };
}
