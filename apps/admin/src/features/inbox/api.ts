import { io, type Socket } from 'socket.io-client'
import { apiClient } from '@/lib/api-client'

/**
 * Unified Inbox V1 API client.
 *
 * Channels are Messenger, Instagram, WhatsApp, TikTok and Website chat.
 * There is deliberately no email channel. Every call hits the real
 * backend; the UI renders honest empty / not-configured states instead
 * of mock conversations.
 *
 * Response shapes are normalised defensively (bare array, `{ items }`,
 * `{ data }` envelopes and a few field aliases) so a minor backend
 * naming difference does not blank the workspace. Writes use one
 * canonical key set, documented per call below.
 */

export const INBOX_FEATURE = 'admin_unified_inbox'
export const INBOX_PERMISSION = 'view_inbox'

export const INBOX_CHANNELS = [
  'MESSENGER',
  'INSTAGRAM',
  'WHATSAPP',
  'TIKTOK',
  'WEBSITE',
] as const

export type InboxChannel = (typeof INBOX_CHANNELS)[number]

/** Per-channel micro add-on keys (packaging slice C). */
export const INBOX_CHANNEL_FEATURES: Record<InboxChannel, string> = {
  MESSENGER: 'inbox_facebook',
  INSTAGRAM: 'inbox_instagram',
  WHATSAPP: 'inbox_whatsapp',
  TIKTOK: 'inbox_tiktok',
  WEBSITE: 'inbox_website_chat',
}

export const CHANNEL_LABELS: Record<InboxChannel, string> = {
  MESSENGER: 'Messenger',
  INSTAGRAM: 'Instagram',
  WHATSAPP: 'WhatsApp',
  TIKTOK: 'TikTok',
  WEBSITE: 'Website',
}

export const CONVERSATION_STATUSES = [
  'OPEN',
  'PENDING',
  'RESOLVED',
] as const

export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number]

export interface InboxOverview {
  totalConversations?: number
  openCount?: number
  unreadCount?: number
  queues?: {
    all: number; unread: number; unassigned: number; mine: number
    waiting: number; open: number; pending: number; resolved: number
  }
  byChannel?: Record<string, number>
  byConnection?: { connectionId: string; total: number; unreadTotal: number }[]
  [key: string]: unknown
}

export interface SalesChannelEntityOption {
  id: string
  channel: string
  platform?: string | null
  inboxChannel?: InboxChannel | null
  name: string
  username?: string | null
  phone?: string | null
  link?: string | null
  isActive: boolean
  linkedConnectionId?: string | null
  connections?: {
    id: string; channel: string; status: string
    displayName?: string | null; externalAccountId?: string | null
  }[]
}

export interface ChannelState {
  channel: InboxChannel
  /** Raw backend status, e.g. connected / not_connected / not_configured. */
  status: string
  connected: boolean
  enabled: boolean
  configured?: boolean
  accountName?: string
  message?: string
  /** One row per connected account; absent on a not-set-up placeholder. */
  connectionId?: string
  externalAccountId?: string
  displayName?: string
  /** Provider profile picture (Page/IG/WhatsApp/TikTok), default logo. */
  profilePictureUrl?: string
  lastError?: string
  connectedAt?: string
  oauthConfigured?: boolean
  /** Website live chat needs the Storefront feature (Boss 2026-12-06). */
  requiresStorefront?: boolean
  storefrontEnabled?: boolean
  salesChannelEntityId?: string
  salesChannelEntity?: {
    id: string; name: string; platform?: string | null
    username?: string | null; phone?: string | null
    logoUrl?: string | null
  } | null
}

export interface ConnectIntentResult {
  status?: string
  message?: string
  url?: string
  connectUrl?: string
  configured?: boolean
  oauthConfigured?: boolean
  connectedCount?: number
  salesChannelEntityId?: string | null
  /** Legacy; WhatsApp now connects via the central connectUrl page. */
  embeddedSignup?: {
    appId: string; configId: string; state: string
  } | null
}

export interface MessagePage {
  /** Newest-first, as returned by the cursor endpoint. */
  items: InboxMessage[]
  nextCursor: string | null
  /** Customer read watermark (ISO) restoring Seen on reload. */
  readThrough?: string | null
  customerReadThroughAt?: string | null
  staffReadThroughAt?: string | null
}

export interface InboxRealtimeEvent {
  id?: string
  type?: string
  conversationId?: string
  channel?: string
  message?: InboxMessage
  /** Patch-style events (reaction / message-updated) may carry only these. */
  messageId?: string
  reactions?: MessageReaction[]
  body?: string
  editedAt?: string | null
  deletedAt?: string | null
  status?: string
  actor?: 'admin' | 'visitor'
  typing?: boolean
  presence?: { admins: number; visitors: number }
  readThrough?: string
  viewer?: { userId: string; name: string; since?: string } | null
  from?: { userId: string; name: string }
  by?: { userId: string; name: string }
  at?: string
}

export interface ConversationSummary {
  id: string
  channel: InboxChannel | string
  status: string
  customerName: string
  customerPhone?: string
  /** Real provider/Live Chat photo; absent = generated avatar. */
  customerProfilePictureUrl?: string | null
  /** Opaque stable seed for the deterministic generated avatar. */
  customerAvatarSeed?: string
  lastMessagePreview?: string
  lastMessageAt?: string
  unreadCount: number
  assigneeId?: string | null
  assigneeName?: string
  /** Staff member currently viewing this conversation (presence lock). */
  viewer?: { userId: string; name: string; since?: string } | null
  tags: string[]
  connectionId?: string
  accountName?: string
  /** Phase 7 source EcoMate Website (website chat only). */
  websiteId?: string | null
  websiteNameSnapshot?: string | null
  /** CONNECTED / DISCONNECTED / ERROR of the owning account row.
   * History stays readable when disconnected; reply is blocked. */
  connectionStatus?: string | null
  connectionExternalAccountId?: string | null
  salesChannelEntityId?: string
  salesChannelEntityName?: string
  salesChannelEntityUsername?: string | null
  salesChannelEntityPhone?: string | null
  /** Customer read watermark (message id or ISO time), when reported. */
  readThrough?: string | null
  waitingMinutes?: number | null
  priority?: 'urgent' | 'high' | 'normal' | string
  /** Response-time insight: customer message → first staff reply. */
  responseTime?: ResponseTimeStats | null
}

export interface StaffPerformanceTeam {
  handled: number
  replies: number
  resolved: number
  medianFirstReplySeconds: number | null
  medianHandlingSeconds: number | null
  waitingNow: number
  longestWaitingSeconds: number | null
  waitingUnassigned: number
  avgReplySeconds: number | null
  fastestReplySeconds: number | null
  slowestReplySeconds: number | null
  replySamples: number
  p90FirstReplySeconds: number | null
  firstReplySamples: number
  medianReplySeconds: number | null
  p90ReplySeconds: number | null
  medianWaitingSeconds: number | null
  p90WaitingSeconds: number | null
  slaBreachPct: number | null
  resolutionSlaBreachPct: number | null
  waitingSlaBreach: number
}

export interface InboxAnalyticsConfig {
  timezone: string
  weeklyHours: Record<string, [string, string] | null>
  holidays: string[]
  idleTimeoutHours: number
  slaFirstReplyMinutes: number
  slaResolutionMinutes: number
}

export interface StaffPerformanceReport {
  range: { from: string; to: string }
  /** team = owner/admin whole team; self = own analytics only. */
  scope: 'team' | 'self'
  team: StaffPerformanceTeam
  staff: StaffPerformanceRow[]
  config?: InboxAnalyticsConfig
}

export interface StaffPerformanceConversation {
  id: string
  customerName: string | null
  channel: string
  status: string
  firstReplySeconds: number | null
  firstReplyMine: boolean
  handlingSeconds: number | null
  resolveSeconds: number | null
  waitingSeconds: number | null
  openSeconds: number | null
  avgReplySeconds: number | null
  fastestReplySeconds: number | null
  slowestReplySeconds: number | null
  replySamples: number
  lastMessageAt: string | null
}

export interface ResponseTimeStats {
  /** Answered customer messages counted. */
  count: number
  averageMs: number
  /** Shortest reply (fastest). */
  fastestMs: number
  /** Longest reply (slowest / max delay). */
  slowestMs: number
  /** First reply wait this customer ever had here. */
  firstMs: number
  /** Ms the latest unanswered customer message has been waiting, else null. */
  pendingMs: number | null
}

export interface MessageQuote {
  messageId: string
  body: string
  direction: string
  senderLabel: string
}

export interface MessageAttachment {
  kind:
    | 'image'
    | 'video'
    | 'voice'
    | 'file'
    | 'document'
    | 'location'
    | 'contact'
    | 'sticker'
    | string
  url: string
  /** Location attachments (url may be empty). */
  latitude?: number | null
  longitude?: number | null
  address?: string | null
  label?: string | null
  /** Contact-card attachments (url may be empty). */
  contactName?: string | null
  contactPhone?: string | null
  contactEmail?: string | null
  mimeType?: string | null
  sizeBytes?: number | null
  durationSeconds?: number | null
  name?: string | null
  /** Media library row the bytes came from. */
  mediaId?: string | null
  /** 'expired' (file deleted) / 'blocked' (removed by staff):
   * render the placeholder, never the raw URL. Absent = available. */
  status?: 'ok' | 'expired' | 'blocked' | null
}

export interface CatalogItem {
  productId: string
  variantId?: string | null
  variantName?: string | null
  name: string
  price: number
  imageUrl?: string | null
  url?: string | null
  variants?: Array<{ variantId: string; variantName: string; price: number }> | null
}

export interface MessageReaction {
  emoji: string
  /** e.g. 'staff' / 'customer' — who reacted, by side. */
  actorType?: string | null
  /** Staff user id when a staff member reacted; null for the customer. */
  actorUserId?: string | null
}

/** The fixed reaction set offered in the picker. */
export const REACTION_EMOJIS = ['❤️', '👍', '😂', '😮', '😢', '🙏'] as const

export interface InboxMessage {
  id: string
  body: string
  /** reply = sent to the customer, note = internal only, inbound = from customer. */
  kind: 'reply' | 'note' | 'inbound' | string
  senderName?: string
  /** Staff user id of the author (outbound/note), when known. */
  senderUserId?: string | null
  /** Staff role (owner/admin/employee) or 'customer' for inbound. */
  senderRole?: string | null
  createdAt?: string
  updatedAt?: string | null
  status?: string
  /** Provider message id once accepted — success evidence that must
   * override any earlier transient Failed copy (Boss 2026-12-16). */
  externalMessageId?: string | null
  /** Staff-visible failure reason when status is FAILED (e.g. 24h window). */
  lastError?: string | null
  clientMessageId?: string
  replyToMessageId?: string | null
  quoted?: MessageQuote | null
  attachment?: MessageAttachment | null
  catalog?: { products: CatalogItem[] } | null
  catalogOrder?: { orderId: string; displayId?: string | null; total: number } | null
  reactions?: MessageReaction[]
  editedAt?: string | null
  deletedAt?: string | null
  /** Optimistic local row awaiting the server ack. */
  pending?: boolean
  failed?: boolean
}

export interface OrderDispatch {
  id: string
  courier: string
  trackingCode?: string | null
  /** Same tracking link the admin order/dispatch screens show. */
  trackingUrl?: string | null
  status?: string
  courierStatus?: string | null
  createdAt?: string
}

