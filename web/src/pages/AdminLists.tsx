// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { useState, type FormEvent } from 'react';
import { api, useLoad, when } from '../lib/api';
import { Button, Card, Check, Dialog, Empty, ErrorText, FilterBar, Input, Loading, Notice, PageTitle, Pager, Select, Table, TextArea, useAction } from '../lib/ui';
import { useCanEdit } from '../layout';
import { EntryBadges, EntryForm } from './shared';

const LEVEL: Record<string, string> = { user: 'one mailbox', domain: 'one domain', organization: 'everyone' };
const levelText = (e: any) => e.mailbox ?? e.domain ?? 'Everyone';

export function Lists() {
  const [level, setLevel] = useState('all');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [target, setTarget] = useState('');
  const [importing, setImporting] = useState(false);
  const [busy, run] = useAction();
  const edit = useCanEdit();
  const { data: domains } = useLoad('/admin/domains');
  const { data, error, reload } = useLoad(`/admin/lists?level=${level}&page=${page}&q=${encodeURIComponent(q)}`);
  const [mailbox, setMailbox] = useState('');
  const scope = target === 'mailbox' ? { mailbox } : { domainId: target || null };
  const post = async (b: object) => { const r = await api('/admin/lists', { ...scope, ...b }); reload(); return r; };
  const choose = <div className="grid items-start gap-4 sm:grid-cols-2"><Select label="Applies to" value={target} onChange={(e) => setTarget(e.target.value)}><option value="">Everyone in the organization</option>{domains?.items.map((d: any) => <option key={d.id} value={d.id}>{d.name}</option>)}<option value="mailbox">One mailbox</option></Select>
    {target === 'mailbox' && <Input label="Mailbox" type="email" required value={mailbox} onChange={(e) => setMailbox(e.target.value)} placeholder="bob@contoso.com" />}</div>;
  return <>
    <PageTitle lead="Locked rules first, then the user’s, the domain’s, and the organization’s. Within a level the most exact rule wins, and block wins a tie." actions={edit && <Button onClick={() => setImporting(true)}>Import</Button>}>Lists</PageTitle>
    <div className="grid gap-5">
      <Tester />
      {edit && <EntryForm admin post={post} level={choose} />}
      <Card><FilterBar options={[['all', 'All levels'], ['organization', 'Organization'], ['domain', 'Domains'], ['user', 'Users']]} value={level} set={(v) => { setLevel(v); setPage(1); }} q={q} setQ={(v) => { setQ(v); setPage(1); }} placeholder="Sender or note" />
        <ErrorText error={error} />
        {!data ? !error && <Loading /> : data.items.length ? <Table head={['Sender', 'Rule', 'Applies to', 'Added', '']}>
          {data.items.map((e: any) => <tr key={e.id}><td className="break-all"><span className="font-semibold">{e.value}</span>{e.note && <span className="block text-soft">{e.note}</span>}</td><td><EntryBadges e={e} /></td><td className="break-all">{levelText(e)}</td>
            <td><span className="whitespace-nowrap">{when(e.created_at)}</span><span className="block text-soft">{e.created_by}</span></td>
            <td className="text-right">{edit && <Button small kind="danger" disabled={busy} onClick={() => void run(() => api(`/admin/lists/${e.id}`, undefined, 'DELETE'), `${e.value} was removed.`).then(reload)}>Remove</Button>}</td></tr>)}
        </Table> : <Empty title="No rules here" />}
        {data && <Pager page={page} more={data.more} go={setPage} />}</Card>
    </div>
    {importing && <Dialog title="Import a list" onClose={() => setImporting(false)}><form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); void run(async () => {
      const r = await api('/admin/lists/import', { ...scope, action: f.get('action'), text: f.get('text') });
      if (r.refused.length) throw new Error(`${r.added} imported. Not understood: ${r.refused.slice(0, 5).join(', ')}`);
    }, 'The list was imported.').then((ok) => { reload(); if (ok) setImporting(false); }); }}>
      <Select label="Action" name="action"><option value="allow">Allow</option><option value="block">Block</option></Select>{choose}
      <TextArea label="One address, domain or pattern per line" name="text" rows={10} required placeholder={'partner.example\nalice@example.com, our accountant'} hint="A note may follow after a comma." />
      <div><Button type="submit" kind="primary" busy={busy}>Import</Button></div></form></Dialog>}
  </>;
}
function Tester() {
  const [r, setR] = useState<any>(null);
  const [busy, run] = useAction();
  const submit = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); const f = new FormData(e.currentTarget); void run(async () => setR(await api('/admin/lists/test', { sender: f.get('sender'), recipient: f.get('recipient'), verified: f.has('verified') }))); };
  if (!useCanEdit()) return null;
  const rule = r?.entry ?? r?.unverified;
  return <Card className="p-5"><h2 className="font-bold">Which rule applies?</h2>
    <form onSubmit={submit} className="mt-3 grid items-end gap-3 sm:grid-cols-[1fr_1fr_auto]"><Input label="Sender" name="sender" required placeholder="alice@example.com" /><Input label="Recipient" name="recipient" required placeholder="bob@contoso.com" /><Button type="submit" busy={busy}>Check</Button>
      <Check name="verified" defaultChecked label="The sender passes SPF, DKIM or DMARC" /></form>
    {r && <div className="mt-3"><Notice tone={r.action === 'allow' ? 'ok' : r.action === 'block' ? 'due' : 'neutral'}>
      {r.action === 'block' ? 'Refused' : r.action === 'allow' ? 'Accepted for free' : 'No rule accepts it: held with postage, or refused as spam'}
      {rule ? `. ${r.entry ? 'Rule' : 'This rule would allow it, but the sender is not proven'}: ${rule.action} ${rule.value}, for ${LEVEL[rule.level]}${rule.locked ? ', locked' : ''}.` : r.correspondent && r.action === 'allow' ? ', because your company has written to this address.' : '.'}</Notice></div>}
  </Card>;
}

