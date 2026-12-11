import { describe, expect, it, vi } from 'vitest'
import { cleanupOldServiceWorker } from './sw-cleanup'

function fakeSw(controller: object | null, scopes = ['https://x/admin/'], scriptURL?: string) {
  const unregister = vi.fn(async () => true)
  return {
    sw: {
      controller,
      getRegistrations: vi.fn(async () =>
        scopes.map((scope) => ({ scope, unregister, active: scriptURL ? { scriptURL } : undefined })),
      ),
    } as unknown as ServiceWorkerContainer,
    unregister,
  }
}

function fakeCaches(keys = ['workbox-precache', 'api-cache']) {
  const del = vi.fn(async () => true)
  return {
    caches: { keys: vi.fn(async () => keys), delete: del } as unknown as CacheStorage,
    del,
  }
}

const memStorage = () => {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  }
}

describe('cleanupOldServiceWorker', () => {
  it('unregisters old workers and clears caches, no reload when uncontrolled', async () => {
    const { sw, unregister } = fakeSw(null)
    const { caches, del } = fakeCaches()
    const reload = vi.fn()
    await cleanupOldServiceWorker({ serviceWorker: sw, caches, reload, storage: memStorage() })
    expect(unregister).toHaveBeenCalledTimes(1)
    expect(del).toHaveBeenCalledTimes(2)
    expect(reload).not.toHaveBeenCalled()
  })

  it('reloads once when an old worker controlled the page', async () => {
    const { sw } = fakeSw({})
    const { caches } = fakeCaches([])
    const reload = vi.fn()
    const storage = memStorage()
    await cleanupOldServiceWorker({ serviceWorker: sw, caches, reload, storage })
    await cleanupOldServiceWorker({ serviceWorker: sw, caches, reload, storage })
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('preserves the new admin worker and storefront caches', async () => {
    const { sw, unregister } = fakeSw(
      { scriptURL: 'https://x/admin/sw.js' },
      ['https://x/admin/', 'https://x/'],
      'https://x/admin/sw.js',
    )
    const { caches, del } = fakeCaches([
      'workbox-precache',
      'ecomate-admin-static-v1',
      'ecomate-storefront-static-v1',
    ])
    const reload = vi.fn()
    await cleanupOldServiceWorker({ serviceWorker: sw, caches, reload, storage: memStorage() })
    expect(unregister).not.toHaveBeenCalled()
    expect(del).toHaveBeenCalledTimes(1)
    expect(del).toHaveBeenCalledWith('workbox-precache')
    expect(reload).not.toHaveBeenCalled()
  })

  it('is a no-op without service-worker support and never throws', async () => {
    await expect(
      cleanupOldServiceWorker({ serviceWorker: null, caches: null }),
    ).resolves.toBeUndefined()
  })
})
