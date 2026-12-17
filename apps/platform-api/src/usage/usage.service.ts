import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  LIMIT_KEYS,
  LimitKey,
  coerceLimit,
  isLimitKey,
} from '@ecomate/shared-types';
import { AuditService } from '../common/audit.service';
import { Prisma } from '../generated/prisma';
import { EmailBalanceService } from '../email-balance/email-balance.service';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PLATFORM_CLOSURE_REGISTRY,
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
  type PlatformClosureKey,
  type PlatformPurpose,
  type PlatformRole,
} from '../database';
import { PlatformPrismaService } from '../prisma/prisma.service';
import {
  usageDailyWindow,
  usageLatestSnapshots,
  usageOverviewTenants,
  usageRefreshTenantIds,
  usageTenantById,
} from './usage.drizzle';
import {
  deleteLimitOverride,
  limitOverrideByKey,
  runUsageWrite,
  upsertLimitOverride,
  usageTenantSlugById,
  usageWritesEnabled,
} from './usage.writes.drizzle';
import {
  runUsageBalance,
  upsertUsageSnapshot,
  usageBalancesEnabled,
} from './usage.balances.drizzle';

/** Authenticated operator identity for dual-path context minting. */
export interface UsageActor {
  id: string;
  role: string;
}

// Coordinator integration (P3): register 'usage.reads' in
// closure-flags.registry.ts + 'usage.read' in database.types.ts
// (PLATFORM_READ_ROLES, default 'read') + PLATFORM_DRIZZLE_
// CLOSURE_USAGE_READS env companions, together. Until then the
// registry guard keeps every read on Prisma.
const USAGE_READS_CLOSURE = 'usage.reads' as PlatformClosureKey;
const USAGE_READ_PURPOSE = 'usage.read' as PlatformPurpose;
import {
  EffectiveLimitRow,
  LimitOverrideLike,
  describeLimits,
  dhakaDateOnly,
  formatDhakaDate,
  usagePercent,
} from './usage.limits';
import { correlationHeaders } from '../observability/request-context';

const FETCH_TIMEOUT_MS = 10_000;
const REFRESH_TIMEOUT_MS = 5_000;
const DEFAULT_WINDOW_DAYS = 30;
const MAX_WINDOW_DAYS = 90;

export interface UsageMetricRow extends EffectiveLimitRow {
  used: number | null;
  percent: number | null;
  warning: boolean;
  over: boolean;
  /** Dhaka calendar day of the snapshot the usage came from (null = none). */
  capturedAt: string | null;
}

export interface TenantUsageResponse {
  tenant: { id: string; slug: string; name: string; status: string };
  planName: string | null;
  metrics: UsageMetricRow[];
  overrides: Array<LimitOverrideLike & { updatedAt: string }>;
  history: Record<string, Array<{ date: string; value: number }>>;
  lastCollectedAt: string | null;
  /**
   * D3 order-origin split (same Dhaka day as the orders_per_month
   * snapshot). Null until a refresh has stored one — the split sums to
   * the orders_per_month `used` value: total = storefront + imported +
   * other. ALL orders count toward U1; the split is disclosure, not a
   * second meter.
   */
  ordersBreakdown: {
    total: number;
    storefront: number;
    imported: number;
    other: number;
    capturedAt: string;
  } | null;
  /** D4 sync meter (defined, counted, not yet priced). Nulls until captured. */
  syncOperations: { used: number | null; capturedAt: string | null };
}

/**
 * UsageDaily metrics that are not plan limits: the D4 sync meter and the
 * D3 order-origin split. They are stored in the same table (one row per
 * metric per Dhaka day) so history works identically; they never flow
 * through describeLimits / overrides (they have no plan limit).
 *
 * The phase-2 meters (2A) join them: `swu`, `tracked_events`,
 * `storage_gb_months` (from the backend snapshot) and `emails_sent`
 * (from the platform email ledger — see refreshTenant). All are
 * defined-but-not-priced: stored for history, never billed yet (G5).
 */
const EXTRA_USAGE_METRICS = [
  'sync_operations',
  'orders_storefront',
  'orders_imported',
  'orders_other',
  'swu',
  'tracked_events',
  'emails_sent',
  'storage_gb_months',
] as const;

