// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { createElement, lazy, StrictMode, Suspense, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, Navigate, Outlet, RouterProvider } from 'react-router';
import './index.css';
import { Loading, Toaster } from './lib/ui';
import { AppLayout, PublicLayout, SessionProvider, useSession } from './layout';
import { AdminLogin, Home, Setup, SignIn } from './pages/Login';

const Pay = lazy(() => import('./pages/Pay'));
const page = <K extends string>(load: () => Promise<Record<K, ComponentType>>, name: K) => { const P = lazy(() => load().then((m) => ({ default: m[name] as ComponentType }))); return createElement(P); };
const user = () => import('./pages/User');
const mail = () => import('./pages/AdminMail');
const domains = () => import('./pages/AdminDomains');
const lists = () => import('./pages/AdminLists');
const senders = () => import('./pages/AdminSenders');
const system = () => import('./pages/AdminSystem');

const Root = () => <SessionProvider><Toaster><Suspense fallback={<Loading />}><Outlet /></Suspense></Toaster></SessionProvider>;
function Guard({ kind }: { kind: 'admin' | 'user' }) {
  const s = useSession();
  if (!s.loaded) return <Loading />;
  return s[kind] ? <AppLayout kind={kind} /> : <Navigate to={kind === 'admin' ? '/admin/login' : '/'} replace />;
}
const router = createBrowserRouter([{
  element: <Root />,
  children: [
    { element: <PublicLayout />, children: [
      { path: '/', element: <Home /> }, { path: '/signin/:token', element: <SignIn /> }, { path: '/pay/:token', element: <Pay /> },
      { path: '/admin/login', element: <AdminLogin /> }, { path: '/setup/:token', element: <Setup /> },
      { path: '*', element: <div className="py-24 text-center"><h1 className="text-2xl font-bold">There is no page here</h1><a className="text-post underline" href="/">Go to the start page</a></div> },
    ] },
    { element: <Guard kind="user" />, children: [
      { path: '/my', element: page(user, 'Messages') }, { path: '/my/lists', element: page(user, 'Lists') }, { path: '/my/settings', element: page(user, 'Preferences') },
    ] },
    { element: <Guard kind="admin" />, children: [
      { path: '/admin', element: page(mail, 'Overview') }, { path: '/admin/mail', element: page(mail, 'Mail') }, { path: '/admin/payments', element: page(mail, 'Payments') },
      { path: '/admin/domains', element: page(domains, 'Domains') }, { path: '/admin/domains/:id', element: page(domains, 'DomainPage') }, { path: '/admin/domains/:id/senders', element: page(senders, 'Senders') }, { path: '/admin/users', element: page(domains, 'Mailboxes') },
      { path: '/admin/lists', element: page(lists, 'Lists') }, { path: '/admin/correspondents', element: page(lists, 'Correspondents') },
      { path: '/admin/settings', element: page(system, 'Settings') }, { path: '/admin/access', element: page(system, 'Access') }, { path: '/admin/audit', element: page(system, 'Audit') },
    ] },
  ],
}]);
createRoot(document.getElementById('root')!).render(<StrictMode><RouterProvider router={router} /></StrictMode>);
