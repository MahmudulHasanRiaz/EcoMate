import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for cod-mismatch (packet16-H, dual-path
 * flag-off, hr-schedule pattern). Pure read only:
 * listForOrder (1 Prisma site). EXCLUSIONS stay on Prisma
 * pinned: recompute (order+payments+dispatches+items+returns
 * load, existing/open alert loads — all write-closure
 * pre-reads feeding alert create/update/clear + timeline
 * write), resolve (existence pre-read + update + timeline),
 * writeTimeline (read-modify-write). Converting any of those
 * would split a write closure across pools.
 *
 * Shape pinned to Prisma's full-row findMany (no select):
 * tenantId, id, orderId, courier, consignmentId,
 * courierAmount, systemDue, status, resolvedBy, resolvedAt,
 * createdAt, updatedAt. Decimal(10,2) pinned ::text ->
 * Prisma.Decimal exact, never float; TIMESTAMP(3) AT TIME
 * ZONE 'UTC' to reproduce Prisma's wall-time-as-UTC reading.
 * Parameterized pure SQL on tx.query (SQL-first, DEC-1):
 * $1 tenant id with explicit tenant_id = $1 defence in depth
 * on top of withTenant RLS. Ordering mirrors Prisma
 * (createdAt DESC) with id ASC tiebreaker only inside
 * Prisma-unspecified ties.
 *
 * Failure contract: errors surface; no silent Prisma
 * fallback. Selection lives in CodMismatchService via
 * ClosureFlagsService ('cod-mismatch.reads'); this repository
 * is flag-agnostic.
 */

export interface CodMismatchAlertRow {
  tenantId: string;
  id: string;
  orderId: string;
  courier: string;
  consignmentId: string;
  courierAmount: Prisma.Decimal;
  systemDue: Prisma.Decimal;
  status: string;
  resolvedBy: string | null;
  resolvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

type Row = Record<string, unknown>;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const dec = (v: unknown) => new Prisma.Decimal(v as string);
const date = (v: unknown) =>
  v === null || v === undefined
    ? null
    : v instanceof Date
      ? v
      : new Date(v as string);

export class CodMismatchDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** All alerts for an order (open+resolved+cleared), newest first. */
  async listForOrder(
    tenantId: string,
    orderId: string,
  ): Promise<CodMismatchAlertRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT tenant_id AS "tenantId", id, "orderId", courier, ` +
            `"consignmentId", "courierAmount"::text AS "courierAmount", ` +
            `"systemDue"::text AS "systemDue", status, "resolvedBy", ` +
            `("resolvedAt" AT TIME ZONE 'UTC') AS "resolvedAt", ` +
            `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
            `FROM "CodMismatchAlert" ` +
            `WHERE tenant_id = $1 AND "orderId" = $2 ` +
            `ORDER BY "createdAt" DESC, id ASC`,
          [tenantId, orderId],
        );
        return rows.map((row: Row) => ({
          tenantId: row.tenantId as string,
          id: row.id as string,
          orderId: row.orderId as string,
          courier: row.courier as string,
          consignmentId: row.consignmentId as string,
          courierAmount: dec(row.courierAmount),
          systemDue: dec(row.systemDue),
          status: row.status as string,
          resolvedBy: row.resolvedBy as string | null,
          resolvedAt: date(row.resolvedAt),
          createdAt: date(row.createdAt) as Date,
          updatedAt: date(row.updatedAt) as Date,
        }));
      },
      READ_OPTIONS,
    );
  }
}
