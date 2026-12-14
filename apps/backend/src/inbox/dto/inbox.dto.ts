import {
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  ArrayMaxSize,
  ArrayMinSize,
} from 'class-validator';

/** Unified Inbox V1 channels — exactly these five, no email (roadmap §7). */
export const INBOX_CHANNELS = [
  'MESSENGER',
  'INSTAGRAM',
  'WHATSAPP',
  'TIKTOK',
  'WEBSITE',
] as const;
export type InboxChannel = (typeof INBOX_CHANNELS)[number];

export const INBOX_CONVERSATION_STATUSES = [
  'OPEN',
  'PENDING',
  'RESOLVED',
] as const;
export type InboxConversationStatus =
  (typeof INBOX_CONVERSATION_STATUSES)[number];

export const INBOX_CONNECTION_STATUSES = [
  'NOT_CONFIGURED',
  'CONNECTED',
  'DISCONNECTED',
  'ERROR',
] as const;

export class UpdateConversationDto {
  /** Null unassigns. Omit to leave unchanged. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  assignedToUserId?: string | null;

  @IsOptional()
  @IsIn([...INBOX_CONVERSATION_STATUSES])
  status?: InboxConversationStatus;

  /** True clears unreadCount (staff opened the thread). */
  @IsOptional()
  @IsBoolean()
  markRead?: boolean;
}

export class PostMessageDto {
  @IsIn(['OUTBOUND', 'INTERNAL_NOTE'])
  direction: 'OUTBOUND' | 'INTERNAL_NOTE';

  @IsOptional()
  @IsString()
  @MaxLength(10000)
  body?: string;

  /** Client-generated idempotency key for optimistic realtime sends. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  clientMessageId?: string;

  /** Reply-to-message: id of a message in the same conversation. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  replyToMessageId?: string;

  /** Media attachment (image/video/voice). Validated in service. */
  @IsOptional()
  attachment?: Record<string, unknown>;

  /**
   * Product catalog to send: list of product ids. The server resolves
   * name/price/image/url at send time and stores a snapshot, so cards
   * keep rendering even if the product later changes.
   */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(20)
  catalogProductIds?: string[];

  /**
   * Quick-reply buttons/chips offered with this message (Messenger /
   * Instagram / WhatsApp interactive / website chips). Stored in
   * message metadata; the provider send worker translates per
   * channel. Max 13 (Messenger's cap), each trimmed, <= 80 chars.
   */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(13)
  quickReplies?: string[];

  /**
   * WhatsApp template message (approved template name + language +
   * body parameters). WhatsApp only — the service refuses it on
   * other channels instead of silently sending plain text. Stored
   * in message metadata; body may be empty when a template is set.
   */
  @IsOptional()
  template?: { name: string; language: string; parameters?: string[] };
}

export class StartConversationDto {
  @IsString() @MaxLength(30) phone: string;
  @IsOptional() @IsString() @MaxLength(100) connectionId?: string;
  @IsOptional() @IsString() @MaxLength(200) templateName?: string;
  @IsOptional() @IsString() @MaxLength(20) templateLanguage?: string;
  @IsOptional() @IsString() @MaxLength(200) customerName?: string;
}

export class ReactToMessageDto {
  /** Emoji to set; empty string removes the staff member's reaction. */
  @IsString()
  @MaxLength(32)
  emoji: string;
}

export class EditMessageDto {
  @IsString()
  @MaxLength(10000)
  body: string;
}

export class TypingDto {
  /** Defaults to true; false clears the typing indicator. */
  @IsOptional()
  @IsBoolean()
  typing?: boolean;
}

export class HandoverDto {
  /**
   * Provider thread-control handover: 'pass' hands the thread to
   * another app (Meta handover protocol), 'take' takes it back.
   * Website chat has no thread control — refused there unless this
   * is purely an internal assignment (assignedToUserId below).
   */
  @IsOptional()
  @IsIn(['pass', 'take', 'release'])
  action?: 'pass' | 'take' | 'release';

  /** Target app id for action=pass (provider-specific). */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  targetAppId?: string;

  /** Internal handover: reassign the conversation (null unassigns). */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  assignedToUserId?: string | null;
}

