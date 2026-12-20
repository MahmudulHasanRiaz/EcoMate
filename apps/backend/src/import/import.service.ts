import { getTenantContext, tenantCompound } from '../tenancy/tenant-context';
import {
  Inject,
  Injectable,
  Logger,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  ImportDrizzleRepository,
  selectImportDrizzleRead,
  type ProductImportPreload,
} from './import-drizzle.repository';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import {
  ImportOwningDrizzleRepository,
  selectImportProductGroup,
  type ImportGroupTx,
  type ImportOwningSelection,
} from './import-owning-drizzle.repository';

/** Post-commit intents collected inside the product-group tx. */
interface ImportGroupIntents {
  productImages: { productId: string; urls: string[]; rowNumber: number }[];
  variantImages: { variantId: string; url: string; rowNumber: number }[];
  physical: {
    productId: string;
    variantId?: string;
    warehouseId: string;
    quantity: number;
  }[];
  notify: { productId: string; variantId?: string | null; reason: string }[];
}
const emptyIntents = (): ImportGroupIntents => ({
  productImages: [],
  variantImages: [],
  physical: [],
  notify: [],
});
import { PrismaService } from '../prisma/prisma.service';
import { MediaService } from '../media/media.service';
import { CacheService } from '../cache/cache.service';
import { StockService } from '../stock/stock.service';
// Value import: Nest needs the runtime token for DI. Acyclic: the
// stock-status module never imports the import module.
import { StockStatusSyncService } from '../stores/sync/stock-status-sync.service';
import { TenantEventsService } from '../realtime/tenant-events.service';
import { publishTenantTopics } from '../realtime/publish-tenant-topic';
import { ProductsService } from '../products/products.service';
import { TenantLimitsService } from '../entitlements/tenant-limits.service';
import * as Papa from 'papaparse';
import { parseImportCsvRust } from '../common/file-compute/file-compute-rs.adapter';
import slugify from './utils/slugify';
import {
  WooCommerceCsvRow,
  ParsedCategory,
  ImportError,
  ImportSummary,
} from './types/woocommerce-csv.types';

interface CsvRowWithMeta {
  rowNumber: number;
  data: WooCommerceCsvRow;
}

interface ResolvedAttrs {
  name: string;
  values: Array<{ id: string; value: string }>;
}

interface CachedAttribute {
  id: string;
  values: Map<string, string>; // value.toLowerCase() -> id
}

