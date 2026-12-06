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
import { PrismaService } from '../prisma/prisma.service';
import { requireTenantId } from '../tenancy/tenant-context';
import {
  AddConversationTagDto,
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

@Injectable()
export class InboxService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly channels?: InboxChannelsService,
    @Optional() private readonly events?: InboxEventsService,
    @Optional()
    @InjectQueue('inbox-send')
    private readonly sendQueue?: Queue,
  ) {}

  // ── Overview ────────────────────────────────────────────────────────

  async overview() {
    const tenantId = requireTenantId();
    const [byStatusRows, byChannelRows, unread, awaitingReply, unassigned] =
      await Promise.all([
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

    return {
      total: Object.values(byStatus).reduce((a, b) => a + b, 0),
      byStatus,
      byChannel,
      unreadTotal: unread._sum.unreadCount ?? 0,
      awaitingReply,
      unassigned,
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
      // credentialRef is deliberately never exposed.
    };
  }

  async listChannels() {
    if (this.channels) return this.channels.listChannels();
    const tenantId = requireTenantId();
    const connections = await this.prisma.inboxChannelConnection.findMany({
      where: { tenantId },
    });
    const byChannel = new Map(connections.map((c) => [c.channel, c]));
    return INBOX_CHANNELS.map((channel) =>
      this.channelState(channel, byChannel.get(channel) ?? null),
    );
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

  async connectIntent(channelParam: string) {
    if (this.channels) return this.channels.connectIntent(channelParam);
    const tenantId = requireTenantId();
    const channel = this.assertChannel(channelParam);
    if (channel === 'WEBSITE') {
      throw new BadRequestException(
        'Website chat does not use OAuth; use POST inbox/channels/website/enable',
      );
    }
    const connection = await this.prisma.inboxChannelConnection.findFirst({
      where: { tenantId, channel },
    });
    return {
      ...this.channelState(channel, connection),
      oauthConfigured: false,
      connectUrl: null,
      message: `Platform OAuth for ${channel} is not configured yet; the channel cannot be connected from here until EcoMate enables it.`,
    };
  }

  async disconnectConnection(connectionId: string, actorUserId?: string) {
    if (!this.channels) throw new NotFoundException('Connection not found');
    return this.channels.disconnect(connectionId, actorUserId);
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
    return { items: rows, nextCursor: null };
  }

  // ── Conversations ───────────────────────────────────────────────────

  async listConversations(query: {
    search?: string;
    channel?: string;
    status?: string;
    assigned?: string;
    cursor?: string;
    limit?: number;
  }) {
    const tenantId = requireTenantId();
    const limit = Math.min(100, Math.max(1, query.limit || 30));
    const where: Record<string, unknown> = { tenantId };

    if (query.channel !== undefined) {
      where.channel = this.assertChannel(query.channel);
    }
    if (query.status !== undefined) {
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
    if (query.assigned !== undefined && query.assigned !== '') {
      where.assignedToUserId =
        query.assigned === 'unassigned' ? null : query.assigned;
    }
    const search = query.search?.trim();
    if (search) {
      where.OR = [
        { customerName: { contains: search, mode: 'insensitive' } },
        { customerPhone: { contains: search } },
        { lastMessagePreview: { contains: search, mode: 'insensitive' } },
        { externalThreadId: { contains: search } },
      ];
    }
    if (query.cursor) {
      const { updatedAt, id } = this.decodeCursor(query.cursor);
      // Keyset page over (updatedAt desc, id desc). ANDed with the
      // filters above so search/filter + cursor compose.
      where.AND = [
        {
          OR: [
            { updatedAt: { lt: updatedAt } },
            { updatedAt, id: { lt: id } },
          ],
        },
      ];
    }

    const rows = await this.prisma.inboxConversation.findMany({
      where: where as never,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      include: { tags: { include: { tag: true } } },
    });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      data: page.map((row) => this.conversationView(row)),
      nextCursor:
        rows.length > limit && last
          ? this.encodeCursor(last.updatedAt, last.id)
          : null,
      limit,
    };
  }

  async getConversation(id: string) {
    const tenantId = requireTenantId();
    const conversation = await this.prisma.inboxConversation.findFirst({
      where: { tenantId, id },
      include: { tags: { include: { tag: true } } },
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

    return {
      ...this.conversationView(conversation),
      messages: [...messagesDesc].reverse(),
      messageCount,
      customerSummary,
    };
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
      include: { tags: { include: { tag: true } } },
    });
    return this.conversationView(updated);
  }

  async postMessage(id: string, dto: PostMessageDto, userId?: string) {
    const tenantId = requireTenantId();
    const body = dto.body?.trim();
    if (!body) throw new BadRequestException('body must not be empty');
    const conversation = await this.prisma.inboxConversation.findFirst({
      where: { tenantId, id },
    });
    if (!conversation) throw new NotFoundException('Conversation not found');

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

    const message = await this.prisma.inboxMessage.create({
      data: {
        tenantId,
        conversationId: id,
        direction: dto.direction,
        body,
        senderUserId: userId ?? null,
        status,
      },
    });

    if (dto.direction === 'OUTBOUND' && status === 'QUEUED' && this.sendQueue) {
      await this.sendQueue.add(
        'send',
        { tenantId, messageId: message.id },
        {
          jobId: `inbox-send-${message.id}`,
          attempts: 5,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: 100,
          removeOnFail: 100,
        },
      );
    }
    if (dto.direction === 'OUTBOUND') {
      await this.prisma.inboxConversation.update({
        where: { id },
        data: {
          lastMessageAt: message.createdAt,
          lastMessagePreview: body.slice(0, 200),
          ...(conversation.firstResponseAt
            ? {}
            : { firstResponseAt: message.createdAt }),
        },
      });
    }
    this.events?.publish({
      type: 'inbox.updated',
      tenantId,
      conversationId: id,
      channel: conversation.channel,
    });
    return message;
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
      where: {
        tenantId,
        role: { in: ['superadmin', 'admin', 'employee'] },
        status: 'active',
      },
      select: { id: true, firstName: true, lastName: true, role: true },
      orderBy: { firstName: 'asc' },
    });
    return users.map((u) => ({
      id: u.id,
      name: `${u.firstName} ${u.lastName}`.trim(),
      role: u.role,
    }));
  }

  async staffPerformance() {
    const tenantId = requireTenantId();
    const [counts, responded] = await Promise.all([
      this.prisma.inboxConversation.groupBy({
        by: ['assignedToUserId', 'status'],
        where: { tenantId, assignedToUserId: { not: null } },
        _count: { _all: true },
      }),
      this.prisma.inboxConversation.findMany({
        where: {
          tenantId,
          assignedToUserId: { not: null },
          firstResponseAt: { not: null },
        },
        select: {
          assignedToUserId: true,
          createdAt: true,
          firstResponseAt: true,
        },
      }),
    ]);

    interface Perf {
      userId: string;
      assigned: number;
      open: number;
      pending: number;
      resolved: number;
      firstResponseTotalMs: number;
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
          firstResponseTotalMs: 0,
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
    for (const row of responded) {
      if (!row.assignedToUserId || !row.firstResponseAt) continue;
      const e = entry(row.assignedToUserId);
      e.firstResponseTotalMs +=
        row.firstResponseAt.getTime() - row.createdAt.getTime();
      e.firstResponseCount += 1;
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
          e.firstResponseCount > 0
            ? Math.round(
                (e.firstResponseTotalMs / e.firstResponseCount / 60000) * 10,
              ) / 10
            : null,
        firstResponseSampleSize: e.firstResponseCount,
      }))
      .sort((a, b) => b.resolved - a.resolved || b.assigned - a.assigned);
  }

  // ── Customer order summary ──────────────────────────────────────────

  /**
   * ERP context for the thread. Matching is exact only: the linked
   * customerId, or an exact phone match on CustomerProfile.phone.
   * Uncertain identity is never merged on a guess (roadmap §7).
   */
  private async customerSummary(conversation: {
    customerId: string | null;
    customerPhone: string | null;
  }) {
    const tenantId = requireTenantId();
    let profile: { id: string; name: string; phone: string } | null = null;
    if (conversation.customerId) {
      profile = await this.prisma.customerProfile.findFirst({
        where: { tenantId, id: conversation.customerId },
        select: { id: true, name: true, phone: true },
      });
    } else if (conversation.customerPhone) {
      profile = await this.prisma.customerProfile.findFirst({
        where: { tenantId, phone: conversation.customerPhone },
        select: { id: true, name: true, phone: true },
      });
    }

    const orderWhere: Record<string, unknown> | null = profile
      ? { tenantId, customerId: profile.id }
      : conversation.customerPhone
        ? { tenantId, customerPhone: conversation.customerPhone }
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
      };
    }

    const [grouped, recentOrders] = await Promise.all([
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
          status: { select: { name: true } },
        },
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

  private conversationView<T extends { tags?: { tag: unknown }[] }>(
    row: T,
  ): Omit<T, 'tags'> & { tags: unknown[] } {
    const { tags, ...rest } = row;
    return {
      ...rest,
      tags: (tags ?? []).map((t) => t.tag),
    };
  }

  private encodeCursor(updatedAt: Date, id: string): string {
    return Buffer.from(
      JSON.stringify({ u: updatedAt.toISOString(), id }),
      'utf8',
    ).toString('base64url');
  }

  private decodeCursor(cursor: string): { updatedAt: Date; id: string } {
    try {
      const parsed = JSON.parse(
        Buffer.from(cursor, 'base64url').toString('utf8'),
      );
      const updatedAt = new Date(parsed.u);
      if (!parsed.id || Number.isNaN(updatedAt.getTime())) throw new Error();
      return { updatedAt, id: String(parsed.id) };
    } catch {
      throw new BadRequestException('Invalid cursor');
    }
  }
}
