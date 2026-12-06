/**
 * Legacy admin service-worker migration.
 *
 * Tenant admin now has a minimal installable PWA worker at
 * /admin/sw.js. Browsers that visited the old admin may still hold a
 * legacy registration + precache. Unregister only legacy /admin/
 * workers, delete only legacy caches, and never touch the new admin
 * worker or the storefront root worker/caches. Reload once only when
 * a legacy worker controlled the page.
 *
 * Dependencies are injectable so tests never touch a real service worker.
 */

export interface SwCleanupDeps {
  /** Defaults to navigator.serviceWorker; pass null to simulate no support. */
  serviceWorker?: ServiceWorkerContainer | null
  /** Defaults to window.caches; pass null to simulate no Cache Storage. */
  caches?: CacheStorage | null
  /** Defaults to window.location.reload. */
  reload?: () => void
  /** Defaults to sessionStorage; null simulates unavailable storage. */
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
}

export const SW_CLEANUP_RELOAD_KEY = 'eco_mate_sw_cleanup_reloaded'

export async function cleanupOldServiceWorker(
  deps: SwCleanupDeps = {},
): Promise<void> {
  const sw =
    deps.serviceWorker !== undefined
      ? deps.serviceWorker
      : typeof navigator !== 'undefined'
        ? navigator.serviceWorker
        : undefined
  if (!sw) return

  const controllerUrl = (sw.controller as ServiceWorker | null)?.scriptURL
  const wasControlled =
    !!sw.controller &&
    (!controllerUrl || new URL(controllerUrl).pathname !== '/admin/sw.js')
  try {
    const registrations = await sw.getRegistrations()
    await Promise.all(
      registrations
        .filter((r) => {
          try {
            if (!new URL(r.scope).pathname.startsWith('/admin/')) return false
            const scriptUrl =
              r.active?.scriptURL || r.waiting?.scriptURL || r.installing?.scriptURL
            return !scriptUrl || new URL(scriptUrl).pathname !== '/admin/sw.js'
          } catch {
            return false
          }
        })
        .map((r) => r.unregister().catch(() => false)),
    )
  } catch {
    /* registration lookup failed — still try to clear caches below */
  }

  const cacheStorage =
    deps.caches !== undefined
      ? deps.caches
      : typeof window !== 'undefined'
        ? window.caches
        : undefined
  if (cacheStorage) {
    try {
      // Same origin as the storefront: delete only legacy admin caches.
      // Preserve ecomate-admin-* (new worker) and ecomate-storefront-*.
      const keys = (await cacheStorage.keys()).filter(
        (k) =>
          /workbox|precache|api-cache/i.test(k) &&
          !k.startsWith('ecomate-admin-') &&
          !k.startsWith('ecomate-storefront-'),
      )
      await Promise.all(keys.map((k) => cacheStorage.delete(k).catch(() => false)))
    } catch {
      /* cache clear is best-effort */
    }
  }

  if (!wasControlled) return
  const storage =
    deps.storage !== undefined
      ? deps.storage
      : typeof sessionStorage !== 'undefined'
        ? sessionStorage
        : null
  try {
    if (storage?.getItem(SW_CLEANUP_RELOAD_KEY)) return
    storage?.setItem(SW_CLEANUP_RELOAD_KEY, '1')
  } catch {
    return // without the guard a reload could loop — skip it
  }
  if (deps.reload) deps.reload()
  else window.location.reload()
}