/** Backend-snapshot meter keys (the `meters` array of /internal/usage). */
/** Every metric key ever stored in UsageDaily (limits + extras). */
const KNOWN_USAGE_METRICS: string[] = [...LIMIT_KEYS, ...EXTRA_USAGE_METRICS];

/**
 * Bounded fan-out for refreshAll: each tenant refresh is one HTTP fetch
 * plus ONE usage upsert statement, so 4 in flight stays well inside the
 * platform pg pool (max 10) while cutting a sequential sweep ~4x.
 */
const REFRESH_ALL_CONCURRENCY = 4;

const METER_USAGE_KEYS = new Set([
  'sync_operations',
  'swu',
  'tracked_events',
  'storage_gb_months',
]);

/** 1st of the current calendar month, Asia/Dhaka (UTC+6, no DST). */
export function startOfDhakaMonth(now: Date = new Date()): Date {
  const dhaka = new Date(now.getTime() + 6 * 60 * 60 * 1000);
  return new Date(
    Date.UTC(dhaka.getUTCFullYear(), dhaka.getUTCMonth(), 1) - 6 * 60 * 60 * 1000,
  );
}

function isUsageMetricKey(value: string): boolean {
  return (
    isLimitKey(value) ||
    (EXTRA_USAGE_METRICS as readonly string[]).includes(value)
  );
}

type LatestMetric = { value: number; date: string };

function buildOrdersBreakdown(
  latest: Map<string, LatestMetric>,
): TenantUsageResponse['ordersBreakdown'] {
  const storefront = latest.get('orders_storefront');
  const imported = latest.get('orders_imported');
  const other = latest.get('orders_other');
  if (!storefront || !imported || !other) return null;
  return {
    total: storefront.value + imported.value + other.value,
    storefront: storefront.value,
    imported: imported.value,
    other: other.value,
    capturedAt: [storefront.date, imported.date, other.date].sort().at(-1)!,
  };
}

function buildSyncOperations(
  latest: Map<string, LatestMetric>,
): TenantUsageResponse['syncOperations'] {
  const row = latest.get('sync_operations');
  return { used: row?.value ?? null, capturedAt: row?.date ?? null };
}

function apiBase(): string {
  const configured = (
    process.env.TENANT_BACKEND_URL || 'http://tenant-api:4000/api'
  ).replace(/\/+$/, '');
  return configured.endsWith('/api') ? configured : `${configured}/api`;
}