export interface RecentOrder {
  id: string
  label: string
  status?: string
  total?: number
  createdAt?: string
  dispatches?: OrderDispatch[]
}

export interface CustomerSavedAddress {
  id: string
  fullName?: string | null
  phone?: string | null
  addressLine: string
  area?: string | null
  thana?: string | null
  district?: string | null
  isDefault?: boolean
}

export interface CustomerAccount {
  conversationId: string
  channel: string
  connectionId?: string
  externalThreadId?: string
  customerId?: string
  customerName?: string
  customerPhone?: string
  profilePictureUrl?: string | null
  avatarSeed?: string
  status?: string
  unreadCount?: number
  lastMessageAt?: string | null
  accountName?: string
  entityName?: string
  entityUsername?: string
  linked: boolean
  isCurrent: boolean
}

export interface CustomerPanelData {
  /** Linked customer profile id, when the conversation resolved one. */
  id?: string
  /** Canonical customer id (linked or phone-matched). */
  customerId?: string | null
  /** This account is linked to that customer. */
  linked?: boolean
  matchedBy?: 'linked' | 'phone' | null
  /** Every account/conversation of this customer (same platform
   * duplicates included); identical from any linked account. */
  accounts?: CustomerAccount[]
  name: string
  phone?: string
  profilePictureUrl?: string | null
  avatarSeed?: string
  email?: string | null
  address?: string | null
  dateOfBirth?: string | null
  company?: string | null
  channel?: string
  totalOrders?: number
  deliveredOrders?: number
  returnedOrders?: number
  totalSpent?: number
  firstOrderAt?: string | null
  lastOrderAt?: string | null
  firstSeenAt?: string | null
  lastSeenAt?: string | null
  totalConversations?: number
  /** Order count per status name (backend byStatus). */
  byStatus?: Record<string, number>
  /** Delivered / (delivered + returned-cancelled-failed), 0..1. */
  successRatio?: number | null
  /** All linked phones (primary first). */
  phones?: string[]
  /** Saved shipping addresses, default first. */
  addresses?: CustomerSavedAddress[]
  /** Distinct names ordered/received under. */
  names?: string[]
  recentOrders: RecentOrder[]
}

export interface ConversationDetail extends ConversationSummary {
  messages: InboxMessage[]
  customer: CustomerPanelData
  /** Total messages in the thread when the backend reports it —
   * drives "Load older" visibility (absent = unknown). */
  totalMessages?: number
}

export interface StaffCandidate {
  id: string
  name: string
  email?: string
}

export interface SavedReply {
  id: string
  title: string
  body: string
  shortcut?: string
}

export interface AutoReplyRule {
  id: string
  name: string
  keyword?: string
  channel?: string
  body: string
  enabled: boolean
}

export interface StaffPerformanceRow {
  userId: string
  /** Legacy alias of userId. */
  id: string
  name: string | null
  handled: number
  replies: number
  resolved: number
  medianFirstReplySeconds: number | null
  medianHandlingSeconds: number | null
  waitingNow: number
  /** Legacy fields (one release). */
  assigned: number
  open: number
  pending: number
  avgFirstResponseMinutes: number | null
  avgResponseMinutes?: number
  avgReplySeconds: number | null
  fastestReplySeconds: number | null
  slowestReplySeconds: number | null
  replySamples: number
  p90FirstReplySeconds: number | null
  medianReplySeconds: number | null
  p90ReplySeconds: number | null
  medianWaitingSeconds: number | null
  p90WaitingSeconds: number | null
  slaBreachPct: number | null
}

// ---------------------------------------------------------------------------
// Normalisation helpers
// ---------------------------------------------------------------------------

type Raw = Record<string, unknown>

function asRecord(value: unknown): Raw {
  return value && typeof value === 'object' ? (value as Raw) : {}
}

function pick(raw: Raw, keys: string[]): unknown {
  for (const key of keys) {
    if (raw[key] !== undefined && raw[key] !== null) return raw[key]
  }
  return undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Unwrap a list payload: bare array, or { items | data | <named key> }. */
export function unwrapList(payload: unknown, namedKeys: string[] = []): Raw[] {
  if (Array.isArray(payload)) return payload.map(asRecord)
  const raw = asRecord(payload)
  for (const key of [...namedKeys, 'items', 'data', 'results']) {
    if (Array.isArray(raw[key])) return (raw[key] as unknown[]).map(asRecord)
  }
  return []
}

function unwrapObject(payload: unknown, namedKeys: string[] = []): Raw {
  const raw = asRecord(payload)
  for (const key of [...namedKeys, 'data']) {
    const nested = raw[key]
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      // Only unwrap when the outer object is a thin envelope.
      if (Object.keys(raw).length <= 3) return asRecord(nested)
    }
  }
  return raw
}

function normalizeTags(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((tag) =>
      typeof tag === 'string' ? tag : asString(asRecord(tag).name),
    )
    .filter((tag): tag is string => Boolean(tag))
}

/** List preview: provider placeholder bodies ('[image]', …) read as
 * the media kind, never the raw placeholder (Boss 2026-12-16). */
export function previewLabel(preview: string | undefined): string | undefined {
  if (!preview) return preview
  const labels: Record<string, string> = {
    '[image]': 'Photo',
    '[video]': 'Video',
    '[audio]': 'Voice message',
    '[voice]': 'Voice message',
    '[file]': 'Document',
    '[sticker]': 'Sticker',
  }
  return labels[preview.trim().toLowerCase()] ?? preview
}

export function normalizeConversation(rawInput: unknown): ConversationSummary {
  const raw = asRecord(rawInput)
  const customer = asRecord(raw.customer)
  const assignee = asRecord(pick(raw, ['assignee', 'assignedTo']))
  const lastMessage = asRecord(raw.lastMessage)
  return {
    id: String(pick(raw, ['id', 'conversationId']) ?? ''),
    channel: asString(raw.channel) ?? 'WEBSITE',
    status: asString(raw.status) ?? 'OPEN',
    customerName: (() => {
      // A generic placeholder ("Customer"/"Unknown") carries no
      // identity — fall back to phone, then @handle, then email so
      // two different people never read as the same "Customer".
      const named =
        asString(pick(raw, ['customerName', 'name', 'contactName'])) ??
        asString(pick(customer, ['name', 'customerName']))
      if (named && !/^(customer|unknown|visitor|guest)$/i.test(named.trim())) {
        return named
      }
      const handle =
        asString(pick(raw, ['customerUsername', 'username', 'handle'])) ??
        asString(pick(customer, ['username', 'handle']))
      return (
        asString(pick(raw, ['customerPhone', 'phone'])) ??
        asString(customer.phone) ??
        (handle ? (handle.startsWith('@') ? handle : `@${handle}`) : undefined) ??
        asString(pick(raw, ['customerEmail', 'email'])) ??
        asString(customer.email) ??
        named ??
        'Customer'
      )
    })(),
    customerPhone:
      asString(pick(raw, ['customerPhone', 'phone'])) ??
      asString(customer.phone),
    customerProfilePictureUrl:
      asString(
        pick(raw, [
          'customerProfilePictureUrl',
          'profilePictureUrl',
          'customerAvatarUrl',
          'avatarUrl',
        ]),
      ) ??
      asString(
        pick(customer, ['profilePictureUrl', 'avatarUrl', 'photoUrl']),
      ) ??
      null,
    customerAvatarSeed:
      asString(pick(raw, ['customerAvatarSeed', 'avatarSeed'])) ??
      asString(pick(customer, ['avatarSeed'])),
    lastMessagePreview: previewLabel(
      asString(pick(raw, ['lastMessagePreview', 'lastMessageBody', 'preview'])) ??
        asString(lastMessage.body),
    ),
    lastMessageAt:
      asString(pick(raw, ['lastMessageAt', 'updatedAt', 'createdAt'])) ??
      asString(lastMessage.createdAt),
    unreadCount: asNumber(pick(raw, ['unreadCount', 'unread'])) ?? 0,
    assigneeId:
      asString(pick(raw, ['assignedToUserId', 'assigneeId', 'assignedToId'])) ??
      asString(assignee.id) ??
      null,
    assigneeName:
      asString(pick(raw, ['assigneeName', 'assignedToName'])) ??
      asString(assignee.name),
    viewer: (() => {
      const viewer = asRecord(raw.viewer)
      return Object.keys(viewer).length
        ? {
            userId: asString(viewer.userId) ?? '',
            name: asString(viewer.name) ?? '',
            since: asString(viewer.since),
          }
        : null
    })(),
    tags: normalizeTags(raw.tags),
    connectionId: asString(pick(raw, ['connectionId'])),
    // Website chat rows label by their source EcoMate
    // Website snapshot when present (Phase 7 tag).
    accountName:
      asString(raw.websiteNameSnapshot) ??
      asString(raw.accountName) ??
      asString(asRecord(raw.connection).displayName),
    websiteId: asString(raw.websiteId) ?? null,
    websiteNameSnapshot: asString(raw.websiteNameSnapshot) ?? null,
    connectionStatus:
      asString(raw.connectionStatus) ??
      asString(asRecord(raw.connection).status) ??
      null,
    connectionExternalAccountId:
      asString(raw.connectionExternalAccountId) ??
      asString(asRecord(raw.connection).externalAccountId) ??
      null,
    salesChannelEntityId:
      asString(raw.salesChannelEntityId) ??
      asString(asRecord(asRecord(raw.connection).salesChannelEntity).id),
    salesChannelEntityName:
      asString(raw.salesChannelEntityName) ??
      asString(asRecord(asRecord(raw.connection).salesChannelEntity).name),
    salesChannelEntityUsername:
      asString(raw.salesChannelEntityUsername) ??
      asString(asRecord(asRecord(raw.connection).salesChannelEntity).username),
    salesChannelEntityPhone:
      asString(raw.salesChannelEntityPhone) ??
      asString(asRecord(asRecord(raw.connection).salesChannelEntity).phone),
    readThrough:
      asString(pick(raw, ['readThrough', 'customerReadThrough', 'customerReadThroughAt', 'readThroughMessageId'])) ?? null,
    waitingMinutes:
      typeof raw.waitingMinutes === 'number' ? raw.waitingMinutes : null,
    priority: asString(raw.priority),
    responseTime: (() => {
      const stats = asRecord(raw.responseTime)
      if (!Object.keys(stats).length) return null
      const count = asNumber(stats.count)
      const averageMs = asNumber(stats.averageMs)
      const fastestMs = asNumber(stats.fastestMs)
      const slowestMs = asNumber(stats.slowestMs)
      if (count === undefined || averageMs === undefined || fastestMs === undefined || slowestMs === undefined) return null
      return {
        count,
        averageMs,
        fastestMs,
        slowestMs,
        firstMs: asNumber(stats.firstMs) ?? averageMs,
        pendingMs:
          typeof stats.pendingMs === 'number' ? stats.pendingMs : null,
      }
    })(),
  }
}

