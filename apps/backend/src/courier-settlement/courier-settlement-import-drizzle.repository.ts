import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  money,
  moneyToString,
  roundMoney,
  type MoneyValue,
} from '../common/finance/money';
import { INSERT_BATCH_SIZE } from './courier-settlement.constants';
import {
  emptyIndexes,
  norm,
  type MatchIndexes,
} from './reconciliation/matcher';
import type { ParseAlias } from './parsing/invoice-parser.service';

/**
 * Packet24-D courier import commit owning closure (flag OFF,
 * granular key 'courier-settlement.import-commit', never
 * extending coarse 'courier-settlement.writes'; coordinator
 * registers + env, with requires:
 * ['customer-credit.grant-spend', 'courier-settlement.writes']
 * — the marginal-overpay grant joins this tx via
 * CustomerCreditService.grantFromOverpaymentDrizzle and the
 * post-commit IMPORTED/MATCHED activity appends are the
 * writes closure; without either, part of the closure would
 * stay on Prisma).
 *
 * Scope converted (whole commit closure, exactly-once):
 *  - commitOrSchedule: invoice load + IMPORTING claim
 *    (conditional update, count asserted by caller) +
 *    enqueue-failure restore. The BullMQ enqueue itself is
 *    external and stays OUTSIDE any tx, between claim and
 *    restore/commit, exactly as on the Prisma path.
 *  - commit: invoice load, prepare() decision reads
 *    (duplicate-file probe, column aliases, dispatch/order
 *    match indexes, expected-COD order+payment facts —
 *    read-only txs; file storage read + parsing stay
 *    OUTSIDE any tx, exactly as today), then ONE money
 *    withTenant tx: invoice row lock + state/rows
 *    idempotency guard, settlement rows (batched), exception
 *    rows (batched), settlement PAID payments
 *    (transactionId '<invoiceId>:<orderId>' idempotency,
 *    pre-check + unique), marginal-overpay customer-credit
 *    grant in the same tx, invoice stamp. No order-status
 *    or stock legs exist in this closure (census: commit
 *    never writes Order.statusId / stock; settlement money
 *    is the Payment + credit legs above).
 *  - import processor stage/release autocommits.
 * Post-commit activity appends stay in
 * CourierSettlementActivityService (own closure, above).
 *
 * PINNED Prisma (refused, census): analyze() (draft header
 * create + OrderCounter display-id tx + storage write +
 * preview previous-settlements reads), previewFor(),
 * ingest() (= analyze + commit; its analyze leg stays
 * Prisma, the commit leg follows this flag — no shared tx
 * exists between them today, so nothing splits), and the
 * source-class adjustment rematch closure. Converting
 * analyze alone would not move any exactly-once leg.
 *
 * Exact money (DEC-13 / Boss #32): parser money arrives as
 * JS numbers (already float); finite values convert via
 * their shortest decimal string into bignumber and round
 * HALF_UP once at the persist boundary. Settled-per-order
 * is an exact sum rounded once (Prisma float-rounds after
 * every row — pinned 3dp divergence class, e.g. two 0.005
 * rows). paidBefore for the credit grant is an exact sum
 * of DB decimal text (Prisma float-sums Number(amount)).
 * Non-finite parser money (NaN/Infinity fail-closed rows)
 * is preserved verbatim into the numeric columns, never
 * coerced to 0; the settlement gate keeps Prisma's num()
 * semantics (non-finite collected never books).
 *
 * Atomicity/idempotency hardening (pinned divergences):
 * invoice SELECT ... FOR UPDATE + in-tx state recheck
 * (Prisma checks state/count only; concurrent double
 * commit on Prisma loses on the [invoiceId,rowNumber] /
 * payment unique with P2002, here the loser waits on the
 * lock then gets the same ConflictException a sequential
 * replay gets — exactly one rows/payments/credit set
 * lands); settled orders locked FOR UPDATE in id order
 * before the due snapshot (Prisma reads due unlocked);
 * deterministic id ordering where Prisma order is
 * unspecified (match-index duplicate last-wins, aliases,
 * expected-COD payments); DB tx clock for
 * createdAt/updatedAt/matchedAt/recordedAt (Prisma app
 * clock, matchedAt per-row). Preserved: importProgress /
 * importStage are NOT cleared by commit (processor stamps
 * 100/done after), payment notes interpolate the settled
 * amount as a JS number, booked-payment skip, guest /
 * credit-unwired grant skip, DELIVERY-only settlement gate.
 *
 * SQL-first parameterized pure SQL on tx.query, withTenant
 * RLS + explicit tenant_id = $1 on every table/join.
 * Errors surface (23505->P2002, 23503->P2003); flag-off is
 * the rollback. Selection lives in the import service /
 * processor via courierSettlementImportCommitDrizzle().
 */

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };
type Col = [field: string, expr?: string, kind?: 'date' | 'dec'];

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const MONEY_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'money',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
const wall = (d: Date) => d.toISOString().replace('Z', '');

