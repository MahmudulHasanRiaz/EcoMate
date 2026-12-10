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
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { requireTenantId, runWithTenant } from '../tenancy/tenant-context';
import { TenantEntitlementsService } from '../tenancy/tenant-entitlements.service';
import { EncryptionService } from '../common/utils/encryption';
import { normalizePhone, phoneVariants } from '../common/utils/phone-utils';
import { MediaService } from '../media/media.service';
import { OrdersService } from '../orders/orders.service';
import { RateLimitCounterService } from '../common/rate-limit/rate-limit-counter.service';
import {
  checkChatMediaUploadRate,
  sanitizeChatImage,
  validateChatMediaFile,
} from './chat-media';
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
  metaListPages,
  metaSendText,
  metaSubscribe,
  ProviderAccount,
  ProviderError,
  tiktokExchangeCode,
  tiktokRefreshToken,
  tiktokSendText,
  whatsappListNumbers,
  whatsappSendText,
  whatsappSubscribe,
} from './providers';
import { signInboxSocketTicket, signInboxState, verifyInboxState, verifyVisitorToken, signVisitorToken } from './inbox-state';
import { InboxEventsService } from './inbox-events.service';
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

@Injectable()
export class InboxChannelsService {
  private readonly logger = new Logger(InboxChannelsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly apps: ChannelAppsClient,
    private readonly encryption: EncryptionService,
    private readonly events: InboxEventsService,
    @Optional() private readonly entitlements?: TenantEntitlementsService,
    @Optional() private readonly media?: MediaService,
    @Optional() private readonly orders?: OrdersService,
    @Optional() private readonly rateCounter?: RateLimitCounterService,
  ) {}