function normalizeMessage(rawInput: unknown): InboxMessage {
  const raw = asRecord(rawInput)
  const direction = asString(pick(raw, ['direction', 'kind', 'type']))
  const dir = direction?.toUpperCase()
  const kind =
    dir === 'INTERNAL_NOTE' || dir === 'NOTE' || raw.isNote === true
      ? 'note'
      : dir === 'INBOUND' || dir === 'INCOMING' || dir === 'CUSTOMER'
        ? 'inbound'
        : 'reply'
  const sender = asRecord(raw.sender)
  const quotedRaw = asRecord(raw.quoted)
  // Rich content arrives top-level on realtime payloads and inside
  // metadata on REST list payloads — accept both shapes.
  const metadataRaw = asRecord(raw.metadata)
  const attachmentRaw = asRecord(raw.attachment ?? metadataRaw.attachment)
  const locationRaw = asRecord(attachmentRaw.location)
  // Legacy WhatsApp rows: kind 'contacts' + raw provider list.
  // Normalise to the one internal kind, 'contact', with card fields
  // lifted from contacts[0] when no contact card is present.
  const waContact = asRecord(
    Array.isArray(attachmentRaw.contacts) ? attachmentRaw.contacts[0] : null,
  )
  const waName = asRecord(waContact.name)
  const waPhone = asRecord(
    Array.isArray(waContact.phones) ? waContact.phones[0] : null,
  )
  const waEmail = asRecord(
    Array.isArray(waContact.emails) ? waContact.emails[0] : null,
  )
  const contactRaw = asRecord(attachmentRaw.contact)
  const reactionsRaw = raw.reactions ?? metadataRaw.reactions
  const catalogRaw = asRecord(raw.catalog ?? metadataRaw.catalog)
  const catalogOrderRaw = asRecord(raw.catalogOrder ?? metadataRaw.catalogOrder)
  return {
    id: String(pick(raw, ['id', 'messageId']) ?? ''),
    body: asString(pick(raw, ['body', 'text', 'content'])) ?? '',
    kind,
    senderName:
      asString(pick(raw, ['senderName', 'authorName'])) ?? asString(sender.name),
    senderUserId:
      asString(pick(raw, ['senderUserId', 'authorId'])) ?? asString(sender.id) ?? null,
    senderRole:
      asString(pick(raw, ['senderRole', 'authorRole'])) ?? asString(sender.role) ?? null,
    createdAt: asString(pick(raw, ['createdAt', 'sentAt'])),
    updatedAt: asString(pick(raw, ['updatedAt'])) ?? null,
    status: asString(raw.status),
    externalMessageId:
      asString(pick(raw, ['externalMessageId', 'providerMessageId'])) ??
      asString(metadataRaw.externalMessageId) ??
      null,
    // Server-side FAILED (e.g. 24h window) must render as failed in
    // the thread, not only optimistic-send failures.
    failed: asString(raw.status) === 'FAILED' ? true : undefined,
    lastError: asString(raw.lastError) ?? null,
    clientMessageId:
      asString(raw.clientMessageId) ??
      asString(asRecord(raw.metadata).clientMessageId),
    replyToMessageId:
      asString(raw.replyToMessageId) ?? asString(quotedRaw.messageId),
    quoted:
      metadataRaw.quoteDelivered !== false &&
      (asString(raw.replyToMessageId) || Object.keys(quotedRaw).length)
        ? {
            messageId:
              asString(raw.replyToMessageId) ?? asString(quotedRaw.messageId) ?? '',
            body: asString(quotedRaw.body) ?? '',
            direction: asString(quotedRaw.direction) ?? '',
            senderLabel: asString(quotedRaw.senderLabel) ?? '',
          }
        : null,
    reactions: Array.isArray(reactionsRaw)
      ? (reactionsRaw as unknown[])
          .map((entry) => {
            const reaction = asRecord(entry)
            return {
              emoji: asString(reaction.emoji) ?? '',
              actorType:
                asString(pick(reaction, ['actorType', 'type'])) ?? null,
              actorUserId:
                asString(pick(reaction, ['actorUserId', 'userId'])) ?? null,
            }
          })
          .filter((reaction) => reaction.emoji)
      : [],
    editedAt: asString(pick(raw, ['editedAt'])) ?? asString(metadataRaw.editedAt) ?? null,
    deletedAt: asString(pick(raw, ['deletedAt'])) ?? asString(metadataRaw.deletedAt) ?? null,
    attachment: Object.keys(attachmentRaw).length
      ? {
          kind:
            asString(attachmentRaw.kind) === 'contacts'
              ? 'contact'
              : // Messenger like arrives kind=image + stickerId;
                // heal to sticker so it renders small, not huge.
                asString(attachmentRaw.stickerId)
                ? 'sticker'
                : (asString(attachmentRaw.kind) ?? ''),
          url: asString(attachmentRaw.url) ?? '',
          latitude:
            asNumber(pick(attachmentRaw, ['latitude', 'lat'])) ??
            asNumber(pick(locationRaw, ['latitude', 'lat'])) ??
            null,
          longitude:
            asNumber(pick(attachmentRaw, ['longitude', 'lng', 'lon'])) ??
            asNumber(pick(locationRaw, ['longitude', 'lng', 'lon'])) ??
            null,
          address:
            asString(attachmentRaw.address) ?? asString(locationRaw.address) ?? null,
          label:
            asString(pick(attachmentRaw, ['label', 'title'])) ??
            asString(pick(locationRaw, ['label', 'name', 'title'])) ??
            null,
          contactName:
            asString(pick(attachmentRaw, ['contactName'])) ??
            asString(pick(contactRaw, ['name', 'contactName'])) ??
            asString(waName.formatted_name) ??
            null,
          contactPhone:
            asString(pick(attachmentRaw, ['contactPhone'])) ??
            asString(pick(contactRaw, ['phone', 'contactPhone'])) ??
            asString(pick(waPhone, ['phone', 'wa_id'])) ??
            null,
          contactEmail:
            asString(pick(attachmentRaw, ['contactEmail'])) ??
            asString(pick(contactRaw, ['email', 'contactEmail'])) ??
            asString(waEmail.email) ??
            null,
          mimeType: asString(attachmentRaw.mimeType),
          sizeBytes: asNumber(attachmentRaw.sizeBytes),
          durationSeconds: asNumber(attachmentRaw.durationSeconds),
          name: asString(attachmentRaw.name),
          mediaId: asString(attachmentRaw.mediaId),
          status:
            attachmentRaw.status === 'expired' ||
            attachmentRaw.status === 'blocked' ||
            attachmentRaw.status === 'ok'
              ? attachmentRaw.status
              : null,
        }
      : null,
    catalog: Array.isArray(catalogRaw.products)
      ? {
          products: (catalogRaw.products as unknown[]).map((p) => {
            const item = asRecord(p)
            return {
              productId: asString(item.productId) ?? '',
              variantId: asString(item.variantId),
              variantName: asString(item.variantName),
              name: asString(item.name) ?? 'Product',
              price: asNumber(item.price) ?? 0,
              imageUrl: asString(item.imageUrl),
              url: asString(item.url),
              variants: Array.isArray(item.variants)
                ? (item.variants as unknown[]).map((v) => {
                    const variant = asRecord(v)
                    return {
                      variantId: asString(variant.variantId) ?? '',
                      variantName: asString(variant.variantName) ?? '',
                      price: asNumber(variant.price) ?? 0,
                    }
                  })
                : null,
            }
          }),
        }
      : null,
    catalogOrder: Object.keys(catalogOrderRaw).length
      ? {
          orderId: asString(catalogOrderRaw.orderId) ?? '',
          displayId: asString(catalogOrderRaw.displayId),
          total: asNumber(catalogOrderRaw.total) ?? 0,
        }
      : null,
  }
}

function normalizeCustomer(raw: Raw, fallback: ConversationSummary): CustomerPanelData {
  const customerSummary = asRecord(raw.customerSummary)
  const customer = asRecord(
    pick(customerSummary, ['customer']) ?? pick(raw, ['customer', 'contact']),
  )
  const summary = Object.keys(customerSummary).length
    ? customerSummary
    : asRecord(pick(customer, ['orderSummary', 'ordersSummary', 'summary']))
  const ordersRaw =
    pick(summary, ['recentOrders', 'orders']) ??
    pick(customer, ['recentOrders', 'orders']) ??
    raw.recentOrders
  const recentOrders = unwrapList(ordersRaw).map((order) => ({
    id: String(pick(order, ['id', 'orderId']) ?? ''),
    label:
      asString(pick(order, ['displayId', 'orderNumber', 'number', 'label'])) ??
      `#${String(pick(order, ['id', 'orderId']) ?? '')}`,
    status: asString(order.status),
    total: asNumber(pick(order, ['total', 'grandTotal', 'amount'])),
    createdAt: asString(order.createdAt),
    dispatches: unwrapList(order.dispatches).map((d) => ({
      id: String(pick(d, ['id']) ?? ''),
      courier: asString(d.courier) ?? '',
      trackingCode: asString(d.trackingCode),
      trackingUrl: asString(d.trackingUrl),
      status: asString(d.status),
      courierStatus: asString(d.courierStatus),
      createdAt: asString(d.createdAt),
    })),
  }))
  const byStatusRaw = asRecord(pick(summary, ['byStatus']))
  const byStatus: Record<string, number> = {}
  for (const [k, v] of Object.entries(byStatusRaw)) {
    const n = asNumber(v)
    if (n !== undefined) byStatus[k] = n
  }
  const phones = unwrapList(pick(summary, ['phones']))
    .map((row) => asString(pick(row, ['phone'])) ?? asString(row))
    .filter((v): v is string => !!v)
  const addresses = unwrapList(pick(summary, ['addresses']))
    .map((row) => ({
      id: String(pick(row, ['id']) ?? ''),
      fullName: asString(row.fullName),
      phone: asString(row.phone),
      addressLine: asString(row.addressLine) ?? '',
      area: asString(row.area),
      thana: asString(row.thana),
      district: asString(row.district),
      isDefault: row.isDefault === true,
    }))
    .filter((a) => a.id && a.addressLine)
  const names = (Array.isArray(summary.names) ? summary.names : [])
    .map((v: unknown) => asString(v))
    .filter((v): v is string => !!v)
  return {
    id: asString(customer.id),
    name:
      asString(pick(customer, ['name', 'customerName'])) ?? fallback.customerName,
    phone: asString(customer.phone) ?? fallback.customerPhone,
    profilePictureUrl:
      asString(
        pick(customer, ['profilePictureUrl', 'avatarUrl', 'photoUrl']),
      ) ??
      asString(pick(summary, ['profilePictureUrl', 'avatarUrl'])) ??
      fallback.customerProfilePictureUrl ??
      null,
    avatarSeed:
      asString(pick(customer, ['avatarSeed'])) ?? fallback.customerAvatarSeed,
    email: asString(pick(summary, ['email'])) ?? asString(customer.email),
    dateOfBirth:
      asString(pick(summary, ['dateOfBirth'])) ?? asString(customer.dateOfBirth),
    company: asString(pick(summary, ['company'])) ?? asString(customer.company),
    address: asString(pick(summary, ['address'])) ?? asString(customer.address),
    channel: asString(pick(summary, ['channel'])),
    totalOrders:
      asNumber(pick(summary, ['totalOrders', 'total'])) ??
      asNumber(customer.totalOrders),
    deliveredOrders:
      asNumber(pick(summary, ['deliveredOrders', 'delivered'])) ??
      asNumber(customer.deliveredOrders),
    returnedOrders:
      asNumber(
        pick(summary, [
          'returnedCancelledFailed',
          'returnedOrders',
          'returned',
        ]),
      ) ?? asNumber(customer.returnedOrders),
    totalSpent:
      asNumber(pick(summary, ['totalSpent', 'totalSpend', 'lifetimeValue'])) ??
      asNumber(customer.totalSpent),
    firstOrderAt:
      asString(pick(summary, ['firstOrderAt'])) ?? asString(customer.firstOrderAt),
    lastOrderAt:
      asString(pick(summary, ['lastOrderAt'])) ?? asString(customer.lastOrderAt),
    firstSeenAt:
      asString(pick(summary, ['firstSeenAt'])) ?? asString(customer.firstSeenAt),
    lastSeenAt:
      asString(pick(summary, ['lastSeenAt'])) ?? asString(customer.lastSeenAt),
    totalConversations:
      asNumber(pick(summary, ['totalConversations'])) ??
      asNumber(customer.totalConversations),
    byStatus,
    successRatio: asNumber(pick(summary, ['successRatio'])) ?? null,
    phones:
      phones.length > 0
        ? phones
        : Array.isArray(customer.phones)
          ? customer.phones.filter(
              (p): p is string => typeof p === 'string',
            )
          : phones,
    addresses,
    names,
    customerId:
      asString(pick(summary, ['customerId'])) ?? asString(customer.id) ?? null,
    linked: summary.linked === true,
    matchedBy:
      summary.matchedBy === 'linked' || summary.matchedBy === 'phone'
        ? summary.matchedBy
        : null,
    accounts: unwrapList(summary.accounts).map((a) => ({
      conversationId: String(pick(a, ['conversationId', 'id']) ?? ''),
      channel: asString(a.channel) ?? '',
      connectionId: asString(a.connectionId),
      externalThreadId: asString(a.externalThreadId),
      customerName: asString(a.customerName),
      customerPhone: asString(a.customerPhone),
      profilePictureUrl: asString(a.profilePictureUrl) ?? null,
      avatarSeed: asString(a.avatarSeed),
      status: asString(a.status),
      unreadCount: asNumber(a.unreadCount),
      lastMessageAt: asString(a.lastMessageAt) ?? null,
      accountName: asString(a.accountName),
      entityName: asString(a.entityName),
      entityUsername: asString(a.entityUsername),
      linked: a.linked === true,
      isCurrent: a.isCurrent === true,
    })),
    recentOrders,
  }
}