export function Correspondents() {
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [importing, setImporting] = useState(false);
  const [busy, run] = useAction();
  const edit = useCanEdit();
  const { data: domains } = useLoad('/admin/domains');
  const { data, error, reload } = useLoad(`/admin/correspondents?page=${page}&q=${encodeURIComponent(q)}`);
  return <>
    <PageTitle lead="People your company has written to. They write for free, unless a list blocks them." actions={edit && <Button onClick={() => setImporting(true)}>Import</Button>}>Correspondents</PageTitle>
    <Card><FilterBar q={q} setQ={(v) => { setQ(v); setPage(1); }} placeholder="Address" /><ErrorText error={error} />
      {!data ? !error && <Loading /> : data.items.length ? <Table head={['Address', 'May write to', 'Source', 'Last written to', '']}>
        {data.items.map((c: any) => <tr key={c.id}><td className="font-semibold break-all">{c.address}</td><td>{c.mailbox ?? c.domain}</td><td>{c.source}</td><td className="whitespace-nowrap">{when(c.last_at)}</td>
          <td className="text-right">{edit && <Button small kind="danger" disabled={busy} onClick={() => void run(() => api(`/admin/correspondents/${c.id}`, undefined, 'DELETE'), 'Removed.').then(reload)}>Remove</Button>}</td></tr>)}
      </Table> : <Empty title="Nobody yet">Send copies of outgoing mail to the gateway (step 2 on the domain’s page), or import addresses from a message trace.</Empty>}
      {data && <Pager page={page} more={data.more} go={setPage} />}</Card>
    {importing && <Dialog title="Import correspondents" onClose={() => setImporting(false)}><form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); void run(() => api('/admin/correspondents', { domainId: f.get('domain'), addresses: String(f.get('text')).split(/[\s,;]+/).filter(Boolean) }), 'The addresses were imported.').then((ok) => { reload(); if (ok) setImporting(false); }); }}>
      <Select label="Domain" name="domain" required>{domains?.items.map((d: any) => <option key={d.id} value={d.id}>{d.name}</option>)}</Select><TextArea label="Addresses" name="text" rows={10} required /><div><Button type="submit" kind="primary" busy={busy}>Import</Button></div></form></Dialog>}
  </>;
}
