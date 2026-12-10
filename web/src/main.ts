/**
 * Einstieg: Konto-Status über /api/me, ggf. Auth-Screen (Einrichtung, Login, Einladung, Reset),
 * dann Renderer + App. `?mock` nutzt den In-Memory-Mock.
 */
import type { Me, User } from './contracts';
import { HttpApi, NetworkError, type Api } from './core/api';
import { setNamespace } from './core/idb';
import { createRenderer } from './gfx/index';
import { applyMotionPref } from './ui/anim';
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
  applyMotionPref();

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
      // Zurücksetzen nur einmal (sonst würde ein Reload den Zustand wieder verwerfen)
      params.delete('reset');
      const q = params.toString();
      history.replaceState(null, '', location.pathname + (q ? '?' + q : '') + location.hash);
    }
  } else {
    const http = new HttpApi();
    // Sitzung abgelaufen: Login-Screen über die laufende App legen, danach neu laden
    let authOpen = false;
    http.onUnauthorized = () => {
      if (authOpen) return;
      authOpen = true;
      void showAuth(api, { mode: 'login', notice: 'Deine Sitzung ist abgelaufen. Bitte melde dich erneut an.' }).then(() => location.reload());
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
    if (!(e instanceof NetworkError)) console.warn('[knowdock] /api/me fehlgeschlagen', e);
    // offline: mit dem zuletzt angemeldeten Konto und dem Cache weiterarbeiten
    user = cachedUser(userKey);
    if (!user) notice = 'Server nicht erreichbar.';
  }

  // /invite/<token> und /reset/<token> (auch angemeldet: Konto wechseln)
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
  // Cache-Namespace pro Konto, damit sich Benutzer am selben Browser keine Daten teilen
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
  pre.textContent = 'knowdock konnte nicht starten:\n' + (e instanceof Error ? e.stack || e.message : String(e));
  document.body.appendChild(pre);
});
