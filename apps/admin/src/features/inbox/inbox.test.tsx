import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AxiosError } from 'axios'

const mockGet = vi.hoisted(() => vi.fn())

vi.mock('@/lib/api-client', () => ({
  apiClient: {
    get: mockGet,
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}))
vi.mock('@/components/layout/header', () => ({
  Header: ({ children }: { children?: React.ReactNode }) => (
    <header>{children}</header>
  ),
}))
vi.mock('@/components/layout/main', () => ({
  Main: ({ children }: { children?: React.ReactNode }) => (
    <main>{children}</main>
  ),
}))

import { InboxWorkspace } from './index'
import { useEntitlementsStore } from '@/stores/entitlements-store'

function renderWorkspace() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <InboxWorkspace />
    </QueryClientProvider>,
  )
}

describe('InboxWorkspace', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('shows the locked add-on state without the feature', async () => {
    useEntitlementsStore.getState().setFeatures(['admin_orders'])
    const screen = await renderWorkspace()
    await expect
      .element(screen.getByText('Unified Inbox is an add-on'))
      .toBeInTheDocument()
    expect(mockGet).not.toHaveBeenCalled()
  })

  it('shows an honest empty state when there are no conversations', async () => {
    useEntitlementsStore.getState().setFeatures(['admin_unified_inbox'])
    mockGet.mockImplementation((url: string) =>
      Promise.resolve({
        data: url === '/inbox/overview' ? { openCount: 0, unreadCount: 0 } : [],
      }),
    )
    const screen = await renderWorkspace()
    await expect
      .element(screen.getByText('No conversations yet'))
      .toBeInTheDocument()
    await expect.element(screen.getByText('Set up channels')).toBeInTheDocument()
  })

  it('shows the locked state when the API returns a feature 403', async () => {
    useEntitlementsStore.getState().setFeatures(['admin_unified_inbox'])
    mockGet.mockImplementation((url: string) => {
      if (url === '/inbox/overview') {
        return Promise.resolve({ data: {} })
      }
      const config = { url } as never
      return Promise.reject(
        new AxiosError('Forbidden', 'ERR_BAD_REQUEST', config, null, {
          status: 403,
          statusText: 'Forbidden',
          data: { code: 'FEATURE_NOT_INCLUDED' },
          headers: {},
          config,
        } as never),
      )
    })
    const screen = await renderWorkspace()
    await expect
      .element(screen.getByText('Unified Inbox is an add-on'))
      .toBeInTheDocument()
  })
})