  /** Resolve the author name/role onto a message row before it goes on
   * the wire (realtime event or REST page), so no reply is anonymous. */
  private async named<T extends { conversationId: string; direction: string; senderUserId?: string | null }>(
    tenantId: string,
    message: T,
  ): Promise<T & { senderName: string | null; senderRole: string | null }> {
    const [named] = await attachSenderNames(this.prisma as never, tenantId, [message]);
    return named;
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
    const connection = await this.prisma.inboxChannelConnection.findFirst({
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
    const [connections, apps] = await Promise.all([
      this.prisma.inboxChannelConnection.findMany({
        where: { tenantId },
        orderBy: [{ channel: 'asc' }, { createdAt: 'asc' }],
        include: {
          salesChannelEntity: {
            select: {
              id: true, name: true, platform: true, username: true,
              phone: true, link: true, isActive: true,
            },
          },
        },
      }),
      this.apps.getApps(),
    ]);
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

  async setWebsite(status: 'CONNECTED' | 'DISCONNECTED') {
    const tenantId = requireTenantId();
    if (status === 'CONNECTED') this.assertChannelFeature('WEBSITE');
    if (status === 'CONNECTED' && !this.hasStorefront()) {
      throw new ForbiddenException(
        'Website live chat requires the Storefront feature. Add Storefront to activate it.',
      );
    }
    const connection = await this.prisma.inboxChannelConnection.upsert({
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
    const existingRows = await this.prisma.inboxChannelConnection.findMany({
      where: { tenantId, channel },
      orderBy: { createdAt: 'asc' },
      include: {
        salesChannelEntity: {
          select: {
            id: true, name: true, platform: true, username: true,
            phone: true, link: true, isActive: true,
          },
        },
      },
    });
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
    const state = signInboxState(tenantId, channel, selectedEntity?.id);
    const redirectUri = callbackUri(channel);
    let connectUrl: string;
    if (channel === 'TIKTOK') {
      const url = new URL(apps.tiktok.authUrl as string);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('state', state);
      connectUrl = url.toString();
    } else {
      const configId =
        channel === 'WHATSAPP'
          ? (apps.whatsapp.configId as string)
          : (apps.meta.configId as string);
      connectUrl = metaAuthorizeUrl(apps, configId, redirectUri, state);
    }
    return {
      ...this.channelView(channel, existing as never, true),
      accounts,
      connectedCount: accounts.filter((a) => a.isConnected).length,
      salesChannelEntityId: selectedEntity?.id ?? null,
      connectUrl,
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
    const entity = await this.prisma.salesChannelEntity.findFirst({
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
    const [entities, connections] = await Promise.all([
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
    const connection = await this.prisma.inboxChannelConnection.findFirst({
      where: { tenantId, id: connectionId },
    });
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
    const updated = await this.prisma.inboxChannelConnection.update({
      where: { id: connection.id },
      data: { salesChannelEntityId },
      include: {
        salesChannelEntity: {
          select: {
            id: true, name: true, platform: true, username: true,
            phone: true, link: true, isActive: true,
          },
        },
      },
    });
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
        isActive: true,
      },
    });
    return created.id;
  }

  async disconnect(connectionId: string, actorUserId?: string) {
    const tenantId = requireTenantId();
    const connection = await this.prisma.inboxChannelConnection.findFirst({
      where: { tenantId, id: connectionId },
    });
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
    if (connection.externalAccountId) {
      await this.apps.releaseBinding({
        channel: connection.channel,
        externalAccountId: connection.externalAccountId,
        tenantId,
      });
    }
    await this.audit(tenantId, 'channel.disconnect', connection.channel, connection.id, actorUserId);
    return { disconnected: true, connectionId: connection.id };
  }

  // ── OAuth callback ─────────────────────────────────────────────────

  async handleCallback(
    channelParam: string,
    query: Record<string, string | undefined>,
  ): Promise<{ connected: number; channel: string }> {
    const channel = this.assertChannel(channelParam);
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
    if (channel === 'TIKTOK') {
      accounts = [await tiktokExchangeCode(apps, code, redirectUri)];
    } else {
      const { accessToken, expiresAt } = await metaExchangeCode(
        apps,
        code,
        redirectUri,
      );
      if (channel === 'WHATSAPP') {
        accounts = await whatsappListNumbers(apps, accessToken);
        for (const account of accounts) account.tokenExpiresAt = expiresAt;
      } else {
        const pages = await metaListPages(apps, accessToken);
        if (channel === 'MESSENGER') {
          accounts = pages;
        } else {
          // Instagram: one connection per linked IG account; send via
          // the Page token (Facebook Login) / IG account id pair.
          accounts = pages
            .filter((p) => p.metadata?.['instagramAccountId'])
            .map((p) => ({
              ...p,
              externalAccountId: String(p.metadata?.['instagramAccountId']),
              displayName: String(
                p.metadata?.['instagramUsername'] || p.displayName,
              ),
              metadata: { ...p.metadata, pageId: p.externalAccountId },
            }));
        }
      }
    }
    if (accounts.length === 0) {
      throw new BadRequestException(
        `No ${channel} account was granted. Check the account has the required access and try again.`,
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
        metadata: (account.metadata ?? {}) as never,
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
        metadata: (account.metadata ?? {}) as never,
        ...(salesChannelEntityId !== undefined
          ? { salesChannelEntityId }
          : {}),
        lastError: null,
        connectedAt: new Date(),
      },
    });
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
   * Attempt provider send for a QUEUED outbound message. Returns true
   * when sent; throws ProviderError (retryable flag drives BullMQ).
   */
  async attemptSend(messageId: string): Promise<boolean> {
    const tenantId = requireTenantId();
    const message = await this.prisma.inboxMessage.findFirst({
      where: { tenantId, id: messageId },
      include: { conversation: true },
    });
    if (!message || message.status !== 'QUEUED') return true;
    const conversation = message.conversation;
    if (
      (INBOX_CHANNELS as readonly string[]).includes(conversation.channel) &&
      !this.hasChannelFeature(conversation.channel as InboxChannel)
    ) {
      await this.markFailed(
        message.id,
        `Feature "${INBOX_CHANNEL_FEATURES[conversation.channel as InboxChannel]}" is not included in your plan`,
      );
      return true;
    }
    const connection = await this.prisma.inboxChannelConnection.findFirst({
      where: { tenantId, id: conversation.connectionId },
    });
    if (!connection || connection.status !== 'CONNECTED' || !connection.accessTokenEnc) {
      await this.markFailed(message.id, 'Channel is not connected');
      return true;
    }
    const apps = await this.apps.getApps();
    let token = this.encryption.decrypt(connection.accessTokenEnc);
    try {
      // TikTok access tokens live 24h — refresh when near expiry.
      if (
        conversation.channel === 'TIKTOK' &&
        connection.refreshTokenEnc &&
        connection.tokenExpiresAt &&
        connection.tokenExpiresAt.getTime() < Date.now() + 5 * 60_000
      ) {
        const refreshed = await tiktokRefreshToken(
          apps,
          this.encryption.decrypt(connection.refreshTokenEnc),
        );
        if (refreshed.accessToken) {
          token = refreshed.accessToken;
          await this.prisma.inboxChannelConnection.update({
            where: { id: connection.id },
            data: {
              accessTokenEnc: this.encryption.encrypt(token),
              refreshTokenEnc: refreshed.refreshToken
                ? this.encryption.encrypt(refreshed.refreshToken)
                : connection.refreshTokenEnc,
              tokenExpiresAt: refreshed.expiresAt,
            },
          });
        }
      }
      let externalId = '';
      if (conversation.channel === 'MESSENGER') {
        externalId = await metaSendText(apps, connection.externalAccountId as string, token, conversation.externalThreadId, message.body);
      } else if (conversation.channel === 'INSTAGRAM') {
        externalId = await metaSendText(apps, connection.externalAccountId as string, token, conversation.externalThreadId, message.body);
      } else if (conversation.channel === 'WHATSAPP') {
        externalId = await whatsappSendText(apps, connection.externalAccountId as string, token, conversation.externalThreadId, message.body);
      } else if (conversation.channel === 'TIKTOK') {
        externalId = await tiktokSendText(connection.externalAccountId as string, token, conversation.externalThreadId, message.body);
      }
      const sent = await this.prisma.inboxMessage.update({
        where: { id: message.id },
        data: {
          status: 'SENT',
          externalMessageId: externalId || message.externalMessageId,
          attempts: { increment: 1 },
          lastError: null,
        },
      });
      this.events.publishMessage({ tenantId, channel: conversation.channel, message: await this.named(tenantId, sent) });
      return true;
    } catch (error) {
      const providerError =
        error instanceof ProviderError
          ? error
          : new ProviderError(error instanceof Error ? error.message : String(error), 0, true);
      await this.prisma.inboxMessage.update({
        where: { id: message.id },
        data: { attempts: { increment: 1 }, lastError: providerError.message },
      });
      if (!providerError.retryable) {
        await this.markFailed(message.id, providerError.message);
        return true;
      }
      throw providerError;
    }
  }

  async markFailed(messageId: string, reason: string) {
    await this.prisma.inboxMessage.updateMany({
      where: { id: messageId, status: 'QUEUED' },
      data: { status: 'FAILED', lastError: reason },
    });
  }

  // ── Webhook ingestion ──────────────────────────────────────────────

  /**
   * Ingest one normalized inbound event inside the resolved tenant.
   * Idempotent on provider message id (unique index + webhook event
   * ledger). Returns false for duplicates/echoes.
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
  }): Promise<boolean> {
    const tenantId = requireTenantId();
    // Id-less events cannot be deduped or threaded; storing them
    // would poison the (tenant, externalMessageId) unique key with
    // '' and dedupe-drop every later id-less message.
    if (!input.externalMessageId || !input.externalThreadId) return false;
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
    try {
      inbound = await this.prisma.$transaction(async (tx) => {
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
            unreadCount: 1,
            lastMessageAt: new Date(),
            lastMessagePreview: input.body.slice(0, 200),
          },
          update: {
            status: 'OPEN',
            unreadCount: { increment: 1 },
            lastMessageAt: new Date(),
            lastMessagePreview: input.body.slice(0, 200),
            ...(input.customerName ? { customerName: input.customerName } : {}),
            ...(input.customerPhone ? { customerPhone: input.customerPhone } : {}),
          },
        });
        return tx.inboxMessage.create({
          data: {
            tenantId,
            conversationId: conversation.id,
            direction: 'INBOUND',
            body: input.body,
            externalMessageId: input.externalMessageId,
            status: 'RECEIVED',
          },
        });
      });
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2002') return false;
      throw error;
    }
    if (!inbound) return false;
    this.events.publishMessage({ tenantId, channel: input.channel, message: await this.named(tenantId, inbound as never) });
    return true;
  }

  /** Monotonic delivery/read status update by provider message id. */
  async ingestStatus(
    externalMessageId: string,
    status: 'SENT' | 'DELIVERED' | 'READ' | 'FAILED',
    error?: string,
  ): Promise<void> {
    const tenantId = requireTenantId();
    if (!externalMessageId) return;
    const rank: Record<string, number> = {
      QUEUED: 0, SENT: 1, DELIVERED: 2, READ: 3, FAILED: 4, RECEIVED: 0, RECORDED: 0,
    };
    // Atomic rank guard in the UPDATE itself: the old
    // read-check-update let a concurrent DELIVERED overwrite a READ
    // that landed between the read and the write. Current statuses
    // that may move to `status` are those ranked <= it, plus FAILED
    // (a failed row may still be superseded, as before).
    const allowedFrom = Object.keys(rank).filter(
      (s) => rank[s] <= rank[status] || s === 'FAILED',
    );
    const { count } = await this.prisma.inboxMessage.updateMany({
      where: { tenantId, externalMessageId, status: { in: allowedFrom } },
      data: { status, ...(error ? { lastError: error } : {}) },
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
    const conversation = await this.prisma.inboxConversation.create({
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

    const linked = await this.prisma.customerPhone.findFirst({
      where: { tenantId, phone: { in: variants } },
      select: { customerProfile: { select: { id: true, name: true } } },
    });
    const linkedName = clean(linked?.customerProfile?.name);
    if (linkedName) {
      return { name: linkedName, customerId: linked!.customerProfile.id };
    }

    const profile = await this.prisma.customerProfile.findFirst({
      where: { tenantId, phone: { in: variants } },
      select: { id: true, name: true },
    });
    const profileName = clean(profile?.name);
    if (profileName) return { name: profileName, customerId: profile!.id };

    const prior = await this.prisma.inboxConversation.findFirst({
      where: {
        tenantId,
        customerPhone: { in: variants },
        customerName: { not: null },
      },
      orderBy: { updatedAt: 'desc' },
      select: { customerName: true, customerId: true },
    });
    const priorName = clean(prior?.customerName);
    if (priorName) {
      return { name: priorName, customerId: prior?.customerId ?? null };
    }

    const order = await this.prisma.order.findFirst({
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
    const conversation = await this.prisma.inboxConversation.findFirst({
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
    const conversation = await this.prisma.inboxConversation.findFirst({
      where: { tenantId, id: conversationId, channel: 'WEBSITE' },
    });
    if (!conversation) throw new NotFoundException('Conversation not found');
    return this.createVisitorMessage(conversation, body, clientMessageIdRaw, {
      replyToMessageId: opts?.replyToMessageId,
      attachment,
    });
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
    const quote = await resolveQuote(this.prisma as never, {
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
    const conversation = await this.prisma.inboxConversation.findFirst({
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
    if (kind === 'image') {
      const sanitized = await sanitizeChatImage(file.buffer, file.mimetype);
      if (sanitized.sanitized) {
        buffer = sanitized.buffer;
        size = buffer.length;
      } else {
        this.logger.warn(
          `Chat image for conversation ${conversationId} stored without re-encode (sharp unavailable/failed); bytes were still allow-list + magic-byte validated`,
        );
      }
    }
    const stored = await this.media.ingestFromMulter(
      { buffer, mimetype: file.mimetype, size, originalname: file.filename },
      // Chat attachments live under the tenant's `inbox` category folder
      // (tenants/<tenantId>/inbox/…) so the Media Library can browse them.
      { uploadedBy, folder: 'inbox' },
    );
    return {
      kind,
      url: stored.url,
      mimeType: stored.mimeType,
      sizeBytes: stored.size,
      durationSeconds:
        file.durationSeconds != null && Number.isFinite(file.durationSeconds)
          ? Math.floor(file.durationSeconds)
          : null,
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
      existing = await (this.prisma as any).media.findMany({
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
    if (input.cursor) {
      const [createdAt, id] = input.cursor.split('|');
      const at = new Date(createdAt);
      if (!id || Number.isNaN(at.getTime())) {
        throw new BadRequestException('Invalid resume cursor');
      }
      where['OR'] = [
        { createdAt: { gt: at } },
        { createdAt: at, id: { gt: id } },
      ];
    }
    const rows = await this.prisma.inboxMessage.findMany({
      where: where as never,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
    });
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    const stamped = await this.stampAttachmentStatus(tenantId, items as never);
    const named = await attachSenderNames(this.prisma as never, tenantId, stamped as never);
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
    if (cursor) {
      const [createdAt, id] = Buffer.from(cursor, 'base64url')
        .toString('utf8')
        .split('|');
      where['AND'] = [
        {
          OR: [
            { createdAt: { lt: new Date(createdAt) } },
            { createdAt: new Date(createdAt), id: { lt: id } },
          ],
        },
      ];
    }
    const rows = await this.prisma.inboxMessage.findMany({
      where: where as never,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      // One wire shape everywhere: REST pages carry the same top-level
      // quoted/attachment/catalog/catalogOrder as realtime events, so
      // admin + widget never have to re-assemble metadata. (This is the
      // Go/Rust extraction contract: the wire is plain JSON, not Prisma.)
      items: (await attachSenderNames(this.prisma as never, tenantId, (await this.stampAttachmentStatus(tenantId, page as never)) as never)).map((row) => realtimeMessage(row as never)),
      nextCursor:
        rows.length > limit && last
          ? Buffer.from(`${last.createdAt.toISOString()}|${last.id}`).toString('base64url')
          : null,
    };
  }

  async audit(
    tenantId: string,
    action: string,
    channel: string | null,
    entityId: string | null,
    actorUserId?: string,
  ) {
    try {
      await this.prisma.inboxAuditLog.create({
        data: { tenantId, action, channel, entityId, actorUserId: actorUserId ?? null },
      });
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
