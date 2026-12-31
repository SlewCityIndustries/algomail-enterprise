// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { useState, type FormEvent, type ReactNode } from 'react';
import QRCode from 'qrcode';
import { api, useLoad, when } from '../lib/api';
import { Badge, Button, Card, Check, Code, Copy, Dialog, Empty, ErrorText, FilterBar, Input, Loading, Notice, PageTitle, Pager, Select, Table, TextArea, useAction } from '../lib/ui';
import { useCanEdit, useSession } from '../layout';

const Part = ({ title, children }: { title: string; children: ReactNode }) => <Card className="grid gap-4 p-5"><h2 className="font-bold">{title}</h2>{children}</Card>;

export function Settings() {
  const { data, error, reload } = useLoad('/admin/settings');
  const { data: x402 } = useLoad('/admin/x402-check');
  const [busy, run] = useAction();
  const edit = useCanEdit();
  if (!data) return error ? <ErrorText error={error} /> : <Loading />;
  const s = data.settings;
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const n = (k: string) => Number(f.get(k));
    void run(() => api('/admin/settings', {
      algorandNetwork: f.get('algorandNetwork'), algodUrl: f.get('algodUrl'), indexerUrl: f.get('indexerUrl'), facilitatorUrl: f.get('facilitatorUrl'), x402Enabled: f.has('x402Enabled'),
      spamBlockScore: n('spamBlockScore'), enforceDmarcReject: f.has('enforceDmarcReject'), trustedArcSealers: String(f.get('trustedArcSealers')).split(/[\s,]+/).filter(Boolean),
      smtpPerIpPerHour: n('smtpPerIpPerHour'), smtpPerSenderPerHour: n('smtpPerSenderPerHour'), challengePerSenderPerDay: n('challengePerSenderPerDay'), challengePerHour: n('challengePerHour'),
      blockedDays: n('blockedDays'), releasedDays: n('releasedDays'), recordDays: n('recordDays'), postmasterAddress: f.get('postmasterAddress'), alertWebhookUrl: f.get('alertWebhookUrl'),
    }, 'PUT'), 'Saved.').then((ok) => ok && reload());
  };
  const num = (name: string, label: string, hint?: string) => <Input label={label} name={name} type="number" min={0} defaultValue={s[name]} required hint={hint} />;
  return <>
    <PageTitle lead="For the whole gateway. Backends, postage and payment addresses are on each domain’s page.">Settings</PageTitle>
    <form key={JSON.stringify(s)} onSubmit={submit}><fieldset disabled={!edit} className="grid gap-5">
      <Part title="Operation">
        <Input label="Who reads mail to postmaster and abuse at the gateway" name="postmasterAddress" type="email" defaultValue={s.postmasterAddress} hint="An address at one of your protected domains." />
        <Input label="Alert webhook" name="alertWebhookUrl" type="url" defaultValue={s.alertWebhookUrl} hint="Gets a JSON message when something needs attention and when it is over. Works with Slack and Mattermost webhooks." />
      </Part>
      <Part title="Payments">
        <Notice>Senders also pay a service fee of {data.serviceFee.algo} ALGO to the developer of AlgoMail, in the same transaction group as the postage. It does not reduce your postage. x402 payments by agents carry no service fee.</Notice>
        <Select label="Algorand network" name="algorandNetwork" defaultValue={s.algorandNetwork}><option value="mainnet">MainNet</option><option value="testnet">TestNet (for trying out)</option></Select>
        <div className="grid items-start gap-4 sm:grid-cols-2"><Input label="Node (algod)" name="algodUrl" type="url" defaultValue={s.algodUrl} placeholder="public endpoint" /><Input label="Indexer" name="indexerUrl" type="url" defaultValue={s.indexerUrl} placeholder="public endpoint" /></div>
        <Check name="x402Enabled" defaultChecked={s.x402Enabled} label="Let software agents pay with x402 (USDC)" hint={s.x402Enabled && x402 ? `Facilitator: ${x402.text}` : undefined} />
        <Input label="x402 facilitator" name="facilitatorUrl" type="url" defaultValue={s.facilitatorUrl} />
      </Part>
      <Part title="Filtering">
        <Input label="Refuse mail from this spam score" name="spamBlockScore" type="number" step="0.5" min={1} max={100} defaultValue={s.spamBlockScore} hint="Allowed senders and correspondents are never judged by score." />
        <Check name="enforceDmarcReject" defaultChecked={s.enforceDmarcReject} label="Refuse mail that fails its own domain’s DMARC policy “reject”" />
        <TextArea label="Trusted forwarders (ARC)" name="trustedArcSealers" rows={2} defaultValue={s.trustedArcSealers.join('\n')} hint="Domains whose ARC seal is believed when a mailing list or forwarder broke DKIM, such as google.com. One per line." />
        <div className="grid items-start gap-4 sm:grid-cols-2">{num('smtpPerIpPerHour', 'Strangers’ mail per sending server and hour', 'Counted per recipient. Senders you allowed or wrote to are not limited. The same number of unknown recipients slows a server down.')}{num('smtpPerSenderPerHour', 'Strangers’ mail per sender and hour', 'Counted per recipient.')}{num('challengePerSenderPerDay', 'Payment links per sender and day')}{num('challengePerHour', 'Payment links per hour, in total')}</div>
      </Part>
      <Part title="Storage"><div className="grid items-start gap-4 sm:grid-cols-3">{num('releasedDays', 'Days to keep relayed mail')}{num('blockedDays', 'Days to keep refused mail')}{num('recordDays', 'Days to keep records', 'Who, when and why, without contents.')}</div></Part>
      {edit && <div><Button type="submit" kind="primary" busy={busy}>Save</Button></div>}
    </fieldset></form>
    <div className="mt-5 grid gap-5">
      {data.learnAddress && <Part title="Address for copies of outgoing mail"><Code>{data.learnAddress}</Code><p className="text-sm text-soft">Whoever knows it can make senders free. If it leaked, make a new one and change it at every backend at the same time.</p>
        <div><Button small kind="danger" onClick={() => confirm('Copies to the old address will be refused. Go on?') && void run(() => api('/admin/learn-address/rotate', {}), 'There is a new address.').then(reload)}>Make a new address</Button></div></Part>}
      <Card><h2 className="px-5 pt-4 font-bold">DNS records of the gateway itself</h2><Table head={['Type', 'Name', 'Value', '']}>{data.records.map((r: any) => <tr key={r.type + r.name}><td>{r.type}</td><td className="break-all">{r.name}</td><td className="max-w-96"><span className="block max-h-16 overflow-hidden break-all">{r.value}</span>{r.note && <span className="text-soft">{r.note}</span>}</td><td><Copy value={r.value} /></td></tr>)}</Table></Card>
    </div>
  </>;
}

