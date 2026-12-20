import { randomUUID } from 'node:crypto';
import { roundMoney } from '../common/finance/money';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Packet29-B — import OWNING closures, dual-path flag OFF.
 *
 * Converts the 18 write sites refused in packet28 (import.service
 * 16 + order-import order/items 2) into two whole-tx closures:
 *  - 'import.product-group': one product group (parent create/
 *    update, category/tag/brand/attribute resolution, variations,
 *    variant attribute joins, standalone-product delete, parent
 *    price fill, generated variants) in ONE withTenant tx, under a
 *    per-(tenant,parentSku) advisory xact lock, with an in-tx SKU
 *    claim re-read so concurrent imports of the same SKU serialise
 *    and the loser sees the winner's row (create mode skips,
 *    update mode updates) instead of duplicating / P2002-ing.
 *  - 'import.order-create': order + items in ONE tx, claimed by
 *    INSERT ... ON CONFLICT (tenant_id,"displayId") DO NOTHING —
 *    the displayId unique is the exactly-once claim; only the
 *    winner inserts items. A pre-check read keeps the common
 *    duplicate from creating a customer first (Prisma parity).
 *
 * Exactly-once / race hardening vs Prisma (documented divergence,
 * flag-OFF path byte-identical): category/tag/brand/attribute/
 * attributeValue creates are ON CONFLICT DO NOTHING + winner
 * re-read (Prisma P2002-failed the group for tag/category races);
 * product slug conflicts retry with a numeric suffix; variant SKU
 * conflicts adopt the winner row; standalone delete is guarded by
 * NOT EXISTS order items in the DELETE itself.
 *
 * SQL-first: parameterized pure SQL on tx.query only, explicit
 * tenant_id = $1 on every statement + RLS FORCE via withTenant.
 * Money: CSV numbers already parsed by the service (same input as
 * Prisma) are persisted as exact decimal strings via bignumber
 * roundMoney HALF_UP 2dp once (Decimal(10,2) boundary).
 *
 * NOT in these txs (refused census, post/pre-commit intents in the
 * services, unchanged Prisma/other-module legs): media ingest
 * (external HTTP) + syncEntityImages, IC physical stock levelling
 * (stock engine), syncEffectivePrice, plan-limit assert (pre-tx),
 * customer findOrCreate (identity), ensureStatuses (own closure),
 * preloads ('import.reads'), cache invalidation, stock-change
 * notify. No external call runs inside a tx.
 */

export const IMPORT_PRODUCT_GROUP_KEY = 'import.product-group' as ClosureKey;
export const IMPORT_ORDER_CREATE_KEY = 'import.order-create' as ClosureKey;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

/** Exact Decimal(10,2) persist string for a service-parsed amount. */
export function importMoney(value: number | string): string {
  return roundMoney(String(value)).toFixed(2);
}

type Row = Record<string, unknown>;
interface TxLike {
  query(text: string, params?: unknown[]): Promise<Row[]>;
}

const nowParam = () => new Date().toISOString();
const TS = (p: string) => `(${p}::timestamptz AT TIME ZONE 'UTC')`;

