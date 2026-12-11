import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { usePublicBranding } from './use-public-branding'

/**
 * Reload branding/theme flash: the auth pages must paint the tenant's colours
 * on the FIRST render, from the previous visit's cached payload — not the
 * default brand while the API answers. The query is seeded from that cache
 * (brand-paint.ts reads the same keys as the index.html boot script) and stays
 * stale so the fresh value is still fetched in the background.
 */

const CACHED_PRIMARY = '#B45309'
const FRESH_PRIMARY = '#0F766E'

vi.mock('@/lib/api-client', () => ({
  apiClient: {
    get: vi.fn(async () => ({
      data: { storeName: 'Acme Store', colors: { primary: FRESH_PRIMARY } },
    })),
  },
}))

function Probe() {
  const { branding, isLoading } = usePublicBranding()
  return (
    <div>
      <span data-testid='primary'>{branding?.colors.primary ?? 'none'}</span>
      <span data-testid='loading'>{isLoading ? 'loading' : 'ready'}</span>
    </div>
  )
}

function renderProbe() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <Probe />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  vi.clearAllMocks()
})

describe('usePublicBranding', () => {
  it('paints the cached tenant colour on the first render (no default-brand flash)', async () => {
    localStorage.setItem(
      'admin_branding',
      JSON.stringify({
        storeName: 'Acme Store',
        colors: { primary: CACHED_PRIMARY },
      }),
    )

    const view = await renderProbe()

    // First frame: cached colour, and not stuck in a loading state.
    expect(view.getByTestId('primary').element().textContent).toBe(CACHED_PRIMARY)
    expect(view.getByTestId('loading').element().textContent).toBe('ready')
  })

  it('still fetches the fresh branding in the background', async () => {
    localStorage.setItem(
      'admin_branding',
      JSON.stringify({ colors: { primary: CACHED_PRIMARY } }),
    )

    const view = await renderProbe()

    await vi.waitFor(() => {
      expect(view.getByTestId('primary').element().textContent).toBe(FRESH_PRIMARY)
    })
  })

  it('falls back to the API when nothing is cached (first ever visit)', async () => {
    const view = await renderProbe()

    await vi.waitFor(() => {
      expect(view.getByTestId('primary').element().textContent).toBe(FRESH_PRIMARY)
    })
  })
})
