import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockApi = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}))

vi.mock('@/lib/api-client', () => ({ apiClient: mockApi }))

const mockSocket = vi.hoisted(() => {
  const listeners = new Map<string, (event: unknown) => void>()
  return {
    listeners,
    connected: true,
    on: vi.fn((name: string, handler: (event: unknown) => void) => listeners.set(name, handler)),
    off: vi.fn((name: string) => listeners.delete(name)),
    emit: vi.fn(),
    disconnect: vi.fn(),
    timeout: vi.fn(() => ({ emitWithAck: vi.fn().mockResolvedValue({ ok: true }) })),
  }
})
const mockIo = vi.hoisted(() => vi.fn(() => mockSocket))
vi.mock('socket.io-client', () => ({ io: mockIo }))

import {
  INBOX_CHANNELS,
  applyInboxMessage,
  dedupeInboxMessages,
  REACTION_EMOJIS,
  getInboxSocket,
  groupChannels,
  inboxApi,
  inboxSocketTarget,
  messageStatusLabel,
  normalizeConversation,
  prepareChatImage,
  previewLabel,
  uploadInboxMedia,
  sendInboxMessageRealtime,
  subscribeInboxEvents,
  isEmptyInboxMessage,
  overviewChannelCount,
  overviewTotal,
  sortConversations,
} from './api'

describe('normalizeConversation customer avatar', () => {
  it('keeps the real profile picture and deterministic seed', () => {
    const conversation = normalizeConversation({
      id: 'c1',
      channel: 'MESSENGER',
      customerName: 'Rahim',
      customerProfilePictureUrl: 'https://cdn.example.test/rahim.jpg',
      customerAvatarSeed: 'seed-1',
    })
    expect(conversation.customerProfilePictureUrl).toBe(
      'https://cdn.example.test/rahim.jpg',
    )
    expect(conversation.customerAvatarSeed).toBe('seed-1')
  })

  it('leaves picture null for WhatsApp-style rows so fallback renders', () => {
    const conversation = normalizeConversation({
      id: 'c2',
      channel: 'WHATSAPP',
      customerName: 'Rahim',
      customerProfilePictureUrl: null,
      customerAvatarSeed: 'seed-2',
    })
    expect(conversation.customerProfilePictureUrl).toBeNull()
    expect(conversation.customerAvatarSeed).toBe('seed-2')
  })
})

