import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet27-D — stores sync exactly-once owning closure
 * (proposed key 'stores.sync-exactly-once', flag OFF;
 * registry + env companions are coordinator-owned, NOT edited
 * here — the ClosureKey cast goes away at integration, same
 * pattern as packet19a 'stores.writes').
 *
 * Why this cluster, why whole: packet19a converted the SAFE
 * stores writes and pinned the sync exactly-once bookkeeping
 * on Prisma. That residue is three single-purpose ledgers
 * whose every leg is one autocommit statement today (no
 * caller Prisma tx spans them), so each method converts as
 * its own whole withTenant tx without splitting anything:
 * - SyncRunService lifecycle: begin / recordItems /
 *   recordAttempt / finish / cancel + the decision reads
 *   countAttempts / countItemsByReason / childRuns (8 sites).
 *   The platform sync-report (reportSync) and repeated-
 *   failure email already fire AFTER the write commits
 *   (void / best-effort in the service) — unchanged, no
 *   external call enters a tx.
 * - WebhookFailuresService delivery-keyed record/resolve:
 *   recordByDeliveryKey (5 Prisma sites: findUnique +
 *   update/create + P2002-netted updateMany + findUnique),
 *   resolveReplay (mapping check + conditional updateMany,
 *   2 sites), resolveByDeliveryKey (1), replay pre-read (1).
 *   Replay's enqueue stays post-read external exactly as
 *   today; begin/finish around it convert with the run
 *   lifecycle above, so a replay never splits pools.
 * - SyncRetryService attempt ledger: retryByIds /
 *   retryAllEligible eligibility reads, ignoreAttempt
 *   (read+update), executeRetry pre-read + SUCCESS mark
 *   (6 sites). Enqueue/product-sync external legs stay
 *   outside any tx, exactly as today; runs.begin /
 *   recordAttempt inside enqueueForAttempts convert with
 *   the lifecycle, so retry bookkeeping is one pool.
 *
 * Exactly-once hardening (pinned divergences, flag-ON only):
 * - recordByDeliveryKey becomes ONE atomic
 *   INSERT ... ON CONFLICT ("deliveryKey") DO UPDATE
 *   (occurrences+1, re-OPEN, topic/payload refresh only
 *   when supplied) instead of find-then-write + P2002 net:
 *   concurrent same-delivery failures serialise on the
 *   unique index, exactly one row, occurrences exact.
 *   deliveryKey is GLOBAL-unique (not tenant-scoped — same
 *   hazard class as the packet24 coupon lock), so the
 *   DO UPDATE carries `WHERE tenant_id = $1`: a cross-tenant
 *   key collision returns no row and surfaces coded P2002
 *   instead of bumping another tenant's failure row.
 * - resolveReplay folds mapping-exists + conditional
 *   OPEN->RESOLVED into ONE tx (Prisma: two autocommits;
 *   a mapping deleted between them could still resolve).
 * - ignoreAttempt folds read+append-update into one tx
 *   with FOR UPDATE (Prisma: read-then-update race could
 *   lose a concurrent note/status flip).
 * - Every statement carries explicit tenant_id = $1 on top
 *   of RLS (defence in depth); cross-tenant ids read as
 *   missing / P2025, never as another tenant's row.
 * - Deterministic tiebreakers added where Prisma order was
 *   unspecified (eligible attempts createdAt+id, childRuns
 *   startedAt+id, reason groups by reason).
 *
 * Context-less callers stay Prisma even flag-ON: webhook
 * intake can record a delivery failure before tenant
 * resolution (UNKNOWN_STORE class), and there is no tenant
 * to scope a withTenant write to — the day-bucket precedent
 * (packet19a). The selector therefore returns null with no
 * tenant context instead of throwing; enabled-but-unwired
 * (no DatabaseService) still throws, never silent fallback.
 *
 * NOT in this closure (still pinned, see packet27-D census):
 * product/stock/category sync + mappings, order ingest/
 * push/reconcile, import, webhook delivery dedupe
 * (StoreWebhookDelivery), bridge companion leads, and every
 * credential/token column — none is selected or written here.
 *
 * SQL-first: parameterized pure SQL on tx.query ($1
 * placeholders, Rust-shareable), TIMESTAMP(3) read
 * AT TIME ZONE 'UTC' / written (now() AT TIME ZONE 'UTC')
 * (Prisma wall-time-as-UTC), @updatedAt bumped on every
 * update exactly as Prisma does, JSONB binds as text
 * ::jsonb, ids app-generated. Error parity: 23505 -> P2002,
 * 23503 -> P2003, missing/other-tenant update -> P2025.
 * Golden: src/stores/__tests__/
 * packet27d-stores-sync-exactly-once.golden.spec.ts (DEC-22).
 */

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

