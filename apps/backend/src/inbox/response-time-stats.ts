import type { DatabaseService } from '../database/database.service';

/**
 * Response-time insight for one conversation, from real timestamps:
 * customer message → first staff reply. A second customer message
 * while waiting does not restart the clock; the first unanswered
 * inbound message is what the customer has been waiting since.
 * Internal notes never count as replies. Null when no staff reply
 * has ever been measured yet.
 *
 * This type is the single definition shared by the JS computation
 * (`responseTimeStats` in inbox-events.service.ts, used for the
 * 200-message thread view) and the SQL aggregate below (used for the
 * conversation-list badge and the dashboard helper).
 */
export interface ResponseTimeStats {
  /** Answered customer messages counted. */
  count: number;
  averageMs: number;
  /** Shortest reply (fastest). */
  fastestMs: number;
  /** Longest reply (slowest / max delay). */
  slowestMs: number;
  /** Ms the latest unanswered customer message has been waiting, else null. */
  pendingMs: number | null;
}

/**
 * Response-time badge as ONE SQL aggregate (Round 1 Piece C, wired
 * into the inbox list in Round 2 Chunk 4).
 *
 * Replaces the list path that fetched the newest 2000 messages across
 * the page and grouped them in JS. It lives in this plain module —
 * not on DashboardService or InboxService — so both callers share the
 * one aggregate with no Nest module coupling (DashboardModule exports
 * nothing and InboxModule does not import it; injecting the dashboard
 * service into inbox would couple the modules for a pure query).
 *
 * Semantics are the JS function's, exactly:
 * - A "segment" is the messages since the previous OUTBOUND (a staff
 *   reply). A segment's latency is (its OUTBOUND time − its FIRST
 *   INBOUND time): a second customer message while waiting does NOT
 *   restart the clock, and an OUTBOUND with no prior INBOUND counts
 *   nothing. INTERNAL_NOTE rows are neither (they neither start nor
 *   close a segment), but they do occupy slots in the 2000 window —
 *   exactly as the old JS fetch, which also had no direction filter.
 * - count / averageMs / fastestMs / slowestMs run over completed
 *   segments only. A conversation with no completed segment returns no
 *   row (the caller maps it to null, as the JS version returns null —
 *   including the waiting-now case: pendingMs is only reported once
 *   at least one segment has completed).
 * - pendingMs is the wait of the still-open final segment, if any:
 *   `now − first INBOUND since the last OUTBOUND`, else null.
 * - The 2000-newest-messages window across the given conversations is
 *   preserved, with the same ordering as the JS fetch (createdAt DESC,
 *   id DESC), so very long threads are measured over recent history
 *   exactly as before — including a window that cuts mid-segment: a
 *   retained OUTBOUND whose INBOUND fell out of the window counts
 *   nothing, and a retained INBOUND after a cut OUTBOUND starts the
 *   clock at that retained message, same as the JS grouping.
 * - Latencies are clamped at 0 (JS `Math.max(0, …)`) and rounded to
 *   whole ms; JS truncates sub-ms timestamps via Date.getTime while SQL
 *   rounds, so a single latency (and therefore fastest/slowest/
 *   average/pending) can differ by at most 1ms — immaterial for a
 *   badge, but stated here so nobody "fixes" it into a mismatch.
 * - `now` is a bound parameter (not NOW()) so callers/tests control it,
 *   and one `now` serves the whole page (the JS loop re-read the clock
 *   per conversation). Dispatch `createdAt` columns are
 *   timestamp-without-time-zone holding UTC wall clock, so `now` and
 *   the open segment's first INBOUND are both pinned to UTC before
 *   subtracting (same trap as the dashboard lifecycle query); the two
 *   plain timestamps in a completed segment subtract directly with no
 *   timezone involvement.
 * - Tenant scoping is explicit AND rides on RLS: the caller passes the
 *   current tenant id and the query predicates on the tenant_id column
 *   (the old JS fetch filtered tenantId in its where; the
 *   dashboard-only version of this helper relied on RLS alone — the
 *   explicit predicate restores the defence in depth the inbox list
 *   always had, and cross-tenant conversation ids simply match no
 *   rows).
 */