describe('inboxApi paths', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApi.get.mockResolvedValue({ data: [] })
    mockApi.post.mockResolvedValue({ data: {} })
    mockApi.patch.mockResolvedValue({ data: {} })
    mockApi.delete.mockResolvedValue({ data: {} })
  })

  it('reads overview, channels, performance and staff candidates', async () => {
    await inboxApi.overview()
    await inboxApi.channels()
    await inboxApi.staffPerformance()
    await inboxApi.staffCandidates()
    expect(mockApi.get).toHaveBeenCalledWith('/inbox/overview')
    expect(mockApi.get).toHaveBeenCalledWith('/inbox/channels')
    expect(mockApi.get).toHaveBeenCalledWith('/inbox/staff-performance', {
      params: {},
    })
    expect(mockApi.get).toHaveBeenCalledWith('/inbox/staff-candidates')
  })

  it('always reports exactly the five channels, never email', async () => {
    mockApi.get.mockResolvedValue({
      data: [{ channel: 'WHATSAPP', status: 'connected', accountName: 'Shop' }],
    })
    const channels = await inboxApi.channels()
    expect(channels.map((c) => c.channel)).toEqual([...INBOX_CHANNELS])
    expect(channels.find((c) => c.channel === 'WHATSAPP')?.connected).toBe(true)
    expect(channels.find((c) => c.channel === 'MESSENGER')?.status).toBe(
      'not_set_up',
    )
  })

  it('keeps multiple accounts per channel and website storefront flags', async () => {
    mockApi.get.mockResolvedValue({
      data: [
        {
          channel: 'MESSENGER',
          status: 'connected',
          isConnected: true,
          connectionId: 'conn-1',
          externalAccountId: 'page-1',
          displayName: 'Page One',
          connectedAt: '2026-12-01T00:00:00Z',
          oauthConfigured: true,
        },
        {
          channel: 'MESSENGER',
          status: 'error',
          isConnected: false,
          connectionId: 'conn-2',
          externalAccountId: 'page-2',
          displayName: 'Page Two',
          lastError: 'Token expired',
          oauthConfigured: true,
        },
        {
          channel: 'WEBSITE',
          status: 'disabled',
          isConnected: false,
          requiresStorefront: true,
          storefrontEnabled: false,
        },
      ],
    })
    const channels = await inboxApi.channels()
    const messenger = channels.filter((c) => c.channel === 'MESSENGER')
    expect(messenger).toHaveLength(2)
    expect(messenger[0]).toMatchObject({
      connectionId: 'conn-1',
      displayName: 'Page One',
      connected: true,
      oauthConfigured: true,
    })
    expect(messenger[1].lastError).toBe('Token expired')
    expect(channels.find((c) => c.channel === 'WEBSITE')).toMatchObject({
      requiresStorefront: true,
      storefrontEnabled: false,
    })
    // Unreported channels still get one honest placeholder each.
    expect(channels.filter((c) => c.channel === 'TIKTOK')).toHaveLength(1)
    const grouped = groupChannels(channels)
    expect(grouped.map((g) => g.channel)).toEqual([...INBOX_CHANNELS])
    expect(
      grouped.find((g) => g.channel === 'MESSENGER')?.connections,
    ).toHaveLength(2)
  })

  it('disconnects a connection and surfaces connect-intent OAuth state', async () => {
    await inboxApi.disconnect('conn-1')
    expect(mockApi.delete).toHaveBeenCalledWith(
      '/inbox/channels/connections/conn-1',
    )
    mockApi.post.mockResolvedValue({
      data: {
        oauthConfigured: true,
        connectUrl: 'https://example.test/oauth',
        message: 'Continue',
      },
    })
    const intent = await inboxApi.connectIntent('WHATSAPP')
    expect(intent.oauthConfigured).toBe(true)
    expect(intent.connectUrl).toBe('https://example.test/oauth')
    mockApi.post.mockResolvedValue({
      data: { oauthConfigured: false, message: 'Not configured yet' },
    })
    const blocked = await inboxApi.connectIntent('TIKTOK')
    expect(blocked.oauthConfigured).toBe(false)
    expect(blocked.connectUrl).toBeUndefined()
    expect(blocked.message).toBe('Not configured yet')
  })

  it('fetches a cursor page of messages, newest-first', async () => {
    mockApi.get.mockResolvedValue({
      data: {
        items: [
          { id: 'm2', body: 'newer', direction: 'INBOUND' },
          { id: 'm1', body: 'older', direction: 'OUTBOUND' },
        ],
        nextCursor: 'cursor-1',
      },
    })
    const page = await inboxApi.messages('c1', { cursor: 'cursor-0', limit: 50 })
    expect(mockApi.get).toHaveBeenCalledWith(
      '/inbox/conversations/c1/messages',
      { params: { cursor: 'cursor-0', limit: 50 } },
    )
    expect(page.items.map((m) => m.id)).toEqual(['m2', 'm1'])
    expect(page.items[0].kind).toBe('inbound')
    expect(page.nextCursor).toBe('cursor-1')
  })

  it('subscribes over Socket.IO with a fresh ticket auth callback', async () => {
    mockApi.post.mockResolvedValue({ data: { ticket: 'ticket-1' } })
    const onEvent = vi.fn()
    const unsubscribe = subscribeInboxEvents(onEvent)
    expect(inboxSocketTarget()).toEqual({ url: '/inbox', path: '/api/socket.io' })
    expect(mockIo).toHaveBeenCalledWith(
      '/inbox',
      expect.objectContaining({
        path: '/api/socket.io',
        transports: ['websocket'],
        withCredentials: true,
      }),
    )
    const options = (mockIo.mock.calls as any[])[0][1]
    const callback = vi.fn()
    options.auth(callback)
    await vi.waitFor(() => expect(callback).toHaveBeenCalledWith({ ticket: 'ticket-1' }))
    expect(mockApi.post).toHaveBeenCalledWith('/inbox/realtime-ticket')
    mockSocket.listeners.get('inbox.updated')?.({
      id: 'evt-1',
      type: 'inbox.updated',
      conversationId: 'c1',
      channel: 'WEBSITE',
    })
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'c1', channel: 'WEBSITE' }),
    )
    // Duplicate delivery ids are deduped.
    mockSocket.listeners.get('inbox.updated')?.({
      id: 'evt-1',
      type: 'inbox.updated',
      conversationId: 'c1',
      channel: 'WEBSITE',
    })
    expect(onEvent).toHaveBeenCalledTimes(1)
    unsubscribe()
    expect(mockSocket.disconnect).toHaveBeenCalled()
  })

  it('toggles website chat and starts connect intents', async () => {
    await inboxApi.enableWebsite()
    await inboxApi.disableWebsite()
    await inboxApi.connectIntent('MESSENGER')
    expect(mockApi.post).toHaveBeenCalledWith('/inbox/channels/website/enable')
    expect(mockApi.post).toHaveBeenCalledWith('/inbox/channels/website/disable')
    expect(mockApi.post).toHaveBeenCalledWith(
      '/inbox/channels/messenger/connect-intent',
      undefined,
    )
  })

  it('lists conversations with search, channel and status filters', async () => {
    await inboxApi.conversations({
      search: 'rahim',
      channel: 'WHATSAPP',
      status: 'OPEN',
    })
    expect(mockApi.get).toHaveBeenCalledWith('/inbox/conversations', {
      params: { search: 'rahim', channel: 'WHATSAPP', status: 'OPEN' },
    })
  })

  it('links entities, connects a selected entity, filters and bulks', async () => {
    mockApi.get.mockResolvedValue({ data: [{ id: 'e1', name: 'Page One' }] })
    await inboxApi.channelEntities('MESSENGER')
    expect(mockApi.get).toHaveBeenCalledWith('/inbox/channels/entities', {
      params: { channel: 'MESSENGER' },
    })
    await inboxApi.createChannelEntity({
      channel: 'WHATSAPP',
      name: 'Shop WA',
      phone: '+8801000000000',
    })
    expect(mockApi.post).toHaveBeenCalledWith('/inbox/channels/entities', {
      channel: 'WHATSAPP',
      name: 'Shop WA',
      phone: '+8801000000000',
    })
    await inboxApi.linkConnectionEntity('conn-1', 'e1')
    expect(mockApi.patch).toHaveBeenCalledWith(
      '/inbox/channels/connections/conn-1/entity',
      { salesChannelEntityId: 'e1' },
    )
    await inboxApi.connectIntent('MESSENGER', 'e1')
    expect(mockApi.post).toHaveBeenCalledWith(
      '/inbox/channels/messenger/connect-intent',
      { salesChannelEntityId: 'e1' },
    )
    mockApi.get.mockResolvedValue({ data: { items: [], total: 7 } })
    const page = await inboxApi.conversationsPage({
      salesChannelEntityId: 'e1',
      queue: 'waiting',
      assigned: 'me',
      tag: 'vip',
      sort: 'waiting',
    })
    expect(page.total).toBe(7)
    expect(mockApi.get).toHaveBeenCalledWith('/inbox/conversations', {
      params: {
        salesChannelEntityId: 'e1',
        queue: 'waiting',
        assigned: 'me',
        tag: 'vip',
        sort: 'waiting',
      },
    })
    await inboxApi.bulkConversations({
      ids: ['c1', 'c2'],
      action: 'markRead',
    })
    expect(mockApi.post).toHaveBeenCalledWith('/inbox/conversations/bulk', {
      ids: ['c1', 'c2'],
      action: 'markRead',
    })
  })

  it('normalises conversation summaries from an items envelope', async () => {
    mockApi.get.mockResolvedValue({
      data: {
        items: [
          {
            id: 'c1',
            channel: 'INSTAGRAM',
            status: 'OPEN',
            customerName: 'Ayesha',
            unreadCount: 2,
            tags: [{ name: 'vip' }],
          },
        ],
      },
    })
    const [conversation] = await inboxApi.conversations()
    expect(conversation.customerName).toBe('Ayesha')
    expect(conversation.unreadCount).toBe(2)
    expect(conversation.tags).toEqual(['vip'])
  })

  it('uploads chat media through the guarded staff endpoint and blocks media', async () => {
    mockApi.post.mockResolvedValue({
      data: {
        kind: 'voice',
        url: 'https://cdn.example.com/m/v.webm',
        filename: 'v.webm',
        size: 1200,
        mimeType: 'audio/webm',
        mediaId: 'media-9',
        durationSeconds: 45,
      },
    })
    const { uploadInboxMedia } = await import('./api')
    const attachment = await uploadInboxMedia('c1', new File(['x'], 'v.webm', { type: 'audio/webm' }), 45)
    expect(mockApi.post).toHaveBeenCalledWith(
      '/inbox/conversations/c1/upload',
      expect.any(FormData),
      expect.objectContaining({ timeout: 60_000 }),
    )
    expect(attachment).toEqual(
      expect.objectContaining({
        kind: 'voice',
        mediaId: 'media-9',
        durationSeconds: 45,
        status: 'ok',
      }),
    )
    mockApi.post.mockResolvedValue({
      data: {
        id: 'm1',
        body: '',
        direction: 'INBOUND',
        metadata: { attachment: { kind: 'voice', url: 'https://cdn.example.com/m/v.webm', status: 'blocked' } },
      },
    })
    await inboxApi.setMessageMediaStatus('c1', 'm1', 'blocked')
    expect(mockApi.post).toHaveBeenCalledWith(
      '/inbox/conversations/c1/messages/m1/media',
      { status: 'blocked' },
    )
  })

  it('patches status/assignee, sends messages and manages tags', async () => {
    await inboxApi.updateConversation('c1', { status: 'RESOLVED' })
    await inboxApi.updateConversation('c1', { assigneeId: null })
    await inboxApi.sendMessage('c1', 'Hello', 'reply')
    await inboxApi.sendMessage('c1', 'Check stock', 'note')
    await inboxApi.addTag('c1', 'vip')
    mockApi.get.mockResolvedValue({ data: [{ id: 't1', name: 'vip' }] })
    await inboxApi.removeTag('c1', 'vip')
    expect(mockApi.patch).toHaveBeenCalledWith('/inbox/conversations/c1', {
      status: 'RESOLVED',
    })
    expect(mockApi.patch).toHaveBeenCalledWith('/inbox/conversations/c1', {
      assignedToUserId: null,
    })
    expect(mockApi.post).toHaveBeenCalledWith(
      '/inbox/conversations/c1/messages',
      { body: 'Hello', direction: 'OUTBOUND' },
    )
    expect(mockApi.post).toHaveBeenCalledWith(
      '/inbox/conversations/c1/messages',
      { body: 'Check stock', direction: 'INTERNAL_NOTE' },
    )
    expect(mockApi.post).toHaveBeenCalledWith('/inbox/conversations/c1/tags', {
      name: 'vip',
    })
    expect(mockApi.delete).toHaveBeenCalledWith(
      '/inbox/conversations/c1/tags/t1',
    )
  })

  it('runs saved-reply and auto-reply CRUD', async () => {
    await inboxApi.savedReplies()
    await inboxApi.createSavedReply({ title: 'Hi', body: 'Hello' })
    await inboxApi.updateSavedReply('s1', { title: 'Hi', body: 'Hello!' })
    await inboxApi.deleteSavedReply('s1')
    await inboxApi.autoReplyRules()
    await inboxApi.createAutoReplyRule({
      name: 'Hours',
      body: 'Open 9-9',
      enabled: false,
    })
    await inboxApi.updateAutoReplyRule('r1', { enabled: true })
    await inboxApi.deleteAutoReplyRule('r1')
    expect(mockApi.get).toHaveBeenCalledWith('/inbox/saved-replies')
    expect(mockApi.post).toHaveBeenCalledWith('/inbox/saved-replies', {
      title: 'Hi',
      body: 'Hello',
    })
    expect(mockApi.patch).toHaveBeenCalledWith('/inbox/saved-replies/s1', {
      title: 'Hi',
      body: 'Hello!',
    })
    expect(mockApi.delete).toHaveBeenCalledWith('/inbox/saved-replies/s1')
    expect(mockApi.get).toHaveBeenCalledWith('/inbox/auto-reply-rules')
    expect(mockApi.post).toHaveBeenCalledWith('/inbox/auto-reply-rules', {
      name: 'Hours',
      replyBody: 'Open 9-9',
      isEnabled: false,
    })
    expect(mockApi.patch).toHaveBeenCalledWith('/inbox/auto-reply-rules/r1', {
      isEnabled: true,
    })
    expect(mockApi.delete).toHaveBeenCalledWith('/inbox/auto-reply-rules/r1')
  })
})

