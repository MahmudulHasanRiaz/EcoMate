/* EcoMate storefront PWA worker. Root scope, but admin/POS/API/auth
 * traffic is never intercepted or cached. Navigation is network-first;
 * offline shows a truthful fallback instead of stale store data.
 */
const VERSION = 'v1';
const SHELL_CACHE = `ecomate-storefront-shell-${VERSION}`;
const STATIC_CACHE = `ecomate-storefront-static-${VERSION}`;
const OFFLINE_URL = '/offline.html';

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
              ((key.startsWith('ecomate-storefront-') &&
                key !== SHELL_CACHE &&
                key !== STATIC_CACHE) ||
                /^ecomate-(pages|static|images|scripts)-v\d+$/.test(key)),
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

function isExcluded(pathname) {
  return (
    pathname === '/admin' ||
    pathname.startsWith('/admin/') ||
    pathname === '/pos' ||
    pathname.startsWith('/pos/') ||
    pathname.startsWith('/api/') ||
    pathname.includes('/better-auth/') ||
    pathname === '/manifest.webmanifest' ||
    pathname === '/sw.js'
  );
}

function isCacheableStatic(url) {
  return (
    url.pathname.startsWith('/_next/static/') ||
    url.pathname === '/pwa-icon-192.png' ||
    url.pathname === '/pwa-icon-512.png' ||
    url.pathname === '/pwa-maskable-icon-512.png' ||
    url.pathname === '/apple-touch-icon.png'
  );
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isExcluded(url.pathname)) return;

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

  if (!isCacheableStatic(url)) return;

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
