/**
 * Console (sales & support) inbox — shared types + defensive
 * normalisation for the `/console-inbox/*` platform-api surface.
 *
 * Shapes mirror the tenant Unified Inbox (apps/admin
 * features/inbox/api.ts + backend inbox DTOs): channels
 * MESSENGER/INSTAGRAM/WHATSAPP/TIKTOK/WEBSITE, statuses
 * OPEN/PENDING/RESOLVED, PATCH {status, assignedToUserId, markRead},
 * POST message {body, direction:'OUTBOUND'|'INTERNAL_NOTE'}.
 * Responses are normalised defensively (bare array, {items},
 * {data}, {conversations}/{channels}/{messages} envelopes and the
 * same field aliases the tenant client accepts) so a minor naming
 * difference does not blank the workspace.
 */

import { humanizeKey } from './lane-a-guards';

export const CONSOLE_INBOX_CHANNELS = [
  'MESSENGER',
  'INSTAGRAM',
  'WHATSAPP',
  'TIKTOK',
  'WEBSITE',
] as const;

export type ConsoleInboxChannel = (typeof CONSOLE_INBOX_CHANNELS)[number];

export const CONSOLE_CHANNEL_LABELS: Record<ConsoleInboxChannel, string> = {
  MESSENGER: 'Messenger',
  INSTAGRAM: 'Instagram',
  WHATSAPP: 'WhatsApp',
  TIKTOK: 'TikTok',
  WEBSITE: 'Website live chat',
};

/** Connect-intent path segment per channel (tenant client lowercases). */
export function channelPathSegment(channel: ConsoleInboxChannel): string {
  return channel.toLowerCase();
}

export const CONSOLE_CONVERSATION_STATUSES = [
  'OPEN',
  'PENDING',
  'RESOLVED',
] as const;

export type ConsoleConversationStatus =
  (typeof CONSOLE_CONVERSATION_STATUSES)[number];

export function conversationStatusLabel(status: string): string {
  switch (status.toUpperCase()) {
    case 'OPEN':
      return 'Open';
    case 'PENDING':
      return 'Pending';
    case 'RESOLVED':
      return 'Resolved';
    default:
      return humanizeKey(status, 'Unknown');
  }
}

export interface ConsoleInboxOverview {
  totalConversations?: number;
  openCount?: number;
  unreadCount?: number;
  [key: string]: unknown;
}

export interface ConsoleChannelState {
  channel: ConsoleInboxChannel;
  /** Raw backend status, e.g. connected / not_connected / not_configured. */
  status: string;
  connected: boolean;
  enabled: boolean;
  configured?: boolean;
  accountName?: string;
  message?: string;
  connectionId?: string;
  externalAccountId?: string;
  displayName?: string;
  lastError?: string;
  connectedAt?: string;
}

export interface ConsoleConnectIntent {
  status?: string;
  message?: string;
  url?: string;
  connectUrl?: string;
  configured?: boolean;
}

export interface ConsoleConversation {
  id: string;
  channel: string;
  status: string;
  customerName: string;
  customerPhone?: string;
  customerProfilePictureUrl?: string | null;
  customerAvatarSeed?: string;
  lastMessagePreview?: string;
  lastMessageAt?: string;
  unreadCount: number;
  assigneeId?: string | null;
  assigneeName?: string;
  accountName?: string;
  connectionId?: string;
}

export interface ConsoleMessage {
  id: string;
  body: string;
  /** reply = sent by staff, note = internal only, inbound = from customer. */
  kind: 'reply' | 'note' | 'inbound' | string;
  senderName?: string;
  createdAt?: string;
  status?: string;
  lastError?: string | null;
  attachment?: { kind: string; url: string; name?: string | null } | null;
}

export interface ConsoleStaffCandidate {
  id: string;
  name: string;
  email?: string;
}

// ---------------------------------------------------------------------------
// Normalisation helpers (same approach as the tenant inbox client)
// ---------------------------------------------------------------------------

type Raw = Record<string, unknown>;

function asRecord(value: unknown): Raw {
  return value && typeof value === 'object' ? (value as Raw) : {};
}