describe('rich message normalisation', () => {
  it('keeps quote, attachment, catalog and catalog-order on messages', async () => {
    mockApi.get.mockResolvedValue({
      data: {
        items: [
          {
            id: 'm2',
            body: 'See these',
            direction: 'OUTBOUND',
            replyToMessageId: 'm1',
            quoted: {
              messageId: 'm1',
              body: 'Do you have this?',
              direction: 'INBOUND',
              senderLabel: 'Customer',
            },
            metadata: {
              clientMessageId: 'c-1',
              attachment: { kind: 'image', url: 'https://cdn.example.com/p.jpg' },
              catalog: {
                products: [
                  {
                    productId: 'p1',
                    name: 'Panjabi',
                    price: 1200,
                    url: '/product/panjabi',
                    variants: [{ variantId: 'v1', variantName: 'Red / L', price: 1100 }],
                  },
                ],
              },
              catalogOrder: { orderId: 'o1', total: 2400, status: 'PLACED' },
            },
          },
          { id: 'm1', body: '', direction: 'INBOUND', metadata: { attachment: { kind: 'voice', url: 'https://cdn.example.com/v.webm' } } },
        ],
        nextCursor: null,
      },
    })
    const page = await inboxApi.messages('c1', {})
    const [catalogMsg, voiceMsg] = page.items
    expect(catalogMsg.quoted?.body).toBe('Do you have this?')
    expect(catalogMsg.attachment?.kind).toBe('image')
    expect(catalogMsg.catalog?.products[0].variants[0].variantName).toBe('Red / L')
    expect(catalogMsg.catalogOrder?.orderId).toBe('o1')
    expect(voiceMsg.body).toBe('')
    expect(voiceMsg.attachment?.kind).toBe('voice')
  })

  it('marks server FAILED messages failed and keeps lastError', async () => {
    mockApi.get.mockResolvedValue({
      data: {
        items: [
          {
            id: 'm9',
            body: 'Hello',
            direction: 'OUTBOUND',
            status: 'FAILED',
            lastError: 'Outside the 24-hour messaging window',
          },
          { id: 'm10', body: 'Hi', direction: 'OUTBOUND', status: 'SENT' },
        ],
        nextCursor: null,
      },
    })
    const page = await inboxApi.messages('c1', {})
    expect(page.items[0].failed).toBe(true)
    expect(page.items[0].lastError).toBe(
      'Outside the 24-hour messaging window',
    )
    expect(page.items[1].failed).toBeUndefined()
    expect(page.items[1].lastError).toBeNull()
  })

  it('keeps sender name/role on messages and response time on conversations', async () => {
    mockApi.get.mockResolvedValue({
      data: {
        items: [
          {
            id: 'c1',
            channel: 'WEBSITE',
            status: 'OPEN',
            customerName: 'Riaz',
            unreadCount: 0,
            responseTime: {
              count: 2,
              averageMs: 180_000,
              fastestMs: 60_000,
              slowestMs: 300_000,
              firstMs: 60_000,
              pendingMs: null,
            },
          },
        ],
      },
    })
    const [conversation] = await inboxApi.conversations()
    expect(conversation.responseTime).toEqual({
      count: 2,
      averageMs: 180_000,
      fastestMs: 60_000,
      slowestMs: 300_000,
      firstMs: 60_000,
      pendingMs: null,
    })
    mockApi.get.mockResolvedValue({
      data: {
        items: [
          {
            id: 'm9',
            body: 'On it',
            direction: 'OUTBOUND',
            senderUserId: 'u1',
            senderName: 'Ayesha Khan',
            senderRole: 'admin',
            replyToMessageId: 'm8',
            quoted: {
              messageId: 'm8',
              body: 'Where is my order?',
              direction: 'INBOUND',
              senderLabel: 'Riaz',
            },
          },
        ],
        nextCursor: null,
      },
    })
    const [message] = (await inboxApi.messages('c1', {})).items
    expect(message.senderName).toBe('Ayesha Khan')
    expect(message.senderRole).toBe('admin')
    expect(message.senderUserId).toBe('u1')
    expect(message.quoted?.senderLabel).toBe('Riaz')
  })

  it('normalises the glanceable customer panel from a conversation', async () => {
    mockApi.get.mockResolvedValue({
      data: {
        id: 'c1',
        channel: 'WEBSITE',
        status: 'OPEN',
        customerName: 'Riaz',
        customerPhone: '+8801601701567',
        customer: {
          name: 'Riaz',
          phone: '+8801601701567',
          email: 'riaz@example.com',
          address: 'Dhaka',
          totalOrders: 2,
          totalSpent: 2400,
          deliveredOrders: 1,
          returnedOrders: 0,
          totalConversations: 3,
          lastOrderAt: '2026-12-01T00:00:00Z',
          firstOrderAt: '2026-11-01T00:00:00Z',
        },
        messages: [],
      },
    })
    const detail = await inboxApi.conversation('c1')
    expect(detail.customer.totalOrders).toBe(2)
    expect(detail.customer.totalSpent).toBe(2400)
    expect(detail.customer.address).toBe('Dhaka')
    expect(detail.customer.totalConversations).toBe(3)
    expect(detail.customer.email).toBe('riaz@example.com')
  })

  it('carries the source entity identity on conversation summaries', async () => {
    mockApi.get.mockResolvedValue({
      data: {
        items: [
          {
            id: 'c1',
            channel: 'INSTAGRAM',
            status: 'OPEN',
            customerName: 'Ayesha',
            accountName: 'Instagram',
            salesChannelEntityName: 'Panjabi Club',
            salesChannelEntityUsername: 'panjabiclub',
          },
        ],
      },
    })
    const [conversation] = await inboxApi.conversations()
    expect(conversation.salesChannelEntityName).toBe('Panjabi Club')
    expect(conversation.salesChannelEntityUsername).toBe('panjabiclub')
  })
})

