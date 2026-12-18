import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';

/**
 * Drizzle SAFE read path for feature-flags (packet15-H,
 * dual-path flag-off). Census: feature-flags/ itself has NO
 * DB reads — TenantFeatureFlagsService delegates to
 * TenantEntitlementsService (tenancy/), whose feature checks
 * resolve from the in-memory platform registry snapshot. The
 * ONE database read behind the feature-flag surface is
 * TenantEntitlementsService.getQuotaState's live order count
 * (non-trashed orders in the billing period — same definition
 * as TenantLimitsService orders_per_month). That count is
 * this closure; nothing else moves. Entitlement semantics,
 * caching (30s), quota math and fail-closed behaviour stay in
 * the service, identical on both paths. NOTE: this closure
 * flag is ORM-rollout state only — never coupled to plan
 * entitlement keys (registry header rule).
 *
 * SQL-first parameterized count on tx.query, withTenant
 * (tenantId = registry record id, validated platform
 * snapshot — never request input) + explicit tenant_id = $1.
 * Period bounds are optional independently (from/to), bound
 * as ($n::timestamptz AT TIME ZONE 'UTC') against
 * TIMESTAMP(3) "createdAt", entitlements precedent.
 * count(*) pinned ::text then Number() (exact).
 *
 * Failure contract: errors surface to getQuotaState's caller
 * exactly as Prisma errors did; no silent fallback.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

/**
 * Dual-path selection for 'feature-flags.reads'. Cohort check
 * uses the registry record's tenant id (the quota subject),
 * not request context — getQuotaState already resolved it.
 * Enabled but unwired throws.
 */
export function selectFeatureFlagsReads(
  flags: ClosureFlagsService | undefined,
  repository: FeatureFlagsDrizzleRepository | undefined,
  tenantId: string,
): { repository: FeatureFlagsDrizzleRepository; tenantId: string } | null {
  if (!flags?.isClosureEnabled('feature-flags.reads', tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "feature-flags.reads" is enabled but DatabaseService ' +
        'is not wired into TenancyModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class FeatureFlagsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** getQuotaState leg: non-trashed orders in [from, to). */
  async countQuotaOrders(
    tenantId: string,
    from: Date | null,
    to: Date | null,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        let sql =
          `SELECT count(*)::text AS count FROM "Order" ` +
          `WHERE tenant_id = $1 AND "trashedAt" IS NULL`;
        if (from) {
          params.push(from.toISOString());
          sql +=
            ` AND "createdAt" >= ` +
            `($${params.length}::timestamptz AT TIME ZONE 'UTC')`;
        }
        if (to) {
          params.push(to.toISOString());
          sql +=
            ` AND "createdAt" < ` +
            `($${params.length}::timestamptz AT TIME ZONE 'UTC')`;
        }
        const rows = await tx.query(sql, params);
        return Number(rows[0]?.count ?? 0);
      },
      READ_OPTIONS,
    );
  }
}
