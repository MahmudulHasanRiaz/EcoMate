import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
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
// mediaUrl resolves relative /uploads URLs against the API origin in
// production, but returns them unchanged in DEV (which is what vitest
// runs as) — so a raw relative URL in the test would pass even without
// the fix. Pin it to a distinguishable origin so the image test proves
// the thumbnail actually goes through mediaUrl.
vi.mock('@/lib/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/utils')>()
  return {
    ...actual,
    mediaUrl: (url: string | null | undefined) =>
      url
        ? url.startsWith('data:') || url.startsWith('http')
          ? url
          : `https://api.example.test${url.startsWith('/') ? url : `/${url}`}`
        : '',
  }
})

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

function renderThread(messages: Array<{
  id: string
  body: string
  kind: string
  senderName?: string
  senderUserId?: string
  createdAt?: string
  attachment?: { kind: string; url: string; name?: string }
}>) {
  return renderWithClient(
    <ThreadView
      conversation={{
        id: 'c1',
        channel: 'WEBSITE',
        status: 'OPEN',
        customerName: 'Visitor',
        unreadCount: 0,
        tags: [],
        messages,
        customer: { name: 'Visitor', recentOrders: [] },
      }}
      onBack={() => {}}
    />,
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

  it('composer is two rows: attach menu, textarea, saved-replies icon, icon-only send', async () => {
    mockGet.mockImplementation(() => Promise.resolve({ data: [] }))
    const screen = await renderThread([
      { id: 'm1', body: 'Hi', kind: 'inbound' },
    ])
    await expect.element(screen.getByText('Hi', { exact: true })).toBeInTheDocument()
    // No wide Catalog button and no separate "Saved replies" text row.
    expect(await screen.getByText('Catalog', { exact: true }).all()).toHaveLength(0)
    expect(await screen.getByText('Saved replies', { exact: true }).all()).toHaveLength(0)
    await expect
      .element(screen.getByRole('button', { name: 'Attach photo, voice message or catalog' }))
      .toBeInTheDocument()
    await expect
      .element(screen.getByRole('button', { name: 'Saved replies' }))
      .toBeInTheDocument()
    const send = screen.getByRole('button', { name: 'Send reply' })
    await expect.element(send).toBeDisabled()
    await userEvent.fill(screen.getByRole('textbox', { name: 'Reply' }), 'Hello there')
    await expect.element(send).toBeEnabled()
  })

  it('opens the catalog picker from the attach menu', async () => {
    mockGet.mockImplementation(() => Promise.resolve({ data: [] }))
    const screen = await renderThread([
      { id: 'm1', body: 'Hi', kind: 'inbound' },
    ])
    await expect.element(screen.getByText('Hi', { exact: true })).toBeInTheDocument()
    await screen
      .getByRole('button', { name: 'Attach photo, voice message or catalog' })
      .click()
    await screen.getByRole('menuitem', { name: 'Catalog' }).click()
    await expect.element(screen.getByRole('heading', { name: 'Send catalog' })).toBeInTheDocument()
  })

  it('shows the author name once per author run, not under every message', async () => {
    mockGet.mockImplementation(() => Promise.resolve({ data: [] }))
    const screen = await renderThread([
      { id: 'm1', body: 'First from Ana', kind: 'reply', senderName: 'Ana', senderUserId: 'u-ana', createdAt: '2026-12-07T10:00:00.000Z' },
      { id: 'm2', body: 'Second from Ana', kind: 'reply', senderName: 'Ana', senderUserId: 'u-ana', createdAt: '2026-12-07T10:01:00.000Z' },
      { id: 'm3', body: 'From Ben', kind: 'reply', senderName: 'Ben', senderUserId: 'u-ben', createdAt: '2026-12-07T10:02:00.000Z' },
    ])
    await expect.element(screen.getByText('First from Ana')).toBeInTheDocument()
    expect(await screen.getByText('Ana', { exact: true }).all()).toHaveLength(1)
    expect(await screen.getByText('Ben', { exact: true }).all()).toHaveLength(1)
  })

  it('opens a compact message-detail popover on bubble click', async () => {
    mockGet.mockImplementation(() => Promise.resolve({ data: [] }))
    const screen = await renderThread([
      { id: 'm1', body: 'Hello', kind: 'inbound', senderName: 'Visitor', createdAt: '2026-12-07T10:00:00.000Z' },
    ])
    await expect.element(screen.getByText('Hello')).toBeInTheDocument()
    await screen
      .getByRole('button', { name: 'Message details for Visitor' })
      .click()
    await expect.element(screen.getByText('Channel')).toBeInTheDocument()
    await expect.element(screen.getByText('Type')).toBeInTheDocument()
    // Popover, not a full-width card under the bubble: no heading.
    expect(await screen.getByText('Message details', { exact: true }).all()).toHaveLength(0)
  })

  it('image message src is resolved through the media URL', async () => {
    mockGet.mockImplementation(() => Promise.resolve({ data: [] }))
    const screen = await renderThread([
      {
        id: 'm1',
        body: '',
        kind: 'inbound',
        senderName: 'Visitor',
        createdAt: '2026-12-07T10:00:00.000Z',
        attachment: { kind: 'image', url: '/uploads/t/tenant-1/abc.png', name: 'photo.png' },
      },
    ])
    const img = screen.getByAltText('photo.png')
    await expect.element(img).toBeInTheDocument()
    // Relative /uploads URL resolved to the API origin — the raw
    // relative URL paints nothing on the admin host.
    await expect
      .element(img)
      .toHaveAttribute('src', 'https://api.example.test/uploads/t/tenant-1/abc.png')
  })

  it('clicking an image opens message details, not a new tab', async () => {
    mockGet.mockImplementation(() => Promise.resolve({ data: [] }))
    // 1x1 PNG data URI: loads instantly, so the thumbnail stays
    // mounted for the click (a real host would fail and unmount it).
    const tinyPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const screen = await renderThread([
      {
        id: 'm1',
        body: '',
        kind: 'inbound',
        senderName: 'Visitor',
        createdAt: '2026-12-07T10:00:00.000Z',
        attachment: { kind: 'image', url: tinyPng, name: 'photo.png' },
      },
    ])
    const img = screen.getByAltText('photo.png')
    await expect.element(img).toBeInTheDocument()
    // No link wraps the thumbnail, so clicking the bubble — whose
    // centre is the image itself — reaches the details trigger and
    // opens the popover instead of a new tab. (Clicking the lazy <img>
    // directly is not used: Playwright cannot scroll it into view
    // inside the thread's nested scroll container.)
    await screen
      .getByRole('button', { name: 'Message details for Visitor' })
      .click()
    await expect.element(screen.getByText('Channel')).toBeInTheDocument()
    const openLink = screen.getByRole('link', { name: /Open full image/ })
    await expect.element(openLink).toBeInTheDocument()
    await expect.element(openLink).toHaveAttribute('href', tinyPng)
    await expect.element(openLink).toHaveAttribute('target', '_blank')
  })
})
