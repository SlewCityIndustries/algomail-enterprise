// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { useState } from 'react';
import { ago, api, bytes, postage, trim, useLoad, when } from '../lib/api';
import { Button, Card, Check, Dialog, Empty, ErrorText, FilterBar, Loading, Notice, PageTitle, Pager, Table, useAction } from '../lib/ui';
import { EntryBadges, EntryForm, MessageFacts, PostageFields, Sender, StatusBadges, type Message } from './shared';

export function Messages() {
  const [status, setStatus] = useState('held');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<Message | null>(null);
  const { data: me } = useLoad('/me');
  const { data, error, reload } = useLoad(`/me/messages?status=${status}&page=${page}&q=${encodeURIComponent(q)}`, 30000);
  return <>
    <PageTitle lead="Mail from people you have not written to. Nothing here is in your mailbox yet.">Held mail</PageTitle>
    {me?.monitor && <div className="mb-4"><Notice>Your company is still testing this. All mail reaches your mailbox for now.</Notice></div>}
    <Card>
      <FilterBar options={[['held', 'Held'], ['released', 'Accepted'], ['blocked', 'Blocked'], ['all', 'All']]} value={status} set={(v) => { setStatus(v); setPage(1); }} q={q} setQ={(v) => { setQ(v); setPage(1); }} placeholder="Sender or subject" />
      <ErrorText error={error} />
      {!data ? !error && <Loading /> : data.items.length ? <Table head={['From', 'Subject', 'Status', 'Received', '']}>
        {data.items.map((m: Message) => <tr key={m.id}>
          <td className="max-w-64"><Sender m={m} /></td><td className="max-w-80 truncate">{m.subject || '(no subject)'}</td><td><StatusBadges m={m} /></td><td className="whitespace-nowrap">{ago(m.received_at)}</td>
          <td className="text-right"><Button small onClick={() => setOpen(m)}>Open</Button></td></tr>)}
      </Table> : <Empty title={status === 'held' ? 'Nobody is waiting' : 'Nothing to show'} />}
      {data && <Pager page={page} more={data.more} go={setPage} />}
    </Card>
    {open && <MessageDialog m={open} canRelease={me?.canRelease} close={() => setOpen(null)} reload={reload} />}
  </>;
}
function MessageDialog({ m, canRelease, close, reload }: { m: Message; canRelease: boolean; close: () => void; reload: () => void }) {
  const { data } = useLoad(`/me/messages/${m.id}`);
  const [busy, run] = useAction();
  const act = (path: string, body: object, done: string) => void run(() => api(`/me/messages/${m.id}/${path}`, body), done).then((ok) => { if (ok) { close(); reload(); } });
  return <Dialog title={m.subject || '(no subject)'} onClose={close}>
    <p className="mb-3 font-semibold break-all">{m.from_name} {m.from_addr}</p>
    {m.source === 'smtp' && !m.auth_ok && <div className="mb-3"><Notice tone="warn">This sender could not be verified. The address may be forged.</Notice></div>}
    {data?.preview && <div className="mb-4"><p className="max-h-72 overflow-y-auto rounded-lg bg-sunk p-3 text-sm break-words whitespace-pre-wrap">{data.preview.text || '(no text)'}</p>
      {data.preview.attachments.length > 0 && <p className="mt-2 text-sm text-soft">Attachments: {data.preview.attachments.map((a: any) => `${a.name} (${bytes(a.size)})`).join(', ')}</p>}</div>}
    <MessageFacts m={m} />
    {m.status === 'held' && <div className="mt-5 flex flex-wrap gap-2">
      {canRelease && <Button kind="primary" small busy={busy} onClick={() => act('release', { allow: true }, 'On its way. This sender is on your allow list.')}>Accept and allow the sender</Button>}
      {canRelease && <Button small busy={busy} onClick={() => act('release', {}, 'On its way to your mailbox.')}>Accept once</Button>}
      <Button small kind="danger" busy={busy} onClick={() => act('delete', {}, 'The email was deleted.')}>Delete</Button>
    </div>}
  </Dialog>;
}

export function Lists() {
  const { data, error, reload } = useLoad('/me/lists');
  const [busy, run] = useAction();
  return <>
    <PageTitle lead="Your own rules. They come before your company’s, except for locked ones. People you write to are allowed by themselves.">My lists</PageTitle>
    <div className="grid gap-5">
      <EntryForm post={async (b) => { const r = await api('/me/lists', b); reload(); return r; }} />
      <Card><ErrorText error={error} />{!data ? !error && <Loading /> : data.items.length ? <Table head={['Sender', 'Rule', 'Added', '']}>
        {data.items.map((e: any) => <tr key={e.id}><td className="break-all"><span className="font-semibold">{e.value}</span>{e.note && <span className="block text-soft">{e.note}</span>}</td><td><EntryBadges e={e} /></td><td className="whitespace-nowrap">{when(e.created_at)}</td>
          <td className="text-right"><Button small kind="danger" disabled={busy} onClick={() => void run(() => api(`/me/lists/${e.id}`, undefined, 'DELETE'), `${e.value} was removed.`).then(reload)}>Remove</Button></td></tr>)}
      </Table> : <Empty title="No rules of your own yet" />}</Card>
    </div>
  </>;
}

export function Preferences() {
  const { data, error, reload } = useLoad('/me');
  if (!data) return error ? <ErrorText error={error} /> : <Loading />;
  return <PreferencesForm key={JSON.stringify(data)} me={data} reload={reload} />;
}
function PreferencesForm({ me, reload }: { me: any; reload: () => void }) {
  const [mode, setMode] = useState(me.postageMode);
  const [busy, run] = useAction();
  const inherited = postage(me.domainPostage.usdc, me.domainPostage.algo);
  return <>
    <PageTitle>Preferences</PageTitle>
    <div className="grid max-w-2xl gap-5">
      <Card className="p-5">
        {me.canSetPostage ? <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); void run(() => api('/me/postage', { postageMode: mode, postageUsdc: f.get('usdc') ?? '', postageAlgo: f.get('algo') ?? '' }, 'PUT'), 'Saved.').then((ok) => ok && reload()); }}>
          <PostageFields mode={mode} setMode={setMode} usdc={trim(me.postageUsdc)} algo={trim(me.postageAlgo)} domainText={inherited} />
          <div><Button type="submit" kind="primary" busy={busy}>Save</Button></div>
        </form> : <p>Unknown senders pay {me.postageMode === 'off' ? 'nothing' : me.postageMode === 'custom' ? postage(me.postageUsdc, me.postageAlgo) : inherited}. Your administrator sets this.</p>}
        <p className="mt-4 text-sm text-soft">Postage goes to your company’s account.</p>
      </Card>
      {me.digestAvailable && <Card className="p-5"><Check label="Mail me a daily summary of held email" checked={me.digest} onChange={(e) => void run(() => api('/me/digest', { digest: e.target.checked }, 'PUT'), 'Saved.').then(reload)} /></Card>}
    </div>
  </>;
}
