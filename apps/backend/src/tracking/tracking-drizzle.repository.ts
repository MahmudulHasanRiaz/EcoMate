import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { mergeContext, type ContextInput, type StoredIdentifiers } from './context-merge';
import type { DatabaseService } from '../database/database.service';
import type { MonitoringDateRange } from './dto/monitoring.dto';

/**
 * Drizzle read path for tracking (packet9 batch A, dual-path
 * flag-off, checkout-leads pattern). Covers ONLY the pure
 * monitoring/ops reads — the largest safe cluster in the module:
 * MonitoringService aggregates (volume, funnel, retry histogram,
 * top failures, freshness, dedup-key usage, relay health counts,
 * mirror capture, runtime dispatcher count, EMQ proxy, quality
 * counts, identity coverage), DlqService dead count, and the
 * monitoring controller's per-event timeline. Watchdog/health-score
 * ride this closure through those methods. All result shaping
 * (funnel zero-fill, percentiles, ratios, coverage rows) stays in
 * the services on BOTH paths; this repository returns only the
 * raw aggregate rows/counts the Prisma calls returned.
 *
 * Packet11-B extension (+25 sites, same 'tracking.reads'
 * closure, flag OFF): purchase-reconciliation reads (8: two
 * non-secret SystemSetting key lists, order count + unbounded
 * order scan with status-name join — no Decimal/money column
 * selected — purchase snapshots, dedup/replay event counts,
 * purchase dispatch rows; Prisma's unescaped LIKE 'purchase_%'
 * wildcard quirk preserved verbatim for equivalence), replay
 * reads (9: listDead, recoverable scan, replay() pre-reads —
 * none in a tx; the DEAD status guard race is unchanged, the
 * reset write stays Prisma), order-source-policy config reads
 * (2, fixed non-secret keys only), identity profile lookups
 * (4, exact Prisma selects; hashing/shaping stays in service),
 * context getByCtxId (1, full scalar shape), reconciler
 * due-pending audit count (1, no write depends on it).
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma pinned:
 * - TrackingSettingsService.get: secret-bearing, hot dispatch +
 *   public-config path, catch-and-env-fallback semantics; its own
 *   closure decision. Relay health therefore still reads the
 *   enabled setting via Prisma on both paths (no tx is split —
 *   the setting read was never in a tx with the counts).
 * - Capture/dispatcher/outbox-relay/retention/deletion/
 *   eligibility-gate order read/ensureForCustomer tx reads:
 *   writes, claim/lease semantics, exactly-once guards, PII
 *   erasure, or tx spans with order creation. Their internal
 *   reads stay Prisma too — a write closure must never split
 *   across pools. No money/stock writes anywhere in this batch.
 *   Reconciler claim-safety cross-check reads likewise stay
 *   Prisma; only its audit-only count converted.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle
 * query builder: Boss's SQL-first principle (DECISIONS.md,
 * PLAN-v3 §1.5) — $1-placeholder SQL is the shared truth a future
 * Rust/SQLx service reuses verbatim, and it gives exact control
 * over the shape traps here: tenant_id (UUID) -> tenantId alias,
 * TIMESTAMP(3) without time zone (range bounds bind as UTC wall
 * time text cast ::timestamp, activity-logs pattern, and emitted
 * dates use AT TIME ZONE 'UTC' to reproduce Prisma's
 * wall-time-as-UTC reading on any host TZ), JSONB path filters
 * (Prisma `path + not: DbNull` = `#>` IS NOT NULL — a JSON 'null'
 * at the path still counts, exactly as Prisma counts it; missing
 * path = SQL NULL, excluded), and count(*) bigint pinned via
 * ::text + Number() (exact to 2^53, far beyond tracking volume).
 * Table names are the Prisma model names verbatim (no @@map on
 * any tracking model — verified against prisma/schema.prisma;
 * the packet8 "UserProfile"->"User" lesson).
 *
 * Order stabilisations inside previously-unspecified Prisma
 * order (groupBy/findMany without orderBy): volume/funnel/
 * quality status rows by key ASC, top-failure count ties by
 * errorMsg ASC, timeline event ties by id ASC. Retry histogram
 * was already sorted in JS on both paths.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation) AND
 * every query carries an explicit tenant_id = $1 predicate. The
 * Prisma path predicates tenantId nowhere here and relies on RLS
 * alone; the explicit predicate can only narrow to the same
 * tenant. tenantId must come from requireTenantId() (validated
 * request context), never from request input.
 *
 * Failure contract: errors surface to the caller. There is no
 * silent fallback to Prisma on a Drizzle error — flipping the
 * 'tracking.reads' closure flag off is the rollback. Selection
 * lives in the services/controller via ClosureFlagsService; this
 * repository is flag-agnostic.
 */

export interface GroupCountRow {
  key: string;
  count: number;
}

export interface RetryHistogramRawRow {
  attemptCount: number;
  count: number;
}

export interface TopFailureRawRow {
  errorMsg: string | null;
  count: number;
}

export interface FreshnessRawRow {
  createdAt: Date;
  dispatchedAt: Date | null;
}

export interface DedupKeyUsageCounts {
  eventIdCount: number;
  externalIdCount: number;
  fbpCount: number;
  fbcCount: number;
}

export interface RelayHealthCounts {
  pendingCount: number;
  oldestPendingNextAttemptAt: Date | null;
  claimedCount: number;
}

export interface MirrorCaptureCounts {
  browserOrigin: number;
  total: number;
}

export interface EmqCounts {
  qualityFlagged: number;
  windowedDispatches: number;
}

export interface QualityCounts {
  statusRows: GroupCountRow[];
  retriedRows: number;
  windowedDispatches: number;
  replayed: number;
  dedupedCaptures: number;
  capturedSnapshots: number;
}

export interface IdentityCoverageCounts {
  email: number;
  phone: number;
  firstName: number;
  lastName: number;
  city: number;
  state: number;
  zip: number;
  country: number;
  ip: number;
  userAgent: number;
  snapshotBase: number;
  contextBase: number;
}

/** TrackingDispatchEvent scalars in Prisma model order (timeline). */
export interface TrackingDispatchEventRow {
  tenantId: string;
  id: string;
  snapshotId: string;
  eventId: string;
  orderId: string | null;
  ctxId: string | null;
  provider: string | null;
  queueJobId: string | null;
  fromStatus: string | null;
  toStatus: string;
  attempt: number | null;
  message: string | null;
  createdAt: Date;
}

export interface TimelineResult {
  eventType: string | null;
  status: string | null;
  events: TrackingDispatchEventRow[];
}

/* ---- Packet11-B row shapes (exact Prisma selects) ---- */

export interface SettingRow { key: string; value: string }

export interface PurchaseOrderRow {
  id: string; displayId: string;
  // Audit P1: Confirmed/Delivered-in-window flags computed in SQL
  // from the timeline JSON; the timeline itself never returns.
  enteredConfirmed: boolean; enteredDelivered: boolean;
  source: string | null; salesChannel: string | null;
  sourcePlatform: string | null; sourceType: string | null;
  posSessionId: string | null; idempotencyKey: string | null;
  salesChannelType: string | null; marketingChannel: string | null;
  storeId: string | null; showroomId: string | null;
  status: { name: string };
}

export interface PurchaseSnapshotRow {
  id: string; eventId: string; orderId: string | null;
  payload: Prisma.JsonValue; createdAt: Date;
}

export interface PurchaseDispatchRow {
  provider: string; destinationId: string; status: string;
  orderId: string | null;
}

export interface TrackingContextRow {
  tenantId: string; id: string; ctxId: string; externalId: string;
  ip: string | null; userAgent: string | null; url: string | null;
  referrer: string | null; identifiers: Prisma.JsonValue;
  firstSeenAt: Date; lastSeenAt: Date; createdAt: Date; updatedAt: Date;
}