/**
 * Executor for the aggregate: the tenant-scoped DatabaseService
 * (inbox path) or any legacy raw-query client exposing
 * $queryRawUnsafe(sql, ...params) with $1 placeholders (the
 * dashboard caller, until its own leg converts). The SQL and its
 * bound parameters are identical either way.
 */
export type ResponseTimeStatsExecutor =
  | Pick<DatabaseService, 'withTenant'>
  | {
      $queryRawUnsafe: (
        sql: string,
        ...params: unknown[]
      ) => Promise<unknown>;
    };

const RESPONSE_TIME_SQL = `WITH recent AS (
       SELECT "conversationId", direction, "createdAt", id
       FROM "InboxMessage"
       WHERE "conversationId" = ANY($2::text[])
         AND tenant_id = $1::uuid
       ORDER BY "createdAt" DESC, id DESC
       LIMIT 2000
     ),
     segmented AS (
       SELECT "conversationId", direction, "createdAt",
              COUNT(*) FILTER (WHERE direction = 'OUTBOUND') OVER (
                PARTITION BY "conversationId"
                ORDER BY "createdAt" ASC, id ASC
                ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
              ) AS seg
       FROM recent
     ),
     segments AS (
       SELECT "conversationId", seg,
              MIN("createdAt") FILTER (WHERE direction = 'INBOUND') AS first_inbound,
              MAX("createdAt") FILTER (WHERE direction = 'OUTBOUND') AS reply_at
       FROM segmented
       GROUP BY "conversationId", seg
     ),
     latencies AS (
       SELECT "conversationId",
              ROUND(GREATEST(0, EXTRACT(EPOCH FROM (reply_at - first_inbound)) * 1000))::bigint AS latency_ms
       FROM segments
       WHERE first_inbound IS NOT NULL AND reply_at IS NOT NULL
     ),
     pending AS (
       SELECT "conversationId",
              ROUND(GREATEST(0, EXTRACT(EPOCH FROM ((($3::timestamptz AT TIME ZONE 'UTC')) - (first_inbound AT TIME ZONE 'UTC'))) * 1000))::bigint AS pending_ms
       FROM segments
       WHERE first_inbound IS NOT NULL AND reply_at IS NULL
     )
     SELECT l."conversationId" AS "conversationId",
            COUNT(*)::int AS count,
            ROUND(AVG(l.latency_ms))::int AS "averageMs",
            MIN(l.latency_ms)::bigint AS "fastestMs",
            MAX(l.latency_ms)::bigint AS "slowestMs",
            p.pending_ms AS "pendingMs"
     FROM latencies l
     LEFT JOIN pending p ON p."conversationId" = l."conversationId"
     GROUP BY l."conversationId", p.pending_ms`;

export async function fetchResponseTimeStats(
  executor: ResponseTimeStatsExecutor,
  tenantId: string,
  conversationIds: string[],
  now: Date = new Date(),
): Promise<Map<string, ResponseTimeStats>> {
  const result = new Map<string, ResponseTimeStats>();
  if (conversationIds.length === 0) return result;
  type ResponseTimeRow = {
    conversationId: string;
    count: number;
    averageMs: number;
    fastestMs: number;
    slowestMs: number;
    pendingMs: string | number | null;
  };
  const params = [tenantId, conversationIds, now.toISOString()];
  const rows = (
    'withTenant' in executor
      ? await executor.withTenant(
          tenantId,
          async (tx) => tx.query(RESPONSE_TIME_SQL, params),
          { accessMode: 'read-only', operationClass: 'read' },
        )
      : await executor.$queryRawUnsafe(RESPONSE_TIME_SQL, ...params)
  ) as ResponseTimeRow[];
  for (const row of rows ?? []) {
    result.set(row.conversationId, {
      count: row.count,
      averageMs: Number(row.averageMs),
      fastestMs: Number(row.fastestMs),
      slowestMs: Number(row.slowestMs),
      pendingMs:
        row.pendingMs === null || row.pendingMs === undefined
          ? null
          : Number(row.pendingMs),
    });
  }
  return result;
}
