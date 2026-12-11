/**
 * POS PWA registration (Boss 2026-12-06): separate installable app under
 * /pos/ scope, coexisting with storefront/admin PWAs. The worker caches
 * only hashed assets/icons — no private/API caching, no offline business
 * work, no push. Old Workbox caches are cleared on activation.
 */
export async function registerPosServiceWorker(): Promise<void> {
  if (!("serviceWorker" in navigator)) return;
  try {
    await navigator.serviceWorker.register("/pos/sw.js", { scope: "/pos/" });
  } catch {
    /* installability is best-effort; POS must still run */
  }
}
