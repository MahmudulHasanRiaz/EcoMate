import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  mapProductRow,
  mapVariantRow,
} from '../products/products-drizzle.repository';

/**
 * Drizzle read path for stores (packet10, dual-path flag-off,
 * products pattern). Covers the sync-ops GET cluster — the
 * largest safe pure-read slice of the stores module (26 Prisma
 * sites in sync/sync-ops.controller.ts):
 * - namesFor enrichment (store id/name/kind, product
 *   id/name/sku) shared by issues/attempts/overrides/history.
 * - runsList count + page (every filter incl. provider via the
 *   store relation, from/to window, _count.items, store select)
 *   and runDetail (items take 200 + store select; null when
 *   absent, exactly as Prisma findUnique) and runItems.
 * - issues list (dedupe/sanitize stay in the controller).
 * - productHistory (field states, run items take 100, product
 *   mapping by storeId+productId).
 * - overrides queue reads (EXTERNAL/CONFLICT field states,
 *   products + variants full, category/brand name lookups,
 *   store category mappings + the extra category lookup).
 * - attempts list (90-day window), health grid (stores select,
 *   latest health check / latest run per store via DISTINCT ON,
 *   open-issue select, RUNNING run groupBy), override audit
 *   history (items reason override:*, actor profiles, fallback
 *   field states) and retention last-purge run.
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma:
 * - Every write and every read inside a write closure in this
 *   controller: syncAll/stockSync store reads (they gate queue
 *   enqueue + run creation), closeIssueGroup reads (resolve/
 *   ignore writes), retryOverrides read (records attempts),
 *   cancel/retry/ignore/purge triggers. A write closure must
 *   never split across pools.
 * - importSummary/reasonCounts (StoreProductImportService —
 *   import module closure, separate packet) and every other
 *   stores sub-module (stores.service list/detail probes and
 *   lazy NATIVE ensure are write-adjacent; distribution,
 *   orders ingest/push, product/stock sync, webhooks, bridge,
 *   OAuth) — untouched.
 * - SECRETS: no credential/token column is ever selected. The
 *   Store reads here are select-only (id/kind/name/status/
 *   healthState/lastSyncAt/lastHealthCheckAt/lastError);
 *   settings/capabilities/identityFingerprint and the whole
 *   StoreCredential table are never touched. Product/variant
 *   Decimals (overrides queue) are pinned ::text and mapped
 *   through Prisma.Decimal via the products mappers — exact
 *   string, never a float; no money/stock write anywhere.
 *
 * Why parameterized pure SQL on tx.query: Boss's SQL-first
 * principle (PLAN-v3 §1.5) — $1-placeholder SQL is the shared
 * truth a future Rust/SQLx service reuses verbatim. TIMESTAMP(3)
 * without time zone is read `AT TIME ZONE 'UTC'` (Prisma's
 * wall-time-as-UTC reading on any host TZ) and date bounds are
 * bound as ISO text through `($n::timestamptz AT TIME ZONE
 * 'UTC')`. Enum columns are pinned ::text; enum filter values
 * bind against the enum column itself, so an invalid label
 * errors in Postgres (22P02) instead of silently matching
 * nothing (Prisma rejects it client-side — same failure
 * direction, different error shape; golden-pinned before
 * flag-on). JSONB passes through (pg parses to the same JS
 * values Prisma returns; SQL NULL and JSON 'null' both read
 * back as JS null, as on the Prisma path). Counts are ::int.
 * Parent-first bounded child queries (= ANY($ids)); never a
 * relational deep join / deep-OFFSET JSON trap, never N+1.
 *
 * Deliberate stabilisations inside previously-unspecified
 * Prisma order: id tiebreaker on every list ordering, and
 * DISTINCT ON latest-per-store picks break checkedAt/startedAt
 * ties by id DESC. runsList take/skip keep the controller's
 * exact arithmetic (incl. NaN/negative take reaching the DB
 * layer exactly as Prisma received it — bound as a parameter,
 * so Postgres errors where Prisma errored).
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation
 * policy) AND every query/subquery/join carries an explicit
 * tenant_id = $1 predicate, so a cross-tenant store/product/
 * run can never surface through an include or name lookup.
 * The tenantId argument must come from requireTenantId()
 * (validated request context), never from request input.
 * Note the Prisma path has NO tenant filter in the query
 * itself — it relies on RLS alone; the explicit predicates
 * here only narrow to the same rows.
 *
 * Failure contract: errors surface to the caller (the
 * controller's existing per-query .catch(() => []) best-effort
 * reads keep catching exactly as on the Prisma path). There
 * is no silent fallback to Prisma on a Drizzle error —
 * flipping the 'stores.reads' closure flag off is the
 * rollback. Selection lives in SyncOpsController via
 * ClosureFlagsService; this repository is flag-agnostic.
 * Golden/equivalence proof (DEC-22) is owed before
 * 'stores.reads' is enabled anywhere; flag-off is the
 * containment until then.
 *
 * Packet13f extension (same 'stores.reads' key, flag OFF):
 * +30 safe pure-read sites — StoresService syncStates /
 * storeProducts / orderSyncRows / health (11; list/detail stay
 * Prisma: lazy NATIVE ensure + provider probes are
 * write-adjacent), DistributionService getAvailability /
 * listRules (8; writes/bulk/ruleMatched sweep stay Prisma),
 * WebhookFailuresService.listFailures (2; replay/ignore stay),
 * StoreWebhookHealthService.getHealth (9; evaluateAndAlert
 * issue upsert stays Prisma, fire-and-forget from controller).
 * Store reads select only id/kind/name/status/healthState/
 * lastHealthCheckAt — settings/capabilities/
 * identityFingerprint/credentials never selected. Product
 * basePrice/salePrice pinned ::text -> Prisma.Decimal exact.
 * Webhook-failure payload is the sanitized allowlist JSONB
 * (J-11) passed through exactly as Prisma returns it.
 *
 * Packet15 extension (same 'stores.reads' key, flag OFF):
 * +16 safe pure-read sites — StoresService.withAggregates
 * (5: orders-today groupBy, assignments, mappings, runs,
 * open issues; the list/detail store rows themselves stay
 * Prisma — full row incl. settings/identityFingerprint +
 * lazy NATIVE ensure/probes), DistributionService.
 * ruleMatchedProductIds (4: store kind, rules, category
 * parents, candidates NOT EXISTS assignment; the sweep that
 * consumes the ids stays Prisma), StoreProductImportService
 * reasonCounts/imageStatus/importSummary/listSkips (7:
 * batch metadata select, child-run ids, reason groupBy x2
 * call sites, skip list; getBatchRun + every import write/
 * catalog/processor read stays Prisma). External-stores
 * module has zero Prisma sites (cache + platform binding
 * HTTP; platform-api bindings are the platform packet).
 * No secret/settings/credential column is ever selected;
 * counts ::int; previously-unspecified orderings get an id
 * tiebreaker (reason groupBy stabilised reason ASC NULLS
 * FIRST — aggregation result identical, key order pinned).
 */

type Row = Record<string, unknown>;
type Tx = Pick<TenantTx, 'query'>;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

/**
 * Dual-path selection shared by the packet13f stores services
 * (marketingDrizzleRead pattern): 'stores.reads' closure flag
 * is the only enable path; anything else is Prisma. Enabled
 * but no DatabaseService wired throws (never silent fallback).
 * Registry/env companions are coordinator-owned (not touched).
 */
