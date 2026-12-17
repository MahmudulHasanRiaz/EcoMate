import { Prisma } from '../generated/prisma/client';
import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first read path for platform features (features.reads,
 * P2-D; leads.reads pilot pattern). Pure functions on a PlatformTx —
 * no pool, no flag logic, no Prisma fallback (flag-off is the
 * rollback). Parameterized pure SQL only ($1 placeholders).
 *
 * Sites (4): list (feature findMany + addOn select), detail feature
 * findUnique + addOn select, detail plan versions containing the key
 * (or '*') + plan select, detail latest-version rows per plan.
 * Exact Prisma shapes; FeaturesService.present() shaping is shared
 * verbatim on both paths. Write-path guard pre-reads converted
 * P10-D under this closure (update before-row + convertToAddOn
 * guard via featureByKey, bulkKind census via
 * featureKindsByKeys; actor-conditional). convertToAddOn's
 * pricing delegate stays Prisma-pinned (money).
 *
 * Decimals: AddOn.price / PlanVersion.price pinned ::text ->
 * Prisma.Decimal (accounting precedent), so Number(...) in present()
 * and the detail mapper sees the identical value/type as Prisma.
 * Dates: timestamp(3) wall time = UTC; `(col AT TIME ZONE 'UTC')` +
 * mapper normalisation (leads convention). No secret columns exist
 * on Feature/AddOn/PlanVersion/Plan selects used here.
 *
 * Filter parity with FeaturesService.list: isActive always true;
 * kind/category exact when present; search trimmed, empty = absent,
 * case-insensitive contains over key/name/description with LIKE
 * wildcards escaped (a term can never widen the match — Prisma's
 * contains does not escape %/_; pinned divergence, leads precedent).
 *
 * Divergences (ordering only where Prisma left it unspecified):
 * list category ASC, sortOrder ASC, key ASC; detail versions
 * planId ASC, version DESC, id DESC; latest rows planId ASC,
 * version ASC (Prisma: no orderBy; service folds to a max map).
 */

export interface FeatureAddOnRow {
  id: string;
  slug: string;
  name: string;
  price: Prisma.Decimal;
  currency: string;
  isActive: boolean;
}

export interface FeatureRow {
  key: string;
  name: string;
  description: string | null;
  category: string;
  dependencies: string[];
  unit: string | null;
  isActive: boolean;
  sortOrder: number;
  kind: string;
  scope: string | null;
  withoutAccess: string | null;
  addOnId: string | null;
  createdAt: Date;
  updatedAt: Date;
  addOn: FeatureAddOnRow | null;
}

