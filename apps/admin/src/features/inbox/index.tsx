import { useDeferredValue, useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { MessagesSquare, Search } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import {
  CHANNEL_LABELS,
  CONVERSATION_STATUSES,
  INBOX_CHANNELS,
  inboxApi,
  subscribeInboxEvents,
} from './api'
import {
  ChannelBadge,
  InboxErrorState,
  InboxGate,
  InboxShell,
  relativeTime,
} from './shared'
import { ThreadView } from './thread-view'

const selectClass =
  'h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50'

function ConversationList({
  selectedId,
  onSelect,
}: {
  selectedId: string | null
  onSelect: (id: string) => void
}) {
  const [search, setSearch] = useState('')
  const [channel, setChannel] = useState('')
  const [status, setStatus] = useState('')
  const deferredSearch = useDeferredValue(search.trim())

  const overviewQuery = useQuery({
    queryKey: ['inbox-overview'],
    queryFn: inboxApi.overview,
    staleTime: 30_000,
  })
  const conversationsQuery = useQuery({
    queryKey: ['inbox-conversations', deferredSearch, channel, status],
    queryFn: () =>
      inboxApi.conversations({
        search: deferredSearch || undefined,
        channel: channel || undefined,
        status: status || undefined,
      }),
    staleTime: 15_000,
  })

  const overview = overviewQuery.data
  const conversations = conversationsQuery.data ?? []
  const hasFilters = Boolean(deferredSearch || channel || status)

  return (
    <div className='flex min-h-0 w-full flex-col md:w-80 md:shrink-0 md:border-r lg:w-96'>
      <div className='shrink-0 border-b px-3 py-2'>
        <div className='flex items-center gap-2'>
          <h2 className='text-sm font-semibold'>Conversations</h2>
          {overview?.unreadCount !== undefined && overview.unreadCount > 0 && (
            <span className='rounded-full bg-primary px-1.5 py-px text-[10px] font-semibold text-primary-foreground'>
              {overview.unreadCount} unread
            </span>
          )}
          {overview?.openCount !== undefined && (
            <span className='text-[11px] text-muted-foreground'>
              {overview.openCount} open
            </span>
          )}
        </div>
        <div className='relative mt-2'>
          <Search
            className='pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground'
            aria-hidden
          />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder='Search name, phone, message…'
            aria-label='Search conversations'
            className='h-8 pl-7 text-sm'
          />
        </div>
        <div className='mt-2 flex gap-2'>
          <select
            aria-label='Filter by channel'
            className={selectClass}
            value={channel}
            onChange={(e) => setChannel(e.target.value)}
          >
            <option value=''>All channels</option>
            {INBOX_CHANNELS.map((c) => (
              <option key={c} value={c}>
                {CHANNEL_LABELS[c]}
              </option>
            ))}
          </select>
          <select
            aria-label='Filter by status'
            className={selectClass}
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value=''>All statuses</option>
            {CONVERSATION_STATUSES.map((s) => (
              <option key={s} value={s}>
                {s.charAt(0) + s.slice(1).toLowerCase()}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className='min-h-0 flex-1 overflow-y-auto'>
        {conversationsQuery.isPending ? (
          <p className='p-4 text-sm text-muted-foreground' role='status'>
            Loading conversations…
          </p>
        ) : conversationsQuery.isError ? (
          <InboxErrorState
            error={conversationsQuery.error}
            onRetry={() => conversationsQuery.refetch()}
          />
        ) : conversations.length === 0 ? (
          <div className='flex flex-col items-center gap-2 p-6 text-center'>
            <MessagesSquare
              className='size-6 text-muted-foreground'
              aria-hidden
            />
            {hasFilters ? (
              <p className='text-sm text-muted-foreground'>
                No conversations match these filters.
              </p>
            ) : (
              <>
                <p className='text-sm font-medium'>No conversations yet</p>
                <p className='text-sm text-muted-foreground'>
                  Connect a channel and customer messages will appear here.
                </p>
                <Link
                  to='/inbox/channels'
                  className='text-sm font-medium text-primary-ink hover:underline'
                >
                  Set up channels
                </Link>
              </>
            )}
          </div>
        ) : (
          <ul className='flex flex-col'>
            {conversations.map((conversation) => (
              <li key={conversation.id}>
                <button
                  type='button'
                  onClick={() => onSelect(conversation.id)}
                  aria-current={selectedId === conversation.id || undefined}
                  className={cn(
                    'flex w-full flex-col gap-0.5 border-b px-3 py-2 text-left hover:bg-muted/60',
                    selectedId === conversation.id && 'bg-primary-soft/60',
                  )}
                >
                  <span className='flex items-center gap-2'>
                    <span
                      className={cn(
                        'min-w-0 flex-1 truncate text-sm',
                        conversation.unreadCount > 0
                          ? 'font-semibold'
                          : 'font-medium',
                      )}
                    >
                      {conversation.customerName}
                    </span>
                    {conversation.unreadCount > 0 && (
                      <span className='shrink-0 rounded-full bg-primary px-1.5 py-px text-[10px] font-semibold text-primary-foreground'>
                        {conversation.unreadCount}
                      </span>
                    )}
                    <span className='shrink-0 text-[11px] text-muted-foreground'>
                      {relativeTime(conversation.lastMessageAt)}
                    </span>
                  </span>
                  {conversation.lastMessagePreview && (
                    <span className='line-clamp-1 text-xs text-muted-foreground'>
                      {conversation.lastMessagePreview}
                    </span>
                  )}
                  <span className='flex flex-wrap items-center gap-1.5'>
                    <ChannelBadge channel={conversation.channel} />
                    <span className='text-[10px] font-medium tracking-wide text-muted-foreground uppercase'>
                      {conversation.status}
                    </span>
                    {conversation.assigneeName && (
                      <span className='truncate text-[11px] text-muted-foreground'>
                        {conversation.assigneeName}
                      </span>
                    )}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

function ThreadPane({
  conversationId,
  onBack,
}: {
  conversationId: string
  onBack: () => void
}) {
  const query = useQuery({
    queryKey: ['inbox-conversation', conversationId],
    queryFn: () => inboxApi.conversation(conversationId),
    staleTime: 10_000,
  })

  if (query.isPending) {
    return (
      <p className='flex-1 p-4 text-sm text-muted-foreground' role='status'>
        Loading conversation…
      </p>
    )
  }
  if (query.isError) {
    return (
      <InboxErrorState error={query.error} onRetry={() => query.refetch()} />
    )
  }
  return (
    <ThreadView
      key={conversationId}
      conversation={query.data}
      onBack={onBack}
    />
  )
}

/**
 * Unified Inbox workspace: conversation list + thread + customer panel.
 * On small screens the list and thread take turns (list → thread with a
 * back button); the customer panel collapses behind a toggle below xl.
 */
export function InboxWorkspace() {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const queryClient = useQueryClient()

  // Realtime: an inbox.updated event refreshes the list, overview and
  // the affected thread. The subscription degrades silently when the
  // stream is unavailable (see subscribeInboxEvents).
  useEffect(
    () =>
      subscribeInboxEvents((event) => {
        queryClient.invalidateQueries({ queryKey: ['inbox-conversations'] })
        queryClient.invalidateQueries({ queryKey: ['inbox-overview'] })
        queryClient.invalidateQueries({
          queryKey: event.conversationId
            ? ['inbox-conversation', event.conversationId]
            : ['inbox-conversation'],
        })
      }),
    [queryClient],
  )

  return (
    <InboxShell title='Inbox' flush>
      <InboxGate>
        <div className='flex min-h-0 flex-1'>
          <div
            className={cn(
              'min-h-0 w-full md:w-auto',
              selectedId ? 'hidden md:flex' : 'flex',
            )}
          >
            <ConversationList
              selectedId={selectedId}
              onSelect={setSelectedId}
            />
          </div>
          <div
            className={cn(
              'min-h-0 min-w-0 flex-1',
              selectedId ? 'flex' : 'hidden md:flex',
            )}
          >
            {selectedId ? (
              <ThreadPane
                conversationId={selectedId}
                onBack={() => setSelectedId(null)}
              />
            ) : (
              <div className='flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center'>
                <MessagesSquare
                  className='size-6 text-muted-foreground'
                  aria-hidden
                />
                <p className='text-sm text-muted-foreground'>
                  Select a conversation to read and reply.
                </p>
              </div>
            )}
          </div>
        </div>
      </InboxGate>
    </InboxShell>
  )
}
