import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AxiosError } from 'axios'

const mockGet = vi.hoisted(() => vi.fn())
const mockPost = vi.hoisted(() => vi.fn())
const mockDelete = vi.hoisted(() => vi.fn())

vi.mock('@/lib/api-client', () => ({
  apiClient: {
    get: mockGet,
    post: mockPost,
    patch: vi.fn(),
    delete: mockDelete,
  },
}))
const mockSocket = vi.hoisted(() => {
  const listeners = new Map<string, (event: unknown) => void>()
  return {
    listeners,
    connected: true,
    on: vi.fn((name: string, handler: (event: unknown) => void) => listeners.set(name, handler)),
    off: vi.fn((name: string) => listeners.delete(name)),
    emit: vi.fn(),
    disconnect: vi.fn(),
    timeout: vi.fn(() => ({ emitWithAck: vi.fn().mockResolvedValue({ ok: true, messages: [] }) })),
  }
})
vi.mock('socket.io-client', () => ({ io: vi.fn(() => mockSocket) }))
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
import { InboxChannels } from './channels'
import { ThreadView } from './thread-view'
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

function renderWithClient(node: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>{node}</QueryClientProvider>,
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

  it('refreshes the list on an inbox.updated realtime event', async () => {
    useEntitlementsStore.getState().setFeatures(['admin_unified_inbox'])
    mockGet.mockImplementation(() => Promise.resolve({ data: [] }))
    mockPost.mockResolvedValue({ data: { ticket: 'ticket-1' } })
    const screen = await renderWorkspace()
    await expect
      .element(screen.getByText('No conversations yet'))
      .toBeInTheDocument()
    const callsBefore = mockGet.mock.calls.length
    mockSocket.listeners.get('inbox.updated')?.({
      id: 'evt-workspace-1',
      type: 'inbox.updated',
      conversationId: 'c1',
      channel: 'WEBSITE',
    })
    await vi.waitFor(() =>
      expect(mockGet.mock.calls.length).toBeGreaterThan(callsBefore),
    )
  })

  it('groups multiple accounts per channel, disconnects, and gates website on Storefront', async () => {
    useEntitlementsStore.getState().setFeatures(['admin_unified_inbox'])
    mockGet.mockImplementation((url: string) =>
      Promise.resolve({
        data:
          url === '/inbox/channels'
            ? [
                {
                  channel: 'MESSENGER',
                  status: 'connected',
                  isConnected: true,
                  connectionId: 'conn-1',
                  displayName: 'Page One',
                  oauthConfigured: true,
                },
                {
                  channel: 'MESSENGER',
                  status: 'connected',
                  isConnected: true,
                  connectionId: 'conn-2',
                  displayName: 'Page Two',
                  oauthConfigured: true,
                },
                {
                  channel: 'WEBSITE',
                  status: 'disabled',
                  isConnected: false,
                  requiresStorefront: true,
                  storefrontEnabled: false,
                },
              ]
            : [],
      }),
    )
    mockDelete.mockResolvedValue({ data: {} })
    const screen = await renderWithClient(<InboxChannels />)
    await expect.element(screen.getByText('Page One')).toBeInTheDocument()
    await expect.element(screen.getByText('Page Two')).toBeInTheDocument()
    await expect
      .element(screen.getByText(/Requires Storefront/))
      .toBeInTheDocument()
    const toggle = screen.getByLabelText('Enable website chat')
    await expect.element(toggle).toBeDisabled()
    await screen.getByRole('button', { name: 'Disconnect' }).first().click()
    // Inline confirm: the confirm button is now the first Disconnect.
    await expect
      .element(screen.getByText('Disconnect this account?'))
      .toBeInTheDocument()
    await screen.getByRole('button', { name: 'Disconnect' }).first().click()
    await vi.waitFor(() =>
      expect(mockDelete).toHaveBeenCalledWith(
        '/inbox/channels/connections/conn-1',
      ),
    )
  })

  it('loads older messages through the cursor endpoint', async () => {
    useEntitlementsStore.getState().setFeatures(['admin_unified_inbox'])
    mockGet.mockImplementation((url: string) => {
      if (url === '/inbox/conversations/c1/messages') {
        return Promise.resolve({
          data: {
            items: [
              { id: 'm2', body: 'Latest message', direction: 'INBOUND' },
              { id: 'm1', body: 'Older message', direction: 'INBOUND' },
            ],
            nextCursor: null,
          },
        })
      }
      return Promise.resolve({ data: [] })
    })
    const screen = await renderWithClient(
      <ThreadView
        conversation={{
          id: 'c1',
          channel: 'WEBSITE',
          status: 'OPEN',
          customerName: 'Visitor',
          unreadCount: 0,
          tags: [],
          messages: [{ id: 'm2', body: 'Latest message', kind: 'inbound' }],
          customer: { name: 'Visitor', recentOrders: [] },
        }}
        onBack={() => {}}
      />,
    )
    await expect
      .element(screen.getByText('Latest message'))
      .toBeInTheDocument()
    await screen
      .getByRole('button', { name: 'Load older messages' })
      .click()
    await expect.element(screen.getByText('Older message')).toBeInTheDocument()
    expect(mockGet).toHaveBeenCalledWith(
      '/inbox/conversations/c1/messages',
      { params: { limit: 50 } },
    )
  })
})
