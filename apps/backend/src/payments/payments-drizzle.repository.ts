import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import {
  money,
  moneyToString,
  roundMoney,
} from '../common/finance/money';
import { parsePaymentSettings } from './payment-settings';

/**
 * Drizzle read path for payments (packet16-G, dual-path
 * flag-off, hr-schedule pattern). Pure reads only — 7 sites:
 * findAll order-number lookup (1), payment page (1) + count (1),
 * recorder UserProfile lookup (1), getPaymentSettings
 * SystemSetting rows (1), getEffectivePaymentSettings
 * SystemSetting rows (1) + PaymentGateway overrides (1).
 *
 * Packet22-A money closure 'payments.create-verify' (flag
 * OFF, granular key; requires 'customer-credit.grant-spend'
 * because the marginal-overpay grant joins this tx): create
 * + verify whole closures in ONE withTenant money tx each —
 * order FOR UPDATE lock + load, settings/gateway/account
 * resolution (SQL twins of payment-settings.ts /
 * payment-account.ts guards, same messages), ledger insert/
 * update, paid aggregate, order paymentStatus leg (verify),
 * and the grant via the service-supplied hook on the same
 * TenantTx. Post-commit legs (journal posting, COD alert,
 * analytics invalidation, bridge notify) stay in the service
 * after commit, exactly as the Prisma path. Exact money
 * (DEC-13): DTO numbers via shortest decimal string,
 * roundMoney HALF_UP once at persist; paidBefore/totalPaid
 * are exact decimal sums, never float. Exactly-once: order
 * row lock serializes create/verify per order; the schema
 * uniques (tenant_id, transactionId, gatewayCode) and
 * (tenant_id, providerPaymentId) surface as coded P2002;
 * verify re-reads the payment status AFTER the order lock
 * so a concurrent double-verify grants once (Prisma read it
 * before the lock and could double-grant — pinned
 * divergence, exactly-once hardening). FOR UPDATE carries
 * explicit tenant_id = $1 (Prisma locked by id only under
 * RLS). recordedAt/verifiedAt/createdAt use DB tx clock
 * now() (Prisma app clock — documented divergence).
 * Gateway
 * `credentials` (and phoneNumber/logoUrl/bank data) are never
 * selected: the overrides read pins exactly the Prisma select
 * { code, name, type, staffAutoVerifiedOverride,
 * editAllowedOverride }.
 *
 * Shape pinned, no widening: payment rows carry exactly the
 * Prisma findMany scalar set (schema order) + order { displayId }
 * + verifier { id, firstName, lastName } + sourceRefunds
 * { id, amount, status } + recorder (same shape/null rule the
 * service applies on the Prisma path). Money (amount, feeAmount,
 * appliedCreditAmount, refund amount) is ::text ->
 * Prisma.Decimal exact; status enum ::text, filtered via a
 * bound cast so an invalid status errors (22P02) instead of
 * silently returning an empty page. TIMESTAMP(3) AT TIME ZONE
 * 'UTC'. Parent-first: page -> sourceRefunds by = ANY(ids),
 * never deep-join pagination. Ordering mirrors Prisma
 * (createdAt DESC; id DESC only breaks Prisma-unspecified ties;
 * gateways sortOrder ASC + id ASC tiebreak).
 *
 * Parameterized pure SQL on tx.query (SQL-first, DEC-1): $1 is
 * the tenant id in every query/join (explicit tenant_id = $1
 * defence in depth on top of withTenant RLS). Failure contract:
 * errors surface; no silent Prisma fallback. Selection lives in
 * PaymentsService via ClosureFlagsService ('payments.reads');
 * this repository is flag-agnostic. listPayments returns null
 * when orderNumber resolves to no order (service maps to the
 * same NotFoundException as the Prisma path).
 */

type Kind = 'date' | 'date?' | 'dec' | 'dec?';
type Col = [field: string, expr?: string, kind?: Kind];
type Row = Record<string, unknown>;

