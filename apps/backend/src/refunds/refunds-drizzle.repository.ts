import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle read path for refunds (packet16-F, dual-path flag-off,
 * hr-schedule pattern). Pure reads only — 3 Prisma sites:
 * findAll list+count (2), findOne detail (1).
 *
 * Packet20g writes ('refunds.writes', flag-off): ONLY the
 * money-neutral pending -> rejected transition of updateStatus
 * (status/notes/processedBy/processedAt; legacy-refunded sums
 * count approved/completed only, so no money aggregate moves,
 * and the completed-only order paymentStatus leg never runs).
 * PINNED to Prisma: create() in full and every other
 * updateStatus transition (approved/completed move money
 * aggregates; approved -> rejected reverses a counted sum),
 * including every pre-read that gates the money write
 * (order load, paid/legacy aggregates, source-payment resolution,
 * active-dispatch guard, target-status + refund-sum reads), the
 * in-transaction FOR UPDATE re-checks, and RefundPermissionGuard's
 * settings read (authorization gate for the write). A write
 * closure must never split across pools.
 *
 * Shape pinned, no widening: the full Refund scalar row Prisma
 * returns (no select on either path) plus order { displayId } and
 * processor { id, firstName, lastName }. amount is Decimal pinned
 * ::text -> Prisma.Decimal exact, never float. TIMESTAMP(3) via
 * AT TIME ZONE 'UTC'. order/processor are LEFT JOINs with their
 * own tenant predicate: under RLS a cross-tenant relation row is
 * invisible to Prisma's include (null), and the explicit
 * predicate narrows to the same rows. List ordering mirrors
 * Prisma (createdAt DESC) with an id tiebreaker only ordering
 * Prisma-unspecified ties.
 *
 * Parameterized pure SQL on tx.query (SQL-first, DEC-1): $1 is
 * the tenant id in every query/join (explicit tenant_id = $1
 * defence in depth on top of withTenant RLS). Failure contract:
 * errors surface; no silent Prisma fallback. Selection lives in
 * RefundsService via selectRefundsReads ('refunds.reads'); this
 * repository is flag-agnostic.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

// Coordinator registers 'refunds.writes' + env companions in the
// packet20 integration (not touched here; cast goes away then).
const REFUNDS_WRITES_KEY = 'refunds.writes' as ClosureKey;