export interface ImportGroupTx {
  productBySku(
    sku: string,
  ): Promise<{ id: string; availabilityMode: string } | null>;
  variantBySku(sku: string): Promise<{ id: string } | null>;
  productMode(productId: string): Promise<string>;
  fillParentPriceIfZero(productId: string, price: number): Promise<boolean>;
  categoryBySlug(
    slug: string,
    parentId: string | null,
  ): Promise<{ id: string } | null>;
  createCategory(data: {
    name: string;
    slug: string;
    parentId: string | null;
    sortOrder: number;
  }): Promise<{ id: string; created: boolean }>;
  createTag(data: {
    name: string;
    slug: string;
  }): Promise<{ id: string; created: boolean }>;
  upsertBrand(data: { name: string; slug: string }): Promise<{ id: string }>;
  createAttribute(name: string): Promise<{
    id: string;
    created: boolean;
    values: { id: string; value: string }[];
  }>;
  createAttributeValue(data: {
    value: string;
    sortOrder: number;
    attributeId: string;
  }): Promise<{ id: string }>;
  createProduct(data: Record<string, unknown>): Promise<{
    id: string;
    slug: string;
    sku: string | null;
    basePrice: string;
  }>;
  updateProduct(
    productId: string,
    data: Record<string, unknown>,
  ): Promise<void>;
  productUnchangedRow(productId: string): Promise<Row | null>;
  variantUnchangedRow(variantId: string): Promise<Row | null>;
  standaloneBySku(
    sku: string,
  ): Promise<{ id: string; hasOrderItems: boolean } | null>;
  deleteStandalone(productId: string): Promise<boolean>;
  updateVariant(
    variantId: string,
    productId: string,
    data: Record<string, unknown>,
  ): Promise<void>;
  replaceVariantAttributes(
    variantId: string,
    attributeValueIds: string[],
  ): Promise<void>;
  createVariant(data: {
    productId: string;
    sku: string;
    price?: number;
    salePrice?: number;
    managedStockQuantity: number;
    image?: string;
    attributeValueIds: string[];
  }): Promise<{ id: string; created: boolean }>;
  setProductVariable(productId: string): Promise<void>;
}

export interface ImportOrderCreateData {
  displayId: string;
  customerId: string | null;
  statusId: string;
  subtotal: number;
  shippingCharge: number;
  discount: number;
  total: number;
  shippingAddress: unknown;
  customerNotes: string | null;
  guestName: string | null;
  guestPhone: string | null;
  customerEmail: string | null;
  customerPhone: string | null;
  customerFirstName: string | null;
  customerLastName: string | null;
  customerCity: string | null;
  customerState: string | null;
  customerZip: string | null;
  customerCountry: string | null;
  paymentOptionType: string | null;
  paymentStatus: string;
  viewToken: string;
  timeline: unknown;
  recognition: Record<string, unknown>;
  createdAtIso: string;
  items: {
    productId: string | null;
    variantId: string | null;
    quantity: number;
    price: number;
  }[];
}

