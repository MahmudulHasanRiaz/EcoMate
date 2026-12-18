/**
 * Unified Inbox real channel layer: platform-OAuth connect flows,
 * encrypted provider tokens, outbound sending, webhook ingestion and
 * website live chat. Honesty rules from the foundation still hold:
 * unconfigured provider app = honest not-configured state, never a
 * fabricated URL or connected status; disconnected channel reply =
 * 409, never fake-sent.
 *
 * Website live chat dependency (Boss 2026-12-06): it is a Unified
 * Inbox feature that additionally requires the Storefront feature.
 * Default ON when both features exist (no connection row yet =
 * enabled); tenant can turn it off/on only with Storefront. Acquiring
 * Storefront later auto-enables it because enablement is computed
 * from current entitlements, not a one-time grant.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { InboxSendEnqueueService } from './inbox-send-enqueue';
import { PrismaService } from '../prisma/prisma.service';
import { requireTenantId, runWithTenant } from '../tenancy/tenant-context';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
} from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import {
  InboxDrizzleRepository,
  inboxDrizzleRead,
  inboxDrizzleReadFor,
  inboxDrizzleWrite,
  inboxDrizzleWriteFor,
} from './inbox-drizzle.repository';
import {
  InboxClaimOutboxDrizzleRepository,
  inboxClaimOutbox,
} from './inbox-claim-outbox-drizzle.repository';
import {
  orderSendPartsForGo,
  parseSendParts,
  withSendPart,
  type InboxSendPartRecord,
} from './inbox-send-parts';
import {
  InboxWebhookDrizzleRepository,
  inboxReactionRecord,
  inboxWebhookIngest,
} from './inbox-webhook-drizzle.repository';
import {
  InboxThreadMutateDrizzleRepository,
  inboxThreadMutate,
  inboxThreadMutateFor,
} from './inbox-thread-mutate-drizzle.repository';
import {
  InboxResidueDrizzleRepository,
  inboxResidue,
  inboxResidueFor,
} from './inbox-residue-drizzle.repository';
import {
  InboxDisconnectPresenceDrizzleRepository,
  selectInboxDisconnectPresence,
} from './inbox-disconnect-presence-drizzle.repository';
import {
  InboxLinkConnectionPresenceDrizzleRepository,
  selectInboxLinkConnectionPresence,
} from './inbox-link-connection-presence-drizzle.repository';
import {
  InboxConnectIntentPresenceDrizzleRepository,
  selectInboxConnectIntentPresence,
} from './inbox-connect-intent-presence-drizzle.repository';
import {
  InboxListChannelsPresenceDrizzleRepository,
  selectInboxListChannelsPresence,
  type InboxListChannelsPresenceRow,
} from './inbox-list-channels-presence-drizzle.repository';
import { TenantEntitlementsService } from '../tenancy/tenant-entitlements.service';
import { EncryptionService } from '../common/utils/encryption';
import { normalizePhone, phoneVariants } from '../common/utils/phone-utils';
import { MediaService } from '../media/media.service';
import { OrdersService } from '../orders/orders.service';
import { RateLimitCounterService } from '../common/rate-limit/rate-limit-counter.service';
import {
  CHAT_VOICE_MAX_BYTES,
  checkChatMediaUploadRate,
  sanitizeChatImage,
  validateChatMediaFile,
} from './chat-media';
import {
  VoiceTranscodeError,
  resolveVoiceTranscode,
  transcodeVoiceToM4a,
} from './voice-transcode';
import {
  asRecord,
  contentMetadata,
  parseAttachment,
  resolveQuote,
  richPreview,
  withAttachmentStatus,
  type InboxAttachment,
} from './inbox-message-content';
import {
  ChannelAppsClient,
  InboxChannelApps,
  metaConfigured,
  tiktokConfigured,
  whatsappConfigured,
} from './channel-apps.client';
import {
  INSTAGRAM_WEBHOOK_FIELDS,
  MESSENGER_WEBHOOK_FIELDS,
  metaAuthorizeUrl,
  metaExchangeCode,
  metaFetchCustomerName,
  metaHandover,
  metaDiagnosticsSummary,
  metaResolveChannelAccounts,
  metaSendMessage,
  metaSendReaction,
  metaSenderAction,
  metaSubscribe,
  ProviderAccount,
  ProviderError,
  tiktokAuthorizeUrl,
  tiktokExchangeCode,
  tiktokRefreshToken,
  tiktokSendMessage,
  tiktokSenderAction,
  whatsappResolveNumbers,
  whatsappMarkRead,
  whatsappSendMessage,
  whatsappSubscribe,
  whatsappThreadControl,
} from './providers';
import { signInboxSocketTicket, signInboxState, verifyInboxState, verifyVisitorToken, signVisitorToken } from './inbox-state';
import { InboxEventsService } from './inbox-events.service';
import {
  ChannelProfilePictureService,
  connectionProfilePicture,
} from './channel-profile-picture.service';
import { attachSenderNames, realtimeMessage } from './inbox-events.service';
import {
  CreateInboxEntityDto,
  INBOX_CHANNELS,
  INBOX_CHANNEL_ENTITY_PLATFORM,
  InboxChannel,
} from './dto/inbox.dto';

/** Per-channel micro add-on keys (packaging slice C). MESSENGER is the
 * Facebook channel; WEBSITE is website live chat. Each key gates
 * connect + use of that channel only — history/conversations of a
 * channel the tenant no longer holds stay readable, disconnect stays
 * allowed, and inbound webhook ingestion is never dropped. */
export const INBOX_CHANNEL_FEATURES: Record<InboxChannel, string> = {
  MESSENGER: 'inbox_facebook',
  INSTAGRAM: 'inbox_instagram',
  WHATSAPP: 'inbox_whatsapp',
  TIKTOK: 'inbox_tiktok',
  WEBSITE: 'inbox_website_chat',
};

export function callbackUri(channel: string): string {
  const base = (process.env.PUBLIC_API_BASE_URL || '').replace(/\/+$/, '');
  return `${base}/api/inbox/oauth/${channel.toLowerCase()}/callback`;
}

/**
 * Voice-format guard (Boss 2026-12-16). Each provider accepts only
 * some audio containers; sending e.g. a Chrome-recorded WebM to
 * Messenger/Instagram/WhatsApp fails at the provider (or worse,
 * silently), so fail clear BEFORE any provider call with the honest
 * reason. Format is read from attachment mime, then file name, then
 * URL extension. Unknown format = allowed (provider decides) — only
 * a KNOWN unsupported format is blocked. TikTok media send here is
 * link-as-text only, so a voice note can never go as a fake "File:"
 * link — it fails honestly. Website chat plays any chat voice type.
 * Uploads are transcoded to M4A first (voice-transcode.ts), so this
 * guard now only catches legacy/pre-transcode attachments.
 * Platform matrix (secondary sources, labelled in PUSH.md):
 * Messenger mp3/aac/m4a/wav/ogg/mp4; Instagram aac/m4a/wav/mp4;
 * WhatsApp aac/mp4/mpeg(mp3)/amr/ogg-opus.
 */
const VOICE_FORMATS_BY_CHANNEL: Record<string, readonly string[]> = {
  MESSENGER: ['mp3', 'aac', 'm4a', 'wav', 'ogg', 'mp4'],
  INSTAGRAM: ['aac', 'm4a', 'wav', 'mp4'],
  // m4a = the MP4 container (audio/mp4) WhatsApp accepts; the
  // recorder names MP4 voice notes .m4a, so both spellings pass.
  WHATSAPP: ['aac', 'mp4', 'm4a', 'mp3', 'amr', 'ogg'],
};