@Injectable()
export class ImportService {
  private readonly logger = new Logger(ImportService.name);
  private readonly drizzleReads?: ImportDrizzleRepository;
  private readonly drizzleOwning?: ImportOwningDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
    private readonly media: MediaService,
    private readonly cache: CacheService,
    // Used only to re-level physical stock when a re-import updates an
    // INVENTORY_CONTROLLED product. Optional so unit constructions that
    // predate it keep working; StockModule is global in the real app.
    @Optional()
    private readonly stock?: StockService,
    // Used only to refresh the persisted PLP sort price
    // (Product.effectivePrice) once per imported product group, after
    // every price the group wrote is final. Optional for the same
    // unit-construction reason as StockService above; ImportModule
    // imports ProductsModule in the real app.
    @Optional()
    private readonly products?: ProductsService,
    // P5 §8.4: post-commit stock-change notification. @Optional so unit
    // specs constructing ImportService manually keep working; every call is
    // guarded and non-propagating (R-2).
    @Optional() private readonly stockStatus?: StockStatusSyncService,
    // Products plan limit: CSV import creates products outside the
    // @RequiresLimit('products') route guard, so creation is checked
    // here per new product. Optional for unit constructions; wired via
    // EntitlementsModule in ImportModule.
    @Optional() private readonly limits?: TenantLimitsService,
    // Dual-path preload reads (packet13-A): optional so existing
    // tests and any boot without those modules keep working on the
    // Prisma path (fail-to-Prisma). ImportModule imports both;
    // construction never connects (lazy pool), so flag-off boot is
    // unchanged. See import-drizzle.repository.ts for scope.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private readonly flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
    // WS-first topic publisher (ADR-010), appended last so positional
    // manual constructions keep their meaning. Optional so unit
    // constructions without RealtimeModule keep working; fail-closed.
    @Optional() private readonly tenantEvents?: TenantEventsService,
  ) {
    this.drizzleReads = database
      ? new ImportDrizzleRepository(database)
      : undefined;
    this.drizzleOwning = database
      ? new ImportOwningDrizzleRepository(database)
      : undefined;
  }

  /**
   * P5 §8.4 change notification — post-commit, never propagates, never
   * blocks. No provider call happens here (R-2): only a debounced enqueue.
   */
  private notifyStockChanged(
    productId: string,
    variantId?: string | null,
    reason?: string,
  ): void {
    // WS-first (ADR-010): product/import stock writes publish
    // inventory + dashboard at the same post-commit point.
    publishTenantTopics(this.tenantEvents, ['inventory', 'dashboard'], {
      action: reason ?? 'stock_changed',
      id: productId,
    });
    try {
      void this.stockStatus
        ?.notifyStockChanged(productId, variantId ?? null, reason)
        .catch(() => undefined);
    } catch {
      // never propagate into the import path
    }
  }

  async importFromCsv(
    csvContent: string,
    opts: {
      mode?: 'create' | 'update';
      dryRun?: boolean;
      onProgress?: (processed: number) => void;
    } = {},
  ): Promise<{
    summary: ImportSummary;
    errors: ImportError[];
  }> {
    const mode = opts.mode || 'create';
    const dryRun = opts.dryRun || false;

    // Rust parse behind FILE_COMPUTE_RUST=1 (off-loop, sliced
    // delivery); null = flag off / no binding / native failure, and
    // PapaParse runs exactly as before. Semantics are Papa-parity.
    const parsed =
      (await parseImportCsvRust<WooCommerceCsvRow>(csvContent)) ??
      Papa.parse<WooCommerceCsvRow>(csvContent, {
        header: true,
        skipEmptyLines: true,
        transformHeader: (h) => h.trim(),
      });

    const criticalErrors = parsed.errors.filter(
      (e) => e.code !== 'TooFewFields' && e.code !== 'TooManyFields',
    );
    if (criticalErrors.length > 0) {
      const msg = criticalErrors[0].message;
      throw new BadRequestException(`CSV parse error: ${msg}`);
    }

    const nonCriticalErrors = parsed.errors.filter(
      (e) => e.code === 'TooFewFields' || e.code === 'TooManyFields',
    );
    if (nonCriticalErrors.length > 0) {
      this.logger.warn(
        `CSV non-critical warnings: ${nonCriticalErrors.map((e) => `row ${e.row}: ${e.message}`).join('; ')}`,
      );
    }

    const headers = parsed.meta?.fields || [];
    this.logger.log(`CSV headers (${headers.length}): ${headers.join(', ')}`);

    const idToParentSku = new Map<string, string>();
    for (const data of parsed.data) {
      const id = data.ID?.trim();
      const sku = data.SKU?.trim();
      const type = (data.Type || 'simple').toLowerCase().trim();
      const isVariation = type.includes('variation');

      if (!isVariation && id) {
        const resolvedSku = sku || `WOO-ID-${id}`;
        idToParentSku.set(`id:${id}`, resolvedSku);
        if (sku) {
          idToParentSku.set(sku, resolvedSku);
        }
      }
    }

    const getParentSku = (parentVal?: string): string | null => {
      if (!parentVal) return null;
      const clean = parentVal.trim();
      if (/^id:/i.test(clean)) {
        const idKey = `id:${clean.replace(/^id:/i, '').trim()}`;
        return idToParentSku.get(idKey) || null;
      }
      return idToParentSku.get(clean) || clean;
    };

    const rows: CsvRowWithMeta[] = parsed.data
      .map((data, i) => {
        const row = { rowNumber: i + 2, data };
        const sku = data.SKU?.trim();
        const type = (data.Type || 'simple').toLowerCase().trim();
        const isVariation = type.includes('variation');

        if (!sku) {
          if (!isVariation && data.ID?.trim()) {
            data.SKU = `WOO-ID-${data.ID.trim()}`;
          } else if (isVariation) {
            const parentSku = getParentSku(data.Parent);
            if (parentSku) {
              const varAttrs = this.extractVariationAttributes(data);
              const suffix = varAttrs.flatMap((a) => a.values).join('-');
              if (suffix) {
                data.SKU = `${parentSku}-${suffix
                  .replace(/\s+/g, '-')
                  .replace(/\//g, '_')
                  .toUpperCase()}`;
              } else {
                data.SKU = `${parentSku}-VAR-${data.ID?.trim() || Math.random().toString(36).substr(2, 5).toUpperCase()}`;
              }
            } else {
              data.SKU = `WOO-VAR-${data.ID?.trim() || Math.random().toString(36).substr(2, 5).toUpperCase()}`;
            }
          }
        } else {
          data.SKU = sku;
        }
        return row;
      })
      .filter((r) => r.data.SKU?.trim());

    if (rows.length === 0) {
      throw new BadRequestException('No rows with SKU or ID found in CSV');
    }

    const summary: ImportSummary = {
      productsCreated: 0,
      productsUpdated: 0,
      productsSkipped: 0,
      categoriesCreated: 0,
      categoriesReused: 0,
      tagsCreated: 0,
      tagsReused: 0,
      attributesImported: 0,
      variantsImported: 0,
      imagesDownloaded: 0,
      imagesImported: 0,
      imagesReused: 0,
      imagesFailed: 0,
      errors: 0,
    };

    const allErrors: ImportError[] = [];

    const groups = this.groupByParent(rows);
    this.logger.log(
      `Grouped ${rows.length} row(s) into ${Object.keys(groups).length} group(s)`,
    );

    if (dryRun) {
      return { summary, errors: allErrors };
    }

    // --- Preload Caches to avoid DB lookups inside loops ---
    this.logger.log('Preloading DB tables into local cache maps...');

    // Dual-path preload (packet13-A): flag evaluated ONCE for this
    // import operation, after the dry-run return (dry runs read
    // nothing). Enabled = all eight preload reads below come from
    // one read-only Drizzle transaction; anything else is the exact
    // Prisma sequence. Job execution, stock and writes stay Prisma.
    const drizzle = selectImportDrizzleRead(this.flags, this.drizzleReads);
    // Packet29-B 'import.product-group' (flag OFF): evaluated once
    // per import operation; each group then runs whole-tx.
    const owning = selectImportProductGroup(this.flags, this.drizzleOwning);
    // Packet54-G shadow (OFF): preload legs dual-read compare
    // before any row is written; product/order/stock writes are
    // never shadowed/dual-executed.
    const prismaPreload = async (): Promise<ProductImportPreload> => {
      const categories = await this.prisma.category.findMany({ orderBy: { id: 'asc' } });
      const tags = await this.prisma.tag.findMany({ orderBy: { id: 'asc' } });
      const brands = await this.prisma.brand.findMany({ orderBy: { id: 'asc' } });
      const attributes = await this.prisma.attribute.findMany({
        orderBy: { id: 'asc' },
        include: { values: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] } },
      });
      const mediaItems = await this.prisma.media.findMany({
        where: { sourceUrl: { not: null } },
        select: { sourceUrl: true, url: true },
        orderBy: { id: 'asc' },
      });
      const dbProducts = await this.prisma.product.findMany({
        select: { id: true, sku: true, slug: true, availabilityMode: true },
        orderBy: { id: 'asc' },
      });
      const dbVariants = await this.prisma.productVariant.findMany({
        select: { id: true, sku: true },
        orderBy: { id: 'asc' },
      });
      const maxSortOrderResult = await this.prisma.category.aggregate({
        _max: { sortOrder: true },
      });
      return {
        categories,
        tags,
        brands,
        attributes,
        mediaItems,
        dbProducts,
        dbVariants,
        maxSortOrderResult,
      } as unknown as ProductImportPreload;
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const preload: ProductImportPreload = drizzle
      ? await drizzle.repository.preloadProductImport(drizzle.tenantId)
      : ((await shadowReadOrNull(
          this.shadow,
          'import.reads',
          tenantId,
          prismaPreload,
          repo && tenantId ? () => repo.preloadProductImport(tenantId) : null,
        )) ?? (await prismaPreload()));

    // 1. Categories
    const categories = preload.categories;
    const categoryMap = new Map(categories.map((c) => [c.id, c]));
    const getCategoryPath = (catId: string | null): string => {
      if (!catId) return '';
      const parts: string[] = [];
      let currentId: string | null = catId;
      while (currentId) {
        const cat = categoryMap.get(currentId);
        if (!cat) break;
        parts.unshift(cat.name);
        currentId = cat.parentId;
      }
      return parts.join(' > ');
    };
    const categoryCacheByPath = new Map<string, string>();
    for (const cat of categories) {
      const path = getCategoryPath(cat.id);
      categoryCacheByPath.set(path, cat.id);
    }

    // 2. Tags
    const tags = preload.tags;
    const tagCache = new Map(tags.map((t) => [t.slug, t.id]));

    // 2.5. Brands
    const brands = preload.brands;
    const brandCache = new Map(brands.map((b) => [b.slug, b.id]));

    // 3. Attributes and values
    const attributes = preload.attributes;
    const attributeCache = new Map<string, CachedAttribute>();
    for (const attr of attributes) {
      const valMap = new Map<string, string>();
      for (const v of attr.values) {
        valMap.set(v.value.toLowerCase(), v.id);
      }
      attributeCache.set(attr.name.toLowerCase(), {
        id: attr.id,
        values: valMap,
      });
    }

    // 4. Media URLs
    const mediaItems = preload.mediaItems;
    const mediaCache = new Map<string, string>();
    for (const m of mediaItems) {
      if (m.sourceUrl) {
        mediaCache.set(m.sourceUrl.trim(), m.url);
      }
    }

    // 5. Products (SKUs and Slugs)
    const dbProducts = preload.dbProducts;
    const productCache = new Map<string, string>();
    const productModeBySku = new Map<string, string>();
    const slugSet = new Set<string>();
    for (const p of dbProducts) {
      if (p.sku) {
        productCache.set(p.sku.trim(), p.id);
        productModeBySku.set(
          p.sku.trim(),
          (p as any)?.availabilityMode ?? 'MANAGED_STOCK',
        );
      }
      if (p.slug) slugSet.add(p.slug);
    }

    // 6. Variants
    const dbVariants = preload.dbVariants;
    const variantCache = new Map<string, string>();
    for (const v of dbVariants) {
      if (v.sku) variantCache.set(v.sku.trim(), v.id);
    }

    this.logger.log('Caching completed. Starting import processing...');

    const maxSortOrderResult = preload.maxSortOrderResult;
    const sortOrderObj = {
      value: (maxSortOrderResult._max.sortOrder ?? 0) + 1,
    };

    // Warehouse for the INVENTORY_CONTROLLED re-import path ONLY, resolved
    // ONCE before any row is written. MANAGED_STOCK imports never resolve
    // one: since the auto-mirror removal their CSV quantity stays in the
    // managed counter and no physical row is fabricated for them.
    const icWarehouseId = await this.resolveImportWarehouse(
      groups,
      productModeBySku,
      owning,
    );

    let processedCount = 0;
    const groupEntries = Object.entries(groups);

    for (const [groupKey, group] of groupEntries) {
      if (!groupKey) continue;

      // Skip orphan variation groups:
      // If none of the rows in the group are a parent (i.e. all are variations),
      // AND this product doesn't already exist in the DB, it's an orphan.
      const hasParentRow = group.some((r) => {
        const type = (r.data.Type || 'simple').toLowerCase().trim();
        return !type.includes('variation');
      });
      if (!hasParentRow && !productCache.has(groupKey)) {
        this.logger.warn(
          `Skipping group ${groupKey}: contains only variations but no parent row exists in CSV or Database.`,
        );
        allErrors.push({
          rowNumber: group[0].rowNumber,
          sku: groupKey,
          errorType: 'ORPHAN_VARIATIONS',
          message:
            'Skipped orphan variations because no parent product exists.',
        });
        summary.errors++;
        continue;
      }

      try {
        await this.processProductGroupCached(
          groupKey,
          group,
          mode,
          summary,
          allErrors,
          categoryCacheByPath,
          tagCache,
          brandCache,
          attributeCache,
          mediaCache,
          productCache,
          variantCache,
          slugSet,
          sortOrderObj,
          icWarehouseId,
          owning,
        );
      } catch (err) {
        const error = err as Error;
        const msg = error.message;
        const stack = error.stack || '';
        this.logger.error(
          `Group processing failed for ${groupKey}: ${msg}\n${stack}`,
        );
        allErrors.push({
          rowNumber: group[0].rowNumber,
          sku: groupKey,
          errorType: 'GROUP_PROCESSING_FAILED',
          message: `${msg}${process.env.NODE_ENV === 'development' ? ` (see server logs)` : ''}`,
        });
        summary.errors++;
      }

      processedCount++;
      if (opts.onProgress) {
        opts.onProgress(processedCount);
      }

      // Yield event loop to allow concurrent requests to run
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    summary.imagesDownloaded = summary.imagesImported + summary.imagesReused;

    await this.cache.invalidateByPrefix('categories:');

    return { summary, errors: allErrors };
  }

  private groupByParent(
    rows: CsvRowWithMeta[],
  ): Record<string, CsvRowWithMeta[]> {
    const idToSku: Record<string, string> = {};
    for (const row of rows) {
      const csvId = row.data.ID?.trim();
      const sku = row.data.SKU!.trim();
      if (csvId && sku) {
        idToSku[csvId] = sku;
      }
    }

    const groups: Record<string, CsvRowWithMeta[]> = {};

    for (const row of rows) {
      const sku = row.data.SKU!.trim();
      const type = (row.data.Type || 'simple').toLowerCase().trim();
      const parentVal = row.data.Parent?.trim() || '';

      if (type.includes('variation') && parentVal) {
        let resolvedParentSku = parentVal;
        if (/^id:/i.test(parentVal)) {
          const cleanParentId = parentVal.replace(/^id:/i, '').trim();
          resolvedParentSku = idToSku[cleanParentId] || cleanParentId;
        }
        if (!groups[resolvedParentSku]) groups[resolvedParentSku] = [];
        groups[resolvedParentSku].push(row);
      } else {
        if (!groups[sku]) groups[sku] = [];
        groups[sku].push(row);
      }
    }

    return groups;
  }

  /**
   * Warehouse for the INVENTORY_CONTROLLED re-import path ONLY: the CSV
   * Stock cell for an existing IC product IS physical stock, levelled via
   * setPhysicalStockLevel, so it needs a warehouse to land in. Called
   * before any row is written (dry runs return earlier and never write),
   * so a missing warehouse fails the import loudly instead of silently
   * dropping the IC stock.
   *
   * MANAGED_STOCK groups never trigger resolution — their quantity stays
   * in the managed counter and no physical row is fabricated (the fifth
   * auto-mirror, removed with the others), so a managed-only import
   * succeeds even with no warehouse anywhere, exactly like product
   * create. Returns null when no group re-imports an IC product with
   * stock, or when Inventory Management is off — the physical layer is
   * unused then and nothing needs levelling.
   */
  private async resolveImportWarehouse(
    groups: Record<string, CsvRowWithMeta[]>,
    productModeBySku: Map<string, string>,
    owning: ImportOwningSelection | null = null,
  ): Promise<string | null> {
    const hasIcUnits = Object.entries(groups).some(
      ([parentSku, groupRows]) =>
        productModeBySku.get(parentSku) === 'INVENTORY_CONTROLLED' &&
        groupRows.some((row) => (this.parseInt(row.data.Stock) ?? 0) > 0),
    );
    if (!hasIcUnits) return null;

    if (owning) {
      const resolved = await owning.repository.resolveWarehouse(
        owning.tenantId,
      );
      if (resolved === 'disabled') return null;
      if (resolved) return resolved;
      throw new BadRequestException(
        'Inventory Management is enabled and this import updates INVENTORY_CONTROLLED stock, but no active warehouse exists. ' +
          'Activate a warehouse before importing — the CSV stock for an INVENTORY_CONTROLLED product is physical stock and has nowhere to go.',
      );
    }

    const setting = await this.prisma.systemSetting.findFirst({
      where: { key: 'inventory_enabled' },
    });
    if (setting?.value !== 'true') return null;

    const warehouse =
      (await this.prisma.warehouse.findFirst({
        where: { isActive: true, type: 'main' },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      })) ??
      (await this.prisma.warehouse.findFirst({
        where: { isActive: true },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      }));
    if (warehouse) return warehouse.id;

    throw new BadRequestException(
      'Inventory Management is enabled and this import updates INVENTORY_CONTROLLED stock, but no active warehouse exists. ' +
        'Activate a warehouse before importing — the CSV stock for an INVENTORY_CONTROLLED product is physical stock and has nowhere to go.',
    );
  }

  private async processProductGroupCached(
    groupKey: string,
    rows: CsvRowWithMeta[],
    mode: 'create' | 'update',
    summary: ImportSummary,
    errors: ImportError[],
    categoryCacheByPath: Map<string, string>,
    tagCache: Map<string, string>,
    brandCache: Map<string, string>,
    attributeCache: Map<string, CachedAttribute>,
    mediaCache: Map<string, string>,
    productCache: Map<string, string>,
    variantCache: Map<string, string>,
    slugSet: Set<string>,
    sortOrderObj: { value: number },
    icWarehouseId: string | null = null,
    owning: ImportOwningSelection | null = null,
    tx?: ImportGroupTx,
    intents?: ImportGroupIntents,
  ): Promise<void> {
    // Packet29-B whole-tx wrapper: snapshot in-memory caches so a
    // rolled-back group never leaves ids of rows that do not exist.
    if (owning && !tx) {
      const parentSku0 = (
        rows.find(
          (r) => !(r.data.Type || 'simple').toLowerCase().includes('variation'),
        ) || rows[0]
      ).data.SKU!.trim();
      if (!productCache.has(parentSku0) && this.limits) {
        try {
          await this.limits.assertWithinLimit('products', 1);
        } catch (err) {
          summary.productsSkipped++;
          errors.push({
            rowNumber: rows[0].rowNumber,
            sku: parentSku0,
            errorType: 'plan_limit',
            message: (err as Error).message,
          });
          return;
        }
      }
      const snap = {
        summary: { ...summary },
        errors: errors.length,
        sort: sortOrderObj.value,
        slug: new Set(slugSet),
        maps: [
          categoryCacheByPath,
          tagCache,
          brandCache,
          mediaCache,
          productCache,
          variantCache,
        ].map((m) => new Map(m)),
        attrs: new Map(
          [...attributeCache].map(([k, v]) => [
            k,
            { id: v.id, values: new Map(v.values) },
          ]),
        ),
      };
      const groupIntents = emptyIntents();
      let productIdForPrice: string | undefined;
      try {
        await owning.repository.runProductGroup(
          owning.tenantId,
          parentSku0,
          async (groupTx) => {
            await this.processProductGroupCached(
              groupKey,
              rows,
              mode,
              summary,
              errors,
              categoryCacheByPath,
              tagCache,
              brandCache,
              attributeCache,
              mediaCache,
              productCache,
              variantCache,
              slugSet,
              sortOrderObj,
              icWarehouseId,
              owning,
              groupTx,
              groupIntents,
            );
            productIdForPrice = productCache.get(parentSku0);
          },
        );
      } catch (err) {
        Object.assign(summary, snap.summary);
        errors.length = snap.errors;
        sortOrderObj.value = snap.sort;
        slugSet.clear();
        snap.slug.forEach((v) => slugSet.add(v));
        [
          categoryCacheByPath,
          tagCache,
          brandCache,
          mediaCache,
          productCache,
          variantCache,
        ].forEach((m, i) => {
          m.clear();
          snap.maps[i].forEach((v, k) => m.set(k, v));
        });
        attributeCache.clear();
        snap.attrs.forEach((v, k) => attributeCache.set(k, v));
        throw err;
      }
      // Post-commit intents: external/stock/media legs never run in tx.
      for (const img of groupIntents.productImages) {
        await this.processProductImagesCached(
          img.productId,
          img.urls,
          summary,
          errors,
          mediaCache,
          img.rowNumber,
          owning,
        );
      }
      for (const img of groupIntents.variantImages) {
        const ingested = await this.ingestImageCached(
          img.url,
          summary,
          errors,
          mediaCache,
          img.rowNumber,
        );
        if (ingested) {
          await this.media.syncEntityImages('variant', img.variantId, [
            ingested,
          ]);
        }
      }
      for (const phys of groupIntents.physical) {
        await this.setPhysicalStockLevel(phys);
      }
      for (const n of groupIntents.notify) {
        this.notifyStockChanged(n.productId, n.variantId, n.reason);
      }
      if (productIdForPrice) {
        await this.products?.syncEffectivePrice(productIdForPrice);
      }
      return;
    }
    const hasParentRow = rows.some(
      (r) => !(r.data.Type || 'simple').toLowerCase().includes('variation'),
    );

    const parentRow =
      rows.find(
        (r) => !(r.data.Type || 'simple').toLowerCase().includes('variation'),
      ) || rows[0];

    const variationRows = rows.filter((r) =>
      (r.data.Type || 'simple').toLowerCase().includes('variation'),
    );

    const parentSku = parentRow.data.SKU!.trim();
    let existingProductId = productCache.get(parentSku);
    if (tx) {
      // In-tx claim: concurrent import winner's row wins over cache.
      const claim = await tx.productBySku(parentSku);
      if (claim) {
        existingProductId = claim.id;
        productCache.set(parentSku, claim.id);
      } else if (existingProductId) {
        existingProductId = undefined;
        productCache.delete(parentSku);
      }
    }

    if (existingProductId && mode === 'create') {
      this.logger.log(`Skipping existing SKU: ${parentSku} (create mode)`);
      summary.productsSkipped++;
      return;
    }

    let productId: string;
    const hasVariations = variationRows.length > 0;
    // Stored availability mode of an EXISTING product (undefined for new
    // products, which are always MANAGED_STOCK by schema default).
    let existingMode: string | undefined;

    if (existingProductId) {
      if (hasParentRow) {
        existingMode = await this.updateProductCached(
          existingProductId,
          parentRow,
          summary,
          errors,
          categoryCacheByPath,
          tagCache,
          brandCache,
          mediaCache,
          productCache,
          slugSet,
          sortOrderObj,
          tx,
          intents,
        );
      } else {
        this.logger.log(
          `Skipped updating parent metadata for SKU ${parentSku} because CSV group contains only variation rows.`,
        );
      }
      productId = existingProductId;
    } else {
      // Plan products limit: refuse NEW products past the cap (existing
      // SKUs updating above never consume a slot). The row is reported
      // as skipped with the limit reason; the rest of the import runs.
      if (this.limits && !tx) {
        try {
          await this.limits.assertWithinLimit('products', 1);
        } catch (err) {
          summary.productsSkipped++;
          errors.push({
            rowNumber: parentRow.rowNumber,
            sku: parentSku,
            errorType: 'plan_limit',
            message: (err as Error).message,
          });
          return;
        }
      }
      productId = await this.createProductCached(
        parentRow,
        summary,
        errors,
        { skipVariantGeneration: hasVariations },
        categoryCacheByPath,
        tagCache,
        brandCache,
        attributeCache,
        mediaCache,
        productCache,
        slugSet,
        sortOrderObj,
        tx,
        intents,
      );
      // A newly created product is always MANAGED_STOCK: its CSV stock
      // already landed in the managed counter inside createProductCached.
      // No physical row is fabricated for it (auto-mirror removed).
    }

    this.logger.log(
      `Product ${parentSku}: ${variationRows.length} variation(s) to process`,
    );

    // Variation-only groups never ran updateProductCached, so resolve the
    // stored mode directly — variant updates need it for the same IC rule.
    if (existingProductId && existingMode === undefined) {
      existingMode = tx
        ? await tx.productMode(existingProductId)
        : ((
            (await this.prisma.product.findFirst({
              where: { id: existingProductId },
              select: { availabilityMode: true },
            })) as any
          )?.availabilityMode ?? 'MANAGED_STOCK');
    }

    for (const vRow of variationRows) {
      await this.processVariationCached(
        productId,
        parentSku,
        vRow,
        mode,
        summary,
        errors,
        attributeCache,
        mediaCache,
        variantCache,
        productCache,
        {
          productMode: existingMode ?? 'MANAGED_STOCK',
          warehouseId: icWarehouseId,
        },
        tx,
        intents,
      );
    }

    // Re-import of an existing INVENTORY_CONTROLLED simple product: the
    // CSV Stock cell re-levels the physical layer at the resolved
    // warehouse, as a level set. This is a LEGITIMATE physical entry —
    // for an IC product the CSV stock IS physical stock — not a mirror.
    // Variable IC products are levelled per variant inside
    // processVariationCached; MANAGED_STOCK products keep the managed
    // counter write in updateProductCached and get NO physical row.
    if (
      existingProductId &&
      existingMode === 'INVENTORY_CONTROLLED' &&
      icWarehouseId
    ) {
      const parentType = (parentRow.data.Type || 'simple').toLowerCase().trim();
      const parentIsVariable =
        parentType === 'variable' || parentType === 'variable-subscription';
      const parentStock = this.parseInt(parentRow.data.Stock);
      if (!parentIsVariable && parentStock !== undefined) {
        if (tx && intents) {
          intents.physical.push({
            productId,
            warehouseId: icWarehouseId,
            quantity: parentStock,
          });
        } else {
          await this.setPhysicalStockLevel({
            productId,
            warehouseId: icWarehouseId,
            quantity: parentStock,
          });
        }
      }
    }

    // Parent price fallback for variable products: when the CSV leaves the
    // parent price empty, the parent is created/updated with 0 and the
    // storefront shows no price. Documented rule: fill the parent basePrice
    // with the LOWEST effective variant price (salePrice ?? regular) from the
    // CSV, but only when the stored parent price is still 0 — an explicitly
    // set parent price is never overwritten.
    if (hasVariations) {
      const parentType = (parentRow.data.Type || 'simple').toLowerCase().trim();
      const isVariableParent = parentType.includes('variable');
      const explicitParentPrice =
        this.parsePrice(parentRow.data['Regular price']) ??
        this.parsePrice(parentRow.data['Price']);
      if (isVariableParent && explicitParentPrice === undefined) {
        const lowestVariantPrice = this.lowestVariationPrice(variationRows);
        if (lowestVariantPrice !== undefined) {
          const filled = tx
            ? await tx.fillParentPriceIfZero(productId, lowestVariantPrice)
            : await (async () => {
                const current = await this.prisma.product.findFirst({
                  where: { id: productId },
                  select: { basePrice: true },
                });
                if (!current || Number(current.basePrice) === 0) {
                  await this.prisma.product.update({
                    where: { id: productId },
                    data: { basePrice: lowestVariantPrice },
                  });
                  return true;
                }
                return false;
              })();
          if (filled) {
            this.logger.log(
              `Product ${parentSku}: parent price filled from lowest variant price (${lowestVariantPrice}).`,
            );
          }
        }
      }
    }

    // PLP scale round: this group funnel is the ONLY write path of the
    // CSV import — parent create/update, variation upserts and the
    // basePrice fill above all land here — so one refresh per group,
    // after every price it wrote is final, keeps the persisted sort
    // price exact without touching the per-row write sites.
    if (!tx) await this.products?.syncEffectivePrice(productId);
  }

  /**
   * Lowest effective variant price (salePrice ?? regular) among CSV variation
   * rows. Mirrors the effective-price rule used in processVariationCached.
   */
  private lowestVariationPrice(rows: CsvRowWithMeta[]): number | undefined {
    let lowest: number | undefined;
    for (const row of rows) {
      const regPrice =
        this.parsePrice(row.data['Regular price']) ??
        this.parsePrice(row.data['Price']);
      const salePrice = this.parsePrice(row.data['Sale price']);
      const effective = salePrice ?? regPrice;
      if (
        effective !== undefined &&
        (lowest === undefined || effective < lowest)
      ) {
        lowest = effective;
      }
    }
    return lowest;
  }

  private async createProductCached(
    row: CsvRowWithMeta,
    summary: ImportSummary,
    errors: ImportError[],
    options: { skipVariantGeneration?: boolean },
    categoryCacheByPath: Map<string, string>,
    tagCache: Map<string, string>,
    brandCache: Map<string, string>,
    attributeCache: Map<string, CachedAttribute>,
    mediaCache: Map<string, string>,
    productCache: Map<string, string>,
    slugSet: Set<string>,
    sortOrderObj: { value: number },
    tx?: ImportGroupTx,
    intents?: ImportGroupIntents,
  ): Promise<string> {
    const data = row.data;
    const sku = data.SKU!.trim();
    const type = (data.Type || 'simple').toLowerCase().trim();
    const isVariable = type === 'variable' || type === 'variable-subscription';

    const categories = this.parseCategories(data.Categories);
    const tags = this.parseTags(data.Tags);
    const tagIds =
      tags.length > 0
        ? await this.resolveTagsCached(tags, summary, tagCache, tx)
        : [];
    const images = this.parseImages(data.Images);

    const brandName = this.parseBrand(data.Brands);
    let brandId: string | undefined = undefined;
    if (brandName) {
      brandId = await this.resolveBrandCached(brandName, brandCache, tx);
    }

    const categoryIds = await this.resolveCategoriesCached(
      categories,
      summary,
      categoryCacheByPath,
      sortOrderObj,
      tx,
    );
    const categoryId = categoryIds[0] || null;

    const name = data.Name?.trim() || sku;
    const slug =
      data.Slug?.trim() || this.uniqueSlugCached(slugify(name), slugSet);

    const parsedPrice =
      this.parsePrice(data['Regular price']) ?? this.parsePrice(data['Price']);
    const basePrice = parsedPrice ?? 0;
    const salePrice = this.parsePrice(data['Sale price']);
    const parsedStock = this.parseInt(data.Stock);
    // INVARIANT (2026-10-27): manageStock means "tracks stock", not "has
    // stock". This import never sets availabilityMode, so every imported
    // product lands MANAGED_STOCK (schema default) — and a MANAGED_STOCK
    // product with manageStock=false can never be managed-adjusted,
    // reserved, or deducted (the inventory guard and the order reserve both
    // gate on manageStock), with no UI repair path for variables. The old
    // derivation (false for every variable product and every 0-stock
    // product) stranded exactly those rows. Imported products therefore
    // always track stock; the quantity still comes from the CSV.
    const hasStock =
      !isVariable && parsedStock !== undefined && parsedStock > 0;
    const stock = hasStock ? parsedStock : 0;
    const seoMeta = this.buildSeoMeta(data);

    // WooCommerce-compatible stock status
    if (parsedStock !== undefined && parsedStock <= 0) {
      seoMeta.stockStatus = 'outofstock';
    } else if (parsedStock === undefined) {
      const raw = data['In stock?']?.trim();
      if (raw === '1') seoMeta.stockStatus = 'instock';
      else if (raw === '0') seoMeta.stockStatus = 'outofstock';
    }

    const isFeatured = data['Is featured?'] === '1';
    const isActive = data.Published !== '0' && data.Published !== '-1';

    const attrs = this.extractAttributes(data);
    const resolvedAttrs =
      attrs.length > 0
        ? await this.resolveAttributesCached(attrs, summary, attributeCache, tx)
        : [];

    if (!isVariable && resolvedAttrs.length > 0) {
      seoMeta.attributes = resolvedAttrs.map((a) => ({
        name: a.name,
        values: a.values.map((v) => v.value),
      }));
    }

    const product = tx
      ? await tx.createProduct({
          name,
          slug,
          sku,
          type: isVariable ? 'variable' : 'simple',
          description: data.Description?.trim() || null,
          shortDesc: data['Short description']?.trim() || null,
          basePrice,
          salePrice: salePrice ?? undefined,
          managedStockQuantity: stock,
          categoryId: categoryId || undefined,
          categoryIds,
          brandId: brandId ?? undefined,
          tagIds,
          tags,
          seoMeta,
          isFeatured,
          isActive,
        })
      : await this.prisma.product.create({
          data: {
            name,
            slug,
            sku,
            type: isVariable ? 'variable' : 'simple',
            description: data.Description?.trim() || null,
            shortDesc: data['Short description']?.trim() || null,
            basePrice,
            salePrice: salePrice ?? undefined,
            managedStockQuantity: stock,
            categoryId: categoryId || undefined,
            productCategories:
              categoryIds.length > 0
                ? { create: categoryIds.map((id) => ({ categoryId: id })) }
                : undefined,
            brandId: brandId ?? undefined,
            tags: tags as any,
            productTags:
              tagIds.length > 0
                ? { create: tagIds.map((id) => ({ tagId: id })) }
                : undefined,
            images: [] as any,
            seoMeta: seoMeta as any,
            isFeatured,
            isActive,
            manageStock: true,
          },
        });

    productCache.set(sku, product.id);
    slugSet.add(product.slug);

    if (images.length > 0) {
      if (tx && intents) {
        intents.productImages.push({
          productId: product.id,
          urls: images,
          rowNumber: row.rowNumber,
        });
      } else {
        await this.processProductImagesCached(
          product.id,
          images,
          summary,
          errors,
          mediaCache,
          row.rowNumber,
        );
      }
    }

    summary.productsCreated++;

    // P5 §8.4: imported product row (with stock) committed above.
    if (tx && intents) {
      intents.notify.push({
        productId: product.id,
        variantId: null,
        reason: 'import-product-create',
      });
    } else {
      this.notifyStockChanged(product.id, null, 'import-product-create');
    }

    if (
      isVariable &&
      resolvedAttrs.length > 0 &&
      !options?.skipVariantGeneration
    ) {
      await this.generateVariantCombinationsCached(
        product.id,
        resolvedAttrs,
        product.sku || 'PRD',
        product.basePrice,
        tx,
      );
    }

    return product.id;
  }

  /**
   * Bring the physical layer at `warehouseId` to exactly `quantity` units
   * for one product/variant — the level-set entry point used ONLY for
   * INVENTORY_CONTROLLED re-imports, whose CSV Stock cell IS physical
   * stock. A WooCommerce Stock cell is a LEVEL, not a delta: on re-import
   * the physical quantity must BECOME the CSV value, so the signed
   * difference is applied through the stock engine (which writes the
   * ledger and refuses to deduct below what reservations leave
   * available). MANAGED_STOCK imports never call this — their quantity
   * stays in the managed counter.
   */
  private async setPhysicalStockLevel(params: {
    productId: string;
    variantId?: string;
    warehouseId: string;
    quantity: number;
  }): Promise<void> {
    const { productId, variantId, warehouseId, quantity } = params;
    if (!this.stock) {
      this.logger.warn(
        `StockService unavailable — cannot re-level physical stock for product ${productId}.`,
      );
      return;
    }
    const existing = await this.prisma.physicalInventory.findFirst({
      where: {
        productId,
        variantId: variantId ?? null,
        warehouseId,
        binLocationId: null,
      },
      select: { quantity: true },
    });
    const delta = quantity - (existing?.quantity ?? 0);
    if (delta === 0) return;
    await this.stock.operatePhysical('add', {
      productId,
      variantId,
      warehouseId,
      quantity: delta,
      reference: 'Stock level set by CSV re-import',
      performedBy: 'csv-import',
      ledgerType: 'ADJUSTMENT',
    });
    this.logger.log(
      `Product ${productId}${variantId ? ` variant ${variantId}` : ''}: physical stock at warehouse ${warehouseId} set to ${quantity} (delta ${delta}).`,
    );
  }

  private async updateProductCached(
    productId: string,
    row: CsvRowWithMeta,
    summary: ImportSummary,
    errors: ImportError[],
    categoryCacheByPath: Map<string, string>,
    tagCache: Map<string, string>,
    brandCache: Map<string, string>,
    mediaCache: Map<string, string>,
    productCache: Map<string, string>,
    slugSet: Set<string>,
    sortOrderObj: { value: number },
    tx?: ImportGroupTx,
    intents?: ImportGroupIntents,
  ): Promise<string> {
    const data = row.data;
    const categories = this.parseCategories(data.Categories);
    const tags = this.parseTags(data.Tags);
    const tagIds =
      tags.length > 0
        ? await this.resolveTagsCached(tags, summary, tagCache, tx)
        : [];
    const images = this.parseImages(data.Images);

    const brandName = this.parseBrand(data.Brands);
    let brandId: string | null = null;
    if (brandName) {
      brandId = await this.resolveBrandCached(brandName, brandCache, tx);
    }

    const categoryIds = await this.resolveCategoriesCached(
      categories,
      summary,
      categoryCacheByPath,
      sortOrderObj,
      tx,
    );
    const categoryId = categoryIds[0] || null;

    const type = (data.Type || 'simple').toLowerCase().trim();
    const isVariable = type === 'variable' || type === 'variable-subscription';
    // INVARIANT (2026-10-27): same as create — manageStock follows the
    // product's mode, not its current quantity. The import never sets the
    // mode, so the stored mode decides: a re-import must repair a stranded
    // MANAGED_STOCK row, and must NOT flip an INVENTORY_CONTROLLED row's
    // flag (combo availability checks read manageStock independently of
    // mode). Unknown rows default to MANAGED_STOCK, matching the schema.
    const existingMode = tx
      ? await tx.productMode(productId)
      : ((
          (await this.prisma.product.findFirst({
            where: { id: productId },
            select: { availabilityMode: true },
          })) as any
        )?.availabilityMode ?? 'MANAGED_STOCK');
    const parsedPrice =
      this.parsePrice(data['Regular price']) ?? this.parsePrice(data['Price']);
    const basePrice = parsedPrice ?? 0;
    const salePrice = this.parsePrice(data['Sale price']);
    const parsedStock = this.parseInt(data.Stock);
    const slug = data.Slug?.trim();
    const hasStock =
      !isVariable && parsedStock !== undefined && parsedStock > 0;
    const stock = hasStock ? parsedStock : 0;
    const seoMeta = this.buildSeoMeta(data);

    // WooCommerce-compatible stock status
    if (parsedStock !== undefined && parsedStock <= 0) {
      seoMeta.stockStatus = 'outofstock';
    } else if (parsedStock === undefined) {
      const raw = data['In stock?']?.trim();
      if (raw === '1') seoMeta.stockStatus = 'instock';
      else if (raw === '0') seoMeta.stockStatus = 'outofstock';
    }

    const isFeatured = data['Is featured?'] === '1';
    const isActive = data.Published !== '0' && data.Published !== '-1';

    const updateData: Record<string, unknown> = {};

    if (data.Name?.trim()) updateData.name = data.Name.trim();
    if (data.Description?.trim() !== undefined)
      updateData.description = data.Description.trim() || null;
    if (data['Short description']?.trim() !== undefined)
      updateData.shortDesc = data['Short description'].trim() || null;
    // Empty price cell must not wipe the stored parent price (variable
    // products commonly leave the parent price empty; a min-variant fallback
    // fills it after variations are processed).
    if (parsedPrice !== undefined || !isVariable)
      updateData.basePrice = basePrice;
    updateData.salePrice = salePrice ?? null;
    // Mode rule (owner): an INVENTORY_CONTROLLED product's stock lives in
    // the physical layer — a re-import must NEVER write the managed
    // counter or the manageStock flag onto it (the old code set the
    // managed quantity from the CSV and left physical untouched, so the
    // two layers silently diverged). The caller applies the CSV stock to
    // the physical layer instead, via setPhysicalStockLevel.
    if (existingMode !== 'INVENTORY_CONTROLLED') {
      updateData.managedStockQuantity = stock;
    }
    updateData.categoryId = categoryId;
    updateData.productCategories =
      categoryIds.length > 0
        ? {
            deleteMany: {},
            create: categoryIds.map((id) => ({ categoryId: id })),
          }
        : { deleteMany: {} };
    updateData.brandId = brandId;
    updateData.tags = tags;
    updateData.productTags =
      tagIds.length > 0
        ? { deleteMany: {}, create: tagIds.map((id) => ({ tagId: id })) }
        : { deleteMany: {} };
    updateData.type = isVariable ? 'variable' : type;
    if (slug) {
      updateData.slug = slug;
      slugSet.add(slug);
    }
    updateData.seoMeta = seoMeta;
    updateData.isFeatured = isFeatured;
    updateData.isActive = isActive;
    // Same mode rule as managedStockQuantity above: for
    // INVENTORY_CONTROLLED products the flag is not the import's to write.
    if (existingMode !== 'INVENTORY_CONTROLLED') {
      updateData.manageStock = existingMode === 'MANAGED_STOCK';
    }

    if (await this.isProductUnchanged(productId, updateData, tx)) {
      this.logger.log(
        `Product ${productId}: no changes detected, skipping update.`,
      );
      summary.productsSkipped++;
      return existingMode;
    }

    if (tx) {
      await tx.updateProduct(productId, updateData);
    } else {
      await this.prisma.product.update({
        where: { id: productId },
        data: updateData,
      });
    }

    if (images.length > 0) {
      if (tx && intents) {
        intents.productImages.push({
          productId,
          urls: images,
          rowNumber: row.rowNumber,
        });
      } else {
        await this.processProductImagesCached(
          productId,
          images,
          summary,
          errors,
          mediaCache,
          row.rowNumber,
        );
      }
    }

    this.logger.log(`Product ${productId}: updated (type=${type})`);
    // P5 §8.4: imported stock value committed above.
    if (tx && intents) {
      intents.notify.push({
        productId,
        variantId: null,
        reason: 'import-product-update',
      });
    } else {
      this.notifyStockChanged(productId, null, 'import-product-update');
    }
    summary.productsUpdated++;
    return existingMode;
  }

  private async processVariationCached(
    productId: string,
    parentSku: string,
    row: CsvRowWithMeta,
    mode: 'create' | 'update',
    summary: ImportSummary,
    errors: ImportError[],
    attributeCache: Map<string, CachedAttribute>,
    mediaCache: Map<string, string>,
    variantCache: Map<string, string>,
    productCache: Map<string, string>,
    // Parent product's availability mode + the import's resolved physical
    // warehouse (IM on). For INVENTORY_CONTROLLED parents a re-import
    // applies stock to the physical layer, never the managed counters.
    // For MANAGED_STOCK parents the warehouse is never used: variant
    // stock stays in the managed counter, no physical row is fabricated.
    stockCtx?: { productMode: string; warehouseId: string | null },
    tx?: ImportGroupTx,
    intents?: ImportGroupIntents,
  ): Promise<void> {
    const data = row.data;
    const varSku = data.SKU?.trim();
    if (!varSku) {
      this.logger.warn(`Variation row ${row.rowNumber}: skipped — no SKU.`);
      return;
    }

    // Check if this SKU exists as a standalone Product in the DB (incorrect simple product import)
    if (tx) {
      const standalone = await tx.standaloneBySku(varSku);
      // Never delete the parent product itself (same SKU guard).
      if (standalone && standalone.id !== productId) {
        if (standalone.hasOrderItems) {
          this.logger.warn(
            `Cannot delete standalone product for variation SKU ${varSku}: it has existing order(s). Leaving it in place.`,
          );
        } else if (await tx.deleteStandalone(standalone.id)) {
          this.logger.log(
            `Found incorrect standalone product for variation SKU ${varSku}. Deleting it to fix variation structure.`,
          );
          productCache.delete(varSku);
        }
      }
    } else {
      const existingStandalone = await this.prisma.product.findFirst({
        where: { sku: varSku },
        include: { orderItems: { take: 1 } },
      });
      if (existingStandalone) {
        if (existingStandalone.orderItems.length > 0) {
          this.logger.warn(
            `Cannot delete standalone product for variation SKU ${varSku}: it has ${existingStandalone.orderItems.length} existing order(s). Leaving it in place.`,
          );
        } else {
          this.logger.log(
            `Found incorrect standalone product for variation SKU ${varSku}. Deleting it to fix variation structure.`,
          );
          await this.prisma.product.delete({
            where: { id: existingStandalone.id },
          });
          productCache.delete(varSku);
        }
      }
    }

    let existingId = variantCache.get(varSku);
    if (tx) {
      const claim = await tx.variantBySku(varSku);
      if (claim) {
        existingId = claim.id;
        variantCache.set(varSku, claim.id);
      } else if (existingId) {
        existingId = undefined;
        variantCache.delete(varSku);
      }
    }

    if (existingId && mode === 'create') {
      summary.productsSkipped++;
      return;
    }

    const regPrice =
      this.parsePrice(data['Regular price']) ?? this.parsePrice(data['Price']);
    const salePrice = this.parsePrice(data['Sale price']);
    const price = salePrice ?? regPrice;
    const stock = this.parseInt(data.Stock) ?? 0;
    const images = this.parseImages(data.Images);
    const mainImage = images[0];

    const varAttrs = this.extractVariationAttributes(data);
    const resolvedVarAttrs =
      varAttrs.length > 0
        ? await this.resolveAttributesCached(
            varAttrs,
            summary,
            attributeCache,
            tx,
          )
        : [];

    if (existingId) {
      const isIcParent = stockCtx?.productMode === 'INVENTORY_CONTROLLED';
      const updateData: Record<string, unknown> = {};
      if (regPrice !== undefined) updateData.price = regPrice;
      if (salePrice !== undefined) updateData.salePrice = salePrice;
      // Mode rule: never write the managed counter onto a variant of an
      // INVENTORY_CONTROLLED product — its stock is the physical layer,
      // re-levelled below from the same CSV Stock cell.
      if (!isIcParent) {
        updateData.managedStockQuantity = stock;
      }
      if (mainImage) updateData.image = mainImage;

      const applyIcPhysical = async () => {
        const csvStock = this.parseInt(data.Stock);
        if (isIcParent && stockCtx?.warehouseId && csvStock !== undefined) {
          if (tx && intents) {
            intents.physical.push({
              productId,
              variantId: existingId,
              warehouseId: stockCtx.warehouseId,
              quantity: csvStock,
            });
          } else {
            await this.setPhysicalStockLevel({
              productId,
              variantId: existingId,
              warehouseId: stockCtx.warehouseId,
              quantity: csvStock,
            });
          }
        }
      };

      if (
        await this.isVariantUnchanged(existingId, updateData, productId, tx)
      ) {
        this.logger.log(
          `Variant ${varSku}: no changes detected, skipping update.`,
        );
        // The physical level can still drift from the CSV even when the
        // variant row itself is unchanged — re-level regardless.
        await applyIcPhysical();
        summary.productsSkipped++;
        return;
      }

      if (tx) {
        await tx.updateVariant(existingId, productId, updateData);
      } else {
        await this.prisma.productVariant.update({
          where: { id: existingId },
          data: {
            ...updateData,
            productId,
          },
        });
      }

      if (mainImage) {
        if (tx && intents) {
          intents.variantImages.push({
            variantId: existingId,
            url: mainImage,
            rowNumber: row.rowNumber,
          });
        } else {
          const ingested = await this.ingestImageCached(
            mainImage,
            summary,
            errors,
            mediaCache,
            row.rowNumber,
          );
          if (ingested) {
            await this.media.syncEntityImages('variant', existingId, [
              ingested,
            ]);
          }
        }
      }

      if (resolvedVarAttrs.length > 0) {
        if (tx) {
          await tx.replaceVariantAttributes(
            existingId,
            resolvedVarAttrs.flatMap((attr) => attr.values.map((av) => av.id)),
          );
        } else {
          await this.prisma.productVariantAttributeValue.deleteMany({
            where: { variantId: existingId },
          });
          await this.prisma.productVariantAttributeValue.createMany({
            data: resolvedVarAttrs.flatMap((attr) =>
              attr.values.map((av) => ({
                variantId: existingId,
                attributeValueId: av.id,
              })),
            ),
          });
        }
      }

      await applyIcPhysical();

      // P5 §8.4: imported variant stock committed above.
      if (tx && intents) {
        intents.notify.push({
          productId,
          variantId: existingId,
          reason: 'import-variant-update',
        });
      } else {
        this.notifyStockChanged(productId, existingId, 'import-variant-update');
      }
      summary.productsUpdated++;
      return;
    }

    const variant = tx
      ? await tx.createVariant({
          productId,
          sku: varSku,
          price: regPrice ?? undefined,
          salePrice: salePrice ?? undefined,
          managedStockQuantity:
            stockCtx?.productMode === 'INVENTORY_CONTROLLED' ? 0 : stock,
          image: mainImage || undefined,
          attributeValueIds: resolvedVarAttrs.flatMap((attr) =>
            attr.values.map((av) => av.id),
          ),
        })
      : await this.prisma.productVariant.create({
          data: {
            productId,
            sku: varSku,
            price: regPrice ?? undefined,
            salePrice: salePrice ?? undefined,
            managedStockQuantity:
              stockCtx?.productMode === 'INVENTORY_CONTROLLED' ? 0 : stock,
            image: mainImage || undefined,
            attributeValues:
              resolvedVarAttrs.length > 0
                ? {
                    create: resolvedVarAttrs.flatMap((attr) =>
                      attr.values.map((av) => ({
                        attributeValueId: av.id,
                      })),
                    ),
                  }
                : undefined,
          },
        });

    variantCache.set(varSku, variant.id);

    // Only a variant newly added to an INVENTORY_CONTROLLED product seeds
    // the physical layer, via the level-set path. A variant of a
    // MANAGED_STOCK product (including every variant of a newly created
    // product) keeps its units in the managed counter ONLY — no physical
    // row is fabricated for it.
    if (
      stock > 0 &&
      stockCtx?.productMode === 'INVENTORY_CONTROLLED' &&
      stockCtx.warehouseId
    ) {
      if (tx && intents) {
        intents.physical.push({
          productId,
          variantId: variant.id,
          warehouseId: stockCtx.warehouseId,
          quantity: stock,
        });
      } else {
        await this.setPhysicalStockLevel({
          productId,
          variantId: variant.id,
          warehouseId: stockCtx.warehouseId,
          quantity: stock,
        });
      }
    }

    // P5 §8.4: imported variant row (with stock) committed above.
    if (tx && intents) {
      intents.notify.push({
        productId,
        variantId: variant.id,
        reason: 'import-variant-create',
      });
    } else {
      this.notifyStockChanged(productId, variant.id, 'import-variant-create');
    }

    if (mainImage) {
      if (tx && intents) {
        intents.variantImages.push({
          variantId: variant.id,
          url: mainImage,
          rowNumber: row.rowNumber,
        });
      } else {
        const ingested = await this.ingestImageCached(
          mainImage,
          summary,
          errors,
          mediaCache,
          row.rowNumber,
        );
        if (ingested) {
          await this.media.syncEntityImages('variant', variant.id, [ingested]);
        }
      }
    }

    summary.variantsImported++;
  }

  private async processProductImagesCached(
    productId: string,
    urls: string[],
    summary: ImportSummary,
    errors: ImportError[],
    mediaCache: Map<string, string>,
    rowNumber: number,
    owning: ImportOwningSelection | null = null,
  ): Promise<void> {
    const resolved: string[] = [];

    for (const url of urls) {
      const ingested = await this.ingestImageCached(
        url,
        summary,
        errors,
        mediaCache,
        rowNumber,
      );
      if (ingested) {
        resolved.push(ingested);
      }
    }

    if (resolved.length > 0) {
      const synced = await this.media.syncEntityImages(
        'product',
        productId,
        resolved,
      );
      if (owning) {
        await owning.repository.updateProductImages(
          owning.tenantId,
          productId,
          synced,
        );
      } else {
        await this.prisma.product.update({
          where: { id: productId },
          data: { images: synced as any },
        });
      }
    }
  }

  private async ingestImageCached(
    url: string,
    summary: ImportSummary,
    errors: ImportError[],
    mediaCache: Map<string, string>,
    rowNumber: number,
  ): Promise<string | null> {
    const trimmed = url.trim();
    if (!trimmed) return null;

    const existing = mediaCache.get(trimmed);
    if (existing) {
      summary.imagesReused++;
      return existing;
    }

    try {
      const result = await this.media.ingestFromUrl(trimmed);
      summary.imagesImported++;
      mediaCache.set(trimmed, result.url);
      return result.url;
    } catch (err) {
      const msg = `Image failed: ${(err as Error).message}`;
      this.logger.warn(`${msg} — ${url}`);
      summary.imagesFailed++;
      errors.push({
        rowNumber,
        sku: url,
        errorType: 'IMAGE_DOWNLOAD_FAILED',
        message: `${msg}: ${url}`,
      });
      return null;
    }
  }

  private async isProductUnchanged(
    productId: string,
    intended: Record<string, unknown>,
    tx?: ImportGroupTx,
  ): Promise<boolean> {
    const current = tx
      ? ((await tx.productUnchangedRow(productId)) as any)
      : await this.prisma.product.findFirst({
          where: { id: productId },
          select: {
            name: true,
            slug: true,
            description: true,
            shortDesc: true,
            basePrice: true,
            salePrice: true,
            managedStockQuantity: true,
            type: true,
            isFeatured: true,
            isActive: true,
            manageStock: true,
            categoryId: true,
            brandId: true,
            tags: true,
            seoMeta: true,
            productCategories: { select: { categoryId: true } },
            productTags: { select: { tagId: true } },
          },
        });
    if (!current) return false;

    const eq = (a: unknown, b: unknown): boolean => {
      if (a == null && b == null) return true;
      if (a == null || b == null) return false;
      if (typeof a === 'number' && typeof (b as any)?.equals === 'function')
        return (b as any).equals(a);
      if (typeof b === 'number' && typeof (a as any)?.equals === 'function')
        return (a as any).equals(b);
      return a === b;
    };

    if (!eq(current.name, intended.name)) return false;
    if (!eq(current.description, intended.description)) return false;
    if (!eq(current.shortDesc, intended.shortDesc)) return false;
    if (
      intended.basePrice !== undefined &&
      !eq(Number(current.basePrice), intended.basePrice)
    )
      return false;
    if (
      !eq(
        current.salePrice != null ? Number(current.salePrice) : null,
        intended.salePrice ?? null,
      )
    )
      return false;
    if (!eq(current.type, intended.type)) return false;
    if (!eq(current.isFeatured, intended.isFeatured)) return false;
    if (!eq(current.isActive, intended.isActive)) return false;
    // Absent keys are not compared: for INVENTORY_CONTROLLED products the
    // update deliberately carries no manageStock/managedStockQuantity.
    if (
      intended.manageStock !== undefined &&
      !eq(current.manageStock, intended.manageStock)
    )
      return false;
    if (
      intended.managedStockQuantity !== undefined &&
      !eq(current.managedStockQuantity, intended.managedStockQuantity)
    )
      return false;
    if (!eq(current.categoryId ?? null, intended.categoryId ?? null))
      return false;
    if (!eq(current.brandId ?? null, intended.brandId ?? null)) return false;

    const currentTags = JSON.stringify(current.tags ?? []);
    const intendedTags = JSON.stringify(intended.tags ?? []);
    if (currentTags !== intendedTags) return false;

    const stripExtra = (o: Record<string, unknown>) => {
      const { attributes, ...rest } = o;
      return rest;
    };
    const currentSeoMeta = JSON.stringify(
      stripExtra((current.seoMeta ?? {}) as Record<string, unknown>),
    );
    const intendedSeoMeta = JSON.stringify(
      stripExtra((intended.seoMeta ?? {}) as Record<string, unknown>),
    );
    if (currentSeoMeta !== intendedSeoMeta) return false;

    if (intended.slug && current.slug !== intended.slug) return false;

    const intendedCatIds = ((intended.productCategories as any)?.create || [])
      .map((pc: any) => pc.categoryId)
      .sort();
    const currentCatIds = current.productCategories
      .map((pc) => pc.categoryId)
      .sort();
    if (JSON.stringify(currentCatIds) !== JSON.stringify(intendedCatIds))
      return false;

    const intendedTagIds = ((intended.productTags as any)?.create || [])
      .map((pt: any) => pt.tagId)
      .sort();
    const currentTagIds = current.productTags.map((pt) => pt.tagId).sort();
    if (JSON.stringify(currentTagIds) !== JSON.stringify(intendedTagIds))
      return false;

    return true;
  }

  private async isVariantUnchanged(
    variantId: string,
    intended: Record<string, unknown>,
    productId: string,
    tx?: ImportGroupTx,
  ): Promise<boolean> {
    const current = tx
      ? ((await tx.variantUnchangedRow(variantId)) as any)
      : await this.prisma.productVariant.findFirst({
          where: { id: variantId },
          select: {
            price: true,
            salePrice: true,
            managedStockQuantity: true,
            image: true,
            productId: true,
          },
        });
    if (!current) return false;

    const eq = (a: unknown, b: unknown): boolean => {
      if (a == null && b == null) return true;
      if (a == null || b == null) return false;
      if (typeof a === 'number' && typeof (b as any)?.equals === 'function')
        return (b as any).equals(a);
      if (typeof b === 'number' && typeof (a as any)?.equals === 'function')
        return (a as any).equals(b);
      return a === b;
    };

    if (!eq(Number(current.price ?? 0), intended.price ?? 0)) return false;
    if (
      !eq(
        current.salePrice != null ? Number(current.salePrice) : null,
        intended.salePrice ?? null,
      )
    )
      return false;
    if (
      intended.managedStockQuantity !== undefined &&
      !eq(current.managedStockQuantity, intended.managedStockQuantity)
    )
      return false;
    if (!eq(current.image ?? null, intended.image ?? null)) return false;
    if (current.productId !== productId) return false;

    return true;
  }

  private parseCategories(value?: string): ParsedCategory[] {
    if (!value?.trim()) return [];
    return value
      .split(/[,|]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((part) => {
        const segments = part
          .split('>')
          .map((s) => s.trim())
          .filter(Boolean);
        const name = segments[segments.length - 1] || part;
        return { name, slug: slugify(name), path: part };
      });
  }

  private async resolveCategoriesCached(
    categories: ParsedCategory[],
    summary: ImportSummary,
    categoryCacheByPath: Map<string, string>,
    sortOrderObj: { value: number },
    tx?: ImportGroupTx,
  ): Promise<string[]> {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const cat of categories) {
      const segments = cat.path
        .split('>')
        .map((s) => s.trim())
        .filter(Boolean);
      let parentId: string | null = null;
      const lastId: string | null = null;
      let currentPath = '';

      for (const seg of segments) {
        currentPath = currentPath ? `${currentPath} > ${seg}` : seg;
        const cachedId = categoryCacheByPath.get(currentPath);

        let levelId: string;
        if (cachedId) {
          summary.categoriesReused++;
          levelId = cachedId;
          parentId = cachedId;
        } else {
          const slug = slugify(seg);
          // Fallback: check if category with same slug already exists (handles path-format mismatches)
          const slugMatch = tx
            ? await tx.categoryBySlug(slug, parentId)
            : await this.prisma.category.findFirst({
                where: { slug, parentId: parentId ?? undefined },
                select: { id: true },
              });
          if (slugMatch) {
            summary.categoriesReused++;
            categoryCacheByPath.set(currentPath, slugMatch.id);
            levelId = slugMatch.id;
            parentId = slugMatch.id;
          } else {
            const created = tx
              ? await tx.createCategory({
                  name: seg,
                  slug,
                  parentId,
                  sortOrder: sortOrderObj.value++,
                })
              : await this.prisma.category.create({
                  data: {
                    name: seg,
                    slug,
                    parentId,
                    sortOrder: sortOrderObj.value++,
                    isActive: true,
                  },
                });
            if (!tx || (created as { created?: boolean }).created) {
              summary.categoriesCreated++;
            } else {
              summary.categoriesReused++;
            }
            categoryCacheByPath.set(currentPath, created.id);
            levelId = created.id;
            parentId = created.id;
          }
        }
        if (!seen.has(levelId)) {
          seen.add(levelId);
          ids.push(levelId);
        }
      }
    }
    return ids;
  }

  private async resolveTagsCached(
    tagNames: string[],
    summary: ImportSummary,
    tagCache: Map<string, string>,
    tx?: ImportGroupTx,
  ): Promise<string[]> {
    const ids: string[] = [];
    for (const name of tagNames) {
      const slug = slugify(name);
      const cachedId = tagCache.get(slug);
      if (cachedId) {
        summary.tagsReused++;
        ids.push(cachedId);
      } else {
        const created = tx
          ? await tx.createTag({ name, slug })
          : await this.prisma.tag.create({
              data: { name, slug, productCount: 1 },
            });
        if (!tx || (created as { created?: boolean }).created) {
          summary.tagsCreated++;
        } else {
          summary.tagsReused++;
        }
        tagCache.set(slug, created.id);
        ids.push(created.id);
      }
    }
    return ids;
  }

  private async resolveBrandCached(
    brandName: string,
    brandCache: Map<string, string>,
    tx?: ImportGroupTx,
  ): Promise<string> {
    const slug = slugify(brandName.trim());
    const cachedId = brandCache.get(slug);
    if (cachedId) return cachedId;

    const upserted = tx
      ? await tx.upsertBrand({ name: brandName.trim(), slug })
      : await this.prisma.brand.upsert({
          where: { tenantId_slug: tenantCompound({ slug }) },
          create: {
            name: brandName.trim(),
            slug,
            isActive: true,
          },
          update: {}, // already exists — keep as-is
        });
    brandCache.set(slug, upserted.id);
    return upserted.id;
  }

  private parseBrand(value?: string): string | null {
    if (!value?.trim()) return null;
    const names = value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return names[0] || null;
  }

  private parseTags(value?: string): string[] {
    if (!value?.trim()) return [];
    return value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  private parseImages(value?: string): string[] {
    if (!value?.trim()) return [];
    return value
      .split(/[|,]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  private extractAttributes(data: WooCommerceCsvRow): Array<{
    name: string;
    values: string[];
    visible: boolean;
    global: boolean;
  }> {
    const attrs: Array<{
      name: string;
      values: string[];
      visible: boolean;
      global: boolean;
    }> = [];

    for (let i = 1; i <= 20; i++) {
      const nameKey = `Attribute ${i} name`;
      const valuesKey = `Attribute ${i} value(s)`;
      const visibleKey = `Attribute ${i} visible`;
      const globalKey = `Attribute ${i} global`;

      const name = data[nameKey]?.trim();
      if (!name) continue;

      const values = (data[valuesKey] || '')
        .split(/[,|]/)
        .map((v) => v.trim())
        .filter(Boolean);

      if (values.length === 0) continue;

      attrs.push({
        name,
        values,
        visible: data[visibleKey] === '1',
        global: data[globalKey] === '1' || data[globalKey] === undefined,
      });
    }

    return attrs;
  }

  private extractVariationAttributes(data: WooCommerceCsvRow): Array<{
    name: string;
    values: string[];
    visible: boolean;
    global: boolean;
  }> {
    const attrs: Array<{
      name: string;
      values: string[];
      visible: boolean;
      global: boolean;
    }> = [];

    for (let i = 1; i <= 5; i++) {
      const nameKey = `Attribute ${i} name`;
      const valuesKey = `Attribute ${i} value(s)`;
      const valuesKeyAlt = `Attribute ${i} value`;

      const name = data[nameKey]?.trim();
      const value = (data[valuesKey] || data[valuesKeyAlt])?.trim();

      if (!name || !value) continue;

      const parsed = value
        .split(/[,|]/)
        .map((v) => v.trim())
        .filter(Boolean);

      attrs.push({
        name,
        values: parsed,
        visible: true,
        global: true,
      });
    }

    return attrs;
  }

  private async resolveAttributesCached(
    attrs: Array<{
      name: string;
      values: string[];
      visible: boolean;
      global: boolean;
    }>,
    summary: ImportSummary,
    attributeCache: Map<string, CachedAttribute>,
    tx?: ImportGroupTx,
  ): Promise<ResolvedAttrs[]> {
    const result: ResolvedAttrs[] = [];

    for (const attr of attrs) {
      const cleanName = attr.name.startsWith('pa_')
        ? attr.name.slice(3)
        : attr.name;
      const normalizedName = cleanName
        .replace(/[-_]+/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase())
        .trim();
      const normalizedKey = normalizedName.toLowerCase();

      let cachedAttr = attributeCache.get(normalizedKey);

      if (!cachedAttr) {
        let attribute;
        if (tx) {
          const createdAttr = await tx.createAttribute(normalizedName);
          if (createdAttr.created) summary.attributesImported++;
          attribute = createdAttr;
        } else
          try {
            attribute = await this.prisma.attribute.create({
              data: { name: normalizedName },
              include: { values: true },
            });
            summary.attributesImported++;
          } catch (err) {
            // Concurrent import created it first ((tenantId, name) unique).
            if ((err as { code?: string })?.code !== 'P2002') throw err;
            attribute = await this.prisma.attribute.findFirst({
              where: { name: normalizedName },
              include: { values: true },
            });
            if (!attribute) throw err;
          }

        cachedAttr = {
          id: attribute.id,
          values: new Map(
            attribute.values.map((v) => [v.value.toLowerCase(), v.id]),
          ),
        };
        attributeCache.set(normalizedKey, cachedAttr);
      }

      const resolvedValues: Array<{ id: string; value: string }> = [];

      for (const rawVal of attr.values) {
        const v = rawVal.trim();
        if (!v) continue;
        const valueKey = v.toLowerCase();

        let valId = cachedAttr.values.get(valueKey);

        if (!valId) {
          if (tx) {
            const av = await tx.createAttributeValue({
              value: v,
              sortOrder: cachedAttr.values.size,
              attributeId: cachedAttr.id,
            });
            valId = av.id;
          } else
            try {
              const av = await this.prisma.attributeValue.create({
                data: {
                  value: v,
                  sortOrder: cachedAttr.values.size,
                  attributeId: cachedAttr.id,
                },
              });
              valId = av.id;
            } catch (err) {
              // Concurrent import won the (tenantId, attributeId, value)
              // unique — adopt the winner's row, never fail the import.
              if ((err as { code?: string })?.code !== 'P2002') throw err;
              const winner = await this.prisma.attributeValue.findFirst({
                where: { attributeId: cachedAttr.id, value: v },
                select: { id: true },
              });
              if (!winner) throw err;
              valId = winner.id;
            }
          cachedAttr.values.set(valueKey, valId);
        }

        // A repeated value in the CSV resolves to the same row — push
        // it once, else the variant join create hits its own unique.
        if (!resolvedValues.some((r) => r.id === valId)) {
          resolvedValues.push({ id: valId, value: v });
        }
      }

      if (resolvedValues.length > 0) {
        result.push({ name: normalizedName, values: resolvedValues });
      }
    }

    return result;
  }

  private async generateVariantCombinationsCached(
    productId: string,
    resolvedAttrs: ResolvedAttrs[],
    productSku: string,
    productBasePrice: any,
    tx?: ImportGroupTx,
  ): Promise<void> {
    const valuesArrays = resolvedAttrs.map((a) => a.values);
    const combinations = this.cartesian(valuesArrays);

    for (const combo of combinations) {
      const suffix = combo.map((v) => v.value).join(' / ');
      const varSku = `${productSku}-${suffix
        .replace(/\s+/g, '-')
        .replace(/\//g, '_')
        .toUpperCase()}`;

      if (tx) {
        await tx.createVariant({
          productId,
          sku: varSku,
          price:
            productBasePrice === null || productBasePrice === undefined
              ? undefined
              : Number(productBasePrice),
          managedStockQuantity: 0,
          attributeValueIds: combo.map((v) => v.id),
        });
      } else {
        await this.prisma.productVariant.create({
          data: {
            productId,
            sku: varSku,
            price: productBasePrice ?? undefined,
            managedStockQuantity: 0,
            attributeValues: {
              create: combo.map((v) => ({
                attributeValueId: v.id,
              })),
            },
          },
        });
      }
    }

    if (combinations.length > 0) {
      if (tx) {
        await tx.setProductVariable(productId);
      } else {
        await this.prisma.product.update({
          where: { id: productId },
          data: { type: 'variable' },
        });
      }
    }
  }

  private uniqueSlugCached(base: string, slugSet: Set<string>): string {
    let slug = base;
    let counter = 1;
    while (slugSet.has(slug)) {
      slug = `${base}-${counter}`;
      counter++;
    }
    slugSet.add(slug);
    return slug;
  }

  private buildSeoMeta(data: WooCommerceCsvRow): Record<string, unknown> {
    const meta: Record<string, unknown> = {};

    const backorders = data['Backorders allowed?']?.trim();
    if (backorders) {
      if (backorders === '0') meta.backorders = 'no';
      else if (backorders === '1') meta.backorders = 'yes';
      else if (backorders === 'notify') meta.backorders = 'notify';
      else meta.backorders = backorders;
    }

    const weight = data['Weight (kg)']?.trim();
    if (weight) meta.weight = weight;

    const length = data['Length (cm)']?.trim();
    if (length) meta.length = length;

    const width = data['Width (cm)']?.trim();
    if (width) meta.width = width;

    const height = data['Height (cm)']?.trim();
    if (height) meta.height = height;

    const taxClass = data['Tax class']?.trim();
    if (taxClass) meta.taxClass = taxClass;

    const taxStatus = data['Tax status']?.trim();
    if (taxStatus) meta.taxStatus = taxStatus;

    const visibility = data['Visibility in catalog']?.trim();
    if (visibility) meta.visibility = visibility;

    const purchaseNote = data['Purchase note']?.trim();
    if (purchaseNote) meta.purchaseNote = purchaseNote;

    const salePriceStart = data['Date sale price starts']?.trim();
    if (salePriceStart) meta.salePriceStart = salePriceStart;

    const salePriceEnd = data['Date sale price ends']?.trim();
    if (salePriceEnd) meta.salePriceEnd = salePriceEnd;

    if (data.Categories?.trim()) {
      const parsed = this.parseCategories(data.Categories);
      meta.allCategories = parsed.map((c) => ({
        name: c.name,
        slug: c.slug,
        path: c.path,
      }));
    }

    return meta;
  }

  private parsePrice(val?: string): number | undefined {
    if (!val || val.trim() === '') return undefined;
    const cleaned = val.trim().replace(/[^0-9.-]/g, '');
    const n = parseFloat(cleaned);
    return isNaN(n) ? undefined : n;
  }

  private parseInt(val?: string): number | undefined {
    if (!val || val.trim() === '') return undefined;
    const cleaned = val.trim().replace(/[^0-9-]/g, '');
    const n = parseInt(cleaned, 10);
    return isNaN(n) ? undefined : n;
  }

  private cartesian<T>(arrays: T[][]): T[][] {
    if (arrays.length === 0) return [];
    return arrays.reduce(
      (acc, curr) => acc.flatMap((a) => curr.map((b) => [...a, b])),
      [[]] as T[][],
    );
  }
}
