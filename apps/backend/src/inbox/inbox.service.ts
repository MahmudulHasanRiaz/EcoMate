import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { InboxChannelsService } from './inbox-channels.service';
import { InboxEventsService } from './inbox-events.service';
import {
  attachSenderNames,
  realtimeMessage,
  responseTimeStats,
} from './inbox-events.service';
import { fetchResponseTimeStats } from './response-time-stats';
import { InboxSendEnqueueService } from './inbox-send-enqueue';
import { PrismaService } from '../prisma/prisma.service';
import { CentralAuthClient, mapOrgRoleToUserRole } from '../auth/central-auth.client';
import { requireTenantId } from '../tenancy/tenant-context';
import { normalizePhone, phoneVariants } from '../common/utils/phone-utils';
import { addressFingerprint } from '../customers/customer-address.util';
import {
  asRecord,
  contentMetadata,
  parseAttachment,
  resolveQuote,
  richPreview,
  type CatalogProductItem,
} from './inbox-message-content';
import {
  AddConversationTagDto,
  BulkConversationsDto,
  CreateInboxEntityDto,
  CreateAutoReplyRuleDto,
  CreateSavedReplyDto,
  INBOX_CHANNELS,
  INBOX_CONVERSATION_STATUSES,
  InboxChannel,
  PostMessageDto,
  UpdateAutoReplyRuleDto,
  UpdateConversationDto,
  UpdateSavedReplyDto,
} from './dto/inbox.dto';

/**
 * Unified Inbox V1 backend foundation (roadmap §7).
 *
 * Honesty rules enforced here:
 * - A channel is CONNECTED only when a real connection row says so.
 *   External channels (Messenger/Instagram/WhatsApp/TikTok) have no
 *   platform OAuth configured yet, so connect-intent reports that
 *   plainly and never fabricates a connected state or a connect URL.
 * - An outbound reply on a disconnected channel is a 409, never a
 *   fake "sent". Website chat is the one real toggle: messages are
 *   delivered through the database, so a recorded website reply is
 *   genuinely SENT. An external channel that somehow reads CONNECTED
 *   records QUEUED until the provider send path exists.
 * - Auto-reply rules are tenant-configured only and disabled by
 *   default; nothing here sends anything automatically.
 *
 * Tenant isolation: RLS is the final boundary (see the migration);
 * every query ALSO carries an explicit tenantId from the request
 * context, so a missing/wrong context fails closed instead of
 * relying on the database alone.
 */

// OrderStatus names counted as delivered / returned-cancelled-failed in
// the customer summary. Canonical names from order-transitions.ts.
const DELIVERED_STATUSES = ['Delivered'];
const RETURNED_CANCELLED_FAILED_STATUSES = ['Returned', 'Cancelled', 'Damaged'];

const THREAD_MESSAGE_LIMIT = 200;

/**
 * Strict birthday parse for one-click collect: only YYYY-MM-DD, a real
 * calendar date, in the past, at most 120 years ago. Anything else is
 * not a birthday — never guess one from a loose date.
 */
