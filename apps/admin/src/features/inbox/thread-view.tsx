import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowLeft,
  Bookmark,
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
import { cn } from '@/lib/utils'
import {
  CONVERSATION_STATUSES,
  inboxApi,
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
    const el = scrollRef.current
    if (!el) return
    if (scrollAdjustRef.current !== null) {
      // Older messages were prepended: keep the reading position.
      el.scrollTop += el.scrollHeight - scrollAdjustRef.current
      scrollAdjustRef.current = null
      return
    }
    el.scrollTop = el.scrollHeight
  }, [conversation.id, conversation.messages.length, olderMessages.length])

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

  const currentIds = new Set(conversation.messages.map((m) => m.id))
  const visibleMessages = [
    ...olderMessages.filter((m) => !currentIds.has(m.id)),
    ...conversation.messages,
  ]

  const onError = (fallback: string) => () => toast.error(fallback)

  const sendMutation = useMutation({
    mutationFn: () =>
      inboxApi.sendMessage(conversation.id, draft.trim(), kind),
    onSuccess: () => {
      setDraft('')
      invalidate()
    },
    onError: onError(
      kind === 'note' ? 'Could not save the note.' : 'Could not send the reply.',
    ),
  })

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
        {/* Thread header */}
        <div className='flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b px-3 py-2'>
          <Button
            size='sm'
            variant='ghost'
            className='h-8 px-1.5 md:hidden'
            onClick={onBack}
            aria-label='Back to conversations'
          >
            <ArrowLeft className='size-4' aria-hidden />
          </Button>
          <div className='min-w-0 flex-1 basis-32'>
            <p className='truncate text-sm font-semibold'>
              {conversation.customerName}
            </p>
            <div className='flex flex-wrap items-center gap-1.5'>
              <ChannelBadge channel={conversation.channel} />
              {(conversation.salesChannelEntityName || conversation.accountName) && (
                <span className='max-w-44 truncate text-[11px] font-medium'>
                  {conversation.salesChannelEntityName ?? conversation.accountName}
                </span>
              )}
              {conversation.customerPhone && (
                <span className='truncate text-[11px] text-muted-foreground'>
                  {conversation.customerPhone}
                </span>
              )}
            </div>
          </div>

          {staff.length > 5 ? (
            <SearchableSelect
              className='w-40'
              options={[
                { id: '', label: 'Unassigned' },
                ...staff.map((s) => ({
                  id: s.id,
                  label: s.name,
                  subLabel: s.email,
                })),
              ]}
              value={conversation.assigneeId ?? ''}
              onChange={(value) =>
                patchMutation.mutate({ assigneeId: value || null })
              }
              placeholder='Assign to…'
              searchPlaceholder='Search staff…'
            />
          ) : (
            <select
              aria-label='Assign to'
              className={selectClass}
              value={conversation.assigneeId ?? ''}
              onChange={(e) =>
                patchMutation.mutate({ assigneeId: e.target.value || null })
              }
            >
              <option value=''>Unassigned</option>
              {staff.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
              {conversation.assigneeId &&
                !staff.some((s) => s.id === conversation.assigneeId) && (
                  <option value={conversation.assigneeId}>
                    {conversation.assigneeName ?? 'Assigned'}
                  </option>
                )}
            </select>
          )}

          <select
            aria-label='Conversation status'
            className={selectClass}
            value={conversation.status}
            onChange={(e) => patchMutation.mutate({ status: e.target.value })}
          >
            {statusOptions.map((status) => (
              <option key={status} value={status}>
                {status.charAt(0) + status.slice(1).toLowerCase()}
              </option>
            ))}
          </select>

          {currentUserId && conversation.assigneeId !== currentUserId && (
            <Button
              size='sm'
              variant='outline'
              className='h-8 shrink-0'
              disabled={patchMutation.isPending}
              onClick={() => patchMutation.mutate({ assigneeId: currentUserId })}
            >
              Assign to me
            </Button>
          )}
          <CreateOrderDialog conversation={conversation} />
          <Button
            size='sm'
            variant={showCustomer ? 'secondary' : 'outline'}
            className='h-8 xl:hidden'
            onClick={() => setShowCustomer((v) => !v)}
            aria-expanded={showCustomer}
          >
            <UserRound className='size-3.5' aria-hidden />
            Customer
          </Button>
        </div>

        {/* Collapsible customer panel below xl */}
        {showCustomer && (
          <div className='max-h-64 shrink-0 overflow-y-auto border-b xl:hidden'>
            <CustomerPanel customer={conversation.customer} />
          </div>
        )}

        {/* Tags */}
        <div className='flex flex-wrap items-center gap-1.5 border-b px-3 py-1.5'>
          {conversation.tags.map((tag) => (
            <span
              key={tag}
              className='inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium'
            >
              {tag}
              <button
                type='button'
                aria-label={`Remove tag ${tag}`}
                className='text-muted-foreground hover:text-foreground'
                onClick={() => removeTagMutation.mutate(tag)}
              >
                <X className='size-3' aria-hidden />
              </button>
            </span>
          ))}
          <Input
            value={tagDraft}
            onChange={(e) => setTagDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                submitTag()
              }
            }}
            placeholder='Add tag…'
            aria-label='Add tag'
            className='h-7 w-28 text-xs'
          />
          {tagDraft.trim() && (
            <Button
              size='sm'
              variant='outline'
              className='h-7 px-2 text-xs'
              onClick={submitTag}
              disabled={addTagMutation.isPending}
            >
              Add
            </Button>
          )}
        </div>

        {/* Messages */}
        <div
          ref={scrollRef}
          className='min-h-0 flex-1 overflow-y-auto px-3 py-3'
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
            <ul className='flex flex-col gap-2'>
              {visibleMessages.map((message) => {
                const inbound = message.kind === 'inbound'
                const note = message.kind === 'note'
                return (
                  <li
                    key={message.id}
                    className={cn(
                      'flex flex-col',
                      inbound ? 'items-start' : 'items-end',
                    )}
                  >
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
                    <span className='mt-0.5 px-1 text-[10px] text-muted-foreground'>
                      {message.senderName ? `${message.senderName} · ` : ''}
                      {relativeTime(message.createdAt)}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        {/* Composer */}
        <div className='shrink-0 border-t px-3 py-2'>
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
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault()
                  if (draft.trim() && !sendMutation.isPending) {
                    sendMutation.mutate()
                  }
                }
              }}
              placeholder={
                kind === 'note'
                  ? 'Internal note — the customer will not see this…'
                  : 'Write a reply…'
              }
              aria-label={kind === 'note' ? 'Internal note' : 'Reply'}
              rows={2}
              className='max-h-32 min-h-10 flex-1 resize-y text-sm'
            />
            <Button
              size='sm'
              className='h-9 shrink-0'
              disabled={!draft.trim() || sendMutation.isPending}
              onClick={() => sendMutation.mutate()}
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
