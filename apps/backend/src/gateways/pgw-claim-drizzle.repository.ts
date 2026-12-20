import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Packet38-C backend residue secret/external-send claim
 * (flag OFF, fail-to-Prisma): 'gateways.pgw-claim' dual-path
 * for the bKash PGW + PipraPay provider legs pinned in
 * packet15/20b. 22 Prisma delegate sites:
 * - BkashPgwService.getCredentials + PipraPayService.
 *   getCredentials (2): paymentGateway findFirst by code.
 * - BkashPgwController.create (4): order lock/read +
 *   payments, payment create, mark-FAILED update,
 *   bind-providerPaymentId update.
 * - BkashPgwController.callback settle tx (6): pending
 *   findFirst, paid findFirst, conditional updateMany,
 *   PAID aggregate, order findFirst, order update.
 * - PipraPayController.create (4) + settle tx (6): same
 *   shape as bKash.
 *
 * STRICT SECRET RULE: gateway credentials are an internal
 * row only — consumed by getCredentials to call the
 * provider, never returned to a caller, never logged, and
 * no result of reserve/bind/settle selects them. Nothing
 * here logs; errors carry no credential material. Golden
 * sentinel asserts the credential secret appears in no
 * result or log.
 *
 * External-send claim shape preserved exactly: reserve
 * PENDING under the order row lock (FOR UPDATE) and COMMIT
 * before the provider call (outside any tx, in the
 * controllers); bind providerPaymentId in a short tx;
 * provider-create failure marks the reservation FAILED;
 * settle is the conditional PENDING->PAID claim
 * (updateMany WHERE status='PENDING', count asserted) so
 * duplicate callbacks/webhooks settle exactly once, then
 * the PAID aggregate + order paymentStatus update ride
 * the same tx. Journal posting stays after commit in the
 * controllers (idempotent, unchanged). Ownership /
 * outstanding / amount / currency / payer-reference
 * validation stays in the controllers via pure prepare/
 * verify callbacks receiving rows read inside the tx —
 * identical messages and precedence, no external call
 * inside a transaction.
 *
 * PINNED on Prisma: assertGatewayUsableOnSurface
 * (payments module, secret-free select), gateway config
 * create/upsert credential merge (gateways.writes pin),
 * manual gateways. Context-less calls stay Prisma
 * (selector returns null without a tenant context).
 *
 * SQL-first: parameterized pure SQL ($1 tenant in every
 * statement, defence in depth over withTenant RLS),
 * explicit column lists, money as Decimal string
 * end-to-end (amount returned as string, controllers
 * Number() exactly as the Prisma Decimal path did),
 * TIMESTAMP(3) AT TIME ZONE 'UTC', app-generated ids.
 * Registry entry + DRIZZLE_CLOSURE_GATEWAYS_PGW_CLAIM
 * (+_TENANTS) companions are coordinator-owned at
 * integration; the ClosureKey cast goes away then.
 * Defaults OFF.
 */

export const GATEWAYS_PGW_CLAIM_CLOSURE =
  'gateways.pgw-claim' as ClosureKey;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

type Row = Record<string, unknown>;

/** Internal gateway config: credentials never leave the service. */
export interface InternalGatewayConfig {
  enabled: boolean;
  mode: string;
  phoneNumber: string | null;
  credentials: unknown;
}

export interface ReserveOrderRow {
  id: string;
  total: string;
  displayId: string;
  viewToken: string | null;
  customerId: string | null;
  guestName: string | null;
  guestPhone: string | null;
  customerEmail: string | null;
  customerFirstName: string | null;
  customerLastName: string | null;
  customerPhone: string | null;
  payments: { amount: string; status: string }[];
}

export interface ReservedPayment {
  id: string;
  orderId: string;
  gatewayCode: string;
  amount: string;
  status: string;
}

export type SettleOutcome =
  | { outcome: 'paid'; paidPaymentId: string; orderId: string | null; viewToken: string | null }
  | { outcome: 'duplicate'; orderId: string }
  | { outcome: 'unknown' }
  | { outcome: 'rejected' };

