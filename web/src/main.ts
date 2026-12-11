/**
 * Entry point: account status via /api/me, auth screen if needed (setup, login, invite, reset),
 * then renderer + app. `?mock` uses the in-memory mock.
 */
import type { Me, User } from './contracts';
import { HttpApi, NetworkError, type Api } from './core/api';
import { setNamespace } from './core/idb';
import { createRenderer } from './gfx/index';
import { App } from './ui/app';
import { showAuth } from './ui/auth';

function cachedUser(key: string): User | null {
  try {
    const u = JSON.parse(localStorage.getItem(key) ?? 'null') as User | null;
    return u && typeof u.id === 'string' && typeof u.email === 'string' ? u : null;
  } catch {
    return null;
  }
}

async function boot(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const useMock = params.has('mock');
  const userKey = useMock ? 'kd-user-mock' : 'kd-user';

  let api: Api;
  if (useMock) {
    const { MockApi } = await import('./core/mock');
    const mock = new MockApi('kd-mock', {
      demo: params.get('mock') === 'demo',
      as: params.get('as') ?? undefined,
      reset: params.has('reset'),
    });
    (window as unknown as { kdMock: unknown }).kdMock = mock;
    api = mock;
    if (params.has('reset')) {
      // reset only once (otherwise a reload would discard the state again)
      params.delete('reset');
      const q = params.toString();
      history.replaceState(null, '', location.pathname + (q ? '?' + q : '') + location.hash);
    }
  } else {
    const http = new HttpApi();
    // session expired: show the login screen over the running app, then reload
    let authOpen = false;
    http.onUnauthorized = () => {
      if (authOpen) return;
      authOpen = true;
      void showAuth(api, { mode: 'login', notice: 'Your session has expired. Please log in again.' }).then(() => location.reload());
    };
    api = http;
  }

  let user: User | null = null;
  let setup = false;
  let notice = '';
  try {
    const me: Me = await api.me();
    setup = me.setup;
    user = me.user;
  } catch (e) {
    if (!(e instanceof NetworkError)) console.warn('[knowdock] /api/me failed', e);
    // offline: keep working with the last logged-in account and the cache
    user = cachedUser(userKey);
    if (!user) notice = 'Server unreachable.';
  }

  // /invite/<token> and /reset/<token> (also when logged in: switch account)
  const mInvite = /^\/invite\/([^/]+)\/?$/.exec(location.pathname);
  const mReset = /^\/reset\/([^/]+)\/?$/.exec(location.pathname);
  if (setup) {
    user = await showAuth(api, { mode: 'setup' });
  } else if (mInvite) {
    user = await showAuth(api, { mode: 'invite', token: decodeURIComponent(mInvite[1]), currentUser: user });
    if (user) history.replaceState(null, '', '/' + location.search + location.hash);
  } else if (mReset) {
    user = await showAuth(api, { mode: 'reset', token: decodeURIComponent(mReset[1]), currentUser: user });
    if (user) history.replaceState(null, '', '/' + location.search + location.hash);
  } else if (!user) {
    user = await showAuth(api, { mode: 'login', notice });
  }
  if (!user) return;

  try { localStorage.setItem(userKey, JSON.stringify(user)); } catch { /* */ }
  // cache namespace per account, so users on the same browser don't share data
  setNamespace((useMock ? 'mock:' : '') + 'u:' + user.id + ':');

  const canvas = document.getElementById('kd') as HTMLCanvasElement;
  const renderer = await createRenderer(canvas);
  const app = new App(canvas, renderer, api, user);
  (window as unknown as { kd: App }).kd = app;
  await app.init();
}

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('[knowdock] Service Worker', e));
  });
}

boot().catch((e) => {
  console.error(e);
  const pre = document.createElement('pre');
  pre.style.cssText = 'position:fixed;inset:16px;color:#ff4d3d;font:12px monospace;white-space:pre-wrap;z-index:9';
  pre.textContent = 'knowdock could not start:\n' + (e instanceof Error ? e.stack || e.message : String(e));
  document.body.appendChild(pre);
});
