import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render } from 'vitest-browser-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { userEvent } from 'vitest/browser'
import { TrackingSettings } from '@/features/settings/tracking/tracking-settings'
import { systemSettingsApi } from '@/features/settings/storage-api'
import { useEntitlementsStore } from '@/stores/entitlements-store'

vi.mock('@/features/settings/storage-api', () => ({
  systemSettingsApi: {
    getAll: vi.fn(),
    set: vi.fn(),
  },
}))

vi.mock('@/features/order-statuses/api', () => ({
  orderStatusApi: {
    list: vi.fn().mockResolvedValue({ data: [{ id: 's1', name: 'Confirmed' }] }),
  },
}))

const groupsFixture = vi.hoisted(() => ({ current: null as any }))
vi.mock('@/lib/api-client', () => ({
  apiClient: {
    get: vi.fn(async (url: string) => {
      if (url === '/tracking/admin/groups') {
        return {
          data: groupsFixture.current ?? {
            groups: { meta: [], tiktok: [], ga4: [], clarity: [] },
            limits: { meta: null, tiktok: null, ga4: null, clarity: null },
            usage: {},
            assignments: [],
            targets: { websites: [], landingPages: [], stores: [] },
            dispatchedByGroup: [],
          },
        }
      }
      return { data: { settings: [] } }
    }),
    put: vi.fn(async () => ({ data: { success: true } })),
    post: vi.fn(async () => ({ data: { success: true } })),
  },
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, className }: { to: string; children?: React.ReactNode; className?: string }) => (
    <a href={to} className={className}>{children}</a>
  ),
  useBlocker: () => ({ status: 'idle', proceed: vi.fn(), reset: vi.fn() }),
  useLocation: () => ({ pathname: '/mon/settings/tracking' }),
}))

const BASE_SETTINGS = {
  tracking_meta_enabled: 'true',
  tracking_meta_purchase_mode: 'instant',
  tracking_meta_validated_status: '',
  tracking_tiktok_enabled: 'false',
  tracking_tiktok_pixel_code: '',
  tracking_tiktok_access_token: '',
  tracking_tiktok_test_code: '',
  tracking_tiktok_test_mode: 'false',
  tracking_tiktok_purchase_mode: 'instant',
  tracking_tiktok_validated_status: '',
  tracking_relay_enabled: 'true',
  tracking_meta_destinations: '',
}

async function renderSettings(settings: Record<string, string> = {}) {
  vi.mocked(systemSettingsApi.getAll).mockResolvedValue({
    data: { ...BASE_SETTINGS, ...settings },
  } as any)
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <TrackingSettings />
    </QueryClientProvider>,
  )
}

describe('TrackingSettings provider navigation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    groupsFixture.current = null
    // Every provider tab is licence-gated now — seed an entitled tenant.
    useEntitlementsStore.setState({ features: ['*'], loaded: true })
  })

  it('renders Meta, TikTok, GA4, and Google Ads provider tabs with Meta selected by default', async () => {
    const screen = await renderSettings()
    await expect.element(screen.getByRole('tab', { name: /meta/i })).toBeVisible()
    await expect.element(screen.getByRole('tab', { name: /tiktok/i })).toBeVisible()
    await expect.element(screen.getByRole('tab', { name: /ga4/i })).toBeVisible()
    await expect.element(screen.getByRole('tab', { name: /google ads/i })).toBeVisible()
    // Meta content visible; other providers hidden until selected.
    await expect.element(screen.getByText('Meta Groups')).toBeVisible()
    await expect.element(screen.getByText('TikTok Events API', { exact: true })).not.toBeInTheDocument()
  })

  it('shows only the selected provider panel when switching tabs', async () => {
    const screen = await renderSettings()
    await expect.element(screen.getByText('Meta Groups')).toBeVisible()
    await userEvent.click(screen.getByRole('tab', { name: /tiktok/i }))
    await expect.element(screen.getByText('TikTok Events API', { exact: true })).toBeVisible()
    await expect.element(screen.getByText('Meta Groups')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('tab', { name: /ga4/i }))
    await expect.element(screen.getByText(/Google Analytics 4/)).toBeVisible()
    await expect.element(screen.getByText('TikTok Events API', { exact: true })).not.toBeInTheDocument()
  })

  it('offers Add Group on the TikTok tab (multiple groups)', async () => {
    const screen = await renderSettings()
    await userEvent.click(screen.getByRole('tab', { name: /tiktok/i }))
    await expect.element(screen.getByText('TikTok Events API', { exact: true })).toBeVisible()
    await expect.element(screen.getByText('TikTok Groups')).toBeVisible()
    await expect.element(screen.getByRole('button', { name: /add group/i })).toBeVisible()
  })

  it('hides Add Group at the console limit', async () => {
    groupsFixture.current = {
      groups: {
        meta: [{ id: 'a', name: 'A', pixelId: '1', enabled: true, isDefault: true, browserEnabled: true }],
        tiktok: [], ga4: [], clarity: [],
      },
      limits: { meta: 1, tiktok: null, ga4: null, clarity: null },
      usage: { meta: 1 },
      assignments: [],
      targets: { websites: [], landingPages: [], stores: [] },
      dispatchedByGroup: [{ platform: 'meta', groupId: 'a', sent: 42 }],
    }
    const screen = await renderSettings()
    await expect.element(screen.getByText('Meta Groups')).toBeVisible()
    await expect.element(screen.getByText(/42 sent/)).toBeVisible()
    await expect.element(screen.getByRole('button', { name: /add group/i })).not.toBeInTheDocument()
  })

  it('keeps provider-level Meta purchase mode without per-destination mode UI', async () => {
    const screen = await renderSettings()
    await expect.element(screen.getByText('Purchase Event Mode')).toBeVisible()
  })
})

