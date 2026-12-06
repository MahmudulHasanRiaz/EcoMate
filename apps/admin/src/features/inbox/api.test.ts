import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockApi = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}))

vi.mock('@/lib/api-client', () => ({ apiClient: mockApi }))

import { INBOX_CHANNELS, inboxApi } from './api'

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
    expect(mockApi.get).toHaveBeenCalledWith('/inbox/staff-performance')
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

  it('toggles website chat and starts connect intents', async () => {
    await inboxApi.enableWebsite()
    await inboxApi.disableWebsite()
    await inboxApi.connectIntent('MESSENGER')
    expect(mockApi.post).toHaveBeenCalledWith('/inbox/channels/website/enable')
    expect(mockApi.post).toHaveBeenCalledWith('/inbox/channels/website/disable')
    expect(mockApi.post).toHaveBeenCalledWith(
      '/inbox/channels/messenger/connect-intent',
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
