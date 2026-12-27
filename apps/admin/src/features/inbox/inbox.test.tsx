import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AxiosError } from 'axios'

const mockGet = vi.hoisted(() => vi.fn())
const mockPost = vi.hoisted(() => vi.fn())
const mockDelete = vi.hoisted(() => vi.fn())
const mockPatch = vi.hoisted(() => vi.fn())

vi.mock('@/lib/api-client', () => ({
  apiClient: {
    get: mockGet,
    post: mockPost,
    patch: mockPatch,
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
import { useAuthStore } from '@/stores/auth-store'
import { LanguageProvider } from '@/lib/language'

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

function renderThread(
  messages: Array<Record<string, unknown> & { id: string; body: string; kind: string }>,
  conversationOverrides: Record<string, unknown> = {},
) {
  return renderWithClient(
    <ThreadView
      conversation={
        {
          id: 'c1',
          channel: 'WEBSITE',
          status: 'OPEN',
          customerName: 'Visitor',
          unreadCount: 0,
          tags: [],
          messages,
          customer: { name: 'Visitor', recentOrders: [] },
          ...conversationOverrides,
        } as never
      }
      onBack={() => {}}
    />,
  )
}

function signInAsMe() {
  useAuthStore.getState().auth.setUser({
    id: 'me',
    email: 'me@example.com',
    role: 'admin',
    permissions: [],
  })
}

describe('InboxWorkspace', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useAuthStore.getState().auth.setUser(null)
    window.localStorage.clear()
    mockPatch.mockResolvedValue({ data: {} })
    mockPost.mockResolvedValue({ data: {} })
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

  it('groups multiple accounts per channel, disconnects, and gates website on EcoMate Website', async () => {
    useEntitlementsStore.getState().setFeatures(['admin_unified_inbox', 'inbox_facebook', 'inbox_website_chat'])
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
      .element(screen.getByText(/Requires EcoMate Website/))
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

  it('channels: English mode shows no Bangla hints; explanations sit behind info', async () => {
    useEntitlementsStore
      .getState()
      .setFeatures(['admin_unified_inbox', 'inbox_facebook'])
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
                  displayName: 'Same Page',
                  externalAccountId: '111111111',
                  oauthConfigured: true,
                },
                {
                  channel: 'MESSENGER',
                  status: 'connected',
                  isConnected: true,
                  connectionId: 'conn-2',
                  displayName: 'Same Page',
                  externalAccountId: '222222222',
                  oauthConfigured: true,
                },
              ]
            : [],
      }),
    )
    const screen = await renderWithClient(<InboxChannels />)
    await expect.element(screen.getByText('Same Page').first()).toBeInTheDocument()
    // Compact row: only the ⚠ marker shows; the duplicate-name warning
    // detail sits behind the account-details (i) expand (Boss: organized
    // compact list, details on click).
    expect(await screen.getByText(/Test: send a message/).all()).toHaveLength(0)
    await screen.getByRole('button', { name: 'Account details' }).first().click()
    await expect
      .element(screen.getByText(/Another account has the same name — check ID …111111/))
      .toBeInTheDocument()
    // No Bangla anywhere on the surface in English mode.
    expect(document.body.textContent).not.toMatch(/[ঀ-৿]/)
    // Hint / checklist / test text is not visible until info is opened.
    expect(
      await screen.getByText(/Each Facebook Page connects separately/).all(),
    ).toHaveLength(0)
    expect(await screen.getByText(/After connecting/).all()).toHaveLength(0)
    await screen.getByRole('button', { name: 'About Messenger' }).click()
    await expect
      .element(screen.getByText(/Each Facebook Page connects separately/))
      .toBeInTheDocument()
    await expect
      .element(screen.getByText(/After connecting/))
      .toBeInTheDocument()
    // The expanded account details carry the test-message hint.
    await expect
      .element(screen.getByText(/Test: send a message to this account/))
      .toBeInTheDocument()
  })

  it('mobile list: no checkbox column until long-press selection mode; tap toggles; clear exits', async () => {
    useEntitlementsStore.getState().setFeatures(['admin_unified_inbox'])
    const row = (id: string, customerName: string) => ({
      id,
      customerName,
      channel: 'WEBSITE',
      unreadCount: 0,
      lastMessagePreview: 'Hi',
      lastMessageAt: new Date().toISOString(),
    })
    mockGet.mockImplementation((url: string) =>
      Promise.resolve({
        data:
          url === '/inbox/conversations'
            ? { data: [row('c1', 'Ayesha'), row('c2', 'Rahim')], total: 2 }
            : url === '/inbox/overview'
              ? {}
              : [],
      }),
    )
    const screen = await renderWorkspace()
    await expect.element(screen.getByText('Ayesha')).toBeInTheDocument()
    const checkbox = screen.getByLabelText(
      'Select conversation with Ayesha',
    )
    // Mobile: checkbox column does not exist before selection mode.
    await expect.element(checkbox).toHaveClass(/hidden/)
    await expect.element(checkbox).toHaveClass(/md:block/)

    const li = screen.getByText('Ayesha').element().closest('li')!
    const pointer = (type: string, clientY = 10) =>
      li.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerId: 1,
          pointerType: 'touch',
          clientX: 10,
          clientY,
        }),
      )
    // Vertical scroll movement cancels the long-press.
    pointer('pointerdown')
    pointer('pointermove', 80)
    await new Promise((r) => setTimeout(r, 600))
    expect(await screen.getByText(/^\d+ selected$/).all()).toHaveLength(0)
    pointer('pointerup')

    // Still hold: enters selection mode with this conversation checked.
    pointer('pointerdown')
    await new Promise((r) => setTimeout(r, 600))
    await expect.element(screen.getByText('1 selected')).toBeInTheDocument()
    await expect.element(checkbox).toBeChecked()
    await expect.element(checkbox).not.toHaveClass(/hidden/)
    // The release click after long-press must not open the conversation.
    pointer('pointerup')
    li.querySelector('button')!.click()
    await expect
      .element(screen.getByText('Select a conversation to read and reply.'))
      .toBeInTheDocument()
    await expect.element(screen.getByText('1 selected')).toBeInTheDocument()

    // Taps toggle in selection mode instead of opening.
    const rahimLi = screen.getByText('Rahim').element().closest('li')!
    rahimLi.querySelector('button')!.click()
    await expect.element(screen.getByText('2 selected')).toBeInTheDocument()
    li.querySelector('button')!.click()
    await expect.element(screen.getByText('1 selected')).toBeInTheDocument()

    // Clear exits selection mode and the mobile checkbox column goes away.
    await screen.getByRole('button', { name: 'Clear' }).click()
    expect(await screen.getByText(/^\d+ selected$/).all()).toHaveLength(0)
    await expect.element(checkbox).toHaveClass(/hidden/)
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
          totalMessages: 2,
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
      .element(screen.getByRole('button', { name: 'Attach photo, video, PDF, voice message or catalog' }))
      .toBeInTheDocument()
    await expect
      .element(screen.getByRole('button', { name: 'Saved replies' }))
      .toBeInTheDocument()
    const send = screen.getByRole('button', { name: 'Send reply' })
    await expect.element(send).toBeDisabled()
    await userEvent.fill(screen.getByRole('textbox', { name: 'Reply' }), 'Hello there')
    await expect.element(send).toBeEnabled()
  })

  it('disconnected Page: history normal, badge + notice, reply composer disabled, note works', async () => {
    mockGet.mockImplementation(() => Promise.resolve({ data: [] }))
    const screen = await renderThread(
      [{ id: 'm1', body: 'Old customer message', kind: 'inbound' }],
      { channel: 'MESSENGER', connectionStatus: 'DISCONNECTED', accountName: 'Page One' },
    )
    await expect.element(screen.getByText('Old customer message')).toBeInTheDocument()
    await expect.element(screen.getByText('Disconnected', { exact: true })).toBeInTheDocument()
    await expect.element(screen.getByText(
      'This Page is disconnected. Reconnect the Page to continue this conversation.',
    )).toBeInTheDocument()
    await expect.element(screen.getByRole('textbox', { name: 'Reply' })).toBeDisabled()
    await expect.element(screen.getByRole('button', { name: 'Send reply' })).toBeDisabled()
    await expect.element(screen.getByRole('button', {
      name: 'Attach photo, video, PDF, voice message or catalog',
    })).toBeDisabled()
    await screen.getByRole('button', { name: 'Note' }).click()
    await expect.element(screen.getByRole('textbox', { name: 'Internal note' })).toBeEnabled()
  })

  it('disconnected notice is fully Bangla in Bangla mode', async () => {
    mockGet.mockImplementation(() => Promise.resolve({ data: [] }))
    localStorage.setItem('ecomate-admin-language', 'bn')
    try {
      const screen = await renderWithClient(
        <LanguageProvider>
          <ThreadView
            conversation={{
              id: 'c1', channel: 'INSTAGRAM', status: 'OPEN',
              customerName: 'Customer', unreadCount: 0, tags: [],
              connectionStatus: 'DISCONNECTED',
              messages: [{ id: 'm1', body: 'History', kind: 'inbound' }],
              customer: { name: 'Customer', recentOrders: [] },
            } as never}
            onBack={() => {}}
          />
        </LanguageProvider>,
      )
      await expect.element(screen.getByText(
        'এই অ্যাকাউন্টটি ডিসকানেক্ট করা আছে। এই কথোপকথন চালিয়ে যেতে অ্যাকাউন্টটি আবার কানেক্ট করুন।',
      )).toBeInTheDocument()
    } finally {
      localStorage.removeItem('ecomate-admin-language')
    }
  })

  it('opens the catalog picker from the attach menu', async () => {
    mockGet.mockImplementation(() => Promise.resolve({ data: [] }))
    const screen = await renderThread([
      { id: 'm1', body: 'Hi', kind: 'inbound' },
    ])
    await expect.element(screen.getByText('Hi', { exact: true })).toBeInTheDocument()
    await screen
      .getByRole('button', { name: 'Attach photo, video, PDF, voice message or catalog' })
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

  it('shows reactions under the bubble and toggles my own from chip and picker', async () => {
    signInAsMe()
    mockGet.mockImplementation(() => Promise.resolve({ data: [] }))
    mockPost.mockResolvedValue({ data: { reactions: [] } })
    const screen = await renderThread([
      {
        id: 'm1', body: 'Nice!', kind: 'inbound', senderName: 'Visitor',
        reactions: [
          { emoji: '❤️', actorType: 'customer', actorUserId: null },
          { emoji: '👍', actorType: 'staff', actorUserId: 'me' },
        ],
      },
    ])
    await expect.element(screen.getByText('Nice!')).toBeInTheDocument()
    // My chip toggles off with an empty emoji.
    await screen.getByRole('button', { name: /including yours/ }).click()
    await vi.waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith(
        '/inbox/conversations/c1/messages/m1/reactions',
        { emoji: '' },
      ),
    )
    // Picker (always-visible button, touch friendly) sets a new one.
    await screen.getByRole('button', { name: 'React to this message' }).click()
    await screen.getByRole('button', { name: 'React with 😂' }).click()
    await vi.waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith(
        '/inbox/conversations/c1/messages/m1/reactions',
        { emoji: '😂' },
      ),
    )
  })

  it('edits and deletes my own website messages; deleted and edited render honestly', async () => {
    signInAsMe()
    mockGet.mockImplementation(() => Promise.resolve({ data: [] }))
    mockPatch.mockResolvedValue({ data: { id: 'm1', body: 'Fixed text', direction: 'OUTBOUND', editedAt: '2026-12-10T00:00:00Z' } })
    mockDelete.mockResolvedValue({ data: { id: 'm2', body: '', direction: 'OUTBOUND', deletedAt: '2026-12-10T01:00:00Z' } })
    const screen = await renderThread([
      { id: 'm1', body: 'Old text', kind: 'reply', senderName: 'Me', senderUserId: 'me', editedAt: '2026-12-09T00:00:00Z', createdAt: '2026-12-09T00:00:00Z' },
      { id: 'm2', body: 'Remove me', kind: 'reply', senderName: 'Me', senderUserId: 'me', createdAt: '2026-12-09T00:01:00Z' },
      { id: 'm3', body: 'Gone', kind: 'reply', senderName: 'Me', senderUserId: 'me', deletedAt: '2026-12-09T00:02:00Z', createdAt: '2026-12-09T00:02:00Z' },
    ])
    await expect.element(screen.getByText('edited')).toBeInTheDocument()
    await expect.element(screen.getByText('This message was deleted')).toBeInTheDocument()
    expect(await screen.getByText('Gone', { exact: true }).all()).toHaveLength(0)

    await screen.getByRole('button', { name: 'Message actions' }).first().click()
    await screen.getByRole('menuitem', { name: 'Edit' }).click()
    await userEvent.fill(screen.getByLabelText('Edit message'), 'Fixed text')
    await screen.getByRole('button', { name: 'Save', exact: true }).click()
    await vi.waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith(
        '/inbox/conversations/c1/messages/m1',
        { body: 'Fixed text' },
      ),
    )
    await expect.element(screen.getByText('Fixed text')).toBeInTheDocument()

    await screen.getByRole('button', { name: 'Message actions' }).last().click()
    await screen.getByRole('menuitem', { name: 'Delete' }).click()
    await screen.getByRole('button', { name: 'Delete' }).click()
    await vi.waitFor(() =>
      expect(mockDelete).toHaveBeenCalledWith('/inbox/conversations/c1/messages/m2'),
    )
    expect(await screen.getByText('Remove me', { exact: true }).all()).toHaveLength(0)
  })

  it('offers no edit/delete on external channels and says so in detail', async () => {
    signInAsMe()
    mockGet.mockImplementation(() => Promise.resolve({ data: [] }))
    const screen = await renderThread(
      [{ id: 'm1', body: 'WhatsApp reply', kind: 'reply', senderName: 'Me', senderUserId: 'me' }],
      { channel: 'WHATSAPP' },
    )
    await expect.element(screen.getByText('WhatsApp reply')).toBeInTheDocument()
    expect(await screen.getByRole('button', { name: 'Message actions' }).all()).toHaveLength(0)
    await screen.getByRole('button', { name: 'Message details for Me' }).click()
    await expect.element(screen.getByText('Unsupported by platform')).toBeInTheDocument()
  })

  it('labels Seen/Delivered per message from status and restored readThrough', async () => {
    mockGet.mockImplementation(() => Promise.resolve({ data: [] }))
    const screen = await renderThread(
      [
        { id: 'm1', body: 'One', kind: 'reply', senderName: 'Me', status: 'SENT', createdAt: '2026-12-09T00:00:00Z' },
        { id: 'm2', body: 'Two', kind: 'reply', senderName: 'Me', status: 'DELIVERED', createdAt: '2026-12-09T00:01:00Z' },
        { id: 'm3', body: 'Three', kind: 'reply', senderName: 'Me', status: 'SENT', createdAt: '2026-12-09T00:02:00Z' },
      ],
      { readThrough: 'm1' },
    )
    // Meta line is "<time> · <label>" on the last message of a run and
    // bare "<label>" on the rest, so anchor at end instead of exact.
    await expect.element(screen.getByText(/Seen$/)).toBeInTheDocument()
    await expect.element(screen.getByText(/Delivered$/)).toBeInTheDocument()
    await expect.element(screen.getByText(/· Sent$/)).toBeInTheDocument()
    // A live inbox.read advances the watermark over every message.
    mockSocket.listeners.get('inbox.read')?.({
      id: 'evt-read-thread', type: 'inbox.read', conversationId: 'c1',
      actor: 'visitor', readThrough: 'm3',
    })
    await vi.waitFor(async () =>
      expect(await screen.getByText(/Seen$/).all()).toHaveLength(3),
    )
    expect(window.localStorage.getItem(`inbox-read-through:${window.location.hostname}:c1`)).toBe('m3')
  })

  it('renders file, location, contact and sticker attachments', async () => {
    mockGet.mockImplementation(() => Promise.resolve({ data: [] }))
    const screen = await renderThread([
      { id: 'm1', body: '', kind: 'inbound', senderName: 'Visitor', attachment: { kind: 'file', url: '/uploads/invoice.pdf', name: 'invoice.pdf', mimeType: 'application/pdf', sizeBytes: 2048 } },
      { id: 'm2', body: '', kind: 'inbound', senderName: 'Visitor', attachment: { kind: 'location', url: '', latitude: 23.8103, longitude: 90.4125, address: 'Dhaka' } },
      { id: 'm3', body: '', kind: 'inbound', senderName: 'Visitor', attachment: { kind: 'contact', url: '', contactName: 'Rahim', contactPhone: '+8801000000000' } },
      { id: 'm4', body: '', kind: 'inbound', senderName: 'Visitor', attachment: { kind: 'sticker', url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' } },
    ])
    const file = screen.getByRole('link', { name: 'Open file invoice.pdf' })
    await expect.element(file).toBeInTheDocument()
    await expect.element(file).toHaveAttribute('href', 'https://api.example.test/uploads/invoice.pdf')
    await expect.element(screen.getByText(/PDF · 2 KB/)).toBeInTheDocument()
    const location = screen.getByRole('link', { name: /Open location/ })
    await expect.element(location).toHaveAttribute('href', 'https://www.google.com/maps/search/?api=1&query=23.8103,90.4125')
    await expect.element(screen.getByText('Rahim')).toBeInTheDocument()
    await expect.element(screen.getByRole('link', { name: '+8801000000000' })).toHaveAttribute('href', 'tel:+8801000000000')
    await expect.element(screen.getByAltText('Sticker')).toBeInTheDocument()
  })

  it('quick-replies input: /shortcut lists matches and inserts; dropdown searches', async () => {
    mockGet.mockImplementation((url: string) =>
      Promise.resolve({
        data:
          url === '/inbox/saved-replies'
            ? [
                { id: 's1', title: 'Delivery time', body: 'Delivery in 2 days.', shortcut: 'delivery' },
                { id: 's2', title: 'Payment', body: 'Cash on delivery.', shortcut: 'pay' },
              ]
            : [],
      }),
    )
    const screen = await renderThread([{ id: 'm1', body: 'Hi', kind: 'inbound' }])
    const reply = screen.getByRole('textbox', { name: 'Reply' })
    await userEvent.fill(reply, '/del')
    await expect.element(screen.getByText('Delivery time')).toBeInTheDocument()
    expect(await screen.getByText('Payment', { exact: true }).all()).toHaveLength(0)
    await screen.getByText('Delivery time').click()
    await expect.element(reply).toHaveValue('Delivery in 2 days.')

    await screen.getByRole('button', { name: 'Saved replies' }).click()
    await userEvent.fill(screen.getByLabelText('Search saved replies'), 'pay')
    await expect.element(screen.getByText('Payment')).toBeInTheDocument()
    expect(await screen.getByText('Delivery time', { exact: true }).all()).toHaveLength(0)
  })

  it('posts typing to the contract endpoint while composing', async () => {
    mockGet.mockImplementation(() => Promise.resolve({ data: [] }))
    mockPost.mockResolvedValue({ data: {} })
    const screen = await renderThread([{ id: 'm1', body: 'Hi', kind: 'inbound' }])
    await userEvent.fill(screen.getByRole('textbox', { name: 'Reply' }), 'Hello')
    await vi.waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith('/inbox/conversations/c1/typing', {
        typing: true,
      }),
    )
  })
})
