import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowLeft,
  Bell,
  Bookmark,
  ExternalLink,
  Eye,
  ImagePlus,
  Lock,
  Mic,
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
import { cn, mediaUrl } from '@/lib/utils'
import {
  CONVERSATION_STATUSES,
  emitInboxHeartbeat,
  emitInboxRead,
  emitInboxTyping,
  inboxApi,
  joinInboxConversation,
  leaveInboxConversation,
  requestInboxViewer,
  sendInboxMessageRealtime,
  subscribeInboxEvents,
  uploadInboxMedia,
  type ConversationDetail,
  type InboxMessage,
  type MessageAttachment,
} from './api'
import { CatalogPickerDialog } from './catalog-picker-dialog'
import { CreateOrderDialog } from './create-order-dialog'
import { CustomerPanel } from './customer-panel'
import { MessageBody } from './message-content'
import {
  CHAT_FILE_ACCEPT,
  CHAT_VOICE_MAX_SECONDS,
  chatFileError,
  serverChatErrorMessage,
} from './chat-media'
import { useAuthStore } from '@/stores/auth-store'
import { ChannelIdentityBadge, ResponseTimeBadge, relativeTime } from './shared'

const selectClass =
  'h-8 min-w-0 rounded-md border border-input bg-background px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50'

/**
 * Compact message detail, shown under the clicked bubble: who sent it
 * (name + role, never just a timestamp), what it replied to and who
 * wrote that, when it was sent, its delivery status, channel and type.
 * A reply by one person to another is always attributable here.
 */
