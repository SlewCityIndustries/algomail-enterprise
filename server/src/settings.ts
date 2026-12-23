// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { z } from 'zod';
import { one, type Queryable } from './db.js';
import { randomBytes } from 'node:crypto';
import { parseAddress } from './address.js';

export const NETWORKS = {
  mainnet: {
    caip2: 'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k', usdc: '31566704',
    algod: 'https://mainnet-api.algonode.cloud',
    indexer: 'https://mainnet-idx.algonode.cloud',
    explorer: 'https://lora.algokit.io/mainnet/transaction/',
  },
  testnet: {
    caip2: 'algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe', usdc: '10458941',
    algod: 'https://testnet-api.algonode.cloud',
    indexer: 'https://testnet-idx.algonode.cloud',
    explorer: 'https://lora.algokit.io/testnet/transaction/',
  },
} as const;

const url = z.string().trim().url().refine((u) => /^https?:/.test(u), 'must be an http(s) URL').or(z.literal(''));

/** Settings of the whole installation. What differs between protected domains is in the domains table. */
export const settingsSchema = z.object({
  algorandNetwork: z.enum(['mainnet', 'testnet']).default('mainnet'),
  algodUrl: url.default(''),      // empty: the network's public endpoint
  indexerUrl: url.default(''),
  facilitatorUrl: url.default('https://facilitator.goplausible.xyz'),
  x402Enabled: z.boolean().default(true),

  spamBlockScore: z.number().min(1).max(100).default(8),
  /** Refuse mail that fails the DMARC policy "reject" of its own From domain. */
  enforceDmarcReject: z.boolean().default(true),
  /** Forwarders and lists whose ARC seal is believed when SPF and DKIM did not survive. Empty: nobody. */
  trustedArcSealers: z.array(z.string().trim().toLowerCase().max(253)).max(50).default([]),
  smtpPerIpPerHour: z.number().int().min(1).max(1_000_000).default(500),
  smtpPerSenderPerHour: z.number().int().min(1).max(1_000_000).default(100),

  challengePerSenderPerDay: z.number().int().min(1).max(100).default(5),
  challengePerHour: z.number().int().min(1).max(100_000).default(500),

  blockedDays: z.number().int().min(1).max(90).default(7),
  releasedDays: z.number().int().min(0).max(365).default(7),
  recordDays: z.number().int().min(30).max(3650).default(365),

  /** Who reads mail to postmaster@ and abuse@ the gateway's own name. */
  postmasterAddress: z.string().trim().refine((a) => a === '' || parseAddress(a) !== null, 'is not an email address').default(''),
  /** Gets a JSON POST when something needs attention, and when it is over. */
  alertWebhookUrl: url.default(''),
});
export type Settings = z.infer<typeof settingsSchema>;

export async function getSettings(q: Queryable): Promise<Settings> {
  const row = await one(q, `SELECT value FROM settings WHERE key = 'app'`);
  return settingsSchema.parse(row?.value ?? {});
}
export async function saveSettings(q: Queryable, value: Settings): Promise<void> {
  await putValue(q, 'app', value);
}
export async function putValue(q: Queryable, key: string, value: unknown): Promise<void> {
  await q.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = now()`, [key, JSON.stringify(value)]);
}
export async function getValue<T>(q: Queryable, key: string): Promise<T | null> {
  return ((await one(q, 'SELECT value FROM settings WHERE key = $1', [key]))?.value as T | undefined) ?? null;
}

/** The secret part of the address that the backend sends copies of outgoing mail to (learn.ts). */
export async function learnToken(q: Queryable, rotate = false): Promise<string> {
  const fresh = randomBytes(12).toString('hex');
  await q.query(
    `INSERT INTO settings (key, value) VALUES ('learn_token', $1)
     ON CONFLICT (key) DO ${rotate ? 'UPDATE SET value = $1, updated_at = now()' : 'NOTHING'}`, [JSON.stringify(fresh)]);
  return (await getValue<string>(q, 'learn_token'))!;
}

export const algodUrl = (s: Settings): string => s.algodUrl || NETWORKS[s.algorandNetwork].algod;
export const indexerUrl = (s: Settings): string => s.indexerUrl || NETWORKS[s.algorandNetwork].indexer;
export const algorandCaip2 = (s: Settings): string => NETWORKS[s.algorandNetwork].caip2;
