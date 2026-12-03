/**
 * Old service-worker cleanup (PWA removal, Boss 2026-12-04).
 *
 * PWA stays only on the storefront. The POS no longer registers a service
 * worker, but terminals that ran the old POS still hold its registration
 * + caches. On boot: unregister POS-scoped registrations, delete their
 * caches, and reload once (sessionStorage-guarded) only if an old worker
 * controlled this page. Never throws.
 */
const RELOAD_KEY = "eco_mate_pos_sw_cleanup_reloaded";

export async function cleanupOldServiceWorker(): Promise<void> {
  if (!("serviceWorker" in navigator)) return;
  const wasControlled = !!navigator.serviceWorker.controller;
  try {
    const registrations = await navigator.serviceWorker.getRegistrations();
    await Promise.all(
      registrations
        .filter((r) => {
          try {
            return new URL(r.scope).pathname.startsWith("/pos/");
          } catch {
            return false;
          }
        })
        .map((r) => r.unregister().catch(() => false)),
    );
  } catch {
    /* best-effort */
  }
  if ("caches" in window) {
    try {
      // Same origin as the storefront (which keeps its PWA): only delete
      // the old POS Workbox caches, never storefront caches.
      const keys = (await window.caches.keys()).filter((k) =>
        /workbox|precache|pos-/i.test(k),
      );
      await Promise.all(keys.map((k) => window.caches.delete(k).catch(() => false)));
    } catch {
      /* best-effort */
    }
  }
  if (!wasControlled) return;
  try {
    if (sessionStorage.getItem(RELOAD_KEY)) return;
    sessionStorage.setItem(RELOAD_KEY, "1");
  } catch {
    return;
  }
  window.location.reload();
}