function parseCollectBirthday(value: string): string | null {
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const date = new Date(`${trimmed}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return null;
  if (date.toISOString().slice(0, 10) !== trimmed) return null;
  const now = new Date();
  if (date.getTime() > now.getTime()) return null;
  if (now.getUTCFullYear() - date.getUTCFullYear() > 120) return null;
  return trimmed;
}

@Injectable()
export class InboxService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly channels?: InboxChannelsService,
    @Optional() private readonly events?: InboxEventsService,
    @Optional()
    @InjectQueue('inbox-send')
    private readonly sendQueue?: Queue,
    // Identity collapse (2026-12-07): UserProfile stores no role —
    // staff candidates come from org membership.
    @Optional()
    private readonly centralAuth?: CentralAuthClient,
    @Optional() private readonly sendEnqueue?: InboxSendEnqueueService,
  ) {}

  // ── Overview ────────────────────────────────────────────────────────

  async overview(currentUserId?: string) {
    const tenantId = requireTenantId();
    const [
      byStatusRows, byChannelRows, byConnectionRows, unread,
      awaitingReply, unassigned, unreadConversations, mine,
    ] = await Promise.all([
        this.prisma.inboxConversation.groupBy({
          by: ['status'],
          where: { tenantId },
          _count: { _all: true },
        }),
        this.prisma.inboxConversation.groupBy({
          by: ['channel'],
          where: { tenantId },
          _count: { _all: true },
        }),
        this.prisma.inboxConversation.groupBy({
          by: ['connectionId'],
          where: { tenantId },
          _count: { _all: true },
          _sum: { unreadCount: true },
        }),
        this.prisma.inboxConversation.aggregate({
          where: { tenantId },
          _sum: { unreadCount: true },
        }),
        this.prisma.inboxConversation.count({
          where: {
            tenantId,
            status: { in: ['OPEN', 'PENDING'] },
            unreadCount: { gt: 0 },
          },
        }),
        this.prisma.inboxConversation.count({
          where: {
            tenantId,
            status: { in: ['OPEN', 'PENDING'] },
            assignedToUserId: null,
          },
        }),
        this.prisma.inboxConversation.count({
          where: { tenantId, unreadCount: { gt: 0 } },
        }),
        currentUserId
          ? this.prisma.inboxConversation.count({
              where: {
                tenantId,
                assignedToUserId: currentUserId,
                status: { in: ['OPEN', 'PENDING'] },
              },
            })
          : Promise.resolve(0),
      ]);

    const byStatus: Record<string, number> = {
      OPEN: 0,
      PENDING: 0,
      RESOLVED: 0,
    };
    for (const row of byStatusRows) byStatus[row.status] = row._count._all;
    const byChannel: Record<string, number> = Object.fromEntries(
      INBOX_CHANNELS.map((c) => [c, 0]),
    );
    for (const row of byChannelRows) {
      if (row.channel in byChannel) byChannel[row.channel] = row._count._all;
    }

    const total = Object.values(byStatus).reduce((a, b) => a + b, 0);
    return {
      total,
      byStatus,
      byChannel,
      byConnection: byConnectionRows.map((row) => ({
        connectionId: row.connectionId,
        total: row._count._all,
        unreadTotal: row._sum.unreadCount ?? 0,
      })),
      unreadTotal: unread._sum.unreadCount ?? 0,
      awaitingReply,
      unassigned,
      // Work queues (real counts only; waiting = open/pending with
      // unread customer messages, i.e. awaiting a staff reply).
      queues: {
        all: total,
        unread: unreadConversations,
        unassigned,
        mine,
        waiting: awaitingReply,
        open: byStatus.OPEN ?? 0,
        pending: byStatus.PENDING ?? 0,
        resolved: byStatus.RESOLVED ?? 0,
      },
    };
  }

  // ── Channels ────────────────────────────────────────────────────────

  private channelState(
    channel: InboxChannel,
    connection: {
      id: string;
      status: string;
      externalAccountId: string | null;
      displayName: string | null;
      lastError: string | null;
      connectedAt: Date | null;
      salesChannelEntityId?: string | null;
      salesChannelEntity?: unknown;
    } | null,
  ) {
    return {
      channel,
      status: connection?.status ?? 'NOT_CONFIGURED',
      isConnected: connection?.status === 'CONNECTED',
      connectionId: connection?.id ?? null,
      externalAccountId: connection?.externalAccountId ?? null,
      displayName: connection?.displayName ?? null,
      lastError: connection?.lastError ?? null,
      connectedAt: connection?.connectedAt ?? null,
      salesChannelEntityId: connection?.salesChannelEntityId ?? null,
      salesChannelEntity: connection?.salesChannelEntity ?? null,
      // credentialRef is deliberately never exposed.
    };
  }

  async listChannels() {
    if (this.channels) return this.channels.listChannels();
    const tenantId = requireTenantId();
    const connections = await this.prisma.inboxChannelConnection.findMany({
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
    });
    // One row per account; a placeholder only when a channel has none.
    return INBOX_CHANNELS.flatMap((channel) => {
      const rows = connections.filter((c) => c.channel === channel);
      return rows.length
        ? rows.map((row) => this.channelState(channel, row))
        : [this.channelState(channel, null)];
    });
  }

  enableWebsite() {
    if (this.channels) return this.channels.setWebsite('CONNECTED');
    return this.setWebsiteConnection('CONNECTED');
  }

  disableWebsite() {
    if (this.channels) return this.channels.setWebsite('DISCONNECTED');
    return this.setWebsiteConnection('DISCONNECTED');
  }

  private async setWebsiteConnection(status: 'CONNECTED' | 'DISCONNECTED') {
    const tenantId = requireTenantId();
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
    return this.channelState('WEBSITE', connection);
  }

  async connectIntent(channelParam: string, salesChannelEntityId?: string) {
    if (this.channels) {
      return this.channels.connectIntent(channelParam, salesChannelEntityId);
    }
    const tenantId = requireTenantId();
    const channel = this.assertChannel(channelParam);
    if (channel === 'WEBSITE') {
      throw new BadRequestException(
        'Website chat does not use OAuth; use POST inbox/channels/website/enable',
      );
    }
    const rows = await this.prisma.inboxChannelConnection.findMany({
      where: { tenantId, channel },
      orderBy: { createdAt: 'asc' },
    });
    const accounts = rows.map((row) => this.channelState(channel, row));
    return {
      ...this.channelState(channel, rows[0] ?? null),
      accounts,
      connectedCount: accounts.filter((a) => a.isConnected).length,
      salesChannelEntityId: salesChannelEntityId ?? null,
      oauthConfigured: false,
      connectUrl: null,
      message: `Platform OAuth for ${channel} is not configured yet; the channel cannot be connected from here until EcoMate enables it.`,
    };
  }

  async disconnectConnection(connectionId: string, actorUserId?: string) {
    if (!this.channels) throw new NotFoundException('Connection not found');
    return this.channels.disconnect(connectionId, actorUserId);
  }

  listChannelEntities(channel?: string) {
    if (!this.channels) throw new NotFoundException('Channels unavailable');
    return this.channels.listEntities(channel);
  }

  createChannelEntity(dto: CreateInboxEntityDto) {
    if (!this.channels) throw new NotFoundException('Channels unavailable');
    return this.channels.createEntity(dto);
  }

  linkConnectionEntity(
    connectionId: string,
    salesChannelEntityId: string | null | undefined,
    actorUserId?: string,
  ) {
    if (!this.channels) throw new NotFoundException('Connection not found');
    return this.channels.linkConnectionEntity(
      connectionId, salesChannelEntityId, actorUserId,
    );
  }

  /** Cursor page of thread messages (newest first) for load-older. */
  async listMessages(conversationId: string, cursor?: string, limit?: number) {
    const tenantId = requireTenantId();
    const conversation = await this.prisma.inboxConversation.findFirst({
      where: { tenantId, id: conversationId },
      select: { id: true },
    });
    if (!conversation) throw new NotFoundException('Conversation not found');
    if (this.channels) {
      return this.channels.messagePage(tenantId, conversationId, cursor, limit);
    }
    const rows = await this.prisma.inboxMessage.findMany({
      where: { tenantId, conversationId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: Math.min(100, Math.max(1, limit || 50)),
    });
    const named = await attachSenderNames(this.prisma as never, tenantId, rows as never);
    return { items: named.map((row) => realtimeMessage(row as never)), nextCursor: null };
  }

  // ── Conversations ───────────────────────────────────────────────────

  async listConversations(query: {
    search?: string;
    channel?: string;
    connectionId?: string;
    salesChannelEntityId?: string;
    entityId?: string;
    status?: string;
    assigned?: string;
    queue?: string;
    unread?: string;
    tag?: string;
    tagId?: string;
    activityFrom?: string;
    activityTo?: string;
    dateFrom?: string;
    dateTo?: string;
    customerState?: string;
    orderState?: string;
    sort?: string;
    cursor?: string;
    limit?: number;
    currentUserId?: string;
  }) {
    const tenantId = requireTenantId();
    const limit = Math.min(100, Math.max(1, query.limit || 30));
    const where: Record<string, unknown> = { tenantId };
    const and: Record<string, unknown>[] = [];

    const channel =
      query.channel !== undefined && query.channel !== ''
        ? this.assertChannel(query.channel)
        : undefined;
    if (channel) where.channel = channel;

    // Specific account/entity within (or across) channels. Selecting
    // an entity from "All channels" derives its channel; a mismatched
    // channel+entity pair is rejected instead of silently empty.
    const entityId = query.salesChannelEntityId || query.entityId;
    if (entityId) {
      const entity = await this.prisma.salesChannelEntity.findFirst({
        where: { tenantId, id: entityId },
      });
      if (!entity) throw new NotFoundException('Sales channel entity not found');
      const entityChannel = (
        Object.entries(
          // platform -> inbox channel (reverse of the DTO map)
          { facebook: 'MESSENGER', instagram: 'INSTAGRAM', whatsapp: 'WHATSAPP', tiktok: 'TIKTOK' },
        ).find(([platform]) => platform === entity.platform)?.[1]
      ) as InboxChannel | undefined;
      if (entity.channel !== 'MESSAGING' || !entityChannel) {
        throw new BadRequestException('Entity is not a messaging entity');
      }
      if (channel && channel !== entityChannel) {
        throw new BadRequestException(
          'Selected entity does not belong to the selected channel',
        );
      }
      where.channel = entityChannel;
      where.connection = { salesChannelEntityId: entityId };
    }
    if (query.connectionId) {
      const connection = await this.prisma.inboxChannelConnection.findFirst({
        where: { tenantId, id: query.connectionId },
        select: { id: true, channel: true },
      });
      if (!connection) throw new NotFoundException('Connection not found');
      if (channel && connection.channel !== channel) {
        throw new BadRequestException(
          'Selected account does not belong to the selected channel',
        );
      }
      where.connectionId = query.connectionId;
    }

    if (query.status !== undefined && query.status !== '') {
      if (
        !(INBOX_CONVERSATION_STATUSES as readonly string[]).includes(
          query.status,
        )
      ) {
        throw new BadRequestException(
          `status must be one of ${INBOX_CONVERSATION_STATUSES.join(', ')}`,
        );
      }
      where.status = query.status;
    }

    const queue = query.queue?.toLowerCase();
    if (queue && queue !== 'all') {
      const queues = ['unread', 'unassigned', 'mine', 'waiting', 'open', 'pending', 'resolved'];
      if (!queues.includes(queue)) {
        throw new BadRequestException(`queue must be one of all, ${queues.join(', ')}`);
      }
      if (queue === 'unread') where.unreadCount = { gt: 0 };
      if (queue === 'waiting') {
        where.status = { in: ['OPEN', 'PENDING'] };
        where.unreadCount = { gt: 0 };
      }
      if (queue === 'unassigned') {
        where.assignedToUserId = null;
        where.status = { in: ['OPEN', 'PENDING'] };
      }
      if (queue === 'mine') {
        if (!query.currentUserId) throw new BadRequestException('queue=mine needs a signed-in user');
        where.assignedToUserId = query.currentUserId;
        where.status = { in: ['OPEN', 'PENDING'] };
      }
      if (['open', 'pending', 'resolved'].includes(queue)) {
        where.status = queue.toUpperCase();
      }
    }

    if (query.assigned !== undefined && query.assigned !== '') {
      if (query.assigned === 'me') {
        if (!query.currentUserId) throw new BadRequestException('assigned=me needs a signed-in user');
        where.assignedToUserId = query.currentUserId;
      } else {
        where.assignedToUserId =
          query.assigned === 'unassigned' ? null : query.assigned;
      }
    }
    if (query.unread !== undefined && query.unread !== '') {
      if (!['true', 'false', '1', '0'].includes(query.unread)) {
        throw new BadRequestException('unread must be true or false');
      }
      where.unreadCount =
        query.unread === 'true' || query.unread === '1' ? { gt: 0 } : 0;
    }
    if (query.tagId) {
      where.tags = { some: { tagId: query.tagId } };
    } else if (query.tag?.trim()) {
      where.tags = {
        some: { tag: { name: { equals: query.tag.trim(), mode: 'insensitive' } } },
      };
    }

    const fromRaw = query.activityFrom || query.dateFrom;
    const toRaw = query.activityTo || query.dateTo;
    if (fromRaw || toRaw) {
      const lastMessageAt: Record<string, unknown> = {};
      if (fromRaw) lastMessageAt.gte = this.parseActivityDate(fromRaw, false);
      if (toRaw) lastMessageAt.lt = this.parseActivityDate(toRaw, true);
      where.lastMessageAt = lastMessageAt;
    }

    if (query.customerState) {
      if (!['matched', 'unmatched'].includes(query.customerState)) {
        throw new BadRequestException('customerState must be matched or unmatched');
      }
      where.customerId =
        query.customerState === 'matched' ? { not: null } : null;
    }
    if (query.orderState) {
      if (!['has_orders', 'no_orders'].includes(query.orderState)) {
        throw new BadRequestException('orderState must be has_orders or no_orders');
      }
      if (query.orderState === 'has_orders') {
        where.customer = { orders: { some: { tenantId } } };
      } else {
        and.push({
          OR: [
            { customerId: null },
            { customer: { orders: { none: { tenantId } } } },
          ],
        });
      }
    }

    const search = query.search?.trim();
    if (search) {
      where.OR = [
        { customerName: { contains: search, mode: 'insensitive' } },
        { customerPhone: { contains: search } },
        { lastMessagePreview: { contains: search, mode: 'insensitive' } },
        { externalThreadId: { contains: search } },
        {
          connection: {
            displayName: { contains: search, mode: 'insensitive' },
          },
        },
        {
          connection: {
            salesChannelEntity: {
              name: { contains: search, mode: 'insensitive' },
            },
          },
        },
      ];
    }

    const sort = (query.sort || 'newest').toLowerCase();
    if (!['newest', 'oldest', 'unread', 'waiting'].includes(sort)) {
      throw new BadRequestException('sort must be newest, oldest, unread or waiting');
    }
    const orderBy =
      sort === 'oldest'
        ? [{ createdAt: 'asc' }, { id: 'asc' }]
        : sort === 'unread'
          ? [{ unreadCount: 'desc' }, { updatedAt: 'desc' }, { id: 'desc' }]
          : sort === 'waiting'
            ? [{ updatedAt: 'asc' }, { id: 'asc' }]
            : [{ updatedAt: 'desc' }, { id: 'desc' }];

    const total = await this.prisma.inboxConversation.count({
      where: { ...where, ...(and.length ? { AND: and } : {}) } as never,
    });

    if (query.cursor) {
      const cursor = this.decodeCursor(query.cursor);
      if (cursor.sort && cursor.sort !== sort) {
        throw new BadRequestException('Cursor does not match the selected sort');
      }
      // Keyset page, ANDed with filters so filter + cursor compose.
      if (sort === 'oldest') {
        and.push({ OR: [
          { createdAt: { gt: cursor.at } },
          { createdAt: cursor.at, id: { gt: cursor.id } },
        ] });
      } else if (sort === 'waiting') {
        and.push({ OR: [
          { updatedAt: { gt: cursor.at } },
          { updatedAt: cursor.at, id: { gt: cursor.id } },
        ] });
      } else if (sort === 'unread') {
        and.push({ OR: [
          { unreadCount: { lt: cursor.unreadCount ?? 0 } },
          { unreadCount: cursor.unreadCount ?? 0, updatedAt: { lt: cursor.at } },
          { unreadCount: cursor.unreadCount ?? 0, updatedAt: cursor.at, id: { lt: cursor.id } },
        ] });
      } else {
        and.push({ OR: [
          { updatedAt: { lt: cursor.at } },
          { updatedAt: cursor.at, id: { lt: cursor.id } },
        ] });
      }
    }
    if (and.length) where.AND = and;

    const rows = await this.prisma.inboxConversation.findMany({
      where: where as never,
      orderBy: orderBy as never,
      take: limit + 1,
      include: {
        tags: { include: { tag: true } },
        connection: {
          select: {
            id: true, channel: true, displayName: true,
            externalAccountId: true, status: true,
            salesChannelEntityId: true,
            salesChannelEntity: {
              select: { id: true, name: true, platform: true, username: true, phone: true },
            },
          },
        },
      },
    });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const viewers = this.events?.viewersFor(
      tenantId,
      page.map((row) => row.id),
    );
    // Response-time badge per row: one SQL aggregate over the page's
    // most recent messages (newest 2000 across the page — the same
    // window the old fetch-and-group-in-JS path used, so very long
    // threads are still measured over their recent history and the
    // numbers do not change; see response-time-stats.ts for the
    // segment semantics and the ≤1ms rounding note). A conversation
    // with no completed segment has no entry and maps to null below,
    // exactly as the JS computation returned null.
    const statsByConversation = page.length
      ? await fetchResponseTimeStats(
          this.prisma,
          tenantId,
          page.map((row) => row.id),
        )
      : new Map();
    return {
      data: page.map((row) => ({
        ...this.conversationView(row),
        responseTime: statsByConversation.get(row.id) ?? null,
        viewer: viewers?.get(row.id) ?? null,
      })),
      total,
      nextCursor:
        rows.length > limit && last
          ? this.encodeCursor({
              sort,
              at:
                sort === 'oldest'
                  ? last.createdAt
                  : last.updatedAt,
              id: last.id,
              unreadCount: last.unreadCount,
            })
          : null,
      limit,
    };
  }

  private parseActivityDate(raw: string, endExclusive: boolean): Date {
    const value = raw.trim();
    // Date-only upper bound is inclusive of that whole day.
    const date = /^\d{4}-\d{2}-\d{2}$/.test(value)
      ? new Date(`${value}T00:00:00.000Z`)
      : new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('Invalid activity date');
    }
    if (endExclusive && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return new Date(date.getTime() + 24 * 60 * 60 * 1000);
    }
    return date;
  }

  /**
   * Safe bulk work-queue action: tenant-scoped, capped at 100 ids,
   * assign/status/markRead only. Unknown/other-tenant ids simply do
   * not count as updated.
   */
  async bulkConversations(dto: BulkConversationsDto) {
    const tenantId = requireTenantId();
    const ids = [...new Set(dto.ids ?? [])].filter(Boolean);
    if (!ids.length) throw new BadRequestException('ids must not be empty');
    if (ids.length > 100) throw new BadRequestException('At most 100 conversations per bulk action');
    const data: Record<string, unknown> = {};
    if (dto.action === 'assign') {
      if (dto.assignedToUserId === undefined) {
        throw new BadRequestException('assignedToUserId is required for assign');
      }
      if (dto.assignedToUserId) {
        const user = await this.prisma.userProfile.findFirst({
          where: { tenantId, id: dto.assignedToUserId, status: 'active' },
          select: { id: true },
        });
        if (!user) throw new NotFoundException('Assignee not found');
      }
      data.assignedToUserId = dto.assignedToUserId;
    } else if (dto.action === 'status') {
      if (!dto.status) throw new BadRequestException('status is required');
      data.status = dto.status;
      data.resolvedAt = dto.status === 'RESOLVED' ? new Date() : null;
    } else if (dto.action === 'markRead') {
      data.unreadCount = 0;
    } else {
      throw new BadRequestException('Unknown bulk action');
    }
    const result = await this.prisma.inboxConversation.updateMany({
      where: { tenantId, id: { in: ids } },
      data: data as never,
    });
    this.events?.publish({ type: 'inbox.updated', tenantId });
    return { updated: result.count, requested: ids.length };
  }

  async getConversation(id: string) {
    const tenantId = requireTenantId();
    const conversation = await this.prisma.inboxConversation.findFirst({
      where: { tenantId, id },
      include: {
        tags: { include: { tag: true } },
        connection: {
          select: {
            id: true, channel: true, displayName: true,
            externalAccountId: true, status: true,
            salesChannelEntityId: true,
            salesChannelEntity: {
              select: { id: true, name: true, platform: true, username: true, phone: true },
            },
          },
        },
      },
    });
    if (!conversation) throw new NotFoundException('Conversation not found');

    const [messagesDesc, messageCount, customerSummary] = await Promise.all([
      this.prisma.inboxMessage.findMany({
        where: { tenantId, conversationId: id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: THREAD_MESSAGE_LIMIT,
      }),
      this.prisma.inboxMessage.count({
        where: { tenantId, conversationId: id },
      }),
      this.customerSummary(conversation),
    ]);

    const named = await attachSenderNames(
      this.prisma as never,
      tenantId,
      [...messagesDesc].reverse() as never,
    );
    return {
      ...this.conversationView(conversation),
      messages: named.map((row) => realtimeMessage(row as never)),
      messageCount,
      customerSummary,
      responseTime: responseTimeStats(named as never),
      viewer: this.events?.viewerFor(tenantId, id) ?? null,
    };
  }

  /** Display name for a staff user (presence lock, auto-assign). */
  async staffName(userId: string): Promise<string> {
    const tenantId = requireTenantId();
    const user = await this.prisma.userProfile.findFirst({
      where: { tenantId, id: userId },
      select: { firstName: true, lastName: true },
    });
    return user ? `${user.firstName} ${user.lastName}`.trim() || 'Staff' : 'Staff';
  }

  async updateConversation(id: string, dto: UpdateConversationDto) {
    const tenantId = requireTenantId();
    const existing = await this.prisma.inboxConversation.findFirst({
      where: { tenantId, id },
    });
    if (!existing) throw new NotFoundException('Conversation not found');
    if (
      dto.assignedToUserId === undefined &&
      dto.status === undefined &&
      dto.markRead === undefined
    ) {
      throw new BadRequestException(
        'Provide assignedToUserId, status, or markRead',
      );
    }
    const data: Record<string, unknown> = {};
    if (dto.assignedToUserId !== undefined) {
      data.assignedToUserId = dto.assignedToUserId;
    }
    if (dto.status !== undefined) {
      data.status = dto.status;
      data.resolvedAt = dto.status === 'RESOLVED' ? new Date() : null;
    }
    if (dto.markRead) data.unreadCount = 0;

    const updated = await this.prisma.inboxConversation.update({
      where: { id },
      data: data as never,
      include: {
        tags: { include: { tag: true } },
        connection: {
          select: {
            id: true, channel: true, displayName: true,
            externalAccountId: true, status: true,
            salesChannelEntityId: true,
            salesChannelEntity: {
              select: { id: true, name: true, platform: true, username: true, phone: true },
            },
          },
        },
      },
    });
    if (dto.markRead) {
      this.events?.publish({
        type: 'inbox.read',
        tenantId,
        conversationId: id,
        channel: existing.channel,
        actor: 'admin',
      });
    }
    this.events?.publish({
      type: 'inbox.updated',
      tenantId,
      conversationId: id,
      channel: existing.channel,
    });
    return this.conversationView(updated);
  }

  /**
   * Staff media upload from the admin composer. Same chat-media
   * guardrails as the visitor path (allow-list, size/duration caps,
   * magic bytes, re-encode, per-conversation/per-tenant rate limit).
   */
  async uploadChatMedia(
    conversationId: string,
    file: {
      buffer: Buffer;
      mimetype: string;
      filename: string;
      size: number;
      durationSeconds?: number | null;
    },
    userId?: string,
  ) {
    await this.assertConversation(conversationId);
    if (!this.channels) throw new BadRequestException('Media upload is unavailable');
    return this.channels.staffUpload(conversationId, file, userId);
  }

  /**
   * Moderation: block (or restore) the media on one chat message.
   * Blocking keeps the message row and its text, but both admin and
   * visitor clients render the 'removed by the store' placeholder
   * instead of the file. Audited; the thread is republished so open
   * clients refresh. Deleting the Media row from the library has the
   * same visible effect via the 'expired' status at read time.
   */
  async setMessageMediaStatus(
    conversationId: string,
    messageId: string,
    status: 'blocked' | 'ok',
    userId?: string,
  ) {
    const tenantId = requireTenantId();
    await this.assertConversation(conversationId);
    const message = await this.prisma.inboxMessage.findFirst({
      where: { tenantId, conversationId, id: messageId },
    });
    if (!message) throw new NotFoundException('Message not found');
    const metadata = asRecord(message.metadata);
    const attachment = asRecord(metadata.attachment);
    if (!attachment.url) throw new BadRequestException('That message has no media');
    const nextMetadata = {
      ...metadata,
      attachment: { ...attachment, status },
    };
    const updated = await this.prisma.inboxMessage.update({
      where: { id: message.id },
      data: { metadata: nextMetadata as never },
    });
    await this.channels?.audit(
      tenantId,
      status === 'blocked' ? 'inbox.message.media.blocked' : 'inbox.message.media.restored',
      null,
      message.id,
      userId,
    );
    this.events?.publish({
      type: 'inbox.updated',
      tenantId,
      conversationId,
      channel: undefined,
    });
    const [named] = await attachSenderNames(this.prisma as never, tenantId, [updated] as never);
    return realtimeMessage(named as never);
  }

  async assertConversation(id: string) {
    const tenantId = requireTenantId();
    const conversation = await this.prisma.inboxConversation.findFirst({
      where: { tenantId, id },
      select: { id: true, channel: true },
    });
    if (!conversation) throw new NotFoundException('Conversation not found');
    return conversation;
  }

  async postMessage(id: string, dto: PostMessageDto, userId?: string) {
    const tenantId = requireTenantId();
    const body = dto.body?.trim() ?? '';
    const attachment = parseAttachment(dto.attachment);
    const catalog = dto.catalogProductIds?.length
      ? await this.resolveCatalogProducts(tenantId, dto.catalogProductIds)
      : null;
    if (!body && !attachment && !catalog) {
      throw new BadRequestException('body, attachment or catalog is required');
    }
    if (body.length > 10000) throw new BadRequestException('body must be at most 10000 characters');
    if (dto.direction === 'INTERNAL_NOTE' && (attachment || catalog)) {
      throw new BadRequestException('Internal notes are text only');
    }
    const conversation = await this.prisma.inboxConversation.findFirst({
      where: { tenantId, id },
    });
    if (!conversation) throw new NotFoundException('Conversation not found');
    // Per-channel micro add-on: an outbound reply uses the channel, an
    // internal note does not. (In the app the channels service is
    // always present; see InboxModule providers.)
    if (dto.direction === 'OUTBOUND') {
      this.channels?.assertChannelFeature(
        conversation.channel as InboxChannel,
      );
    }
    const clientMessageId = this.channels?.cleanClientMessageId(dto.clientMessageId);
    if (clientMessageId && this.channels) {
      const existing = await this.channels.findByClientMessageId(id, clientMessageId);
      if (existing) {
        // Idempotent resend. If the first attempt stored the row but
        // its enqueue failed, this retry is the heal path — without
        // re-enqueueing it returns success and the QUEUED message
        // never sends. Both queues dedupe by message id, so
        // re-enqueueing an already-queued job is a no-op.
        if (existing.direction === 'OUTBOUND' && existing.status === 'QUEUED') {
          await this.enqueueOutbound(tenantId, existing.id, userId);
        }
        return existing;
      }
    }

    let status: string;
    if (dto.direction === 'INTERNAL_NOTE') {
      status = 'RECORDED';
    } else {
      const connection =
        await this.prisma.inboxChannelConnection.findFirst({
          where: { tenantId, id: conversation.connectionId },
        });
      const websiteOk =
        conversation.channel === 'WEBSITE' && this.channels
          ? await this.channels.websiteChatEnabled(tenantId)
          : null;
      if (
        !connection ||
        (conversation.channel === 'WEBSITE'
          ? websiteOk === false
          : connection.status !== 'CONNECTED')
      ) {
        throw new ConflictException(
          conversation.channel === 'WEBSITE'
            ? 'Website live chat requires Unified Inbox + Storefront and must be turned on; the reply was not sent.'
            : `${conversation.channel} is not connected for this tenant; the reply was not sent. Connect the channel first, or add an internal note.`,
        );
      }
      // Website chat delivers through the database (SENT). External
      // channels queue for the provider send worker (QUEUED -> SENT /
      // DELIVERED / READ / FAILED via webhook statuses).
      status = conversation.channel === 'WEBSITE' ? 'SENT' : 'QUEUED';
    }

    // Reply quote: resolved + snapshotted atomically with the message.
    // A note may quote anything; a public reply may never quote a note.
    const quote = await resolveQuote(this.prisma as never, {
      tenantId,
      conversationId: id,
      replyToMessageId: dto.replyToMessageId,
      publicMessage: dto.direction === 'OUTBOUND',
    });

    const metadata = contentMetadata({ clientMessageId, attachment, catalog });
    const message = await this.prisma.inboxMessage.create({
      data: {
        tenantId,
        conversationId: id,
        direction: dto.direction,
        body,
        senderUserId: userId ?? null,
        status,
        ...quote,
        ...(metadata ? { metadata: metadata as never } : {}),
      },
    });

    if (dto.direction === 'OUTBOUND' && status === 'QUEUED') {
      await this.enqueueOutbound(tenantId, message.id, userId);
    }
    if (dto.direction === 'OUTBOUND') {
      await this.prisma.inboxConversation.update({
        where: { id },
        data: {
          lastMessageAt: message.createdAt,
          lastMessagePreview: richPreview({ body, attachment, catalog }),
          ...(conversation.firstResponseAt
            ? {}
            : { firstResponseAt: message.createdAt }),
          // First staff reply on an unassigned conversation auto-assigns
          // it to the replier. Never reassigns an assigned conversation.
          ...(!conversation.assignedToUserId && userId
            ? { assignedToUserId: userId }
            : {}),
        },
      });
    }
    // The ack + realtime event must already carry the author's name.
    const [named] = await attachSenderNames(this.prisma as never, tenantId, [message] as never);
    this.events?.publishMessage({ tenantId, channel: conversation.channel, message: named as never });
    return named as never;
  }

  /**
   * Enqueue one QUEUED outbound message to exactly ONE target per
   * tenant (SENDS.md rule 1): canary tenants go to the Go sender
   * queue, everyone else BullMQ. No fallback between them — a
   * message in both queues could double-send. Default config =
   * BullMQ for all. Both targets dedupe by message id, so calling
   * this again for the same message (idempotent resend) is safe.
   */
  private async enqueueOutbound(
    tenantId: string,
    messageId: string,
    userId?: string,
  ): Promise<void> {
    if (this.sendEnqueue?.usesGoSender(tenantId)) {
      await this.sendEnqueue.enqueueGoSend({ tenantId, messageId, userId });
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
    }
  }

  /**
   * Resolve admin-chosen product ids into a catalog snapshot (name, price,
   * image, product URL, active variants) stored on the message, so cards
   * render even if the product later changes or is deleted.
   */
  private async resolveCatalogProducts(
    tenantId: string,
    productIds: string[],
  ): Promise<{ products: CatalogProductItem[] }> {
    const ids = [...new Set(productIds.map((p) => p.trim()).filter(Boolean))].slice(0, 20);
    if (!ids.length) throw new BadRequestException('catalogProductIds is empty');
    const products = await this.prisma.product.findMany({
      where: { tenantId, id: { in: ids }, isActive: true },
      select: {
        id: true,
        name: true,
        slug: true,
        effectivePrice: true,
        salePrice: true,
        basePrice: true,
        images: true,
        variants: {
          where: { isActive: true },
          orderBy: { sortOrder: 'asc' },
          take: 20,
          select: { id: true, price: true, salePrice: true, image: true },
        },
      },
    });
    if (!products.length) throw new BadRequestException('No active products found');
    const byId = new Map(products.map((p) => [p.id, p]));
    // One batched attribute query for every product's variants instead
    // of one query per product (up to 20 sequential round-trips).
    const variantNames = await this.variantNames(
      tenantId,
      products.flatMap((p) => p.variants.map((v) => v.id)),
    );
    const items: CatalogProductItem[] = [];
    for (const id of ids) {
      const p = byId.get(id);
      if (!p) continue;
      const variants = p.variants.map((v) => ({
        variantId: v.id,
        variantName: variantNames.get(v.id) ?? '',
        price: Number(v.salePrice ?? v.price ?? p.salePrice ?? p.basePrice ?? 0),
      }));
      const firstImage = Array.isArray(p.images)
        ? (p.images as unknown[]).map((i) =>
            typeof i === 'string' ? i : (asRecord(i).url as string | undefined),
          ).find(Boolean)
        : undefined;
      const price = Number(p.salePrice ?? p.effectivePrice ?? p.basePrice ?? 0);
      items.push({
        productId: p.id,
        variantId: variants[0]?.variantId ?? null,
        variantName: variants[0]?.variantName ?? null,
        name: p.name,
        price,
        imageUrl: typeof firstImage === 'string' ? firstImage : null,
        url: `/product/${p.slug}`,
        variants: variants.length ? variants : null,
      });
    }
    if (!items.length) throw new BadRequestException('No active products found');
    return { products: items };
  }

  /** Human variant labels (e.g. "Red / L") from attribute values. */
  private async variantNames(
    tenantId: string,
    variantIds: string[],
  ): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    if (!variantIds.length) return names;
    const rows = await this.prisma.productVariantAttributeValue.findMany({
      where: { tenantId, variantId: { in: variantIds } },
      select: {
        variantId: true,
        attributeValue: { select: { value: true } },
      },
    });
    for (const row of rows) {
      const value = row.attributeValue?.value;
      if (!value) continue;
      names.set(
        row.variantId,
        names.get(row.variantId) ? `${names.get(row.variantId)} / ${value}` : value,
      );
    }
    return names;
  }

  // ── Tags ────────────────────────────────────────────────────────────

  async listTags() {
    const tenantId = requireTenantId();
    return this.prisma.inboxTag.findMany({
      where: { tenantId },
      orderBy: { name: 'asc' },
    });
  }

  async addConversationTag(id: string, dto: AddConversationTagDto) {
    const tenantId = requireTenantId();
    const name = dto.name?.trim();
    if (!name) throw new BadRequestException('name must not be empty');
    const conversation = await this.prisma.inboxConversation.findFirst({
      where: { tenantId, id },
      select: { id: true },
    });
    if (!conversation) throw new NotFoundException('Conversation not found');

    const tag = await this.prisma.inboxTag.upsert({
      where: { tenantId_name: { tenantId, name } },
      create: { tenantId, name, ...(dto.color ? { color: dto.color } : {}) },
      update: dto.color ? { color: dto.color } : {},
    });
    await this.prisma.inboxConversationTag.upsert({
      where: { conversationId_tagId: { conversationId: id, tagId: tag.id } },
      create: { tenantId, conversationId: id, tagId: tag.id },
      update: {},
    });
    return tag;
  }

  async removeConversationTag(id: string, tagId: string) {
    const tenantId = requireTenantId();
    const removed = await this.prisma.inboxConversationTag.deleteMany({
      where: { tenantId, conversationId: id, tagId },
    });
    if (removed.count === 0) {
      throw new NotFoundException('Tag is not on this conversation');
    }
    return { removed: true };
  }

  // ── Saved replies ───────────────────────────────────────────────────

  async listSavedReplies(channelParam?: string) {
    const tenantId = requireTenantId();
    const where: Record<string, unknown> = { tenantId };
    if (channelParam !== undefined) {
      const channel = this.assertChannel(channelParam);
      // Channel-specific replies plus the all-channel ones.
      where.OR = [{ channel }, { channel: null }];
    }
    return this.prisma.inboxSavedReply.findMany({
      where: where as never,
      orderBy: [{ isActive: 'desc' }, { title: 'asc' }],
    });
  }

  async createSavedReply(dto: CreateSavedReplyDto, userId?: string) {
    const tenantId = requireTenantId();
    const title = dto.title?.trim();
    const body = dto.body?.trim();
    if (!title) throw new BadRequestException('title must not be empty');
    if (!body) throw new BadRequestException('body must not be empty');
    return this.prisma.inboxSavedReply.create({
      data: {
        tenantId,
        title,
        body,
        channel: dto.channel ?? null,
        isActive: dto.isActive ?? true,
        createdByUserId: userId ?? null,
      },
    });
  }

  async updateSavedReply(id: string, dto: UpdateSavedReplyDto) {
    const tenantId = requireTenantId();
    await this.assertSavedReply(tenantId, id);
    const data: Record<string, unknown> = {};
    if (dto.title !== undefined) {
      if (!dto.title.trim())
        throw new BadRequestException('title must not be empty');
      data.title = dto.title.trim();
    }
    if (dto.body !== undefined) {
      if (!dto.body.trim())
        throw new BadRequestException('body must not be empty');
      data.body = dto.body.trim();
    }
    if (dto.channel !== undefined) data.channel = dto.channel;
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    if (Object.keys(data).length === 0) {
      throw new BadRequestException('Nothing to update');
    }
    return this.prisma.inboxSavedReply.update({
      where: { id },
      data: data as never,
    });
  }

  async deleteSavedReply(id: string) {
    const tenantId = requireTenantId();
    const removed = await this.prisma.inboxSavedReply.deleteMany({
      where: { tenantId, id },
    });
    if (removed.count === 0) throw new NotFoundException('Saved reply not found');
    return { removed: true };
  }

  private async assertSavedReply(tenantId: string, id: string) {
    const row = await this.prisma.inboxSavedReply.findFirst({
      where: { tenantId, id },
      select: { id: true },
    });
    if (!row) throw new NotFoundException('Saved reply not found');
  }

  // ── Auto-reply rules (tenant-configured only) ───────────────────────

  async listAutoReplyRules() {
    const tenantId = requireTenantId();
    return this.prisma.inboxAutoReplyRule.findMany({
      where: { tenantId },
      orderBy: { name: 'asc' },
    });
  }

  async createAutoReplyRule(dto: CreateAutoReplyRuleDto) {
    const tenantId = requireTenantId();
    const name = dto.name?.trim();
    const replyBody = dto.replyBody?.trim();
    if (!name) throw new BadRequestException('name must not be empty');
    if (!replyBody)
      throw new BadRequestException('replyBody must not be empty');
    const triggerKeywords = this.cleanKeywords(dto.triggerKeywords);
    const isEnabled = dto.isEnabled ?? false;
    if (isEnabled && triggerKeywords.length === 0) {
      throw new BadRequestException(
        'An enabled auto-reply rule needs at least one trigger keyword',
      );
    }
    return this.prisma.inboxAutoReplyRule.create({
      data: {
        tenantId,
        name,
        triggerKeywords,
        replyBody,
        channel: dto.channel ?? null,
        isEnabled,
      },
    });
  }

  async updateAutoReplyRule(id: string, dto: UpdateAutoReplyRuleDto) {
    const tenantId = requireTenantId();
    const existing = await this.prisma.inboxAutoReplyRule.findFirst({
      where: { tenantId, id },
    });
    if (!existing) throw new NotFoundException('Auto-reply rule not found');
    const data: Record<string, unknown> = {};
    if (dto.name !== undefined) {
      if (!dto.name.trim())
        throw new BadRequestException('name must not be empty');
      data.name = dto.name.trim();
    }
    if (dto.replyBody !== undefined) {
      if (!dto.replyBody.trim())
        throw new BadRequestException('replyBody must not be empty');
      data.replyBody = dto.replyBody.trim();
    }
    if (dto.triggerKeywords !== undefined) {
      data.triggerKeywords = this.cleanKeywords(dto.triggerKeywords);
    }
    if (dto.channel !== undefined) data.channel = dto.channel;
    if (dto.isEnabled !== undefined) data.isEnabled = dto.isEnabled;
    if (Object.keys(data).length === 0) {
      throw new BadRequestException('Nothing to update');
    }
    const nextEnabled =
      (data.isEnabled as boolean | undefined) ?? existing.isEnabled;
    const nextKeywords =
      (data.triggerKeywords as string[] | undefined) ??
      existing.triggerKeywords;
    if (nextEnabled && nextKeywords.length === 0) {
      throw new BadRequestException(
        'An enabled auto-reply rule needs at least one trigger keyword',
      );
    }
    return this.prisma.inboxAutoReplyRule.update({
      where: { id },
      data: data as never,
    });
  }

  async deleteAutoReplyRule(id: string) {
    const tenantId = requireTenantId();
    const removed = await this.prisma.inboxAutoReplyRule.deleteMany({
      where: { tenantId, id },
    });
    if (removed.count === 0)
      throw new NotFoundException('Auto-reply rule not found');
    return { removed: true };
  }

  private cleanKeywords(keywords?: string[]): string[] {
    return [
      ...new Set(
        (keywords ?? []).map((k) => k.trim().toLowerCase()).filter(Boolean),
      ),
    ];
  }

  // ── Staff ───────────────────────────────────────────────────────────

  async staffCandidates() {
    const tenantId = requireTenantId();
    const users = await this.prisma.userProfile.findMany({
      where: { tenantId, status: 'active' },
      select: { id: true, firstName: true, lastName: true, betterAuthUserId: true },
      orderBy: { firstName: 'asc' },
    });
    // Identity collapse (2026-12-07): role comes from org membership —
    // only superadmin/admin/employee members are staff candidates.
    if (!this.centralAuth) return [];
    const members = await this.centralAuth.listOrganizationMembersInternal(
      this.centralAuth.resolveTenantIdForOrg(),
    );
    const staffRoles = new Map<string, string>();
    for (const m of members) {
      const role = mapOrgRoleToUserRole(m.role);
      if (role === 'superadmin' || role === 'admin' || role === 'employee') {
        staffRoles.set(m.userId, role);
      }
    }
    return users
      .filter((u) => u.betterAuthUserId && staffRoles.has(u.betterAuthUserId))
      .map((u) => ({
        id: u.id,
        name: `${u.firstName} ${u.lastName}`.trim(),
        role: staffRoles.get(u.betterAuthUserId as string),
      }));
  }

  async staffPerformance() {
    const tenantId = requireTenantId();
    // First-response average as one SQL aggregate grouped by assignee
    // (was: every assigned conversation with a first response read
    // into memory and averaged in JS — unbounded as history grows).
    // Same rows counted: assigned + firstResponseAt present, explicit
    // tenant_id predicate on top of RLS (raw SQL names the column
    // tenant_id, per ci-guards). AVG over the interval keeps negative
    // values if data ever has firstResponseAt before createdAt, as
    // the JS subtraction did.
    type FirstResponseRow = {
      assignedToUserId: string;
      firstResponseCount: number;
      avgFirstResponseMs: string | number | null;
    };
    const [counts, responded] = await Promise.all([
      this.prisma.inboxConversation.groupBy({
        by: ['assignedToUserId', 'status'],
        where: { tenantId, assignedToUserId: { not: null } },
        _count: { _all: true },
      }),
      this.prisma.$queryRawUnsafe<FirstResponseRow[]>(
        `SELECT "assignedToUserId" AS "assignedToUserId",
                COUNT(*)::int AS "firstResponseCount",
                AVG(EXTRACT(EPOCH FROM ("firstResponseAt" - "createdAt")) * 1000) AS "avgFirstResponseMs"
         FROM "InboxConversation"
         WHERE tenant_id = $1::uuid
           AND "assignedToUserId" IS NOT NULL
           AND "firstResponseAt" IS NOT NULL
         GROUP BY "assignedToUserId"`,
        tenantId,
      ),
    ]);

    interface Perf {
      userId: string;
      assigned: number;
      open: number;
      pending: number;
      resolved: number;
      avgFirstResponseMs: number | null;
      firstResponseCount: number;
    }
    const byUser = new Map<string, Perf>();
    const entry = (userId: string): Perf => {
      let e = byUser.get(userId);
      if (!e) {
        e = {
          userId,
          assigned: 0,
          open: 0,
          pending: 0,
          resolved: 0,
          avgFirstResponseMs: null,
          firstResponseCount: 0,
        };
        byUser.set(userId, e);
      }
      return e;
    };
    for (const row of counts) {
      if (!row.assignedToUserId) continue;
      const e = entry(row.assignedToUserId);
      e.assigned += row._count._all;
      if (row.status === 'OPEN') e.open += row._count._all;
      if (row.status === 'PENDING') e.pending += row._count._all;
      if (row.status === 'RESOLVED') e.resolved += row._count._all;
    }
    for (const row of responded ?? []) {
      if (!row.assignedToUserId) continue;
      const e = entry(row.assignedToUserId);
      e.avgFirstResponseMs =
        row.avgFirstResponseMs === null ||
        row.avgFirstResponseMs === undefined
          ? null
          : Number(row.avgFirstResponseMs);
      e.firstResponseCount = Number(row.firstResponseCount) || 0;
    }

    const userIds = [...byUser.keys()];
    const users = userIds.length
      ? await this.prisma.userProfile.findMany({
          where: { tenantId, id: { in: userIds } },
          select: { id: true, firstName: true, lastName: true },
        })
      : [];
    const names = new Map(
      users.map((u) => [u.id, `${u.firstName} ${u.lastName}`.trim()]),
    );

    return [...byUser.values()]
      .map((e) => ({
        userId: e.userId,
        name: names.get(e.userId) ?? null,
        assigned: e.assigned,
        open: e.open,
        pending: e.pending,
        resolved: e.resolved,
        avgFirstResponseMinutes:
          e.firstResponseCount > 0 && e.avgFirstResponseMs !== null
            ? Math.round((e.avgFirstResponseMs / 60000) * 10) / 10
            : null,
        firstResponseSampleSize: e.firstResponseCount,
      }))
      .sort((a, b) => b.resolved - a.resolved || b.assigned - a.assigned);
  }

  // ── Customer order summary ──────────────────────────────────────────

  /**
   * ERP context for the thread. Phone identity is matched on ALL stored
   * forms (+880… / 880… / 01…) and on every order phone column
   * (customerPhone, guestPhone, secondaryPhone) plus linked phones.
   * A guest order's phone lives in guestPhone with a null customerId,
   * so matching on customerId or one exact phone form alone showed
   * "0 orders" for customers with real order history. Uncertain
   * identity is still never merged on a guess (roadmap §7): only an
   * exact normalized-phone match links history.
   */
  /**
   * Canonical customer identity for a conversation: linked customerId
   * first, else the primary phone in any stored form, else a linked
   * (secondary) phone. Shared by the profile panel and one-click collect.
   */
  private async resolveCustomerProfile(conversation: {
    customerId: string | null;
    customerPhone: string | null;
  }): Promise<{ id: string; name: string; phone: string; email?: string | null; dateOfBirth?: Date | null; company?: string | null } | null> {
    const tenantId = requireTenantId();
    const variants = conversation.customerPhone
      ? phoneVariants(conversation.customerPhone)
      : [];
    let profile: { id: string; name: string; phone: string; email?: string | null; dateOfBirth?: Date | null; company?: string | null } | null = null;
    if (conversation.customerId) {
      profile = await this.prisma.customerProfile.findFirst({
        where: { tenantId, id: conversation.customerId },
        select: { id: true, name: true, phone: true, email: true, dateOfBirth: true, company: true },
      });
    }
    if (!profile && variants.length) {
      // Primary phone in any stored form, or a linked (secondary) phone.
      const linked = await this.prisma.customerPhone.findFirst({
        where: { tenantId, phone: { in: variants } },
        select: { customerProfile: { select: { id: true, name: true, phone: true, email: true, dateOfBirth: true, company: true } } },
      });
      profile =
        linked?.customerProfile ??
        (await this.prisma.customerProfile.findFirst({
          where: { tenantId, phone: { in: variants } },
          select: { id: true, name: true, phone: true, email: true, dateOfBirth: true, company: true },
        }));
    }
    return profile;
  }

  /**
   * One-click collect: save a value a customer wrote in a message onto
   * their profile — email → profile email, phone → secondary phone,
   * address → shipping address, birthday/company → profile columns.
   * Staff-only (edit_inbox). The value must appear in the cited message,
   * is normalized (phone → +880…, birthday → ISO date), deduped (already
   * saved → {duplicate:true}, no write), and audited. No profile row yet
   * → one is created from the conversation's phone/name so the collect
   * still lands on the right customer.
   *
   * Verify-only kinds never write: order / payment / product look the
   * value up and return the match (or no_match). Attaching a transaction
   * or order id to an order from a chat line alone would be guessing —
   * there is no conversation→order link field, so the match is shown and
   * staff opens the order instead. Product matches return the catalog
   * row so staff can add it to an order from the chat.
   *
   * NOT collected: social handle (no profile field, and a handle alone
   * does not identify an account) — never guess wildly.
   */
  async collectFromMessage(
    conversationId: string,
    dto: {
      kind: 'email' | 'phone' | 'address' | 'birthday' | 'company' | 'order' | 'payment' | 'product';
      value: string;
      messageId?: string;
      sourceText?: string;
    },
    userId?: string,
  ) {
    const tenantId = requireTenantId();
    const conversation = await this.prisma.inboxConversation.findFirst({
      where: { tenantId, id: conversationId },
      select: { id: true, channel: true, customerId: true, customerPhone: true, customerName: true },
    });
    if (!conversation) throw new NotFoundException('Conversation not found');
    const rawValue = dto.value?.trim() ?? '';
    if (!rawValue) throw new BadRequestException('value is required');
    if (dto.messageId) {
      const message = await this.prisma.inboxMessage.findFirst({
        where: { tenantId, conversationId, id: dto.messageId },
        select: { body: true },
      });
      if (!message) throw new NotFoundException('Message not found');
      const haystack = message.body ?? '';
      const needle = (dto.sourceText ?? rawValue).trim();
      const appears =
        dto.kind === 'phone'
          ? phoneVariants(rawValue).some((v) => haystack.includes(v)) ||
            haystack.includes(rawValue.replace(/\D/g, '').slice(-11))
          : haystack.toLowerCase().includes(needle.toLowerCase());
      if (!appears) throw new BadRequestException('That value is not in the message');
    }
    // ── Verify-only kinds: look up, never write. ──────────────────
    if (dto.kind === 'order') {
      const order = await this.prisma.order.findFirst({
        where: {
          tenantId,
          OR: [{ displayId: rawValue }, { courierTrackingCode: rawValue }],
        } as never,
        select: { id: true, displayId: true, total: true, paymentStatus: true },
      });
      if (!order) return { ok: true, kind: 'order', value: rawValue, match: null };
      const statusRow = await this.prisma.order.findFirst({
        where: { tenantId, id: order.id },
        select: { status: { select: { name: true } } },
      });
      return {
        ok: true,
        kind: 'order',
        value: rawValue,
        match: {
          orderId: order.id,
          displayId: order.displayId,
          total: Number(order.total ?? 0),
          paymentStatus: order.paymentStatus,
          status: statusRow?.status?.name ?? null,
        },
      };
    }
    if (dto.kind === 'payment') {
      const payment = await this.prisma.payment.findFirst({
        where: { tenantId, transactionId: rawValue },
        select: { id: true, orderId: true, amount: true, gatewayCode: true, status: true },
      });
      if (!payment) return { ok: true, kind: 'payment', value: rawValue, match: null };
      const order = await this.prisma.order.findFirst({
        where: { tenantId, id: payment.orderId },
        select: { displayId: true },
      });
      return {
        ok: true,
        kind: 'payment',
        value: rawValue,
        match: {
          paymentId: payment.id,
          orderId: payment.orderId,
          displayId: order?.displayId ?? null,
          amount: Number(payment.amount ?? 0),
          gatewayCode: payment.gatewayCode,
          status: payment.status,
        },
      };
    }
    if (dto.kind === 'product') {
      const product = await this.prisma.product.findFirst({
        where: { tenantId, sku: { equals: rawValue, mode: 'insensitive' } },
        select: { id: true, name: true, slug: true, salePrice: true, basePrice: true, effectivePrice: true, images: true },
      });
      if (!product) return { ok: true, kind: 'product', value: rawValue, match: null };
      const images = Array.isArray(product.images) ? product.images : [];
      const firstImage = images[0];
      const firstImageObj =
        firstImage && typeof firstImage === 'object' && !Array.isArray(firstImage)
          ? (firstImage as Record<string, unknown>)
          : null;
      const imageUrl =
        typeof firstImage === 'string'
          ? firstImage
          : typeof firstImageObj?.url === 'string'
            ? firstImageObj.url
            : null;
      return {
        ok: true,
        kind: 'product',
        value: rawValue,
        match: {
          productId: product.id,
          name: product.name,
          price: Number(product.salePrice ?? product.effectivePrice ?? product.basePrice ?? 0),
          imageUrl,
          url: `/product/${product.slug}`,
        },
      };
    }
    // ── Write kinds: resolve (or create) the profile, then save. ──
    let profile = await this.resolveCustomerProfile(conversation);
    if (!profile) {
      const phone = conversation.customerPhone
        ? normalizePhone(conversation.customerPhone)
        : null;
      if (!phone) throw new BadRequestException('No customer linked to this conversation');
      profile = await this.prisma.customerProfile.create({
        data: { phone, name: conversation.customerName?.trim() || 'Customer' },
        select: { id: true, name: true, phone: true, email: true, dateOfBirth: true, company: true },
      });
    }
    let value = rawValue;
    let duplicate = false;
    if (dto.kind === 'email') {
      value = rawValue.toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)) {
        throw new BadRequestException('Not a valid email address');
      }
      if (profile.email?.toLowerCase() === value) {
        duplicate = true;
      } else {
        await this.prisma.customerProfile.update({
          where: { id: profile.id },
          data: { email: value },
        });
      }
    } else if (dto.kind === 'phone') {
      const normalized = normalizePhone(rawValue);
      if (!normalized) throw new BadRequestException('Not a valid BD mobile number');
      value = normalized;
      const ownVariants = phoneVariants(profile.phone);
      if (ownVariants.includes(normalized)) {
        duplicate = true;
      } else {
        const existing = await this.prisma.customerPhone.findFirst({
          where: { tenantId, phone: normalized },
          select: { customerProfileId: true },
        });
        if (existing?.customerProfileId === profile.id) {
          duplicate = true;
        } else if (existing) {
          throw new ConflictException('That number belongs to another customer');
        } else {
          await this.prisma.customerPhone.create({
            data: { customerProfileId: profile.id, phone: normalized, source: 'secondary' },
          });
        }
      }
    } else if (dto.kind === 'birthday') {
      const parsed = parseCollectBirthday(rawValue);
      if (!parsed) throw new BadRequestException('Not a valid birthday (YYYY-MM-DD)');
      value = parsed;
      const stored = profile.dateOfBirth
        ? new Date(profile.dateOfBirth).toISOString().slice(0, 10)
        : null;
      if (stored === parsed) {
        duplicate = true;
      } else {
        await this.prisma.customerProfile.update({
          where: { id: profile.id },
          data: { dateOfBirth: new Date(`${parsed}T00:00:00.000Z`) },
        });
      }
    } else if (dto.kind === 'company') {
      if (value.length < 2 || value.length > 120) {
        throw new BadRequestException('Company must be 2–120 characters');
      }
      if (profile.company?.toLowerCase() === value.toLowerCase()) {
        duplicate = true;
      } else {
        await this.prisma.customerProfile.update({
          where: { id: profile.id },
          data: { company: value },
        });
      }
    } else {
      // address → default shipping address (first one wins the default).
      // Dedupe uses the address book's own fingerprint hash so a collected
      // address never duplicates one the customer already has.
      if (value.length < 5 || value.length > 500) {
        throw new BadRequestException('Address must be 5–500 characters');
      }
      const hash = addressFingerprint({
        fullName: profile.name,
        phone: profile.phone,
        addressLine: value,
        country: 'Bangladesh',
      });
      const existing = await this.prisma.customerAddress.findFirst({
        where: { customerProfileId: profile.id, type: 'SHIPPING', normalizedHash: hash },
        select: { id: true },
      });
      if (existing) {
        duplicate = true;
      } else {
        const hasDefault = await this.prisma.customerAddress.findFirst({
          where: { tenantId, customerProfileId: profile.id, type: 'SHIPPING', isDefault: true },
          select: { id: true },
        });
        await this.prisma.customerAddress.create({
          data: {
            customerProfileId: profile.id,
            type: 'SHIPPING',
            fullName: profile.name,
            phone: profile.phone,
            addressLine: value,
            normalizedHash: hash,
            isDefault: !hasDefault,
          },
        });
      }
    }
    if (!duplicate) {
      await this.channels?.audit(
        tenantId,
        `collect_customer_${dto.kind}`,
        conversation.channel,
        null,
        userId,
      );
    }
    const customer = await this.customerSummary({
      customerId: profile.id,
      customerPhone: profile.phone,
    });
    return { ok: true, kind: dto.kind, value, duplicate, customer };
  }

  private async customerSummary(conversation: {
    customerId: string | null;
    customerPhone: string | null;
  }) {
    const tenantId = requireTenantId();
    const variants = conversation.customerPhone
      ? phoneVariants(conversation.customerPhone)
      : [];
    const profile = await this.resolveCustomerProfile(conversation);

    // Orders match by linked customer OR by phone in any order phone
    // column, in any stored form. Guest orders (customerId null,
    // guestPhone set) are included — that was the "0 orders" bug.
    const orderWhere: Record<string, unknown> | null =
      profile || variants.length
        ? {
            tenantId,
            OR: [
              ...(profile ? [{ customerId: profile.id }] : []),
              ...(variants.length
                ? [
                    { customerPhone: { in: variants } },
                    { guestPhone: { in: variants } },
                    { secondaryPhone: { in: variants } },
                  ]
                : []),
            ],
          }
        : null;

    if (!orderWhere) {
      return {
        matched: false,
        customer: null,
        totalOrders: 0,
        byStatus: {},
        delivered: 0,
        deliveredRatio: null,
        returnedCancelledFailed: 0,
        returnedCancelledFailedRatio: null,
        recentOrders: [],
        email: null,
        dateOfBirth: null,
        company: null,
        address: null,
        firstOrderAt: null,
        lastOrderAt: null,
        totalSpent: 0,
        firstSeenAt: null,
        lastSeenAt: null,
        totalConversations: 0,
      };
    }

    const [grouped, recentOrders, addressRow, conversationRange] =
      await Promise.all([
        this.prisma.order.groupBy({
          by: ['statusId'],
          where: orderWhere as never,
          _count: { _all: true },
        }),
        this.prisma.order.findMany({
          where: orderWhere as never,
          orderBy: { createdAt: 'desc' },
          take: 10,
          select: {
            id: true,
            displayId: true,
            total: true,
            paymentStatus: true,
            createdAt: true,
            shippingAddress: true,
            status: { select: { name: true } },
          },
        }),
        // Delivery address: default address book entry first, else the
        // latest order's shipping snapshot. Never invented.
        profile
          ? this.prisma.customerAddress.findFirst({
              where: { tenantId, customerProfileId: profile.id },
              orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
              select: { addressLine: true, area: true, thana: true, district: true },
            })
          : Promise.resolve(null),
        this.prisma.inboxConversation.aggregate({
          where: {
            tenantId,
            ...(profile
              ? { customerId: profile.id }
              : variants.length
                ? { customerPhone: { in: variants } }
                : {}),
          },
          _min: { createdAt: true },
          _max: { createdAt: true },
          _count: { _all: true },
        }),
      ]);

    const statusIds = grouped.map((g) => g.statusId);
    const statuses = statusIds.length
      ? await this.prisma.orderStatus.findMany({
          where: { tenantId, id: { in: statusIds } },
          select: { id: true, name: true },
        })
      : [];
    const nameById = new Map(statuses.map((s) => [s.id, s.name]));

    const byStatus: Record<string, number> = {};
    let totalOrders = 0;
    for (const row of grouped) {
      const name = nameById.get(row.statusId) ?? 'Unknown';
      byStatus[name] = (byStatus[name] ?? 0) + row._count._all;
      totalOrders += row._count._all;
    }
    const sumOf = (names: string[]) =>
      names.reduce((acc, n) => acc + (byStatus[n] ?? 0), 0);
    const delivered = sumOf(DELIVERED_STATUSES);
    const returnedCancelledFailed = sumOf(RETURNED_CANCELLED_FAILED_STATUSES);
    const ratio = (n: number) =>
      totalOrders > 0 ? Math.round((n / totalOrders) * 10000) / 10000 : null;

    const formatAddress = (parts: (string | null | undefined)[]) =>
      parts.filter(Boolean).join(', ') || null;
    const latestShipping = (recentOrders[0]?.shippingAddress ?? null) as Record<
      string,
      unknown
    > | null;
    const address = addressRow
      ? formatAddress([
          addressRow.addressLine,
          addressRow.area,
          addressRow.thana,
          addressRow.district,
        ])
      : latestShipping
        ? formatAddress([
            typeof latestShipping.address === 'string'
              ? (latestShipping.address as string)
              : typeof latestShipping.addressLine === 'string'
                ? (latestShipping.addressLine as string)
                : null,
            typeof latestShipping.area === 'string'
              ? (latestShipping.area as string)
              : null,
            typeof latestShipping.thana === 'string'
              ? (latestShipping.thana as string)
              : null,
            typeof latestShipping.district === 'string'
              ? (latestShipping.district as string)
              : null,
            typeof latestShipping.city === 'string'
              ? (latestShipping.city as string)
              : null,
          ])
        : null;

    // Total spend across ALL matched orders (not just the recent 10).
    const spentAgg = await this.prisma.order.aggregate({
      where: orderWhere as never,
      _sum: { total: true },
      _min: { createdAt: true },
      _max: { createdAt: true },
    });

    return {
      matched: profile !== null,
      customer: profile,
      totalOrders,
      byStatus,
      delivered,
      deliveredRatio: ratio(delivered),
      returnedCancelledFailed,
      returnedCancelledFailedRatio: ratio(returnedCancelledFailed),
      recentOrders: recentOrders.map((o) => ({
        id: o.id,
        displayId: o.displayId,
        total: o.total,
        paymentStatus: o.paymentStatus,
        status: o.status.name,
        createdAt: o.createdAt,
      })),
      email: profile?.email ?? null,
      dateOfBirth: profile?.dateOfBirth ?? null,
      company: profile?.company ?? null,
      address,
      firstOrderAt: spentAgg._min.createdAt ?? null,
      lastOrderAt: spentAgg._max.createdAt ?? null,
      totalSpent: Number(spentAgg._sum.total ?? 0),
      firstSeenAt: conversationRange._min.createdAt ?? null,
      lastSeenAt: conversationRange._max.createdAt ?? null,
      totalConversations: conversationRange._count._all ?? 0,
    };
  }

  // ── Helpers ─────────────────────────────────────────────────────────

  private assertChannel(value: string): InboxChannel {
    const channel = value?.toUpperCase();
    if (!(INBOX_CHANNELS as readonly string[]).includes(channel)) {
      throw new BadRequestException(
        `channel must be one of ${INBOX_CHANNELS.join(', ')}`,
      );
    }
    return channel as InboxChannel;
  }

  private conversationView<
    T extends {
      tags?: { tag: unknown }[];
      connection?: {
        id: string;
        displayName?: string | null;
        salesChannelEntityId?: string | null;
        salesChannelEntity?: {
          id: string;
          name: string;
          username?: string | null;
          phone?: string | null;
        } | null;
      } | null;
      status?: string;
      unreadCount?: number;
      assignedToUserId?: string | null;
      lastMessageAt?: Date | string | null;
    },
  >(row: T) {
    const { tags, ...rest } = row;
    const lastMessageAt = row.lastMessageAt
      ? new Date(row.lastMessageAt).getTime()
      : null;
    const waiting =
      row.status !== 'RESOLVED' &&
      (row.unreadCount ?? 0) > 0 &&
      lastMessageAt !== null &&
      !Number.isNaN(lastMessageAt);
    const waitingMinutes = waiting
      ? Math.max(0, Math.floor((Date.now() - (lastMessageAt as number)) / 60000))
      : null;
    // Operational priority from real queue facts only (unread age +
    // ownership); it is a sort/badge aid, not a promised SLA.
    const priority =
      waitingMinutes !== null && waitingMinutes >= 60
        ? 'urgent'
        : waitingMinutes !== null &&
            (waitingMinutes >= 15 || !row.assignedToUserId)
          ? 'high'
          : 'normal';
    return {
      ...rest,
      tags: (tags ?? []).map((t) => t.tag),
      accountName: row.connection?.displayName ?? null,
      salesChannelEntityId:
        row.connection?.salesChannelEntityId ??
        row.connection?.salesChannelEntity?.id ??
        null,
      salesChannelEntityName: row.connection?.salesChannelEntity?.name ?? null,
      salesChannelEntityUsername:
        row.connection?.salesChannelEntity?.username ?? null,
      salesChannelEntityPhone: row.connection?.salesChannelEntity?.phone ?? null,
      waitingMinutes,
      priority,
    };
  }

  private encodeCursor(input: {
    sort: string;
    at: Date;
    id: string;
    unreadCount?: number;
  }): string {
    return Buffer.from(
      JSON.stringify({
        sort: input.sort,
        u: input.at.toISOString(),
        id: input.id,
        unreadCount: input.unreadCount ?? 0,
      }),
      'utf8',
    ).toString('base64url');
  }

  private decodeCursor(cursor: string): {
    sort?: string;
    at: Date;
    id: string;
    unreadCount?: number;
  } {
    try {
      const parsed = JSON.parse(
        Buffer.from(cursor, 'base64url').toString('utf8'),
      );
      const at = new Date(parsed.u);
      if (!parsed.id || Number.isNaN(at.getTime())) throw new Error();
      return {
        sort: parsed.sort ? String(parsed.sort) : undefined,
        at,
        id: String(parsed.id),
        unreadCount:
          typeof parsed.unreadCount === 'number' ? parsed.unreadCount : 0,
      };
    } catch {
      throw new BadRequestException('Invalid cursor');
    }
  }
}
