import { randomUUID } from 'node:crypto';
import { Money } from '../common/finance/money';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet31-A — stores product sync/ingest owning closures
 * (proposed keys 'stores.product-sync' + 'stores.product-import';
 * both flag OFF, registry + env companions coordinator-owned,
 * NOT edited here — ClosureKey casts go away at integration,
 * packet30-C pattern).
 *
 * ProductSyncService legs (provider calls stay OUTSIDE any tx
 * exactly as today — read mapping/states -> external call ->
 * write mapping/states; no caller Prisma tx spans them):
 * mapping read/create/delete, stale-mapping remap + variant
 * reset (ONE tx; Prisma path is two autocommits), field-state
 * reads + upsert batch (one tx, externalValue undefined-keep
 * vs null-clear and ecoMateHashAtRebase/lastPushedAt
 * undefined-keep replicated exactly), variant mapping read +
 * upsert batch (one tx, image-identity absent = keep), media
 * mapping keys + create batch, SKU upsert, category term read,
 * attribute-value names read, override audit run+item (ONE tx;
 * Prisma path is two autocommits).
 *
 * StoreProductImportService owning closures, each whole-tx,
 * never split Prisma/Drizzle writes:
 * - LINK tx: product mapping + variant mappings (plain
 *   multi-row insert, dup = P2002 parity) + field-state
 *   upserts + assignment + no-steal SKU anchors.
 * - CREATE tx: product + variants + variant attribute rows +
 *   product categories/tags + mappings + baseline field states
 *   (plain insert, dup = P2002 parity) + assignment + SKU
 *   anchor. Baseline rows are built by a pure caller callback
 *   inside the tx from the INSERT ... RETURNING product shape
 *   (prices as exact numeric text, same String() hash input
 *   as Prisma.Decimal). Money binds as exact decimal strings
 *   via bignumber.js (DEC-13); the upstream normalize step
 *   already produced JS numbers (pinned, unchanged), so
 *   String(number) is the identical value Prisma.Decimal
 *   received — no float arithmetic happens here.
 * - Remote-gone UNLINK tx: variant/field-state/assignment
 *   deletes + mapping delete (P2025 parity).
 * - Skip upsert/delete/clear, mapping-by-external + clash +
 *   assignment reads gating the txs, variant-SKU clash /
 *   product-SKU / slug reads, taxonomy get-or-create
 *   (category/tag/brand/attribute/value, insert-or-adopt).
 *
 * Exactly-once hardening (pinned divergences, flag-ON only):
 * - No-steal SKU anchor is ONE atomic INSERT ... ON CONFLICT
 *   DO UPDATE ... WHERE held productId IS NULL or = ours;
 *   no row back = mismatch (Prisma read-then-upsert could
 *   steal under a concurrent import).
 * - Media mapping create batch is ON CONFLICT DO NOTHING
 *   (concurrent sync adopts instead of P2002 failing sync).
 * - Taxonomy get-or-create is insert-or-adopt in one tx
 *   (Prisma create-then-P2002-then-reread; same outcomes,
 *   incl. tag slug-collision -> no row -> tag skipped).
 * - Deterministic tiebreakers where Prisma order was
 *   unspecified (field states by field, variant mappings by
 *   variantId, attribute values by id).
 *
 * SECRETS: no credential/token column is ever selected,
 * inserted or logged; StoreCredential is never read here.
 * Packet32-A converted catalog annotate + SyncRun
 * management + import-images update. Packet32-B:
 * requireStore + loadProduct deep-include
 * converted under this same 'stores.product-sync' key
 * (flag OFF): Store reads select non-secret scalars only,
 * settings reconstructed from the baseUrl/shop/
 * mediaProbeUrl subkeys (never whole settings, never
 * identityFingerprint); loadProduct is parent-first +
 * tenant-predicated IN legs in ONE read tx, decimals as
 * canonical exact strings (String() parity with
 * Prisma.Decimal, hash-identical), deterministic variant
 * order (sortOrder, createdAt, id — Prisma include order
 * was unspecified). Pinned Prisma legs remaining:
 * requireImportableStore + storeWithSecrets credential
 * read, link-target deep-include, listSkips
 * (stores.reads).
 *
 * Context-less callers stay Prisma even flag-ON: selectors
 * return null with no tenant context; enabled-but-unwired
 * still throws.
 *
 * SQL-first: parameterized pure SQL on tx.query ($1
 * placeholders, Rust-shareable), explicit tenant_id predicate
 * + RLS, TIMESTAMP(3) read AT TIME ZONE 'UTC' / written
 * (now() AT TIME ZONE 'UTC'), @updatedAt bumped on every
 * update exactly as Prisma does, ids app-generated. Error
 * parity: 23505 -> P2002 with meta.target derived from the
 * constraint name (slug-race detection depends on it),
 * 23503 -> P2003, missing/other-tenant delete/update ->
 * P2025. Golden: src/stores/__tests__/
 * packet31a-stores-product-sync.golden.spec.ts (DEC-22).
 */

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

type Row = Record<string, unknown>;
type Tx = Pick<TenantTx, 'query'>;

function codedError(
  code: string,
  message: string,
  cause?: unknown,
  meta?: Record<string, unknown>,
): Error {
  const err = new Error(message) as Error & {
    code: string;
    cause?: unknown;
    meta?: Record<string, unknown>;
  };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  if (meta !== undefined) err.meta = meta;
  return err;
}

/** Constraint name -> Prisma meta.target field list. */
function targetFromConstraint(constraint: unknown): string[] {
  if (typeof constraint !== 'string' || !constraint) return [];
  const stripped = constraint
    .replace(/_key$/, '')
    .replace(/^[^_]+_tenant_id_/, '')
    .replace(/^[^_]+_/, '');
  return stripped.split('_').filter(Boolean);
}

