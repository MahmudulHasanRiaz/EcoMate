import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle read path for exchange (packet16-F, dual-path flag-off,
 * hr-schedule pattern). Pure reads only — 7 Prisma sites:
 * getSettlementPreview order load (1) + availableCredit's three
 * aggregates (payment Σ PAID, sibling exchangedCreditAmount Σ,
 * sibling-exchange refund Σ) (3), getExchangeReadiness children
 * with items/product/variant/attribute values (1), EXCHANGE
 * returns (1), dispatches for the children (1).
 *
 * Packet23-D ('exchange.display-id', flag-off): ONLY the
 * deriveExchangeDisplayId OrderCounter('Ex') mint — it already
 * runs in its own transaction before the settlement tx on the
 * Prisma path, so converting it splits no closure.
 * EXCLUSIONS — stay on Prisma pinned: createFromOrder() in full,
 * including every pre-read that gates the money/stock write
 * (original load, product/variant availability, recorded-paid
 * aggregate), the in-transaction FOR UPDATE settlement reads,
 * settle() (money settlement inseparable from the stock
 * reserve/verify legs in the same tx — stock pinned, so the
 * whole closure stays Prisma), linkUnmatchedDispatches(), and
 * findById() (full-row Order
 * include with payments/refunds, and it is also the post-write
 * read inside createFromOrder's return — converting it would
 * split that write closure). availableCredit() stays as the
 * Prisma path of the preview; the Drizzle path reads the same
 * three sums in settlementPreview() below.
 *
 * Shape pinned, no widening: exactly the Prisma selects.
 * Money (order total, item price, aggregate sums) is Decimal
 * pinned ::text -> Prisma.Decimal exact, never float; the
 * service Number()s them exactly as it Number()s Prisma
 * Decimals today. TIMESTAMP(3) via AT TIME ZONE 'UTC'.
 * Parent-first + IN lists for items/products/variants/attribute
 * values (no relational deep OFFSET); every join carries its
 * own tenant predicate so cross-tenant relation rows narrow to
 * null exactly as under RLS. Ordering mirrors Prisma
 * (children/returns createdAt ASC) with id tiebreakers only
 * ordering Prisma-unspecified ties (items and attribute values
 * had no Prisma orderBy).
 *
 * Parameterized pure SQL on tx.query (SQL-first, DEC-1): $1 is
 * the tenant id in every query/join. Failure contract: errors
 * surface; no silent Prisma fallback. Selection lives in
 * ExchangeService via selectExchangeReads ('exchange.reads');
 * this repository is flag-agnostic.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

// Coordinator registers 'exchange.reads' in the shared
// registry/env (packet16 integration); the cast keeps this
// worker slice compiling until then. Unknown keys fail-to-Prisma
// in production and throw in dev/test, so registration must land
// in the same packet before merge / flag-on.
const CLOSURE_KEY = 'exchange.reads' as ClosureKey;

