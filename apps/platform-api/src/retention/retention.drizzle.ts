import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first read path for retention policy resolution
 * (retention.reads closure, P3-B; follows the blog.reads
 * pattern). Pure function on a PlatformTx — no pool, no flag
 * logic, no Prisma fallback. Parameterized pure SQL only.
 *
 * Converted read: resolveTenantRetention's tenant + plan-limits
 * lookup (internal service-token surface, system identity —
 * never a fake operator). Only the columns the resolver
 * consumes are selected (id, mediaRetentionDays, the effective
 * plan version's limits JSON); the Prisma path included both
 * full PlanVersion rows. The result drives the tenant
 * backend's media-expiry job, so equivalence is pinned by
 * golden/fake-tx tests: subscription planVersion wins over the
 * tenant's direct planVersion, exactly as the service resolves
 * it, and a missing tenant stays null (service 404s).
 *
 * Pinned on Prisma: the whole platform-media cleanup closure —
 * candidate scan, per-candidate fresh re-read, and the
 * referenced-media haystack (6 reads incl. every PlatformSetting
 * value) are pre-delete reads of a write closure and never
 * split across pools.
 */

export interface TenantRetentionSql {
  id: string;
  mediaRetentionDays: number | null;
  /** Effective plan limits JSON (subscription first), or null. */
  planLimits: unknown;
}

function toJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export async function tenantRetentionData(
  tx: PlatformTx,
  tenantId: string,
): Promise<TenantRetentionSql | null> {
  const rows = await tx.query(
    'SELECT t.id, t."mediaRetentionDays", ' +
      'spv.id AS "spv_id", spv.limits AS "spv_limits", ' +
      'pv.id AS "pv_id", pv.limits AS "pv_limits" ' +
      'FROM "Tenant" t ' +
      'LEFT JOIN "Subscription" s ON s."tenantId" = t.id ' +
      'LEFT JOIN "PlanVersion" spv ON spv.id = s."planVersionId" ' +
      'LEFT JOIN "PlanVersion" pv ON pv.id = t."planVersionId" ' +
      'WHERE t.id = $1 LIMIT 1',
    [tenantId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  const planLimits =
    row.spv_id !== null && row.spv_id !== undefined
      ? toJson(row.spv_limits)
      : row.pv_id !== null && row.pv_id !== undefined
        ? toJson(row.pv_limits)
        : null;
  return {
    id: row.id as string,
    mediaRetentionDays: row.mediaRetentionDays as number | null,
    planLimits,
  };
}