function cols(alias: string, spec: Col[]): string {
  return spec
    .map(([f, e, k]) => {
      const base = e ? e.replaceAll('@', alias) : `${alias}."${f}"`;
      const sql =
        k === 'date'
          ? `(${base} AT TIME ZONE 'UTC')`
          : k === 'dec'
            ? `${base}::text`
            : base;
      return `${sql} AS "${f}"`;
    })
    .join(', ');
}

function mapRow(row: Row, spec: Col[]): any {
  const out: Row = {};
  for (const [f, , k] of spec) {
    const v = row[f];
    out[f] =
      v === null || v === undefined
        ? null
        : k === 'date'
          ? v instanceof Date
            ? v
            : new Date(v as string)
          : k === 'dec'
            ? new Prisma.Decimal(v as string)
            : v;
  }
  return out;
}

/** CourierSettlementInvoice scalars, schema order. */
const INVOICE: Col[] = [
  ['tenantId', '@.tenant_id'], ['id'], ['displayId'], ['courier'],
  ['provider'], ['credentialSetId'], ['invoiceNo'],
  ['invoiceDate', undefined, 'date'], ['rowCount'],
  ['fileStorageId'], ['fileOriginalName'], ['fileSha256'],
  ['fileMime'], ['fileSize'], ['rawTotals'], ['sourceHeaders'],
  ['effectiveTotals'], ['isRevision'], ['revisionOfId'],
  ['supersedesInvoiceId'], ['state', '@.state::text'],
  ['importProgress'], ['importStage'], ['finalizingToken'],
  ['finalizingStartedAt', undefined, 'date'],
  ['finalizedAt', undefined, 'date'], ['finalizedBy'],
  ['journalEntryId'],
  ['accountingStatus', '@."accountingStatus"::text'],
  ['accountingError'],
  ['accountingAttemptedAt', undefined, 'date'],
  ['accountingAttemptedBy'], ['version'],
  ['createdAt', undefined, 'date'], ['updatedAt', undefined, 'date'],
];

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  const causeCode = (err as { cause?: { code?: string } })?.cause?.code;
  const sqlstate = code === '23505' || code === '23503' ? code : causeCode;
  if (sqlstate === '23505')
    throw codedError('P2002', 'Unique constraint failed', err);
  if (sqlstate === '23503')
    throw codedError('P2003', 'Foreign key constraint failed', err);
  throw err;
}

/**
 * Exact persist text for parser money. Finite: shortest
 * decimal string -> bignumber -> HALF_UP 2dp once.
 * Non-finite fail-closed values pass through verbatim
 * (Postgres numeric NaN/Infinity), as Prisma.Decimal did.
 */
export function exactImportMoneyText(v: number): string {
  if (Number.isNaN(v)) return 'NaN';
  if (v === Infinity) return 'Infinity';
  if (v === -Infinity) return '-Infinity';
  return moneyToString(roundMoney(money(String(v))));
}

export interface ImportRowInput {
  rowNumber: number;
  rowClass: string;
  rowKind: string;
  consignmentId: string | null;
  orderId: string | null;
  dispatchId: string | null;
  credentialSetId: string | null;
  identifier: string | null;
  declaredCollected: number;
  declaredCharges: number;
  declaredNet: number;
  declaredResidual: number;
  effectiveCollected: number;
  effectiveCharges: number;
  effectiveNet: number;
  effectiveResidual: number;
  matchMethod: string;
  matched: boolean;
  matchContext: unknown;
  rawJson: unknown;
  normalized: unknown;
  reviewState: string;
}