export function Access() {
  const { admin, refresh } = useSession();
  const { data, reload } = useLoad('/admin/admins');
  const { data: tokens, reload: reloadTokens } = useLoad('/admin/tokens');
  const [secret, setSecret] = useState<{ title: string; text: string; value: string } | null>(null);
  const [totp, setTotp] = useState<{ secret: string; ticket: string; image: string } | null>(null);
  const [busy, run] = useAction();
  const edit = useCanEdit();
  const form = (job: (f: FormData) => Promise<unknown>, done?: string) => (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); const el = e.currentTarget; void run(() => job(new FormData(el)), done).then((ok) => ok && el.reset()); };
  const roles = <><option value="admin">Can change everything</option><option value="viewer">Can only view</option></>;
  return <>
    <PageTitle>Access</PageTitle>
    <div className="grid gap-5">
      <Card className="grid gap-5 p-5 md:grid-cols-2">
        <form className="grid content-start gap-3" onSubmit={form((f) => api('/auth/admin/password', { current: f.get('current'), password: f.get('password') }), 'Your password was changed. Other browsers are signed out.')}>
          <h2 className="font-bold">Your password</h2><Input label="Current password" name="current" type="password" required autoComplete="current-password" /><Input label="New password" name="password" type="password" required minLength={12} autoComplete="new-password" /><div><Button type="submit" busy={busy}>Change</Button></div></form>
        <form className="grid content-start gap-3" onSubmit={form(async (f) => {
          if (admin?.totp) { await api('/auth/admin/totp/disable', { current: f.get('current') }); await refresh(); return; }
          const t = await api('/auth/admin/totp/start', { current: f.get('current') });
          setTotp({ ...t, image: await QRCode.toDataURL(t.uri, { width: 220, margin: 2 }) });
        })}>
          <h2 className="font-bold">Second factor {admin?.totp ? <Badge tone="ok">On</Badge> : <Badge tone="warn">Off</Badge>}</h2><p className="text-sm text-soft">A code from an authenticator app at every sign-in.</p>
          <Input label="Current password" name="current" type="password" required autoComplete="current-password" /><div><Button type="submit" kind={admin?.totp ? 'danger' : 'primary'} busy={busy}>{admin?.totp ? 'Switch off' : 'Set up'}</Button></div></form>
      </Card>
      <Card><h2 className="px-5 pt-4 font-bold">Administrators</h2>
        {!data ? <Loading /> : <Table head={['Address', 'Role', 'Sign-in', '']}>{data.items.map((a: any) => <tr key={a.id}><td className="font-semibold break-all">{a.email} {!a.active && <Badge tone="due">Off</Badge>}</td><td>{a.role === 'admin' ? 'Administrator' : 'Viewer'}</td>
          <td><span className="flex flex-wrap gap-1.5">{!a.ready && <Badge tone="warn">No password yet</Badge>}<Badge tone={a.totp ? 'ok' : 'neutral'}>{a.totp ? 'Second factor' : 'Password only'}</Badge></span></td>
          <td className="text-right">{edit && a.id !== admin?.id && <span className="inline-flex gap-2"><Button small disabled={busy} onClick={() => confirm(`Make a new password link for ${a.email}? It also removes the second factor.`) && void run(async () => setSecret({ title: 'New password link', text: `For ${a.email}. Also mailed to them. It works once, for 3 days, and is not shown again.`, value: (await api(`/admin/admins/${a.id}/reset`, {})).link }))}>New link</Button>
            <Button small kind="danger" disabled={busy} onClick={() => void run(() => api(`/admin/admins/${a.id}`, { active: !a.active }, 'PATCH'), 'Saved.').then(reload)}>{a.active ? 'Switch off' : 'Switch on'}</Button></span>}</td></tr>)}</Table>}
        {edit && <form className="flex flex-wrap items-end gap-3 border-t border-line p-4" onSubmit={form(async (f) => { const r = await api('/admin/admins', { email: f.get('email'), role: f.get('role') }); reload(); setSecret({ title: 'Password link', text: `Send this link to ${f.get('email')}. It works once, for 3 days, and is not shown again.`, value: r.link }); })}>
          <div className="min-w-56 flex-1"><Input label="Add an administrator" name="email" type="email" required /></div><div><Select label="Role" name="role">{roles}</Select></div><Button type="submit" busy={busy}>Add</Button></form>}
      </Card>
      <Card><h2 className="px-5 pt-4 font-bold">API tokens</h2>
        {!tokens ? <Loading /> : tokens.items.length ? <Table head={['Name', 'Role', 'Last used', 'Expires', '']}>{tokens.items.map((t: any) => <tr key={t.id}><td className="font-semibold">{t.name}<span className="block font-normal text-soft">{t.created_by}</span></td><td>{t.role === 'admin' ? 'Administrator' : 'Viewer'}</td><td>{t.used_at ? when(t.used_at) : 'never'}</td><td>{t.expires_at ? when(t.expires_at) : 'never'}</td>
          <td className="text-right">{edit && <Button small kind="danger" disabled={busy} onClick={() => void run(() => api(`/admin/tokens/${t.id}`, undefined, 'DELETE'), 'The token was revoked.').then(reloadTokens)}>Revoke</Button>}</td></tr>)}</Table> : <Empty title="No tokens">For scripts that manage lists or read statistics (docs/API.md).</Empty>}
        {edit && <form className="flex flex-wrap items-end gap-3 border-t border-line p-4" onSubmit={form(async (f) => { const r = await api('/admin/tokens', { name: f.get('name'), role: f.get('role'), days: Number(f.get('days')) }); reloadTokens(); setSecret({ title: 'API token', text: 'Copy it now. It is not shown again.', value: r.token }); })}>
          <div className="min-w-48 flex-1"><Input label="New token for" name="name" required maxLength={60} placeholder="monitoring" /></div><div><Select label="Role" name="role" defaultValue="viewer">{roles}</Select></div><div className="w-28"><Input label="Days valid" name="days" type="number" min={1} max={3650} defaultValue={365} required /></div><Button type="submit" busy={busy}>Create</Button></form>}
      </Card>
    </div>
    {secret && <Dialog title={secret.title} onClose={() => setSecret(null)}><p className="mb-3">{secret.text}</p><Code>{secret.value}</Code></Dialog>}
    {totp && <Dialog title="Set up the second factor" onClose={() => setTotp(null)}><form className="grid gap-4" onSubmit={form(async (f) => { await api('/auth/admin/totp/confirm', { ticket: totp.ticket, code: f.get('code') }); setTotp(null); await refresh(); reload(); }, 'The second factor is on.')}>
      <p>Scan this with an authenticator app, then enter the code it shows.</p><img src={totp.image} alt="QR code for the authenticator app" className="size-[220px] rounded-lg" /><Code>{totp.secret}</Code>
      <Input label="Code" name="code" required inputMode="numeric" pattern="[0-9]{6}" autoComplete="one-time-code" /><div><Button type="submit" kind="primary" busy={busy}>Switch on</Button></div></form></Dialog>}
  </>;
}

export function Audit() {
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const { data, error } = useLoad(`/admin/audit?page=${page}&q=${encodeURIComponent(q)}`);
  return <>
    <PageTitle lead="Every change by administrators, users and the command line. The database refuses to alter these records.">Audit log</PageTitle>
    <Card><FilterBar q={q} setQ={(v) => { setQ(v); setPage(1); }} placeholder="Who, what or target" /><ErrorText error={error} />
      {!data ? !error && <Loading /> : data.items.length ? <Table head={['When', 'Who', 'What', 'Details']}>{data.items.map((a: any) => <tr key={a.id}><td className="whitespace-nowrap">{when(a.at)}</td><td className="break-all">{a.actor}{a.ip && <span className="block text-soft">{a.ip}</span>}</td><td><span className="font-semibold">{a.action}</span><span className="block break-all text-soft">{a.target}</span></td><td className="max-w-96 break-all text-soft">{Object.keys(a.detail ?? {}).length > 0 && JSON.stringify(a.detail)}</td></tr>)}</Table> : <Empty title="Nothing found" />}
      {data && <Pager page={page} more={data.more} go={setPage} />}</Card>
  </>;
}