export function selectExchangeReads(
  flags: ClosureFlagsService | undefined,
  repository: ExchangeDrizzleRepository | undefined,
): { repository: ExchangeDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(CLOSURE_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "exchange.reads" is enabled but DatabaseService is not ' +
        'wired into ExchangeModule; refusing to silently fall back ' +
        'to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

// Coordinator registers 'exchange.display-id' + env companions
// in the packet23 integration (not touched here). Granular key:
// no coarse 'exchange.writes' exists or is created.
const EXCHANGE_DISPLAY_ID_KEY = 'exchange.display-id' as ClosureKey;

export function selectExchangeDisplayId(
  flags: ClosureFlagsService | undefined,
  repository: ExchangeDrizzleRepository | undefined,
): { repository: ExchangeDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(EXCHANGE_DISPLAY_ID_KEY, tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "exchange.display-id" is enabled but DatabaseService ' +
        'is not wired into ExchangeModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

type Row = Record<string, unknown>;

function toDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(value as string);
}

function toDecimalOrNull(value: unknown): Prisma.Decimal | null {
  return value === null || value === undefined
    ? null
    : new Prisma.Decimal(value as string);
}

export interface SettlementPreviewRead {
  order: {
    id: string;
    displayId: string;
    kind: string;
    total: Prisma.Decimal;
    trashedAt: Date | null;
  } | null;
  /** Σ PAID payments on the order; null mirrors Prisma aggregate. */
  paidSum: Prisma.Decimal | null;
  /** Σ sibling exchangedCreditAmount (non-null rows only). */
  priorCreditSum: Prisma.Decimal | null;
  /** Σ sibling-exchange refunds pending/approved/completed. */
  refundedSum: Prisma.Decimal | null;
}

export class ExchangeDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * getSettlementPreview reads in one read-only tx (4 Prisma
   * sites). The aggregates run even when the order is missing —
   * Prisma's availableCredit is only reached after the order
   * check, but the sums are pure reads and the service still
   * throws NotFound first on a missing/trashed order, so the
   * observable behaviour is identical.
   */
  async settlementPreview(
    tenantId: string,
    orderId: string,
  ): Promise<SettlementPreviewRead> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const orderRows = await tx.query(
          `SELECT id, "displayId", kind::text AS kind, total::text AS total, ` +
            `("trashedAt" AT TIME ZONE 'UTC') AS "trashedAt" ` +
            `FROM "Order" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, orderId],
        );
        const paidRows = await tx.query(
          `SELECT sum(amount)::text AS total FROM "Payment" ` +
            `WHERE tenant_id = $1 AND "orderId" = $2 AND status::text = 'PAID'`,
          [tenantId, orderId],
        );
        const priorRows = await tx.query(
          `SELECT sum("exchangedCreditAmount")::text AS total FROM "Order" ` +
            `WHERE tenant_id = $1 AND "exchangeOfOrderId" = $2 ` +
            `AND "exchangedCreditAmount" IS NOT NULL`,
          [tenantId, orderId],
        );
        const refundRows = await tx.query(
          `SELECT sum(amount)::text AS total FROM "Refund" ` +
            `WHERE tenant_id = $1 AND "orderId" = $2 ` +
            `AND "exchangeOrderId" IS NOT NULL ` +
            `AND status = ANY($3::text[])`,
          [tenantId, orderId, ['pending', 'approved', 'completed']],
        );
        const o = orderRows[0];
        return {
          order: o
            ? {
                id: o.id as string,
                displayId: o.displayId as string,
                kind: o.kind as string,
                total: new Prisma.Decimal(o.total as string),
                trashedAt: toDate(o.trashedAt),
              }
            : null,
          paidSum: toDecimalOrNull(paidRows[0]?.total),
          priorCreditSum: toDecimalOrNull(priorRows[0]?.total),
          refundedSum: toDecimalOrNull(refundRows[0]?.total),
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * getExchangeReadiness reads in one read-only tx (3 Prisma
   * sites). Returns the exact nested shapes the service maps
   * over: children (with items), EXCHANGE returns, dispatches.
   * Dispatches are only read when children exist, mirroring
   * Prisma's conditional query.
   */
  async exchangeReadiness(tenantId: string, originalOrderId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const childRows = await tx.query(
          `SELECT id, "displayId" FROM "Order" ` +
            `WHERE tenant_id = $1 AND "exchangeOfOrderId" = $2 ` +
            `AND "trashedAt" IS NULL ` +
            `ORDER BY "createdAt" ASC, id ASC`,
          [tenantId, originalOrderId],
        );
        const childIds = childRows.map((r) => r.id as string);

        const itemsByChild = new Map<string, any[]>();
        if (childIds.length) {
          const itemRows = await tx.query(
            `SELECT i."orderId" AS "orderId", i."productId", i."variantId", ` +
              `i.quantity, i.price::text AS price, ` +
              `p.id AS "product__id", p.name AS "product__name", ` +
              `p.sku AS "product__sku", p.images AS "product__images", ` +
              `v.id AS "variant__id", v.sku AS "variant__sku", ` +
              `v.image AS "variant__image", v.images AS "variant__images" ` +
              `FROM "OrderItem" i ` +
              `LEFT JOIN "Product" p ON p.id = i."productId" ` +
              `AND p.tenant_id = $1 ` +
              `LEFT JOIN "ProductVariant" v ON v.id = i."variantId" ` +
              `AND v.tenant_id = $1 ` +
              `WHERE i.tenant_id = $1 AND i."orderId" = ANY($2::text[]) ` +
              `ORDER BY i."createdAt" ASC, i.id ASC`,
            [tenantId, childIds],
          );
          const variantIds = [
            ...new Set(
              itemRows
                .map((r) => r.variantId as string | null)
                .filter((id): id is string => !!id),
            ),
          ];
          const attrsByVariant = new Map<string, any[]>();
          if (variantIds.length) {
            const attrRows = await tx.query(
              `SELECT pv."variantId", av.value, av."hexCode", ` +
                `a.name AS "attribute__name" ` +
                `FROM "ProductVariantAttributeValue" pv ` +
                `LEFT JOIN "AttributeValue" av ` +
                `ON av.id = pv."attributeValueId" AND av.tenant_id = $1 ` +
                `LEFT JOIN "Attribute" a ON a.id = av."attributeId" ` +
                `AND a.tenant_id = $1 ` +
                `WHERE pv.tenant_id = $1 ` +
                `AND pv."variantId" = ANY($2::text[]) ` +
                `ORDER BY pv.id ASC`,
              [tenantId, variantIds],
            );
            for (const r of attrRows) {
              const list = attrsByVariant.get(r.variantId as string) ?? [];
              list.push({
                attributeValue:
                  r.value === null || r.value === undefined
                    ? null
                    : {
                        value: r.value as string,
                        hexCode: r.hexCode as string | null,
                        attribute:
                          r.attribute__name === null ||
                          r.attribute__name === undefined
                            ? null
                            : { name: r.attribute__name as string },
                      },
              });
              attrsByVariant.set(r.variantId as string, list);
            }
          }
          for (const r of itemRows) {
            const list = itemsByChild.get(r.orderId as string) ?? [];
            list.push({
              productId: r.productId as string | null,
              variantId: r.variantId as string | null,
              quantity: r.quantity as number,
              price: toDecimalOrNull(r.price),
              product:
                r.product__id === null || r.product__id === undefined
                  ? null
                  : {
                      id: r.product__id as string,
                      name: r.product__name as string,
                      sku: r.product__sku as string | null,
                      images: r.product__images,
                    },
              variant:
                r.variant__id === null || r.variant__id === undefined
                  ? null
                  : {
                      id: r.variant__id as string,
                      sku: r.variant__sku as string,
                      image: r.variant__image as string | null,
                      images: r.variant__images,
                      attributeValues:
                        attrsByVariant.get(r.variant__id as string) ?? [],
                    },
            });
            itemsByChild.set(r.orderId as string, list);
          }
        }

        const returnRows = await tx.query(
          `SELECT id, "displayId", status::text AS status FROM "Return" ` +
            `WHERE tenant_id = $1 AND "orderId" = $2 ` +
            `AND type::text = 'EXCHANGE' ` +
            `ORDER BY "createdAt" ASC, id ASC`,
          [tenantId, originalOrderId],
        );

        const dispatchRows = childIds.length
          ? await tx.query(
              `SELECT "orderId", status::text AS status FROM "Dispatch" ` +
                `WHERE tenant_id = $1 AND "orderId" = ANY($2::text[])`,
              [tenantId, childIds],
            )
          : [];

        return {
          children: childRows.map((r) => ({
            id: r.id as string,
            displayId: r.displayId as string,
            items: itemsByChild.get(r.id as string) ?? [],
          })),
          exReturns: returnRows.map((r) => ({
            id: r.id as string,
            displayId: r.displayId as string,
            status: r.status as string,
          })),
          dispatches: dispatchRows.map((r) => ({
            orderId: r.orderId as string | null,
            status: r.status as string,
          })),
        };
      },
      READ_OPTIONS,
    );
  }

  /** OrderCounter('Ex') exactly-once mint ('exchange.display-id'). */
  async mintExchangeDisplayId(
    tenantId: string,
    dateStr: string,
  ): Promise<string> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `INSERT INTO "OrderCounter" AS c (tenant_id, date, family, seq) ` +
            `VALUES ($1, $2, 'Ex', 1) ` +
            `ON CONFLICT (tenant_id, date, family) ` +
            `DO UPDATE SET seq = c.seq + 1 RETURNING c.seq`,
          [tenantId, dateStr],
        );
        return `Ex-${dateStr}-${String(rows[0].seq).padStart(4, '0')}`;
      },
      WRITE_OPTIONS,
    );
  }
}