export interface TrackingSnapshotRow {
  tenantId: string; id: string; eventId: string; eventType: string;
  orderId: string | null; ctxId: string | null; eventTime: bigint;
  actionSource: string | null; schemaVersion: number;
  payload: Prisma.JsonValue; createdAt: Date;
}

export interface TrackingOutboxRow {
  tenantId: string; id: string; snapshotId: string;
  configSnapshot: Prisma.JsonValue; status: string; attemptCount: number;
  nextAttemptAt: Date; priority: number; lockedAt: Date | null;
  lockedBy: string | null; lastError: string | null; createdAt: Date;
  publishedAt: Date | null; dispatchedAt: Date | null;
}

export interface TrackingReplayArchiveRow {
  tenantId: string; id: string; snapshotId: string; eventId: string;
  eventType: string; eventTime: bigint; archivedPayload: Prisma.JsonValue;
  configSnapshot: Prisma.JsonValue; versions: Prisma.JsonValue; archivedAt: Date;
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
function codedError(code: string, message: string): Error {
  const e = new Error(message) as Error & { code: string }; e.code = code; return e;
}
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') throw codedError('P2002', 'Unique constraint failed (Tracking)');
  if (code === '23503') throw codedError('P2003', 'Foreign key constraint failed (Tracking)');
  throw err;
}
export interface BatchResult { count: number; nextCursor?: string; done: boolean }


/**
 * UTC wall-time text for a TIMESTAMP(3) bound: Prisma writes/reads
 * these columns as wall-time-as-UTC, so the bound must compare
 * wall to wall regardless of host/session TZ. Invalid dates throw
 * RangeError from toISOString, as on the Prisma path.
 */
function wallTime(date: Date): string {
  return date.toISOString().replace('Z', '');
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

function toCount(value: unknown): number {
  return Number(value ?? 0);
}

/** Map one raw tx.query row to the exact Prisma TrackingDispatchEvent shape. */
export function mapTrackingDispatchEventRow(
  row: Record<string, unknown>,
): TrackingDispatchEventRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    snapshotId: row.snapshotId as string,
    eventId: row.eventId as string,
    orderId: row.orderId as string | null,
    ctxId: row.ctxId as string | null,
    provider: row.provider as string | null,
    queueJobId: row.queueJobId as string | null,
    fromStatus: row.fromStatus as string | null,
    toStatus: row.toStatus as string,
    attempt: row.attempt as number | null,
    message: row.message as string | null,
    createdAt: toDate(row.createdAt),
  };
}

