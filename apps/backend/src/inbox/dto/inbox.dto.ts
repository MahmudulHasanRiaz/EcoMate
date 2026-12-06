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

  @IsString()
  @MaxLength(10000)
  body: string;

  /** Client-generated idempotency key for optimistic realtime sends. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  clientMessageId?: string;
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
