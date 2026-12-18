import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet37-C 'inventory.managed-ledger' (proposed key, flag OFF,
 * coordinator registers + env companions): ManagedStockLedgerService
 * standalone closure — record() WITHOUT a caller tx, find() page +
 * count + product/variant enrichment, hasExistingRestock() probe.
 * record(tx) caller-transaction leg stays Prisma pinned (never
 * split a caller's writes across pools).
 *
 * SQL-first parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 on every table/join. Enums ::text; performedAt
 * TIMESTAMP(3) AT TIME ZONE 'UTC' -> Date. find() ordering
 * performedAt DESC with id DESC tiebreaker (Prisma ties were
 * unspecified). Optional filters bound as ($n IS NULL OR col = $n).
 */

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const date = (v: unknown): Date | null =>
  v === null || v === undefined
    ? null
    : v instanceof Date
      ? v
      : new Date(v as string);

const LEDGER_COLS =
  `tenant_id AS "tenantId", id, "productId", "variantId", "comboId", ` +
  `quantity, direction::text AS direction, type::text AS type, ` +
  `"stockBefore", "stockAfter", "reservedBefore", "reservedAfter", ` +
  `"referenceType"::text AS "referenceType", "referenceId", note, ` +
  `reason, "performedById", ` +
  `("performedAt" AT TIME ZONE 'UTC') AS "performedAt"`;

const shapeLedger = (r: Row): Record<string, any> => ({
  ...r,
  performedAt: date(r.performedAt),
});

export interface ManagedLedgerRecordData {
  productId: string | null;
  variantId: string | null;
  comboId: string | null;
  quantity: number;
  direction: string;
  type: string;
  stockBefore: number | null;
  stockAfter: number | null;
  reservedBefore: number | null;
  reservedAfter: number | null;
  referenceType: string | null;
  referenceId: string | null;
  note: string | null;
  reason: string | null;
  performedById: string | null;
}

export class ManagedStockLedgerDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async record(
    tenantId: string,
    data: ManagedLedgerRecordData,
  ): Promise<Record<string, any>> {
    return this.database.withTenant(tenantId, async (tx: Tx) => {
      const rows = await tx.query(
        `INSERT INTO "ManagedStockLedger" (tenant_id, id, "productId", ` +
          `"variantId", "comboId", quantity, direction, type, ` +
          `"stockBefore", "stockAfter", "reservedBefore", ` +
          `"reservedAfter", "referenceType", "referenceId", note, ` +
          `reason, "performedById") VALUES ($1, gen_random_uuid()::text, ` +
          `$2, $3, $4, $5, $6::"MovementDirection", ` +
          `$7::"ManagedStockMovementType", $8, $9, $10, $11, ` +
          `$12::"ReferenceEntity", $13, $14, $15, $16) ` +
          `RETURNING ${LEDGER_COLS}`,
        [
          tenantId,
          data.productId,
          data.variantId,
          data.comboId,
          data.quantity,
          data.direction,
          data.type,
          data.stockBefore,
          data.stockAfter,
          data.reservedBefore,
          data.reservedAfter,
          data.referenceType,
          data.referenceId,
          data.note,
          data.reason,
          data.performedById,
        ],
      );
      return shapeLedger(rows[0]);
    });
  }

  async find(
    tenantId: string,
    filters: {
      productId?: string;
      variantId?: string;
      type?: string;
      referenceType?: string;
      referenceId?: string;
    },
    skip: number,
    take: number,
  ): Promise<{
    data: Record<string, any>[];
    total: number;
    products: Record<string, any>[];
    variants: Record<string, any>[];
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const where =
          `tenant_id = $1 ` +
          `AND ($2::text IS NULL OR "productId" = $2) ` +
          `AND ($3::text IS NULL OR "variantId" = $3) ` +
          `AND ($4::text IS NULL OR type::text = $4) ` +
          `AND ($5::text IS NULL OR "referenceType"::text = $5) ` +
          `AND ($6::text IS NULL OR "referenceId" = $6)`;
        const params = [
          tenantId,
          filters.productId ?? null,
          filters.variantId ?? null,
          filters.type ?? null,
          filters.referenceType ?? null,
          filters.referenceId ?? null,
        ];
        const dataRows = await tx.query(
          `SELECT ${LEDGER_COLS} FROM "ManagedStockLedger" ` +
            `WHERE ${where} ORDER BY "performedAt" DESC, id DESC ` +
            `LIMIT $7 OFFSET $8`,
          [...params, take, skip],
        );
        const countRows = await tx.query(
          `SELECT count(*)::text AS n FROM "ManagedStockLedger" ` +
            `WHERE ${where}`,
          params,
        );
        const data = dataRows.map(shapeLedger);
        const productIds = [
          ...new Set(data.map((l) => l.productId).filter(Boolean)),
        ] as string[];
        const variantIds = [
          ...new Set(data.map((l) => l.variantId).filter(Boolean)),
        ] as string[];
        const products =
          productIds.length > 0
            ? await tx.query(
                `SELECT id, name, sku, images FROM "Product" ` +
                  `WHERE tenant_id = $1 AND id = ANY($2)`,
                [tenantId, productIds],
              )
            : [];
        let variants: Record<string, any>[] = [];
        if (variantIds.length > 0) {
          const vRows = await tx.query(
            `SELECT id, sku, "productId" FROM "ProductVariant" ` +
              `WHERE tenant_id = $1 AND id = ANY($2)`,
            [tenantId, variantIds],
          );
          const avRows = await tx.query(
            `SELECT pvav.id, pvav."variantId" AS "_variantId", ` +
              `av.id AS "avId", av.value, a.name AS "attributeName" ` +
              `FROM "ProductVariantAttributeValue" pvav ` +
              `JOIN "AttributeValue" av ` +
              `ON av.id = pvav."attributeValueId" AND av.tenant_id = $1 ` +
              `JOIN "Attribute" a ON a.id = av."attributeId" ` +
              `AND a.tenant_id = $1 ` +
              `WHERE pvav.tenant_id = $1 ` +
              `AND pvav."variantId" = ANY($2) ORDER BY pvav.id ASC`,
            [tenantId, variantIds],
          );
          const avMap = new Map<string, any[]>();
          for (const r of avRows) {
            const list = avMap.get(r._variantId as string) ?? [];
            list.push({
              id: r.id,
              variantId: r._variantId,
              attributeValueId: r.avId,
              attributeValue: {
                id: r.avId,
                value: r.value,
                attribute: { name: r.attributeName },
              },
            });
            avMap.set(r._variantId as string, list);
          }
          variants = vRows.map((r) => ({
            ...r,
            attributeValues: avMap.get(r.id as string) ?? [],
          }));
        }
        return {
          data,
          total: Number(countRows[0]?.n ?? 0),
          products,
          variants,
        };
      },
      READ_OPTIONS,
    );
  }

  async hasExistingRestock(
    tenantId: string,
    referenceId: string,
  ): Promise<boolean> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const rows = await tx.query(
          `SELECT id FROM "ManagedStockLedger" ` +
            `WHERE tenant_id = $1 AND "referenceType"::text = 'ORDER' ` +
            `AND "referenceId" = $2 ` +
            `AND type::text IN ('RETURN', 'CANCEL_RELEASE') LIMIT 1`,
          [tenantId, referenceId],
        );
        return rows.length > 0;
      },
      READ_OPTIONS,
    );
  }
}

/**
 * Packet37-C selection (proposed key, flag OFF until coordinator
 * registers it + env companions; ClosureKey cast goes away then).
 * Context-less callers stay Prisma; enabled-but-unwired throws.
 */
export function inventoryDrizzleManagedLedger(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: ManagedStockLedgerDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled('inventory.managed-ledger' as ClosureKey, tenantId)
  ) {
    return null;
  }
  if (!database) {
    throw new Error(
      'Closure "inventory.managed-ledger" is enabled but ' +
        'DatabaseService is not wired into InventoryModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return {
    repository: new ManagedStockLedgerDrizzleRepository(database),
    tenantId,
  };
}
