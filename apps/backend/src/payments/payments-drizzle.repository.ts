import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for payments (packet16-G, dual-path
 * flag-off, hr-schedule pattern). Pure reads only — 7 sites:
 * findAll order-number lookup (1), payment page (1) + count (1),
 * recorder UserProfile lookup (1), getPaymentSettings
 * SystemSetting rows (1), getEffectivePaymentSettings
 * SystemSetting rows (1) + PaymentGateway overrides (1).
 *
 * EXCLUSIONS — stay on Prisma pinned: create/verify and every
 * read inside their $transactions (order lock + load, settings /
 * gateway / account resolution, paid aggregate — write
 * pre-reads feeding exactly-once ledger + journal posting),
 * payment-account.ts helpers (write-path guards), and
 * resolveEffectivePaymentSettings (write tx). Gateway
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
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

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
}
