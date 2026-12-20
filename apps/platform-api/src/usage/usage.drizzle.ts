import type { PlatformTx } from '../database';
import { Prisma } from '../generated/prisma/client';

/**
 * Drizzle/SQL-first read path for platform usage (usage.reads
 * closure, P3-B; follows the blog.reads pattern). Pure functions
 * on a PlatformTx — no pool, no flag logic, no Prisma fallback.
 * Parameterized pure SQL only ($1 placeholders).
 *
 * Converted reads: the two operator console reads
 * (getTenantUsage, overview). These are display read-models:
 * UsageDaily aggregates shown here do not feed a billing or
 * money decision in this module (refresh writes the snapshots,
 * billing reads its own ledgers at invoice time), so they are
 * safe read closures — noted explicitly because the same table
 * is meter history. Shared guard pre-reads converted P10-D
 * under this closure: loadTenant (operator or SYSTEM
 * 'usage-refresh'), refreshAll census, post-refresh re-read
 * (SYSTEM). Still pinned: refresh external fetch orchestration
 * (snapshot write leg is usage.balances) and set/clearOverride
 * Prisma-fallback legs.
 *
 * Shapes: exact select shapes UsageService consumes — tenant +
 * planVersion/subscription plan name+limits, limitOverrides,
 * UsageDaily rows with value as Prisma.Decimal (::text, byte-
 * identical), date as the UTC-midnight Date Prisma returns for
 * @db.Date (selected ::text, never driver-TZ shifted),
 * updatedAt AT TIME ZONE 'UTC'. The window bound binds the UTC
 * calendar day of `start` as ::date, matching how Prisma binds
 * a Date against @db.Date (the overview raw query already
 * pinned this).
 *
 * Deliberate divergences (ordering only where Prisma left it
 * unspecified): overview tenants name ASC, id ASC; overview
 * limitOverrides key ASC (aligning with loadTenant's orderBy);
 * usageDaily rows date ASC, metric ASC (per-metric history and
 * latest-per-metric are unaffected — (tenantId,date,metric) is
 * unique).
 */

export interface UsagePlanVersionSql {
  limits: unknown;
  plan: { name: string } | null;
}

export interface UsageTenantSql {
  id: string;
  slug: string;
  name: string;
  status: string;
  planVersion: UsagePlanVersionSql | null;
  subscription: { planVersion: UsagePlanVersionSql | null } | null;
  limitOverrides: Array<{
    key: string;
    value: number;
    note: string | null;
    updatedAt: Date;
  }>;
}

export interface UsageDailySqlRow {
  metric: string;
  value: Prisma.Decimal;
  date: Date;
  updatedAt: Date;
}

