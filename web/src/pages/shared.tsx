// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { useState, type FormEvent, type ReactNode } from 'react';
import { bytes, postage, when } from '../lib/api';
import { Badge, Button, Card, Check, Facts, Input, Select, useAction, useToast, type Tone } from '../lib/ui';

export type Message = Record<string, any>;
const STATUS: Record<string, [string, Tone]> = {
  held: ['Held', 'warn'], settling: ['Payment settling', 'warn'], blocked: ['Blocked', 'due'], expired: ['Expired', 'neutral'], deleted: ['Deleted', 'neutral'],
};
const RELEASED: Record<string, string> = {
  paid: 'Paid', allowlist: 'Allowed', correspondent: 'Correspondent', reply: 'Answer to us', 'own-domain': 'Own domain', monitor: 'Monitoring',
  manual: 'By an administrator', user: 'By the user', unprotected: 'No postage', 'role-address': 'Postmaster',
};
export function StatusBadges({ m }: { m: Message }) {
  const [label, tone] = STATUS[m.status] ?? [RELEASED[m.release_reason] ?? 'Accepted', m.release_reason === 'paid' ? 'post' : 'ok'] as [string, Tone];
  return <span className="flex flex-wrap gap-1.5"><Badge tone={tone}>{label}</Badge>
    {m.status === 'released' && m.relay && m.relay.status !== 'sent' && <Badge tone={m.relay.status === 'failed' ? 'due' : 'warn'}>{m.relay.status === 'failed' ? 'Refused by backend' : 'In the queue'}</Badge>}</span>;
}
export const Sender = ({ m }: { m: Message }) => (
  <span className="block min-w-0"><span className="block truncate font-semibold">{m.from_name || m.from_addr || m.env_from || '(no sender)'}</span>{m.from_name && <span className="block truncate text-soft">{m.from_addr}</span>}</span>
);
export function MessageFacts({ m }: { m: Message }) {
  const a = m.auth ?? {};
  return <Facts items={[
    ['To', m.rcpt_addr], ['Envelope sender', m.env_from !== m.from_addr ? m.env_from || '(empty)' : null], ['Received', `${when(m.received_at)}, ${bytes(m.size)}${m.source === 'x402' ? ', from an agent (x402)' : ''}`],
    ['Why', m.reason],
    ['Sender check', m.source === 'smtp' ? `${m.auth_ok ? 'Verified' : 'Not verified'} (SPF ${a.spf ?? 'none'}, DKIM ${a.dkim ?? 'none'}, DMARC ${a.dmarc ?? 'none'}${a.arc && a.arc !== 'none' ? `, ARC ${a.arc}` : ''})` : 'The agent typed this address; it is not verified'],
    ['Payment link', m.status === 'held' ? (m.challenge === 'sent' ? 'Mailed to the sender' : m.challenge ? `Not mailed: ${m.challenge}` : null) : null],
    ['Postage', m.postage_usdc || m.postage_algo ? postage(m.postage_usdc, m.postage_algo) : null],
    ['Spam score', `${Number(m.spam_score)}${m.spam_reasons?.length ? `: ${m.spam_reasons.join('; ')}` : ''}`],
    ['Sending server', m.client_ip], ['Accepted', when(m.released_at)], ['Kept until', m.status === 'held' ? when(m.expires_at) : null],
    ['Backend', m.relay && (m.relay.error ?? m.relay.response)], ['Next attempt', m.relay?.status === 'queued' && m.relay.error ? when(m.relay.next) : null],
  ]} />;
}

/** Adds a list entry. Administrators get two more choices and a level. */
export function EntryForm({ post, admin, level }: { post: (body: object) => Promise<{ entry: { value: string }; released: number }>; admin?: boolean; level?: ReactNode }) {
  const [busy, run] = useAction();
  const [action, setAction] = useState('allow');
  const toast = useToast();
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget, f = new FormData(form);
    void run(async () => {
      const { entry, released } = await post({ action, pattern: f.get('pattern'), note: f.get('note'), subdomains: f.has('subdomains'), ...(admin ? { locked: f.has('locked'), allowUnauthenticated: f.has('unauth') } : {}) });
      toast(`${entry.value} is ${action === 'allow' ? 'allowed' : 'blocked'}.${released ? ` ${released} held ${released === 1 ? 'email was' : 'emails were'} accepted.` : ''}`);
      form.reset();
    });
  };
  return (
    <Card className="p-5"><form onSubmit={submit} className="grid gap-4">
      <div className="grid items-start gap-4 sm:grid-cols-[9rem_1fr_1fr]">
        <Select label="Action" value={action} onChange={(e) => setAction(e.target.value)}><option value="allow">Allow</option><option value="block">Block</option></Select>
        <Input label="Address, domain or pattern" name="pattern" required maxLength={254} placeholder="alice@example.com" hint="Also example.com, *@*.example.com or billing-*@example.com" autoCapitalize="none" spellCheck={false} />
        <Input label="Note" name="note" maxLength={300} placeholder="Optional" />
      </div>
      {level}
      <div className="grid gap-2">
        <Check name="subdomains" label="A domain also covers its subdomains" />
        {admin && <Check name="locked" label="Locked: users and domains cannot override it" />}
        {admin && action === 'allow' && <Check name="unauth" label="Accept without SPF, DKIM or DMARC proof" hint="Anybody can then pretend to be this sender. Only for old systems that you know." />}
      </div>
      <div><Button type="submit" kind="primary" busy={busy}>Add to the list</Button></div>
    </form></Card>
  );
}
export const EntryBadges = ({ e }: { e: any }) => <span className="flex flex-wrap gap-1.5">
  <Badge tone={e.action === 'allow' ? 'ok' : 'due'}>{e.action === 'allow' ? 'Allow' : 'Block'}</Badge>{e.locked && <Badge tone="post">Locked</Badge>}{e.subdomains && <Badge>With subdomains</Badge>}{e.allow_unauthenticated && <Badge tone="warn">No proof needed</Badge>}</span>;

/** Postage of one mailbox: the domain's, its own, or none. */
export function PostageFields({ mode, setMode, usdc, algo, domainText }: { mode: string; setMode: (m: string) => void; usdc: string; algo: string; domainText: string }) {
  return <>
    <Select label="Postage for unknown senders" value={mode} onChange={(e) => setMode(e.target.value)}>
      <option value="inherit">Same as the domain ({domainText})</option><option value="custom">Own amount</option><option value="off">None: unknown senders get in free</option>
    </Select>
    {mode === 'custom' && <div className="grid items-start gap-4 sm:grid-cols-2">
      <Input label="USDC" name="usdc" defaultValue={usdc} inputMode="decimal" pattern="[0-9]+(\.[0-9]{1,6})?" />
      <Input label="ALGO" name="algo" defaultValue={algo} inputMode="decimal" pattern="[0-9]+(\.[0-9]{1,6})?" hint="Fill in one or both. The sender chooses." />
    </div>}
  </>;
}
