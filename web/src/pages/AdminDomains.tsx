// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api, postage, trim, useLoad } from '../lib/api';
import { Badge, Button, Card, Check, Code, Dialog, Empty, ErrorText, FilterBar, Input, Loading, Notice, PageTitle, Pager, Select, Table, TextArea, useAction } from '../lib/ui';
import { useCanEdit } from '../layout';
import { PostageFields } from './shared';

export function Domains() {
  const { data, error } = useLoad('/admin/domains');
  const [adding, setAdding] = useState(false);
  const navigate = useNavigate();
  const [busy, run] = useAction();
  return <>
    <PageTitle lead="Each protected domain has its own backend, postage and payment address." actions={useCanEdit() && <Button kind="primary" onClick={() => setAdding(true)}>Add a domain</Button>}>Domains</PageTitle>
    <ErrorText error={error} />
    <Card>{!data ? !error && <Loading /> : data.items.length ? <Table head={['Domain', 'Backend', 'Postage', 'Held', '']}>
      {data.items.map((d: any) => <tr key={d.id}><td><Link to={`/admin/domains/${d.id}`} className="font-semibold text-post underline">{d.name}</Link>
        <span className="mt-1 flex gap-1.5">{!d.active ? <Badge>Off</Badge> : <Badge tone={d.mode === 'enforce' ? 'ok' : 'warn'}>{d.mode === 'enforce' ? 'Enforcing' : 'Monitoring'}</Badge>}</span></td>
        <td className="break-all">{d.backend_hosts.join(', ')}</td><td className="whitespace-nowrap">{postage(d.postage_usdc, d.postage_algo)}{!d.pay_to_algorand && <span className="block text-due">No payment address</span>}</td><td>{d.held}</td>
        <td className="text-right"><Link to={`/admin/domains/${d.id}`} className="font-semibold text-post underline">Open</Link></td></tr>)}
    </Table> : <Empty title="No domain yet">Add your company’s domain. It starts in monitor mode: all mail is delivered, and you see what would have happened.</Empty>}</Card>
    {adding && <Dialog title="Add a domain" onClose={() => setAdding(false)}>
      <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); void run(async () => {
        const d = await api('/admin/domains', { name: f.get('name'), backendHosts: hosts(f.get('hosts')) });
        void navigate(`/admin/domains/${d.id}`);
      }); }}>
        <Input label="Domain of the email addresses" name="name" required placeholder="contoso.com" autoCapitalize="none" autoFocus />
        <Input label="Where to deliver accepted mail" name="hosts" required placeholder="contoso-com.mail.protection.outlook.com" autoCapitalize="none" hint="Your mail server today. For Microsoft 365, the MX value in the admin center. For Google, smtp.google.com. More than one: separate with commas." />
        <Notice>Do not change the domain’s MX record yet. The next page has the steps in order.</Notice>
        <div><Button type="submit" kind="primary" busy={busy}>Add</Button></div>
      </form>
    </Dialog>}
  </>;
}
const Step = ({ n, title, children }: { n: number; title: string; children: ReactNode }) => <li className="grid grid-cols-[2rem_minmax(0,1fr)] gap-x-2 py-3"><span className="grid size-7 place-items-center rounded-full bg-sunk text-sm font-bold">{n}</span><div className="grid gap-2"><p className="font-semibold">{title}</p>{children}</div></li>;
const Part = ({ title, children }: { title: string; children: ReactNode }) => <fieldset className="grid gap-4 border-line not-first:border-t not-first:pt-5"><legend className="float-left mb-3 w-full font-bold">{title}</legend>{children}</fieldset>;
const hosts = (v: FormDataEntryValue | null) => String(v).split(/[\s,]+/).filter(Boolean);

