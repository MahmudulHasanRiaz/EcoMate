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
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma pinned:
 * - getPurchaseReconciliation: reads the Order table (orders
 *   closure's territory, unbounded timeline scan) plus
 *   SystemSetting; converting it here would split order reads
 *   across closures.
 * - TrackingSettingsService.get: secret-bearing, hot dispatch +
 *   public-config path, catch-and-env-fallback semantics; its own
 *   closure decision. Relay health therefore still reads the
 *   enabled setting via Prisma on both paths (no tx is split —
 *   the setting read was never in a tx with the counts).
 * - Capture/dispatcher/outbox-relay/reconciler/replay/retention/
 *   deletion/identity/context/page-view/order-source-policy:
 *   writes, claim/lease semantics, exactly-once guards, PII
 *   erasure, or tx spans with order creation. Their internal
 *   reads stay Prisma too — a write closure must never split
 *   across pools. No money/stock writes anywhere in this batch.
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

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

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
}
