// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { Fragment, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { api, useLoad, when } from '../lib/api';
import { Badge, Button, Card, Check, cx, Empty, ErrorText, FilterBar, Loading, PageTitle, Pager, Select, Table, useAction, useToast } from '../lib/ui';
import { useCanEdit } from '../layout';

/** A row is a sender domain, or one address at it. */
interface Sender {
  sender: string; domain: string; messages: number; senders: number; recipients: number; verified: number; stopped: number; refused: number;
  examples: string[]; last_at: string; public: boolean; rule: { action: 'allow' | 'block'; value: string; level: string } | null;
}
interface Answer { name: string; mode: string; items: Sender[]; more: boolean; days: number; counted_at: string | null }
interface Choice { chosen: ReadonlyMap<string, Sender>; pick: (list: Sender[], on: boolean) => void; edit: boolean; monitor: boolean }
const SHOW = [['open', 'Without a rule'], ['stopped', 'Without a rule, mail stopped'], ['all', 'All domains']] as const;
const risky = (s: Sender) => s.public || !s.verified || s.refused > 0;

/** Who wrote to one protected domain, to allow or block many at once. Meant for the days before enforcing. */
export function Senders() {
  const { id } = useParams();
  const [show, setShow] = useState('open');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState('');
  const [saves, setSaves] = useState(0);
  // Kept over pages and searches, so that one click can save a choice made in several places.
  const [chosen, setChosen] = useState<ReadonlyMap<string, Sender>>(new Map());
  const [everyone, setEveryone] = useState(false);
  const [subdomains, setSubdomains] = useState(false);
  const [busy, run] = useAction();
  const toast = useToast();
  const edit = useCanEdit();
  const { data, error, reload } = useLoad<Answer>(`/admin/domains/${id}/senders?show=${show}&page=${page}&q=${encodeURIComponent(q)}`);
  if (!data) return error ? <ErrorText error={error} /> : <Loading />;

  const monitor = data.mode === 'monitor';
  const pick = (list: Sender[], on: boolean) => setChosen((old) => { const m = new Map(old); for (const s of list) if (on) m.set(s.sender, s); else m.delete(s.sender); return m; });
  const choice = { chosen, pick, edit, monitor };
  const safe = data.items.filter((s) => !s.rule && !risky(s));
  const allSafe = safe.length > 0 && safe.every((s) => chosen.has(s.sender));
  const unproven = [...chosen.values()].filter((s) => !s.verified).map((s) => s.sender);
  const save = (action: 'allow' | 'block') => {
    const wide = [...chosen.values()].filter((s) => s.public).map((s) => s.sender);
    if (wide.length && !confirm(action === 'allow' ? `Anyone can get an address at ${wide.join(', ')}. Let all of them write for free?` : `Refuse everyone who writes from ${wide.join(', ')}?`)) return;
    void run(async () => {
      const text = [...chosen.keys()].map((s) => `${subdomains && !s.includes('@') ? '*.' : ''}${s}, Chosen from received mail`).join('\n');
      const r = await api('/admin/lists/import', { domainId: everyone ? null : id, action, text });
      setChosen(new Map()); setPage(1); setSaves((n) => n + 1); reload();
      toast(`${r.added} ${r.added === 1 ? 'sender is' : 'senders are'} ${action === 'allow' ? 'allowed' : 'blocked'}.${r.released ? ` ${r.released} held ${r.released === 1 ? 'email was' : 'emails were'} accepted.` : ''}`);
    });
  };

  return <>
    <PageTitle lead={<><Link to={`/admin/domains/${id}`} className="underline">Back to {data.name}</Link>. {monitor
      ? 'All mail is delivered, and everybody who writes to you is collected here. Allow the senders you know before you start enforcing: their mail then stays free.' : 'Everybody who wrote to you. Allowed senders write for free.'}{data.counted_at && ` Mail of the last ${data.days} days, counted ${when(data.counted_at)}.`}</>}>Senders</PageTitle>
    <ErrorText error={error} />
    <Card>
      <FilterBar options={SHOW} value={show} set={(v) => { setShow(v); setPage(1); }} q={q} setQ={(v) => { setQ(v); setPage(1); }} placeholder="Domain" />
      {edit && safe.length > 0 && <div className="border-b border-line px-4 py-3"><Check checked={allSafe} onChange={(e) => pick(safe, e.target.checked)} label="Select all domains without a warning on this page" /></div>}
      {data.items.length ? <Table head={[...(edit ? [<span key="s" className="sr-only">Select</span>] : []), 'Sender', monitor ? 'Would be stopped' : 'Stopped', 'Wrote to', 'Last email']}>
        {data.items.map((s) => <Fragment key={s.sender}>
          <Row s={s} {...choice} open={open === s.sender} toggle={() => setOpen(open === s.sender ? '' : s.sender)} />
          {open === s.sender && <Addresses key={saves} id={id!} of={s.sender} {...choice} />}
        </Fragment>)}
      </Table> : <Empty title={!data.counted_at ? 'Counting your mail' : q ? 'No domain matches' : show === 'all' ? 'No mail yet' : 'Nothing left to decide'}>{!data.counted_at ? 'The senders of this domain are being counted for the first time. Come back in a few minutes.' : !q && (show === 'all' ? 'Senders appear here soon after they write to you.' : 'New senders appear here soon after their first email.')}</Empty>}
      <Pager page={page} more={data.more} go={setPage} back="Previous" next="Next" />
    </Card>
    {edit && chosen.size > 0 && <div className="sticky bottom-4 z-10 mt-4"><Card className="flex flex-wrap items-end gap-x-5 gap-y-3 p-4 shadow-xl">
      <p className="self-center font-semibold">{chosen.size} selected</p>
      <div className="min-w-48"><Select label="Applies to" value={everyone ? 'all' : 'one'} onChange={(e) => setEveryone(e.target.value === 'all')}><option value="one">{data.name}</option><option value="all">Everyone in the organization</option></Select></div>
      <div className="self-center"><Check checked={subdomains} onChange={(e) => setSubdomains(e.target.checked)} label="Domains also cover their subdomains" /></div>
      <div className="flex gap-2 sm:ml-auto"><Button kind="quiet" onClick={() => setChosen(new Map())}>Clear</Button><Button kind="danger" busy={busy} onClick={() => save('block')}>Block</Button><Button kind="primary" busy={busy} onClick={() => save('allow')}>Allow</Button></div>
      {unproven.length > 0 && <p className="w-full text-sm break-words text-warn">No mail from {unproven.slice(0, 3).join(', ')}{unproven.length > 3 && ` and ${unproven.length - 3} more`} passed SPF, DKIM or DMARC. Allowing alone will not let it in: add it under Lists with “Accept without SPF, DKIM or DMARC proof”.</p>}
    </Card></div>}
  </>;
}