describe('TrackingSettings legacy section removed (Boss 2026-12-16)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    groupsFixture.current = null
    useEntitlementsStore.setState({ features: ['*'], loaded: true })
  })

  it('does not render the legacy single-pixel configuration', async () => {
    const screen = await renderSettings({ tracking_meta_destinations: '' })
    await expect.element(screen.getByText('Meta Groups')).toBeVisible()
    await expect.element(screen.getByText('Legacy Meta Configuration')).not.toBeInTheDocument()
    await expect.element(screen.getByText('Fallback only')).not.toBeInTheDocument()
    // Pixel credentials live on destination rows only — no standalone
    // legacy Pixel ID / Access Token / test-code fields.
    await expect.element(screen.getByLabelText('Pixel ID')).not.toBeInTheDocument()
    await expect.element(screen.getByLabelText('Access Token')).not.toBeInTheDocument()
    await expect.element(screen.getByLabelText(/test event code/i)).not.toBeInTheDocument()
  })
})

describe('TrackingSettings Meta group rows', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useEntitlementsStore.setState({ features: ['*'], loaded: true })
    groupsFixture.current = {
      groups: {
        meta: [{ id: 'primary', name: 'Main Pixel', pixelId: '123456789012345', accessToken: '', hasAccessToken: true, enabled: true, isDefault: true, browserEnabled: true, testMode: false }],
        tiktok: [], ga4: [], clarity: [],
      },
      limits: { meta: null, tiktok: null, ga4: null, clarity: null },
      usage: { meta: 1 },
      assignments: [],
      targets: { websites: [], landingPages: [], stores: [] },
      dispatchedByGroup: [],
    }
  })

  it('renders a compact row per group and expands details on Edit', async () => {
    const screen = await renderSettings()
    await expect.element(screen.getByText('Main Pixel')).toBeVisible()
    await expect.element(screen.getByText(/123456789012345/)).toBeVisible()
    await expect.element(screen.getByPlaceholder('•••••••• (stored)')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /edit group main pixel/i }))
    await expect.element(screen.getByPlaceholder('•••••••• (stored)')).toBeVisible()
  })

  it('opens the detail form immediately for a newly added group', async () => {
    groupsFixture.current.groups.meta = []
    const screen = await renderSettings()
    await userEvent.click(screen.getByRole('button', { name: /add group/i }))
    await expect.element(screen.getByPlaceholder('Pixel ID')).toBeVisible()
  })

  it('masks the stored token (placeholder only, never a value)', async () => {
    const screen = await renderSettings()
    await userEvent.click(screen.getByRole('button', { name: /edit group main pixel/i }))
    const tokenInput = screen.getByPlaceholder('•••••••• (stored)')
    await expect.element(tokenInput).toBeVisible()
    await expect.element(tokenInput).toHaveValue('')
  })
})