function windowDays(value?: number): number {
  const days = Number(value ?? DEFAULT_WINDOW_DAYS);
  if (!Number.isFinite(days)) return DEFAULT_WINDOW_DAYS;
  return Math.min(MAX_WINDOW_DAYS, Math.max(1, Math.floor(days)));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Cross-tenant usage reads for the platform console.
 *
 * The platform is the authority for plan limits and per-tenant overrides; the
 * tenant runtime is the authority for consumed counters. A refresh pulls the
 * counters over the internal service channel and stores one `UsageDaily` row
 * per metric and Dhaka calendar day, so the dashboard never invents numbers.
 */
@Injectable()
export class UsageService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(UsageService.name);
  private refreshTimer: NodeJS.Timeout | null = null;
  private refreshInitialTimer: NodeJS.Timeout | null = null;
  private scheduledRefreshRunning = false;

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly audit: AuditService,
    private readonly emailBalance: EmailBalanceService,
    // usage.reads dual-path (flag OFF = Prisma byte-identical).
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private readsEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags &&
      USAGE_READS_CLOSURE in PLATFORM_CLOSURE_REGISTRY &&
      this.closureFlags.isEnabled(USAGE_READS_CLOSURE)
    );
  }

  private writesEnabled(): boolean {
    return usageWritesEnabled({
      platformDb: this.platformDb,
      closureFlags: this.closureFlags,
    });
  }

  private operatorCtx(actor: UsageActor) {
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: USAGE_READ_PURPOSE,
      operationClass: 'read',
    });
  }

  /** Scheduled refresh / post-refresh re-read: no operator. */
  private systemCtx(tenantId?: string) {
    return mintSystemContext({
      job: 'usage-refresh',
      purpose: USAGE_READ_PURPOSE,
      operationClass: 'read',
      tenantIds: tenantId ? [tenantId] : undefined,
    });
  }

  /**
   * Scheduled daily usage refresh: without it UsageDaily only moves when
   * an operator clicks refresh, so SWU/meter history (and margin) goes
   * stale. Same setInterval pattern as the billing/TLS jobs — no external
   * scheduler. USAGE_REFRESH_ENABLED=false disables; the interval is
   * tunable via USAGE_REFRESH_INTERVAL_MS (default 24h, floor 60s) and
   * the first run is delayed (USAGE_REFRESH_INITIAL_DELAY_MS, default
   * 5 min) so a deploy does not stampede the tenant backend at boot.
   */
  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test') return;
    if (process.env.USAGE_REFRESH_ENABLED === 'false') {
      this.logger.log('Scheduled usage refresh disabled (USAGE_REFRESH_ENABLED=false)');
      return;
    }
    const intervalMs = Math.max(
      60_000,
      Number(process.env.USAGE_REFRESH_INTERVAL_MS) || 24 * 60 * 60 * 1000,
    );
    const initialDelayMs = Math.max(
      0,
      Number(process.env.USAGE_REFRESH_INITIAL_DELAY_MS) || 5 * 60 * 1000,
    );
    const run = () => {
      void this.runScheduledRefresh().catch((error) => {
        this.logger.error(
          `Scheduled usage refresh failed: ${errorText(error)}`,
        );
      });
    };
    this.refreshInitialTimer = setTimeout(run, initialDelayMs);
    this.refreshInitialTimer.unref();
    this.refreshTimer = setInterval(run, intervalMs);
    this.refreshTimer.unref();
    this.logger.log(
      `Scheduled usage refresh every ${intervalMs}ms (first in ${initialDelayMs}ms)`,
    );
  }

  onModuleDestroy(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.refreshInitialTimer) clearTimeout(this.refreshInitialTimer);
    this.refreshTimer = null;
    this.refreshInitialTimer = null;
  }

  /** One scheduled sweep; overlapping runs are skipped, never queued. */
  async runScheduledRefresh(): Promise<void> {
    if (this.scheduledRefreshRunning) return;
    this.scheduledRefreshRunning = true;
    try {
      const result = await this.refreshAll();
      this.logger.log(
        `Scheduled usage refresh: ${result.refreshed}/${result.total} tenants refreshed` +
          (result.failed.length > 0
            ? `, ${result.failed.length} failed (${result.failed
                .map((f) => f.tenantId)
                .join(', ')})`
            : ''),
      );
    } finally {
      this.scheduledRefreshRunning = false;
    }
  }

  async refreshTenant(
    id: string,
    actor?: UsageActor,
  ): Promise<TenantUsageResponse> {
    const tenant = await this.loadTenant(id, actor);
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!secret) {
      throw new BadGatewayException(
        'INTERNAL_SERVICE_SECRET is not configured; tenant usage is unavailable',
      );
    }

    const url =
      `${apiBase()}/internal/usage?tenantId=${encodeURIComponent(id)}` +
      `&slug=${encodeURIComponent(tenant.slug)}`;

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

    const captured = new Map<LimitKey, number>();
    for (const row of limits) {
      if (!row || typeof row !== 'object') continue;
      const { key, used } = row as { key?: unknown; used?: unknown };
      if (typeof key !== 'string' || !isLimitKey(key)) continue;
      if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) {
        continue;
      }
      captured.set(key, Math.floor(used));
    }

    if (captured.size === 0) {
      throw new BadGatewayException(
        'Tenant usage payload did not include any known limit counter',
      );
    }

    // D3 + D4 extras (optional — older backends do not send them; absent
    // simply means nothing is stored for them this refresh). They ride
    // the same UsageDaily table so the console gets history for free.
    // Meter readings are stored as floats — NEVER floored: storage
    // GB-months is fractional (2.75 GB-months is real usage), and the
    // engine floors only its own configured metric at compute time.
    const extra = new Map<string, number>();
    const meters = (payload as { meters?: unknown })?.meters;
    if (Array.isArray(meters)) {
      for (const row of meters) {
        if (!row || typeof row !== 'object') continue;
        const { key, used } = row as { key?: unknown; used?: unknown };
        if (typeof key !== 'string' || !METER_USAGE_KEYS.has(key)) continue;
        if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) {
          continue;
        }
        extra.set(key, used);
      }
    }
    const breakdown = (payload as { ordersBreakdown?: unknown })
      ?.ordersBreakdown;
    if (breakdown && typeof breakdown === 'object') {
      const parts: Array<[string, string]> = [
        ['storefront', 'orders_storefront'],
        ['imported', 'orders_imported'],
        ['other', 'orders_other'],
      ];
      for (const [field, metric] of parts) {
        const value = (breakdown as Record<string, unknown>)[field];
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
          extra.set(metric, Math.floor(value));
        }
      }
    }

    // U3 email meter (D3): the ledger IS the counter. Current Dhaka
    // month, counted live from platform-api's own ledger — the backend
    // snapshot carries no email count. Best-effort for this display
    // snapshot: a failed count skips the row (and warns) instead of
    // failing the whole refresh; the ledger stays authoritative and
    // billing (2C) reads it directly at invoice time.
    try {
      const now = new Date();
      const sent = await this.emailBalance.countSendsInWindow(
        id,
        startOfDhakaMonth(now),
        now,
      );
      extra.set('emails_sent', sent);
    } catch (error) {
      this.logger.warn(
        `Email meter count failed for tenant ${id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const date = dhakaDateOnly(new Date());
    await this.writeUsageSnapshot(
      id,
      date,
      [...captured.entries(), ...extra.entries()],
      actor,
    );

    return this.getTenantUsage(id, undefined, actor);
  }

  /**
   * One statement for the whole snapshot. The previous shape fired ~15
   * parallel upserts per refresh against a pg pool of max 10, so a single
   * refresh oversubscribed the pool and concurrent refreshes queued into
   * the 10s connection timeout. id/updatedAt are set explicitly because
   * Prisma's @default(uuid())/@updatedAt are client-side and do not apply
   * to raw inserts; gen_random_uuid() is core Postgres (>=13).
   */
  private async writeUsageSnapshot(
    tenantId: string,
    date: Date,
    entries: Array<[string, number]>,
    actor?: UsageActor,
  ): Promise<void> {
    if (entries.length === 0) return;
    // usage.balances: same one-statement upsert on a PlatformTx,
    // exact Decimal(18,4) text binds, audit in-tx (audit-count
    // gain vs Prisma leg — Boss call at flip). The external
    // fetch already happened before this write leg.
    if (
      usageBalancesEnabled({
        platformDb: this.platformDb,
        closureFlags: this.closureFlags,
      })
    ) {
      const now = new Date();
      await runUsageBalance(
        { platformDb: this.platformDb, closureFlags: this.closureFlags },
        { actor, job: 'usage-refresh' },
        {
          tenantId,
          action: 'usage.metering.snapshot',
          entity: 'Tenant',
          entityId: tenantId,
          after: {
            date: date.toISOString().slice(0, 10),
            metrics: [...new Map(entries).keys()],
          },
        },
        (tx) => upsertUsageSnapshot(tx, tenantId, date, entries, now),
      );
      return;
    }
    const rows = entries.map(
      ([metric, value]) =>
        Prisma.sql`(gen_random_uuid()::text, ${tenantId}, ${date}::date, ${metric}, ${value}, NOW())`,
    );
    await this.prisma.$executeRaw(Prisma.sql`
      INSERT INTO "UsageDaily" (id, "tenantId", date, metric, value, "updatedAt")
      VALUES ${Prisma.join(rows)}
      ON CONFLICT ("tenantId", date, metric)
      DO UPDATE SET value = EXCLUDED.value, "updatedAt" = NOW()
    `);
  }

  async getTenantUsage(
    id: string,
    days?: number,
    actor?: UsageActor,
  ): Promise<TenantUsageResponse> {
    const window = windowDays(days);
    const start = new Date(Date.now() - window * 86_400_000);

    // P10-D: console read dual-paths under usage.reads with
    // operator identity; the post-refresh re-read (scheduled
    // refresh, no actor) uses SYSTEM identity under the same
    // closure — the snapshot write leg already committed under
    // usage.balances, so no write closure splits.
    const { tenant, rows } = this.readsEnabled()
      ? await this.platformDb!.withPlatform(
          actor ? this.operatorCtx(actor) : this.systemCtx(id),
          async (tx) => {
            const found = await usageTenantById(tx, id);
            if (!found) throw new NotFoundException('Tenant not found');
            return {
              tenant: found,
              rows: await usageDailyWindow(tx, id, start),
            };
          },
        )
        : {
            tenant: await this.loadTenant(id, actor),
            rows: await this.prisma.usageDaily.findMany({
              where: { tenantId: id, date: { gte: start } },
              orderBy: { date: 'asc' },
              select: {
                metric: true,
                value: true,
                date: true,
                updatedAt: true,
              },
            }),
          };

    const history: Record<string, Array<{ date: string; value: number }>> = {};
    const latest = new Map<string, { value: number; date: string }>();
    const collected: string[] = [];

    for (const row of rows) {
      if (!isUsageMetricKey(row.metric)) continue;
      const value = Number(row.value);
      if (!Number.isFinite(value)) continue;
      const date = formatDhakaDate(new Date(row.date));
      history[row.metric] ??= [];
      history[row.metric].push({ date, value });
      latest.set(row.metric, { value, date });
      collected.push(row.updatedAt.toISOString());
    }

    if (collected.length > 0) {
      collected.sort();
    }

    const planVersion =
      tenant.subscription?.planVersion ?? tenant.planVersion ?? null;
    const overrides = this.overridesOf(tenant.limitOverrides);
    const metrics = describeLimits(planVersion?.limits, overrides).map(
      (row): UsageMetricRow => {
        const snapshot = latest.get(row.key) ?? null;
        const used = snapshot?.value ?? null;
        const percent = usagePercent(used, row.limit);
        return {
          ...row,
          used,
          percent,
          warning: percent !== null && percent >= 80,
          over: used !== null && row.limit !== null && used > row.limit,
          capturedAt: snapshot?.date ?? null,
        };
      },
    );

    return {
      tenant: {
        id: tenant.id,
        slug: tenant.slug,
        name: tenant.name,
        status: tenant.status,
      },
      planName: planVersion?.plan?.name ?? null,
      metrics,
      overrides,
      history,
      lastCollectedAt:
        collected.length > 0 ? collected[collected.length - 1] : null,
      ordersBreakdown: buildOrdersBreakdown(latest),
      syncOperations: buildSyncOperations(latest),
    };
  }

  async overview(days?: number, actor?: UsageActor) {
    const window = windowDays(days);
    const start = new Date(Date.now() - window * 86_400_000);

    // P11-C: no-actor overview (internal/scheduled callers)
    // dual-paths under usage.reads with SYSTEM identity, like
    // getTenantUsage's post-refresh re-read (P10-D), instead of
    // staying Prisma-pinned with every flag ON.
    if (this.readsEnabled()) {
      const { tenants, rows } = await this.platformDb!.withPlatform(
        actor ? this.operatorCtx(actor) : this.systemCtx(),
        async (tx) => {
          const found = await usageOverviewTenants(tx);
          return {
            tenants: found,
            rows: await usageLatestSnapshots(
              tx,
              found.map((tenant) => tenant.id),
              KNOWN_USAGE_METRICS,
              start,
            ),
          };
        },
      );
      return this.overviewOf(window, tenants, rows);
    }

    const tenants = await this.prisma.tenant.findMany({
      // System tenant (console inbox) is not metered/listed.
      where: { status: { not: 'DELETED' }, isSystem: false },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        slug: true,
        name: true,
        status: true,
        planVersion: {
          select: { limits: true, plan: { select: { name: true } } },
        },
        subscription: {
          select: {
            planVersion: {
              select: { limits: true, plan: { select: { name: true } } },
            },
          },
        },
        limitOverrides: {
          select: { key: true, value: true, note: true, updatedAt: true },
        },
      },
    });

    const ids = tenants.map((tenant) => tenant.id);
    // Latest snapshot per (tenant, metric) in ONE index-served query.
    // The previous shape loaded every UsageDaily row for every tenant
    // for the whole window (15 metrics x 90 days x tenants) and kept
    // 15 rows per tenant. DISTINCT ON picks the newest date per metric
    // (unique on tenantId+date+metric, so no tie); the window MAX is
    // the per-tenant last-collected instant over the same known-metric
    // rows the JS loop used to scan. The date bound is the UTC calendar
    // day of `start`, matching how Prisma binds a Date against @db.Date.
    const rows =
      ids.length === 0
        ? []
        : await this.prisma.$queryRaw<
            Array<{
              tenantId: string;
              metric: string;
              value: unknown;
              date: Date;
              lastCollectedAt: Date;
            }>
          >(Prisma.sql`
            SELECT DISTINCT ON (u."tenantId", u.metric)
                   u."tenantId" AS "tenantId",
                   u.metric AS metric,
                   u.value AS value,
                   u.date AS date,
                   MAX(u."updatedAt") OVER (PARTITION BY u."tenantId")
                     AS "lastCollectedAt"
            FROM "UsageDaily" u
            WHERE u."tenantId" = ANY(${ids}::text[])
              AND u.date >= ${start.toISOString().slice(0, 10)}::date
              AND u.metric = ANY(${KNOWN_USAGE_METRICS}::text[])
            ORDER BY u."tenantId", u.metric, u.date DESC
          `);

    return this.overviewOf(window, tenants, rows);
  }

  private overviewOf(
    window: number,
    tenants: Array<{
      id: string;
      slug: string;
      name: string;
      status: string;
      planVersion: {
        limits: unknown;
        plan: { name: string } | null;
      } | null;
      subscription: {
        planVersion: {
          limits: unknown;
          plan: { name: string } | null;
        } | null;
      } | null;
      limitOverrides: Array<{
        key: string;
        value: number;
        note: string | null;
        updatedAt: Date;
      }>;
    }>,
    rows: Array<{
      tenantId: string;
      metric: string;
      value: unknown;
      date: Date;
      lastCollectedAt: Date;
    }>,
  ) {
    const latest = new Map<string, Map<string, { value: number; date: string }>>();
    const collected = new Map<string, string>();
    for (const row of rows) {
      const value = Number(row.value);
      if (!Number.isFinite(value)) continue;
      const perTenant = latest.get(row.tenantId) ?? new Map();
      perTenant.set(row.metric, {
        value,
        date: formatDhakaDate(new Date(row.date)),
      });
      latest.set(row.tenantId, perTenant);
      collected.set(
        row.tenantId,
        new Date(row.lastCollectedAt).toISOString(),
      );
    }

    const result = tenants.map((tenant) => {
      const planVersion =
        tenant.subscription?.planVersion ?? tenant.planVersion ?? null;
      const overrides = this.overridesOf(tenant.limitOverrides);
      const snapshots = latest.get(tenant.id) ?? new Map();
      const metrics = describeLimits(planVersion?.limits, overrides).map(
        (row): UsageMetricRow => {
          const snapshot = snapshots.get(row.key) ?? null;
          const used = snapshot?.value ?? null;
          const percent = usagePercent(used, row.limit);
          return {
            ...row,
            used,
            percent,
            warning: percent !== null && percent >= 80,
            over: used !== null && row.limit !== null && used > row.limit,
            capturedAt: snapshot?.date ?? null,
          };
        },
      );
      const lastCollectedAt = collected.get(tenant.id) ?? null;
      return {
        id: tenant.id,
        slug: tenant.slug,
        name: tenant.name,
        status: tenant.status,
        planName: planVersion?.plan?.name ?? null,
        metrics,
        overrides,
        over: metrics.some((metric) => metric.over),
        warning: metrics.some((metric) => metric.warning && !metric.over),
        maxPercent: metrics.reduce(
          (max, metric) => Math.max(max, metric.percent ?? 0),
          0,
        ),
        lastCollectedAt,
        ordersBreakdown: buildOrdersBreakdown(snapshots),
        syncOperations: buildSyncOperations(snapshots),
      };
    });

    result.sort(
      (a, b) =>
        Number(b.over) - Number(a.over) ||
        b.maxPercent - a.maxPercent ||
        a.name.localeCompare(b.name),
    );

    const tracked = result.filter((tenant) => tenant.lastCollectedAt).length;
    return {
      generatedAt: new Date().toISOString(),
      windowDays: window,
      totals: {
        tenants: result.length,
        tracked,
        missing: result.length - tracked,
        overLimitMetrics: result.reduce(
          (sum, tenant) =>
            sum + tenant.metrics.filter((metric) => metric.over).length,
          0,
        ),
        warningMetrics: result.reduce(
          (sum, tenant) =>
            sum +
            tenant.metrics.filter(
              (metric) => metric.warning && !metric.over,
            ).length,
          0,
        ),
      },
      tenants: result,
    };
  }

  async refreshAll(actor?: UsageActor) {
    // P10-D shared pre-read sweep (usage.reads): operator or
    // SYSTEM identity; Prisma byte-identical when flag OFF.
    const tenants = this.readsEnabled()
      ? await this.platformDb!.withPlatform(
          actor ? this.operatorCtx(actor) : this.systemCtx(),
          (tx) => usageRefreshTenantIds(tx),
        )
      : await this.prisma.tenant.findMany({
          // System tenant (console inbox) is not metered/listed.
          where: { status: { not: 'DELETED' }, isSystem: false },
          select: { id: true },
          orderBy: { createdAt: 'asc' },
        });

    // Bounded concurrency, order-preserving report: failures are listed
    // in tenant order exactly as the sequential sweep reported them.
    const outcomes: Array<{ ok: true } | { ok: false; error: string }> =
      new Array(tenants.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < tenants.length) {
        const index = next;
        next += 1;
        try {
          await this.refreshTenant(tenants[index].id, actor);
          outcomes[index] = { ok: true };
        } catch (error) {
          outcomes[index] = { ok: false, error: errorText(error) };
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(REFRESH_ALL_CONCURRENCY, tenants.length) },
        () => worker(),
      ),
    );

    let refreshed = 0;
    const failed: Array<{ tenantId: string; error: string }> = [];
    outcomes.forEach((outcome, index) => {
      if (outcome.ok) refreshed += 1;
      else failed.push({ tenantId: tenants[index].id, error: outcome.error });
    });

    return { total: tenants.length, refreshed, failed };
  }

  async setOverride(
    tenantId: string,
    key: string,
    dto: { value: number; note?: string | null },
    actorId?: string,
    actor?: UsageActor,
  ) {
    if (!isLimitKey(key)) {
      throw new BadRequestException(`Unknown limit key: ${key}`);
    }
    const value = coerceLimit(dto.value);
    if (value === null) {
      throw new BadRequestException(
        'A limit override must be a finite non-negative whole number',
      );
    }

    // usage.writes: tenant/before guard reads + upsert + audit
    // in one tx (D1); refresh push after commit, as before.
    if (this.writesEnabled()) {
      const { saved, slug } = await runUsageWrite(
        { platformDb: this.platformDb, closureFlags: this.closureFlags },
        actor,
        ({ saved, existing }) => ({
          action: 'tenant.limit_override.set',
          entity: 'TenantLimitOverride',
          entityId: saved.id,
          tenantId,
          before: existing
            ? { value: existing.value, note: existing.note }
            : null,
          after: { key, value, note: dto.note ?? null },
        }),
        async (tx) => {
          const tenant = await usageTenantSlugById(tx, tenantId);
          if (!tenant) throw new NotFoundException('Tenant not found');
          const existing = await limitOverrideByKey(tx, tenantId, key);
          const saved = await upsertLimitOverride(tx, {
            tenantId,
            key,
            value,
            note: dto.note ?? null,
            actorId: actorId ?? null,
          });
          return { saved, existing, slug: tenant.slug };
        },
      );
      return {
        override: saved,
        refresh: await this.pushRefresh(slug),
      };
    }

    const tenant = await this.loadTenant(tenantId, actor);
    const existing = await this.prisma.tenantLimitOverride.findUnique({
      where: { tenantId_key: { tenantId, key } },
    });

    const saved = await this.prisma.tenantLimitOverride.upsert({
      where: { tenantId_key: { tenantId, key } },
      create: {
        tenantId,
        key,
        value,
        note: dto.note ?? null,
        createdBy: actorId ?? null,
        updatedBy: actorId ?? null,
      },
      update: {
        value,
        note: dto.note ?? null,
        updatedBy: actorId ?? null,
      },
    });

    await this.audit.record({
      actorId,
      tenantId,
      action: 'tenant.limit_override.set',
      entity: 'TenantLimitOverride',
      entityId: saved.id,
      before: existing
        ? { value: existing.value, note: existing.note }
        : null,
      after: { key, value, note: dto.note ?? null },
    });

    return {
      override: saved,
      refresh: await this.pushRefresh(tenant.slug),
    };
  }

  async clearOverride(
    tenantId: string,
    key: string,
    actorId?: string,
    actor?: UsageActor,
  ) {
    if (!isLimitKey(key)) {
      throw new BadRequestException(`Unknown limit key: ${key}`);
    }

    if (this.writesEnabled()) {
      const { slug } = await runUsageWrite(
        { platformDb: this.platformDb, closureFlags: this.closureFlags },
        actor,
        ({ existing }) => ({
          action: 'tenant.limit_override.clear',
          entity: 'TenantLimitOverride',
          entityId: existing.id,
          tenantId,
          before: { key, value: existing.value, note: existing.note },
          after: null,
        }),
        async (tx) => {
          const tenant = await usageTenantSlugById(tx, tenantId);
          if (!tenant) throw new NotFoundException('Tenant not found');
          const existing = await limitOverrideByKey(tx, tenantId, key);
          if (!existing) {
            throw new NotFoundException(`No override is set for ${key}`);
          }
          const deleted = await deleteLimitOverride(tx, existing.id);
          if (!deleted) {
            throw new NotFoundException(`No override is set for ${key}`);
          }
          return { existing, slug: tenant.slug };
        },
      );
      return {
        cleared: true,
        refresh: await this.pushRefresh(slug),
      };
    }

    const tenant = await this.loadTenant(tenantId, actor);
    const existing = await this.prisma.tenantLimitOverride.findUnique({
      where: { tenantId_key: { tenantId, key } },
    });
    if (!existing) {
      throw new NotFoundException(`No override is set for ${key}`);
    }

    await this.prisma.tenantLimitOverride.delete({
      where: { id: existing.id },
    });

    await this.audit.record({
      actorId,
      tenantId,
      action: 'tenant.limit_override.clear',
      entity: 'TenantLimitOverride',
      entityId: existing.id,
      before: { key, value: existing.value, note: existing.note },
      after: null,
    });

    return {
      cleared: true,
      refresh: await this.pushRefresh(tenant.slug),
    };
  }

  /**
   * Best-effort immediate convergence. The 60s registry poll remains the
   * fallback, so a failed push must never roll back a saved override.
   */
  private async pushRefresh(slug: string): Promise<{
    ok: boolean;
    error?: string;
    status?: unknown;
  }> {
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!secret) {
      return {
        ok: false,
        error:
          'INTERNAL_SERVICE_SECRET is not configured; the tenant will pick up the change on its next registry poll',
      };
    }

    try {
      const response = await fetch(`${apiBase()}/entitlements/refresh`, {
        method: 'POST',
        headers: { 'x-platform-service-token': secret, ...correlationHeaders() },
        signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      });
      if (!response.ok) {
        return {
          ok: false,
          error: `Tenant refresh HTTP ${response.status}`,
        };
      }
      const status = await response.json().catch(() => null);
      return { ok: true, status };
    } catch (error) {
      this.logger.warn(
        `Tenant refresh push failed for ${slug}: ${errorText(error)}`,
      );
      return { ok: false, error: errorText(error) };
    }
  }

  /**
   * P10-D shared guard pre-read sweep (usage.reads): SQL
   * usageTenantById (exact select shape) when the reads flag
   * is ON — operator identity when threaded, SYSTEM
   * 'usage-refresh' otherwise; Prisma byte-identical OFF.
   */
  private async loadTenant(id: string, actor?: UsageActor) {
    if (this.readsEnabled()) {
      const tenant = await this.platformDb!.withPlatform(
        actor ? this.operatorCtx(actor) : this.systemCtx(id),
        (tx) => usageTenantById(tx, id),
      );
      if (!tenant) throw new NotFoundException('Tenant not found');
      return tenant;
    }
    // Only the fields callers read: the full include dragged plan
    // features[]/limits/pricing JSON twice (tenant + subscription
    // planVersion) on every usage read and refresh.
    const tenant = await this.prisma.tenant.findUnique({
      where: { id },
      select: {
        id: true,
        slug: true,
        name: true,
        status: true,
        planVersion: {
          select: { limits: true, plan: { select: { name: true } } },
        },
        subscription: {
          select: {
            planVersion: {
              select: { limits: true, plan: { select: { name: true } } },
            },
          },
        },
        limitOverrides: {
          select: { key: true, value: true, note: true, updatedAt: true },
          orderBy: { key: 'asc' },
        },
      },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');
    return tenant;
  }

  private overridesOf(
    overrides:
      | Array<{
          key: string;
          value: number;
          note?: string | null;
          updatedAt: Date;
        }>
      | undefined,
  ): Array<LimitOverrideLike & { updatedAt: string }> {
    return (overrides ?? [])
      .filter((override) => isLimitKey(override.key))
      .map((override) => ({
        key: override.key,
        value: override.value,
        note: override.note ?? null,
        updatedAt: override.updatedAt.toISOString(),
      }));
  }
}