export function selectRefundsWrites(
  flags: ClosureFlagsService | undefined,
  repository: RefundsDrizzleRepository | undefined,
): { repository: RefundsDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(REFUNDS_WRITES_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "refunds.writes" is enabled but DatabaseService is not ' +
        'wired into RefundsModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

function codedErrorRef(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function rethrowMappedRef(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === 'P2025') throw err;
  if (code === '23505')
    throw codedErrorRef('P2002', 'Unique constraint failed (Refund)', err);
  if (code === '23503')
    throw codedErrorRef('P2003', 'Foreign key constraint failed (Refund)', err);
  throw err;
}

// Coordinator registers 'refunds.reads' in the shared registry/env
// (packet16 integration); the cast keeps this worker slice
// compiling until then. Unknown keys fail-to-Prisma in production
// and throw in dev/test, so registration must land in the same
// packet before merge / flag-on.
const CLOSURE_KEY = 'refunds.reads' as ClosureKey;

export function selectRefundsReads(
  flags: ClosureFlagsService | undefined,
  repository: RefundsDrizzleRepository | undefined,
): { repository: RefundsDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(CLOSURE_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "refunds.reads" is enabled but DatabaseService is not ' +
        'wired into RefundsModule; refusing to silently fall back ' +
        'to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

type Row = Record<string, unknown>;

const REFUND_COLUMNS =
  `r.tenant_id AS "tenantId", r.id, r."orderId", ` +
  `r.amount::text AS amount, r.reason, r.status, r."processedBy", ` +
  `(r."processedAt" AT TIME ZONE 'UTC') AS "processedAt", r.notes, ` +
  `r.method, r."exchangeOrderId", r."sourcePaymentId", ` +
  `(r."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `(r."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", ` +
  `o."displayId" AS "order__displayId", ` +
  `u.id AS "processor__id", u."firstName" AS "processor__firstName", ` +
  `u."lastName" AS "processor__lastName"`;

const REFUND_SCALAR_COLUMNS =
  `r.tenant_id AS "tenantId", r.id, r."orderId", ` +
  `r.amount::text AS amount, r.reason, r.status, r."processedBy", ` +
  `(r."processedAt" AT TIME ZONE 'UTC') AS "processedAt", r.notes, ` +
  `r.method, r."exchangeOrderId", r."sourcePaymentId", ` +
  `(r."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `(r."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

const REFUND_FROM =
  `FROM "Refund" r ` +
  `LEFT JOIN "Order" o ON o.id = r."orderId" AND o.tenant_id = $1 ` +
  // UserProfile model is @@map("User"): physical table name.
  `LEFT JOIN "User" u ON u.id = r."processedBy" AND u.tenant_id = $1`;

function toDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(value as string);
}

function mapRefund(row: Row) {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    orderId: row.orderId as string,
    amount: new Prisma.Decimal(row.amount as string),
    reason: row.reason as string | null,
    status: row.status as string,
    processedBy: row.processedBy as string | null,
    processedAt: toDate(row.processedAt),
    notes: row.notes as string | null,
    method: row.method as string | null,
    exchangeOrderId: row.exchangeOrderId as string | null,
    sourcePaymentId: row.sourcePaymentId as string | null,
    createdAt: toDate(row.createdAt) as Date,
    updatedAt: toDate(row.updatedAt) as Date,
    order:
      row.order__displayId === null || row.order__displayId === undefined
        ? null
        : row.order__id === undefined
          ? { displayId: row.order__displayId as string }
          : {
              id: row.order__id as string,
              displayId: row.order__displayId as string,
            },
    processor:
      row.processor__id === null || row.processor__id === undefined
        ? null
        : {
            id: row.processor__id as string,
            firstName: row.processor__firstName as string,
            lastName: row.processor__lastName as string,
          },
  };
}

export interface RefundListFilters {
  status?: string;
  orderId?: string;
}

export class RefundsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** findAll page + count in one read-only tx (2 Prisma sites). */
  async listRefunds(
    tenantId: string,
    filters: RefundListFilters,
    page: number,
    perPage: number,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const bind = (value: unknown) => {
          params.push(value);
          return `$${params.length}`;
        };
        let where = 'r.tenant_id = $1';
        if (filters.status) where += ` AND r.status = ${bind(filters.status)}`;
        if (filters.orderId)
          where += ` AND r."orderId" = ${bind(filters.orderId)}`;
        const rows = await tx.query(
          `SELECT ${REFUND_COLUMNS} ${REFUND_FROM} WHERE ${where} ` +
            `ORDER BY r."createdAt" DESC, r.id ASC ` +
            `LIMIT ${bind(perPage)} OFFSET ${bind((page - 1) * perPage)}`,
          params,
        );
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "Refund" r WHERE ${where}`,
          params.slice(0, params.length - 2),
        );
        return {
          data: rows.map(mapRefund),
          total: Number(countRows[0]?.total ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }

  /** findOne detail (1 Prisma site); null when not found. */
  async refundById(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${REFUND_COLUMNS} ${REFUND_FROM} ` +
            `WHERE r.tenant_id = $1 AND r.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length ? mapRefund(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  // ── Writes (packet20g, 'refunds.writes', flag-off) ──────────

  /**
   * pending -> rejected only (service enforces the branch).
   * Conditional on status='pending' so a raced transition cannot
   * be overwritten; 0 rows -> P2025. processedAt/updatedAt use
   * the DB clock (Prisma used app clock for processedAt — same
   * instant class, documented divergence).
   */
  async rejectPendingRefund(
    tenantId: string,
    id: string,
    processedBy: string,
    notes: string | null,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `UPDATE "Refund" AS r SET status = 'rejected', ` +
              `"processedBy" = $3, "processedAt" = ${NOW_UTC}, ` +
              `notes = $4, "updatedAt" = ${NOW_UTC} ` +
              `WHERE r.tenant_id = $1 AND r.id = $2 AND r.status = 'pending' ` +
              `RETURNING ${REFUND_SCALAR_COLUMNS}`,
            [tenantId, id, processedBy, notes],
          );
          if (!rows.length)
            throw codedErrorRef('P2025', 'Record to update not found (Refund)');
          // Relation shape parity with Prisma include, read in-tx.
          const rel = await tx.query(
            `SELECT o.id AS "order__id", o."displayId" AS "order__displayId", ` +
              `u.id AS "processor__id", u."firstName" AS "processor__firstName", ` +
              `u."lastName" AS "processor__lastName" ` +
              `FROM "Refund" r ` +
              `LEFT JOIN "Order" o ON o.id = r."orderId" AND o.tenant_id = $1 ` +
              `LEFT JOIN "User" u ON u.id = r."processedBy" AND u.tenant_id = $1 ` +
              `WHERE r.tenant_id = $1 AND r.id = $2 LIMIT 1`,
            [tenantId, id],
          );
          return mapRefund({ ...rows[0], ...(rel[0] ?? {}) });
        } catch (err) {
          rethrowMappedRef(err);
        }
      },
      WRITE_OPTIONS,
    );
  }
}