export function voiceAttachmentFormat(
  attachment: Record<string, unknown>,
): { format: string | null; opus: boolean | null } {
  const mime = String(attachment.mimeType ?? attachment.mime_type ?? attachment.mime ?? '')
    .trim()
    .toLowerCase();
  const base = mime.split(';')[0].trim();
  const byMime: Record<string, string> = {
    'audio/mpeg': 'mp3',
    'audio/mp3': 'mp3',
    'audio/aac': 'aac',
    'audio/x-aac': 'aac',
    'audio/mp4': 'mp4',
    'audio/x-m4a': 'm4a',
    'audio/m4a': 'm4a',
    'audio/ogg': 'ogg',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/wave': 'wav',
    'audio/amr': 'amr',
    'audio/webm': 'webm',
  };
  const opus = /codecs\s*=\s*"?opus/.test(mime)
    ? true
    : /codecs\s*=/.test(mime)
      ? false
      : null;
  if (byMime[base]) return { format: byMime[base], opus };
  const nameOrUrl = String(
    attachment.name ?? attachment.filename ?? attachment.url ?? attachment.link ?? '',
  );
  const ext = (nameOrUrl.split(/[?#]/)[0].match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
  const known = ['mp3', 'aac', 'm4a', 'wav', 'ogg', 'mp4', 'amr', 'webm'];
  return { format: known.includes(ext) ? ext : null, opus };
}

/** Honest fail-clear message for an undeliverable voice note, or null. */
export function voiceSendError(
  channel: string,
  attachment: Record<string, unknown>,
): string | null {
  const kind = String(attachment.kind ?? attachment.type ?? '');
  const mime = String(attachment.mimeType ?? attachment.mime_type ?? '');
  if (kind !== 'voice' && kind !== 'audio' && !mime.toLowerCase().startsWith('audio/')) {
    return null;
  }
  if (channel === 'WEBSITE') return null;
  if (channel === 'TIKTOK') {
    return 'Voice messages cannot be sent on TikTok yet — TikTok media send is not connected, so the voice note was not sent as a file link. Please type the message instead.';
  }
  const allowed = VOICE_FORMATS_BY_CHANNEL[channel];
  if (!allowed) return null;
  const { format, opus } = voiceAttachmentFormat(attachment);
  if (!format) return null; // unknown container: let the provider decide
  const label =
    channel === 'WHATSAPP' ? 'WhatsApp' : channel === 'INSTAGRAM' ? 'Instagram' : 'Messenger';
  // Opus inside an MP4/M4A container (Android Chrome MediaRecorder,
  // Boss live 2026-12-17): the container looks universal but Meta
  // rejects the codec — "(#100) This attachment format is not
  // supported". New uploads are probed + transcoded at store time
  // (voice-transcode.ts); this guard fails legacy attachments clear
  // before the provider call instead of surfacing the raw #100.
  if (opus === true && (format === 'mp4' || format === 'm4a' || format === 'aac')) {
    return `${label} does not accept Opus-encoded voice messages in an ${format.toUpperCase()} container (accepted: AAC/M4A), so this voice note was not sent. Please re-record it in the inbox.`;
  }
  if (channel === 'WHATSAPP' && format === 'ogg' && opus === false) {
    return 'WhatsApp only accepts OGG voice notes encoded with Opus; this recording uses another codec, so it was not sent. Please re-record it in the inbox.';
  }
  if (allowed.includes(format)) return null;
  return `${label} does not accept ${format.toUpperCase()} voice messages (accepted: ${allowed
    .map((f) => f.toUpperCase())
    .join(', ')}), so this voice note was not sent. Please re-record it in the inbox.`;
}

@Injectable()
export class InboxChannelsService {
  private readonly logger = new Logger(InboxChannelsService.name);
  private readonly drizzleReads?: InboxDrizzleRepository;
  private readonly drizzleClaimRepo?: InboxClaimOutboxDrizzleRepository;
  private readonly drizzleWebhookRepo?: InboxWebhookDrizzleRepository;
  private readonly drizzleThreadRepo?: InboxThreadMutateDrizzleRepository;
  private readonly drizzleResidueRepo?: InboxResidueDrizzleRepository;
  private readonly drizzleDisconnectPresenceRepo?: InboxDisconnectPresenceDrizzleRepository;
  private readonly drizzleLinkConnectionPresenceRepo?: InboxLinkConnectionPresenceDrizzleRepository;
  private readonly drizzleConnectIntentPresenceRepo?: InboxConnectIntentPresenceDrizzleRepository;
  private readonly drizzleListChannelsPresenceRepo?: InboxListChannelsPresenceDrizzleRepository;
  /** Next allowed webhook-resubscribe heal time per connection id
   * (in-process throttle; see healMetaWebhookSubscriptions). */
  private readonly webhookHealAttempts = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly apps: ChannelAppsClient,
    private readonly encryption: EncryptionService,
    private readonly events: InboxEventsService,
    @Optional() private readonly entitlements?: TenantEntitlementsService,
    @Optional() private readonly media?: MediaService,
    @Optional() private readonly orders?: OrdersService,
    @Optional() private readonly rateCounter?: RateLimitCounterService,
    // Auto-reply enqueue (existing send path). Optional so unit
    // harnesses construct without BullMQ; InboxModule registers the
    // queue + Go enqueue service, so production always has both.
    // Token string = @nestjs/bullmq getQueueToken('inbox-send');
    // spelled out so this file does not import the queue package.
    @Optional()
    @Inject('BullQueue_inbox-send')
    private readonly sendQueue?: {
      add: (name: string, data: unknown, opts?: unknown) => Promise<unknown>;
    },
    @Optional() private readonly sendEnqueue?: InboxSendEnqueueService,
    @Optional()
    private readonly profilePictures?: ChannelProfilePictureService,
    // Drizzle read path (packet10). @Optional, appended after the
    // existing params (fail-to-Prisma); InboxModule imports both
    // modules, construction never connects (lazy pool).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    // Packet58-G shadow (OFF): disconnect-presence dual-read
    // compare only; InboxModule already imports ShadowModule.
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new InboxDrizzleRepository(database)
      : undefined;
    this.drizzleClaimRepo = database
      ? new InboxClaimOutboxDrizzleRepository(database)
      : undefined;
    this.drizzleWebhookRepo = database
      ? new InboxWebhookDrizzleRepository(database)
      : undefined;
    this.drizzleThreadRepo = database
      ? new InboxThreadMutateDrizzleRepository(database)
      : undefined;
    this.drizzleResidueRepo = database
      ? new InboxResidueDrizzleRepository(database)
      : undefined;
    this.drizzleDisconnectPresenceRepo = database
      ? new InboxDisconnectPresenceDrizzleRepository(database)
      : undefined;
    this.drizzleLinkConnectionPresenceRepo = database
      ? new InboxLinkConnectionPresenceDrizzleRepository(database)
      : undefined;
    this.drizzleConnectIntentPresenceRepo = database
      ? new InboxConnectIntentPresenceDrizzleRepository(database)
      : undefined;
    this.drizzleListChannelsPresenceRepo = database
      ? new InboxListChannelsPresenceDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet10, products pattern):
   * 'inbox.reads' closure only; anything else is Prisma.
   * Scope here: listEntities, messagePage, messagesAfter, the
   * stampAttachmentStatus media lookup, plus packet14 guard/
   * display reads (assertEntityForChannel, messageReactions,
   * single-message sender names, websiteChatEnabled
   * status-only, visitorOwnMessage, lookupKnownVisitor).
   * listChannels view read flips only under
   * 'inbox.list-channels-presence' (packet66-C; heal/backfill
   * secret legs stay Prisma) and every write/send/
   * webhook/OAuth read stays Prisma — see
   * inbox-drizzle.repository.ts header.
   */
  private drizzleRead() {
    return inboxDrizzleRead(this.drizzleReads, this.flags);
  }

  /** Dual-path selection for reads keyed by a validated tenantId param. */
  private drizzleReadFor(tenantId: string) {
    return inboxDrizzleReadFor(this.drizzleReads, this.flags, tenantId);
  }

  /**
   * Dual-path write selection (packet19c): 'inbox.writes' only,
   * safe non-send/non-ingest writes here (website toggle,
   * createEntity, linkConnectionEntity scalar, audit insert).
   * OAuth/connect/disconnect (credentials), sends, ingest and
   * provider state stay Prisma — see repository header.
   */
  private drizzleWrite() {
    return inboxDrizzleWrite(this.drizzleReads, this.flags);
  }

  private drizzleWriteFor(tenantId: string) {
    return inboxDrizzleWriteFor(this.drizzleReads, this.flags, tenantId);
  }

  /**
   * Dual-path claim selection (packet28-D + packet29-D safe
   * expansion): 'inbox.claim-outbox' only — atomic QUEUED
   * claim + owner-fenced send ledger legs, messaging-window
   * reads, quoted lookup, quoteDelivered merge. Flag OFF is
   * today's Prisma attemptSend/markFailed exactly;
   * connection/token/provider legs stay Prisma either way.
   * See inbox-claim-outbox-drizzle.repository.ts header.
   */
  private drizzleClaim() {
    return inboxClaimOutbox(this.drizzleClaimRepo, this.flags);
  }

  /**
   * Dual-path webhook selection (packet34-B, D-safe):
   * 'inbox.webhook-ingest' whole-op legs (ingest tx, auto-
   * reply, status rank, watermarks, edit, reaction target)
   * and 'inbox.reaction-record' (shared staff/webhook
   * reaction record). No D1-D8 decision-blocked leg: no
   * sweep, no SENDING, no parts/lease change. Flag OFF is
   * today's Prisma path exactly; secret/provider legs stay
   * Prisma either way. See inbox-webhook-drizzle.repository.
   */
  private drizzleWebhook() {
    return inboxWebhookIngest(this.drizzleWebhookRepo, this.flags);
  }

  private drizzleReaction() {
    return inboxReactionRecord(this.drizzleWebhookRepo, this.flags);
  }

  /**
   * Dual-path thread-mutation selection (packet35-C, D-safe):
   * 'inbox.thread-mutate' whole-op legs (visitor edit/delete/
   * mark-read, profile name, markSeen local stamp, scalar
   * conversation/react-target reads, website ensure/start).
   * No D1-D8 leg, no provider/token leg; flag OFF is today's
   * Prisma path exactly. See
   * inbox-thread-mutate-drizzle.repository.ts header.
   */
  private drizzleThread() {
    return inboxThreadMutate(this.drizzleThreadRepo, this.flags);
  }

  private drizzleThreadFor(tenantId: string) {
    return inboxThreadMutateFor(this.drizzleThreadRepo, this.flags, tenantId);
  }

  /**
   * Dual-path residue selection (packet36-B, D-safe):
   * 'inbox.residue-ops' only — linkConnectionEntity whole-op,
   * heal lastError stamps, latestInbound, visitor/staff
   * guards, visitor quote snapshot. No D1-D8/send/provider
   * leg; flag OFF is today's Prisma path exactly. See
   * inbox-residue-drizzle.repository.ts header.
   */
  private drizzleResidue() {
    return inboxResidue(this.drizzleResidueRepo, this.flags);
  }

  private drizzleResidueFor(tenantId: string) {
    return inboxResidueFor(this.drizzleResidueRepo, this.flags, tenantId);
  }

  /**
   * Dual-path disconnect gate selection (packet53-C):
   * 'inbox.disconnect-presence' only — the disconnect
   * existence read with token presence booleans in SQL,
   * ciphertext never selected. Flag OFF is today's
   * Prisma findFirst exactly; the token-nulling update,
   * binding release, audit and publish legs stay Prisma/
   * service either way. See
   * inbox-disconnect-presence-drizzle.repository.ts.
   */
  private drizzleDisconnectPresence() {
    return selectInboxDisconnectPresence(
      this.drizzleDisconnectPresenceRepo,
      this.flags,
    );
  }

  /**
   * Packet60-C 'inbox.link-connection-presence'
   * (flag OFF, fail-to-Prisma): linkConnectionEntity
   * existence probe only, on the Prisma fallback path
   * (residue-ops whole-op keeps precedence) —
   * id/channel/status/metadata + token-presence booleans
   * in SQL, ciphertext never selected. Entity assert /
   * clash / update / profile-picture / audit legs stay
   * Prisma/service either way. See
   * inbox-link-connection-presence-drizzle.repository.ts.
   */
  private drizzleLinkConnectionPresence() {
    return selectInboxLinkConnectionPresence(
      this.drizzleLinkConnectionPresenceRepo,
      this.flags,
    );
  }

  /**
   * Packet61-C 'inbox.connect-intent-presence'
   * (flag OFF, fail-to-Prisma): connectIntent
   * existing-accounts probe only — channelView fields +
   * token-presence booleans in SQL, ciphertext never
   * selected. Channel/feature/entity asserts, apps
   * config and OAuth URL/state legs stay Prisma/service
   * either way. See
   * inbox-connect-intent-presence-drizzle.repository.ts.
   */
  private drizzleConnectIntentPresence() {
    return selectInboxConnectIntentPresence(
      this.drizzleConnectIntentPresenceRepo,
      this.flags,
    );
  }

  /**
   * Packet66-C 'inbox.list-channels-presence'
   * (flag OFF, fail-to-Prisma): listChannels view read
   * only — channelView fields + token-presence
   * booleans in SQL, ciphertext never selected. The
   * heal/backfill secret-use legs stay Prisma,
   * re-fetching ciphertext only for presence-eligible
   * rows. See
   * inbox-list-channels-presence-drizzle.repository.ts.
   */
  private drizzleListChannelsPresence() {
    return selectInboxListChannelsPresence(
      this.drizzleListChannelsPresenceRepo,
      this.flags,
    );
  }

  /**
   * Presence-row mirror of
   * ChannelProfilePictureService.needsRefresh (token
   * value replaced by its presence boolean): which
   * rows the backfill leg would actually fetch a
   * picture for. backfill() re-checks with the real
   * token on the Prisma secret leg.
   */
  private pictureRefreshDue(row: InboxListChannelsPresenceRow): boolean {
    if (
      row.status !== 'CONNECTED' ||
      !row.externalAccountId ||
      !row.hasAccessToken ||
      row.channel === 'WEBSITE'
    ) {
      return false;
    }
    if (!connectionProfilePicture(row.metadata)) return true;
    const meta =
      row.metadata && typeof row.metadata === 'object'
        ? (row.metadata as Record<string, unknown>)
        : {};
    const fetchedAt = Date.parse(String(meta['profilePictureFetchedAt'] ?? ''));
    return (
      Number.isNaN(fetchedAt) ||
      Date.now() - fetchedAt > 7 * 24 * 60 * 60 * 1000
    );
  }

  /** attachSenderNames on whichever path is selected. */
  private async namedRows<
    T extends {
      conversationId: string;
      direction: string;
      senderUserId?: string | null;
    },
  >(tenantId: string, rows: T[]) {
    const drizzle = this.drizzleRead();
    if (drizzle) return drizzle.repository.attachSenderNames(tenantId, rows);
    const claim = this.drizzleClaim();
    if (claim) return claim.repository.attachSenderNames(tenantId, rows);
    return attachSenderNames(this.prisma as never, tenantId, rows as never);
  }

  /** Resolve the author name/role onto a message row before it goes on
   * the wire (realtime event or REST page), so no reply is anonymous. */
  private async named<T extends { conversationId: string; direction: string; senderUserId?: string | null }>(
    tenantId: string,
    message: T,
  ): Promise<T & { senderName: string | null; senderRole: string | null }> {
    const [named] = await this.namedRows(tenantId, [message]);
    return named as T & { senderName: string | null; senderRole: string | null };
  }

  // ── Feature dependency ─────────────────────────────────────────────

  hasStorefront(): boolean {
    return this.entitlements ? this.entitlements.canUse('storefront') : false;
  }
  hasInbox(): boolean {
    return this.entitlements
      ? this.entitlements.canUse('admin_unified_inbox')
      : false;
  }

  /** Per-channel micro add-on. Fail-closed like hasInbox/hasStorefront:
   * no entitlements service (unit harness) = not granted. In the app
   * TenancyModule is global, so the service is always present. */
  hasChannelFeature(channel: InboxChannel): boolean {
    return this.entitlements
      ? this.entitlements.canUse(INBOX_CHANNEL_FEATURES[channel])
      : false;
  }

  assertChannelFeature(channel: InboxChannel): void {
    const feature = INBOX_CHANNEL_FEATURES[channel];
    if (!this.hasChannelFeature(channel)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'FEATURE_NOT_INCLUDED',
        feature,
        message: `Feature "${feature}" is not included in your plan`,
      });
    }
  }

  /** Website live chat: Inbox + Storefront, default ON, tenant toggle. */
  async websiteChatEnabled(tenantId: string): Promise<boolean> {
    if (
      !this.hasInbox() ||
      !this.hasStorefront() ||
      !this.hasChannelFeature('WEBSITE')
    )
      return false;
    const drizzle = this.drizzleReadFor(tenantId);
    const connection = drizzle
      ? await drizzle.repository.websiteConnectionStatus(tenantId)
      : await this.prisma.inboxChannelConnection.findFirst({
          where: { tenantId, channel: 'WEBSITE' },
        });
    // No row yet = default ON. Explicit DISCONNECTED = tenant turned off.
    return connection?.status !== 'DISCONNECTED';
  }

  // ── Channel listing / connect intent ───────────────────────────────

  channelView(
    channel: InboxChannel,
    connection: Record<string, unknown> | null,
    oauthConfigured: boolean,
    extra: Record<string, unknown> = {},
  ) {
    return {
      channel,
      feature: INBOX_CHANNEL_FEATURES[channel],
      featureIncluded: this.hasChannelFeature(channel),
      status: (connection?.['status'] as string) ?? 'NOT_CONFIGURED',
      isConnected: connection?.['status'] === 'CONNECTED',
      connectionId: (connection?.['id'] as string) ?? null,
      externalAccountId:
        (connection?.['externalAccountId'] as string) ?? null,
      displayName: (connection?.['displayName'] as string) ?? null,
      profilePictureUrl:
        connectionProfilePicture(connection?.['metadata']) ??
        ((connection?.['salesChannelEntity'] as Record<string, unknown>)
          ?.['logoUrl'] as string) ??
        null,
      lastError: (connection?.['lastError'] as string) ?? null,
      connectedAt: (connection?.['connectedAt'] as Date) ?? null,
      salesChannelEntityId:
        (connection?.['salesChannelEntityId'] as string) ?? null,
      salesChannelEntity:
        (connection?.['salesChannelEntity'] as Record<string, unknown>) ??
        null,
      oauthConfigured,
      ...extra,
      // Tokens/credentialRef are deliberately never exposed.
    };
  }

  private oauthConfiguredFor(
    channel: InboxChannel,
    apps: InboxChannelApps,
  ): boolean {
    switch (channel) {
      case 'MESSENGER':
      case 'INSTAGRAM':
        return metaConfigured(apps) && Boolean(apps.meta.configId);
      case 'WHATSAPP':
        return whatsappConfigured(apps);
      case 'TIKTOK':
        return tiktokConfigured(apps);
      default:
        return false;
    }
  }

  async listChannels() {
    const tenantId = requireTenantId();
    // Packet66-C probe leg (flag OFF = exact Prisma findMany).
    const presence = this.drizzleListChannelsPresence();
    const [connections, apps] = await Promise.all([
      presence
        ? presence.repository.findChannelConnections(presence.tenantId)
        : this.prisma.inboxChannelConnection.findMany({
            where: { tenantId },
            orderBy: [{ channel: 'asc' }, { createdAt: 'asc' }],
            include: {
              salesChannelEntity: {
                select: {
                  id: true, name: true, platform: true, username: true,
                  phone: true, link: true, isActive: true, logoUrl: true,
                },
              },
            },
          }),
      this.apps.getApps(),
    ]);
    // Auto-heal: a CONNECTED Messenger/Instagram row whose webhook
    // subscription failed at connect time (e.g. the invalid
    // `messaging_reactions` field rejected the whole call) gets
    // resubscribed with the current field list — no reconnect/OAuth
    // needed. Fire-and-forget + throttled so listing stays fast.
    // Packet66-C: heal is a secret-use leg and stays Prisma —
    // flag ON re-fetches ciphertext only for presence-eligible
    // candidates (heal re-checks every gate + throttle itself).
    const healCandidates = presence
      ? (connections as InboxListChannelsPresenceRow[]).filter(
          (c) =>
            c.status === 'CONNECTED' &&
            (c.channel === 'MESSENGER' || c.channel === 'INSTAGRAM') &&
            c.hasAccessToken &&
            !!c.externalAccountId,
        )
      : null;
    void (
      healCandidates
        ? healCandidates.length
          ? this.prisma.inboxChannelConnection
              .findMany({
                where: {
                  tenantId,
                  id: { in: healCandidates.map((c) => c.id) },
                },
                orderBy: [{ channel: 'asc' }, { createdAt: 'asc' }],
                select: {
                  id: true,
                  channel: true,
                  status: true,
                  externalAccountId: true,
                  accessTokenEnc: true,
                  lastError: true,
                },
              })
              .then((secretRows) =>
                this.healMetaWebhookSubscriptions(tenantId, secretRows, apps),
              )
          : Promise.resolve(0)
        : this.healMetaWebhookSubscriptions(
            tenantId,
            connections as never,
            apps,
          )
    ).catch((error) =>
      this.logger.warn(
        `Inbox webhook heal failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    // Profile-picture backfill for already-connected accounts (Boss
    // 2026-12-16): awaited only for accounts missing/stale a picture
    // (throttled on failure), so the first list after deploy already
    // shows the Page/IG/WhatsApp/TikTok picture, not a letter.
    if (this.profilePictures) {
      // Never let a slow provider picture fetch hold the channel
      // list (and with it the inbox history behind it) hostage:
      // use the backfill only if it lands quickly, otherwise let
      // it finish in the background — it persists to the DB, so
      // the next list shows the picture (Boss 2026-12-16:
      // conversations kept loading after disconnect).
      // Packet66-C: backfill is a secret-use leg and stays
      // Prisma — flag ON re-fetches ciphertext only for
      // picture-due rows (backfill re-checks needsRefresh
      // with the real token); no due row = no Prisma query.
      const pictureDue = presence
        ? (connections as InboxListChannelsPresenceRow[]).filter((c) =>
            this.pictureRefreshDue(c),
          )
        : null;
      const backfill = (
        pictureDue
          ? pictureDue.length
            ? this.prisma.inboxChannelConnection
                .findMany({
                  where: {
                    tenantId,
                    id: { in: pictureDue.map((c) => c.id) },
                  },
                  orderBy: [{ channel: 'asc' }, { createdAt: 'asc' }],
                  select: {
                    id: true,
                    channel: true,
                    status: true,
                    externalAccountId: true,
                    accessTokenEnc: true,
                    salesChannelEntityId: true,
                    metadata: true,
                  },
                })
                .then((secretRows) =>
                  this.profilePictures!.backfill(
                    secretRows as never,
                    apps,
                    tenantId,
                  ),
                )
            : Promise.resolve(new Map<string, string>())
          : this.profilePictures.backfill(connections as never, apps, tenantId)
      ).catch(() => new Map<string, string>());
      const pictures = await Promise.race([
        backfill,
        new Promise<Map<string, string>>((resolve) =>
          setTimeout(() => resolve(new Map()), 1500),
        ),
      ]);
      for (const connection of connections) {
        const url = pictures.get(connection.id);
        if (url) {
          (connection as { metadata?: unknown }).metadata = {
            ...(connection.metadata as Record<string, unknown> | null),
            profilePictureUrl: url,
          };
          if (
            connection.salesChannelEntity &&
            !connection.salesChannelEntity.logoUrl
          ) {
            connection.salesChannelEntity.logoUrl = url;
          }
        }
      }
    }
    const views: ReturnType<typeof this.channelView>[] = [];
    for (const channel of INBOX_CHANNELS) {
      const rows = connections.filter((c) => c.channel === channel);
      const configured = this.oauthConfiguredFor(channel, apps);
      if (channel === 'WEBSITE') {
        const storefront = this.hasStorefront();
        const enabled = await this.websiteChatEnabled(tenantId);
        views.push(
          this.channelView(channel, (rows[0] as never) ?? null, false, {
            status: enabled
              ? 'CONNECTED'
              : storefront
                ? 'DISCONNECTED'
                : 'NOT_CONFIGURED',
            isConnected: enabled,
            requiresStorefront: true,
            storefrontEnabled: storefront,
          }),
        );
      } else if (rows.length === 0) {
        views.push(this.channelView(channel, null, configured));
      } else {
        for (const row of rows) {
          views.push(this.channelView(channel, row as never, configured));
        }
      }
    }
    return views;
  }

  /**
   * Resubscribe Meta webhooks for every CONNECTED Messenger/
   * Instagram connection (heals rows whose connect-time subscribe
   * failed, and rolls field-list fixes out to already-connected
   * channels without reconnect/OAuth). Idempotent (subscribed_apps
   * POST replaces the field list); throttled per process — success
   * re-checks after 24h, failure retries after 10 minutes — and
   * clears a webhook lastError only on success.
   * Runs in the caller's tenant context (listChannels), so RLS and
   * tenant scoping are unchanged; tokens never leave the process.
   */
  async healMetaWebhookSubscriptions(
    tenantId: string,
    connections: Array<{
      id: string;
      channel: string;
      status: string;
      externalAccountId: string | null;
      accessTokenEnc: string | null;
      lastError: string | null;
    }>,
    apps: InboxChannelApps,
  ): Promise<number> {
    let healed = 0;
    for (const connection of connections) {
      if (
        connection.status !== 'CONNECTED' ||
        (connection.channel !== 'MESSENGER' &&
          connection.channel !== 'INSTAGRAM') ||
        !connection.accessTokenEnc ||
        !connection.externalAccountId
      ) {
        continue;
      }
      const nextAttempt = this.webhookHealAttempts.get(connection.id) ?? 0;
      if (Date.now() < nextAttempt) continue;
      // Claim the slot before awaiting so concurrent listings do not
      // double-subscribe; refined below by outcome.
      this.webhookHealAttempts.set(connection.id, Date.now() + 10 * 60 * 1000);
      try {
        const token = this.encryption.decrypt(connection.accessTokenEnc);
        await metaSubscribe(
          apps,
          connection.externalAccountId,
          token,
          connection.channel === 'MESSENGER'
            ? MESSENGER_WEBHOOK_FIELDS
            : INSTAGRAM_WEBHOOK_FIELDS,
        );
        const residue = this.drizzleResidueFor(tenantId);
        if (residue) {
          await residue.repository.stampConnectionLastError(
            residue.tenantId,
            connection.id,
            null,
          );
        } else {
          await this.prisma.inboxChannelConnection.update({
            where: { id: connection.id },
            data: { lastError: null },
          });
        }
        this.webhookHealAttempts.set(
          connection.id,
          Date.now() + 24 * 60 * 60 * 1000,
        );
        healed += 1;
        this.logger.log(
          `Inbox webhook subscription healed (${connection.channel} ${connection.externalAccountId}, tenant ${tenantId})`,
        );
      } catch (error) {
        const message =
          error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `Inbox webhook heal failed (${connection.channel}): ${message}`,
        );
        const residue = this.drizzleResidueFor(tenantId);
        if (residue) {
          await residue.repository
            .stampConnectionLastError(
              residue.tenantId,
              connection.id,
              `Webhook subscription failed: ${message}`,
            )
            .catch(() => undefined);
        } else {
          await this.prisma.inboxChannelConnection
            .update({
              where: { id: connection.id },
              data: { lastError: `Webhook subscription failed: ${message}` },
            })
            .catch(() => undefined);
        }
      }
    }
    return healed;
  }

  async setWebsite(status: 'CONNECTED' | 'DISCONNECTED') {
    const tenantId = requireTenantId();
    if (status === 'CONNECTED') this.assertChannelFeature('WEBSITE');
    if (status === 'CONNECTED' && !this.hasStorefront()) {
      throw new ForbiddenException(
        'Website live chat requires the Storefront feature. Add Storefront to activate it.',
      );
    }
    const write = this.drizzleWrite();
    const connection = write
      ? await write.repository.upsertWebsiteConnectionWrite(
          write.tenantId,
          status,
        )
      : await this.prisma.inboxChannelConnection.upsert({
          where: {
            tenantId_channel_externalAccountId: {
              tenantId,
              channel: 'WEBSITE',
              externalAccountId: 'website',
            },
          },
          create: {
            tenantId,
            channel: 'WEBSITE',
            externalAccountId: 'website',
            status,
            displayName: 'Website chat',
            connectedAt: status === 'CONNECTED' ? new Date() : null,
          },
          update: {
            status,
            displayName: 'Website chat',
            lastError: null,
            connectedAt: status === 'CONNECTED' ? new Date() : null,
          },
        });
    await this.audit(tenantId, `website.${status.toLowerCase()}`, 'WEBSITE', connection.id);
    const enabled = await this.websiteChatEnabled(tenantId);
    return this.channelView('WEBSITE', connection as never, false, {
      status: enabled ? 'CONNECTED' : 'DISCONNECTED',
      isConnected: enabled,
      requiresStorefront: true,
      storefrontEnabled: this.hasStorefront(),
    });
  }

  async connectIntent(
    channelParam: string,
    salesChannelEntityId?: string,
    returnOrigin?: string,
  ) {
    const tenantId = requireTenantId();
    const channel = this.assertChannel(channelParam);
    this.assertChannelFeature(channel);
    const selectedEntity = salesChannelEntityId
      ? await this.assertEntityForChannel(tenantId, channel, salesChannelEntityId)
      : null;
    if (channel === 'WEBSITE') {
      throw new BadRequestException(
        'Website chat does not use OAuth; use POST inbox/channels/website/enable',
      );
    }
    const apps = await this.apps.getApps();
    const configured = this.oauthConfiguredFor(channel, apps);
    // Packet61-C probe leg (flag OFF = exact Prisma findMany).
    const presence = this.drizzleConnectIntentPresence();
    // Packet62-G shadow (OFF): existing-accounts presence
    // dual-read compare (Prisma leg projected/redacted
    // before compare, stored tokens never compared);
    // asserts/apps/OAuth legs never dual-executed.
    const prismaLeg = async () => {
      const rows = await this.prisma.inboxChannelConnection.findMany({
        where: { tenantId, channel },
        orderBy: { createdAt: 'asc' },
        include: {
          salesChannelEntity: {
            select: {
              id: true, name: true, platform: true, username: true,
              phone: true, link: true, isActive: true, logoUrl: true,
            },
          },
        },
      });
      return rows.map((row) => ({
        id: row.id,
        channel: row.channel,
        status: row.status,
        externalAccountId: row.externalAccountId ?? null,
        displayName: row.displayName ?? null,
        salesChannelEntityId: row.salesChannelEntityId ?? null,
        metadata: row.metadata ?? null,
        lastError: row.lastError ?? null,
        connectedAt: row.connectedAt ?? null,
        hasAccessToken: Boolean(row.accessTokenEnc),
        hasRefreshToken: Boolean(row.refreshTokenEnc),
        salesChannelEntity: row.salesChannelEntity ?? null,
      }));
    };
    const repo = this.drizzleConnectIntentPresenceRepo;
    const existingRows = presence
      ? await presence.repository.findChannelConnections(
          presence.tenantId,
          channel,
        )
      : ((await shadowReadOrNull(
          this.shadow,
          'inbox.connect-intent-presence',
          tenantId,
          prismaLeg,
          repo
            ? () => repo.findChannelConnections(tenantId, channel)
            : null,
        )) ?? (await prismaLeg()));
    const existing = existingRows[0] ?? null;
    const accounts = existingRows.map((row) =>
      this.channelView(channel, row as never, configured),
    );
    if (!configured) {
      return {
        ...this.channelView(channel, existing as never, false),
        accounts,
        connectedCount: accounts.filter((a) => a.isConnected).length,
        salesChannelEntityId: selectedEntity?.id ?? null,
        connectUrl: null,
        message: `Platform app for ${channel} is not configured yet; EcoMate must configure it in the console (Settings → Inbox Channels) and complete provider review before this channel can be connected.`,
      };
    }
    const safeReturnOrigin =
      returnOrigin && /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(returnOrigin)
        ? returnOrigin
        : undefined;
    const state = signInboxState(
      tenantId, channel, selectedEntity?.id, safeReturnOrigin,
    );
    const redirectUri = callbackUri(channel);
    let connectUrl: string;
    if (channel === 'TIKTOK') {
      connectUrl = tiktokAuthorizeUrl(apps, redirectUri, state);
    } else {
      const configId =
        channel === 'WHATSAPP'
          ? (apps.whatsapp.configId as string)
          : (apps.meta.configId as string);
      connectUrl = metaAuthorizeUrl(apps, configId, redirectUri, state);
    }
    if (channel === 'WHATSAPP') {
      // Central connect page on the platform API origin: Meta's JS SDK
      // Allowed Domains is exact-origin (no wildcard), so running
      // Embedded Signup on each tenant subdomain/custom domain would
      // need per-tenant whitelisting. One central origin works for
      // every tenant; the signed state carries the tenant.
      const base = (process.env.PUBLIC_API_BASE_URL || '').replace(/\/+$/, '');
      connectUrl = `${base}/api/inbox/oauth/whatsapp/connect?state=${encodeURIComponent(state)}`;
    }
    return {
      ...this.channelView(channel, existing as never, true),
      accounts,
      connectedCount: accounts.filter((a) => a.isConnected).length,
      salesChannelEntityId: selectedEntity?.id ?? null,
      connectUrl,
      // WhatsApp Embedded Signup must run through the Facebook JS SDK
      // so the WA_EMBEDDED_SIGNUP session info (waba_id /
      // phone_number_id / business_id) can be captured; the redirect
      // dialog loses it and granular target_ids are often empty.
      embeddedSignup: null,
      message: null,
    };
  }

  // ── Sales Channels entity link ─────────────────────────────────────
  // Every external account is its own connection row linked to one
  // listed messaging entity; several accounts per channel coexist and
  // a connected account never blocks connecting another.

  async assertEntityForChannel(
    tenantId: string,
    channel: InboxChannel,
    entityId: string,
  ) {
    const platform = INBOX_CHANNEL_ENTITY_PLATFORM[channel];
    if (!platform) {
      throw new BadRequestException(
        'Website chat has no Sales Channels messaging entity',
      );
    }
    const drizzle = this.drizzleReadFor(tenantId);
    const entity = drizzle
      ? await drizzle.repository.entityRow(tenantId, entityId)
      : await this.prisma.salesChannelEntity.findFirst({
          where: { tenantId, id: entityId },
        });
    if (!entity) throw new NotFoundException('Sales channel entity not found');
    if (entity.channel !== 'MESSAGING' || entity.platform !== platform) {
      throw new BadRequestException(
        `Selected entity is not a ${platform} messaging entity`,
      );
    }
    return entity;
  }

  /** Listed messaging entities (optionally one channel) + link state. */
  async listEntities(channelParam?: string) {
    const tenantId = requireTenantId();
    const channel = channelParam ? this.assertChannel(channelParam) : null;
    const platform = channel ? INBOX_CHANNEL_ENTITY_PLATFORM[channel] : null;
    if (channel && !platform) return [];
    const drizzle = this.drizzleRead();
    const [entities, connections] = drizzle
      ? await drizzle.repository
          .listEntities(tenantId, platform)
          .then((r) => [r.entities, r.connections] as const)
      : await Promise.all([
      this.prisma.salesChannelEntity.findMany({
        where: {
          tenantId,
          channel: 'MESSAGING',
          ...(platform ? { platform } : {}),
        },
        orderBy: [{ platform: 'asc' }, { sortOrder: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.inboxChannelConnection.findMany({
        where: { tenantId, salesChannelEntityId: { not: null } },
        select: {
          id: true, channel: true, status: true, displayName: true,
          externalAccountId: true, salesChannelEntityId: true,
        },
      }),
        ]);
    const byEntity = new Map<string, typeof connections>();
    for (const c of connections) {
      const key = c.salesChannelEntityId as string;
      byEntity.set(key, [...(byEntity.get(key) ?? []), c]);
    }
    return entities.map((e) => ({
      ...e,
      inboxChannel:
        Object.entries(INBOX_CHANNEL_ENTITY_PLATFORM).find(
          ([, p]) => p === e.platform,
        )?.[0] ?? null,
      connections: byEntity.get(e.id) ?? [],
      linkedConnectionId: (byEntity.get(e.id) ?? []).find(
        (c) => c.status === 'CONNECTED',
      )?.id ?? null,
    }));
  }

  async createEntity(dto: CreateInboxEntityDto) {
    const tenantId = requireTenantId();
    const channel = this.assertChannel(dto.channel);
    this.assertChannelFeature(channel);
    const platform = INBOX_CHANNEL_ENTITY_PLATFORM[channel];
    if (!platform) {
      throw new BadRequestException(
        'Website chat has no Sales Channels messaging entity',
      );
    }
    const name = dto.name?.trim();
    if (!name) throw new BadRequestException('Name is required');
    if (channel === 'WHATSAPP' && !dto.phone?.trim()) {
      throw new BadRequestException('WhatsApp number is required');
    }
    const write = this.drizzleWrite();
    if (write) {
      return write.repository.createSalesChannelEntityWrite(write.tenantId, {
        platform,
        name,
        username: dto.username?.trim() || null,
        link: dto.link?.trim() || null,
        phone: dto.phone?.trim() || null,
      });
    }
    return this.prisma.salesChannelEntity.create({
      data: {
        tenantId,
        channel: 'MESSAGING',
        platform,
        name,
        username: dto.username?.trim() || null,
        link: dto.link?.trim() || null,
        phone: dto.phone?.trim() || null,
        isActive: true,
      },
    });
  }

  /** Link/unlink one existing account (per-account, tenant-scoped). */
  async linkConnectionEntity(
    connectionId: string,
    salesChannelEntityId: string | null | undefined,
    actorUserId?: string,
  ) {
    const tenantId = requireTenantId();
    if (salesChannelEntityId === undefined) {
      throw new BadRequestException('salesChannelEntityId is required');
    }
    // Packet36-B: whole-op under 'inbox.residue-ops' (connection
    // + entity assert + clash + update, one tx); profile-picture
    // apply + audit stay after, in today's order.
    const residue = this.drizzleResidue();
    if (residue) {
      const linked = await residue.repository.linkConnectionEntityWhole(
        residue.tenantId,
        connectionId,
        salesChannelEntityId,
        {
          assertChannel: (channel) => this.assertChannel(channel),
          assertFeature: (channel) =>
            this.assertChannelFeature(channel as InboxChannel),
          platformFor: (channel) =>
            INBOX_CHANNEL_ENTITY_PLATFORM[channel as InboxChannel],
        },
      );
      if (salesChannelEntityId && this.profilePictures) {
        const url = connectionProfilePicture(linked.connection.metadata);
        if (url) {
          await this.profilePictures
            .applyToEntity(salesChannelEntityId, url, null, tenantId)
            .catch(() => undefined);
        }
      }
      await this.audit(
        tenantId,
        salesChannelEntityId ? 'channel.entity_link' : 'channel.entity_unlink',
        linked.connection.channel,
        linked.connection.id,
        actorUserId,
      );
      return this.channelView(
        linked.channel as InboxChannel,
        linked.updated as never,
        false,
      );
    }
    // Packet60-C probe leg (flag OFF = exact Prisma findFirst).
    const presence = this.drizzleLinkConnectionPresence();
    // Packet61-G shadow (OFF): existence + token-presence
    // dual-read compare (Prisma leg projected/redacted
    // before compare, stored tokens never compared); entity
    // assert/clash/link update/audit never dual-executed.
    const prismaLeg = async () => {
      const row = await this.prisma.inboxChannelConnection.findFirst({
        where: { tenantId, id: connectionId },
      });
      return row
        ? {
            id: row.id,
            channel: row.channel,
            status: row.status,
            metadata: row.metadata ?? null,
            hasAccessToken: Boolean(row.accessTokenEnc),
            hasRefreshToken: Boolean(row.refreshTokenEnc),
          }
        : null;
    };
    const repo = this.drizzleLinkConnectionPresenceRepo;
    const connection = presence
      ? await presence.repository.findConnectionExistence(
          presence.tenantId,
          connectionId,
        )
      : ((await shadowReadOrNull(
          this.shadow,
          'inbox.link-connection-presence',
          tenantId,
          prismaLeg,
          repo
            ? () => repo.findConnectionExistence(tenantId, connectionId)
            : null,
        )) ?? (await prismaLeg()));
    if (!connection) throw new NotFoundException('Connection not found');
    const channel = this.assertChannel(connection.channel);
    if (salesChannelEntityId) this.assertChannelFeature(channel);
    if (salesChannelEntityId) {
      await this.assertEntityForChannel(tenantId, channel, salesChannelEntityId);
      const clash = await this.prisma.inboxChannelConnection.findFirst({
        where: {
          tenantId,
          salesChannelEntityId,
          status: 'CONNECTED',
          id: { not: connection.id },
        },
        select: { id: true, displayName: true },
      });
      if (clash && connection.status === 'CONNECTED') {
        throw new ConflictException(
          `That entity is already linked to connected account ${clash.displayName ?? clash.id}. Pick or create another entity for this account.`,
        );
      }
    }
    const write = this.drizzleWrite();
    const updated = write
      ? await write.repository.linkConnectionEntityWrite(
          write.tenantId,
          connection.id,
          salesChannelEntityId,
        )
      : await this.prisma.inboxChannelConnection.update({
          where: { id: connection.id },
          data: { salesChannelEntityId },
          include: {
            salesChannelEntity: {
              select: {
                id: true, name: true, platform: true, username: true,
                phone: true, link: true, isActive: true, logoUrl: true,
              },
            },
          },
        });
    if (salesChannelEntityId && this.profilePictures) {
      const url = connectionProfilePicture(connection.metadata);
      if (url) {
        await this.profilePictures
          .applyToEntity(salesChannelEntityId, url, null, tenantId)
          .catch(() => undefined);
      }
    }
    await this.audit(
      tenantId,
      salesChannelEntityId ? 'channel.entity_link' : 'channel.entity_unlink',
      connection.channel,
      connection.id,
      actorUserId,
    );
    return this.channelView(channel, updated as never, false);
  }

  private entityMatchesAccount(
    entity: { name: string; username?: string | null; phone?: string | null },
    account: ProviderAccount,
  ): boolean {
    const norm = (v?: string | null) => (v ?? '').trim().toLowerCase();
    const digits = (v?: string | null) => (v ?? '').replace(/\D/g, '');
    return (
      norm(entity.name) === norm(account.displayName) ||
      (!!entity.username && norm(entity.username) === norm(account.displayName)) ||
      (!!entity.username && entity.username === account.externalAccountId) ||
      (!!entity.phone &&
        digits(entity.phone).length >= 7 &&
        digits(entity.phone) === digits(account.displayName))
    );
  }

  /**
   * Resolve the entity for one freshly-connected account: the entity
   * selected before OAuth when it is this account, else an unambiguous
   * existing listed entity, else a newly created listed entity named
   * for the account. Each account gets its own entity; nothing blocks
   * connecting another account on the same channel.
   */
  private async resolveEntityForAccount(
    tenantId: string,
    channel: InboxChannel,
    account: ProviderAccount,
    selectedEntityId: string | undefined,
    accountCount: number,
  ): Promise<string | null> {
    const platform = INBOX_CHANNEL_ENTITY_PLATFORM[channel];
    if (!platform) return null;
    // Reconnect of the same account ID relinks the existing
    // connection row (upsert key) AND its existing entity — never
    // mint a duplicate entity because duplicate-name Pages make the
    // name match ambiguous (Boss 2026-12-16).
    const existingConnection =
      await this.prisma.inboxChannelConnection.findFirst({
        where: {
          tenantId,
          channel,
          externalAccountId: account.externalAccountId,
        },
        select: { salesChannelEntityId: true },
      });
    if (existingConnection?.salesChannelEntityId) {
      return existingConnection.salesChannelEntityId;
    }
    if (selectedEntityId) {
      const selected = await this.assertEntityForChannel(
        tenantId, channel, selectedEntityId,
      );
      if (accountCount === 1 || this.entityMatchesAccount(selected, account)) {
        return selected.id;
      }
    }
    const candidates = await this.prisma.salesChannelEntity.findMany({
      where: { tenantId, channel: 'MESSAGING', platform, isActive: true },
    });
    const matches = candidates.filter((e) =>
      this.entityMatchesAccount(e, account),
    );
    if (matches.length === 1) {
      const clash = await this.prisma.inboxChannelConnection.findFirst({
        where: {
          tenantId,
          salesChannelEntityId: matches[0].id,
          status: 'CONNECTED',
          NOT: { channel, externalAccountId: account.externalAccountId },
        },
        select: { id: true },
      });
      if (!clash) return matches[0].id;
    }
    const igUsername = account.metadata?.['instagramUsername'];
    const created = await this.prisma.salesChannelEntity.create({
      data: {
        tenantId,
        channel: 'MESSAGING',
        platform,
        name: account.displayName || account.externalAccountId,
        username:
          channel === 'INSTAGRAM'
            ? String(igUsername || account.displayName || '') || null
            : null,
        phone:
          channel === 'WHATSAPP' &&
          account.displayName.replace(/\D/g, '').length >= 7
            ? account.displayName
            : null,
        logoUrl: account.profilePictureUrl ?? null,
        isActive: true,
      },
    });
    return created.id;
  }

  async disconnect(connectionId: string, actorUserId?: string) {
    const tenantId = requireTenantId();
    const presence = this.drizzleDisconnectPresence();
    // Packet58-G shadow (OFF): existence + token-presence
    // dual-read compare (Prisma leg projected/redacted before
    // compare, stored tokens never compared); disconnect
    // token-nulling/release/audit writes never dual-executed.
    const prismaLeg = async () => {
      const row = await this.prisma.inboxChannelConnection.findFirst({
        where: { tenantId, id: connectionId },
      });
      return row
        ? {
            id: row.id,
            channel: row.channel,
            externalAccountId: row.externalAccountId,
            hasAccessToken: Boolean(row.accessTokenEnc),
            hasRefreshToken: Boolean(row.refreshTokenEnc),
          }
        : null;
    };
    const repo = this.drizzleDisconnectPresenceRepo;
    const connection = presence
      ? await presence.repository.findConnectionExistence(
          presence.tenantId,
          connectionId,
        )
      : ((await shadowReadOrNull(
          this.shadow,
          'inbox.disconnect-presence',
          tenantId,
          prismaLeg,
          repo
            ? () => repo.findConnectionExistence(tenantId, connectionId)
            : null,
        )) ?? (await prismaLeg()));
    if (!connection) throw new NotFoundException('Connection not found');
    if (connection.channel === 'WEBSITE') return this.setWebsite('DISCONNECTED');
    await this.prisma.inboxChannelConnection.update({
      where: { id: connection.id },
      data: {
        status: 'DISCONNECTED',
        accessTokenEnc: null,
        refreshTokenEnc: null,
        tokenExpiresAt: null,
        connectedAt: null,
      },
    });
    // The disconnect already took effect above; binding release /
    // audit are bookkeeping and must never turn a successful
    // disconnect into an error response (live 2026-12-16: admin
    // showed 'Could not disconnect' although it had disconnected).
    try {
      if (connection.externalAccountId) {
        await this.apps.releaseBinding({
          channel: connection.channel,
          externalAccountId: connection.externalAccountId,
          tenantId,
        });
      }
      await this.audit(tenantId, 'channel.disconnect', connection.channel, connection.id, actorUserId);
    } catch (error) {
      this.logger.warn(
        `disconnect bookkeeping failed for ${connection.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    // History stays; tell open inboxes so the disconnected badge +
    // blocked composer appear immediately, without a reload.
    this.events.publish({
      type: 'inbox.updated',
      tenantId,
      channel: connection.channel,
    });
    return { disconnected: true, connectionId: connection.id };
  }

  // ── OAuth callback ─────────────────────────────────────────────────

  /**
   * Central WhatsApp Embedded Signup page (platform API origin only).
   * Meta requires the exact origin in Allowed Domains for the JS SDK
   * and supports no wildcard, so this page is the single whitelisted
   * origin for all tenant subdomains and custom domains. The signed
   * state (15 min, HMAC) is the only credential; tenant + entity +
   * return origin come from it, never from query input.
   */
  async whatsappConnectPage(stateToken: string): Promise<string> {
    const state = verifyInboxState(stateToken ?? '');
    if (!state || state.channel !== 'WHATSAPP') {
      throw new UnauthorizedException('Invalid or expired connect state');
    }
    const apps = await this.apps.getApps();
    if (!this.oauthConfiguredFor('WHATSAPP', apps)) {
      throw new ConflictException('Platform app for WHATSAPP is not configured');
    }
    const cfg = JSON.stringify({
      appId: apps.meta.appId,
      configId: apps.whatsapp.configId,
      state: stateToken,
      returnOrigin: state.returnOrigin ?? null,
    }).replace(/</g, '\\u003c');
    return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect WhatsApp — EcoMate</title>
<style>body{font-family:system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#f6f7f9;color:#111}main{background:#fff;border:1px solid #e5e7eb;border-radius:6px;padding:28px;max-width:380px;width:calc(100% - 48px);text-align:center}button{background:#25d366;border:0;border-radius:4px;padding:11px 18px;font-weight:600;cursor:pointer;width:100%}button:disabled{opacity:.55;cursor:default}p{color:#555;font-size:14px;line-height:1.5}#err{color:#b91c1c}</style>
</head><body><main><h1 style="font-size:20px;margin:0 0 8px">Connect WhatsApp</h1>
<p>Continue with Meta to choose the WhatsApp Business account and number for your EcoMate workspace.</p>
<button id="go" disabled>Loading Meta…</button><p id="msg"></p><p id="err"></p><p id="fallback" style="display:none"><a id="fallbackLink" href="#">Popup not returning? Continue in this tab instead</a></p><pre id="diag" style="text-align:left;font-size:11px;color:#666;white-space:pre-wrap;word-break:break-word"></pre></main>
<script>
var CFG=${cfg};
// Meta returns the exchangeable code (FB.login callback, short-lived)
// and the WA_EMBEDDED_SIGNUP session ids (postMessage) on two
// independent channels that race: either can arrive first, and
// closing/skipping on the final screen can yield a FINISH session
// with NO code (code is only issued on the Finish action). Never
// declare "cancelled" from one channel alone, and never sit on the
// code waiting for session ids — post as soon as both are present,
// or after a short grace, since the backend can discover the WABA
// from the token when session ids are missing.
var session={},finished=false,code=null,posted=false,graceTimer=null,cancelTimer=null,diag=[],attempt=0,callbackNoCode=false,popupOpen=false,launchTimer=null;
function el(id){return document.getElementById(id)}
function logDiag(x){diag.push(new Date().toISOString().slice(11,19)+' '+x);try{console.log('[wa-connect]',x)}catch(_){}var d=el('diag');if(d)d.textContent=diag.join('\\n');}
function showFallback(){var f=el('fallback');if(f)f.style.display='block';}
function fail(text){var b=el('go');b.disabled=false;b.textContent='Continue with Meta';el('err').textContent=text;el('msg').textContent='';showFallback();logDiag('FAIL: '+text);}
function post(){
  if(posted||!code)return;posted=true;
  if(graceTimer){clearTimeout(graceTimer);graceTimer=null;}
  if(cancelTimer){clearTimeout(cancelTimer);cancelTimer=null;}
  el('msg').textContent='Connecting your WhatsApp account…';
  logDiag('POST embedded-signup waba='+(session.wabaId?'yes':'no')+' phone='+(session.phoneNumberId?'yes':'no')+' business='+(session.businessId?'yes':'no'));
  fetch('/api/inbox/oauth/whatsapp/embedded-signup',{method:'POST',
    headers:{'content-type':'application/json'},
    body:JSON.stringify(Object.assign({code:code,state:CFG.state},session))})
  .then(function(res){return res.json().catch(function(){return{}}).then(function(j){return{ok:res.ok,j:j}})})
  .then(function(x){
    logDiag('POST result ok='+x.ok);
    if(x.ok){done(true,'WhatsApp connected. You can close this tab and return to EcoMate.');}
    else{posted=false;code=null;fail((x.j&&x.j.message)||'Connection failed. Please try again.');}
  }).catch(function(){posted=false;code=null;fail('Network error. Please try again.');});
}
function maybePost(){
  if(!code||posted)return;
  if(finished||session.wabaId||session.phoneNumberId){post();return;}
  if(!graceTimer)graceTimer=setTimeout(post,2000);
}
window.addEventListener('message',function(e){
  var host='';try{host=new URL(e.origin).hostname}catch(_){return}
  if(!(host==='facebook.com'||host.endsWith('.facebook.com')||host==='meta.com'||host.endsWith('.meta.com')))return;
  try{var d=typeof e.data==='string'?JSON.parse(e.data):e.data;
    if(!d||d.type!=='WA_EMBEDDED_SIGNUP'){logDiag('message from '+host+' type='+(d&&d.type));return;}
    var x=d.data||{};if(typeof x==='string'){try{x=JSON.parse(x)}catch(_){x={}}}
    logDiag('session event='+d.event+' origin='+host+' step='+(x.current_step||'-')+' waba='+(x.waba_id||(x.messaging_account_ids&&x.messaging_account_ids[0])||'-')+' phone='+(x.phone_number_id||'-')+' err='+(x.error_code||x.error_message||'-'));
    if(d.event==='CANCEL'){
      // Skip/close on the final screen can emit CANCEL and still be
      // followed by FINISH and/or the code on the other channel.
      // Never fail instantly: give FINISH/code a grace window.
      if(code||finished||posted)return;
      popupOpen=false;
      el('msg').textContent='Meta closed the signup — checking whether it finished…';
      if(cancelTimer)clearTimeout(cancelTimer);
      cancelTimer=setTimeout(function(){
        if(!code&&!finished&&!posted)fail('Meta signup was cancelled'+(x.current_step?' at '+String(x.current_step).replace(/_/g,' ').toLowerCase():'')+'. You can try again. If Meta said your account is connected, press Continue with Meta again and use the Finish button on the last screen instead of Skip/close.');
      },callbackNoCode?2000:6000);
      return;
    }
    if(d.event==='ERROR'){
      popupOpen=false;
      if(!code)fail('Meta reported an error'+(x.error_message?': '+x.error_message:'')+(x.error_code?' ('+x.error_code+')':'')+'. You can try again.');
      return;
    }
    if(String(d.event||'').indexOf('FINISH')!==0)return;
    if(cancelTimer){clearTimeout(cancelTimer);cancelTimer=null;}
    var w=x.waba_id||(x.messaging_account_ids&&x.messaging_account_ids[0]);
    if(w)session.wabaId=String(w);
    if(x.phone_number_id)session.phoneNumberId=String(x.phone_number_id);
    var b=x.business_id||x.businessId;if(b)session.businessId=String(b);
    finished=true;popupOpen=false;
    if(code){maybePost();}
    else{
      el('msg').textContent='Meta finished signup — waiting for the connection code…';
      setTimeout(function(){
        if(!code&&!posted)fail('Meta finished signup but did not return a connection code. Press Continue with Meta again and use the Finish button on the last Meta screen (closing or skipping it does not issue a code).');
      },callbackNoCode?2000:8000);
    }
  }catch(err){logDiag('message parse error from '+host);}
});
function done(ok,text){
  el('msg').textContent=text;el('err').textContent='';
  var b=el('go');b.disabled=true;b.textContent=ok?'Connected':'Continue with Meta';
  if(window.opener&&CFG.returnOrigin){
    window.opener.postMessage({type:'ecomate-whatsapp-connect',ok:ok},CFG.returnOrigin);
  }
}
el('fallbackLink').href='/api/inbox/oauth/whatsapp/connect/redirect?state='+encodeURIComponent(CFG.state);
var sdkReady=false;
function sdkFail(why){
  if(sdkReady)return;
  logDiag('SDK load failed: '+why);
  var b=el('go');b.disabled=false;b.textContent='Retry loading Meta';
  el('err').textContent='Meta could not load ('+why+'). Check your connection / ad-blocker, then retry. If it keeps failing, share the log below with EcoMate support.';
  b.onclick=function(){location.reload();};
}
setTimeout(function(){if(!sdkReady)sdkFail('timed out after 15s');},15000);
window.fbAsyncInit=function(){
  try{
  logDiag('SDK loaded, init app='+CFG.appId);
  FB.init({appId:CFG.appId,autoLogAppEvents:true,xfbml:false,version:'v24.0'});
  sdkReady=true;logDiag('SDK ready');
  var btn=el('go');btn.disabled=false;btn.textContent='Continue with Meta';
  btn.onclick=function(){
    btn.disabled=true;btn.textContent='Meta window open…';el('err').textContent='';
    el('msg').textContent='Complete the signup in the Meta window, then press Finish on its last screen.';
    session={};finished=false;code=null;posted=false;callbackNoCode=false;popupOpen=true;
    if(cancelTimer){clearTimeout(cancelTimer);cancelTimer=null;}
    if(graceTimer){clearTimeout(graceTimer);graceTimer=null;}
    if(launchTimer)clearTimeout(launchTimer);
    var myAttempt=++attempt;
    logDiag('FB.login launch attempt='+myAttempt+' config='+CFG.configId+' extras=setup{} (v4)');
    // Overall ceiling only: a human may legitimately spend minutes
    // in the popup (number entry, verification). Never fail on a
    // short timer while the popup may still be open.
    launchTimer=setTimeout(function(){
      if(myAttempt===attempt&&!code&&!finished&&!posted){popupOpen=false;fail('Meta signup timed out after 15 minutes. Press Continue with Meta to start again.');}
    },15*60*1000);
    FB.login(function(r){
      if(myAttempt!==attempt){logDiag('stale FB.login callback ignored attempt='+myAttempt);return;}
      code=r&&r.authResponse&&r.authResponse.code;
      logDiag('FB.login callback status='+(r&&r.status)+' hasCode='+Boolean(code)+' hasAuth='+Boolean(r&&r.authResponse));
      if(code){popupOpen=false;maybePost();return;}
      code=null;callbackNoCode=true;
      // Early no-code callback: Meta can fire this while the signup
      // popup is STILL OPEN (observed live), and the session channel
      // may never follow. Failing here mislabels an in-progress
      // signup as cancelled and strands the user. Stay in a waiting
      // state: FINISH/CANCEL/ERROR session events or the 15-minute
      // ceiling decide the outcome, and the user can start again
      // (assets already shared make the rerun short). A code can no
      // longer arrive for THIS attempt — the callback is consumed —
      // so a later FINISH fails fast with the Finish instruction.
      if(finished){fail('Meta finished signup but did not return a connection code. Press Continue with Meta again and use the Finish button on the last Meta screen (closing or skipping it does not issue a code).');return;}
      showFallback();
      el('msg').textContent='Meta window may still be open — finish the signup there and press Finish on the last screen. If you already closed it, start again, or continue in this tab below.';
      btn.disabled=false;btn.textContent='Start again';
    },{config_id:CFG.configId,response_type:'code',override_default_response_type:true,
       extras:{setup:{}}});
  };
  }catch(e){sdkFail('init error: '+(e&&e.message||e));}
};
</script>
<script async defer src="https://connect.facebook.net/en_US/sdk.js" onerror="sdkFail('script blocked or network error')"></script>
</body></html>`;
  }

  /**
   * Redirect fallback for when the JS SDK popup returns neither the
   * session postMessage nor a code (observed live 2026-12-14 with a
   * correct config): full-page OAuth dialog with the same config_id
   * + v4 extras. Meta redirects back to the standard callback with
   * a code, so completion never depends on popup/postMessage. No
   * session ids on this path — the resolver discovers the WABA from
   * the token. State is re-signed so a long popup attempt cannot
   * expire the fallback.
   */
  async whatsappRedirectUrl(stateToken: string): Promise<string> {
    const state = verifyInboxState(stateToken ?? '');
    if (!state || state.channel !== 'WHATSAPP') {
      throw new UnauthorizedException('Invalid or expired connect state');
    }
    const apps = await this.apps.getApps();
    if (!this.oauthConfiguredFor('WHATSAPP', apps)) {
      throw new ConflictException('Platform app for WHATSAPP is not configured');
    }
    const freshState = signInboxState(
      state.tenantId,
      'WHATSAPP',
      state.salesChannelEntityId,
      state.returnOrigin,
    );
    return metaAuthorizeUrl(
      apps,
      apps.whatsapp.configId as string,
      callbackUri('WHATSAPP'),
      freshState,
      { setup: {} },
    );
  }

  /** WhatsApp Embedded Signup completion (JS SDK code + session info). */
  async handleWhatsAppEmbeddedSignup(body: {
    code: string;
    state: string;
    wabaId?: string;
    phoneNumberId?: string;
    businessId?: string;
  }): Promise<{ connected: number; channel: string }> {
    return this.handleCallback('WHATSAPP', {
      code: body.code,
      state: body.state,
      embedded: '1',
      waba_id: body.wabaId,
      phone_number_id: body.phoneNumberId,
      business_id: body.businessId,
    });
  }

  async handleCallback(
    channelParam: string,
    query: Record<string, string | undefined>,
  ): Promise<{ connected: number; channel: string }> {
    const channel = this.assertChannel(channelParam);
    if (channel === 'WEBSITE') {
      throw new BadRequestException(
        'Website chat does not use OAuth; use POST inbox/channels/website/enable',
      );
    }
    const state = verifyInboxState(query['state'] ?? '');
    if (!state || state.channel !== channel) {
      throw new UnauthorizedException('Invalid or expired connect state');
    }
    const code = query['code'] ?? query['auth_code'];
    if (!code) throw new BadRequestException('Missing authorization code');
    const apps = await this.apps.getApps();
    if (!this.oauthConfiguredFor(channel, apps)) {
      throw new ConflictException(`Platform app for ${channel} is not configured`);
    }
    const redirectUri = callbackUri(channel);
    let accounts: ProviderAccount[] = [];
    let diagnosticsSummary: string | null = null;
    if (channel === 'TIKTOK') {
      accounts = [await tiktokExchangeCode(apps, code, redirectUri)];
    } else {
      const { accessToken, expiresAt } = await metaExchangeCode(
        apps,
        code,
        // FB.login Embedded Signup codes exchange without redirect_uri.
        query['embedded'] === '1' ? null : redirectUri,
      );
      // Login-for-Business asset resolution: /me/accounts alone is
      // empty for BISU tokens even when a Page/IG/WABA was selected;
      // the resolver also reads debug_token granular targets and
      // client-business assets, and reports each step on failure.
      const resolved =
        channel === 'WHATSAPP'
          ? await whatsappResolveNumbers(apps, accessToken, {
              wabaId: query['waba_id'],
              phoneNumberId: query['phone_number_id'],
              businessId: query['business_id'],
            })
          : await metaResolveChannelAccounts(apps, accessToken, channel);
      accounts = resolved.accounts;
      diagnosticsSummary = metaDiagnosticsSummary(resolved.diagnostics);
      this.logger.log(
        `Meta ${channel} callback asset resolution: ${accounts.length} account(s); ${diagnosticsSummary}`,
      );
      if (channel === 'WHATSAPP') {
        for (const account of accounts) account.tokenExpiresAt = expiresAt;
      }
    }
    if (accounts.length === 0) {
      const hint =
        channel === 'WHATSAPP'
          ? 'Check the Embedded Signup configuration grants whatsapp_business_messaging + whatsapp_business_management and the selected WABA has a registered number.'
          : channel === 'INSTAGRAM'
            ? 'Check the Login-for-Business configuration includes the Instagram asset + instagram_basic/instagram_manage_messages and pages_show_list/pages_messaging, and the IG account is professional and linked to the selected Page (or granted directly).'
            : 'Check the Login-for-Business configuration includes the Facebook Pages asset + pages_show_list/pages_messaging/pages_manage_metadata and the Page was selected.';
      throw new BadRequestException(
        `No ${channel} account was granted. ${hint}${diagnosticsSummary ? ` Diagnostics: ${diagnosticsSummary}` : ''}`,
      );
    }
    return runWithTenant(
      { tenantId: state.tenantId, slug: 'inbox-oauth', status: 'ACTIVE' },
      async () => {
        // Re-check inside the tenant context: the signed state was
        // minted at connect-intent, but the micro may have been
        // removed before the provider callback landed.
        this.assertChannelFeature(channel);
        let connected = 0;
        for (const account of accounts) {
          const entityId = await this.resolveEntityForAccount(
            state.tenantId,
            channel,
            account,
            state.salesChannelEntityId,
            accounts.length,
          );
          await this.saveConnection(
            state.tenantId, channel, account, apps, entityId,
          );
          connected += 1;
        }
        await this.audit(state.tenantId, 'channel.connect', channel, null);
        this.events.publish({
          type: 'inbox.updated',
          tenantId: state.tenantId,
          channel,
        });
        return { connected, channel };
      },
    );
  }

  private async saveConnection(
    tenantId: string,
    channel: InboxChannel,
    account: ProviderAccount,
    apps: InboxChannelApps,
    salesChannelEntityId?: string | null,
  ) {
    const connection = await this.prisma.inboxChannelConnection.upsert({
      where: {
        tenantId_channel_externalAccountId: {
          tenantId,
          channel,
          externalAccountId: account.externalAccountId,
        },
      },
      create: {
        tenantId,
        channel,
        externalAccountId: account.externalAccountId,
        displayName: account.displayName,
        status: 'CONNECTED',
        accessTokenEnc: this.encryption.encrypt(account.accessToken),
        refreshTokenEnc: account.refreshToken
          ? this.encryption.encrypt(account.refreshToken)
          : null,
        tokenExpiresAt: account.tokenExpiresAt ?? null,
        scopes: account.scopes,
        metadata: {
          ...(account.metadata ?? {}),
          ...(account.profilePictureUrl
            ? {
                profilePictureUrl: account.profilePictureUrl,
                profilePictureFetchedAt: new Date().toISOString(),
              }
            : {}),
        } as never,
        salesChannelEntityId: salesChannelEntityId ?? null,
        connectedAt: new Date(),
      },
      update: {
        displayName: account.displayName,
        status: 'CONNECTED',
        accessTokenEnc: this.encryption.encrypt(account.accessToken),
        refreshTokenEnc: account.refreshToken
          ? this.encryption.encrypt(account.refreshToken)
          : null,
        tokenExpiresAt: account.tokenExpiresAt ?? null,
        scopes: account.scopes,
        metadata: {
          ...(account.metadata ?? {}),
          ...(account.profilePictureUrl
            ? {
                profilePictureUrl: account.profilePictureUrl,
                profilePictureFetchedAt: new Date().toISOString(),
              }
            : {}),
        } as never,
        ...(salesChannelEntityId !== undefined
          ? { salesChannelEntityId }
          : {}),
        lastError: null,
        connectedAt: new Date(),
      },
    });
    if (account.profilePictureUrl && salesChannelEntityId && this.profilePictures) {
      await this.profilePictures
        .applyToEntity(salesChannelEntityId, account.profilePictureUrl, null, tenantId)
        .catch(() => undefined);
    }
    const claimed = await this.apps.claimBinding({
      channel,
      externalAccountId: account.externalAccountId,
      tenantId,
      connectionId: connection.id,
    });
    if (!claimed) {
      await this.prisma.inboxChannelConnection.update({
        where: { id: connection.id },
        data: {
          status: 'ERROR',
          lastError:
            'This account is already connected to another EcoMate workspace.',
          accessTokenEnc: null,
          refreshTokenEnc: null,
        },
      });
      throw new ConflictException(
        'This account is already connected to another EcoMate workspace.',
      );
    }
    // Webhook subscription (best-effort: connect still succeeds, the
    // error is recorded honestly on the connection).
    try {
      if (channel === 'MESSENGER') {
        await metaSubscribe(apps, account.externalAccountId, account.accessToken, MESSENGER_WEBHOOK_FIELDS);
      } else if (channel === 'INSTAGRAM') {
        await metaSubscribe(apps, account.externalAccountId, account.accessToken, INSTAGRAM_WEBHOOK_FIELDS);
      } else if (channel === 'WHATSAPP' && account.metadata?.['wabaId']) {
        await whatsappSubscribe(apps, String(account.metadata['wabaId']), account.accessToken);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Inbox webhook subscribe failed (${channel}): ${message}`);
      await this.prisma.inboxChannelConnection.update({
        where: { id: connection.id },
        data: { lastError: `Webhook subscription failed: ${message}` },
      });
    }
    return connection;
  }

  // ── Outbound sending ───────────────────────────────────────────────

  /**
   * Attempt provider send for a QUEUED outbound message (Node parity
   * with the Go sender, SENDS.md): text (split to channel limits),
   * attachment media, catalog cards, quote transmission, quick
   * replies and WhatsApp templates all deliver — nothing accepted by
   * postMessage is silently dropped. Multi-part progress persists in
   * metadata.send.parts so a BullMQ retry resumes after the last
   * delivered part. Returns true when sent/terminally failed; throws
   * ProviderError (retryable flag drives BullMQ) otherwise.
   * Packet37-B D3: flag-ON parts are Go records
   * {index, externalId} in Go plan order; flag OFF keeps
   * today's Node order + string keys (record rows written
   * flag-ON/Go still resume by key on rollback).
   */
  async attemptSend(messageId: string): Promise<boolean> {
    const tenantId = requireTenantId();
    // Packet28-D claim leg: flag-ON, exactly one worker claims
    // the QUEUED row (tx commits before any external call);
    // losers no-op. Flag OFF: today's read-then-send Prisma leg.
    const claim = this.drizzleClaim();
    const owner = claim ? `node:${randomUUID()}` : null;
    let message;
    let conversation;
    if (claim && owner) {
      const claimed = await claim.repository.claimSend(
        claim.tenantId,
        messageId,
        owner,
      );
      if (
        claimed.outcome !== 'claimed' ||
        !claimed.message ||
        !claimed.conversation
      ) {
        // Includes Packet49-D 'held_approval' (pending/
        // rejected stamp; only a human approval flipping
        // the stamp + re-enqueue sends it) and Packet50-D
        // 'exhausted' (D8 budget spent; sweep alert-only)
        // and Packet51-D 'deferred' (future nextAttemptAt
        // backoff stamp; the delayed retry job / D4 sweep
        // after expiry recovers it): all no-op here — job
        // completes, row stays QUEUED, no attempt burned,
        // no second budget, no early provider attempt.
        return true;
      }
      message = claimed.message;
      conversation = claimed.conversation;
    } else {
      const found = await this.prisma.inboxMessage.findFirst({
        where: { tenantId, id: messageId },
        include: { conversation: true },
      });
      if (!found || found.status !== 'QUEUED') return true;
      message = found;
      conversation = found.conversation;
    }
    const channel = conversation.channel as InboxChannel;
    if (
      (INBOX_CHANNELS as readonly string[]).includes(channel) &&
      !this.hasChannelFeature(channel)
    ) {
      await this.markFailed(
        message.id,
        `Feature "${INBOX_CHANNEL_FEATURES[channel]}" is not included in your plan`,
        owner ?? undefined,
      );
      return true;
    }
    if (channel === 'WEBSITE') {
      // Website chat delivers through the database; a QUEUED website
      // row (auto-reply heal path) is simply SENT.
      const sent =
        claim && owner
          ? await claim.repository.completeSend(
              claim.tenantId,
              message.id,
              owner,
              message.externalMessageId,
            )
          : await this.prisma.inboxMessage.update({
              where: { id: message.id },
              data: { status: 'SENT', attempts: { increment: 1 }, lastError: null },
            });
      if (!sent) return true; // claim lost; new owner finalizes
      this.events.publishMessage({ tenantId, channel, message: await this.named(tenantId, sent) });
      return true;
    }
    const connection = await this.prisma.inboxChannelConnection.findFirst({
      where: { tenantId, id: conversation.connectionId },
    });
    if (!connection || connection.status !== 'CONNECTED' || !connection.accessTokenEnc || !connection.externalAccountId) {
      await this.markFailed(message.id, 'Channel is not connected', owner ?? undefined);
      return true;
    }
    const metadata = asRecord(message.metadata);
    const template = asRecord(metadata.template ?? metadata.whatsappTemplate);
    const hasTemplate = Boolean(template.name);
    if (hasTemplate && channel !== 'WHATSAPP') {
      await this.markFailed(message.id, 'Template messages are only supported on WhatsApp', owner ?? undefined);
      return true;
    }
    // Messaging-window gate (fail-clear, no provider call, no attempt
    // counted): Messenger/Instagram/WhatsApp 24h from the customer's
    // last inbound; TikTok 48h + max 10 replies since last inbound.
    // An approved WhatsApp template is the sanctioned way to message
    // outside the window, so template sends skip the gate.
    let humanAgent = false;
    if (!hasTemplate) {
      const window = await this.messagingWindow(tenantId, conversation.id, channel, message, metadata);
      if (window.error) {
        await this.markFailed(message.id, window.error, owner ?? undefined);
        return true;
      }
      humanAgent = window.humanAgent;
    }
    const apps = await this.apps.getApps();
    let token: string;
    try {
      token = this.encryption.decrypt(connection.accessTokenEnc);
    } catch {
      await this.markFailed(message.id, 'Channel token cannot be decrypted; reconnect the channel', owner ?? undefined);
      return true;
    }
    // D3 normalized records, set once a plan exists so the
    // catch legs can leave a Go-decodable stamp too.
    let sendPartRecords: InboxSendPartRecord[] | undefined;
    try {
      token = await this.freshToken(apps, connection, channel, token);
      const builtParts = await this.buildSendParts(tenantId, channel, message, metadata, humanAgent);
      if (!builtParts.length) {
        await this.markFailed(message.id, 'Message has no deliverable content', owner ?? undefined);
        return true;
      }
      // Record indexes are Go-plan positions on both paths:
      // flag-ON sends in Go order; flag OFF sends in today's
      // Node order but maps record/legacy progress to keys
      // through the Go-ordered plan, so a rollback (or a
      // Go-written row) resumes instead of re-sending.
      const goOrderedParts = orderSendPartsForGo(channel, builtParts);
      const parsedParts = parseSendParts(
        asRecord(metadata.send).parts,
        goOrderedParts.map((part) => part.key),
        message.externalMessageId,
      );
      sendPartRecords = parsedParts.records;
      const done = new Set<string>(
        parsedParts.records.map((record) => goOrderedParts[record.index].key),
      );
      const parts = claim && owner ? goOrderedParts : builtParts;
      let externalId =
        parsedParts.records[parsedParts.records.length - 1]?.externalId ||
        message.externalMessageId ||
        '';
      for (const part of parts) {
        if (done.has(part.key)) continue;
        externalId = (await part.send(apps, connection, token, conversation)) || externalId;
        done.add(part.key);
        // Persist progress per part: a retry never re-sends a
        // delivered part (at most the in-flight part can duplicate).
        if (claim && owner) {
          sendPartRecords = withSendPart(
            sendPartRecords,
            goOrderedParts.indexOf(part),
            externalId,
          );
          const applied = await claim.repository.recordPartProgress(
            claim.tenantId,
            message.id,
            owner,
            sendPartRecords,
            externalId || message.externalMessageId,
          );
          if (!applied) {
            // Fenced out (lease reclaimed): stop sending; the
            // new owner resumes from persisted parts.
            this.logger.warn(
              `Inbox send claim lost for message ${message.id}; stopping`,
            );
            return true;
          }
        } else {
          await this.prisma.inboxMessage.update({
            where: { id: message.id },
            data: {
              externalMessageId: externalId || message.externalMessageId,
              metadata: { ...metadata, send: { parts: [...done] } } as never,
            },
          });
        }
      }
      const sent =
        claim && owner
          ? await claim.repository.completeSend(
              claim.tenantId,
              message.id,
              owner,
              externalId || message.externalMessageId,
              sendPartRecords,
            )
          : await this.prisma.inboxMessage.update({
              where: { id: message.id },
              data: {
                status: 'SENT',
                externalMessageId: externalId || message.externalMessageId,
                attempts: { increment: 1 },
                lastError: null,
              },
            });
      if (!sent) {
        this.logger.warn(
          `Inbox send claim lost at finalize for message ${message.id}`,
        );
        return true;
      }
      this.events.publishMessage({ tenantId, channel, message: await this.named(tenantId, sent) });
      return true;
    } catch (error) {
      const providerError =
        error instanceof ProviderError
          ? error
          : new ProviderError(error instanceof Error ? error.message : String(error), 0, true);
      if (claim && owner) {
        // Attempts+1 exactly once either way (today's parity):
        // retryable releases the claim for BullMQ backoff,
        // terminal fails under the owner.
        if (providerError.retryable) {
          await claim.repository.releaseForRetry(
            claim.tenantId,
            message.id,
            owner,
            providerError.message,
            sendPartRecords,
          );
        } else {
          await claim.repository.failSend(
            claim.tenantId,
            message.id,
            owner,
            providerError.message,
            true,
            sendPartRecords,
          );
          return true;
        }
      } else {
        await this.prisma.inboxMessage.update({
          where: { id: message.id },
          data: { attempts: { increment: 1 }, lastError: providerError.message },
        });
        if (!providerError.retryable) {
          await this.markFailed(message.id, providerError.message);
          return true;
        }
      }
      throw providerError;
    }
  }

  /**
   * Messaging window: <=24h RESPONSE; Messenger/Instagram manual
   * staff reply 24h-7d sends with HUMAN_AGENT tag (App Review
   * feature, non-promotional only — catalog/quick-reply/auto-reply
   * never tag); >7d or automated outside 24h fail-clear.
   */
  private async messagingWindow(
    tenantId: string,
    conversationId: string,
    channel: InboxChannel,
    message?: { senderUserId?: string | null },
    metadata?: Record<string, unknown>,
  ): Promise<{ error: string | null; humanAgent: boolean }> {
    const hours = channel === 'TIKTOK' ? 48 : 24;
    // Packet29-D: window reads ride the claim closure when ON
    // (same predicates/order; flag OFF is the Prisma leg).
    const claim = this.drizzleClaim();
    const lastInboundAt = claim
      ? await claim.repository.lastInboundAt(claim.tenantId, conversationId)
      : (
          await this.prisma.inboxMessage.findFirst({
            where: { tenantId, conversationId, direction: 'INBOUND' },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: { createdAt: true },
          })
        )?.createdAt ?? null;
    const lastInbound = lastInboundAt ? { createdAt: lastInboundAt } : null;
    const label =
      channel === 'WHATSAPP'
        ? 'WhatsApp'
        : channel === 'TIKTOK'
          ? 'TikTok'
          : channel === 'INSTAGRAM'
            ? 'Instagram'
            : 'Messenger';
    const ageMs = lastInbound ? Date.now() - lastInbound.createdAt.getTime() : Infinity;
    if (ageMs > hours * 3600_000) {
      const manual =
        Boolean(message?.senderUserId) &&
        !metadata?.autoReplyRuleId &&
        !metadata?.catalog &&
        !metadata?.quickReplies;
      if (
        manual &&
        (channel === 'MESSENGER' || channel === 'INSTAGRAM') &&
        ageMs <= 7 * 24 * 3600_000
      ) {
        return { error: null, humanAgent: true };
      }
      return {
        error: `Outside the ${hours}-hour messaging window: the customer last messaged more than ${hours} hours ago (or never), so ${label} does not allow this reply. Ask the customer to message again first${channel === 'WHATSAPP' ? ', or send an approved template message' : ''}.`,
        humanAgent: false,
      };
    }
    if (channel === 'TIKTOK' && lastInbound) {
      const replies = claim
        ? await claim.repository.outboundRepliesSince(
            claim.tenantId,
            conversationId,
            lastInbound.createdAt,
          )
        : await this.prisma.inboxMessage.count({
            where: {
              tenantId,
              conversationId,
              direction: 'OUTBOUND',
              status: { in: ['SENT', 'DELIVERED', 'READ'] },
              createdAt: { gt: lastInbound.createdAt },
            },
          });
      if (replies >= 10) {
        return { error: 'TikTok allows at most 10 replies per customer message; ask the customer to message again first.', humanAgent: false };
      }
    }
    return { error: null, humanAgent: false };
  }

  /** TikTok tokens live 24h — refresh when near expiry (shared path). */
  private async freshToken(
    apps: InboxChannelApps,
    connection: { id: string; refreshTokenEnc?: string | null; tokenExpiresAt?: Date | null },
    channel: string,
    token: string,
  ): Promise<string> {
    if (
      channel !== 'TIKTOK' ||
      !connection.refreshTokenEnc ||
      !connection.tokenExpiresAt ||
      connection.tokenExpiresAt.getTime() >= Date.now() + 5 * 60_000
    ) {
      return token;
    }
    const refreshed = await tiktokRefreshToken(
      apps,
      this.encryption.decrypt(connection.refreshTokenEnc),
    );
    if (!refreshed.accessToken) return token;
    await this.prisma.inboxChannelConnection.update({
      where: { id: connection.id },
      data: {
        accessTokenEnc: this.encryption.encrypt(refreshed.accessToken),
        refreshTokenEnc: refreshed.refreshToken
          ? this.encryption.encrypt(refreshed.refreshToken)
          : connection.refreshTokenEnc,
        tokenExpiresAt: refreshed.expiresAt,
      },
    });
    return refreshed.accessToken;
  }

  /** Absolute https URL for provider media fetches, or a clear failure. */
  private providerUrl(raw: unknown, what: string): string {
    const url = typeof raw === 'string' ? raw.trim() : '';
    const base = (process.env.PUBLIC_API_BASE_URL || '').replace(/\/+$/, '');
    const absolute = url.startsWith('/') && base ? `${base}${url}` : url;
    if (!/^https:\/\//i.test(absolute)) {
      throw new ProviderError(
        `${what} cannot be delivered: media link must be a public https URL (got "${url.slice(0, 80) || 'empty'}")`,
        400,
        false,
      );
    }
    return absolute;
  }

  private splitText(text: string, limit: number): string[] {
    const chunks: string[] = [];
    let rest = text;
    while (rest.length > limit) {
      let cut = rest.lastIndexOf('\n', limit);
      if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit);
      if (cut < limit * 0.5) cut = limit;
      chunks.push(rest.slice(0, cut).trimEnd());
      rest = rest.slice(cut).trimStart();
    }
    if (rest) chunks.push(rest);
    return chunks;
  }

  private quickReplies(metadata: Record<string, unknown>): Array<{ title: string; payload: string }> {
    const raw = metadata.quickReplies ?? metadata.quick_replies;
    if (!Array.isArray(raw)) return [];
    return raw
      .map((item) => {
        if (typeof item === 'string') return { title: item, payload: item };
        const r = asRecord(item);
        const title = String(r.title ?? r.label ?? r.text ?? '').trim();
        return { title, payload: String(r.payload ?? r.id ?? title) };
      })
      .filter((q) => q.title)
      .slice(0, 13);
  }

  /**
   * Compose the ordered provider parts for one outbound message:
   * template / attachment / catalog cards / text(+quick replies).
   * Quote transmission: Messenger/Instagram reply_to, WhatsApp
   * context, TikTok referenced_message_info. Live Meta rejected
   * reply_to as invalid on BOTH Messenger and Instagram
   * (2026-12-15) despite docs suggesting support — on that
   * rejection retry ONCE plain with the quoted snippet as
   * context so the reply still sends.
   */
  private async buildSendParts(
    tenantId: string,
    channel: InboxChannel,
    message: { id: string; body: string; replyToMessageId?: string | null },
    metadata: Record<string, unknown>,
    humanAgent = false,
  ): Promise<Array<{
    key: string;
    send: (
      apps: InboxChannelApps,
      connection: { externalAccountId?: string | null; metadata?: unknown },
      token: string,
      conversation: { externalThreadId: string },
    ) => Promise<string>;
  }>> {
    const body = (message.body ?? '').trim();
    const attachment = asRecord(metadata.attachment);
    const hasAttachment = Boolean(
      attachment.kind || attachment.type || attachment.url || attachment.link ||
        attachment.latitude !== undefined || attachment.contacts,
    );
    // Voice format guard: known-unsupported container (e.g. WebM to
    // Meta/WhatsApp) or any TikTok voice note fails clear here —
    // never a provider rejection, never a fake file-link text.
    if (hasAttachment) {
      const voiceError = voiceSendError(channel, attachment);
      if (voiceError) throw new ProviderError(voiceError, 400, false);
    }
    const catalog = asRecord(metadata.catalog);
    const products = Array.isArray(catalog.products)
      ? (catalog.products as Array<Record<string, unknown>>)
      : [];
    const quick = this.quickReplies(metadata);
    const template = asRecord(metadata.template ?? metadata.whatsappTemplate);
    let quoteExternalId: string | null = null;
    if (message.replyToMessageId) {
      // Packet29-D: quoted lookup rides the claim closure when ON.
      const claim = this.drizzleClaim();
      const quoted = claim
        ? await claim.repository.quotedMessageRef(
            claim.tenantId,
            message.replyToMessageId,
          )
        : await this.prisma.inboxMessage.findFirst({
            where: { tenantId, id: message.replyToMessageId },
            select: { externalMessageId: true, body: true },
          });
      quoteExternalId = quoted?.externalMessageId ?? null;
    }
    // Messenger/Instagram quote send with invalid-reply_to
    // fallback (see above); other errors are never masked.
    const metaSendQuoted = async (
      apps: InboxChannelApps,
      conn: { externalAccountId?: string | null; metadata?: unknown },
      token: string,
      conv: { externalThreadId: string },
      msg: Record<string, unknown>,
      withQuote: boolean,
    ): Promise<string> => {
      if (!withQuote || !quoteExternalId) {
        return metaSendMessage(apps, accountId(conn), token, conv.externalThreadId, msg, null, { humanAgent });
      }
      // Instagram quoted send FIRST on the IG account node: live
      // 2026-12-16 the linked Page node accepted the send (200) but
      // silently dropped reply_to — customer got plain text, no
      // error, so error-only fallback never retried. IG node is the
      // documented Send API node for IG (recipient IGSID); Page node
      // is only needed for attachments, used as second attempt.
      const nodes = channel === 'INSTAGRAM' && conn.externalAccountId
        ? [accountId(conn), conn.externalAccountId].filter((v, i, a) => a.indexOf(v) === i)
        : [accountId(conn)];
      // IG quote v3: Facebook-Login documented node is PAGE_ID with
      // Page token; omit messaging_type (Messenger-only RESPONSE may
      // make IG drop reply_to silently), floor Graph v25 (IG Message
      // Replies API postdates v23 pin). Diagnostic: no PII/token.
      const quoteApps = channel === 'INSTAGRAM'
        ? { ...apps, meta: { ...apps.meta, graphVersion: 'v25.0' } }
        : apps;
      let lastError: unknown = null;
      for (const node of nodes) {
        try {
          this.logger.log(`quote-send channel=${channel} node=${node === conn.externalAccountId ? 'ig' : 'page'} reply_to=true midPrefix=${quoteExternalId.slice(0, 8)} graph=${channel === 'INSTAGRAM' ? 'v25.0' : 'pinned'}`);
          return await metaSendMessage(quoteApps, node, token, conv.externalThreadId, msg, quoteExternalId, { humanAgent, omitMessagingType: channel === 'INSTAGRAM' && !humanAgent });
        } catch (error) { lastError = error; }
      }
      try { throw lastError; } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        if ((channel !== 'MESSENGER' && channel !== 'INSTAGRAM') || !/reply_to|invalid|unsupported|unknown field/i.test(text)) throw error;
        // Instagram via Facebook Login: attachments need the linked
        // Page node, but live 2026-12-16 the Page node silently
        // dropped/rejected reply_to (customer got plain text while
        // admin showed a quote header). Text/react were accepted on
        // the IG account node before the Page-node switch, so retry
        // the quoted send there before giving up on the quote.
        // Clean plain retry — never prepend a copy of the quoted
        // message (Boss 2026-12-15). Mark quoteDelivered=false so
        // admin does not show a quote header the customer never saw.
        // Packet29-D: flag-ON jsonb merge preserves the live
        // claim stamp; the Prisma overwrite from the pre-claim
        // snapshot would wipe metadata.send mid-send.
        const claim = this.drizzleClaim();
        await (claim
          ? claim.repository.markQuoteUndelivered(claim.tenantId, message.id)
          : this.prisma.inboxMessage.updateMany({
              where: { tenantId, id: message.id },
              data: { metadata: { ...metadata, quoteDelivered: false } as never },
            })
        ).catch(() => undefined);
        return metaSendMessage(apps, accountId(conn), token, conv.externalThreadId, msg, null, { humanAgent });
      }
    };
    type Part = {
      key: string;
      send: (
        apps: InboxChannelApps,
        connection: { externalAccountId?: string | null; metadata?: unknown },
        token: string,
        conversation: { externalThreadId: string },
      ) => Promise<string>;
    };
    const parts: Part[] = [];
    const accountId = (c: { externalAccountId?: string | null; metadata?: unknown }) =>
      this.metaAccountId(c, channel);

    if (template.name) {
      // WhatsApp approved template (window-exempt). Metadata shape:
      // {name, languageCode|language:{code}, components:[...]} or
      // {name, parameters:[...]} shorthand for body parameters.
      const language =
        typeof template.language === 'string'
          ? template.language
          : String(asRecord(template.language).code ?? template.languageCode ?? 'en_US');
      const components = Array.isArray(template.components)
        ? template.components
        : Array.isArray(template.parameters) && template.parameters.length
          ? [{
              type: 'body',
              parameters: (template.parameters as unknown[]).map((p) =>
                typeof p === 'object' && p !== null
                  ? p
                  : { type: 'text', text: String(p) },
              ),
            }]
          : undefined;
      parts.push({
        key: 'template',
        send: (apps, conn, token, conv) =>
          whatsappSendMessage(apps, accountId(conn), token, conv.externalThreadId, {
            type: 'template',
            template: {
              name: String(template.name),
              language: { code: language },
              ...(components ? { components } : {}),
            },
            ...(quoteExternalId ? { context: { message_id: quoteExternalId } } : {}),
          }),
      });
      return parts;
    }

    // WhatsApp carries body as the media caption (image/video/document);
    // every other channel sends body as its own text part.
    const waCaptionKind = ['image', 'video', 'document', 'file'].includes(
      String(attachment.kind ?? attachment.type ?? ''),
    );
    const bodyAsCaption =
      channel === 'WHATSAPP' && hasAttachment && waCaptionKind && body.length <= 1024;
    let textBody = bodyAsCaption ? '' : body;

    if (hasAttachment) {
      const kind = String(attachment.kind ?? attachment.type ?? 'file');
      const rawUrl = attachment.url ?? attachment.link;
      // Structured kinds: WhatsApp sends them natively; Meta/TikTok
      // get an honest text rendering instead of a failed file send.
      if ((kind === 'location' || kind === 'contact' || kind === 'contacts') && channel !== 'WHATSAPP') {
        const contact = asRecord(attachment.contact);
        const rendered =
          kind === 'location'
            ? `Location: ${attachment.name ?? attachment.address ?? ''} https://maps.google.com/?q=${attachment.latitude},${attachment.longitude}`.trim()
            : `Contact: ${contact.name ?? ''} ${contact.phone ?? ''}`.trim();
        textBody = [textBody, rendered].filter(Boolean).join('\n');
      } else if (channel === 'MESSENGER' || channel === 'INSTAGRAM') {
        const type =
          kind === 'image' || kind === 'sticker'
            ? 'image'
            : kind === 'video'
              ? 'video'
              : kind === 'voice' || kind === 'audio'
                ? 'audio'
                : 'file';
        const url = this.providerUrl(rawUrl, 'Attachment');
        parts.push({
          key: 'attachment',
          send: (apps, conn, token, conv) =>
            metaSendQuoted(apps, conn, token, conv, {
              // Messenger: is_reusable:false — one-off staff media,
              // Go sender parity (provider.go). Instagram's media
              // attachment payload documents only url/attachment_id;
              // is_reusable is a Messenger-only key and must not be
              // sent on the Instagram surface.
              attachment: {
                type,
                payload:
                  channel === 'INSTAGRAM' ? { url } : { url, is_reusable: false },
              },
            }, true),
        });
      } else if (channel === 'WHATSAPP') {
        parts.push({
          key: 'attachment',
          send: (apps, conn, token, conv) => {
            const payload: Record<string, unknown> = quoteExternalId
              ? { context: { message_id: quoteExternalId } }
              : {};
            if (kind === 'location') {
              payload.type = 'location';
              payload.location = {
                latitude: Number(attachment.latitude),
                longitude: Number(attachment.longitude),
                ...(attachment.name ? { name: String(attachment.name) } : {}),
                ...(attachment.address ? { address: String(attachment.address) } : {}),
              };
            } else if (kind === 'contacts' || kind === 'contact') {
              payload.type = 'contacts';
              if (Array.isArray(attachment.contacts)) {
                payload.contacts = attachment.contacts;
              } else {
                const c = asRecord(attachment.contact);
                payload.contacts = [{
                  name: {
                    formatted_name: String(c.name ?? 'Contact'),
                    first_name: String(c.name ?? 'Contact').split(' ')[0],
                  },
                  phones: [{ phone: String(c.phone ?? ''), type: 'CELL' }],
                  ...(c.email ? { emails: [{ email: String(c.email) }] } : {}),
                  ...(c.organization ? { org: { company: String(c.organization) } } : {}),
                }];
              }
            } else {
              const type =
                kind === 'voice'
                  ? 'audio'
                  : kind === 'file'
                    ? 'document'
                    : ['image', 'video', 'audio', 'document', 'sticker'].includes(kind)
                      ? kind
                      : 'document';
              payload.type = type;
              payload[type] = {
                link: this.providerUrl(rawUrl, 'Attachment'),
                ...(bodyAsCaption && type !== 'sticker' ? { caption: body } : {}),
                ...(type === 'document' && (attachment.name ?? attachment.filename)
                  ? { filename: String(attachment.name ?? attachment.filename) }
                  : {}),
              };
            }
            return whatsappSendMessage(apps, accountId(conn), token, conv.externalThreadId, payload);
          },
        });
      } else if (channel === 'TIKTOK') {
        // TikTok media send needs a media upload; Node sends the link
        // as text instead of dropping it (never a silent drop).
        const url = this.providerUrl(rawUrl, 'Attachment');
        const label = kind === 'image' ? 'Photo' : kind === 'video' ? 'Video' : 'File';
        textBody = [textBody, `${label}: ${url}`].filter(Boolean).join('\n');
      }
    }

    if (products.length) {
      const price = (p: Record<string, unknown>) =>
        `Price: ${Number(p.price ?? 0).toLocaleString('en-US')}`;
      const line = (p: Record<string, unknown>) =>
        [String(p.name ?? 'Product'), p.variantName ? String(p.variantName) : '', price(p)]
          .filter(Boolean)
          .join(' · ');
      if (channel === 'MESSENGER' || channel === 'INSTAGRAM') {
        for (let i = 0; i < products.length; i += 10) {
          const slice = products.slice(i, i + 10);
          parts.push({
            key: `catalog:${i / 10}`,
            send: (apps, conn, token, conv) =>
              metaSendMessage(apps, accountId(conn), token, conv.externalThreadId, {
                attachment: {
                  type: 'template',
                  payload: {
                    template_type: 'generic',
                    elements: slice.map((p) => {
                      const url = typeof p.url === 'string' && /^https:\/\//i.test(p.url)
                        ? p.url
                        : typeof p.url === 'string' && p.url.startsWith('/')
                          ? `${(process.env.PUBLIC_API_BASE_URL || '').replace(/\/+$/, '')}${p.url}`
                          : null;
                      return {
                        title: String(p.name ?? 'Product').slice(0, 80),
                        subtitle: [p.variantName ? String(p.variantName) : '', price(p)]
                          .filter(Boolean)
                          .join(' · ')
                          .slice(0, 80),
                        ...(typeof p.imageUrl === 'string' && /^https:\/\//i.test(p.imageUrl)
                          ? { image_url: p.imageUrl }
                          : {}),
                        ...(url && /^https:\/\//i.test(url)
                          ? {
                              default_action: { type: 'web_url', url },
                              buttons: [{ type: 'web_url', url, title: 'View product' }],
                            }
                          : {}),
                      };
                    }),
                  },
                },
              }),
          });
        }
      } else if (channel === 'WHATSAPP') {
        products.forEach((p, i) => {
          parts.push({
            key: `catalog:${i}`,
            send: (apps, conn, token, conv) => {
              const caption = [line(p), typeof p.url === 'string' ? p.url : '']
                .filter(Boolean)
                .join('\n')
                .slice(0, 1024);
              if (typeof p.imageUrl === 'string' && /^https:\/\//i.test(p.imageUrl)) {
                return whatsappSendMessage(apps, accountId(conn), token, conv.externalThreadId, {
                  type: 'image',
                  image: { link: p.imageUrl, caption },
                });
              }
              return whatsappSendMessage(apps, accountId(conn), token, conv.externalThreadId, {
                type: 'text',
                text: { body: caption },
              });
            },
          });
        });
      } else if (channel === 'TIKTOK') {
        const cards = products
          .map((p) => [line(p), typeof p.url === 'string' ? p.url : ''].filter(Boolean).join('\n'))
          .join('\n\n');
        textBody = [textBody, cards].filter(Boolean).join('\n\n');
      }
    }

    if (quick.length && !textBody) textBody = 'Please choose an option:';
    if (textBody) {
      const limit =
        channel === 'INSTAGRAM' ? 1000 : channel === 'MESSENGER' ? 2000 : channel === 'WHATSAPP' ? 4096 : 6000;
      const chunks = this.splitText(textBody, limit);
      chunks.forEach((chunk, i) => {
        const isLast = i === chunks.length - 1;
        const withQuick = isLast && quick.length > 0;
        parts.push({
          key: `text:${i}`,
          send: async (apps, conn, token, conv) => {
            if (channel === 'MESSENGER' || channel === 'INSTAGRAM') {
              return metaSendQuoted(apps, conn, token, conv, {
                text: chunk,
                ...(withQuick
                  ? {
                      quick_replies: quick.map((q) => ({
                        content_type: 'text',
                        title: q.title.slice(0, 20),
                        payload: q.payload.slice(0, 1000),
                      })),
                    }
                  : {}),
              }, i === 0);
            }
            if (channel === 'WHATSAPP') {
              if (withQuick) {
                // Interactive reply buttons cap at 3; extras stay
                // visible as a numbered list in the body text.
                const buttons = quick.slice(0, 3);
                const extra = quick.slice(3);
                const text = extra.length
                  ? `${chunk}\n${extra.map((q, n) => `${n + 4}. ${q.title}`).join('\n')}`
                  : chunk;
                return whatsappSendMessage(apps, accountId(conn), token, conv.externalThreadId, {
                  type: 'interactive',
                  interactive: {
                    type: 'button',
                    body: { text: text.slice(0, 1024) },
                    action: {
                      buttons: buttons.map((q) => ({
                        type: 'reply',
                        reply: { id: q.payload.slice(0, 256), title: q.title.slice(0, 20) },
                      })),
                    },
                  },
                  ...(quoteExternalId ? { context: { message_id: quoteExternalId } } : {}),
                });
              }
              return whatsappSendMessage(apps, accountId(conn), token, conv.externalThreadId, {
                type: 'text',
                text: { body: chunk },
                ...(quoteExternalId && i === 0
                  ? { context: { message_id: quoteExternalId } }
                  : {}),
              });
            }
            // TikTok: quick replies ride the official TEMPLATE
            // QA_BUTTON_CARD (same shape as Go inbox-intake;
            // QUESTION_ANSWER_CARD is not in TikTok's docs). Max 3
            // buttons, title <= 20, id <= 40; extras stay visible as
            // a numbered list. A short single text part becomes the
            // card title; otherwise the text goes first and a prompt
            // card follows. Quote via referenced_message_info on the
            // text part only, never on the card.
            if (!withQuick) {
              return tiktokSendMessage(accountId(conn), token, conv.externalThreadId, {
                message_type: 'TEXT',
                text: { body: chunk },
                ...(quoteExternalId && i === 0
                  ? { referenced_message_info: { referenced_message_id: quoteExternalId } }
                  : {}),
              });
            }
            const buttons = quick.slice(0, 3).map((q) => ({
              type: 'REPLY',
              title: q.title.slice(0, 20),
              id: q.payload.slice(0, 40),
            }));
            const extra = quick.slice(3);
            const extraText = extra
              .map((q, n) => `\n${n + 4}. ${q.title}`)
              .join('');
            const card = (title: string) =>
              tiktokSendMessage(accountId(conn), token, conv.externalThreadId, {
                message_type: 'TEMPLATE',
                template: {
                  type: 'QA_BUTTON_CARD',
                  title: title.slice(0, 40),
                  buttons,
                },
              });
            if (chunks.length === 1 && !extraText && chunk.length <= 40) {
              return card(chunk);
            }
            const text = `${chunk}${extraText}`;
            await tiktokSendMessage(accountId(conn), token, conv.externalThreadId, {
              message_type: 'TEXT',
              text: { body: text },
              ...(quoteExternalId && i === 0
                ? { referenced_message_info: { referenced_message_id: quoteExternalId } }
                : {}),
            });
            return card('Please choose an option:');
          },
        });
      });
    }
    // Quote-only / attachment-only sends on quote-capable channels
    // already carry the quote on their first part above.
    return parts;
  }

  // ── Provider actions: reaction / seen / typing / handover ────────
  // (Messenger custom-label sync on tag is intentionally skipped:
  // tags live in InboxService, this slice owns channels only.)

  private async resolveConversation(ref: string | { id: string }) {
    const tenantId = requireTenantId();
    const id = typeof ref === 'string' ? ref : ref.id;
    const thread = this.drizzleThreadFor(tenantId);
    const conversation = thread
      ? await thread.repository.conversationScalar(thread.tenantId, id)
      : await this.prisma.inboxConversation.findFirst({
          where: { tenantId, id },
        });
    if (!conversation) throw new NotFoundException('Conversation not found');
    return { tenantId, conversation };
  }

  /**
   * Graph node for Messenger/Instagram Send API calls. Instagram
   * connected via Facebook Login acts with a Page access token, so
   * sends must target the linked Page node (metadata.pageId,
   * equivalent to /me/messages) — posting to the IG account node on
   * graph.facebook.com with a Page token is rejected live as
   * (#100) Unsupported request - method type: post for attachments
   * (2026-12-16; text/react happened to be accepted). Direct IG
   * grants have no pageId and keep the IG node.
   */
  private metaAccountId(
    connection: { externalAccountId?: string | null; metadata?: unknown },
    channel: string,
  ): string {
    if (channel === 'INSTAGRAM') {
      const pageId = asRecord(connection.metadata).pageId;
      if (typeof pageId === 'string' && pageId) return pageId;
    }
    return connection.externalAccountId as string;
  }

  private async providerContext(conversation: {
    channel: string;
    connectionId: string;
  }) {
    const tenantId = requireTenantId();
    const connection = await this.prisma.inboxChannelConnection.findFirst({
      where: { tenantId, id: conversation.connectionId },
    });
    if (!connection || connection.status !== 'CONNECTED' || !connection.accessTokenEnc || !connection.externalAccountId) {
      throw new ConflictException(`${conversation.channel} is not connected for this tenant`);
    }
    const apps = await this.apps.getApps();
    const token = await this.freshToken(
      apps,
      connection,
      conversation.channel,
      this.encryption.decrypt(connection.accessTokenEnc),
    );
    return { apps, connection, token };
  }

  /** Upsert/delete one reaction row (contract model, cast until the
   * schema slice lands in this tree). */
  async recordReaction(input: {
    messageId: string;
    actorType: string;
    actorKey: string;
    actorUserId?: string | null;
    emoji: string;
  }): Promise<void> {
    const tenantId = requireTenantId();
    const reaction = this.drizzleReaction();
    if (reaction) {
      await reaction.repository.recordReaction(reaction.tenantId, input);
      return;
    }
    const reactions = (this.prisma as any).inboxMessageReaction;
    if (!reactions) return;
    if (!input.emoji) {
      await reactions.deleteMany({
        where: {
          tenantId,
          messageId: input.messageId,
          actorType: input.actorType,
          actorKey: input.actorKey,
        },
      });
      return;
    }
    const existing = await reactions.findFirst({
      where: {
        tenantId,
        messageId: input.messageId,
        actorType: input.actorType,
        actorKey: input.actorKey,
      },
      select: { id: true },
    });
    if (existing) {
      await reactions.update({
        where: { id: existing.id },
        data: { emoji: input.emoji, actorUserId: input.actorUserId ?? null },
      });
    } else {
      await reactions.create({
        data: {
          tenantId,
          messageId: input.messageId,
          actorType: input.actorType,
          actorKey: input.actorKey,
          actorUserId: input.actorUserId ?? null,
          emoji: input.emoji,
        },
      });
    }
  }

  /**
   * Staff reaction: provider first (honest failure, no local row for
   * an undelivered reaction), then the reaction row. Website is
   * DB-only; TikTok has no reaction-send API and throws honestly.
   * Empty emoji removes the reaction.
   */
  async sendReaction(
    conversationRef: string | { id: string },
    messageRef: string | { id: string },
    emoji: string,
    actorUserId?: string,
  ) {
    const { tenantId, conversation } = await this.resolveConversation(conversationRef);
    const messageId = typeof messageRef === 'string' ? messageRef : messageRef.id;
    const message = await this.prisma.inboxMessage.findFirst({
      where: { tenantId, id: messageId, conversationId: conversation.id },
    });
    if (!message) throw new NotFoundException('Message not found');
    const channel = conversation.channel as InboxChannel;
    if (channel !== 'WEBSITE') this.assertChannelFeature(channel);
    if (channel === 'TIKTOK') {
      throw new BadRequestException('TikTok does not support sending reactions');
    }
    if (channel !== 'WEBSITE') {
      if (!message.externalMessageId) {
        throw new ConflictException('Message has no provider id to react to yet');
      }
      const { apps, connection, token } = await this.providerContext(conversation);
      if (channel === 'MESSENGER' || channel === 'INSTAGRAM') {
        try {
          await metaSendReaction(
            apps,
            this.metaAccountId(connection, channel),
            token,
            conversation.externalThreadId,
            message.externalMessageId,
            emoji ?? '',
            channel,
          );
        } catch (error) {
          // IG react via linked Page node failed live for 🙏
          // (2026-12-16) though ❤️/😂/👍 worked on the IG node.
          // Retry IG node, then named-reaction mapping there.
          if (channel !== 'INSTAGRAM' || !connection.externalAccountId ||
              connection.externalAccountId === this.metaAccountId(connection, channel)) throw error;
          try {
            await metaSendReaction(apps, connection.externalAccountId, token,
              conversation.externalThreadId, message.externalMessageId, emoji ?? '', channel);
          } catch {
            const named: Record<string,string> = {'🙏':'care','❤️':'love','👍':'like','😂':'laugh','😮':'wow','😢':'sad','😡':'angry'};
            const mapped = named[emoji ?? ''];
            if (!mapped) throw error;
            await metaSendReaction(apps, connection.externalAccountId, token,
              conversation.externalThreadId, message.externalMessageId, mapped, channel);
          }
        }
      } else if (channel === 'WHATSAPP') {
        await whatsappSendMessage(
          apps,
          connection.externalAccountId as string,
          token,
          conversation.externalThreadId,
          {
            type: 'reaction',
            reaction: { message_id: message.externalMessageId, emoji: emoji ?? '' },
          },
        );
      }
    }
    await this.recordReaction({
      messageId: message.id,
      actorType: 'STAFF',
      actorKey: actorUserId ?? 'staff',
      actorUserId: actorUserId ?? null,
      emoji: emoji ?? '',
    });
    this.events.publish({
      type: 'inbox.reaction',
      tenantId,
      conversationId: conversation.id,
      channel,
      messageId: message.id,
      reactions: await this.messageReactions(tenantId, message.id),
    });
    return { ok: true, channel, messageId: message.id, emoji: emoji ?? '', providerDelivered: true };
  }

  /**
   * Staff opened the thread: staffReadThroughAt + unread cleared,
   * provider seen best-effort (Meta mark_seen, WhatsApp read on the
   * latest inbound wamid, TikTok MARK_READ). Provider failure is
   * reported, never faked, and does not lose the local read state.
   */
  async markSeen(conversationRef: string | { id: string }) {
    const { tenantId, conversation } = await this.resolveConversation(conversationRef);
    const channel = conversation.channel as InboxChannel;
    const now = new Date();
    const thread = this.drizzleThreadFor(tenantId);
    if (thread) {
      await thread.repository.markSeenWrite(thread.tenantId, conversation.id, now);
    } else {
      await (this.prisma.inboxConversation.update as any)({
        where: { id: conversation.id },
        data: { unreadCount: 0, staffReadThroughAt: now },
      });
    }
    let providerDelivered = channel === 'WEBSITE';
    let providerError: string | null = null;
    if (channel !== 'WEBSITE') {
      try {
        const { apps, connection, token } = await this.providerContext(conversation);
        if (channel === 'MESSENGER' || channel === 'INSTAGRAM') {
          await metaSenderAction(
            apps, this.metaAccountId(connection, channel), token,
            conversation.externalThreadId, 'mark_seen',
          );
          providerDelivered = true;
        } else if (channel === 'WHATSAPP') {
          const latest = await this.latestInboundExternalId(tenantId, conversation.id);
          if (latest) {
            await whatsappMarkRead(apps, this.metaAccountId(connection, channel), token, latest);
            providerDelivered = true;
          }
        } else if (channel === 'TIKTOK') {
          await tiktokSenderAction(
            connection.externalAccountId as string, token,
            conversation.externalThreadId, 'MARK_READ',
          );
          providerDelivered = true;
        }
      } catch (error) {
        providerError = error instanceof Error ? error.message : String(error);
        this.logger.warn(`markSeen provider call failed (${channel}): ${providerError}`);
      }
    }
    this.events.publish({
      type: 'inbox.read',
      tenantId,
      conversationId: conversation.id,
      channel,
      actor: 'admin',
      readThrough: now.toISOString(),
    });
    return { ok: true, channel, providerDelivered, providerError };
  }

  private async latestInboundExternalId(
    tenantId: string,
    conversationId: string,
  ): Promise<string | null> {
    const residue = this.drizzleResidueFor(tenantId);
    if (residue) {
      return residue.repository.latestInboundExternalId(
        residue.tenantId,
        conversationId,
      );
    }
    const latest = await this.prisma.inboxMessage.findFirst({
      where: {
        tenantId,
        conversationId,
        direction: 'INBOUND',
        externalMessageId: { not: null },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { externalMessageId: true },
    });
    return latest?.externalMessageId ?? null;
  }

  /** Staff typing indicator. WhatsApp/TikTok have no typing-off. */
  async sendTyping(conversationRef: string | { id: string }, typing: boolean) {
    const { tenantId, conversation } = await this.resolveConversation(conversationRef);
    const channel = conversation.channel as InboxChannel;
    if (channel === 'WEBSITE') {
      this.events.publish({
        type: 'inbox.typing',
        tenantId,
        conversationId: conversation.id,
        channel,
        actor: 'admin',
        typing,
      });
      return { ok: true, channel, providerDelivered: true };
    }
    if (!typing && (channel === 'WHATSAPP' || channel === 'TIKTOK')) {
      return { ok: true, channel, providerDelivered: false, note: 'No typing-off action; indicator expires' };
    }
    const { apps, connection, token } = await this.providerContext(conversation);
    try {
      if (channel === 'MESSENGER' || channel === 'INSTAGRAM') {
        await metaSenderAction(
          apps, this.metaAccountId(connection, channel), token,
          conversation.externalThreadId, typing ? 'typing_on' : 'typing_off',
        );
      } else if (channel === 'WHATSAPP') {
        const latest = await this.latestInboundExternalId(tenantId, conversation.id);
        if (!latest) {
          return { ok: true, channel, providerDelivered: false, note: 'No inbound message to attach typing indicator to' };
        }
        await whatsappMarkRead(apps, this.metaAccountId(connection, channel), token, latest, true);
      } else if (channel === 'TIKTOK') {
        await tiktokSenderAction(
          connection.externalAccountId as string, token,
          conversation.externalThreadId, 'TYPING',
        );
      }
    } catch (error) {
      // Typing is cosmetic — a provider rejection (live 2026-12-16:
      // Meta 'unknown error' on metaSenderAction) must never fail
      // the staff request or spam error logs. Log the parsed
      // provider code once at warn and report not-delivered.
      const code = (error as { code?: unknown } | null)?.code;
      this.logger.warn(
        `Typing indicator not delivered (${channel}${code != null ? `, provider code ${String(code)}` : ''}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return { ok: true, channel, providerDelivered: false, note: 'Provider rejected typing indicator' };
    }
    return { ok: true, channel, providerDelivered: true };
  }

  /**
   * Thread handover: Meta pass/take/release; WhatsApp thread_control
   * only when the connection is explicitly config-gated on
   * (metadata.whatsappThreadControl === true, coexistence numbers);
   * other channels throw honestly. Every handover is audit-logged.
   */
  async handover(
    conversationRef: string | { id: string },
    action: 'pass' | 'take' | 'release',
    targetAppId?: string | null,
    actorUserId?: string,
  ) {
    const { tenantId, conversation } = await this.resolveConversation(conversationRef);
    const channel = conversation.channel as InboxChannel;
    if (!['pass', 'take', 'release'].includes(action)) {
      throw new BadRequestException('action must be pass, take or release');
    }
    const { apps, connection, token } = await this.providerContext(conversation);
    if (channel === 'MESSENGER' || channel === 'INSTAGRAM') {
      await metaHandover(
        apps, this.metaAccountId(connection, channel), token,
        conversation.externalThreadId, action, targetAppId,
      );
    } else if (channel === 'WHATSAPP') {
      const gated = asRecord(connection.metadata).whatsappThreadControl === true;
      if (!gated) {
        throw new ConflictException(
          'WhatsApp thread control is not enabled for this number (coexistence config required)',
        );
      }
      await whatsappThreadControl(
        apps, this.metaAccountId(connection, channel), token,
        conversation.externalThreadId, action, targetAppId,
      );
    } else {
      throw new BadRequestException(`${channel} does not support thread handover`);
    }
    await this.audit(tenantId, `handover.${action}`, channel, conversation.id, actorUserId, {
      targetAppId: targetAppId ?? null,
      externalThreadId: conversation.externalThreadId,
    });
    this.events.publish({
      type: 'inbox.updated',
      tenantId,
      conversationId: conversation.id,
      channel,
    });
    return { ok: true, channel, action, targetAppId: targetAppId ?? null, providerDelivered: true };
  }

  async markFailed(messageId: string, reason: string, owner?: string) {
    const claim = this.drizzleClaim();
    if (claim) {
      // Owner-fenced when called from a claimed attemptSend;
      // ownerless (processor exhausted-retry) flips only rows
      // with no live claim, tenant-scoped.
      await claim.repository.failSend(
        claim.tenantId,
        messageId,
        owner ?? null,
        reason,
        false,
      );
      return;
    }
    await this.prisma.inboxMessage.updateMany({
      where: { id: messageId, status: 'QUEUED' },
      data: { status: 'FAILED', lastError: reason },
    });
  }

  // ── Webhook ingestion ──────────────────────────────────────────────

  /**
   * Ingest one normalized inbound (or echoed outbound) event inside
   * the resolved tenant. Idempotent on provider message id (unique
   * index + webhook event ledger) — an echo of our own send dedupes
   * against the stored externalMessageId, an echo sent from the
   * provider's own inbox app is recorded as OUTBOUND. Rich metadata
   * (attachment/location/contacts/interactive/postback/…) and a
   * provider quote id ride through; the quote resolves to the local
   * message by externalMessageId when we have it. Returns false for
   * duplicates. A stored inbound then runs tenant auto-reply rules.
   */
  async ingestInbound(input: {
    channel: InboxChannel;
    connectionId: string;
    externalThreadId: string;
    externalMessageId: string;
    body: string;
    customerName?: string | null;
    customerPhone?: string | null;
    providerEventId: string;
    metadata?: Record<string, unknown> | null;
    replyToExternalMessageId?: string | null;
    direction?: 'INBOUND' | 'OUTBOUND';
    /** Provider timestamp; message rows keep server createdAt, the
     * provider time is preserved in metadata.providerTimestamp. */
    providerTimestamp?: Date | null;
    skipAutoReply?: boolean;
  }): Promise<boolean> {
    const tenantId = requireTenantId();
    // Id-less events cannot be deduped or threaded; storing them
    // would poison the (tenant, externalMessageId) unique key with
    // '' and dedupe-drop every later id-less message.
    if (!input.externalMessageId || !input.externalThreadId) return false;
    const direction = input.direction ?? 'INBOUND';
    // First-time Messenger/Instagram sender: collect their real
    // profile name now (never "Unknown customer"). Skipped when the
    // conversation already carries a name; failure never blocks ingest.
    if (
      direction === 'INBOUND' &&
      !input.customerName &&
      (input.channel === 'MESSENGER' || input.channel === 'INSTAGRAM')
    ) {
      try {
        const existing = await this.prisma.inboxConversation.findFirst({
          where: { tenantId, connectionId: input.connectionId, externalThreadId: input.externalThreadId },
          select: { customerName: true },
        });
        if (!existing?.customerName) {
          const connection = await this.prisma.inboxChannelConnection.findFirst({
            where: { id: input.connectionId, tenantId },
            select: { accessTokenEnc: true },
          });
          if (connection?.accessTokenEnc) {
            const name = await metaFetchCustomerName(
              await this.apps.getApps(),
              input.channel,
              input.externalThreadId,
              this.encryption.decrypt(connection.accessTokenEnc),
            );
            if (name) input = { ...input, customerName: name };
          }
        }
      } catch (error) {
        this.logger.warn(
          `Customer name fetch failed (${input.channel}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const metadata: Record<string, unknown> = { ...(input.metadata ?? {}) };
    if (input.providerTimestamp) {
      metadata.providerTimestamp = input.providerTimestamp.toISOString();
    }
    if (input.replyToExternalMessageId) {
      metadata.quoteExternalMessageId = input.replyToExternalMessageId;
    }
    // Ledger + conversation + message in ONE transaction. The old
    // sequence (ledger create, then upsert, then message create with
    // a catch-all "duplicate" return) lost messages three ways: a
    // crash after the ledger made every provider retry a "seen"
    // duplicate; ANY message-create error (not just unique) was
    // acked as a duplicate; and a duplicate externalMessageId still
    // incremented unread/preview before failing. Now only a unique
    // violation (P2002) is a duplicate, everything else throws so
    // the webhook answers 5xx and the provider retries, and a
    // pre-existing ledger row with no message (the old crash
    // window) is healed by storing the message now.
    let inbound: { id: string; conversationId: string; direction: string; senderUserId?: string | null } | null;
    const preview =
      richPreview({
        body: input.body,
        attachment: (metadata.attachment as InboxAttachment | undefined) ?? null,
      }) || input.body.slice(0, 200);
    const webhook = this.drizzleWebhook();
    try {
      inbound = webhook
        ? await webhook.repository.ingestInboundTx(webhook.tenantId, {
            channel: input.channel,
            connectionId: input.connectionId,
            externalThreadId: input.externalThreadId,
            externalMessageId: input.externalMessageId,
            body: input.body,
            customerName: input.customerName ?? null,
            customerPhone: input.customerPhone ?? null,
            providerEventId: input.providerEventId,
            metadata,
            replyToExternalMessageId: input.replyToExternalMessageId ?? null,
            direction,
            preview,
            providerTimestamp: input.providerTimestamp ?? null,
          })
        : await this.prisma.$transaction(async (tx) => {
        const seen = await tx.inboxWebhookEvent.findFirst({
          where: { tenantId, provider: input.channel, eventId: input.providerEventId },
        });
        if (seen) {
          const existing = await tx.inboxMessage.findFirst({
            where: { tenantId, externalMessageId: input.externalMessageId },
            select: { id: true },
          });
          if (existing) return null; // true duplicate delivery
          // Ledger without message: heal (fall through, no new ledger row).
        } else {
          await tx.inboxWebhookEvent.create({
            data: {
              tenantId,
              provider: input.channel,
              eventId: input.providerEventId,
              payload: { externalMessageId: input.externalMessageId } as never,
              processedAt: new Date(),
            },
          });
        }
        const conversation = await tx.inboxConversation.upsert({
          where: {
            tenantId_connectionId_externalThreadId: {
              tenantId,
              connectionId: input.connectionId,
              externalThreadId: input.externalThreadId,
            },
          },
          create: {
            tenantId,
            connectionId: input.connectionId,
            channel: input.channel,
            externalThreadId: input.externalThreadId,
            customerName: input.customerName ?? null,
            customerPhone: input.customerPhone ?? null,
            status: 'OPEN',
            unreadCount: direction === 'INBOUND' ? 1 : 0,
            lastMessageAt: new Date(),
            lastMessagePreview: preview.slice(0, 200),
          },
          update: {
            // An echoed outbound never reopens or unreads the thread.
            ...(direction === 'INBOUND'
              ? { status: 'OPEN', unreadCount: { increment: 1 } }
              : {}),
            lastMessageAt: new Date(),
            lastMessagePreview: preview.slice(0, 200),
            ...(input.customerName ? { customerName: input.customerName } : {}),
            ...(input.customerPhone ? { customerPhone: input.customerPhone } : {}),
          },
        });
        // Echo of our own send (Boss 2026-12-16 IG image duplicate):
        // the echo external id can differ from the send-response id,
        // so unique-id dedupe missed it and a second OUTBOUND row
        // persisted (ZAMMAM + Staff/Photo bubbles). Claim the recent
        // staff row instead: same conversation, same body/media
        // kind, minutes apart. Provider-app sends with no staff row
        // still record normally below.
        if (direction === 'OUTBOUND' && metadata.echo) {
          const anchor = input.providerTimestamp ?? new Date();
          const candidates = await tx.inboxMessage.findMany({
            where: {
              tenantId,
              conversationId: conversation.id,
              direction: 'OUTBOUND',
              status: { in: ['QUEUED', 'SENT', 'DELIVERED', 'READ'] },
              createdAt: { gte: new Date(anchor.getTime() - 15 * 60_000) },
            },
            orderBy: { createdAt: 'desc' },
            take: 10,
          });
          const kindOf = (m: Record<string, unknown>) => {
            const att = asRecord(asRecord(m.metadata).attachment);
            return att.kind === 'photo' ? 'image' : String(att.kind ?? '');
          };
          const echoKind = kindOf({ metadata });
          const norm = (body: string) =>
            ['[image]', '[video]', '[file]', 'Photo', ''].includes(body.trim())
              ? ''
              : body.trim();
          const match = candidates.find(
            (c) =>
              c.externalMessageId !== input.externalMessageId &&
              norm(c.body) === norm(input.body) &&
              kindOf(c as never) === echoKind &&
              (c.senderUserId ||
                asRecord(c.metadata).clientMessageId),
          );
          if (match) {
            return tx.inboxMessage.update({
              where: { id: match.id },
              data: {
                status: match.status === 'QUEUED' ? 'SENT' : match.status,
                externalMessageId:
                  match.externalMessageId ?? input.externalMessageId,
                metadata: {
                  ...asRecord(match.metadata),
                  echoExternalMessageId: input.externalMessageId,
                } as never,
              },
            });
          }
        }
        // Quote resolve by provider id (same tenant; snapshot copied
        // so the thread renders even if the target later expires).
        let quote: Record<string, unknown> = {};
        if (input.replyToExternalMessageId) {
          const target = await tx.inboxMessage.findFirst({
            where: {
              tenantId,
              conversationId: conversation.id,
              externalMessageId: input.replyToExternalMessageId,
            },
          });
          if (target) {
            quote = {
              replyToMessageId: target.id,
              quotedBody: target.body.slice(0, 2000),
              quotedDirection: target.direction,
              quotedSenderLabel:
                target.direction === 'INBOUND'
                  ? (conversation.customerName ?? input.customerName ?? 'Customer')
                  : 'Store',
            };
          }
        }
        return tx.inboxMessage.create({
          data: {
            tenantId,
            conversationId: conversation.id,
            direction,
            body: input.body,
            externalMessageId: input.externalMessageId,
            status: direction === 'INBOUND' ? 'RECEIVED' : 'SENT',
            ...quote,
            ...(Object.keys(metadata).length
              ? { metadata: metadata as never }
              : {}),
          },
        });
      });
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2002') return false;
      throw error;
    }
    if (!inbound) return false;
    this.events.publishMessage({ tenantId, channel: input.channel, message: await this.named(tenantId, inbound as never) });
    if (direction === 'INBOUND' && !input.skipAutoReply) {
      // Auto-reply failure must never fail the webhook: the inbound
      // is stored, a 5xx would only make the provider redeliver it.
      try {
        await this.maybeAutoReply({
          conversationId: inbound.conversationId,
          channel: input.channel,
          body: input.body,
          inboundMessageId: inbound.id,
        });
      } catch (error) {
        this.logger.warn(
          `Auto-reply failed for conversation ${inbound.conversationId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return true;
  }

  /**
   * Tenant auto-reply rules, executed inside ingest (no circular
   * InboxService dependency): enabled rule + channel match (null =
   * all) + keyword contains (case-insensitive; empty keyword list
   * never matches). One reply per inbound per rule (clientMessageId
   * dedupe) and a 1h per-rule-per-conversation cooldown read from
   * outbound metadata. The reply is a normal QUEUED outbound
   * (SENT on website) enqueued through the existing send path, so
   * window/feature gates in attemptSend apply unchanged.
   */
  async maybeAutoReply(input: {
    conversationId: string;
    channel: InboxChannel;
    body: string;
    inboundMessageId: string;
  }): Promise<boolean> {
    const tenantId = requireTenantId();
    const webhook = this.drizzleWebhook();
    if (webhook) {
      const result = await webhook.repository.autoReplyTx(webhook.tenantId, input);
      if (!result) return false;
      this.events.publishMessage({
        tenantId,
        channel: input.channel,
        message: await this.named(tenantId, result.message as never),
      });
      if (result.status === 'QUEUED') {
        await this.enqueueOutbound(tenantId, result.message.id);
      }
      return true;
    }
    const rules = await (this.prisma as any).inboxAutoReplyRule?.findMany({
      where: {
        tenantId,
        isEnabled: true,
        OR: [{ channel: null }, { channel: input.channel }],
      },
      orderBy: { createdAt: 'asc' },
    });
    if (!rules?.length) return false;
    const haystack = ` ${input.body.toLowerCase()} `;
    const rule = rules.find((r: any) =>
      (r.triggerKeywords ?? []).some(
        (k: string) => k.trim() && haystack.includes(k.trim().toLowerCase()),
      ),
    );
    if (!rule || !String(rule.replyBody ?? '').trim()) return false;
    const clientMessageId = `auto:${input.inboundMessageId}:${rule.id}`.slice(0, 100);
    const existing = await this.findByClientMessageId(input.conversationId, clientMessageId).catch(() => null);
    if (existing) return false;
    // Cooldown: same rule already replied in this conversation <1h ago.
    const recent = await this.prisma.inboxMessage.findFirst({
      where: {
        tenantId,
        conversationId: input.conversationId,
        direction: 'OUTBOUND',
        createdAt: { gt: new Date(Date.now() - 3600_000) },
        metadata: { path: ['autoReplyRuleId'], equals: rule.id },
      } as never,
      select: { id: true },
    }).catch(() => null);
    if (recent) return false;
    const status = input.channel === 'WEBSITE' ? 'SENT' : 'QUEUED';
    const message = await this.prisma.inboxMessage.create({
      data: {
        tenantId,
        conversationId: input.conversationId,
        direction: 'OUTBOUND',
        body: String(rule.replyBody),
        status,
        metadata: { clientMessageId, autoReplyRuleId: rule.id, autoReply: true } as never,
      },
    });
    await this.prisma.inboxConversation.update({
      where: { id: input.conversationId },
      data: {
        lastMessageAt: message.createdAt,
        lastMessagePreview: String(rule.replyBody).slice(0, 200),
      },
    });
    this.events.publishMessage({
      tenantId,
      channel: input.channel,
      message: await this.named(tenantId, message),
    });
    if (status === 'QUEUED') await this.enqueueOutbound(tenantId, message.id);
    return true;
  }

  /** Existing send path: Go queue for canary tenants, else BullMQ. */
  private async enqueueOutbound(tenantId: string, messageId: string): Promise<void> {
    if (this.sendEnqueue?.usesGoSender(tenantId)) {
      await this.sendEnqueue.enqueueGoSend({ tenantId, messageId });
    } else if (this.sendQueue) {
      await this.sendQueue.add(
        'send',
        { tenantId, messageId },
        {
          jobId: `inbox-send-${messageId}`,
          attempts: 5,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: 100,
          removeOnFail: 1000,
        },
      );
    } else {
      this.logger.warn(
        `Auto-reply ${messageId} left QUEUED: no send queue injected in this process`,
      );
    }
  }

  private async conversationByThread(connectionId: string, externalThreadId: string) {
    const tenantId = requireTenantId();
    if (!externalThreadId) return null;
    return this.prisma.inboxConversation.findFirst({
      where: { tenantId, connectionId, externalThreadId },
    });
  }

  /** Customer reaction webhook (Meta/IG/WA/TikTok). Empty emoji or
   * unreact action removes the customer's reaction row. */
  async ingestReaction(input: {
    channel: InboxChannel;
    connectionId: string;
    externalThreadId: string;
    targetExternalMessageId: string;
    emoji: string;
    actorKey: string;
  }): Promise<boolean> {
    const tenantId = requireTenantId();
    if (!input.targetExternalMessageId) return false;
    const webhook = this.drizzleWebhook();
    const message = webhook
      ? await webhook.repository.reactionTarget(
          webhook.tenantId,
          input.targetExternalMessageId,
        )
      : await this.prisma.inboxMessage.findFirst({
          where: { tenantId, externalMessageId: input.targetExternalMessageId },
        });
    if (!message) return false;
    await this.recordReaction({
      messageId: message.id,
      actorType: 'CUSTOMER',
      actorKey: input.actorKey || input.externalThreadId,
      emoji: input.emoji ?? '',
    });
    // Patch event the open thread actually applies (inbox.updated
    // alone left customer reactions invisible until reload).
    this.events.publish({
      type: 'inbox.reaction',
      tenantId,
      conversationId: message.conversationId,
      channel: input.channel,
      messageId: message.id,
      reactions: await this.messageReactions(tenantId, message.id),
    });
    return true;
  }

  /**
   * Customer read watermark / seen-mid: outbound messages up to the
   * watermark become READ and conversation.customerReadThroughAt
   * advances (monotonic). IG messaging_seen carries a mid instead of
   * a watermark — resolved through that message's createdAt.
   */
  async ingestReadWatermark(input: {
    channel: InboxChannel;
    connectionId: string;
    externalThreadId: string;
    watermark?: Date | null;
    seenExternalMessageId?: string | null;
  }): Promise<boolean> {
    const tenantId = requireTenantId();
    const webhook = this.drizzleWebhook();
    if (webhook) {
      const result = await webhook.repository.readWatermark(webhook.tenantId, input);
      if (!result) return false;
      this.events.publish({
        type: 'inbox.read',
        tenantId,
        conversationId: result.conversationId,
        channel: input.channel,
        actor: 'visitor',
        readThrough: result.through.toISOString(),
      });
      return true;
    }
    const conversation = await this.conversationByThread(
      input.connectionId,
      input.externalThreadId,
    );
    if (!conversation) return false;
    let through = input.watermark ?? null;
    if (!through && input.seenExternalMessageId) {
      const seen = await this.prisma.inboxMessage.findFirst({
        where: { tenantId, externalMessageId: input.seenExternalMessageId },
        select: { createdAt: true },
      });
      through = seen?.createdAt ?? null;
    }
    if (!through) through = new Date();
    const current = (conversation as any).customerReadThroughAt as Date | null;
    if (!current || through > current) {
      await (this.prisma.inboxConversation.update as any)({
        where: { id: conversation.id },
        data: { customerReadThroughAt: through },
      });
    }
    await this.prisma.inboxMessage.updateMany({
      where: {
        tenantId,
        conversationId: conversation.id,
        direction: 'OUTBOUND',
        status: { in: ['SENT', 'DELIVERED'] },
        createdAt: { lte: through },
      },
      data: { status: 'READ' },
    });
    this.events.publish({
      type: 'inbox.read',
      tenantId,
      conversationId: conversation.id,
      channel: input.channel,
      actor: 'visitor',
      readThrough: through.toISOString(),
    });
    return true;
  }

  /** Delivery watermark (Meta message_deliveries without mids). */
  async ingestDeliveryWatermark(input: {
    channel: InboxChannel;
    connectionId: string;
    externalThreadId: string;
    watermark: Date;
  }): Promise<boolean> {
    const tenantId = requireTenantId();
    const webhook = this.drizzleWebhook();
    if (webhook) {
      const result = await webhook.repository.deliveryWatermark(webhook.tenantId, input);
      if (!result) return false;
      this.events.publish({
        type: 'inbox.updated',
        tenantId,
        conversationId: result.conversationId,
        channel: input.channel,
      });
      return true;
    }
    const conversation = await this.conversationByThread(
      input.connectionId,
      input.externalThreadId,
    );
    if (!conversation) return false;
    await this.prisma.inboxMessage.updateMany({
      where: {
        tenantId,
        conversationId: conversation.id,
        direction: 'OUTBOUND',
        status: 'SENT',
        createdAt: { lte: input.watermark },
      },
      data: { status: 'DELIVERED' },
    });
    this.events.publish({
      type: 'inbox.updated',
      tenantId,
      conversationId: conversation.id,
      channel: input.channel,
    });
    return true;
  }

  /** Provider message edit / delete (Meta message_edits, WA edit/revoke). */
  async ingestMessageEdit(input: {
    channel: InboxChannel;
    externalMessageId: string;
    body?: string | null;
    deleted?: boolean;
  }): Promise<boolean> {
    const tenantId = requireTenantId();
    if (!input.externalMessageId) return false;
    const webhook = this.drizzleWebhook();
    if (webhook) {
      const updated = await webhook.repository.messageEdit(
        webhook.tenantId,
        input.externalMessageId,
        input,
      );
      if (!updated) return false;
      this.events.publishMessage({
        tenantId,
        channel: input.channel,
        message: await this.named(tenantId, updated as never),
      });
      return true;
    }
    const message = await this.prisma.inboxMessage.findFirst({
      where: { tenantId, externalMessageId: input.externalMessageId },
    });
    if (!message) return false;
    const now = new Date();
    const metadata = {
      ...asRecord(message.metadata),
      ...(input.deleted ? { deleted: true } : { edited: true }),
    };
    const updated = await (this.prisma.inboxMessage.update as any)({
      where: { id: message.id },
      data: input.deleted
        ? { deletedAt: now, body: '', metadata }
        : {
            ...(input.body != null ? { body: input.body } : {}),
            editedAt: now,
            metadata,
          },
    });
    this.events.publishMessage({
      tenantId,
      channel: input.channel,
      message: await this.named(tenantId, updated),
    });
    return true;
  }

  /**
   * Handover / standby / opt-in style provider events: no schema of
   * their own, recorded in the audit log with detail metadata so the
   * thread's history shows control changed hands.
   */
  async recordProviderEvent(input: {
    channel: InboxChannel;
    connectionId: string;
    externalThreadId: string;
    kind: string;
    detail?: Record<string, unknown>;
  }): Promise<void> {
    const tenantId = requireTenantId();
    const conversation = await this.conversationByThread(
      input.connectionId,
      input.externalThreadId,
    );
    await this.audit(
      tenantId,
      input.kind,
      input.channel,
      conversation?.id ?? null,
      undefined,
      { externalThreadId: input.externalThreadId, ...(input.detail ?? {}) },
    );
    if (conversation) {
      this.events.publish({
        type: 'inbox.updated',
        tenantId,
        conversationId: conversation.id,
        channel: input.channel,
      });
    }
  }

  /** Monotonic delivery/read status update by provider message id.
   * WhatsApp `played` (voice listened) maps to READ. */
  async ingestStatus(
    externalMessageId: string,
    status: 'SENT' | 'DELIVERED' | 'READ' | 'FAILED' | 'PLAYED',
    error?: string,
  ): Promise<void> {
    const tenantId = requireTenantId();
    if (!externalMessageId) return;
    const mapped = status === 'PLAYED' ? 'READ' : status;
    const rank: Record<string, number> = {
      QUEUED: 0, SENT: 1, DELIVERED: 2, READ: 3, FAILED: 4, RECEIVED: 0, RECORDED: 0,
    };
    // Atomic rank guard in the UPDATE itself: the old
    // read-check-update let a concurrent DELIVERED overwrite a READ
    // that landed between the read and the write. Current statuses
    // that may move to `status` are those ranked <= it, plus FAILED
    // (a failed row may still be superseded, as before).
    const allowedFrom = Object.keys(rank).filter(
      (s) => rank[s] <= rank[mapped] || s === 'FAILED',
    );
    const webhook = this.drizzleWebhook();
    if (webhook) {
      const updated = await webhook.repository.applyStatusRank(
        webhook.tenantId,
        externalMessageId,
        mapped,
        allowedFrom,
        error,
      );
      if (!updated) return; // unknown id or stale status
      this.events.publishMessage({
        tenantId,
        message: await this.named(tenantId, updated as never),
      });
      return;
    }
    const { count } = await this.prisma.inboxMessage.updateMany({
      where: { tenantId, externalMessageId, status: { in: allowedFrom } },
      data: { status: mapped, ...(error ? { lastError: error } : {}) },
    });
    if (count === 0) return; // unknown id or stale status
    const updated = await this.prisma.inboxMessage.findFirst({
      where: { tenantId, externalMessageId },
    });
    if (updated) {
      this.events.publishMessage({ tenantId, message: await this.named(tenantId, updated) });
    }
  }

  // ── Website live chat (public visitor) ─────────────────────────────

  async websiteStatus() {
    const tenantId = requireTenantId();
    return { enabled: await this.websiteChatEnabled(tenantId) };
  }

  private async ensureWebsiteConnection(tenantId: string) {
    if (!(await this.websiteChatEnabled(tenantId))) {
      throw new ForbiddenException('Website live chat is not available for this store');
    }
    const thread = this.drizzleThreadFor(tenantId);
    if (thread) {
      return thread.repository.ensureWebsiteConnection(thread.tenantId);
    }
    return this.prisma.inboxChannelConnection.upsert({
      where: {
        tenantId_channel_externalAccountId: {
          tenantId,
          channel: 'WEBSITE',
          externalAccountId: 'website',
        },
      },
      create: {
        tenantId,
        channel: 'WEBSITE',
        externalAccountId: 'website',
        status: 'CONNECTED',
        displayName: 'Website chat',
        connectedAt: new Date(),
      },
      update: {},
    });
  }

  async startVisitorConversation(input: { name?: string; phone?: string }) {
    const tenantId = requireTenantId();
    // Conversational start: phone is the only mandatory identity step.
    // Normalize to the same +880 form orders/customers use so identity
    // and order-history matching stay exact; name remains optional.
    const customerPhone = normalizePhone(input.phone ?? '');
    if (!customerPhone || !/^\+8801[3-9]\d{8}$/.test(customerPhone)) {
      throw new BadRequestException(
        'A valid Bangladeshi mobile number is required',
      );
    }
    const connection = await this.ensureWebsiteConnection(tenantId);
    // Boss 2026-12-07: if this phone is already known to the tenant,
    // never ask for the name again — greet with the known name and go
    // straight to chat. Privacy: a phone number alone is not proof of
    // identity, so the lookup returns ONLY a greeting name (first
    // name); no address, email, or order details ever leave here.
    const known = await this.lookupKnownVisitor(tenantId, customerPhone);
    const customerName =
      input.name?.trim().slice(0, 120) || known?.name || null;
    const visitorId = randomUUID();
    const thread = this.drizzleThreadFor(tenantId);
    const conversation = thread
      ? await thread.repository.createVisitorConversation(thread.tenantId, {
          connectionId: connection.id,
          externalThreadId: visitorId,
          customerId: known?.customerId ?? null,
          customerName,
          customerPhone,
        })
      : await this.prisma.inboxConversation.create({
          data: {
            tenantId,
            connectionId: connection.id,
            channel: 'WEBSITE',
            externalThreadId: visitorId,
            customerId: known?.customerId ?? null,
            customerName,
            customerPhone,
            status: 'OPEN',
          },
        });
    return {
      conversationId: conversation.id,
      visitorToken: signVisitorToken(tenantId, conversation.id, visitorId),
      // First name only — enough for a welcome-back greeting, nothing more.
      knownName: known ? known.name.split(/\s+/)[0] : null,
    };
  }

  /**
   * Tenant-scoped identity lookup by normalized phone across customer
   * profiles (primary + linked phones), prior inbox conversations,
   * and order identity snapshots. Selects name/id only — sensitive
   * fields (address, email, order contents) are never read here.
   */
  private async lookupKnownVisitor(
    tenantId: string,
    customerPhone: string,
  ): Promise<{ name: string; customerId: string | null } | null> {
    // Match legacy stored forms too; all are the same BD mobile.
    const variants = phoneVariants(customerPhone);
    const clean = (value?: string | null) =>
      value?.trim().replace(/\s+/g, ' ').slice(0, 120) || null;

    const drizzle = this.drizzleReadFor(tenantId);
    let linked: { id: string; name: string } | null;
    let profile: { id: string; name: string } | null;
    let prior: { customerName: string | null; customerId: string | null } | null;
    let order: {
      customerId: string | null;
      customerFirstName: string | null;
      customerLastName: string | null;
      guestName: string | null;
    } | null;
    if (drizzle) {
      ({ linked, profile, prior, order } =
        await drizzle.repository.knownVisitorRows(tenantId, variants));
    } else {
      const linkedRow = await this.prisma.customerPhone.findFirst({
        where: { tenantId, phone: { in: variants } },
        select: { customerProfile: { select: { id: true, name: true } } },
      });
      linked = linkedRow?.customerProfile ?? null;
      profile = await this.prisma.customerProfile.findFirst({
        where: { tenantId, phone: { in: variants } },
        select: { id: true, name: true },
      });
      prior = await this.prisma.inboxConversation.findFirst({
        where: {
          tenantId,
          customerPhone: { in: variants },
          customerName: { not: null },
        },
        orderBy: { updatedAt: 'desc' },
        select: { customerName: true, customerId: true },
      });
      order = await this.prisma.order.findFirst({
        where: {
          tenantId,
          OR: [
            { customerPhone: { in: variants } },
            { guestPhone: { in: variants } },
            { secondaryPhone: { in: variants } },
          ],
        },
        orderBy: { createdAt: 'desc' },
        select: {
          customerId: true,
          customerFirstName: true,
          customerLastName: true,
          guestName: true,
        },
      });
    }
    const linkedName = clean(linked?.name);
    if (linkedName) {
      return { name: linkedName, customerId: linked!.id };
    }
    const profileName = clean(profile?.name);
    if (profileName) return { name: profileName, customerId: profile!.id };
    const priorName = clean(prior?.customerName);
    if (priorName) {
      return { name: priorName, customerId: prior?.customerId ?? null };
    }
    const orderName = clean(
      [order?.customerFirstName, order?.customerLastName]
        .filter(Boolean)
        .join(' ') || order?.guestName,
    );
    if (orderName) {
      return { name: orderName, customerId: order?.customerId ?? null };
    }
    return null;
  }

  /** Optional conversational name step; never blocks chatting. */
  async updateVisitorProfile(
    conversationId: string,
    token: string,
    input: { name?: string },
  ) {
    const conversation = await this.visitorConversation(conversationId, token);
    const customerName = input.name?.trim().slice(0, 120) || null;
    if (!customerName) return { ok: true, customerName: conversation.customerName ?? null };
    const thread = this.drizzleThread();
    if (thread) {
      const name = await thread.repository.updateCustomerName(
        thread.tenantId,
        conversation.id,
        customerName,
      );
      return { ok: true, customerName: name ?? customerName };
    }
    const updated = await this.prisma.inboxConversation.update({
      where: { id: conversation.id },
      data: { customerName },
    });
    return { ok: true, customerName: updated.customerName ?? customerName };
  }

  private async visitorConversation(conversationId: string, token: string) {
    const tenantId = requireTenantId();
    const payload = verifyVisitorToken(token ?? '');
    if (
      !payload ||
      payload.tenantId !== tenantId ||
      payload.conversationId !== conversationId
    ) {
      throw new UnauthorizedException('Invalid visitor token');
    }
    const thread = this.drizzleThreadFor(tenantId);
    const conversation = thread
      ? await thread.repository.conversationScalar(
          thread.tenantId,
          conversationId,
          'WEBSITE',
        )
      : await this.prisma.inboxConversation.findFirst({
          where: { tenantId, id: conversationId, channel: 'WEBSITE' },
        });
    if (!conversation) throw new NotFoundException('Conversation not found');
    return conversation;
  }

  async visitorSend(
    conversationId: string,
    token: string,
    bodyRaw: string,
    clientMessageIdRaw?: string,
    opts?: { replyToMessageId?: string; attachment?: unknown },
  ) {
    const tenantId = requireTenantId();
    const body = bodyRaw?.trim() ?? '';
    const attachment = parseAttachment(opts?.attachment);
    if (!body && !attachment) throw new BadRequestException('body must not be empty');
    if (body.length > 4000) throw new BadRequestException('Message too long');
    const conversation = await this.visitorConversation(conversationId, token);
    return this.createVisitorMessage(conversation, body, clientMessageIdRaw, {
      replyToMessageId: opts?.replyToMessageId,
      attachment,
    });
  }

  /** Socket path: ticket already proved tenant+conversation ownership. */
  async visitorSendByTicket(
    conversationId: string,
    bodyRaw: string,
    clientMessageIdRaw?: string,
    opts?: { replyToMessageId?: string; attachment?: unknown },
  ) {
    const tenantId = requireTenantId();
    const body = bodyRaw?.trim() ?? '';
    const attachment = parseAttachment(opts?.attachment);
    if (!body && !attachment) throw new BadRequestException('body must not be empty');
    if (body.length > 4000) throw new BadRequestException('Message too long');
    const residue = this.drizzleResidue();
    const conversation = residue
      ? await residue.repository.conversationGuard(
          residue.tenantId,
          conversationId,
          'WEBSITE',
        )
      : await this.prisma.inboxConversation.findFirst({
          where: { tenantId, id: conversationId, channel: 'WEBSITE' },
        });
    if (!conversation) throw new NotFoundException('Conversation not found');
    return this.createVisitorMessage(conversation, body, clientMessageIdRaw, {
      replyToMessageId: opts?.replyToMessageId,
      attachment,
    });
  }

  /** Visitor reaction on any visible message in their own thread.
   * Empty emoji removes it. One reaction per visitor per message
   * (actorKey 'customer:visitor'); reacting again replaces it. */
  async visitorReact(
    conversationId: string,
    token: string,
    messageId: string,
    emojiRaw: string,
  ) {
    const tenantId = requireTenantId();
    const emoji = (emojiRaw ?? '').trim();
    if (emoji && (emoji.length > 32 || /\s/.test(emoji))) {
      throw new BadRequestException('emoji must be a single emoji');
    }
    const conversation = await this.visitorConversation(conversationId, token);
    const thread = this.drizzleThreadFor(tenantId);
    const message = thread
      ? await thread.repository.visitorReactTarget(
          thread.tenantId,
          conversation.id,
          messageId,
        )
      : await this.prisma.inboxMessage.findFirst({
          where: {
            tenantId,
            conversationId: conversation.id,
            id: messageId,
            direction: { in: ['INBOUND', 'OUTBOUND'] },
          },
        });
    if (!message) throw new NotFoundException('Message not found');
    if ((message as { deletedAt?: Date | null }).deletedAt) {
      throw new BadRequestException('Cannot react to a deleted message');
    }
    const actorKey = 'customer:visitor';
    await this.recordReaction({
      messageId: message.id,
      actorType: 'CUSTOMER',
      actorKey,
      emoji,
    });
    const reactions = await this.messageReactions(tenantId, message.id);
    this.events.publish({
      type: 'inbox.reaction',
      tenantId,
      conversationId: conversation.id,
      channel: 'WEBSITE',
      actor: 'visitor',
      messageId: message.id,
      reaction: {
        emoji,
        actorType: 'CUSTOMER',
        actorKey,
        actorUserId: null,
        removed: !emoji,
      },
      reactions,
    });
    return { messageId: message.id, emoji: emoji || null, reactions };
  }

  /** Visitor edits their own (INBOUND) message. Website only — this
   * path is website by construction (visitor token + WEBSITE row). */
  async visitorEdit(
    conversationId: string,
    token: string,
    messageId: string,
    bodyRaw: string,
  ) {
    const tenantId = requireTenantId();
    const body = bodyRaw?.trim() ?? '';
    if (!body) throw new BadRequestException('body must not be empty');
    if (body.length > 4000) throw new BadRequestException('Message too long');
    const conversation = await this.visitorConversation(conversationId, token);
    const message = await this.visitorOwnMessage(
      tenantId,
      conversation.id,
      messageId,
    );
    if ((message as { deletedAt?: Date | null }).deletedAt) {
      throw new BadRequestException('Deleted messages cannot be edited');
    }
    const thread = this.drizzleThreadFor(tenantId);
    const updated = thread
      ? await thread.repository.mutateMessage(thread.tenantId, {
          conversationId: conversation.id,
          messageId: message.id,
          kind: 'edit',
          body,
          preview: body,
          authorGuard: { kind: 'visitor' },
        })
      : await (this.prisma.inboxMessage.update as any)({
          where: { id: message.id },
          data: { body, editedAt: new Date() },
        });
    if (!thread) {
      await this.refreshVisitorPreviewIfLatest(
        tenantId,
        conversation.id,
        message.id,
        body,
      );
    }
    return this.publishVisitorMessageUpdated(tenantId, updated);
  }

  /** Visitor soft-deletes their own message: body cleared, row kept
   * as a tombstone so quotes/reactions keep their anchor. */
  async visitorDelete(conversationId: string, token: string, messageId: string) {
    const tenantId = requireTenantId();
    const conversation = await this.visitorConversation(conversationId, token);
    const message = await this.visitorOwnMessage(
      tenantId,
      conversation.id,
      messageId,
    );
    if ((message as { deletedAt?: Date | null }).deletedAt) {
      return {
        messageId: message.id,
        body: '',
        deletedAt: (message as { deletedAt: Date }).deletedAt.toISOString(),
      };
    }
    const thread = this.drizzleThreadFor(tenantId);
    const updated = thread
      ? await thread.repository.mutateMessage(thread.tenantId, {
          conversationId: conversation.id,
          messageId: message.id,
          kind: 'delete',
          body: '',
          preview: 'Message deleted',
          authorGuard: { kind: 'visitor' },
        })
      : await (this.prisma.inboxMessage.update as any)({
          where: { id: message.id },
          data: { body: '', deletedAt: new Date() },
        });
    if (!thread) {
      await this.refreshVisitorPreviewIfLatest(
        tenantId,
        conversation.id,
        message.id,
        'Message deleted',
      );
    }
    return this.publishVisitorMessageUpdated(tenantId, updated);
  }

  private async visitorOwnMessage(
    tenantId: string,
    conversationId: string,
    messageId: string,
  ) {
    const drizzle = this.drizzleReadFor(tenantId);
    const message = drizzle
      ? await drizzle.repository.messageRow(tenantId, conversationId, messageId)
      : await this.prisma.inboxMessage.findFirst({
          where: { tenantId, conversationId, id: messageId },
        });
    if (!message || message.direction === 'INTERNAL_NOTE') {
      throw new NotFoundException('Message not found');
    }
    if (message.direction !== 'INBOUND') {
      throw new ForbiddenException('Only your own messages can be changed');
    }
    return message;
  }

  private async messageReactions(tenantId: string, messageId: string) {
    const drizzle = this.drizzleReadFor(tenantId);
    if (drizzle) {
      return drizzle.repository.messageReactions(tenantId, messageId);
    }
    const model = (this.prisma as any).inboxMessageReaction;
    if (!model?.findMany) return [];
    return model.findMany({
      where: { tenantId, messageId },
      orderBy: { createdAt: 'asc' },
      select: {
        messageId: true,
        emoji: true,
        actorType: true,
        actorKey: true,
        actorUserId: true,
      },
    });
  }

  private async refreshVisitorPreviewIfLatest(
    tenantId: string,
    conversationId: string,
    messageId: string,
    preview: string,
  ): Promise<void> {
    const latest = await this.prisma.inboxMessage.findFirst({
      where: { tenantId, conversationId, direction: { not: 'INTERNAL_NOTE' } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true },
    });
    if (latest?.id === messageId) {
      await this.prisma.inboxConversation.update({
        where: { id: conversationId },
        data: { lastMessagePreview: preview.slice(0, 200) },
      });
    }
  }

  private async publishVisitorMessageUpdated(
    tenantId: string,
    row: { id: string; conversationId: string; direction: string },
  ) {
    const named = await this.named(tenantId, row);
    const reactions = await this.messageReactions(tenantId, row.id);
    const wire = realtimeMessage({ ...named, reactions } as never);
    this.events.publish({
      type: 'inbox.message-updated',
      tenantId,
      conversationId: row.conversationId,
      channel: 'WEBSITE',
      actor: 'visitor',
      messageId: row.id,
      message: wire,
    });
    this.events.publish({
      type: 'inbox.updated',
      tenantId,
      conversationId: row.conversationId,
      channel: 'WEBSITE',
    });
    return wire;
  }

  private async createVisitorMessage(
    conversation: { id: string },
    body: string,
    clientMessageIdRaw?: string,
    opts?: { replyToMessageId?: string; attachment?: InboxAttachment | null },
  ) {
    const tenantId = requireTenantId();
    if (!(await this.websiteChatEnabled(tenantId))) {
      throw new ForbiddenException('Website live chat is not available for this store');
    }
    const clientMessageId = this.cleanClientMessageId(clientMessageIdRaw);
    if (clientMessageId) {
      const existing = await this.findByClientMessageId(conversation.id, clientMessageId);
      if (existing) return existing;
    }
    const residue = this.drizzleResidue();
    const quote = residue
      ? await residue.repository.resolveQuote(residue.tenantId, {
          conversationId: conversation.id,
          replyToMessageId: opts?.replyToMessageId,
          publicMessage: true,
        })
      : await resolveQuote(this.prisma as never, {
          tenantId,
          conversationId: conversation.id,
          replyToMessageId: opts?.replyToMessageId,
          publicMessage: true,
        });
    const metadata = contentMetadata({
      clientMessageId,
      attachment: opts?.attachment ?? null,
    });
    const message = await this.prisma.inboxMessage.create({
      data: {
        tenantId,
        conversationId: conversation.id,
        direction: 'INBOUND',
        body,
        status: 'RECEIVED',
        ...quote,
        ...(metadata ? { metadata: metadata as never } : {}),
      },
    });
    await this.prisma.inboxConversation.update({
      where: { id: conversation.id },
      data: {
        status: 'OPEN',
        unreadCount: { increment: 1 },
        lastMessageAt: message.createdAt,
        lastMessagePreview: richPreview({ body, attachment: opts?.attachment ?? null }),
      },
    });
    this.events.publishMessage({ tenantId, channel: 'WEBSITE', message: await this.named(tenantId, message) });
    try {
      await this.maybeAutoReply({
        conversationId: conversation.id,
        channel: 'WEBSITE',
        body,
        inboundMessageId: message.id,
      });
    } catch (error) {
      this.logger.warn(
        `Website auto-reply failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return message;
  }

  /**
   * Visitor media upload (image / short video / voice) for website chat.
   * Token-bound to one conversation; strict allow-list + MIME +
   * magic-bytes + per-kind size/duration caps (see chat-media.ts);
   * images are re-encoded with metadata stripped; uploads are rate
   * limited per conversation and per tenant. The returned attachment
   * carries the Media row id so readers can render an expired
   * placeholder if the file is later deleted.
   */
  async visitorUpload(
    conversationId: string,
    token: string,
    file: {
      buffer: Buffer;
      mimetype: string;
      filename: string;
      size: number;
      durationSeconds?: number | null;
    },
  ): Promise<InboxAttachment> {
    const tenantId = requireTenantId();
    await this.visitorConversation(conversationId, token);
    if (!(await this.websiteChatEnabled(tenantId))) {
      throw new ForbiddenException('Website live chat is not available for this store');
    }
    return this.storeChatMedia(tenantId, conversationId, file, `visitor:${conversationId}`);
  }

  /**
   * Staff media upload from the admin inbox composer. Same guardrails
   * as the visitor path — one policy for both sides of the thread.
   */
  async staffUpload(
    conversationId: string,
    file: {
      buffer: Buffer;
      mimetype: string;
      filename: string;
      size: number;
      durationSeconds?: number | null;
    },
    uploadedBy?: string,
  ): Promise<InboxAttachment> {
    const tenantId = requireTenantId();
    const residue = this.drizzleResidue();
    const conversation = residue
      ? await residue.repository.conversationGuard(
          residue.tenantId,
          conversationId,
        )
      : await this.prisma.inboxConversation.findFirst({
          where: { tenantId, id: conversationId },
          select: { id: true, channel: true },
        });
    if (!conversation) throw new NotFoundException('Conversation not found');
    if (conversation.channel === 'WEBSITE' && !(await this.websiteChatEnabled(tenantId))) {
      throw new ForbiddenException('Website live chat is not available for this store');
    }
    return this.storeChatMedia(
      tenantId,
      conversationId,
      file,
      uploadedBy ? `staff:${uploadedBy}` : 'staff',
    );
  }

  private async storeChatMedia(
    tenantId: string,
    conversationId: string,
    file: {
      buffer: Buffer;
      mimetype: string;
      filename: string;
      size: number;
      durationSeconds?: number | null;
    },
    uploadedBy: string,
  ): Promise<InboxAttachment> {
    if (!this.media) throw new BadRequestException('Media upload is unavailable');
    const kind = validateChatMediaFile({
      buffer: file.buffer,
      mimetype: file.mimetype,
      size: file.size,
      durationSeconds: file.durationSeconds ?? null,
    });
    await checkChatMediaUploadRate({
      counter: (this.rateCounter as never) ?? null,
      tenantId,
      conversationId,
    });
    let buffer = file.buffer;
    let size = file.size;
    let mimetype = file.mimetype;
    let filename = file.filename;
    let durationSeconds =
      file.durationSeconds != null && Number.isFinite(file.durationSeconds)
        ? Math.floor(file.durationSeconds)
        : null;
    if (
      kind === 'voice' &&
      (await resolveVoiceTranscode(file.buffer, file.mimetype))
    ) {
      // Chrome records WebM only and Messenger/Instagram/WhatsApp all
      // reject it (OGG/WAV/MP3 each fail one channel too). Android
      // Chrome is sneakier: it records Opus inside an MP4 container
      // (`audio/mp4;codecs=opus`) that LOOKS universal — Instagram
      // rejected it live "(#100) This attachment format is not
      // supported" (Boss 2026-12-17). resolveVoiceTranscode probes
      // the actual codec: passthrough only for proven AAC, every
      // other codec (and every probe failure) transcodes to
      // AAC-LC M4A — accepted by every channel incl. website chat —
      // before storage, so the stored attachment is sendable as-is.
      // Failure fails the upload clear: storing the original would
      // only fail later at the provider (never fake success).
      try {
        const transcoded = await transcodeVoiceToM4a(file.buffer, {
          maxBytes: CHAT_VOICE_MAX_BYTES,
        });
        buffer = transcoded.buffer;
        size = buffer.length;
        mimetype = transcoded.mimetype;
        filename = filename.replace(/\.[^.]+$/, '') + `.${transcoded.extension}`;
        if (transcoded.durationSeconds != null) {
          durationSeconds = transcoded.durationSeconds;
        }
      } catch (error) {
        const detail =
          error instanceof VoiceTranscodeError
            ? `${error.failure}: ${error.message}`
            : error instanceof Error
              ? error.message
              : String(error);
        this.logger.warn(
          `Voice transcode failed for conversation ${conversationId} (${file.mimetype}): ${detail}`,
        );
        throw new BadRequestException(
          'This voice message could not be converted to a format Messenger, Instagram and WhatsApp accept, so it was not sent. Please try again, or type the message instead.',
        );
      }
    } else if (kind === 'voice') {
      // Proven-AAC passthrough: store the bare container mime, never
      // a leftover `;codecs=…` parameter — the stored mime becomes
      // the Content-Type Meta fetches, and it must say plainly
      // audio/mp4 (or x-m4a/aac) for the AAC bytes it serves.
      mimetype = mimetype.split(';')[0].trim().toLowerCase() || mimetype;
    }
    if (kind === 'image') {
      const sanitized = await sanitizeChatImage(file.buffer, file.mimetype);
      if (sanitized.sanitized) {
        buffer = sanitized.buffer;
        size = buffer.length;
        if (sanitized.mimetype !== file.mimetype) {
          // WebP/AVIF/GIF -> JPEG conversion: stored name/type must
          // match the bytes or Meta rejects the fetch by type.
          mimetype = sanitized.mimetype;
          filename = filename.replace(/\.[^.]+$/, '') + '.jpg';
        }
      } else {
        this.logger.warn(
          `Chat image for conversation ${conversationId} stored without re-encode (sharp unavailable/failed); bytes were still allow-list + magic-byte validated`,
        );
      }
    }
    const stored = await this.media.ingestFromMulter(
      { buffer, mimetype, size, originalname: filename },
      // Chat attachments live under the tenant's `inbox` category folder
      // (tenants/<tenantId>/inbox/…) so the Media Library can browse them.
      { uploadedBy, folder: 'inbox' },
    );
    return {
      kind,
      url: stored.url,
      mimeType: stored.mimeType,
      sizeBytes: stored.size,
      durationSeconds,
      name: stored.filename,
      mediaId: stored.id,
      status: 'ok',
    };
  }

  /**
   * Stamp expired/deleted state onto wire attachments. A message whose
   * Media row is gone renders the 'expired' placeholder in admin +
   * widget instead of a broken image/audio link. Batch: one Media
   * lookup per page, never one per message.
   */
  async stampAttachmentStatus<T extends { metadata?: unknown }>(
    tenantId: string,
    rows: T[],
  ): Promise<T[]> {
    const withAttachment = rows.filter((row) => {
      const meta =
        row.metadata && typeof row.metadata === 'object'
          ? (row.metadata as Record<string, unknown>)
          : {};
      const att = meta.attachment as { mediaId?: unknown; status?: unknown } | undefined;
      return typeof att?.mediaId === 'string' && !!att.mediaId && att.status !== 'blocked';
    });
    if (!withAttachment.length) return rows;
    const ids = [...new Set(withAttachment.map((row) => {
      const meta = row.metadata as Record<string, unknown>;
      return String((meta.attachment as { mediaId: string }).mediaId);
    }))];
    let existing: { id: string }[] = [];
    try {
      const drizzle = this.drizzleRead();
      existing = drizzle
        ? await drizzle.repository.existingMediaIds(tenantId, ids)
        : await (this.prisma as any).media.findMany({
            where: { tenantId, id: { in: ids } },
            select: { id: true },
          });
    } catch (err) {
      // Availability is best-effort: a lookup failure must never hide
      // the thread. Log and leave attachments as-is.
      this.logger.warn(
        `Attachment availability lookup failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return rows;
    }
    const existingIds = new Set(existing.map((m) => m.id));
    return rows.map((row) => {
      const meta =
        row.metadata && typeof row.metadata === 'object'
          ? (row.metadata as Record<string, unknown>)
          : null;
      if (!meta || typeof meta.attachment !== 'object' || !meta.attachment) return row;
      const stamped = withAttachmentStatus(
        meta.attachment as InboxAttachment,
        existingIds,
      );
      if (stamped === meta.attachment) return row;
      return { ...row, metadata: { ...meta, attachment: stamped } };
    });
  }

  /**
   * Order right from a catalog message in chat. Items are validated
   * against the catalog snapshot on the quoted message and re-priced
   * from the server catalog — client prices are never trusted. The
   * order flows into EcoMate orders (COD, website channel) with the
   * conversation + customer linked, and an order message is posted
   * back into the thread so both sides see it instantly.
   */
  async visitorCatalogOrder(
    conversationId: string,
    token: string,
    input: {
      messageId?: string;
      items?: Array<{ productId?: string; variantId?: string | null; quantity?: number }>;
      address?: string;
      clientOrderId?: string;
    },
  ) {
    const tenantId = requireTenantId();
    const conversation = await this.visitorConversation(conversationId, token);
    if (!(await this.websiteChatEnabled(tenantId))) {
      throw new ForbiddenException('Website live chat is not available for this store');
    }
    if (!this.orders) throw new BadRequestException('Ordering is unavailable');
    const messageId = input.messageId?.trim();
    if (!messageId) throw new BadRequestException('messageId is required');
    const catalogMessage = await this.prisma.inboxMessage.findFirst({
      where: { tenantId, conversationId, id: messageId },
    });
    if (!catalogMessage) throw new NotFoundException('Catalog message not found');
    const catalog = asRecord(catalogMessage.metadata).catalog as
      | { products?: Array<Record<string, unknown>> }
      | undefined;
    const snapshot = Array.isArray(catalog?.products) ? catalog!.products : [];
    if (!snapshot.length) throw new BadRequestException('That message has no catalog');
    const rawItems = Array.isArray(input.items) ? input.items : [];
    if (!rawItems.length || rawItems.length > 20) {
      throw new BadRequestException('Pick 1–20 items to order');
    }
    // Idempotency: same clientOrderId on the same conversation returns
    // the original order instead of creating a duplicate.
    const clientOrderId = input.clientOrderId?.trim().slice(0, 100);
    if (clientOrderId) {
      const prior = await this.prisma.order.findFirst({
        where: {
          tenantId,
          officeNotes: { contains: `catalog-order:${clientOrderId}` },
        } as never,
        select: { id: true, displayId: true, total: true },
      });
      if (prior) {
        return {
          orderId: prior.id,
          displayId: prior.displayId,
          total: Number(prior.total),
          duplicate: true,
        };
      }
    }
    const byProduct = new Map(snapshot.map((p) => [String(p.productId), p]));
    const items: Array<{ productId: string; variantId?: string; quantity: number; price: number }> = [];
    for (const raw of rawItems) {
      const productId = String(raw.productId ?? '').trim();
      const snap = byProduct.get(productId);
      if (!snap) throw new BadRequestException('A selected product is not in this catalog');
      const quantity = Math.floor(Number(raw.quantity) || 0);
      if (quantity < 1 || quantity > 999) throw new BadRequestException('Quantity must be 1–999');
      const variantId = raw.variantId ? String(raw.variantId).trim() : null;
      let price = Number(snap.price);
      let variantName: string | null = null;
      if (variantId) {
        const variants = Array.isArray(snap.variants) ? snap.variants : [];
        const match = variants.find((v) => String(asRecord(v).variantId) === variantId);
        if (!match) throw new BadRequestException('A selected variant is not in this catalog');
        price = Number(asRecord(match).price);
        variantName = typeof asRecord(match).variantName === 'string'
          ? String(asRecord(match).variantName)
          : null;
      }
      if (!Number.isFinite(price) || price < 0) throw new BadRequestException('Invalid product price');
      items.push({
        productId,
        ...(variantId ? { variantId } : {}),
        quantity,
        price,
      });
      void variantName;
    }
    // Server-side stock/price truth: re-check the live catalog rows.
    const live = await this.prisma.product.findMany({
      where: { tenantId, id: { in: items.map((i) => i.productId) }, isActive: true },
      select: { id: true, salePrice: true, basePrice: true, effectivePrice: true },
    });
    const liveById = new Map(live.map((p) => [p.id, p]));
    for (const item of items) {
      const row = liveById.get(item.productId);
      if (!row) throw new BadRequestException('A selected product is no longer available');
      if (item.variantId) {
        const v = await this.prisma.productVariant.findFirst({
          where: { tenantId, id: item.variantId, productId: item.productId, isActive: true },
          select: { salePrice: true, price: true },
        });
        if (!v) throw new BadRequestException('A selected variant is no longer available');
        item.price = Number(v.salePrice ?? v.price ?? item.price);
      } else {
        item.price = Number(row.salePrice ?? row.effectivePrice ?? row.basePrice ?? item.price);
      }
    }
    const total = items.reduce((sum, i) => sum + i.price * i.quantity, 0);
    const address = input.address?.trim().slice(0, 500) || undefined;
    const order = await this.orders.create(
      {
        items,
        shippingCharge: 0,
        discount: 0,
        discountType: 'flat',
        channel: 'WEBSITE',
        guestName: conversation.customerName ?? undefined,
        guestPhone: conversation.customerPhone ?? undefined,
        ...(conversation.customerId ? { customerId: conversation.customerId } : {}),
        ...(address ? { shippingAddress: { address } } : {}),
        paymentOptionType: 'CASH_ON_DELIVERY',
        officeNotes: [
          `Created from catalog in Unified Inbox chat (conversation ${conversationId})`,
          ...(clientOrderId ? [`catalog-order:${clientOrderId}`] : []),
        ].join(' · '),
      } as never,
      undefined,
      undefined,
      undefined,
      { skipGuestCheckoutValidation: true },
    );
    const orderTotal = Number((order as { total?: unknown }).total ?? total);
    const displayId = (order as { displayId?: string | null }).displayId ?? null;
    const orderMessage = await this.prisma.inboxMessage.create({
      data: {
        tenantId,
        conversationId,
        direction: 'INBOUND',
        body: `Order ${displayId ?? ''} placed · ৳${orderTotal.toLocaleString()}`,
        status: 'RECEIVED',
        metadata: {
          catalogOrder: { orderId: order.id, displayId, total: orderTotal },
        } as never,
      },
    });
    await this.prisma.inboxConversation.update({
      where: { id: conversationId },
      data: {
        status: 'OPEN',
        unreadCount: { increment: 1 },
        lastMessageAt: orderMessage.createdAt,
        lastMessagePreview: `Order ${displayId ?? ''} placed`,
      },
    });
    this.events.publishMessage({ tenantId, channel: 'WEBSITE', message: await this.named(tenantId, orderMessage) });
    return { orderId: order.id, displayId, total: orderTotal, duplicate: false };
  }

  cleanClientMessageId(raw?: string): string | undefined {
    const value = raw?.trim();
    if (!value) return undefined;
    if (!/^[A-Za-z0-9._:-]{8,100}$/.test(value)) {
      throw new BadRequestException('Invalid clientMessageId');
    }
    return value;
  }

  async findByClientMessageId(conversationId: string, clientMessageId: string) {
    const tenantId = requireTenantId();
    // Packet38-D heal lookup rides the claim closure when ON.
    const claim = this.drizzleClaim();
    if (claim) {
      return claim.repository.findByClientMessageId(
        claim.tenantId,
        conversationId,
        clientMessageId,
      );
    }
    return this.prisma.inboxMessage.findFirst({
      where: {
        tenantId,
        conversationId,
        metadata: { path: ['clientMessageId'], equals: clientMessageId },
      } as never,
    });
  }

  /** Mint a 60s socket ticket after full visitor-token verification. */
  async visitorRealtimeTicket(conversationId: string, token: string) {
    const tenantId = requireTenantId();
    await this.visitorConversation(conversationId, token);
    if (!(await this.websiteChatEnabled(tenantId))) {
      throw new ForbiddenException('Website live chat is not available for this store');
    }
    return {
      ticket: signInboxSocketTicket({ tenantId, actor: 'visitor', conversationId }),
      expiresInSeconds: 60,
    };
  }

  /** Visitor saw the thread: outbound website replies become READ. */
  async visitorMarkRead(conversationId: string) {
    const tenantId = requireTenantId();
    const thread = this.drizzleThreadFor(tenantId);
    if (thread) {
      const latest = await thread.repository.visitorMarkRead(
        thread.tenantId,
        conversationId,
      );
      this.events.publish({
        type: 'inbox.read',
        tenantId,
        conversationId,
        channel: 'WEBSITE',
        actor: 'visitor',
        readThrough: latest ? `${latest.createdAt.toISOString()}|${latest.id}` : undefined,
      });
      this.events.publish({ type: 'inbox.updated', tenantId, conversationId, channel: 'WEBSITE' });
      return { ok: true };
    }
    const conversation = await this.prisma.inboxConversation.findFirst({
      where: { tenantId, id: conversationId, channel: 'WEBSITE' },
      select: { id: true },
    });
    if (!conversation) throw new NotFoundException('Conversation not found');
    const latest = await this.prisma.inboxMessage.findFirst({
      where: { tenantId, conversationId, direction: 'OUTBOUND' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, createdAt: true },
    });
    await this.prisma.inboxMessage.updateMany({
      where: { tenantId, conversationId, direction: 'OUTBOUND', status: { in: ['SENT', 'DELIVERED'] } },
      data: { status: 'READ' },
    });
    await (this.prisma.inboxConversation.update as any)({
      where: { id: conversationId },
      data: { customerReadThroughAt: latest?.createdAt ?? new Date() },
    });
    this.events.publish({
      type: 'inbox.read',
      tenantId,
      conversationId,
      channel: 'WEBSITE',
      actor: 'visitor',
      readThrough: latest ? `${latest.createdAt.toISOString()}|${latest.id}` : undefined,
    });
    this.events.publish({ type: 'inbox.updated', tenantId, conversationId, channel: 'WEBSITE' });
    return { ok: true };
  }

  /**
   * Durable resume page: messages strictly after `cursor`
   * (`<createdAt ISO>|<id>`), oldest first. Visitor scope is one
   * conversation and public directions only; admin scope may be the
   * whole tenant or one conversation.
   */
  async messagesAfter(input: {
    cursor?: string;
    conversationId?: string;
    publicOnly?: boolean;
    limit?: number;
  }) {
    const tenantId = requireTenantId();
    const limit = Math.min(200, Math.max(1, input.limit || 100));
    const where: Record<string, unknown> = { tenantId };
    if (input.conversationId) where['conversationId'] = input.conversationId;
    if (input.publicOnly) where['direction'] = { in: ['INBOUND', 'OUTBOUND'] };
    let cursor: { at: Date; id: string } | null = null;
    if (input.cursor) {
      const [createdAt, id] = input.cursor.split('|');
      const at = new Date(createdAt);
      if (!id || Number.isNaN(at.getTime())) {
        throw new BadRequestException('Invalid resume cursor');
      }
      cursor = { at, id };
      where['OR'] = [
        { createdAt: { gt: at } },
        { createdAt: at, id: { gt: id } },
      ];
    }
    const drizzle = this.drizzleRead();
    const rows = drizzle
      ? await drizzle.repository.messagesAfter(tenantId, {
          conversationId: input.conversationId,
          publicOnly: input.publicOnly,
          cursor,
          limit,
        })
      : await this.prisma.inboxMessage.findMany({
          where: where as never,
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: limit + 1,
          include: {
            reactions: {
              select: { emoji: true, actorType: true, actorKey: true, actorUserId: true },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            },
          },
        });
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    const stamped = await this.stampAttachmentStatus(tenantId, items as never);
    const named = await this.namedRows(tenantId, stamped as never);
    return {
      items: named.map((row) => realtimeMessage(row as never)),
      nextCursor:
        rows.length > limit && last
          ? `${last.createdAt.toISOString()}|${last.id}`
          : null,
    };
  }

  async visitorMessages(
    conversationId: string,
    token: string,
    cursor?: string,
    limitRaw?: number,
  ) {
    const tenantId = requireTenantId();
    await this.visitorConversation(conversationId, token);
    return this.messagePage(tenantId, conversationId, cursor, limitRaw, true);
  }

  /** Cursor page of messages, newest first. Public view hides notes. */
  async messagePage(
    tenantId: string,
    conversationId: string,
    cursor?: string,
    limitRaw?: number,
    publicOnly = false,
  ) {
    const limit = Math.min(100, Math.max(1, limitRaw || 50));
    const where: Record<string, unknown> = { tenantId, conversationId };
    if (publicOnly) where['direction'] = { in: ['INBOUND', 'OUTBOUND'] };
    let cursorKey: { at: Date; id: string } | null = null;
    if (cursor) {
      const [createdAt, id] = Buffer.from(cursor, 'base64url')
        .toString('utf8')
        .split('|');
      cursorKey = { at: new Date(createdAt), id };
      where['AND'] = [
        {
          OR: [
            { createdAt: { lt: new Date(createdAt) } },
            { createdAt: new Date(createdAt), id: { lt: id } },
          ],
        },
      ];
    }
    const drizzle = this.drizzleRead();
    const [rows, conversation] = drizzle
      ? await drizzle.repository
          .messagePage(tenantId, conversationId, cursorKey, publicOnly, limit)
          .then((r) => [r.rows, r.conversation] as const)
      : await Promise.all([
          this.prisma.inboxMessage.findMany({
            where: where as never,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: limit + 1,
            // Reactions ride the page (one relation include, no N+1) so a
            // reload / load-older restores chips, not only realtime events.
            include: {
              reactions: {
                select: { emoji: true, actorType: true, actorKey: true, actorUserId: true },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              },
            },
          }),
          this.prisma.inboxConversation.findFirst({
            where: { tenantId, id: conversationId },
            select: { customerReadThroughAt: true, staffReadThroughAt: true },
          }),
        ]);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const iso = (value: Date | string | null | undefined) =>
      value ? new Date(value).toISOString() : null;
    const customerReadThroughAt = iso(
      (conversation as { customerReadThroughAt?: Date | string | null } | null)
        ?.customerReadThroughAt,
    );
    const staffReadThroughAt = iso(
      (conversation as { staffReadThroughAt?: Date | string | null } | null)
        ?.staffReadThroughAt,
    );
    return {
      // One wire shape everywhere: REST pages carry the same top-level
      // quoted/attachment/catalog/catalogOrder/reactions as realtime
      // events, so admin + widget never have to re-assemble metadata.
      // (This is the Go/Rust extraction contract: plain JSON, not Prisma.)
      items: (await this.namedRows(tenantId, (await this.stampAttachmentStatus(tenantId, page as never)) as never)).map((row) => realtimeMessage(row as never)),
      nextCursor:
        rows.length > limit && last
          ? Buffer.from(`${last.createdAt.toISOString()}|${last.id}`).toString('base64url')
          : null,
      // Read watermarks restore Seen on reload for both sides.
      // `readThrough` is the counterpart's watermark for the caller:
      // admin pages get the customer's, visitor pages get staff's
      // (the widget also reads staffReadThroughAt directly). The
      // explicit fields are always present (null = never read).
      readThrough: publicOnly ? staffReadThroughAt : customerReadThroughAt,
      customerReadThrough: customerReadThroughAt,
      staffReadThrough: staffReadThroughAt,
      customerReadThroughAt,
      staffReadThroughAt,
    };
  }

  async audit(
    tenantId: string,
    action: string,
    channel: string | null,
    entityId: string | null,
    actorUserId?: string,
    metadata?: Record<string, unknown>,
  ) {
    try {
      const write = this.drizzleWriteFor(tenantId);
      if (write) {
        await write.repository.createAuditLogWrite(
          write.tenantId,
          action,
          channel,
          entityId,
          actorUserId ?? null,
          metadata,
        );
      } else {
        await this.prisma.inboxAuditLog.create({
          data: {
            tenantId, action, channel, entityId,
            actorUserId: actorUserId ?? null,
            ...(metadata ? { metadata: metadata as never } : {}),
          },
        });
      }
    } catch (error) {
      this.logger.warn(`Inbox audit write failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  assertChannel(param: string): InboxChannel {
    const channel = String(param ?? '').toUpperCase() as InboxChannel;
    if (!(INBOX_CHANNELS as readonly string[]).includes(channel)) {
      throw new BadRequestException(
        `channel must be one of ${INBOX_CHANNELS.join(', ')}`,
      );
    }
    return channel;
  }
}
