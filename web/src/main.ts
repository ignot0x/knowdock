/**
 * Einstieg: Login-Check über /api/me, dann Renderer + App. `?mock` nutzt den In-Memory-Mock.
 */
import { createRenderer } from './gfx/index';
import { HttpApi, NetworkError, type Api, type Me } from './core/api';
import { setNamespace } from './core/idb';
import { App } from './ui/app';
import { showLogin } from './ui/login';

async function boot(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const useMock = params.has('mock');
  let api: Api;
  if (useMock) {
    const { MockApi } = await import('./core/mock');
    const mock = new MockApi();
    (window as unknown as { kdMock: unknown }).kdMock = mock;
    api = mock;
    setNamespace('mock:');
  } else {
    const http = new HttpApi();
    http.onUnauthorized = () => location.reload();
    api = http;
  }

  let me: Me;
  try {
    me = await api.me();
  } catch (e) {
    // offline: mit Cache weiterarbeiten
    if (!(e instanceof NetworkError)) console.warn('[knowdock] /api/me fehlgeschlagen', e);
    me = { auth: false, loggedIn: true };
  }
  if (me.auth && !me.loggedIn) await showLogin(api);

  const canvas = document.getElementById('kd') as HTMLCanvasElement;
  const renderer = await createRenderer(canvas);
  const app = new App(canvas, renderer, api, me.auth);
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