function MessageDetail({
  message,
  conversation,
  replyCount,
  onJumpToMessage,
  onClose,
}: {
  message: InboxMessage
  conversation: ConversationDetail
  replyCount: number
  onJumpToMessage: (messageId: string) => void
  onClose: () => void
}) {
  const role =
    message.kind === 'inbound'
      ? 'Customer'
      : message.senderRole
        ? message.senderRole.charAt(0).toUpperCase() + message.senderRole.slice(1).toLowerCase()
        : 'Staff'
  const author =
    message.senderName ??
    (message.kind === 'inbound' ? conversation.customerName : 'Staff')
  const sent = message.createdAt ? new Date(message.createdAt) : null
  const type = message.kind === 'note'
    ? 'Internal note'
    : message.attachment
      ? message.attachment.kind === 'voice'
        ? 'Voice message'
        : message.attachment.kind === 'video'
          ? 'Video'
          : 'Photo'
      : message.catalog?.products.length
        ? 'Catalog'
        : 'Text message'
  const rows: Array<[string, ReactNode]> = [
    ['From', (
      <span key='from' className='flex items-center gap-1.5'>
        <span className='font-semibold'>{author}</span>
        <span className='rounded-full bg-muted px-1.5 py-px text-[10px] font-medium text-muted-foreground'>{role}</span>
      </span>
    )],
    ['Sent', sent ? sent.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—'],
    ['Status', message.failed ? 'Failed' : message.pending ? 'Sending…' : message.status ?? 'Sent'],
    ['Channel', conversation.channel],
    ['Type', type],
    ['Replies', String(replyCount)],
  ]
  return (
    <div className='mt-1 w-full max-w-[85%] rounded-md border bg-background p-2.5 text-xs shadow-sm sm:max-w-[70%]'>
      <div className='mb-1.5 flex items-center justify-between gap-2'>
        <span className='font-semibold'>Message details</span>
        <button type='button' aria-label='Close message details' onClick={onClose} className='rounded p-0.5 text-muted-foreground hover:text-foreground'>
          <X className='size-3.5' aria-hidden />
        </button>
      </div>
      <dl className='flex flex-col gap-1'>
        {rows.map(([label, value]) => (
          <div key={label} className='flex items-start justify-between gap-3'>
            <dt className='shrink-0 text-muted-foreground'>{label}</dt>
            <dd className='min-w-0 text-right font-medium break-words'>{value}</dd>
          </div>
        ))}
      </dl>
      {message.quoted && (
        <div className='mt-2 border-t pt-1.5'>
          <p className='text-muted-foreground'>Replied to</p>
          <button
            type='button'
            onClick={() => onJumpToMessage(message.quoted!.messageId)}
            className='mt-0.5 block w-full rounded border-l-2 border-current/40 pl-2 text-left hover:opacity-80'
          >
            <span className='block font-semibold'>{message.quoted.senderLabel || 'Reply'}</span>
            <span className='line-clamp-2 block text-muted-foreground'>{message.quoted.body || 'Media message'}</span>
          </button>
        </div>
      )}
      {message.attachment?.url && (
        <div className='mt-2 border-t pt-1.5'>
          <a
            href={mediaUrl(message.attachment.url)}
            target='_blank'
            rel='noreferrer'
            className='inline-flex items-center gap-1 font-medium text-primary-ink hover:underline'
          >
            Open {message.attachment.kind === 'voice' ? 'voice message' : message.attachment.kind === 'video' ? 'video' : 'full image'}
            <ExternalLink className='size-3' aria-hidden />
          </a>
        </div>
      )}
    </div>
  )
}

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
  const [replyTarget, setReplyTarget] = useState<InboxMessage | null>(null)
  /** Message whose detail card is open (click a bubble to inspect it). */
  const [detailMessageId, setDetailMessageId] = useState<string | null>(null)
  /** Message briefly highlighted after jumping to it from a quote. */
  const [highlightId, setHighlightId] = useState<string | null>(null)
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const jumpToMessage = (messageId: string) => {
    setDetailMessageId(null)
    setHighlightId(messageId)
    if (highlightTimer.current) clearTimeout(highlightTimer.current)
    highlightTimer.current = setTimeout(() => setHighlightId(null), 2000)
    // The list item renders after state settles; scroll on the next frame.
    requestAnimationFrame(() => {
      document
        .getElementById(`inbox-msg-${messageId}`)
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    })
  }
  /** Create-order dialog opened from a collected product (SKU) in chat. */
  const [orderDialogOpen, setOrderDialogOpen] = useState(false)
  const [orderPrefill, setOrderPrefill] = useState<{
    productId: string
    name: string
    price: number
  } | null>(null)
  const [locked, setLocked] = useState<{
    viewer: { userId: string; name: string; since?: string } | null
    notified: boolean
  } | null>(null)
  const [handoverRequest, setHandoverRequest] = useState<{
    userId: string
    name: string
  } | null>(null)
  const [recording, setRecording] = useState(false)
  const [uploading, setUploading] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const recordingStartedAtRef = useRef(0)
  const recordingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const chunksRef = useRef<Blob[]>([])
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
    joinInboxConversation(conversation.id, cursor).then((result) => {
      if (cancelled) return
      if (result.locked) {
        setLocked({ viewer: result.viewer ?? null, notified: false })
        return
      }
      setLocked(null)
      if (result.messages.length) setResumed(result.messages)
    })
    emitInboxRead(conversation.id)
    // Presence heartbeat keeps the viewing lock while the thread is open.
    const heartbeatTimer = setInterval(() => emitInboxHeartbeat(), 15_000)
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
      if (event.type === 'inbox.viewer-request' && event.from) {
        setHandoverRequest({ userId: event.from.userId, name: event.from.name })
      }
      if (event.type === 'inbox.viewer-evicted') {
        toast.info('Another admin took over this conversation.')
        onBack()
      }
    })
    return () => {
      cancelled = true
      unsubscribe()
      clearInterval(heartbeatTimer)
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
    mutationFn: async (input: {
      body: string
      kind: 'reply' | 'note'
      clientMessageId: string
      replyToMessageId?: string
      attachment?: MessageAttachment | null
      catalogProductIds?: string[]
    }) =>
      sendInboxMessageRealtime({
        conversationId: conversation.id,
        body: input.body,
        kind: input.kind,
        clientMessageId: input.clientMessageId,
        replyToMessageId: input.replyToMessageId,
        attachment: input.attachment,
        catalogProductIds: input.catalogProductIds,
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
          replyToMessageId: input.replyToMessageId ?? null,
          quoted: input.replyToMessageId && replyTarget
            ? {
                messageId: replyTarget.id,
                body: replyTarget.body,
                direction: replyTarget.kind === 'inbound' ? 'INBOUND' : 'OUTBOUND',
                senderLabel: replyTarget.senderName ?? '',
              }
            : null,
          attachment: input.attachment ?? null,
          catalog: null,
          catalogOrder: null,
        },
      ])
      setDraft('')
      setReplyTarget(null)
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

  const newClientMessageId = () =>
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `c-${Date.now()}-${Math.random().toString(36).slice(2)}`

  const submitReply = () => {
    const body = draft.trim()
    if ((!body && kind === 'note') || sendMutation.isPending) return
    if (!body) return
    sendMutation.mutate({
      body,
      kind,
      clientMessageId: newClientMessageId(),
      replyToMessageId: replyTarget?.id,
    })
  }

  const sendAttachment = async (file: File, durationSeconds?: number | null) => {
    if (sendMutation.isPending || uploading) return
    const localError = chatFileError(file, durationSeconds)
    if (localError) {
      toast.error(localError)
      return
    }
    setUploading(true)
    try {
      const attachment = await uploadInboxMedia(conversation.id, file, durationSeconds)
      sendMutation.mutate({
        body: '',
        kind: 'reply',
        clientMessageId: newClientMessageId(),
        attachment,
      })
    } catch (error) {
      toast.error(serverChatErrorMessage(error, 'Could not upload that file.'))
    } finally {
      setUploading(false)
    }
  }

  /** Staff moderation: block the media on a message (reversible). */
  const removeMediaMutation = useMutation({
    mutationFn: (message: InboxMessage) =>
      inboxApi.setMessageMediaStatus(conversation.id, message.id, 'blocked'),
    onSuccess: () => {
      toast.success('Media removed from the chat.')
      invalidate()
    },
    onError: () => toast.error('Could not remove that media.'),
  })

  const toggleRecording = async () => {
    if (recording) {
      recorderRef.current?.stop()
      return
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const recorder = new MediaRecorder(stream)
      chunksRef.current = []
      recorder.ondataavailable = (event) => {
        if (event.data.size) chunksRef.current.push(event.data)
      }
      recorder.onstop = async () => {
        if (recordingTimerRef.current) clearTimeout(recordingTimerRef.current)
        stream.getTracks().forEach((t) => t.stop())
        setRecording(false)
        const durationSeconds = Math.max(
          1,
          Math.round((Date.now() - recordingStartedAtRef.current) / 1000),
        )
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' })
        if (blob.size > 0) {
          await sendAttachment(
            new File([blob], `voice-${Date.now()}.webm`, { type: blob.type }),
            durationSeconds,
          )
        }
      }
      recorderRef.current = recorder
      recorder.start()
      recordingStartedAtRef.current = Date.now()
      // Voice messages cap at 2 minutes — stop automatically.
      recordingTimerRef.current = setTimeout(() => recorder.stop(), CHAT_VOICE_MAX_SECONDS * 1000)
      setRecording(true)
    } catch {
      toast.error('Microphone is not available.')
    }
  }

  const sendCatalog = (productIds: string[]) => {
    if (sendMutation.isPending || !productIds.length) return
    sendMutation.mutate({
      body: '',
      kind: 'reply',
      clientMessageId: newClientMessageId(),
      catalogProductIds: productIds,
    })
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
              <ChannelIdentityBadge
                channel={conversation.channel}
                entityName={conversation.salesChannelEntityName}
                entityUsername={conversation.salesChannelEntityUsername}
                entityPhone={conversation.salesChannelEntityPhone}
                accountName={conversation.accountName}
              />
              <ResponseTimeBadge stats={conversation.responseTime} />
              {conversation.viewer && conversation.viewer.userId !== currentUserId && (
                <span className='inline-flex shrink-0 items-center gap-1 rounded-full bg-warning-soft px-1.5 py-px text-[10px] font-medium text-muted-foreground'>
                  <Eye className='size-3' aria-hidden />
                  {conversation.viewer.name} viewing
                </span>
              )}
              {/* Phone lives only in the customer card (with Call /
                  WhatsApp), never repeated here under the name. */}
              {visitorTyping ? (
                <span className='text-[11px] font-medium text-primary-ink'>typing…</span>
              ) : presence && presence.visitors > 0 ? (
                <span className='inline-flex items-center gap-1 text-[11px] text-muted-foreground'>
                  <span className='size-1.5 rounded-full bg-success' aria-hidden /> online
                </span>
              ) : null}
            </div>
          </div>

          <CreateOrderDialog
            conversation={conversation}
            open={orderDialogOpen}
            onOpenChange={(open) => {
              setOrderDialogOpen(open)
              if (!open) setOrderPrefill(null)
            }}
            prefillProduct={orderPrefill}
          />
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

        {handoverRequest && (
          <div className='flex shrink-0 items-center gap-2 border-b bg-warning-soft px-3 py-1.5 text-xs'>
            <Bell className='size-3.5 shrink-0' aria-hidden />
            <span className='min-w-0 flex-1 truncate'>
              {handoverRequest.name} wants to view this conversation.
            </span>
            <Button
              size='sm'
              variant='outline'
              className='h-7 px-2 text-xs'
              onClick={() => {
                setHandoverRequest(null)
                leaveInboxConversation()
                onBack()
              }}
            >
              Hand over
            </Button>
            <Button
              size='sm'
              variant='ghost'
              className='h-7 px-2 text-xs'
              onClick={() => setHandoverRequest(null)}
            >
              Dismiss
            </Button>
          </div>
        )}

        {locked && (
          <div className='flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 py-8 text-center'>
            <span className='flex size-11 items-center justify-center rounded-full bg-muted'>
              <Lock className='size-5 text-muted-foreground' aria-hidden />
            </span>
            <div>
              <p className='text-sm font-semibold'>
                {locked.viewer?.name ?? 'Another staff member'} is viewing this
                conversation
              </p>
              <p className='mt-0.5 text-xs text-muted-foreground'>
                Only one person can be inside a conversation at a time, so
                replies don&apos;t collide.
              </p>
            </div>
            <div className='flex flex-wrap justify-center gap-2'>
              <Button
                size='sm'
                variant='outline'
                disabled={locked.notified}
                onClick={() => {
                  requestInboxViewer(conversation.id)
                  setLocked((current) => (current ? { ...current, notified: true } : current))
                }}
              >
                <Bell className='size-3.5' aria-hidden />
                {locked.notified ? 'Notified' : 'Notify them'}
              </Button>
              <Button
                size='sm'
                onClick={() => {
                  joinInboxConversation(conversation.id, undefined, { force: true }).then(
                    (result) => {
                      if (!result.locked) setLocked(null)
                    },
                  )
                }}
              >
                Force open (admin)
              </Button>
              <Button size='sm' variant='ghost' onClick={onBack}>
                Back to list
              </Button>
            </div>
          </div>
        )}

        {!locked && showCustomer && (
          <div className='max-h-64 shrink-0 overflow-y-auto border-b xl:hidden'>
            <CustomerPanel
              customer={conversation.customer}
              source={{
                channel: conversation.channel,
                entityName: conversation.salesChannelEntityName,
                entityUsername: conversation.salesChannelEntityUsername,
                entityPhone: conversation.salesChannelEntityPhone,
                accountName: conversation.accountName,
              }}
            />
          </div>
        )}

        {/* Messages */}
        {!locked && (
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
                // Attribution breaks at every author change, not just at
                // a kind/time gap — a reply by another person must show
                // that person's name, not inherit the previous line.
                const authorKey = (m: InboxMessage) => m.senderUserId || m.senderName || m.kind
                const showMeta = !next || next.kind !== message.kind || authorKey(next) !== authorKey(message) || !next.createdAt || !message.createdAt || new Date(next.createdAt).getTime() - new Date(message.createdAt).getTime() > 5 * 60_000
                const detailOpen = detailMessageId === message.id
                const replyCount = visibleMessages.filter((m) => m.replyToMessageId === message.id).length
                return (
                  <li
                    key={message.id}
                    id={`inbox-msg-${message.id}`}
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
                      role='button'
                      tabIndex={0}
                      aria-label={`Message details for ${message.senderName ?? (inbound ? conversation.customerName : 'Staff')}`}
                      title='Click for message details'
                      onClick={() => setDetailMessageId(detailOpen ? null : message.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          setDetailMessageId(detailOpen ? null : message.id)
                        }
                      }}
                      className={cn(
                        'max-w-[85%] cursor-pointer rounded-md px-2.5 py-1.5 text-sm whitespace-pre-wrap break-words outline-none focus-visible:ring-2 focus-visible:ring-ring/50 sm:max-w-[70%]',
                        inbound && 'bg-muted text-foreground',
                        !inbound &&
                          !note &&
                          'bg-primary text-primary-foreground',
                        note &&
                          'border border-warning/40 bg-warning-soft text-foreground',
                        highlightId === message.id && 'ring-2 ring-primary',
                      )}
                    >
                      {note && (
                        <span className='mb-0.5 flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground'>
                          <StickyNote className='size-3' aria-hidden />
                          Internal note
                        </span>
                      )}
                      <MessageBody
                        message={message}
                        onReply={note ? undefined : setReplyTarget}
                        conversationId={conversation.id}
                        customer={conversation.customer}
                        onCollected={invalidate}
                        onAddProduct={(product) => {
                          setOrderPrefill(product)
                          setOrderDialogOpen(true)
                        }}
                        onJumpToMessage={jumpToMessage}
                        onRemoveMedia={(m) => removeMediaMutation.mutate(m)}
                      />
                    </div>
                    {detailOpen && (
                      <MessageDetail
                        message={message}
                        conversation={conversation}
                        replyCount={replyCount}
                        onJumpToMessage={jumpToMessage}
                        onClose={() => setDetailMessageId(null)}
                      />
                    )}
                    {showMeta && (
                      <span className='mt-0.5 px-1 text-[10px] text-muted-foreground'>
                        {`${message.senderName ?? (inbound ? conversation.customerName : 'Staff')} · `}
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
        )}

        {!locked && visitorTyping && (
          <p className='shrink-0 px-3 pt-1 text-[11px] text-muted-foreground' role='status'>
            Customer is typing…
          </p>
        )}
        {/* Composer */}
        {!locked && (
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
          {replyTarget && kind === 'reply' && (
            <div className='mb-1.5 flex items-center gap-2 rounded-md bg-muted px-2 py-1 text-xs'>
              <span className='min-w-0 flex-1 truncate'>
                <span className='font-semibold'>Replying to</span>{' '}
                {replyTarget.body || (replyTarget.attachment ? 'a media message' : 'a catalog')}
              </span>
              <button
                type='button'
                aria-label='Cancel reply'
                onClick={() => setReplyTarget(null)}
              >
                <X className='size-3.5' aria-hidden />
              </button>
            </div>
          )}
          <div className='flex items-end gap-2'>
            <input
              ref={fileInputRef}
              type='file'
              accept={CHAT_FILE_ACCEPT}
              className='hidden'
              aria-label='Attach photo, short video or voice message'
              onChange={(e) => {
                const file = e.target.files?.[0]
                e.target.value = ''
                if (file) void sendAttachment(file)
              }}
            />
            {kind === 'reply' && (
              <>
                <Button
                  size='sm'
                  variant='ghost'
                  className='size-9 shrink-0 px-0'
                  disabled={uploading || sendMutation.isPending}
                  onClick={() => fileInputRef.current?.click()}
                  aria-label='Attach photo or video'
                  title='Photo / video'
                >
                  <ImagePlus className='size-4' aria-hidden />
                </Button>
                <Button
                  size='sm'
                  variant='ghost'
                  className={cn('size-9 shrink-0 px-0', recording && 'text-destructive')}
                  disabled={sendMutation.isPending}
                  onClick={() => void toggleRecording()}
                  aria-label={recording ? 'Stop voice recording' : 'Record voice message'}
                  title='Voice message'
                >
                  <Mic className='size-4' aria-hidden />
                </Button>
                <CatalogPickerDialog onSend={sendCatalog} />
              </>
            )}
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
                  : recording
                    ? 'Recording voice…'
                    : uploading
                      ? 'Uploading…'
                      : 'Write a reply…'
              }
              aria-label={kind === 'note' ? 'Internal note' : 'Reply'}
              rows={1}
              className='max-h-28 min-h-9 flex-1 resize-y text-sm'
            />
            <Button
              size='sm'
              className='h-9 shrink-0'
              disabled={!draft.trim() || sendMutation.isPending || uploading}
              onClick={submitReply}
            >
              <Send className='size-3.5' aria-hidden />
              {kind === 'note' ? 'Save note' : 'Send'}
            </Button>
          </div>
        </div>
        )}
      </div>

      {/* Customer panel, wide screens */}
      <aside className='hidden w-72 shrink-0 border-l xl:block'>
        <CustomerPanel
          customer={conversation.customer}
          source={{
            channel: conversation.channel,
            entityName: conversation.salesChannelEntityName,
            entityUsername: conversation.salesChannelEntityUsername,
            entityPhone: conversation.salesChannelEntityPhone,
            accountName: conversation.accountName,
          }}
        />
      </aside>
    </div>
  )
}
