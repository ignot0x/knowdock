/* knowdock Service Worker
 *
 * - App-Shell: index.html + gehashte /assets/* beim Install vorladen (Referenzen aus index.html und
 *   rekursiv aus den JS/CSS-Bundles, damit auch Fonts und Worker-Chunks offline verfügbar sind).
 * - /assets/*: cache-first (Dateinamen enthalten Hash → unveränderlich).
 * - Navigation: network-first, aktualisiert die gecachte index.html; offline → gecachte index.html.
 * - Übrige statische Dateien (Icons, Manifest): stale-while-revalidate.
 * - /api/* wird NIE angefasst (die App cached selbst in IndexedDB), ebenso Nicht-GET und fremde Origins.
 * - Versionierung: VERSION erhöhen bei Strukturänderungen → alte Caches werden in activate gelöscht.
 *   Nach jeder erfolgreichen Navigation werden Assets entfernt, die die neue Shell nicht mehr referenziert
 *   (neue Assets werden dabei gleich vorgeladen).
 */
const VERSION = 'v1';
const CACHE = `knowdock-shell-${VERSION}`;
const SHELL = '/index.html';
const STATIC = ['/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png', '/icons/icon-512.png'];

const ASSET_RE = /(?:^|["'`(\/,])assets\/([\w.\-]+)/g;
const refsIn = (text) => {
  const out = new Set();
  for (const m of text.matchAll(ASSET_RE)) out.add('/assets/' + m[1]);
  return out;
};

/**
 * Alle Assets der Shell: Referenzen aus index.html plus – rekursiv – aus referenzierten
 * JS/CSS-Dateien (dort stehen z.B. Font-URLs und der Graph-Worker-Chunk).
 * `get(url)` liefert den Text (Cache oder Netz).
 */
async function collectAssets(html, get) {
  const all = refsIn(html);
  const queue = [...all];
  while (queue.length) {
    const u = queue.shift();
    if (!/\.(js|css)$/.test(u)) continue;
    const text = await get(u).catch(() => '');
    for (const r of refsIn(text)) if (!all.has(r)) (all.add(r), queue.push(r));
  }
  return all;
}

async function textOf(cache, url) {
  let res = await cache.match(url);
  if (!res) {
    res = await fetch(url);
    if (!res.ok) throw new Error(url);
    await cache.put(url, res.clone());
  }
  return res.text();
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      const res = await fetch(SHELL, { cache: 'no-cache' });
      if (!res.ok) throw new Error('index.html nicht ladbar');
      const html = await res.clone().text();
      await cache.put(SHELL, res);
      const assets = await collectAssets(html, (u) => textOf(cache, u));
      await Promise.all([...assets, ...STATIC].map((u) => cache.match(u).then((hit) => hit || cache.add(u)).catch(() => {})));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key.startsWith('knowdock-') && key !== CACHE) await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});

/** Assets entfernen, die die aktuelle index.html nicht mehr referenziert. */
async function prune(html) {
  const cache = await caches.open(CACHE);
  const keep = await collectAssets(html, (u) => textOf(cache, u));
  if (keep.size === 0) return;
  for (const req of await cache.keys()) {
    const p = new URL(req.url).pathname;
    if (p.startsWith('/assets/') && !keep.has(p)) await cache.delete(req);
  }
}

async function navigate(event) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(event.request);
    if (res.ok && (res.headers.get('content-type') || '').includes('text/html')) {
      const copy = res.clone();
      event.waitUntil(
        copy.text().then(async (html) => {
          await cache.put(SHELL, new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
          await prune(html);
        }),
      );
    }
    return res;
  } catch {
    const cached = await cache.match(SHELL);
    return cached || new Response('<!doctype html><meta charset="utf-8"><title>offline</title><body style="background:#0e0f11;color:#e8eaed;font:14px monospace;padding:24px">knowdock ist offline und noch nicht im Cache.', { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } });
  }
}

async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone());
  return res;
}

async function staleWhileRevalidate(event) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(event.request);
  const net = fetch(event.request)
    .then((res) => {
      if (res.ok) cache.put(event.request, res.clone());
      return res;
    })
    .catch(() => undefined);
  if (hit) {
    event.waitUntil(net);
    return hit;
  }
  return (await net) || Response.error();
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const p = url.pathname;
  if (p === '/api' || p.startsWith('/api/')) return; // nie cachen
  if (req.mode === 'navigate') return event.respondWith(navigate(event));
  if (p.startsWith('/assets/')) return event.respondWith(cacheFirst(req));
  if (p === '/manifest.webmanifest' || p.startsWith('/icons/')) return event.respondWith(staleWhileRevalidate(event));
  // alles andere (z.B. Vite-Dev-Server-Module) unverändert ans Netz
});
