import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle read path for entitlements usage counters (packet13-C,
 * dual-path flag-off, tags/marketing pattern). READ-ONLY counts and
 * aggregates behind TenantLimitsService, StorageGaugeService
 * (getStorageGbMonths) and StorefrontMeterService (getSwuUsage).
 *
 * Scope census (verified 2026-12-17): apps/backend/src/plans/ does
 * not exist (plan/limit definitions arrive via the tenancy
 * entitlement snapshot, outside this cluster); feature-flags/ has
 * no DB reads at all (TenantFeatureFlagsService delegates to
 * TenantEntitlementsService in tenancy/). Every table read here is
 * a TENANT table (tenant_id UUID, RLS FORCE): Product, "User"
 * (UserProfile @@map), "Order", "Media", "Store", "Warehouse",
 * "LandingPage", "SyncRunItem"+"SyncRun", "TrackingDispatch",
 * "TrackingSnapshot", "CourierCredentialSet", "StorageDailyGauge",
 * "SwuDailyCounter". There is no global/platform table in this
 * cluster, so no withPlatform path exists here and no tenant
 * predicate is invented for one.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle
 * query builder: Boss's SQL-first principle (DECISIONS.md,
 * PLAN-v3 §1.5) — $1-placeholder SQL is the shared truth a future
 * Rust/SQLx service reuses verbatim, and it gives exact control
 * over the shape traps: enum labels pinned ::text (status/kind/
 * source/scope), TIMESTAMP(3) bounds bound as
 * ($n::timestamptz AT TIME ZONE 'UTC') so the naive-UTC wall time
 * compares exactly as Prisma's DateTime filter does on any host
 * TZ, @db.Date gauge/counter bounds bound the same way so a DATE
 * compares at midnight exactly as Prisma's filter does (marketing
 * precedent), count(*)/SUM pinned ::text then Number()/BigInt()
 * (exact; no Decimal column is read in this cluster — media size
 * and gauge bytes are Int/BigInt, so no money path is touched).
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS) AND every query/join carries
 * an explicit tenant_id = $1 predicate. The Prisma path predicates
 * tenantId nowhere and relies on RLS alone; the explicit
 * predicates only narrow to the same rows. tenantId must come
 * from requireTenantId() (validated request/job context), never
 * request input.
 *
 * Writes stay Prisma-pinned and are NOT split: recordDailyGauge
 * (media aggregate + gauge upsert) and the SWU flush
 * (increment-upsert) are write closures; converting their reads
 * alone would split one operation across pools. Billing/money
 * paths are untouched.
 *
 * Failure contract: errors surface to the caller; no silent
 * fallback to Prisma. Selection lives in selectEntitlementsReads
 * below via ClosureFlagsService; this repository is flag-agnostic.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/**
 * Dual-path write selection for 'entitlements.writes'
 * (packet20e): storage-gauge record + SWU flush increment-
 * upsert. tenantId is the explicit job/bucket tenant (these
 * paths run outside request context), cohort-checked as given.
 * Anything else is Prisma; enabled but unwired throws so the
 * SWU flush re-queues instead of dropping counts.
 */