export class ImportOwningDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Warehouse resolution legs (systemSetting + warehouse) one read tx. */
  async resolveWarehouse(
    tenantId: string,
  ): Promise<string | null | 'disabled'> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const setting = await tx.query(
          `SELECT value FROM "SystemSetting" WHERE tenant_id = $1 AND key = $2 LIMIT 1`,
          [tenantId, 'inventory_enabled'],
        );
        if (setting[0]?.value !== 'true') return 'disabled' as const;
        for (const typeFilter of [`AND type::text = 'main'`, '']) {
          const rows = await tx.query(
            `SELECT id FROM "Warehouse" WHERE tenant_id = $1 ` +
              `AND "isActive" = true ${typeFilter} ` +
              `ORDER BY "createdAt" ASC, id ASC LIMIT 1`,
            [tenantId],
          );
          if (rows[0]) return rows[0].id as string;
        }
        return null;
      },
      READ_OPTIONS,
    );
  }

  async runProductGroup<T>(
    tenantId: string,
    parentSku: string,
    fn: (tx: ImportGroupTx) => Promise<T>,
  ): Promise<T> {
    return this.database.withTenant(
      tenantId,
      async (rawTx) => {
        const tx = rawTx as unknown as TxLike;
        // Serialise concurrent imports of the same parent SKU;
        // xact lock dies with the tx (PgBouncer-safe).
        await tx.query(
          `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
          [tenantId, `import-product:${parentSku}`],
        );
        return fn(this.groupTx(tenantId, tx));
      },
      WRITE_OPTIONS,
    );
  }

  /** Post-commit image leg: single-tx product images update. */
  async updateProductImages(
    tenantId: string,
    productId: string,
    images: unknown,
  ): Promise<void> {
    await this.database.withTenant(
      tenantId,
      async (tx) => {
        await tx.query(
          `UPDATE "Product" SET images = $3::jsonb, ` +
            `"updatedAt" = ${TS('$4')} ` +
            `WHERE tenant_id = $1 AND id = $2`,
          [tenantId, productId, JSON.stringify(images ?? []), nowParam()],
        );
      },
      WRITE_OPTIONS,
    );
  }

  async orderExists(tenantId: string, displayId: string): Promise<boolean> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id FROM "Order" WHERE tenant_id = $1 AND "displayId" = $2 LIMIT 1`,
          [tenantId, displayId],
        );
        return rows.length > 0;
      },
      READ_OPTIONS,
    );
  }

  async createOrder(
    tenantId: string,
    data: ImportOrderCreateData,
  ): Promise<{ created: boolean; orderId: string | null }> {
    return this.database.withTenant(
      tenantId,
      async (rawTx) => {
        const tx = rawTx as unknown as TxLike;
        const rec = data.recognition ?? {};
        const rows = await tx.query(
          `INSERT INTO "Order" (tenant_id, id, "displayId", "customerId", ` +
            `"statusId", subtotal, "shippingCharge", discount, ` +
            `"discountType", total, "shippingAddress", "customerNotes", ` +
            `"guestName", "guestPhone", "customerEmail", "customerPhone", ` +
            `"customerFirstName", "customerLastName", "customerCity", ` +
            `"customerState", "customerZip", "customerCountry", ` +
            `"paymentOptionType", "paymentStatus", "viewToken", timeline, ` +
            `"firstDeliveredAt", "revenueDate", "revenueDateSource", ` +
            `"createdAt", "updatedAt") VALUES (` +
            `$1,$2,$3,$4,$5,$6,$7,$8,'flat',$9,$10::jsonb,$11,$12,$13,` +
            `$14,$15,$16,$17,$18,$19,$20,$21,$22::"PaymentOptionType",` +
            `$23::"PaymentStatus",$24,$25::jsonb,` +
            `CASE WHEN $26::text IS NULL THEN NULL ELSE ${TS('$26')} END,` +
            `CASE WHEN $27::text IS NULL THEN NULL ELSE ${TS('$27')} END,` +
            `$28,${TS('$29')},${TS('$30')}) ` +
            `ON CONFLICT (tenant_id, "displayId") DO NOTHING RETURNING id`,
          [
            tenantId,
            randomUUID(),
            data.displayId,
            data.customerId,
            data.statusId,
            importMoney(data.subtotal),
            importMoney(data.shippingCharge),
            importMoney(data.discount),
            importMoney(data.total),
            JSON.stringify(data.shippingAddress ?? {}),
            data.customerNotes,
            data.guestName,
            data.guestPhone,
            data.customerEmail,
            data.customerPhone,
            data.customerFirstName,
            data.customerLastName,
            data.customerCity,
            data.customerState,
            data.customerZip,
            data.customerCountry,
            data.paymentOptionType,
            data.paymentStatus,
            data.viewToken,
            JSON.stringify(data.timeline ?? []),
            rec.firstDeliveredAt
              ? new Date(rec.firstDeliveredAt as string).toISOString()
              : null,
            rec.revenueDate
              ? new Date(rec.revenueDate as string).toISOString()
              : null,
            (rec.revenueDateSource as string | undefined) ?? null,
            data.createdAtIso,
            nowParam(),
          ],
        );
        if (!rows[0]) return { created: false, orderId: null };
        const orderId = rows[0].id as string;
        if (data.items.length > 0) {
          const params: unknown[] = [tenantId, orderId];
          const tuples = data.items.map((item) => {
            const base = params.length;
            params.push(
              randomUUID(),
              item.productId,
              item.variantId,
              item.quantity,
              importMoney(item.price),
              nowParam(),
            );
            return (
              `($1,$2,$${base + 1},$${base + 2},$${base + 3},` +
              `$${base + 4},$${base + 5},${TS(`$${base + 6}`)})`
            );
          });
          await tx.query(
            `INSERT INTO "OrderItem" (tenant_id, "orderId", id, ` +
              `"productId", "variantId", quantity, price, "createdAt") ` +
              `VALUES ${tuples.join(', ')}`,
            params,
          );
        }
        return { created: true, orderId };
      },
      WRITE_OPTIONS,
    );
  }

  private groupTx(tenantId: string, tx: TxLike): ImportGroupTx {
    const q = (text: string, params: unknown[] = [tenantId]) =>
      tx.query(text, params);
    return {
      productBySku: async (sku) => {
        const rows = await q(
          `SELECT id, "availabilityMode"::text AS "availabilityMode" ` +
            `FROM "Product" WHERE tenant_id = $1 AND sku = $2 ` +
            `ORDER BY id ASC LIMIT 1 FOR UPDATE`,
          [tenantId, sku],
        );
        return rows[0]
          ? {
              id: rows[0].id as string,
              availabilityMode: rows[0].availabilityMode as string,
            }
          : null;
      },
      variantBySku: async (sku) => {
        const rows = await q(
          `SELECT id FROM "ProductVariant" WHERE tenant_id = $1 AND sku = $2 LIMIT 1`,
          [tenantId, sku],
        );
        return rows[0] ? { id: rows[0].id as string } : null;
      },
      productMode: async (productId) => {
        const rows = await q(
          `SELECT "availabilityMode"::text AS "availabilityMode" ` +
            `FROM "Product" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, productId],
        );
        return (rows[0]?.availabilityMode as string) ?? 'MANAGED_STOCK';
      },
      fillParentPriceIfZero: async (productId, price) => {
        const rows = await q(
          `UPDATE "Product" SET "basePrice" = $3, "updatedAt" = ${TS('$4')} ` +
            `WHERE tenant_id = $1 AND id = $2 AND "basePrice" = 0 RETURNING id`,
          [tenantId, productId, importMoney(price), nowParam()],
        );
        return rows.length > 0;
      },
      categoryBySlug: async (slug, parentId) => {
        // Prisma: parentId undefined = no parent filter.
        const rows =
          parentId === null
            ? await q(
                `SELECT id FROM "Category" WHERE tenant_id = $1 AND slug = $2 ORDER BY id ASC LIMIT 1`,
                [tenantId, slug],
              )
            : await q(
                `SELECT id FROM "Category" WHERE tenant_id = $1 AND slug = $2 AND "parentId" = $3 ORDER BY id ASC LIMIT 1`,
                [tenantId, slug, parentId],
              );
        return rows[0] ? { id: rows[0].id as string } : null;
      },
      createCategory: async (data) => {
        const now = nowParam();
        const rows = await q(
          `INSERT INTO "Category" (tenant_id, id, name, slug, "parentId", ` +
            `"sortOrder", "isActive", "createdAt", "updatedAt") ` +
            `VALUES ($1,$2,$3,$4,$5,$6,true,${TS('$7')},${TS('$7')}) ` +
            `ON CONFLICT (tenant_id, slug) DO NOTHING RETURNING id`,
          [
            tenantId,
            randomUUID(),
            data.name,
            data.slug,
            data.parentId,
            data.sortOrder,
            now,
          ],
        );
        if (rows[0]) return { id: rows[0].id as string, created: true };
        const winner = await q(
          `SELECT id FROM "Category" WHERE tenant_id = $1 AND slug = $2 LIMIT 1`,
          [tenantId, data.slug],
        );
        return { id: winner[0].id as string, created: false };
      },
      createTag: async (data) => {
        const now = nowParam();
        const rows = await q(
          `INSERT INTO "Tag" (tenant_id, id, name, slug, "productCount", ` +
            `"createdAt", "updatedAt") VALUES ($1,$2,$3,$4,1,${TS('$5')},${TS('$5')}) ` +
            `ON CONFLICT (tenant_id, slug) DO NOTHING RETURNING id`,
          [tenantId, randomUUID(), data.name, data.slug, now],
        );
        if (rows[0]) return { id: rows[0].id as string, created: true };
        const winner = await q(
          `SELECT id FROM "Tag" WHERE tenant_id = $1 AND slug = $2 LIMIT 1`,
          [tenantId, data.slug],
        );
        return { id: winner[0].id as string, created: false };
      },
      upsertBrand: async (data) => {
        const now = nowParam();
        const rows = await q(
          `INSERT INTO "Brand" (tenant_id, id, name, slug, "isActive", ` +
            `"createdAt", "updatedAt") VALUES ($1,$2,$3,$4,true,${TS('$5')},${TS('$5')}) ` +
            `ON CONFLICT (tenant_id, slug) DO NOTHING RETURNING id`,
          [tenantId, randomUUID(), data.name, data.slug, now],
        );
        if (rows[0]) return { id: rows[0].id as string };
        const winner = await q(
          `SELECT id FROM "Brand" WHERE tenant_id = $1 AND slug = $2 LIMIT 1`,
          [tenantId, data.slug],
        );
        return { id: winner[0].id as string };
      },
      createAttribute: async (name) => {
        const rows = await q(
          `INSERT INTO "Attribute" (tenant_id, id, name, "createdAt") ` +
            `VALUES ($1,$2,$3,${TS('$4')}) ` +
            `ON CONFLICT (tenant_id, name) DO NOTHING RETURNING id`,
          [tenantId, randomUUID(), name, nowParam()],
        );
        const created = rows.length > 0;
        const id = created
          ? (rows[0].id as string)
          : ((
              await q(
                `SELECT id FROM "Attribute" WHERE tenant_id = $1 AND name = $2 LIMIT 1`,
                [tenantId, name],
              )
            )[0].id as string);
        const values = created
          ? []
          : (
              await q(
                `SELECT id, value FROM "AttributeValue" ` +
                  `WHERE tenant_id = $1 AND "attributeId" = $2 ORDER BY "sortOrder" ASC, id ASC`,
                [tenantId, id],
              )
            ).map((r) => ({ id: r.id as string, value: r.value as string }));
        return { id, created, values };
      },
      createAttributeValue: async (data) => {
        const rows = await q(
          `INSERT INTO "AttributeValue" (tenant_id, id, value, ` +
            `"attributeId", "sortOrder") VALUES ($1,$2,$3,$4,$5) ` +
            `ON CONFLICT (tenant_id, "attributeId", value) DO NOTHING RETURNING id`,
          [
            tenantId,
            randomUUID(),
            data.value,
            data.attributeId,
            data.sortOrder,
          ],
        );
        if (rows[0]) return { id: rows[0].id as string };
        const winner = await q(
          `SELECT id FROM "AttributeValue" WHERE tenant_id = $1 ` +
            `AND "attributeId" = $2 AND value = $3 LIMIT 1`,
          [tenantId, data.attributeId, data.value],
        );
        return { id: winner[0].id as string };
      },
      createProduct: async (data) => {
        const categoryIds = (data.categoryIds as string[]) ?? [];
        const tagIds = (data.tagIds as string[]) ?? [];
        // Slug claim: retry with suffix on unique conflict (race).
        for (let attempt = 0; attempt < 50; attempt++) {
          const slug =
            attempt === 0
              ? (data.slug as string)
              : `${data.slug as string}-${attempt}`;
          const now = nowParam();
          const rows = await q(
            `INSERT INTO "Product" (tenant_id, id, name, slug, sku, type, ` +
              `description, "shortDesc", "basePrice", "salePrice", stock, ` +
              `"categoryId", "brandId", tags, images, "seoMeta", ` +
              `"isFeatured", "isActive", "manageStock", "createdAt", "updatedAt") ` +
              `VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,` +
              `$14::jsonb,'[]'::jsonb,$15::jsonb,$16,$17,true,` +
              `${TS('$18')},${TS('$18')}) ` +
              `ON CONFLICT (tenant_id, slug) DO NOTHING ` +
              `RETURNING id, slug, sku, "basePrice"::text AS "basePrice"`,
            [
              tenantId,
              randomUUID(),
              data.name,
              slug,
              data.sku,
              data.type,
              data.description ?? null,
              data.shortDesc ?? null,
              importMoney(data.basePrice as number),
              data.salePrice === undefined || data.salePrice === null
                ? null
                : importMoney(data.salePrice as number),
              data.managedStockQuantity,
              data.categoryId ?? null,
              data.brandId ?? null,
              JSON.stringify(data.tags ?? []),
              JSON.stringify(data.seoMeta ?? {}),
              data.isFeatured,
              data.isActive,
              now,
            ],
          );
          if (!rows[0]) continue;
          const productId = rows[0].id as string;
          for (const categoryId of categoryIds) {
            await q(
              `INSERT INTO "ProductCategory" (tenant_id, "productId", "categoryId") ` +
                `VALUES ($1,$2,$3) ON CONFLICT ("productId","categoryId") DO NOTHING`,
              [tenantId, productId, categoryId],
            );
          }
          for (const tagId of tagIds) {
            await q(
              `INSERT INTO "ProductTag" (tenant_id, "productId", "tagId") ` +
                `VALUES ($1,$2,$3) ON CONFLICT ("productId","tagId") DO NOTHING`,
              [tenantId, productId, tagId],
            );
          }
          return {
            id: productId,
            slug: rows[0].slug as string,
            sku: rows[0].sku as string | null,
            basePrice: rows[0].basePrice as string,
          };
        }
        throw new Error(
          `import: could not claim product slug ${String(data.slug)}`,
        );
      },
      updateProduct: async (productId, data) => {
        const cols: Record<string, string> = {
          name: 'name',
          description: 'description',
          shortDesc: '"shortDesc"',
          basePrice: '"basePrice"',
          salePrice: '"salePrice"',
          managedStockQuantity: 'stock',
          categoryId: '"categoryId"',
          brandId: '"brandId"',
          tags: 'tags',
          slug: 'slug',
          seoMeta: '"seoMeta"',
          isFeatured: '"isFeatured"',
          isActive: '"isActive"',
          manageStock: '"manageStock"',
          type: 'type',
        };
        const params: unknown[] = [tenantId, productId];
        const sets: string[] = [];
        for (const [key, col] of Object.entries(cols)) {
          if (!(key in data)) continue;
          let value = data[key];
          if (key === 'basePrice' || key === 'salePrice') {
            value =
              value === null || value === undefined
                ? null
                : importMoney(value as number);
          }
          if (key === 'tags' || key === 'seoMeta') {
            params.push(JSON.stringify(value ?? (key === 'tags' ? [] : {})));
            sets.push(`${col} = $${params.length}::jsonb`);
          } else {
            params.push(value ?? null);
            sets.push(`${col} = $${params.length}`);
          }
        }
        params.push(nowParam());
        sets.push(`"updatedAt" = ${TS(`$${params.length}`)}`);
        await q(
          `UPDATE "Product" SET ${sets.join(', ')} WHERE tenant_id = $1 AND id = $2`,
          params,
        );
        const catIds = (
          (data.productCategories as Row)?.create as Row[] | undefined
        )?.map((c) => c.categoryId as string);
        if (data.productCategories !== undefined) {
          await q(
            `DELETE FROM "ProductCategory" WHERE tenant_id = $1 AND "productId" = $2`,
            [tenantId, productId],
          );
          for (const categoryId of catIds ?? []) {
            await q(
              `INSERT INTO "ProductCategory" (tenant_id, "productId", "categoryId") VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
              [tenantId, productId, categoryId],
            );
          }
        }
        const tagIds = (
          (data.productTags as Row)?.create as Row[] | undefined
        )?.map((t) => t.tagId as string);
        if (data.productTags !== undefined) {
          await q(
            `DELETE FROM "ProductTag" WHERE tenant_id = $1 AND "productId" = $2`,
            [tenantId, productId],
          );
          for (const tagId of tagIds ?? []) {
            await q(
              `INSERT INTO "ProductTag" (tenant_id, "productId", "tagId") VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
              [tenantId, productId, tagId],
            );
          }
        }
      },
      productUnchangedRow: async (productId) => {
        const rows = await q(
          `SELECT p.name, p.slug, p.description, p."shortDesc", ` +
            `p."basePrice"::text AS "basePrice", p."salePrice"::text AS "salePrice", ` +
            `p.stock AS "managedStockQuantity", p.type, p."isFeatured", ` +
            `p."isActive", p."manageStock", p."categoryId", p."brandId", ` +
            `p.tags, p."seoMeta", ` +
            `COALESCE((SELECT jsonb_agg(pc."categoryId") FROM "ProductCategory" pc ` +
            `WHERE pc.tenant_id = $1 AND pc."productId" = p.id), '[]'::jsonb) AS "categoryIds", ` +
            `COALESCE((SELECT jsonb_agg(pt."tagId") FROM "ProductTag" pt ` +
            `WHERE pt.tenant_id = $1 AND pt."productId" = p.id), '[]'::jsonb) AS "tagIds" ` +
            `FROM "Product" p WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
          [tenantId, productId],
        );
        if (!rows[0]) return null;
        const r = rows[0];
        return {
          ...r,
          productCategories: (r.categoryIds as string[]).map((categoryId) => ({
            categoryId,
          })),
          productTags: (r.tagIds as string[]).map((tagId) => ({ tagId })),
        };
      },
      variantUnchangedRow: async (variantId) => {
        const rows = await q(
          `SELECT price::text AS price, "salePrice"::text AS "salePrice", ` +
            `stock AS "managedStockQuantity", image, "productId" ` +
            `FROM "ProductVariant" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, variantId],
        );
        return rows[0] ?? null;
      },
      standaloneBySku: async (sku) => {
        const rows = await q(
          `SELECT p.id, EXISTS (SELECT 1 FROM "OrderItem" oi ` +
            `WHERE oi.tenant_id = $1 AND oi."productId" = p.id) AS "hasOrderItems" ` +
            `FROM "Product" p WHERE p.tenant_id = $1 AND p.sku = $2 ORDER BY p.id ASC LIMIT 1`,
          [tenantId, sku],
        );
        return rows[0]
          ? {
              id: rows[0].id as string,
              hasOrderItems: rows[0].hasOrderItems as boolean,
            }
          : null;
      },
      deleteStandalone: async (productId) => {
        const rows = await q(
          `DELETE FROM "Product" p WHERE p.tenant_id = $1 AND p.id = $2 ` +
            `AND NOT EXISTS (SELECT 1 FROM "OrderItem" oi ` +
            `WHERE oi.tenant_id = $1 AND oi."productId" = p.id) RETURNING p.id`,
          [tenantId, productId],
        );
        return rows.length > 0;
      },
      updateVariant: async (variantId, productId, data) => {
        const params: unknown[] = [tenantId, variantId, productId];
        const sets = [`"productId" = $3`];
        const cols: Record<string, string> = {
          price: 'price',
          salePrice: '"salePrice"',
          managedStockQuantity: 'stock',
          image: 'image',
        };
        for (const [key, col] of Object.entries(cols)) {
          if (!(key in data)) continue;
          let value = data[key];
          if (key === 'price' || key === 'salePrice') {
            value =
              value === null || value === undefined
                ? null
                : importMoney(value as number | string);
          }
          params.push(value ?? null);
          sets.push(`${col} = $${params.length}`);
        }
        params.push(nowParam());
        sets.push(`"updatedAt" = ${TS(`$${params.length}`)}`);
        await q(
          `UPDATE "ProductVariant" SET ${sets.join(', ')} WHERE tenant_id = $1 AND id = $2`,
          params,
        );
      },
      replaceVariantAttributes: async (variantId, attributeValueIds) => {
        await q(
          `DELETE FROM "ProductVariantAttributeValue" WHERE tenant_id = $1 AND "variantId" = $2`,
          [tenantId, variantId],
        );
        for (const attributeValueId of attributeValueIds) {
          await q(
            `INSERT INTO "ProductVariantAttributeValue" (tenant_id, id, "variantId", "attributeValueId") ` +
              `VALUES ($1,$2,$3,$4) ON CONFLICT ("variantId","attributeValueId") DO NOTHING`,
            [tenantId, randomUUID(), variantId, attributeValueId],
          );
        }
      },
      createVariant: async (data) => {
        const now = nowParam();
        const rows = await q(
          `INSERT INTO "ProductVariant" (tenant_id, id, "productId", sku, ` +
            `price, "salePrice", stock, image, "createdAt", "updatedAt") ` +
            `VALUES ($1,$2,$3,$4,$5,$6,$7,$8,${TS('$9')},${TS('$9')}) ` +
            `ON CONFLICT (tenant_id, sku) DO NOTHING RETURNING id`,
          [
            tenantId,
            randomUUID(),
            data.productId,
            data.sku,
            data.price === undefined ? null : importMoney(data.price),
            data.salePrice === undefined ? null : importMoney(data.salePrice),
            data.managedStockQuantity,
            data.image ?? null,
            now,
          ],
        );
        if (!rows[0]) {
          const winner = await q(
            `SELECT id FROM "ProductVariant" WHERE tenant_id = $1 AND sku = $2 LIMIT 1`,
            [tenantId, data.sku],
          );
          return { id: winner[0].id as string, created: false };
        }
        const variantId = rows[0].id as string;
        for (const attributeValueId of data.attributeValueIds) {
          await q(
            `INSERT INTO "ProductVariantAttributeValue" (tenant_id, id, "variantId", "attributeValueId") ` +
              `VALUES ($1,$2,$3,$4) ON CONFLICT ("variantId","attributeValueId") DO NOTHING`,
            [tenantId, randomUUID(), variantId, attributeValueId],
          );
        }
        return { id: variantId, created: true };
      },
      setProductVariable: async (productId) => {
        await q(
          `UPDATE "Product" SET type = 'variable', "updatedAt" = ${TS('$3')} ` +
            `WHERE tenant_id = $1 AND id = $2`,
          [tenantId, productId, nowParam()],
        );
      },
    };
  }
}

export interface ImportOwningSelection {
  repository: ImportOwningDrizzleRepository;
  tenantId: string;
}

function selectOwning(
  key: ClosureKey,
  flags: ClosureFlagsService | undefined,
  repository: ImportOwningDrizzleRepository | undefined,
): ImportOwningSelection | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled(key, tenantId)) return null;
  if (!repository) {
    throw new Error(
      `Closure "${key}" is enabled but DatabaseService is not wired ` +
        'into ImportModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export const selectImportProductGroup = (
  flags: ClosureFlagsService | undefined,
  repository: ImportOwningDrizzleRepository | undefined,
) => selectOwning(IMPORT_PRODUCT_GROUP_KEY, flags, repository);

export const selectImportOrderCreate = (
  flags: ClosureFlagsService | undefined,
  repository: ImportOwningDrizzleRepository | undefined,
) => selectOwning(IMPORT_ORDER_CREATE_KEY, flags, repository);