describe('one-click collect', () => {
  it('posts the collected value with its source message', async () => {
    mockApi.post.mockResolvedValue({ data: { ok: true, kind: 'email', value: 'a@b.com', duplicate: false } })
    const res = await inboxApi.collectFromMessage('c1', {
      kind: 'email',
      value: 'a@b.com',
      messageId: 'm1',
      sourceText: 'a@b.com',
    })
    expect(mockApi.post).toHaveBeenCalledWith('/inbox/conversations/c1/collect', {
      kind: 'email',
      value: 'a@b.com',
      messageId: 'm1',
      sourceText: 'a@b.com',
    })
    expect(res.duplicate).toBe(false)
  })
})

describe('reactions, edit/delete, typing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApi.get.mockResolvedValue({ data: [] })
    mockApi.post.mockResolvedValue({ data: {} })
    mockApi.patch.mockResolvedValue({ data: {} })
    mockApi.delete.mockResolvedValue({ data: {} })
  })

  it('posts a reaction, empty emoji removes, patches and deletes (website)', async () => {
    mockApi.post.mockResolvedValue({
      data: { reactions: [{ emoji: '❤️', actorType: 'staff', actorUserId: 'me' }] },
    })
    const reacted = await inboxApi.reactToMessage('c1', 'm1', '❤️')
    expect(mockApi.post).toHaveBeenCalledWith(
      '/inbox/conversations/c1/messages/m1/reactions',
      { emoji: '❤️' },
    )
    expect(reacted.reactions).toEqual([
      { emoji: '❤️', actorType: 'staff', actorUserId: 'me' },
    ])
    await inboxApi.reactToMessage('c1', 'm1', '')
    expect(mockApi.post).toHaveBeenCalledWith(
      '/inbox/conversations/c1/messages/m1/reactions',
      { emoji: '' },
    )
    expect(REACTION_EMOJIS).toEqual(['❤️', '👍', '😂', '😮', '😢', '🙏'])

    mockApi.patch.mockResolvedValue({
      data: { id: 'm1', body: 'Fixed', direction: 'OUTBOUND', editedAt: '2026-12-10T00:00:00Z' },
    })
    const edited = await inboxApi.editMessage('c1', 'm1', 'Fixed')
    expect(mockApi.patch).toHaveBeenCalledWith(
      '/inbox/conversations/c1/messages/m1',
      { body: 'Fixed' },
    )
    expect(edited.body).toBe('Fixed')
    expect(edited.editedAt).toBe('2026-12-10T00:00:00Z')

    mockApi.delete.mockResolvedValue({
      data: { id: 'm1', body: '', direction: 'OUTBOUND', deletedAt: '2026-12-10T01:00:00Z' },
    })
    const deleted = await inboxApi.deleteMessage('c1', 'm1')
    expect(mockApi.delete).toHaveBeenCalledWith(
      '/inbox/conversations/c1/messages/m1',
    )
    expect(deleted.deletedAt).toBe('2026-12-10T01:00:00Z')
  })

  it('posts typing and never rejects on failure', async () => {
    await inboxApi.typing('c1', true)
    expect(mockApi.post).toHaveBeenCalledWith(
      '/inbox/conversations/c1/typing',
      { typing: true },
    )
    mockApi.post.mockRejectedValue(new Error('down'))
    await expect(inboxApi.typing('c1', false)).resolves.toBeUndefined()
  })

  it('persists the saved-reply shortcut, including clearing it', async () => {
    await inboxApi.createSavedReply({ title: 'Delivery', body: '2 days', shortcut: 'delivery' })
    expect(mockApi.post).toHaveBeenCalledWith('/inbox/saved-replies', {
      title: 'Delivery',
      body: '2 days',
      shortcut: 'delivery',
    })
    await inboxApi.updateSavedReply('s1', { title: 'Delivery', body: '3 days', shortcut: '' })
    expect(mockApi.patch).toHaveBeenCalledWith('/inbox/saved-replies/s1', {
      title: 'Delivery',
      body: '3 days',
      shortcut: '',
    })
  })

  it('normalises reactions, edited/deleted, status and rich attachments', async () => {
    mockApi.get.mockResolvedValue({
      data: {
        items: [
          {
            id: 'm1', body: 'Hi', direction: 'OUTBOUND', status: 'DELIVERED',
            editedAt: '2026-12-10T00:00:00Z',
            reactions: [
              { emoji: '👍', actorType: 'customer', actorUserId: null },
              { emoji: '❤️', actorType: 'staff', actorUserId: 'me' },
            ],
            metadata: { attachment: { kind: 'file', url: '/uploads/a.pdf', name: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 2048 } },
          },
          { id: 'm2', body: '', direction: 'INBOUND', metadata: { attachment: { kind: 'location', location: { latitude: 23.81, longitude: 90.41, address: 'Dhaka' } } } },
          { id: 'm3', body: '', direction: 'INBOUND', metadata: { attachment: { kind: 'contact', contact: { name: 'Rahim', phone: '+8801000000000' } } } },
          { id: 'm4', body: '', direction: 'INBOUND', deletedAt: '2026-12-10T02:00:00Z', metadata: { attachment: { kind: 'sticker', url: '/uploads/s.webp' } } },
          { id: 'm5', body: '', direction: 'INBOUND', metadata: { attachment: { kind: 'contacts', contacts: [{ name: { formatted_name: 'Karim' }, phones: [{ wa_id: '8801000000001' }] }] } } },
          { id: 'm6', body: 'plain', direction: 'OUTBOUND', replyToMessageId: 'm1', metadata: { quoteDelivered: false, quoted: { messageId: 'm1', body: 'Hi' } } },
        ],
        nextCursor: null,
        readThrough: '2026-12-10T03:00:00Z',
        customerReadThroughAt: '2026-12-10T03:00:00Z',
        staffReadThroughAt: '2026-12-10T04:00:00Z',
      },
    })
    const page = await inboxApi.messages('c1', {})
    expect(page.items[0].reactions).toHaveLength(2)
    expect(page.items[0].editedAt).toBe('2026-12-10T00:00:00Z')
    expect(page.items[0].status).toBe('DELIVERED')
    expect(page.items[0].attachment).toMatchObject({ kind: 'file', name: 'a.pdf' })
    expect(page.items[1].attachment).toMatchObject({ kind: 'location', latitude: 23.81, longitude: 90.41, address: 'Dhaka' })
    expect(page.items[2].attachment).toMatchObject({ kind: 'contact', contactName: 'Rahim', contactPhone: '+8801000000000' })
    expect(page.items[3].attachment?.kind).toBe('sticker')
    expect(page.items[3].deletedAt).toBe('2026-12-10T02:00:00Z')
    expect(page.items[5].quoted).toBeNull()
    // Legacy WA 'contacts' rows normalise to 'contact' with card fields.
    expect(page.items[4].attachment).toMatchObject({ kind: 'contact', contactName: 'Karim', contactPhone: '8801000000001' })
    expect(page.readThrough).toBe('2026-12-10T03:00:00Z')
    expect(page.staffReadThroughAt).toBe('2026-12-10T04:00:00Z')
  })

  it('restores readThrough on conversations and labels delivery per message', async () => {
    mockApi.get.mockResolvedValue({
      data: { items: [{ id: 'c1', channel: 'WEBSITE', status: 'OPEN', customerName: 'V', unreadCount: 0, readThrough: 'm2' }] },
    })
    const [conversation] = await inboxApi.conversations()
    expect(conversation.readThrough).toBe('m2')
    const base = { id: 'm', body: 'x', kind: 'reply' }
    expect(messageStatusLabel({ ...base, status: 'SENT' })).toBe('Sent')
    expect(messageStatusLabel({ ...base, status: 'DELIVERED' })).toBe('Delivered')
    expect(messageStatusLabel({ ...base, status: 'DELIVERED' }, true)).toBe('Seen')
    expect(messageStatusLabel({ ...base, status: 'SEEN' })).toBe('Seen')
    expect(messageStatusLabel({ ...base, status: 'READ' })).toBe('Seen')
    expect(messageStatusLabel({ ...base, pending: true })).toBe('Sending…')
    // QUEUED is not Sent (Boss 2026-12-16 false-Sent failure)
    expect(messageStatusLabel({ ...base, status: 'QUEUED' })).toBe('Sending…')
    expect(messageStatusLabel({ ...base, status: '' })).toBe('Sending…')
    expect(messageStatusLabel({ ...base, kind: 'inbound', status: 'SEEN' })).toBeNull()
  })

  it('status update replaces the same id in place: Sending… -> Sent/Seen/Failed', () => {
    // Boss 2026-12-16: image arrived in Messenger, thread kept
    // showing Sending… — the QUEUED copy shadowed the SENT row.
    const queued = {
      id: 'm1',
      body: '',
      kind: 'reply',
      status: 'QUEUED',
      clientMessageId: 'c1',
      attachment: { kind: 'image', url: '/api/files?key=x' },
    }
    const sent = applyInboxMessage([queued], {
      ...queued,
      status: 'SENT',
      attachment: null,
    })
    expect(sent).toHaveLength(1)
    expect(messageStatusLabel(sent[0])).toBe('Sent')
    // Thinner realtime copy must not drop the attachment.
    expect(sent[0].attachment?.url).toBe('/api/files?key=x')

    const read = applyInboxMessage(sent, { ...queued, status: 'READ' })
    expect(messageStatusLabel(read[0])).toBe('Seen')

    // A stale QUEUED copy arriving later never downgrades Seen.
    const stale = applyInboxMessage(read, queued)
    expect(messageStatusLabel(stale[0])).toBe('Seen')

    const failed = applyInboxMessage([queued], {
      ...queued,
      status: 'FAILED',
      failed: true,
      lastError: '(#100) robots.txt',
    })
    expect(messageStatusLabel(failed[0])).toBe('Failed')
    expect(failed[0].lastError).toBe('(#100) robots.txt')

    // Optimistic row is acknowledged away; new rows append.
    const optimistic = {
      id: 'optimistic:c1',
      body: '',
      kind: 'reply',
      pending: true,
      clientMessageId: 'c1',
    }
    expect(applyInboxMessage([optimistic], queued)).toEqual([queued])
    expect(
      applyInboxMessage([queued], { id: 'm2', body: 'hi', kind: 'inbound' }),
    ).toHaveLength(2)
  })

  it('dedupeInboxMessages keeps the furthest-along copy of each row', () => {
    const queued = { id: 'm1', body: '', kind: 'reply', status: 'QUEUED' }
    const sent = { ...queued, status: 'SENT' }
    // resumed (stale QUEUED) listed after the refetched SENT row —
    // the exact live ordering that stuck on Sending….
    const merged = dedupeInboxMessages([sent, queued])
    expect(merged).toHaveLength(1)
    expect(messageStatusLabel(merged[0])).toBe('Sent')
    expect(dedupeInboxMessages([queued, sent])[0].status).toBe('SENT')
  })

  it('echo duplicate image collapses to one staff bubble (Boss IG 19:35)', () => {
    const staff = {
      id: 'm-staff', body: '[image]', kind: 'reply', status: 'SENT',
      clientMessageId: 'c1', senderName: 'Staff',
      externalMessageId: 'mid.send',
      createdAt: '2026-12-16T13:32:00.000Z',
      attachment: { kind: 'image', url: '/api/files?key=x' },
    }
    const echo = {
      id: 'm-echo', body: '', kind: 'reply', status: 'SENT',
      senderName: 'ZAMMAM', externalMessageId: 'mid.echo',
      createdAt: '2026-12-16T13:32:04.000Z',
      attachment: { kind: 'image', url: 'https://cdn.example/x.jpg' },
    }
    for (const rows of [[staff, echo], [echo, staff]]) {
      const merged = dedupeInboxMessages(rows)
      expect(merged).toHaveLength(1)
      expect(merged[0].id).toBe('m-staff')
      expect(merged[0].attachment?.url).toBe('/api/files?key=x')
      expect(messageStatusLabel(merged[0])).toBe('Sent')
    }
    expect(applyInboxMessage([staff], echo)).toHaveLength(1)
    // Two real staff sends of the same image never collapse.
    const second = { ...staff, id: 'm2', clientMessageId: 'c2' }
    expect(dedupeInboxMessages([staff, second])).toHaveLength(2)
  })

  it('transient Failed never sticks over success evidence (Boss 18:20)', () => {
    // Reconnect text delivered, admin showed Failed, reload Sent:
    // the ack-error Failed copy must yield to the real SENT row in
    // either arrival order.
    const failed = {
      id: 'm1',
      body: 'Reconnect test',
      kind: 'reply',
      status: 'FAILED',
      failed: true,
      lastError: 'Could not send the reply.',
      clientMessageId: 'c1',
      updatedAt: '2026-12-16T12:20:00.000Z',
    }
    const sent = {
      ...failed,
      status: 'SENT',
      failed: undefined,
      lastError: null,
      externalMessageId: 'mid.123',
      updatedAt: '2026-12-16T12:20:01.000Z',
    }
    const healed = applyInboxMessage([failed], sent)
    expect(messageStatusLabel(healed[0])).toBe('Sent')
    expect(healed[0].failed).toBeUndefined()
    expect(healed[0].lastError).toBeNull()
    expect(healed[0].externalMessageId).toBe('mid.123')

    // A stale Failed arriving after Sent must not downgrade it.
    const staleFailed = applyInboxMessage([sent], failed)
    expect(messageStatusLabel(staleFailed[0])).toBe('Sent')
    expect(staleFailed[0].failed).toBeUndefined()

    // Provider id alone is success evidence, even on a lagging copy.
    const providerOnly = applyInboxMessage([failed], {
      ...failed,
      status: 'QUEUED',
      failed: undefined,
      externalMessageId: 'mid.124',
    })
    expect(messageStatusLabel(providerOnly[0])).toBe('Sent')

    // Seen also overrides Failed; label alone agrees.
    expect(
      messageStatusLabel({ ...failed, status: 'READ' }),
    ).toBe('Seen')
    expect(
      messageStatusLabel({ ...failed, externalMessageId: 'mid.125' }),
    ).toBe('Sent')
  })

  it('true Failed stays Failed with exact error; newer QUEUED retry wins', () => {
    const queued = {
      id: 'm1',
      body: 'hi',
      kind: 'reply',
      status: 'QUEUED',
      clientMessageId: 'c1',
      updatedAt: '2026-12-16T12:20:00.000Z',
    }
    const failed = {
      ...queued,
      status: 'FAILED',
      failed: true,
      lastError: '(#100) Unsupported request - method type: post',
      updatedAt: '2026-12-16T12:20:05.000Z',
    }
    const trulyFailed = applyInboxMessage([queued], failed)
    expect(messageStatusLabel(trulyFailed[0])).toBe('Failed')
    expect(trulyFailed[0].lastError).toBe(
      '(#100) Unsupported request - method type: post',
    )
    // Stale QUEUED copy must not resurrect Sending… over true Failed.
    const staleQueued = applyInboxMessage(trulyFailed, queued)
    expect(messageStatusLabel(staleQueued[0])).toBe('Failed')
    expect(staleQueued[0].lastError).toBe(
      '(#100) Unsupported request - method type: post',
    )

    // A newer QUEUED copy means a retry re-queued after the failure.
    const requeued = applyInboxMessage([failed], {
      ...queued,
      updatedAt: '2026-12-16T12:21:00.000Z',
    })
    expect(messageStatusLabel(requeued[0])).toBe('Sending…')
    expect(requeued[0].failed).toBeUndefined()
  })

  it('previewLabel maps provider placeholders and upload reports progress', async () => {
    expect(previewLabel('[image]')).toBe('Photo')
    expect(previewLabel('[video]')).toBe('Video')
    expect(previewLabel('hello')).toBe('hello')
    expect(previewLabel(undefined)).toBeUndefined()
    // Small / non-resizable files pass through untouched
    const small = new File(['x'], 'a.jpg', { type: 'image/jpeg' })
    await expect(prepareChatImage(small)).resolves.toBe(small)
    const gif = new File(['x'.repeat(900_000)], 'a.gif', { type: 'image/gif' })
    await expect(prepareChatImage(gif)).resolves.toBe(gif)
    mockApi.post.mockImplementation(async (_url: string, _fd: unknown, cfg: any) => {
      cfg.onUploadProgress({ loaded: 50, total: 100 })
      return { data: { kind: 'image', url: '/api/files?key=x', filename: 'a.jpg', size: 10, mimeType: 'image/jpeg' } }
    })
    const pcts: number[] = []
    const att = await uploadInboxMedia('c1', small, null, { onProgress: (p) => pcts.push(p) })
    expect(pcts).toEqual([50])
    expect(att.url).toBe('/api/files?key=x')
    const cfg = mockApi.post.mock.calls.at(-1)?.[2]
    expect(cfg.timeout).toBe(60_000)
  })

  it('subscribes reaction/message-updated/viewer events and passes from/by/readThrough', () => {
    const onEvent = vi.fn()
    const unsubscribe = subscribeInboxEvents(onEvent)
    for (const name of [
      'inbox.reaction',
      'inbox.message-updated',
      'inbox.viewer-request',
      'inbox.viewer-evicted',
      'inbox.read',
    ]) {
      expect(mockSocket.listeners.has(name)).toBe(true)
    }
    mockSocket.listeners.get('inbox.viewer-request')?.({
      id: 'evt-viewer-req', type: 'inbox.viewer-request', conversationId: 'c1',
      from: { userId: 'u2', name: 'Ben' },
    })
    mockSocket.listeners.get('inbox.viewer-evicted')?.({
      id: 'evt-viewer-evict', type: 'inbox.viewer-evicted', conversationId: 'c1',
      by: { userId: 'u2', name: 'Ben' },
    })
    mockSocket.listeners.get('inbox.reaction')?.({
      id: 'evt-reaction', type: 'inbox.reaction', conversationId: 'c1', messageId: 'm1',
      reactions: [{ emoji: '😂', actorType: 'customer', actorUserId: null }],
    })
    mockSocket.listeners.get('inbox.message-updated')?.({
      id: 'evt-updated', type: 'inbox.message-updated', conversationId: 'c1', messageId: 'm1',
      body: 'Fixed', editedAt: '2026-12-10T00:00:00Z',
    })
    mockSocket.listeners.get('inbox.read')?.({
      id: 'evt-read', type: 'inbox.read', conversationId: 'c1', actor: 'visitor', readThrough: 'm9',
    })
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ from: { userId: 'u2', name: 'Ben' } }))
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ by: { userId: 'u2', name: 'Ben' } }))
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'm1',
      reactions: [{ emoji: '😂', actorType: 'customer', actorUserId: null }],
    }))
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'm1', body: 'Fixed' }))
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ readThrough: 'm9' }))
    unsubscribe()
  })

  it('keeps the quote on attachment and catalog sends', async () => {
    getInboxSocket()
    const emitWithAck = vi.fn().mockResolvedValue({
      ok: true,
      message: { id: 'm9', body: '', direction: 'OUTBOUND', replyToMessageId: 'm1' },
    })
    mockSocket.timeout.mockReturnValue({ emitWithAck } as never)
    await sendInboxMessageRealtime({
      conversationId: 'c1', body: '', kind: 'reply', clientMessageId: 'cm1',
      replyToMessageId: 'm1',
      attachment: { kind: 'file', url: '/uploads/a.pdf', name: 'a.pdf' },
    })
    expect(emitWithAck).toHaveBeenCalledWith('message:send', expect.objectContaining({
      replyToMessageId: 'm1',
      attachment: expect.objectContaining({ kind: 'file' }),
    }))
    await sendInboxMessageRealtime({
      conversationId: 'c1', body: '', kind: 'reply', clientMessageId: 'cm2',
      replyToMessageId: 'm1', catalogProductIds: ['p1'],
    })
    expect(emitWithAck).toHaveBeenCalledWith('message:send', expect.objectContaining({
      replyToMessageId: 'm1',
      catalogProductIds: ['p1'],
    }))
  })

  it('falls back to HTTP on ANY socket ack error, same clientMessageId', async () => {
    // Live bug 2026-12-15: a 'forbidden'/entitlement ack error was
    // rethrown with no HTTP attempt, so no POST reached tenant-api.
    getInboxSocket()
    const emitWithAck = vi.fn().mockResolvedValue({ ok: false, error: 'forbidden' })
    mockSocket.timeout.mockReturnValue({ emitWithAck } as never)
    mockApi.post.mockResolvedValue({
      data: { id: 'm10', body: 'hi', direction: 'OUTBOUND' },
    })
    const message = await sendInboxMessageRealtime({
      conversationId: 'c1', body: 'hi', kind: 'reply', clientMessageId: 'cm3',
    })
    expect(message.id).toBe('m10')
    expect(mockApi.post).toHaveBeenCalledWith(
      '/inbox/conversations/c1/messages',
      expect.objectContaining({ body: 'hi', clientMessageId: 'cm3' }),
    )
  })
})