export function selectEntitlementsWrites(
  flags: ClosureFlagsService | undefined,
  repository: EntitlementsDrizzleRepository | undefined,
  tenantId: string,
): EntitlementsDrizzleRepository | null {
  if (!flags?.isClosureEnabled('entitlements.writes' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "entitlements.writes" is enabled but DatabaseService ' +
        'is not wired into EntitlementsModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return repository;
}

/**
 * Dual-path read selection for the 'entitlements.reads' closure,
 * shared by TenantLimitsService, StorageGaugeService and
 * StorefrontMeterService: the closure-flag system is the only
 * enable path — DRIZZLE_CLOSURES /
 * DRIZZLE_CLOSURE_ENTITLEMENTS_READS (+ optional tenant cohort),
 * gated by the DRIZZLE_DATABASE_ENABLED master switch. Anything
 * else — flags unwired, default off, master off, cohort mismatch
 * — is the Prisma path. Rollback is flipping the flag off.
 *
 * The cohort check uses the tenant from request context when one
 * is present; requireTenantId() runs only once Drizzle is
 * selected, so the Prisma path never gains a tenant-context
 * requirement it did not have. Enabled but no DatabaseService
 * wired throws — silently serving Prisma would mask it.
 *
 * The 'entitlements.reads' registry entry + env companions land
 * in the packet13 integration packet (coordinator-owned, not
 * touched here); defaults off (fail-to-Prisma) until then. NOTE:
 * until the registry entry lands, isClosureEnabled is an unknown
 * key — throw in dev/test, warn + fail-to-Prisma in production —
 * so this code must not ship ahead of the integration packet
 * (same constraint every prior batch carried).
 */
export function selectEntitlementsReads(
  flags: ClosureFlagsService | undefined,
  repository: EntitlementsDrizzleRepository | undefined,
): { repository: EntitlementsDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  // Cast until the integration packet registers
  // 'entitlements.reads' in CLOSURE_REGISTRY (then ClosureKey
  // includes it and the cast is a no-op the coordinator may drop).
  if (!flags?.isClosureEnabled('entitlements.reads', tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "entitlements.reads" is enabled but DatabaseService ' +
        'is not wired into EntitlementsModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

/** Naive-UTC timestamp bound for a Date param at position $n. */
function bound(index: number): string {
  return `($${index}::timestamptz AT TIME ZONE 'UTC')`;
}

function toCount(value: unknown): number {
  // count(*)/SUM(Int) are bigint on the wire, pinned ::text in SQL;
  // Number() restores the JS number Prisma returns (exact to 2^53,
  // far beyond any usage counter).
  return Number(value ?? 0);
}

export interface OrdersBreakdownCounts {
  total: number;
  storefront: number;
  imported: number;
}

export interface CourierGroupCount {
  courier: string;
  count: number;
}

export interface StorageGaugeAggregate {
  gaugeDays: number;
  totalBytes: bigint;
}

export interface SwuCounterSums {
  renders: number;
  missHeavy: number;
  missMedium: number;
  missLight: number;
  apiCalls: number;
  enumUnits: number;
}

export class EntitlementsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private async count(
    tenantId: string,
    sql: string,
    params: unknown[],
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(sql, params);
        return toCount(rows[0]?.count);
      },
      READ_OPTIONS,
    );
  }

  /** products limit: non-draft products (status TEXT NOT NULL, so
   * <> 'draft' is exactly Prisma's not: 'draft', no NULL gap). */
  countProducts(tenantId: string): Promise<number> {
    return this.count(
      tenantId,
      `SELECT count(*)::text AS count FROM "Product" ` +
        `WHERE tenant_id = $1 AND status <> $2`,
      [tenantId, 'draft'],
    );
  }

  /** staff_users fallback (no central client): linked active
   * profiles. "User" is UserProfile's @@map; status is the
   * UserStatus enum, pinned ::text. */
  countStaffFallback(tenantId: string): Promise<number> {
    return this.count(
      tenantId,
      `SELECT count(*)::text AS count FROM "User" ` +
        `WHERE tenant_id = $1 AND status::text = $2 ` +
        `AND "betterAuthUserId" IS NOT NULL`,
      [tenantId, 'active'],
    );
  }

  /** staff_users via central org members: profiles whose
   * betterAuthUserId is in the member list (Prisma in: [...];
   * an empty list is short-circuited to 0 by the service, and
   * = ANY('{}') would also match nothing). */
  countStaffByMemberIds(
    tenantId: string,
    memberIds: string[],
  ): Promise<number> {
    return this.count(
      tenantId,
      `SELECT count(*)::text AS count FROM "User" ` +
        `WHERE tenant_id = $1 AND "betterAuthUserId" = ANY($2::text[])`,
      [tenantId, memberIds],
    );
  }

  /** orders_per_month: non-trashed orders in [from, to). */
  countOrders(tenantId: string, from: Date, to: Date | null): Promise<number> {
    const params: unknown[] = [tenantId, from.toISOString()];
    let sql =
      `SELECT count(*)::text AS count FROM "Order" ` +
      `WHERE tenant_id = $1 AND "trashedAt" IS NULL ` +
      `AND "createdAt" >= ${bound(2)}`;
    if (to) {
      params.push(to.toISOString());
      sql += ` AND "createdAt" < ${bound(3)}`;
    }
    return this.count(tenantId, sql, params);
  }

  /**
   * D3 order-origin split in ONE statement (Prisma path runs three
   * counts): total / native-storefront (storeId null + source
   * ECOMMERCE; source is a nullable enum, ::text = 'ECOMMERCE'
   * excludes NULL exactly as Prisma's source: 'ECOMMERCE' does) /
   * imported (storeId not null). FILTER counts are bigint, pinned
   * ::text. `other` stays derived in the service.
   */
  async ordersBreakdown(
    tenantId: string,
    from: Date,
    to: Date | null,
  ): Promise<OrdersBreakdownCounts> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId, from.toISOString()];
        let where =
          `tenant_id = $1 AND "trashedAt" IS NULL ` +
          `AND "createdAt" >= ${bound(2)}`;
        if (to) {
          params.push(to.toISOString());
          where += ` AND "createdAt" < ${bound(3)}`;
        }
        const rows = await tx.query(
          `SELECT count(*)::text AS total, ` +
            `count(*) FILTER (WHERE "storeId" IS NULL ` +
            `AND source::text = 'ECOMMERCE')::text AS storefront, ` +
            `count(*) FILTER (WHERE "storeId" IS NOT NULL)::text ` +
            `AS imported FROM "Order" WHERE ${where}`,
          params,
        );
        const row = rows[0] ?? {};
        return {
          total: toCount(row.total),
          storefront: toCount(row.storefront),
          imported: toCount(row.imported),
        };
      },
      READ_OPTIONS,
    );
  }

  /** storage_mb / gauge fallback: SUM("Media".size). Prisma _sum
   * is null over zero rows and both callers coalesce to 0, so
   * COALESCE(...,0) here is shape-identical at the service. */
  async mediaBytes(tenantId: string): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT COALESCE(SUM(size), 0)::text AS bytes ` +
            `FROM "Media" WHERE tenant_id = $1`,
          [tenantId],
        );
        return toCount(rows[0]?.bytes);
      },
      READ_OPTIONS,
    );
  }

  /** Per-provider store caps: kind enum ::text, DISCONNECTED frees
   * the slot (status enum ::text <> 'DISCONNECTED'; NOT NULL, so
   * no NULL-semantics gap vs Prisma's not:). */
  countStores(tenantId: string, kind: string): Promise<number> {
    return this.count(
      tenantId,
      `SELECT count(*)::text AS count FROM "Store" ` +
        `WHERE tenant_id = $1 AND kind::text = $2 ` +
        `AND status::text <> $3`,
      [tenantId, kind, 'DISCONNECTED'],
    );
  }

  /** warehouses limit: every row counts, active or not. */
  countWarehouses(tenantId: string): Promise<number> {
    return this.count(
      tenantId,
      `SELECT count(*)::text AS count FROM "Warehouse" ` +
        `WHERE tenant_id = $1`,
      [tenantId],
    );
  }

  /** landing_pages limit: every row counts, published or draft. */
  countLandingPages(tenantId: string): Promise<number> {
    return this.count(
      tenantId,
      `SELECT count(*)::text AS count FROM "LandingPage" ` +
        `WHERE tenant_id = $1`,
      [tenantId],
    );
  }

  /**
   * D4 sync_operations: distinct (runId, objectType,
   * externalObjectId, productId) SUCCESS items in counted scopes —
   * Prisma's groupBy length as COUNT over a DISTINCT subquery
   * (DISTINCT treats NULL externalObjectId/productId as equal,
   * same grouping as Prisma groupBy). No-write reason prefixes use
   * starts_with() — exact prefix match; a LIKE pattern would need
   * the '_' in IN_SYNC / COOLDOWN_SUPPRESSED escaped or it would
   * match any character where Prisma's startsWith is literal.
   * NULL reason still counts. Both item and run carry the tenant
   * predicate (Prisma relation filter runs under RLS on both).
   */
  countSyncOperations(
    tenantId: string,
    scopes: readonly string[],
    noWritePrefixes: readonly string[],
    from: Date,
    to: Date | null,
  ): Promise<number> {
    const params: unknown[] = [tenantId, [...scopes], from.toISOString()];
    let sql =
      `SELECT count(*)::text AS count FROM (` +
      `SELECT DISTINCT i."runId", i."objectType", ` +
      `i."externalObjectId", i."productId" ` +
      `FROM "SyncRunItem" i ` +
      `JOIN "SyncRun" r ON r.id = i."runId" AND r.tenant_id = $1 ` +
      `WHERE i.tenant_id = $1 AND i.status::text = 'SUCCESS' ` +
      `AND r.scope::text = ANY($2::text[]) ` +
      `AND r."startedAt" >= ${bound(3)}`;
    if (to) {
      params.push(to.toISOString());
      sql += ` AND r."startedAt" < ${bound(params.length)}`;
    }
    for (const prefix of noWritePrefixes) {
      params.push(prefix);
      sql +=
        ` AND (i.reason IS NULL OR NOT starts_with(i.reason, ` +
        `$${params.length}))`;
    }
    sql += `) d`;
    return this.count(tenantId, sql, params);
  }

  /** U2 tracked events: attempted dispatch rows in [from, to). */
  countTrackedDispatches(
    tenantId: string,
    from: Date,
    to: Date | null,
  ): Promise<number> {
    const params: unknown[] = [tenantId, from.toISOString()];
    let sql =
      `SELECT count(*)::text AS count FROM "TrackingDispatch" ` +
      `WHERE tenant_id = $1 AND "attemptCount" >= 1 ` +
      `AND "createdAt" >= ${bound(2)}`;
    if (to) {
      params.push(to.toISOString());
      sql += ` AND "createdAt" < ${bound(3)}`;
    }
    return this.count(tenantId, sql, params);
  }

  /** Attribution-intake units in [from, to). */
  countAttributionIntake(
    tenantId: string,
    from: Date,
    to: Date | null,
  ): Promise<number> {
    const params: unknown[] = [
      tenantId,
      'AttributionIntake',
      from.toISOString(),
    ];
    let sql =
      `SELECT count(*)::text AS count FROM "TrackingSnapshot" ` +
      `WHERE tenant_id = $1 AND "eventType" = $2 ` +
      `AND "createdAt" >= ${bound(3)}`;
    if (to) {
      params.push(to.toISOString());
      sql += ` AND "createdAt" < ${bound(4)}`;
    }
    return this.count(tenantId, sql, params);
  }

  /**
   * Courier credential accounts grouped by courier (Prisma
   * groupBy by ['courier'] _count._all). Only the group counts
   * leave the DB — credential columns are never selected. Group
   * order was unspecified under Prisma and the service only
   * reduces (total/max); courier ASC is a deterministic
   * stabilisation.
   */
  async courierGroupCounts(tenantId: string): Promise<CourierGroupCount[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT courier, count(*)::text AS count ` +
            `FROM "CourierCredentialSet" WHERE tenant_id = $1 ` +
            `GROUP BY courier ORDER BY courier ASC`,
          [tenantId],
        );
        return rows.map((row) => ({
          courier: row.courier as string,
          count: toCount(row.count),
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * Storage gauges in [from, to): day count + total bytes in one
   * aggregate (Prisma path fetches every row's bytes and reduces
   * in JS; SUM(BigInt) is exact and pinned ::text -> BigInt, so
   * the average the service computes is identical, including the
   * zero-gauge fallback signal gaugeDays = 0).
   */
  async storageGaugeAggregate(
    tenantId: string,
    from: Date,
    to: Date,
  ): Promise<StorageGaugeAggregate> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT count(*)::text AS "gaugeDays", ` +
            `COALESCE(SUM(bytes), 0)::text AS "totalBytes" ` +
            `FROM "StorageDailyGauge" ` +
            `WHERE tenant_id = $1 AND date >= ${bound(2)} ` +
            `AND date < ${bound(3)}`,
          [tenantId, from.toISOString(), to.toISOString()],
        );
        const row = rows[0] ?? {};
        return {
          gaugeDays: toCount(row.gaugeDays),
          totalBytes: BigInt((row.totalBytes as string) ?? '0'),
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * SWU daily counters summed over [from, to) in one aggregate
   * (Prisma path fetches rows and sums in JS; Int sums are bigint
   * on the wire, pinned ::text -> Number, exact). Zero rows sum
   * to the EMPTY_SWU_COUNTERS shape via COALESCE.
   */
  async swuCounterSums(
    tenantId: string,
    from: Date,
    to: Date | null,
  ): Promise<SwuCounterSums> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId, from.toISOString()];
        let where = `tenant_id = $1 AND date >= ${bound(2)}`;
        if (to) {
          params.push(to.toISOString());
          where += ` AND date < ${bound(3)}`;
        }
        const rows = await tx.query(
          `SELECT COALESCE(SUM(renders), 0)::text AS renders, ` +
            `COALESCE(SUM("missHeavy"), 0)::text AS "missHeavy", ` +
            `COALESCE(SUM("missMedium"), 0)::text AS "missMedium", ` +
            `COALESCE(SUM("missLight"), 0)::text AS "missLight", ` +
            `COALESCE(SUM("apiCalls"), 0)::text AS "apiCalls", ` +
            `COALESCE(SUM("enumUnits"), 0)::text AS "enumUnits" ` +
            `FROM "SwuDailyCounter" WHERE ${where}`,
          params,
        );
        const row = rows[0] ?? {};
        return {
          renders: toCount(row.renders),
          missHeavy: toCount(row.missHeavy),
          missMedium: toCount(row.missMedium),
          missLight: toCount(row.missLight),
          apiCalls: toCount(row.apiCalls),
          enumUnits: toCount(row.enumUnits),
        };
      },
      READ_OPTIONS,
    );
  }

  // ── Writes (packet20e, 'entitlements.writes') ────────────────
  // Exactly-once pins: gauge is an overwrite upsert keyed
  // (tenant_id, date) — a re-run corrects, never adds; SWU is
  // one atomic increment-upsert per drained bucket and the
  // service drain-first/requeue-on-error contract is unchanged,
  // so a retry can never double-count. Bytes are BigInt exact
  // (::text -> BigInt, never Number). @db.Date bound as
  // 'YYYY-MM-DD'::date (Prisma Date at UTC midnight = same
  // date label). createdAt/updatedAt naive-UTC NOW_UTC
  // (@default(now())/@updatedAt wall time).

  /**
   * recordDailyGauge closure: media SUM + gauge upsert in ONE
   * tx (Prisma ran them as two statements; atomic here can
   * only remove a torn read/write pair, same settled result).
   */
  async recordDailyGaugeWrite(tenantId: string, date: string): Promise<bigint> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const sums = await tx.query(
          `SELECT COALESCE(SUM(size), 0)::text AS bytes ` +
            `FROM "Media" WHERE tenant_id = $1`,
          [tenantId],
        );
        const bytes = BigInt((sums[0]?.bytes as string) ?? '0');
        const rows = await tx.query(
          `INSERT INTO "StorageDailyGauge" ` +
            `(tenant_id, id, date, bytes, "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3::date, $4::bigint, ${NOW_UTC}, ${NOW_UTC}) ` +
            `ON CONFLICT (tenant_id, date) DO UPDATE ` +
            `SET bytes = EXCLUDED.bytes, "updatedAt" = ${NOW_UTC} ` +
            `RETURNING bytes::text AS bytes`,
          [tenantId, randomUUID(), date, bytes.toString()],
        );
        return BigInt((rows[0]?.bytes as string) ?? '0');
      },
      WRITE_OPTIONS,
    );
  }

  /** SWU flush leg: atomic increment-upsert of one bucket. */
  async flushSwuWrite(
    tenantId: string,
    date: string,
    counters: SwuCounterSums,
  ): Promise<void> {
    await this.database.withTenant(
      tenantId,
      async (tx) => {
        await tx.query(
          `INSERT INTO "SwuDailyCounter" ` +
            `(tenant_id, id, date, renders, "missHeavy", ` +
            `"missMedium", "missLight", "apiCalls", "enumUnits", ` +
            `"createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, $9, ` +
            `${NOW_UTC}, ${NOW_UTC}) ` +
            `ON CONFLICT (tenant_id, date) DO UPDATE SET ` +
            `renders = "SwuDailyCounter".renders + EXCLUDED.renders, ` +
            `"missHeavy" = "SwuDailyCounter"."missHeavy" + EXCLUDED."missHeavy", ` +
            `"missMedium" = "SwuDailyCounter"."missMedium" + EXCLUDED."missMedium", ` +
            `"missLight" = "SwuDailyCounter"."missLight" + EXCLUDED."missLight", ` +
            `"apiCalls" = "SwuDailyCounter"."apiCalls" + EXCLUDED."apiCalls", ` +
            `"enumUnits" = "SwuDailyCounter"."enumUnits" + EXCLUDED."enumUnits", ` +
            `"updatedAt" = ${NOW_UTC}`,
          [
            tenantId,
            randomUUID(),
            date,
            counters.renders,
            counters.missHeavy,
            counters.missMedium,
            counters.missLight,
            counters.apiCalls,
            counters.enumUnits,
          ],
        );
      },
      WRITE_OPTIONS,
    );
  }
}
