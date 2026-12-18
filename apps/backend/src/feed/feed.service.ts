import {
  Inject,
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { FeatureFlagsService } from '@ecomate/feature-flags';
import * as zlib from 'zlib';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { GOOGLE_PRODUCT_TAXONOMY } from './data/google-product-taxonomy';
import {
  renderFeedItemsRust,
  type FeedItemInput,
} from '../common/file-compute/file-compute-rs.adapter';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  FeedDrizzleRepository,
  selectFeedWrites,
  type FeedProductFilter,
} from './feed-drizzle.repository';
import {
  FeedRegenerateTokenPresenceDrizzleRepository,
  selectFeedRegenerateTokenPresence,
} from './feed-regenerate-token-presence-drizzle.repository';
import {
  FeedUpdateConfigPresenceDrizzleRepository,
  selectFeedUpdateConfigPresence,
} from './feed-update-config-presence-drizzle.repository';
import {
  FeedCreateConfigPresenceDrizzleRepository,
  selectFeedCreateConfigPresence,
} from './feed-create-config-presence-drizzle.repository';

/** Per-platform product-feed micro add-on keys (packaging slice C).
 * Each key gates feed generation for that platform only (public
 * catalog fetch, preview, config create/activate/token-regenerate).
 * Listing configs/logs stays readable without the key. */
export const FEED_PLATFORM_FEATURES: Record<string, string> = {
  meta: 'feed_meta',
  google: 'feed_google',
  tiktok: 'feed_tiktok',
};

const PLATFORM_NAMESPACES: Record<string, string> = {
  meta: 'http://base.google.com/ns/1.0',
  google: 'http://base.google.com/ns/1.0',
  tiktok: 'http://base.google.com/ns/1.0',
};

@Injectable()
export class FeedService {
  private readonly CHUNK_SIZE = 250;

  /**
   * Only the product columns the feed XML/preview actually reads. The
   * previous `include`-only query loaded every scalar column per chunk —
   * including the heavy JSON/text payloads the feed never touches
   * (customizations, seoMeta, detailRows, descriptionSections, tags) —
   * for every product in the catalogue on every platform fetch.
   */
  private readonly feedProductSelect = {
    id: true,
    name: true,
    slug: true,
    type: true,
    description: true,
    shortDesc: true,
    basePrice: true,
    salePrice: true,
    sku: true,
    images: true,
    availabilityMode: true,
    managedStockQuantity: true,
    reservedStock: true,
    brand: { select: { name: true } },
    productCategories: {
      select: { category: { select: { name: true } } },
      take: 1,
    },
    variants: {
      where: { isActive: true },
      select: {
        id: true,
        sku: true,
        price: true,
        salePrice: true,
        managedStockQuantity: true,
        reservedStock: true,
        image: true,
        images: true,
        attributeValues: {
          select: {
            attributeValue: {
              select: {
                value: true,
                attribute: { select: { name: true } },
              },
            },
          },
        },
      },
    },
  } as const;