export interface CustomerSearchResult {
  customers: {
    id: string
    name?: string
    phone?: string
    email?: string
    totalConversations?: number
  }[]
  conversations: CustomerAccount[]
}

/** Link picker search: customers + other accounts by name/phone/id. */
export async function searchInboxCustomers(
  q: string,
  excludeConversationId: string,
): Promise<CustomerSearchResult> {
  const res = await apiClient.get('/inbox/customer-search', {
    params: { q, excludeConversationId },
  })
  const raw = asRecord(res.data)
  return {
    customers: unwrapList(raw.customers).map((c) => ({
      id: String(c.id ?? ''),
      name: asString(c.name),
      phone: asString(c.phone),
      email: asString(c.email),
      totalConversations: asNumber(c.totalConversations),
    })),
    conversations: unwrapList(raw.conversations).map((a) => ({
      conversationId: String(pick(a, ['conversationId', 'id']) ?? ''),
      channel: asString(a.channel) ?? '',
      customerId: asString(a.customerId),
      customerName: asString(a.customerName),
      customerPhone: asString(a.customerPhone),
      profilePictureUrl: asString(a.profilePictureUrl) ?? null,
      accountName: asString(a.accountName),
      entityName: asString(a.entityName),
      entityUsername: asString(a.entityUsername),
      lastMessageAt: asString(a.lastMessageAt) ?? null,
      linked: Boolean(asString(a.customerId)),
      isCurrent: false,
    })) as CustomerAccount[],
  }
}

export type LinkCustomerInput =
  | { customerId: string }
  | { conversationId: string }
  | { create: true; name?: string; phone?: string }

export async function linkInboxCustomer(
  conversationId: string,
  input: LinkCustomerInput,
): Promise<void> {
  await apiClient.post(
    `/inbox/conversations/${conversationId}/customer/link`,
    input,
  )
}

export async function unlinkInboxCustomer(
  conversationId: string,
): Promise<void> {
  await apiClient.delete(`/inbox/conversations/${conversationId}/customer/link`)
}

function normalizeChannel(rawInput: unknown): ChannelState | null {
  const raw = asRecord(rawInput)
  const channel = asString(pick(raw, ['channel', 'type', 'key']))?.toUpperCase()
  if (!channel || !(INBOX_CHANNELS as readonly string[]).includes(channel)) {
    return null
  }
  const status = (asString(raw.status) ?? '').toLowerCase()
  const connected =
    raw.connected === true || raw.isConnected === true || status === 'connected' || status === 'active'
  const displayName = asString(pick(raw, ['displayName', 'accountName', 'name']))
  const oauthConfigured =
    typeof raw.oauthConfigured === 'boolean' ? raw.oauthConfigured : undefined
  return {
    channel: channel as InboxChannel,
    status: status || (connected ? 'connected' : 'not_connected'),
    connected,
    enabled: raw.enabled === true || connected,
    configured:
      typeof raw.configured === 'boolean' ? raw.configured : oauthConfigured,
    accountName: displayName,
    displayName,
    profilePictureUrl:
      asString(raw.profilePictureUrl) ??
      asString(asRecord(raw.salesChannelEntity).logoUrl),
    message: asString(raw.message),
    connectionId: asString(pick(raw, ['connectionId', 'id'])),
    externalAccountId: asString(raw.externalAccountId),
    lastError: asString(pick(raw, ['lastError', 'error'])),
    connectedAt: asString(raw.connectedAt),
    oauthConfigured,
    requiresStorefront:
      typeof raw.requiresStorefront === 'boolean'
        ? raw.requiresStorefront
        : undefined,
    storefrontEnabled:
      typeof raw.storefrontEnabled === 'boolean'
        ? raw.storefrontEnabled
        : undefined,
    salesChannelEntityId: asString(raw.salesChannelEntityId),
    salesChannelEntity: (() => {
      const entity = asRecord(raw.salesChannelEntity)
      const id = asString(entity.id)
      const name = asString(entity.name)
      return id && name
        ? {
            id,
            name,
            platform: asString(entity.platform) ?? null,
            username: asString(entity.username) ?? null,
            phone: asString(entity.phone) ?? null,
            logoUrl: asString(entity.logoUrl) ?? null,
          }
        : null
    })(),
  }
}

/** Group connection rows by channel, in canonical channel order. */
export function groupChannels(
  states: ChannelState[],
): { channel: InboxChannel; connections: ChannelState[] }[] {
  return INBOX_CHANNELS.map((channel) => ({
    channel,
    connections: states.filter((s) => s.channel === channel),
  }))
}

/**
 * Socket.IO realtime (WebSocket only — Boss decision:
 * polling was never attempted by these clients; the Rust
 * realtime gateway serves WebSocket only).
 * A fresh 60s ticket is minted over the guarded HTTP API on every
 * connect/reconnect through the auth callback — no long-lived
 * credential ever sits in a URL. One shared socket per workspace.
 */
export function inboxSocketTarget(): { url: string; path: string } {
  const base = String(import.meta.env.VITE_API_URL || '/api').replace(/\/+$/, '')
  if (/^https?:\/\//.test(base)) {
    const parsed = new URL(base)
    return { url: `${parsed.origin}/inbox`, path: `${parsed.pathname}/socket.io` }
  }
  return { url: '/inbox', path: `${base}/socket.io` }
}

let inboxSocket: Socket | null = null
let inboxSocketUsers = 0
const seenEventIds = new Set<string>()

export function getInboxSocket(): Socket {
  if (inboxSocket) return inboxSocket
  const { url, path } = inboxSocketTarget()
  inboxSocket = io(url, {
    path,
    transports: ['websocket'],
    withCredentials: true,
    reconnectionDelay: 500,
    reconnectionDelayMax: 5000,
    randomizationFactor: 0.5,
    timeout: 10000,
    auth: (callback) => {
      apiClient
        .post('/inbox/realtime-ticket')
        .then((res) => callback({ ticket: asString(asRecord(res.data).ticket) ?? '' }))
        .catch(() => callback({ ticket: '' }))
    },
  })
  return inboxSocket
}

function releaseInboxSocket() {
  inboxSocketUsers = Math.max(0, inboxSocketUsers - 1)
  if (inboxSocketUsers === 0 && inboxSocket) {
    inboxSocket.disconnect()
    inboxSocket = null
  }
}

const REALTIME_EVENTS = [
  'inbox.message',
  'inbox.updated',
  'inbox.typing',
  'inbox.presence',
  'inbox.read',
  'inbox.reaction',
  'inbox.message-updated',
  'inbox.viewer-request',
  'inbox.viewer-evicted',
] as const

function normalizeActor(value: unknown): { userId: string; name: string } | undefined {
  const raw = asRecord(value)
  if (!Object.keys(raw).length) return undefined
  return {
    userId: asString(pick(raw, ['userId', 'id'])) ?? '',
    name: asString(raw.name) ?? '',
  }
}

export function subscribeInboxEvents(
  onEvent: (event: InboxRealtimeEvent) => void,
): () => void {
  const socket = getInboxSocket()
  inboxSocketUsers += 1
  const handler = (raw: unknown) => {
    const data = asRecord(raw)
    const id = asString(data.id)
    if (id) {
      if (seenEventIds.has(id)) return
      seenEventIds.add(id)
      if (seenEventIds.size > 500) {
        const first = seenEventIds.values().next().value
        if (first) seenEventIds.delete(first)
      }
    }
    onEvent({
      id,
      type: asString(data.type),
      conversationId: asString(data.conversationId),
      channel: asString(data.channel),
      message: data.message ? normalizeMessage(data.message) : undefined,
      actor:
        data.actor === 'admin' || data.actor === 'visitor'
          ? data.actor
          : undefined,
      typing: typeof data.typing === 'boolean' ? data.typing : undefined,
      presence:
        data.presence && typeof data.presence === 'object'
          ? (data.presence as { admins: number; visitors: number })
          : undefined,
      readThrough: asString(data.readThrough),
      messageId:
        asString(data.messageId) ??
        asString(asRecord(data.message).id),
      // Patch fields stay undefined when absent so a thin event never
      // wipes reactions / edited / deleted state already on screen.
      reactions: Array.isArray(data.reactions)
        ? normalizeMessage({ reactions: data.reactions }).reactions
        : Array.isArray(asRecord(data.message).reactions)
          ? normalizeMessage(data.message).reactions
          : undefined,
      body:
        typeof data.body === 'string'
          ? data.body
          : typeof asRecord(data.message).body === 'string'
            ? (asRecord(data.message).body as string)
            : undefined,
      editedAt:
        'editedAt' in data || 'editedAt' in asRecord(data.message)
          ? (asString(data.editedAt ?? asRecord(data.message).editedAt) ?? null)
          : undefined,
      deletedAt:
        'deletedAt' in data || 'deletedAt' in asRecord(data.message)
          ? (asString(data.deletedAt ?? asRecord(data.message).deletedAt) ?? null)
          : undefined,
      status: asString(data.status) ?? asString(asRecord(data.message).status),
      viewer: (() => {
        const viewer = normalizeActor(data.viewer)
        return viewer
          ? { ...viewer, since: asString(asRecord(data.viewer).since) }
          : data.viewer === null
            ? null
            : undefined
      })(),
      from: normalizeActor(data.from),
      by: normalizeActor(data.by),
      at: asString(data.at),
    })
  }
  for (const name of REALTIME_EVENTS) socket.on(name, handler)
  return () => {
    for (const name of REALTIME_EVENTS) socket.off(name, handler)
    releaseInboxSocket()
  }
}