function cols(alias: string, spec: Col[], prefix = ''): string {
  return spec
    .map(([f, e, k]) => {
      const base = e ? e.replaceAll('@', alias) : `${alias}."${f}"`;
      const sql =
        k === 'date' || k === 'date?'
          ? `(${base} AT TIME ZONE 'UTC')`
          : k === 'dec' || k === 'dec?'
            ? `${base}::text`
            : base;
      return `${sql} AS "${prefix}${f}"`;
    })
    .join(', ');
}

function mapRow(row: Row, spec: Col[], prefix = ''): any {
  const out: Row = {};
  for (const [f, , k] of spec) {
    const v = row[`${prefix}${f}`];
    out[f] =
      v === null || v === undefined
        ? null
        : k === 'date' || k === 'date?'
          ? v instanceof Date
            ? v
            : new Date(v as string)
          : k === 'dec' || k === 'dec?'
            ? new Prisma.Decimal(v as string)
            : v;
  }
  return out;
}

/** Payment scalars, schema order (Prisma findMany default set). */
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
  ['verifiedAt', undefined, 'date?'],
  ['verificationSource'],
  ['notes'],
  ['feeAmount', undefined, 'dec?'],
  ['sourceOrderId'],
  ['appliedCreditAmount', undefined, 'dec?'],
  ['sourcePaymentId'],
  ['journalEntryId'],
  ['reversalJournalEntryId'],
  ['createdAt', undefined, 'date'],
];

const USER_CHIP: Col[] = [['id'], ['firstName'], ['lastName']];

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

