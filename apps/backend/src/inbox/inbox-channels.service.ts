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
import { signInboxState, verifyInboxState, verifyVisitorToken, signVisitorToken } from './inbox-state';
import { InboxEventsService } from './inbox-events.service';
import { INBOX_CHANNELS, InboxChannel } from './dto/inbox.dto';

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
  ) {}

  // ── Feature dependency ─────────────────────────────────────────────

  hasStorefront(): boolean {
    return this.entitlements ? this.entitlements.canUse('storefront') : false;
  }
  hasInbox(): boolean {
    return this.entitlements
      ? this.entitlements.canUse('admin_unified_inbox')
      : false;
  }

  /** Website live chat: Inbox + Storefront, default ON, tenant toggle. */
  async websiteChatEnabled(tenantId: string): Promise<boolean> {
    if (!this.hasInbox() || !this.hasStorefront()) return false;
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
      status: (connection?.['status'] as string) ?? 'NOT_CONFIGURED',
      isConnected: connection?.['status'] === 'CONNECTED',
      connectionId: (connection?.['id'] as string) ?? null,
      externalAccountId:
        (connection?.['externalAccountId'] as string) ?? null,
      displayName: (connection?.['displayName'] as string) ?? null,
      lastError: (connection?.['lastError'] as string) ?? null,
      connectedAt: (connection?.['connectedAt'] as Date) ?? null,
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

  async connectIntent(channelParam: string) {
    const tenantId = requireTenantId();
    const channel = this.assertChannel(channelParam);
    if (channel === 'WEBSITE') {
      throw new BadRequestException(
        'Website chat does not use OAuth; use POST inbox/channels/website/enable',
      );
    }
    const apps = await this.apps.getApps();
    const configured = this.oauthConfiguredFor(channel, apps);
    const existing = await this.prisma.inboxChannelConnection.findFirst({
      where: { tenantId, channel },
    });
    if (!configured) {
      return {
        ...this.channelView(channel, existing as never, false),
        connectUrl: null,
        message: `Platform app for ${channel} is not configured yet; EcoMate must configure it in the console (Settings → Inbox Channels) and complete provider review before this channel can be connected.`,
      };
    }
    const state = signInboxState(tenantId, channel);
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
      connectUrl,
      message: null,
    };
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
        let connected = 0;
        for (const account of accounts) {
          await this.saveConnection(state.tenantId, channel, account, apps);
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
      await this.prisma.inboxMessage.update({
        where: { id: message.id },
        data: {
          status: 'SENT',
          externalMessageId: externalId || message.externalMessageId,
          attempts: { increment: 1 },
          lastError: null,
        },
      });
      this.events.publish({
        type: 'inbox.updated',
        tenantId,
        conversationId: conversation.id,
        channel: conversation.channel,
      });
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
    const seen = await this.prisma.inboxWebhookEvent.findFirst({
      where: { tenantId, provider: input.channel, eventId: input.providerEventId },
    });
    if (seen) return false;
    await this.prisma.inboxWebhookEvent.create({
      data: {
        tenantId,
        provider: input.channel,
        eventId: input.providerEventId,
        payload: { externalMessageId: input.externalMessageId } as never,
        processedAt: new Date(),
      },
    });
    const conversation = await this.prisma.inboxConversation.upsert({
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
    try {
      await this.prisma.inboxMessage.create({
        data: {
          tenantId,
          conversationId: conversation.id,
          direction: 'INBOUND',
          body: input.body,
          externalMessageId: input.externalMessageId,
          status: 'RECEIVED',
        },
      });
    } catch {
      return false; // duplicate externalMessageId
    }
    this.events.publish({
      type: 'inbox.updated',
      tenantId,
      conversationId: conversation.id,
      channel: input.channel,
    });
    return true;
  }

  /** Monotonic delivery/read status update by provider message id. */
  async ingestStatus(
    externalMessageId: string,
    status: 'SENT' | 'DELIVERED' | 'READ' | 'FAILED',
    error?: string,
  ): Promise<void> {
    const tenantId = requireTenantId();
    const rank: Record<string, number> = {
      QUEUED: 0, SENT: 1, DELIVERED: 2, READ: 3, FAILED: 4, RECEIVED: 0, RECORDED: 0,
    };
    const message = await this.prisma.inboxMessage.findFirst({
      where: { tenantId, externalMessageId },
    });
    if (!message) return;
    if ((rank[status] ?? 0) < (rank[message.status] ?? 0) && message.status !== 'FAILED') return;
    await this.prisma.inboxMessage.update({
      where: { id: message.id },
      data: { status, ...(error ? { lastError: error } : {}) },
    });
    this.events.publish({
      type: 'inbox.updated',
      tenantId,
      conversationId: message.conversationId,
    });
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
    const connection = await this.ensureWebsiteConnection(tenantId);
    const visitorId = randomUUID();
    const conversation = await this.prisma.inboxConversation.create({
      data: {
        tenantId,
        connectionId: connection.id,
        channel: 'WEBSITE',
        externalThreadId: visitorId,
        customerName: input.name?.trim().slice(0, 120) || null,
        customerPhone: input.phone?.trim().slice(0, 32) || null,
        status: 'OPEN',
      },
    });
    return {
      conversationId: conversation.id,
      visitorToken: signVisitorToken(tenantId, conversation.id, visitorId),
    };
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

  async visitorSend(conversationId: string, token: string, bodyRaw: string) {
    const tenantId = requireTenantId();
    const body = bodyRaw?.trim();
    if (!body) throw new BadRequestException('body must not be empty');
    if (body.length > 4000) throw new BadRequestException('Message too long');
    const conversation = await this.visitorConversation(conversationId, token);
    if (!(await this.websiteChatEnabled(tenantId))) {
      throw new ForbiddenException('Website live chat is not available for this store');
    }
    const message = await this.prisma.inboxMessage.create({
      data: {
        tenantId,
        conversationId: conversation.id,
        direction: 'INBOUND',
        body,
        status: 'RECEIVED',
      },
    });
    await this.prisma.inboxConversation.update({
      where: { id: conversation.id },
      data: {
        status: 'OPEN',
        unreadCount: { increment: 1 },
        lastMessageAt: message.createdAt,
        lastMessagePreview: body.slice(0, 200),
      },
    });
    this.events.publish({
      type: 'inbox.updated',
      tenantId,
      conversationId: conversation.id,
      channel: 'WEBSITE',
    });
    return message;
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
      items: page,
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
