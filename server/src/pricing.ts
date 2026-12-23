// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { NETWORKS, type Settings } from './settings.js';
import type { Postage } from './domains.js';

/** Decimal string -> integer scaled by 10^places, rounding up. Avoids floats for money. */
export function toScaled(value: string | number, places: number): bigint {
  const text = typeof value === 'number' ? value.toFixed(12) : value;
  const m = /^(\d+)(?:\.(\d*))?$/.exec(text);
  if (!m) throw new Error(`Not a decimal amount: ${value}`);
  const frac = (m[2] ?? '').padEnd(places, '0');
  const base = BigInt(m[1]! + frac.slice(0, places));
  return /[1-9]/.test(frac.slice(places)) ? base + 1n : base;
}
export function formatAtomic(amount: bigint | string, decimals: number): string {
  const s = String(amount).padStart(decimals + 1, '0');
  if (decimals === 0) return s;
  return `${s.slice(0, -decimals)}.${s.slice(-decimals)}`.replace(/\.?0+$/, '');
}

export interface Asset { symbol: 'USDC' | 'ALGO'; assetId: string; decimals: number }
export interface Offer extends Asset { amount: bigint }
/** The two ways to pay on the active network. Both have 6 decimals. */
export const usdc = (s: Settings): Asset => ({ symbol: 'USDC', assetId: NETWORKS[s.algorandNetwork].usdc, decimals: 6 });
export const ALGO: Asset = { symbol: 'ALGO', assetId: '0', decimals: 6 };

export function offers(s: Settings, p: Postage): Offer[] {
  return ([[usdc(s), p.usdc], [ALGO, p.algo]] as const).flatMap(([asset, amount]) =>
    (amount && Number(amount) > 0 ? [{ ...asset, amount: toScaled(amount, asset.decimals) }] : []));
}
