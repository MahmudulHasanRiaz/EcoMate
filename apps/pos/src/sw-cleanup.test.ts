import { describe, expect, it, vi, afterEach } from 'vitest'
import { registerPosServiceWorker } from './sw-cleanup'

describe('registerPosServiceWorker', () => {
  afterEach(() => vi.restoreAllMocks())

  it('registers the POS worker under /pos/ scope only', async () => {
    const register = vi.fn().mockResolvedValue({})
    Object.defineProperty(navigator, 'serviceWorker', {
      value: { register },
      configurable: true,
    })
    await registerPosServiceWorker()
    expect(register).toHaveBeenCalledWith('/pos/sw.js', { scope: '/pos/' })
  })

  it('never throws when registration fails', async () => {
    Object.defineProperty(navigator, 'serviceWorker', {
      value: { register: vi.fn().mockRejectedValue(new Error('no')) },
      configurable: true,
    })
    await expect(registerPosServiceWorker()).resolves.toBeUndefined()
  })
})