export function DomainPage() {
  const { id } = useParams();
  const { data: d, error, reload } = useLoad(`/admin/domains/${id}`);
  const edit = useCanEdit();
  if (!d) return error ? <ErrorText error={error} /> : <Loading />;
  return <>
    <PageTitle lead={<Link to="/admin/domains" className="underline">All domains</Link>}>{d.name}</PageTitle>
    <div className="grid gap-5">
      <Mode d={d} reload={reload} edit={edit} />
      <SetupSteps d={d} />
      <DomainForm key={JSON.stringify(d)} d={d} reload={reload} edit={edit} />
      {edit && <Remove d={d} />}
    </div>
  </>;
}
function Mode({ d, reload, edit }: { d: any; reload: () => void; edit: boolean }) {
  const [busy, run] = useAction();
  const to = d.mode === 'enforce' ? 'monitor' : 'enforce';
  return <Card className="flex flex-wrap items-center justify-between gap-4 p-5">
    <div className="max-w-prose"><h2 className="font-bold">{d.mode === 'enforce' ? 'Enforcing' : 'Monitoring'}</h2><p className="text-soft">{d.mode === 'enforce'
      ? 'Unknown senders are held and asked for postage. Spam and blocked senders are refused.' : 'All mail to existing mailboxes is delivered, and nobody is asked to pay. Everybody who writes to you is collected, so that you can allow them before you enforce.'}</p>
      <Link to={`/admin/domains/${d.id}/senders`} className="font-semibold text-post underline">{d.mode === 'enforce' ? 'See who writes to you' : 'Choose which senders to allow'}</Link></div>
    {edit && <Button kind={to === 'enforce' ? 'primary' : 'plain'} busy={busy} onClick={() => (to === 'monitor' || confirm(`Start holding mail from unknown senders to ${d.name}?`)) && void run(() => api(`/admin/domains/${d.id}`, { mode: to }, 'PATCH'), 'Saved.').then(reload)}>{to === 'enforce' ? 'Start enforcing' : 'Go back to monitoring'}</Button>}
  </Card>;
}
function SetupSteps({ d }: { d: any }) {
  const [result, setResult] = useState<any>(null);
  const [pay, setPay] = useState<any>(null);
  const [busy, run] = useAction();
  const edit = useCanEdit();
  const s = d.setup;
  return <Card className="p-5"><details open={d.mode === 'monitor'}><summary className="cursor-pointer font-bold">Setup, in this order</summary>
    <ol className="mt-2 divide-y divide-line text-sm">
      <Step n={1} title="Test the backend">
        <p>The gateway connects, checks TLS, and asks whether an address exists. No mail is sent.</p>
        {edit && <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); void run(async () => setResult(await api(`/admin/domains/${d.id}/test`, { recipient: f.get('recipient') }))); }}>
          <div className="min-w-56 flex-1"><Input label="An existing address" name="recipient" type="email" placeholder={`you@${d.name}`} /></div><Button type="submit" busy={busy}>Test now</Button></form>}
        {result && <Notice tone={result.ok ? 'ok' : 'due'}><p className="font-semibold">{result.ok ? 'The backend accepts mail from this gateway.' : 'That did not work.'}</p><p className="break-words">{[result.host, result.tls, result.text].filter(Boolean).join(' · ')}</p></Notice>}
      </Step>
      <Step n={2} title="Send copies of outgoing mail to the gateway">
        <p>That is how it learns whom your people write to, so that answers are free. Keep this address secret:</p>
        {s.learnAddress ? <Code>{s.learnAddress}</Code> : <p className="text-soft">Visible to administrators who can edit.</p>}
        <p>{s.kind === 'microsoft365' ? 'In PowerShell, this creates the transport rule and trusts the gateway’s ARC seal. It only shows what it would do until you remove -WhatIf.' : s.kind === 'google' ? 'Google Admin: Gmail, Routing, Outbound messages, Add more recipients (docs/GOOGLE-WORKSPACE.md).' : 'Add it as a blind copy recipient for all outgoing mail (docs/OTHER-BACKENDS.md).'}</p>
        {s.scripts && <Code>{s.scripts.prepare}</Code>}
      </Step>
      <Step n={3} title="Set postage and your Algorand address"><p>Below on this page. Until then, unknown senders would be held without a payment link.</p>
        {edit && <div><Button small busy={busy} onClick={() => void run(async () => setPay(await api(`/admin/domains/${d.id}/payment-check`)))}>Check the payment address</Button></div>}
        {pay && <Notice tone={pay.problems.length ? 'due' : 'ok'}>{pay.problems.join('. ') || 'Payments can arrive.'}</Notice>}</Step>
      <Step n={4} title="Change the domain’s MX record to this gateway only"><Code>{s.mx}</Code><p>Remove the other MX records: spammers use whatever is left. SPF, DKIM and DMARC of {d.name} stay as they are.</p></Step>
      <Step n={5} title="Lock the backend, a day after the MX change">
        <p>Otherwise anyone can write to the backend directly and skip the gateway.</p>
        {s.scripts ? <><p>In PowerShell with ExchangeOnlineManagement. It only shows what it would do until you remove -WhatIf (docs/MICROSOFT365.md):</p><Code>{s.scripts.lock}</Code></>
          : s.kind === 'google' ? <p>Google Admin: Gmail, Spam, Phishing and Malware, Inbound gateway, with “Reject all mail not from gateway IPs” (docs/GOOGLE-WORKSPACE.md).</p> : <p>Accept port 25 only from this gateway’s address, in the firewall or the mail server (docs/OTHER-BACKENDS.md).</p>}
      </Step>
      <Step n={6} title="Watch for some days, then enforce"><p><Link to={`/admin/domains/${d.id}/senders`} className="font-semibold text-post underline">Senders</Link> lists every domain and address that wrote to you, with the mail that would have been held first. Tick the ones to allow. Messages shows each email.</p></Step>
    </ol></details></Card>;
}
function DomainForm({ d, reload, edit }: { d: any; reload: () => void; edit: boolean }) {
  const [busy, run] = useAction();
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const text = (k: string) => String(f.get(k) ?? '');
    const password = text('backendPassword');
    void run(() => api(`/admin/domains/${d.id}`, {
      active: f.has('active'), backendHosts: hosts(f.get('hosts')), backendPort: Number(text('port')), backendTls: text('tls'), backendUser: text('backendUser'),
      ...(password || !text('backendUser') ? { backendPassword: password } : {}),
      recipientCheck: text('recipientCheck'), payToAlgorand: text('payTo').trim(), postageUsdc: text('usdc'), postageAlgo: text('algo'), holdDays: Number(text('holdDays')),
      challengeEnabled: f.has('challenge'), challengeNote: text('note'), contactAddress: text('contact'), learnScope: text('learnScope'), allowAfterPayment: f.has('allowAfterPayment'),
      usersCanRelease: f.has('usersCanRelease'), usersCanSetPostage: f.has('usersCanSetPostage'), digestEnabled: f.has('digest'),
    }, 'PATCH'), 'Saved.').then((ok) => ok && reload());
  };
  const amount = { inputMode: 'decimal' as const, pattern: '[0-9]+(\\.[0-9]{1,6})?', placeholder: 'not offered' };
  return <Card className="p-5"><form onSubmit={submit}><fieldset disabled={!edit} className="grid gap-6">
    <Part title="Postage">
      <div className="grid items-start gap-4 sm:grid-cols-2"><Input label="USDC" name="usdc" defaultValue={trim(d.postage_usdc)} {...amount} /><Input label="ALGO" name="algo" defaultValue={trim(d.postage_algo)} {...amount} hint="Fill in one or both. The sender chooses." /></div>
      <Input label="Your Algorand address" name="payTo" defaultValue={d.pay_to_algorand} spellCheck={false} autoComplete="off" maxLength={58} hint="Public address only. This system never needs a private key or recovery phrase. For USDC, the account must have opted in to USDC." />
      <Input label="Days to hold unpaid mail" name="holdDays" type="number" min={1} max={90} defaultValue={d.hold_days} />
      <Check name="challenge" defaultChecked={d.challenge_enabled} label="Mail a payment link to verified unknown senders" />
      <TextArea label="A sentence of yours in that email" name="note" rows={2} maxLength={1000} defaultValue={d.challenge_note} placeholder="Optional" />
      <Input label="Contact for senders who should not have to pay" name="contact" type="email" maxLength={254} defaultValue={d.contact_address} placeholder={`security@${d.name}`}
        hint="The email then says: “If you believe you received this request in error, please contact this address and request to be added to the whitelist.” Mail to it is never held for payment; spam and blocked senders are still refused. Use an existing mailbox at a protected domain. Empty: the sentence is left out." />
      <Check name="allowAfterPayment" defaultChecked={d.allow_after_payment} label="Who paid once writes to that mailbox for free afterwards" />
    </Part>
    <Part title="Backend">
      <Input label="Hosts" name="hosts" required defaultValue={d.backend_hosts.join(', ')} hint="Tried in this order." />
      <div className="grid items-start gap-4 sm:grid-cols-2"><Input label="Port" name="port" type="number" min={1} max={65535} defaultValue={d.backend_port} />
        <Select label="TLS" name="tls" defaultValue={d.backend_tls}><option value="verify">Required, with a valid certificate</option><option value="require">Required, any certificate</option><option value="opportunistic">If offered</option></Select></div>
      <div className="grid items-start gap-4 sm:grid-cols-2"><Input label="User name" name="backendUser" defaultValue={d.backend_user} autoComplete="off" hint="Only if your smart host asks for one." /><Input label="Password" name="backendPassword" type="password" autoComplete="new-password" placeholder={d.has_backend_password ? 'unchanged' : ''} /></div>
      <Select label="Which recipients exist" name="recipientCheck" defaultValue={d.recipient_check}><option value="probe">Ask the backend</option><option value="list">Only those under Mailboxes</option><option value="any">Accept every address</option></Select>
    </Part>
    <Part title="People">
      <Select label="Somebody your company wrote to may answer" name="learnScope" defaultValue={d.learn_scope}><option value="domain">Everyone at this domain</option><option value="user">Only the person who wrote</option></Select>
      <Check name="usersCanRelease" defaultChecked={d.users_can_release} label="Users can accept their held mail" /><Check name="usersCanSetPostage" defaultChecked={d.users_can_set_postage} label="Users can set their own postage" /><Check name="digest" defaultChecked={d.digest_enabled} label="Offer a daily summary of held mail" />
      <Check name="active" defaultChecked={d.active} label="This domain is active" hint="Off: the gateway refuses its mail." />
    </Part>
    {edit && <div><Button type="submit" kind="primary" busy={busy}>Save</Button></div>}
  </fieldset></form></Card>;
}
function Remove({ d }: { d: any }) {
  const [busy, run] = useAction();
  const navigate = useNavigate();
  return <Card className="p-5"><details><summary className="cursor-pointer font-bold">Remove this domain</summary>
    <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); const confirm = new FormData(e.currentTarget).get('confirm'); void run(() => api(`/admin/domains/${d.id}`, { confirm }, 'DELETE'), `${d.name} was removed.`).then((ok) => { if (ok) void navigate('/admin/domains'); }); }}>
      <div className="min-w-56 flex-1"><Input label={`Type ${d.name} to confirm`} name="confirm" required autoComplete="off" hint="Point its MX record elsewhere first. Held mail, lists and mail still waiting for the backend are deleted." /></div><Button type="submit" kind="danger" busy={busy}>Remove</Button></form></details></Card>;
}

