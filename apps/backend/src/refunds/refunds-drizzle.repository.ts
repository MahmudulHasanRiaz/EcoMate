import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  addMoney,
  money,
  moneyToString,
  roundMoney,
  subMoney,
  type MoneyValue,
} from '../common/finance/money';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { applyDispatchCancelInTx } from '../dispatch-cancel/dispatch-cancel-drizzle.repository';
import type { DispatchCancelPlan } from '../dispatch-cancel/dispatch-cancel.service';
import { restoreForOrderInTx } from '../stock/cancel-return-stock-drizzle.repository';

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
 * Packet22-B money closure ('refunds.create-approve', flag-off):
 * create() WITHOUT cancelToo/targetStatusId + updateStatus
 * pending->approved / approved->completed, exact bignumber
 * rounding-once (see createRefund). PINNED to Prisma (refused
 * legs, stay Prisma even with the flag on):
 * targetStatusId=Cancelled without cancelToo (separate two-tx
 * closure), approved -> rejected (reverses a counted legacy
 * sum; outside the approve-complete scope), and
 * RefundPermissionGuard's settings read (authorization gate).
 * Packet24-E ('refunds.create-target-status', flag-off):
 * create() with targetStatusId naming a NON-Cancelled status —
 * refund slices + ledger mirrors + timeline + status/
 * paymentStatus in ONE withTenant tx (Prisma ran the status leg
 * post-commit; atomicity hardening + invalid-target-throws-
 * before-any-write are pinned divergences). A Cancelled target
 * throws RefundsTargetCancelledPinnedError before any write and
 * the service falls through to the Prisma pinned path (stock
 * release leg). Packet28-B census refused cancelToo again
 * (restore leaf unintegrated, dispatch twin + cancel mode
 * missing). Packet29-A ('refunds.cancel-too', flag-off):
 * cancelToo converts whole-tx now that restoreForOrderInTx
 * is integrated + golden-proven (packet28-A): refund slices +
 * ledger mirrors + Cancelled/REFUNDED + timeline + stock
 * release leaf + dispatch-cancel apply twin in ONE
 * withTenant tx, Prisma leg order. prepare() (courier push)
 * stays pre-tx external, preceded by a read-only precheck
 * twin of Prisma's pre-prepare guards so a courier cancel is
 * never pushed for a refund the guards reject.
 * Post-commit legs stay where they are on both paths:
 * analytics/COD invalidation and the payment-journal mirror
 * (own 'accounting.journal-posting' closure, after commit).
 * A write closure must never split across pools.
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
const MONEY_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'money',
} as const;

// Coordinator registers 'refunds.create-approve' + env companions
// in the packet22 integration (not touched here; cast goes away
// then). Granular key: never extend coarse 'refunds.writes'.
const REFUNDS_CREATE_APPROVE_KEY = 'refunds.create-approve' as ClosureKey;

