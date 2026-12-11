/* knowdock Service Worker
 *
 * - App shell: precache index.html + hashed /assets/* on install (references from index.html and,
 *   recursively, from the JS/CSS bundles, so fonts and worker chunks are available offline too).
 * - /assets/*: cache-first (file names contain a hash → immutable).
 * - Navigation: network-first, updates the cached index.html; offline → cached index.html.
 * - Other static files (icons, manifest): stale-while-revalidate.
 * - /api/* is NEVER touched (the app caches in IndexedDB itself), nor are non-GET and foreign origins.
 * - Versioning: bump VERSION on structural changes → old caches are deleted in activate.
 *   After every successful navigation, assets no longer referenced by the new shell are removed
 *   (new assets are precached along the way).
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
 * All shell assets: references from index.html plus – recursively – from referenced
 * JS/CSS files (they contain e.g. font URLs and the graph worker chunk).
 * `get(url)` returns the text (cache or network).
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
      if (!res.ok) throw new Error('index.html could not be loaded');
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

/** Remove assets no longer referenced by the current index.html. */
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
    return cached || new Response('<!doctype html><meta charset="utf-8"><title>offline</title><body style="background:#0e0f11;color:#e8eaed;font:14px monospace;padding:24px">knowdock is offline and not cached yet.', { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } });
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
  if (p === '/api' || p.startsWith('/api/')) return; // never cache
  if (req.mode === 'navigate') return event.respondWith(navigate(event));
  if (p.startsWith('/assets/')) return event.respondWith(cacheFirst(req));
  if (p === '/manifest.webmanifest' || p.startsWith('/icons/')) return event.respondWith(staleWhileRevalidate(event));
  // everything else (e.g. Vite dev server modules) goes to the network unchanged
});