function rethrowMapped(err: unknown, table: string): never {
  const code = (err as { code?: string })?.code;
  if (code === 'P2025' || code === 'P2002') throw err;
  if (code === '23505') {
    throw codedError('P2002', `Unique constraint failed (${table})`, err, {
      target: targetFromConstraint(
        (err as { constraint?: unknown })?.constraint,
      ),
    });
  }
  if (code === '23503') {
    throw codedError('P2003', `Foreign key constraint failed (${table})`, err);
  }
  throw err;
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

/** Exact decimal bind string; JS number only via String() repr. */
/**
 * Canonical price string matching Prisma.Decimal String()
 * (decimal.js strips trailing zeros: numeric '1250.50' ->
 * '1250.5'). readEcoMateFields hashes String(price), so the
 * CREATE tx returning shape must match or baseline hashes
 * diverge from the Prisma path (golden-caught).
 */
function moneyCanonical(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return new Money(String(value)).toString();
}

function moneyBind(value: number | string | null): string | null {
  if (value === null) return null;
  const text = typeof value === 'number' ? String(value) : value;
  const parsed = new Money(text);
  if (!parsed.isFinite()) {
    throw new TypeError(`moneyBind(): non-finite input ${text}`);
  }
  return parsed.toFixed();
}

// Coordinator registers these keys + env companions at
// packet31 integration (not touched here).
const PRODUCT_SYNC_KEY = 'stores.product-sync' as ClosureKey;
const PRODUCT_IMPORT_KEY = 'stores.product-import' as ClosureKey;

function selector(
  key: ClosureKey,
  flags: ClosureFlagsService | undefined,
  repository: StoresProductSyncDrizzleRepository | undefined,
): { repository: StoresProductSyncDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(key, tenantId)) return null;
  if (!repository) {
    throw new Error(
      `Closure "${key}" is enabled but DatabaseService is not ` +
        'wired into StoresModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId };
}

export function storesProductSync(
  flags: ClosureFlagsService | undefined,
  repository: StoresProductSyncDrizzleRepository | undefined,
) {
  return selector(PRODUCT_SYNC_KEY, flags, repository);
}
export function storesProductImport(
  flags: ClosureFlagsService | undefined,
  repository: StoresProductSyncDrizzleRepository | undefined,
) {
  return selector(PRODUCT_IMPORT_KEY, flags, repository);
}

export interface FieldStateWrite {
  field: string;
  ownership: string;
  baselineHash: string | null;
  externalHash: string | null;
  /** undefined = keep recorded value; null = clear (DbNull). */
  externalValue?: unknown;
  /** undefined = keep on update / null on create. */
  ecoMateHashAtRebase?: string | null;
  evidence?: string;
  /** undefined = keep on update / null on create. */
  lastPushedAt?: Date;
}

const MAPPING_COLS =
  `tenant_id AS "tenantId", id, "storeId", "productId", "externalId", ` +
  `"externalUrl", origin::text AS origin, "lastEvaluatedVersion", ` +
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

const FIELD_STATE_COLS =
  `tenant_id AS "tenantId", id, "storeId", "productId", field, ` +
  `ownership::text AS ownership, "baselineHash", "externalHash", ` +
  `"externalValue", "ecoMateHashAtRebase", evidence::text AS evidence, ` +
  `("lastPushedAt" AT TIME ZONE 'UTC') AS "lastPushedAt", ` +
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

const SKIP_COLS =
  `tenant_id AS "tenantId", id, "storeId", "externalId", note, ` +
  `"skippedBy", ("skippedAt" AT TIME ZONE 'UTC') AS "skippedAt", ` +
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

function mapDates(row: Row, keys: string[]): Row {
  const out = { ...row };
  for (const key of keys) {
    if (out[key] !== null && out[key] !== undefined)
      out[key] = toDate(out[key]);
  }
  return out;
}

export class StoresProductSyncDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private write<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, WRITE_OPTIONS);
  }
  private read<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, READ_OPTIONS);
  }

  // ── Shared tx-scoped primitives ──────────────────────────────

  private async insertProductMapping(
    tx: Tx,
    tenantId: string,
    input: {
      storeId: string;
      productId: string;
      externalId: string;
      externalUrl?: string | null;
      origin?: string;
    },
  ): Promise<Row> {
    const rows = await tx.query(
      `INSERT INTO "StoreProductMapping" AS m (tenant_id, id, "storeId", ` +
        `"productId", "externalId", "externalUrl", origin, "createdAt", "updatedAt") ` +
        `VALUES ($1, $2, $3, $4, $5, $6, $7::"MappingOrigin", ${NOW_UTC}, ${NOW_UTC}) ` +
        `RETURNING ${MAPPING_COLS}`,
      [
        tenantId,
        randomUUID(),
        input.storeId,
        input.productId,
        input.externalId,
        input.externalUrl ?? null,
        input.origin ?? 'PUSH',
      ],
    );
    return mapDates(rows[0], ['createdAt', 'updatedAt']);
  }

  private async upsertFieldStateRows(
    tx: Tx,
    tenantId: string,
    storeId: string,
    productId: string,
    writes: FieldStateWrite[],
  ): Promise<void> {
    for (const w of writes) {
      const hasExternal = w.externalValue !== undefined;
      const hasRebase = w.ecoMateHashAtRebase !== undefined;
      const hasPushed = w.lastPushedAt !== undefined;
      await tx.query(
        `INSERT INTO "ProductStoreFieldState" AS s (tenant_id, id, "storeId", ` +
          `"productId", field, ownership, "baselineHash", "externalHash", ` +
          `"externalValue", "ecoMateHashAtRebase", evidence, "lastPushedAt", ` +
          `"createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, ` +
          `$6::"FieldOwnership", $7, $8, $9::jsonb, $10, ` +
          `$11::"OwnershipEvidence", ($12::timestamptz AT TIME ZONE 'UTC'), ` +
          `${NOW_UTC}, ${NOW_UTC}) ` +
          `ON CONFLICT ("storeId", "productId", field) DO UPDATE SET ` +
          `ownership = EXCLUDED.ownership, ` +
          `"baselineHash" = EXCLUDED."baselineHash", ` +
          `"externalHash" = EXCLUDED."externalHash", ` +
          `"externalValue" = CASE WHEN $13 THEN EXCLUDED."externalValue" ` +
          `ELSE s."externalValue" END, ` +
          `"ecoMateHashAtRebase" = CASE WHEN $14 ` +
          `THEN EXCLUDED."ecoMateHashAtRebase" ELSE s."ecoMateHashAtRebase" END, ` +
          `evidence = EXCLUDED.evidence, ` +
          `"lastPushedAt" = CASE WHEN $15 THEN EXCLUDED."lastPushedAt" ` +
          `ELSE s."lastPushedAt" END, ` +
          `"updatedAt" = ${NOW_UTC} ` +
          `WHERE s.tenant_id = $1`,
        [
          tenantId,
          randomUUID(),
          storeId,
          productId,
          w.field,
          w.ownership,
          w.baselineHash,
          w.externalHash,
          hasExternal && w.externalValue !== null
            ? JSON.stringify(w.externalValue)
            : null,
          hasRebase ? w.ecoMateHashAtRebase : null,
          w.evidence ?? 'INFERRED',
          hasPushed ? (w.lastPushedAt as Date).toISOString() : null,
          hasExternal,
          hasRebase,
          hasPushed,
        ],
      );
    }
  }

  /** Plain multi-row insert (createMany parity: dup = P2002). */
  private async insertFieldStateRows(
    tx: Tx,
    tenantId: string,
    storeId: string,
    productId: string,
    writes: FieldStateWrite[],
  ): Promise<void> {
    if (writes.length === 0) return;
    const params: unknown[] = [tenantId, storeId, productId];
    const tuples = writes.map((w) => {
      const base = params.length;
      params.push(
        randomUUID(),
        w.field,
        w.ownership,
        w.baselineHash,
        w.externalHash,
        w.externalValue === undefined || w.externalValue === null
          ? null
          : JSON.stringify(w.externalValue),
        w.ecoMateHashAtRebase ?? null,
        w.evidence ?? 'INFERRED',
      );
      return (
        `($1, $${base + 1}, $2, $3, $${base + 2}, ` +
        `$${base + 3}::"FieldOwnership", $${base + 4}, $${base + 5}, ` +
        `$${base + 6}::jsonb, $${base + 7}, $${base + 8}::"OwnershipEvidence", ` +
        `NULL, ${NOW_UTC}, ${NOW_UTC})`
      );
    });
    await tx.query(
      `INSERT INTO "ProductStoreFieldState" AS s (tenant_id, id, "storeId", ` +
        `"productId", field, ownership, "baselineHash", "externalHash", ` +
        `"externalValue", "ecoMateHashAtRebase", evidence, "lastPushedAt", ` +
        `"createdAt", "updatedAt") VALUES ${tuples.join(', ')}`,
      params,
    );
  }

  /** Plain multi-row insert (createMany parity: dup = P2002). */
  private async insertVariantMappingRows(
    tx: Tx,
    tenantId: string,
    rows: Array<{
      storeId: string;
      productId: string;
      variantId: string;
      externalId: string;
      origin: string;
    }>,
  ): Promise<void> {
    if (rows.length === 0) return;
    const params: unknown[] = [tenantId];
    const tuples = rows.map((r) => {
      const base = params.length;
      params.push(
        randomUUID(),
        r.storeId,
        r.productId,
        r.variantId,
        r.externalId,
        r.origin,
      );
      return (
        `($1, $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, ` +
        `$${base + 5}, $${base + 6}::"MappingOrigin", ${NOW_UTC}, ${NOW_UTC})`
      );
    });
    await tx.query(
      `INSERT INTO "StoreVariantMapping" AS m (tenant_id, id, "storeId", ` +
        `"productId", "variantId", "externalId", origin, "createdAt", "updatedAt") ` +
        `VALUES ${tuples.join(', ')}`,
      params,
    );
  }

  private async insertAssignment(
    tx: Tx,
    tenantId: string,
    storeId: string,
    productId: string,
  ): Promise<void> {
    await tx.query(
      `INSERT INTO "ProductStoreAssignment" AS a (tenant_id, id, "storeId", ` +
        `"productId", source, available, "createdAt", "updatedAt") ` +
        `VALUES ($1, $2, $3, $4, 'MANUAL'::"StoreAssignmentSource", true, ` +
        `${NOW_UTC}, ${NOW_UTC})`,
      [tenantId, randomUUID(), storeId, productId],
    );
  }

  /**
   * Atomic no-steal SKU anchor. Returns false when the SKU is
   * held by another product (caller records the mismatch).
   */
  private async anchorSku(
    tx: Tx,
    tenantId: string,
    storeId: string,
    sku: string,
    productId: string,
  ): Promise<boolean> {
    const rows = await tx.query(
      `INSERT INTO "StoreSkuMapping" AS k (tenant_id, id, "storeId", sku, ` +
        `"productId", "createdAt", "updatedAt") ` +
        `VALUES ($1, $2, $3, $4, $5, ${NOW_UTC}, ${NOW_UTC}) ` +
        `ON CONFLICT ("storeId", sku) DO UPDATE SET ` +
        `"productId" = EXCLUDED."productId", "updatedAt" = ${NOW_UTC} ` +
        `WHERE k.tenant_id = $1 AND (k."productId" IS NULL OR k."productId" = $5) ` +
        `RETURNING id`,
      [tenantId, randomUUID(), storeId, sku, productId],
    );
    return rows.length > 0;
  }

  // ── ProductSyncService legs ──────────────────────────────────

  /**
   * Packet32-B requireStore twin: non-secret Store scalars
   * only; settings rebuilt from named subkeys, the identity
   * fingerprint column is never selected. Null = missing or
   * other-tenant (caller throws the same 404 as Prisma).
   */
  async requireStoreRow(
    tenantId: string,
    storeId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT tenant_id AS "tenantId", id, kind::text AS kind, name, ` +
          `"logoUrl", "domainNormalised", "providerStoreId", ` +
          `status::text AS status, "healthState"::text AS "healthState", ` +
          `"autoSyncEnabled", ` +
          `(settings -> 'baseUrl') AS "baseUrl", ` +
          `(settings -> 'shop') AS "shop", ` +
          `(settings -> 'mediaProbeUrl') AS "mediaProbeUrl", ` +
          `"pluginVersion", capabilities, ` +
          `("lastSyncAt" AT TIME ZONE 'UTC') AS "lastSyncAt", ` +
          `("lastHealthCheckAt" AT TIME ZONE 'UTC') AS "lastHealthCheckAt", ` +
          `"lastError", ` +
          `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
          `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
          `FROM "Store" WHERE tenant_id = $1 AND id = $2`,
        [tenantId, storeId],
      );
      if (!rows[0]) return null;
      const { baseUrl, shop, mediaProbeUrl, ...rest } = rows[0];
      const settings: Record<string, unknown> = {};
      if (baseUrl !== null && baseUrl !== undefined) {
        settings.baseUrl = baseUrl;
      }
      if (shop !== null && shop !== undefined) settings.shop = shop;
      if (mediaProbeUrl !== null && mediaProbeUrl !== undefined) {
        settings.mediaProbeUrl = mediaProbeUrl;
      }
      return {
        ...mapDates(rest, [
          'lastSyncAt',
          'lastHealthCheckAt',
          'createdAt',
          'updatedAt',
        ]),
        settings,
      };
    });
  }

  /**
   * Packet32-B loadProduct deep-include twin: product +
   * variants(+attributeValues) + brand + productTags +
   * sizeChart + category{sizeChart} +
   * productCategories{category{sizeChart}} in ONE read tx
   * (snapshot-consistent; Prisma include was several
   * queries). Every leg tenant-predicated; a product owned
   * by another tenant reads null (caller 404, no leak).
   * Decimal columns return canonical exact strings.
   */
  async loadProductDeep(
    tenantId: string,
    productId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const chartCols = (alias: string, prefix: string) =>
        `${alias}.tenant_id AS "${prefix}tenantId", ` +
        `${alias}.id AS "${prefix}id", ${alias}.name AS "${prefix}name", ` +
        `${alias}.description AS "${prefix}description", ` +
        `${alias}.image AS "${prefix}image", ` +
        `${alias}."tableData" AS "${prefix}tableData", ` +
        `${alias}."isActive" AS "${prefix}isActive", ` +
        `(${alias}."createdAt" AT TIME ZONE 'UTC') AS "${prefix}createdAt", ` +
        `(${alias}."updatedAt" AT TIME ZONE 'UTC') AS "${prefix}updatedAt"`;
      const mapChart = (row: Row, prefix: string): Row | null => {
        if (row[`${prefix}id`] === null || row[`${prefix}id`] === undefined) {
          return null;
        }
        const out: Row = {};
        for (const key of [
          'tenantId',
          'id',
          'name',
          'description',
          'image',
          'tableData',
          'isActive',
          'createdAt',
          'updatedAt',
        ]) {
          out[key] = row[`${prefix}${key}`] ?? null;
        }
        return mapDates(out, ['createdAt', 'updatedAt']);
      };

      const productRows = await tx.query(
        `SELECT tenant_id AS "tenantId", id, name, slug, type, ` +
          `description, "shortDesc", "basePrice"::text AS "basePrice", ` +
          `"salePrice"::text AS "salePrice", ` +
          `"effectivePrice"::text AS "effectivePrice", sku, ` +
          `stock AS "managedStockQuantity", "lowStockQty", "weightGram", ` +
          `customizations, "availabilityMode"::text AS "availabilityMode", ` +
          `"standardCost"::text AS "standardCost", "categoryId", tags, ` +
          `images, "seoMeta", "isFeatured", "isActive", status, ` +
          `"manageStock", "syncManagedStock", ` +
          `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
          `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", "brandId", ` +
          `"reservedStock", "warehouseId", "defaultBinLocationId", ` +
          `"sizeChartId", "videoUrl", "detailRows", "descriptionSections" ` +
          `FROM "Product" WHERE tenant_id = $1 AND id = $2`,
        [tenantId, productId],
      );
      if (!productRows[0]) return null;
      const product: Row = {
        ...mapDates(productRows[0], ['createdAt', 'updatedAt']),
        basePrice: moneyCanonical(productRows[0].basePrice),
        salePrice: moneyCanonical(productRows[0].salePrice),
        effectivePrice: moneyCanonical(productRows[0].effectivePrice),
        standardCost: moneyCanonical(productRows[0].standardCost),
      };

      const variantRows = await tx.query(
        `SELECT tenant_id AS "tenantId", id, "productId", sku, ` +
          `"sortOrder", price::text AS price, ` +
          `"salePrice"::text AS "salePrice", ` +
          `stock AS "managedStockQuantity", ` +
          `"standardCost"::text AS "standardCost", image, images, ` +
          `"isActive", ("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
          `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", ` +
          `"reservedStock", "warehouseId", "binLocationId" ` +
          `FROM "ProductVariant" ` +
          `WHERE tenant_id = $1 AND "productId" = $2 ` +
          `ORDER BY "sortOrder" ASC, "createdAt" ASC, id ASC`,
        [tenantId, productId],
      );
      const variants: Row[] = variantRows.map((r) => ({
        ...mapDates(r, ['createdAt', 'updatedAt']),
        price: moneyCanonical(r.price),
        salePrice: moneyCanonical(r.salePrice),
        standardCost: moneyCanonical(r.standardCost),
        attributeValues: [] as Row[],
      }));
      if (variants.length > 0) {
        const avRows = await tx.query(
          `SELECT tenant_id AS "tenantId", id, "variantId", ` +
            `"attributeValueId" FROM "ProductVariantAttributeValue" ` +
            `WHERE tenant_id = $1 AND "variantId" = ANY($2::text[]) ` +
            `ORDER BY id ASC`,
          [tenantId, variants.map((v) => v.id as string)],
        );
        const byVariant = new Map(
          variants.map((v) => [v.id as string, v.attributeValues as Row[]]),
        );
        for (const av of avRows) {
          byVariant.get(av.variantId as string)?.push(av);
        }
      }

      let brand: Row | null = null;
      if (product.brandId) {
        const brandRows = await tx.query(
          `SELECT tenant_id AS "tenantId", id, name, slug, logo, ` +
            `"isActive", ("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
            `FROM "Brand" WHERE tenant_id = $1 AND id = $2`,
          [tenantId, product.brandId],
        );
        brand = brandRows[0]
          ? mapDates(brandRows[0], ['createdAt', 'updatedAt'])
          : null;
      }

      const productTags = await tx.query(
        `SELECT tenant_id AS "tenantId", "productId", "tagId" ` +
          `FROM "ProductTag" WHERE tenant_id = $1 AND "productId" = $2 ` +
          `ORDER BY "tagId" ASC`,
        [tenantId, productId],
      );

      let sizeChart: Row | null = null;
      if (product.sizeChartId) {
        const chartRows = await tx.query(
          `SELECT ${chartCols('sc', '')} FROM "SizeChart" sc ` +
            `WHERE sc.tenant_id = $1 AND sc.id = $2`,
          [tenantId, product.sizeChartId],
        );
        sizeChart = chartRows[0] ? mapChart(chartRows[0], '') : null;
      }

      let category: Row | null = null;
      if (product.categoryId) {
        const catRows = await tx.query(
          `SELECT c.id AS "catId", ${chartCols('sc', 'sc_')} ` +
            `FROM "Category" c ` +
            `LEFT JOIN "SizeChart" sc ON sc.id = c."sizeChartId" ` +
            `AND sc.tenant_id = $1 ` +
            `WHERE c.tenant_id = $1 AND c.id = $2`,
          [tenantId, product.categoryId],
        );
        category = catRows[0]
          ? { sizeChart: mapChart(catRows[0], 'sc_') }
          : null;
      }

      const pcRows = await tx.query(
        `SELECT pc.tenant_id AS "tenantId", pc."productId", ` +
          `pc."categoryId", ${chartCols('sc', 'sc_')} ` +
          `FROM "ProductCategory" pc ` +
          `LEFT JOIN "Category" c ON c.id = pc."categoryId" ` +
          `AND c.tenant_id = $1 ` +
          `LEFT JOIN "SizeChart" sc ON sc.id = c."sizeChartId" ` +
          `AND sc.tenant_id = $1 ` +
          `WHERE pc.tenant_id = $1 AND pc."productId" = $2 ` +
          `ORDER BY pc."categoryId" ASC`,
        [tenantId, productId],
      );
      const productCategories = pcRows.map((r) => ({
        tenantId: r.tenantId,
        productId: r.productId,
        categoryId: r.categoryId,
        category: { sizeChart: mapChart(r, 'sc_') },
      }));

      return {
        ...product,
        variants,
        brand,
        productTags,
        sizeChart,
        category,
        productCategories,
      };
    });
  }

  async productMapping(
    tenantId: string,
    storeId: string,
    productId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${MAPPING_COLS} FROM "StoreProductMapping" ` +
          `WHERE tenant_id = $1 AND "storeId" = $2 AND "productId" = $3`,
        [tenantId, storeId, productId],
      );
      return rows[0] ? mapDates(rows[0], ['createdAt', 'updatedAt']) : null;
    });
  }

  async productMappingByExternal(
    tenantId: string,
    storeId: string,
    externalId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${MAPPING_COLS} FROM "StoreProductMapping" ` +
          `WHERE tenant_id = $1 AND "storeId" = $2 AND "externalId" = $3`,
        [tenantId, storeId, externalId],
      );
      return rows[0] ? mapDates(rows[0], ['createdAt', 'updatedAt']) : null;
    });
  }

  async createProductMapping(
    tenantId: string,
    input: {
      storeId: string;
      productId: string;
      externalId: string;
      externalUrl?: string | null;
    },
  ): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      try {
        return await this.insertProductMapping(tx, tenantId, input);
      } catch (err) {
        rethrowMapped(err, 'StoreProductMapping');
      }
    });
  }

  /** Remote-deleted recovery: remap + variant reset, one tx. */
  async remapStaleMapping(
    tenantId: string,
    input: {
      id: string;
      storeId: string;
      productId: string;
      externalId: string;
      externalUrl: string | null;
    },
  ): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `UPDATE "StoreProductMapping" SET "externalId" = $3, ` +
            `"externalUrl" = $4, "updatedAt" = ${NOW_UTC} ` +
            `WHERE tenant_id = $1 AND id = $2 RETURNING ${MAPPING_COLS}`,
          [tenantId, input.id, input.externalId, input.externalUrl],
        );
        if (!rows[0]) {
          throw codedError(
            'P2025',
            'Record to update not found (StoreProductMapping)',
          );
        }
        await tx.query(
          `DELETE FROM "StoreVariantMapping" WHERE tenant_id = $1 ` +
            `AND "storeId" = $2 AND "productId" = $3`,
          [tenantId, input.storeId, input.productId],
        );
        return mapDates(rows[0], ['createdAt', 'updatedAt']);
      } catch (err) {
        rethrowMapped(err, 'StoreProductMapping');
      }
    });
  }

  async deleteProductMapping(tenantId: string, id: string): Promise<void> {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        `DELETE FROM "StoreProductMapping" WHERE tenant_id = $1 AND id = $2 ` +
          `RETURNING id`,
        [tenantId, id],
      );
      if (!rows[0]) {
        throw codedError(
          'P2025',
          'Record to delete not found (StoreProductMapping)',
        );
      }
    });
  }

  async fieldStates(
    tenantId: string,
    storeId: string,
    productId: string,
    opts?: { fields?: string[]; ownershipIn?: string[] },
  ): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId, storeId, productId];
      let sql =
        `SELECT ${FIELD_STATE_COLS} FROM "ProductStoreFieldState" ` +
        `WHERE tenant_id = $1 AND "storeId" = $2 AND "productId" = $3`;
      if (opts?.fields) {
        params.push(opts.fields);
        sql += ` AND field = ANY($${params.length}::text[])`;
      }
      if (opts?.ownershipIn) {
        params.push(opts.ownershipIn);
        sql += ` AND ownership::text = ANY($${params.length}::text[])`;
      }
      sql += ` ORDER BY field`;
      const rows = await tx.query(sql, params);
      return rows.map((r) =>
        mapDates(r, ['lastPushedAt', 'createdAt', 'updatedAt']),
      );
    });
  }

  /** Whole batch one tx; duplicate fields collapse last-wins. */
  async upsertFieldStates(
    tenantId: string,
    storeId: string,
    productId: string,
    writes: FieldStateWrite[],
  ): Promise<void> {
    if (writes.length === 0) return;
    const byField = new Map<string, FieldStateWrite>();
    for (const w of writes) byField.set(w.field, w);
    return this.write(tenantId, async (tx) => {
      try {
        await this.upsertFieldStateRows(tx, tenantId, storeId, productId, [
          ...byField.values(),
        ]);
      } catch (err) {
        rethrowMapped(err, 'ProductStoreFieldState');
      }
    });
  }

  async variantMappings(
    tenantId: string,
    storeId: string,
    variantIds: string[],
  ): Promise<Row[]> {
    if (variantIds.length === 0) return [];
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT tenant_id AS "tenantId", id, "storeId", "productId", ` +
          `"variantId", "externalId", origin::text AS origin, ` +
          `"lastEvaluatedVersion", "externalImageId", "imageSrcHash", ` +
          `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
          `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
          `FROM "StoreVariantMapping" WHERE tenant_id = $1 ` +
          `AND "storeId" = $2 AND "variantId" = ANY($3::text[]) ` +
          `ORDER BY "variantId"`,
        [tenantId, storeId, variantIds],
      );
      return rows.map((r) => mapDates(r, ['createdAt', 'updatedAt']));
    });
  }

  /** Whole batch one tx; absent image identity keeps stored. */
  async upsertVariantMappings(
    tenantId: string,
    writes: Array<{
      storeId: string;
      productId: string;
      variantId: string;
      externalId: string;
      externalImageId?: string;
      imageSrcHash?: string;
    }>,
  ): Promise<void> {
    if (writes.length === 0) return;
    return this.write(tenantId, async (tx) => {
      try {
        for (const w of writes) {
          const hasImage =
            w.externalImageId !== undefined && w.imageSrcHash !== undefined;
          await tx.query(
            `INSERT INTO "StoreVariantMapping" AS m (tenant_id, id, "storeId", ` +
              `"productId", "variantId", "externalId", "externalImageId", ` +
              `"imageSrcHash", "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${NOW_UTC}, ${NOW_UTC}) ` +
              `ON CONFLICT ("storeId", "variantId") DO UPDATE SET ` +
              `"externalId" = EXCLUDED."externalId", ` +
              `"externalImageId" = CASE WHEN $9 ` +
              `THEN EXCLUDED."externalImageId" ELSE m."externalImageId" END, ` +
              `"imageSrcHash" = CASE WHEN $9 ` +
              `THEN EXCLUDED."imageSrcHash" ELSE m."imageSrcHash" END, ` +
              `"updatedAt" = ${NOW_UTC} WHERE m.tenant_id = $1`,
            [
              tenantId,
              randomUUID(),
              w.storeId,
              w.productId,
              w.variantId,
              w.externalId,
              hasImage ? w.externalImageId : null,
              hasImage ? w.imageSrcHash : null,
              hasImage,
            ],
          );
        }
      } catch (err) {
        rethrowMapped(err, 'StoreVariantMapping');
      }
    });
  }

  async mediaMappedKeys(
    tenantId: string,
    storeId: string,
    mediaKeys: string[],
  ): Promise<string[]> {
    if (mediaKeys.length === 0) return [];
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT "mediaKey" FROM "StoreMediaMapping" WHERE tenant_id = $1 ` +
          `AND "storeId" = $2 AND "mediaKey" = ANY($3::text[])`,
        [tenantId, storeId, mediaKeys],
      );
      return rows.map((r) => String(r.mediaKey));
    });
  }

  /** Insert-or-adopt batch; concurrent sync never P2002s here. */
  async createMediaMappings(
    tenantId: string,
    storeId: string,
    rows: Array<{ mediaKey: string; externalId: string }>,
  ): Promise<void> {
    if (rows.length === 0) return;
    return this.write(tenantId, async (tx) => {
      try {
        const params: unknown[] = [tenantId, storeId];
        const tuples = rows.map((r) => {
          const base = params.length;
          params.push(randomUUID(), r.mediaKey, r.externalId);
          return `($1, $${base + 1}, $2, $${base + 2}, $${base + 3}, ${NOW_UTC})`;
        });
        await tx.query(
          `INSERT INTO "StoreMediaMapping" AS m (tenant_id, id, "storeId", ` +
            `"mediaKey", "externalId", "createdAt") VALUES ${tuples.join(', ')} ` +
            `ON CONFLICT ("storeId", "mediaKey") DO NOTHING`,
          params,
        );
      } catch (err) {
        rethrowMapped(err, 'StoreMediaMapping');
      }
    });
  }

  async upsertSkuMapping(
    tenantId: string,
    input: { storeId: string; sku: string; productId: string },
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      try {
        await tx.query(
          `INSERT INTO "StoreSkuMapping" AS k (tenant_id, id, "storeId", sku, ` +
            `"productId", "lastVerifiedAt", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, ${NOW_UTC}, ${NOW_UTC}, ${NOW_UTC}) ` +
            `ON CONFLICT ("storeId", sku) DO UPDATE SET ` +
            `"productId" = EXCLUDED."productId", ` +
            `"lastVerifiedAt" = ${NOW_UTC}, "updatedAt" = ${NOW_UTC} ` +
            `WHERE k.tenant_id = $1`,
          [tenantId, randomUUID(), input.storeId, input.sku, input.productId],
        );
      } catch (err) {
        rethrowMapped(err, 'StoreSkuMapping');
      }
    });
  }

  async categoryExternalTermId(
    tenantId: string,
    storeId: string,
    categoryId: string,
  ): Promise<string | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT "externalTermId" FROM "StoreCategoryMapping" ` +
          `WHERE tenant_id = $1 AND "storeId" = $2 AND "categoryId" = $3`,
        [tenantId, storeId, categoryId],
      );
      return rows[0] ? String(rows[0].externalTermId) : null;
    });
  }

  async attributeValueNames(
    tenantId: string,
    ids: string[],
  ): Promise<
    Array<{ id: string; value: string; attributeName: string | null }>
  > {
    if (ids.length === 0) return [];
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT av.id, av.value, a.name AS "attributeName" ` +
          `FROM "AttributeValue" av ` +
          `LEFT JOIN "Attribute" a ON a.id = av."attributeId" ` +
          `AND a.tenant_id = $1 ` +
          `WHERE av.tenant_id = $1 AND av.id = ANY($2::text[]) ORDER BY av.id`,
        [tenantId, ids],
      );
      return rows.map((r) => ({
        id: String(r.id),
        value: String(r.value),
        attributeName:
          r.attributeName === null || r.attributeName === undefined
            ? null
            : String(r.attributeName),
      }));
    });
  }

  /** Override audit: ad-hoc run + item in ONE tx. */
  async auditOverride(
    tenantId: string,
    input: {
      storeId: string;
      productId: string;
      field: string;
      auditLevel: string;
      reason: string;
      actorId?: string;
    },
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      try {
        const runId = randomUUID();
        await tx.query(
          `INSERT INTO "SyncRun" AS r (tenant_id, id, scope, status, ` +
            `"triggerType", "storeId", "initiatedById", "startedAt", ` +
            `"finishedAt", "createdAt") VALUES ($1, $2, 'PRODUCT'::"SyncRunScope", ` +
            `'SUCCESS'::"SyncRunStatus", 'MANUAL'::"SyncTriggerType", $3, $4, ` +
            `${NOW_UTC}, ${NOW_UTC}, ${NOW_UTC})`,
          [tenantId, runId, input.storeId, input.actorId ?? null],
        );
        await tx.query(
          `INSERT INTO "SyncRunItem" AS i (tenant_id, id, "runId", "storeId", ` +
            `"productId", "objectType", status, field, "auditLevel", reason, ` +
            `"createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, ` +
            `'PRODUCT'::"SyncObjectType", 'SUCCESS'::"SyncItemStatus", $6, $7, $8, ` +
            `${NOW_UTC}, ${NOW_UTC})`,
          [
            tenantId,
            randomUUID(),
            runId,
            input.storeId,
            input.productId,
            input.field,
            input.auditLevel,
            input.reason,
          ],
        );
      } catch (err) {
        rethrowMapped(err, 'SyncRun');
      }
    });
  }

  // ── Import gating reads + skip legs ──────────────────────────

  async assignmentExists(
    tenantId: string,
    storeId: string,
    productId: string,
  ): Promise<boolean> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id FROM "ProductStoreAssignment" WHERE tenant_id = $1 ` +
          `AND "storeId" = $2 AND "productId" = $3`,
        [tenantId, storeId, productId],
      );
      return rows.length > 0;
    });
  }

  async variantSkuClash(
    tenantId: string,
    skus: string[],
  ): Promise<string | null> {
    if (skus.length === 0) return null;
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT sku FROM "ProductVariant" WHERE tenant_id = $1 ` +
          `AND sku = ANY($2::text[]) ORDER BY sku LIMIT 1`,
        [tenantId, skus],
      );
      return rows[0] ? String(rows[0].sku) : null;
    });
  }

  async productSkuExists(tenantId: string, sku: string): Promise<boolean> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id FROM "Product" WHERE tenant_id = $1 AND sku = $2 LIMIT 1`,
        [tenantId, sku],
      );
      return rows.length > 0;
    });
  }

  async slugTaken(tenantId: string, slug: string): Promise<boolean> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id FROM "Product" WHERE tenant_id = $1 AND slug = $2 LIMIT 1`,
        [tenantId, slug],
      );
      return rows.length > 0;
    });
  }

  async categoryExists(tenantId: string, id: string): Promise<boolean> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id FROM "Category" WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      return rows.length > 0;
    });
  }

  async upsertImportSkip(
    tenantId: string,
    input: {
      storeId: string;
      externalId: string;
      note: string | null;
      skippedBy: string | null;
    },
  ): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `INSERT INTO "StoreProductImportSkip" AS s (tenant_id, id, "storeId", ` +
            `"externalId", note, "skippedBy", "skippedAt", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6, ${NOW_UTC}, ${NOW_UTC}, ${NOW_UTC}) ` +
            `ON CONFLICT ("storeId", "externalId") DO UPDATE SET ` +
            `note = EXCLUDED.note, "skippedBy" = EXCLUDED."skippedBy", ` +
            `"skippedAt" = ${NOW_UTC}, "updatedAt" = ${NOW_UTC} ` +
            `WHERE s.tenant_id = $1 RETURNING ${SKIP_COLS}`,
          [
            tenantId,
            randomUUID(),
            input.storeId,
            input.externalId,
            input.note,
            input.skippedBy,
          ],
        );
        if (!rows[0]) {
          throw codedError(
            'P2002',
            'Unique constraint failed (StoreProductImportSkip)',
          );
        }
        return mapDates(rows[0], ['skippedAt', 'createdAt', 'updatedAt']);
      } catch (err) {
        rethrowMapped(err, 'StoreProductImportSkip');
      }
    });
  }

  async deleteImportSkips(
    tenantId: string,
    storeId: string,
    externalId?: string,
  ): Promise<number> {
    return this.write(tenantId, async (tx) => {
      const rows =
        externalId === undefined
          ? await tx.query(
              `DELETE FROM "StoreProductImportSkip" WHERE tenant_id = $1 ` +
                `AND "storeId" = $2 RETURNING id`,
              [tenantId, storeId],
            )
          : await tx.query(
              `DELETE FROM "StoreProductImportSkip" WHERE tenant_id = $1 ` +
                `AND "storeId" = $2 AND "externalId" = $3 RETURNING id`,
              [tenantId, storeId, externalId],
            );
      return rows.length;
    });
  }

  // ── Taxonomy get-or-create (insert-or-adopt) ─────────────────

  private async ensureByUnique(
    tenantId: string,
    insertSql: string,
    insertParams: unknown[],
    selectSql: string,
    selectParams: unknown[],
  ): Promise<{ id: string; created: boolean } | null> {
    return this.write(tenantId, async (tx) => {
      const inserted = await tx.query(insertSql, insertParams);
      if (inserted[0]) return { id: String(inserted[0].id), created: true };
      const existing = await tx.query(selectSql, selectParams);
      return existing[0]
        ? { id: String(existing[0].id), created: false }
        : null;
    });
  }

  async ensureCategoryBySlug(
    tenantId: string,
    name: string,
    slug: string,
  ): Promise<{ id: string; created: boolean } | null> {
    return this.ensureByUnique(
      tenantId,
      `INSERT INTO "Category" AS c (tenant_id, id, name, slug, "createdAt", "updatedAt") ` +
        `VALUES ($1, $2, $3, $4, ${NOW_UTC}, ${NOW_UTC}) ` +
        `ON CONFLICT (tenant_id, slug) DO NOTHING RETURNING id`,
      [tenantId, randomUUID(), name, slug],
      `SELECT id FROM "Category" WHERE tenant_id = $1 AND slug = $2`,
      [tenantId, slug],
    );
  }

  async ensureTagByName(
    tenantId: string,
    name: string,
    slug: string,
  ): Promise<{ id: string; created: boolean } | null> {
    // Bare DO NOTHING: a slug collision under another name also
    // yields no row, then the by-name re-read misses -> null,
    // exactly the Prisma P2002-then-reread outcome.
    return this.ensureByUnique(
      tenantId,
      `INSERT INTO "Tag" AS t (tenant_id, id, name, slug, "createdAt", "updatedAt") ` +
        `VALUES ($1, $2, $3, $4, ${NOW_UTC}, ${NOW_UTC}) ` +
        `ON CONFLICT DO NOTHING RETURNING id`,
      [tenantId, randomUUID(), name, slug],
      `SELECT id FROM "Tag" WHERE tenant_id = $1 AND name = $2`,
      [tenantId, name],
    );
  }

  /** One brand slug attempt; null = slug taken (caller retries). */
  async tryCreateBrand(
    tenantId: string,
    name: string,
    slug: string,
  ): Promise<string | null> {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        `INSERT INTO "Brand" AS b (tenant_id, id, name, slug, "createdAt", "updatedAt") ` +
          `VALUES ($1, $2, $3, $4, ${NOW_UTC}, ${NOW_UTC}) ` +
          `ON CONFLICT (tenant_id, slug) DO NOTHING RETURNING id`,
        [tenantId, randomUUID(), name, slug],
      );
      return rows[0] ? String(rows[0].id) : null;
    });
  }

  async brandByName(tenantId: string, name: string): Promise<string | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id FROM "Brand" WHERE tenant_id = $1 AND name = $2 ` +
          `ORDER BY id LIMIT 1`,
        [tenantId, name],
      );
      return rows[0] ? String(rows[0].id) : null;
    });
  }

  async ensureAttributeByName(
    tenantId: string,
    name: string,
  ): Promise<{ id: string; created: boolean } | null> {
    return this.ensureByUnique(
      tenantId,
      `INSERT INTO "Attribute" AS a (tenant_id, id, name, "createdAt") ` +
        `VALUES ($1, $2, $3, ${NOW_UTC}) ` +
        `ON CONFLICT (tenant_id, name) DO NOTHING RETURNING id`,
      [tenantId, randomUUID(), name],
      `SELECT id FROM "Attribute" WHERE tenant_id = $1 AND name = $2`,
      [tenantId, name],
    );
  }

  async ensureAttributeValue(
    tenantId: string,
    attributeId: string,
    value: string,
  ): Promise<{ id: string; created: boolean } | null> {
    return this.ensureByUnique(
      tenantId,
      `INSERT INTO "AttributeValue" AS v (tenant_id, id, value, "attributeId") ` +
        `VALUES ($1, $2, $3, $4) ` +
        `ON CONFLICT (tenant_id, "attributeId", value) DO NOTHING RETURNING id`,
      [tenantId, randomUUID(), value, attributeId],
      `SELECT id FROM "AttributeValue" WHERE tenant_id = $1 ` +
        `AND "attributeId" = $2 AND value = $3`,
      [tenantId, attributeId, value],
    );
  }

  // ── Packet32-A: SyncRun / product-import management ─────────
  // Formerly pinned legs (catalog annotate, confirm/batch/
  // retry/summary SyncRun management, import-images product
  // update), same 'stores.product-import' closure, flag OFF.
  // No money column is selected here (catalog prices stay
  // provider numbers in the service, unchanged); no credential
  // column is ever selected. Deterministic tiebreakers where
  // Prisma order was unspecified (documented per method).
  // bump* are ONE atomic jsonb increment (Prisma path is
  // read-modify-write under the store lock): concurrent bumps
  // cannot lose a delta, and unrelated metadata keys are
  // preserved instead of dropped — flag-ON hardening.

  /** fetchCatalog: last batch import start for the store. */
  async importLastStartedAt(
    tenantId: string,
    storeId: string,
  ): Promise<Date | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ("startedAt" AT TIME ZONE 'UTC') AS "startedAt" ` +
          `FROM "SyncRun" WHERE tenant_id = $1 AND "storeId" = $2 ` +
          `AND scope = 'PRODUCT_IMPORT'::"SyncRunScope" ` +
          `AND "parentRunId" IS NULL ` +
          `ORDER BY "startedAt" DESC, id DESC LIMIT 1`,
        [tenantId, storeId],
      );
      return rows[0] ? toDate(rows[0].startedAt) : null;
    });
  }

  /**
   * annotateCatalogRows: all six legs in ONE read-only tenant
   * tx (snapshot-consistent tightening vs six autocommits).
   * Name pool keeps Prisma take:50 with id tiebreaker;
   * contains-insensitive = ILIKE with %/_/\ escaped.
   */
  async catalogAnnotateRows(
    tenantId: string,
    storeId: string,
    remoteIds: string[],
    skuCandidates: string[],
    firstWords: string[],
  ): Promise<{
    mappings: Array<{ externalId: string; productId: string }>;
    skips: Array<{ externalId: string; note: string | null; skippedAt: Date }>;
    linkedProducts: Array<{ id: string; name: string; sku: string | null }>;
    skuProducts: Array<{ id: string; name: string; sku: string | null }>;
    skuVariants: Array<{
      sku: string;
      productId: string;
      product: { id: string; name: string; sku: string | null } | null;
    }>;
    namePool: Array<{ id: string; name: string; sku: string | null }>;
  }> {
    return this.read(tenantId, async (tx) => {
      const mappings = (await tx.query(
        `SELECT "externalId", "productId" FROM "StoreProductMapping" ` +
          `WHERE tenant_id = $1 AND "storeId" = $2 ` +
          `AND "externalId" = ANY($3::text[]) ORDER BY "externalId", id`,
        [tenantId, storeId, remoteIds],
      )) as Array<{ externalId: string; productId: string }>;
      const skipRows = await tx.query(
        `SELECT "externalId", note, ` +
          `("skippedAt" AT TIME ZONE 'UTC') AS "skippedAt" ` +
          `FROM "StoreProductImportSkip" WHERE tenant_id = $1 ` +
          `AND "storeId" = $2 AND "externalId" = ANY($3::text[]) ` +
          `ORDER BY "externalId", id`,
        [tenantId, storeId, remoteIds],
      );
      const skips = skipRows.map((r) => ({
        externalId: String(r.externalId),
        note: (r.note as string | null) ?? null,
        skippedAt: toDate(r.skippedAt),
      }));
      const linkedProducts =
        mappings.length > 0
          ? ((await tx.query(
              `SELECT id, name, sku FROM "Product" WHERE tenant_id = $1 ` +
                `AND id = ANY($2::text[]) ORDER BY id`,
              [tenantId, mappings.map((m) => m.productId)],
            )) as Array<{ id: string; name: string; sku: string | null }>)
          : [];
      let skuProducts: Array<{ id: string; name: string; sku: string | null }> =
        [];
      let skuVariants: Array<{
        sku: string;
        productId: string;
        product: { id: string; name: string; sku: string | null } | null;
      }> = [];
      if (skuCandidates.length > 0) {
        skuProducts = (await tx.query(
          `SELECT id, name, sku FROM "Product" WHERE tenant_id = $1 ` +
            `AND sku = ANY($2::text[]) ORDER BY id`,
          [tenantId, skuCandidates],
        )) as typeof skuProducts;
        const variantRows = await tx.query(
          `SELECT v.sku AS sku, v."productId" AS "productId", ` +
            `p.id AS "pId", p.name AS "pName", p.sku AS "pSku" ` +
            `FROM "ProductVariant" v ` +
            `LEFT JOIN "Product" p ON p.tenant_id = $1 AND p.id = v."productId" ` +
            `WHERE v.tenant_id = $1 AND v.sku = ANY($2::text[]) ` +
            `ORDER BY v.sku, v.id`,
          [tenantId, skuCandidates],
        );
        skuVariants = variantRows.map((r) => ({
          sku: String(r.sku),
          productId: String(r.productId),
          product: r.pId
            ? {
                id: String(r.pId),
                name: String(r.pName),
                sku: (r.pSku as string | null) ?? null,
              }
            : null,
        }));
      }
      const namePool =
        firstWords.length > 0
          ? ((await tx.query(
              `SELECT id, name, sku FROM "Product" WHERE tenant_id = $1 ` +
                `AND name ILIKE ANY($2::text[]) ORDER BY id LIMIT 50`,
              [
                tenantId,
                firstWords.map((w) => `%${w.replace(/[\\%_]/g, '\\$&')}%`),
              ],
            )) as Array<{ id: string; name: string; sku: string | null }>)
          : [];
      return {
        mappings,
        skips,
        linkedProducts,
        skuProducts,
        skuVariants,
        namePool,
      };
    });
  }

  /** startImport: which link-target product ids exist. */
  async importLinkTargetIds(
    tenantId: string,
    productIds: string[],
  ): Promise<string[]> {
    if (productIds.length === 0) return [];
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id FROM "Product" WHERE tenant_id = $1 ` +
          `AND id = ANY($2::text[]) ORDER BY id`,
        [tenantId, productIds],
      );
      return rows.map((r) => String(r.id));
    });
  }

  /** startImport idempotency: earliest batch with this key. */
  async importIdempotentRunId(
    tenantId: string,
    storeId: string,
    idempotencyKey: string,
  ): Promise<string | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id FROM "SyncRun" WHERE tenant_id = $1 ` +
          `AND "storeId" = $2 AND scope = 'PRODUCT_IMPORT'::"SyncRunScope" ` +
          `AND "parentRunId" IS NULL ` +
          `AND metadata->'import'->>'idempotencyKey' = $3 ` +
          `ORDER BY "startedAt" ASC, id ASC LIMIT 1`,
        [tenantId, storeId, idempotencyKey],
      );
      return rows[0] ? String(rows[0].id) : null;
    });
  }

  /** Full SyncRun row (getBatchRun / retry batch), or null. */
  async syncRunById(tenantId: string, id: string): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT tenant_id AS "tenantId", id, scope::text AS scope, ` +
          `status::text AS status, "triggerType"::text AS "triggerType", ` +
          `"storeId", "initiatedById", "windowDays", "wideningReason", ` +
          `"createdCount", "updatedCount", "skippedCount", "failedCount", ` +
          `"totalCount", "correlationId", "errorCategory", "parentRunId", ` +
          `metadata, ("startedAt" AT TIME ZONE 'UTC') AS "startedAt", ` +
          `("finishedAt" AT TIME ZONE 'UTC') AS "finishedAt", ` +
          `("createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
          `FROM "SyncRun" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, id],
      );
      return rows[0]
        ? mapDates(rows[0], ['startedAt', 'finishedAt', 'createdAt'])
        : null;
    });
  }

  /** startImport/retry: stamp totalCount (P2025 if missing). */
  async setSyncRunTotalCount(
    tenantId: string,
    id: string,
    totalCount: number,
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `UPDATE "SyncRun" AS r SET "totalCount" = $3 ` +
            `WHERE r.tenant_id = $1 AND r.id = $2 RETURNING r.id`,
          [tenantId, id, totalCount],
        );
        if (!rows[0]) {
          throw codedError('P2025', 'Record to update not found (SyncRun)');
        }
      } catch (err) {
        rethrowMapped(err, 'SyncRun');
      }
    });
  }

  /** retryFailedImport: FAILED items' external ids, in order. */
  async failedImportExternalIds(
    tenantId: string,
    childRunIds: string[],
  ): Promise<Array<string | null>> {
    if (childRunIds.length === 0) return [];
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT "externalObjectId" FROM "SyncRunItem" ` +
          `WHERE tenant_id = $1 AND "runId" = ANY($2::text[]) ` +
          `AND status = 'FAILED'::"SyncItemStatus" ` +
          `ORDER BY "createdAt", id`,
        [tenantId, childRunIds],
      );
      return rows.map((r) => (r.externalObjectId as string | null) ?? null);
    });
  }

  /** Atomic imageJobsTotal increment; no import meta = no-op. */
  async bumpImageJobsTotal(
    tenantId: string,
    batchRunId: string,
    delta: number,
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      await tx.query(
        `UPDATE "SyncRun" AS r SET metadata = jsonb_set(` +
          `r.metadata, '{import,imageJobsTotal}', to_jsonb(` +
          `(CASE WHEN jsonb_typeof(r.metadata->'import'->'imageJobsTotal') = 'number' ` +
          `THEN (r.metadata->'import'->>'imageJobsTotal')::numeric ELSE 0 END) ` +
          `+ $3::numeric), true) ` +
          `WHERE r.tenant_id = $1 AND r.id = $2 ` +
          `AND jsonb_typeof(r.metadata->'import') = 'object'`,
        [tenantId, batchRunId, delta],
      );
    });
  }

  /** Atomic summary increment; no import meta = no-op. */
  async bumpImportSummary(
    tenantId: string,
    batchRunId: string,
    delta: {
      variantsImported: number;
      categoriesCreated: number;
      categoriesReused: number;
    },
  ): Promise<void> {
    const num = (key: string, param: string) =>
      `(CASE WHEN jsonb_typeof(r.metadata->'import'->'summary'->'${key}') = 'number' ` +
      `THEN (r.metadata->'import'->'summary'->>'${key}')::numeric ELSE 0 END) ` +
      `+ ${param}::numeric`;
    return this.write(tenantId, async (tx) => {
      await tx.query(
        `UPDATE "SyncRun" AS r SET metadata = r.metadata || ` +
          `jsonb_build_object('import', (r.metadata->'import') || ` +
          `jsonb_build_object('summary', jsonb_build_object(` +
          `'variantsImported', ${num('variantsImported', '$3')}, ` +
          `'categoriesCreated', ${num('categoriesCreated', '$4')}, ` +
          `'categoriesReused', ${num('categoriesReused', '$5')}))) ` +
          `WHERE r.tenant_id = $1 AND r.id = $2 ` +
          `AND jsonb_typeof(r.metadata->'import') = 'object'`,
        [
          tenantId,
          batchRunId,
          delta.variantsImported,
          delta.categoriesCreated,
          delta.categoriesReused,
        ],
      );
    });
  }

  /** Import-images processor: attach downloaded image urls. */
  async setProductImages(
    tenantId: string,
    productId: string,
    urls: string[],
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `UPDATE "Product" AS p SET images = $3::jsonb, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE p.tenant_id = $1 AND p.id = $2 RETURNING p.id`,
          [tenantId, productId, JSON.stringify(urls)],
        );
        if (!rows[0]) {
          throw codedError('P2025', 'Record to update not found (Product)');
        }
      } catch (err) {
        rethrowMapped(err, 'Product');
      }
    });
  }

  // ── Import owning whole-tx closures ──────────────────────────

  async importLinkTx(
    tenantId: string,
    input: {
      storeId: string;
      productId: string;
      externalId: string;
      externalUrl: string | null;
      variantPairs: Array<{ variantId: string; externalId: string }>;
      baselineRows: FieldStateWrite[];
      createAssignment: boolean;
      skuTargets: string[];
    },
  ): Promise<{ skuMismatch: string | null }> {
    return this.write(tenantId, async (tx) => {
      try {
        await this.insertProductMapping(tx, tenantId, {
          storeId: input.storeId,
          productId: input.productId,
          externalId: input.externalId,
          externalUrl: input.externalUrl,
          origin: 'IMPORT_LINK',
        });
        await this.insertVariantMappingRows(
          tx,
          tenantId,
          input.variantPairs.map((pair) => ({
            storeId: input.storeId,
            productId: input.productId,
            variantId: pair.variantId,
            externalId: pair.externalId,
            origin: 'IMPORT_LINK',
          })),
        );
        await this.upsertFieldStateRows(
          tx,
          tenantId,
          input.storeId,
          input.productId,
          input.baselineRows,
        );
        if (input.createAssignment) {
          await this.insertAssignment(
            tx,
            tenantId,
            input.storeId,
            input.productId,
          );
        }
        let skuMismatch: string | null = null;
        for (const sku of input.skuTargets) {
          const anchored = await this.anchorSku(
            tx,
            tenantId,
            input.storeId,
            sku,
            input.productId,
          );
          if (!anchored) skuMismatch = sku;
        }
        return { skuMismatch };
      } catch (err) {
        rethrowMapped(err, 'StoreProductMapping');
      }
    });
  }

  async importCreateTx(
    tenantId: string,
    input: {
      storeId: string;
      externalId: string;
      externalUrl: string | null;
      product: {
        name: string;
        slug: string;
        type: string;
        description: string | null;
        shortDesc: string | null;
        basePrice: number;
        salePrice: number | null;
        effectivePrice: number;
        sku: string;
        managedStockQuantity: number;
        manageStock: boolean;
        categoryId: string | null;
        tags: string[];
        seoMeta: Record<string, unknown>;
        isActive: boolean;
        status: string;
        brandId: string | null;
      };
      variants: Array<{
        sku: string;
        externalId: string;
        price: number;
        salePrice: number | null;
        managedStockQuantity: number;
        image: string | null;
        isActive: boolean;
        attributeValueIds: string[];
      }>;
      categoryIds: string[];
      tagIds: string[];
      createAssignment: boolean;
      skuAnchor: string | null;
      /** Pure compute from the created shape; no IO. */
      buildBaselineRows: (created: {
        product: Row;
        variants: Array<{
          id: string;
          sku: string;
          price: string | null;
          salePrice: string | null;
          isActive: boolean;
        }>;
      }) => FieldStateWrite[];
    },
  ): Promise<{
    productId: string;
    variants: Array<{ id: string }>;
    skuMismatch: boolean;
  }> {
    return this.write(tenantId, async (tx) => {
      try {
        const p = input.product;
        const productId = randomUUID();
        const productRows = await tx.query(
          `INSERT INTO "Product" AS p (tenant_id, id, name, slug, type, ` +
            `description, "shortDesc", "basePrice", "salePrice", ` +
            `"effectivePrice", sku, stock, "manageStock", "availabilityMode", ` +
            `"categoryId", tags, images, "seoMeta", "isActive", status, ` +
            `"brandId", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, ` +
            `$6, $7, $8::numeric, $9::numeric, $10::numeric, $11, $12, $13, ` +
            `'MANAGED_STOCK'::"AvailabilityMode", $14, $15::jsonb, '[]'::jsonb, ` +
            `$16::jsonb, $17, $18, $19, ${NOW_UTC}, ${NOW_UTC}) ` +
            `RETURNING tenant_id AS "tenantId", id, name, slug, type, ` +
            `description, "shortDesc", "basePrice"::text AS "basePrice", ` +
            `"salePrice"::text AS "salePrice", sku, "categoryId", tags, ` +
            `images, "seoMeta", "isActive", status, "brandId"`,
          [
            tenantId,
            productId,
            p.name,
            p.slug,
            p.type,
            p.description,
            p.shortDesc,
            moneyBind(p.basePrice),
            moneyBind(p.salePrice),
            moneyBind(p.effectivePrice),
            p.sku,
            p.managedStockQuantity,
            p.manageStock,
            p.categoryId,
            JSON.stringify(p.tags),
            JSON.stringify(p.seoMeta),
            p.isActive,
            p.status,
            p.brandId,
          ],
        );
        const createdVariants: Array<{
          id: string;
          sku: string;
          price: string | null;
          salePrice: string | null;
          isActive: boolean;
        }> = [];
        const variantAttributeRows: Array<{
          variantId: string;
          attributeValueId: string;
        }> = [];
        for (const [idx, v] of input.variants.entries()) {
          const variantId = randomUUID();
          const rows = await tx.query(
            `INSERT INTO "ProductVariant" AS v (tenant_id, id, "productId", ` +
              `sku, "sortOrder", price, "salePrice", stock, image, "isActive", ` +
              `"createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, ` +
              `$6::numeric, $7::numeric, $8, $9, $10, ${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING id, sku, price::text AS price, ` +
              `"salePrice"::text AS "salePrice", "isActive"`,
            [
              tenantId,
              variantId,
              productId,
              v.sku,
              idx,
              moneyBind(v.price),
              moneyBind(v.salePrice),
              v.managedStockQuantity,
              v.image,
              v.isActive,
            ],
          );
          createdVariants.push({
            id: String(rows[0].id),
            sku: String(rows[0].sku),
            price: moneyCanonical(rows[0].price),
            salePrice: moneyCanonical(rows[0].salePrice),
            isActive: rows[0].isActive === true,
          });
          for (const attributeValueId of v.attributeValueIds) {
            variantAttributeRows.push({ variantId, attributeValueId });
          }
        }
        if (variantAttributeRows.length > 0) {
          const params: unknown[] = [tenantId];
          const tuples = variantAttributeRows.map((r) => {
            const base = params.length;
            params.push(randomUUID(), r.variantId, r.attributeValueId);
            return `($1, $${base + 1}, $${base + 2}, $${base + 3})`;
          });
          await tx.query(
            `INSERT INTO "ProductVariantAttributeValue" AS x (tenant_id, id, ` +
              `"variantId", "attributeValueId") VALUES ${tuples.join(', ')}`,
            params,
          );
        }
        const uniqueCategoryIds = [...new Set(input.categoryIds)];
        if (uniqueCategoryIds.length > 0) {
          const params: unknown[] = [tenantId, productId];
          const tuples = uniqueCategoryIds.map((categoryId) => {
            params.push(categoryId);
            return `($1, $2, $${params.length})`;
          });
          await tx.query(
            `INSERT INTO "ProductCategory" AS c (tenant_id, "productId", ` +
              `"categoryId") VALUES ${tuples.join(', ')}`,
            params,
          );
        }
        if (input.tagIds.length > 0) {
          const params: unknown[] = [tenantId, productId];
          const tuples = input.tagIds.map((tagId) => {
            params.push(tagId);
            return `($1, $2, $${params.length})`;
          });
          await tx.query(
            `INSERT INTO "ProductTag" AS t (tenant_id, "productId", "tagId") ` +
              `VALUES ${tuples.join(', ')}`,
            params,
          );
        }
        await this.insertProductMapping(tx, tenantId, {
          storeId: input.storeId,
          productId,
          externalId: input.externalId,
          externalUrl: input.externalUrl,
          origin: 'IMPORT_CREATE',
        });
        await this.insertVariantMappingRows(
          tx,
          tenantId,
          input.variants.map((v, i) => ({
            storeId: input.storeId,
            productId,
            variantId: createdVariants[i].id,
            externalId: v.externalId,
            origin: 'IMPORT_CREATE',
          })),
        );
        const baselineRows = input.buildBaselineRows({
          product: {
            ...productRows[0],
            basePrice: moneyCanonical(productRows[0].basePrice),
            salePrice: moneyCanonical(productRows[0].salePrice),
          },
          variants: createdVariants,
        });
        await this.insertFieldStateRows(
          tx,
          tenantId,
          input.storeId,
          productId,
          baselineRows,
        );
        if (input.createAssignment) {
          await this.insertAssignment(tx, tenantId, input.storeId, productId);
        }
        let skuMismatch = false;
        if (input.skuAnchor) {
          skuMismatch = !(await this.anchorSku(
            tx,
            tenantId,
            input.storeId,
            input.skuAnchor,
            productId,
          ));
        }
        return {
          productId,
          variants: createdVariants.map((v) => ({ id: v.id })),
          skuMismatch,
        };
      } catch (err) {
        rethrowMapped(err, 'Product');
      }
    });
  }

  async importUnlinkTx(
    tenantId: string,
    input: { storeId: string; productId: string; externalId: string },
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      try {
        await tx.query(
          `DELETE FROM "StoreVariantMapping" WHERE tenant_id = $1 ` +
            `AND "storeId" = $2 AND "productId" = $3`,
          [tenantId, input.storeId, input.productId],
        );
        await tx.query(
          `DELETE FROM "ProductStoreFieldState" WHERE tenant_id = $1 ` +
            `AND "storeId" = $2 AND "productId" = $3`,
          [tenantId, input.storeId, input.productId],
        );
        await tx.query(
          `DELETE FROM "ProductStoreAssignment" WHERE tenant_id = $1 ` +
            `AND "storeId" = $2 AND "productId" = $3`,
          [tenantId, input.storeId, input.productId],
        );
        const rows = await tx.query(
          `DELETE FROM "StoreProductMapping" WHERE tenant_id = $1 ` +
            `AND "storeId" = $2 AND "externalId" = $3 RETURNING id`,
          [tenantId, input.storeId, input.externalId],
        );
        if (!rows[0]) {
          throw codedError(
            'P2025',
            'Record to delete not found (StoreProductMapping)',
          );
        }
      } catch (err) {
        rethrowMapped(err, 'StoreProductMapping');
      }
    });
  }
}
