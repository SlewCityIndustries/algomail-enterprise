// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { config } from './config.js';

/** A share of the budget. Giving it back twice does no harm. */
export interface Lease { shrink(bytes: number): void; release(): void }

/**
 * Limits how many bytes of mail are worked on at the same time. Checking or relaying a message needs several times its
 * size in memory, so a few dozen large ones at once would otherwise get the process killed. First come, first served.
 */
export class ByteBudget {
  private used = 0;
  private waiting: { bytes: number; start: (lease: Lease) => void }[] = [];
  constructor(readonly total: number) {}
  get inUse(): number { return this.used; }

  /** Resolves to null when there was no room for maxWaitMs. One message larger than the whole budget goes alone. */
  take(bytes: number, maxWaitMs: number): Promise<Lease | null> {
    return new Promise((ok) => {
      const entry = { bytes: Math.min(bytes, this.total), start: (lease: Lease) => { clearTimeout(timer); ok(lease); } };
      const timer = setTimeout(() => {
        this.waiting = this.waiting.filter((w) => w !== entry);
        ok(null);
        this.next();   // it may have stood in front of a smaller one
      }, maxWaitMs);
      this.waiting.push(entry);
      this.next();
    });
  }

  private next(): void {
    for (let first; (first = this.waiting[0]) && this.used + first.bytes <= this.total;) {
      this.waiting.shift();
      first.start(this.lease(first.bytes));
    }
  }
  private lease(held: number): Lease {
    this.used += held;
    const keep = (bytes: number) => {
      if (bytes >= held) return;
      this.used -= held - bytes;
      held = bytes;
      this.next();
    };
    return { shrink: keep, release: () => keep(0) };
  }
}

/** Messages up to this size do not count: even a hundred of them at once are no problem. */
export const SMALL_MESSAGE = 1024 * 1024;
/** Each process has its own. Fits the memory limit of 1536 MB in docker-compose.yml. */
export const mailMemory = new ByteBudget(Math.max(112 * 1024 * 1024, config.maxMessageBytes));