export interface UsageLatestSqlRow {
  tenantId: string;
  metric: string;
  value: Prisma.Decimal;
  date: Date;
  lastCollectedAt: Date;
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

/** @db.Date text (YYYY-MM-DD) -> UTC-midnight Date (Prisma shape). */
function toDateOnly(value: unknown): Date {
  if (value instanceof Date) return value;
  return new Date(`${String(value).slice(0, 10)}T00:00:00.000Z`);
}

function toJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

const TENANT_COLUMNS =
  't.id, t.slug, t.name, t.status, ' +
  'pv.id AS "pv_id", pv.limits AS "pv_limits", ' +
  'pp.name AS "pv_planName", ' +
  's.id AS "sub_id", spv.id AS "spv_id", spv.limits AS "spv_limits", ' +
  'spp.name AS "spv_planName"';

const TENANT_JOINS =
  'FROM "Tenant" t ' +
  'LEFT JOIN "PlanVersion" pv ON pv.id = t."planVersionId" ' +
  'LEFT JOIN "Plan" pp ON pp.id = pv."planId" ' +
  'LEFT JOIN "Subscription" s ON s."tenantId" = t.id ' +
  'LEFT JOIN "PlanVersion" spv ON spv.id = s."planVersionId" ' +
  'LEFT JOIN "Plan" spp ON spp.id = spv."planId"';

function mapPlanVersion(
  row: Record<string, unknown>,
  prefix: string,
): UsagePlanVersionSql | null {
  if (row[`${prefix}id`] === null || row[`${prefix}id`] === undefined) {
    return null;
  }
  const planName = row[`${prefix}planName`];
  return {
    limits: toJson(row[`${prefix}limits`]),
    plan:
      planName === null || planName === undefined
        ? null
        : { name: planName as string },
  };
}

function mapTenant(
  row: Record<string, unknown>,
  overrides: UsageTenantSql['limitOverrides'],
): UsageTenantSql {
  return {
    id: row.id as string,
    slug: row.slug as string,
    name: row.name as string,
    status: row.status as string,
    planVersion: mapPlanVersion(row, 'pv_'),
    subscription:
      row.sub_id === null || row.sub_id === undefined
        ? null
        : { planVersion: mapPlanVersion(row, 'spv_') },
    limitOverrides: overrides,
  };
}

async function overridesFor(
  tx: PlatformTx,
  tenantIds: string[],
): Promise<Map<string, UsageTenantSql['limitOverrides']>> {
  const byTenant = new Map<string, UsageTenantSql['limitOverrides']>();
  if (tenantIds.length === 0) return byTenant;
  const placeholders = tenantIds.map((_, i) => `$${i + 1}`).join(', ');
  const rows = await tx.query(
    'SELECT "tenantId", key, value, note, ' +
      '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt" ' +
      `FROM "TenantLimitOverride" WHERE "tenantId" IN (${placeholders}) ` +
      'ORDER BY "tenantId" ASC, key ASC',
    tenantIds,
  );
  for (const row of rows) {
    const list = byTenant.get(row.tenantId as string) ?? [];
    list.push({
      key: row.key as string,
      value: row.value as number,
      note: row.note as string | null,
      updatedAt: toDate(row.updatedAt),
    });
    byTenant.set(row.tenantId as string, list);
  }
  return byTenant;
}

/** loadTenant's exact select shape; null when the tenant is absent. */
export async function usageTenantById(
  tx: PlatformTx,
  id: string,
): Promise<UsageTenantSql | null> {
  const rows = await tx.query(
    `SELECT ${TENANT_COLUMNS} ${TENANT_JOINS} WHERE t.id = $1 LIMIT 1`,
    [id],
  );
  if (rows.length === 0) return null;
  const overrides = await overridesFor(tx, [id]);
  return mapTenant(rows[0], overrides.get(id) ?? []);
}

/** UsageDaily window rows for one tenant (history + latest inputs). */
export async function usageDailyWindow(
  tx: PlatformTx,
  tenantId: string,
  start: Date,
): Promise<UsageDailySqlRow[]> {
  const rows = await tx.query(
    'SELECT metric, value::text AS value, date::text AS date, ' +
      '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt" ' +
      'FROM "UsageDaily" WHERE "tenantId" = $1 AND date >= $2::date ' +
      'ORDER BY date ASC, metric ASC',
    [tenantId, start.toISOString().slice(0, 10)],
  );
  return rows.map((row) => ({
    metric: row.metric as string,
    value: new Prisma.Decimal(String(row.value)),
    date: toDateOnly(row.date),
    updatedAt: toDate(row.updatedAt),
  }));
}

/** Overview tenant list (non-deleted, non-system), name order. */
export async function usageOverviewTenants(
  tx: PlatformTx,
): Promise<UsageTenantSql[]> {
  const rows = await tx.query(
    `SELECT ${TENANT_COLUMNS} ${TENANT_JOINS} ` +
      "WHERE t.status <> 'DELETED' AND t.\"isSystem\" = false " +
      'ORDER BY t.name ASC, t.id ASC',
  );
  const overrides = await overridesFor(
    tx,
    rows.map((row) => row.id as string),
  );
  return rows.map((row) =>
    mapTenant(row, overrides.get(row.id as string) ?? []),
  );
}

/**
 * Latest snapshot per (tenant, metric) — the overview DISTINCT ON
 * query, placeholder-bound instead of ANY(array) casts.
 */
export async function usageLatestSnapshots(
  tx: PlatformTx,
  tenantIds: string[],
  knownMetrics: string[],
  start: Date,
): Promise<UsageLatestSqlRow[]> {
  if (tenantIds.length === 0 || knownMetrics.length === 0) return [];
  const params: unknown[] = [];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  const tenantPlaceholders = tenantIds.map((id) => bind(id)).join(', ');
  const startParam = bind(start.toISOString().slice(0, 10));
  const metricPlaceholders = knownMetrics
    .map((metric) => bind(metric))
    .join(', ');
  const rows = await tx.query(
    'SELECT DISTINCT ON (u."tenantId", u.metric) ' +
      'u."tenantId" AS "tenantId", u.metric AS metric, ' +
      'u.value::text AS value, u.date::text AS date, ' +
      '(MAX(u."updatedAt") OVER (PARTITION BY u."tenantId") ' +
      "AT TIME ZONE 'UTC') AS \"lastCollectedAt\" " +
      'FROM "UsageDaily" u ' +
      `WHERE u."tenantId" IN (${tenantPlaceholders}) ` +
      `AND u.date >= ${startParam}::date ` +
      `AND u.metric IN (${metricPlaceholders}) ` +
      'ORDER BY u."tenantId", u.metric, u.date DESC',
    params,
  );
  return rows.map((row) => ({
    tenantId: row.tenantId as string,
    metric: row.metric as string,
    value: new Prisma.Decimal(String(row.value)),
    date: toDateOnly(row.date),
    lastCollectedAt: toDate(row.lastCollectedAt),
  }));
}

/**
 * Shared guard pre-read (platform P10-D sweep, usage.reads):
 * refreshAll tenant census select {id} exactly (non-deleted,
 * non-system, createdAt order + id tiebreaker).
 */
export async function usageRefreshTenantIds(
  tx: PlatformTx,
): Promise<Array<{ id: string }>> {
  const rows = await tx.query(
    'SELECT id FROM "Tenant" WHERE status <> $1::"TenantStatus" ' +
      'AND "isSystem" = false ORDER BY "createdAt" ASC, id ASC',
    ['DELETED'],
  );
  return rows.map((row) => ({ id: row.id as string }));
}
