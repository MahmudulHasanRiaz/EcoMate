import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { Decimal } from '../database/shared-types';
import type { DatabaseService } from '../database/database.service';
import {
  money,
  moneyToString,
  roundMoney,
  type MoneyValue,
} from '../common/finance/money';

/**
 * Drizzle read path for customer-credit (packet16-G, dual-path
 * flag-off, hr-schedule pattern). Pure reads only — 3 sites:
 * balance aggregate (1), getProfile aggregate (1) + entries
 * page (1).
 *
 * Packet22-A money closure 'customer-credit.grant-spend'
 * (flag OFF, granular key): applyCredit whole closure in ONE
 * withTenant money tx (order lock -> order+payments load ->
 * customer lock -> balance aggregate -> clamped spend ->
 * PAID customer_credit payment + negative entry), plus
 * grantInTx, the exact-money marginal-overpay grant that
 * JOINS the caller's TenantTx (payments create/verify money
 * closure, which requires this closure). REFUSED/pinned:
 * the Prisma grantFromOverpayment leg inside
 * courier-settlement import's Prisma $transaction and inside
 * Prisma-path payments — converting the grant alone would
 * split those txs across pools; it converts only when its
 * owning tx converts. Exact money (DEC-13): every amount is
 * decimal text / bignumber, roundMoney HALF_UP once at the
 * persist boundary; due replicates deriveOrderDue's formula
 * exactly (PAID non-courier amount + appliedCreditAmount,
 * row-less PAID owes 0) without its float arithmetic.
 * FOR UPDATE selects carry explicit tenant_id = $1 (Prisma
 * locked by id only under RLS; cross-tenant id now locks
 * nothing and the tenant-scoped load 404s — hardening,
 * golden-pinned). verifiedAt/recordedAt/createdAt use the
 * DB tx clock now() (one instant per tx; Prisma used app
 * clock — documented divergence). The balance() read here
 * is the standalone display read only; it never feeds a
 * write.
 *
 * Shape pinned: entries carry exactly the Prisma findMany
 * scalar set (schema order); amount is ::text ->
 * Prisma.Decimal exact. The aggregate sum is
 * COALESCE(SUM(amount), 0)::text — exact string; the service's
 * existing round2(Number(...)) shaping is shared verbatim on
 * both paths (Prisma _sum null on zero rows maps to the same
 * Number(0)). TIMESTAMP(3) AT TIME ZONE 'UTC'. Ordering mirrors
 * Prisma (createdAt DESC; id DESC only breaks
 * Prisma-unspecified ties).
 *
 * Parameterized pure SQL on tx.query (SQL-first, DEC-1): $1 is
 * the tenant id in every query (explicit tenant_id = $1 defence
 * in depth on top of withTenant RLS). Errors surface; no silent
 * Prisma fallback. Selection lives in CustomerCreditService via
 * ClosureFlagsService ('customer-credit.reads'); this
 * repository is flag-agnostic.
 */

type Col = [field: string, expr?: string, kind?: 'date' | 'dec'];
type Row = Record<string, unknown>;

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
            ? new Decimal(v as string)
            : v;
  }
  return out;
}

/** CustomerCreditEntry scalars, schema order. */
const ENTRY: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['customerId'],
  ['orderId'],
  ['paymentId'],
  ['amount', undefined, 'dec'],
  ['reason'],
  ['createdBy'],
  ['createdAt', undefined, 'date'],
];

/** Payment scalars, schema order (applyCredit return shape). */
const PAYMENT: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['orderId'],
  ['gatewayCode'],
  ['accountId'],
  ['amount', undefined, 'dec'],
  ['transactionId'],
  ['providerPaymentId'],
  ['screenshot'],
  ['account'],
  ['recordedBy'],
  ['submittedBy'],
  ['recordedAt', undefined, 'date'],
  ['status', '@.status::text'],
  ['verifiedBy'],
  ['verifiedAt', undefined, 'date'],
  ['verificationSource'],
  ['notes'],
  ['feeAmount', undefined, 'dec'],
  ['sourceOrderId'],
  ['appliedCreditAmount', undefined, 'dec'],
  ['sourcePaymentId'],
  ['journalEntryId'],
  ['reversalJournalEntryId'],
  ['createdAt', undefined, 'date'],
];

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const MONEY_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'money',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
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

const maxMoney = (a: MoneyValue, b: MoneyValue): MoneyValue =>
  a.isGreaterThan(b) ? a : b;
const minMoney = (a: MoneyValue, b: MoneyValue): MoneyValue =>
  a.isLessThan(b) ? a : b;