/**
 * Live connection state of the shared realtime socket, for the
 * workspace indicator. Reports the current state immediately, then
 * every connect/disconnect. Refcounted like event subscriptions so
 * the indicator alone never keeps (or kills) the socket.
 */
export function subscribeInboxConnection(
  onChange: (connected: boolean) => void,
): () => void {
  const socket = getInboxSocket()
  inboxSocketUsers += 1
  const onConnect = () => onChange(true)
  const onDisconnect = () => onChange(false)
  socket.on('connect', onConnect)
  socket.on('disconnect', onDisconnect)
  socket.on('connect_error', onDisconnect)
  onChange(socket.connected)
  return () => {
    socket.off('connect', onConnect)
    socket.off('disconnect', onDisconnect)
    socket.off('connect_error', onDisconnect)
    releaseInboxSocket()
  }
}

/** Join a thread room (presence/typing/message fan-out) + durable resume. */
export interface JoinResult {
  messages: InboxMessage[]
  /** Set when another staff member is viewing this conversation. */
  locked?: boolean
  viewer?: { userId: string; name: string; since?: string } | null
}

export async function joinInboxConversation(
  conversationId: string,
  cursor?: string,
  opts?: { force?: boolean },
): Promise<JoinResult> {
  const socket = getInboxSocket()
  inboxSocketUsers += 1
  try {
    const ack = asRecord(
      await socket
        .timeout(8000)
        .emitWithAck('conversation:join', {
          conversationId,
          ...(opts?.force ? { force: true } : {}),
        }),
    )
    if (ack.ok !== true) {
      const viewerRaw = asRecord(ack.viewer)
      return {
        messages: [],
        locked: ack.error === 'locked',
        viewer: Object.keys(viewerRaw).length
          ? {
              userId: asString(viewerRaw.userId) ?? '',
              name: asString(viewerRaw.name) ?? '',
              since: asString(viewerRaw.since),
            }
          : null,
      }
    }
    if (!cursor) return { messages: [] }
    const resumed = asRecord(
      await socket
        .timeout(8000)
        .emitWithAck('resume', { conversationId, cursor }),
    )
    return { messages: unwrapList(resumed.messages).map(normalizeMessage) }
  } catch {
    return { messages: [] }
  } finally {
    releaseInboxSocket()
  }
}

export function leaveInboxConversation() {
  inboxSocket?.emit('conversation:leave')
}

/** Keep the presence lock alive while a thread stays open. */
export function emitInboxHeartbeat() {
  inboxSocket?.emit('presence:heartbeat')
}

/** Ask the staff member viewing a locked conversation to hand it over. */
export function requestInboxViewer(conversationId: string) {
  inboxSocket?.emit('presence:request', { conversationId })
}

export function emitInboxTyping(typing: boolean) {
  inboxSocket?.emit('typing', { typing })
}

/**
 * Typing indicator over HTTP (contract endpoint). Works for every
 * channel — the backend forwards it to the platform / visitor widget.
 * Fire-and-forget: a failed typing ping must never surface as an error.
 */
export function postInboxTyping(
  conversationId: string,
  typing: boolean,
): Promise<void> {
  return apiClient
    .post(`/inbox/conversations/${encodeURIComponent(conversationId)}/typing`, {
      typing,
    })
    .then(() => undefined)
    .catch(() => undefined)
}

/**
 * A reaction/edit/delete call may answer with the full message or a
 * thin patch ({ reactions } / { body, editedAt } / { deletedAt }).
 * Normalise both to a message patch the thread can merge by id.
 */
export function normalizeMessagePatch(payload: unknown): Partial<InboxMessage> {
  const raw = asRecord(unwrapObject(payload, ['message']))
  if (asString(pick(raw, ['id', 'messageId']))) {
    const message = normalizeMessage(raw)
    // Drop normalised defaults for fields the server did not send, so
    // merging the patch cannot wipe optimistic reactions/body state.
    if (!Array.isArray(raw.reactions)) delete message.reactions
    if (typeof pick(raw, ['body', 'text', 'content']) !== 'string') {
      delete (message as Partial<InboxMessage>).body
    }
    if (!('editedAt' in raw)) delete message.editedAt
    if (!('deletedAt' in raw)) delete message.deletedAt
    return message
  }
  const patch: Partial<InboxMessage> = {}
  if (Array.isArray(raw.reactions)) {
    patch.reactions = normalizeMessage({ reactions: raw.reactions }).reactions
  }
  if (typeof raw.body === 'string') patch.body = raw.body
  if ('editedAt' in raw) patch.editedAt = asString(raw.editedAt) ?? null
  if ('deletedAt' in raw) patch.deletedAt = asString(raw.deletedAt) ?? null
  if (asString(raw.status)) patch.status = asString(raw.status)
  return patch
}

/**
 * Per-message delivery label for an outbound reply. `seenThrough` is
 * the readThrough watermark resolved by the caller (this message is
 * at or before it) — status wins when the server already marked the
 * message seen/read, the watermark covers the rest, so Seen survives
 * a reload instead of living in a session boolean.
 */
export function messageStatusLabel(
  message: InboxMessage,
  seenThrough = false,
): string | null {
  if (message.kind !== 'reply') return null
  const status = (message.status ?? '').toUpperCase()
  // Success evidence beats a transient Failed flag (Boss 2026-12-16
  // 18:20: reconnect text delivered, admin showed Failed, reload
  // showed Sent). A provider id means the provider accepted it.
  if (
    status === 'SEEN' ||
    status === 'READ' ||
    (seenThrough && !message.failed && status !== 'FAILED')
  )
    return 'Seen'
  if (status === 'DELIVERED') return 'Delivered'
  // Truthful status (Boss 2026-12-16): QUEUED means the provider has
  // not accepted it yet — labelling it Sent hid real failures (admin
  // showed Sent, customer never received). Only SENT is Sent.
  if (status === 'SENT' || message.externalMessageId) return 'Sent'
  if (message.failed || status === 'FAILED') return 'Failed'
  if (message.pending) return 'Sending…'
  if (status === 'QUEUED' || status === '') return 'Sending…'
  return status.charAt(0) + status.slice(1).toLowerCase()
}

/**
 * Delivery-status precedence when the same message row arrives from
 * several sources (REST refetch, realtime event, the send mutation's
 * local copy).
 *
 * - A stale QUEUED copy must never shadow a newer SENT / DELIVERED /
 *   READ / FAILED row — Boss 2026-12-16: image arrived in Messenger
 *   but the thread kept showing Sending… because the send mutation's
 *   QUEUED copy overwrote the refetched SENT row with the same id.
 * - Success evidence (provider message id, SENT / DELIVERED / READ)
 *   must override an earlier transient Failed — Boss 2026-12-16
 *   18:20: reconnect text delivered, admin showed Failed + "Could
 *   not send reply", reload showed Sent (one POST 201, no backend
 *   error). FAILED therefore ranks BELOW success, not above it.
 * - Failed is final only with no success evidence and a newer/equal
 *   timestamp than the competing copy; a newer QUEUED copy (retry
 *   re-queued) wins over an older Failed.
 */
const MESSAGE_STATUS_RANK: Record<string, number> = {
  QUEUED: 0,
  RECEIVED: 0,
  RECORDED: 0,
  FAILED: 1,
  SENT: 2,
  DELIVERED: 3,
  READ: 4,
  SEEN: 4,
}

const SUCCESS_STATUSES = new Set(['SENT', 'DELIVERED', 'READ', 'SEEN'])

function isFailedCopy(message: InboxMessage): boolean {
  return (
    Boolean(message.failed) ||
    (message.status ?? '').toUpperCase() === 'FAILED'
  )
}

/** 0 = no success evidence; higher = further along delivery. */
function successRank(message: InboxMessage): number {
  const status = (message.status ?? '').toUpperCase()
  const byStatus = SUCCESS_STATUSES.has(status)
    ? (MESSAGE_STATUS_RANK[status] ?? 0)
    : 0
  // A provider id proves acceptance even if this copy's status lagged.
  return Math.max(byStatus, message.externalMessageId ? 2 : 0)
}

function copyTimestamp(message: InboxMessage): number | null {
  const parsed = Date.parse(message.updatedAt ?? message.createdAt ?? '')
  return Number.isNaN(parsed) ? null : parsed
}

export function messageStatusRank(message: InboxMessage): number {
  const success = successRank(message)
  if (success > 0) return success
  if (isFailedCopy(message)) return MESSAGE_STATUS_RANK.FAILED
  return MESSAGE_STATUS_RANK[(message.status ?? '').toUpperCase()] ?? 0
}

/** Merge two copies of one message; success evidence wins. */
export function mergeInboxMessage(
  existing: InboxMessage,
  incoming: InboxMessage,
): InboxMessage {
  const existingSuccess = successRank(existing)
  const incomingSuccess = successRank(incoming)
  let winner: InboxMessage
  if (existingSuccess > 0 || incomingSuccess > 0) {
    // Success overrides Failed regardless of arrival order; on a tie
    // prefer the non-failed copy, then the incoming one.
    if (incomingSuccess !== existingSuccess) {
      winner = incomingSuccess > existingSuccess ? incoming : existing
    } else if (isFailedCopy(incoming) !== isFailedCopy(existing)) {
      winner = isFailedCopy(incoming) ? existing : incoming
    } else if (
      Boolean(incoming.clientMessageId ?? incoming.senderUserId) !==
      Boolean(existing.clientMessageId ?? existing.senderUserId)
    ) {
      // Echo duplicate (Boss 2026-12-16 IG image): keep the staff
      // row's identity/attachment over the provider echo copy.
      winner =
        incoming.clientMessageId ?? incoming.senderUserId ? incoming : existing
    } else {
      winner = incoming
    }
  } else if (isFailedCopy(existing) !== isFailedCopy(incoming)) {
    // No success evidence: Failed is final only when it is not older
    // than the competing copy. Unknown timestamps fall back to
    // arrival order (the incoming copy is the fresher observation).
    const failedCopy = isFailedCopy(incoming) ? incoming : existing
    const otherCopy = failedCopy === incoming ? existing : incoming
    const failedAt = copyTimestamp(failedCopy)
    const otherAt = copyTimestamp(otherCopy)
    winner =
      failedAt === null || otherAt === null || failedAt >= otherAt
        ? failedCopy
        : otherCopy
  } else {
    winner =
      messageStatusRank(incoming) >= messageStatusRank(existing)
        ? incoming
        : existing
  }
  const loser = winner === incoming ? existing : incoming
  const winnerFailed = isFailedCopy(winner) && successRank(winner) === 0
  return {
    ...loser,
    ...winner,
    // Provider-id-only evidence still renders as Sent, never Failed.
    status:
      successRank(winner) > 0 &&
      !SUCCESS_STATUSES.has((winner.status ?? '').toUpperCase())
        ? 'SENT'
        : winner.status,
    externalMessageId:
      winner.externalMessageId ?? loser.externalMessageId ?? null,
    // Never lose rich content a thinner copy omitted.
    attachment: winner.attachment ?? loser.attachment ?? null,
    catalog: winner.catalog ?? loser.catalog ?? null,
    catalogOrder: winner.catalogOrder ?? loser.catalogOrder ?? null,
    quoted: winner.quoted ?? loser.quoted ?? null,
    reactions: winner.reactions?.length
      ? winner.reactions
      : (loser.reactions ?? []),
    clientMessageId: winner.clientMessageId ?? loser.clientMessageId,
    pending: undefined,
    failed: winnerFailed ? true : undefined,
    lastError: winnerFailed
      ? (winner.lastError ?? loser.lastError ?? null)
      : successRank(winner) > 0
        ? null
        : (winner.lastError ?? loser.lastError ?? null),
  }
}