export interface FeaturePlanVersionRow {
  id: string;
  planId: string;
  version: number;
  price: Prisma.Decimal;
  currency: string;
  plan: { id: string; name: string; slug: string; isActive: boolean };
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

const FEATURE_COLUMNS =
  'f.key, f.name, f.description, f.category, f.dependencies, f.unit, ' +
  'f."isActive", f."sortOrder", f.kind, f.scope, f."withoutAccess", ' +
  'f."addOnId", (f."createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '(f."updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt", ' +
  'a.id AS "addOn_id", a.slug AS "addOn_slug", a.name AS "addOn_name", ' +
  'a.price::text AS "addOn_price", a.currency AS "addOn_currency", ' +
  'a."isActive" AS "addOn_isActive"';

const FEATURE_JOIN = 'LEFT JOIN "AddOn" a ON a.id = f."addOnId"';

function mapFeatureRow(row: Record<string, unknown>): FeatureRow {
  return {
    key: row.key as string,
    name: row.name as string,
    description: row.description as string | null,
    category: row.category as string,
    dependencies: (row.dependencies as string[]) ?? [],
    unit: row.unit as string | null,
    isActive: row.isActive as boolean,
    sortOrder: row.sortOrder as number,
    kind: row.kind as string,
    scope: row.scope as string | null,
    withoutAccess: row.withoutAccess as string | null,
    addOnId: row.addOnId as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    addOn:
      row.addOn_id === null || row.addOn_id === undefined
        ? null
        : {
            id: row.addOn_id as string,
            slug: row.addOn_slug as string,
            name: row.addOn_name as string,
            price: new Prisma.Decimal(row.addOn_price as string),
            currency: row.addOn_currency as string,
            isActive: row.addOn_isActive as boolean,
          },
  };
}

/** FeaturesService.list: active features, optional kind/category/search. */
export async function listFeatures(
  tx: PlatformTx,
  query: { kind?: string; category?: string; search?: string },
): Promise<FeatureRow[]> {
  const params: unknown[] = [];
  const where: string[] = ['f."isActive" = true'];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  if (query.kind) {
    where.push(`f.kind = ${bind(query.kind)}::"FeatureKind"`);
  }
  if (query.category) {
    where.push(`f.category = ${bind(query.category)}`);
  }
  const search = query.search?.trim();
  if (search) {
    const pattern = bind(likePattern(search));
    where.push(
      `(f.key ILIKE ${pattern} ESCAPE '\\' OR ` +
        `f.name ILIKE ${pattern} ESCAPE '\\' OR ` +
        `f.description ILIKE ${pattern} ESCAPE '\\')`,
    );
  }
  const rows = await tx.query(
    `SELECT ${FEATURE_COLUMNS} FROM "Feature" f ${FEATURE_JOIN} ` +
      `WHERE ${where.join(' AND ')} ` +
      'ORDER BY f.category ASC, f."sortOrder" ASC, f.key ASC',
    params,
  );
  return rows.map(mapFeatureRow);
}

/** FeaturesService.detail: one feature by key (any isActive), or null. */
export async function featureByKey(
  tx: PlatformTx,
  key: string,
): Promise<FeatureRow | null> {
  const rows = await tx.query(
    `SELECT ${FEATURE_COLUMNS} FROM "Feature" f ${FEATURE_JOIN} ` +
      'WHERE f.key = $1 LIMIT 1',
    [key],
  );
  return rows.length > 0 ? mapFeatureRow(rows[0]) : null;
}

/**
 * Detail: plan versions whose features include the key or the '*'
 * wildcard (array-contains, GIN-served), with the plan select.
 */
export async function planVersionsWithFeature(
  tx: PlatformTx,
  key: string,
): Promise<FeaturePlanVersionRow[]> {
  const rows = await tx.query(
    'SELECT v.id, v."planId", v.version, v.price::text AS price, ' +
      'v.currency, p.id AS "plan_id", p.name AS "plan_name", ' +
      'p.slug AS "plan_slug", p."isActive" AS "plan_isActive" ' +
      'FROM "PlanVersion" v JOIN "Plan" p ON p.id = v."planId" ' +
      'WHERE v.features @> ARRAY[$1]::text[] ' +
      "OR v.features @> ARRAY['*']::text[] " +
      'ORDER BY v."planId" ASC, v.version DESC, v.id DESC',
    [key],
  );
  return rows.map((row) => ({
    id: row.id as string,
    planId: row.planId as string,
    version: row.version as number,
    price: new Prisma.Decimal(row.price as string),
    currency: row.currency as string,
    plan: {
      id: row.plan_id as string,
      name: row.plan_name as string,
      slug: row.plan_slug as string,
      isActive: row.plan_isActive as boolean,
    },
  }));
}

/** Detail: every version number per plan (latest-version fold). */
export async function planVersionNumbers(
  tx: PlatformTx,
  planIds: string[],
): Promise<Array<{ planId: string; version: number }>> {
  if (planIds.length === 0) return [];
  const rows = await tx.query(
    'SELECT "planId", version FROM "PlanVersion" ' +
      'WHERE "planId" = ANY($1) ORDER BY "planId" ASC, version ASC',
    [planIds],
  );
  return rows.map((row) => ({
    planId: row.planId as string,
    version: row.version as number,
  }));
}

/**
 * Write path (features.writes, P4-D). Parameterized pure SQL on a
 * PlatformTx; no secret columns exist on Feature/AddOn. Guard reads
 * (before-row, bulk key census) converted P10-D under
 * features.reads, as in
 * the Prisma path. `updatedAt` bound explicitly (Prisma @updatedAt
 * is client-side). 0-row single update synthesises Prisma P2025.
 * convertToAddOn stays Prisma-pinned: it delegates to pricing's
 * AddOnsService (money/plan re-versioning, another closure).
 */
function featureNotFound(): Error & { code: string } {
  return Object.assign(
    new Error('An operation failed because it depends on one or more ' +
      'records that were required but not found.'),
    { code: 'P2025' },
  );
}

/** update: whitelist SET (kind/scope/withoutAccess) + exact row back. */
export async function updateFeatureRow(
  tx: PlatformTx,
  key: string,
  data: { kind?: string; scope?: string | null; withoutAccess?: string | null },
  now: Date,
): Promise<FeatureRow> {
  const params: unknown[] = [key];
  const sets: string[] = [];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  if (data.kind !== undefined) {
    sets.push(`kind = ${bind(data.kind)}::"FeatureKind"`);
  }
  if (data.scope !== undefined) sets.push(`scope = ${bind(data.scope)}`);
  if (data.withoutAccess !== undefined) {
    sets.push(`"withoutAccess" = ${bind(data.withoutAccess)}`);
  }
  sets.push(
    `"updatedAt" = ${bind(now.toISOString().replace('Z', ''))}`,
  );
  const rows = await tx.query(
    `UPDATE "Feature" SET ${sets.join(', ')} WHERE key = $1 RETURNING key`,
    params,
  );
  if (rows.length === 0) throw featureNotFound();
  const updated = await featureByKey(tx, key);
  if (!updated) throw featureNotFound();
  return updated;
}

export interface FeatureAuditRow {
  id: string;
  actorId: string;
  entityId: string;
  before: unknown;
  after: unknown;
}

/**
 * bulkKind: one updateMany-equivalent + the per-key audit rows the
 * Prisma path wrote via AuditService, minus the LAST changed key —
 * that row is the facade's in-tx descriptor (inserted after this
 * closure), which preserves audit count, content, and order while
 * keeping the whole operation fail-closed (D1).
 */
export async function bulkUpdateFeatureKind(
  tx: PlatformTx,
  input: {
    keys: string[];
    kind: string;
    now: Date;
    auditRows: FeatureAuditRow[];
  },
): Promise<void> {
  await tx.query(
    'UPDATE "Feature" SET kind = $2::"FeatureKind", "updatedAt" = $3 ' +
      'WHERE key = ANY($1)',
    [input.keys, input.kind, input.now.toISOString().replace('Z', '')],
  );
  for (const row of input.auditRows) {
    await tx.query(
      'INSERT INTO "AuditLog" ("id", "actorType", "actorId", ' +
        '"tenantId", "action", "entity", "entityId", "before", ' +
        '"after", "ip", "userAgent") VALUES ($1, ' +
        '$2::"AuditActorType", $3, $4, $5, $6, $7, $8::jsonb, ' +
        '$9::jsonb, $10, $11)',
      [
        row.id,
        'PLATFORM',
        row.actorId,
        null,
        'feature.kind.change',
        'Feature',
        row.entityId,
        JSON.stringify(row.before),
        JSON.stringify(row.after),
        null,
        null,
      ],
    );
  }
}

/**
 * Shared guard pre-read (platform P10-D sweep, features.reads):
 * bulkKind key census select {key, kind} exactly. Empty key
 * list short-circuits (Prisma `in: []` matches nothing).
 */
export async function featureKindsByKeys(
  tx: PlatformTx,
  keys: string[],
): Promise<Array<{ key: string; kind: string }>> {
  if (keys.length === 0) return [];
  const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ');
  const rows = await tx.query(
    `SELECT key, kind FROM "Feature" WHERE key IN (${placeholders})`,
    keys,
  );
  return rows.map((row) => ({
    key: row.key as string,
    kind: row.kind as string,
  }));
}