export interface ImportExceptionInput {
  /** null = invoice-level finding */
  rowNumber: number | null;
  orderId: string | null;
  dispatchId: string | null;
  ruleId: string;
  severity: string;
  blocked: boolean;
  message: string;
  context: unknown;
}

export interface SettlementRowInput {
  rowClass: string;
  rowKind: string;
  orderId: string | null;
  effectiveCollected: number;
}

export type ImportGrantHook = (
  tx: Tx,
  args: {
    customerId: string;
    orderId: string;
    paymentId: string;
    orderTotal: string;
    paidBefore: string;
    newAmount: string;
    isPaid: boolean;
  },
) => Promise<unknown>;

export interface CommitImportInput {
  invoiceId: string;
  /** states commit() accepts (drafts + IMPORTING) */
  acceptedStates: string[];
  state: string;
  rowCount: number;
  provider: string;
  courier: string;
  credentialSetId: string | null;
  invoiceNo: string | null;
  invoiceDate: Date;
  sourceHeaders: unknown;
  rows: ImportRowInput[];
  exceptions: ImportExceptionInput[];
  settlementRows: SettlementRowInput[];
  actor?: string | null;
  /** absent = credit service unwired; grant skipped (Prisma parity) */
  grant?: ImportGrantHook;
}

export interface ExpectedOrderFact {
  id: string;
  paymentOptionType: string | null;
  paymentStatus: string | null;
  trashedAt: Date | null;
  totalText: string;
  statusName: string | null;
  payments: {
    amountText: string;
    gatewayCode: string;
    status: string;
    appliedCreditAmountText: string | null;
  }[];
}

const jsonParam = (v: unknown): string | null =>
  v === undefined || v === null ? null : JSON.stringify(v);

/** Batched multi-row INSERT; $1 is always the tenant id. */
async function insertBatch(
  tx: Tx,
  table: string,
  columns: string[],
  casts: (string | null)[],
  rows: unknown[][],
): Promise<void> {
  for (let i = 0; i < rows.length; i += INSERT_BATCH_SIZE) {
    const chunk = rows.slice(i, i + INSERT_BATCH_SIZE);
    const params: unknown[] = [];
    const tuples = chunk.map((row) => {
      const placeholders = row.map((value, j) => {
        if (
          value !== null &&
          typeof value === 'object' &&
          'literal' in (value as Record<string, unknown>)
        ) {
          return (value as { literal: string }).literal;
        }
        params.push(value);
        const cast = casts[j];
        return cast ? `$${params.length}::${cast}` : `$${params.length}`;
      });
      return `(${placeholders.join(', ')})`;
    });
    await tx.query(
      `INSERT INTO "${table}" (${columns.join(', ')}) VALUES ${tuples.join(', ')}`,
      params,
    );
  }
}

