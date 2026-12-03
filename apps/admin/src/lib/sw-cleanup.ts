/**
 * Old service-worker cleanup (PWA removal, Boss 2026-12-04).
 *
 * PWA stays only on the storefront. The admin no longer registers a
 * service worker, but browsers that visited the old admin still hold its
 * registration + precache, which can keep serving stale hashed assets.
 * On boot: unregister every registration for this origin, delete its
 * caches, and — only if an old worker was actually controlling this page
 * — reload once (sessionStorage-guarded, so it can never loop) to run
 * fully uncontrolled. No-op without service-worker support; never throws.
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

  const wasControlled = !!sw.controller
  try {
    const registrations = await sw.getRegistrations()
    await Promise.all(
      registrations
        .filter((r) => {
          try {
            return new URL(r.scope).pathname.startsWith('/admin/')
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
      // Same origin as the storefront (which keeps its PWA): only delete
      // the old admin Workbox caches, never storefront caches.
      const keys = (await cacheStorage.keys()).filter((k) =>
        /workbox|precache|api-cache/i.test(k),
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