function Row({ s, chosen, pick, edit, monitor, open, toggle }: Choice & { s: Sender; open?: boolean; toggle?: () => void }) {
  return <tr className={cx(!toggle && 'bg-sunk/50')}>
    {edit && <td>{!s.rule && <input type="checkbox" aria-label={`Select ${s.sender}`} checked={chosen.has(s.sender)} onChange={(e) => pick([s], e.target.checked)} className="mt-0.5 size-4 accent-(--post)" />}</td>}
    <td className={cx('break-all', !toggle && 'pl-8!')}><span className={cx(toggle && 'font-semibold')}>{s.sender}</span>
      {toggle && <button type="button" onClick={toggle} aria-expanded={open} aria-label={`${open ? 'Hide' : 'Show'} the addresses at ${s.sender}`} className="block text-left text-soft hover:text-ink"><span aria-hidden>{open ? '▾' : '▸'} </span>
        <span className="underline">{s.senders === 1 ? s.examples[0] : `${s.senders} addresses`}</span></button>}
      <span className="mt-1 flex flex-wrap gap-1.5 empty:hidden">
        {s.rule && <Badge tone={s.rule.action === 'allow' ? 'ok' : 'due'}>{s.rule.action === 'allow' ? 'Allowed' : 'Blocked'}{s.rule.level === 'organization' && ' for everyone'}</Badge>}
        {s.public && <Badge tone="warn">Public mail service</Badge>}
        {!s.verified && <Badge tone="warn">Never verified</Badge>}
        {s.refused > 0 && <Badge tone="due">{s.refused} {monitor ? 'would be refused' : 'refused'}</Badge>}
      </span></td>
    <td className="whitespace-nowrap">{s.stopped} of {s.messages}</td>
    <td className="whitespace-nowrap">{s.recipients} {s.recipients === 1 ? 'mailbox' : 'mailboxes'}</td><td className="whitespace-nowrap">{when(s.last_at)}</td>
  </tr>;
}
/** The addresses at one sender domain, as more rows of the same table. */
function Addresses({ id, of, ...choice }: Choice & { id: string; of: string }) {
  const [page, setPage] = useState(1);
  const { data, error } = useLoad<Answer>(`/admin/domains/${id}/senders?show=all&of=${encodeURIComponent(of)}&page=${page}`);
  const wide = (child: ReactNode) => <tr><td colSpan={choice.edit ? 5 : 4} className="bg-sunk/50 p-0!">{child}</td></tr>;
  if (!data) return wide(error ? <ErrorText error={error} /> : <Loading />);
  return <>{data.items.map((s) => <Row key={s.sender} s={s} {...choice} />)}{(data.more || page > 1) && wide(<Pager page={page} more={data.more} go={setPage} back="Previous" next="Next" />)}</>;
}