describe('TrackingSettings GA4 + Clarity (Boss 2026-12-09)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    groupsFixture.current = null
    useEntitlementsStore.setState({ features: [], loaded: false })
  })

  it('shows Clarity tab and project id field when entitled', async () => {
    useEntitlementsStore.setState({ features: ['*'], loaded: true })
    groupsFixture.current = {
      groups: { meta: [], tiktok: [], ga4: [], clarity: [{ id: 'default', name: 'Clarity', projectId: 'abc123xyz9', enabled: true, isDefault: true, browserEnabled: true }] },
      limits: {}, usage: {}, assignments: [],
      targets: { websites: [], landingPages: [], stores: [] },
      dispatchedByGroup: [],
    }
    const screen = await renderSettings({ tracking_clarity_enabled: 'true' })
    await userEvent.click(screen.getByRole('tab', { name: /clarity/i }))
    await expect.element(screen.getByRole('heading', { name: 'Microsoft Clarity' })).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: /edit group clarity/i }))
    await expect.element(screen.getByLabelText('Project ID')).toHaveValue('abc123xyz9')
  })

  it('GA4 tab has measurement id, write-only secret, and server-events toggle', async () => {
    useEntitlementsStore.setState({ features: ['*'], loaded: true })
    groupsFixture.current = {
      groups: { meta: [], tiktok: [], clarity: [], ga4: [{ id: 'default', name: 'GA4', measurementId: 'G-TENANT123', apiSecret: '', hasApiSecret: true, serverEventsEnabled: true, enabled: true, isDefault: true, browserEnabled: true }] },
      limits: {}, usage: {}, assignments: [],
      targets: { websites: [], landingPages: [], stores: [] },
      dispatchedByGroup: [],
    }
    const screen = await renderSettings({ tracking_ga4_enabled: 'true' })
    await userEvent.click(screen.getByRole('tab', { name: /ga4/i }))
    await userEvent.click(screen.getByRole('button', { name: /edit group ga4/i }))
    await expect.element(screen.getByLabelText('Measurement ID')).toHaveValue('G-TENANT123')
    const secret = screen.getByLabelText(/api secret/i)
    await expect.element(secret).toHaveValue('')
    await expect.element(screen.getByLabelText(/server events/i)).toBeVisible()
  })

  it('hides GA4 and Clarity tabs when the plan does not include them', async () => {
    useEntitlementsStore.setState({ features: ['integration_meta'], loaded: true })
    const screen = await renderSettings()
    await expect.element(screen.getByRole('tab', { name: /meta/i })).toBeVisible()
    await expect.element(screen.getByRole('tab', { name: /ga4/i })).not.toBeInTheDocument()
    await expect.element(screen.getByRole('tab', { name: /clarity/i })).not.toBeInTheDocument()
    await expect.element(screen.getByRole('tab', { name: /google ads/i })).not.toBeInTheDocument()
    await expect.element(screen.getByRole('tab', { name: /tiktok/i })).not.toBeInTheDocument()
  })
})

