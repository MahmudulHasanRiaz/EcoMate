import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { ActivityQuery } from './activity-logs.service';

/**
 * Drizzle read path for activity logs (packet6, dual-path flag-off,
 * tags pattern). Reads ONLY: list / actors / categories. The write
 * path (record / flush / prune / recordSession, incl. its dedupe
 * findFirst) stays on Prisma untouched.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps in
 * this table: the tenant_id -> tenantId alias, TIMESTAMP(3) without
 * time zone (pg would otherwise parse in the process time zone;
 * `AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC reading on
 * any host TZ), and the JSONB metadata column (pg returns the parsed
 * value / null, exactly what Prisma's Json? returns for rows written
 * by this service — metadata is either an object or SQL NULL).
 *
 * PII shape is pinned, not widened: list returns the identical full
 * Prisma row (actorEmail, ipAddress, userAgent, metadata included —
 * that is what the Prisma findMany with no select already returns to
 * the same admin-gated endpoint). No column is added, none dropped,
 * no new surface. actors/categories return only the aggregates the
 * Prisma groupBy paths already map.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (RLS FORCE + tenant_isolation policy on
 * "AdminActivityLog") AND every query carries an explicit
 * tenant_id = $1 predicate. The tenantId argument must come from
 * requireTenantId() (validated request context), never from request
 * input. Note the Prisma path has NO tenant filter in the query
 * itself — it relies on RLS alone; the explicit predicate here only
 * narrows to the same rows.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'activity-logs.reads' closure flag off is the rollback. Selection
 * lives in ActivityLogsService via ClosureFlagsService; this
 * repository is flag-agnostic.
 */

/**
 * Row shape returned by list items. Identical to the Prisma
 * AdminActivityLog row, in Prisma model order.
 */
export interface ActivityLogRow {
  tenantId: string;
  id: string;
  actorUserId: string | null;
  actorName: string;
  actorEmail: string | null;
  actorRole: string | null;
  action: string;
  category: string;
  entityType: string | null;
  entityId: string | null;
  entityLabel: string | null;
  summary: string;
  method: string | null;
  path: string | null;
  statusCode: number | null;
  ipAddress: string | null;
  userAgent: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
}

export interface ActivityLogListResult {
  items: ActivityLogRow[];
  total: number;
  page: number;
  perPage: number;
  totalPages: number;
}

export interface ActivityActorRow {
  userId: string;
  name: string;
  email: string | null;
  count: number;
}

export interface ActivityCategoryRow {
  category: string;
  count: number;
}

/**
 * Column list in Prisma model order, aliased to Prisma field names so
 * the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names from the baseline migration.
 */