export function storesDrizzleRead(
  flags: ClosureFlagsService | undefined,
  repository: StoresDrizzleRepository | undefined,
): { repository: StoresDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled('stores.reads' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "stores.reads" is enabled but DatabaseService ' +
        'is not wired into StoresModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

/** ILIKE pattern for Prisma contains+insensitive (escape %_\). */
function ilikeContains(value: string): string {
  return `%${value.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

/**
 * Column spec: [Prisma field, SQL expression template with {a}
 * for the table alias, kind]. Kind drives row mapping: 'date'
 * normalises to Date (null stays null), everything else passes
 * through (enums arrive as ::text, JSONB already parsed).
 */
type ColKind = 'plain' | 'date';
type ColSpec = readonly [string, string, ColKind?];

function colList(alias: string, specs: readonly ColSpec[]): string {
  return specs
    .map(([field, expr]) => `${expr.replaceAll('{a}', alias)} AS "${field}"`)
    .join(', ');
}

function mapRow(row: Row, specs: readonly ColSpec[]): Row {
  const out: Row = {};
  for (const [field, , kind] of specs) {
    const value = row[field];
    out[field] =
      kind === 'date' && value !== null && value !== undefined
        ? toDate(value)
        : (value ?? null);
  }
  return out;
}

const dateCol = (field: string): ColSpec => [
  field,
  `({a}."${field}" AT TIME ZONE 'UTC')`,
  'date',
];
const enumCol = (field: string): ColSpec => [field, `{a}."${field}"::text`];
const plainCol = (field: string): ColSpec => [field, `{a}."${field}"`];
const TENANT: ColSpec = ['tenantId', '{a}.tenant_id'];

/** SyncRun scalars in Prisma model order. */
const SYNC_RUN_COLS: readonly ColSpec[] = [
  TENANT,
  plainCol('id'),
  enumCol('scope'),
  enumCol('status'),
  enumCol('triggerType'),
  plainCol('storeId'),
  plainCol('initiatedById'),
  plainCol('windowDays'),
  plainCol('wideningReason'),
  plainCol('createdCount'),
  plainCol('updatedCount'),
  plainCol('skippedCount'),
  plainCol('failedCount'),
  plainCol('totalCount'),
  plainCol('correlationId'),
  plainCol('errorCategory'),
  plainCol('parentRunId'),
  plainCol('metadata'),
  dateCol('startedAt'),
  dateCol('finishedAt'),
  dateCol('createdAt'),
];

/** SyncRunItem scalars in Prisma model order. */
const SYNC_RUN_ITEM_COLS: readonly ColSpec[] = [
  TENANT,
  plainCol('id'),
  plainCol('runId'),
  plainCol('storeId'),
  plainCol('productId'),
  enumCol('objectType'),
  plainCol('externalObjectId'),
  enumCol('status'),
  plainCol('reason'),
  plainCol('field'),
  plainCol('auditLevel'),
  plainCol('durationMs'),
  plainCol('errorCategory'),
  dateCol('createdAt'),
  dateCol('updatedAt'),
];

/** SyncAttempt scalars in Prisma model order. */
const SYNC_ATTEMPT_COLS: readonly ColSpec[] = [
  TENANT,
  plainCol('id'),
  plainCol('runId'),
  plainCol('storeId'),
  enumCol('objectType'),
  plainCol('objectKey'),
  plainCol('productId'),
  plainCol('field'),
  plainCol('attemptNo'),
  enumCol('status'),
  plainCol('errorCategory'),
  plainCol('errorMessage'),
  dateCol('nextRetryAt'),
  dateCol('createdAt'),
];

/** StoreSyncIssue scalars in Prisma model order. */
const STORE_SYNC_ISSUE_COLS: readonly ColSpec[] = [
  TENANT,
  plainCol('id'),
  plainCol('storeId'),
  plainCol('code'),
  enumCol('objectType'),
  plainCol('objectKey'),
  plainCol('productId'),
  plainCol('field'),
  plainCol('message'),
  enumCol('status'),
  plainCol('occurrences'),
  dateCol('firstSeenAt'),
  dateCol('lastSeenAt'),
  dateCol('resolvedAt'),
  plainCol('resolveNote'),
];

/** ProductStoreFieldState scalars in Prisma model order. */
const FIELD_STATE_COLS: readonly ColSpec[] = [
  TENANT,
  plainCol('id'),
  plainCol('storeId'),
  plainCol('productId'),
  plainCol('field'),
  enumCol('ownership'),
  plainCol('baselineHash'),
  plainCol('externalHash'),
  plainCol('externalValue'),
  plainCol('ecoMateHashAtRebase'),
  enumCol('evidence'),
  dateCol('lastPushedAt'),
  dateCol('createdAt'),
  dateCol('updatedAt'),
];

/** StoreProductMapping scalars in Prisma model order. */
const PRODUCT_MAPPING_COLS: readonly ColSpec[] = [
  TENANT,
  plainCol('id'),
  plainCol('storeId'),
  plainCol('productId'),
  plainCol('externalId'),
  plainCol('externalUrl'),
  enumCol('origin'),
  plainCol('lastEvaluatedVersion'),
  dateCol('createdAt'),
  dateCol('updatedAt'),
];

/** StoreHealthCheck scalars in Prisma model order. */
const HEALTH_CHECK_COLS: readonly ColSpec[] = [
  TENANT,
  plainCol('id'),
  plainCol('storeId'),
  enumCol('state'),
  plainCol('reason'),
  plainCol('reachable'),
  plainCol('authenticated'),
  plainCol('permissionsOk'),
  plainCol('mediaReachable'),
  plainCol('detail'),
  dateCol('checkedAt'),
];

/**
 * Product scalars (overrides queue include) — same column list
 * as products-drizzle.repository.ts, mapped by its exported
 * mapProductRow/mapVariantRow so Decimal/shape handling can
 * never drift between the two closures.
 */
const PRODUCT_COLS = [
  'p.tenant_id AS "tenantId"',
  'p.id',
  'p.name',
  'p.slug',
  'p.type',
  'p.description',
  'p."shortDesc"',
  'p."basePrice"::text AS "basePrice"',
  'p."salePrice"::text AS "salePrice"',
  'p."effectivePrice"::text AS "effectivePrice"',
  'p.sku',
  'p.stock AS "managedStockQuantity"',
  'p."lowStockQty"',
  'p."weightGram"',
  'p.customizations',
  'p."availabilityMode"::text AS "availabilityMode"',
  'p."standardCost"::text AS "standardCost"',
  'p."categoryId"',
  'p.tags',
  'p.images',
  'p."seoMeta"',
  'p."isFeatured"',
  'p."isActive"',
  'p.status',
  'p."manageStock"',
  'p."syncManagedStock"',
  `(p."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(p."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  'p."brandId"',
  'p."reservedStock"',
  'p."warehouseId"',
  'p."defaultBinLocationId"',
  'p."sizeChartId"',
  'p."videoUrl"',
  'p."detailRows"',
  'p."descriptionSections"',
].join(', ');

const VARIANT_COLS = [
  'v.tenant_id AS "tenantId"',
  'v.id',
  'v."productId"',
  'v.sku',
  'v."sortOrder"',
  'v.price::text AS price',
  'v."salePrice"::text AS "salePrice"',
  'v.stock AS "managedStockQuantity"',
  'v."standardCost"::text AS "standardCost"',
  'v.image',
  'v.images',
  'v."isActive"',
  `(v."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(v."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  'v."reservedStock"',
  'v."warehouseId"',
  'v."binLocationId"',
].join(', ');

/** StoreWebhookFailure scalars in Prisma model order. */
const WEBHOOK_FAILURE_COLS: readonly ColSpec[] = [
  TENANT,
  plainCol('id'),
  plainCol('storeId'),
  plainCol('deliveryKey'),
  plainCol('topic'),
  plainCol('reason'),
  enumCol('status'),
  plainCol('payload'),
  plainCol('occurrences'),
  dateCol('firstSeenAt'),
  dateCol('lastSeenAt'),
  dateCol('resolvedAt'),
];

/** StoreAvailabilityRule scalars in Prisma model order. */
const AVAILABILITY_RULE_COLS: readonly ColSpec[] = [
  TENANT,
  plainCol('id'),
  plainCol('storeId'),
  plainCol('categoryId'),
  plainCol('available'),
  plainCol('inheritFromParent'),
  dateCol('createdAt'),
  dateCol('updatedAt'),
];

/** runsList filters, normalised by the controller identically
 * for both paths (page/perPage/take arithmetic stays there). */
export interface SyncRunListFilter {
  storeId?: string;
  scope?: string;
  status?: string;
  trigger?: string;
  initiatedBy?: string;
  provider?: string;
  from?: Date;
  to?: Date;
}

export class StoresDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private read<T>(
    tenantId: string,
    fn: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    return this.database.withTenant(tenantId, fn, READ_OPTIONS);
  }

  // ── namesFor enrichment ──────────────────────────────────────

  async storeNames(tenantId: string, ids: string[]): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT s.id, s.name, s.kind::text AS kind FROM "Store" s ' +
          'WHERE s.tenant_id = $1 AND s.id = ANY($2::text[])',
        [tenantId, ids],
      );
      return rows.map((r) => ({ id: r.id, name: r.name, kind: r.kind }));
    });
  }

  async productNames(tenantId: string, ids: string[]): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT p.id, p.name, p.sku FROM "Product" p ' +
          'WHERE p.tenant_id = $1 AND p.id = ANY($2::text[])',
        [tenantId, ids],
      );
      return rows.map((r) => ({ id: r.id, name: r.name, sku: r.sku ?? null }));
    });
  }

  // ── Sync runs ────────────────────────────────────────────────

  private runWhere(
    tenantId: string,
    filter: SyncRunListFilter,
  ): { where: string; params: unknown[] } {
    const params: unknown[] = [tenantId];
    const clauses = ['r.tenant_id = $1'];
    const eq = (column: string, value: string | undefined) => {
      if (value === undefined) return;
      params.push(value);
      clauses.push(`r."${column}" = $${params.length}`);
    };
    eq('storeId', filter.storeId);
    eq('scope', filter.scope);
    eq('status', filter.status);
    eq('triggerType', filter.trigger);
    eq('initiatedById', filter.initiatedBy);
    if (filter.provider !== undefined) {
      params.push(filter.provider);
      clauses.push(
        'EXISTS (SELECT 1 FROM "Store" s WHERE s.tenant_id = $1 ' +
          `AND s.id = r."storeId" AND s.kind = $${params.length})`,
      );
    }
    if (filter.from !== undefined) {
      params.push(filter.from.toISOString());
      clauses.push(
        `r."startedAt" >= ($${params.length}::timestamptz AT TIME ZONE 'UTC')`,
      );
    }
    if (filter.to !== undefined) {
      params.push(filter.to.toISOString());
      clauses.push(
        `r."startedAt" <= ($${params.length}::timestamptz AT TIME ZONE 'UTC')`,
      );
    }
    return { where: clauses.join(' AND '), params };
  }

  async runsCount(
    tenantId: string,
    filter: SyncRunListFilter,
  ): Promise<number> {
    return this.read(tenantId, async (tx) => {
      const { where, params } = this.runWhere(tenantId, filter);
      const rows = await tx.query(
        `SELECT count(*)::int AS total FROM "SyncRun" r WHERE ${where}`,
        params,
      );
      return rows[0].total as number;
    });
  }

  /** Page rows: run scalars + _count.items + store select,
   * in Prisma include key order (scalars, _count, store). */
  async runsList(
    tenantId: string,
    filter: SyncRunListFilter,
    skip: number | undefined,
    take: number,
  ): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const { where, params } = this.runWhere(tenantId, filter);
      params.push(take);
      const takeParam = params.length;
      let paging = `LIMIT $${takeParam}`;
      if (skip !== undefined) {
        params.push(skip);
        paging += ` OFFSET $${params.length}`;
      }
      const rows = await tx.query(
        `SELECT ${colList('r', SYNC_RUN_COLS)}, ` +
          '(SELECT count(*)::int FROM "SyncRunItem" i ' +
          'WHERE i.tenant_id = $1 AND i."runId" = r.id) AS "itemsCount", ' +
          's.id AS "store__id", s.kind::text AS "store__kind", ' +
          's.name AS "store__name" ' +
          'FROM "SyncRun" r ' +
          'LEFT JOIN "Store" s ON s.tenant_id = $1 AND s.id = r."storeId" ' +
          `WHERE ${where} ORDER BY r."startedAt" DESC, r.id DESC ${paging}`,
        params,
      );
      return rows.map((r) => ({
        ...mapRow(r, SYNC_RUN_COLS),
        _count: { items: r.itemsCount as number },
        store:
          r.store__id === null || r.store__id === undefined
            ? null
            : { id: r.store__id, kind: r.store__kind, name: r.store__name },
      }));
    });
  }

  /** Run + items (take 200, newest first) + store select, or
   * null — the controller returns null, never a 404. */
  async runDetail(tenantId: string, id: string): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${colList('r', SYNC_RUN_COLS)}, ` +
          's.id AS "store__id", s.kind::text AS "store__kind", ' +
          's.name AS "store__name" ' +
          'FROM "SyncRun" r ' +
          'LEFT JOIN "Store" s ON s.tenant_id = $1 AND s.id = r."storeId" ' +
          'WHERE r.tenant_id = $1 AND r.id = $2 LIMIT 1',
        [tenantId, id],
      );
      if (!rows.length) return null;
      const items = await tx.query(
        `SELECT ${colList('i', SYNC_RUN_ITEM_COLS)} FROM "SyncRunItem" i ` +
          'WHERE i.tenant_id = $1 AND i."runId" = $2 ' +
          'ORDER BY i."createdAt" DESC, i.id DESC LIMIT 200',
        [tenantId, id],
      );
      const r = rows[0];
      return {
        ...mapRow(r, SYNC_RUN_COLS),
        items: items.map((i) => mapRow(i, SYNC_RUN_ITEM_COLS)),
        store:
          r.store__id === null || r.store__id === undefined
            ? null
            : { id: r.store__id, kind: r.store__kind, name: r.store__name },
      };
    });
  }

  async runItems(
    tenantId: string,
    runId: string,
    objectType?: string,
    status?: string,
  ): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId, runId];
      const clauses = ['i.tenant_id = $1', 'i."runId" = $2'];
      if (objectType !== undefined) {
        params.push(objectType);
        clauses.push(`i."objectType" = $${params.length}`);
      }
      if (status !== undefined) {
        params.push(status);
        clauses.push(`i.status = $${params.length}`);
      }
      const rows = await tx.query(
        `SELECT ${colList('i', SYNC_RUN_ITEM_COLS)} FROM "SyncRunItem" i ` +
          `WHERE ${clauses.join(' AND ')} ` +
          'ORDER BY i."createdAt" DESC, i.id DESC LIMIT 500',
        params,
      );
      return rows.map((r) => mapRow(r, SYNC_RUN_ITEM_COLS));
    });
  }

  // ── Issues ───────────────────────────────────────────────────

  async issues(
    tenantId: string,
    storeId?: string,
    status?: string,
  ): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      const clauses = ['x.tenant_id = $1'];
      if (storeId !== undefined) {
        params.push(storeId);
        clauses.push(`x."storeId" = $${params.length}`);
      }
      if (status !== undefined) {
        params.push(status);
        clauses.push(`x.status = $${params.length}`);
      }
      const rows = await tx.query(
        `SELECT ${colList('x', STORE_SYNC_ISSUE_COLS)} ` +
          `FROM "StoreSyncIssue" x WHERE ${clauses.join(' AND ')} ` +
          'ORDER BY x."lastSeenAt" DESC, x.id DESC',
        params,
      );
      return rows.map((r) => mapRow(r, STORE_SYNC_ISSUE_COLS));
    });
  }

  // ── Product history ──────────────────────────────────────────

  async productHistory(
    tenantId: string,
    storeId: string,
    productId: string,
  ): Promise<{ states: Row[]; items: Row[]; mapping: Row | null }> {
    return this.read(tenantId, async (tx) => {
      const states = await tx.query(
        `SELECT ${colList('f', FIELD_STATE_COLS)} ` +
          'FROM "ProductStoreFieldState" f ' +
          'WHERE f.tenant_id = $1 AND f."storeId" = $2 AND f."productId" = $3 ' +
          'ORDER BY f.field ASC, f.id ASC',
        [tenantId, storeId, productId],
      );
      const items = await tx.query(
        `SELECT ${colList('i', SYNC_RUN_ITEM_COLS)} FROM "SyncRunItem" i ` +
          'WHERE i.tenant_id = $1 AND i."storeId" = $2 AND i."productId" = $3 ' +
          'ORDER BY i."createdAt" DESC, i.id DESC LIMIT 100',
        [tenantId, storeId, productId],
      );
      const mappings = await tx.query(
        `SELECT ${colList('m', PRODUCT_MAPPING_COLS)} ` +
          'FROM "StoreProductMapping" m ' +
          'WHERE m.tenant_id = $1 AND m."storeId" = $2 AND m."productId" = $3 ' +
          'LIMIT 1',
        [tenantId, storeId, productId],
      );
      return {
        states: states.map((r) => mapRow(r, FIELD_STATE_COLS)),
        items: items.map((r) => mapRow(r, SYNC_RUN_ITEM_COLS)),
        mapping: mappings.length
          ? mapRow(mappings[0], PRODUCT_MAPPING_COLS)
          : null,
      };
    });
  }

  // ── Overrides queue ──────────────────────────────────────────

  /** EXTERNAL/CONFLICT field states (queue + history fallback;
   * the two Prisma sites differ only in take). */
  async overrideFieldStates(
    tenantId: string,
    storeId: string | undefined,
    take: number,
  ): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      const clauses = [
        'f.tenant_id = $1',
        `f.ownership = ANY(ARRAY['EXTERNAL', 'CONFLICT']::"FieldOwnership"[])`,
      ];
      if (storeId !== undefined) {
        params.push(storeId);
        clauses.push(`f."storeId" = $${params.length}`);
      }
      params.push(take);
      const rows = await tx.query(
        `SELECT ${colList('f', FIELD_STATE_COLS)} ` +
          `FROM "ProductStoreFieldState" f WHERE ${clauses.join(' AND ')} ` +
          `ORDER BY f."updatedAt" DESC, f.id DESC LIMIT $${params.length}`,
        params,
      );
      return rows.map((r) => mapRow(r, FIELD_STATE_COLS));
    });
  }

  /** Products + variants full (Prisma include: { variants: true }). */
  async productsWithVariants(
    tenantId: string,
    ids: string[],
  ): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const products = await tx.query(
        `SELECT ${PRODUCT_COLS} FROM "Product" p ` +
          'WHERE p.tenant_id = $1 AND p.id = ANY($2::text[])',
        [tenantId, ids],
      );
      if (!products.length) return [];
      const productIds = products.map((p) => p.id as string);
      const variants = await tx.query(
        `SELECT ${VARIANT_COLS} FROM "ProductVariant" v ` +
          'WHERE v.tenant_id = $1 AND v."productId" = ANY($2::text[]) ' +
          'ORDER BY v."sortOrder" ASC, v.id ASC',
        [tenantId, productIds],
      );
      const byProduct = new Map<string, Row[]>();
      for (const v of variants) {
        const mapped = mapVariantRow(v) as unknown as Row;
        const list = byProduct.get(v.productId as string) ?? [];
        list.push(mapped);
        byProduct.set(v.productId as string, list);
      }
      return products.map((p) => ({
        ...(mapProductRow(p) as unknown as Row),
        variants: byProduct.get(p.id as string) ?? [],
      }));
    });
  }

  async categoryNames(tenantId: string, ids: string[]): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT c.id, c.name FROM "Category" c ' +
          'WHERE c.tenant_id = $1 AND c.id = ANY($2::text[])',
        [tenantId, ids],
      );
      return rows.map((r) => ({ id: r.id, name: r.name }));
    });
  }

  async brandNames(tenantId: string, ids: string[]): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT b.id, b.name FROM "Brand" b ' +
          'WHERE b.tenant_id = $1 AND b.id = ANY($2::text[])',
        [tenantId, ids],
      );
      return rows.map((r) => ({ id: r.id, name: r.name }));
    });
  }

  async categoryMappingsForStores(
    tenantId: string,
    storeIds: string[],
  ): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT m."storeId", m."categoryId", m."externalTermId" ' +
          'FROM "StoreCategoryMapping" m ' +
          'WHERE m.tenant_id = $1 AND m."storeId" = ANY($2::text[])',
        [tenantId, storeIds],
      );
      return rows.map((r) => ({
        storeId: r.storeId,
        categoryId: r.categoryId,
        externalTermId: r.externalTermId,
      }));
    });
  }

  // ── Attempts ─────────────────────────────────────────────────

  async attempts(
    tenantId: string,
    filter: { storeId?: string; status?: string; objectType?: string },
    since: Date,
    take: number,
  ): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      const clauses = ['a.tenant_id = $1'];
      if (filter.storeId !== undefined) {
        params.push(filter.storeId);
        clauses.push(`a."storeId" = $${params.length}`);
      }
      if (filter.status !== undefined) {
        params.push(filter.status);
        clauses.push(`a.status = $${params.length}`);
      }
      if (filter.objectType !== undefined) {
        params.push(filter.objectType);
        clauses.push(`a."objectType" = $${params.length}`);
      }
      params.push(since.toISOString());
      clauses.push(
        `a."createdAt" >= ($${params.length}::timestamptz AT TIME ZONE 'UTC')`,
      );
      params.push(take);
      const rows = await tx.query(
        `SELECT ${colList('a', SYNC_ATTEMPT_COLS)} FROM "SyncAttempt" a ` +
          `WHERE ${clauses.join(' AND ')} ` +
          `ORDER BY a."createdAt" DESC, a.id DESC LIMIT $${params.length}`,
        params,
      );
      return rows.map((r) => mapRow(r, SYNC_ATTEMPT_COLS));
    });
  }

  // ── Health grid ──────────────────────────────────────────────

  /** Store select of the health grid; kind undefined = the
   * Prisma { not: 'NATIVE' } default. No settings/secrets. */
  async healthStores(tenantId: string, kind?: string): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      let kindClause = `s.kind <> 'NATIVE'`;
      if (kind !== undefined) {
        params.push(kind);
        kindClause = `s.kind = $${params.length}`;
      }
      const rows = await tx.query(
        'SELECT s.id, s.kind::text AS kind, s.name, s.status::text AS status, ' +
          's."healthState"::text AS "healthState", ' +
          `(s."lastSyncAt" AT TIME ZONE 'UTC') AS "lastSyncAt", ` +
          `(s."lastHealthCheckAt" AT TIME ZONE 'UTC') AS "lastHealthCheckAt", ` +
          's."lastError" FROM "Store" s ' +
          `WHERE s.tenant_id = $1 AND ${kindClause} ` +
          'ORDER BY s.name ASC, s.id ASC LIMIT 200',
        params,
      );
      return rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        name: r.name,
        status: r.status,
        healthState: r.healthState,
        lastSyncAt:
          r.lastSyncAt == null ? null : toDate(r.lastSyncAt),
        lastHealthCheckAt:
          r.lastHealthCheckAt == null ? null : toDate(r.lastHealthCheckAt),
        lastError: r.lastError ?? null,
      }));
    });
  }

  /** Latest health check per store (Prisma distinct storeId,
   * checkedAt desc — DISTINCT ON with the same sort). */
  async latestHealthChecks(
    tenantId: string,
    storeIds: string[],
  ): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT DISTINCT ON (h."storeId") ${colList('h', HEALTH_CHECK_COLS)} ` +
          'FROM "StoreHealthCheck" h ' +
          'WHERE h.tenant_id = $1 AND h."storeId" = ANY($2::text[]) ' +
          'ORDER BY h."storeId" ASC, h."checkedAt" DESC, h.id DESC',
        [tenantId, storeIds],
      );
      return rows.map((r) => mapRow(r, HEALTH_CHECK_COLS));
    });
  }

  /** Open-issue select feeding dedupedIssueCountsByStore. */
  async openIssueRows(tenantId: string, storeIds: string[]): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT x."storeId", x.code, x.message, x."productId", x.field, ' +
          'x.status::text AS status FROM "StoreSyncIssue" x ' +
          'WHERE x.tenant_id = $1 AND x."storeId" = ANY($2::text[]) ' +
          `AND x.status = 'OPEN'`,
        [tenantId, storeIds],
      );
      return rows.map((r) => ({
        storeId: r.storeId,
        code: r.code,
        message: r.message,
        productId: r.productId ?? null,
        field: r.field ?? null,
        status: r.status,
      }));
    });
  }

  /** RUNNING runs groupBy storeId (Prisma _count._all shape). */
  async runningRunGroups(
    tenantId: string,
    storeIds: string[],
  ): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT r."storeId", count(*)::int AS total FROM "SyncRun" r ' +
          'WHERE r.tenant_id = $1 AND r."storeId" = ANY($2::text[]) ' +
          `AND r.status = 'RUNNING' GROUP BY r."storeId"`,
        [tenantId, storeIds],
      );
      return rows.map((r) => ({
        storeId: r.storeId,
        _count: { _all: r.total as number },
      }));
    });
  }

  /** Latest run per store (Prisma distinct storeId, startedAt
   * desc, select storeId/startedAt/finishedAt). */
  async latestRuns(tenantId: string, storeIds: string[]): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT DISTINCT ON (r."storeId") r."storeId", ' +
          `(r."startedAt" AT TIME ZONE 'UTC') AS "startedAt", ` +
          `(r."finishedAt" AT TIME ZONE 'UTC') AS "finishedAt" ` +
          'FROM "SyncRun" r ' +
          'WHERE r.tenant_id = $1 AND r."storeId" = ANY($2::text[]) ' +
          'ORDER BY r."storeId" ASC, r."startedAt" DESC, r.id DESC',
        [tenantId, storeIds],
      );
      return rows.map((r) => ({
        storeId: r.storeId,
        startedAt: toDate(r.startedAt),
        finishedAt: r.finishedAt == null ? null : toDate(r.finishedAt),
      }));
    });
  }

  // ── Override audit history + retention ───────────────────────

  async overrideHistoryItems(
    tenantId: string,
    storeId: string | undefined,
    take: number,
  ): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      const clauses = [
        'i.tenant_id = $1',
        `i.reason LIKE 'override:%' ESCAPE '\\'`,
      ];
      if (storeId !== undefined) {
        params.push(storeId);
        clauses.push(`i."storeId" = $${params.length}`);
      }
      params.push(take);
      const rows = await tx.query(
        `SELECT ${colList('i', SYNC_RUN_ITEM_COLS)} FROM "SyncRunItem" i ` +
          `WHERE ${clauses.join(' AND ')} ` +
          `ORDER BY i."createdAt" DESC, i.id DESC LIMIT $${params.length}`,
        params,
      );
      return rows.map((r) => mapRow(r, SYNC_RUN_ITEM_COLS));
    });
  }

  /** Actor profiles by profile id OR central betterAuthUserId.
   * UserProfile maps to the "User" table (packet8 golden bug:
   * never "UserProfile"). */
  async actorProfiles(tenantId: string, ids: string[]): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT u.id, u."betterAuthUserId", u."firstName", u."lastName", ' +
          'u.email FROM "User" u ' +
          'WHERE u.tenant_id = $1 AND (u.id = ANY($2::text[]) ' +
          'OR u."betterAuthUserId" = ANY($2::text[]))',
        [tenantId, ids],
      );
      return rows.map((r) => ({
        id: r.id,
        betterAuthUserId: r.betterAuthUserId ?? null,
        firstName: r.firstName,
        lastName: r.lastName,
        email: r.email,
      }));
    });
  }

  /** Latest MAINTENANCE run (retention last purge), or null. */
  async retentionLastPurge(tenantId: string): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${colList('r', SYNC_RUN_COLS)} FROM "SyncRun" r ` +
          `WHERE r.tenant_id = $1 AND r.scope = 'MAINTENANCE' ` +
          'ORDER BY r."startedAt" DESC, r.id DESC LIMIT 1',
        [tenantId],
      );
      return rows.length ? mapRow(rows[0], SYNC_RUN_COLS) : null;
    });
  }

  // ── Packet13f: StoresService read cluster ────────────────────

  /** requireStore existence for the pure-read methods only
   * (write callers keep the full Prisma row). Selects id only. */
  async storeExists(tenantId: string, id: string): Promise<boolean> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT s.id FROM "Store" s WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1',
        [tenantId, id],
      );
      return rows.length > 0;
    });
  }

  /** productSyncStates inputs: assigned-available, mapped,
   * latest-5000 sync items (createdAt desc, id tiebreaker). */
  async productSyncStateInputs(
    tenantId: string,
    storeId: string,
  ): Promise<{ assignments: Row[]; mappings: Row[]; items: Row[] }> {
    return this.read(tenantId, async (tx) => {
      const assignments = await tx.query(
        'SELECT a."productId" FROM "ProductStoreAssignment" a ' +
          'WHERE a.tenant_id = $1 AND a."storeId" = $2 AND a.available = true',
        [tenantId, storeId],
      );
      const mappings = await tx.query(
        'SELECT m."productId" FROM "StoreProductMapping" m ' +
          'WHERE m.tenant_id = $1 AND m."storeId" = $2',
        [tenantId, storeId],
      );
      const items = await tx.query(
        'SELECT i."productId", i.status::text AS status, i.reason ' +
          'FROM "SyncRunItem" i ' +
          'WHERE i.tenant_id = $1 AND i."storeId" = $2 ' +
          'AND i."productId" IS NOT NULL ' +
          'ORDER BY i."createdAt" DESC, i.id DESC LIMIT 5000',
        [tenantId, storeId],
      );
      return {
        assignments: assignments.map((r) => ({ productId: r.productId })),
        mappings: mappings.map((r) => ({ productId: r.productId })),
        items: items.map((r) => ({
          productId: r.productId,
          status: r.status,
          reason: r.reason ?? null,
        })),
      };
    });
  }

  /** openOrderFailures inputs: OPEN failure rows (full Prisma
   * shape) + ingested external order ids for the candidates.
   * The dedupe/filter shaping stays in the service; the
   * ingested lookup needs the candidate ids, so the service
   * passes them back via ingestedExternalOrderIds. */
  async openWebhookFailures(tenantId: string, storeId: string): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${colList('f', WEBHOOK_FAILURE_COLS)} ` +
          'FROM "StoreWebhookFailure" f ' +
          `WHERE f.tenant_id = $1 AND f."storeId" = $2 AND f.status = 'OPEN' ` +
          'ORDER BY f."lastSeenAt" DESC, f.id DESC',
        [tenantId, storeId],
      );
      return rows.map((r) => mapRow(r, WEBHOOK_FAILURE_COLS));
    });
  }

  async ingestedExternalOrderIds(
    tenantId: string,
    storeId: string,
    externalIds: string[],
  ): Promise<string[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT m."externalOrderId" FROM "StoreOrderMapping" m ' +
          'WHERE m.tenant_id = $1 AND m."storeId" = $2 ' +
          'AND m."externalOrderId" = ANY($3::text[])',
        [tenantId, storeId, externalIds],
      );
      return rows.map((r) => String(r.externalOrderId));
    });
  }

  /** syncStates counts: synced orders + pending order attempts. */
  async syncStateCounts(
    tenantId: string,
    storeId: string,
  ): Promise<{ orderTotal: number; orderPending: number }> {
    return this.read(tenantId, async (tx) => {
      const orders = await tx.query(
        'SELECT count(*)::int AS total FROM "Order" o ' +
          'WHERE o.tenant_id = $1 AND o."storeId" = $2 ' +
          'AND o."externalOrderId" IS NOT NULL AND o."trashedAt" IS NULL',
        [tenantId, storeId],
      );
      const attempts = await tx.query(
        'SELECT count(*)::int AS total FROM "SyncAttempt" a ' +
          'WHERE a.tenant_id = $1 AND a."storeId" = $2 ' +
          `AND a."objectType" = 'ORDER' AND a.status = 'PENDING'`,
        [tenantId, storeId],
      );
      return {
        orderTotal: orders[0].total as number,
        orderPending: attempts[0].total as number,
      };
    });
  }

  /** storeProducts product select (Decimal ::text exact);
   * search = Prisma contains+insensitive on name OR sku. */
  async storeTabProducts(
    tenantId: string,
    ids: string[],
    search: string,
  ): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId, ids];
      let searchClause = '';
      if (search) {
        params.push(ilikeContains(search));
        searchClause =
          ` AND (p.name ILIKE $${params.length} ESCAPE '\\' ` +
          `OR p.sku ILIKE $${params.length} ESCAPE '\\')`;
      }
      const rows = await tx.query(
        'SELECT p.id, p.name, p.sku, p.status, p."isActive", ' +
          'p."basePrice"::text AS "basePrice", ' +
          'p."salePrice"::text AS "salePrice" FROM "Product" p ' +
          'WHERE p.tenant_id = $1 AND p.id = ANY($2::text[])' +
          searchClause,
        params,
      );
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        sku: r.sku ?? null,
        status: r.status,
        isActive: r.isActive,
        basePrice: new Prisma.Decimal(r.basePrice as string),
        salePrice:
          r.salePrice == null
            ? null
            : new Prisma.Decimal(r.salePrice as string),
      }));
    });
  }

  /** orderSyncRows pending branch: PENDING ORDER attempts full. */
  async pendingOrderAttempts(tenantId: string, storeId: string): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${colList('a', SYNC_ATTEMPT_COLS)} FROM "SyncAttempt" a ` +
          'WHERE a.tenant_id = $1 AND a."storeId" = $2 ' +
          `AND a."objectType" = 'ORDER' AND a.status = 'PENDING' ` +
          'ORDER BY a."createdAt" DESC, a.id DESC',
        [tenantId, storeId],
      );
      return rows.map((r) => mapRow(r, SYNC_ATTEMPT_COLS));
    });
  }

  /** health(): latest StoreHealthCheck full row, or null. */
  async latestStoreHealthCheck(
    tenantId: string,
    storeId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${colList('h', HEALTH_CHECK_COLS)} ` +
          'FROM "StoreHealthCheck" h ' +
          'WHERE h.tenant_id = $1 AND h."storeId" = $2 ' +
          'ORDER BY h."checkedAt" DESC, h.id DESC LIMIT 1',
        [tenantId, storeId],
      );
      return rows.length ? mapRow(rows[0], HEALTH_CHECK_COLS) : null;
    });
  }

  // ── Packet13f: DistributionService reads ─────────────────────

  /** getAvailability inputs. Product select-only (status/
   * isActive/categoryId + productCategories); stores select
   * id/kind/name only — never settings/secrets. */
  async availabilityInputs(
    tenantId: string,
    productId: string,
  ): Promise<{
    product: Row | null;
    stores: Row[];
    assignments: Row[];
    rules: Row[];
    categories: Row[];
  }> {
    return this.read(tenantId, async (tx) => {
      const products = await tx.query(
        'SELECT p.id, p.status, p."isActive", p."categoryId" ' +
          'FROM "Product" p WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1',
        [tenantId, productId],
      );
      if (!products.length) {
        return { product: null, stores: [], assignments: [], rules: [], categories: [] };
      }
      const productCategories = await tx.query(
        'SELECT pc."categoryId" FROM "ProductCategory" pc ' +
          'WHERE pc.tenant_id = $1 AND pc."productId" = $2',
        [tenantId, productId],
      );
      const stores = await tx.query(
        'SELECT s.id, s.kind::text AS kind, s.name FROM "Store" s ' +
          'WHERE s.tenant_id = $1 ORDER BY s."createdAt" ASC, s.id ASC',
        [tenantId],
      );
      const assignments = await tx.query(
        'SELECT a."storeId", a.available FROM "ProductStoreAssignment" a ' +
          'WHERE a.tenant_id = $1 AND a."productId" = $2',
        [tenantId, productId],
      );
      const rules = stores.length
        ? await tx.query(
            `SELECT ${colList('r', AVAILABILITY_RULE_COLS)} ` +
              'FROM "StoreAvailabilityRule" r ' +
              'WHERE r.tenant_id = $1 AND r."storeId" = ANY($2::text[])',
            [tenantId, stores.map((s) => s.id as string)],
          )
        : [];
      const categories = await tx.query(
        'SELECT c.id, c."parentId" FROM "Category" c WHERE c.tenant_id = $1',
        [tenantId],
      );
      const p = products[0];
      return {
        product: {
          id: p.id,
          status: p.status,
          isActive: p.isActive,
          categoryId: p.categoryId ?? null,
          productCategories: productCategories.map((r) => ({
            categoryId: r.categoryId,
          })),
        },
        stores: stores.map((r) => ({ id: r.id, kind: r.kind, name: r.name })),
        assignments: assignments.map((r) => ({
          storeId: r.storeId,
          available: r.available,
        })),
        rules: rules.map((r) => mapRow(r, AVAILABILITY_RULE_COLS)),
        categories: categories.map((r) => ({
          id: r.id,
          parentId: r.parentId ?? null,
        })),
      };
    });
  }

  /** listRules inputs: optional store kind gate (id/kind only),
   * rules (createdAt asc), category id/name/slug/parentId. */
  async availabilityRulesInputs(
    tenantId: string,
    storeId: string | undefined,
  ): Promise<{ storeKind: string | null; rules: Row[]; categories: Row[] }> {
    return this.read(tenantId, async (tx) => {
      let storeKind: string | null = null;
      if (storeId) {
        const stores = await tx.query(
          'SELECT s.kind::text AS kind FROM "Store" s ' +
            'WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1',
          [tenantId, storeId],
        );
        if (!stores.length) return { storeKind: null, rules: [], categories: [] };
        storeKind = stores[0].kind as string;
        if (storeKind === 'NATIVE') {
          return { storeKind, rules: [], categories: [] };
        }
      }
      const params: unknown[] = [tenantId];
      let where = 'r.tenant_id = $1';
      if (storeId) {
        params.push(storeId);
        where += ` AND r."storeId" = $${params.length}`;
      }
      const rules = await tx.query(
        `SELECT ${colList('r', AVAILABILITY_RULE_COLS)} ` +
          `FROM "StoreAvailabilityRule" r WHERE ${where} ` +
          'ORDER BY r."createdAt" ASC, r.id ASC',
        params,
      );
      const categories = await tx.query(
        'SELECT c.id, c.name, c.slug, c."parentId" FROM "Category" c ' +
          'WHERE c.tenant_id = $1',
        [tenantId],
      );
      return {
        storeKind,
        rules: rules.map((r) => mapRow(r, AVAILABILITY_RULE_COLS)),
        categories: categories.map((r) => ({
          id: r.id,
          name: r.name,
          slug: r.slug,
          parentId: r.parentId ?? null,
        })),
      };
    });
  }

  // ── Packet13f: WebhookFailuresService.listFailures ───────────

  async webhookFailuresPage(
    tenantId: string,
    storeId: string,
    status: string | undefined,
    skip: number,
    take: number,
  ): Promise<{ data: Row[]; total: number }> {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId, storeId];
      let where = 'f.tenant_id = $1 AND f."storeId" = $2';
      if (status) {
        params.push(status);
        where += ` AND f.status = $${params.length}`;
      }
      const countRows = await tx.query(
        `SELECT count(*)::int AS total FROM "StoreWebhookFailure" f WHERE ${where}`,
        params,
      );
      const rows = await tx.query(
        `SELECT ${colList('f', WEBHOOK_FAILURE_COLS)} ` +
          `FROM "StoreWebhookFailure" f WHERE ${where} ` +
          'ORDER BY f."lastSeenAt" DESC, f.id DESC ' +
          `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, take, skip],
      );
      return {
        data: rows.map((r) => mapRow(r, WEBHOOK_FAILURE_COLS)),
        total: countRows[0].total as number,
      };
    });
  }

  // ── Packet13f: StoreWebhookHealthService.getHealth ───────────

  /** All getHealth inputs in one read-only tx. Store select-only
   * (name/kind/status/healthState/lastHealthCheckAt). Date
   * bounds bound as ISO text, naive-UTC comparison exactly as
   * Prisma's DateTime filter on TIMESTAMP(3). */
  async webhookHealthInputs(
    tenantId: string,
    storeId: string,
    oneHourAgo: Date,
    oneDayAgo: Date,
    issueCodes: readonly string[],
  ): Promise<{
    store: Row | null;
    deliveriesLastHour: number;
    deliveriesLast24h: number;
    lastDelivery: Row | null;
    runsLastHour: Row[];
    lastRun: Row | null;
    openIssues: Row[];
    intakeFailures24h: number;
    lastIntakeFailure: Row | null;
  }> {
    return this.read(tenantId, async (tx) => {
      const stores = await tx.query(
        'SELECT s.name, s.kind::text AS kind, s.status::text AS status, ' +
          's."healthState"::text AS "healthState", ' +
          `(s."lastHealthCheckAt" AT TIME ZONE 'UTC') AS "lastHealthCheckAt" ` +
          'FROM "Store" s WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1',
        [tenantId, storeId],
      );
      const empty = {
        store: null,
        deliveriesLastHour: 0,
        deliveriesLast24h: 0,
        lastDelivery: null,
        runsLastHour: [],
        lastRun: null,
        openIssues: [],
        intakeFailures24h: 0,
        lastIntakeFailure: null,
      };
      if (!stores.length) return empty;
      const bound = (d: Date) => d.toISOString();
      const deliveryCount = async (since: Date) => {
        const rows = await tx.query(
          'SELECT count(*)::int AS total FROM "StoreWebhookDelivery" d ' +
            'WHERE d.tenant_id = $1 AND d."storeId" = $2 ' +
            `AND d."firstSeenAt" >= ($3::timestamptz AT TIME ZONE 'UTC')`,
          [tenantId, storeId, bound(since)],
        );
        return rows[0].total as number;
      };
      const deliveriesLastHour = await deliveryCount(oneHourAgo);
      const deliveriesLast24h = await deliveryCount(oneDayAgo);
      const lastDeliveryRows = await tx.query(
        'SELECT ' +
          `(d."firstSeenAt" AT TIME ZONE 'UTC') AS "firstSeenAt", d.topic ` +
          'FROM "StoreWebhookDelivery" d ' +
          'WHERE d.tenant_id = $1 AND d."storeId" = $2 ' +
          'ORDER BY d."firstSeenAt" DESC, d.id DESC LIMIT 1',
        [tenantId, storeId],
      );
      const runsLastHour = await tx.query(
        'SELECT r."createdCount", r."updatedCount", r."skippedCount", ' +
          'r."failedCount" FROM "SyncRun" r ' +
          'WHERE r.tenant_id = $1 AND r."storeId" = $2 ' +
          `AND r.scope = 'ORDER_INGEST' ` +
          `AND r."startedAt" >= ($3::timestamptz AT TIME ZONE 'UTC')`,
        [tenantId, storeId, bound(oneHourAgo)],
      );
      const lastRunRows = await tx.query(
        'SELECT r.id, r.status::text AS status, ' +
          `(r."startedAt" AT TIME ZONE 'UTC') AS "startedAt", ` +
          `(r."finishedAt" AT TIME ZONE 'UTC') AS "finishedAt", ` +
          'r."failedCount" FROM "SyncRun" r ' +
          'WHERE r.tenant_id = $1 AND r."storeId" = $2 ' +
          `AND r.scope = 'ORDER_INGEST' ` +
          'ORDER BY r."startedAt" DESC, r.id DESC LIMIT 1',
        [tenantId, storeId],
      );
      const openIssues = await tx.query(
        'SELECT x.code, x.message, x.occurrences, ' +
          `(x."lastSeenAt" AT TIME ZONE 'UTC') AS "lastSeenAt" ` +
          'FROM "StoreSyncIssue" x ' +
          'WHERE x.tenant_id = $1 AND x."storeId" = $2 ' +
          `AND x.status = 'OPEN' AND (x.code = ANY($3::text[]) ` +
          `OR x.code LIKE 'WEBHOOK%' ESCAPE '\\') ` +
          'ORDER BY x."lastSeenAt" DESC, x.id DESC LIMIT 5',
        [tenantId, storeId, [...issueCodes]],
      );
      const intakeCountRows = await tx.query(
        'SELECT count(*)::int AS total FROM "StoreWebhookFailure" f ' +
          'WHERE f.tenant_id = $1 AND f."storeId" = $2 ' +
          `AND f.status = 'OPEN' ` +
          `AND f."lastSeenAt" >= ($3::timestamptz AT TIME ZONE 'UTC')`,
        [tenantId, storeId, bound(oneDayAgo)],
      );
      const lastIntakeRows = await tx.query(
        'SELECT ' +
          `(f."lastSeenAt" AT TIME ZONE 'UTC') AS "lastSeenAt", f.reason ` +
          'FROM "StoreWebhookFailure" f ' +
          'WHERE f.tenant_id = $1 AND f."storeId" = $2 ' +
          `AND f.status = 'OPEN' ` +
          'ORDER BY f."lastSeenAt" DESC, f.id DESC LIMIT 1',
        [tenantId, storeId],
      );
      const st = stores[0];
      return {
        store: {
          name: st.name,
          kind: st.kind,
          status: st.status,
          healthState: st.healthState,
          lastHealthCheckAt:
            st.lastHealthCheckAt == null ? null : toDate(st.lastHealthCheckAt),
        },
        deliveriesLastHour,
        deliveriesLast24h,
        lastDelivery: lastDeliveryRows.length
          ? {
              firstSeenAt: toDate(lastDeliveryRows[0].firstSeenAt),
              topic: lastDeliveryRows[0].topic ?? null,
            }
          : null,
        runsLastHour: runsLastHour.map((r) => ({
          createdCount: r.createdCount,
          updatedCount: r.updatedCount,
          skippedCount: r.skippedCount,
          failedCount: r.failedCount,
        })),
        lastRun: lastRunRows.length
          ? {
              id: lastRunRows[0].id,
              status: lastRunRows[0].status,
              startedAt: toDate(lastRunRows[0].startedAt),
              finishedAt:
                lastRunRows[0].finishedAt == null
                  ? null
                  : toDate(lastRunRows[0].finishedAt),
              failedCount: lastRunRows[0].failedCount,
            }
          : null,
        openIssues: openIssues.map((r) => ({
          code: r.code,
          message: r.message,
          occurrences: r.occurrences,
          lastSeenAt: toDate(r.lastSeenAt),
        })),
        intakeFailures24h: intakeCountRows[0].total as number,
        lastIntakeFailure: lastIntakeRows.length
          ? {
              lastSeenAt: toDate(lastIntakeRows[0].lastSeenAt),
              reason: lastIntakeRows[0].reason,
            }
          : null,
      };
    });
  }

  // ── Packet15: StoresService.withAggregates ──────────────────

  /** List/detail aggregates in one read-only tx, exact Prisma
   * shapes: orders groupBy ({storeId,_count}), assignment /
   * mapping {storeId,productId} (take 10000 each), runs
   * (startedAt desc, take ids*14), OPEN issues (lastSeenAt
   * desc, take 500 — same window as GET /sync/issues). */
  async storeListAggregates(
    tenantId: string,
    ids: string[],
    start: Date,
  ): Promise<{
    orders: Row[];
    assignments: Row[];
    mappings: Row[];
    runs: Row[];
    issues: Row[];
  }> {
    return this.read(tenantId, async (tx) => {
      const orders = await tx.query(
        'SELECT o."storeId", count(*)::int AS "_count" FROM "Order" o ' +
          'WHERE o.tenant_id = $1 AND o."storeId" = ANY($2::text[]) ' +
          `AND o."createdAt" >= ($3::timestamptz AT TIME ZONE 'UTC') ` +
          'GROUP BY o."storeId"',
        [tenantId, ids, start.toISOString()],
      );
      const assignments = await tx.query(
        'SELECT a."storeId", a."productId" ' +
          'FROM "ProductStoreAssignment" a ' +
          'WHERE a.tenant_id = $1 AND a."storeId" = ANY($2::text[]) ' +
          'AND a.available = true ORDER BY a.id ASC LIMIT 10000',
        [tenantId, ids],
      );
      const mappings = await tx.query(
        'SELECT m."storeId", m."productId" ' +
          'FROM "StoreProductMapping" m ' +
          'WHERE m.tenant_id = $1 AND m."storeId" = ANY($2::text[]) ' +
          'ORDER BY m.id ASC LIMIT 10000',
        [tenantId, ids],
      );
      const runs = await tx.query(
        'SELECT r."storeId", r.status::text AS status, ' +
          `(r."startedAt" AT TIME ZONE 'UTC') AS "startedAt", ` +
          `(r."finishedAt" AT TIME ZONE 'UTC') AS "finishedAt" ` +
          'FROM "SyncRun" r ' +
          'WHERE r.tenant_id = $1 AND r."storeId" = ANY($2::text[]) ' +
          'ORDER BY r."startedAt" DESC, r.id DESC LIMIT $3',
        [tenantId, ids, ids.length * 14],
      );
      const issues = await tx.query(
        'SELECT x."storeId", x.code, x.message, x."productId", ' +
          'x.field, x.status::text AS status FROM "StoreSyncIssue" x ' +
          'WHERE x.tenant_id = $1 AND x."storeId" = ANY($2::text[]) ' +
          `AND x.status = 'OPEN' ` +
          'ORDER BY x."lastSeenAt" DESC, x.id DESC LIMIT 500',
        [tenantId, ids],
      );
      return {
        orders: orders.map((r) => ({
          storeId: r.storeId,
          _count: r._count as number,
        })),
        assignments: assignments.map((r) => ({
          storeId: r.storeId,
          productId: r.productId,
        })),
        mappings: mappings.map((r) => ({
          storeId: r.storeId,
          productId: r.productId,
        })),
        runs: runs.map((r) => ({
          storeId: r.storeId,
          status: r.status,
          startedAt: toDate(r.startedAt),
          finishedAt: r.finishedAt == null ? null : toDate(r.finishedAt),
        })),
        issues: issues.map((r) => ({
          storeId: r.storeId,
          code: r.code,
          message: r.message,
          productId: r.productId ?? null,
          field: r.field ?? null,
          status: r.status,
        })),
      };
    });
  }

  // ── Packet15: DistributionService.ruleMatchedProductIds ─────

  /** Fail-soft inputs, mirroring the Prisma early exits:
   * storeKind null (missing) / 'NATIVE' / no rules all return
   * empty downstream. Candidates = globally active products
   * with NO assignment row for this store (Prisma
   * storeAssignments.none), oldest first, bounded take;
   * productCategories parent-first for the candidate ids. */
  async ruleMatchedInputs(
    tenantId: string,
    storeId: string,
    candidateTake: number,
  ): Promise<{
    storeKind: string | null;
    rules: Row[];
    categories: Row[];
    candidates: Row[];
  }> {
    return this.read(tenantId, async (tx) => {
      const stores = await tx.query(
        'SELECT s.kind::text AS kind FROM "Store" s ' +
          'WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1',
        [tenantId, storeId],
      );
      if (!stores.length || stores[0].kind === 'NATIVE') {
        return {
          storeKind: stores.length ? (stores[0].kind as string) : null,
          rules: [],
          categories: [],
          candidates: [],
        };
      }
      const rules = await tx.query(
        `SELECT ${colList('r', AVAILABILITY_RULE_COLS)} ` +
          'FROM "StoreAvailabilityRule" r ' +
          'WHERE r.tenant_id = $1 AND r."storeId" = $2',
        [tenantId, storeId],
      );
      if (!rules.length) {
        return {
          storeKind: stores[0].kind as string,
          rules: [],
          categories: [],
          candidates: [],
        };
      }
      const categories = await tx.query(
        'SELECT c.id, c."parentId" FROM "Category" c WHERE c.tenant_id = $1',
        [tenantId],
      );
      const candidates = await tx.query(
        'SELECT p.id, p."categoryId" FROM "Product" p ' +
          'WHERE p.tenant_id = $1 AND p.status = $3 ' +
          'AND p."isActive" = true AND NOT EXISTS (' +
          'SELECT 1 FROM "ProductStoreAssignment" a ' +
          'WHERE a.tenant_id = $1 AND a."storeId" = $2 ' +
          'AND a."productId" = p.id) ' +
          'ORDER BY p."createdAt" ASC, p.id ASC LIMIT $4',
        [tenantId, storeId, 'active', candidateTake],
      );
      const productCategories = candidates.length
        ? await tx.query(
            'SELECT pc."productId", pc."categoryId" ' +
              'FROM "ProductCategory" pc ' +
              'WHERE pc.tenant_id = $1 ' +
              'AND pc."productId" = ANY($2::text[])',
            [tenantId, candidates.map((c) => c.id as string)],
          )
        : [];
      const catsByProduct = new Map<string, Row[]>();
      for (const pc of productCategories) {
        const arr = catsByProduct.get(pc.productId as string) ?? [];
        arr.push({ categoryId: pc.categoryId });
        catsByProduct.set(pc.productId as string, arr);
      }
      return {
        storeKind: stores[0].kind as string,
        rules: rules.map((r) => mapRow(r, AVAILABILITY_RULE_COLS)),
        categories: categories.map((r) => ({
          id: r.id,
          parentId: r.parentId ?? null,
        })),
        candidates: candidates.map((r) => ({
          id: r.id,
          categoryId: r.categoryId ?? null,
          productCategories: catsByProduct.get(r.id as string) ?? [],
        })),
      };
    });
  }

  // ── Packet15: StoreProductImportService read cluster ────────

  /** imageStatus/importSummary batch select (metadata+storeId
   * only); null when absent, exactly as Prisma findUnique. */
  async importBatchMeta(
    tenantId: string,
    batchRunId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT r.metadata, r."storeId" FROM "SyncRun" r ' +
          'WHERE r.tenant_id = $1 AND r.id = $2 LIMIT 1',
        [tenantId, batchRunId],
      );
      return rows.length
        ? {
            metadata: rows[0].metadata ?? null,
            storeId: rows[0].storeId ?? null,
          }
        : null;
    });
  }

  /** reasonCounts/imageStatus: child-run ids (parentRunId,
   * startedAt asc) + exact count-by-reason over batch+children
   * (NULL reason collapses to '', as SyncRunService maps it). */
  async importReasonRows(
    tenantId: string,
    batchRunId: string,
  ): Promise<Array<{ reason: string; count: number }>> {
    return this.read(tenantId, async (tx) => {
      const children = await tx.query(
        'SELECT r.id FROM "SyncRun" r ' +
          'WHERE r.tenant_id = $1 AND r."parentRunId" = $2 ' +
          'ORDER BY r."startedAt" ASC, r.id ASC',
        [tenantId, batchRunId],
      );
      const runIds = [batchRunId, ...children.map((c) => c.id as string)];
      const rows = await tx.query(
        'SELECT i.reason, count(*)::int AS count ' +
          'FROM "SyncRunItem" i ' +
          'WHERE i.tenant_id = $1 AND i."runId" = ANY($2::text[]) ' +
          'GROUP BY i.reason ORDER BY i.reason ASC NULLS FIRST',
        [tenantId, runIds],
      );
      return rows.map((r) => ({
        reason: (r.reason as string | null) ?? '',
        count: r.count as number,
      }));
    });
  }

  /** listSkips rows (skippedAt desc, take 200), select-only. */
  async importSkips(tenantId: string, storeId: string): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT k."externalId", k.note, k."skippedBy", ' +
          `(k."skippedAt" AT TIME ZONE 'UTC') AS "skippedAt" ` +
          'FROM "StoreProductImportSkip" k ' +
          'WHERE k.tenant_id = $1 AND k."storeId" = $2 ' +
          'ORDER BY k."skippedAt" DESC, k.id DESC LIMIT 200',
        [tenantId, storeId],
      );
      return rows.map((r) => ({
        externalId: r.externalId,
        note: r.note ?? null,
        skippedBy: r.skippedBy ?? null,
        skippedAt: toDate(r.skippedAt),
      }));
    });
  }
}
