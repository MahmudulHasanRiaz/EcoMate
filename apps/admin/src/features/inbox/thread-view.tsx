import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowLeft,
  Bell,
  Copy,
  CornerUpLeft,
  Bookmark,
  ExternalLink,
  Eye,
  ImagePlus,
  LayoutGrid,
  Lock,
  Mic,
  MoreHorizontal,
  MoreVertical,
  Pencil,
  Plus,
  SmilePlus,
  Trash2,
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
  REACTION_EMOJIS,
  applyInboxMessage,
  dedupeInboxMessages,
  emitInboxHeartbeat,
  emitInboxRead,
  inboxApi,
  messageStatusLabel,
  postInboxTyping,
  joinInboxConversation,
  leaveInboxConversation,
  requestInboxViewer,
  sendInboxMessageRealtime,
  subscribeInboxEvents,
  prepareChatImage,
  uploadInboxMedia,
  type ConversationDetail,
  type InboxMessage,
  type MessageAttachment,
  type SavedReply,
  isEmptyInboxMessage,
} from './api'
import { CatalogPickerDialog } from './catalog-picker-dialog'
import { CreateOrderDialog } from './create-order-dialog'
import { CustomerAvatar } from './customer-avatar'
import { CustomerPanel } from './customer-panel'
import {
  MessageBody,
  VoicePlayer,
  copyableMessageText,
  isImageOnlyMessage,
} from './message-content'
import { useAdminLanguage } from '@/lib/language'
import {
  CHAT_FILE_ACCEPT,
  CHAT_VOICE_MAX_SECONDS,
  chatFileError,
  pickVoiceRecorderMimeType,
  serverChatErrorMessage,
  voiceFileExtension,
} from './chat-media'
import { failedMessageLabel } from './provider-error'
import { useAuthStore } from '@/stores/auth-store'
import {
  ChannelIdentityBadge,
  ResponseTimeBadge,
  disconnectedNotice,
  isDisconnectedConversation,
  relativeTime,
} from './shared'

const selectClass =
  'h-8 min-w-0 rounded-[4px] border border-input bg-background px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50'

