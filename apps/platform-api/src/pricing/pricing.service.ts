import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PlatformDatabaseService,
} from '../database';
import {
  blockingTenant,
  overridesTenant,
  previewPlanVersion,
  subscriptionIdForTenant,
  tenantPricingOverrides,
} from './pricing.drizzle';
import { PricingReads, type PricingActor } from './pricing-reads';
import {
  PRICING_MONEY_CLOSURE,
  emailsSentInWindowRow,
  pricingMoneyEnabled,
  resolveSubscriptionPricingRow,
  runPricingMoneySystem,
} from './pricing.money.drizzle';
import {
  PRICING_WRITES_CLOSURE,
  PRICING_WRITE_PURPOSE,
  blockingOverrideByTenant,
  deleteBlockingOverride as deleteBlockingOverrideRow,
  deletePricingOverride as deletePricingOverrideRow,
  pricingOverrideByKey,
  pricingWritesEnabled,
  runPricingWrite,
  tenantSlugById,
  upsertBlockingOverride,
  upsertPricingOverride,
} from './pricing.writes.drizzle';
import { isLimitKey } from '@ecomate/shared-types';
import { AuditService } from '../common/audit.service';
import { TenantRefreshService } from '../common/tenant-refresh.service';
import { addInterval } from '../billing/billing-dates';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { formatDhakaDate } from '../usage/usage.limits';
import { resolveBlockedAreas, resolveBlockingConfig, isForbiddenBlockingArea } from './blocking';
import {
  PricingDocument,
  isBlockingArea,
  isBlockingMode,
  isMeterKey,
  isOverrideKey,
  parsePricingDocument,
  resolveVersionPricing,
} from './pricing-document';
import {
  PricingEngine,
  ResolvedAddOn,
  resolveEffectivePricing,
} from './pricing-engine';
import { SetBlockingOverrideDto } from './dto/blocking-override.dto';
import { SetPricingOverrideDto } from './dto/pricing-override.dto';
import { correlationHeaders } from '../observability/request-context';
import { effectiveAddOnPricing } from './add-on-pricing-override';

const FETCH_TIMEOUT_MS = 10_000;