/** Cross-service legs the service supplies into the money tx. */
export interface PaymentMoneyHooks {
  /** Packaging entitlement gate (pure; throws Forbidden). */
  assertGatewayFeature?: (gateway: {
    code: string;
    type?: string;
  }) => void;
  /** Marginal-overpay grant on THIS tx; absent = no credit svc. */
  grant?: (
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
}

export interface CreatePaymentMoneyInput {
  orderId: string;
  gatewayCode: string;
  amount: number;
  transactionId?: string;
  screenshot?: string;
  notes?: string;
  accountId?: string;
  account?: string;
  userId?: string;
  token?: string;
  isStaff?: boolean;
}

export interface VerifyPaymentMoneyInput {
  id: string;
  status: string;
  notes?: string;
  feeAmount?: number;
  userId: string;
}

export interface PaymentListQuery {
  page: number;
  perPage: number;
  gatewayCode?: string;
  status?: string;
  orderId?: string;
  orderNumber?: string;
}

export class PaymentsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * findAll page + count + recorder chips in one read-only tx.
   * Null when orderNumber is unknown. Filter semantics mirror
   * the service's Prisma where exactly: gatewayCode eq, status
   * eq else status <> 'VOID', orderNumber beats orderId.
   */
  async listPayments(
    tenantId: string,
    query: PaymentListQuery,
  ): Promise<{ data: any[]; total: number } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        let orderId = query.orderId;
        if (query.orderNumber) {
          const found = await tx.query(
            `SELECT id FROM "Order" ` +
              `WHERE tenant_id = $1 AND "displayId" = $2 LIMIT 1`,
            [tenantId, query.orderNumber],
          );
          if (found.length === 0) return null;
          orderId = found[0].id as string;
        }
        const params: unknown[] = [tenantId];
        let where = 'p.tenant_id = $1';
        if (query.gatewayCode) {
          params.push(query.gatewayCode);
          where += ` AND p."gatewayCode" = $${params.length}`;
        }
        if (query.status) {
          params.push(query.status);
          where += ` AND p.status = $${params.length}::"PaymentStatus"`;
        } else {
          where += ` AND p.status <> 'VOID'::"PaymentStatus"`;
        }
        if (orderId) {
          params.push(orderId);
          where += ` AND p."orderId" = $${params.length}`;
        }
        const rows = await tx.query(
          `SELECT ${cols('p', PAYMENT)}, ` +
            `o."displayId" AS "order__displayId", ` +
            `${cols('v', USER_CHIP, 'verifier__')} ` +
            `FROM "Payment" p ` +
            `LEFT JOIN "Order" o ON o.id = p."orderId" ` +
            `AND o.tenant_id = $1 ` +
            // UserProfile model is @@map("User"): physical table name.
            `LEFT JOIN "User" v ON v.id = p."verifiedBy" ` +
            `AND v.tenant_id = $1 ` +
            `WHERE ${where} ` +
            `ORDER BY p."createdAt" DESC, p.id DESC ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, query.perPage, (query.page - 1) * query.perPage],
        );
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "Payment" p WHERE ${where}`,
          params,
        );
        const data = rows.map((r) => ({
          ...mapRow(r, PAYMENT),
          order:
            r['order__displayId'] === null ||
            r['order__displayId'] === undefined
              ? null
              : { displayId: r['order__displayId'] as string },
          verifier:
            r['verifier__id'] === null || r['verifier__id'] === undefined
              ? null
              : mapRow(r, USER_CHIP, 'verifier__'),
          sourceRefunds: [] as any[],
        }));
        if (data.length > 0) {
          const refundRows = await tx.query(
            `SELECT id, amount::text AS amount, status, ` +
              `"sourcePaymentId" FROM "Refund" ` +
              `WHERE tenant_id = $1 AND "sourcePaymentId" = ANY($2) ` +
              `ORDER BY id ASC`,
            [tenantId, data.map((p) => p.id)],
          );
          const byPayment = new Map(data.map((p) => [p.id, p]));
          for (const r of refundRows) {
            byPayment.get(r.sourcePaymentId as string)?.sourceRefunds.push({
              id: r.id as string,
              amount: new Prisma.Decimal(r.amount as string),
              status: r.status as string,
            });
          }
          const staffIds = [
            ...new Set(
              data
                .map((p) => p.recordedBy as string | null)
                .filter((r): r is string => !!r && r.startsWith('staff:'))
                .map((r) => r.slice('staff:'.length)),
            ),
          ];
          const recorders = staffIds.length
            ? await tx.query(
                `SELECT ${cols('u', USER_CHIP)} FROM "User" u ` +
                  `WHERE u.tenant_id = $1 AND u.id = ANY($2)`,
                [tenantId, staffIds],
              )
            : [];
          const recorderById = new Map(
            recorders.map((u) => [u.id as string, mapRow(u, USER_CHIP)]),
          );
          for (const p of data as any[]) {
            p.recorder =
              p.recordedBy && p.recordedBy.startsWith('staff:')
                ? (recorderById.get(p.recordedBy.slice('staff:'.length)) ??
                  null)
                : null;
          }
        }
        return {
          data,
          total: Number(countRows[0]?.total ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }

  /** SystemSetting rows for the given keys (key/value only —
   * narrower than Prisma's full row; the parser reads no more). */
  async paymentSettingRows(
    tenantId: string,
    keys: readonly string[],
  ): Promise<Array<{ key: string; value: string }>> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT key, value FROM "SystemSetting" ` +
            `WHERE tenant_id = $1 AND key = ANY($2)`,
          [tenantId, [...keys]],
        );
        return rows.map((r) => ({
          key: r.key as string,
          value: r.value as string,
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * getEffectivePaymentSettings inputs in one read-only tx:
   * global setting rows + per-gateway override rows. Select
   * pins exactly the Prisma select — credentials never read.
   */
  async effectiveSettingsInputs(
    tenantId: string,
    keys: readonly string[],
  ): Promise<{
    settingRows: Array<{ key: string; value: string }>;
    gateways: Array<{
      code: string;
      name: string;
      type: string;
      staffAutoVerifiedOverride: boolean | null;
      editAllowedOverride: boolean | null;
    }>;
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const settingRows = await tx.query(
          `SELECT key, value FROM "SystemSetting" ` +
            `WHERE tenant_id = $1 AND key = ANY($2)`,
          [tenantId, [...keys]],
        );
        const gatewayRows = await tx.query(
          `SELECT code, name, type, "staffAutoVerifiedOverride", ` +
            `"editAllowedOverride" FROM "PaymentGateway" ` +
            `WHERE tenant_id = $1 ` +
            `ORDER BY "sortOrder" ASC, id ASC`,
          [tenantId],
        );
        return {
          settingRows: settingRows.map((r) => ({
            key: r.key as string,
            value: r.value as string,
          })),
          gateways: gatewayRows.map((r) => ({
            code: r.code as string,
            name: r.name as string,
            type: r.type as string,
            staffAutoVerifiedOverride: r.staffAutoVerifiedOverride as
              | boolean
              | null,
            editAllowedOverride: r.editAllowedOverride as boolean | null,
          })),
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * create money closure (packet22-A). Mirrors
   * PaymentsService.create's Prisma $transaction leg for
   * leg; post-commit journal/COD/cache stay in the service.
   */
  async createPayment(
    tenantId: string,
    input: CreatePaymentMoneyInput,
    hooks: PaymentMoneyHooks,
  ): Promise<any> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          await tx.query(
            `SELECT id FROM "Order" ` +
              `WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
            [tenantId, input.orderId],
          );
          const orders = await tx.query(
            `SELECT id, "customerId", total::text AS total, ` +
              `"paymentOptionType"::text AS "paymentOptionType", ` +
              `"partialAmount"::text AS "partialAmount", "viewToken" ` +
              `FROM "Order" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
            [tenantId, input.orderId],
          );
          if (!orders.length) {
            throw codedError('P2025', 'No Order found');
          }
          const order = orders[0];
          const existing = await tx.query(
            `SELECT amount::text AS amount, status::text AS status ` +
              `FROM "Payment" WHERE tenant_id = $1 AND "orderId" = $2`,
            [tenantId, input.orderId],
          );
          const isStaff = !!input.isStaff;
          const ownsOrder =
            input.userId && order.customerId === input.userId;
          const hasValidToken =
            input.token && order.viewToken === input.token;
          if (!isStaff && !ownsOrder && !hasValidToken) {
            throw new NotFoundException('Order not found');
          }
          const paymentAmount = Number(input.amount);
          if (isNaN(paymentAmount) || paymentAmount === 0) {
            throw new BadRequestException(
              'Payment amount must be a non-zero number',
            );
          }
          if (paymentAmount < 0 && !(input.notes && input.notes.trim())) {
            throw new BadRequestException(
              'Reason (notes) is required for correction/refund entries',
            );
          }
          const exactAmount = money(String(input.amount));
          if (
            order.paymentOptionType === 'PARTIAL_PAYMENT' &&
            order.partialAmount &&
            existing.length === 0
          ) {
            const requiredPartial = money(order.partialAmount as string);
            if (exactAmount.isLessThan(requiredPartial)) {
              throw new BadRequestException(
                `Initial payment for partial payment order must be at least ৳${Number(order.partialAmount)}`,
              );
            }
          }
          const settingRows = await tx.query(
            `SELECT key, value FROM "SystemSetting" ` +
              `WHERE tenant_id = $1 AND key = ANY($2)`,
            [
              tenantId,
              [
                'payments.staffAutoVerified',
                'payments.editAllowed',
                'payments.staffRefundsAllowed',
              ],
            ],
          );
          const global = parsePaymentSettings(
            settingRows.map((r) => ({
              key: r.key as string,
              value: r.value as string,
            })),
          );
          type GatewayRow = {
            code: string;
            type: string;
            accountId: string | null;
            staffAutoVerifiedOverride: boolean | null;
          };
          let gateway: GatewayRow | null = null;
          if (isStaff && (!input.gatewayCode || !String(input.gatewayCode).trim())) {
            throw new BadRequestException('Payment gateway is required');
          }
          if (input.gatewayCode) {
            const gateways = await tx.query(
              `SELECT code, type, "accountId", ` +
                `"staffAutoVerifiedOverride" FROM "PaymentGateway" ` +
                `WHERE tenant_id = $1 AND code = $2 LIMIT 1`,
              [tenantId, input.gatewayCode],
            );
            gateway = (gateways[0] as unknown as GatewayRow) ?? null;
          }
          if (isStaff && !gateway) {
            throw new BadRequestException(
              `Unknown payment gateway "${input.gatewayCode}". Configure it in Settings → Payment Gateways.`,
            );
          }
          const staffAutoVerified =
            gateway?.staffAutoVerifiedOverride ?? global.staffAutoVerified;
          const isManual = !gateway || gateway.type === 'manual';
          if (paymentAmount > 0) {
            hooks.assertGatewayFeature?.({
              code: gateway?.code ?? input.gatewayCode,
              type: gateway?.type,
            });
          }
          let accountId: string | null;
          if (input.accountId) {
            const accounts = await tx.query(
              `SELECT id, name, type::text AS type, "isGroup", "isActive" ` +
                `FROM "Account" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
              [tenantId, input.accountId],
            );
            if (!accounts.length) {
              throw new NotFoundException(
                `Account ${input.accountId} not found`,
              );
            }
            const account = accounts[0];
            if (
              account.type !== 'asset' ||
              account.isGroup !== false ||
              account.isActive !== true
            ) {
              throw new BadRequestException(
                `Account "${account.name}" is not an active, non-group Asset account (Cash/Bank)`,
              );
            }
            accountId = input.accountId;
          } else {
            accountId = gateway?.accountId ?? null;
          }
          if (
            isManual &&
            !isStaff &&
            !accountId &&
            !(input.account && input.account.trim())
          ) {
            throw new BadRequestException(
              'Account is required for manual gateway payments',
            );
          }
          const autoVerified = isStaff && staffAutoVerified;
          const status = isManual
            ? autoVerified
              ? 'PAID'
              : 'PENDING'
            : 'PAID';
          if (
            status === 'PENDING' &&
            !(input.transactionId && input.transactionId.trim())
          ) {
            throw new BadRequestException(
              'Transaction ID is required for payments awaiting verification',
            );
          }
          const verificationSource = status === 'PAID' ? 'auto' : null;
          const storedAmount = moneyToString(roundMoney(exactAmount));
          const rows = await tx.query(
            `INSERT INTO "Payment" ` +
              `(tenant_id, id, "orderId", "gatewayCode", "accountId", amount, ` +
              `"transactionId", "providerPaymentId", screenshot, account, ` +
              `"recordedBy", "submittedBy", "recordedAt", status, ` +
              `"verifiedBy", "verifiedAt", "verificationSource", notes, ` +
              `"feeAmount", "sourceOrderId", "appliedCreditAmount", ` +
              `"sourcePaymentId", "journalEntryId", ` +
              `"reversalJournalEntryId", "createdAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6::numeric, $7, NULL, $8, $9, ` +
              `$10, $11, ${NOW_UTC}, $12::"PaymentStatus", $13, ` +
              `${autoVerified && input.userId ? NOW_UTC : 'NULL'}, $14, $15, ` +
              `NULL, NULL, NULL, NULL, NULL, NULL, ${NOW_UTC}) ` +
              `RETURNING ${cols('"Payment"', PAYMENT)}`,
            [
              tenantId,
              randomUUID(),
              input.orderId,
              input.gatewayCode,
              accountId,
              storedAmount,
              input.transactionId ?? null,
              input.screenshot ?? null,
              input.account ?? null,
              isStaff && input.userId ? `staff:${input.userId}` : null,
              isStaff && input.userId
                ? `staff:${input.userId}`
                : order.customerId
                  ? `customer:${order.customerId}`
                  : null,
              status,
              autoVerified && input.userId ? input.userId : null,
              verificationSource,
              input.notes ?? null,
            ],
          );
          const created = mapRow(rows[0], PAYMENT);
          if (order.customerId && hooks.grant) {
            let paidBefore = money('0');
            for (const p of existing) {
              if (p.status === 'PAID') {
                paidBefore = paidBefore.plus(money(p.amount as string));
              }
            }
            await hooks.grant(tx, {
              customerId: order.customerId as string,
              orderId: input.orderId,
              paymentId: created.id,
              orderTotal: order.total as string,
              paidBefore: moneyToString(paidBefore),
              newAmount: storedAmount,
              isPaid: status === 'PAID',
            });
          }
          return created;
        } catch (err) {
          rethrowMapped(err);
        }
      },
      MONEY_OPTIONS,
    );
  }

  /**
   * verify money closure (packet22-A). Mirrors
   * PaymentsService.verify's Prisma $transaction leg for
   * leg, except the payment status is re-read after the
   * order lock (exactly-once grant under concurrent
   * double-verify; see header). Post-commit journal/bridge/
   * COD/cache stay in the service.
   */
  async verifyPayment(
    tenantId: string,
    input: VerifyPaymentMoneyInput,
    hooks: PaymentMoneyHooks,
  ): Promise<any> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const loadPayment = async () => {
            const rows = await tx.query(
              `SELECT id, "orderId", status::text AS status, ` +
                `"recordedBy", amount::text AS amount, notes ` +
                `FROM "Payment" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
              [tenantId, input.id],
            );
            return rows[0] ?? null;
          };
          const payment = await loadPayment();
          if (!payment) throw new NotFoundException('Payment not found');
          if (payment.status === 'VOID') {
            throw new BadRequestException(
              'VOID payments cannot be verified (void rows are terminal)',
            );
          }
          if (input.status !== 'PAID' && input.status !== 'FAILED') {
            throw new BadRequestException(
              'Only PAID or FAILED can be set via verification (refunds use the refund path)',
            );
          }
          if (payment.recordedBy === `staff:${input.userId}`) {
            throw new ForbiddenException(
              'Staff cannot approve their own entry',
            );
          }
          await tx.query(
            `SELECT id FROM "Order" ` +
              `WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
            [tenantId, payment.orderId],
          );
          const fresh = (await loadPayment()) ?? payment;
          const feeAmount =
            input.feeAmount !== undefined
              ? moneyToString(roundMoney(String(input.feeAmount)))
              : null;
          const rows = await tx.query(
            `UPDATE "Payment" SET status = $3::"PaymentStatus", ` +
              `"verifiedBy" = $4, "verifiedAt" = ${NOW_UTC}, ` +
              `"verificationSource" = 'manual', notes = $5` +
              (input.feeAmount !== undefined
                ? `, "feeAmount" = $6::numeric`
                : '') +
              ` WHERE tenant_id = $1 AND id = $2 ` +
              `RETURNING ${cols('"Payment"', PAYMENT)}`,
            input.feeAmount !== undefined
              ? [
                  tenantId,
                  input.id,
                  input.status,
                  input.userId,
                  input.notes ?? fresh.notes ?? null,
                  feeAmount,
                ]
              : [
                  tenantId,
                  input.id,
                  input.status,
                  input.userId,
                  input.notes ?? fresh.notes ?? null,
                ],
          );
          if (!rows.length) {
            throw codedError('P2025', 'Record to update not found (Payment)');
          }
          const updated = mapRow(rows[0], PAYMENT);
          const agg = await tx.query(
            `SELECT COALESCE(SUM(amount), 0)::text AS total ` +
              `FROM "Payment" WHERE tenant_id = $1 AND "orderId" = $2 ` +
              `AND status = 'PAID'::"PaymentStatus"`,
            [tenantId, payment.orderId],
          );
          const totalPaid = money(agg[0].total as string);
          const orders = await tx.query(
            `SELECT total::text AS total, "customerId" FROM "Order" ` +
              `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
            [tenantId, payment.orderId],
          );
          const orderTotal = orders.length
            ? money(orders[0].total as string)
            : money('0');
          if (
            input.status === 'PAID' &&
            fresh.status !== 'PAID' &&
            orders[0]?.customerId &&
            hooks.grant
          ) {
            await hooks.grant(tx, {
              customerId: orders[0].customerId as string,
              orderId: payment.orderId as string,
              paymentId: input.id,
              orderTotal: moneyToString(orderTotal),
              paidBefore: moneyToString(
                totalPaid.minus(money(fresh.amount as string)),
              ),
              newAmount: fresh.amount as string,
              isPaid: true,
            });
          }
          const paymentStatus = totalPaid.isZero()
            ? 'PAYMENT_PENDING'
            : totalPaid.isGreaterThanOrEqualTo(orderTotal)
              ? 'PAID'
              : 'PARTIAL_PAID';
          await tx.query(
            `UPDATE "Order" SET "paymentStatus" = $3::"PaymentStatus", ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE tenant_id = $1 AND id = $2`,
            [tenantId, payment.orderId, paymentStatus],
          );
          return updated;
        } catch (err) {
          rethrowMapped(err);
        }
      },
      MONEY_OPTIONS,
    );
  }
}