export class CourierSettlementImportDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private read<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn as never, READ_OPTIONS);
  }

  private write<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn as never, WRITE_OPTIONS);
  }

  /** Full invoice row or null (commit / commitOrSchedule load). */
  async getInvoice(tenantId: string, invoiceId: string): Promise<any | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${cols('i', INVOICE)} FROM "CourierSettlementInvoice" i ` +
          `WHERE i.tenant_id = $1 AND i.id = $2 LIMIT 1`,
        [tenantId, invoiceId],
      );
      return rows.length ? mapRow(rows[0], INVOICE) : null;
    });
  }

  /** commitOrSchedule claim: draft -> IMPORTING, conditional. */
  async claimImporting(
    tenantId: string,
    invoiceId: string,
    draftStates: string[],
  ): Promise<number> {
    try {
      return await this.write(tenantId, async (tx) => {
        const rows = await tx.query(
          `UPDATE "CourierSettlementInvoice" SET state = 'IMPORTING'::"CourierSettlementInvoiceState", ` +
            `"importProgress" = 5, "importStage" = 'queued', "updatedAt" = ${NOW_UTC} ` +
            `WHERE tenant_id = $1 AND id = $2 AND state::text = ANY($3::text[]) ` +
            `RETURNING id`,
          [tenantId, invoiceId, draftStates],
        );
        return rows.length;
      });
    } catch (e) {
      rethrowMapped(e);
    }
  }

  /** Enqueue-failure restore (Prisma update: missing row = P2025). */
  async restoreAfterEnqueueFailure(
    tenantId: string,
    invoiceId: string,
    previousState: string,
  ): Promise<void> {
    try {
      await this.write(tenantId, async (tx) => {
        const rows = await tx.query(
          `UPDATE "CourierSettlementInvoice" SET state = $3::"CourierSettlementInvoiceState", ` +
            `"importProgress" = 0, "importStage" = NULL, "updatedAt" = ${NOW_UTC} ` +
            `WHERE tenant_id = $1 AND id = $2 RETURNING id`,
          [tenantId, invoiceId, previousState],
        );
        if (!rows.length)
          throw codedError('P2025', 'Record to update not found');
      });
    } catch (e) {
      rethrowMapped(e);
    }
  }

  /** Processor progress stamp (updateMany: count ignored). */
  async stageImport(
    tenantId: string,
    invoiceId: string,
    progress: number,
    stage: string,
  ): Promise<void> {
    await this.write(tenantId, async (tx) => {
      await tx.query(
        `UPDATE "CourierSettlementInvoice" SET "importProgress" = $3, ` +
          `"importStage" = $4, "updatedAt" = ${NOW_UTC} ` +
          `WHERE tenant_id = $1 AND id = $2`,
        [tenantId, invoiceId, progress, stage],
      );
    });
  }

  /** Processor failure release: IMPORTING -> previous state. */
  async releaseImportClaim(
    tenantId: string,
    invoiceId: string,
    previousState: string,
  ): Promise<void> {
    await this.write(tenantId, async (tx) => {
      await tx.query(
        `UPDATE "CourierSettlementInvoice" SET state = $3::"CourierSettlementInvoiceState", ` +
          `"importProgress" = 0, "importStage" = 'failed', "updatedAt" = ${NOW_UTC} ` +
          `WHERE tenant_id = $1 AND id = $2 AND state = 'IMPORTING'::"CourierSettlementInvoiceState"`,
        [tenantId, invoiceId, previousState],
      );
    });
  }

  /** prepare(): same bytes already imported/drafted elsewhere. */
  async duplicateExists(
    tenantId: string,
    sha256: string,
    selfId?: string,
  ): Promise<boolean> {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId, sha256];
      let self = '';
      if (selfId) {
        params.push(selfId);
        self = ` AND i.id <> $3`;
      }
      const rows = await tx.query(
        `SELECT i.id FROM "CourierSettlementInvoice" i ` +
          `WHERE i.tenant_id = $1 AND i."fileSha256" = $2 ` +
          `AND i."isRevision" = false AND i.state <> 'DISCARDED'::"CourierSettlementInvoiceState"${self} ` +
          `LIMIT 1`,
        params,
      );
      return rows.length > 0;
    });
  }

  /** prepare(): active column aliases (take 500). */
  async loadAliases(tenantId: string): Promise<ParseAlias[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT a.courier, a."sourceHeader", a.field, a.active ` +
          `FROM "CourierSettlementColumnAlias" a ` +
          `WHERE a.tenant_id = $1 AND a.active = true ` +
          `ORDER BY a.id ASC LIMIT 500`,
        [tenantId],
      );
      return rows as unknown as ParseAlias[];
    });
  }

  /** prepare(): dispatch + order match indexes (no identifier = no rows). */
  async buildMatchIndexes(
    tenantId: string,
    ids: { consignments: string[]; displayIds: string[]; trackings: string[] },
  ): Promise<MatchIndexes> {
    const indexes = emptyIndexes();
    return this.read(tenantId, async (tx) => {
      if (ids.consignments.length || ids.trackings.length) {
        const dispatches = await tx.query(
          `SELECT d.id, d."orderId", d."consignmentId", d."trackingCode", d."credentialSetId" ` +
            `FROM "Dispatch" d WHERE d.tenant_id = $1 AND (` +
            `($2::text[] IS NOT NULL AND d."consignmentId" = ANY($2::text[])) OR ` +
            `($3::text[] IS NOT NULL AND d."trackingCode" = ANY($3::text[]))) ` +
            `ORDER BY d.id ASC`,
          [
            tenantId,
            ids.consignments.length ? ids.consignments : null,
            ids.trackings.length ? ids.trackings : null,
          ],
        );
        for (const d of dispatches) {
          if (!d.orderId) continue;
          const ref = {
            id: d.id as string,
            orderId: d.orderId as string,
            credentialSetId: (d.credentialSetId as string | null) ?? null,
          };
          if (d.consignmentId)
            indexes.dispatchByConsignment.set(norm(d.consignmentId as string), ref);
          if (d.trackingCode)
            indexes.dispatchByTracking.set(norm(d.trackingCode as string), ref);
        }
      }
      if (ids.displayIds.length || ids.consignments.length || ids.trackings.length) {
        const orders = await tx.query(
          `SELECT o.id, o."displayId", o."courierConsignmentId", o."courierTrackingCode" ` +
            `FROM "Order" o WHERE o.tenant_id = $1 AND (` +
            `($2::text[] IS NOT NULL AND o."displayId" = ANY($2::text[])) OR ` +
            `($3::text[] IS NOT NULL AND o."courierConsignmentId" = ANY($3::text[])) OR ` +
            `($4::text[] IS NOT NULL AND o."courierTrackingCode" = ANY($4::text[]))) ` +
            `ORDER BY o.id ASC`,
          [
            tenantId,
            ids.displayIds.length ? ids.displayIds : null,
            ids.consignments.length ? ids.consignments : null,
            ids.trackings.length ? ids.trackings : null,
          ],
        );
        for (const o of orders) {
          if (o.displayId)
            indexes.orderByDisplayId.set(norm(o.displayId as string), {
              id: o.id as string,
            });
          if (o.courierConsignmentId)
            indexes.orderByConsignment.set(norm(o.courierConsignmentId as string), {
              id: o.id as string,
            });
          if (o.courierTrackingCode)
            indexes.orderByTracking.set(norm(o.courierTrackingCode as string), {
              id: o.id as string,
            });
        }
      }
      return indexes;
    });
  }

  /** prepare(): expected-COD facts for matched orders. */
  async expectedOrderFacts(
    tenantId: string,
    orderIds: string[],
  ): Promise<ExpectedOrderFact[]> {
    const ids = [...new Set(orderIds)];
    if (!ids.length) return [];
    return this.read(tenantId, async (tx) => {
      const orders = await tx.query(
        `SELECT o.id, o."paymentOptionType"::text AS "paymentOptionType", ` +
          `o."paymentStatus"::text AS "paymentStatus", ` +
          `(o."trashedAt" AT TIME ZONE 'UTC') AS "trashedAt", ` +
          `o.total::text AS total, s.name AS "statusName" ` +
          `FROM "Order" o ` +
          `LEFT JOIN "OrderStatus" s ON s.tenant_id = $1 AND s.id = o."statusId" ` +
          `WHERE o.tenant_id = $1 AND o.id = ANY($2::text[]) ORDER BY o.id ASC`,
        [tenantId, ids],
      );
      if (!orders.length) return [];
      const payments = await tx.query(
        `SELECT p."orderId", p.amount::text AS amount, p."gatewayCode", ` +
          `p.status::text AS status, p."appliedCreditAmount"::text AS "appliedCreditAmount" ` +
          `FROM "Payment" p WHERE p.tenant_id = $1 AND p."orderId" = ANY($2::text[]) ` +
          `ORDER BY p.id ASC`,
        [tenantId, orders.map((o) => o.id as string)],
      );
      const byOrder = new Map<string, ExpectedOrderFact['payments']>();
      for (const p of payments) {
        const list = byOrder.get(p.orderId as string) ?? [];
        list.push({
          amountText: p.amount as string,
          gatewayCode: p.gatewayCode as string,
          status: p.status as string,
          appliedCreditAmountText:
            (p.appliedCreditAmount as string | null) ?? null,
        });
        byOrder.set(p.orderId as string, list);
      }
      return orders.map((o) => ({
        id: o.id as string,
        paymentOptionType: (o.paymentOptionType as string | null) ?? null,
        paymentStatus: (o.paymentStatus as string | null) ?? null,
        trashedAt:
          o.trashedAt === null || o.trashedAt === undefined
            ? null
            : o.trashedAt instanceof Date
              ? o.trashedAt
              : new Date(o.trashedAt as string),
        totalText: o.total as string,
        statusName: (o.statusName as string | null) ?? null,
        payments: byOrder.get(o.id as string) ?? [],
      }));
    });
  }

  /**
   * The commit write closure: ONE money withTenant tx —
   * invoice lock/guard, rows, exceptions, settlement
   * payments + credit grant, invoice stamp. Returns the
   * updated invoice (full Prisma scalar shape).
   */
  async commitImport(tenantId: string, input: CommitImportInput): Promise<any> {
    try {
      return await this.database.withTenant(
        tenantId,
        async (tx) => {
          const locked = await tx.query(
            `SELECT i.state::text AS state FROM "CourierSettlementInvoice" i ` +
              `WHERE i.tenant_id = $1 AND i.id = $2 FOR UPDATE`,
            [tenantId, input.invoiceId],
          );
          if (!locked.length)
            throw codedError('P2025', 'Record to update not found');
          if (!input.acceptedStates.includes(locked[0].state as string)) {
            throw new ConflictException(
              'This invoice has already been imported.',
            );
          }
          const existing = await tx.query(
            `SELECT count(*)::text AS n FROM "CourierSettlementRow" r ` +
              `WHERE r.tenant_id = $1 AND r."invoiceId" = $2`,
            [tenantId, input.invoiceId],
          );
          if (Number(existing[0]?.n ?? 0) > 0) {
            throw new ConflictException(
              'This invoice has already been imported.',
            );
          }

          // ── persistRows twin: batched rows, then exceptions ──
          const rowIdByNumber = new Map<number, string>();
          const rowValues = input.rows.map((r) => {
            const id = randomUUID();
            rowIdByNumber.set(r.rowNumber, id);
            return [
              tenantId, id, input.invoiceId, r.rowNumber, r.rowClass,
              r.rowKind, r.consignmentId, r.orderId, r.dispatchId,
              r.credentialSetId, r.identifier,
              exactImportMoneyText(r.declaredCollected),
              exactImportMoneyText(r.declaredCharges),
              exactImportMoneyText(r.declaredNet),
              exactImportMoneyText(r.declaredResidual),
              exactImportMoneyText(r.effectiveCollected),
              exactImportMoneyText(r.effectiveCharges),
              exactImportMoneyText(r.effectiveNet),
              exactImportMoneyText(r.effectiveResidual),
              r.matchMethod,
              r.matched ? { literal: NOW_UTC } : null,
              jsonParam(r.matchContext), jsonParam(r.rawJson),
              jsonParam(r.normalized), false, r.reviewState,
              null, null, null,
              { literal: NOW_UTC }, { literal: NOW_UTC },
            ];
          });
          await insertBatch(
            tx,
            'CourierSettlementRow',
            [
              'tenant_id', 'id', '"invoiceId"', '"rowNumber"',
              '"rowClass"', '"rowKind"', '"consignmentId"', '"orderId"',
              '"dispatchId"', '"credentialSetId"', 'identifier',
              '"declaredCollected"', '"declaredCharges"', '"declaredNet"',
              '"declaredResidual"', '"effectiveCollected"',
              '"effectiveCharges"', '"effectiveNet"',
              '"effectiveResidual"', '"matchMethod"', '"matchedAt"',
              '"matchContext"', '"rawJson"', 'normalized',
              '"hasAdjustment"', '"reviewState"',
              '"supersededByRowId"', '"supersededByInvoiceId"',
              '"supersededAt"', '"createdAt"', '"updatedAt"',
            ],
            [
              null, null, null, null,
              '"CourierSettlementRowClass"', '"CourierSettlementRowKind"',
              null, null, null, null, null,
              'numeric', 'numeric', 'numeric', 'numeric',
              'numeric', 'numeric', 'numeric', 'numeric',
              null, null, 'jsonb', 'jsonb', 'jsonb', null, null,
              null, null, null, null, null,
            ],
            rowValues,
          );

          const exceptionValues = input.exceptions.map((e) => [
            tenantId, randomUUID(), input.invoiceId,
            e.rowNumber === null
              ? null
              : (rowIdByNumber.get(e.rowNumber) ?? null),
            e.orderId, e.dispatchId, e.ruleId, e.severity, 'open',
            e.blocked, e.message, jsonParam(e.context), null, null,
            { literal: NOW_UTC }, { literal: NOW_UTC },
          ]);
          await insertBatch(
            tx,
            'CourierSettlementException',
            [
              'tenant_id', 'id', '"invoiceId"', '"rowId"', '"orderId"',
              '"dispatchId"', '"ruleId"', 'severity', 'status', 'blocked',
              'message', 'context', '"resolvedAt"', '"resolvedBy"',
              '"createdAt"', '"updatedAt"',
            ],
            [
              null, null, null, null, null, null, null, null, null,
              null, null, 'jsonb', null, null, null, null,
            ],
            exceptionValues,
          );

          // ── bookSettlementPayments twin ──
          await this.bookSettlementPayments(tx, tenantId, input);

          const updated = await tx.query(
            `UPDATE "CourierSettlementInvoice" SET ` +
              `state = $3::"CourierSettlementInvoiceState", "rowCount" = $4, ` +
              `provider = $5, courier = $6, "credentialSetId" = $7, ` +
              `"invoiceNo" = $8, "invoiceDate" = $9::timestamp, ` +
              `"sourceHeaders" = $10::jsonb, "updatedAt" = ${NOW_UTC} ` +
              `WHERE tenant_id = $1 AND id = $2 ` +
              `RETURNING ${cols('"CourierSettlementInvoice"', INVOICE)}`,
            [
              tenantId, input.invoiceId, input.state, input.rowCount,
              input.provider, input.courier, input.credentialSetId,
              input.invoiceNo, wall(input.invoiceDate),
              jsonParam(input.sourceHeaders),
            ],
          );
          if (!updated.length)
            throw codedError('P2025', 'Record to update not found');
          return mapRow(updated[0], INVOICE);
        },
        MONEY_OPTIONS,
      );
    } catch (e) {
      rethrowMapped(e);
    }
  }

  private async bookSettlementPayments(
    tx: Tx,
    tenantId: string,
    input: CommitImportInput,
  ): Promise<void> {
    const settledByOrder = new Map<string, MoneyValue>();
    for (const rec of input.settlementRows) {
      if (rec.rowClass !== 'DATA' || !rec.orderId) continue;
      // DELIVERY-only money gate (approval_pending never settles).
      if (rec.rowKind !== 'DELIVERY') continue;
      const collected = rec.effectiveCollected;
      // Prisma num(): non-finite collected never books.
      if (!Number.isFinite(collected) || !(collected > 0)) continue;
      settledByOrder.set(
        rec.orderId,
        (settledByOrder.get(rec.orderId) ?? money('0')).plus(
          money(String(collected)),
        ),
      );
    }
    if (settledByOrder.size === 0) return;

    const orderIds = [...settledByOrder.keys()];
    const txnIds = orderIds.map((orderId) => `${input.invoiceId}:${orderId}`);
    const already = await tx.query(
      `SELECT p."transactionId" FROM "Payment" p ` +
        `WHERE p.tenant_id = $1 AND p."transactionId" = ANY($2::text[]) ` +
        `AND p."gatewayCode" = 'courier_settlement'`,
      [tenantId, txnIds],
    );
    const booked = new Set(already.map((p) => p.transactionId as string));

    // Lock settled orders in id order (deadlock-free vs the
    // payments path's order-then-customer order), then take
    // the due snapshot BEFORE creating any payment — exactly
    // the Prisma snapshot point.
    await tx.query(
      `SELECT o.id FROM "Order" o WHERE o.tenant_id = $1 ` +
        `AND o.id = ANY($2::text[]) ORDER BY o.id ASC FOR UPDATE`,
      [tenantId, [...orderIds].sort()],
    );
    const dueOrders = await tx.query(
      `SELECT o.id, o.total::text AS total, o."customerId" FROM "Order" o ` +
        `WHERE o.tenant_id = $1 AND o.id = ANY($2::text[])`,
      [tenantId, orderIds],
    );
    const duePayments = await tx.query(
      `SELECT p."orderId", p.amount::text AS amount, p.status::text AS status ` +
        `FROM "Payment" p WHERE p.tenant_id = $1 AND p."orderId" = ANY($2::text[])`,
      [tenantId, orderIds],
    );
    const paidBeforeByOrder = new Map<string, MoneyValue>();
    for (const p of duePayments) {
      if (p.status !== 'PAID') continue;
      const oid = p.orderId as string;
      paidBeforeByOrder.set(
        oid,
        (paidBeforeByOrder.get(oid) ?? money('0')).plus(
          money(p.amount as string),
        ),
      );
    }
    const dueById = new Map(dueOrders.map((o) => [o.id as string, o]));

    for (const [orderId, settledExact] of settledByOrder) {
      const transactionId = `${input.invoiceId}:${orderId}`;
      if (booked.has(transactionId)) continue;
      const settled = roundMoney(settledExact);
      const settledText = moneyToString(settled);
      const paymentId = randomUUID();
      await tx.query(
        `INSERT INTO "Payment" ` +
          `(tenant_id, id, "orderId", "gatewayCode", "accountId", amount, ` +
          `"transactionId", "providerPaymentId", screenshot, account, ` +
          `"recordedBy", "submittedBy", "recordedAt", status, ` +
          `"verifiedBy", "verifiedAt", "verificationSource", notes, ` +
          `"feeAmount", "sourceOrderId", "appliedCreditAmount", ` +
          `"sourcePaymentId", "journalEntryId", ` +
          `"reversalJournalEntryId", "createdAt") ` +
          `VALUES ($1, $2, $3, 'courier_settlement', NULL, $4::numeric, ` +
          `$5, NULL, NULL, $6, $7, NULL, ${NOW_UTC}, ` +
          `'PAID'::"PaymentStatus", NULL, NULL, NULL, $8, NULL, ` +
          `NULL, NULL, NULL, NULL, NULL, ${NOW_UTC})`,
        [
          tenantId, paymentId, orderId, settledText, transactionId,
          input.courier,
          input.actor ? `staff:${input.actor}` : null,
          `Courier settlement ${input.invoiceId}: ${input.courier} ` +
            `collected ${Number(settledText)}`,
        ],
      );
      const due = dueById.get(orderId);
      const customerId = (due?.customerId as string | null) ?? null;
      if (customerId && input.grant) {
        await input.grant(tx, {
          customerId,
          orderId,
          paymentId,
          orderTotal: due!.total as string,
          paidBefore: moneyToString(
            paidBeforeByOrder.get(orderId) ?? money('0'),
          ),
          newAmount: settledText,
          isPaid: true,
        });
      }
    }
  }
}

// Packet24-D proposed granular key (flag OFF until coordinator
// registers it + env companions, with requires:
// ['customer-credit.grant-spend', 'courier-settlement.writes'];
// ClosureKey cast goes away then).
const IMPORT_COMMIT_KEY = 'courier-settlement.import-commit' as ClosureKey;

export function courierSettlementImportCommitDrizzle(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: CourierSettlementImportDrizzleRepository;
  tenantId: string;
} | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(IMPORT_COMMIT_KEY, tenantId)) return null;
  if (!database) {
    throw new Error(
      'Closure "courier-settlement.import-commit" is enabled but ' +
        'DatabaseService is not wired into CourierSettlementModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return {
    repository: new CourierSettlementImportDrizzleRepository(database),
    tenantId: requireTenantId(),
  };
}
