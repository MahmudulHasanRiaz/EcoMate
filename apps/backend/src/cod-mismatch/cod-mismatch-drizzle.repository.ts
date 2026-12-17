import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle path for cod-mismatch (packet16-H reads;
 * packet18-B writes, dual-path flag-off, categories pattern).
 * Reads ('cod-mismatch.reads'): listForOrder. Writes
 * ('cod-mismatch.writes', 4 sites): resolve only — existence
 * pre-read (orderId branch) + alert UPDATE + Order.timeline
 * read-modify-write, folded into ONE read-write withTenant tx
 * (Prisma legs were separate; folding removes the
 * resolved-but-no-timeline / timeline-P2025-after-resolve
 * partial states — a missing/other-tenant Order now rolls
 * the resolve back with coded P2025). Money columns are
 * never written here: courierAmount/systemDue pass through
 * RETURNING ::text -> Prisma.Decimal exact, no arithmetic.
 * EXCLUSION stay on Prisma pinned: recompute (deriveOrderDue
 * money computation over order+payments+dispatches+items+
 * returns, alert create/update/clear with computed amounts,
 * its writeTimeline leg). resolve's timeline leg is the
 * converted copy; recompute keeps the Prisma writeTimeline.
 * Missing/other-tenant alert on update -> coded P2025, raw
 * as Prisma surfaced it (no service catch).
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

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const ALERT_COLS =
  `tenant_id AS "tenantId", id, "orderId", courier, ` +
  `"consignmentId", "courierAmount"::text AS "courierAmount", ` +
  `"systemDue"::text AS "systemDue", status, "resolvedBy", ` +
  `("resolvedAt" AT TIME ZONE 'UTC') AS "resolvedAt", ` +
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

function mapAlert(row: Row): CodMismatchAlertRow {
  return {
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
  };
}

function codedError(code: string, message: string): Error {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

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
          `SELECT ${ALERT_COLS} FROM "CodMismatchAlert" ` +
            `WHERE tenant_id = $1 AND "orderId" = $2 ` +
            `ORDER BY "createdAt" DESC, id ASC`,
          [tenantId, orderId],
        );
        return rows.map(mapAlert);
      },
      READ_OPTIONS,
    );
  }

  /**
   * resolve leg: existence (orderId branch, service NotFound
   * parity) -> alert UPDATE ... RETURNING (0 rows -> P2025)
   * -> Order.timeline append (FOR UPDATE row lock; Prisma
   * read-modify-write had none — same result, no lost append
   * under concurrency) + Order.updatedAt bump (@updatedAt
   * parity), one tx. resolvedAt/timeline/updatedAt share the
   * one JS instant Prisma's two new Date() calls approximated.
   */
  async resolve(
    tenantId: string,
    alertId: string,
    userId: string,
    orderId?: string,
  ): Promise<CodMismatchAlertRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        if (orderId) {
          const existing = await tx.query(
            `SELECT id FROM "CodMismatchAlert" ` +
              `WHERE tenant_id = $1 AND id = $2 AND "orderId" = $3 LIMIT 1`,
            [tenantId, alertId, orderId],
          );
          if (existing.length === 0) {
            throw new NotFoundException(
              `COD alert ${alertId} not found for order ${orderId}`,
            );
          }
        }
        const now = new Date();
        const nowIso = now.toISOString();
        const rows = await tx.query(
          `UPDATE "CodMismatchAlert" SET status = $3, ` +
            `"resolvedBy" = $4, ` +
            `"resolvedAt" = ($5::timestamptz AT TIME ZONE 'UTC'), ` +
            `"updatedAt" = ($5::timestamptz AT TIME ZONE 'UTC') ` +
            `WHERE tenant_id = $1 AND id = $2 ` +
            `RETURNING ${ALERT_COLS}`,
          [tenantId, alertId, 'resolved', userId, nowIso],
        );
        if (rows.length === 0) {
          throw codedError(
            'P2025',
            'Record to update not found (CodMismatchAlert)',
          );
        }
        const alert = mapAlert(rows[0]);
        const orders = await tx.query(
          `SELECT timeline FROM "Order" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1 FOR UPDATE`,
          [tenantId, alert.orderId],
        );
        if (orders.length === 0) {
          throw codedError('P2025', 'Record to update not found (Order)');
        }
        const arr = Array.isArray(orders[0].timeline)
          ? [...(orders[0].timeline as unknown[])]
          : [];
        arr.push({
          event:
            `COD mismatch resolved by ${userId} ` + `(${alert.consignmentId})`,
          at: nowIso,
        });
        const updated = await tx.query(
          `UPDATE "Order" SET timeline = $3::jsonb, ` +
            `"updatedAt" = ($4::timestamptz AT TIME ZONE 'UTC') ` +
            `WHERE tenant_id = $1 AND id = $2 RETURNING id`,
          [tenantId, alert.orderId, JSON.stringify(arr), nowIso],
        );
        if (updated.length === 0) {
          throw codedError('P2025', 'Record to update not found (Order)');
        }
        return alert;
      },
      WRITE_OPTIONS,
    );
  }
}