export function gatewaysDrizzlePgwClaim(
  flags: ClosureFlagsService | undefined,
  repository: PgwClaimDrizzleRepository | undefined,
): { repository: PgwClaimDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags?.isClosureEnabled(GATEWAYS_PGW_CLAIM_CLOSURE, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "gateways.pgw-claim" is enabled but DatabaseService is ' +
        'not wired into GatewayModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export class PgwClaimDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Internal only — see InternalGatewayConfig. */
  async gatewayConfig(
    tenantId: string,
    code: string,
  ): Promise<InternalGatewayConfig | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT enabled, mode, "phoneNumber", credentials
             FROM "PaymentGateway"
            WHERE tenant_id = $1 AND code = $2`,
          [tenantId, code],
        );
        if (!rows[0]) return null;
        return {
          enabled: rows[0].enabled as boolean,
          mode: rows[0].mode as string,
          phoneNumber: (rows[0].phoneNumber as string) ?? null,
          credentials: rows[0].credentials,
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Reserve tx: order FOR UPDATE + payments, prepare()
   * validation (ownership/outstanding/email — throws the
   * controller's exact errors), PENDING payment insert.
   * Commits before the provider call. Null order = prepare
   * is not called and the controller throws its not-found.
   */
  async reservePayment(
    tenantId: string,
    input: { orderId: string; gatewayCode: string },
    prepare: (order: ReserveOrderRow) => { amount: number; email?: string },
  ): Promise<{
    payment: ReservedPayment;
    order: ReserveOrderRow;
    email?: string;
  } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const orders = await tx.query(
          `SELECT id, total::text AS total, "displayId", "viewToken",
                  "customerId", "guestName", "guestPhone", "customerEmail",
                  "customerFirstName", "customerLastName", "customerPhone"
             FROM "Order"
            WHERE tenant_id = $1 AND id = $2
            FOR UPDATE`,
          [tenantId, input.orderId],
        );
        if (!orders[0]) return null;
        const payments = await tx.query(
          `SELECT amount::text AS amount, status::text AS status
             FROM "Payment"
            WHERE tenant_id = $1 AND "orderId" = $2`,
          [tenantId, input.orderId],
        );
        const order = {
          ...(orders[0] as unknown as ReserveOrderRow),
          payments: payments as unknown as ReserveOrderRow['payments'],
        };
        const { amount, email } = prepare(order);
        const id = randomUUID();
        const rows = await tx.query(
          `INSERT INTO "Payment"
             (tenant_id, id, "orderId", "gatewayCode", amount, status,
              "recordedAt", "createdAt")
           VALUES ($1, $2, $3, $4, $5::numeric, 'PENDING',
                   ${NOW_UTC}, ${NOW_UTC})
           RETURNING id, "orderId", "gatewayCode",
                     amount::text AS amount, status::text AS status`,
          [tenantId, id, order.id, input.gatewayCode, String(amount)],
        );
        return {
          payment: rows[0] as unknown as ReservedPayment,
          order,
          email,
        };
      },
      WRITE_OPTIONS,
    );
  }

  /** Provider-create failure: reservation -> FAILED. */
  async markFailed(tenantId: string, paymentId: string): Promise<void> {
    await this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "Payment" SET status = 'FAILED'
            WHERE tenant_id = $1 AND id = $2
            RETURNING id`,
          [tenantId, paymentId],
        );
        if (!rows[0]) throw new Error('Payment not found');
      },
      WRITE_OPTIONS,
    );
  }

  /** Short bind tx after provider success. */
  async bindProviderPaymentId(
    tenantId: string,
    paymentId: string,
    providerPaymentId: string,
  ): Promise<void> {
    await this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "Payment" SET "providerPaymentId" = $3
            WHERE tenant_id = $1 AND id = $2
            RETURNING id`,
          [tenantId, paymentId, providerPaymentId],
        );
        if (!rows[0]) throw new Error('Payment not found');
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Settle claim tx (provider verify already done outside):
   * pending lookup, duplicate-paid lookup, verify()
   * callback (payer-reference/amount/currency — returns
   * the transaction id or null to reject), conditional
   * PENDING->PAID claim, PAID aggregate, order
   * paymentStatus. Exactly one concurrent settler wins.
   */
  async settleClaim(
    tenantId: string,
    input: { providerPaymentId: string; finalGatewayCode: string },
    verify: (pending: {
      id: string;
      orderId: string;
      amount: string;
    }) => { transactionId?: string } | null,
  ): Promise<SettleOutcome> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const pendingRows = await tx.query(
          `SELECT id, "orderId", amount::text AS amount
             FROM "Payment"
            WHERE tenant_id = $1 AND "providerPaymentId" = $2
              AND status = 'PENDING'`,
          [tenantId, input.providerPaymentId],
        );
        const pending = pendingRows[0] as
          | { id: string; orderId: string; amount: string }
          | undefined;
        if (!pending) {
          const paidRows = await tx.query(
            `SELECT "orderId" FROM "Payment"
              WHERE tenant_id = $1 AND "providerPaymentId" = $2
                AND status = 'PAID'`,
            [tenantId, input.providerPaymentId],
          );
          return paidRows[0]
            ? {
                outcome: 'duplicate' as const,
                orderId: paidRows[0].orderId as string,
              }
            : { outcome: 'unknown' as const };
        }

        const verified = verify(pending);
        if (!verified) return { outcome: 'rejected' as const };

        const claimed = await tx.query(
          `UPDATE "Payment"
              SET status = 'PAID', "transactionId" = $3,
                  "gatewayCode" = $4, "verifiedAt" = ${NOW_UTC},
                  "verificationSource" = 'auto'
            WHERE tenant_id = $1 AND id = $2 AND status = 'PENDING'
            RETURNING id`,
          [
            tenantId,
            pending.id,
            verified.transactionId ?? null,
            input.finalGatewayCode,
          ],
        );
        if (!claimed[0]) {
          return { outcome: 'duplicate' as const, orderId: pending.orderId };
        }

        const agg = await tx.query(
          `SELECT COALESCE(SUM(amount), 0)::text AS total
             FROM "Payment"
            WHERE tenant_id = $1 AND "orderId" = $2 AND status = 'PAID'`,
          [tenantId, pending.orderId],
        );
        const totalPaid = Number((agg[0] as Row).total);
        const orderRows = await tx.query(
          `SELECT total::text AS total, "viewToken" FROM "Order"
            WHERE tenant_id = $1 AND id = $2`,
          [tenantId, pending.orderId],
        );
        if (!orderRows[0]) {
          return {
            outcome: 'paid' as const,
            paidPaymentId: pending.id,
            orderId: null,
            viewToken: null,
          };
        }
        const orderData = orderRows[0] as { total: string; viewToken: string | null };
        await tx.query(
          `UPDATE "Order" SET "paymentStatus" = $3
            WHERE tenant_id = $1 AND id = $2`,
          [
            tenantId,
            pending.orderId,
            totalPaid >= Number(orderData.total) ? 'PAID' : 'PARTIAL_PAID',
          ],
        );
        return {
          outcome: 'paid' as const,
          paidPaymentId: pending.id,
          orderId: pending.orderId,
          viewToken: orderData.viewToken,
        };
      },
      WRITE_OPTIONS,
    );
  }
}