export function selectRefundsCreateApprove(
  flags: ClosureFlagsService | undefined,
  repository: RefundsDrizzleRepository | undefined,
): { repository: RefundsDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(REFUNDS_CREATE_APPROVE_KEY, tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "refunds.create-approve" is enabled but DatabaseService ' +
        'is not wired into RefundsModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

// Coordinator registers 'refunds.create-target-status' + env
// companions in the packet24 integration (not touched here).
const REFUNDS_CREATE_TARGET_STATUS_KEY =
  'refunds.create-target-status' as ClosureKey;

export function selectRefundsCreateTargetStatus(
  flags: ClosureFlagsService | undefined,
  repository: RefundsDrizzleRepository | undefined,
): { repository: RefundsDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(REFUNDS_CREATE_TARGET_STATUS_KEY, tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "refunds.create-target-status" is enabled but ' +
        'DatabaseService is not wired into RefundsModule; refusing ' +
        'to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

// Coordinator registers 'refunds.cancel-too' + env companions
// in the packet29 integration (not touched here).
const REFUNDS_CANCEL_TOO_KEY = 'refunds.cancel-too' as ClosureKey;

export function selectRefundsCancelToo(
  flags: ClosureFlagsService | undefined,
  repository: RefundsDrizzleRepository | undefined,
): { repository: RefundsDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(REFUNDS_CANCEL_TOO_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "refunds.cancel-too" is enabled but ' +
        'DatabaseService is not wired into RefundsModule; refusing ' +
        'to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

/**
 * Thrown (before any write, tx rolls back clean) when
 * targetStatusId names 'Cancelled': that variant runs the
 * CancelReturnStockService release leg and stays Prisma-pinned.
 * The service catches exactly this and falls through.
 */
export class RefundsTargetCancelledPinnedError extends Error {
  constructor() {
    super('targetStatusId=Cancelled is Prisma-pinned (stock release)');
    this.name = 'RefundsTargetCancelledPinnedError';
  }
}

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

export type RefundRow = ReturnType<typeof mapRefund>;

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

  // ── Money closure (packet22-B, 'refunds.create-approve') ────
  //
  // Exact bignumber rounding-once: DB numeric travels ::text,
  // aggregates are SQL SUM over numeric (exact), the DTO amount
  // (JS number at the edge) enters via String(amount) -> money()
  // unrounded for every gate comparison (preserving Prisma's
  // compare-then-persist semantics), and each persisted slice is
  // roundMoney() once (HALF_UP 2dp) at the insert boundary.
  // Pinned divergences vs the Prisma float path: gate arithmetic
  // and error-message amounts are exact decimal, not float
  // (e.g. outstanding "300" not "300.00000000000006"); all guard
  // reads run inside the one withTenant tx and the timeline is
  // read from the FOR UPDATE-locked order row (Prisma appended
  // to a stale pre-read timeline); explicit source allocations
  // are re-checked under the order lock (Prisma checked only
  // pre-tx, so a concurrent duplicate source refund could
  // double-write per-row); createdAt/updatedAt use the DB clock
  // (NOW_UTC) instead of Prisma's app clock. Cross-tenant ids
  // lock/match nothing: every statement carries tenant_id = $1.

  /**
   * Packet29-A: read-only twin of Prisma's pre-prepare guards
   * (order/kind/method/reason/gateway/account/paid/outstanding/
   * full-coverage, same order + messages). The service runs
   * this BEFORE DispatchCancelService.prepare() pushes the
   * courier cancel, so a guard-rejected refund never cancels a
   * booking. Writes nothing; createRefundTx re-checks every
   * guard in the write tx (and under the order lock).
   */
  async assertCancelTooPrechecks(
    tenantId: string,
    dto: Parameters<RefundsDrizzleRepository['createRefund']>[1],
  ): Promise<void> {
    await this.database.withTenant(
      tenantId,
      async (tx) => {
        await this.resolveCreateGuards(tx, tenantId, dto);
      },
      READ_OPTIONS,
    );
  }

  async createRefund(
    tenantId: string,
    dto: {
      orderId: string;
      amount: number;
      method: string;
      gatewayCode?: string;
      accountId?: string;
      reason: string;
      notes?: string;
      exchangeOrderId?: string;
      sourcePaymentId?: string;
      sourcePaymentIds?: string[];
      targetStatusId?: string;
      cancelToo?: boolean;
    },
    recordedBy?: string,
    actorEmail?: string,
    // Packet29-A cancel mode: the prepare() plan (courier push
    // already done pre-tx). Undefined = no DispatchCancelService
    // wired, so the in-tx active-dispatch guard applies instead
    // (Prisma parity). Ignored unless dto.cancelToo.
    dispatchPlan?: DispatchCancelPlan,
  ): Promise<{
    refund: unknown;
    mirrors: { paymentId: string; sourcePaymentId: string | null }[];
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          return await this.createRefundTx(
            tx,
            tenantId,
            dto,
            recordedBy,
            actorEmail,
            dispatchPlan,
          );
        } catch (err) {
          rethrowMappedRef(err);
        }
      },
      MONEY_OPTIONS,
    );
  }

  /**
   * Shared create guards (packet29-A extraction, behaviour
   * identical for create-approve/create-target-status): order,
   * kind, method/reason, target status, gateway/account, paid,
   * outstanding cap, cancelToo full-coverage. Runs on the
   * caller's tx — the read-only precheck tx or the write tx.
   */
  private async resolveCreateGuards(
    tx: { query: (sql: string, params?: unknown[]) => Promise<Row[]> },
    tenantId: string,
    dto: Parameters<RefundsDrizzleRepository['createRefund']>[1],
  ) {
    const amountExact = money(String(dto.amount));
    const orderRows = await tx.query(
      `SELECT id, "displayId", kind::text AS kind, timeline, ` +
        `total::text AS total ` +
        `FROM "Order" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
      [tenantId, dto.orderId],
    );
    const order = orderRows[0];
    if (!order) throw new NotFoundException('Order not found');
    if (((order.kind as string) ?? 'SALE') !== 'SALE') {
      throw new BadRequestException(
        'Refunds can only be issued against a sale order. This order is a ' +
          `${order.kind as string} transaction — reverse it through its own return/exchange flow.`,
      );
    }
    if (!dto.method || !String(dto.method).trim()) {
      throw new BadRequestException(
        'Refund method is required — where the money went back (e.g. bkash, cash).',
      );
    }
    if (!dto.reason || !String(dto.reason).trim()) {
      throw new BadRequestException(
        'Refund reason is required — it is recorded on the ledger row.',
      );
    }
    // Packet24-E target-status leg: resolved in-tx before any
    // (cancelToo takes precedence over targetStatusId, Prisma
    // parity: the target leg never runs on a cancel).
    // write. Unknown id -> same 400 message as Prisma's
    // post-commit leg, but nothing is committed (pinned
    // atomicity hardening). 'Cancelled' -> pinned sentinel.
    let targetStatusId: string | null = null;
    if (dto.targetStatusId && !dto.cancelToo) {
      const st = await tx.query(
        `SELECT id, name FROM "OrderStatus" ` +
          `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, dto.targetStatusId],
      );
      if (!st[0]) throw new BadRequestException('Invalid target status');
      if (st[0].name === 'Cancelled')
        throw new RefundsTargetCancelledPinnedError();
      targetStatusId = dto.targetStatusId;
    }
    // Gateway + account resolution replicates payments/payment-account
    // (requireConfiguredGateway + resolvePaymentAccountId) in-tx.
    const refundGatewayCode = dto.gatewayCode || dto.method;
    if (!String(refundGatewayCode).trim()) {
      throw new BadRequestException('Payment gateway is required');
    }
    const gatewayRows = await tx.query(
      `SELECT id, code, "accountId" FROM "PaymentGateway" ` +
        `WHERE tenant_id = $1 AND code = $2 LIMIT 1`,
      [tenantId, refundGatewayCode],
    );
    if (!gatewayRows[0]) {
      throw new BadRequestException(
        `Unknown payment gateway "${refundGatewayCode}". Configure it in Settings → Payment Gateways.`,
      );
    }
    let refundAccountId: string | null =
      (gatewayRows[0].accountId as string | null) ?? null;
    if (dto.accountId) {
      const accRows = await tx.query(
        `SELECT id, name, type::text AS type, "isGroup", "isActive" ` +
          `FROM "Account" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, dto.accountId],
      );
      if (!accRows[0])
        throw new NotFoundException(`Account ${dto.accountId} not found`);
      const acc = accRows[0];
      if (
        acc.type !== 'asset' ||
        acc.isGroup !== false ||
        acc.isActive !== true
      ) {
        throw new BadRequestException(
          `Account "${acc.name as string}" is not an active, non-group Asset account (Cash/Bank)`,
        );
      }
      refundAccountId = dto.accountId;
    }

    const outstandingOf = async (): Promise<MoneyValue> => {
      const paid = await tx.query(
        `SELECT COALESCE(SUM(amount), 0)::text AS total FROM "Payment" ` +
          `WHERE tenant_id = $1 AND "orderId" = $2 AND status = 'PAID'`,
        [tenantId, dto.orderId],
      );
      const legacy = await tx.query(
        `SELECT COALESCE(SUM(amount), 0)::text AS total FROM "Refund" ` +
          `WHERE tenant_id = $1 AND "orderId" = $2 ` +
          `AND status IN ('approved', 'completed') AND method IS NULL`,
        [tenantId, dto.orderId],
      );
      return subMoney(paid[0].total as string, legacy[0].total as string);
    };
    const paidRows = await tx.query(
      `SELECT COALESCE(SUM(amount), 0)::text AS total FROM "Payment" ` +
        `WHERE tenant_id = $1 AND "orderId" = $2 AND status = 'PAID'`,
      [tenantId, dto.orderId],
    );
    if (!money(paidRows[0].total as string).isGreaterThan(0)) {
      throw new BadRequestException(
        'This order has no completed payment, so there is nothing to refund.',
      );
    }
    const outstanding = await outstandingOf();
    if (amountExact.isGreaterThan(outstanding)) {
      throw new BadRequestException(
        `Refund amount (${dto.amount}) exceeds the amount actually paid less prior refunds (outstanding refundable: ${moneyToString(outstanding)})`,
      );
    }
    if (dto.cancelToo && amountExact.isLessThan(outstanding)) {
      throw new BadRequestException(
        `Refund with cancel requires a FULL refund: ${moneyToString(subMoney(outstanding, amountExact))} would still be outstanding after this partial refund of ${dto.amount}. Refund the full outstanding balance to cancel atomically.`,
      );
    }
    return {
      amountExact,
      order,
      targetStatusId,
      refundGatewayCode,
      refundAccountId,
      outstandingOf,
    };
  }

  private async createRefundTx(
    tx: { query: (sql: string, params?: unknown[]) => Promise<Row[]> },
    tenantId: string,
    dto: Parameters<RefundsDrizzleRepository['createRefund']>[1],
    recordedBy?: string,
    actorEmail?: string,
    dispatchPlan?: DispatchCancelPlan,
  ) {
    const {
      amountExact,
      order,
      targetStatusId,
      refundGatewayCode,
      refundAccountId,
      outstandingOf,
    } = await this.resolveCreateGuards(tx, tenantId, dto);

    // Plain/target refunds and cancelToo without a prepared
    // plan keep the active-dispatch guard. A prepared plan
    // means prepare() already pushed those cancels; the
    // under-lock re-check below refuses any dispatch that
    // appeared after prepare (pinned hardening).
    if (!dto.cancelToo || !dispatchPlan) {
      const dispatchRows = await tx.query(
        `SELECT status::text AS status FROM "Dispatch" ` +
          `WHERE tenant_id = $1 AND "orderId" = $2 AND status <> 'CANCELLED' LIMIT 1`,
        [tenantId, dto.orderId],
      );
      if (dispatchRows[0]) {
        throw new BadRequestException(
          `Cannot process refund while order has active dispatch (${dispatchRows[0].status as string}). Please cancel the dispatch first.`,
        );
      }
    }

    type Alloc = {
      paymentId: string;
      amount: MoneyValue;
      gatewayCode?: string | null;
      accountId?: string | null;
      account?: string | null;
    };
    const explicitIds = dto.sourcePaymentIds?.length
      ? [...new Set(dto.sourcePaymentIds)]
      : dto.sourcePaymentId
        ? [dto.sourcePaymentId]
        : undefined;
    const resolveAllocations = async (): Promise<Alloc[]> => {
      const rows = await tx.query(
        `SELECT id, "orderId", status::text AS status, amount::text AS amount, ` +
          `"gatewayCode", "accountId", account FROM "Payment" ` +
          `WHERE tenant_id = $1 AND id = ANY($2)`,
        [tenantId, explicitIds],
      );
      if (rows.length !== explicitIds!.length) {
        throw new BadRequestException(
          'One or more source payments were not found.',
        );
      }
      const byId = new Map(rows.map((r) => [r.id as string, r]));
      const remainders = new Map<string, MoneyValue>();
      let totalRemainder = money('0');
      for (const id of explicitIds!) {
        const row = byId.get(id)!;
        if (row.orderId !== dto.orderId) {
          throw new BadRequestException(
            'All source payments must belong to the same order.',
          );
        }
        if (row.status !== 'PAID') {
          throw new BadRequestException(
            'pending rows must be approved or failed first — only PAID payment rows can be refunded.',
          );
        }
        const agg = await tx.query(
          `SELECT COALESCE(SUM(amount), 0)::text AS total FROM "Refund" ` +
            `WHERE tenant_id = $1 AND "sourcePaymentId" = $2 ` +
            `AND status IN ('pending', 'approved', 'completed')`,
          [tenantId, id],
        );
        const remainder = subMoney(
          row.amount as string,
          agg[0].total as string,
        );
        remainders.set(id, remainder);
        totalRemainder = addMoney(totalRemainder, remainder);
      }
      if (amountExact.isGreaterThan(totalRemainder)) {
        throw new BadRequestException(
          `Refund amount (${dto.amount}) exceeds the remaining refundable amount for the selected payment rows (remainder: ${moneyToString(totalRemainder)}).`,
        );
      }
      const allocations: Alloc[] = [];
      let remaining = amountExact;
      for (const id of explicitIds!) {
        if (!remaining.isGreaterThan(0)) break;
        const cap = remainders.get(id) ?? money('0');
        const take = cap.isLessThan(remaining) ? cap : remaining;
        if (take.isGreaterThan(0)) {
          const src = byId.get(id)!;
          allocations.push({
            paymentId: id,
            amount: take,
            gatewayCode: src.gatewayCode as string | null,
            accountId: src.accountId as string | null,
            account: src.account as string | null,
          });
          remaining = subMoney(remaining, take);
        }
      }
      return allocations;
    };
    let allocations: Alloc[] | undefined;
    if (explicitIds) allocations = await resolveAllocations();

    let sourcePaymentId = dto.sourcePaymentId;
    if (!sourcePaymentId && !allocations) {
      const consumedRows = await tx.query(
        `SELECT "sourcePaymentId" FROM "Refund" WHERE tenant_id = $1 ` +
          `AND "orderId" = $2 AND status = 'completed' ` +
          `AND "sourcePaymentId" IS NOT NULL`,
        [tenantId, dto.orderId],
      );
      const consumed = new Set(consumedRows.map((r) => r.sourcePaymentId));
      const candidate = await tx.query(
        `SELECT id FROM "Payment" WHERE tenant_id = $1 ` +
          `AND "orderId" = $2 AND status = 'PAID' ` +
          `ORDER BY "createdAt" ASC, id ASC LIMIT 1`,
        [tenantId, dto.orderId],
      );
      sourcePaymentId =
        candidate[0] && !consumed.has(candidate[0].id)
          ? (candidate[0].id as string)
          : undefined;
    }
    let singleSource: {
      gatewayCode?: string | null;
      accountId?: string | null;
      account?: string | null;
    } | null = null;
    if (!allocations && sourcePaymentId) {
      const srcRows = await tx.query(
        `SELECT "gatewayCode", "accountId", account FROM "Payment" ` +
          `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, sourcePaymentId],
      );
      singleSource = srcRows[0]
        ? {
            gatewayCode: srcRows[0].gatewayCode as string | null,
            accountId: srcRows[0].accountId as string | null,
            account: srcRows[0].account as string | null,
          }
        : null;
    }

    // Race guard: lock the order row (tenant predicate — a
    // cross-tenant id locks nothing), re-apply caps under lock.
    const locked = await tx.query(
      `SELECT id, timeline FROM "Order" ` +
        `WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
      [tenantId, dto.orderId],
    );
    if (!locked[0]) throw new NotFoundException('Order not found');
    const outstandingNow = await outstandingOf();
    if (amountExact.isGreaterThan(outstandingNow)) {
      throw new BadRequestException(
        `Refund amount (${dto.amount}) exceeds the amount actually paid less prior refunds (outstanding refundable: ${moneyToString(outstandingNow)})`,
      );
    }
    if (dto.cancelToo && amountExact.isLessThan(outstandingNow)) {
      throw new BadRequestException(
        `Refund with cancel requires a FULL refund: ${moneyToString(subMoney(outstandingNow, amountExact))} would still be outstanding after this partial refund of ${dto.amount}. Refund the full outstanding balance to cancel atomically.`,
      );
    }
    if (dto.cancelToo && dispatchPlan) {
      const stray = await tx.query(
        `SELECT status::text AS status FROM "Dispatch" ` +
          `WHERE tenant_id = $1 AND "orderId" = $2 ` +
          `AND status <> 'CANCELLED' AND id <> ALL($3) LIMIT 1`,
        [
          tenantId,
          dto.orderId,
          dispatchPlan.outcomes.map((o) => o.dispatchId),
        ],
      );
      if (stray[0]) {
        throw new BadRequestException(
          `Cannot process refund while order has active dispatch (${stray[0].status as string}). Please cancel the dispatch first.`,
        );
      }
    }
    if (explicitIds) allocations = await resolveAllocations();

    const isBulk = !!allocations && allocations.length > 1;
    const mirrors: { paymentId: string; sourcePaymentId: string | null }[] = [];
    const createdRefunds: unknown[] = [];
    const refundEntries: Record<string, unknown>[] = [];
    const at = new Date().toISOString();
    const actor = actorEmail || 'system';

    const writeSlice = async (
      sliceAmount: MoneyValue,
      pinId?: string,
      source?: Alloc | typeof singleSource,
    ) => {
      const sliceGatewayCode = source?.gatewayCode || refundGatewayCode;
      const sliceAccountId = source?.accountId ?? refundAccountId;
      const sliceMethod = source?.account || dto.method;
      const persisted = moneyToString(roundMoney(sliceAmount));
      const refundRows = await tx.query(
        `INSERT INTO "Refund" (tenant_id, id, "orderId", amount, reason, ` +
          `status, notes, method, "exchangeOrderId", "sourcePaymentId", ` +
          `"createdAt", "updatedAt") VALUES ($1, gen_random_uuid(), $2, ` +
          `$3::numeric, $4, 'pending', $5, $6, $7, $8, ${NOW_UTC}, ${NOW_UTC}) ` +
          `RETURNING ${REFUND_SCALAR_COLUMNS.replaceAll('r.', '"Refund".')}`,
        [
          tenantId,
          dto.orderId,
          persisted,
          dto.reason,
          dto.notes ?? null,
          sliceMethod,
          dto.exchangeOrderId ?? null,
          pinId ?? null,
        ],
      );
      const paymentRows = await tx.query(
        `INSERT INTO "Payment" (tenant_id, id, "orderId", "gatewayCode", ` +
          `"accountId", amount, account, status, notes, "recordedBy", ` +
          `"submittedBy", "recordedAt", "createdAt") VALUES ($1, ` +
          `gen_random_uuid(), $2, $3, $4, $5::numeric, $6, 'PAID', $7, ` +
          `$8, $8, ($9::timestamptz AT TIME ZONE 'UTC'), ${NOW_UTC}) ` +
          `RETURNING id`,
        [
          tenantId,
          dto.orderId,
          sliceGatewayCode,
          sliceAccountId,
          moneyToString(roundMoney(sliceAmount).negated()),
          sliceMethod,
          dto.reason,
          recordedBy ? `staff:${recordedBy}` : null,
          at,
        ],
      );
      mirrors.push({
        paymentId: paymentRows[0].id as string,
        sourcePaymentId: pinId ?? null,
      });
      refundEntries.push({
        type: 'refund',
        amount: Number(persisted),
        method: sliceMethod,
        reason: dto.reason,
        ...(pinId ? { sourcePaymentId: pinId } : {}),
        timestamp: at,
        performedBy: actor,
      });
      createdRefunds.push(
        mapRefund({
          ...refundRows[0],
          order__displayId: order.displayId,
          processor__id: null,
        }),
      );
    };

    if (allocations?.length) {
      for (const alloc of allocations) {
        await writeSlice(alloc.amount, alloc.paymentId, alloc);
      }
    } else {
      await writeSlice(amountExact, sourcePaymentId, singleSource);
    }

    const current = Array.isArray(locked[0].timeline)
      ? [...(locked[0].timeline as unknown[])]
      : [];
    if (dto.cancelToo) {
      // Packet29-A atomic cancel, Prisma leg order: Cancelled
      // status lookup, timeline (refund + cancel entries),
      // order write, stock release leaf, dispatch apply twin —
      // all in this tx. The release leaf re-locks the order row
      // (same tx, re-entrant) and claims stock exactly once;
      // dispatch apply appends its audit entries last because
      // the order write replaces the timeline column.
      const cancelledRows = await tx.query(
        `SELECT id, name FROM "OrderStatus" ` +
          `WHERE tenant_id = $1 AND name = 'Cancelled' ` +
          `ORDER BY "createdAt" ASC, id ASC LIMIT 1`,
        [tenantId],
      );
      if (!cancelledRows[0]) {
        throw new BadRequestException('Cancelled status not configured');
      }
      current.push(...refundEntries, {
        status: 'Cancelled',
        timestamp: at,
        note: `Cancelled atomically with refund (${dto.reason})`,
        performedBy: actor,
      });
      await tx.query(
        `UPDATE "Order" SET timeline = $3::jsonb, "statusId" = $4, ` +
          `"paymentStatus" = 'REFUNDED', "updatedAt" = ${NOW_UTC} ` +
          `WHERE tenant_id = $1 AND id = $2`,
        [
          tenantId,
          dto.orderId,
          JSON.stringify(current),
          cancelledRows[0].id as string,
        ],
      );
      await restoreForOrderInTx(tx, tenantId, {
        orderId: dto.orderId,
        referencePrefix: 'cancel',
        performedBy: recordedBy,
      });
      if (dispatchPlan) {
        await applyDispatchCancelInTx(tx, tenantId, dispatchPlan, recordedBy);
      }
    } else if (targetStatusId) {
      current.push(...refundEntries);
      // Exact twin of Prisma's post-commit leg: Σ approved/
      // completed refunds (the just-created pending slices are
      // excluded, exactly as on the Prisma path) vs order total,
      // bignumber-exact instead of float.
      const agg = await tx.query(
        `SELECT COALESCE(SUM(amount), 0)::text AS total FROM "Refund" ` +
          `WHERE tenant_id = $1 AND "orderId" = $2 ` +
          `AND status IN ('completed', 'approved')`,
        [tenantId, dto.orderId],
      );
      const isFullRefund = !money(agg[0].total as string).isLessThan(
        order.total as string,
      );
      await tx.query(
        `UPDATE "Order" SET timeline = $3::jsonb, "statusId" = $4, ` +
          `"paymentStatus" = $5, "updatedAt" = ${NOW_UTC} ` +
          `WHERE tenant_id = $1 AND id = $2`,
        [
          tenantId,
          dto.orderId,
          JSON.stringify(current),
          targetStatusId,
          isFullRefund ? 'REFUNDED' : 'PARTIAL_REFUNDED',
        ],
      );
    } else {
      current.push(...refundEntries);
      await tx.query(
        `UPDATE "Order" SET timeline = $3::jsonb, "updatedAt" = ${NOW_UTC} ` +
          `WHERE tenant_id = $1 AND id = $2`,
        [tenantId, dto.orderId, JSON.stringify(current)],
      );
    }
    return {
      refund: isBulk ? createdRefunds : createdRefunds[0],
      mirrors,
    };
  }

  /**
   * pending->approved / approved->completed only (service
   * enforces the branch; transition validity re-checked under
   * the refund row lock). Completed recomputes the order
   * paymentStatus from exact sums. Pinned divergences: row-lock
   * serialization (a raced second transition 400s on the fresh
   * status instead of overwriting), exact >= comparison,
   * updatedAt DB clock; processedAt keeps the app clock.
   */
  async transitionRefund(
    tenantId: string,
    id: string,
    status: 'approved' | 'completed',
    processedBy: string,
    notes: string | null | undefined,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `SELECT id, "orderId", status, notes FROM "Refund" ` +
              `WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
            [tenantId, id],
          );
          const refund = rows[0];
          if (!refund) throw new NotFoundException('Refund not found');
          if (status === 'completed') {
            const dispatchRows = await tx.query(
              `SELECT status::text AS status FROM "Dispatch" ` +
                `WHERE tenant_id = $1 AND "orderId" = $2 ` +
                `AND status <> 'CANCELLED' LIMIT 1`,
              [tenantId, refund.orderId],
            );
            if (dispatchRows[0]) {
              throw new BadRequestException(
                `Cannot process refund while order has active dispatch (${dispatchRows[0].status as string}). Please cancel the dispatch first.`,
              );
            }
          }
          const allowed: Record<string, string[]> = {
            pending: ['approved', 'rejected'],
            approved: ['completed', 'rejected'],
            completed: [],
            rejected: [],
          };
          const from = refund.status as string;
          if (!allowed[from]?.includes(status)) {
            throw new BadRequestException(
              `Cannot transition from "${from}" to "${status}". Allowed: ${allowed[from]?.join(', ') || 'none'}`,
            );
          }
          const updatedRows = await tx.query(
            `UPDATE "Refund" AS r SET status = $3, "processedBy" = $4, ` +
              `"processedAt" = ($5::timestamptz AT TIME ZONE 'UTC'), ` +
              `notes = $6, "updatedAt" = ${NOW_UTC} ` +
              `WHERE r.tenant_id = $1 AND r.id = $2 AND r.status = $7 ` +
              `RETURNING ${REFUND_SCALAR_COLUMNS}`,
            [
              tenantId,
              id,
              status,
              processedBy,
              new Date().toISOString(),
              notes ?? (refund.notes as string | null),
              from,
            ],
          );
          if (!updatedRows.length)
            throw codedErrorRef('P2025', 'Record to update not found (Refund)');
          if (status === 'completed') {
            const orderRows = await tx.query(
              `SELECT total::text AS total FROM "Order" ` +
                `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
              [tenantId, refund.orderId],
            );
            const sumRows = await tx.query(
              `SELECT COALESCE(SUM(amount), 0)::text AS total FROM "Refund" ` +
                `WHERE tenant_id = $1 AND "orderId" = $2 AND status = 'completed'`,
              [tenantId, refund.orderId],
            );
            const totalRefunded = money(sumRows[0].total as string);
            const orderTotal = money((orderRows[0]?.total as string) ?? '0');
            await tx.query(
              `UPDATE "Order" SET "paymentStatus" = $3, ` +
                `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2`,
              [
                tenantId,
                refund.orderId,
                totalRefunded.isGreaterThanOrEqualTo(orderTotal)
                  ? 'REFUNDED'
                  : 'PARTIAL_REFUNDED',
              ],
            );
          }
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
          return mapRefund({ ...updatedRows[0], ...(rel[0] ?? {}) });
        } catch (err) {
          rethrowMappedRef(err);
        }
      },
      MONEY_OPTIONS,
    );
  }
}