export class TrackingDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Snapshot volume by eventType over the window (1 Prisma site). */
  async volumeByEventType(
    tenantId: string,
    range: MonitoringDateRange,
  ): Promise<GroupCountRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT "eventType" AS key, count(*)::text AS count ` +
            `FROM "TrackingSnapshot" ` +
            `WHERE tenant_id = $1 AND "createdAt" >= $2::timestamp ` +
            `AND "createdAt" <= $3::timestamp ` +
            `GROUP BY "eventType" ORDER BY "eventType" ASC`,
          [tenantId, wallTime(range.from), wallTime(range.to)],
        );
        return rows.map((row) => ({
          key: row.key as string,
          count: toCount(row.count),
        }));
      },
      READ_OPTIONS,
    );
  }

  /** Per-provider dispatch status counts over the window (1 site). */
  async dispatchFunnelCounts(
    tenantId: string,
    provider: string,
    range: MonitoringDateRange,
  ): Promise<GroupCountRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT status AS key, count(*)::text AS count ` +
            `FROM "TrackingDispatch" ` +
            `WHERE tenant_id = $1 AND provider = $2 ` +
            `AND "createdAt" >= $3::timestamp AND "createdAt" <= $4::timestamp ` +
            `GROUP BY status ORDER BY status ASC`,
          [tenantId, provider, wallTime(range.from), wallTime(range.to)],
        );
        return rows.map((row) => ({
          key: row.key as string,
          count: toCount(row.count),
        }));
      },
      READ_OPTIONS,
    );
  }

  /** Retry attempt distribution, attemptCount > 0 (1 site). */
  async retryHistogram(
    tenantId: string,
    range?: MonitoringDateRange,
  ): Promise<RetryHistogramRawRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        let window = '';
        if (range) {
          params.push(wallTime(range.from), wallTime(range.to));
          window =
            ` AND "createdAt" >= $2::timestamp AND "createdAt" <= $3::timestamp`;
        }
        const rows = await tx.query(
          `SELECT "attemptCount", count(*)::text AS count ` +
            `FROM "TrackingDispatch" ` +
            `WHERE tenant_id = $1 AND "attemptCount" > 0${window} ` +
            `GROUP BY "attemptCount" ORDER BY "attemptCount" ASC`,
          params,
        );
        return rows.map((row) => ({
          attemptCount: row.attemptCount as number,
          count: toCount(row.count),
        }));
      },
      READ_OPTIONS,
    );
  }

  /** Most common terminal failure messages (1 site). */
  async topFailures(
    tenantId: string,
    limit: number,
    range?: MonitoringDateRange,
  ): Promise<TopFailureRawRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        let window = '';
        if (range) {
          params.push(wallTime(range.from), wallTime(range.to));
          window =
            ` AND "createdAt" >= $2::timestamp AND "createdAt" <= $3::timestamp`;
        }
        params.push(limit);
        const rows = await tx.query(
          `SELECT "errorMsg", count(*)::text AS count ` +
            `FROM "TrackingDispatch" ` +
            `WHERE tenant_id = $1 AND "errorMsg" IS NOT NULL ` +
            `AND status IN ('FAILED', 'DEAD')${window} ` +
            `GROUP BY "errorMsg" ` +
            `ORDER BY count(*) DESC, "errorMsg" ASC LIMIT $${params.length}`,
          params,
        );
        return rows.map((row) => ({
          errorMsg: row.errorMsg as string | null,
          count: toCount(row.count),
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * Capture->dispatch latency inputs (1 site). Unbounded findMany
   * on the Prisma path; kept unbounded here for exact equivalence
   * (window is capped at the controller). Percentile shaping
   * stays in the service.
   */
  async freshnessRows(
    tenantId: string,
    range: MonitoringDateRange,
  ): Promise<FreshnessRawRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `("dispatchedAt" AT TIME ZONE 'UTC') AS "dispatchedAt" ` +
            `FROM "TrackingOutbox" ` +
            `WHERE tenant_id = $1 AND "dispatchedAt" IS NOT NULL ` +
            `AND "createdAt" >= $2::timestamp AND "createdAt" <= $3::timestamp`,
          [tenantId, wallTime(range.from), wallTime(range.to)],
        );
        return rows.map((row) => ({
          createdAt: toDate(row.createdAt),
          dispatchedAt:
            row.dispatchedAt === null || row.dispatchedAt === undefined
              ? null
              : toDate(row.dispatchedAt),
        }));
      },
      READ_OPTIONS,
    );
  }

  /** Dedup-key usage counts incl. JSONB identifier paths (4 sites). */
  async dedupKeyUsageCounts(
    tenantId: string,
    range: MonitoringDateRange,
  ): Promise<DedupKeyUsageCounts> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params = [tenantId, wallTime(range.from), wallTime(range.to)];
        const window =
          `tenant_id = $1 AND "createdAt" >= $2::timestamp ` +
          `AND "createdAt" <= $3::timestamp`;
        const count = async (sql: string): Promise<number> => {
          const rows = await tx.query(sql, params);
          return toCount(rows[0]?.count);
        };
        // One read-only tx snapshot for all four counts (Prisma
        // runs four pooled queries; one snapshot can only be more
        // consistent). Sequential awaits: one tx = one connection.
        const eventIdCount = await count(
          `SELECT count(*)::text AS count FROM "TrackingSnapshot" WHERE ${window}`,
        );
        const externalIdCount = await count(
          `SELECT count(*)::text AS count FROM "TrackingContext" WHERE ${window}`,
        );
        const fbpCount = await count(
          `SELECT count(*)::text AS count FROM "TrackingContext" ` +
            `WHERE ${window} AND identifiers #> '{meta,fbp,value}' IS NOT NULL`,
        );
        const fbcCount = await count(
          `SELECT count(*)::text AS count FROM "TrackingContext" ` +
            `WHERE ${window} AND identifiers #> '{meta,fbc,value}' IS NOT NULL`,
        );
        return { eventIdCount, externalIdCount, fbpCount, fbcCount };
      },
      READ_OPTIONS,
    );
  }

  /** Relay backlog counts; enabled-setting read stays Prisma (3 sites). */
  async relayHealthCounts(tenantId: string): Promise<RelayHealthCounts> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const pending = await tx.query(
          `SELECT count(*)::text AS count FROM "TrackingOutbox" ` +
            `WHERE tenant_id = $1 AND status = 'PENDING'`,
          [tenantId],
        );
        const oldest = await tx.query(
          `SELECT ("nextAttemptAt" AT TIME ZONE 'UTC') AS "nextAttemptAt" ` +
            `FROM "TrackingOutbox" ` +
            `WHERE tenant_id = $1 AND status = 'PENDING' ` +
            `ORDER BY "nextAttemptAt" ASC LIMIT 1`,
          [tenantId],
        );
        const claimed = await tx.query(
          `SELECT count(*)::text AS count FROM "TrackingOutbox" ` +
            `WHERE tenant_id = $1 AND status = 'CLAIMED'`,
          [tenantId],
        );
        return {
          pendingCount: toCount(pending[0]?.count),
          oldestPendingNextAttemptAt:
            oldest.length === 0 ? null : toDate(oldest[0].nextAttemptAt),
          claimedCount: toCount(claimed[0]?.count),
        };
      },
      READ_OPTIONS,
    );
  }

  /** Browser-mirror capture counts, JSONB source path (2 sites). */
  async mirrorCaptureCounts(
    tenantId: string,
    range: MonitoringDateRange,
  ): Promise<MirrorCaptureCounts> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params = [tenantId, wallTime(range.from), wallTime(range.to)];
        const window =
          `tenant_id = $1 AND "createdAt" >= $2::timestamp ` +
          `AND "createdAt" <= $3::timestamp`;
        const browser = await tx.query(
          `SELECT count(*)::text AS count FROM "TrackingOutbox" ` +
            `WHERE ${window} ` +
            `AND "configSnapshot" #> '{source}' = '"browser"'::jsonb`,
          params,
        );
        const total = await tx.query(
          `SELECT count(*)::text AS count FROM "TrackingOutbox" WHERE ${window}`,
          params,
        );
        return {
          browserOrigin: toCount(browser[0]?.count),
          total: toCount(total[0]?.count),
        };
      },
      READ_OPTIONS,
    );
  }

  /** Dispatch rows currently SENDING (runtime health, 1 site). */
  async sendingCount(tenantId: string): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT count(*)::text AS count FROM "TrackingDispatch" ` +
            `WHERE tenant_id = $1 AND status = 'SENDING'`,
          [tenantId],
        );
        return toCount(rows[0]?.count);
      },
      READ_OPTIONS,
    );
  }

  /**
   * EMQ proxy counts (2 sites). Message prefix uses literal
   * starts_with() instead of Prisma's LIKE-based startsWith, so
   * the prefix can never wildcard-match (media precedent; the
   * fixed prefix contains no LIKE metacharacters today, so this
   * is belt-and-braces, not a behaviour change).
   */
  async emqCounts(
    tenantId: string,
    range: MonitoringDateRange,
  ): Promise<EmqCounts> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params = [tenantId, wallTime(range.from), wallTime(range.to)];
        const window =
          `tenant_id = $1 AND "createdAt" >= $2::timestamp ` +
          `AND "createdAt" <= $3::timestamp`;
        const flagged = await tx.query(
          `SELECT count(*)::text AS count FROM "TrackingDispatchEvent" ` +
            `WHERE ${window} AND starts_with(message, 'match-key quality:')`,
          params,
        );
        const windowed = await tx.query(
          `SELECT count(*)::text AS count FROM "TrackingDispatch" WHERE ${window}`,
          params,
        );
        return {
          qualityFlagged: toCount(flagged[0]?.count),
          windowedDispatches: toCount(windowed[0]?.count),
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Quality-rate counts (6 sites). EMQ + mirror sub-aggregates are
   * separate repository calls from the service, as they are
   * separate Prisma queries today.
   */
  async qualityCounts(
    tenantId: string,
    range: MonitoringDateRange,
  ): Promise<QualityCounts> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params = [tenantId, wallTime(range.from), wallTime(range.to)];
        const window =
          `tenant_id = $1 AND "createdAt" >= $2::timestamp ` +
          `AND "createdAt" <= $3::timestamp`;
        const count = async (sql: string): Promise<number> => {
          const rows = await tx.query(sql, params);
          return toCount(rows[0]?.count);
        };
        const statusRowsRaw = await tx.query(
          `SELECT status AS key, count(*)::text AS count ` +
            `FROM "TrackingDispatch" WHERE ${window} ` +
            `GROUP BY status ORDER BY status ASC`,
          params,
        );
        const retriedRows = await count(
          `SELECT count(*)::text AS count FROM "TrackingDispatch" ` +
            `WHERE ${window} AND "attemptCount" > 0`,
        );
        const windowedDispatches = await count(
          `SELECT count(*)::text AS count FROM "TrackingDispatch" WHERE ${window}`,
        );
        const replayed = await count(
          `SELECT count(*)::text AS count FROM "TrackingDispatchEvent" ` +
            `WHERE ${window} AND message = 'replay'`,
        );
        const dedupedCaptures = await count(
          `SELECT count(*)::text AS count FROM "TrackingDispatchEvent" ` +
            `WHERE ${window} AND message = 'capture dedup'`,
        );
        const capturedSnapshots = await count(
          `SELECT count(*)::text AS count FROM "TrackingSnapshot" WHERE ${window}`,
        );
        return {
          statusRows: statusRowsRaw.map((row) => ({
            key: row.key as string,
            count: toCount(row.count),
          })),
          retriedRows,
          windowedDispatches,
          replayed,
          dedupedCaptures,
          capturedSnapshots,
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Identity/context coverage counts (12 sites): eight JSONB
   * payload paths on snapshots, ip/userAgent non-empty on
   * contexts (Prisma `not: ''` excludes NULLs; `<> ''` does the
   * same), plus both base populations — one tx snapshot instead
   * of Prisma's eleven pooled counts + trailing base count.
   */
  async identityCoverageCounts(
    tenantId: string,
    range: MonitoringDateRange,
  ): Promise<IdentityCoverageCounts> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params = [tenantId, wallTime(range.from), wallTime(range.to)];
        const window =
          `tenant_id = $1 AND "createdAt" >= $2::timestamp ` +
          `AND "createdAt" <= $3::timestamp`;
        const count = async (sql: string): Promise<number> => {
          const rows = await tx.query(sql, params);
          return toCount(rows[0]?.count);
        };
        const payloadPath = (field: string): Promise<number> =>
          count(
            `SELECT count(*)::text AS count FROM "TrackingSnapshot" ` +
              `WHERE ${window} AND payload #> '{customer,${field}}' IS NOT NULL`,
          );
        // field is one of the eight fixed literals below, never input.
        const email = await payloadPath('email');
        const phone = await payloadPath('phone');
        const firstName = await payloadPath('firstName');
        const lastName = await payloadPath('lastName');
        const city = await payloadPath('city');
        const state = await payloadPath('state');
        const zip = await payloadPath('zip');
        const country = await payloadPath('country');
        const ip = await count(
          `SELECT count(*)::text AS count FROM "TrackingContext" ` +
            `WHERE ${window} AND ip <> ''`,
        );
        const userAgent = await count(
          `SELECT count(*)::text AS count FROM "TrackingContext" ` +
            `WHERE ${window} AND "userAgent" <> ''`,
        );
        const snapshotBase = await count(
          `SELECT count(*)::text AS count FROM "TrackingSnapshot" WHERE ${window}`,
        );
        const contextBase = await count(
          `SELECT count(*)::text AS count FROM "TrackingContext" WHERE ${window}`,
        );
        return {
          email,
          phone,
          firstName,
          lastName,
          city,
          state,
          zip,
          country,
          ip,
          userAgent,
          snapshotBase,
          contextBase,
        };
      },
      READ_OPTIONS,
    );
  }

  /** DEAD outbox count for DLQ stats (1 site). */
  async deadCount(tenantId: string): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT count(*)::text AS count FROM "TrackingOutbox" ` +
            `WHERE tenant_id = $1 AND status = 'DEAD'`,
          [tenantId],
        );
        return toCount(rows[0]?.count);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Per-event lifecycle timeline (3 sites): snapshot eventType,
   * dispatch-event rows ascending, current outbox status.
   * Unknown/wrong-tenant eventId = nulls + empty events, exactly
   * the Prisma shape (no 404 on this endpoint today).
   */
  async timeline(
    tenantId: string,
    eventId: string,
  ): Promise<TimelineResult> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const snapshots = await tx.query(
          `SELECT id, "eventType" FROM "TrackingSnapshot" ` +
            `WHERE tenant_id = $1 AND "eventId" = $2 LIMIT 1`,
          [tenantId, eventId],
        );
        const eventRows = await tx.query(
          `SELECT tenant_id AS "tenantId", id, "snapshotId", "eventId", ` +
            `"orderId", "ctxId", provider, "queueJobId", "fromStatus", ` +
            `"toStatus", attempt, message, ` +
            `("createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
            `FROM "TrackingDispatchEvent" ` +
            `WHERE tenant_id = $1 AND "eventId" = $2 ` +
            `ORDER BY "createdAt" ASC, id ASC`,
          [tenantId, eventId],
        );
        let status: string | null = null;
        if (snapshots.length > 0) {
          const outboxes = await tx.query(
            `SELECT status FROM "TrackingOutbox" ` +
              `WHERE tenant_id = $1 AND "snapshotId" = $2 LIMIT 1`,
            [tenantId, snapshots[0].id as string],
          );
          status =
            outboxes.length === 0 ? null : (outboxes[0].status as string);
        }
        return {
          eventType:
            snapshots.length === 0
              ? null
              : (snapshots[0].eventType as string),
          status,
          events: eventRows.map(mapTrackingDispatchEventRow),
        };
      },
      READ_OPTIONS,
    );
  }

  /* ---- Packet11-B: purchase reconciliation (8 sites) ---- */

  /** Non-secret setting rows by fixed key list (1 site per call). */
  async settingsByKeys(
    tenantId: string,
    keys: string[],
  ): Promise<SettingRow[]> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT key, value FROM "SystemSetting" ` +
          `WHERE tenant_id = $1 AND key = ANY($2::text[]) ORDER BY key ASC`,
        [tenantId, keys],
      );
      return rows.map((r) => ({ key: r.key as string, value: r.value as string }));
    }, READ_OPTIONS);
  }

  /** Single non-secret setting value (order-source check, 1 site). */
  async settingByKey(
    tenantId: string,
    key: string,
  ): Promise<SettingRow | null> {
    const rows = await this.settingsByKeys(tenantId, [key]);
    return rows[0] ?? null;
  }

  /** New-order count + unbounded non-trashed order scan (2 sites). */
  async purchaseOrders(
    tenantId: string,
    range: MonitoringDateRange,
    transitionsOnly = false,
  ): Promise<{ newOrders: number; orders: PurchaseOrderRow[] }> {
    return this.database.withTenant(tenantId, async (tx) => {
      const counted = await tx.query(
        `SELECT count(*)::text AS count FROM "Order" ` +
          `WHERE tenant_id = $1 AND "trashedAt" IS NULL ` +
          `AND "createdAt" >= $2::timestamp AND "createdAt" <= $3::timestamp`,
        [tenantId, wallTime(range.from), wallTime(range.to)],
      );
      // Audit P1 unbounded scan: the timeline JSON scan moves into
      // Postgres (jsonb_array_elements + bool_or); only classifier
      // fields + transition flags return. transitionsOnly
      // (validated mode) returns only orders that entered
      // Confirmed/Delivered in the window. Timeline timestamps are
      // app-written ISO; missing/non-ISO entries are ignored.
      const flag = (status: string) =>
        `COALESCE(bool_or(e.entry->>'status' = '${status}' ` +
        `AND e.entry->>'timestamp' ~ '^\\d{4}-\\d{2}-\\d{2}[T ]' ` +
        `AND (e.entry->>'timestamp')::timestamptz >= $2::timestamptz ` +
        `AND (e.entry->>'timestamp')::timestamptz <= $3::timestamptz), false)`;
      const rows = await tx.query(
        `SELECT o.id, o."displayId", o.source::text AS source, ` +
          `o."salesChannel"::text AS "salesChannel", o."sourcePlatform", ` +
          `o."sourceType", o."posSessionId", o."idempotencyKey", ` +
          `o."salesChannelType"::text AS "salesChannelType", ` +
          `o."marketingChannel"::text AS "marketingChannel", ` +
          `o."storeId", o."showroomId", s.name AS "statusName", ` +
          `${flag('Confirmed')} AS "enteredConfirmed", ` +
          `${flag('Delivered')} AS "enteredDelivered" ` +
          `FROM "Order" AS o JOIN "OrderStatus" AS s ` +
          `ON s.id = o."statusId" AND s.tenant_id = $1 ` +
          `LEFT JOIN LATERAL jsonb_array_elements(` +
          `CASE WHEN jsonb_typeof(o.timeline::jsonb) = 'array' ` +
          `THEN o.timeline::jsonb ELSE '[]'::jsonb END) AS e(entry) ON true ` +
          `WHERE o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
          `GROUP BY o.id, s.name ` +
          `HAVING (NOT $4 OR ${flag('Confirmed')} OR ${flag('Delivered')}) ` +
          `ORDER BY o.id ASC`,
        [
          tenantId,
          range.from.toISOString(),
          range.to.toISOString(),
          transitionsOnly,
        ],
      );
      return {
        newOrders: toCount(counted[0]?.count),
        orders: rows.map((r) => ({
          id: r.id as string,
          displayId: r.displayId as string,
          enteredConfirmed: r.enteredConfirmed === true,
          enteredDelivered: r.enteredDelivered === true,
          source: r.source as string | null,
          salesChannel: r.salesChannel as string | null,
          sourcePlatform: r.sourcePlatform as string | null,
          sourceType: r.sourceType as string | null,
          posSessionId: r.posSessionId as string | null,
          idempotencyKey: r.idempotencyKey as string | null,
          salesChannelType: r.salesChannelType as string | null,
          marketingChannel: r.marketingChannel as string | null,
          storeId: r.storeId as string | null,
          showroomId: r.showroomId as string | null,
          status: { name: r.statusName as string },
        })),
      };
    }, READ_OPTIONS);
  }

  /** Purchase snapshots + dedup/replay counts + dispatch rows (4 sites). */
  async purchaseTracking(
    tenantId: string,
    range: MonitoringDateRange,
  ): Promise<{
    snapshots: PurchaseSnapshotRow[];
    dedupedCaptures: number;
    replayedEvents: number;
    dispatchRows: PurchaseDispatchRow[];
  }> {
    return this.database.withTenant(tenantId, async (tx) => {
      const params = [tenantId, wallTime(range.from), wallTime(range.to)];
      const window =
        `tenant_id = $1 AND "createdAt" >= $2::timestamp ` +
        `AND "createdAt" <= $3::timestamp`;
      const snaps = await tx.query(
        `SELECT id, "eventId", "orderId", payload, ` +
          `("createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
          `FROM "TrackingSnapshot" WHERE ${window} AND "eventType" = 'Purchase' ` +
          `ORDER BY id ASC`,
        params,
      );
      const count = async (message: string): Promise<number> => {
        const rows = await tx.query(
          `SELECT count(*)::text AS count FROM "TrackingDispatchEvent" ` +
            `WHERE ${window} AND message = $4`,
          [...params, message],
        );
        return toCount(rows[0]?.count);
      };
      const dedupedCaptures = await count('capture dedup');
      const replayedEvents = await count('replay');
      // Prisma startsWith is unescaped LIKE: 'purchase_%' also matches
      // 'purchaseX...'. Preserved verbatim for dual-path equivalence.
      const dispatches = await tx.query(
        `SELECT provider, "destinationId", status, "orderId" ` +
          `FROM "TrackingDispatch" WHERE ${window} AND "eventId" LIKE 'purchase_%' ` +
          `ORDER BY id ASC`,
        params,
      );
      return {
        snapshots: snaps.map((r) => ({
          id: r.id as string,
          eventId: r.eventId as string,
          orderId: r.orderId as string | null,
          payload: r.payload as Prisma.JsonValue,
          createdAt: toDate(r.createdAt),
        })),
        dedupedCaptures,
        replayedEvents,
        dispatchRows: dispatches.map((r) => ({
          provider: r.provider as string,
          destinationId: r.destinationId as string,
          status: r.status as string,
          orderId: r.orderId as string | null,
        })),
      };
    }, READ_OPTIONS);
  }

  /* ---- Packet11-B: replay reads (9 sites) ---- */

  /** Admin DEAD list inputs (3 sites), createdAt DESC as Prisma. */
  async listDeadReads(tenantId: string, limit: number) {
    return this.database.withTenant(tenantId, async (tx) => {
      const outboxes = await tx.query(
        `SELECT id, "snapshotId", "lastError", ` +
          `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", "attemptCount" ` +
          `FROM "TrackingOutbox" WHERE tenant_id = $1 AND status = 'DEAD' ` +
          `ORDER BY "createdAt" DESC, id DESC LIMIT $2`,
        [tenantId, limit],
      );
      const ids = outboxes.map((r) => r.snapshotId as string);
      const snapshots = ids.length
        ? await tx.query(
            `SELECT id, "eventId", "eventType" FROM "TrackingSnapshot" ` +
              `WHERE tenant_id = $1 AND id = ANY($2::text[])`,
            [tenantId, ids],
          )
        : [];
      const archives = ids.length
        ? await tx.query(
            `SELECT "snapshotId", versions FROM "TrackingReplayArchive" ` +
              `WHERE tenant_id = $1 AND "snapshotId" = ANY($2::text[])`,
            [tenantId, ids],
          )
        : [];
      return {
        outboxes: outboxes.map((r) => ({
          id: r.id as string,
          snapshotId: r.snapshotId as string,
          lastError: r.lastError as string | null,
          createdAt: toDate(r.createdAt),
          attemptCount: r.attemptCount as number,
        })),
        snapshots: snapshots.map((r) => ({
          id: r.id as string,
          eventId: r.eventId as string,
          eventType: r.eventType as string,
        })),
        archives: archives.map((r) => ({
          snapshotId: r.snapshotId as string,
          versions: r.versions,
        })),
      };
    }, READ_OPTIONS);
  }

  /** Bulk-recovery scan inputs (3 sites), oldest-first as Prisma. */
  async recoverableScan(tenantId: string, limit: number) {
    return this.database.withTenant(tenantId, async (tx) => {
      const outboxes = await tx.query(
        `SELECT id, "snapshotId" FROM "TrackingOutbox" ` +
          `WHERE tenant_id = $1 AND status = 'DEAD' ` +
          `ORDER BY "createdAt" ASC, id ASC LIMIT $2`,
        [tenantId, limit],
      );
      const ids = outboxes.map((r) => r.snapshotId as string);
      const snapshots = ids.length
        ? await tx.query(
            `SELECT id, payload FROM "TrackingSnapshot" ` +
              `WHERE tenant_id = $1 AND id = ANY($2::text[])`,
            [tenantId, ids],
          )
        : [];
      const archives = ids.length
        ? await tx.query(
            `SELECT "snapshotId", "archivedPayload" FROM "TrackingReplayArchive" ` +
              `WHERE tenant_id = $1 AND "snapshotId" = ANY($2::text[])`,
            [tenantId, ids],
          )
        : [];
      return {
        outboxes: outboxes.map((r) => ({
          id: r.id as string,
          snapshotId: r.snapshotId as string,
        })),
        snapshots: snapshots.map((r) => ({
          id: r.id as string,
          payload: r.payload as Prisma.JsonValue,
        })),
        archives: archives.map((r) => ({
          snapshotId: r.snapshotId as string,
          archivedPayload: r.archivedPayload,
        })),
      };
    }, READ_OPTIONS);
  }

  /** replay() archive + outbox pre-reads, full shapes (2 sites). */
  async replayArchiveAndOutbox(
    tenantId: string,
    snapshotId: string,
  ): Promise<{
    archive: TrackingReplayArchiveRow | null;
    outbox: TrackingOutboxRow | null;
  }> {
    return this.database.withTenant(tenantId, async (tx) => {
      const archives = await tx.query(
        `SELECT tenant_id AS "tenantId", id, "snapshotId", "eventId", ` +
          `"eventType", "eventTime"::text AS "eventTime", "archivedPayload", ` +
          `"configSnapshot", versions, ` +
          `("archivedAt" AT TIME ZONE 'UTC') AS "archivedAt" ` +
          `FROM "TrackingReplayArchive" ` +
          `WHERE tenant_id = $1 AND "snapshotId" = $2 LIMIT 1`,
        [tenantId, snapshotId],
      );
      const outboxes = await tx.query(
        `SELECT tenant_id AS "tenantId", id, "snapshotId", "configSnapshot", ` +
          `status, "attemptCount", ` +
          `("nextAttemptAt" AT TIME ZONE 'UTC') AS "nextAttemptAt", priority, ` +
          `("lockedAt" AT TIME ZONE 'UTC') AS "lockedAt", "lockedBy", ` +
          `"lastError", ("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
          `("publishedAt" AT TIME ZONE 'UTC') AS "publishedAt", ` +
          `("dispatchedAt" AT TIME ZONE 'UTC') AS "dispatchedAt" ` +
          `FROM "TrackingOutbox" ` +
          `WHERE tenant_id = $1 AND "snapshotId" = $2 LIMIT 1`,
        [tenantId, snapshotId],
      );
      const a = archives[0];
      const o = outboxes[0];
      return {
        archive: a
          ? {
              tenantId: a.tenantId as string, id: a.id as string,
              snapshotId: a.snapshotId as string, eventId: a.eventId as string,
              eventType: a.eventType as string,
              eventTime: BigInt(a.eventTime as string),
              archivedPayload: a.archivedPayload as Prisma.JsonValue,
              configSnapshot: a.configSnapshot as Prisma.JsonValue, versions: a.versions as Prisma.JsonValue,
              archivedAt: toDate(a.archivedAt),
            }
          : null,
        outbox: o
          ? {
              tenantId: o.tenantId as string, id: o.id as string,
              snapshotId: o.snapshotId as string,
              configSnapshot: o.configSnapshot as Prisma.JsonValue, status: o.status as string,
              attemptCount: o.attemptCount as number,
              nextAttemptAt: toDate(o.nextAttemptAt),
              priority: o.priority as number,
              lockedAt: toDateOrNull(o.lockedAt),
              lockedBy: o.lockedBy as string | null,
              lastError: o.lastError as string | null,
              createdAt: toDate(o.createdAt),
              publishedAt: toDateOrNull(o.publishedAt),
              dispatchedAt: toDateOrNull(o.dispatchedAt),
            }
          : null,
      };
    }, READ_OPTIONS);
  }

  /** replay() live-snapshot fallback, full shape (1 site). */
  async replaySnapshot(
    tenantId: string,
    snapshotId: string,
  ): Promise<TrackingSnapshotRow | null> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT tenant_id AS "tenantId", id, "eventId", "eventType", ` +
          `"orderId", "ctxId", "eventTime"::text AS "eventTime", ` +
          `"actionSource", "schemaVersion", payload, ` +
          `("createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
          `FROM "TrackingSnapshot" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, snapshotId],
      );
      const r = rows[0];
      return r
        ? {
            tenantId: r.tenantId as string, id: r.id as string,
            eventId: r.eventId as string, eventType: r.eventType as string,
            orderId: r.orderId as string | null,
            ctxId: r.ctxId as string | null,
            eventTime: BigInt(r.eventTime as string),
            actionSource: r.actionSource as string | null,
            schemaVersion: r.schemaVersion as number, payload: r.payload as Prisma.JsonValue,
            createdAt: toDate(r.createdAt),
          }
        : null;
    }, READ_OPTIONS);
  }

  /* ---- Packet11-B: identity / context / reconciler (6 sites) ---- */

  /** CustomerProfile id by Better Auth user id (1 site). */
  async profileIdByBetterAuthUserId(tenantId: string, betterAuthUserId: string) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id FROM "CustomerProfile" ` +
          `WHERE tenant_id = $1 AND "betterAuthUserId" = $2 LIMIT 1`,
        [tenantId, betterAuthUserId],
      );
      return rows[0] ? { id: rows[0].id as string } : null;
    }, READ_OPTIONS);
  }

  /** CustomerProfile contact select for advanced matching (1 site). */
  async profileContactByBetterAuthUserId(tenantId: string, betterAuthUserId: string) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT email, phone, name FROM "CustomerProfile" ` +
          `WHERE tenant_id = $1 AND "betterAuthUserId" = $2 LIMIT 1`,
        [tenantId, betterAuthUserId],
      );
      const r = rows[0];
      return r
        ? {
            email: r.email as string | null,
            phone: r.phone as string,
            name: r.name as string,
          }
        : null;
    }, READ_OPTIONS);
  }

  /** CustomerProfile raw select for mirror enrichment (1 site). */
  async profileRawByBetterAuthUserId(tenantId: string, betterAuthUserId: string) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id, email, phone, name FROM "CustomerProfile" ` +
          `WHERE tenant_id = $1 AND "betterAuthUserId" = $2 LIMIT 1`,
        [tenantId, betterAuthUserId],
      );
      const r = rows[0];
      return r
        ? {
            id: r.id as string,
            email: r.email as string | null,
            phone: r.phone as string,
            name: r.name as string,
          }
        : null;
    }, READ_OPTIONS);
  }

  /** CustomerProfile Better Auth id by profile id (1 site). */
  async profileBetterAuthUserIdById(tenantId: string, customerId: string) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT "betterAuthUserId" FROM "CustomerProfile" ` +
          `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, customerId],
      );
      return rows[0]
        ? { betterAuthUserId: rows[0].betterAuthUserId as string | null }
        : null;
    }, READ_OPTIONS);
  }

  /** Full TrackingContext row by ctxId (1 site). */
  async contextByCtxId(
    tenantId: string,
    ctxId: string,
  ): Promise<TrackingContextRow | null> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT tenant_id AS "tenantId", id, "ctxId", "externalId", ip, ` +
          `"userAgent", url, referrer, identifiers, ` +
          `("firstSeenAt" AT TIME ZONE 'UTC') AS "firstSeenAt", ` +
          `("lastSeenAt" AT TIME ZONE 'UTC') AS "lastSeenAt", ` +
          `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
          `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
          `FROM "TrackingContext" WHERE tenant_id = $1 AND "ctxId" = $2 LIMIT 1`,
        [tenantId, ctxId],
      );
      const r = rows[0];
      return r
        ? {
            tenantId: r.tenantId as string, id: r.id as string,
            ctxId: r.ctxId as string, externalId: r.externalId as string,
            ip: r.ip as string | null,
            userAgent: r.userAgent as string | null,
            url: r.url as string | null,
            referrer: r.referrer as string | null,
            identifiers: r.identifiers as Prisma.JsonValue,
            firstSeenAt: toDate(r.firstSeenAt),
            lastSeenAt: toDate(r.lastSeenAt),
            createdAt: toDate(r.createdAt), updatedAt: toDate(r.updatedAt),
          }
        : null;
    }, READ_OPTIONS);
  }

  /** Reconciler audit-only due PENDING count (1 site). */
  async duePendingCount(tenantId: string, now: Date): Promise<number> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT count(*)::text AS count FROM "TrackingOutbox" ` +
          `WHERE tenant_id = $1 AND status = 'PENDING' ` +
          `AND "nextAttemptAt" <= $2::timestamp`,
        [tenantId, wallTime(now)],
      );
      return toCount(rows[0]?.count);
    }, READ_OPTIONS);
  }

  // ---- Packet18-E writes ('tracking.writes', flag OFF) ----
  // Safe cluster only: page-view insert, context upsert,
  // deletion (context delete + snapshot anonymize), retention
  // batches. PINNED Prisma test-pinned: capture/dispatcher/
  // outbox-relay/reconciler/replay (exactly-once claim/send,
  // provider external calls, secrets in settings/config),
  // order-source-policy + settings writes (secret-bearing).
  // Each retention/deletion batch is one tx (Prisma batch
  // boundaries preserved; purgeTerminalOutboxes folds its two
  // deletes into the batch tx). Predicate re-checks preserved.

  async insertPageViews(tenantId: string, entries: Array<{url:string;referrer:string|null;source:string|null;userAgent:string;ip:string;sessionId:string|null;timestamp:Date}>): Promise<void> {
    if (!entries.length) return;
    return this.database.withTenant(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      const tuples = entries.map((e) => {
        const base = params.length;
        params.push(randomUUID(), e.url, e.referrer, e.source, e.userAgent, e.ip, e.sessionId, wallTime(e.timestamp));
        return `($1, $${base+1}, $${base+2}, $${base+3}, $${base+4}, $${base+5}, $${base+6}, $${base+7}, $${base+8}::timestamp)`;
      });
      try {
        await tx.query(
          `INSERT INTO "PageView" AS pv (tenant_id, id, url, referrer, source, "userAgent", ip, "sessionId", "timestamp") VALUES ${tuples.join(', ')} RETURNING pv.id`,
          params,
        );
      } catch (err) { rethrowMapped(err); }
    }, WRITE_OPTIONS);
  }

  async upsertContext(tenantId: string, ctxId: string, input: ContextInput, ip: string, userAgent: string): Promise<void> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT tc.identifiers, tc.url, tc.referrer FROM "TrackingContext" tc ` +
          `WHERE tc.tenant_id = $1 AND tc."ctxId" = $2 FOR UPDATE`,
        [tenantId, ctxId],
      );
      const row = rows[0] ?? null;
      const existing = row ? {
        identifiers: (row.identifiers ?? {}) as StoredIdentifiers,
        url: (row.url as string | null) || undefined,
        referrer: (row.referrer as string | null) || undefined,
      } : null;
      const merged = mergeContext(existing, input);
      const freshIp = ip?.trim() ? ip : undefined;
      const freshUa = userAgent?.trim() ? userAgent : undefined;
      const sets = [`identifiers = EXCLUDED.identifiers`, `"lastSeenAt" = ${NOW_UTC}`, `"updatedAt" = ${NOW_UTC}`];
      if (merged.url !== undefined) sets.push(`url = EXCLUDED.url`);
      if (merged.referrer !== undefined) sets.push(`referrer = EXCLUDED.referrer`);
      if (freshIp !== undefined) sets.push(`ip = EXCLUDED.ip`);
      if (freshUa !== undefined) sets.push(`"userAgent" = EXCLUDED."userAgent"`);
      try {
        const out = await tx.query(
          `INSERT INTO "TrackingContext" AS tc (tenant_id, id, "ctxId", "externalId", ip, "userAgent", url, referrer, identifiers, "firstSeenAt", "lastSeenAt", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, ${NOW_UTC}, ${NOW_UTC}, ${NOW_UTC}, ${NOW_UTC}) ` +
            `ON CONFLICT ("ctxId") DO UPDATE SET ${sets.join(', ')} WHERE tc.tenant_id = $1 RETURNING tc.id`,
          [tenantId, randomUUID(), ctxId, randomUUID(), ip, userAgent,
           merged.url ?? null, merged.referrer ?? null, JSON.stringify(merged.identifiers)],
        );
        // Cross-tenant ctxId collision: tenant guard yields 0 rows;
        // Prisma surfaced P2002 (swallowed+warned by service).
        if (!out.length) throw codedError('P2002', 'Unique constraint failed (TrackingContext ctxId)');
      } catch (err) {
        if ((err as { code?: string })?.code === 'P2002') throw err;
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  async deleteContextsByExternalIds(tenantId: string, externalIds: string[]): Promise<{ contextsDeleted: number; ctxIds: string[] }> {
    if (!externalIds.length) return { contextsDeleted: 0, ctxIds: [] };
    return this.database.withTenant(tenantId, async (tx) => {
      const contexts = await tx.query(
        `SELECT tc.id, tc."ctxId" FROM "TrackingContext" tc WHERE tc.tenant_id = $1 AND tc."externalId" = ANY($2::text[])`,
        [tenantId, externalIds],
      );
      if (!contexts.length) return { contextsDeleted: 0, ctxIds: [] };
      const ctxIds = [...new Set(contexts.map((c) => c.ctxId as string))];
      let contextsDeleted = 0;
      for (let i = 0; i < contexts.length; i += 1000) {
        const ids = contexts.slice(i, i + 1000).map((c) => c.id as string);
        const del = await tx.query(
          `DELETE FROM "TrackingContext" AS tc WHERE tc.tenant_id = $1 AND tc.id = ANY($2::text[]) RETURNING tc.id`,
          [tenantId, ids],
        );
        contextsDeleted += del.length;
      }
      return { contextsDeleted, ctxIds };
    }, WRITE_OPTIONS);
  }

  async resolveCustomerDeletion(tenantId: string, customerId: string): Promise<{ orderIds: string[]; orderCtxIds: string[]; externalIds: string[] } | null> {
    return this.database.withTenant(tenantId, async (tx) => {
      const customers = await tx.query(
        `SELECT cp.phone FROM "CustomerProfile" cp WHERE cp.tenant_id = $1 AND cp.id = $2 LIMIT 1`,
        [tenantId, customerId],
      );
      const phone = customers[0]?.phone as string | undefined;
      const orders = phone
        ? await tx.query(
            `SELECT o.id, o."trackingSessionId" FROM "Order" o WHERE o.tenant_id = $1 AND (o."customerId" = $2 OR o."guestPhone" = $3)`,
            [tenantId, customerId, phone])
        : await tx.query(
            `SELECT o.id, o."trackingSessionId" FROM "Order" o WHERE o.tenant_id = $1 AND o."customerId" = $2`,
            [tenantId, customerId]);
      if (!orders.length) return null;
      const orderIds = orders.map((o) => o.id as string);
      const orderCtxIds = [...new Set(orders.map((o) => o.trackingSessionId as string | null).filter((v): v is string => Boolean(v)))];
      const linked = orderCtxIds.length ? await tx.query(
        `SELECT tc."externalId" FROM "TrackingContext" tc WHERE tc.tenant_id = $1 AND tc."ctxId" = ANY($2::text[])`,
        [tenantId, orderCtxIds]) : [];
      return { orderIds, orderCtxIds, externalIds: [...new Set(linked.map((c) => c.externalId as string))] };
    }, WRITE_OPTIONS);
  }

  async anonymizeSnapshotsBatch(tenantId: string, orderIds: string[], ctxIds: string[], cursor: string | undefined, limit: number, strip: (payload: unknown) => Record<string, unknown>): Promise<BatchResult> {
    return this.database.withTenant(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      const conds: string[] = [];
      if (orderIds.length) { params.push(orderIds); conds.push(`ts."orderId" = ANY($${params.length}::text[])`); }
      if (ctxIds.length) { params.push(ctxIds); conds.push(`ts."ctxId" = ANY($${params.length}::text[])`); }
      if (!conds.length) return { count: 0, done: true };
      let cursorCond = '';
      if (cursor) { params.push(cursor); cursorCond = ` AND ts.id > $${params.length}`; }
      params.push(limit);
      const rows = await tx.query(
        `SELECT ts.id, ts.payload FROM "TrackingSnapshot" ts WHERE ts.tenant_id = $1 AND (${conds.join(' OR ')})${cursorCond} ORDER BY ts.id ASC LIMIT $${params.length}`,
        params,
      );
      if (!rows.length) return { count: 0, done: true };
      let count = 0;
      for (const row of rows) {
        if (row.payload == null) continue;
        const upd = await tx.query(
          `UPDATE "TrackingSnapshot" AS ts SET payload = $3::jsonb WHERE ts.tenant_id = $1 AND ts.id = $2 RETURNING ts.id`,
          [tenantId, row.id, JSON.stringify(strip(row.payload))],
        );
        count += upd.length;
      }
      return { count, nextCursor: rows[rows.length - 1].id as string, done: rows.length < limit };
    }, WRITE_OPTIONS);
  }

  private async idBatch(tenantId: string, selectSql: string, selectParams: unknown[], write: (tx: { query: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]> }, ids: string[], rows: Record<string, unknown>[]) => Promise<number>, limit: number): Promise<BatchResult> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(selectSql, selectParams);
      if (!rows.length) return { count: 0, done: true };
      const ids = rows.map((r) => r.id as string);
      const count = await write(tx, ids, rows);
      return { count, nextCursor: ids[ids.length - 1], done: rows.length < limit };
    }, WRITE_OPTIONS);
  }

  async anonymizeContextsBatch(tenantId: string, cutoff: Date, cursor: string | undefined, limit: number): Promise<BatchResult> {
    const params: unknown[] = [tenantId, wallTime(cutoff)];
    let c = ''; if (cursor) { params.push(cursor); c = ` AND tc.id > $${params.length}`; }
    params.push(limit);
    return this.idBatch(tenantId,
      `SELECT tc.id FROM "TrackingContext" tc WHERE tc.tenant_id = $1 AND tc."lastSeenAt" < $2::timestamp AND tc.identifiers <> '{}'::jsonb${c} ORDER BY tc.id ASC LIMIT $${params.length}`,
      params,
      async (tx, ids) => (await tx.query(
        `UPDATE "TrackingContext" AS tc SET identifiers = '{}'::jsonb, ip = NULL, "userAgent" = NULL, url = NULL, referrer = NULL, "lastSeenAt" = ${NOW_UTC}, "updatedAt" = ${NOW_UTC} ` +
        `WHERE tc.tenant_id = $1 AND tc.id = ANY($2::text[]) AND tc."lastSeenAt" < $3::timestamp AND tc.identifiers <> '{}'::jsonb RETURNING tc.id`,
        [tenantId, ids, wallTime(cutoff)])).length,
      limit);
  }

  async nullSnapshotPayloadsBatch(tenantId: string, cutoff: Date, cursor: string | undefined, limit: number): Promise<BatchResult> {
    const params: unknown[] = [tenantId, wallTime(cutoff)];
    let c = ''; if (cursor) { params.push(cursor); c = ` AND ts.id > $${params.length}`; }
    params.push(limit);
    return this.idBatch(tenantId,
      `SELECT ts.id FROM "TrackingSnapshot" ts WHERE ts.tenant_id = $1 AND ts."createdAt" < $2::timestamp AND ts.payload <> 'null'::jsonb${c} ORDER BY ts.id ASC LIMIT $${params.length}`,
      params,
      async (tx, ids) => (await tx.query(
        `UPDATE "TrackingSnapshot" AS ts SET payload = 'null'::jsonb WHERE ts.tenant_id = $1 AND ts.id = ANY($2::text[]) AND ts."createdAt" < $3::timestamp AND ts.payload <> 'null'::jsonb RETURNING ts.id`,
        [tenantId, ids, wallTime(cutoff)])).length,
      limit);
  }

  async purgeTerminalOutboxesBatch(tenantId: string, cutoff: Date, cursor: string | undefined, limit: number): Promise<BatchResult> {
    const params: unknown[] = [tenantId, wallTime(cutoff)];
    let c = ''; if (cursor) { params.push(cursor); c = ` AND tob.id > $${params.length}`; }
    params.push(limit);
    return this.idBatch(tenantId,
      `SELECT tob.id, tob."snapshotId" FROM "TrackingOutbox" tob WHERE tob.tenant_id = $1 AND tob.status IN ('SENT','DEAD') AND tob."dispatchedAt" < $2::timestamp${c} ORDER BY tob.id ASC LIMIT $${params.length}`,
      params,
      async (tx, ids, rows) => {
        const del = await tx.query(
          `DELETE FROM "TrackingOutbox" AS tob WHERE tob.tenant_id = $1 AND tob.id = ANY($2::text[]) AND tob.status IN ('SENT','DEAD') AND tob."dispatchedAt" < $3::timestamp RETURNING tob.id`,
          [tenantId, ids, wallTime(cutoff)]);
        const snapshotIds = [...new Set(rows.map((r) => r.snapshotId as string))];
        await tx.query(
          `DELETE FROM "TrackingDispatchEvent" AS tde WHERE tde.tenant_id = $1 AND tde."snapshotId" = ANY($2::text[]) RETURNING tde.id`,
          [tenantId, snapshotIds]);
        return del.length;
      },
      limit);
  }

  /** Whitelisted 1y/opt-in purges: table+date column fixed by key. */
  async purgeByAgeBatch(tenantId: string, kind: 'dispatch' | 'dispatchEvent' | 'pageView', cutoff: Date, cursor: string | undefined, limit: number): Promise<BatchResult> {
    const table = { dispatch: '"TrackingDispatch"', dispatchEvent: '"TrackingDispatchEvent"', pageView: '"PageView"' }[kind];
    const alias = { dispatch: 'td', dispatchEvent: 'tde', pageView: 'pv' }[kind];
    const col = kind === 'pageView' ? '"timestamp"' : '"createdAt"';
    const params: unknown[] = [tenantId, wallTime(cutoff)];
    let c = ''; if (cursor) { params.push(cursor); c = ` AND ${alias}.id > $${params.length}`; }
    params.push(limit);
    return this.idBatch(tenantId,
      `SELECT ${alias}.id FROM ${table} ${alias} WHERE ${alias}.tenant_id = $1 AND ${alias}.${col} < $2::timestamp${c} ORDER BY ${alias}.id ASC LIMIT $${params.length}`,
      params,
      async (tx, ids) => (await tx.query(
        `DELETE FROM ${table} AS ${alias} WHERE ${alias}.tenant_id = $1 AND ${alias}.id = ANY($2::text[]) AND ${alias}.${col} < $3::timestamp RETURNING ${alias}.id`,
        [tenantId, ids, wallTime(cutoff)])).length,
      limit);
  }

  async archiveSnapshotsBatch(tenantId: string, cutoff: Date, cursor: string | undefined, limit: number,
    build: (snap: Record<string, unknown>, outbox: Record<string, unknown> | undefined, dispatches: Array<Record<string, unknown>>) => Record<string, unknown> | null,
  ): Promise<{ archived: number; purged: number; nextCursor?: string; done: boolean }> {
    return this.database.withTenant(tenantId, async (tx) => {
      const params: unknown[] = [tenantId, wallTime(cutoff)];
      let c = ''; if (cursor) { params.push(cursor); c = ` AND ts.id > $${params.length}`; }
      params.push(limit);
      const idRows = await tx.query(
        `SELECT ts.id FROM "TrackingSnapshot" ts WHERE ts.tenant_id = $1 AND ts."createdAt" < $2::timestamp${c} ORDER BY ts.id ASC LIMIT $${params.length}`,
        params);
      if (!idRows.length) return { archived: 0, purged: 0, done: true };
      const batchIds = idRows.map((r) => r.id as string);
      const existing = await tx.query(
        `SELECT tra."snapshotId" FROM "TrackingReplayArchive" tra WHERE tra.tenant_id = $1 AND tra."snapshotId" = ANY($2::text[])`,
        [tenantId, batchIds]);
      const existingSet = new Set(existing.map((a) => a.snapshotId as string));
      const unarchivedIds = batchIds.filter((id) => !existingSet.has(id));
      let archived = 0;
      if (unarchivedIds.length) {
        const snapshots = await tx.query(
          `SELECT ts.id, ts."eventId", ts."eventType", ts."eventTime"::text AS "eventTime", ts.payload FROM "TrackingSnapshot" ts WHERE ts.tenant_id = $1 AND ts.id = ANY($2::text[])`,
          [tenantId, unarchivedIds]);
        const outboxes = await tx.query(
          `SELECT tob."snapshotId", tob.status, tob."configSnapshot" FROM "TrackingOutbox" tob WHERE tob.tenant_id = $1 AND tob."snapshotId" = ANY($2::text[])`,
          [tenantId, unarchivedIds]);
        const dispatches = await tx.query(
          `SELECT td."snapshotId", td.provider, td."adapterVersion", td."providerApiVersion" FROM "TrackingDispatch" td WHERE td.tenant_id = $1 AND td."snapshotId" = ANY($2::text[])`,
          [tenantId, unarchivedIds]);
        const outboxBy = new Map(outboxes.map((o) => [o.snapshotId as string, o]));
        const dispBy = new Map<string, Array<Record<string, unknown>>>();
        for (const d of dispatches) { const l = dispBy.get(d.snapshotId as string) ?? []; l.push(d); dispBy.set(d.snapshotId as string, l); }
        const archiveRows: Array<Record<string, unknown>> = [];
        for (const snap of snapshots) {
          const row = build(snap, outboxBy.get(snap.id as string), dispBy.get(snap.id as string) ?? []);
          if (row) archiveRows.push(row);
        }
        archived = archiveRows.length;
        if (archiveRows.length) {
          const aparams: unknown[] = [tenantId];
          const tuples = archiveRows.map((r) => {
            const b = aparams.length;
            aparams.push(randomUUID(), r.snapshotId, r.eventId, r.eventType, String(r.eventTime),
              r.archivedPayload === null ? 'null' : JSON.stringify(r.archivedPayload),
              JSON.stringify(r.configSnapshot ?? {}), JSON.stringify(r.versions ?? {}));
            return `($1, $${b+1}, $${b+2}, $${b+3}, $${b+4}, $${b+5}::bigint, $${b+6}::jsonb, $${b+7}::jsonb, $${b+8}::jsonb, ${NOW_UTC})`;
          });
          await tx.query(
            `INSERT INTO "TrackingReplayArchive" AS tra (tenant_id, id, "snapshotId", "eventId", "eventType", "eventTime", "archivedPayload", "configSnapshot", versions, "archivedAt") VALUES ${tuples.join(', ')} ON CONFLICT ("snapshotId") DO NOTHING RETURNING tra.id`,
            aparams);
        }
        for (const [table, alias, col] of [['"TrackingOutbox"','tob','"snapshotId"'],['"TrackingDispatch"','td','"snapshotId"'],['"TrackingDispatchEvent"','tde','"snapshotId"'],['"TrackingSnapshot"','ts','id']] as const) {
          await tx.query(
            `DELETE FROM ${table} AS ${alias} WHERE ${alias}.tenant_id = $1 AND ${alias}.${col} = ANY($2::text[]) RETURNING ${alias}.id`,
            [tenantId, unarchivedIds]);
        }
      }
      return { archived, purged: unarchivedIds.length, nextCursor: batchIds[batchIds.length - 1], done: idRows.length < limit };
    }, WRITE_OPTIONS);
  }
}
