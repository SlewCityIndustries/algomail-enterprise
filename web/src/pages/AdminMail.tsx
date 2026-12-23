// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ago, api, short, useLoad, when } from '../lib/api';
import { Badge, Button, Card, cx, Dialog, Empty, ErrorText, FilterBar, Loading, Notice, PageTitle, Pager, Table, useAction } from '../lib/ui';
import { useCanEdit } from '../layout';
import { MessageFacts, Sender, StatusBadges, type Message } from './shared';

export function Overview() {
  const { data, error } = useLoad('/admin/overview', 30000);
  if (!data) return error ? <ErrorText error={error} /> : <Loading />;
  const sum = (k: string) => data.days.reduce((n: number, d: any) => n + (d.n[k] ?? 0), 0);
  return <>
    <PageTitle>Overview</PageTitle>
    <div className="grid gap-5">
      {data.now.domains === 0 ? <Notice tone="post">No domain is protected yet. <Link className="underline" to="/admin/domains">Add your first domain</Link>.</Notice>
        : data.problems.length > 0 && <Notice tone="due"><p className="font-semibold">Needs attention</p><ul className="mt-1 list-disc pl-5">{data.problems.map((p: any) => <li key={p.key} className="break-words">{p.text}</li>)}</ul></Notice>}
      <Card className="grid grid-cols-2 divide-line max-md:gap-y-2 md:grid-cols-5 md:divide-x">
        <Stat label="Held now" value={data.now.held} to="/admin/mail" />
        <Stat label="Waiting for the backend" value={data.now.relay_queue} />
        <Stat label="Relayed, 30 days" value={sum('relayed')} />
        <Stat label="Paid, 30 days" value={sum('released_paid')} />
        <Stat label="Postage, 30 days" value={data.income.length ? data.income.map((i: any) => `${i.amount} ${i.symbol}`).join(' + ') : '0'} to="/admin/payments" />
      </Card>
      <Card className="p-5"><h2 className="font-bold">Received per day</h2><DayChart days={data.days.map((d: any) => {
        const held = d.n.held ?? 0, blocked = d.n.blocked ?? 0;
        return { day: d.day, passed: Math.max(0, (d.n.received ?? 0) - held - blocked), held, blocked };
      })} /></Card>
      <Card className="p-5"><h2 className="mb-3 font-bold">Behind these numbers</h2>
        <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 text-sm">
          {([['Correspondents known', data.now.correspondents], ['Last copy of outgoing mail', data.now.last_learned ? when(data.now.last_learned) : 'never: answers to your mail are not recognized yet'],
            ['Payment links mailed, 30 days', sum('challenges')], ['Refused: no such mailbox, 30 days', sum('unknown_recipient')], ['Slowed down by rate limits, 30 days', sum('rate_limited')]] as const)
            .map(([k, v]) => <div key={k} className="contents"><dt className="text-soft">{k}</dt><dd className="text-right font-semibold tabular-nums">{v}</dd></div>)}
        </dl>
      </Card>
    </div>
  </>;
}
function Stat({ label, value, to }: { label: string; value: ReactNode; to?: string }) {
  const body = <><p className="text-sm text-soft">{label}</p><p className="mt-1 text-2xl font-bold tracking-tight">{value}</p></>;
  return to ? <Link to={to} className="p-4 hover:bg-sunk/60">{body}</Link> : <div className="p-4">{body}</div>;
}
type Day = { day: string; passed: number; held: number; blocked: number };
const SERIES = [['passed', 'Accepted at once', 'bg-[#1f9d72]'], ['held', 'Held', 'bg-[#e0a021] dark:bg-[#b9790f]'], ['blocked', 'Blocked', 'bg-[#2a56d8] dark:bg-[#5b7cf0]']] as const;
function DayChart({ days }: { days: Day[] }) {
  const max = Math.max(4, ...days.map((d) => d.passed + d.held + d.blocked));
  const label = (d: string) => new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
  return (
    <figure>
      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm text-soft">{SERIES.map(([k, name, color]) => <li key={k} className="flex items-center gap-1.5"><span className={cx('size-2.5 rounded-sm', color)} />{name}</li>)}</ul>
      <div className="mt-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2">
        <div className="flex h-44 flex-col justify-between text-right text-xs text-soft tabular-nums"><span>{max}</span><span>0</span></div>
        <div className="flex h-44 items-end gap-0.5 border-b border-line">
          {days.map((d, i) => (
            <div key={d.day} className="group relative flex h-full flex-1 flex-col justify-end gap-0.5 hover:bg-sunk/60" tabIndex={0} aria-label={`${label(d.day)}: ${SERIES.map(([k, name]) => `${name} ${d[k]}`).join(', ')}`}>
              {SERIES.toReversed().map(([k, , color]) => d[k] > 0 && <div key={k} className={cx('mx-auto w-full max-w-6 first:rounded-t', color)} style={{ height: `${(d[k] / max) * 100}%` }} />)}
              <div className={cx('pointer-events-none absolute bottom-full z-10 mb-1 hidden rounded-lg border border-line bg-card px-3 py-2 text-xs whitespace-nowrap shadow-lg group-hover:block group-focus:block', i < 5 ? 'left-0' : i > days.length - 6 ? 'right-0' : 'left-1/2 -translate-x-1/2')}>
                <p className="font-semibold">{label(d.day)}</p>{SERIES.map(([k, name]) => <p key={k} className="text-soft">{name}: <span className="text-ink tabular-nums">{d[k]}</span></p>)}
              </div>
            </div>
          ))}
        </div>
        <span /><div className="mt-1 flex justify-between text-xs text-soft"><span>{label(days[0]!.day)}</span><span>{label(days.at(-1)!.day)}</span></div>
      </div>
      <details className="mt-3 text-sm"><summary className="cursor-pointer text-soft">Show as a table</summary>
        <Table head={['Day', ...SERIES.map(([, name]) => name)]}>{days.toReversed().map((d) => <tr key={d.day}><td>{label(d.day)}</td>{SERIES.map(([k]) => <td key={k} className="tabular-nums">{d[k]}</td>)}</tr>)}</Table>
      </details>
    </figure>
  );
}