describe('cycle-8 counts, sort, empty rows, identity fallback', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('overview is the single count source: missing channel = 0, total derived', async () => {
    mockApi.get.mockResolvedValue({
      data: { byChannel: { WEBSITE: 3, whatsapp: 1 } },
    })
    const overview = await inboxApi.overview()
    expect(overviewChannelCount(overview, 'WEBSITE')).toBe(3)
    expect(overviewChannelCount(overview, 'WHATSAPP')).toBe(1)
    expect(overviewChannelCount(overview, 'TIKTOK')).toBe(0)
    expect(overviewTotal(overview)).toBe(4)
    expect(overviewChannelCount(undefined, 'TIKTOK')).toBeUndefined()
  })

  it('sortConversations: newest is chronological, oldest reversed', () => {
    const rows = [
      { id: 'a', lastMessageAt: '2026-12-01T10:00:00Z' },
      { id: 'b', lastMessageAt: '2026-12-03T10:00:00Z' },
      { id: 'c', lastMessageAt: '2026-12-02T10:00:00Z' },
    ] as never[]
    expect(sortConversations(rows, 'newest').map((r: any) => r.id)).toEqual(['b', 'c', 'a'])
    expect(sortConversations(rows, 'oldest').map((r: any) => r.id)).toEqual(['a', 'c', 'b'])
  })

  it('empty message rows are detected; failed rows kept for their label', () => {
    expect(isEmptyInboxMessage({ id: '1', body: '', kind: 'reply' })).toBe(true)
    expect(isEmptyInboxMessage({ id: '2', body: '', kind: 'reply', failed: true })).toBe(false)
    expect(isEmptyInboxMessage({ id: '3', body: 'hi', kind: 'reply' })).toBe(false)
    expect(isEmptyInboxMessage({ id: '4', body: '', kind: 'inbound', attachment: { kind: 'image', url: 'x' } })).toBe(false)
  })

  it('generic Customer falls back to phone, then handle', async () => {
    mockApi.get.mockResolvedValue({
      data: { items: [
        { id: 'c1', channel: 'WHATSAPP', customerName: 'Customer', customerPhone: '01712345678', unreadCount: 0 },
        { id: 'c2', channel: 'INSTAGRAM', customerName: 'Customer', customerUsername: 'ayesha.shop', unreadCount: 0 },
        { id: 'c3', channel: 'WEBSITE', customerName: 'Rahim', customerPhone: '01700000000', unreadCount: 0 },
      ] },
    })
    const rows = await inboxApi.conversations()
    expect(rows.map((r) => r.customerName)).toEqual(['01712345678', '@ayesha.shop', 'Rahim'])
  })

  it('conversationsPage always sends sort, including newest', async () => {
    mockApi.get.mockResolvedValue({ data: { items: [], total: 0 } })
    await inboxApi.conversationsPage({ sort: 'newest' })
    expect(mockApi.get).toHaveBeenCalledWith('/inbox/conversations', {
      params: { sort: 'newest' },
    })
  })
})

