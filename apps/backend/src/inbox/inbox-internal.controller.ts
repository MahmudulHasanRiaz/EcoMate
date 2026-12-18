/**
 * Console (sales & support) inbox — tenant-backend side.
 *
 * The platform console's Unified Inbox lives in ONE hidden system
 * tenant (slug `ecomate-support`) on this backend, reusing the exact
 * InboxService / InboxChannelsService the tenant admin uses. The
 * platform-api is the only caller: it authenticates with the shared
 * service token (PlatformServiceTokenGuard — valid
 * `x-platform-service-token` from a direct private-network peer, no
 * proxy-forwarded headers; the edge also 404s /api/internal/*), then
 * names the system tenant and the console operator in headers:
 *
 *   x-system-tenant-id  system tenant id (uuid) — every query is
 *                       scoped to it via runWithTenant, so RLS and
 *                       the services' explicit tenantId predicates
 *                       both pin work to the support tenant. The
 *                       console can never reach a customer tenant's
 *                       inbox through this surface.
 *   x-operator-id       platform operator's central user id
 *   x-operator-name     display name (send encodeURIComponent-encoded
 *                       when it is not plain ASCII; decoded here)
 *   x-operator-role     platform role, e.g. superadmin / admin
 *   x-operator-email    optional; stored on the mapped profile
 *
 * Operator identity mapping: inbox rows key staff by the tenant-local
 * UserProfile id (`senderUserId`, `assignedToUserId`, saved-reply
 * `createdByUserId` — the same id CurrentUser.userId carries in the
 * tenant admin), so a bare central operator id would render as
 * "Staff" and never match the staff list. Each operator therefore
 * gets a UserProfile inside the system tenant, created on first use
 * and found afterwards by the existing central-identity key
 * `betterAuthUserId` (tenant-scoped unique [tenantId,
 * betterAuthUserId] — the same pattern CentralSessionAuthGuard uses
 * to auto-create profiles). The profile id stays a generated uuid
 * (no deterministic-id scheme); username/email are deterministic
 * placeholders derived from the operator id unless the platform
 * sends a real email. UserProfile stores no role (identity collapse
 * 2026-12-07), so the role header is transient: staff-candidates
 * reports it for the calling operator and the generic 'operator'
 * for other mapped profiles.
 *
 * Visitor routes (`public/*`) mirror InboxPublicController's website
 * live-chat contract exactly, but they are NOT directly public: the
 * platform-api proxies landing-widget traffic here (with its own
 * per-IP rate limits) and forwards no operator identity. The visitor
 * token still guards each conversation, exactly as on a storefront.
 *
 * Entitlement note: website live chat is gated inside
 * InboxChannelsService on the tenant having `admin_unified_inbox` +
 * `storefront`. The platform registry must grant both to the system
 * tenant (no plan/subscription), otherwise website enable/status/
 * visitor start honestly report disabled. This controller does not
 * bypass that gate.
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Headers,
  Inject,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { Public } from '../common/decorators/public.decorator';
import { normalizePhone } from '../common/utils/phone-utils';
import { PlatformServiceTokenGuard } from '../entitlements/platform-service-token.guard';
import { PrismaService } from '../prisma/prisma.service';
import { SkipSubscription } from '../tenancy/skip-subscription.decorator';
import { SkipTenant } from '../tenancy/skip-tenant.decorator';
import { getTenantContext, runWithTenant } from '../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
} from '../database/flags';
import { InboxChannelsService } from './inbox-channels.service';
import {
  InboxInternalStartConnectionPresenceDrizzleRepository,
  selectInboxInternalStartConnectionPresence,
} from './inbox-internal-start-connection-presence-drizzle.repository';
import { InboxService } from './inbox.service';
import {
  ConnectIntentDto,
  CreateSavedReplyDto,
  PostMessageDto,
  UpdateConversationDto,
  UpdateSavedReplyDto,
} from './dto/inbox.dto';

export const SYSTEM_TENANT_SLUG = 'ecomate-support';

/** Marks a UserProfile as a mapped console operator (staff list). */
const OPERATOR_USERNAME_PREFIX = 'console-operator-';
/** Reserved TLD: placeholder emails can never collide with real ones. */
const OPERATOR_EMAIL_DOMAIN = 'ecomate-support.invalid';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type HeaderBag = Record<string, string | string[] | undefined>;