type Row = Record<string, unknown>;
type Tx = Pick<TenantTx, 'query'>;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowMapped(err: unknown, table: string): never {
  const code = (err as { code?: string })?.code;
  if (code === 'P2025' || code === 'P2002') throw err;
  if (code === '23505') {
    throw codedError('P2002', `Unique constraint failed (${table})`, err);
  }
  if (code === '23503') {
    throw codedError('P2003', `Foreign key constraint failed (${table})`, err);
  }
  throw err;
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

type ColKind = 'plain' | 'date';
type ColSpec = readonly [string, string, ColKind?];
const dateCol = (field: string): ColSpec => [
  field,
  `({a}."${field}" AT TIME ZONE 'UTC')`,
  'date',
];
const enumCol = (field: string): ColSpec => [field, `{a}."${field}"::text`];
const plainCol = (field: string): ColSpec => [field, `{a}."${field}"`];
const TENANT: ColSpec = ['tenantId', '{a}.tenant_id'];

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

/** StoreWebhookFailure scalars (payload = sanitized allowlist). */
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

export interface BeginSyncRunInput {
  scope: string;
  triggerType: string;
  storeId?: string;
  initiatedById?: string;
  windowDays?: number;
  wideningReason?: string;
  correlationId: string;
  parentRunId?: string;
  metadata?: Record<string, unknown>;
}

export interface SyncRunItemRowInput {
  storeId?: string;
  productId?: string;
  objectType: string;
  externalObjectId?: string;
  status: string;
  reason?: string;
  field?: string;
  auditLevel?: string;
  durationMs?: number;
  errorCategory?: string;
}

export interface SyncAttemptInput {
  runId?: string;
  storeId?: string;
  objectType: string;
  objectKey: string;
  productId?: string;
  field?: string;
  attemptNo?: number;
  status: string;
  errorCategory?: string;
  errorMessage?: string;
  nextRetryAt?: Date;
}

export interface DeliveryFailureInput {
  storeId?: string | null;
  deliveryKey: string;
  topic?: string | null;
  reason: string;
  payload?: Record<string, unknown> | null;
}

// Coordinator registers 'stores.sync-exactly-once' + env
// companions at packet27 integration (not touched here).
const SYNC_EXACTLY_ONCE_KEY = 'stores.sync-exactly-once' as ClosureKey;

export function storesSyncExactlyOnce(
  flags: ClosureFlagsService | undefined,
  repository: StoresSyncExactlyOnceDrizzleRepository | undefined,
): { repository: StoresSyncExactlyOnceDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less intake/worker legs stay Prisma (see header):
  // no tenant exists to scope a withTenant write to.
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(SYNC_EXACTLY_ONCE_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "stores.sync-exactly-once" is enabled but ' +
        'DatabaseService is not wired into StoresModule; refusing ' +
        'to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class StoresSyncExactlyOnceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private write<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, WRITE_OPTIONS);
  }
  private read<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, READ_OPTIONS);
  }

  // ── SyncRunService lifecycle ─────────────────────────────────

  /** begin(): one RUNNING run row (correlation resolved by caller). */
  async beginSyncRun(tenantId: string, opts: BeginSyncRunInput): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `INSERT INTO "SyncRun" AS r ` +
            `(tenant_id, id, scope, status, "triggerType", "storeId", ` +
            `"initiatedById", "windowDays", "wideningReason", ` +
            `"correlationId", "parentRunId", metadata, "startedAt", ` +
            `"createdAt") VALUES ($1, $2, $3, 'RUNNING', $4, $5, $6, ` +
            `$7, $8, $9, $10, $11::jsonb, ${NOW_UTC}, ${NOW_UTC}) ` +
            `RETURNING ${colList('r', SYNC_RUN_COLS)}`,
          [
            tenantId,
            randomUUID(),
            opts.scope,
            opts.triggerType,
            opts.storeId ?? null,
            opts.initiatedById ?? null,
            opts.windowDays ?? null,
            opts.wideningReason ?? null,
            opts.correlationId,
            opts.parentRunId ?? null,
            opts.metadata ? JSON.stringify(opts.metadata) : null,
          ],
        );
        return mapRow(rows[0], SYNC_RUN_COLS);
      } catch (err) {
        rethrowMapped(err, 'SyncRun');
      }
    });
  }

  /** recordItems(): ONE multi-row insert, input order preserved. */
  async recordSyncRunItems(
    tenantId: string,
    runId: string,
    items: SyncRunItemRowInput[],
  ): Promise<void> {
    if (items.length === 0) return;
    return this.write(tenantId, async (tx) => {
      const params: unknown[] = [];
      const tuples = items.map((item) => {
        const base = params.length;
        params.push(
          tenantId,
          randomUUID(),
          runId,
          item.storeId ?? null,
          item.productId ?? null,
          item.objectType,
          item.externalObjectId ?? null,
          item.status,
          item.reason ?? null,
          item.field ?? null,
          item.auditLevel ?? null,
          item.durationMs ?? null,
          item.errorCategory ?? null,
        );
        const ph = Array.from({ length: 13 }, (_, i) => `$${base + i + 1}`);
        return `(${ph.join(', ')}, ${NOW_UTC}, ${NOW_UTC})`;
      });
      try {
        await tx.query(
          `INSERT INTO "SyncRunItem" AS i ` +
            `(tenant_id, id, "runId", "storeId", "productId", ` +
            `"objectType", "externalObjectId", status, reason, field, ` +
            `"auditLevel", "durationMs", "errorCategory", "createdAt", ` +
            `"updatedAt") VALUES ${tuples.join(', ')} RETURNING i.id`,
          params,
        );
      } catch (err) {
        rethrowMapped(err, 'SyncRunItem');
      }
    });
  }

  /** recordAttempt(): one attempt-history row. */
  async recordSyncAttempt(
    tenantId: string,
    attempt: SyncAttemptInput,
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      try {
        await tx.query(
          `INSERT INTO "SyncAttempt" AS a ` +
            `(tenant_id, id, "runId", "storeId", "objectType", ` +
            `"objectKey", "productId", field, "attemptNo", status, ` +
            `"errorCategory", "errorMessage", "nextRetryAt", ` +
            `"createdAt") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ` +
            `$9, $10, $11, $12, ` +
            `($13::timestamptz AT TIME ZONE 'UTC'), ${NOW_UTC}) ` +
            `RETURNING a.id`,
          [
            tenantId,
            randomUUID(),
            attempt.runId ?? null,
            attempt.storeId ?? null,
            attempt.objectType,
            attempt.objectKey,
            attempt.productId ?? null,
            attempt.field ?? null,
            attempt.attemptNo ?? 1,
            attempt.status,
            attempt.errorCategory ?? null,
            attempt.errorMessage ?? null,
            attempt.nextRetryAt ? attempt.nextRetryAt.toISOString() : null,
          ],
        );
      } catch (err) {
        rethrowMapped(err, 'SyncAttempt');
      }
    });
  }

  /** finish(): conditional-by-id terminal counts (status computed by caller). */
  async finishSyncRun(
    tenantId: string,
    runId: string,
    status: string,
    counts: {
      createdCount: number;
      updatedCount: number;
      skippedCount: number;
      failedCount: number;
      totalCount: number;
    },
  ): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `UPDATE "SyncRun" AS r SET status = $3, ` +
            `"createdCount" = $4, "updatedCount" = $5, ` +
            `"skippedCount" = $6, "failedCount" = $7, ` +
            `"totalCount" = $8, "finishedAt" = ${NOW_UTC} ` +
            `WHERE r.tenant_id = $1 AND r.id = $2 ` +
            `RETURNING ${colList('r', SYNC_RUN_COLS)}`,
          [
            tenantId,
            runId,
            status,
            counts.createdCount,
            counts.updatedCount,
            counts.skippedCount,
            counts.failedCount,
            counts.totalCount,
          ],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (SyncRun)');
        }
        return mapRow(rows[0], SYNC_RUN_COLS);
      } catch (err) {
        rethrowMapped(err, 'SyncRun');
      }
    });
  }

  /** cancel(): RUNNING-or-any -> CANCELLED, exactly as Prisma update. */
  async cancelSyncRun(tenantId: string, runId: string): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `UPDATE "SyncRun" AS r SET status = 'CANCELLED', ` +
            `"finishedAt" = ${NOW_UTC} ` +
            `WHERE r.tenant_id = $1 AND r.id = $2 ` +
            `RETURNING ${colList('r', SYNC_RUN_COLS)}`,
          [tenantId, runId],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (SyncRun)');
        }
        return mapRow(rows[0], SYNC_RUN_COLS);
      } catch (err) {
        rethrowMapped(err, 'SyncRun');
      }
    });
  }

  async countSyncAttempts(
    tenantId: string,
    storeId: string,
    objectKey: string,
  ): Promise<number> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT count(*)::int AS n FROM "SyncAttempt" AS a ` +
          `WHERE a.tenant_id = $1 AND a."storeId" = $2 ` +
          `AND a."objectKey" = $3`,
        [tenantId, storeId, objectKey],
      );
      return rows[0].n as number;
    });
  }

  /** countItemsByReason(): exact groupBy over run + child run ids. */
  async countSyncItemsByReason(
    tenantId: string,
    runIds: string[],
  ): Promise<Array<{ reason: string; count: number }>> {
    if (runIds.length === 0) return [];
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT i.reason AS reason, count(*)::int AS n ` +
          `FROM "SyncRunItem" AS i ` +
          `WHERE i.tenant_id = $1 AND i."runId" = ANY($2::text[]) ` +
          `GROUP BY i.reason ORDER BY i.reason ASC NULLS FIRST`,
        [tenantId, runIds],
      );
      return rows.map((r) => ({
        reason: (r.reason as string | null) ?? '',
        count: r.n as number,
      }));
    });
  }

  async childSyncRuns(tenantId: string, batchRunId: string): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${colList('r', SYNC_RUN_COLS)} FROM "SyncRun" AS r ` +
          `WHERE r.tenant_id = $1 AND r."parentRunId" = $2 ` +
          `ORDER BY r."startedAt" ASC, r.id ASC`,
        [tenantId, batchRunId],
      );
      return rows.map((r) => mapRow(r, SYNC_RUN_COLS));
    });
  }

  // ── WebhookFailuresService delivery-keyed exactly-once ───────

  /**
   * recordByDeliveryKey(): ONE atomic upsert on the global
   * deliveryKey unique. Existing row (same tenant): occurrences
   * +1, re-OPEN, resolvedAt cleared, topic/payload refreshed
   * only when supplied (Prisma refresh() parity). Cross-tenant
   * collision: DO UPDATE tenant guard returns no row -> P2002.
   */
  async recordFailureByDeliveryKey(
    tenantId: string,
    input: DeliveryFailureInput,
  ): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `INSERT INTO "StoreWebhookFailure" AS f ` +
            `(tenant_id, id, "storeId", "deliveryKey", topic, reason, ` +
            `status, payload, occurrences, "firstSeenAt", ` +
            `"lastSeenAt") VALUES ($1, $2, $3, $4, $5, $6, 'OPEN', ` +
            `$7::jsonb, 1, ${NOW_UTC}, ${NOW_UTC}) ` +
            `ON CONFLICT ("deliveryKey") DO UPDATE SET ` +
            `occurrences = f.occurrences + 1, ` +
            `status = 'OPEN', "resolvedAt" = NULL, ` +
            `topic = CASE WHEN $8::boolean THEN EXCLUDED.topic ` +
            `ELSE f.topic END, ` +
            `payload = CASE WHEN $9::boolean THEN EXCLUDED.payload ` +
            `ELSE f.payload END, ` +
            `"lastSeenAt" = ${NOW_UTC} ` +
            `WHERE f.tenant_id = $1 ` +
            `RETURNING ${colList('f', WEBHOOK_FAILURE_COLS)}`,
          [
            tenantId,
            randomUUID(),
            input.storeId ?? null,
            input.deliveryKey,
            input.topic ?? null,
            input.reason,
            input.payload ? JSON.stringify(input.payload) : null,
            Boolean(input.topic),
            Boolean(input.payload),
          ],
        );
        if (rows.length === 0) {
          throw codedError(
            'P2002',
            'Unique constraint failed (StoreWebhookFailure deliveryKey ' +
              'owned by another tenant)',
          );
        }
        return mapRow(rows[0], WEBHOOK_FAILURE_COLS);
      } catch (err) {
        rethrowMapped(err, 'StoreWebhookFailure');
      }
    });
  }

  /**
   * resolveReplay(): mapping-exists + conditional OPEN->RESOLVED
   * in ONE tx. False when no mapping or row no longer OPEN.
   */
  async resolveReplayFailure(
    tenantId: string,
    failureId: string,
    storeId: string,
    externalOrderId: string,
  ): Promise<boolean> {
    return this.write(tenantId, async (tx) => {
      try {
        const mapping = await tx.query(
          `SELECT m.id FROM "StoreOrderMapping" AS m ` +
            `WHERE m.tenant_id = $1 AND m."storeId" = $2 ` +
            `AND m."externalOrderId" = $3 LIMIT 1`,
          [tenantId, storeId, externalOrderId],
        );
        if (mapping.length === 0) return false;
        const rows = await tx.query(
          `UPDATE "StoreWebhookFailure" AS f SET status = 'RESOLVED', ` +
            `"resolvedAt" = ${NOW_UTC}, "lastSeenAt" = ${NOW_UTC} ` +
            `WHERE f.tenant_id = $1 AND f.id = $2 AND f.status = 'OPEN' ` +
            `RETURNING f.id`,
          [tenantId, failureId],
        );
        return rows.length > 0;
      } catch (err) {
        rethrowMapped(err, 'StoreWebhookFailure');
      }
    });
  }

  /** resolveByDeliveryKey(): conditional OPEN->RESOLVED by key. */
  async resolveFailuresByDeliveryKey(
    tenantId: string,
    deliveryKey: string,
  ): Promise<number> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `UPDATE "StoreWebhookFailure" AS f SET status = 'RESOLVED', ` +
            `"resolvedAt" = ${NOW_UTC}, "lastSeenAt" = ${NOW_UTC} ` +
            `WHERE f.tenant_id = $1 AND f."deliveryKey" = $2 ` +
            `AND f.status = 'OPEN' RETURNING f.id`,
          [tenantId, deliveryKey],
        );
        return rows.length;
      } catch (err) {
        rethrowMapped(err, 'StoreWebhookFailure');
      }
    });
  }

  /** replay() pre-read: full failure row or null (tenant-scoped). */
  async webhookFailureById(
    tenantId: string,
    failureId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${colList('f', WEBHOOK_FAILURE_COLS)} ` +
          `FROM "StoreWebhookFailure" AS f ` +
          `WHERE f.tenant_id = $1 AND f.id = $2 LIMIT 1`,
        [tenantId, failureId],
      );
      return rows.length ? mapRow(rows[0], WEBHOOK_FAILURE_COLS) : null;
    });
  }

  // ── SyncRetryService attempt ledger ──────────────────────────

  async syncAttemptsByIds(tenantId: string, ids: string[]): Promise<Row[]> {
    if (ids.length === 0) return [];
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${colList('a', SYNC_ATTEMPT_COLS)} ` +
          `FROM "SyncAttempt" AS a ` +
          `WHERE a.tenant_id = $1 AND a.id = ANY($2::text[]) ` +
          `ORDER BY a."createdAt" ASC, a.id ASC`,
        [tenantId, ids],
      );
      return rows.map((r) => mapRow(r, SYNC_ATTEMPT_COLS));
    });
  }

  /** retryAllEligible sweep read: PENDING/FAILED, oldest first, 500 cap. */
  async eligibleSyncAttempts(
    tenantId: string,
    storeId?: string,
  ): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      let storeClause = '';
      if (storeId) {
        params.push(storeId);
        storeClause = `AND a."storeId" = $${params.length} `;
      }
      const rows = await tx.query(
        `SELECT ${colList('a', SYNC_ATTEMPT_COLS)} ` +
          `FROM "SyncAttempt" AS a ` +
          `WHERE a.tenant_id = $1 ${storeClause}` +
          `AND a.status IN ('PENDING', 'FAILED') ` +
          `ORDER BY a."createdAt" ASC, a.id ASC LIMIT 500`,
        params,
      );
      return rows.map((r) => mapRow(r, SYNC_ATTEMPT_COLS));
    });
  }

  async syncAttemptById(
    tenantId: string,
    attemptId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${colList('a', SYNC_ATTEMPT_COLS)} ` +
          `FROM "SyncAttempt" AS a ` +
          `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
        [tenantId, attemptId],
      );
      return rows.length ? mapRow(rows[0], SYNC_ATTEMPT_COLS) : null;
    });
  }

  /**
   * ignoreAttempt(): FOR UPDATE read + SKIPPED append-note in
   * ONE tx; null when the attempt does not exist (service
   * parity). Note wording/truncation computed by caller from
   * the locked row via the callback-free two-step below: the
   * suffix is appended in SQL with the same 1500/2000 caps.
   */
  async ignoreSyncAttempt(
    tenantId: string,
    attemptId: string,
    note?: string,
  ): Promise<Row | null> {
    const suffix = note
      ? ` | ignored by operator: ${note}`
      : ' | ignored by operator';
    return this.write(tenantId, async (tx) => {
      try {
        const current = await tx.query(
          `SELECT a.id FROM "SyncAttempt" AS a ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1 FOR UPDATE`,
          [tenantId, attemptId],
        );
        if (current.length === 0) return null;
        const rows = await tx.query(
          `UPDATE "SyncAttempt" AS a SET status = 'SKIPPED', ` +
            `"errorMessage" = left(left(coalesce(a."errorMessage", ''), ` +
            `1500) || $3, 2000) ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 ` +
            `RETURNING ${colList('a', SYNC_ATTEMPT_COLS)}`,
          [tenantId, attemptId, suffix],
        );
        return rows.length ? mapRow(rows[0], SYNC_ATTEMPT_COLS) : null;
      } catch (err) {
        rethrowMapped(err, 'SyncAttempt');
      }
    });
  }

  /** executeRetry SUCCESS mark (caller best-effort catches). */
  async markSyncAttemptRetriedOk(
    tenantId: string,
    attemptId: string,
    runId: string,
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `UPDATE "SyncAttempt" AS a SET status = 'SUCCESS', ` +
            `"errorMessage" = $3 ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 RETURNING a.id`,
          [tenantId, attemptId, `retried ok (run ${runId})`],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (SyncAttempt)');
        }
      } catch (err) {
        rethrowMapped(err, 'SyncAttempt');
      }
    });
  }
}