function pick(raw: Raw, keys: string[]): unknown {
  for (const key of keys) {
    if (raw[key] !== undefined && raw[key] !== null) return raw[key];
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

/** Unwrap a list payload: bare array, or { items | data | <named key> }. */
export function unwrapList(payload: unknown, namedKeys: string[] = []): Raw[] {
  if (Array.isArray(payload)) return payload.map(asRecord);
  const raw = asRecord(payload);
  for (const key of [...namedKeys, 'items', 'data', 'results']) {
    if (Array.isArray(raw[key])) return (raw[key] as unknown[]).map(asRecord);
  }
  return [];
}

export function unwrapObject(payload: unknown, namedKeys: string[] = []): Raw {
  const raw = asRecord(payload);
  for (const key of [...namedKeys, 'data']) {
    const nested = raw[key];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      if (Object.keys(raw).length <= 3) return asRecord(nested);
    }
  }
  return raw;
}

export function normalizeOverview(payload: unknown): ConsoleInboxOverview {
  const raw = unwrapObject(payload, ['overview']);
  const byStatus = asRecord(raw.byStatus);
  const queues = asRecord(raw.queues);
  return {
    ...raw,
    totalConversations: asNumber(
      pick(raw, ['totalConversations', 'total', 'conversations']),
    ),
    openCount:
      asNumber(pick(raw, ['openCount', 'open'])) ??
      asNumber(byStatus.OPEN) ??
      asNumber(queues.open),
    unreadCount:
      asNumber(pick(raw, ['unreadCount', 'unread', 'unreadTotal'])) ??
      asNumber(queues.unread),
  };
}

function normalizeChannel(rawInput: unknown): ConsoleChannelState | null {
  const raw = asRecord(rawInput);
  const channel = asString(pick(raw, ['channel', 'type', 'key']))?.toUpperCase();
  if (
    !channel ||
    !(CONSOLE_INBOX_CHANNELS as readonly string[]).includes(channel)
  ) {
    return null;
  }
  const status = (asString(raw.status) ?? '').toLowerCase();
  const connected =
    raw.connected === true ||
    raw.isConnected === true ||
    status === 'connected' ||
    status === 'active';
  const displayName = asString(pick(raw, ['displayName', 'accountName', 'name']));
  return {
    channel: channel as ConsoleInboxChannel,
    status: status || (connected ? 'connected' : 'not_connected'),
    connected,
    enabled: raw.enabled === true || connected,
    configured:
      typeof raw.configured === 'boolean'
        ? raw.configured
        : typeof raw.oauthConfigured === 'boolean'
          ? raw.oauthConfigured
          : undefined,
    accountName: displayName,
    displayName,
    message: asString(raw.message),
    connectionId: asString(pick(raw, ['connectionId', 'id'])),
    externalAccountId: asString(raw.externalAccountId),
    lastError: asString(pick(raw, ['lastError', 'error'])),
    connectedAt: asString(raw.connectedAt),
  };
}

/**
 * One row per connection (several rows per channel possible, website
 * single), plus an honest "not set up" placeholder for any channel
 * the backend did not report at all — same contract as tenant admin.
 */
export function normalizeChannels(payload: unknown): ConsoleChannelState[] {
  const reported = unwrapList(payload, ['channels'])
    .map(normalizeChannel)
    .filter((c): c is ConsoleChannelState => c !== null);
  return CONSOLE_INBOX_CHANNELS.flatMap((channel) => {
    const rows = reported.filter((c) => c.channel === channel);
    return rows.length > 0
      ? rows
      : [
          {
            channel,
            status: 'not_set_up',
            connected: false,
            enabled: false,
          } as ConsoleChannelState,
        ];
  });
}

export function normalizeConnectIntent(
  payload: unknown,
): ConsoleConnectIntent {
  const raw = unwrapObject(payload);
  const url = asString(pick(raw, ['connectUrl', 'url', 'redirectUrl']));
  return {
    status: asString(raw.status),
    message: asString(pick(raw, ['message', 'detail'])),
    url,
    connectUrl: url,
    configured:
      typeof raw.oauthConfigured === 'boolean'
        ? raw.oauthConfigured
        : typeof raw.configured === 'boolean'
          ? raw.configured
          : undefined,
  };
}

export function normalizeConversation(
  rawInput: unknown,
): ConsoleConversation {
  const raw = asRecord(rawInput);
  const customer = asRecord(raw.customer);
  const assignee = asRecord(pick(raw, ['assignee', 'assignedTo']));
  const lastMessage = asRecord(raw.lastMessage);
  return {
    id: String(pick(raw, ['id', 'conversationId']) ?? ''),
    channel: asString(raw.channel) ?? 'WEBSITE',
    status: asString(raw.status) ?? 'OPEN',
    customerName:
      asString(pick(raw, ['customerName', 'name', 'contactName'])) ??
      asString(pick(customer, ['name', 'customerName'])) ??
      asString(pick(raw, ['customerPhone', 'phone'])) ??
      asString(customer.phone) ??
      'Customer',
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
      asString(pick(customer, ['profilePictureUrl', 'avatarUrl', 'photoUrl'])) ??
      null,
    customerAvatarSeed:
      asString(pick(raw, ['customerAvatarSeed', 'avatarSeed'])) ??
      asString(pick(customer, ['avatarSeed'])),
    lastMessagePreview:
      asString(
        pick(raw, ['lastMessagePreview', 'lastMessageBody', 'preview']),
      ) ?? asString(lastMessage.body),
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
    accountName:
      asString(raw.accountName) ??
      asString(asRecord(raw.connection).displayName),
    connectionId: asString(raw.connectionId),
  };
}

export function normalizeConversations(
  payload: unknown,
): ConsoleConversation[] {
  return unwrapList(payload, ['conversations'])
    .map(normalizeConversation)
    .filter((c) => c.id.length > 0);
}

/** Cursor page meta from a conversations list payload. The backend
 *  returns { data, total, nextCursor, limit }; without reading
 *  nextCursor the console silently capped the inbox at the first 50. */
export function conversationPageMeta(payload: unknown): {
  nextCursor: string | null;
  total: number | null;
} {
  const raw = asRecord(payload);
  const cursor = asString(raw.nextCursor);
  return {
    nextCursor: cursor && cursor.length > 0 ? cursor : null,
    total: asNumber(raw.total) ?? null,
  };
}

export function normalizeMessage(rawInput: unknown): ConsoleMessage {
  const raw = asRecord(rawInput);
  const direction = asString(pick(raw, ['direction', 'kind', 'type']));
  const dir = direction?.toUpperCase();
  const kind =
    dir === 'INTERNAL_NOTE' || dir === 'NOTE' || raw.isNote === true
      ? 'note'
      : dir === 'INBOUND' || dir === 'INCOMING' || dir === 'CUSTOMER'
        ? 'inbound'
        : 'reply';
  const sender = asRecord(raw.sender);
  const metadata = asRecord(raw.metadata);
  const attachmentRaw = asRecord(raw.attachment ?? metadata.attachment);
  const attachmentUrl = asString(attachmentRaw.url);
  return {
    id: String(pick(raw, ['id', 'messageId']) ?? ''),
    body: asString(pick(raw, ['body', 'text', 'content'])) ?? '',
    kind,
    senderName:
      asString(pick(raw, ['senderName', 'authorName'])) ??
      asString(sender.name),
    createdAt: asString(pick(raw, ['createdAt', 'sentAt'])),
    status: asString(raw.status),
    lastError: asString(raw.lastError) ?? null,
    attachment: attachmentUrl
      ? {
          kind: asString(attachmentRaw.kind) ?? '',
          url: attachmentUrl,
          name: asString(attachmentRaw.name) ?? null,
        }
      : null,
  };
}

/**
 * Messages endpoint: bare array / {items|messages|data}, possibly
 * newest-first with a cursor (tenant contract). Sort ascending by
 * createdAt when timestamps exist so the thread reads top-down;
 * stable for equal/missing timestamps.
 */
export function normalizeMessages(payload: unknown): ConsoleMessage[] {
  const messages = unwrapList(payload, ['messages']).map(normalizeMessage);
  return messages
    .map((message, index) => ({ message, index }))
    .sort((a, b) => {
      const at = a.message.createdAt ? Date.parse(a.message.createdAt) : NaN;
      const bt = b.message.createdAt ? Date.parse(b.message.createdAt) : NaN;
      if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) {
        return at - bt;
      }
      return a.index - b.index;
    })
    .map(({ message }) => message);
}

export function normalizeStaffCandidates(
  payload: unknown,
): ConsoleStaffCandidate[] {
  return unwrapList(payload, ['staff', 'candidates', 'users'])
    .map((raw) => ({
      id: String(pick(raw, ['id', 'userId', 'staffId']) ?? ''),
      name: asString(pick(raw, ['name', 'fullName'])) ?? 'Unknown',
      email: asString(raw.email),
    }))
    .filter((c) => c.id.length > 0);
}

/** Conversation id from a start/detail response, whatever the envelope. */
export function conversationIdFrom(payload: unknown): string | undefined {
  const raw = unwrapObject(payload, ['conversation']);
  return asString(pick(raw, ['id', 'conversationId']));
}