interface OperatorIdentity {
  /** Platform/central user id from x-operator-id. */
  operatorId: string;
  name: string;
  role: string;
  email: string | null;
  /** Mapped UserProfile id inside the system tenant. */
  profileId: string;
}

function headerValue(headers: HeaderBag, name: string): string {
  const raw = headers?.[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value.trim() : '';
}

/** Header values are latin1 on the wire; accept %-encoded UTF-8 too. */
function decodeHeaderText(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function splitName(name: string): { firstName: string; lastName: string } {
  const parts = name.split(/\s+/).filter(Boolean);
  return {
    firstName: parts[0] || 'Operator',
    lastName: parts.slice(1).join(' ') || 'Operator',
  };
}

@Public()
@SkipTenant()
@SkipSubscription()
@UseGuards(PlatformServiceTokenGuard)
@Controller('internal/console-inbox')
export class InboxInternalController {
  private readonly drizzleInternalStartPresenceRepo?: InboxInternalStartConnectionPresenceDrizzleRepository;

  constructor(
    private readonly svc: InboxService,
    private readonly channels: InboxChannelsService,
    private readonly prisma: PrismaService,
    // Packet62-C presence probe (flag OFF, fail-to-Prisma);
    // InboxModule already imports both modules, construction
    // never connects (lazy pool).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    // Packet64-G shadow (OFF): CONNECTED-WhatsApp probe
    // dual-read compare only; InboxModule imports ShadowModule.
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleInternalStartPresenceRepo = database
      ? new InboxInternalStartConnectionPresenceDrizzleRepository(database)
      : undefined;
  }

  /**
   * Packet62-C 'inbox.internal-start-connection-presence'
   * (flag OFF, fail-to-Prisma): operator startConversation
   * CONNECTED-WhatsApp connection probe only — id/channel/
   * status + token-presence booleans in SQL, ciphertext
   * never selected. Operator-profile mapping and the
   * conversation find-or-create/reopen legs stay Prisma
   * either way. See
   * inbox-internal-start-connection-presence-drizzle.repository.ts.
   */
  private drizzleInternalStartPresence() {
    return selectInboxInternalStartConnectionPresence(
      this.drizzleInternalStartPresenceRepo,
      this.flags,
    );
  }

  // ── Request scoping ────────────────────────────────────────────────

  private systemTenantId(headers: HeaderBag): string {
    const tenantId = headerValue(headers, 'x-system-tenant-id');
    if (!UUID_RE.test(tenantId)) {
      throw new BadRequestException(
        'x-system-tenant-id header (system tenant uuid) is required',
      );
    }
    return tenantId;
  }

  /** Operator route: tenant context + mapped operator profile. */
  private async runOperator<T>(
    headers: HeaderBag,
    fn: (operator: OperatorIdentity) => Promise<T>,
  ): Promise<T> {
    const tenantId = this.systemTenantId(headers);
    const operatorId = headerValue(headers, 'x-operator-id');
    if (!operatorId || operatorId.length > 200) {
      throw new BadRequestException('x-operator-id header is required');
    }
    const name =
      decodeHeaderText(headerValue(headers, 'x-operator-name')).slice(0, 160) ||
      'Operator';
    const role =
      decodeHeaderText(headerValue(headers, 'x-operator-role')).slice(0, 60) ||
      'operator';
    const emailRaw = headerValue(headers, 'x-operator-email').toLowerCase();
    const email =
      emailRaw && emailRaw.length <= 254 && emailRaw.includes('@')
        ? emailRaw
        : null;
    return runWithTenant(
      { tenantId, slug: SYSTEM_TENANT_SLUG, status: 'ACTIVE', isSystem: true },
      async () => {
        const profileId = await this.ensureOperatorProfile(tenantId, {
          operatorId,
          name,
          email,
        });
        return fn({ operatorId, name, role, email, profileId });
      },
    );
  }

  /** Visitor route: tenant context only, no operator identity. */
  private runVisitor<T>(headers: HeaderBag, fn: () => Promise<T>): Promise<T> {
    const tenantId = this.systemTenantId(headers);
    return runWithTenant(
      { tenantId, slug: SYSTEM_TENANT_SLUG, status: 'ACTIVE', isSystem: true },
      fn,
    );
  }

  /**
   * Create-on-first-use operator profile (see header doc). Name drift
   * and a deactivated row are healed on the next operator request —
   * the console authorising the operator is the authority here, and
   * the hidden tenant has no user-management UI to recover with.
   */
  private async ensureOperatorProfile(
    tenantId: string,
    operator: { operatorId: string; name: string; email: string | null },
  ): Promise<string> {
    const { firstName, lastName } = splitName(operator.name);
    const existing = await this.prisma.userProfile.findFirst({
      where: { tenantId, betterAuthUserId: operator.operatorId },
      select: { id: true, firstName: true, lastName: true, status: true },
    });
    if (existing) {
      if (
        existing.firstName !== firstName ||
        existing.lastName !== lastName ||
        existing.status !== 'active'
      ) {
        await this.prisma.userProfile.update({
          where: { id: existing.id },
          data: { firstName, lastName, status: 'active' },
        });
      }
      return existing.id;
    }

    const digest = createHash('sha256')
      .update(operator.operatorId)
      .digest('hex')
      .slice(0, 24);
    const username = `${OPERATOR_USERNAME_PREFIX}${digest}`;
    const placeholderEmail = `${username}@${OPERATOR_EMAIL_DOMAIN}`;
    const create = (email: string) =>
      this.prisma.userProfile.create({
        data: {
          tenantId,
          firstName,
          lastName,
          username,
          email,
          phoneNumber: '',
          emailVerified: false,
          betterAuthUserId: operator.operatorId,
        },
        select: { id: true },
      });

    try {
      return (await create(operator.email ?? placeholderEmail)).id;
    } catch {
      // Race: a concurrent first request created the profile. Re-read
      // by the central-identity key before trying anything else.
      const raced = await this.prisma.userProfile.findFirst({
        where: { tenantId, betterAuthUserId: operator.operatorId },
        select: { id: true },
      });
      if (raced) return raced.id;
      // The supplied email is already taken inside the system tenant
      // by a different profile: fall back to the placeholder rather
      // than failing the operator's request.
      if (operator.email) {
        return (await create(placeholderEmail)).id;
      }
      throw new ConflictException('Failed to create operator profile');
    }
  }

  /**
   * Assignee ids on the wire are mapped profile ids (what
   * staff-candidates returns). Tolerate a central operator id too —
   * the caller's own profile always exists by now, and any operator
   * who has opened the console inbox has one — by translating it to
   * the mapped profile when one exists.
   */
  private async translateAssigneeId(
    tenantId: string,
    value: string,
  ): Promise<string> {
    const profile = await this.prisma.userProfile.findFirst({
      where: { tenantId, betterAuthUserId: value },
      select: { id: true },
    });
    return profile?.id ?? value;
  }

  // ── Overview / channels ────────────────────────────────────────────

  @Get('overview')
  overview(@Headers() headers: HeaderBag) {
    return this.runOperator(headers, (operator) =>
      this.svc.overview(operator.profileId),
    );
  }

  @Get('channels')
  listChannels(@Headers() headers: HeaderBag) {
    return this.runOperator(headers, () => this.svc.listChannels());
  }

  @Post('channels/website/enable')
  enableWebsite(@Headers() headers: HeaderBag) {
    return this.runOperator(headers, () => this.svc.enableWebsite());
  }

  @Post('channels/website/disable')
  disableWebsite(@Headers() headers: HeaderBag) {
    return this.runOperator(headers, () => this.svc.disableWebsite());
  }

  @Post('channels/:channel/connect-intent')
  connectIntent(
    @Headers() headers: HeaderBag,
    @Param('channel') channel: string,
    @Body() dto: ConnectIntentDto,
  ) {
    return this.runOperator(headers, () =>
      this.svc.connectIntent(channel, dto?.salesChannelEntityId),
    );
  }

  @Delete('channels/connections/:id')
  disconnectConnection(
    @Headers() headers: HeaderBag,
    @Param('id') id: string,
  ) {
    return this.runOperator(headers, (operator) =>
      this.svc.disconnectConnection(id, operator.profileId),
    );
  }

  // ── Conversations ──────────────────────────────────────────────────

  @Get('conversations')
  listConversations(
    @Headers() headers: HeaderBag,
    @Query() query: Record<string, string | undefined>,
  ) {
    return this.runOperator(headers, async (operator) => {
      const tenantId = this.systemTenantId(headers);
      const assigned =
        query.assigned &&
        query.assigned !== 'me' &&
        query.assigned !== 'unassigned'
          ? await this.translateAssigneeId(tenantId, query.assigned)
          : query.assigned;
      return this.svc.listConversations({
        search: query.search,
        channel: query.channel,
        connectionId: query.connectionId,
        salesChannelEntityId: query.salesChannelEntityId,
        entityId: query.entityId,
        status: query.status,
        assigned,
        queue: query.queue,
        unread: query.unread,
        tag: query.tag,
        tagId: query.tagId,
        activityFrom: query.activityFrom,
        activityTo: query.activityTo,
        dateFrom: query.dateFrom,
        dateTo: query.dateTo,
        customerState: query.customerState,
        orderState: query.orderState,
        sort: query.sort,
        cursor: query.cursor,
        limit: query.limit ? parseInt(query.limit, 10) : undefined,
        currentUserId: operator.profileId,
      });
    });
  }

  /**
   * Operator-started conversation. There is no operator "start" in
   * InboxService/InboxChannelsService (only the visitor's
   * startVisitorConversation), and no WhatsApp template-send path in
   * the providers layer, so this does the honest subset:
   *  - WHATSAPP only (website chat is visitor-initiated; Messenger /
   *    Instagram / TikTok have no operator-initiated thread API here).
   *  - Requires a real CONNECTED WhatsApp connection on the system
   *    tenant, else 409 — never a fabricated thread on a dead channel.
   *  - A templateName is rejected, not silently dropped: nothing
   *    would be sent, and claiming a template went out would be fake.
   *    Start without one and reply in-thread (the send worker reports
   *    Meta's verdict, e.g. outside the 24h window, on the message).
   *  - Idempotent per (connection, phone): an existing thread is
   *    reopened and returned instead of duplicated. externalThreadId
   *    is the bare digits, matching WhatsApp inbound `from`.
   * With several connected WhatsApp accounts and no connectionId,
   * the earliest connected account is used and named in the response.
   */
  @Post('conversations/start')
  startConversation(
    @Headers() headers: HeaderBag,
    @Body()
    body: {
      phone?: string;
      name?: string;
      channel?: string;
      connectionId?: string;
      templateName?: string;
    },
  ) {
    return this.runOperator(headers, async (operator) => {
      const tenantId = this.systemTenantId(headers);
      const channel = (body?.channel ?? 'WHATSAPP').toUpperCase();
      if (channel !== 'WHATSAPP') {
        throw new BadRequestException(
          'Only WhatsApp conversations can be started by an operator; website chat is visitor-initiated',
        );
      }
      if (body?.templateName?.trim()) {
        throw new BadRequestException(
          'WhatsApp template sending is not supported yet; start the conversation without a template and reply in the thread',
        );
      }
      const phone = this.startPhone(body?.phone ?? '');

      // Packet62-C probe leg (flag OFF = Prisma findFirst,
      // projected to the probe shape before compare).
      const presence = this.drizzleInternalStartPresence();
      // Packet64-G shadow (OFF): CONNECTED-WhatsApp probe
      // dual-read compare only (token ciphertext projected
      // to presence booleans, never compared; earliest
      // tie id ASC pinned); operator-profile mapping and
      // conversation create/reopen are never dual-executed.
      const prismaLeg = async () => {
        const row = body?.connectionId
          ? await this.prisma.inboxChannelConnection.findFirst({
              where: {
                tenantId,
                id: body.connectionId,
                channel: 'WHATSAPP',
                status: 'CONNECTED',
              },
            })
          : await this.prisma.inboxChannelConnection.findFirst({
              where: { tenantId, channel: 'WHATSAPP', status: 'CONNECTED' },
              orderBy: { createdAt: 'asc' },
            });
        return row
          ? {
              id: row.id,
              channel: row.channel as string,
              status: row.status as string,
              hasAccessToken: Boolean((row as any).accessTokenEnc),
              hasRefreshToken: Boolean((row as any).refreshTokenEnc),
            }
          : null;
      };
      const shadowTenantId = getTenantContext()?.tenantId;
      const repo = this.drizzleInternalStartPresenceRepo;
      const connection = presence
        ? await presence.repository.findConnectedWhatsAppConnection(
            presence.tenantId,
            body?.connectionId,
          )
        : ((await shadowReadOrNull(
            this.shadow,
            'inbox.internal-start-connection-presence',
            shadowTenantId,
            prismaLeg,
            repo && shadowTenantId
              ? () =>
                  repo.findConnectedWhatsAppConnection(
                    shadowTenantId,
                    body?.connectionId,
                  )
              : null,
          )) ?? (await prismaLeg()));
      if (!connection) {
        throw new ConflictException(
          'WhatsApp is not connected for EcoMate Support; connect it in channel settings before starting a chat',
        );
      }

      const existing = await this.prisma.inboxConversation.findFirst({
        where: {
          tenantId,
          connectionId: connection.id,
          externalThreadId: phone.digits,
        },
      });
      if (existing) {
        const reopened =
          existing.status === 'RESOLVED' || !existing.assignedToUserId
            ? await this.prisma.inboxConversation.update({
                where: { id: existing.id },
                data: {
                  status: 'OPEN',
                  resolvedAt: null,
                  ...(!existing.assignedToUserId
                    ? { assignedToUserId: operator.profileId }
                    : {}),
                },
              })
            : existing;
        return {
          id: reopened.id,
          conversationId: reopened.id,
          channel: 'WHATSAPP',
          status: reopened.status,
          connectionId: connection.id,
          assignedToUserId: reopened.assignedToUserId,
          created: false,
        };
      }

      const conversation = await this.prisma.inboxConversation.create({
        data: {
          tenantId,
          connectionId: connection.id,
          channel: 'WHATSAPP',
          externalThreadId: phone.digits,
          customerName: body?.name?.trim().slice(0, 120) || null,
          customerPhone: phone.e164,
          status: 'OPEN',
          assignedToUserId: operator.profileId,
        },
      });
      return {
        id: conversation.id,
        conversationId: conversation.id,
        channel: 'WHATSAPP',
        status: conversation.status,
        connectionId: connection.id,
        assignedToUserId: conversation.assignedToUserId,
        created: true,
      };
    });
  }

  /** BD numbers via the shared normaliser; other E.164 accepted as-is. */
  private startPhone(raw: string): { e164: string; digits: string } {
    const bd = normalizePhone(raw ?? '');
    if (bd) return { e164: bd, digits: bd.slice(1) };
    const cleaned = (raw ?? '').replace(/[\s()-]/g, '');
    if (/^\+[1-9]\d{6,14}$/.test(cleaned)) {
      return { e164: cleaned, digits: cleaned.slice(1) };
    }
    throw new BadRequestException('A valid phone number is required');
  }

  @Get('conversations/:id')
  getConversation(@Headers() headers: HeaderBag, @Param('id') id: string) {
    return this.runOperator(headers, () => this.svc.getConversation(id));
  }

  @Patch('conversations/:id')
  updateConversation(
    @Headers() headers: HeaderBag,
    @Param('id') id: string,
    @Body() dto: UpdateConversationDto,
  ) {
    return this.runOperator(headers, async () => {
      const next: UpdateConversationDto = { ...(dto ?? {}) };
      if (typeof next.assignedToUserId === 'string' && next.assignedToUserId) {
        next.assignedToUserId = await this.translateAssigneeId(
          this.systemTenantId(headers),
          next.assignedToUserId,
        );
      }
      return this.svc.updateConversation(id, next);
    });
  }

  @Get('conversations/:id/messages')
  listMessages(
    @Headers() headers: HeaderBag,
    @Param('id') id: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.runOperator(headers, () =>
      this.svc.listMessages(
        id,
        cursor,
        limit ? parseInt(limit, 10) : undefined,
      ),
    );
  }

  @Post('conversations/:id/messages')
  postMessage(
    @Headers() headers: HeaderBag,
    @Param('id') id: string,
    @Body() dto: PostMessageDto,
  ) {
    return this.runOperator(headers, (operator) => {
      // Support replies never carry a product catalog (the system
      // tenant has no storefront catalog to sell from): strip the
      // field instead of resolving tenant products that do not exist.
      const { catalogProductIds: _stripped, ...rest } = dto ?? {};
      return this.svc.postMessage(
        id,
        rest as PostMessageDto,
        operator.profileId,
      );
    });
  }

  // ── Tags / saved replies / staff ───────────────────────────────────

  @Get('tags')
  listTags(@Headers() headers: HeaderBag) {
    return this.runOperator(headers, () => this.svc.listTags());
  }

  @Get('saved-replies')
  listSavedReplies(
    @Headers() headers: HeaderBag,
    @Query('channel') channel?: string,
  ) {
    return this.runOperator(headers, () => this.svc.listSavedReplies(channel));
  }

  @Post('saved-replies')
  createSavedReply(
    @Headers() headers: HeaderBag,
    @Body() dto: CreateSavedReplyDto,
  ) {
    return this.runOperator(headers, (operator) =>
      this.svc.createSavedReply(dto, operator.profileId),
    );
  }

  @Patch('saved-replies/:id')
  updateSavedReply(
    @Headers() headers: HeaderBag,
    @Param('id') id: string,
    @Body() dto: UpdateSavedReplyDto,
  ) {
    return this.runOperator(headers, () => this.svc.updateSavedReply(id, dto));
  }

  @Delete('saved-replies/:id')
  deleteSavedReply(@Headers() headers: HeaderBag, @Param('id') id: string) {
    return this.runOperator(headers, () => this.svc.deleteSavedReply(id));
  }

  /**
   * Mapped operator profiles only. InboxService.staffCandidates()
   * cannot serve the system tenant: it filters profiles by central
   * org membership of the tenant, and console operators are platform
   * staff, not members of the hidden support org — it would return
   * []. Same {id, name, role} shape, plus operatorId (central id)
   * and the real email when the platform sent one.
   */
  @Get('staff-candidates')
  staffCandidates(@Headers() headers: HeaderBag) {
    return this.runOperator(headers, async (operator) => {
      const tenantId = this.systemTenantId(headers);
      const profiles = await this.prisma.userProfile.findMany({
        where: {
          tenantId,
          status: 'active',
          username: { startsWith: OPERATOR_USERNAME_PREFIX },
        },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          betterAuthUserId: true,
        },
        orderBy: { firstName: 'asc' },
      });
      return profiles.map((profile) => ({
        id: profile.id,
        name: `${profile.firstName} ${profile.lastName}`.trim(),
        role:
          profile.betterAuthUserId === operator.operatorId
            ? operator.role
            : 'operator',
        operatorId: profile.betterAuthUserId,
        email: profile.email.endsWith(`@${OPERATOR_EMAIL_DOMAIN}`)
          ? null
          : profile.email,
      }));
    });
  }

  // ── Visitor (website live chat, proxied by platform-api) ──────────

  @Get('public/status')
  publicStatus(@Headers() headers: HeaderBag) {
    return this.runVisitor(headers, () => this.channels.websiteStatus());
  }

  @Post('public/conversations')
  publicStart(
    @Headers() headers: HeaderBag,
    @Body() body: { name?: string; phone?: string },
  ) {
    return this.runVisitor(headers, () =>
      this.channels.startVisitorConversation(body ?? {}),
    );
  }

  @Post('public/conversations/:id/profile')
  publicProfile(
    @Headers() headers: HeaderBag,
    @Param('id') id: string,
    @Body() body: { visitorToken?: string; name?: string },
  ) {
    return this.runVisitor(headers, () =>
      this.channels.updateVisitorProfile(id, body?.visitorToken ?? '', {
        name: body?.name,
      }),
    );
  }

  @Get('public/conversations/:id/messages')
  publicMessages(
    @Headers() headers: HeaderBag,
    @Param('id') id: string,
    @Query('visitorToken') visitorToken?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.runVisitor(headers, () =>
      this.channels.visitorMessages(
        id,
        visitorToken ?? '',
        cursor,
        limit ? parseInt(limit, 10) : undefined,
      ),
    );
  }

  @Post('public/conversations/:id/messages')
  publicSend(
    @Headers() headers: HeaderBag,
    @Param('id') id: string,
    @Body()
    body: {
      visitorToken?: string;
      body?: string;
      clientMessageId?: string;
      replyToMessageId?: string;
      attachment?: Record<string, unknown>;
    },
  ) {
    return this.runVisitor(headers, () =>
      this.channels.visitorSend(
        id,
        body?.visitorToken ?? '',
        body?.body ?? '',
        body?.clientMessageId,
        {
          replyToMessageId: body?.replyToMessageId,
          attachment: body?.attachment,
        },
      ),
    );
  }
}
