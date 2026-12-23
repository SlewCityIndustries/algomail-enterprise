// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { Link, NavLink, Outlet, useNavigate } from 'react-router';
import { api } from './lib/api';
import { Button, cx } from './lib/ui';

export interface Me {
  admin: { id: string | null; name: string; role: 'admin' | 'viewer'; totp: boolean } | null;
  user: { address: string } | null; siteName: string; host: string;
}
const NOBODY: Me = { admin: null, user: null, siteName: 'AlgoMail Enterprise', host: '' };
const Session = createContext<Me & { loaded: boolean; refresh: () => Promise<void> }>({ ...NOBODY, loaded: false, refresh: async () => {} });
export const useSession = () => useContext(Session);
export const useCanEdit = () => useSession().admin?.role === 'admin';
export function SessionProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const refresh = useCallback(() => api<Me>('/auth/me').then((r) => { document.title = r.siteName; setMe(r); }, () => setMe(NOBODY)), []);
  useEffect(() => { void refresh(); }, [refresh]);
  return <Session value={{ ...(me ?? NOBODY), loaded: me !== null, refresh }}>{children}</Session>;
}

function ThemeButton() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));
  return (
    <Button kind="quiet" small aria-label={dark ? 'Use light colors' : 'Use dark colors'} onClick={() => {
      document.documentElement.classList.toggle('dark', !dark);
      try { localStorage.setItem('theme', dark ? 'light' : 'dark'); } catch { /* storage may be blocked */ }
      setDark(!dark);
    }}>{dark ? 'Light' : 'Dark'}</Button>
  );
}
const Logo = () => (
  <Link to="/" className="flex items-center gap-2 font-bold tracking-tight whitespace-nowrap"><img src="/favicon.svg" alt="" className="size-7" />{useSession().siteName}</Link>
);
const link = ({ isActive }: { isActive: boolean }) =>
  cx('rounded-lg px-3 py-1.5 text-sm font-medium whitespace-nowrap', isActive ? 'bg-sunk text-ink' : 'text-soft hover:text-ink');

export function PublicLayout() {
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="border-b border-line bg-card">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3"><Logo /><ThemeButton /></div>
      </header>
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8"><Outlet /></main>
    </div>
  );
}

const PAGES = {
  user: [['Mail', [['/my', 'Held mail'], ['/my/lists', 'My lists'], ['/my/settings', 'Preferences']]]],
  admin: [
    ['Mail', [['/admin', 'Overview'], ['/admin/mail', 'Messages'], ['/admin/payments', 'Payments']]],
    ['Rules', [['/admin/lists', 'Lists'], ['/admin/correspondents', 'Correspondents']]],
    ['Setup', [['/admin/domains', 'Domains'], ['/admin/users', 'Mailboxes'], ['/admin/settings', 'Settings'], ['/admin/access', 'Access'], ['/admin/audit', 'Audit log']]],
  ],
} as const;

export function AppLayout({ kind }: { kind: 'admin' | 'user' }) {
  const { admin, user, refresh } = useSession();
  const navigate = useNavigate();
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="border-b border-line bg-card">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
          <Logo />
          <span className="ml-auto max-w-full truncate text-sm text-soft">{kind === 'admin' ? admin?.name : user?.address}{kind === 'admin' && admin?.role === 'viewer' && ' (view only)'}</span>
          <ThemeButton />
          <Button kind="quiet" small onClick={() => void api(`/auth/${kind}/logout`, {}).then(refresh).then(() => navigate(kind === 'admin' ? '/admin/login' : '/'))}>Sign out</Button>
        </div>
      </header>
      <div className="mx-auto grid w-full max-w-7xl flex-1 grid-cols-[minmax(0,1fr)] content-start gap-4 px-4 py-4 md:grid-cols-[11rem_minmax(0,1fr)] md:gap-8 md:py-6">
        <div className="flex gap-1 overflow-x-auto md:flex-col md:overflow-visible">
          {PAGES[kind].map(([title, items]) => (
            <nav key={title} aria-label={title} className="flex gap-1 md:flex-col">
              <p className="hidden px-3 pt-3 pb-1 text-sm font-semibold text-soft md:block">{title}</p>
              {items.map(([to, label]) => <NavLink key={to} to={to} end={to === '/admin' || to === '/my'} className={link}>{label}</NavLink>)}
            </nav>
          ))}
        </div>
        <main className="min-w-0"><Outlet /></main>
      </div>
    </div>
  );
}