describe('customer identity (one customer, many accounts)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('panel data carries profile, report and every linked account', async () => {
    mockApi.get.mockResolvedValue({
      data: {
        id: 'conv-msgr-1',
        channel: 'MESSENGER',
        customerName: 'Rahim',
        customerId: 'cust-1',
        customerSummary: {
          customerId: 'cust-1',
          linked: true,
          matchedBy: 'linked',
          customer: {
            id: 'cust-1',
            name: 'Rahim Uddin',
            phone: '+8801712345678',
            phones: ['+8801712345678', '+8801812345678'],
          },
          totalOrders: 4,
          deliveredOrders: 3,
          totalSpent: 5200,
          totalConversations: 3,
          recentOrders: [],
          accounts: [
            {
              conversationId: 'conv-msgr-1',
              channel: 'MESSENGER',
              customerName: 'Rahim',
              linked: true,
              isCurrent: true,
            },
            {
              conversationId: 'conv-msgr-2',
              channel: 'MESSENGER',
              customerName: 'Rahim U.',
              linked: true,
              isCurrent: false,
            },
            {
              conversationId: 'conv-wa-1',
              channel: 'WHATSAPP',
              customerPhone: '+8801712345678',
              linked: true,
              isCurrent: false,
            },
          ],
        },
      },
    })
    const detail = await inboxApi.conversation('conv-msgr-1')
    // Canonical profile wins over this account's display name.
    expect(detail.customer.name).toBe('Rahim Uddin')
    expect(detail.customer.customerId).toBe('cust-1')
    expect(detail.customer.linked).toBe(true)
    expect(detail.customer.totalOrders).toBe(4)
    expect(detail.customer.accounts).toHaveLength(3)
    // Two Messenger accounts stay separate conversations.
    expect(
      detail.customer.accounts?.filter((a) => a.channel === 'MESSENGER'),
    ).toHaveLength(2)
    expect(detail.customer.accounts?.[0].isCurrent).toBe(true)
  })
})