describe('TrackingSettings Google Ads per-event labels', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    groupsFixture.current = null
    useEntitlementsStore.setState({ features: ['*'], loaded: true })
    vi.mocked(systemSettingsApi.set).mockResolvedValue({} as any)
  })

  it('shows the six pre-purchase label fields with stored values, Purchase kept separate', async () => {
    const screen = await renderSettings({
      tracking_google_ads_label_page_view: 'PV-LABEL',
      tracking_google_ads_label_add_to_cart: 'ATC-LABEL',
    })
    await userEvent.click(screen.getByRole('tab', { name: /google ads/i }))
    await expect.element(screen.getByRole('heading', { name: 'Google Ads' })).toBeVisible()
    await expect.element(screen.getByLabelText(/page view conversion label/i)).toHaveValue('PV-LABEL')
    await expect.element(screen.getByLabelText(/view content conversion label/i)).toHaveValue('')
    await expect.element(screen.getByLabelText(/add to cart conversion label/i)).toHaveValue('ATC-LABEL')
    await expect.element(screen.getByLabelText(/initiate checkout conversion label/i)).toHaveValue('')
    await expect.element(screen.getByLabelText(/add payment info conversion label/i)).toHaveValue('')
    await expect.element(screen.getByLabelText(/search conversion label/i)).toHaveValue('')
    // No Purchase label field on this tab: EcoMate sends Purchase itself.
    await expect.element(screen.getByLabelText(/purchase conversion label/i)).not.toBeInTheDocument()
    await expect.element(screen.getByText(/do not paste the purchase/i)).toBeVisible()
  })

  it('saves all six tracking_google_ads_label_* keys through the existing save flow', async () => {
    const screen = await renderSettings({
      tracking_google_ads_label_page_view: 'PV-LABEL',
    })
    await userEvent.click(screen.getByRole('tab', { name: /google ads/i }))
    await userEvent.fill(screen.getByLabelText(/add to cart conversion label/i), 'ATC-LABEL')
    await userEvent.fill(screen.getByLabelText(/search conversion label/i), 'SEARCH-LABEL')
    await userEvent.click(screen.getByRole('button', { name: /save changes/i }))
    await vi.waitFor(() => expect(systemSettingsApi.set).toHaveBeenCalled())
    const saved = Object.fromEntries(
      vi.mocked(systemSettingsApi.set).mock.calls.map(([key, value]) => [key, value]),
    )
    expect(saved).toMatchObject({
      tracking_google_ads_label_page_view: 'PV-LABEL',
      tracking_google_ads_label_view_content: '',
      tracking_google_ads_label_add_to_cart: 'ATC-LABEL',
      tracking_google_ads_label_initiate_checkout: '',
      tracking_google_ads_label_add_payment_info: '',
      tracking_google_ads_label_search: 'SEARCH-LABEL',
    })
  })

  it('rejects an invalid label and a copy of the Purchase label without saving', async () => {
    const screen = await renderSettings({
      tracking_google_ads_conversion_label: 'PURCHASE-LABEL',
    })
    await userEvent.click(screen.getByRole('tab', { name: /google ads/i }))
    await userEvent.fill(screen.getByLabelText(/page view conversion label/i), 'bad label!')
    await userEvent.click(screen.getByRole('button', { name: /save changes/i }))
    expect(systemSettingsApi.set).not.toHaveBeenCalled()
    await userEvent.fill(screen.getByLabelText(/page view conversion label/i), 'PURCHASE-LABEL')
    await userEvent.click(screen.getByRole('button', { name: /save changes/i }))
    expect(systemSettingsApi.set).not.toHaveBeenCalled()
  })
})

describe('TrackingSettings group persistence (X1)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useEntitlementsStore.setState({ features: ['*'], loaded: true })
    groupsFixture.current = {
      groups: { meta: [], tiktok: [], ga4: [], clarity: [] },
      limits: { meta: 1, tiktok: null, ga4: null, clarity: null },
      usage: {},
      assignments: [],
      targets: { websites: [], landingPages: [], stores: [] },
      dispatchedByGroup: [],
    }
  })

  it('new group is Incomplete, never Enabled/Default, placeholder is a label', async () => {
    const screen = await renderSettings()
    await userEvent.click(screen.getByRole('button', { name: /add group/i }))
    await expect.element(screen.getByText('Incomplete')).toBeVisible()
    await expect.element(screen.getByPlaceholder('Pixel ID')).toBeVisible()
    await expect
      .element(screen.getByRole('switch', { name: /enabled meta 1/i }))
      .toBeDisabled()
    await expect
      .element(screen.getByRole('switch', { name: /default meta 1/i }))
      .toBeDisabled()
    // Limit 1 reached by the draft: no second Add Group.
    await expect
      .element(screen.getByRole('button', { name: /add group/i }))
      .not.toBeInTheDocument()
  })

  it('sticky Save Changes cannot claim success for an empty group, then persists a filled one', async () => {
    const { apiClient } = await import('@/lib/api-client')
    const screen = await renderSettings()
    await userEvent.click(screen.getByRole('button', { name: /add group/i }))
    await userEvent.click(screen.getByRole('button', { name: /save changes/i }))
    // Draft retained, nothing written, no settings save either.
    await expect.element(screen.getByText('Incomplete')).toBeVisible()
    expect(apiClient.put).not.toHaveBeenCalled()
    expect(systemSettingsApi.set).not.toHaveBeenCalled()

    await userEvent.fill(screen.getByLabelText('Pixel ID'), '999888777')
    await userEvent.click(screen.getByRole('switch', { name: /enabled meta 1/i }))
    await userEvent.click(screen.getByRole('switch', { name: /default meta 1/i }))
    await userEvent.click(screen.getByRole('button', { name: /save changes/i }))
    await vi.waitFor(() => expect(apiClient.put).toHaveBeenCalled())
    const [url, body] = vi.mocked(apiClient.put).mock.calls[0] as any[]
    expect(url).toBe('/tracking/admin/groups')
    expect(body.groups.meta[0]).toMatchObject({
      pixelId: '999888777',
      enabled: true,
      isDefault: true,
    })
  })
})
