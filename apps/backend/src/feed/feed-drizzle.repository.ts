import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle read path for feed (packet13e, dual-path flag-off, tags
 * pattern). Parameterized pure SQL on tx.query (SQL-first, DEC-1),
 * explicit tenant_id = $1 on every table/subquery + withTenant RLS
 * GUC, read-only. All tables here are tenant-scoped (SystemSetting,
 * ProductFeedConfig, ProductFeedLog, Product, ProductVariant, Brand,
 * ProductCategory, Category, ProductVariantAttributeValue,
 * AttributeValue, Attribute, PhysicalInventory) — no global table,
 * no invented predicate.
 *
 * Converted read sites (9): store_name setting, catalogue chunk
 * product select, physical-inventory groupBy sums, in-stock id scan
 * (already raw SQL on Prisma; tenant predicate added — RLS already
 * scoped it, so this only narrows to the same rows), preview config
 * + product count + preview products, listConfigs, getLogs.
 *
 * EXCLUSIONS — stay on Prisma pinned:
 * - validateToken: pre-tenant lookup by secret secureToken; the
 *   tenant is DERIVED from the config row, so withTenant cannot run
 *   first, and no SYSTEM_LOOKUP_PURPOSES entry covers feed tokens.
 *   Its own closure/allowlist decision. Downstream generateFeed reads
 *   use the tenantId from that validated config row.
 * - Write-adjacent pre-reads in createConfig/updateConfig/
 *   regenerateToken and all writes (config update, log create,
 *   lastFetchedAt): writes stay Prisma, never split across pools.
 *
 * Shape traps: Decimal columns (basePrice/salePrice/variant price/
 * minPriceFilter) travel ::text and map through Prisma.Decimal so
 * template/Number() behaviour in the service is byte-identical;
 * TIMESTAMP(3) via AT TIME ZONE 'UTC'; managedStockQuantity is the
 * "stock" column; images Json passes through parsed. Nested brand/
 * productCategories(take 1)/variants/attributeValues are correlated
 * json subqueries in ONE statement per chunk (no fan-out join);
 * variant/attribute ordering was unspecified under Prisma — id
 * tiebreaker only orders what Prisma left unspecified. Each chunk is
 * its own read-only tx, mirroring Prisma's per-chunk query (no long
 * tx held across the gzip stream).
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
function codedError(code: string, message: string): Error {
  const e = new Error(message) as Error & { code: string };
  e.code = code;
  return e;
}

/**
 * Packet20c writes ('feed.writes', flag OFF; coordinator registers
 * + env companions): updateConfig (non-secret fields only, feature
 * assert folded into the same tx), logAccess log create, and
 * generateFeed lastFetchedAt touch — 3 sites. PINNED Prisma:
 * createConfig + regenerateToken (secureToken secret write),
 * validateToken (pre-tenant secret lookup), isRestoreWriteBlocked
 * check (restore control; stays Prisma, gates both write legs
 * exactly as before). Returning row shape = reads CONFIG_COLUMNS
 * (secureToken already returned by listConfigs/updateConfig today).
 * Empty update still bumps updatedAt (Prisma @updatedAt parity);
 * missing row -> coded P2025 (Prisma update parity).
 * minPriceFilter binds exact decimal text ::numeric, null explicit.
 */
export function selectFeedWrites(
  flags: ClosureFlagsService | undefined,
  repository: FeedDrizzleRepository | undefined,
  tenantHint?: string,
): { repository: FeedDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId ?? tenantHint;
  if (!flags.isClosureEnabled('feed.writes' as ClosureKey, tenantId))
    return null;
  if (!repository)
    throw new Error(
      'Closure "feed.writes" is enabled but DatabaseService is not wired into FeedModule; refusing to silently fall back to Prisma',
    );
  return { repository, tenantId: tenantHint ?? requireTenantId() };
}

export interface FeedConfigUpdate {
  isActive?: boolean;
  excludeOutOfStock?: boolean;
  minPriceFilter?: number | string | null;
  googleProductCategory?: string | null;
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}
function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}
function toDecimal(value: unknown): Prisma.Decimal {
  return new Prisma.Decimal(value as string);
}
function toDecimalOrNull(value: unknown): Prisma.Decimal | null {
  return value === null || value === undefined
    ? null
    : new Prisma.Decimal(value as string);
}