export class CollectCustomerInfoDto {
  /**
   * What to do with the value. Write kinds save onto the customer
   * profile (email → profile email, phone → secondary phone, address →
   * shipping address, birthday/company → new profile columns). Verify
   * kinds never write: order/payment look the value up and return the
   * match (or no_match) — attaching a transaction or order id to the
   * wrong order would be guessing, so there is no write path for them.
   * Product verifies the SKU against the catalog and returns the product
   * so staff can add it to an order from the chat.
   */
  @IsIn(['email', 'phone', 'address', 'birthday', 'company', 'order', 'payment', 'product'])
  kind: 'email' | 'phone' | 'address' | 'birthday' | 'company' | 'order' | 'payment' | 'product';

  @IsString()
  @MaxLength(500)
  value: string;

  /** The message the value was collected from — the value must appear in it. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  messageId?: string;

  /** Exact text as it appeared in the message (e.g. "12 Jan 1990" for a birthday saved as ISO). */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  sourceText?: string;
}

export class AddConversationTagDto {
  @IsString()
  @MaxLength(60)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  color?: string;
}

export class CreateSavedReplyDto {
  @IsString()
  @MaxLength(120)
  title: string;

  @IsString()
  @MaxLength(10000)
  body: string;

  /** Omit/null = usable on every channel. */
  @IsOptional()
  @IsIn([...INBOX_CHANNELS])
  channel?: InboxChannel | null;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateSavedReplyDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(10000)
  body?: string;

  @IsOptional()
  @IsIn([...INBOX_CHANNELS])
  channel?: InboxChannel | null;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class CreateAutoReplyRuleDto {
  @IsString()
  @MaxLength(120)
  name: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  triggerKeywords?: string[];

  @IsString()
  @MaxLength(10000)
  replyBody: string;

  /** Omit/null = applies to every channel. */
  @IsOptional()
  @IsIn([...INBOX_CHANNELS])
  channel?: InboxChannel | null;

  /** Tenant-configured only; defaults to false in the database. */
  @IsOptional()
  @IsBoolean()
  isEnabled?: boolean;
}

export class UpdateAutoReplyRuleDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  triggerKeywords?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(10000)
  replyBody?: string;

  @IsOptional()
  @IsIn([...INBOX_CHANNELS])
  channel?: InboxChannel | null;

  @IsOptional()
  @IsBoolean()
  isEnabled?: boolean;
}

/** Inbox channel -> Sales Channels messaging-entity platform. */
export const INBOX_CHANNEL_ENTITY_PLATFORM: Record<string, string | null> = {
  MESSENGER: 'facebook',
  INSTAGRAM: 'instagram',
  WHATSAPP: 'whatsapp',
  TIKTOK: 'tiktok',
  WEBSITE: null,
};

export class WhatsAppEmbeddedSignupDto {
  @IsString() @MaxLength(2000) code: string;
  @IsString() @MaxLength(2000) state: string;
  @IsOptional() @IsString() @MaxLength(64) wabaId?: string;
  @IsOptional() @IsString() @MaxLength(64) phoneNumberId?: string;
  @IsOptional() @IsString() @MaxLength(64) businessId?: string;
}

export class ConnectIntentDto {
  /** Existing Sales Channels messaging entity to link the account to. */
  @IsOptional() @IsString() @MaxLength(100) salesChannelEntityId?: string;
}

export class CreateInboxEntityDto {
  @IsIn([...INBOX_CHANNELS]) channel: InboxChannel;
  @IsString() @MaxLength(160) name: string;
  @IsOptional() @IsString() @MaxLength(160) username?: string;
  @IsOptional() @IsString() @MaxLength(500) link?: string;
  @IsOptional() @IsString() @MaxLength(40) phone?: string;
}

export class LinkConnectionEntityDto {
  /** Null unlinks. Omit is invalid (service enforces presence). */
  @IsOptional() @IsString() @MaxLength(100)
  salesChannelEntityId?: string | null;
}

export class BulkConversationsDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100)
  @IsString({ each: true }) ids: string[];

  @IsIn(['assign', 'status', 'markRead']) action: 'assign' | 'status' | 'markRead';

  /** For action=assign; null unassigns. */
  @IsOptional() @IsString() @MaxLength(100)
  assignedToUserId?: string | null;

  @IsOptional() @IsIn([...INBOX_CONVERSATION_STATUSES])
  status?: InboxConversationStatus;
}