/**
 * Apply one realtime/REST message to a thread list: replace the same
 * id in place (status updates QUEUED -> SENT/FAILED land promptly,
 * no reload), drop the optimistic row it acknowledges, else append.
 */
/**
 * Provider echo of our own send can persist as a second row when its
 * external id differs from the send response id (Boss 2026-12-16:
 * Instagram image showed ZAMMAM + Staff/Photo bubbles, both Sent,
 * after reopen). Same reply, same media kind/body, seconds apart,
 * one staff/client copy and one echo copy (no client id) = one
 * message. Two staff sends (both client ids) never collapse.
 */
export function isEchoDuplicate(a: InboxMessage, b: InboxMessage): boolean {
  if (a.id === b.id) return true
  if (a.kind !== 'reply' || b.kind !== 'reply') return false
  if (a.clientMessageId && b.clientMessageId) {
    return a.clientMessageId === b.clientMessageId
  }
  if (
    a.externalMessageId &&
    b.externalMessageId &&
    a.externalMessageId === b.externalMessageId
  ) {
    return true
  }
  const staffCopy = a.clientMessageId ?? a.senderUserId ? a : b
  const echoCopy = staffCopy === a ? b : a
  if (!(staffCopy.clientMessageId ?? staffCopy.senderUserId)) return false
  if (echoCopy.clientMessageId) return false
  const at = copyTimestamp(a)
  const bt = copyTimestamp(b)
  if (at === null || bt === null || Math.abs(at - bt) > 180_000) return false
  const norm = (m: InboxMessage) =>
    ['[image]', '[video]', '[file]', 'Photo', ''].includes(m.body.trim())
      ? ''
      : m.body.trim()
  if (norm(a) !== norm(b)) return false
  const kindOf = (m: InboxMessage) =>
    m.attachment?.kind === 'photo' ? 'image' : (m.attachment?.kind ?? '')
  return kindOf(a) === kindOf(b)
}

/** Conversation count for one channel from the overview (missing = 0
 * once the overview has loaded; undefined while it has not). */
export function overviewChannelCount(
  overview: InboxOverview | undefined,
  channel: InboxChannel,
): number | undefined {
  if (!overview) return undefined
  return overview.byChannel?.[channel] ?? 0
}

/** Total conversations from the same overview source. */
export function overviewTotal(
  overview: InboxOverview | undefined,
): number | undefined {
  if (!overview) return undefined
  return overview.totalConversations ?? overview.queues?.all
}

/**
 * Chronological order the list promises: Newest = latest activity
 * first, Oldest = earliest first, Waiting = longest wait first,
 * Unread = most unread first. Applied client-side so the visible
 * order is true even if a page arrives unsorted.
 */
export function sortConversations<T extends ConversationSummary>(
  list: T[],
  sort: string,
): T[] {
  const time = (c: ConversationSummary) =>
    c.lastMessageAt ? Date.parse(c.lastMessageAt) || 0 : 0
  const byNewest = (a: T, b: T) => time(b) - time(a)
  const sorted = [...list]
  switch (sort) {
    case 'oldest':
      sorted.sort((a, b) => time(a) - time(b))
      break
    case 'waiting':
      sorted.sort(
        (a, b) => (b.waitingMinutes ?? -1) - (a.waitingMinutes ?? -1) || byNewest(a, b),
      )
      break
    case 'unread':
      sorted.sort((a, b) => b.unreadCount - a.unreadCount || byNewest(a, b))
      break
    default:
      sorted.sort(byNewest)
  }
  return sorted
}

/** A message with nothing to show: no body, media, catalog or quote.
 * Failed rows are kept — their human error label is the content. */
export function isEmptyInboxMessage(message: InboxMessage): boolean {
  if (message.failed || message.deletedAt) return false
  return (
    !message.body?.trim() &&
    !message.attachment &&
    !message.catalog?.products?.length &&
    !message.catalogOrder &&
    !message.quoted
  )
}

export function applyInboxMessage(
  messages: InboxMessage[],
  incoming: InboxMessage,
): InboxMessage[] {
  const index = messages.findIndex((m) => isEchoDuplicate(m, incoming))
  if (index === -1) return [...messages, incoming]
  const matched = messages[index]
  const merged =
    matched.pending || matched.id.startsWith('optimistic:')
      ? incoming
      : mergeInboxMessage(matched, incoming)
  return messages
    .filter((m, i) => i === index || !isEchoDuplicate(m, incoming))
    .map((m, i) => (i === index ? merged : m))
}

/** Dedupe copies/echo rows of the same message, furthest status wins. */
export function dedupeInboxMessages(
  messages: InboxMessage[],
): InboxMessage[] {
  const out: InboxMessage[] = []
  for (const message of messages) {
    const index = out.findIndex((m) => isEchoDuplicate(m, message))
    if (index === -1) out.push(message)
    else out[index] = mergeInboxMessage(out[index], message)
  }
  return out
}

export function emitInboxRead(conversationId: string) {
  inboxSocket?.emit('read', { conversationId })
}

/**
 * Send over the socket and await the server ack. Falls back to the
 * HTTP endpoint (same idempotency key) on ANY socket failure — down,
 * timeout, or an error ack — so a reply is never lost to a transient
 * disconnect and a real server refusal surfaces over HTTP.
 */
export async function sendInboxMessageRealtime(input: {
  conversationId: string
  body: string
  kind: 'reply' | 'note'
  clientMessageId: string
  replyToMessageId?: string
  attachment?: MessageAttachment | null
  catalogProductIds?: string[]
}): Promise<InboxMessage> {
  const socket = inboxSocket
  if (socket?.connected) {
    try {
      const ack = asRecord(
        await socket.timeout(3000).emitWithAck('message:send', {
          conversationId: input.conversationId,
          body: input.body,
          kind: input.kind,
          clientMessageId: input.clientMessageId,
          ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
          ...(input.attachment ? { attachment: input.attachment } : {}),
          ...(input.catalogProductIds?.length
            ? { catalogProductIds: input.catalogProductIds }
            : {}),
        }),
      )
      if (ack.ok === true && ack.message) return normalizeMessage(ack.message)
      throw new Error(asString(ack.error) ?? 'send_failed')
    } catch {
      // ANY socket failure falls back to HTTP with the same
      // clientMessageId (idempotent on the server, so no double-send).
      // Live bug 2026-12-15: a non-'send_failed' ack error (e.g. an
      // entitlement/permission throw inside postMessage) was rethrown
      // here, so no HTTP POST ever reached tenant-api, nothing was
      // logged server-side, and the reply simply failed. The HTTP
      // attempt either succeeds (socket-only failure: stale ticket /
      // permission snapshot) or surfaces the real server error with a
      // status code the toast can show and logs can prove.
    }
  }
  const res = await apiClient.post(
    `/inbox/conversations/${input.conversationId}/messages`,
    {
      body: input.body,
      direction: input.kind === 'note' ? 'INTERNAL_NOTE' : 'OUTBOUND',
      clientMessageId: input.clientMessageId,
      ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
      ...(input.attachment ? { attachment: input.attachment } : {}),
      ...(input.catalogProductIds?.length
        ? { catalogProductIds: input.catalogProductIds }
        : {}),
    },
  )
  return normalizeMessage(res.data)
}

/**
 * Upload one chat media file through the staff inbox endpoint, which
 * enforces the same guardrails as the visitor upload (allow-list,
 * size/duration caps, magic bytes, re-encode, rate limits). Voice
 * recordings go through here too — the generic media-library upload
 * rejects audio. Returns the attachment to send with the message.
 */
export interface UploadInboxMediaOptions {
  onProgress?: (pct: number) => void
  signal?: AbortSignal
}

/**
 * Client-side photo shrink before upload (Boss 2026-12-16: selecting
 * a photo loaded forever). Phone photos are multi-MB; the server caps
 * the long edge at 2048 anyway, so resize/compress in the browser to
 * max 1600px JPEG first — upload becomes seconds, not a silent wait.
 * GIF/AVIF and anything undecodable pass through untouched (server
 * converts those); failure here never blocks the send.
 */
export async function prepareChatImage(file: File): Promise<File> {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) return file
  if (file.size <= 800 * 1024) return file
  try {
    if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return file
    const bitmap = await createImageBitmap(file)
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height))
    if (scale >= 1 && file.size <= 1_500_000) return file
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) return file
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.85),
    )
    if (!blob || blob.size >= file.size) return file
    return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', {
      type: 'image/jpeg',
    })
  } catch {
    return file
  }
}

export async function uploadInboxMedia(
  conversationId: string,
  file: File,
  durationSeconds?: number | null,
  options?: UploadInboxMediaOptions,
): Promise<MessageAttachment> {
  const fd = new FormData()
  // durationSeconds BEFORE the file: @fastify/multipart yields the file
  // part as soon as its header is seen, so fields appended after a
  // multi-MB file are not parsed yet when the server first looks at them.
  if (durationSeconds != null) fd.append('durationSeconds', String(Math.round(durationSeconds)))
  fd.append('file', file)
  const res = await apiClient.post<{
    kind: string
    url: string
    filename: string
    size: number
    mimeType: string
    mediaId?: string
    durationSeconds?: number
  }>(
    `/inbox/conversations/${encodeURIComponent(conversationId)}/upload`,
    fd,
    {
      headers: { 'Content-Type': 'multipart/form-data' },
      // No silent 120s loading (Boss 2026-12-16): progress % shows,
      // Cancel aborts, and 60s without completion is a clear error
      // the composer offers to retry.
      timeout: 60_000,
      signal: options?.signal,
      onUploadProgress: options?.onProgress
        ? (e) => {
            if (e.total) options.onProgress!(Math.min(100, Math.round((e.loaded / e.total) * 100)))
          }
        : undefined,
    },
  )
  const data = (res.data ?? {}) as {
    kind?: string
    url: string
    filename: string
    size: number
    mimeType: string
    mediaId?: string
    durationSeconds?: number
  }
  const mimeType = data.mimeType ?? file.type
  return {
    kind:
      data.kind === 'document'
        ? 'file'
        : (data.kind ??
          (mimeType.startsWith('video/')
            ? 'video'
            : mimeType.startsWith('audio/')
              ? 'voice'
              : mimeType === 'application/pdf'
                ? 'file'
                : 'image')),
    url: data.url,
    mimeType,
    sizeBytes: data.size ?? file.size,
    durationSeconds: data.durationSeconds ?? durationSeconds ?? null,
    name: data.filename ?? file.name,
    mediaId: data.mediaId ?? null,
    status: 'ok',
  }
}

/** Moderation: block or restore the media on one chat message. */
export async function setMessageMediaStatus(
  conversationId: string,
  messageId: string,
  status: 'blocked' | 'ok',
) {
  const res = await apiClient.post(
    `/inbox/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/media`,
    { status },
  )
  return normalizeMessage(res.data)
}

// ---------------------------------------------------------------------------
// API calls
// ---------------------------------------------------------------------------

export interface ConversationFilters {
  search?: string
  channel?: string
  websiteId?: string
  connectionId?: string
  salesChannelEntityId?: string
  status?: string
  assigned?: string
  queue?: string
  unread?: boolean
  tag?: string
  activityFrom?: string
  activityTo?: string
  customerState?: string
  orderState?: string
  sort?: string
  cursor?: string
  limit?: number
}