/**
 * Exact requested-amount parse. Plain decimal strings keep
 * every digit (the float path lost them); anything else
 * (hex, whitespace-padded junk Number() tolerated) falls
 * back to the JS number's shortest string, mirroring the
 * Prisma guard's Number(amount) acceptance set.
 */
export function exactRequested(amount: number | string): MoneyValue {
  const n = Number(amount);
  if (isNaN(n) || n <= 0) {
    throw new BadRequestException('Credit amount must be a positive number');
  }
  if (typeof amount === 'string') {
    const trimmed = amount.trim();
    if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(trimmed)) {
      return money(trimmed);
    }
  }
  return money(String(n));
}

export class CustomerCreditDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private async sumText(
    tx: Tx,
    tenantId: string,
    customerId: string,
  ): Promise<string> {
    const rows = await tx.query(
      `SELECT COALESCE(SUM(amount), 0)::text AS total ` +
        `FROM "CustomerCreditEntry" ` +
        `WHERE tenant_id = $1 AND "customerId" = $2`,
      [tenantId, customerId],
    );
    return (rows[0]?.total as string) ?? '0';
  }

  /** Exact balance sum as decimal text ('0' when no entries). */
  async balanceSumText(
    tenantId: string,
    customerId: string,
  ): Promise<string> {
    return this.database.withTenant(
      tenantId,
      (tx) => this.sumText(tx, tenantId, customerId),
      READ_OPTIONS,
    );
  }

  /** getProfile inputs: exact sum text + entries newest-first,
   * one read-only tx (Prisma path runs them concurrently). */
  async profile(
    tenantId: string,
    customerId: string,
  ): Promise<{ sumText: string; entries: any[] }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const sumText = await this.sumText(tx, tenantId, customerId);
        const rows = await tx.query(
          `SELECT ${cols('e', ENTRY)} FROM "CustomerCreditEntry" e ` +
            `WHERE e.tenant_id = $1 AND e."customerId" = $2 ` +
            `ORDER BY e."createdAt" DESC, e.id DESC`,
          [tenantId, customerId],
        );
        return { sumText, entries: rows.map((r) => mapRow(r, ENTRY)) };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Marginal overpay grant JOINING the caller's TenantTx
   * (packet22-A). Exact-money twin of grantFromOverpayment:
   * excessAfter - excessBefore clamped >= 0, rounded once.
   * Inputs are exact decimal text from DB columns / the
   * stored payment amount — never JS numbers. Returns the
   * created entry or null when nothing new to grant.
   */
  async grantInTx(
    tx: Tx,
    tenantId: string,
    args: {
      customerId: string;
      orderId: string;
      paymentId: string;
      orderTotal: string;
      paidBefore: string;
      newAmount: string;
      isPaid: boolean;
    },
  ): Promise<any | null> {
    if (!args.isPaid) return null;
    const orderTotal = money(args.orderTotal);
    const paidBefore = money(args.paidBefore);
    const newAmount = money(args.newAmount);
    if (newAmount.isLessThanOrEqualTo(0)) return null;
    const zero = money('0');
    const excessBefore = maxMoney(zero, paidBefore.minus(orderTotal));
    const excessAfter = maxMoney(
      zero,
      paidBefore.plus(newAmount).minus(orderTotal),
    );
    const marginal = roundMoney(excessAfter.minus(excessBefore));
    if (marginal.isLessThanOrEqualTo(0)) return null;
    const rows = await tx.query(
      `INSERT INTO "CustomerCreditEntry" ` +
        `(tenant_id, id, "customerId", "orderId", "paymentId", amount, ` +
        `reason, "createdBy", "createdAt") ` +
        `VALUES ($1, $2, $3, $4, $5, $6::numeric, $7, NULL, ${NOW_UTC}) ` +
        `RETURNING ${cols('"CustomerCreditEntry"', ENTRY)}`,
      [
        tenantId,
        randomUUID(),
        args.customerId,
        args.orderId,
        args.paymentId,
        moneyToString(marginal),
        `overpayment:${args.orderId}`,
      ],
    );
    return mapRow(rows[0], ENTRY);
  }

  /**
   * applyCredit money closure (packet22-A): staff spends
   * credit against an order — PAID customer_credit payment +
   * negative entry, clamped to min(requested, balance, due)
   * under order-then-customer row locks (same lock order as
   * payments create/verify). Return shape mirrors Prisma:
   * { payment, entry, applied, balance } with applied/balance
   * as JS numbers derived from the exact values.
   */
  async applyCredit(
    tenantId: string,
    orderId: string,
    amount: number | string,
    userId: string,
  ): Promise<any> {
    const requested = exactRequested(amount);
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          await tx.query(
            `SELECT id FROM "Order" ` +
              `WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
            [tenantId, orderId],
          );
          const orders = await tx.query(
            `SELECT id, "customerId", total::text AS total, ` +
              `"paymentStatus"::text AS "paymentStatus" FROM "Order" ` +
              `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
            [tenantId, orderId],
          );
          if (!orders.length) throw new NotFoundException('Order not found');
          const order = orders[0];
          const customerId = order.customerId as string | null;
          if (!customerId) {
            throw new BadRequestException(
              'Order has no customer — credit cannot be applied',
            );
          }
          const payments = await tx.query(
            `SELECT amount::text AS amount, status::text AS status, ` +
              `"gatewayCode", "appliedCreditAmount"::text AS "appliedCreditAmount" ` +
              `FROM "Payment" WHERE tenant_id = $1 AND "orderId" = $2`,
            [tenantId, orderId],
          );
          await tx.query(
            `SELECT id FROM "CustomerProfile" ` +
              `WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
            [tenantId, customerId],
          );
          const bal = money(await this.sumText(tx, tenantId, customerId));
          // Exact deriveOrderDue: due = max(0, total - paid -
          // appliedCredit); row-less PAID owes 0. Courier-
          // settlement rows never count as customer money.
          let paid = money('0');
          let credit = money('0');
          let hasQualifyingPaidRow = false;
          for (const p of payments) {
            if (p.status !== 'PAID') continue;
            if (p.gatewayCode === 'courier_settlement') continue;
            hasQualifyingPaidRow = true;
            paid = paid.plus(money(p.amount as string));
            if (p.appliedCreditAmount !== null && p.appliedCreditAmount !== undefined) {
              credit = credit.plus(money(p.appliedCreditAmount as string));
            }
          }
          const rowLessPaid =
            order.paymentStatus === 'PAID' && !hasQualifyingPaidRow;
          const due = rowLessPaid
            ? money('0')
            : maxMoney(
                money('0'),
                money(order.total as string).minus(paid).minus(credit),
              );
          if (due.isLessThanOrEqualTo(0)) {
            throw new BadRequestException(
              'Order has no outstanding due — credit cannot be applied',
            );
          }
          const use = roundMoney(minMoney(requested, minMoney(bal, due)));
          if (use.isLessThanOrEqualTo(0)) {
            throw new BadRequestException('No credit available');
          }
          const useText = moneyToString(use);
          const paymentRows = await tx.query(
            `INSERT INTO "Payment" ` +
              `(tenant_id, id, "orderId", "gatewayCode", "accountId", amount, ` +
              `"transactionId", "providerPaymentId", screenshot, account, ` +
              `"recordedBy", "submittedBy", "recordedAt", status, ` +
              `"verifiedBy", "verifiedAt", "verificationSource", notes, ` +
              `"feeAmount", "sourceOrderId", "appliedCreditAmount", ` +
              `"sourcePaymentId", "journalEntryId", ` +
              `"reversalJournalEntryId", "createdAt") ` +
              `VALUES ($1, $2, $3, 'customer_credit', NULL, $4::numeric, ` +
              `NULL, NULL, NULL, 'customer_credit', $5, $5, ${NOW_UTC}, ` +
              `'PAID'::"PaymentStatus", $6, ${NOW_UTC}, NULL, NULL, NULL, ` +
              `NULL, NULL, NULL, NULL, NULL, ${NOW_UTC}) ` +
              `RETURNING ${cols('"Payment"', PAYMENT)}`,
            [
              tenantId,
              randomUUID(),
              orderId,
              useText,
              `staff:${userId}`,
              userId,
            ],
          );
          const payment = mapRow(paymentRows[0], PAYMENT);
          const entryRows = await tx.query(
            `INSERT INTO "CustomerCreditEntry" ` +
              `(tenant_id, id, "customerId", "orderId", "paymentId", amount, ` +
              `reason, "createdBy", "createdAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6::numeric, $7, $8, ${NOW_UTC}) ` +
              `RETURNING ${cols('"CustomerCreditEntry"', ENTRY)}`,
            [
              tenantId,
              randomUUID(),
              customerId,
              orderId,
              payment.id,
              moneyToString(use.negated()),
              `applied:${orderId}`,
              userId,
            ],
          );
          return {
            payment,
            entry: mapRow(entryRows[0], ENTRY),
            applied: Number(useText),
            balance: Number(moneyToString(roundMoney(bal.minus(use)))),
          };
        } catch (err) {
          rethrowMapped(err);
        }
      },
      MONEY_OPTIONS,
    );
  }
}
