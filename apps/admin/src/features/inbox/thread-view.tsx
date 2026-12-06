import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowLeft,
  Bookmark,
  MoreVertical,
  Send,
  StickyNote,
  UserRound,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { Textarea } from '@/components/ui/textarea'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import {
  CONVERSATION_STATUSES,
  emitInboxRead,
  emitInboxTyping,
  inboxApi,
  joinInboxConversation,
  leaveInboxConversation,
  sendInboxMessageRealtime,
  subscribeInboxEvents,
  type ConversationDetail,
  type InboxMessage,
} from './api'
import { CreateOrderDialog } from './create-order-dialog'
import { CustomerPanel } from './customer-panel'
import { useAuthStore } from '@/stores/auth-store'
import { ChannelBadge, relativeTime } from './shared'

const selectClass =
  'h-8 min-w-0 rounded-md border border-input bg-background px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50'

function useInvalidateConversation(id: string) {
  const queryClient = useQueryClient()
  return () => {
    queryClient.invalidateQueries({ queryKey: ['inbox-conversation', id] })
    queryClient.invalidateQueries({ queryKey: ['inbox-conversations'] })
    queryClient.invalidateQueries({ queryKey: ['inbox-overview'] })
  }
}

export function ThreadView({
  conversation,
  onBack,
}: {
  conversation: ConversationDetail
  onBack: () => void
}) {
  const invalidate = useInvalidateConversation(conversation.id)
  const [draft, setDraft] = useState('')
  const [kind, setKind] = useState<'reply' | 'note'>('reply')
  const [tagDraft, setTagDraft] = useState('')
  const [showCustomer, setShowCustomer] = useState(false)
  // Older pages fetched via the cursor endpoint, oldest-first.
  // nextCursor: undefined = not fetched yet, null = no older page.
  const [olderMessages, setOlderMessages] = useState<InboxMessage[]>([])
  const [optimistic, setOptimistic] = useState<InboxMessage[]>([])
  const [resumed, setResumed] = useState<InboxMessage[]>([])
  const [visitorTyping, setVisitorTyping] = useState(false)
  const [presence, setPresence] = useState<{ admins: number; visitors: number } | null>(null)
  const [seenByVisitor, setSeenByVisitor] = useState(false)
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastTypingEmit = useRef(0)
  const [nextCursor, setNextCursor] = useState<string | null | undefined>(
    undefined,
  )
  const scrollRef = useRef<HTMLDivElement>(null)
  const scrollAdjustRef = useRef<number | null>(null)

  const staffQuery = useQuery({
    queryKey: ['inbox-staff-candidates'],
    queryFn: inboxApi.staffCandidates,
    staleTime: 60_000,
  })
  const savedRepliesQuery = useQuery({
    queryKey: ['inbox-saved-replies'],
    queryFn: inboxApi.savedReplies,
    staleTime: 60_000,
  })

  useEffect(() => {
    if (conversation.unreadCount > 0) {
      inboxApi.markRead(conversation.id).catch(() => {})
    }
    // Only on opening a thread, not on every unread-count change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation.id])

  useEffect(() => {
    const last = conversation.messages[conversation.messages.length - 1]
    const cursor = last?.createdAt ? `${last.createdAt}|${last.id}` : undefined
    let cancelled = false
    joinInboxConversation(conversation.id, cursor).then((missed) => {
      if (!cancelled && missed.length) setResumed(missed)
    })
    emitInboxRead(conversation.id)
    const unsubscribe = subscribeInboxEvents((event) => {
      if (event.conversationId !== conversation.id) return
      if (event.type === 'inbox.typing' && event.actor === 'visitor') {
        setVisitorTyping(Boolean(event.typing))
        if (typingTimer.current) clearTimeout(typingTimer.current)
        if (event.typing) {
          typingTimer.current = setTimeout(() => setVisitorTyping(false), 4000)
        }
      }
      if (event.type === 'inbox.presence' && event.presence) setPresence(event.presence)
      if (event.type === 'inbox.read' && event.actor === 'visitor') setSeenByVisitor(true)
      if (event.type === 'inbox.message' && event.message?.kind === 'inbound') {
        emitInboxRead(conversation.id)
      }
    })
    return () => {
      cancelled = true
      unsubscribe()
      leaveInboxConversation()
      if (typingTimer.current) clearTimeout(typingTimer.current)
    }
    // Join once per thread; cursor is the snapshot at open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation.id])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (scrollAdjustRef.current !== null) {
      // Older messages were prepended: keep the reading position.
      el.scrollTop += el.scrollHeight - scrollAdjustRef.current
      scrollAdjustRef.current = null
      return
    }
    el.scrollTop = el.scrollHeight
  }, [conversation.id, conversation.messages.length, olderMessages.length, optimistic.length, resumed.length, visitorTyping])

  const loadOlderMutation = useMutation({
    mutationFn: () =>
      inboxApi.messages(conversation.id, {
        cursor: nextCursor ?? undefined,
        limit: 50,
      }),
    onSuccess: (page) => {
      const el = scrollRef.current
      scrollAdjustRef.current = el ? el.scrollHeight : null
      setNextCursor(page.nextCursor)
      // Page is newest-first; store oldest-first, deduped against
      // everything already shown (the first page overlaps the
      // thread's initial load).
      const known = new Set([
        ...conversation.messages.map((m) => m.id),
        ...olderMessages.map((m) => m.id),
      ])
      const fresh = [...page.items]
        .reverse()
        .filter((m) => m.id && !known.has(m.id))
      if (fresh.length > 0) {
        setOlderMessages((current) => [...fresh, ...current])
      } else {
        scrollAdjustRef.current = null
      }
    },
    onError: () => toast.error('Could not load older messages.'),
  })

  const visibleMessages = useMemo(() => {
    const byId = new Map<string, InboxMessage>()
    const clientIds = new Set<string>()
    for (const message of [...olderMessages, ...conversation.messages, ...resumed]) {
      byId.set(message.id, message)
      if (message.clientMessageId) clientIds.add(message.clientMessageId)
    }
    for (const message of optimistic) {
      if (!clientIds.has(message.clientMessageId ?? message.id)) byId.set(message.id, message)
    }
    return [...byId.values()].sort((a, b) =>
      String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')),
    )
  }, [olderMessages, conversation.messages, resumed, optimistic])

  const onError = (fallback: string) => () => toast.error(fallback)

  const sendMutation = useMutation({
    mutationFn: async (input: { body: string; kind: 'reply' | 'note'; clientMessageId: string }) =>
      sendInboxMessageRealtime({
        conversationId: conversation.id,
        body: input.body,
        kind: input.kind,
        clientMessageId: input.clientMessageId,
      }),
    onMutate: (input) => {
      setOptimistic((current) => [
        ...current,
        {
          id: `optimistic:${input.clientMessageId}`,
          clientMessageId: input.clientMessageId,
          body: input.body,
          kind: input.kind === 'note' ? 'note' : 'reply',
          createdAt: new Date().toISOString(),
          pending: true,
        },
      ])
      setDraft('')
      emitInboxTyping(false)
    },
    onSuccess: (message, input) => {
      setOptimistic((current) =>
        current.filter((m) => m.clientMessageId !== input.clientMessageId),
      )
      setResumed((current) =>
        current.some((m) => m.id === message.id) ? current : [...current, message],
      )
      invalidate()
    },
    onError: (_error, input) => {
      setOptimistic((current) =>
        current.map((m) =>
          m.clientMessageId === input.clientMessageId
            ? { ...m, pending: false, failed: true }
            : m,
        ),
      )
      toast.error(input.kind === 'note' ? 'Could not save the note.' : 'Could not send the reply.')
    },
  })

  const submitReply = () => {
    const body = draft.trim()
    if (!body || sendMutation.isPending) return
    const clientMessageId =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `c-${Date.now()}-${Math.random().toString(36).slice(2)}`
    sendMutation.mutate({ body, kind, clientMessageId })
  }

  const patchMutation = useMutation({
    mutationFn: (patch: { status?: string; assigneeId?: string | null }) =>
      inboxApi.updateConversation(conversation.id, patch),
    onSuccess: invalidate,
    onError: onError('Could not update the conversation.'),
  })

  const addTagMutation = useMutation({
    mutationFn: (tag: string) => inboxApi.addTag(conversation.id, tag),
    onSuccess: () => {
      setTagDraft('')
      invalidate()
    },
    onError: onError('Could not add the tag.'),
  })

  const removeTagMutation = useMutation({
    mutationFn: (tag: string) => inboxApi.removeTag(conversation.id, tag),
    onSuccess: invalidate,
    onError: onError('Could not remove the tag.'),
  })

  const currentUserId = useAuthStore((s) => s.auth.user?.id)
  const staff = staffQuery.data ?? []
  const savedReplies = savedRepliesQuery.data ?? []
  const statusOptions = CONVERSATION_STATUSES.includes(
    conversation.status as (typeof CONVERSATION_STATUSES)[number],
  )
    ? [...CONVERSATION_STATUSES]
    : [conversation.status, ...CONVERSATION_STATUSES]

  const submitTag = () => {
    const tag = tagDraft.trim()
    if (tag) addTagMutation.mutate(tag)
  }

  return (
    <div className='flex min-h-0 min-w-0 flex-1'>
      <div className='flex min-h-0 min-w-0 flex-1 flex-col'>
        {/* Thread header: one compact row; assignment/status/tags live
            in the actions popover so mobile keeps the thread visible. */}
        <div className='flex items-center gap-1.5 border-b px-2 py-1.5'>
          <Button
            size='sm'
            variant='ghost'
            className='size-8 shrink-0 px-0 md:hidden'
            onClick={onBack}
            aria-label='Back to conversations'
          >
            <ArrowLeft className='size-4' aria-hidden />
          </Button>
          <div className='min-w-0 flex-1'>
            <p className='truncate text-sm leading-tight font-semibold'>
              {conversation.customerName}
            </p>
            <div className='flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap'>
              <ChannelBadge channel={conversation.channel} />
              {(conversation.salesChannelEntityName || conversation.accountName) && (
                <span className='max-w-36 truncate text-[11px] font-medium'>
                  {conversation.salesChannelEntityName ?? conversation.accountName}
                </span>
              )}
              {conversation.customerPhone && (
                <span className='truncate text-[11px] text-muted-foreground'>
                  {conversation.customerPhone}
                </span>
              )}
              {visitorTyping ? (
                <span className='text-[11px] font-medium text-primary-ink'>typing…</span>
              ) : presence && presence.visitors > 0 ? (
                <span className='inline-flex items-center gap-1 text-[11px] text-muted-foreground'>
                  <span className='size-1.5 rounded-full bg-success' aria-hidden /> online
                </span>
              ) : null}
            </div>
          </div>

          <CreateOrderDialog conversation={conversation} />
          <Button
            size='sm'
            variant='ghost'
            className='size-8 shrink-0 px-0 xl:hidden'
            onClick={() => setShowCustomer((v) => !v)}
            aria-expanded={showCustomer}
            aria-label='Customer'
            title='Customer'
          >
            <UserRound className='size-4' aria-hidden />
          </Button>
          <Popover>
            <PopoverTrigger asChild>
              <Button size='sm' variant='ghost' className='size-8 shrink-0 px-0' aria-label='Conversation actions' title='Conversation actions'>
                <MoreVertical className='size-4' aria-hidden />
              </Button>
            </PopoverTrigger>
            <PopoverContent align='end' className='max-h-[min(520px,calc(100dvh-96px))] w-[min(320px,calc(100vw-16px))] overflow-y-auto p-3'>
              <div className='flex flex-col gap-2.5'>
                <p className='text-xs font-semibold'>Conversation actions</p>
                <label className='flex flex-col gap-1 text-[11px] font-medium'>
                  Assigned to
                  {staff.length > 5 ? (
                    <SearchableSelect
                      options={[
                        { id: '', label: 'Unassigned' },
                        ...staff.map((st) => ({ id: st.id, label: st.name, subLabel: st.email })),
                      ]}
                      value={conversation.assigneeId ?? ''}
                      onChange={(value) => patchMutation.mutate({ assigneeId: value || null })}
                      placeholder='Assign to…'
                      searchPlaceholder='Search staff…'
                    />
                  ) : (
                    <select aria-label='Assign to' className={selectClass} value={conversation.assigneeId ?? ''} onChange={(e) => patchMutation.mutate({ assigneeId: e.target.value || null })}>
                      <option value=''>Unassigned</option>
                      {staff.map((st) => <option key={st.id} value={st.id}>{st.name}</option>)}
                      {conversation.assigneeId && !staff.some((st) => st.id === conversation.assigneeId) && (
                        <option value={conversation.assigneeId}>{conversation.assigneeName ?? 'Assigned'}</option>
                      )}
                    </select>
                  )}
                </label>
                {currentUserId && conversation.assigneeId !== currentUserId && (
                  <Button size='sm' variant='outline' className='h-8' disabled={patchMutation.isPending} onClick={() => patchMutation.mutate({ assigneeId: currentUserId })}>
                    Assign to me
                  </Button>
                )}
                <label className='flex flex-col gap-1 text-[11px] font-medium'>
                  Status
                  <select aria-label='Conversation status' className={selectClass} value={conversation.status} onChange={(e) => patchMutation.mutate({ status: e.target.value })}>
                    {statusOptions.map((status) => (
                      <option key={status} value={status}>{status.charAt(0) + status.slice(1).toLowerCase()}</option>
                    ))}
                  </select>
                </label>
                <div className='flex flex-col gap-1.5'>
                  <p className='text-[11px] font-medium'>Tags</p>
                  {conversation.tags.length > 0 && (
                    <div className='flex flex-wrap gap-1'>
                      {conversation.tags.map((tag) => (
                        <span key={tag} className='inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium'>
                          {tag}
                          <button type='button' aria-label={`Remove tag ${tag}`} className='text-muted-foreground hover:text-foreground' onClick={() => removeTagMutation.mutate(tag)}>
                            <X className='size-3' aria-hidden />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                  <div className='flex gap-1.5'>
                    <Input
                      value={tagDraft}
                      onChange={(e) => setTagDraft(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submitTag() } }}
                      placeholder='Add tag…'
                      aria-label='Add tag'
                      className='h-8 min-w-0 flex-1 text-xs'
                    />
                    <Button size='sm' variant='outline' className='h-8 px-2 text-xs' onClick={submitTag} disabled={!tagDraft.trim() || addTagMutation.isPending}>
                      Add
                    </Button>
                  </div>
                </div>
              </div>
            </PopoverContent>
          </Popover>
        </div>

        {showCustomer && (
          <div className='max-h-64 shrink-0 overflow-y-auto border-b xl:hidden'>
            <CustomerPanel customer={conversation.customer} />
          </div>
        )}

        {/* Messages */}
        <div
          ref={scrollRef}
          className='min-h-0 flex-1 overflow-y-auto px-2.5 py-2'
        >
          {nextCursor !== null && visibleMessages.length > 0 && (
            <div className='mb-2 flex justify-center'>
              <Button
                size='sm'
                variant='outline'
                className='h-7 px-2.5 text-xs'
                disabled={loadOlderMutation.isPending}
                onClick={() => loadOlderMutation.mutate()}
              >
                {loadOlderMutation.isPending
                  ? 'Loading…'
                  : 'Load older messages'}
              </Button>
            </div>
          )}
          {visibleMessages.length === 0 ? (
            <p className='py-8 text-center text-sm text-muted-foreground'>
              No messages in this conversation yet.
            </p>
          ) : (
            <ul className='flex flex-col gap-1'>
              {visibleMessages.map((message, index) => {
                const inbound = message.kind === 'inbound'
                const note = message.kind === 'note'
                const previous = visibleMessages[index - 1]
                const next = visibleMessages[index + 1]
                const day = message.createdAt ? new Date(message.createdAt).toDateString() : ''
                const showDay = Boolean(day) && (!previous?.createdAt || new Date(previous.createdAt).toDateString() !== day)
                const showMeta = !next || next.kind !== message.kind || !next.createdAt || !message.createdAt || new Date(next.createdAt).getTime() - new Date(message.createdAt).getTime() > 5 * 60_000
                return (
                  <li
                    key={message.id}
                    className={cn(
                      'flex flex-col',
                      inbound ? 'items-start' : 'items-end',
                    )}
                  >
                    {showDay && (
                      <span className='my-1.5 self-center rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground'>
                        {new Date(message.createdAt as string).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}
                      </span>
                    )}
                    <div
                      className={cn(
                        'max-w-[85%] rounded-md px-2.5 py-1.5 text-sm whitespace-pre-wrap break-words sm:max-w-[70%]',
                        inbound && 'bg-muted text-foreground',
                        !inbound &&
                          !note &&
                          'bg-primary text-primary-foreground',
                        note &&
                          'border border-warning/40 bg-warning-soft text-foreground',
                      )}
                    >
                      {note && (
                        <span className='mb-0.5 flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground'>
                          <StickyNote className='size-3' aria-hidden />
                          Internal note
                        </span>
                      )}
                      {message.body}
                    </div>
                    {showMeta && (
                      <span className='mt-0.5 px-1 text-[10px] text-muted-foreground'>
                        {message.senderName ? `${message.senderName} · ` : ''}
                        {message.failed ? 'Failed · ' : message.pending ? 'Sending… · ' : ''}
                        {relativeTime(message.createdAt)}
                        {!inbound && !note && seenByVisitor && index === visibleMessages.length - 1 ? ' · Seen' : ''}
                      </span>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        {visitorTyping && (
          <p className='shrink-0 px-3 pt-1 text-[11px] text-muted-foreground' role='status'>
            Customer is typing…
          </p>
        )}
        {/* Composer */}
        <div className='shrink-0 border-t px-2.5 pt-1.5 pb-[max(0.5rem,env(safe-area-inset-bottom))]'>
          <div className='mb-1.5 flex items-center gap-1'>
            {(['reply', 'note'] as const).map((option) => (
              <button
                key={option}
                type='button'
                onClick={() => setKind(option)}
                aria-pressed={kind === option}
                className={cn(
                  'h-7 rounded-md px-2.5 text-xs font-medium capitalize',
                  kind === option
                    ? 'bg-primary-soft text-primary-ink'
                    : 'text-muted-foreground hover:bg-muted',
                )}
              >
                {option === 'reply' ? 'Reply' : 'Note'}
              </button>
            ))}
            <span className='flex-1' />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size='sm' variant='outline' className='h-7 px-2 text-xs'>
                  <Bookmark className='size-3.5' aria-hidden />
                  Saved replies
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align='end'
                className='max-h-72 w-[min(280px,calc(100vw-16px))] overflow-y-auto'
              >
                <DropdownMenuLabel className='text-xs'>
                  Insert a saved reply
                </DropdownMenuLabel>
                {savedReplies.length === 0 ? (
                  <p className='px-2 py-1.5 text-xs text-muted-foreground'>
                    No saved replies yet. Create them under Saved Replies.
                  </p>
                ) : (
                  savedReplies.map((reply) => (
                    <DropdownMenuItem
                      key={reply.id}
                      onSelect={() =>
                        setDraft((current) =>
                          current ? `${current}\n${reply.body}` : reply.body,
                        )
                      }
                      className='flex flex-col items-start gap-0.5'
                    >
                      <span className='text-xs font-medium'>{reply.title}</span>
                      <span className='line-clamp-2 text-[11px] text-muted-foreground'>
                        {reply.body}
                      </span>
                    </DropdownMenuItem>
                  ))
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <div className='flex items-end gap-2'>
            <Textarea
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value)
                const now = Date.now()
                if (kind === 'reply' && now - lastTypingEmit.current > 1500) {
                  lastTypingEmit.current = now
                  emitInboxTyping(Boolean(e.target.value.trim()))
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault()
                  submitReply()
                }
              }}
              placeholder={
                kind === 'note'
                  ? 'Internal note — the customer will not see this…'
                  : 'Write a reply…'
              }
              aria-label={kind === 'note' ? 'Internal note' : 'Reply'}
              rows={1}
              className='max-h-28 min-h-9 flex-1 resize-y text-sm'
            />
            <Button
              size='sm'
              className='h-9 shrink-0'
              disabled={!draft.trim() || sendMutation.isPending}
              onClick={submitReply}
            >
              <Send className='size-3.5' aria-hidden />
              {kind === 'note' ? 'Save note' : 'Send'}
            </Button>
          </div>
        </div>
      </div>

      {/* Customer panel, wide screens */}
      <aside className='hidden w-72 shrink-0 border-l xl:block'>
        <CustomerPanel customer={conversation.customer} />
      </aside>
    </div>
  )
}