export const inboxApi = {
  overview: () =>
    apiClient.get('/inbox/overview').then((res) => {
      const raw = unwrapObject(res.data, ['overview'])
      // Single source for every platform count in the UI (sidebar,
      // Channels tabs, Filters): byChannel keys normalised to the
      // canonical channel ids, missing channel = 0, and the total
      // derived from the same numbers when the backend omits it —
      // surfaces can no longer contradict each other.
      const byChannelRaw = asRecord(raw.byChannel)
      const byChannel: Record<string, number> = {}
      for (const channel of INBOX_CHANNELS) {
        const value =
          asNumber(byChannelRaw[channel]) ??
          asNumber(byChannelRaw[channel.toLowerCase()])
        if (value !== undefined) byChannel[channel] = value
      }
      const queues = asRecord(raw.queues)
      const channelSum = Object.values(byChannel).reduce((a, b) => a + b, 0)
      return {
        ...raw,
        byChannel: Object.keys(byChannel).length ? byChannel : undefined,
        totalConversations:
          asNumber(pick(raw, ['totalConversations', 'total', 'conversations'])) ??
          asNumber(queues.all) ??
          (Object.keys(byChannel).length ? channelSum : undefined),
        openCount:
          asNumber(pick(raw, ['openCount', 'open'])) ??
          asNumber(asRecord(raw.byStatus).OPEN),
        unreadCount:
          asNumber(pick(raw, ['unreadCount', 'unread', 'unreadTotal'])),
      } as InboxOverview
    }),

  /**
   * One row per connection (multi-account: several rows per channel,
   * website single), plus an honest "not set up" placeholder for any
   * channel the backend did not report at all.
   */
  channels: () =>
    apiClient.get('/inbox/channels').then((res) => {
      const reported = unwrapList(res.data, ['channels'])
        .map(normalizeChannel)
        .filter((c): c is ChannelState => c !== null)
      return INBOX_CHANNELS.flatMap((channel) => {
        const rows = reported.filter((c) => c.channel === channel)
        return rows.length > 0
          ? rows
          : [
              {
                channel,
                status: 'not_set_up',
                connected: false,
                enabled: false,
              } as ChannelState,
            ]
      })
    }),

  disconnect: (connectionId: string) =>
    apiClient
      .delete(
        `/inbox/channels/connections/${encodeURIComponent(connectionId)}`,
      )
      .then((res) => res.data),

  enableWebsite: () =>
    apiClient.post('/inbox/channels/website/enable').then((res) => res.data),

  disableWebsite: () =>
    apiClient.post('/inbox/channels/website/disable').then((res) => res.data),

  channelEntities: (channel?: InboxChannel) =>
    apiClient
      .get('/inbox/channels/entities', {
        params: channel ? { channel } : {},
      })
      .then((res) => unwrapList(res.data, ['entities']) as unknown as SalesChannelEntityOption[]),

  createChannelEntity: (input: {
    channel: InboxChannel
    name: string
    username?: string
    link?: string
    phone?: string
  }) =>
    apiClient
      .post('/inbox/channels/entities', input)
      .then((res) => res.data as SalesChannelEntityOption),

  linkConnectionEntity: (
    connectionId: string,
    salesChannelEntityId: string | null,
  ) =>
    apiClient
      .patch(
        `/inbox/channels/connections/${encodeURIComponent(connectionId)}/entity`,
        { salesChannelEntityId },
      )
      .then((res) => res.data),

  connectIntent: (channel: InboxChannel, salesChannelEntityId?: string) =>
    apiClient
      .post(
        `/inbox/channels/${channel.toLowerCase()}/connect-intent`,
        salesChannelEntityId ? { salesChannelEntityId } : undefined,
      )
      .then((res) => {
        const raw = unwrapObject(res.data)
        const connectUrl = asString(
          pick(raw, ['connectUrl', 'url', 'redirectUrl']),
        )
        const oauthConfigured =
          typeof raw.oauthConfigured === 'boolean'
            ? raw.oauthConfigured
            : typeof raw.configured === 'boolean'
              ? raw.configured
              : undefined
        return {
          status: asString(raw.status),
          message: asString(pick(raw, ['message', 'detail'])),
          url: connectUrl,
          connectUrl,
          configured: oauthConfigured,
          oauthConfigured,
          connectedCount: asNumber(raw.connectedCount),
          salesChannelEntityId:
            asString(raw.salesChannelEntityId) ?? null,
          embeddedSignup: (() => {
            const es = asRecord(raw.embeddedSignup)
            const appId = asString(es.appId)
            const configId = asString(es.configId)
            const state = asString(es.state)
            return appId && configId && state
              ? { appId, configId, state }
              : null
          })(),
        } as ConnectIntentResult
      }),

  whatsappEmbeddedSignup: (body: {
    code: string; state: string
    wabaId?: string; phoneNumberId?: string; businessId?: string
  }) =>
    apiClient
      .post('/inbox/channels/whatsapp/embedded-signup', body)
      .then((res) => unwrapObject(res.data)),

  conversations: (filters: ConversationFilters = {}) =>
    inboxApi.conversationsPage(filters).then((page) => page.data),

  conversationsPage: (filters: ConversationFilters = {}) =>
    apiClient
      .get('/inbox/conversations', {
        params: {
          ...(filters.search ? { search: filters.search } : {}),
          ...(filters.channel ? { channel: filters.channel } : {}),
          ...(filters.websiteId ? { websiteId: filters.websiteId } : {}),
          ...(filters.connectionId
            ? { connectionId: filters.connectionId }
            : {}),
          ...(filters.salesChannelEntityId
            ? { salesChannelEntityId: filters.salesChannelEntityId }
            : {}),
          ...(filters.status ? { status: filters.status } : {}),
          ...(filters.assigned ? { assigned: filters.assigned } : {}),
          ...(filters.queue && filters.queue !== 'all'
            ? { queue: filters.queue }
            : {}),
          ...(filters.unread ? { unread: 'true' } : {}),
          ...(filters.tag ? { tag: filters.tag } : {}),
          ...(filters.activityFrom
            ? { activityFrom: filters.activityFrom }
            : {}),
          ...(filters.activityTo ? { activityTo: filters.activityTo } : {}),
          ...(filters.customerState
            ? { customerState: filters.customerState }
            : {}),
          ...(filters.orderState ? { orderState: filters.orderState } : {}),
          // Always explicit — omitting 'newest' let the backend
          // default decide, and the list was not chronological.
          ...(filters.sort ? { sort: filters.sort } : {}),
          ...(filters.cursor ? { cursor: filters.cursor } : {}),
          ...(filters.limit ? { limit: filters.limit } : {}),
        },
      })
      .then((res) => ({
        data: unwrapList(res.data, ['conversations']).map(
          normalizeConversation,
        ),
        total:
          asNumber(asRecord(res.data).total) ??
          unwrapList(res.data, ['conversations']).length,
        nextCursor:
          typeof asRecord(res.data).nextCursor === 'string'
            ? (asRecord(res.data).nextCursor as string)
            : null,
      })),

  bulkConversations: (input: {
    ids: string[]
    action: 'assign' | 'status' | 'markRead'
    assignedToUserId?: string | null
    status?: string
  }) =>
    apiClient
      .post('/inbox/conversations/bulk', input)
      .then((res) => res.data as { updated: number; requested: number }),

  tags: () =>
    apiClient
      .get('/inbox/tags')
      .then((res) =>
        unwrapList(res.data, ['tags'])
          .map((t) => asString(t.name))
          .filter((t): t is string => Boolean(t)),
      ),

  conversation: (id: string) =>
    apiClient.get(`/inbox/conversations/${id}`).then((res) => {
      const raw = unwrapObject(res.data, ['conversation'])
      const summary = normalizeConversation(raw)
      return {
        ...summary,
        messages: unwrapList(raw.messages).map(normalizeMessage),
        customer: normalizeCustomer(raw, summary),
        totalMessages: asNumber(
          pick(raw, ['totalMessages', 'messageCount', 'messagesTotal']),
        ),
      } as ConversationDetail
    }),

  /** Cursor page of messages, newest-first (for load-older). */
  messages: (
    id: string,
    options: { cursor?: string; limit?: number } = {},
  ): Promise<MessagePage> =>
    apiClient
      .get(`/inbox/conversations/${id}/messages`, {
        params: {
          ...(options.cursor ? { cursor: options.cursor } : {}),
          ...(options.limit ? { limit: options.limit } : {}),
        },
      })
      .then((res) => {
        const raw = asRecord(res.data)
        return {
          items: unwrapList(res.data, ['messages']).map(normalizeMessage),
          nextCursor: asString(raw.nextCursor) ?? null,
          readThrough:
            asString(pick(raw, ['readThrough', 'customerReadThrough', 'customerReadThroughAt'])) ?? null,
          customerReadThroughAt:
            asString(pick(raw, ['customerReadThroughAt', 'customerReadThrough'])) ?? null,
          staffReadThroughAt:
            asString(pick(raw, ['staffReadThroughAt', 'staffReadThrough'])) ?? null,
        }
      }),

  /** UI patch keys map to backend: assigneeId -> assignedToUserId. */
  updateConversation: (
    id: string,
    patch: { status?: string; assigneeId?: string | null },
  ) =>
    apiClient
      .patch(`/inbox/conversations/${id}`, {
        ...(patch.status ? { status: patch.status } : {}),
        ...('assigneeId' in patch
          ? { assignedToUserId: patch.assigneeId ?? null }
          : {}),
      })
      .then((res) => res.data),

  markRead: (id: string) =>
    apiClient
      .patch(`/inbox/conversations/${id}`, { markRead: true })
      .then((res) => res.data),

  startConversation: (input: { phone: string; connectionId?: string; templateName?: string; templateLanguage?: string }) =>
    apiClient.post('/inbox/conversations/start', input).then((res) => res.data as { conversationId: string }),

  sendMessage: (
    id: string,
    body: string,
    kind: 'reply' | 'note',
    clientMessageId?: string,
  ) =>
    apiClient
      .post(`/inbox/conversations/${id}/messages`, {
        body,
        direction: kind === 'note' ? 'INTERNAL_NOTE' : 'OUTBOUND',
        ...(clientMessageId ? { clientMessageId } : {}),
      })
      .then((res) => res.data),

  /**
   * One-click collect: save / look up a value the customer wrote in a
   * message. Write kinds return {duplicate}; verify kinds return
   * {match} (or match: null — never a guess).
   */
  collectFromMessage: (
    id: string,
    input: {
      kind:
        | 'email'
        | 'phone'
        | 'address'
        | 'birthday'
        | 'company'
        | 'order'
        | 'payment'
        | 'product'
      value: string
      messageId?: string
      sourceText?: string
    },
  ) =>
    apiClient
      .post(`/inbox/conversations/${id}/collect`, input)
      .then((res) => res.data as {
        ok: boolean
        kind: string
        value: string
        duplicate?: boolean
        match?: {
          orderId?: string
          displayId?: string | null
          total?: number
          paymentStatus?: string | null
          status?: string | null
          paymentId?: string
          amount?: number
          gatewayCode?: string
          productId?: string
          name?: string
          price?: number
          imageUrl?: string | null
          url?: string | null
        } | null
        customer?: CustomerPanelData
      }),

  addTag: (id: string, tag: string) =>
    apiClient
      .post(`/inbox/conversations/${id}/tags`, { name: tag })
      .then((res) => res.data),

  /** Moderation: block or restore the media on one chat message. */
  setMessageMediaStatus: (
    conversationId: string,
    messageId: string,
    status: 'blocked' | 'ok',
  ): Promise<InboxMessage> => setMessageMediaStatus(conversationId, messageId, status),

  /** Typing indicator (all channels; backend forwards it). */
  typing: (conversationId: string, typing: boolean) =>
    postInboxTyping(conversationId, typing),

  /**
   * React to a message. An empty emoji removes the caller's own
   * reaction (toggle-off); a different emoji replaces it.
   */
  reactToMessage: (
    conversationId: string,
    messageId: string,
    emoji: string,
  ): Promise<Partial<InboxMessage>> =>
    apiClient
      .post(
        `/inbox/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/reactions`,
        { emoji },
      )
      .then((res) => normalizeMessagePatch(res.data)),

  /** Edit a sent message — website channel only (platforms forbid it). */
  editMessage: (
    conversationId: string,
    messageId: string,
    body: string,
  ): Promise<Partial<InboxMessage>> =>
    apiClient
      .patch(
        `/inbox/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}`,
        { body },
      )
      .then((res) => normalizeMessagePatch(res.data)),

  /** Delete a sent message — website channel only. */
  deleteMessage: (
    conversationId: string,
    messageId: string,
  ): Promise<Partial<InboxMessage>> =>
    apiClient
      .delete(
        `/inbox/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}`,
      )
      .then((res) => normalizeMessagePatch(res.data)),

  /** Backend deletes by tag id; resolve the name via the tag list. */
  removeTag: async (id: string, tag: string) => {
    const res = await apiClient.get('/inbox/tags')
    const found = unwrapList(res.data, ['tags']).find(
      (t) => asString(t.name) === tag,
    )
    if (!found?.id) return null
    const del = await apiClient.delete(
      `/inbox/conversations/${id}/tags/${String(found.id)}`,
    )
    return del.data
  },

  savedReplies: () =>
    apiClient.get('/inbox/saved-replies').then((res) =>
      unwrapList(res.data, ['savedReplies']).map((raw) => ({
        id: String(raw.id ?? ''),
        title: asString(raw.title) ?? 'Untitled',
        body: asString(raw.body) ?? '',
        shortcut: asString(raw.shortcut),
      })),
    ),

  createSavedReply: (input: { title: string; body: string; shortcut?: string }) =>
    apiClient
      .post('/inbox/saved-replies', {
        title: input.title,
        body: input.body,
        // Shortcut must persist — it powers the composer's /shortcut
        // quick-replies input. (Previously dropped here, so it never saved.)
        ...(input.shortcut !== undefined ? { shortcut: input.shortcut } : {}),
      })
      .then((res) => res.data),

  updateSavedReply: (
    id: string,
    input: { title: string; body: string; shortcut?: string },
  ) =>
    apiClient
      .patch(`/inbox/saved-replies/${id}`, {
        title: input.title,
        body: input.body,
        // Sent even when empty so clearing a shortcut actually clears it.
        ...(input.shortcut !== undefined ? { shortcut: input.shortcut } : {}),
      })
      .then((res) => res.data),

  deleteSavedReply: (id: string) =>
    apiClient.delete(`/inbox/saved-replies/${id}`).then((res) => res.data),

  autoReplyRules: () =>
    apiClient.get('/inbox/auto-reply-rules').then((res) =>
      unwrapList(res.data, ['rules', 'autoReplyRules']).map((raw) => ({
        id: String(raw.id ?? ''),
        name: asString(raw.name) ?? 'Untitled rule',
        keyword:
          asString(pick(raw, ['keyword', 'triggerKeyword', 'trigger'])) ??
          (Array.isArray(raw.triggerKeywords)
            ? asString(raw.triggerKeywords[0])
            : undefined),
        channel: asString(raw.channel),
        body: asString(pick(raw, ['replyBody', 'body', 'reply'])) ?? '',
        enabled: raw.isEnabled === true || raw.enabled === true,
      })),
    ),

  createAutoReplyRule: (input: {
    name: string
    keyword?: string
    channel?: string
    body: string
    enabled: boolean
  }) =>
    apiClient
      .post('/inbox/auto-reply-rules', {
        name: input.name,
        ...(input.keyword ? { triggerKeywords: [input.keyword] } : {}),
        ...(input.channel ? { channel: input.channel } : {}),
        replyBody: input.body,
        isEnabled: input.enabled,
      })
      .then((res) => res.data),

  updateAutoReplyRule: (
    id: string,
    input: Partial<{
      name: string
      keyword?: string
      channel?: string
      body: string
      enabled: boolean
    }>,
  ) =>
    apiClient
      .patch(`/inbox/auto-reply-rules/${id}`, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.keyword !== undefined
          ? { triggerKeywords: input.keyword ? [input.keyword] : [] }
          : {}),
        ...(input.channel !== undefined
          ? { channel: input.channel || null }
          : {}),
        ...(input.body !== undefined ? { replyBody: input.body } : {}),
        ...(input.enabled !== undefined ? { isEnabled: input.enabled } : {}),
      })
      .then((res) => res.data),

  deleteAutoReplyRule: (id: string) =>
    apiClient.delete(`/inbox/auto-reply-rules/${id}`).then((res) => res.data),

  staffPerformance: (range?: { from: string; to: string }) =>
    apiClient
      .get('/inbox/staff-performance', {
        params: range ? { from: range.from, to: range.to } : {},
      })
      .then((res): StaffPerformanceReport => {
        const raw = asRecord(res.data)
        const team = asRecord(raw.team)
        const num = (v: unknown) => asNumber(v) ?? 0
        const numOrNull = (v: unknown) => asNumber(v) ?? null
        return {
          scope: raw.scope === 'self' ? 'self' : 'team',
          range: {
            from: asString(asRecord(raw.range).from) ?? range?.from ?? '',
            to: asString(asRecord(raw.range).to) ?? range?.to ?? '',
          },
          team: {
            handled: num(team.handled),
            replies: num(team.replies),
            resolved: num(team.resolved),
            medianFirstReplySeconds: numOrNull(team.medianFirstReplySeconds),
            medianHandlingSeconds: numOrNull(team.medianHandlingSeconds),
            waitingNow: num(team.waitingNow),
            longestWaitingSeconds: numOrNull(team.longestWaitingSeconds),
            waitingUnassigned: num(team.waitingUnassigned),
            avgReplySeconds: numOrNull(team.avgReplySeconds),
            fastestReplySeconds: numOrNull(team.fastestReplySeconds),
            slowestReplySeconds: numOrNull(team.slowestReplySeconds),
            replySamples: num(team.replySamples),
            p90FirstReplySeconds: numOrNull(team.p90FirstReplySeconds),
            firstReplySamples: num(team.firstReplySamples),
            medianReplySeconds: numOrNull(team.medianReplySeconds),
            p90ReplySeconds: numOrNull(team.p90ReplySeconds),
            medianWaitingSeconds: numOrNull(team.medianWaitingSeconds),
            p90WaitingSeconds: numOrNull(team.p90WaitingSeconds),
            slaBreachPct: numOrNull(team.slaBreachPct),
            resolutionSlaBreachPct: numOrNull(team.resolutionSlaBreachPct),
            waitingSlaBreach: num(team.waitingSlaBreach),
          },
          config: raw.config as InboxAnalyticsConfig | undefined,
          staff: unwrapList(res.data, ['staff']).map((row) => ({
            userId: String(pick(row, ['userId', 'id', 'staffId']) ?? ''),
            id: String(pick(row, ['userId', 'id', 'staffId']) ?? ''),
            name: asString(pick(row, ['name', 'staffName', 'userName'])) ?? null,
            handled: num(row.handled),
            replies: num(row.replies),
            resolved: num(row.resolved),
            medianFirstReplySeconds: numOrNull(row.medianFirstReplySeconds),
            medianHandlingSeconds: numOrNull(row.medianHandlingSeconds),
            waitingNow: num(row.waitingNow),
            assigned: num(row.assigned),
            open: num(row.open),
            pending: num(row.pending),
            avgFirstResponseMinutes: numOrNull(row.avgFirstResponseMinutes),
            avgReplySeconds: numOrNull(row.avgReplySeconds),
            fastestReplySeconds: numOrNull(row.fastestReplySeconds),
            slowestReplySeconds: numOrNull(row.slowestReplySeconds),
            replySamples: num(row.replySamples),
            p90FirstReplySeconds: numOrNull(row.p90FirstReplySeconds),
            medianReplySeconds: numOrNull(row.medianReplySeconds),
            p90ReplySeconds: numOrNull(row.p90ReplySeconds),
            medianWaitingSeconds: numOrNull(row.medianWaitingSeconds),
            p90WaitingSeconds: numOrNull(row.p90WaitingSeconds),
            slaBreachPct: numOrNull(row.slaBreachPct),
          })),
        }
      }),

  staffPerformanceConversations: (input: {
    userId: string
    from: string
    to: string
    cursor?: string
  }) =>
    apiClient
      .get('/inbox/staff-performance/conversations', {
        params: {
          userId: input.userId,
          from: input.from,
          to: input.to,
          ...(input.cursor ? { cursor: input.cursor } : {}),
        },
      })
      .then(
        (
          res,
        ): { rows: StaffPerformanceConversation[]; nextCursor: string | null } => ({
          rows: unwrapList(res.data, ['rows']).map((row) => ({
            id: String(row.id ?? ''),
            customerName: asString(row.customerName) ?? null,
            channel: asString(row.channel) ?? '',
            status: asString(row.status) ?? '',
            firstReplySeconds: asNumber(row.firstReplySeconds) ?? null,
            firstReplyMine: row.firstReplyMine === true,
            handlingSeconds: asNumber(row.handlingSeconds) ?? null,
            resolveSeconds: asNumber(row.resolveSeconds) ?? null,
            waitingSeconds: asNumber(row.waitingSeconds) ?? null,
            openSeconds: asNumber(row.openSeconds) ?? null,
            avgReplySeconds: asNumber(row.avgReplySeconds) ?? null,
            fastestReplySeconds: asNumber(row.fastestReplySeconds) ?? null,
            slowestReplySeconds: asNumber(row.slowestReplySeconds) ?? null,
            replySamples: asNumber(row.replySamples) ?? 0,
            lastMessageAt: asString(row.lastMessageAt) ?? null,
          })),
          nextCursor: asString(asRecord(res.data).nextCursor) ?? null,
        }),
      ),

  analyticsConfig: () =>
    apiClient
      .get('/inbox/analytics-config')
      .then(
        (res): { config: InboxAnalyticsConfig; configured: boolean } =>
          res.data,
      ),

  saveAnalyticsConfig: (config: InboxAnalyticsConfig) =>
    apiClient
      .put('/inbox/analytics-config', config)
      .then(
        (res): { config: InboxAnalyticsConfig; configured: boolean } =>
          res.data,
      ),

  staffCandidates: () =>
    apiClient.get('/inbox/staff-candidates').then((res) =>
      unwrapList(res.data, ['staff', 'candidates', 'users']).map((raw) => ({
        id: String(pick(raw, ['id', 'userId', 'staffId']) ?? ''),
        name: asString(pick(raw, ['name', 'fullName'])) ?? 'Unknown',
        email: asString(raw.email),
      })),
    ),
}