export function Mailboxes() {
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<any>(null);
  const [adding, setAdding] = useState(false);
  const [busy, run] = useAction();
  const edit = useCanEdit();
  const { data, error, reload } = useLoad(`/admin/mailboxes?page=${page}&q=${encodeURIComponent(q)}`);
  return <>
    <PageTitle lead="They appear here by themselves with their first mail. Add them ahead of time if the domain only takes listed addresses." actions={edit && <Button kind="primary" onClick={() => setAdding(true)}>Add addresses</Button>}>Mailboxes</PageTitle>
    <Card><FilterBar q={q} setQ={(v) => { setQ(v); setPage(1); }} placeholder="Address" /><ErrorText error={error} />
      {!data ? !error && <Loading /> : data.items.length ? <Table head={['Address', 'Postage', 'Own rules', 'Held', '']}>
        {data.items.map((b: any) => <tr key={b.id}><td className="font-semibold break-all">{b.address} {!b.active && <Badge tone="due">Off</Badge>}</td><td>{b.postage_mode === 'inherit' ? 'As the domain' : b.postage_mode === 'off' ? 'None' : postage(b.postage_usdc, b.postage_algo)}</td><td>{b.entries}</td><td>{b.held}</td>
          <td className="text-right">{edit && <Button small onClick={() => setOpen(b)}>Edit</Button>}</td></tr>)}
      </Table> : <Empty title="No mailboxes" />}{data && <Pager page={page} more={data.more} go={setPage} />}</Card>
    {open && <MailboxDialog b={open} close={() => setOpen(null)} reload={reload} />}
    {adding && <Dialog title="Add addresses" onClose={() => setAdding(false)}><form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); const text = String(new FormData(e.currentTarget).get('addresses')); void run(async () => {
      const r = await api('/admin/mailboxes', { addresses: text.split(/[\s,;]+/).filter(Boolean) });
      if (r.refused.length) throw new Error(`${r.added} added. Not at a protected domain: ${r.refused.slice(0, 5).join(', ')}`);
    }, 'The addresses were added.').then((ok) => { reload(); if (ok) setAdding(false); }); }}>
      <TextArea label="Addresses" name="addresses" rows={8} required hint="One per line, for example pasted from an export." /><div><Button type="submit" kind="primary" busy={busy}>Add</Button></div></form></Dialog>}
  </>;
}
function MailboxDialog({ b, close, reload }: { b: any; close: () => void; reload: () => void }) {
  const [mode, setMode] = useState(b.postage_mode);
  const [busy, run] = useAction();
  const done = (ok: boolean) => { if (ok) { close(); reload(); } };
  return <Dialog title={b.address} onClose={close}><form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); void run(() => api(`/admin/mailboxes/${b.id}`, {
    active: f.has('active'), digest: f.has('digest'), postage: { postageMode: mode, postageUsdc: f.get('usdc') ?? '', postageAlgo: f.get('algo') ?? '' }, entraOid: String(f.get('oid')).trim() || null }, 'PATCH'), 'Saved.').then(done); }}>
    <PostageFields mode={mode} setMode={setMode} usdc={trim(b.postage_usdc)} algo={trim(b.postage_algo)} domainText="its postage" />
    <Input label="Microsoft user (object ID)" name="oid" defaultValue={b.entra_oid ?? ''} pattern="\s*[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\s*" hint="Who may open this mailbox in the Outlook add-in. Empty: nobody." />
    <Check name="digest" defaultChecked={b.digest} label="Daily summary of held mail" /><Check name="active" defaultChecked={b.active} label="Accept mail for this address" />
    <div className="flex gap-2"><Button type="submit" kind="primary" busy={busy}>Save</Button><Button kind="danger" busy={busy} onClick={() => confirm(`Remove ${b.address} with its own rules?`) && void run(() => api(`/admin/mailboxes/${b.id}`, undefined, 'DELETE'), 'Removed.').then(done)}>Remove</Button></div>
  </form></Dialog>;
}
