import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StoreReconnectDialog } from './store-reconnect-dialog'
import type { StoreResponse } from './api'
import { apiClient } from '@/lib/api-client'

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

function store(kind: StoreResponse['kind'], domainNormalised: string): StoreResponse {
  return {
    id: 'store-1',
    kind,
    name: 'Test Store',
    domainNormalised,
    status: 'DISCONNECTED',
    healthState: 'DISCONNECTED',
    autoSyncEnabled: true,
    createdAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
  }
}

async function renderDialog(s: StoreResponse) {
  const client = new QueryClient()
  return render(
    <QueryClientProvider client={client}>
      <StoreReconnectDialog store={s} onClose={vi.fn()} />
    </QueryClientProvider>,
  )
}

/**
 * Reconnect (§8.10): Shopify/WooCommerce one-click OAuth is primary
 * (Boss D5/D18, same authorize endpoints as the connect wizard);
 * manual credentials are a collapsed fallback. Custom stays manual.
 */
describe('StoreReconnectDialog — one-click primary, manual fallback', () => {
  it('Shopify: Connect with Shopify primary, manual fields collapsed', async () => {
    const { getByRole, getByText } = await renderDialog(store('SHOPIFY', 'test-shop.myshopify.com'))
    await expect.element(getByRole('button', { name: 'Connect with Shopify' })).toBeInTheDocument()
    await expect.element(getByText('Client ID *', { exact: true })).not.toBeInTheDocument()
    await userEvent.click(getByRole('button', { name: 'Use manual credentials instead' }))
    await expect.element(getByText('Client ID *', { exact: true })).toBeInTheDocument()
    await expect.element(getByText('Client Secret *', { exact: true })).toBeInTheDocument()
    await expect
      .element(getByRole('button', { name: 'Connect with Shopify' }))
      .not.toBeInTheDocument()
    await userEvent.click(getByRole('button', { name: 'Use one-click instead' }))
    await expect.element(getByRole('button', { name: 'Connect with Shopify' })).toBeInTheDocument()
    await expect.element(getByText('Client ID *', { exact: true })).not.toBeInTheDocument()
  })

  it('Shopify one-click opens the backend authorize URL for the existing shop', async () => {
    const { getByRole } = await renderDialog(store('SHOPIFY', 'test-shop.myshopify.com'))
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    const authorizeUrl = 'https://test-shop.myshopify.com/admin/oauth/authorize?client_id=x'
    ;(apiClient.get as any).mockResolvedValueOnce({ data: { authorizeUrl } })
    await userEvent.click(getByRole('button', { name: 'Connect with Shopify' }))
    expect(apiClient.get).toHaveBeenCalledWith(
      '/stores/oauth/shopify/authorize',
      expect.objectContaining({
        params: expect.objectContaining({ shop: 'test-shop.myshopify.com', name: 'Test Store' }),
      }),
    )
    expect(openSpy).toHaveBeenCalledWith(authorizeUrl, '_self')
    openSpy.mockRestore()
  })

  it('WooCommerce one-click sends https store URL from the normalised domain', async () => {
    const { getByRole, getByText } = await renderDialog(store('WOOCOMMERCE', 'shop.example.com'))
    await expect.element(getByText('Consumer key *', { exact: true })).not.toBeInTheDocument()
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    const authorizeUrl = 'https://shop.example.com/wc-auth/v1/authorize?app_name=EcoMate'
    ;(apiClient.get as any).mockResolvedValueOnce({ data: { authorizeUrl } })
    await userEvent.click(getByRole('button', { name: 'Connect with WooCommerce' }))
    expect(apiClient.get).toHaveBeenCalledWith(
      '/stores/oauth/woocommerce/authorize',
      expect.objectContaining({
        params: expect.objectContaining({ storeUrl: 'https://shop.example.com', name: 'Test Store' }),
      }),
    )
    expect(openSpy).toHaveBeenCalledWith(authorizeUrl, '_self')
    openSpy.mockRestore()
  })

  it('Custom: manual only, no one-click button', async () => {
    const { getByRole, getByText } = await renderDialog(store('CUSTOM', 'bridge.example.com'))
    await expect.element(getByText('Bridge key *', { exact: true })).toBeInTheDocument()
    await expect
      .element(getByRole('button', { name: /Connect with/ }))
      .not.toBeInTheDocument()
  })
})