export interface FeedConfigRow {
  id: string;
  tenantId: string;
  platform: string;
  secureToken: string;
  isActive: boolean;
  excludeOutOfStock: boolean;
  minPriceFilter: Prisma.Decimal | null;
  googleProductCategory: string | null;
  lastFetchedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const CONFIG_COLUMNS = [
  'id',
  'tenant_id AS tenant_id',
  'platform',
  '"secureToken"',
  '"isActive"',
  '"excludeOutOfStock"',
  '"minPriceFilter"::text AS "minPriceFilter"',
  '"googleProductCategory"',
  `("lastFetchedAt" AT TIME ZONE 'UTC') AS "lastFetchedAt"`,
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

export function mapFeedConfigRow(row: Record<string, unknown>): FeedConfigRow {
  return {
    id: row.id as string,
    tenantId: row.tenant_id as string,
    platform: row.platform as string,
    secureToken: row.secureToken as string,
    isActive: row.isActive as boolean,
    excludeOutOfStock: row.excludeOutOfStock as boolean,
    minPriceFilter: toDecimalOrNull(row.minPriceFilter),
    googleProductCategory: (row.googleProductCategory as string) ?? null,
    lastFetchedAt: toDateOrNull(row.lastFetchedAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export interface FeedLogRow {
  id: string;
  tenantId: string;
  platform: string;
  ipAddress: string;
  userAgent: string;
  statusCode: number;
  durationMs: number;
  fetchedAt: Date;
}

export function mapFeedLogRow(row: Record<string, unknown>): FeedLogRow {
  return {
    id: row.id as string,
    tenantId: row.tenant_id as string,
    platform: row.platform as string,
    ipAddress: row.ipAddress as string,
    userAgent: row.userAgent as string,
    statusCode: row.statusCode as number,
    durationMs: row.durationMs as number,
    fetchedAt: toDate(row.fetchedAt),
  };
}

/** Exact feedProductSelect shape (service reads it as any[]). */
export interface FeedProductRow {
  id: string;
  name: string;
  slug: string;
  type: string;
  description: string | null;
  shortDesc: string | null;
  basePrice: Prisma.Decimal;
  salePrice: Prisma.Decimal | null;
  sku: string | null;
  images: unknown;
  availabilityMode: string;
  managedStockQuantity: number;
  reservedStock: number;
  brand: { name: string } | null;
  productCategories: { category: { name: string } }[];
  variants: {
    id: string;
    sku: string;
    price: Prisma.Decimal | null;
    salePrice: Prisma.Decimal | null;
    managedStockQuantity: number;
    reservedStock: number;
    image: string | null;
    images: unknown;
    attributeValues: {
      attributeValue: { value: string; attribute: { name: string } };
    }[];
  }[];
}

export function mapFeedProductRow(
  row: Record<string, unknown>,
): FeedProductRow {
  const variants = (row.variants as Record<string, unknown>[]) ?? [];
  return {
    id: row.id as string,
    name: row.name as string,
    slug: row.slug as string,
    type: row.type as string,
    description: (row.description as string) ?? null,
    shortDesc: (row.shortDesc as string) ?? null,
    basePrice: toDecimal(row.basePrice),
    salePrice: toDecimalOrNull(row.salePrice),
    sku: (row.sku as string) ?? null,
    images: row.images ?? null,
    availabilityMode: row.availabilityMode as string,
    managedStockQuantity: row.managedStockQuantity as number,
    reservedStock: row.reservedStock as number,
    brand: (row.brand as { name: string }) ?? null,
    productCategories:
      (row.productCategories as { category: { name: string } }[]) ?? [],
    variants: variants.map((v) => ({
      id: v.id as string,
      sku: v.sku as string,
      price: toDecimalOrNull(v.price),
      salePrice: toDecimalOrNull(v.salePrice),
      managedStockQuantity: v.managedStockQuantity as number,
      reservedStock: v.reservedStock as number,
      image: (v.image as string) ?? null,
      images: v.images ?? null,
      attributeValues:
        (v.attributeValues as FeedProductRow['variants'][number]['attributeValues']) ??
        [],
    })),
  };
}

export interface FeedProductFilter {
  /** In-stock id set when excludeOutOfStock; null = no id filter. */
  ids: string[] | null;
  /** minPriceFilter as exact decimal text; null = no price filter. */
  minPrice: string | null;
}

export class FeedDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async settingValue(tenantId: string, key: string): Promise<string | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT value FROM "SystemSetting" ` +
            `WHERE tenant_id = $1 AND key = $2 LIMIT 1`,
          [tenantId, key],
        );
        return rows.length > 0 ? (rows[0].value as string) : null;
      },
      READ_OPTIONS,
    );
  }

  async configById(
    tenantId: string,
    id: string,
  ): Promise<FeedConfigRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${CONFIG_COLUMNS} FROM "ProductFeedConfig" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0 ? mapFeedConfigRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  async listConfigs(tenantId: string): Promise<FeedConfigRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${CONFIG_COLUMNS} FROM "ProductFeedConfig" ` +
            `WHERE tenant_id = $1 ORDER BY platform ASC, id ASC`,
          [tenantId],
        );
        return rows.map(mapFeedConfigRow);
      },
      READ_OPTIONS,
    );
  }