function apiBase(): string {
  const configured = (
    process.env.TENANT_BACKEND_URL || 'http://tenant-api:4000/api'
  ).replace(/\/+$/, '');
  return configured.endsWith('/api') ? configured : `${configured}/api`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface ResolvedSubscriptionPricing {
  /** Effective pricing: version pricing + purchase effects + overrides. */
  pricing: PricingDocument;
  sources: { baseFee: string; ratePerUnit: string; minimumMonthly: string };
  /** Active add-ons with their resolved pricing. */
  addOns: ResolvedAddOn[];
}

/**
 * DB-backed pricing resolution + per-client overrides + strict-blocking
 * overrides + period usage reads. The money math itself lives in the pure
 * PricingEngine — this service only gathers the inputs.
 */
@Injectable()
export class PricingService {
  private readonly logger = new Logger(PricingService.name);

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly audit: AuditService,
    private readonly refresh: TenantRefreshService,
    // P2-D dual-path (pricing.reads; flag OFF = Prisma
    // byte-identical). Optional for direct-construction specs; Nest
    // injects once the coordinator wires the database/flags modules
    // (leads stance). P11-B: resolveForSubscription + the
    // fetchPeriodUsage emails-sent count ride pricing.money SYSTEM
    // read legs (money input, no operator actor on the job/tenant
    // callers); the tenant-backend usage fetch itself stays
    // external, outside any tx.
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {
    this.reads = new PricingReads(platformDb, closureFlags);
  }

  private writesEnabled(): boolean {
    return pricingWritesEnabled(
      { platformDb: this.platformDb, closureFlags: this.closureFlags },
      PRICING_WRITES_CLOSURE,
    );
  }

  private writeDeps() {
    return { platformDb: this.platformDb, closureFlags: this.closureFlags };
  }

  private readonly reads: PricingReads;

  /**
   * Resolve the effective pricing for a subscription (§4.1): version
   * pricing, APPLIED rate-tier purchases (latest wins), then tenant
   * overrides (explicit operator override wins over a purchase).
   * Add-ons active at `at` are resolved alongside.
   */
  async resolveForSubscription(
    subscriptionId: string,
    planVersion: {
      id: string;
      price?: unknown;
      currency?: string | null;
      pricing: unknown;
      features?: string[];
    },
    at = new Date(),
  ): Promise<ResolvedSubscriptionPricing> {
    if (
      pricingMoneyEnabled(
        { platformDb: this.platformDb, closureFlags: this.closureFlags },
        PRICING_MONEY_CLOSURE,
      )
    ) {
      const resolved = await runPricingMoneySystem(
        { platformDb: this.platformDb, closureFlags: this.closureFlags },
        'pricing-resolve-subscription',
        null,
        (tx) =>
          resolveSubscriptionPricingRow(tx, subscriptionId, planVersion, at),
      );
      if (!resolved) {
        throw new NotFoundException('Subscription not found');
      }
      return resolved;
    }
    const subscription = await this.prisma.subscription.findUnique({
      where: { id: subscriptionId },
      select: {
        tenantId: true,
        addOns: {
          where: {
            startedAt: { lte: at },
            OR: [{ endedAt: null }, { endedAt: { gt: at } }],
          },
          include: { addOn: true },
        },
      },
    });
    if (!subscription) {
      throw new NotFoundException('Subscription not found');
    }

    const [overrides, rateTierPurchases] = await Promise.all([
      this.prisma.tenantPricingOverride.findMany({
        where: { tenantId: subscription.tenantId },
      }),
      this.prisma.tenantPurchase.findMany({
        where: {
          tenantId: subscription.tenantId,
          type: 'RATE_TIER',
          status: 'APPLIED',
        },
        orderBy: { appliedAt: 'asc' },
      }),
    ]);

    const purchases = rateTierPurchases
      .map((purchase) => {
        const effect = purchase.effect as {
          perOrderRate?: unknown;
        } | null;
        const rate =
          effect && typeof effect.perOrderRate === 'number'
            ? effect.perOrderRate
            : null;
        return rate === null
          ? null
          : { feeKey: purchase.feeKey, perOrderRate: rate };
      })
      .filter((item): item is { feeKey: string; perOrderRate: number } =>
        item !== null,
      );

    const { pricing, sources } = resolveEffectivePricing({
      versionPricing: resolveVersionPricing(planVersion),
      overrides: overrides.map((row) => ({
        key: row.key,
        value: Number(row.value),
      })),
      rateTierPurchases: purchases,
    });

    // Trial-end rule (2026-11-22): a trial-granted add-on is NEVER billed
    // until the tenant confirms it at conversion (or an operator confirms
    // it). This is the single billing choke point — trial expiry, renewal,
    // plan-change close-out and quotes all flow through here — so one
    // filter fixes the silent trial-end billing and its repeat at every
    // later renewal. The rows still grant their features while attached
    // (the registry is a separate read); only the money waits.
    const addOns: ResolvedAddOn[] = subscription.addOns
      .filter((row) => !(row.trialGranted && !row.confirmedAt))
      .map((row) => {
        // Per-tenant override wins field-by-field over catalog.
        const effective = effectiveAddOnPricing(
          {
            price: Number(row.addOn.price),
            interval: row.addOn.interval,
            intervalDays: row.addOn.intervalDays,
            metering: row.addOn.metering,
          },
          {
            // Absent (undefined) = no override, same as null —
            // Number(undefined) is NaN and `undefined !== null`
            // would flag priceOverridden. Mirrors the Drizzle leg
            // (pricing.money resolveSubscriptionPricingRow).
            priceOverride:
              row.priceOverride === null || row.priceOverride === undefined
                ? null
                : Number(row.priceOverride),
            intervalOverride: row.intervalOverride ?? null,
            intervalDaysOverride: row.intervalDaysOverride ?? null,
            meteringOverride: row.meteringOverride ?? null,
          },
        );
        const metering = effective.metering
          ? parsePricingDocument({ metering: effective.metering }).metering
          : undefined;
        const planFeatures = planVersion.features ?? [];
        // Bought quantity (direct-purchase Inbox/POS units): renewal
        // charges price x quantity, labelled so the invoice line
        // shows the unit count.
        const quantity = Math.max(1, Math.floor(row.quantity ?? 1));
        return {
          name:
            quantity > 1 ? `${row.addOn.name} x ${quantity}` : row.addOn.name,
          baseFee: effective.price * quantity,
          catalogFee: Number(row.addOn.price) * quantity,
          priceOverridden: effective.priceOverridden,
          metering,
          features: row.addOn.features ?? [],
          period:
            effective.interval === 'CUSTOM'
              ? ('CUSTOM_DAYS' as const)
              : effective.interval,
          periodDays: effective.intervalDays ?? undefined,
          // Package already includes every granted feature: the
          // engine charges 0 (no double charge for bundled features).
          includedInPackage:
            (row.addOn.features ?? []).length > 0 &&
            (row.addOn.features ?? []).every((key) =>
              planFeatures.includes(key),
            ),
        };
      });

    return { pricing, sources, addOns };
  }

  /**
   * Dry-run: the effective pricing for a tenant on a version + the
   * computed bill for a hypothetical order count. No writes. Used by the
   * console preview and by operators answering "what will this tenant
   * pay?".
   */
  async preview(
    planId: string,
    versionId: string,
    options: { tenantId?: string; orders?: number },
    actor?: PricingActor,
  ) {
    const version = this.reads.enabled()
      ? await this.reads.read(actor, (tx) => previewPlanVersion(tx, versionId))
      : await this.prisma.planVersion.findUnique({
          where: { id: versionId },
          include: { plan: { select: { id: true, name: true } } },
        });
    if (!version || version.planId !== planId) {
      throw new NotFoundException('Plan version not found');
    }
    const orders = options.orders ?? 0;
    if (!Number.isInteger(orders) || orders < 0) {
      throw new BadRequestException('orders must be a non-negative integer');
    }

    let resolved: ResolvedSubscriptionPricing;
    if (options.tenantId) {
      const subscription = this.reads.enabled()
        ? await this.reads.read(actor, (tx) =>
            subscriptionIdForTenant(tx, options.tenantId!),
          )
        : await this.prisma.subscription.findUnique({
            where: { tenantId: options.tenantId },
            select: { id: true },
          });
      if (!subscription) {
        throw new NotFoundException('Tenant has no subscription');
      }
      resolved = await this.resolveForSubscription(subscription.id, version);
    } else {
      const { pricing, sources } = resolveEffectivePricing({
        versionPricing: resolveVersionPricing(version),
        overrides: [],
        rateTierPurchases: [],
      });
      resolved = { pricing, sources, addOns: [] };
    }

    const now = new Date();
    const periodEnd = addInterval(
      now,
      version.interval,
      version.intervalDays,
    );
    const computed = PricingEngine.compute({
      pricing: resolved.pricing,
      sources: resolved.sources,
      addOns: resolved.addOns,
      usage: { orders_per_month: orders },
      period: { start: now, end: periodEnd },
      planName: version.plan.name,
      intervalLabel:
        version.interval === 'ONE_TIME'
          ? 'one-time'
          : version.interval === 'YEARLY'
            ? 'yearly'
            : version.interval === 'CUSTOM'
              ? `${version.intervalDays ?? 30}-day`
              : 'monthly',
      periodLabel: `${formatDhakaDate(now)} to ${formatDhakaDate(periodEnd)}`,
    });

    return {
      planId: version.plan.id,
      planName: version.plan.name,
      versionId: version.id,
      version: version.version,
      effectivePricing: resolved.pricing,
      sources: resolved.sources,
      addOns: resolved.addOns,
      hypotheticalOrders: orders,
      bill: computed,
    };
  }

  /**
   * Live period usage from the tenant backend (§4.4). The billing engine
   * reads the LIVE count at billing time (never the UsageDaily snapshot,
   * which can be stale) and records it in the invoice trace. Throws on
   * any failure — the caller records the error and retries on the next
   * tick; a metered invoice is never created from a guessed number.
   */
  async fetchPeriodUsage(
    tenantId: string,
    slug: string,
    from: Date,
    to: Date,
  ): Promise<Record<string, number>> {
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!secret) {
      throw new BadGatewayException(
        'INTERNAL_SERVICE_SECRET is not configured; tenant usage is unavailable',
      );
    }
    const url =
      `${apiBase()}/internal/usage?tenantId=${encodeURIComponent(tenantId)}` +
      `&slug=${encodeURIComponent(slug)}` +
      `&from=${encodeURIComponent(from.toISOString())}` +
      `&to=${encodeURIComponent(to.toISOString())}`;

    let response: Response;
    try {
      response = await fetch(url, {
        headers: { 'x-platform-service-token': secret, ...correlationHeaders() },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      throw new BadGatewayException(
        `Tenant usage fetch failed: ${errorText(error)}`,
      );
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new BadGatewayException(
        `Tenant usage HTTP ${response.status}${text ? `: ${text.slice(0, 300)}` : ''}`,
      );
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new BadGatewayException('Tenant usage returned invalid JSON');
    }
    const limits = (payload as { limits?: unknown })?.limits;
    if (!Array.isArray(limits)) {
      throw new BadGatewayException('Tenant usage payload has no limits');
    }
    const captured: Record<string, number> = {};
    for (const row of limits) {
      if (!row || typeof row !== 'object') continue;
      const { key, used } = row as { key?: unknown; used?: unknown };
      if (typeof key !== 'string' || !isLimitKey(key)) continue;
      if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) {
        continue;
      }
      captured[key] = Math.floor(used);
    }
    // Period meters (2A): the backend's `meters` array rides the same
    // payload. Floats are preserved here — storage GB-months is
    // fractional, and the engine floors only its own configured metric
    // at compute time. Billing callers pass the whole record to the
    // engine, which reads only the metric the plan prices, so carrying
    // unpriced meters is safe.
    const meters = (payload as { meters?: unknown })?.meters;
    if (Array.isArray(meters)) {
      for (const row of meters) {
        if (!row || typeof row !== 'object') continue;
        const { key, used } = row as { key?: unknown; used?: unknown };
        if (typeof key !== 'string' || !isMeterKey(key)) continue;
        if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) {
          continue;
        }
        captured[key] = used;
      }
    }
    // emails_sent: the platform ledger IS the counter (backend payload
    // carries no email count). Count SEND rows in the same window so
    // calendar/billing email meters bill from truth, never a guess.
    captured.emails_sent = pricingMoneyEnabled(
      { platformDb: this.platformDb, closureFlags: this.closureFlags },
      PRICING_MONEY_CLOSURE,
    )
      ? await runPricingMoneySystem(
          { platformDb: this.platformDb, closureFlags: this.closureFlags },
          'pricing-fetch-period-usage',
          null,
          (tx) => emailsSentInWindowRow(tx, tenantId, from, to),
        )
      : await this.prisma.emailBalanceLedger.count({
          where: {
            tenantId,
            kind: 'SEND',
            createdAt: { gte: from, lt: to },
          },
        });
    if (Object.keys(captured).length === 0) {
      throw new BadGatewayException(
        'Tenant usage payload did not include any known limit counter',
      );
    }
    return captured;
  }

  // ── Per-client pricing overrides (§6/Q7) ─────────────────────────────

  async listOverrides(tenantId: string, actor?: PricingActor) {
    let tenant: {
      id: string;
      subscription: {
        planVersion: { id: string; pricing: unknown };
      } | null;
    } | null;
    let overrides: Array<{
      key: string;
      value: unknown;
      note: string | null;
      createdBy: string | null;
      updatedBy: string | null;
      updatedAt: Date;
    }>;
    if (this.reads.enabled()) {
      ({ tenant, overrides } = await this.reads.read(actor, async (tx) => {
        const tenant = await overridesTenant(tx, tenantId);
        const overrides = tenant
          ? await tenantPricingOverrides(tx, tenantId)
          : [];
        return { tenant, overrides };
      }));
    } else {
      tenant = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: {
          id: true,
          subscription: {
            select: {
              planVersion: { select: { id: true, pricing: true } },
            },
          },
        },
      });
      overrides = tenant
        ? await this.prisma.tenantPricingOverride.findMany({
            where: { tenantId },
            orderBy: { key: 'asc' },
          })
        : [];
    }
    if (!tenant) throw new NotFoundException('Tenant not found');
    const planPricing = parsePricingDocument(
      tenant.subscription?.planVersion?.pricing,
    );
    const planValues = {
      per_order_rate: planPricing.metering?.ratePerUnit ?? null,
      minimum_monthly: planPricing.metering?.minimumMonthly ?? null,
      base_fee: planPricing.baseFee?.amount ?? null,
    };
    return {
      tenantId,
      planValues,
      overrides: overrides.map((row) => ({
        key: row.key,
        value: Number(row.value),
        note: row.note,
        createdBy: row.createdBy,
        updatedBy: row.updatedBy,
        updatedAt: row.updatedAt,
        planValue:
          row.key === 'per_order_rate'
            ? planValues.per_order_rate
            : row.key === 'base_fee'
              ? planValues.base_fee
              : row.key.startsWith('feature:')
                ? (planPricing.featurePrices?.find(
                    (entry) =>
                      entry.featureKey === row.key.slice('feature:'.length),
                  )?.amount ?? null)
                : planValues.minimum_monthly,
      })),
    };
  }

  async setOverride(
    tenantId: string,
    dto: SetPricingOverrideDto,
    actorId?: string,
    actor?: PricingActor,
  ) {
    // pricing.writes: tenant/before guard reads + upsert + audit
    // in one tx (D1); refresh push after commit, as before.
    if (this.writesEnabled()) {
      const { override, slug } = await runPricingWrite(
        this.writeDeps(),
        PRICING_WRITE_PURPOSE,
        actor,
        ({ override, before }) => ({
          action: 'tenant.pricing.override.set',
          entity: 'TenantPricingOverride',
          entityId: override.id,
          tenantId,
          before: before
            ? { key: dto.key, value: String(before.value) }
            : null,
          after: { key: dto.key, value: String(dto.value) },
        }),
        async (tx) => {
          const tenant = await tenantSlugById(tx, tenantId);
          if (!tenant) throw new NotFoundException('Tenant not found');
          if (!isOverrideKey(dto.key)) {
            throw new BadRequestException(
              `Unknown override key "${dto.key}"`,
            );
          }
          const before = await pricingOverrideByKey(tx, tenantId, dto.key);
          const override = await upsertPricingOverride(tx, {
            tenantId,
            key: dto.key,
            value: dto.value,
            note: dto.note ?? null,
            actorId: actorId ?? null,
          });
          return { override, before, slug: tenant.slug };
        },
      );
      const pushed = await this.refresh.pushRefresh(slug);
      if (!pushed.ok) {
        this.logger.warn(
          `Entitlement refresh push failed for ${slug}: ${pushed.error}`,
        );
      }
      return override;
    }
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, slug: true },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');
    if (!isOverrideKey(dto.key)) {
      throw new BadRequestException(`Unknown override key "${dto.key}"`);
    }
    const before = await this.prisma.tenantPricingOverride.findUnique({
      where: { tenantId_key: { tenantId, key: dto.key } },
    });
    const override = await this.prisma.tenantPricingOverride.upsert({
      where: { tenantId_key: { tenantId, key: dto.key } },
      create: {
        tenantId,
        key: dto.key,
        value: dto.value,
        note: dto.note ?? null,
        createdBy: actorId ?? null,
      },
      update: {
        value: dto.value,
        note: dto.note ?? null,
        updatedBy: actorId ?? null,
      },
    });
    await this.audit.record({
      actorId,
      tenantId,
      action: 'tenant.pricing.override.set',
      entity: 'TenantPricingOverride',
      entityId: override.id,
      before: before ? { key: dto.key, value: String(before.value) } : null,
      after: { key: dto.key, value: String(dto.value) },
    });
    const pushed = await this.refresh.pushRefresh(tenant.slug);
    if (!pushed.ok) {
      this.logger.warn(
        `Entitlement refresh push failed for ${tenant.slug}: ${pushed.error}`,
      );
    }
    return override;
  }

  async deleteOverride(
    tenantId: string,
    key: string,
    actorId?: string,
    actor?: PricingActor,
  ) {
    if (this.writesEnabled()) {
      const { slug } = await runPricingWrite(
        this.writeDeps(),
        PRICING_WRITE_PURPOSE,
        actor,
        ({ before }) => ({
          action: 'tenant.pricing.override.delete',
          entity: 'TenantPricingOverride',
          entityId: before.id,
          tenantId,
          before: { key, value: String(before.value) },
        }),
        async (tx) => {
          const tenant = await tenantSlugById(tx, tenantId);
          if (!tenant) throw new NotFoundException('Tenant not found');
          if (!isOverrideKey(key)) {
            throw new BadRequestException(`Unknown override key "${key}"`);
          }
          const before = await pricingOverrideByKey(tx, tenantId, key);
          if (!before) {
            throw new NotFoundException('Pricing override not found');
          }
          const deleted = await deletePricingOverrideRow(tx, tenantId, key);
          if (!deleted) {
            throw new NotFoundException('Pricing override not found');
          }
          return { before, slug: tenant.slug };
        },
      );
      const pushed = await this.refresh.pushRefresh(slug);
      if (!pushed.ok) {
        this.logger.warn(
          `Entitlement refresh push failed for ${slug}: ${pushed.error}`,
        );
      }
      return { tenantId, key, deleted: true };
    }
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, slug: true },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');
    if (!isOverrideKey(key)) {
      throw new BadRequestException(`Unknown override key "${key}"`);
    }
    const before = await this.prisma.tenantPricingOverride.findUnique({
      where: { tenantId_key: { tenantId, key } },
    });
    if (!before) throw new NotFoundException('Pricing override not found');
    await this.prisma.tenantPricingOverride.delete({
      where: { tenantId_key: { tenantId, key } },
    });
    await this.audit.record({
      actorId,
      tenantId,
      action: 'tenant.pricing.override.delete',
      entity: 'TenantPricingOverride',
      entityId: before.id,
      before: { key, value: String(before.value) },
    });
    const pushed = await this.refresh.pushRefresh(tenant.slug);
    if (!pushed.ok) {
      this.logger.warn(
        `Entitlement refresh push failed for ${tenant.slug}: ${pushed.error}`,
      );
    }
    return { tenantId, key, deleted: true };
  }

  // ── Per-client strict-blocking overrides (§9) ────────────────────────

  async getBlockingOverride(tenantId: string, actor?: PricingActor) {
    const tenant = this.reads.enabled()
      ? await this.reads.read(actor, (tx) => blockingTenant(tx, tenantId))
      : await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        status: true,
        graceEndsAt: true,
        blockingOverride: true,
        subscription: {
          select: {
            status: true,
            planVersion: { select: { pricing: true } },
          },
        },
      },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');
    const planPricing = parsePricingDocument(
      tenant.subscription?.planVersion?.pricing,
    );
    const config = resolveBlockingConfig({
      planBlocking: planPricing.blocking ?? null,
      override: tenant.blockingOverride,
    });
    return {
      tenantId,
      override: tenant.blockingOverride,
      planBlocking: planPricing.blocking ?? null,
      effective: config,
      blockedAreasNow: resolveBlockedAreas({
        subscriptionStatus: tenant.subscription?.status ?? null,
        tenantStatus: tenant.status,
        graceEndsAt: tenant.graceEndsAt,
        config,
      }),
    };
  }

  async setBlockingOverride(
    tenantId: string,
    dto: SetBlockingOverrideDto,
    actorId?: string,
    actor?: PricingActor,
  ) {
    const validate = () => {
      if (!isBlockingMode(dto.mode)) {
        throw new BadRequestException(`Unknown blocking mode "${dto.mode}"`);
      }
      const areas = [...new Set(dto.blockedAreas)];
      for (const area of areas) {
        if (!isBlockingArea(area)) {
          throw new BadRequestException(`Unknown blocking area "${area}"`);
        }
        // R-4: orders / storefront_checkout can never be selected as
        // blocked areas — the console enforces this in the UI and the
        // server enforces it here, at write time.
        if (isForbiddenBlockingArea(area)) {
          throw new BadRequestException(
            `"${area}" can never be a blocked area (R-4 — order intake and storefront serving are never blocked)`,
          );
        }
      }
      return areas;
    };
    if (this.writesEnabled()) {
      const { override, slug, areas } = await runPricingWrite(
        this.writeDeps(),
        PRICING_WRITE_PURPOSE,
        actor,
        ({ before, areas }) => ({
          action: 'tenant.blocking.override.set',
          entity: 'TenantBlockingOverride',
          entityId: tenantId,
          tenantId,
          before: before
            ? { mode: before.mode, blockedAreas: before.blockedAreas }
            : null,
          after: { mode: dto.mode, blockedAreas: areas },
        }),
        async (tx) => {
          const tenant = await tenantSlugById(tx, tenantId);
          if (!tenant) throw new NotFoundException('Tenant not found');
          const areas = validate();
          const before = await blockingOverrideByTenant(tx, tenantId);
          const override = await upsertBlockingOverride(tx, {
            tenantId,
            mode: dto.mode,
            blockedAreas: areas,
            note: dto.note ?? null,
            actorId: actorId ?? null,
          });
          return { override, before, slug: tenant.slug, areas };
        },
      );
      const pushed = await this.refresh.pushRefresh(slug);
      if (!pushed.ok) {
        this.logger.warn(
          `Entitlement refresh push failed for ${slug}: ${pushed.error}`,
        );
      }
      return override;
    }
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, slug: true },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');
    const areas = validate();
    const before = await this.prisma.tenantBlockingOverride.findUnique({
      where: { tenantId },
    });
    const override = await this.prisma.tenantBlockingOverride.upsert({
      where: { tenantId },
      create: {
        tenantId,
        mode: dto.mode,
        blockedAreas: areas,
        note: dto.note ?? null,
        createdBy: actorId ?? null,
      },
      update: {
        mode: dto.mode,
        blockedAreas: areas,
        note: dto.note ?? null,
        updatedBy: actorId ?? null,
      },
    });
    await this.audit.record({
      actorId,
      tenantId,
      action: 'tenant.blocking.override.set',
      entity: 'TenantBlockingOverride',
      entityId: tenantId,
      before: before
        ? { mode: before.mode, blockedAreas: before.blockedAreas }
        : null,
      after: { mode: dto.mode, blockedAreas: areas },
    });
    const pushed = await this.refresh.pushRefresh(tenant.slug);
    if (!pushed.ok) {
      this.logger.warn(
        `Entitlement refresh push failed for ${tenant.slug}: ${pushed.error}`,
      );
    }
    return override;
  }

  async deleteBlockingOverride(
    tenantId: string,
    actorId?: string,
    actor?: PricingActor,
  ) {
    if (this.writesEnabled()) {
      const { slug } = await runPricingWrite(
        this.writeDeps(),
        PRICING_WRITE_PURPOSE,
        actor,
        ({ before }) => ({
          action: 'tenant.blocking.override.delete',
          entity: 'TenantBlockingOverride',
          entityId: tenantId,
          tenantId,
          before: { mode: before.mode, blockedAreas: before.blockedAreas },
        }),
        async (tx) => {
          const tenant = await tenantSlugById(tx, tenantId);
          if (!tenant) throw new NotFoundException('Tenant not found');
          const before = await blockingOverrideByTenant(tx, tenantId);
          if (!before) {
            throw new NotFoundException('Blocking override not found');
          }
          const deleted = await deleteBlockingOverrideRow(tx, tenantId);
          if (!deleted) {
            throw new NotFoundException('Blocking override not found');
          }
          return { before, slug: tenant.slug };
        },
      );
      const pushed = await this.refresh.pushRefresh(slug);
      if (!pushed.ok) {
        this.logger.warn(
          `Entitlement refresh push failed for ${slug}: ${pushed.error}`,
        );
      }
      return { tenantId, deleted: true };
    }
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, slug: true },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');
    const before = await this.prisma.tenantBlockingOverride.findUnique({
      where: { tenantId },
    });
    if (!before) throw new NotFoundException('Blocking override not found');
    await this.prisma.tenantBlockingOverride.delete({
      where: { tenantId },
    });
    await this.audit.record({
      actorId,
      tenantId,
      action: 'tenant.blocking.override.delete',
      entity: 'TenantBlockingOverride',
      entityId: tenantId,
      before: { mode: before.mode, blockedAreas: before.blockedAreas },
    });
    const pushed = await this.refresh.pushRefresh(tenant.slug);
    if (!pushed.ok) {
      this.logger.warn(
        `Entitlement refresh push failed for ${tenant.slug}: ${pushed.error}`,
      );
    }
    return { tenantId, deleted: true };
  }
}
