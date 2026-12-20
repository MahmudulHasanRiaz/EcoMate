import { Prisma } from '../generated/prisma/client';
import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first read path for commercial config (pricing.reads,
 * P2-D; leads.reads pilot pattern). Pure functions on a PlatformTx —
 * no pool, no flag logic, no Prisma fallback (flag-off is the
 * rollback). Parameterized pure SQL only ($1 placeholders).
 *
 * Sites (4): getEffectiveConfig (ACTIVE in force at `at`, highest
 * version), getConfigByVersion, listHistory (version desc),
 * getFrozenPlanVersions (latest ACTIVATION cascade run). Exact
 * Prisma scalar shapes; CommercialConfigService.toView shaping is
 * shared verbatim on both paths. Propose/approve/activate/preview/
 * cancel/reject guard reads, the cascade collect reads and every
 * money/config write stay Prisma-pinned.
 *
 * Decimals: P1-P12/G3 columns pinned ::text -> Prisma.Decimal
 * (accounting precedent); toView's Number(...) sees the identical
 * value/type as Prisma. Dates: timestamp(3) wall time = UTC;
 * `(col AT TIME ZONE 'UTC')` + mapper normalisation; `at` binds as
 * ISO text with Z stripped. No secret columns on CommercialConfig /
 * CommercialConfigCascadeRun selects used here (cascade `report`
 * JSON is not selected — only the frozen-versions fields).
 *
 * Divergence (ordering only where Prisma left it unspecified):
 * latest cascade run createdAt DESC, id DESC.
 */