const LOG_COLUMNS = [
  'a.tenant_id AS "tenantId"',
  'a.id',
  'a."actorUserId"',
  'a."actorName"',
  'a."actorEmail"',
  'a."actorRole"',
  'a.action',
  'a.category',
  'a."entityType"',
  'a."entityId"',
  'a."entityLabel"',
  'a.summary',
  'a.method',
  'a.path',
  'a."statusCode"',
  'a."ipAddress"',
  'a."userAgent"',
  'a.metadata',
  `(a."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
].join(', ');

/** Search columns, in the exact order of the Prisma OR clause. */
const SEARCH_COLUMNS = [
  'summary',
  'actorName',
  'actorEmail',
  'entityLabel',
  'entityId',
  'action',
] as const;

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

/** Map one raw tx.query row to the exact Prisma AdminActivityLog shape. */
export function mapActivityLogRow(
  row: Record<string, unknown>,
): ActivityLogRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    actorUserId: (row.actorUserId as string | null) ?? null,
    actorName: row.actorName as string,
    actorEmail: (row.actorEmail as string | null) ?? null,
    actorRole: (row.actorRole as string | null) ?? null,
    action: row.action as string,
    category: row.category as string,
    entityType: (row.entityType as string | null) ?? null,
    entityId: (row.entityId as string | null) ?? null,
    entityLabel: (row.entityLabel as string | null) ?? null,
    summary: row.summary as string,
    method: (row.method as string | null) ?? null,
    path: (row.path as string | null) ?? null,
    statusCode: (row.statusCode as number | null) ?? null,
    ipAddress: (row.ipAddress as string | null) ?? null,
    userAgent: (row.userAgent as string | null) ?? null,
    metadata: (row.metadata as Record<string, unknown> | null) ?? null,
    createdAt: toDate(row.createdAt),
  };
}

/**
 * Escape LIKE/ILIKE metacharacters so search text matches literally
 * (skill: mode 'insensitive' = ILIKE + escaped % _ \). Backslash is
 * the escape character (declared via ESCAPE '\' in the query); it is
 * escaped first by the single-pass replace.
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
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

/** Prisma-shaped coded error (P2002/P2003 parity; no PII values). */
function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') {
    throw codedError(
      'P2002',
      'Unique constraint failed (AdminActivityLog)',
      err,
    );
  }
  if (code === '23503') {
    throw codedError(
      'P2003',
      'Foreign key constraint failed (AdminActivityLog)',
      err,
    );
  }
  throw err;
}

/** One buffered row as ActivityLogsService.record() builds it. */
export interface ActivityLogInsertRow {
  actorUserId: string | null;
  actorName: string;
  actorEmail: string | null;
  actorRole: string | null;
  action: string;
  category: string;
  entityType: string | null;
  entityId: string | null;
  entityLabel: string | null;
  summary: string;
  method: string | null;
  path: string | null;
  statusCode: number | null;
  ipAddress: string | null;
  userAgent: string | null;
  metadata?: Record<string, unknown> | null;
}

export class ActivityLogsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Paginated list + total in one read-only tenant transaction.
   * Mirrors the Prisma list exactly: same truthy filter checks
   * (actorUserId/category/entityType equality, from/to inclusive
   * createdAt bounds via new Date(...), trimmed search as an OR of
   * contains-insensitive over the same six columns), createdAt desc,
   * same {items,total,page,perPage,totalPages} meta (page/perPage
   * clamping stays in the service, shared by both paths).
   *
   * Deviations, both ordering/consistency only: (1) `id DESC`
   * tiebreaker (skill: every list ordering gets a unique tiebreaker)
   * — it can only order rows Prisma's createdAt-only order leaves
   * unspecified; (2) count and page run sequentially in ONE read-only
   * tx instead of Prisma's two parallel queries, so total and items
   * see one snapshot. ILIKE over a NULL column is NULL (not true),
   * same as Prisma contains on a null field: no match.
   */
  async list(
    tenantId: string,
    query: ActivityQuery,
    page: number,
    perPage: number,
  ): Promise<ActivityLogListResult> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['a.tenant_id = $1'];
        if (query.actorUserId) {
          params.push(query.actorUserId);
          where.push(`a."actorUserId" = $${params.length}`);
        }
        if (query.category) {
          params.push(query.category);
          where.push(`a.category = $${params.length}`);
        }
        if (query.entityType) {
          params.push(query.entityType);
          where.push(`a."entityType" = $${params.length}`);
        }
        // Date bounds: createdAt is TIMESTAMP(3) holding UTC wall
        // time (Prisma's reading). A JS Date param would arrive as
        // timestamptz and Postgres would convert it in the SESSION
        // time zone — host-dependent. Instead bind the instant's UTC
        // wall time as text and cast ::timestamp, comparing wall to
        // wall exactly as Prisma does, index-usable. An invalid
        // from/to throws RangeError from toISOString, as Prisma
        // rejects an invalid Date — neither silently matches all.
        if (query.from) {
          params.push(new Date(query.from).toISOString().replace('Z', ''));
          where.push(`a."createdAt" >= $${params.length}::timestamp`);
        }
        if (query.to) {
          params.push(new Date(query.to).toISOString().replace('Z', ''));
          where.push(`a."createdAt" <= $${params.length}::timestamp`);
        }
        if (query.search?.trim()) {
          params.push(`%${escapeLikePattern(query.search.trim())}%`);
          const p = `$${params.length}`;
          where.push(
            `(${SEARCH_COLUMNS.map(
              (c) => `a."${c}" ILIKE ${p} ESCAPE '\\'`,
            ).join(' OR ')})`,
          );
        }
        const whereSql = where.join(' AND ');

        // count(*) is bigint; ::text pins the wire type and Number()
        // restores the JS number Prisma's count returns.
        const countRows = await tx.query(
          `SELECT count(*)::text AS "total" FROM "AdminActivityLog" a WHERE ${whereSql}`,
          params,
        );
        const total = Number(countRows[0]?.total ?? 0);

        const itemRows = await tx.query(
          `SELECT ${LOG_COLUMNS} FROM "AdminActivityLog" a ` +
            `WHERE ${whereSql} ` +
            `ORDER BY a."createdAt" DESC, a.id DESC ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );

        return {
          items: itemRows.map(mapActivityLogRow),
          total,
          page,
          perPage,
          totalPages: Math.ceil(total / perPage),
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Actor facet: Prisma groupBy [actorUserId, actorName, actorEmail]
   * where actorUserId not null, _count._all, count desc, take 200.
   * Tiebreaker on the group keys only orders rows Prisma's
   * count-only order leaves unspecified. Mapped shape identical:
   * {userId, name, email, count}.
   */
  async actors(tenantId: string): Promise<ActivityActorRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT a."actorUserId" AS "userId", a."actorName" AS "name", ` +
            `a."actorEmail" AS "email", count(*)::text AS "count" ` +
            `FROM "AdminActivityLog" a ` +
            `WHERE a.tenant_id = $1 AND a."actorUserId" IS NOT NULL ` +
            `GROUP BY a."actorUserId", a."actorName", a."actorEmail" ` +
            `ORDER BY count(*) DESC, a."actorUserId" ASC, ` +
            `a."actorName" ASC, a."actorEmail" ASC NULLS LAST ` +
            `LIMIT $2`,
          [tenantId, 200],
        );
        return rows.map((r) => ({
          userId: r.userId as string,
          name: r.name as string,
          email: (r.email as string | null) ?? null,
          count: Number(r.count ?? 0),
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * Category facet: Prisma groupBy [category], _count._all, count
   * desc, no take. Tiebreaker on category only orders rows Prisma's
   * count-only order leaves unspecified. Mapped shape identical:
   * {category, count}.
   */
  async categories(tenantId: string): Promise<ActivityCategoryRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT a.category, count(*)::text AS "count" ` +
            `FROM "AdminActivityLog" a ` +
            `WHERE a.tenant_id = $1 ` +
            `GROUP BY a.category ` +
            `ORDER BY count(*) DESC, a.category ASC`,
          [tenantId],
        );
        return rows.map((r) => ({
          category: r.category as string,
          count: Number(r.count ?? 0),
        }));
      },
      READ_OPTIONS,
    );
  }

  // ── Writes (packet20e, 'activity-logs.writes') ────────────────
  // flush createMany + retention prune + recordSession dedupe
  // leg, each ONE withTenant tx. Secrets: metadata arrives
  // already sanitized/redacted by the service (sanitizeMetadata)
  // on both paths; bound parameters only, nothing logs values.
  // id app-generated (Prisma @default(uuid()) client-side);
  // createdAt = NOW_UTC (naive-UTC TIMESTAMP(3), @default(now())
  // wall time). metadata undefined -> SQL NULL (Prisma Json?
  // omit), object -> ::jsonb. tenant_id = $1 explicit + RLS.

  async insertBatch(
    tenantId: string,
    rows: ActivityLogInsertRow[],
  ): Promise<number> {
    if (rows.length === 0) return 0;
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          // Chunked under the 65535 bind-param ceiling (18/row);
          // all chunks share this one tx (createMany atomicity).
          for (let i = 0; i < rows.length; i += 500) {
            const chunk = rows.slice(i, i + 500);
            const params: unknown[] = [tenantId];
            const tuples = chunk.map((r) => {
              const base = params.length;
              params.push(
                randomUUID(),
                r.actorUserId,
                r.actorName,
                r.actorEmail,
                r.actorRole,
                r.action,
                r.category,
                r.entityType,
                r.entityId,
                r.entityLabel,
                r.summary,
                r.method,
                r.path,
                r.statusCode,
                r.ipAddress,
                r.userAgent,
                r.metadata == null ? null : JSON.stringify(r.metadata),
              );
              const ph = Array.from(
                { length: 17 },
                (_, k) => `$${base + 1 + k}`,
              );
              ph[16] = `${ph[16]}::jsonb`;
              return `($1, ${ph.join(', ')}, ${NOW_UTC})`;
            });
            await tx.query(
              `INSERT INTO "AdminActivityLog" ` +
                `(tenant_id, id, "actorUserId", "actorName", ` +
                `"actorEmail", "actorRole", action, category, ` +
                `"entityType", "entityId", "entityLabel", summary, ` +
                `method, path, "statusCode", "ipAddress", ` +
                `"userAgent", metadata, "createdAt") ` +
                `VALUES ${tuples.join(', ')}`,
              params,
            );
          }
          return rows.length;
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** Retention prune: deleteMany createdAt < cutoff, tenant-scoped. */
  async prune(tenantId: string, cutoff: Date): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `WITH d AS (DELETE FROM "AdminActivityLog" ` +
            `WHERE tenant_id = $1 AND "createdAt" < $2::timestamp ` +
            `RETURNING id) SELECT count(*)::text AS count FROM d`,
          [tenantId, cutoff.toISOString().replace('Z', '')],
        );
        return Number(rows[0]?.count ?? 0);
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * recordSession dedupe leg: Prisma findFirst {actorUserId,
   * action 'auth.login', createdAt >= since, metadata.sessionId
   * = sessionId}. ->> text equality matches the stored string;
   * NULL metadata yields NULL (no match), as Prisma path-equals.
   */
  async sessionExists(
    tenantId: string,
    actorUserId: string,
    sessionId: string,
    since: Date,
  ): Promise<boolean> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id FROM "AdminActivityLog" ` +
            `WHERE tenant_id = $1 AND "actorUserId" = $2 ` +
            `AND action = $3 AND "createdAt" >= $4::timestamp ` +
            `AND metadata->>'sessionId' = $5 LIMIT 1`,
          [
            tenantId,
            actorUserId,
            'auth.login',
            since.toISOString().replace('Z', ''),
            sessionId,
          ],
        );
        return rows.length > 0;
      },
      READ_OPTIONS,
    );
  }
}