  async logs(tenantId: string, platform?: string): Promise<FeedLogRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        let where = 'tenant_id = $1';
        if (platform) {
          params.push(platform);
          where += ` AND platform = $${params.length}`;
        }
        const rows = await tx.query(
          `SELECT id, tenant_id AS tenant_id, platform, "ipAddress", ` +
            `"userAgent", "statusCode", "durationMs", ` +
            `("fetchedAt" AT TIME ZONE 'UTC') AS "fetchedAt" ` +
            `FROM "ProductFeedLog" WHERE ${where} ` +
            `ORDER BY "fetchedAt" DESC, id DESC LIMIT 100`,
          params,
        );
        return rows.map(mapFeedLogRow);
      },
      READ_OPTIONS,
    );
  }

  /**
   * In-stock product ids, verbatim logic of the Prisma raw Prisma query scan
   * (mode-aware availability) + explicit tenant predicate on every
   * table. NOTE preserved quirk: IC simple branch tests per-row
   * quantity-reserved > 0 (EXISTS), not the cross-warehouse sum.
   */
  async inStockProductIds(tenantId: string): Promise<string[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT p.id FROM "Product" p ` +
            `WHERE p.tenant_id = $1 AND (p."availabilityMode" = 'ALWAYS_IN_STOCK' ` +
            `OR (p."availabilityMode" = 'MANAGED_STOCK' AND p.type <> 'variable' ` +
            `AND p."stock" - p."reservedStock" > 0) ` +
            `OR (p."availabilityMode" = 'MANAGED_STOCK' AND p.type = 'variable' ` +
            `AND EXISTS (SELECT 1 FROM "ProductVariant" v ` +
            `WHERE v.tenant_id = $1 AND v."productId" = p.id AND v."isActive" = true ` +
            `AND v."stock" - v."reservedStock" > 0)) ` +
            `OR (p."availabilityMode" = 'INVENTORY_CONTROLLED' AND p.type <> 'variable' ` +
            `AND EXISTS (SELECT 1 FROM "PhysicalInventory" pi ` +
            `WHERE pi.tenant_id = $1 AND pi."productId" = p.id AND pi."variantId" IS NULL ` +
            `AND pi."quantity" - pi."reservedQuantity" > 0)) ` +
            `OR (p."availabilityMode" = 'INVENTORY_CONTROLLED' AND p.type = 'variable' ` +
            `AND EXISTS (SELECT 1 FROM "PhysicalInventory" pi ` +
            `JOIN "ProductVariant" v ON v.id = pi."variantId" ` +
            `WHERE pi.tenant_id = $1 AND v.tenant_id = $1 AND pi."productId" = p.id ` +
            `AND v."isActive" = true AND pi."quantity" - pi."reservedQuantity" > 0)))`,
          [tenantId],
        );
        return rows.map((r) => r.id as string);
      },
      READ_OPTIONS,
    );
  }

  private productWhere(
    filter: FeedProductFilter,
    params: unknown[],
    afterId?: string,
  ): string {
    const where = ['p.tenant_id = $1', 'p."isActive" = true'];
    if (filter.ids !== null) {
      params.push(filter.ids);
      where.push(`p.id = ANY($${params.length}::text[])`);
    }
    if (filter.minPrice !== null) {
      params.push(filter.minPrice);
      where.push(`p."basePrice" >= $${params.length}::numeric`);
    }
    if (afterId !== undefined) {
      params.push(afterId);
      where.push(`p.id > $${params.length}`);
    }
    return where.join(' AND ');
  }

  async countProducts(
    tenantId: string,
    filter: FeedProductFilter,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = this.productWhere(filter, params);
        const rows = await tx.query(
          `SELECT count(*)::text AS count FROM "Product" p WHERE ${where}`,
          params,
        );
        return Number(rows[0]?.count ?? 0);
      },
      READ_OPTIONS,
    );
  }

  /**
   * One catalogue chunk (generateFeed cursor page / preview take-5):
   * isActive + optional id-set/min-price, id ASC, id > afterId is the
   * exact equivalent of Prisma cursor+skip:1 under unique id order.
   */
  async productChunk(
    tenantId: string,
    filter: FeedProductFilter,
    take: number,
    afterId?: string,
  ): Promise<FeedProductRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = this.productWhere(filter, params, afterId);
        params.push(take);
        const rows = await tx.query(
          `SELECT p.id, p.name, p.slug, p.type, p.description, p."shortDesc", ` +
            `p."basePrice"::text AS "basePrice", p."salePrice"::text AS "salePrice", ` +
            `p.sku, p.images, p."availabilityMode", ` +
            `p."stock" AS "managedStockQuantity", p."reservedStock", ` +
            `(SELECT json_build_object('name', b.name) FROM "Brand" b ` +
            `WHERE b.tenant_id = $1 AND b.id = p."brandId") AS brand, ` +
            `COALESCE((SELECT json_agg(x) FROM (SELECT json_build_object(` +
            `'category', json_build_object('name', c.name)) AS x ` +
            `FROM "ProductCategory" pc JOIN "Category" c ON c.id = pc."categoryId" ` +
            `WHERE pc.tenant_id = $1 AND c.tenant_id = $1 AND pc."productId" = p.id ` +
            `ORDER BY pc."categoryId" ASC LIMIT 1) s), '[]'::json) AS "productCategories", ` +
            `COALESCE((SELECT json_agg(v ORDER BY v->>'id') FROM (SELECT json_build_object(` +
            `'id', pv.id, 'sku', pv.sku, 'price', pv.price::text, ` +
            `'salePrice', pv."salePrice"::text, 'managedStockQuantity', pv."stock", ` +
            `'reservedStock', pv."reservedStock", 'image', pv.image, 'images', pv.images, ` +
            `'attributeValues', COALESCE((SELECT json_agg(av ORDER BY ord) ` +
            `FROM (SELECT json_build_object('attributeValue', json_build_object(` +
            `'value', avv.value, 'attribute', json_build_object('name', a.name))) AS av, pvav.id AS ord ` +
            `FROM "ProductVariantAttributeValue" pvav ` +
            `JOIN "AttributeValue" avv ON avv.id = pvav."attributeValueId" ` +
            `JOIN "Attribute" a ON a.id = avv."attributeId" ` +
            `WHERE pvav.tenant_id = $1 AND avv.tenant_id = $1 AND a.tenant_id = $1 ` +
            `AND pvav."variantId" = pv.id) avs), '[]'::json)) AS v ` +
            `FROM "ProductVariant" pv ` +
            `WHERE pv.tenant_id = $1 AND pv."productId" = p.id AND pv."isActive" = true) vs), ` +
            `'[]'::json) AS variants ` +
            `FROM "Product" p WHERE ${where} ORDER BY p.id ASC LIMIT $${params.length}`,
          params,
        );
        return rows.map(mapFeedProductRow);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Physical sums groupBy equivalent: rows for (productId, variantId)
   * where variantId IS NULL for simple ids, any variant row for
   * variant ids — the service's OR shape verbatim.
   */
  async physicalSums(
    tenantId: string,
    productIds: string[],
    variantIds: string[],
  ): Promise<
    { productId: string; variantId: string | null; qty: number; reserved: number }[]
  > {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const ors: string[] = [];
        if (productIds.length > 0) {
          params.push(productIds);
          ors.push(
            `("productId" = ANY($${params.length}::text[]) AND "variantId" IS NULL)`,
          );
        }
        if (variantIds.length > 0) {
          params.push(variantIds);
          ors.push(`"variantId" = ANY($${params.length}::text[])`);
        }
        const rows = await tx.query(
          `SELECT "productId", "variantId", sum(quantity)::text AS qty, ` +
            `sum("reservedQuantity")::text AS reserved FROM "PhysicalInventory" ` +
            `WHERE tenant_id = $1 AND (${ors.join(' OR ')}) ` +
            `GROUP BY "productId", "variantId"`,
          params,
        );
        return rows.map((r) => ({
          productId: r.productId as string,
          variantId: (r.variantId as string) ?? null,
          qty: Number(r.qty ?? 0),
          reserved: Number(r.reserved ?? 0),
        }));
      },
      READ_OPTIONS,
    );
  }

  /** updateConfig leg: platform pre-read + feature assert + update, one tx. */
  async updateConfigWrite(
    tenantId: string,
    id: string,
    allowed: FeedConfigUpdate,
    assertPlatform?: (platform: string) => void,
  ): Promise<FeedConfigRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        if (assertPlatform) {
          const rows = await tx.query(
            `SELECT platform FROM "ProductFeedConfig" ` +
              `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
            [tenantId, id],
          );
          if (rows.length > 0) assertPlatform(rows[0].platform as string);
        }
        const params: unknown[] = [tenantId, id];
        const sets: string[] = [`"updatedAt" = ${NOW_UTC}`];
        const bind = (v: unknown): string => {
          params.push(v);
          return `$${params.length}`;
        };
        if (allowed.isActive !== undefined)
          sets.push(`"isActive" = ${bind(allowed.isActive)}`);
        if (allowed.excludeOutOfStock !== undefined)
          sets.push(`"excludeOutOfStock" = ${bind(allowed.excludeOutOfStock)}`);
        if (allowed.minPriceFilter !== undefined)
          sets.push(
            allowed.minPriceFilter === null
              ? `"minPriceFilter" = NULL`
              : `"minPriceFilter" = ${bind(String(allowed.minPriceFilter))}::numeric`,
          );
        if (allowed.googleProductCategory !== undefined)
          sets.push(
            `"googleProductCategory" = ${bind(allowed.googleProductCategory)}`,
          );
        const rows = await tx.query(
          `UPDATE "ProductFeedConfig" SET ${sets.join(', ')} ` +
            `WHERE tenant_id = $1 AND id = $2 RETURNING ${CONFIG_COLUMNS}`,
          params,
        );
        if (rows.length === 0)
          throw codedError('P2025', 'Record to update not found (ProductFeedConfig)');
        return mapFeedConfigRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /** logAccess leg: append-only access log (errors swallowed by caller, as Prisma). */
  async createLogWrite(
    tenantId: string,
    platform: string,
    ipAddress: string,
    userAgent: string,
    durationMs: number,
  ): Promise<void> {
    await this.database.withTenant(
      tenantId,
      async (tx) => {
        await tx.query(
          `INSERT INTO "ProductFeedLog" ` +
            `(tenant_id, id, platform, "ipAddress", "userAgent", "statusCode", "durationMs", "fetchedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, 200, $6, ${NOW_UTC})`,
          [tenantId, randomUUID(), platform, ipAddress, userAgent, durationMs],
        );
      },
      WRITE_OPTIONS,
    );
  }

  /** generateFeed lastFetchedAt touch; missing row -> P2025 (Prisma update parity). */
  async touchLastFetchedWrite(tenantId: string, id: string): Promise<void> {
    await this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "ProductFeedConfig" SET "lastFetchedAt" = ${NOW_UTC}, ` +
            `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2 RETURNING id`,
          [tenantId, id],
        );
        if (rows.length === 0)
          throw codedError('P2025', 'Record to update not found (ProductFeedConfig)');
      },
      WRITE_OPTIONS,
    );
  }
}