export interface CommercialConfigRow {
  id: string;
  version: number;
  status: string;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  changeReason: string | null;
  immediate: boolean;
  emergencyReason: string | null;
  selfApproved: boolean;
  supersedesVersion: number | null;
  createdById: string | null;
  approvedById: string | null;
  minimumMarginPct: Prisma.Decimal;
  safetyBufferPct: Prisma.Decimal;
  tierMarginPct: Prisma.Decimal;
  absoluteMarginFloorPct: Prisma.Decimal;
  defaultOverageMode: string;
  defaultSoftCeilingMultiple: Prisma.Decimal;
  defaultHardCeilingMultiple: Prisma.Decimal;
  consistencyDivergencePct: Prisma.Decimal;
  overrideDefaultExpiryDays: number;
  paygIdleRatioAssumptionPct: Prisma.Decimal;
  paygDormancyDays: number;
  configChangeGraceDays: number;
  vatMode: string;
  vatRatePct: Prisma.Decimal | null;
  overheadBudgetBdt: Prisma.Decimal | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface FrozenPlanVersionsRow {
  commercialConfigVersion: number;
  frozenPlanVersionIds: string[];
  createdAt: Date;
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

function decOrNull(value: unknown): Prisma.Decimal | null {
  return value === null || value === undefined
    ? null
    : new Prisma.Decimal(value as string);
}

const CONFIG_COLUMNS =
  'id, version, status, ' +
  '("effectiveFrom" AT TIME ZONE \'UTC\') AS "effectiveFrom", ' +
  '("effectiveTo" AT TIME ZONE \'UTC\') AS "effectiveTo", ' +
  '"changeReason", immediate, "emergencyReason", "selfApproved", ' +
  '"supersedesVersion", "createdById", "approvedById", ' +
  '"minimumMarginPct"::text AS "minimumMarginPct", ' +
  '"safetyBufferPct"::text AS "safetyBufferPct", ' +
  '"tierMarginPct"::text AS "tierMarginPct", ' +
  '"absoluteMarginFloorPct"::text AS "absoluteMarginFloorPct", ' +
  '"defaultOverageMode", ' +
  '"defaultSoftCeilingMultiple"::text AS "defaultSoftCeilingMultiple", ' +
  '"defaultHardCeilingMultiple"::text AS "defaultHardCeilingMultiple", ' +
  '"consistencyDivergencePct"::text AS "consistencyDivergencePct", ' +
  '"overrideDefaultExpiryDays", ' +
  '"paygIdleRatioAssumptionPct"::text AS "paygIdleRatioAssumptionPct", ' +
  '"paygDormancyDays", "configChangeGraceDays", "vatMode", ' +
  '"vatRatePct"::text AS "vatRatePct", ' +
  '"overheadBudgetBdt"::text AS "overheadBudgetBdt", ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function mapConfigRow(row: Record<string, unknown>): CommercialConfigRow {
  const dec = (name: string) => new Prisma.Decimal(row[name] as string);
  return {
    id: row.id as string,
    version: row.version as number,
    status: row.status as string,
    effectiveFrom: toDate(row.effectiveFrom),
    effectiveTo: toDateOrNull(row.effectiveTo),
    changeReason: row.changeReason as string | null,
    immediate: row.immediate as boolean,
    emergencyReason: row.emergencyReason as string | null,
    selfApproved: row.selfApproved as boolean,
    supersedesVersion: row.supersedesVersion as number | null,
    createdById: row.createdById as string | null,
    approvedById: row.approvedById as string | null,
    minimumMarginPct: dec('minimumMarginPct'),
    safetyBufferPct: dec('safetyBufferPct'),
    tierMarginPct: dec('tierMarginPct'),
    absoluteMarginFloorPct: dec('absoluteMarginFloorPct'),
    defaultOverageMode: row.defaultOverageMode as string,
    defaultSoftCeilingMultiple: dec('defaultSoftCeilingMultiple'),
    defaultHardCeilingMultiple: dec('defaultHardCeilingMultiple'),
    consistencyDivergencePct: dec('consistencyDivergencePct'),
    overrideDefaultExpiryDays: row.overrideDefaultExpiryDays as number,
    paygIdleRatioAssumptionPct: dec('paygIdleRatioAssumptionPct'),
    paygDormancyDays: row.paygDormancyDays as number,
    configChangeGraceDays: row.configChangeGraceDays as number,
    vatMode: row.vatMode as string,
    vatRatePct: decOrNull(row.vatRatePct),
    overheadBudgetBdt: decOrNull(row.overheadBudgetBdt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** getEffectiveConfig: ACTIVE config in force at `at`, or null. */
export async function effectiveCommercialConfig(
  tx: PlatformTx,
  at: Date,
): Promise<CommercialConfigRow | null> {
  const wall = at.toISOString().replace('Z', '');
  const rows = await tx.query(
    `SELECT ${CONFIG_COLUMNS} FROM "CommercialConfig" ` +
      'WHERE status = $1::"CommercialConfigStatus" ' +
      'AND "effectiveFrom" <= $2 ' +
      'AND ("effectiveTo" IS NULL OR "effectiveTo" > $2) ' +
      'ORDER BY version DESC LIMIT 1',
    ['ACTIVE', wall],
  );
  return rows.length > 0 ? mapConfigRow(rows[0]) : null;
}

/** getConfigByVersion: one config by version, or null. */
export async function commercialConfigByVersion(
  tx: PlatformTx,
  version: number,
): Promise<CommercialConfigRow | null> {
  const rows = await tx.query(
    `SELECT ${CONFIG_COLUMNS} FROM "CommercialConfig" ` +
      'WHERE version = $1 LIMIT 1',
    [version],
  );
  return rows.length > 0 ? mapConfigRow(rows[0]) : null;
}

/** listHistory: every config, newest version first. */
export async function commercialConfigHistory(
  tx: PlatformTx,
): Promise<CommercialConfigRow[]> {
  const rows = await tx.query(
    `SELECT ${CONFIG_COLUMNS} FROM "CommercialConfig" ORDER BY version DESC`,
    [],
  );
  return rows.map(mapConfigRow);
}

/** getFrozenPlanVersions: latest ACTIVATION cascade run, or null. */
export async function latestActivationRun(
  tx: PlatformTx,
): Promise<FrozenPlanVersionsRow | null> {
  const rows = await tx.query(
    'SELECT "commercialConfigVersion", "frozenPlanVersionIds", ' +
      '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt" ' +
      'FROM "CommercialConfigCascadeRun" ' +
      'WHERE "runType" = $1::"CascadeRunType" ' +
      'ORDER BY "createdAt" DESC, id DESC LIMIT 1',
    ['ACTIVATION'],
  );
  if (rows.length === 0) return null;
  return {
    commercialConfigVersion: rows[0].commercialConfigVersion as number,
    frozenPlanVersionIds:
      (rows[0].frozenPlanVersionIds as string[]) ?? [],
    createdAt: toDate(rows[0].createdAt),
  };
}
