// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { audit, one, pool, rows, tx, type Queryable, type Row } from './db.js';
import { releaseMessage } from './messages.js';
import { offers } from './pricing.js';
import { algorandCaip2, getSettings, getValue, putValue, type Settings } from './settings.js';
import { FEE_NOTE_PREFIX, findInvoiceTransfers, indexerFor, lookupTransfer, messageIdFromFeeNote, messageIdFromNote, NOTE_PREFIX, type Transfer } from './algorand.js';
import { SERVICE_FEE } from './service-fee.js';
import { log } from './log.js';

export interface Quote {
  id: string; message_id: string; network: string; asset_id: string; symbol: string; decimals: number; amount: string; pay_to: string;
}

/**
 * The amounts asked for a held message. The postage was fixed when the message arrived, so a price change does not
 * touch links already sent. A new receiving address gets new quotes; payments to the old one still count.
 */
export async function quotesFor(q: Queryable, s: Settings, messageId: string): Promise<Quote[]> {
  const m = await one(q,
    'SELECT m.postage_usdc AS usdc, m.postage_algo AS algo, d.pay_to_algorand FROM messages m JOIN domains d ON d.id = m.domain_id WHERE m.id = $1', [messageId]);
  if (!m?.pay_to_algorand) return [];
  const network = algorandCaip2(s);
  for (const o of offers(s, m as { usdc: string | null; algo: string | null })) {
    await q.query(
      `INSERT INTO quotes (message_id, network, asset_id, symbol, decimals, amount, pay_to) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      [messageId, network, o.assetId, o.symbol, o.decimals, String(o.amount), m.pay_to_algorand]);
  }
  return rows<Quote & Row>(q, `SELECT * FROM quotes WHERE message_id = $1 AND network = $2 AND pay_to = $3 ORDER BY symbol DESC`, [messageId, network, m.pay_to_algorand]);
}

/** 'fee-due': the postage is paid, the service fee is not yet. 'postage-due': the other way round. */
export type Outcome = 'released' | 'partial' | 'surplus' | 'duplicate' | 'unmatched' | 'fee-due' | 'postage-due';

/** Whether the service fee for a message has arrived in full. */
export async function serviceFeePaid(q: Queryable, messageId: string): Promise<boolean> {
  return (await one(q, 'SELECT COALESCE(sum(amount), 0) >= $2::numeric AS paid FROM service_fees WHERE message_id = $1',
    [messageId, String(SERVICE_FEE.microAlgos)]))!.paid;
}
/** Whether confirmed on-chain payments in one asset cover the smallest quote in that asset. */
export async function postagePaid(q: Queryable, messageId: string): Promise<boolean> {
  return (await one(q,
    `SELECT EXISTS (SELECT 1 FROM payments p WHERE p.message_id = $1 AND p.method = 'onchain' AND p.status = 'confirmed'
       GROUP BY p.network, p.asset_id
       HAVING sum(p.amount) >= (SELECT min(q.amount) FROM quotes q WHERE q.message_id = $1 AND q.network = p.network AND q.asset_id = p.asset_id)) AS paid`,
    [messageId]))!.paid;
}

/**
 * Books a confirmed transfer and releases the message once it is covered. The note names the message; receiver and
 * asset must match a quote we issued. The unique (network, txid) index means that a transfer counts once, however
 * many paths report it: the pay page, a pasted transaction id or the watcher.
 */
export async function bookTransfer(network: string, t: Transfer, via: string): Promise<Outcome> {
  const feeFor = messageIdFromFeeNote(t.note);
  if (feeFor) return bookServiceFee(network, t, via, feeFor);
  const messageId = messageIdFromNote(t.note);
  if (!messageId || t.amount <= 0n) return 'unmatched';
  return tx(async (c) => {
    const message = await one(c, 'SELECT id FROM messages WHERE id = $1 FOR UPDATE', [messageId]);
    const quote = message && await one<Quote & Row>(c,
      'SELECT * FROM quotes WHERE message_id = $1 AND network = $2 AND asset_id = $3 AND pay_to = $4', [messageId, network, t.assetId, t.receiver]);
    if (!quote) return 'unmatched';
    const payment = await one(c,
      `INSERT INTO payments (message_id, method, status, network, asset_id, symbol, decimals, amount, payer, pay_to, txid, confirmed_round, confirmed_at, receipt)
       VALUES ($1,'onchain','confirmed',$2,$3,$4,$5,$6,$7,$8,$9,$10,now(),$11) ON CONFLICT DO NOTHING RETURNING id`,
      [messageId, network, t.assetId, quote.symbol, quote.decimals, String(t.amount), t.payer, t.receiver, t.txid, t.round, JSON.stringify({ note: t.note, via })]);
    if (!payment) return 'duplicate';
    const outcome: Outcome = !(await postagePaid(c, messageId)) ? 'partial' : !(await serviceFeePaid(c, messageId)) ? 'fee-due'
      : (await releaseMessage(c, messageId, 'paid')) ? 'released' : 'surplus';
    await audit(c, t.payer, `payment.${outcome}`, messageId, { txid: t.txid, symbol: quote.symbol, amount: String(t.amount), via });
    return outcome;
  });
}

/** Books the 0.1 ALGO service fee for a message, and releases the message if its postage is already paid. */
async function bookServiceFee(network: string, t: Transfer, via: string, messageId: string): Promise<Outcome> {
  if (t.receiver !== SERVICE_FEE.address || t.assetId !== '0' || t.amount <= 0n) return 'unmatched';
  return tx(async (c) => {
    // The fee account collects fees from every AlgoMail server; only this server's messages count here.
    const message = await one(c, 'SELECT id FROM messages WHERE id = $1 FOR UPDATE', [messageId]);
    if (!message || !(await one(c, 'SELECT 1 FROM quotes WHERE message_id = $1 AND network = $2 LIMIT 1', [messageId, network]))) return 'unmatched';
    const fee = await one(c,
      `INSERT INTO service_fees (message_id, network, txid, payer, pay_to, amount, confirmed_round, via)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING id`,
      [messageId, network, t.txid, t.payer, t.receiver, String(t.amount), t.round, via]);
    if (!fee) return 'duplicate';
    const outcome: Outcome = !(await serviceFeePaid(c, messageId)) ? 'partial' : !(await postagePaid(c, messageId)) ? 'postage-due'
      : (await releaseMessage(c, messageId, 'paid')) ? 'released' : 'surplus';
    await audit(c, t.payer, `service_fee.${outcome}`, messageId, { txid: t.txid, amount: String(t.amount), via });
    return outcome;
  });
}

/** Looks for payments made from any wallet, without the pay page being open. */
export async function watchPayments(): Promise<void> {
  const s = await getSettings(pool);
  const targets = await rows(pool,
    `SELECT DISTINCT q.network, q.pay_to FROM quotes q JOIN messages m ON m.id = q.message_id
      WHERE m.status = 'held' OR (m.status = 'expired' AND m.expires_at > now() - interval '7 days')`);
  const scan = async (network: string, address: string, key: string, prefix: string) => {
    const indexer = indexerFor(s, network);
    if (!indexer) return;
    const { transfers, round } = await findInvoiceTransfers(indexer, address, await getValue<number>(pool, key), prefix);
    for (const transfer of transfers) {
      const outcome = await bookTransfer(network, transfer, 'watcher');
      if (outcome !== 'duplicate' && outcome !== 'unmatched') log.info({ txid: transfer.txid, outcome }, 'payment seen on chain');
    }
    // Overlap a little: public indexers sit behind load balancers and can lag behind each other.
    await putValue(pool, key, Math.max(0, round - 20));
  };
  for (const t of targets) await scan(t.network, t.pay_to, `cursor:${t.network}:${t.pay_to}`, NOTE_PREFIX);
  for (const network of new Set(targets.map((t) => t.network as string))) await scan(network, SERVICE_FEE.address, `cursor:fee:${network}`, FEE_NOTE_PREFIX);
}

export async function markX402Confirmed(q: Queryable, p: Row, receipt: object, round: number | null): Promise<void> {
  const updated = await one(q,
    `UPDATE payments SET status = 'confirmed', confirmed_at = now(), confirmed_round = COALESCE($3, confirmed_round),
       receipt = COALESCE(receipt, '{}') || $2 WHERE id = $1 AND status = 'settling' RETURNING id`,
    [p.id, JSON.stringify(receipt), round]);
  if (!updated) return;
  await releaseMessage(q, p.message_id, 'paid');
  await audit(q, p.payer ?? 'agent', 'payment.released', p.message_id, { txid: p.txid, symbol: p.symbol, amount: p.amount, via: 'x402' });
}
/** A held message goes back to waiting; one that the agent posted together with the payment is dropped. */
export async function markX402Failed(q: Queryable, p: Row, error: string): Promise<void> {
  await q.query(`UPDATE payments SET status = 'failed', error = $2 WHERE id = $1 AND status = 'settling'`, [p.id, error]);
  await q.query(`UPDATE messages SET status = CASE WHEN source = 'smtp' THEN 'held' ELSE 'deleted' END WHERE id = $1 AND status = 'settling'`, [p.message_id]);
}

/**
 * Finishes x402 payments whose settlement answer never arrived (timeout, restart), and independently confirms on
 * chain the ones the facilitator reported as settled. A transaction is dead for certain only once the chain has
 * passed its last valid round, so until then nothing is declared failed.
 */
export async function reconcileX402(): Promise<void> {
  const s = await getSettings(pool);
  const open = await rows(pool,
    `SELECT * FROM payments WHERE method = 'x402' AND txid IS NOT NULL
       AND ((status = 'settling' AND created_at < now() - interval '30 seconds')
         OR (status = 'confirmed' AND confirmed_round IS NULL AND created_at BETWEEN now() - interval '1 day' AND now() - interval '15 seconds'))
     ORDER BY created_at LIMIT 50`);
  for (const p of open) {
    const indexer = indexerFor(s, p.network);
    if (!indexer) continue;
    const { transfer, round } = await lookupTransfer(indexer, p.txid);
    if (transfer) {
      if (transfer.receiver !== p.pay_to || transfer.assetId !== p.asset_id || transfer.amount < BigInt(p.amount)) {
        await pool.query(`UPDATE payments SET error = 'On-chain transfer does not match' WHERE id = $1`, [p.id]);
        log.error({ payment: p.id, txid: p.txid }, 'x402 transfer does not match the requirements');
      } else if (p.status === 'settling') await tx((c) => markX402Confirmed(c, p, { reconciled: true }, transfer.round));
      else await pool.query('UPDATE payments SET confirmed_round = $2 WHERE id = $1', [p.id, transfer.round]);
    } else if (p.status === 'settling' && round > Number(p.receipt?.lastValid ?? Infinity) + 20) {
      await tx((c) => markX402Failed(c, p, 'The transaction expired without being confirmed'));
    }
  }
}

/** Handles a transaction id pasted by a payer. */
export async function bookByTxid(s: Settings, txid: string, messageId: string): Promise<Outcome | 'not-found'> {
  const network = algorandCaip2(s);
  const { transfer } = await lookupTransfer(indexerFor(s, network)!, txid);
  if (!transfer) return 'not-found';
  return messageIdFromNote(transfer.note) === messageId || messageIdFromFeeNote(transfer.note) === messageId
    ? bookTransfer(network, transfer, 'txid') : 'unmatched';
}