/** Saved-reply search: shortcut matches first, then title/body. */
function filterSavedReplies(replies: SavedReply[], query: string, includeBody = true): SavedReply[] {
  const q = query.trim().toLowerCase().replace(/^\//, '')
  if (!q) return replies
  const score = (reply: SavedReply) =>
    reply.shortcut?.toLowerCase().replace(/^\//, '').startsWith(q)
      ? 0
      : reply.title.toLowerCase().includes(q)
        ? 1
        : (includeBody && reply.body.toLowerCase().includes(q)) ||
            reply.shortcut?.toLowerCase().includes(q)
          ? 2
          : 3
  return replies
    .map((reply) => ({ reply, score: score(reply) }))
    .filter((entry) => entry.score < 3)
    .sort((a, b) => a.score - b.score)
    .map((entry) => entry.reply)
}


/**
 * Pending-send persistence: a reply still 'sending' when staff
 * navigate away (or the tab closes) must not vanish. The payload is
 * kept in localStorage and re-sent on next open with the SAME
 * clientMessageId — the server dedupes, so no double-send.
 */
const hostScope = () =>
  typeof window !== 'undefined' ? window.location.hostname : 'unknown'
const pendingSendKey = (conversationId: string) =>
  `inbox-pending-send:${hostScope()}:${conversationId}`
const legacyPendingSendKey = (conversationId: string) =>
  `inbox-pending-send:${conversationId}`
type PendingSend = { body: string; kind: 'reply' | 'note'; clientMessageId: string; replyToMessageId?: string }
function loadPendingSends(conversationId: string): PendingSend[] {
  try {
    const raw = window.localStorage.getItem(pendingSendKey(conversationId)) ?? window.localStorage.getItem(legacyPendingSendKey(conversationId))
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((x) => x && x.clientMessageId) : []
  } catch { return [] }
}
function storePendingSends(conversationId: string, sends: PendingSend[]) {
  try {
    if (sends.length) window.localStorage.setItem(pendingSendKey(conversationId), JSON.stringify(sends))
    else window.localStorage.removeItem(pendingSendKey(conversationId))
    window.localStorage.removeItem(legacyPendingSendKey(conversationId))
  } catch { /* storage unavailable */ }
}

const readThroughKey = (conversationId: string) =>
  `inbox-read-through:${hostScope()}:${conversationId}`

function storedReadThrough(conversationId: string): string | null {
  try {
    return window.localStorage.getItem(readThroughKey(conversationId)) ?? window.localStorage.getItem(`inbox-read-through:${conversationId}`)
  } catch {
    return null
  }
}

/**
 * Compact message detail, shown as a small Messenger-like popover on
 * the clicked bubble — never a big popup, never a full-width card
 * under the message. Who sent it (name + role), when it was sent,
 * its delivery status, channel and type, plus what it replied to.
 * A reply by one person to another is always attributable here.
 */
function MessageDetail({
  message,
  conversation,
  replyCount,
  onJumpToMessage,
  onClose,
  onRemoveMedia,
}: {
  message: InboxMessage
  conversation: ConversationDetail
  replyCount: number
  onJumpToMessage: (messageId: string) => void
  onClose: () => void
  /** Staff moderation: block the media on this message. Lives here,
   * never as text hanging under the image (Boss 2026-12-16). */
  onRemoveMedia?: (message: InboxMessage) => void
}) {
  const bn = useAdminLanguage().language === 'bn'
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
  const type = message.deletedAt
    ? 'Deleted message'
    : message.kind === 'note'
      ? 'Internal note'
      : message.attachment
        ? message.attachment.kind === 'voice'
          ? 'Voice message'
          : message.attachment.kind === 'video'
            ? 'Video'
            : message.attachment.kind === 'file' ||
                message.attachment.kind === 'document'
              ? 'File'
              : message.attachment.kind === 'location'
                ? 'Location'
                : message.attachment.kind === 'contact'
                  ? 'Contact'
                  : message.attachment.kind === 'sticker'
                    ? 'Sticker'
                    : 'Photo'
        : message.catalog?.products.length
          ? 'Catalog'
          : 'Text message'
  const isWebsite = conversation.channel === 'WEBSITE'
  const rows: Array<[string, ReactNode]> = [
    ['From', (
      <span key='from' className='flex items-center gap-1.5'>
        <span className='font-semibold'>{author}</span>
        <span className='rounded-full bg-muted px-1.5 py-px text-[10px] font-medium text-muted-foreground'>{role}</span>
      </span>
    )],
    ['Sent', sent ? sent.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—'],
    // Provider errors localise fully (BN or EN, code kept) — never
    // raw English inside a Bangla label (Boss 2026-12-17).
    ['Status', message.failed ? failedMessageLabel(message.lastError, bn) : (messageStatusLabel(message) ?? message.status ?? 'Sent')],
    ['Channel', conversation.channel],
    ['Type', type],
    ['Replies', String(replyCount)],
    ...(message.editedAt
      ? [['Edited', new Date(message.editedAt).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })] as [string, ReactNode]]
      : []),
    ...(message.deletedAt
      ? [['Deleted', new Date(message.deletedAt).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })] as [string, ReactNode]]
      : []),
    ...(message.reactions?.length
      ? [['Reactions', message.reactions.map((r) => r.emoji).join(' ')] as [string, ReactNode]]
      : []),
    // Honest platform limit: external channels cannot edit/delete a
    // sent message, so no menu is offered there — say so here instead.
    ...(!isWebsite && message.kind === 'reply'
      ? [['Edit / delete', (
          <span key='unsupported' title={`Edit and delete are unsupported by ${conversation.channel}`}>
            Unsupported by platform
          </span>
        )] as [string, ReactNode]]
      : []),
  ]
  return (
    <>
      <div className='flex items-center justify-between gap-2'>
        <span className='flex min-w-0 items-center gap-1.5'>
          <span className='truncate font-semibold'>{author}</span>
          <span className='shrink-0 rounded-full bg-muted px-1.5 py-px text-[10px] font-medium text-muted-foreground'>{role}</span>
        </span>
        <button type='button' aria-label='Close message details' onClick={onClose} className='shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground'>
          <X className='size-3.5' aria-hidden />
        </button>
      </div>
      <dl className='mt-2 flex flex-col gap-1'>
        {rows.slice(1).map(([label, value]) => (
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
        <div className='mt-2 flex items-center justify-between gap-2 border-t pt-1.5'>
          <a
            href={mediaUrl(message.attachment.url)}
            target='_blank'
            rel='noreferrer'
            className='inline-flex items-center gap-1 font-medium text-primary-ink hover:underline'
          >
            Open {message.attachment.kind === 'voice' ? 'voice message' : message.attachment.kind === 'video' ? 'video' : message.attachment.kind === 'file' || message.attachment.kind === 'document' ? 'file' : message.attachment.kind === 'sticker' ? 'sticker' : 'full image'}
            <ExternalLink className='size-3' aria-hidden />
          </a>
          {onRemoveMedia &&
            message.attachment.status !== 'blocked' &&
            message.attachment.status !== 'expired' && (
              <button
                type='button'
                onClick={() => {
                  onClose()
                  onRemoveMedia(message)
                }}
                className='font-medium text-muted-foreground hover:text-destructive hover:underline'
              >
                {bn ? 'মিডিয়া সরান' : 'Remove media'}
              </button>
            )}
        </div>
      )}
    </>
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
  /** Recorded-but-unsent voice note: preview first, never auto-send
   * (Boss 2026-12-16). Object URL revoked on send/delete/unmount. */
  const [voicePreview, setVoicePreview] = useState<{
    file: File
    url: string
    durationSeconds: number
  } | null>(null)
  const voicePreviewRef = useRef<typeof voicePreview>(null)
  voicePreviewRef.current = voicePreview
  useEffect(
    () => () => {
      if (voicePreviewRef.current) URL.revokeObjectURL(voicePreviewRef.current.url)
    },
    [],
  )
  const discardVoicePreview = () => {
    if (voicePreview) URL.revokeObjectURL(voicePreview.url)
    setVoicePreview(null)
  }
  /** Catalog picker opened from the composer attach (+) menu. */
  const [catalogOpen, setCatalogOpen] = useState(false)
  const [uploading, setUploading] = useState(false)
  // Upload progress/cancel/retry (Boss 2026-12-16: selecting a photo
  // loaded forever with no feedback). pct null = preparing/resizing.
  const [uploadPct, setUploadPct] = useState<number | null>(null)
  const [uploadName, setUploadName] = useState('')
  const [failedUpload, setFailedUpload] = useState<{
    file: File
    durationSeconds?: number | null
    message: string
  } | null>(null)
  const uploadAbortRef = useRef<AbortController | null>(null)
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
  /**
   * Customer read watermark (message id or ISO time). Restored from
   * the conversation payload / local storage on open and advanced by
   * inbox.read — Seen is derived per message from this + status, not
   * a session boolean that resets (and over-claims) on reload.
   */
  const [readThrough, setReadThrough] = useState<string | null>(
    () => conversation.readThrough ?? storedReadThrough(conversation.id),
  )
  /** Local merges for reactions / edits / deletes / realtime patches. */
  const [messagePatches, setMessagePatches] = useState<
    Record<string, Partial<InboxMessage>>
  >({})
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [reactionPickerId, setReactionPickerId] = useState<string | null>(null)
  const bn = useAdminLanguage().language === 'bn'
  // Disconnect stops new inbound/outbound only; history above stays
  // fully readable and internal notes still work (Boss 2026-12-16).
  const disconnected = isDisconnectedConversation(conversation)
  const disconnectText = disconnectedNotice(conversation.channel, bn)
  /** Copy a message's real words (or its media link) — the bubble
   * itself is select-none so long-press opens our menu instead of
   * the browser selection callout (Boss 2026-12-16). */
  const copyMessage = async (message: InboxMessage) => {
    setReactionPickerId(null)
    const text =
      copyableMessageText(message) ||
      (message.attachment?.url
        ? new URL(mediaUrl(message.attachment.url), window.location.origin).href
        : '')
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      toast.success(bn ? 'কপি হয়েছে' : 'Copied')
    } catch {
      toast.error(bn ? 'কপি করা যায়নি' : 'Could not copy')
    }
  }
  const [savedReplySearch, setSavedReplySearch] = useState('')
  const currentUserId = useAuthStore((s) => s.auth.user?.id)

  const patchMessage = (messageId: string, patch: Partial<InboxMessage>) =>
    setMessagePatches((current) => ({
      ...current,
      [messageId]: { ...current[messageId], ...patch },
    }))

  const applyReadThrough = (value: string) => {
    setReadThrough(value)
    try {
      window.localStorage.setItem(readThroughKey(conversation.id), value)
    } catch {
      // Storage unavailable — the server status still restores Seen.
    }
  }
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastTypingEmit = useRef(0)
  const typingStopTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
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
    setMessagePatches({})
    setEditingId(null)
    setConfirmDeleteId(null)
    setReactionPickerId(null)
    setSavedReplySearch('')
    setReadThrough(
      conversation.readThrough ?? storedReadThrough(conversation.id),
    )
    // Reset only when switching threads, not on every refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation.id])

  useEffect(() => {
    if (conversation.readThrough) applyReadThrough(conversation.readThrough)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation.readThrough])

  useEffect(() => {
    if (conversation.unreadCount > 0) {
      inboxApi.markRead(conversation.id).catch(() =>
        // One retry; a persistent failure leaves a stale unread badge,
        // so surface it instead of swallowing.
        inboxApi.markRead(conversation.id).catch(() =>
          toast.error('Could not mark conversation as read'),
        ),
      )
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
      if (event.type === 'inbox.read' && event.actor !== 'admin' && event.readThrough) {
        applyReadThrough(event.readThrough)
      }
      if (
        (event.type === 'inbox.reaction' ||
          event.type === 'inbox.message-updated') &&
        (event.message?.id || event.messageId)
      ) {
        const targetId = event.message?.id ?? event.messageId!
        // Strip normalised defaults; the explicit patch fields below
        // (undefined when the event omitted them) are the truth.
        const {
          reactions: _reactions,
          body: _body,
          editedAt: _editedAt,
          deletedAt: _deletedAt,
          status: _status,
          ...messagePatch
        } = event.message ?? {}
        patchMessage(targetId, {
          ...messagePatch,
          ...(event.reactions ? { reactions: event.reactions } : {}),
          ...(event.body !== undefined ? { body: event.body } : {}),
          ...(event.editedAt !== undefined ? { editedAt: event.editedAt } : {}),
          ...(event.deletedAt !== undefined
            ? { deletedAt: event.deletedAt }
            : {}),
          ...(event.status ? { status: event.status } : {}),
        })
      }
      if (event.type === 'inbox.message' && event.message?.kind === 'inbound') {
        emitInboxRead(conversation.id)
      }
      if (event.type === 'inbox.message' && event.message) {
        // Outbound status update (QUEUED -> SENT/DELIVERED/READ/
        // FAILED) for a row already on screen: apply immediately,
        // do not wait for the conversation refetch.
        const incoming = event.message
        setResumed((current) => applyInboxMessage(current, incoming))
        // The real row acknowledges our optimistic copy — drop it so a
        // later ack error cannot resurrect it as a duplicate Failed.
        if (incoming.clientMessageId) {
          setOptimistic((current) =>
            current.filter(
              (m) => m.clientMessageId !== incoming.clientMessageId,
            ),
          )
        }
      }
      if (event.type === 'inbox.viewer-request' && event.from) {
        setHandoverRequest({ userId: event.from.userId, name: event.from.name })
      }
      if (event.type === 'inbox.viewer-evicted') {
        toast.info(
          event.by?.name
            ? `${event.by.name} took over this conversation.`
            : 'Another admin took over this conversation.',
        )
        onBack()
      }
    })
    return () => {
      cancelled = true
      unsubscribe()
      clearInterval(heartbeatTimer)
      if (typingStopTimer.current) clearTimeout(typingStopTimer.current)
      void postInboxTyping(conversation.id, false)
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
      if (page.readThrough) applyReadThrough(page.readThrough)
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
    // Same row can arrive stale (send mutation's QUEUED copy in
    // `resumed`) and fresh (refetched SENT): merge by status rank so
    // Sending… never shadows Sent/Failed (Boss 2026-12-16).
    const deduped = dedupeInboxMessages([
      ...olderMessages,
      ...conversation.messages,
      ...resumed,
    ])
    const byId = new Map(deduped.map((message) => [message.id, message]))
    const clientIds = new Set(
      deduped
        .map((message) => message.clientMessageId)
        .filter((id): id is string => Boolean(id)),
    )
    for (const message of optimistic) {
      if (!clientIds.has(message.clientMessageId ?? message.id)) byId.set(message.id, message)
    }
    return [...byId.values()]
      // No empty bubbles: rows with no body/media/catalog/quote
      // (e.g. failed template placeholders) never render blank.
      .filter((message) => !isEmptyInboxMessage(message))
      .map((message) =>
        messagePatches[message.id]
          ? { ...message, ...messagePatches[message.id] }
          : message,
      )
      .sort((a, b) =>
        String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')),
      )
  }, [olderMessages, conversation.messages, resumed, optimistic, messagePatches])

  const readThroughIndex = readThrough
    ? visibleMessages.findIndex((m) => m.id === readThrough)
    : -1
  const seenThrough = (message: InboxMessage, index: number) => {
    if (!readThrough) return false
    if (readThroughIndex >= 0) return index <= readThroughIndex
    const watermark = Date.parse(readThrough)
    return (
      !Number.isNaN(watermark) &&
      Boolean(message.createdAt) &&
      Date.parse(message.createdAt!) <= watermark
    )
  }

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
      if (!input.attachment && !input.catalogProductIds?.length) {
        storePendingSends(conversation.id, [
          ...loadPendingSends(conversation.id).filter((s) => s.clientMessageId !== input.clientMessageId),
          { body: input.body, kind: input.kind, clientMessageId: input.clientMessageId, replyToMessageId: input.replyToMessageId },
        ])
      }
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
      void postInboxTyping(conversation.id, false)
    },
    onSuccess: (message, input) => {
      storePendingSends(conversation.id, loadPendingSends(conversation.id).filter((s) => s.clientMessageId !== input.clientMessageId))
      setOptimistic((current) =>
        current.filter((m) => m.clientMessageId !== input.clientMessageId),
      )
      setResumed((current) => applyInboxMessage(current, message))
      invalidate()
    },
    onError: async (_error, input) => {
      // The ack can fail after the server already created (and even
      // delivered) the row — Boss 2026-12-16 18:20: one POST 201, text
      // delivered, admin still toasted "Could not send reply" and
      // showed Failed until reload. Reconcile by clientMessageId
      // before claiming failure.
      try {
        const page = await inboxApi.messages(conversation.id, { limit: 50 })
        const found = page.items.find(
          (m) => m.clientMessageId === input.clientMessageId,
        )
        if (found) {
          storePendingSends(conversation.id, loadPendingSends(conversation.id).filter((s) => s.clientMessageId !== input.clientMessageId))
          setOptimistic((current) =>
            current.filter((m) => m.clientMessageId !== input.clientMessageId),
          )
          setResumed((current) => applyInboxMessage(current, found))
          invalidate()
          if (
            (found.status ?? '').toUpperCase() === 'FAILED' &&
            !found.externalMessageId
          ) {
            toast.error(
              found.lastError ??
                serverChatErrorMessage(_error, 'Could not send the reply.'),
            )
          }
          return
        }
      } catch {
        // Reconcile unavailable — fall through to the honest failure.
      }
      storePendingSends(conversation.id, loadPendingSends(conversation.id).filter((s) => s.clientMessageId !== input.clientMessageId))
      setOptimistic((current) =>
        current.map((m) =>
          m.clientMessageId === input.clientMessageId
            ? { ...m, pending: false, failed: true }
            : m,
        ),
      )
      toast.error(serverChatErrorMessage(_error, input.kind === 'note' ? 'Could not save the note.' : 'Could not send the reply.'))
    },
  })

  const resumedPendingRef = useRef(false)
  useEffect(() => {
    if (resumedPendingRef.current) return
    resumedPendingRef.current = true
    for (const pending of loadPendingSends(conversation.id)) {
      // A queued reply must not resurrect into a disconnected
      // account; it stays stored and resumes after reconnect.
      if (disconnected && pending.kind === 'reply') continue
      sendMutation.mutate(pending)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation.id])

  const newClientMessageId = () =>
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `c-${Date.now()}-${Math.random().toString(36).slice(2)}`

  const submitReply = () => {
    if (disconnected && kind === 'reply') {
      toast.error(disconnectText)
      return
    }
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
    if (disconnected) {
      toast.error(disconnectText)
      return
    }
    if (sendMutation.isPending || uploading) return
    const localError = chatFileError(file, durationSeconds)
    if (localError) {
      toast.error(localError)
      return
    }
    setFailedUpload(null)
    setUploading(true)
    setUploadName(file.name)
    setUploadPct(null)
    const controller = new AbortController()
    uploadAbortRef.current = controller
    try {
      const prepared = await prepareChatImage(file)
      const attachment = await uploadInboxMedia(conversation.id, prepared, durationSeconds, {
        signal: controller.signal,
        onProgress: setUploadPct,
      })
      sendMutation.mutate({
        body: '',
        kind: 'reply',
        clientMessageId: newClientMessageId(),
        // Quote survives an attachment send, same as a text reply.
        replyToMessageId: replyTarget?.id,
        attachment,
      })
    } catch (error) {
      const code = (error as { code?: string; name?: string } | null)?.code
      const name = (error as { name?: string } | null)?.name
      if (code === 'ERR_CANCELED' || name === 'CanceledError' || name === 'AbortError') {
        toast(bn ? 'আপলোড বাতিল হয়েছে' : 'Upload cancelled')
      } else {
        const message =
          code === 'ECONNABORTED'
            ? bn
              ? 'আপলোডে বেশি সময় লাগছে — আবার চেষ্টা করুন'
              : 'Upload timed out — please retry'
            : serverChatErrorMessage(error, bn ? 'ফাইল আপলোড করা যায়নি' : 'Could not upload that file.')
        setFailedUpload({ file, durationSeconds, message })
        toast.error(message)
      }
    } finally {
      setUploading(false)
      setUploadPct(null)
      uploadAbortRef.current = null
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

  /** Own reaction on a message, if any (staff side, by user id). */
  const ownReaction = (message: InboxMessage) =>
    currentUserId
      ? message.reactions?.find((r) => r.actorUserId === currentUserId)
      : undefined

  const reactionMutation = useMutation({
    mutationFn: (input: { message: InboxMessage; emoji: string }) =>
      inboxApi.reactToMessage(conversation.id, input.message.id, input.emoji),
    onMutate: (input) => {
      const previous = input.message.reactions ?? []
      const withoutOwn = previous.filter(
        (r) => !currentUserId || r.actorUserId !== currentUserId,
      )
      patchMessage(input.message.id, {
        reactions: input.emoji
          ? [
              ...withoutOwn,
              { emoji: input.emoji, actorType: 'staff', actorUserId: currentUserId ?? null },
            ]
          : withoutOwn,
      })
      return { previous }
    },
    onSuccess: (patch, input) => {
      if (patch.reactions) patchMessage(input.message.id, { reactions: patch.reactions })
    },
    onError: (_error, input, context) => {
      if (context) patchMessage(input.message.id, { reactions: context.previous })
      toast.error('Could not update that reaction.')
    },
  })

  /** Toggle: tapping my current emoji removes it (empty emoji). */
  const toggleReaction = (message: InboxMessage, emoji: string) => {
    setReactionPickerId(null)
    reactionMutation.mutate({
      message,
      emoji: ownReaction(message)?.emoji === emoji ? '' : emoji,
    })
  }

  const editMutation = useMutation({
    mutationFn: (input: { message: InboxMessage; body: string }) =>
      inboxApi.editMessage(conversation.id, input.message.id, input.body),
    onMutate: (input) => {
      patchMessage(input.message.id, {
        body: input.body,
        editedAt: new Date().toISOString(),
      })
      setEditingId(null)
      return { previousBody: input.message.body, previousEditedAt: input.message.editedAt }
    },
    onSuccess: (patch, input) => {
      patchMessage(input.message.id, {
        ...(patch.body !== undefined ? { body: patch.body } : {}),
        ...(patch.editedAt !== undefined ? { editedAt: patch.editedAt } : {}),
      })
      invalidate()
    },
    onError: (_error, input, context) => {
      if (context) {
        patchMessage(input.message.id, {
          body: context.previousBody,
          editedAt: context.previousEditedAt ?? null,
        })
      }
      toast.error('Could not edit that message.')
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (message: InboxMessage) =>
      inboxApi.deleteMessage(conversation.id, message.id),
    onMutate: (message) => {
      patchMessage(message.id, { deletedAt: new Date().toISOString() })
      setConfirmDeleteId(null)
      return { previousDeletedAt: message.deletedAt }
    },
    onSuccess: (patch, message) => {
      if (patch.deletedAt !== undefined) {
        patchMessage(message.id, { deletedAt: patch.deletedAt })
      }
      invalidate()
    },
    onError: (_error, message, context) => {
      patchMessage(message.id, {
        deletedAt: context?.previousDeletedAt ?? null,
      })
      toast.error('Could not delete that message.')
    },
  })

  const toggleRecording = async () => {
    if (recording) {
      recorderRef.current?.stop()
      return
    }
    // TikTok media send is link-as-text only today — a voice note
    // must never go out as a fake file link (backend guard agrees).
    if (conversation.channel === 'TIKTOK') {
      toast.error(
        bn
          ? 'TikTok-এ এখনো ভয়েস মেসেজ পাঠানো যায় না — লিখে পাঠান'
          : 'Voice messages cannot be sent on TikTok yet — please type instead.',
      )
      return
    }
    if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      toast.error(
        bn
          ? 'এই ব্রাউজারে ভয়েস রেকর্ড করা যাচ্ছে না'
          : 'Voice recording is not available in this browser.',
      )
      return
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      // Prefer containers Messenger/Instagram/WhatsApp accept
      // (MP4, then OGG/Opus); WebM is the Chrome fallback.
      const mimeType = pickVoiceRecorderMimeType((mime) =>
        MediaRecorder.isTypeSupported(mime),
      )
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream)
      chunksRef.current = []
      recorder.ondataavailable = (event) => {
        if (event.data.size) chunksRef.current.push(event.data)
      }
      recorder.onstop = () => {
        if (recordingTimerRef.current) clearTimeout(recordingTimerRef.current)
        stream.getTracks().forEach((t) => t.stop())
        setRecording(false)
        const durationSeconds = Math.max(
          1,
          Math.round((Date.now() - recordingStartedAtRef.current) / 1000),
        )
        const type = recorder.mimeType || mimeType || 'audio/webm'
        const blob = new Blob(chunksRef.current, { type })
        if (blob.size > 0) {
          // Preview before send: listen, delete, or send — the old
          // flow auto-sent a .webm the moment recording stopped.
          const file = new File(
            [blob],
            `voice-${Date.now()}.${voiceFileExtension(type)}`,
            { type },
          )
          setVoicePreview({ file, url: URL.createObjectURL(blob), durationSeconds })
        }
      }
      recorderRef.current = recorder
      recorder.start()
      recordingStartedAtRef.current = Date.now()
      // Voice messages cap at 2 minutes — stop automatically.
      recordingTimerRef.current = setTimeout(() => recorder.stop(), CHAT_VOICE_MAX_SECONDS * 1000)
      setRecording(true)
    } catch (error) {
      const name = (error as { name?: string } | null)?.name
      toast.error(
        name === 'NotAllowedError' || name === 'SecurityError'
          ? bn
            ? 'মাইক্রোফোনের অনুমতি দেওয়া হয়নি — ব্রাউজারের সেটিংস থেকে অনুমতি দিন'
            : 'Microphone permission was denied — allow it in your browser settings to record.'
          : name === 'NotFoundError' || name === 'OverconstrainedError'
            ? bn
              ? 'কোনো মাইক্রোফোন পাওয়া যায়নি'
              : 'No microphone was found on this device.'
            : bn
              ? 'মাইক্রোফোন চালু করা যায়নি'
              : 'Microphone is not available.',
      )
    }
  }

  const sendCatalog = (productIds: string[]) => {
    if (disconnected) {
      toast.error(disconnectText)
      return
    }
    if (sendMutation.isPending || !productIds.length) return
    sendMutation.mutate({
      body: '',
      kind: 'reply',
      clientMessageId: newClientMessageId(),
      // Quote survives a catalog send, same as a text reply.
      replyToMessageId: replyTarget?.id,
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

  /** Send is active only when there is text to send (media sends
      immediately from the attach menu, so nothing staged is needed). */
  const replyBlocked = disconnected && kind === 'reply'
  const canSend = draft.trim().length > 0 && !replyBlocked

  /**
   * Quick-replies input: typing `/shortcut` (or `/search text`) in the
   * composer lists matching saved replies above it; Enter or a tap
   * replaces the draft with the reply body.
   */
  const quickReplyQuery =
    kind === 'reply' && draft.startsWith('/') && !draft.includes('\n')
      ? draft.slice(1)
      : null
  const quickReplies =
    quickReplyQuery !== null
      ? filterSavedReplies(savedReplies, quickReplyQuery, false).slice(0, 6)
      : []
  const searchedSavedReplies = filterSavedReplies(
    savedReplies,
    savedReplySearch,
  )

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
          <CustomerAvatar
            name={conversation.customerName}
            profilePictureUrl={conversation.customerProfilePictureUrl}
            avatarSeed={conversation.customerAvatarSeed ?? conversation.id}
            className='size-9'
          />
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

        {disconnected && (
          <div
            key={bn ? 'bn' : 'en'}
            role='status'
            data-no-translate
            className='flex shrink-0 items-center gap-2 border-b bg-warning-soft px-3 py-1.5 text-xs font-medium'
          >
            <span className='shrink-0 rounded-full bg-warning px-1.5 py-px text-[10px] font-semibold text-foreground'>
              {bn ? 'ডিসকানেক্ট' : 'Disconnected'}
            </span>
            <span className='min-w-0'>{disconnectText}</span>
          </div>
        )}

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
              conversationId={conversation.id}
              customer={conversation.customer}
              responseTime={conversation.responseTime}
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
          {visibleMessages.length > 0 &&
            (typeof nextCursor === 'string' ||
              (nextCursor === undefined &&
                ((conversation.totalMessages !== undefined &&
                  conversation.totalMessages > visibleMessages.length) ||
                  conversation.messages.length >= 50))) && (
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
                // Attribution only on author change: the sender's name
                // appears once, above the first message of their run —
                // never under every message. Full attribution (name +
                // role, time, status, channel, type) lives in the
                // click-to-open detail popover on each bubble.
                const authorKey = (m: InboxMessage) => m.senderUserId || m.senderName || m.kind
                const authorName =
                  message.senderName ?? (inbound ? conversation.customerName : 'Staff')
                const showAuthor =
                  !previous ||
                  previous.kind !== message.kind ||
                  authorKey(previous) !== authorKey(message) ||
                  !previous.createdAt ||
                  !message.createdAt ||
                  new Date(message.createdAt).getTime() - new Date(previous.createdAt).getTime() > 5 * 60_000
                const showMeta = !next || next.kind !== message.kind || authorKey(next) !== authorKey(message) || !next.createdAt || !message.createdAt || new Date(next.createdAt).getTime() - new Date(message.createdAt).getTime() > 5 * 60_000
                const detailOpen = detailMessageId === message.id
                const replyCount = visibleMessages.filter((m) => m.replyToMessageId === message.id).length
                const deleted = Boolean(message.deletedAt)
                const isOwn =
                  Boolean(currentUserId) &&
                  message.senderUserId === currentUserId
                // Edit/delete exist only on the website channel and
                // only for my own sent replies — external platforms
                // forbid both (the detail popover says so honestly).
                const canEditDelete =
                  conversation.channel === 'WEBSITE' &&
                  isOwn &&
                  !inbound &&
                  !note &&
                  !deleted &&
                  !message.pending &&
                  Boolean(message.body)
                const canReact = !note && !deleted && !message.pending && !disconnected
                const myReaction = ownReaction(message)
                const reactionGroups = [...(message.reactions ?? [])].reduce(
                  (groups, reaction) => {
                    const group = groups.get(reaction.emoji) ?? {
                      count: 0,
                      own: false,
                    }
                    group.count += 1
                    if (currentUserId && reaction.actorUserId === currentUserId) {
                      group.own = true
                    }
                    groups.set(reaction.emoji, group)
                    return groups
                  },
                  new Map<string, { count: number; own: boolean }>(),
                )
                const statusLabel = messageStatusLabel(
                  message,
                  seenThrough(message, index),
                )
                const editing = editingId === message.id
                const imageOnly =
                  !note && !deleted && !editing && isImageOnlyMessage(message)
                const confirmingDelete = confirmDeleteId === message.id
                const canCopy = Boolean(
                  copyableMessageText(message) || message.attachment?.url,
                )
                const messageActions = (canReact || canEditDelete || canCopy) && (
                  <span className='flex shrink-0 items-center gap-0.5 self-center'>
                    {(canReact || canCopy) && (
                      <Popover
                        open={reactionPickerId === message.id}
                        onOpenChange={(open) =>
                          setReactionPickerId(open ? message.id : null)
                        }
                      >
                        <PopoverTrigger asChild>
                          <button
                            type='button'
                            aria-label='React to this message'
                            title='React'
                            className='flex size-6 items-center justify-center rounded-full text-muted-foreground opacity-70 transition-opacity hover:bg-muted hover:text-foreground hover:opacity-100 focus-visible:opacity-100 group-hover/msg:opacity-100'
                          >
                            <SmilePlus className='size-3.5' aria-hidden />
                          </button>
                        </PopoverTrigger>
                        <PopoverContent
                          align={inbound ? 'start' : 'end'}
                          side='top'
                          className='flex w-auto flex-col gap-0.5 p-1'
                        >
                          {canReact && (
                          <span className='flex gap-0.5'>
                          {REACTION_EMOJIS.map((emoji) => (
                            <button
                              key={emoji}
                              type='button'
                              aria-label={`React with ${emoji}`}
                              aria-pressed={myReaction?.emoji === emoji}
                              title={
                                myReaction?.emoji === emoji
                                  ? 'Remove my reaction'
                                  : `React ${emoji}`
                              }
                              onClick={() => toggleReaction(message, emoji)}
                              className={cn(
                                'flex size-8 items-center justify-center rounded-full text-base hover:bg-muted',
                                myReaction?.emoji === emoji &&
                                  'bg-primary-soft ring-1 ring-primary',
                              )}
                            >
                              {emoji}
                            </button>
                          ))}
                          </span>
                          )}
                          {(canCopy || (!note && !deleted)) && (
                            <span className='flex gap-0.5 border-t pt-0.5'>
                              {canCopy && (
                                <button
                                  type='button'
                                  onClick={() => void copyMessage(message)}
                                  className='flex flex-1 items-center justify-center gap-1 rounded-[4px] px-2 py-1 text-xs font-medium hover:bg-muted'
                                >
                                  <Copy className='size-3.5' aria-hidden />
                                  {bn ? 'কপি করুন' : 'Copy'}
                                </button>
                              )}
                              {!note && !deleted && (
                                <button
                                  type='button'
                                  onClick={() => {
                                    setReactionPickerId(null)
                                    setReplyTarget(message)
                                  }}
                                  className='flex flex-1 items-center justify-center gap-1 rounded-[4px] px-2 py-1 text-xs font-medium hover:bg-muted'
                                >
                                  <CornerUpLeft className='size-3.5' aria-hidden />
                                  {bn ? 'রিপ্লাই দিন' : 'Reply'}
                                </button>
                              )}
                            </span>
                          )}
                        </PopoverContent>
                      </Popover>
                    )}
                    {canCopy && (
                      <button
                        type='button'
                        aria-label={bn ? 'মেসেজ কপি করুন' : 'Copy message'}
                        title={bn ? 'কপি করুন' : 'Copy'}
                        onClick={() => void copyMessage(message)}
                        className='hidden size-6 items-center justify-center rounded-full text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 group-hover/msg:opacity-100 md:flex'
                      >
                        <Copy className='size-3.5' aria-hidden />
                      </button>
                    )}
                    {canEditDelete && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <button
                            type='button'
                            aria-label='Message actions'
                            title='Message actions'
                            className='flex size-6 items-center justify-center rounded-full text-muted-foreground opacity-70 transition-opacity hover:bg-muted hover:text-foreground hover:opacity-100 focus-visible:opacity-100 group-hover/msg:opacity-100'
                          >
                            <MoreHorizontal className='size-3.5' aria-hidden />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent
                          align={inbound ? 'start' : 'end'}
                          className='w-36'
                        >
                          <DropdownMenuItem
                            onSelect={() => {
                              setEditDraft(message.body)
                              setEditingId(message.id)
                            }}
                          >
                            <Pencil className='size-3.5' aria-hidden />
                            Edit
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onSelect={() => setConfirmDeleteId(message.id)}
                            className='text-destructive focus:text-destructive'
                          >
                            <Trash2 className='size-3.5' aria-hidden />
                            Delete
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </span>
                )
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
                        {new Date(message.createdAt as string).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Dhaka' })}
                      </span>
                    )}
                    {showAuthor && (
                      <span className='px-1 pb-0.5 text-[10px] font-medium text-muted-foreground'>
                        {authorName}
                      </span>
                    )}
                    <div className='group/msg flex w-fit max-w-[92%] items-center gap-0.5 sm:max-w-[76%]'>
                      {!inbound && messageActions}
                      <Popover
                        open={detailOpen}
                        onOpenChange={(open) => setDetailMessageId(open ? message.id : null)}
                      >
                        <PopoverTrigger asChild>
                          <div
                            role='button'
                            tabIndex={0}
                            aria-label={`Message details for ${authorName}`}
                            title='Click for message details'
                            onKeyDown={(e) => {
                              if (editing || confirmingDelete) return
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                setDetailMessageId(detailOpen ? null : message.id)
                              }
                            }}
                            className={cn(
                              'min-w-0 cursor-pointer rounded-[4px] px-2.5 py-1.5 text-sm whitespace-pre-wrap break-words outline-none select-none [-webkit-touch-callout:none] focus-visible:ring-2 focus-visible:ring-ring/50',
                              inbound && 'bg-muted text-foreground',
                              !inbound &&
                                !note &&
                                !deleted &&
                                'bg-primary text-primary-foreground',
                              note &&
                                'border border-warning/40 bg-warning-soft text-foreground',
                              deleted && 'bg-muted text-muted-foreground',
                              // Photo/sticker only: the image IS the
                              // bubble — no frame, padding or colour
                              // behind it (Boss 2026-12-16).
                              imageOnly &&
                                'rounded-[4px] bg-transparent p-0 text-foreground',
                              highlightId === message.id && 'ring-2 ring-primary',
                            )}
                          >
                            {note && (
                              <span className='mb-0.5 flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground'>
                                <StickyNote className='size-3' aria-hidden />
                                Internal note
                              </span>
                            )}
                            {editing ? (
                              <span
                                className='block w-56 max-w-full select-text [-webkit-touch-callout:default]'
                                onClick={(e) => e.stopPropagation()}
                              >
                                <Textarea
                                  value={editDraft}
                                  onChange={(e) => setEditDraft(e.target.value)}
                                  aria-label='Edit message'
                                  rows={2}
                                  autoFocus
                                  className='min-h-9 bg-background text-sm text-foreground'
                                />
                                <span className='mt-1 flex justify-end gap-1'>
                                  <Button
                                    size='sm'
                                    variant='ghost'
                                    className='h-7 px-2 text-xs'
                                    onClick={() => setEditingId(null)}
                                  >
                                    Cancel
                                  </Button>
                                  <Button
                                    size='sm'
                                    className='h-7 px-2 text-xs'
                                    disabled={
                                      !editDraft.trim() ||
                                      editDraft.trim() === message.body ||
                                      editMutation.isPending
                                    }
                                    onClick={() =>
                                      editMutation.mutate({
                                        message,
                                        body: editDraft.trim(),
                                      })
                                    }
                                  >
                                    Save
                                  </Button>
                                </span>
                              </span>
                            ) : confirmingDelete ? (
                              <span
                                className='block'
                                onClick={(e) => e.stopPropagation()}
                              >
                                <span className='block text-xs font-medium'>
                                  Delete this message?
                                </span>
                                <span className='mt-1 flex justify-end gap-1'>
                                  <Button
                                    size='sm'
                                    variant='ghost'
                                    className='h-7 px-2 text-xs'
                                    onClick={() => setConfirmDeleteId(null)}
                                  >
                                    Keep
                                  </Button>
                                  <Button
                                    size='sm'
                                    variant='destructive'
                                    className='h-7 px-2 text-xs'
                                    disabled={deleteMutation.isPending}
                                    onClick={() => deleteMutation.mutate(message)}
                                  >
                                    Delete
                                  </Button>
                                </span>
                              </span>
                            ) : message.failed && !message.body?.trim() && !message.attachment ? (
                              <span className='block text-xs font-medium'>
                                {failedMessageLabel(message.lastError, bn)}
                              </span>
                            ) : (
                              <MessageBody
                                message={message}
                                onReply={note || deleted ? undefined : setReplyTarget}
                                onLongPress={
                                  canReact || canCopy
                                    ? (m) => setReactionPickerId(m.id)
                                    : undefined
                                }
                                conversationId={conversation.id}
                                customer={conversation.customer}
                                onCollected={invalidate}
                                onAddProduct={(product) => {
                                  setOrderPrefill(product)
                                  setOrderDialogOpen(true)
                                }}
                                onJumpToMessage={jumpToMessage}
                              />
                            )}
                          </div>
                        </PopoverTrigger>
                        <PopoverContent
                          align={inbound ? 'start' : 'end'}
                          side='bottom'
                          className='w-60 p-2.5 text-xs'
                        >
                          <MessageDetail
                            message={message}
                            conversation={conversation}
                            replyCount={replyCount}
                            onJumpToMessage={jumpToMessage}
                            onClose={() => setDetailMessageId(null)}
                            onRemoveMedia={(m) => removeMediaMutation.mutate(m)}
                          />
                        </PopoverContent>
                      </Popover>
                      {inbound && messageActions}
                    </div>
                    {!deleted && reactionGroups.size > 0 && (
                      <span className='mt-0.5 flex flex-wrap gap-1 px-1'>
                        {[...reactionGroups.entries()].map(([emoji, group]) => (
                          <button
                            key={emoji}
                            type='button'
                            aria-label={`${emoji} reaction, ${group.count}${group.own ? ', including yours — tap to remove' : ' — tap to react'}`}
                            aria-pressed={group.own}
                            title={group.own ? 'Remove my reaction' : `React ${emoji}`}
                            onClick={() => toggleReaction(message, emoji)}
                            className={cn(
                              'inline-flex items-center gap-1 rounded-full border bg-background px-1.5 py-px text-[11px] leading-tight hover:bg-muted',
                              group.own && 'border-primary bg-primary-soft',
                            )}
                          >
                            {emoji}
                            {group.count > 1 && (
                              <span className='font-medium text-muted-foreground'>
                                {group.count}
                              </span>
                            )}
                          </button>
                        ))}
                      </span>
                    )}
                    {(showMeta || statusLabel) && (
                      <span className={cn('mt-0.5 max-w-[85%] px-1 text-[10px] break-words sm:max-w-[70%]', message.failed ? 'text-destructive' : 'text-muted-foreground')}>
                        {[
                          message.failed && message.body?.trim()
                            ? failedMessageLabel(message.lastError, bn)
                            : null,
                          showMeta ? relativeTime(message.createdAt) : null,
                          statusLabel && !message.failed
                            ? statusLabel
                            : null,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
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
        {/* Composer — at most two rows: (1) compact Reply/Note tabs,
            with the reply-to chip inline when replying; (2) attach (+)
            menu, full-width auto-growing textarea (1–4 lines),
            saved-replies icon, icon-only send. No separate Saved
            replies row, no wide Catalog button crowding the input. */}
        {!locked && (
        <div className='shrink-0 border-t px-2.5 pt-1.5 pb-[max(0.5rem,env(safe-area-inset-bottom))]'>
          <div className='mb-1.5 flex h-6 items-center gap-1'>
            <div className='flex shrink-0 items-center rounded-[4px] bg-muted p-0.5' role='group' aria-label='Message type'>
              {(['reply', 'note'] as const).map((option) => (
                <button
                  key={option}
                  type='button'
                  onClick={() => setKind(option)}
                  aria-pressed={kind === option}
                  className={cn(
                    'h-5 rounded px-2 text-[11px] font-medium capitalize',
                    kind === option
                      ? 'bg-primary-soft text-primary-ink'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {option === 'reply' ? 'Reply' : 'Note'}
                </button>
              ))}
            </div>
            {replyTarget && kind === 'reply' && (
              <span className='flex min-w-0 flex-1 items-center gap-1 rounded-[4px] bg-muted px-2 py-0.5 text-[11px]'>
                <span className='min-w-0 flex-1 truncate'>
                  <span className='font-semibold'>Replying to</span>{' '}
                  {replyTarget.body || (replyTarget.attachment ? 'a media message' : 'a catalog')}
                </span>
                <button
                  type='button'
                  aria-label='Cancel reply'
                  onClick={() => setReplyTarget(null)}
                  className='shrink-0 rounded text-muted-foreground hover:text-foreground'
                >
                  <X className='size-3.5' aria-hidden />
                </button>
              </span>
            )}
          </div>
          {quickReplyQuery !== null && savedReplies.length > 0 && (
            <div
              className='mb-1.5 overflow-hidden rounded-[4px] border'
              role='listbox'
              aria-label='Quick replies'
            >
              {quickReplies.length === 0 ? (
                <p className='px-2 py-1.5 text-xs text-muted-foreground'>
                  No saved reply matches “/{quickReplyQuery}”.
                </p>
              ) : (
                quickReplies.map((reply) => (
                  <button
                    key={reply.id}
                    type='button'
                    role='option'
                    aria-selected={false}
                    onClick={() => setDraft(reply.body)}
                    className='flex w-full items-center gap-2 px-2 py-1.5 text-left hover:bg-muted'
                  >
                    {reply.shortcut && (
                      <span className='shrink-0 rounded bg-muted px-1.5 py-px text-[10px] font-medium text-muted-foreground'>
                        /{reply.shortcut.replace(/^\//, '')}
                      </span>
                    )}
                    <span className='min-w-0'>
                      <span className='block truncate text-xs font-medium'>
                        {reply.title}
                      </span>
                      <span className='block truncate text-[11px] text-muted-foreground'>
                        {reply.body}
                      </span>
                    </span>
                  </button>
                ))
              )}
            </div>
          )}
          {voicePreview && (
            <div className='mb-1.5 flex items-center gap-2 rounded-[4px] border border-border bg-muted/50 px-2 py-1.5 text-xs'>
              <VoicePlayer src={voicePreview.url} />
              <span className='min-w-0 flex-1 truncate text-muted-foreground'>
                {bn ? 'শুনে তারপর পাঠান' : 'Listen, then send'}
              </span>
              <button
                type='button'
                className='shrink-0 font-medium text-destructive'
                onClick={discardVoicePreview}
                aria-label={bn ? 'রেকর্ডিং মুছে ফেলুন' : 'Delete recording'}
              >
                {bn ? 'মুছুন' : 'Delete'}
              </button>
              <button
                type='button'
                className='shrink-0 rounded-[4px] bg-primary px-2 py-1 font-medium text-primary-foreground disabled:opacity-50'
                disabled={uploading || sendMutation.isPending}
                onClick={() => {
                  const preview = voicePreview
                  discardVoicePreview()
                  void sendAttachment(preview.file, preview.durationSeconds)
                }}
                aria-label={bn ? 'ভয়েস মেসেজ পাঠান' : 'Send voice message'}
              >
                {bn ? 'পাঠান' : 'Send'}
              </button>
            </div>
          )}
          {(uploading || failedUpload) && (
            <div className='mb-1.5 flex items-center gap-2 rounded-[4px] border border-border bg-muted/50 px-2 py-1.5 text-xs'>
              <span className='min-w-0 flex-1 truncate'>
                {uploading
                  ? `${bn ? 'আপলোড হচ্ছে' : 'Uploading'} ${uploadName}${uploadPct != null ? ` — ${uploadPct}%` : '…'}`
                  : failedUpload?.message}
              </span>
              {uploading ? (
                <button
                  type='button'
                  className='shrink-0 font-medium text-destructive'
                  onClick={() => uploadAbortRef.current?.abort()}
                >
                  {bn ? 'বাতিল' : 'Cancel'}
                </button>
              ) : failedUpload ? (
                <>
                  <button
                    type='button'
                    className='shrink-0 font-medium text-primary'
                    onClick={() => void sendAttachment(failedUpload.file, failedUpload.durationSeconds)}
                  >
                    {bn ? 'আবার চেষ্টা' : 'Retry'}
                  </button>
                  <button
                    type='button'
                    className='shrink-0 text-muted-foreground'
                    onClick={() => setFailedUpload(null)}
                    aria-label={bn ? 'বন্ধ করুন' : 'Dismiss'}
                  >
                    <X className='size-3.5' aria-hidden />
                  </button>
                </>
              ) : null}
            </div>
          )}
          <div className='flex items-end gap-1'>
            <input
              ref={fileInputRef}
              type='file'
              accept={CHAT_FILE_ACCEPT}
              className='hidden'
              aria-label='Attach photo, short video, PDF document or voice message'
              onChange={(e) => {
                const file = e.target.files?.[0]
                e.target.value = ''
                if (file) void sendAttachment(file)
              }}
            />
            {kind === 'reply' && !recording && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size='sm'
                    variant='ghost'
                    className='size-9 shrink-0 px-0'
                    disabled={uploading || sendMutation.isPending || replyBlocked}
                    aria-label='Attach photo, video, PDF, voice message or catalog'
                    title='Attach'
                  >
                    <Plus className='size-4' aria-hidden />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align='start' side='top' className='w-48'>
                  <DropdownMenuItem onSelect={() => fileInputRef.current?.click()}>
                    <ImagePlus className='size-3.5' aria-hidden />
                    Photo / video / PDF
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={conversation.channel === 'TIKTOK'}
                    onSelect={() => void toggleRecording()}
                  >
                    <Mic className='size-3.5' aria-hidden />
                    {conversation.channel === 'TIKTOK'
                      ? bn
                        ? 'ভয়েস মেসেজ — TikTok-এ যায় না'
                        : 'Voice message — not on TikTok'
                      : bn
                        ? 'ভয়েস মেসেজ'
                        : 'Voice message'}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => setCatalogOpen(true)}>
                    <LayoutGrid className='size-3.5' aria-hidden />
                    Catalog
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {kind === 'reply' && recording && (
              <Button
                size='sm'
                variant='ghost'
                className='size-9 shrink-0 px-0 text-destructive'
                onClick={() => void toggleRecording()}
                aria-label='Stop voice recording'
                title='Stop recording'
              >
                <Mic className='size-4' aria-hidden />
              </Button>
            )}
            <CatalogPickerDialog
              open={catalogOpen}
              onOpenChange={setCatalogOpen}
              onSend={sendCatalog}
            />
            <Textarea
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value)
                const now = Date.now()
                if (kind === 'reply') {
                  if (now - lastTypingEmit.current > 1500) {
                    lastTypingEmit.current = now
                    void postInboxTyping(
                      conversation.id,
                      Boolean(e.target.value.trim()),
                    )
                  }
                  // Idle for 3s: tell the customer we stopped typing.
                  if (typingStopTimer.current) {
                    clearTimeout(typingStopTimer.current)
                  }
                  typingStopTimer.current = setTimeout(
                    () => void postInboxTyping(conversation.id, false),
                    3000,
                  )
                }
              }}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  quickReplyQuery !== null &&
                  quickReplies.length > 0
                ) {
                  e.preventDefault()
                  setDraft(quickReplies[0].body)
                  return
                }
                if (e.key === 'Escape' && quickReplyQuery !== null) {
                  setDraft('')
                  return
                }
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault()
                  submitReply()
                }
              }}
              disabled={replyBlocked}
              placeholder={
                replyBlocked
                  ? bn
                    ? 'ডিসকানেক্ট — রিপ্লাই বন্ধ'
                    : 'Disconnected — replies off'
                  : kind === 'note'
                  ? bn
                    ? 'ইন্টারনাল নোট — কাস্টমার এটা দেখবে না…'
                    : 'Internal note — the customer will not see this…'
                  : recording
                    ? bn
                      ? 'ভয়েস রেকর্ড হচ্ছে…'
                      : 'Recording voice…'
                    : uploading
                      ? bn
                        ? `আপলোড হচ্ছে${uploadPct != null ? ` ${uploadPct}%` : '…'}`
                        : `Uploading${uploadPct != null ? ` ${uploadPct}%` : '…'}`
                      : bn
                        ? 'রিপ্লাই লিখুন…  (/ দিলে সেভ করা রিপ্লাই)'
                        : 'Write a reply…  (/ for saved replies)'
              }
              aria-label={kind === 'note' ? 'Internal note' : 'Reply'}
              rows={1}
              className='max-h-24 min-h-9 flex-1 resize-none text-sm'
            />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size='sm'
                  variant='ghost'
                  className='size-9 shrink-0 px-0'
                  disabled={replyBlocked}
                  aria-label='Saved replies'
                  title='Saved replies — or type /shortcut in the reply box'
                >
                  <Bookmark className='size-4' aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align='end'
                side='top'
                className='max-h-72 w-[min(280px,calc(100vw-16px))] overflow-y-auto'
              >
                <DropdownMenuLabel className='text-xs'>
                  Insert a saved reply
                </DropdownMenuLabel>
                {savedReplies.length > 0 && (
                  <div className='px-1.5 pb-1.5'>
                    <Input
                      value={savedReplySearch}
                      onChange={(e) => setSavedReplySearch(e.target.value)}
                      onKeyDown={(e) => e.stopPropagation()}
                      placeholder='Search title, shortcut or text…'
                      aria-label='Search saved replies'
                      className='h-8 text-xs'
                    />
                  </div>
                )}
                {savedReplies.length === 0 ? (
                  <p className='px-2 py-1.5 text-xs text-muted-foreground'>
                    No saved replies yet. Create them under Saved Replies.
                  </p>
                ) : searchedSavedReplies.length === 0 ? (
                  <p className='px-2 py-1.5 text-xs text-muted-foreground'>
                    No saved reply matches that search.
                  </p>
                ) : (
                  searchedSavedReplies.map((reply) => (
                    <DropdownMenuItem
                      key={reply.id}
                      onSelect={() => {
                        setSavedReplySearch('')
                        setDraft((current) =>
                          current && !current.startsWith('/')
                            ? `${current}\n${reply.body}`
                            : reply.body,
                        )
                      }}
                      className='flex flex-col items-start gap-0.5'
                    >
                      <span className='flex items-center gap-1.5 text-xs font-medium'>
                        {reply.title}
                        {reply.shortcut && (
                          <span className='rounded bg-muted px-1.5 py-px text-[10px] font-medium text-muted-foreground'>
                            /{reply.shortcut.replace(/^\//, '')}
                          </span>
                        )}
                      </span>
                      <span className='line-clamp-2 text-[11px] text-muted-foreground'>
                        {reply.body}
                      </span>
                    </DropdownMenuItem>
                  ))
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              size='sm'
              className='size-9 shrink-0 rounded-full px-0'
              disabled={!canSend || sendMutation.isPending || uploading}
              onClick={submitReply}
              aria-label={kind === 'note' ? 'Save note' : 'Send reply'}
              title={kind === 'note' ? 'Save note' : 'Send'}
            >
              <Send className='size-4' aria-hidden />
            </Button>
          </div>
        </div>
        )}
      </div>

      {/* Customer panel, wide screens */}
      <aside className='hidden w-72 shrink-0 border-l xl:block'>
        <CustomerPanel
          conversationId={conversation.id}
          customer={conversation.customer}
          responseTime={conversation.responseTime}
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
