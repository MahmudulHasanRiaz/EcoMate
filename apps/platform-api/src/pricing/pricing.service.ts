import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectPlatformDatabase, PlatformDatabaseService } from '../database';
import {
  blockingTenant,
  overridesTenant,
  previewPlanVersion,
  subscriptionIdForTenant,
  tenantPricingOverrides,
} from './pricing.drizzle';
import { PricingReads, type PricingActor } from './pricing-reads';
import { emailsSentInWindowRow, resolveSubscriptionPricingRow, runPricingMoneySystem } from './pricing.money.drizzle';
import { PRICING_WRITE_PURPOSE, blockingOverrideByTenant, deleteBlockingOverride as deleteBlockingOverrideRow, deletePricingOverride as deletePricingOverrideRow, pricingOverrideByKey, runPricingWrite, tenantSlugById, upsertBlockingOverride, upsertPricingOverride } from './pricing.writes.drizzle';
import { isLimitKey } from '@ecomate/shared-types';
import { AuditService } from '../common/audit.service';
import { TenantRefreshService } from '../common/tenant-refresh.service';
import { addInterval } from '../billing/billing-dates';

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
    
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
  ) {
    this.reads = new PricingReads(platformDb);
  }

  

  private writeDeps() {
    return { platformDb: this.platformDb,  };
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
    const resolved = await runPricingMoneySystem(
      { platformDb: this.platformDb,  },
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
    const version = (await this.reads.read(actor, (tx) => previewPlanVersion(tx, versionId)));
    if (!version || version.planId !== planId) {
      throw new NotFoundException('Plan version not found');
    }
    const orders = options.orders ?? 0;
    if (!Number.isInteger(orders) || orders < 0) {
      throw new BadRequestException('orders must be a non-negative integer');
    }

    let resolved: ResolvedSubscriptionPricing;
    if (options.tenantId) {
      const subscription = (await this.reads.read(actor, (tx) =>
            subscriptionIdForTenant(tx, options.tenantId!),
          ));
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
    captured.emails_sent = (await runPricingMoneySystem(
          { platformDb: this.platformDb,  },
          'pricing-fetch-period-usage',
          null,
          (tx) => emailsSentInWindowRow(tx, tenantId, from, to),
        ));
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
    ({ tenant, overrides } = await this.reads.read(actor, async (tx) => {
      const tenant = await overridesTenant(tx, tenantId);
      const overrides = tenant
        ? await tenantPricingOverrides(tx, tenantId)
        : [];
      return { tenant, overrides };
    }));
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

  async deleteOverride(
    tenantId: string,
    key: string,
    actorId?: string,
    actor?: PricingActor,
  ) {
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

  // ── Per-client strict-blocking overrides (§9) ────────────────────────

  async getBlockingOverride(tenantId: string, actor?: PricingActor) {
    const tenant = (await this.reads.read(actor, (tx) => blockingTenant(tx, tenantId)));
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

  async deleteBlockingOverride(
    tenantId: string,
    actorId?: string,
    actor?: PricingActor,
  ) {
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
}
