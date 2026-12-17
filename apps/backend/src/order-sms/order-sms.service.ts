import {
  BadRequestException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { TenantFeatureFlagsService } from '../feature-flags/tenant-feature-flags.service';
import {
  getTenantContext,
  requireTenantId,
  tenantCompound,
} from '../tenancy/tenant-context';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { OrderSmsDrizzleRepository } from './order-sms-drizzle.repository';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import {
  OrderSmsExactlyOnceDrizzleRepository,
  formatDecimal2,
} from './order-sms-exactly-once-drizzle.repository';
import { tenantJobPayload, TenantJobData } from '../tenancy/tenant-job';
import { correlationHeaders } from '../common/middleware/correlation-id.middleware';
import {
  DEFAULT_ORDER_SMS_TEMPLATES,
  DEFAULT_ORDER_STATUS_SMS_STATUSES,
  defaultOrderSmsStatusTemplate,
  ORDER_SMS_STATUSES,
  RECOMMENDED_ORDER_SMS_STATUSES,
  normalizeBdMobile,
  ORDER_SMS_CHANNEL,
  ORDER_SMS_MAX_MESSAGE_LENGTH,
  ORDER_SMS_MAX_SEGMENTS,
  renderOrderSmsTemplate,
  smsSegments,
  validateOrderSmsTemplate,
  type OrderSmsEventType,
} from './order-sms-template';

export const ORDER_SMS_QUEUE = 'order-sms';

/**
 * Feature gate: there is no dedicated SMS/order-SMS key in the feature
 * catalogue yet (packages/shared-types feature-catalogue.ts), so this
 * rides the existing notifications entitlement — the same gate the
 * notifications controller already uses. When Boss finalises feature
 * packaging, mint a dedicated key there and swap this constant; do not
 * invent a key here that the console cannot grant.
 */
export const ORDER_SMS_FEATURE = 'admin_notifications';

export interface OrderSmsJob extends TenantJobData {
  logId: string;
}

export interface OrderTransitionSmsInput {
  orderId: string;
  fromStatus: string | null;
  toStatus: string;
  /**
   * OrderStatusTransition row id when the caller captured it inside the
   * status transaction. The processor re-checks the row exists before
   * sending, so a hook fired inside a caller transaction that later
   * rolls back can never text the customer about a transition that did
   * not commit. Also the dedupe anchor (see dedupeKey below).
   */
  transitionId?: string | null;
}

export interface OrderSmsSettingView {
  eventType: OrderSmsEventType;
  enabled: boolean;
  template: string;
  /** order_status only; null for order_confirmed. */
  statuses: string[] | null;
  isDefaultTemplate: boolean;
}

interface StoredConfig {
  template?: unknown;
  statuses?: unknown;
  /**
   * Per-status settings (Boss 2026-12-10): every status has its own
   * on/off + message, stored on the order_status row. When present
   * (non-empty) this map is authoritative for ALL statuses including
   * Confirmed; when absent the legacy order_confirmed/order_status
   * rows apply, so tenants configured before per-status settings keep
   * sending exactly as before.
   */
  perStatus?: unknown;
}

export interface OrderSmsStatusSettingView {
  status: string;
  enabled: boolean;
  template: string;
  defaultTemplate: string;
  isDefaultTemplate: boolean;
  /** Pre-selected in the UI before first save; never auto-sends. */
  recommended: boolean;
}

interface ResolvedStatusSetting {
  enabled: boolean;
  template: string;
}

/**
 * Tenant order SMS (transactional only — see order-sms-template.ts).
 *
 * Flow: OrdersService calls enqueueForTransition() AFTER the status
 * change commits (bulk/cancel hooks are post-commit; updateStatus may
 * run inside a caller tx, guarded by the transition-row re-check in the
 * processor). This service resolves the tenant's template setting,
 * renders the message, writes an honest OrderSmsLog row in 'queued'
 * state, and enqueues a BullMQ job. The processor performs the actual
 * platform relay send and settles the log row to 'sent'/'failed' with
 * the provider response. Nothing here ever throws into the order path:
 * a failed SMS must never roll back or block an order transition.
 *
 * Opt-in: no NotificationSetting row = disabled. SMS costs the tenant
 * balance per segment, so silence is the default until a tenant
 * explicitly enables a template.
 *
 * Dedupe/idempotency, three layers:
 *  1. OrderSmsLog.dedupeKey UNIQUE(tenantId, dedupeKey) — the same
 *     transition can only ever create one log row / one job.
 *  2. BullMQ jobId = log row id — a re-enqueue of the same row is a no-op.
 *  3. Relay reference = logId (platform namespaces it `order-sms:`) —
 *     the platform consume is idempotent on reference, so a retried job
 *     never double-charges; after a refunded send_failed the processor
 *     retries under an attempt-suffixed reference.
 */
@Injectable()
export class OrderSmsService {
  private readonly logger = new Logger(OrderSmsService.name);
  private readonly drizzleReads?: OrderSmsDrizzleRepository;
  private readonly drizzleExactlyOnce?: OrderSmsExactlyOnceDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
    private readonly featureFlags: TenantFeatureFlagsService,
    @InjectQueue(ORDER_SMS_QUEUE) private readonly queue: Queue,
    // Optional appended last (feed pattern): existing tests/boot
    // without DatabaseModule keep the Prisma path (fail-to-Prisma).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new OrderSmsDrizzleRepository(database)
      : undefined;
    this.drizzleExactlyOnce = database
      ? new OrderSmsExactlyOnceDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path pure-read selection ('order-sms.reads', feed pattern):
   * closure flag is the only enable path, gated by master switch;
   * anything else is Prisma. Registry entry + env companions land
   * in packet14 integration (not touched here) — until then the key
   * is unknown (throw dev/test, warn+Prisma production), so this
   * must not ship ahead of integration. Scope: getSettings,
   * getStatusSettings, listLogs ONLY; write-adjacent/enqueue/
   * processor reads stay Prisma pinned (repository header).
   */
  private drizzleRead(): {
    repository: OrderSmsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags?.isClosureEnabled('order-sms.reads' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "order-sms.reads" is enabled but DatabaseService is ' +
          'not wired into OrderSmsModule; refusing to silently fall ' +
          'back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection ('order-sms.writes', packet20d,
   * flag-off): template-settings upserts ONLY. Enqueue/processor
   * OrderSmsLog writes stay Prisma pinned (exactly-once send /
   * balance ledger — repository header). Registry entry + env
   * companions are coordinator-owned (not touched here); until
   * registered the ClosureKey cast stands and production warns +
   * stays Prisma, dev/test throws on the unknown key.
   */
  private drizzleWrite(): {
    repository: OrderSmsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags?.isClosureEnabled('order-sms.writes' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "order-sms.writes" is enabled but DatabaseService is ' +
          'not wired into OrderSmsModule; refusing to silently fall ' +
          'back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Packet29-E 'order-sms.exactly-once' selector (flag OFF
   * default). Context-less enqueue stays Prisma (no tenant to
   * scope withTenant to; stores.sync precedent).
   */
  private drizzleExactlyOnceSel(): {
    repository: OrderSmsExactlyOnceDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!tenantId) return null;
    if (
      !this.flags?.isClosureEnabled(
        'order-sms.exactly-once' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleExactlyOnce) {
      throw new Error(
        'Closure "order-sms.exactly-once" is enabled but DatabaseService ' +
          'is not wired into OrderSmsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleExactlyOnce, tenantId };
  }

  // ── Settings (tenant-configurable templates) ─────────────────────────

  async getSettings(): Promise<OrderSmsSettingView[]> {
    const drizzle = this.drizzleRead();
    const assemble = (
      rows: { type: string; enabled: boolean; config: unknown }[],
    ) => {
      const byType = new Map(rows.map((r) => [r.type, r]));
      return (['order_confirmed', 'order_status'] as const).map((eventType) =>
        this.toView(eventType, byType.get(eventType)),
      );
    };
    if (drizzle) {
      return assemble(
        await drizzle.repository.settingRows(
          drizzle.tenantId,
          ORDER_SMS_CHANNEL,
        ),
      );
    }
    // Packet49-G shadow dual-read (order-sms.reads), OFF default;
    // enqueue/send/settings writes never shadowed.
    const prismaRead = async () =>
      assemble(
        await this.prisma.notificationSetting.findMany({
          where: { channel: ORDER_SMS_CHANNEL },
        }),
      );
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'order-sms.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () =>
              assemble(await repo.settingRows(tenantId, ORDER_SMS_CHANNEL))
          : null,
      ) ?? prismaRead()
    );
  }

  async updateSetting(
    eventType: OrderSmsEventType,
    input: { enabled: boolean; template?: string; statuses?: string[] },
  ): Promise<OrderSmsSettingView> {
    let template = input.template;
    if (template !== undefined) {
      const error = validateOrderSmsTemplate(template);
      if (error) throw new BadRequestException(error);
      template = template.trim();
    }
    let statuses: string[] | undefined;
    if (eventType === 'order_status' && input.statuses !== undefined) {
      statuses = [
        ...new Set(input.statuses.map((s) => s.trim()).filter(Boolean)),
      ];
      if (statuses.length === 0) {
        throw new BadRequestException(
          'statuses must name at least one order status (or disable the setting)',
        );
      }
      if (statuses.includes('Confirmed')) {
        throw new BadRequestException(
          "'Confirmed' is owned by the order_confirmed template; remove it from order_status statuses to avoid double SMS",
        );
      }
    }

    const buildConfig = (prev: unknown): Record<string, unknown> => {
      const prevConfig = (prev ?? {}) as StoredConfig;
      const config: Record<string, unknown> = { ...prevConfig };
      // A legacy-shape save supersedes per-status settings; keeping a
      // stale perStatus map would silently override what was just saved.
      delete config.perStatus;
      if (template !== undefined) config.template = template;
      if (statuses !== undefined) config.statuses = statuses;
      return config;
    };

    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const row = await drizzle.repository.upsertSetting(
        drizzle.tenantId,
        ORDER_SMS_CHANNEL,
        eventType,
        (prev) => ({ enabled: input.enabled, config: buildConfig(prev) }),
      );
      return this.toView(eventType, row);
    }

    const existing = await this.prisma.notificationSetting.findFirst({
      where: { channel: ORDER_SMS_CHANNEL, type: eventType },
    });
    const config = buildConfig(existing?.config);

    const row = await this.prisma.notificationSetting.upsert({
      where: {
        tenantId_channel_type: tenantCompound({
          channel: ORDER_SMS_CHANNEL,
          type: eventType,
        }),
      },
      create: {
        channel: ORDER_SMS_CHANNEL,
        type: eventType,
        enabled: input.enabled,
        config: config as never,
      },
      update: { enabled: input.enabled, config: config as never },
    });
    return this.toView(eventType, row);
  }

  private toView(
    eventType: OrderSmsEventType,
    row: { enabled: boolean; config: unknown } | undefined,
  ): OrderSmsSettingView {
    const config = (row?.config ?? {}) as StoredConfig;
    const storedTemplate =
      typeof config.template === 'string' && config.template.trim()
        ? config.template
        : null;
    const storedStatuses = Array.isArray(config.statuses)
      ? config.statuses.filter(
          (s): s is string => typeof s === 'string' && s.trim().length > 0,
        )
      : null;
    return {
      eventType,
      enabled: row?.enabled ?? false,
      template: storedTemplate ?? DEFAULT_ORDER_SMS_TEMPLATES[eventType],
      statuses:
        eventType === 'order_status'
          ? (storedStatuses ?? [...DEFAULT_ORDER_STATUS_SMS_STATUSES])
          : null,
      isDefaultTemplate: storedTemplate === null,
    };
  }

  // ── Per-status settings ──────────────────────────────────────────────

  /**
   * One row per status: all canonical statuses (ready template each)
   * plus any tenant-defined custom statuses. Before the tenant first
   * saves, recommended statuses show enabled as a starting point, but
   * nothing sends until they save (opt-in, SMS costs balance).
   */
  async getStatusSettings(): Promise<OrderSmsStatusSettingView[]> {
    return this.getStatusSettingsInternal(false);
  }

  private async getStatusSettingsInternal(
    prismaOnly: boolean,
  ): Promise<OrderSmsStatusSettingView[]> {
    const assemble = (
      rows: { type: string; enabled: boolean; config: unknown }[],
      custom: { name: string }[],
    ): OrderSmsStatusSettingView[] => {
      const statuses: string[] = [...ORDER_SMS_STATUSES];
      for (const row of custom) {
        if (row.name && !statuses.includes(row.name)) statuses.push(row.name);
      }
      const configured = rows.length > 0;
      return statuses.map((status) => {
        const resolved = this.resolveStatusSetting(status, rows);
        const defaultTemplate = defaultOrderSmsStatusTemplate(status);
        return {
          status,
          enabled: configured
            ? resolved.enabled
            : RECOMMENDED_ORDER_SMS_STATUSES.includes(status),
          template: resolved.template,
          defaultTemplate,
          isDefaultTemplate: resolved.template === defaultTemplate,
          recommended: RECOMMENDED_ORDER_SMS_STATUSES.includes(status),
        };
      });
    };
    const drizzle = prismaOnly ? null : this.drizzleRead();
    if (drizzle) {
      const [rows, custom] = await Promise.all([
        drizzle.repository.settingRows(drizzle.tenantId, ORDER_SMS_CHANNEL),
        drizzle.repository
          .statusNames(drizzle.tenantId)
          .catch(() => [] as { name: string }[]),
      ]);
      return assemble(rows, custom);
    }
    const prismaRead = async () => {
      const [rows, custom] = await Promise.all([
        this.prisma.notificationSetting.findMany({
          where: { channel: ORDER_SMS_CHANNEL },
        }),
        this.prisma.orderStatus
          .findMany({ select: { name: true }, orderBy: { sortOrder: 'asc' } })
          .catch(() => [] as { name: string }[]),
      ]);
      return assemble(rows, custom);
    };
    // Packet49-G: prismaOnly=true is the write loader — never
    // shadowed; only the public getStatusSettings() dual-reads.
    if (prismaOnly) return prismaRead();
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'order-sms.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () => {
              const [rows, custom] = await Promise.all([
                repo.settingRows(tenantId, ORDER_SMS_CHANNEL),
                repo
                  .statusNames(tenantId)
                  .catch(() => [] as { name: string }[]),
              ]);
              return assemble(rows, custom);
            }
          : null,
      ) ?? prismaRead()
    );
  }

  /**
   * Save the full per-status list (one call from the settings UI).
   * Stores the authoritative perStatus map and mirrors the legacy
   * rows (order_confirmed enabled/template, order_status
   * enabled/statuses) so older clients and the legacy fallback stay
   * consistent with what the tenant just chose.
   */
  async updateStatusSettings(
    items: { status: string; enabled: boolean; template?: string }[],
  ): Promise<OrderSmsStatusSettingView[]> {
    if (!Array.isArray(items) || items.length === 0) {
      throw new BadRequestException('settings must name at least one status');
    }
    const perStatus: Record<string, { enabled: boolean; template: string }> =
      {};
    for (const item of items) {
      const status = typeof item?.status === 'string' ? item.status.trim() : '';
      if (!status || status.length > 100) {
        throw new BadRequestException('each setting needs a valid status');
      }
      if (perStatus[status]) {
        throw new BadRequestException(`duplicate status: ${status}`);
      }
      let template = defaultOrderSmsStatusTemplate(status);
      if (item.template !== undefined) {
        const error = validateOrderSmsTemplate(item.template);
        if (error) throw new BadRequestException(`${status}: ${error}`);
        template = item.template.trim();
      }
      perStatus[status] = { enabled: item.enabled === true, template };
    }

    const enabledStatuses = Object.entries(perStatus)
      .filter(([status, v]) => status !== 'Confirmed' && v.enabled)
      .map(([status]) => status);
    const confirmed = perStatus['Confirmed'];

    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.saveStatusSettings(
        drizzle.tenantId,
        ORDER_SMS_CHANNEL,
        (prev) => ({
          statusRow: {
            enabled: enabledStatuses.length > 0,
            config: {
              ...((prev ?? {}) as StoredConfig),
              perStatus,
              statuses: enabledStatuses,
            },
          },
          confirmedRow: confirmed
            ? {
                enabled: confirmed.enabled,
                config: { template: confirmed.template },
              }
            : null,
        }),
      );
      return this.getStatusSettingsInternal(true);
    }

    const existing = await this.prisma.notificationSetting.findFirst({
      where: { channel: ORDER_SMS_CHANNEL, type: 'order_status' },
    });
    const prevConfig = (existing?.config ?? {}) as StoredConfig;
    await this.prisma.notificationSetting.upsert({
      where: {
        tenantId_channel_type: tenantCompound({
          channel: ORDER_SMS_CHANNEL,
          type: 'order_status',
        }),
      },
      create: {
        channel: ORDER_SMS_CHANNEL,
        type: 'order_status',
        enabled: enabledStatuses.length > 0,
        config: {
          ...prevConfig,
          perStatus,
          statuses: enabledStatuses,
        } as never,
      },
      update: {
        enabled: enabledStatuses.length > 0,
        config: {
          ...prevConfig,
          perStatus,
          statuses: enabledStatuses,
        } as never,
      },
    });
    if (confirmed) {
      await this.prisma.notificationSetting.upsert({
        where: {
          tenantId_channel_type: tenantCompound({
            channel: ORDER_SMS_CHANNEL,
            type: 'order_confirmed',
          }),
        },
        create: {
          channel: ORDER_SMS_CHANNEL,
          type: 'order_confirmed',
          enabled: confirmed.enabled,
          config: { template: confirmed.template } as never,
        },
        update: {
          enabled: confirmed.enabled,
          config: { template: confirmed.template } as never,
        },
      });
    }
    return this.getStatusSettingsInternal(true);
  }

  /**
   * Resolve one status from stored rows. Per-status map wins when the
   * tenant has saved it; otherwise the legacy two-template shape
   * applies unchanged (Confirmed → order_confirmed row, other
   * statuses → order_status row + its status list).
   */
  private resolveStatusSetting(
    status: string,
    rows: { type: string; enabled: boolean; config: unknown }[],
  ): ResolvedStatusSetting {
    const statusRow = rows.find((r) => r.type === 'order_status');
    const perStatus = (statusRow?.config as StoredConfig | undefined)
      ?.perStatus;
    if (
      perStatus &&
      typeof perStatus === 'object' &&
      !Array.isArray(perStatus) &&
      Object.keys(perStatus).length > 0
    ) {
      const entry = (perStatus as Record<string, unknown>)[status] as
        { enabled?: unknown; template?: unknown } | undefined;
      return {
        enabled: entry?.enabled === true,
        template:
          typeof entry?.template === 'string' && entry.template.trim()
            ? entry.template
            : defaultOrderSmsStatusTemplate(status),
      };
    }
    if (status === 'Confirmed') {
      const view = this.toView(
        'order_confirmed',
        rows.find((r) => r.type === 'order_confirmed'),
      );
      return { enabled: view.enabled, template: view.template };
    }
    const view = this.toView('order_status', statusRow);
    return {
      enabled: view.enabled && (view.statuses ?? []).includes(status),
      // Legacy tenants customised one shared template; keep using it
      // until they save per-status settings.
      template: view.isDefaultTemplate
        ? defaultOrderSmsStatusTemplate(status)
        : view.template,
    };
  }

  // ── Logs ─────────────────────────────────────────────────────────────

  async listLogs(
    page = 1,
    perPage = 20,
    status?: string,
    orderId?: string,
    eventType?: string,
    search?: string,
  ) {
    const where: Record<string, unknown> = {};
    if (status) where.status = status;
    if (orderId) where.orderId = orderId;
    if (eventType) where.eventType = eventType;
    if (search?.trim()) {
      where.recipient = { contains: search.trim() };
    }
    const safePage = Math.max(1, page);
    const safePerPage = Math.min(100, Math.max(1, perPage));
    const assemble = (data: unknown[], total: number) => ({
      data,
      meta: {
        total,
        page: safePage,
        perPage: safePerPage,
        totalPages: Math.ceil(total / safePerPage),
      },
    });
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const { data, total } = await drizzle.repository.listLogs(
        drizzle.tenantId,
        { status, orderId, eventType, search },
        (safePage - 1) * safePerPage,
        safePerPage,
      );
      return assemble(data, total);
    }
    const prismaRead = async () => {
      const [data, total] = await Promise.all([
        this.prisma.orderSmsLog.findMany({
          where,
          skip: (safePage - 1) * safePerPage,
          take: safePerPage,
          orderBy: { createdAt: 'desc' },
        }),
        this.prisma.orderSmsLog.count({ where }),
      ]);
      return assemble(data, total);
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'order-sms.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () => {
              const { data, total } = await repo.listLogs(
                tenantId,
                { status, orderId, eventType, search },
                (safePage - 1) * safePerPage,
                safePerPage,
              );
              return assemble(data, total);
            }
          : null,
      ) ?? prismaRead()
    );
  }

  // ── Trigger ──────────────────────────────────────────────────────────

  /**
   * Queue the transactional SMS for one committed order transition.
   * Fire-and-forget from the order path: never throws.
   */
  async enqueueForTransition(input: OrderTransitionSmsInput): Promise<void> {
    try {
      await this.enqueueInner(input);
    } catch (err) {
      this.logger.error(
        `Order SMS enqueue failed for order ${input.orderId} -> ${input.toStatus}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async enqueueInner(input: OrderTransitionSmsInput): Promise<void> {
    if (input.fromStatus === input.toStatus) return;
    const eventType: OrderSmsEventType =
      input.toStatus === 'Confirmed' ? 'order_confirmed' : 'order_status';

    if (!this.featureFlags.canUse(ORDER_SMS_FEATURE)) return;

    const exactlyOnce = this.drizzleExactlyOnceSel();
    const pre = exactlyOnce
      ? await exactlyOnce.repository.enqueuePrecompute(
          exactlyOnce.tenantId,
          ORDER_SMS_CHANNEL,
          input.orderId,
          input.toStatus,
        )
      : null;
    const settingRows = pre
      ? pre.settingRows
      : await this.prisma.notificationSetting.findMany({
          where: { channel: ORDER_SMS_CHANNEL },
        });
    // Opt-in: no rows / status switched off = no SMS. Per-status
    // settings win; legacy rows resolve exactly as before.
    const setting = this.resolveStatusSetting(input.toStatus, settingRows);
    if (!setting.enabled) return;

    const order = pre
      ? pre.order
      : await this.prisma.order.findFirst({
          where: { id: input.orderId },
          select: {
            id: true,
            displayId: true,
            total: true,
            guestName: true,
            guestPhone: true,
            customerPhone: true,
            customerFirstName: true,
            customerLastName: true,
            courierTrackingCode: true,
            trashedAt: true,
          },
        });
    if (!order || order.trashedAt) return;

    const recipient = normalizeBdMobile(
      order.customerPhone || order.guestPhone,
    );
    const storeName = pre ? pre.storeName : await this.storeName();
    const customerName =
      [order.customerFirstName, order.customerLastName]
        .filter(Boolean)
        .join(' ') ||
      order.guestName ||
      'Customer';
    const message = renderOrderSmsTemplate(setting.template, {
      order_id: order.displayId,
      customer_name: customerName,
      status: input.toStatus,
      // Drizzle leg: exact decimal text, string formatting (no
      // float). Prisma leg unchanged (pinned divergence).
      total: pre
        ? formatDecimal2(pre.order!.totalText)
        : Number((order as { total: unknown }).total).toFixed(2),
      store_name: storeName,
      tracking_code: order.courierTrackingCode ?? '',
    });
    const segments = smsSegments(message);

    // Dedupe anchor: the transition row id when captured (one SMS per
    // genuine transition, even Confirmed -> Hold -> Confirmed again);
    // otherwise order+event+status+phone is NOT safe alone (a repeat
    // transition would be swallowed), so fall back to the latest
    // transition row for this order/status, read post-commit.
    const transitionId =
      input.transitionId ??
      (pre
        ? pre.latestTransitionId
        : await this.latestTransitionId(input.orderId, input.toStatus));
    const dedupeKey = transitionId
      ? `transition:${transitionId}:${eventType}`
      : `order:${input.orderId}:${eventType}:${input.toStatus}:${recipient ?? 'no-phone'}`;

    // Pre-flight failures still get an honest log row (failed, with the
    // reason) instead of vanishing — staff can see why no SMS went out.
    const preflightError = !recipient
      ? 'invalid_recipient: order has no valid Bangladeshi mobile number'
      : message.length === 0
        ? 'empty_message: rendered template is empty'
        : message.length > ORDER_SMS_MAX_MESSAGE_LENGTH
          ? `message_too_long: ${message.length} chars exceeds relay cap ${ORDER_SMS_MAX_MESSAGE_LENGTH}`
          : segments > ORDER_SMS_MAX_SEGMENTS
            ? `too_many_segments: ${segments} segments exceeds cap ${ORDER_SMS_MAX_SEGMENTS}`
            : null;

    let log: { id: string };
    if (exactlyOnce) {
      const logId = await exactlyOnce.repository.createLog(
        exactlyOnce.tenantId,
        {
          orderId: order.id,
          displayId: order.displayId,
          eventType,
          fromStatus: input.fromStatus,
          toStatus: input.toStatus,
          transitionId,
          recipient:
            recipient ?? (order.customerPhone || order.guestPhone || ''),
          message,
          status: preflightError ? 'failed' : 'queued',
          segments,
          costUnits: preflightError ? 0 : segments,
          dedupeKey,
          error: preflightError,
          failed: !!preflightError,
        },
      );
      if (!logId) return; // dedupe: transition already queued/sent
      log = { id: logId };
    } else
      try {
        log = await this.prisma.orderSmsLog.create({
          data: {
            orderId: order.id,
            displayId: order.displayId,
            eventType,
            fromStatus: input.fromStatus,
            toStatus: input.toStatus,
            transitionId,
            recipient:
              recipient ?? (order.customerPhone || order.guestPhone || ''),
            message,
            status: preflightError ? 'failed' : 'queued',
            segments,
            // Balance units the relay will consume (= segments). BDT cost
            // is NOT stored: pricePerUnit lives in platform console
            // settings and the relay response does not return it, so any
            // BDT figure here would be invented. costUnits is the honest
            // cost; remainingBalanceAfter (processor) anchors the ledger.
            costUnits: preflightError ? 0 : segments,
            dedupeKey,
            error: preflightError,
            ...(preflightError ? { failedAt: new Date() } : {}),
          },
        });
      } catch (err) {
        // Unique dedupeKey violation = this transition already queued/sent.
        if ((err as { code?: string })?.code === 'P2002') return;
        throw err;
      }
    if (preflightError) return;

    try {
      await this.queue.add(
        'send',
        tenantJobPayload({ logId: log.id } satisfies Omit<
          OrderSmsJob,
          'tenantId' | 'tenantSlug'
        >),
        {
          jobId: log.id,
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: 100,
          removeOnFail: 1000,
        },
      );
    } catch (err) {
      // Row exists but no job: mark failed honestly rather than leaving
      // a 'queued' row that will never move.
      if (exactlyOnce) {
        await exactlyOnce.repository.markEnqueueFailed(
          exactlyOnce.tenantId,
          log.id,
          `enqueue_failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      } else {
        await this.prisma.orderSmsLog.update({
          where: { id: log.id },
          data: {
            status: 'failed',
            error: `enqueue_failed: ${err instanceof Error ? err.message : String(err)}`,
            failedAt: new Date(),
          },
        });
      }
      throw err;
    }
  }

  private async latestTransitionId(
    orderId: string,
    toStatus: string,
  ): Promise<string | null> {
    try {
      const row = await this.prisma.orderStatusTransition.findFirst({
        where: { orderId, toStatus },
        orderBy: [
          { occurredAt: 'desc' },
          { createdAt: 'desc' },
          { id: 'desc' },
        ],
        select: { id: true },
      });
      return row?.id ?? null;
    } catch {
      // Pre-trigger database / test double without the model: dedupe
      // falls back to the order-scoped key above.
      return null;
    }
  }

  private async storeName(): Promise<string> {
    try {
      const row = await this.prisma.systemSetting.findFirst({
        where: { key: 'store_name' },
        select: { value: true },
      });
      return row?.value?.trim() || 'EcoMate';
    } catch {
      return 'EcoMate';
    }
  }

  /**
   * SMS balance for the tenant admin, proxied from platform-api
   * (GET /internal/sms-balance, internal guard). Counts only — the
   * platform response carries no money balance. Shape passes through:
   * { balance, lowBalance, threshold, expiringSoon, topUp }.
   */
  async getBalance(): Promise<unknown> {
    const tenantId = this.currentTenantId();
    const base = (process.env.PLATFORM_API_URL || '').replace(/\/+$/, '');
    const secret = process.env.INTERNAL_SERVICE_SECRET || '';
    if (!tenantId || !base || !secret) {
      throw new ServiceUnavailableException(
        'SMS balance is not available for this workspace',
      );
    }
    const res = await fetch(
      `${base}/internal/sms-balance?tenantId=${encodeURIComponent(tenantId)}`,
      {
        headers: {
          'x-platform-service-token': secret,
          ...correlationHeaders(),
        },
        signal: AbortSignal.timeout(10000),
      },
    ).catch((error: unknown) => {
      this.logger.warn(
        `SMS balance proxy failed for tenant ${tenantId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new ServiceUnavailableException(
        'SMS balance is temporarily unavailable',
      );
    });
    if (!res.ok) {
      throw new HttpException('SMS balance is temporarily unavailable', 502);
    }
    return res.json().catch(() => null);
  }

  /** Tenant id for the relay call (processor runs in tenant context). */
  currentTenantId(): string | null {
    return getTenantContext()?.tenantId ?? null;
  }
}
