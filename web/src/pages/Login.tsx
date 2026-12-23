// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { useState, type FormEvent } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router';
import { api, useLoad } from '../lib/api';
import { Button, Card, ErrorText, Input, Loading, Notice } from '../lib/ui';
import { useSession } from '../layout';

/** Sends a form, and keeps its error next to it. */
function useSubmit(job: (f: FormData) => Promise<unknown>) {
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true); setError(null);
    job(new FormData(e.currentTarget)).catch(setError).finally(() => setBusy(false));
  };
  return { error, busy, submit };
}

export function Home() {
  const { user, loaded } = useSession();
  const [sent, setSent] = useState(false);
  const { error, busy, submit } = useSubmit(async (f) => { await api('/auth/user/link', { email: f.get('email') }); setSent(true); });
  if (!loaded) return <Loading />;
  if (user) return <Navigate to="/my" replace />;
  return (
    <Card className="mx-auto max-w-md p-6">
      <h1 className="text-xl font-bold">Your held mail</h1>
      <p className="mt-1 text-soft">See who is waiting, let them through, and manage your own lists. We send a sign-in link to your work address.</p>
      {sent ? <div className="mt-5"><Notice tone="ok">If this address is protected here, a link is on its way. It works once, for 15 minutes.</Notice></div>
        : <form onSubmit={submit} className="mt-5 grid gap-4">
          <Input label="Your work email address" name="email" type="email" required autoComplete="email" autoFocus />
          <ErrorText error={error} />
          <Button type="submit" kind="primary" busy={busy}>Send me a link</Button>
        </form>}
      <p className="mt-6 border-t border-line pt-4 text-sm text-soft">Did you get an email that asks for postage? Open the payment link in it. <a className="text-post underline" href="/admin/login">Administrators sign in here</a>.</p>
    </Card>
  );
}
export function SignIn() {
  const { token } = useParams();
  const { refresh } = useSession();
  const navigate = useNavigate();
  const { error, busy, submit } = useSubmit(async () => { await api(`/auth/user/signin/${token}`, {}); await refresh(); void navigate('/my'); });
  return (
    <Card className="mx-auto max-w-sm p-6">
      <h1 className="text-xl font-bold">Sign in</h1>
      <form onSubmit={submit} className="mt-4 grid gap-4">
        <ErrorText error={error} />
        {error ? <a href="/" className="text-post underline">Ask for a new link</a> : <Button type="submit" kind="primary" busy={busy}>Continue to my held mail</Button>}
      </form>
    </Card>
  );
}
export function AdminLogin() {
  const { admin, loaded, refresh } = useSession();
  const [needsCode, setNeedsCode] = useState(false);
  const { error, busy, submit } = useSubmit(async (f) => {
    const r = await api('/auth/admin/login', { email: f.get('email'), password: f.get('password'), code: f.get('code') ?? '' });
    if (r.needsCode) setNeedsCode(true); else await refresh();
  });
  if (!loaded) return <Loading />;
  if (admin) return <Navigate to="/admin" replace />;
  return (
    <Card className="mx-auto max-w-sm p-6">
      <h1 className="text-xl font-bold">Administration</h1>
      <form onSubmit={submit} className="mt-5 grid gap-4">
        <Input label="Email address" name="email" type="email" required autoComplete="username" autoFocus />
        <Input label="Password" name="password" type="password" required autoComplete="current-password" />
        {needsCode && <Input label="Code from your authenticator app" name="code" required inputMode="numeric" pattern="[0-9]{6}" autoComplete="one-time-code" autoFocus />}
        <ErrorText error={error} />
        <Button type="submit" kind="primary" busy={busy}>Sign in</Button>
        <p className="text-sm text-soft">Forgot your password? Another administrator can make a new link, or run <code>./install.sh create-admin</code> on the server.</p>
      </form>
    </Card>
  );
}
export function Setup() {
  const { token } = useParams();
  const { data, error } = useLoad(`/auth/setup/${token}`);
  const { refresh } = useSession();
  const navigate = useNavigate();
  const form = useSubmit(async (f) => {
    if (f.get('password') !== f.get('repeat')) throw new Error('The two passwords are different.');
    await api(`/auth/setup/${token}`, { password: f.get('password') });
    await refresh(); void navigate('/admin');
  });
  if (!data) return error ? <div className="mx-auto max-w-md"><ErrorText error={error} /></div> : <Loading />;
  return (
    <Card className="mx-auto max-w-sm p-6">
      <h1 className="text-xl font-bold">Choose a password</h1>
      <p className="mt-1 text-soft">For {data.email}</p>
      <form onSubmit={form.submit} className="mt-5 grid gap-4">
        <input type="hidden" name="username" autoComplete="username" value={data.email} readOnly />
        <Input label="New password" name="password" type="password" minLength={12} required autoComplete="new-password" hint="At least 12 characters." />
        <Input label="Repeat the password" name="repeat" type="password" required autoComplete="new-password" />
        <ErrorText error={form.error} />
        <Button type="submit" kind="primary" busy={form.busy}>Save and sign in</Button>
      </form>
    </Card>
  );
}