export function Mail() {
  const [status, setStatus] = useState('held');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<Message | null>(null);
  const [busy, run] = useAction();
  const edit = useCanEdit();
  const { data, error, reload } = useLoad(`/admin/messages?status=${status}&page=${page}&q=${encodeURIComponent(q)}`, 20000);
  const act = (path: string, done: string) => void run(() => api(`/admin/messages/${open!.id}/${path}`, {}), done).then((ok) => { if (ok) { setOpen(null); reload(); } });
  return <>
    <PageTitle lead="Who wrote to whom, and why it was accepted, held or blocked. The contents stay private to the recipient.">Messages</PageTitle>
    <Card>
      <FilterBar value={status} set={(s) => { setStatus(s); setPage(1); }} q={q} setQ={(v) => { setQ(v); setPage(1); }} placeholder="Sender, recipient or subject"
        options={[['held', 'Held'], ['settling', 'Payment settling'], ['undelivered', 'Accepted, not at the backend'], ['released', 'Accepted'], ['blocked', 'Blocked'], ['expired', 'Expired'], ['deleted', 'Deleted'], ['all', 'All']]} />
      <ErrorText error={error} />
      {!data ? !error && <Loading /> : data.items.length ? <Table head={['From', 'To', 'Subject', 'Status', 'Received', '']}>
        {data.items.map((m: Message) => <tr key={m.id}>
          <td className="max-w-56"><Sender m={m} /></td><td className="max-w-48 truncate">{m.rcpt_addr}</td><td className="max-w-64 truncate">{m.subject || '(no subject)'}</td>
          <td><StatusBadges m={m} /></td><td className="whitespace-nowrap">{ago(m.received_at)}</td><td className="text-right"><Button small onClick={() => setOpen(m)}>Open</Button></td></tr>)}
      </Table> : <Empty title={status === 'held' ? 'No mail is held' : 'Nothing to show'} />}
      {data && <Pager page={page} more={data.more} go={setPage} />}
    </Card>
    {open && <Dialog title={open.subject || '(no subject)'} onClose={() => setOpen(null)}>
      <p className="mb-3 font-semibold break-all">{open.from_name} {open.from_addr}</p>
      <MessageFacts m={open} />
      {edit && <div className="mt-5 flex flex-wrap gap-2">
        {['held', 'blocked', 'expired'].includes(open.status) && open.has_content && <Button kind="primary" small busy={busy} onClick={() => act('release', 'The email is on its way.')}>Accept without payment</Button>}
        {open.status === 'released' && open.relay && open.relay.status !== 'sent' && open.has_content && <Button small busy={busy} onClick={() => act('retry', 'Trying again now.')}>Try the backend again</Button>}
        {['held', 'blocked', 'expired'].includes(open.status) && <Button small kind="danger" busy={busy} onClick={() => act('delete', 'The email was deleted.')}>Delete</Button>}
      </div>}
    </Dialog>}
  </>;
}

export function Payments() {
  const [status, setStatus] = useState('all');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const query = `status=${status}&q=${encodeURIComponent(q)}`;
  const { data, error } = useLoad(`/admin/payments?${query}&page=${page}`, 30000);
  return <>
    <PageTitle lead="Postage that senders paid to your company’s addresses." actions={<a href={`/api/admin/payments.csv?${query}`} download className="rounded-lg border border-line bg-card px-4 py-2.5 font-semibold hover:bg-sunk">Export CSV</a>}>Payments</PageTitle>
    <Card>
      <FilterBar options={[['all', 'All'], ['confirmed', 'Confirmed'], ['settling', 'Settling'], ['failed', 'Failed']]} value={status} set={(v) => { setStatus(v); setPage(1); }} q={q} setQ={(v) => { setQ(v); setPage(1); }} placeholder="Payer, transaction, sender or recipient" />
      <ErrorText error={error} />
      {!data ? !error && <Loading /> : data.items.length ? <Table head={['Date', 'Amount', 'Status', 'For', 'Payer', 'Receipt']}>
        {data.items.map((p: any, i: number) => <tr key={p.txid ?? i}><td className="whitespace-nowrap">{when(p.created_at)}</td><td className="font-semibold whitespace-nowrap">{p.amount} {p.symbol}</td>
          <td><Badge tone={p.status === 'confirmed' ? 'ok' : p.status === 'failed' ? 'due' : 'warn'}>{p.status}</Badge>{p.error && <span className="block text-soft">{p.error}</span>}</td>
          <td className="max-w-72">{p.message_id ? <><span className="block truncate">{p.subject || '(no subject)'}</span><span className="block truncate text-soft">{p.from_addr} to {p.rcpt_addr}</span></> : <span className="text-soft">The message record is gone</span>}</td>
          <td title={p.payer}>{short(p.payer)}</td><td>{p.url && <a className="text-post underline" href={p.url} target="_blank" rel="noreferrer">On chain</a>}</td></tr>)}
      </Table> : <Empty title="No payments" />}
      {data && <Pager page={page} more={data.more} go={setPage} />}
    </Card>
  </>;
}