  /**
   * Write one chunk honouring stream backpressure. Ignoring the boolean
   * return of gzip.write() lets a slow platform consumer buffer the
   * whole catalogue XML in process memory; awaiting `drain` bounds the
   * in-flight buffer to the stream high-water mark.
   */
  private writeChunk(gzip: zlib.Gzip, chunk: string): Promise<void> {
    if (gzip.write(chunk)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const onDrain = () => { cleanup(); resolve(); };
      const onError = (err: Error) => { cleanup(); reject(err); };
      const cleanup = () => {
        gzip.removeListener('drain', onDrain);
        gzip.removeListener('error', onError);
      };
      gzip.once('drain', onDrain);
      gzip.once('error', onError);
    });
  }

  private readonly drizzleReads?: FeedDrizzleRepository;
  private readonly drizzleRegenerateTokenPresence?: FeedRegenerateTokenPresenceDrizzleRepository;
  private readonly drizzleUpdateConfigPresence?: FeedUpdateConfigPresenceDrizzleRepository;
  private readonly drizzleCreateConfigPresence?: FeedCreateConfigPresenceDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
    private readonly featureFlags: FeatureFlagsService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new FeedDrizzleRepository(database)
      : undefined;
    this.drizzleRegenerateTokenPresence = database
      ? new FeedRegenerateTokenPresenceDrizzleRepository(database)
      : undefined;
    this.drizzleUpdateConfigPresence = database
      ? new FeedUpdateConfigPresenceDrizzleRepository(database)
      : undefined;
    this.drizzleCreateConfigPresence = database
      ? new FeedCreateConfigPresenceDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path selection (packet13e, tags pattern): 'feed.reads' via
   * closure flags only, fail-to-Prisma otherwise; enabled-but-unwired
   * throws, Drizzle errors surface. tenantHint is the tenantId from
   * the validated feed config row (generateFeed's public token path,
   * where validateToken itself stays Prisma pinned — see repository
   * header); without a hint the request tenant context is required,
   * but only once Drizzle is selected. Registry entry + env
   * companions land in the integration packet; defaults off.
   */
  private drizzleRead(tenantHint?: string): {
    repository: FeedDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId ?? tenantHint;
    if (!this.flags?.isClosureEnabled('feed.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "feed.reads" is enabled but DatabaseService ' +
          'is not wired into FeedModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return {
      repository: this.drizzleReads,
      tenantId: tenantHint ?? requireTenantId(),
    };
  }

  private assertFeedFeature(platform: string): void {
    const feature = FEED_PLATFORM_FEATURES[platform];
    if (!feature || !this.featureFlags.canUse(feature)) {
      throw new ForbiddenException(
        `Feature is not included in the current plan (${feature ?? platform})`,
      );
    }
  }

  private escapeXml(str: string): string {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  private async getStoreName(tenantHint?: string): Promise<string> {
    const drizzle = this.drizzleRead(tenantHint);
    if (drizzle) {
      return (
        (await drizzle.repository.settingValue(drizzle.tenantId, 'store_name')) ||
        ''
      );
    }
    const s = await this.prisma.systemSetting.findFirst({
      where: { key: 'store_name' },
    });
    return s?.value || '';
  }

  private stripHtml(str?: string, maxLen?: number): string {
    if (!str) return '';
    let clean = str
      .replace(/<[^>]*>/g, '')
      .replace(/\\n|\\r|\\t/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (maxLen && clean.length > maxLen) {
      clean = clean.slice(0, maxLen - 1) + '…';
    }
    return clean;
  }

  private toAbsoluteUrl(url: string | null | undefined): string {
    if (!url) return '';
    if (url.startsWith('http://') || url.startsWith('https://')) return url;
    const base = (process.env.STOREFRONT_URL || '').replace(/\/$/, '');
    return base ? `${base}${url}` : url;
  }

  private getImages(product: any, variant?: any): { primary: string; additional: string[] } {
    const productImages = (product.images as string[]) || [];
    const variantImages = variant ? (variant.images as string[]) || [] : [];
    const all = variant ? [...variantImages, ...productImages] : productImages;
    const unique = [...new Set(all.filter(Boolean))];
    const withVarImage = variant?.image && !unique.includes(variant.image)
      ? [variant.image, ...unique]
      : unique;
    const absolute = withVarImage.map((u) => this.toAbsoluteUrl(u));
    return { primary: absolute[0] || '', additional: absolute.slice(1) };
  }

  async validateToken(
    token: string,
    platform: string,
  ): Promise<{ config: any; tenantId: string }> {
    const config = await this.prisma.productFeedConfig.findFirst({
      where: { secureToken: token, platform, isActive: true },
    });
    if (!config) throw new NotFoundException('Feed not found');

    const planEnabled = await this.featureFlags.canUse('admin_product_feeds');
    if (!planEnabled) throw new ForbiddenException('Feature is not included in the current plan');
    this.assertFeedFeature(platform);

    return { config, tenantId: config.tenantId };
  }

  async generateFeed(
    token: string,
    platform: string,
    reply: any,
    ipAddress: string,
    userAgent: string,
  ) {
    const { config, tenantId } = await this.validateToken(token, platform);
    const startTime = Date.now();

    // Independent reads: store name and the (possibly stock-scanning)
    // product filter do not depend on each other.
    const [storeName, resolved] = await Promise.all([
      this.getStoreName(tenantId),
      this.buildProductFilter(config, tenantId),
    ]);
    const filter = resolved.where;
    const ns = PLATFORM_NAMESPACES[platform] || PLATFORM_NAMESPACES.meta;

    const res = reply.raw || reply;
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Cache-Control', 'public, max-age=3600');

    const gzip = zlib.createGzip();
    gzip.pipe(res);

    let productCount = 0;

    try {
      await this.writeChunk(
        gzip,
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
          `<rss xmlns:g="${this.escapeXml(ns)}" version="2.0">\n` +
          `  <channel>\n` +
          `    <title>Product Catalog — ${this.escapeXml(platform)}</title>\n` +
          `    <link>${process.env.STOREFRONT_URL || 'https://yourstore.com'}</link>\n` +
          `    <description>Auto-generated product catalog feed for ${this.escapeXml(platform)}</description>\n`,
      );

      let lastId: string | undefined;
      const chunkSize = this.CHUNK_SIZE;

      while (true) {
        const queryOpts: any = {
          take: chunkSize,
          orderBy: { id: 'asc' as const },
          where: filter,
          select: this.feedProductSelect,
        };

        if (lastId) {
          queryOpts.skip = 1;
          queryOpts.cursor = { id: lastId };
        }

        const products = (
          resolved.drizzle
            ? await resolved.drizzle.repository.productChunk(
                resolved.drizzle.tenantId,
                resolved.feedFilter,
                chunkSize,
                lastId,
              )
            : await this.prisma.product.findMany(queryOpts)
        ) as any[];

        await this.enrichProductsWithStock(products, tenantId);

        if (products.length === 0) break;

        // Collect the chunk's items first, then render the whole
        // chunk in one call: Rust behind FILE_COMPUTE_RUST=1
        // (stripHtml+escapeXml+mapToItemXml off the event loop,
        // byte-identical XML), TS mapToItemXml otherwise.
        const chunkItems: FeedItemInput[] = [];
        for (const product of products) {
          const hasVariants =
            product.type === 'variable' && product.variants.length > 0;
          const descriptionRaw =
            product.shortDesc || product.description || '';
          const productType = product.productCategories?.[0]?.category?.name;
          const customLabels = this.computeCustomLabels(product);
          const brand = product.brand?.name || storeName || 'Store Brand';

          if (hasVariants) {
            for (const variant of product.variants) {
              const img = this.getImages(product, variant);
              const attr = this.getVariantAttributes(variant);
              chunkItems.push({
                id: variant.sku || `${product.sku}-${variant.id}`,
                titleRaw: `${product.name} - ${variant.sku}`,
                descriptionRaw,
                link: `${process.env.STOREFRONT_URL || 'https://yourstore.com'}/products/${product.slug}?variant=${variant.id}`,
                imageLink: img.primary,
                additionalImageLinks: img.additional,
                availability:
                  variant._availableStock === null || variant._availableStock > 0
                    ? 'in stock'
                    : 'out of stock',
                price: variant.price || product.basePrice,
                salePrice: variant.salePrice || product.salePrice,
                brand,
                productType,
                googleProductCategory: config.googleProductCategory,
                color: attr.color,
                size: attr.size,
                gender: attr.gender,
                material: attr.material,
                pattern: attr.pattern,
                customLabels,
                itemGroupId: product.id,
              });
              productCount++;
            }
          } else {
            const img = this.getImages(product);
            chunkItems.push({
              id: product.sku || product.id,
              titleRaw: product.name,
              descriptionRaw,
              link: `${process.env.STOREFRONT_URL || 'https://yourstore.com'}/products/${product.slug}`,
              imageLink: img.primary,
              additionalImageLinks: img.additional,
              availability:
                product._availableStock === null || product._availableStock > 0
                  ? 'in stock'
                  : 'out of stock',
              price: product.basePrice,
              salePrice: product.salePrice,
              brand,
              productType,
              googleProductCategory: config.googleProductCategory,
              customLabels,
              itemGroupId: undefined,
            });
            productCount++;
          }
        }

        const rustXml = await renderFeedItemsRust(chunkItems);
        if (rustXml !== null) {
          await this.writeChunk(gzip, rustXml);
        } else {
          // JS fallback: stripHtml per product (cached by raw text
          // within the chunk), mapToItemXml per item — the exact
          // pre-slice rendering, one write per chunk.
          const strippedDesc = new Map<string, string>();
          let xml = '';
          for (const item of chunkItems) {
            let description = strippedDesc.get(item.descriptionRaw);
            if (description === undefined) {
              description = this.stripHtml(item.descriptionRaw, 5000);
              strippedDesc.set(item.descriptionRaw, description);
            }
            xml += this.mapToItemXml(
              {
                ...item,
                title: this.stripHtml(item.titleRaw, 150),
                description,
              },
              platform,
            );
          }
          await this.writeChunk(gzip, xml);
        }

        lastId = products[products.length - 1].id;
      }

      await this.writeChunk(gzip, `  </channel>\n</rss>`);
      gzip.end();
    } catch (err) {
      gzip.destroy(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }

    const durationMs = Date.now() - startTime;
    await Promise.all([
      this.logAccess(tenantId, platform, durationMs, ipAddress, userAgent),
      (async () => {
        if (!(await this.prisma.isRestoreWriteBlocked())) {
          const drizzle = selectFeedWrites(
            this.flags,
            this.drizzleReads,
            tenantId,
          );
          if (drizzle) {
            await drizzle.repository.touchLastFetchedWrite(
              drizzle.tenantId,
              config.id,
            );
          } else {
            await this.prisma.productFeedConfig.update({
              where: { id: config.id },
              data: { lastFetchedAt: new Date() },
            });
          }
        }
      })(),
    ]);
  }

  private async enrichProductsWithStock(
    products: any[],
    tenantHint?: string,
  ): Promise<void> {
    if (products.length === 0) return;

    // Physical rows are read ONLY for INVENTORY_CONTROLLED products —
    // every other mode derives availability from managed columns already
    // on the product/variant rows. Previously every chunk paid a
    // physical-inventory query (one row per warehouse/bin) even for a
    // catalogue with no IC products at all. Sums are aggregated in the
    // database (groupBy) instead of shipping every warehouse row.
    const variantIds = new Set<string>();
    const productIds = new Set<string>();
    for (const p of products) {
      if (p.availabilityMode !== 'INVENTORY_CONTROLLED') continue;
      if (p.type === 'variable' && p.variants?.length) {
        for (const v of p.variants) variantIds.add(v.id);
      } else {
        productIds.add(p.id);
      }
    }

    const invByProduct = new Map<string, { qty: number; reserved: number }>();
    const invByVariant = new Map<string, { qty: number; reserved: number }>();
    if (productIds.size > 0 || variantIds.size > 0) {
      const or: any[] = [];
      if (productIds.size > 0) {
        or.push({ productId: { in: Array.from(productIds) }, variantId: null });
      }
      if (variantIds.size > 0) {
        or.push({ variantId: { in: Array.from(variantIds) } });
      }
      const drizzle = this.drizzleRead(tenantHint);
      const grouped = drizzle
        ? (
            await drizzle.repository.physicalSums(
              drizzle.tenantId,
              Array.from(productIds),
              Array.from(variantIds),
            )
          ).map((row) => ({
            productId: row.productId,
            variantId: row.variantId,
            _sum: { quantity: row.qty, reservedQuantity: row.reserved },
          }))
        : await this.prisma.physicalInventory.groupBy({
            by: ['productId', 'variantId'],
            where: { OR: or },
            _sum: { quantity: true, reservedQuantity: true },
          });
      for (const row of grouped) {
        const entry = {
          qty: row._sum.quantity ?? 0,
          reserved: row._sum.reservedQuantity ?? 0,
        };
        if (row.variantId) invByVariant.set(row.variantId, entry);
        else invByProduct.set(row.productId, entry);
      }
    }

    for (const p of products) {
      const phys = invByProduct.get(p.id);
      // Product-level availability mirrors products.service's aggregation:
      // a VARIABLE product's stock lives on its variants, so the product
      // total is the sum of the per-variant available figures — never the
      // variantId-null rows alone (physical) and never the parent's
      // reservedStock (managed). The feed query loads active variants only,
      // so summing p.variants is already the active-only aggregation.
      const variantPhysicalAvailable = (p.variants ?? []).reduce(
        (sum: number, v: any) => {
          const vp = invByVariant.get(v.id);
          return sum + ((vp?.qty ?? 0) - (vp?.reserved ?? 0));
        },
        0,
      );
      const variantManagedAvailable = (p.variants ?? []).reduce(
        (sum: number, v: any) =>
          sum + ((v.managedStockQuantity ?? 0) - (v.reservedStock ?? 0)),
        0,
      );

      p._availableStock =
        p.availabilityMode === 'ALWAYS_IN_STOCK'
          ? null
          : p.availabilityMode === 'ALWAYS_OUT_OF_STOCK'
            ? 0
            : p.availabilityMode === 'INVENTORY_CONTROLLED'
              ? p.type === 'variable'
                ? variantPhysicalAvailable
                : (phys?.qty ?? 0) - (phys?.reserved ?? 0)
              : // MANAGED_STOCK (default)
                p.type === 'variable'
                ? variantManagedAvailable
                : (p.managedStockQuantity ?? 0) - (p.reservedStock ?? 0);

      if (p.variants) {
        for (const v of p.variants) {
          const vPhys = invByVariant.get(v.id);
          v._availableStock =
            p.availabilityMode === 'ALWAYS_IN_STOCK'
              ? null
              : p.availabilityMode === 'ALWAYS_OUT_OF_STOCK'
                ? 0
                : p.availabilityMode === 'INVENTORY_CONTROLLED'
                  ? (vPhys?.qty ?? 0) - (vPhys?.reserved ?? 0)
                  : // MANAGED_STOCK
                    (v.managedStockQuantity ?? 0) - (v.reservedStock ?? 0);
        }
      }
    }
  }

  /**
   * Product ids with genuinely sellable stock, per each product's own
   * availabilityMode (owner rule): MANAGED_STOCK counts managed AVAILABLE
   * (quantity − reserved), INVENTORY_CONTROLLED counts physical AVAILABLE
   * across warehouses, ALWAYS_IN_STOCK always qualifies,
   * ALWAYS_OUT_OF_STOCK never does. Availability is a cross-field
   * computation (quantity − reserved), which Prisma's where API cannot
   * express — hence the id set via raw SQL, same approach as
   * products.service's hasStock filter.
   */
  private async findInStockProductIds(): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT p.id
      FROM "Product" p
      WHERE p."availabilityMode" = 'ALWAYS_IN_STOCK'
         OR (p."availabilityMode" = 'MANAGED_STOCK' AND p.type <> 'variable'
             AND p."stock" - p."reservedStock" > 0)
         OR (p."availabilityMode" = 'MANAGED_STOCK' AND p.type = 'variable'
             AND EXISTS (SELECT 1 FROM "ProductVariant" v
                         WHERE v."productId" = p.id AND v."isActive" = true
                           AND v."stock" - v."reservedStock" > 0))
         OR (p."availabilityMode" = 'INVENTORY_CONTROLLED' AND p.type <> 'variable'
             AND EXISTS (SELECT 1 FROM "PhysicalInventory" pi
                         WHERE pi."productId" = p.id AND pi."variantId" IS NULL
                           AND pi."quantity" - pi."reservedQuantity" > 0))
         OR (p."availabilityMode" = 'INVENTORY_CONTROLLED' AND p.type = 'variable'
             AND EXISTS (SELECT 1 FROM "PhysicalInventory" pi
                         JOIN "ProductVariant" v ON v.id = pi."variantId"
                         WHERE pi."productId" = p.id AND v."isActive" = true
                           AND pi."quantity" - pi."reservedQuantity" > 0))
    `;
    return rows.map((r) => r.id);
  }

  private async buildProductFilter(
    config: any,
    tenantHint?: string,
  ): Promise<{
    where: any;
    feedFilter: FeedProductFilter;
    drizzle: ReturnType<FeedService['drizzleRead']>;
  }> {
    const drizzle = this.drizzleRead(tenantHint);
    const filter: any = { isActive: true };
    const feedFilter: FeedProductFilter = { ids: null, minPrice: null };

    if (config.excludeOutOfStock) {
      // Mode-aware: previously this filter had NO INVENTORY_CONTROLLED
      // branch at all, so every IC product vanished from feeds that
      // excluded out-of-stock items, however much physical stock it had.
      const ids = drizzle
        ? await drizzle.repository.inStockProductIds(drizzle.tenantId)
        : await this.findInStockProductIds();
      filter.id = { in: ids };
      feedFilter.ids = ids;
    }

    if (config.minPriceFilter) {
      filter.basePrice = { gte: config.minPriceFilter };
      feedFilter.minPrice = String(config.minPriceFilter);
    }

    return { where: filter, feedFilter, drizzle };
  }

  private computeCustomLabels(product: any): string[] {
    const labels = ['', '', '', '', ''];
    const cat = product.productCategories?.[0]?.category?.name || '';
    const isSale = !!product.salePrice;
    const hasBrand = !!product.brand?.name;

    labels[0] = cat;
    labels[1] = hasBrand ? product.brand.name : 'No Brand';
    labels[2] = isSale ? 'Sale' : 'Full Price';
    labels[3] =
      product._availableStock === null || (product._availableStock ?? 0) > 20
        ? 'In Stock'
        : (product._availableStock ?? 0) > 0
          ? 'Low Stock'
          : 'Out of Stock';

    if (isSale && product.basePrice && Number(product.basePrice) > 0) {
      const disc = Math.round(
        (1 - Number(product.salePrice) / Number(product.basePrice)) * 100,
      );
      labels[4] =
        disc >= 50 ? '50%+ Off' : disc >= 20 ? '20-49% Off' : 'Under 20% Off';
    }

    return labels;
  }

  private getVariantAttributes(variant: any): {
    color?: string;
    size?: string;
    gender?: string;
    material?: string;
    pattern?: string;
  } {
    const attrs = variant.attributeValues || [];
    const result: {
      color?: string;
      size?: string;
      gender?: string;
      material?: string;
      pattern?: string;
    } = {};
    for (const av of attrs) {
      const name = av.attributeValue?.attribute?.name?.toLowerCase();
      const value = av.attributeValue?.value;
      if (!name || !value) continue;
      if (name === 'color') result.color = value;
      if (name === 'size') result.size = value;
      if (name === 'gender') result.gender = value;
      if (name === 'material') result.material = value;
      if (name === 'pattern') result.pattern = value;
    }
    return result;
  }

  private mapToItemXml(p: any, platform: string): string {
    const e = (s: any) => this.escapeXml(String(s ?? ''));

    let xml =
      `    <item>\n` +
      `      <g:id>${e(p.id)}</g:id>\n` +
      `      <g:title>${e(p.title)}</g:title>\n` +
      `      <g:description>${e(p.description)}</g:description>\n` +
      `      <g:link>${e(p.link)}</g:link>\n` +
      `      <g:image_link>${e(p.imageLink)}</g:image_link>\n`;

    if (p.additionalImageLinks?.length) {
      for (const url of p.additionalImageLinks) {
        xml += `      <g:additional_image_link>${e(url)}</g:additional_image_link>\n`;
      }
    }

    xml +=
      `      <g:availability>${p.availability}</g:availability>\n` +
      `      <g:price>${e(p.price)} BDT</g:price>\n`;

    if (p.salePrice) {
      xml += `      <g:sale_price>${e(p.salePrice)} BDT</g:sale_price>\n`;
    }

    if (p.googleProductCategory) {
      xml += `      <g:google_product_category>${e(p.googleProductCategory)}</g:google_product_category>\n`;
    }

    if (p.productType) {
      xml += `      <g:product_type>${e(p.productType)}</g:product_type>\n`;
    }

    xml += `      <g:brand>${e(p.brand)}</g:brand>\n`;

    if (p.color) {
      xml += `      <g:color>${e(p.color)}</g:color>\n`;
    }

    if (p.size) {
      xml += `      <g:size>${e(p.size)}</g:size>\n`;
    }

    if (p.gender) {
      xml += `      <g:gender>${e(p.gender)}</g:gender>\n`;
    }

    if (p.material) {
      xml += `      <g:material>${e(p.material)}</g:material>\n`;
    }

    if (p.pattern) {
      xml += `      <g:pattern>${e(p.pattern)}</g:pattern>\n`;
    }

    xml += `      <g:condition>new</g:condition>\n`;

    if (p.customLabels) {
      for (let i = 0; i < Math.min(p.customLabels.length, 5); i++) {
        if (p.customLabels[i]) {
          xml += `      <g:custom_label_${i}>${e(p.customLabels[i])}</g:custom_label_${i}>\n`;
        }
      }
    }

    if (p.itemGroupId) {
      xml += `      <g:item_group_id>${e(p.itemGroupId)}</g:item_group_id>\n`;
    }

    xml += `    </item>\n`;
    return xml;
  }

  private async logAccess(
    tenantId: string,
    platform: string,
    durationMs: number,
    ipAddress: string,
    userAgent: string,
  ) {
    if (await this.prisma.isRestoreWriteBlocked()) return;

    const drizzle = selectFeedWrites(this.flags, this.drizzleReads, tenantId);
    if (drizzle) {
      await drizzle.repository
        .createLogWrite(drizzle.tenantId, platform, ipAddress, userAgent, durationMs)
        .catch(() => {});
      return;
    }
    await this.prisma.productFeedLog
      .create({
        data: {
          tenantId,
          platform,
          ipAddress,
          userAgent,
          statusCode: 200,
          durationMs,
        },
      })
      .catch(() => {});
  }

  // -- Admin methods --

  async previewFeed(id: string): Promise<{
    platform: string;
    googleProductCategory: string | null;
    totalProducts: number;
    totalItems: number;
    items: any[];
  }> {
    const drizzle = this.drizzleRead();
    const config = drizzle
      ? await drizzle.repository.configById(drizzle.tenantId, id)
      : await this.prisma.productFeedConfig.findFirst({
          where: { id },
        });
    if (!config) throw new NotFoundException('Feed config not found');
    this.assertFeedFeature(config.platform);

    const [storeName, resolved] = await Promise.all([
      this.getStoreName(),
      this.buildProductFilter(config),
    ]);
    const filter = resolved.where;
    const [totalProducts, products] = await Promise.all([
      resolved.drizzle
        ? resolved.drizzle.repository.countProducts(
            resolved.drizzle.tenantId,
            resolved.feedFilter,
          )
        : this.prisma.product.count({ where: filter }),
      (resolved.drizzle
        ? resolved.drizzle.repository.productChunk(
            resolved.drizzle.tenantId,
            resolved.feedFilter,
            5,
          )
        : this.prisma.product.findMany({
            take: 5,
            orderBy: { id: 'asc' },
            where: filter,
            select: this.feedProductSelect,
          })) as Promise<any[]>,
    ]);

    await this.enrichProductsWithStock(products);

    const items: any[] = [];
    for (const product of products) {
      const hasVariants = product.type === 'variable' && product.variants.length > 0;

      if (hasVariants) {
        for (const variant of product.variants) {
          const img = this.getImages(product, variant);
          const attr = this.getVariantAttributes(variant);
          const productType = product.productCategories?.[0]?.category?.name;
          items.push({
            id: variant.sku || `${product.sku}-${variant.id}`,
            title: this.stripHtml(`${product.name} - ${variant.sku}`, 150),
            description: this.stripHtml(product.shortDesc || product.description || '', 5000),
            link: `${process.env.STOREFRONT_URL || 'https://yourstore.com'}/products/${product.slug}?variant=${variant.id}`,
            imageLink: img.primary,
            additionalImages: img.additional.length,
            availability: variant._availableStock === null || variant._availableStock > 0 ? 'in stock' : 'out of stock',
            price: Number(variant.price || product.basePrice),
            salePrice: variant.salePrice ? Number(variant.salePrice) : null,
            brand: product.brand?.name || storeName || 'Store Brand',
            productType,
            color: attr.color, size: attr.size,
            gender: attr.gender, material: attr.material, pattern: attr.pattern,
          });
        }
      } else {
        const img = this.getImages(product);
        const productType = product.productCategories?.[0]?.category?.name;
        items.push({
          id: product.sku || product.id,
          title: this.stripHtml(product.name, 150),
          description: this.stripHtml(product.shortDesc || product.description || '', 5000),
          link: `${process.env.STOREFRONT_URL || 'https://yourstore.com'}/products/${product.slug}`,
          imageLink: img.primary,
          additionalImages: img.additional.length,
          availability: product._availableStock === null || product._availableStock > 0 ? 'in stock' : 'out of stock',
          price: Number(product.basePrice),
          salePrice: product.salePrice ? Number(product.salePrice) : null,
          brand: product.brand?.name || storeName || 'Store Brand',
          productType,
        });
      }
    }

    return {
      platform: config.platform,
      googleProductCategory: config.googleProductCategory,
      totalProducts,
      totalItems: items.length,
      items,
    };
  }

  async listConfigs() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.listConfigs(drizzle.tenantId);
    }
    // Packet50-G shadow (OFF): pure list/log reads only, hashed
    // diffs (config token never logged); config writes, token
    // regeneration and generation touch/log writes excluded.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaRead = () =>
      this.prisma.productFeedConfig.findMany({
        orderBy: { platform: 'asc' },
      });
    return (
      shadowReadOrNull(
        this.shadow,
        'feed.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.listConfigs(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  async createConfig(dto: any) {
    this.assertFeedFeature(dto.platform);
    // Packet56-C 'feed.create-config-presence' (flag OFF):
    // duplicate probe only — id/platform + hasSecureToken
    // presence boolean in SQL, stored secureToken never
    // selected. Feature assert above stays first; token
    // generation + Prisma create leg below unchanged.
    // Flag OFF / context-less = exact pre-packet findFirst.
    const presence = selectFeedCreateConfigPresence(
      this.drizzleCreateConfigPresence,
      this.flags,
    );
    // Packet57-G shadow (OFF): presence-only dual-read
    // compare (Prisma leg projected to id/platform/
    // hasSecureToken; stored token never compared); the
    // config create write is never dual-executed.
    const prismaLeg = async () => {
      const row = await this.prisma.productFeedConfig.findFirst({
        where: { platform: dto.platform },
      });
      return row
        ? {
            id: row.id,
            platform: row.platform,
            hasSecureToken: Boolean(row.secureToken),
          }
        : null;
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleCreateConfigPresence;
    const existing = presence
      ? await presence.repository.findConfigExistenceByPlatform(
          presence.tenantId,
          dto.platform,
        )
      : ((await shadowReadOrNull(
          this.shadow,
          'feed.create-config-presence',
          tenantId,
          prismaLeg,
          repo && tenantId
            ? () => repo.findConfigExistenceByPlatform(tenantId, dto.platform)
            : null,
        )) ?? (await prismaLeg()));
    if (existing)
      throw new BadRequestException(
        `Feed config for ${dto.platform} already exists`,
      );

    const token = crypto.randomBytes(32).toString('hex');
    return this.prisma.productFeedConfig.create({
      data: {
        tenantId: 'default',
        platform: dto.platform,
        secureToken: token,
        excludeOutOfStock: dto.excludeOutOfStock ?? false,
        minPriceFilter: dto.minPriceFilter,
        googleProductCategory: dto.googleProductCategory,
      },
    });
  }

  async updateConfig(id: string, dto: any) {
    const allowed: any = {};
    if (dto.isActive !== undefined) allowed.isActive = dto.isActive;
    if (dto.excludeOutOfStock !== undefined) allowed.excludeOutOfStock = dto.excludeOutOfStock;
    if (dto.minPriceFilter !== undefined) allowed.minPriceFilter = dto.minPriceFilter;
    if (dto.googleProductCategory !== undefined) allowed.googleProductCategory = dto.googleProductCategory;
    const drizzle = selectFeedWrites(this.flags, this.drizzleReads);
    if (drizzle) {
      return drizzle.repository.updateConfigWrite(
        drizzle.tenantId,
        id,
        allowed,
        dto.isActive === true
          ? (platform) => this.assertFeedFeature(platform)
          : undefined,
      );
    }
    // Activating a feed is generation enablement; deactivating and
    // plain setting edits stay allowed without the platform micro.
    if (dto.isActive === true) {
      // Packet55-C 'feed.update-config-presence' (flag OFF):
      // activation gate only — id/platform + hasSecureToken
      // presence boolean in SQL, stored secureToken never
      // selected. feed.writes above keeps precedence; the
      // Prisma update leg below is unchanged; missing row
      // falls through to it exactly as the Prisma gate did.
      // Flag OFF / context-less = exact pre-packet findFirst.
      const presence = selectFeedUpdateConfigPresence(
        this.drizzleUpdateConfigPresence,
        this.flags,
      );
      // Packet56-G shadow (OFF): presence-only dual-read
      // compare (Prisma leg projected to id/platform/
      // hasSecureToken; stored token never compared); the
      // config update write is never dual-executed.
      const prismaLeg = async () => {
        const row = await this.prisma.productFeedConfig.findFirst({
          where: { id },
        });
        return row
          ? {
              id: row.id,
              platform: row.platform,
              hasSecureToken: Boolean(row.secureToken),
            }
          : null;
      };
      const tenantId = getTenantContext()?.tenantId;
      const repo = this.drizzleUpdateConfigPresence;
      const config = presence
        ? await presence.repository.findConfigExistence(presence.tenantId, id)
        : ((await shadowReadOrNull(
            this.shadow,
            'feed.update-config-presence',
            tenantId,
            prismaLeg,
            repo && tenantId
              ? () => repo.findConfigExistence(tenantId, id)
              : null,
          )) ?? (await prismaLeg()));
      if (config) this.assertFeedFeature(config.platform);
    }
    return this.prisma.productFeedConfig.update({
      where: { id },
      data: allowed,
    });
  }

  async regenerateToken(id: string) {
    // Packet54-C 'feed.regenerate-token-presence' (flag OFF):
    // existence gate only — id/platform + hasSecureToken
    // presence boolean in SQL, stored secureToken never
    // selected. Token generation + update stay Prisma
    // write-only; missing row falls through to the update
    // leg exactly as the Prisma gate did. Flag OFF /
    // context-less = exact pre-packet Prisma findFirst.
    const presence = selectFeedRegenerateTokenPresence(
      this.drizzleRegenerateTokenPresence,
      this.flags,
    );
    // Packet56-G shadow (OFF): presence-only dual-read
    // compare (Prisma leg projected to id/platform/
    // hasSecureToken; stored token never compared); token
    // generation + update write are never dual-executed.
    const prismaLeg = async () => {
      const row = await this.prisma.productFeedConfig.findFirst({
        where: { id },
      });
      return row
        ? {
            id: row.id,
            platform: row.platform,
            hasSecureToken: Boolean(row.secureToken),
          }
        : null;
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleRegenerateTokenPresence;
    const config = presence
      ? await presence.repository.findConfigExistence(presence.tenantId, id)
      : ((await shadowReadOrNull(
          this.shadow,
          'feed.regenerate-token-presence',
          tenantId,
          prismaLeg,
          repo && tenantId
            ? () => repo.findConfigExistence(tenantId, id)
            : null,
        )) ?? (await prismaLeg()));
    if (config) this.assertFeedFeature(config.platform);
    const token = crypto.randomBytes(32).toString('hex');
    return this.prisma.productFeedConfig.update({
      where: { id },
      data: { secureToken: token },
    });
  }

  async getLogs(platform?: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.logs(drizzle.tenantId, platform);
    }
    const where: any = {};
    if (platform) where.platform = platform;
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaRead = () =>
      this.prisma.productFeedLog.findMany({
        where,
        orderBy: { fetchedAt: 'desc' },
        take: 100,
      });
    return (
      shadowReadOrNull(
        this.shadow,
        'feed.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.logs(tenantId, platform) : null,
      ) ?? prismaRead()
    );
  }

  async getTaxonomy(): Promise<{ id: number; path: string }[]> {
    return GOOGLE_PRODUCT_TAXONOMY;
  }
}
