// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { one, rows, type Queryable } from './db.js';
import { parseAddress, parseDomain } from './address.js';

/**
 * Allow and block lists. docs/LISTS.md documents the order for administrators; rank() below is that order.
 */
export type Action = 'allow' | 'block';
export type Kind = 'address' | 'domain' | 'pattern';
export type Level = 'organization' | 'domain' | 'user';
export interface ListEntry {
  id: string; domain_id: string | null; mailbox_id: string | null; action: Action; kind: Kind; value: string;
  include_subdomains: boolean; allow_unauthenticated: boolean; locked: boolean; note: string;
}
export const levelOf = (e: Pick<ListEntry, 'domain_id' | 'mailbox_id'>): Level => (e.mailbox_id ? 'user' : e.domain_id ? 'domain' : 'organization');

export interface Pattern { kind: Kind; value: string; subdomains: boolean; like: string | null }
/**
 * bob@example.com: one address. example.com or @example.com: a domain. *.example.com: the domain and everything
 * below it. Anything else with * (any text) or ? (one character) is matched against the whole address.
 */
export function parsePattern(input: string): Pattern | null {
  const text = input.trim().toLowerCase();
  const address = /[*?]/.test(text) ? null : parseAddress(text);
  if (address) return { kind: 'address', value: address.address, subdomains: false, like: null };
  if (/^(\*?@|\*?\.)?[^@*?]+$/.test(text)) {
    const domain = parseDomain(text);
    if (domain) return { kind: 'domain', value: domain, subdomains: /^\*?\./.test(text), like: null };
    if (!text.startsWith('*.')) return null;   // "*.xyz" goes on as a pattern: a whole top-level domain
  }
  // Letters or digits outside the wildcards are required: "*" or "*@*" would switch the gateway off by accident.
  if (!/^[a-z0-9!#$%&'+/=^_`{|}~.@*?-]{3,254}$/.test(text) || (text.match(/@/g) ?? []).length > 1 || !/[a-z0-9]{2}/.test(text)) return null;
  const value = text.includes('@') ? text : text.startsWith('*') ? `*@${text}` : `${text}@*`;
  return { kind: 'pattern', value, subdomains: false, like: value.replace(/[\\%_]/g, '\\$&').replace(/\*+/g, '%').replace(/\?/g, '_') };
}

/** Everything that could apply to these senders at this recipient, strongest first. */
async function matching(q: Queryable, scope: { domainId: string; mailboxId: string | null }, addresses: string[]): Promise<(ListEntry & { matched: string })[]> {
  const found = await rows<ListEntry & { matched: string }>(q,
    `SELECT e.*, s.addr AS matched FROM unnest($3::text[]) AS s(addr) JOIN list_entries e ON
       (e.domain_id IS NULL OR e.domain_id = $1) AND (e.mailbox_id IS NULL OR e.mailbox_id = $2) AND (
         (e.kind = 'address' AND e.value = s.addr) OR
         (e.kind = 'domain' AND e.value = split_part(s.addr, '@', 2)) OR
         (e.kind = 'domain' AND e.include_subdomains AND right(split_part(s.addr, '@', 2), length(e.value) + 1) = '.' || e.value) OR
         (e.kind = 'pattern' AND s.addr LIKE e.like_value))`,
    [scope.domainId, scope.mailboxId, addresses]);
  return found.sort((a, b) => {
    const x = rank(a), y = rank(b);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
    return 0;
  });
}
/** Lower wins: locked entries, then the level closest to the recipient, then the most exact match, then block. */
function rank(e: ListEntry & { matched: string }): number[] {
  const exact = e.kind === 'address' ? 0 : e.kind === 'pattern' ? 1 : 2;
  return [e.locked ? 0 : 1, { user: 0, domain: 1, organization: 2 }[levelOf(e)], exact,
    // Among domain entries, the closest one is the most exact: mail.example.com before example.com.
    e.kind === 'domain' ? labels(e.matched) - labels(e.value) : 0, e.action === 'block' ? 0 : 1];
}

const labels = (name: string): number => name.slice(name.indexOf('@') + 1).split('.').length;

export interface Verdict { action: Action | 'none'; entry?: ListEntry; unverified?: ListEntry }
/**
 * Applies the lists. Block entries look at the From address and the envelope sender. Allow entries look at the
 * From address only, and need proof that the mail really comes from there: without it, anybody could walk in by
 * forging an allowed sender. An allow entry without proof is skipped, so weaker rules still get their say.
 */
export async function checkLists(
  q: Queryable, scope: { domainId: string; mailboxId: string | null }, sender: { from: string; envelope?: string }, authOk: boolean,
): Promise<Verdict> {
  const from = parseAddress(sender.from)?.address;
  const envelope = parseAddress(sender.envelope ?? '')?.address;
  const addresses = [...new Set([from, envelope].filter((a): a is string => !!a))];
  if (!addresses.length) return { action: 'none' };
  let unverified: ListEntry | undefined;
  for (const { matched, ...entry } of await matching(q, scope, addresses)) {
    if (entry.action === 'block') return { action: 'block', entry };
    if (matched !== from) continue;
    if (authOk || entry.allow_unauthenticated) return { action: 'allow', entry };
    unverified ??= entry;
  }
  return { action: 'none', ...(unverified ? { unverified } : {}) };
}

export interface NewEntry {
  domainId: string | null; mailboxId: string | null; action: Action; pattern: string; subdomains?: boolean;
  allowUnauthenticated?: boolean; locked?: boolean; note?: string; by: string;
}
/** Adds an entry, or changes the one with the same scope and value. Returns null when the pattern makes no sense. */
export async function putEntry(q: Queryable, e: NewEntry): Promise<ListEntry | null> {
  const p = parsePattern(e.pattern);
  if (!p) return null;
  return (await one<ListEntry>(q,
    `INSERT INTO list_entries (domain_id, mailbox_id, action, kind, value, like_value, include_subdomains, allow_unauthenticated, locked, note, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (domain_id, mailbox_id, kind, value) DO UPDATE SET
       action = $3, include_subdomains = $7, allow_unauthenticated = $8, locked = $9, note = $10, created_by = $11
     RETURNING *`,
    [e.domainId, e.mailboxId, e.action, p.kind, p.value, p.like, p.kind === 'domain' && (p.subdomains || !!e.subdomains),
      e.action === 'allow' && !!e.allowUnauthenticated, !e.mailboxId && !!e.locked, e.note ?? '', e.by]))!;
}
