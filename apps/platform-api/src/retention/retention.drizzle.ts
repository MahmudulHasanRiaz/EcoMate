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
 * P11-B CONVERTED (retention.reads, SYSTEM): the platform-media
 * cleanup READ legs — candidate scan + referenced check in one
 * read tx, per-candidate fresh re-read before delete. The
 * referenced check runs SQL-side (position() over the same
 * columns the Prisma haystack serialised): setting/content
 * VALUES never leave the DB, only a boolean per candidate —
 * the Prisma path pulled every PlatformSetting value (secret-
 * bearing rows included) into process memory. UUID substring
 * semantics are identical (hex+hyphen cannot be JSON-escaped).
 * PINNED: the delete leg itself — MediaService.delete's SQL
 * path is operator-only (media.writes SUPERADMIN/BILLING) and
 * the object delete is external storage; a SYSTEM delete
 * variant is a media-module/Boss call, refused here.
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

export interface RetentionCandidate {
  id: string;
  createdAt: Date;
  referenced: boolean;
}

function wallTime(value: Date): string {
  return value.toISOString().replace('Z', '');
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

/**
 * Cleanup candidates (oldest first, cap 100 — Prisma shape; id
 * ASC tiebreaker pins the unspecified order) with the live-site
 * referenced flag computed in SQL over exactly the Prisma
 * haystack's sources/columns/filters.
 */
export async function retentionCandidatesRow(
  tx: PlatformTx,
  cutoff: Date,
): Promise<RetentionCandidate[]> {
  const rows = await tx.query(
    'SELECT m.id, (m."createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
      '(EXISTS (SELECT 1 FROM "LandingContent" lc ' +
      "WHERE lc.status = 'published' AND lc.\"isActive\" = true " +
      'AND position(m.id in lc.value::text) > 0) ' +
      'OR EXISTS (SELECT 1 FROM "CaseStudy" cs ' +
      'WHERE cs."isPublished" = true AND (' +
      'position(m.id in coalesce(cs."thumbnailUrl", \'\')) > 0 OR ' +
      'position(m.id in coalesce(cs."thumbnailVideoUrl", \'\')) > 0 OR ' +
      'position(m.id in coalesce(cs."featuredImageUrl", \'\')) > 0 OR ' +
      'position(m.id in coalesce(cs."videoUrl", \'\')) > 0 OR ' +
      'position(m.id in cs.videos::text) > 0 OR ' +
      'position(m.id in cs."galleryImages"::text) > 0)) ' +
      'OR EXISTS (SELECT 1 FROM "BlogPost" bp ' +
      "WHERE bp.\"deletedAt\" IS NULL AND bp.status = 'published' AND (" +
      'position(m.id in coalesce(bp."thumbnailUrl", \'\')) > 0 OR ' +
      'position(m.id in coalesce(bp."thumbnailVideoUrl", \'\')) > 0 OR ' +
      'position(m.id in coalesce(bp."featuredImageUrl", \'\')) > 0 OR ' +
      'position(m.id in coalesce(bp."videoUrl", \'\')) > 0 OR ' +
      'position(m.id in bp.videos::text) > 0 OR ' +
      'position(m.id in bp."galleryImages"::text) > 0 OR ' +
      'position(m.id in bp."galleryUrls"::text) > 0 OR ' +
      'position(m.id in bp."contentEn") > 0)) ' +
      'OR EXISTS (SELECT 1 FROM "ClientReview" cr ' +
      "WHERE cr.status = 'published' AND (" +
      'position(m.id in coalesce(cr."thumbnailUrl", \'\')) > 0 OR ' +
      'position(m.id in coalesce(cr."thumbnailVideoUrl", \'\')) > 0 OR ' +
      'position(m.id in coalesce(cr."logoUrl", \'\')) > 0 OR ' +
      'position(m.id in cr.videos::text) > 0 OR ' +
      'position(m.id in cr."galleryImages"::text) > 0)) ' +
      'OR EXISTS (SELECT 1 FROM "PlatformSetting" ps ' +
      'WHERE position(m.id in ps.value::text) > 0) ' +
      'OR EXISTS (SELECT 1 FROM "PlatformUser" pu ' +
      'WHERE pu."avatarKey" IS NOT NULL ' +
      'AND position(m.id in pu."avatarKey") > 0)) AS referenced ' +
      'FROM "MediaAsset" m WHERE m."createdAt" < $1::timestamp ' +
      'ORDER BY m."createdAt" ASC, m.id ASC LIMIT 100',
    [wallTime(cutoff)],
  );
  return rows.map((row) => ({
    id: row.id as string,
    createdAt: toDate(row.createdAt),
    referenced: row.referenced as boolean,
  }));
}

/** Fresh per-candidate re-read (createdAt only), or null. */
export async function retentionFreshAssetRow(
  tx: PlatformTx,
  id: string,
): Promise<{ createdAt: Date } | null> {
  const rows = await tx.query(
    'SELECT ("createdAt" AT TIME ZONE \'UTC\') AS "createdAt" ' +
      'FROM "MediaAsset" WHERE id = $1 LIMIT 1',
    [id],
  );
  return rows.length === 0
    ? null
    : { createdAt: toDate(rows[0].createdAt) };
}
