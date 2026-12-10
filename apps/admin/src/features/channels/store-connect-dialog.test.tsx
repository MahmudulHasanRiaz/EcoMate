import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StoreConnectDialog } from './store-connect-dialog'
import { apiClient } from '@/lib/api-client'
import { useEntitlementsStore } from '@/stores/entitlements-store'

vi.mock('@/lib/api-client', () => ({
  apiClient: {
    get: vi.fn().mockResolvedValue({ data: [] }),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }))
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
}))

async function renderDialog() {
  const client = new QueryClient()
  return render(
    <QueryClientProvider client={client}>
      <StoreConnectDialog open onOpenChange={vi.fn()} />
    </QueryClientProvider>,
  )
}

/**
 * Phase 9 connect wizard (§11): one dialog, one flow — only the middle
 * auth step switches fields/labels by provider. These tests pin the
 * per-provider copy so a regression in the switch is caught here, not
 * by a tenant staring at the wrong credential form.
 */
describe('StoreConnectDialog — per-provider auth step', () => {
  beforeEach(() => {
    // Providers are licence-gated per provider — seed an entitled tenant.
    useEntitlementsStore.setState({ features: ['*'], loaded: true })
  })

  it('defaults to WooCommerce: store URL + consumer key/secret', async () => {
    const { getByRole, getByText } = await renderDialog()
    await expect.element(getByText(/Store URL/)).toBeInTheDocument()
    await userEvent.click(getByRole('button', { name: 'Use manual credentials instead' }))
    await expect.element(getByText(/Consumer key/)).toBeInTheDocument()
    await expect.element(getByText(/Consumer secret/)).toBeInTheDocument()
    await expect.element(getByText('Connect a store', { exact: true })).toBeInTheDocument()
  })

  it('switches to Shopify fields: shop domain + Client ID + Client Secret', async () => {
    const { getByRole, getByText } = await renderDialog()
    await userEvent.click(getByRole('button', { name: 'Shopify', exact: true }))
    await expect.element(getByText(/Shop domain/)).toBeInTheDocument()
    await userEvent.click(getByRole('button', { name: 'Use manual credentials instead' }))
    await expect.element(getByText(/Client ID/)).toBeInTheDocument()
    await expect.element(getByText(/Client Secret/)).toBeInTheDocument()
    await expect.element(getByText(/Store URL/)).not.toBeInTheDocument()
    await expect.element(getByText(/Consumer key/)).not.toBeInTheDocument()
  })

  it('switches to Custom bridge fields: endpoint + bridge key + optional webhook secret', async () => {
    const { getByRole, getByText } = await renderDialog()
    await userEvent.click(getByRole('button', { name: 'Custom (Bridge v1)' }))
    await expect.element(getByText(/Bridge endpoint URL/)).toBeInTheDocument()
    await expect.element(getByText(/Bridge key/)).toBeInTheDocument()
    await expect.element(getByText('Webhook secret (optional)', { exact: true })).toBeInTheDocument()
    await expect.element(getByText(/Store URL/)).not.toBeInTheDocument()
    await expect.element(getByText(/Client ID/)).not.toBeInTheDocument()
  })

  it('shows the canonical P9 wizard steps', async () => {
    const { getByText } = await renderDialog()
    for (const step of ['Details', 'Verify', 'Sync']) {
      await expect.element(getByText(step, { exact: true })).toBeInTheDocument()
    }
  })

  it('D6: Shopify stock copy says capped pushes, never monitor-only', async () => {
    const { getByRole, getByText } = await renderDialog()
    await userEvent.click(getByRole('button', { name: 'Shopify', exact: true }))
    await userEvent.click(getByRole('button', { name: 'Use manual credentials instead' }))
    await expect.element(getByText(/capped/)).toBeInTheDocument()
    await expect.element(getByText(/monitor-only/)).not.toBeInTheDocument()
  })

  it('D5: Shopify one-click button opens the backend authorize URL', async () => {
    const { getByRole } = await renderDialog()
    await userEvent.click(getByRole('button', { name: 'Shopify', exact: true }))
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    const authorizeUrl = 'https://test-shop.myshopify.com/admin/oauth/authorize?client_id=x'
    ;(apiClient.get as any).mockResolvedValueOnce({
      data: { authorizeUrl },
    })
    await userEvent.fill(getByRole('textbox', { name: /Store name/ }), 'Test Shop')
    await userEvent.fill(getByRole('textbox', { name: /Shop domain/ }), 'test-shop.myshopify.com')
    await userEvent.click(getByRole('button', { name: 'Connect with Shopify' }))
    expect(apiClient.get).toHaveBeenCalledWith(
      '/stores/oauth/shopify/authorize',
      expect.objectContaining({
        params: expect.objectContaining({ shop: 'test-shop.myshopify.com', name: 'Test Shop' }),
      }),
    )
    expect(openSpy).toHaveBeenCalledWith(authorizeUrl, '_self')
    openSpy.mockRestore()
  })

  it('D18: WooCommerce one-click button opens the backend wc-auth URL', async () => {
    const { getByRole } = await renderDialog()
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    const authorizeUrl = 'https://shop.example.com/wc-auth/v1/authorize?app_name=EcoMate'
    ;(apiClient.get as any).mockResolvedValueOnce({
      data: { authorizeUrl },
    })
    await userEvent.fill(getByRole('textbox', { name: /Store name/ }), 'Example Shop')
    await userEvent.fill(getByRole('textbox', { name: /Store URL/ }), 'https://shop.example.com')
    await userEvent.click(getByRole('button', { name: 'Connect with WooCommerce' }))
    expect(apiClient.get).toHaveBeenCalledWith(
      '/stores/oauth/woocommerce/authorize',
      expect.objectContaining({
        params: expect.objectContaining({ storeUrl: 'https://shop.example.com', name: 'Example Shop' }),
      }),
    )
    expect(openSpy).toHaveBeenCalledWith(authorizeUrl, '_self')
    openSpy.mockRestore()
  })

  it('one-click button stays disabled until name + domain are filled', async () => {
    const { getByRole } = await renderDialog()
    await expect
      .element(getByRole('button', { name: 'Connect with WooCommerce' }))
      .toBeDisabled()
  })
  it('only offers providers included in the plan', async () => {
    useEntitlementsStore.setState({
      features: ['admin_shopify_stores'],
      loaded: true,
    })
    const { getByRole } = await renderDialog()
    await expect
      .element(getByRole('button', { name: 'Shopify', exact: true }))
      .toBeInTheDocument()
    await expect
      .element(getByRole('button', { name: 'WooCommerce', exact: true }))
      .not.toBeInTheDocument()
    await expect
      .element(getByRole('button', { name: /Custom/ }))
      .not.toBeInTheDocument()
  })
})
