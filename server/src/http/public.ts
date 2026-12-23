// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import algosdk from 'algosdk';
import { z } from 'zod';
import { HttpError, limit, must } from './app.js';
import { config } from '../config.js';
import { one, pool, rows } from '../db.js';
import { readSignedId } from '../crypto.js';
import { formatAtomic } from '../pricing.js';
import { algorandCaip2, getSettings, NETWORKS } from '../settings.js';
import { handleRelease, handleSend, sendSchema } from '../x402.js';
import { bookByTxid, bookTransfer, postagePaid, quotesFor, serviceFeePaid, type Outcome } from '../payments.js';
import { broadcast, buildPayments, decodeSigned, feeNote, invoiceNote, sameNetwork, type PaymentPart } from '../algorand.js';
import { SERVICE_FEE, serviceFeeInfo } from '../service-fee.js';

/** Pages for senders, who have no account: the payment page and the x402 endpoints. */
export async function publicRoutes(app: FastifyInstance): Promise<void> {
  const tokenId = (req: FastifyRequest) => must(readSignedId('pay', z.object({ token: z.string().max(100) }).parse(req.params).token), 'This payment link is not valid');
  const signature = (req: FastifyRequest) => { const h = req.headers['payment-signature']; return Array.isArray(h) ? h[0] : h; };

  app.post('/api/x402/send', limit(60, '1 minute'), async (req, reply) => {
    const r = await handleSend(sendSchema.parse(req.body), signature(req), req.ip);
    return reply.code(r.status).headers(r.headers ?? {}).send(r.body);
  });
  app.post('/api/x402/pay/:token', limit(60, '1 minute'), async (req, reply) => {
    const r = await handleRelease(tokenId(req), signature(req));
    return reply.code(r.status).headers(r.headers ?? {}).send(r.body);
  });

  const payMessage = async (req: FastifyRequest) => must(await one(pool, 'SELECT * FROM messages WHERE id = $1', [tokenId(req)]), 'This message no longer exists');

  app.get('/api/public/pay/:token', async (req) => {
    const m = await payMessage(req);
    const s = await getSettings(pool);
    const payments = await rows(pool,
      `SELECT txid, status, symbol, amount, decimals, network, created_at FROM payments WHERE message_id = $1
       UNION ALL
       SELECT txid, 'confirmed', 'ALGO service fee', amount, 6, network, created_at FROM service_fees WHERE message_id = $1
       ORDER BY created_at`, [m.id]);
    const quotes = m.status === 'held' ? await quotesFor(pool, s, m.id) : [];
    const delivery = await one(pool, `SELECT status FROM outbox WHERE message_id = $1 AND kind = 'relay'`, [m.id]);
    return {
      // 'blocked' and 'deleted' are the recipient's business; the sender only learns that it is not payable.
      status: ['blocked', 'deleted'].includes(m.status) ? 'unavailable' : m.status,
      delivery: m.status === 'released' ? delivery?.status ?? 'queued' : null,
      siteName: config.siteName, to: m.rcpt_addr, from: m.from_addr, subject: m.subject, receivedAt: m.received_at, expiresAt: m.expires_at,
      network: s.algorandNetwork, note: invoiceNote(m.id),
      x402Url: s.x402Enabled && quotes.some((q) => q.symbol === 'USDC') ? `${config.publicUrl}/api/x402/pay/${z.object({ token: z.string() }).parse(req.params).token}` : null,
      serviceFee: { ...serviceFeeInfo(), note: feeNote(m.id), paid: await serviceFeePaid(pool, m.id) },
      postagePaid: await postagePaid(pool, m.id),
      options: quotes.map((q) => ({ id: q.id, symbol: q.symbol, assetId: q.asset_id, amount: q.amount, display: formatAtomic(q.amount, q.decimals), payTo: q.pay_to })),
      payments: payments.map((p) => ({
        txid: p.txid, status: p.status, display: `${formatAtomic(p.amount, p.decimals)} ${p.symbol}`, at: p.created_at,
        url: Object.values(NETWORKS).filter((n) => p.txid && n.caip2 === p.network).map((n) => n.explorer + p.txid)[0] ?? null,
      })),
    };
  });

  const quoteFor = async (messageId: string, quoteId: string) =>
    must(await one(pool, 'SELECT * FROM quotes WHERE id = $1 AND message_id = $2', [quoteId, messageId]), 'That payment option is no longer offered');
  /** What still has to be paid for a message: the postage in the chosen asset and the service fee, unless already paid. */
  const partsDue = async (messageId: string, q: Record<string, any>): Promise<PaymentPart[]> => [
    ...(await postagePaid(pool, messageId)) ? [] : [{ receiver: q.pay_to, assetId: q.asset_id, amount: BigInt(q.amount), note: invoiceNote(messageId) }],
    ...(await serviceFeePaid(pool, messageId)) ? [] : [{ receiver: SERVICE_FEE.address, assetId: '0', amount: SERVICE_FEE.microAlgos, note: feeNote(messageId) }],
  ];

  /** Unsigned transactions for the wallet. Building them here keeps node access and amounts out of the browser. */
  app.post('/api/public/pay/:token/build', limit(20, '1 minute'), async (req) => {
    const m = await payMessage(req);
    if (m.status !== 'held') throw new HttpError(409, 'This message is not waiting for a payment');
    const b = z.object({ optionId: z.uuid(), sender: z.string().refine((a) => algosdk.isValidAddress(a), 'is not an Algorand address') }).parse(req.body);
    const parts = await partsDue(m.id, await quoteFor(m.id, b.optionId));
    if (!parts.length) throw new HttpError(409, 'This message is already paid for');
    try {
      return await buildPayments(await getSettings(pool), b.sender, parts);
    } catch (err) {
      req.log.error({ err }, 'could not build a payment');
      throw new HttpError(502, 'The Algorand node did not answer. Try again in a moment');
    }
  });

  app.post('/api/public/pay/:token/submit', limit(10, '1 minute'), async (req) => {
    const m = await payMessage(req);
    if (m.status !== 'held') throw new HttpError(409, 'This message is not waiting for a payment');
    const b = z.object({ optionId: z.uuid(), signed: z.array(z.string().max(20_000)).min(1).max(2) }).parse(req.body);
    const q = await quoteFor(m.id, b.optionId);
    const s = await getSettings(pool);
    const blobs = b.signed.map((x) => Buffer.from(x, 'base64'));
    let txns;
    try { txns = blobs.map((x) => decodeSigned(x)); } catch { throw new HttpError(400, 'The signed transaction cannot be read'); }
    // Relay only exactly what is still due, as built above; this endpoint is no general-purpose broadcaster.
    const due = await partsDue(m.id, q);
    const matches = (t: (typeof txns)[number], p: PaymentPart) =>
      t.receiver === p.receiver && t.assetId === p.assetId && t.amount >= p.amount && t.note === p.note;
    if (!due.length || txns.length !== due.length || !due.every((p, i) => matches(txns[i]!, p))
      || txns.some((t) => !sameNetwork(t.network, algorandCaip2(s)) || t.payer !== txns[0]!.payer)
      || (txns.length > 1 && (!txns[0]!.group || txns.some((t) => t.group !== txns[0]!.group)))) {
      throw new HttpError(400, 'The signed transactions are not the requested payment');
    }
    let round: number;
    try {
      round = await broadcast(s, blobs, txns[0]!.txid);
    } catch (err) {
      const text = String((err as Error).message);
      req.log.warn({ txid: txns[0]!.txid, text }, 'broadcast failed');
      if (/overspend|underflow|below min|balance/i.test(text)) {
        throw new HttpError(402, `Your account does not hold enough ${q.symbol === 'ALGO' ? 'ALGO' : `${q.symbol} or ALGO`}, including the 0.1 ALGO service fee and the network fee`);
      }
      if (/must optin|missing from/i.test(text)) throw new HttpError(402, `Your account has not opted in to ${q.symbol}`);
      if (/group/i.test(text)) throw new HttpError(400, 'The wallet changed the transactions while signing, so the network refused them. Nothing was charged. Please pay from another wallet below');
      // It may still confirm. The watcher will book it, and the page keeps polling.
      return { outcome: 'pending', txid: txns[0]!.txid };
    }
    // The service fee first, so that booking the postage releases the message.
    let outcome: Outcome = 'unmatched';
    for (const t of [...txns].sort((x, y) => Number(y.receiver === SERVICE_FEE.address) - Number(x.receiver === SERVICE_FEE.address))) {
      outcome = await bookTransfer(q.network, { ...t, round }, 'pay page');
    }
    return { outcome, txid: txns[0]!.txid };
  });

  app.post('/api/public/pay/:token/check', limit(10, '1 minute'), async (req) => {
    const m = await payMessage(req);
    const { txid } = z.object({ txid: z.string().trim().regex(/^[A-Z2-7]{52}$/, 'is not an Algorand transaction id') }).parse(req.body);
    return { outcome: await bookByTxid(await getSettings(pool), txid, m.id) };
  });
}
