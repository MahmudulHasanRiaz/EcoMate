/* EcoMate tenant-admin PWA worker.
 * Purpose: installable standalone app feel only. This worker must never
 * cache API/auth/private/business data or present a stale dashboard.
 */
const VERSION = 'v1';
const SHELL_CACHE = `ecomate-admin-shell-${VERSION}`;
const STATIC_CACHE = `ecomate-admin-static-${VERSION}`;
const OFFLINE_URL = '/admin/offline.html';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.add(OFFLINE_URL)),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter(
            (key) =>
              key.startsWith('ecomate-admin-') &&
              key !== SHELL_CACHE &&
              key !== STATIC_CACHE,
          )
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
});

function isCacheableStatic(url) {
  return (
    url.pathname.startsWith('/admin/assets/') ||
    url.pathname === '/admin/pwa-icon-192.png' ||
    url.pathname === '/admin/pwa-icon-512.png' ||
    url.pathname === '/admin/pwa-maskable-icon-512.png' ||
    url.pathname === '/admin/apple-touch-icon.png'
  );
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith('/admin/')) return;
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.includes('/better-auth/') ||
    url.pathname === '/admin/manifest.webmanifest' ||
    url.pathname === '/admin/inbox-manifest.webmanifest' ||
    url.pathname === '/admin/sw.js'
  ) {
    return; // Network-only: never intercept or cache.
  }

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(async () => {
        const cache = await caches.open(SHELL_CACHE);
        return (
          (await cache.match(OFFLINE_URL)) ||
          new Response('You are offline.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          })
        );
      }),
    );
    return;
  }

  if (!isCacheableStatic(url)) return; // Everything else network-only.

  event.respondWith(
    (async () => {
      const cache = await caches.open(STATIC_CACHE);
      const cached = await cache.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (
        response.ok &&
        response.type === 'basic' &&
        !/no-store|private/i.test(response.headers.get('Cache-Control') || '')
      ) {
        await cache.put(request, response.clone());
      }
      return response;
    })(),
  );
});
