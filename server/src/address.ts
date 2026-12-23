// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { domainToASCII } from 'node:url';

export interface ParsedAddress { address: string; local: string; domain: string }

const LOCAL = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;

/** Strict addr-spec check. Anything that could smuggle headers or extra recipients is refused. */
export function parseAddress(input: string): ParsedAddress | null {
  const text = input.trim().toLowerCase();
  const at = text.lastIndexOf('@');
  if (at < 1 || text.length > 254) return null;
  const local = text.slice(0, at);
  const domain = domainToASCII(text.slice(at + 1));
  if (local.length > 64 || !LOCAL.test(local) || !DOMAIN.test(domain)) return null;
  return { address: `${local}@${domain}`, local, domain };
}
export function parseDomain(input: string): string | null {
  const domain = domainToASCII(input.trim().toLowerCase().replace(/^\*?[@.]/, ''));
  return DOMAIN.test(domain) ? domain : null;
}

/** user+tag -> user. Rules and postage belong to the base address; mail is relayed to the address as written. */
export const baseLocal = (local: string): string => local.split('+')[0] || local;

/** RFC 2142: these must stay reachable for everybody. */
export const ROLE_ADDRESSES = new Set(['postmaster', 'abuse']);

/** Host name, or an IPv4 address in brackets or not. */
export const HOST = /^(\[?\d{1,3}(\.\d{1,3}){3}\]?|([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)$/;
