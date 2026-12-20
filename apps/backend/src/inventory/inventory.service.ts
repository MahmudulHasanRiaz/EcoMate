import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { StockService } from '../stock/stock.service';
// Value import: Nest needs the runtime token for DI. Acyclic: the
// stock-status module never imports the inventory module.
import { StockStatusSyncService } from '../stores/sync/stock-status-sync.service';
import { StockRouterService } from '../stock/stock-router.service';
import { CostingLotService, CostingLotShortfallError } from '../stock/costing-lot.service';
import { CacheService } from '../cache/cache.service';
import { ManagedStockLedgerService } from './managed-stock-ledger.service';
import {
  Prisma,
  ManagedStockMovementType,
  MovementDirection,
  ReferenceEntity,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { ValuationQueryDto, StockTransferDto } from './dto/valuation.dto';
import { LedgerQueryDto } from './dto/ledger-query.dto';
import { Inject } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { InventoryDrizzleRepository } from './inventory-drizzle.repository';
import { InventoryWriteDrizzleRepository } from './inventory-write-drizzle.repository';
import { StockCostingShortfallError } from '../stock/stock-write-drizzle.repository';
import { TenantEventsService } from '../realtime/tenant-events.service';
import { publishTenantTopics } from '../realtime/publish-tenant-topic';

/**
 * Shape the product lookup needs: identity + the two stock figures it can fall
 * back to. Deliberately narrow — the old `GET /products` search pulled images,
 * pricing and every relation, then threw most of it away.
 */
const PRODUCT_LOOKUP_SELECT = {
  id: true,
  name: true,
  sku: true,
  type: true,
  images: true,
  availabilityMode: true,
  managedStockQuantity: true,
  reservedStock: true,
  variants: {
    where: { isActive: { not: false } },
    orderBy: [{ sortOrder: 'asc' as const }, { sku: 'asc' as const }],
    select: {
      id: true,
      sku: true,
      managedStockQuantity: true,
      reservedStock: true,
      attributeValues: {
        include: { attributeValue: { select: { value: true } } },
      },
    },
  },
} satisfies Prisma.ProductSelect;

type ProductLookupRow = Prisma.ProductGetPayload<{
  select: typeof PRODUCT_LOOKUP_SELECT;
}>;

@Injectable()
export class InventoryService {
  /** Hard ceiling on lookup rows — a combobox never needs more than this. */
  private static readonly LOOKUP_MAX_PER_PAGE = 50;
  /** WS-first (ADR-010): inventory + dashboard invalidation after commit. */
  private publishInventory(action: string, id?: string): void {
    publishTenantTopics(this.tenantEvents, ['inventory', 'dashboard'], {
      action,
      id,
    });
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly stockService: StockService,
    private readonly stockRouter: StockRouterService,
    private readonly costingLotService: CostingLotService,
    private readonly managedStockLedgerService: ManagedStockLedgerService,
    private readonly cache: CacheService,
    // P5 §8.4: post-commit stock-change notification. @Optional so unit
    // specs constructing InventoryService manually keep working; every call
    // is guarded and non-propagating (R-2).
    @Optional() private readonly stockStatus?: StockStatusSyncService,
    // packet15-G dual-path reads ('inventory.reads', default OFF).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional() @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
    // WS-first topic publisher (ADR-010). Optional so unit constructions
    // without RealtimeModule keep working; publish is fail-closed.
    @Optional() private readonly tenantEvents?: TenantEventsService,
  ) {
    this.drizzleReads = database
      ? new InventoryDrizzleRepository(database)
      : undefined;
    this.drizzleWrites = database
      ? new InventoryWriteDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleReads?: InventoryDrizzleRepository;
  private readonly drizzleWrites?: InventoryWriteDrizzleRepository;

  private drizzleRead(): { repository: InventoryDrizzleRepository; tenantId: string } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('inventory.reads', tenantId)) return null;
    if (!this.drizzleReads)
      throw new Error(
        'Closure "inventory.reads" is enabled but DatabaseService is not wired; ' +
          'refusing to silently fall back to Prisma',
      );
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }


  /**
   * Dual-path write selection (packet20h): 'inventory.writes'
   * (registry/env companions in parent integration; cast until
   * then, default OFF = Prisma). Covers ONLY
   * rejectTransferRequest (status/notes CAS, no stock).
   * adjust/bulkAdjust/transfer/approve + physical + managed
   * ledger are PINNED on Prisma even with the flag on.
   */
  private drizzleWrite(): {
    repository: InventoryDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags.isClosureEnabled('inventory.writes' as ClosureKey, tenantId))
      return null;
    if (!this.drizzleReads)
      throw new Error(
        'Closure "inventory.writes" is enabled but DatabaseService ' +
          'is not wired; refusing to silently fall back to Prisma',
      );
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Packet23 harder writes, granular keys, flag OFF = Prisma:
   * 'inventory.adjust' / 'inventory.transfer'. Caller-tx transfer
   * stays Prisma (owning closure).
   */
  private drizzleHarderWrite(key: string) {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags.isClosureEnabled(key as ClosureKey, tenantId))
      return null;
    if (!this.drizzleWrites)
      throw new Error(
        `Closure "${key}" is enabled but DatabaseService is ` +
          'not wired; refusing to silently fall back to Prisma',
      );
    return { repository: this.drizzleWrites, tenantId: requireTenantId() };
  }

  private rethrowTransferShortfall(err: unknown): never {
    if (err instanceof StockCostingShortfallError) {
      throw new CostingLotShortfallError({
        productId: err.productId,
        variantId: err.variantId,
        warehouseId: err.warehouseId,
        requested: err.requested,
        consumed: err.consumed,
        shortfall: err.shortfall,
        referenceType: err.referenceType,
        referenceId: err.referenceId,
        type: 'TRANSFER_OUT',
      });
    }
    throw err;
  }

  /**
   * P5 §8.4 change notification — post-commit, never propagates, never
   * blocks. No provider call happens here (R-2): only a debounced enqueue.
   */
  private notifyStockChanged(productId: string, variantId?: string | null, reason?: string): void {
    // WS-first: same post-commit point as the stock-status sync.
    this.publishInventory(reason ?? 'stock_changed', productId);
    try {
      void this.stockStatus?.notifyStockChanged(productId, variantId ?? null, reason).catch(() => undefined);
    } catch {
      // never propagate into the mutation path
    }
  }

  async lowStock() {
    const parseImages = (imgVal: any): string | null => {
      if (!imgVal) return null;
      if (typeof imgVal === 'string') {
        try {
          const parsed = JSON.parse(imgVal);
          return Array.isArray(parsed) && parsed.length ? parsed[0] : imgVal;
        } catch {
          return imgVal;
        }
      }
      if (Array.isArray(imgVal) && imgVal.length) {
        return imgVal[0];
      }
      return null;
    };

    const products = await this.prisma.$queryRaw<
      Array<{
        id: string;
        name: string;
        slug: string;
        stock: number;
        lowStockQty: number | null;
        sku: string | null;
        images: any;
      }>
    >`
      SELECT id, name, slug, stock, "lowStockQty", sku, images
      FROM "Product"
      WHERE "availabilityMode" = 'MANAGED_STOCK'
        AND "isActive" = true
        AND "type" != 'variable'
        AND stock <= COALESCE("lowStockQty", 5)
      ORDER BY name ASC
    `;
    const lowStockProducts = products.map((p) => ({
      id: p.id,
      // productId on EVERY row (2026-11-03): consumers dedupe by
      // `productId ?? id`, and variant rows carry id = variantId — without
      // a real productId the Overview counted 29 variant rows as 29
      // products ("In Stock −16" on staging).
      productId: p.id,
      name: p.name,
      slug: p.slug,
      stock: p.stock,
      lowStockQty: p.lowStockQty,
      sku: p.sku,
      image: parseImages(p.images),
      type: 'product' as const,
    }));

    const variableProducts = await this.prisma.$queryRaw<
      Array<{
        id: string;
        name: string;
        slug: string;
        sku: string | null;
        lowStockQty: number | null;
        images: any;
        variantId: string;
        variantSku: string | null;
        variantStock: number;
        variantImage: string | null;
        variantAttributes: string | null;
      }>
    >`
      SELECT
        p.id,
        p.name,
        p.slug,
        p.sku,
        p."lowStockQty",
        p.images,
        pv.id AS "variantId",
        pv.sku AS "variantSku",
        pv.stock AS "variantStock",
        pv.image AS "variantImage",
        COALESCE(
          (SELECT string_agg(av.value, ' / ' ORDER BY av.value)
           FROM "ProductVariantAttributeValue" pvav
           JOIN "AttributeValue" av ON av.id = pvav."attributeValueId"
           WHERE pvav."variantId" = pv.id),
          pv.sku
        ) AS "variantAttributes"
      FROM "Product" p
      JOIN "ProductVariant" pv ON pv."productId" = p.id
      WHERE p."isActive" = true
        AND p."type" = 'variable'
        AND p."availabilityMode" = 'MANAGED_STOCK'
        AND pv.stock <= COALESCE(p."lowStockQty", 5)
      ORDER BY p.name ASC
    `;
    const lowStockVariants = variableProducts.map((v) => ({
      // `id` stays the VARIANT id (existing semantics); productId is the
      // PARENT product (v.id from the raw query's p.id) so consumers can
      // group/dedupe variant rows by their product.
      id: v.variantId,
      productId: v.id,
      name: v.name,
      slug: v.slug,
      stock: v.variantStock,
      lowStockQty: v.lowStockQty,
      sku: v.sku,
      image: v.variantImage || parseImages(v.images),
      type: 'variant' as const,
      variantSku: v.variantSku || '',
      variantAttributes: v.variantAttributes || v.variantSku || '',
    }));

    const allLowStock = [...lowStockProducts, ...lowStockVariants];
    return { products: allLowStock, count: allLowStock.length };
  }

  async physicalReplenishment() {
    // Products where physical available stock is at or below low stock threshold
    const sql = `
      SELECT
        p.id, p.name, p.sku, p."lowStockQty",
        SUM(pi.quantity) as physical_qty,
        SUM(pi."reservedQuantity") as reserved_qty,
        SUM(pi.quantity) - SUM(pi."reservedQuantity") as available,
        COALESCE(p."lowStockQty", 5) as threshold
      FROM "Product" p
      JOIN "PhysicalInventory" pi ON pi."productId" = p.id
      WHERE p."isActive" = true
      GROUP BY p.id, p.name, p.sku, p."lowStockQty"
      HAVING SUM(pi.quantity) - SUM(pi."reservedQuantity") <= COALESCE(p."lowStockQty", 5)
      ORDER BY p.name ASC
    `;
    const products = await this.prisma.$queryRawUnsafe<any[]>(sql);
    return { products, count: products.length };
  }

  async logs(page = 1, perPage = 20, type?: string, warehouseId?: string, productId?: string, search?: string) {
    perPage = Math.min(100, Math.max(1, Math.floor(perPage) || 20));
    const where: any = {};
    if (search?.trim()) {
      // Free-text over the fields staff actually search by on the
      // Adjustments / Movement History pages: ledger id, product name/SKU,
      // and the recorded reason.
      const term = search.trim();
      where.OR = [
        { id: { contains: term, mode: 'insensitive' } },
        { reason: { contains: term, mode: 'insensitive' } },
        { product: { name: { contains: term, mode: 'insensitive' } } },
        { product: { sku: { contains: term, mode: 'insensitive' } } },
      ];
    }
    if (type) {
      if (type === 'adjustment') {
        where.type = { in: ['adjustment', 'ADJUSTMENT', 'physical_adjustment', 'PHYSICAL_ADJUSTMENT'] };
      } else if (type === 'transfer') {
        where.type = { in: ['transfer', 'TRANSFER', 'TRANSFER_IN', 'TRANSFER_OUT'] };
      } else if (type === 'sale' || type === 'order_fulfilled') {
        where.type = { in: ['sale', 'SALE', 'order_fulfilled', 'ORDER_FULFILLED', 'DEDUCTION'] };
      } else if (type === 'return') {
        where.type = { in: ['return', 'RETURN'] };
      } else {
        where.type = {
          mode: 'insensitive',
          equals: type,
        };
      }
    }
    if (warehouseId) {
      where.warehouseId = warehouseId;
    }
    if (productId) {
      where.productId = productId;
    }

    const drizzle = this.drizzleRead();
    // Packet40-B shadow dual-read (inventory.reads; adjust/transfer
    // stock writes never dual-execute): raw {data,total} compared,
    // mapper below shared. Prisma live truth. OFF = direct Prisma.
    const prismaRead = async () => {
      const [rows, count] = await Promise.all([
      this.prisma.physicalInventoryLedger.findMany({
        where,
        include: {
          product: { select: { id: true, name: true, sku: true, images: true } },
          variant: {
            select: {
              id: true,
              sku: true,
              price: true,
              attributeValues: {
                include: {
                  attributeValue: {
                    select: { id: true, value: true, attribute: { select: { name: true } } },
                  },
                },
              },
            },
          },
          warehouse: { select: { id: true, name: true } },
        },
        skip: (page - 1) * perPage,
        take: perPage,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.physicalInventoryLedger.count({ where }),
        ]);
      return { data: rows, total: count };
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const { data, total } = drizzle
      ? await drizzle.repository.logs(
          drizzle.tenantId, page, perPage, type, warehouseId, productId, search,
        )
      : await (shadowReadOrNull(
          this.shadow,
          'inventory.reads',
          tenantId,
          prismaRead,
          repo && tenantId
            ? () => repo.logs(tenantId, page, perPage, type, warehouseId, productId, search)
            : null,
        ) ?? prismaRead());

    const mapped = data.map((l: any) => {
      const prodImages = l.product?.images;
      const firstImage = Array.isArray(prodImages) && prodImages.length ? prodImages[0] : null;
      const variantLabel = l.variant
        ? l.variant.attributeValues
            ?.map((av: any) => av.attributeValue?.value)
            .filter(Boolean)
            .join(' / ') || null
        : null;
      return {
        id: l.id,
        productId: l.productId,
        variantId: l.variantId,
        warehouseId: l.warehouseId,
        quantity: l.quantity,
        direction: l.direction,
        stockBefore: l.stockBefore,
        stockAfter: l.stockAfter,
        reservedBefore: l.reservedBefore ?? null,
        reservedAfter: l.reservedAfter ?? null,
        type: l.type.toLowerCase(),
        reason: l.reason,
        note: l.reason,
        // The model carries unitCost — the Movement History "Unit Cost"
        // column rendered "—" for every row because the mapper dropped it.
        unitCost: l.unitCost != null ? Number(l.unitCost) : null,
        performedBy: l.performedBy || 'System',
        performedAt: l.createdAt,
        productName: l.product?.name || '—',
        variantName: variantLabel,
        sku: l.variant?.sku || l.product?.sku || '—',
        warehouseName: l.warehouse?.name || null,
        image: typeof firstImage === 'string' ? firstImage : null,
      };
    });

    return {
      data: mapped,
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  }

  /**
   * Transfer history for the admin History tab: ONE row per logical transfer,
   * never one row per stock movement.
   *
   * A stock move physically writes two ledger legs (TRANSFER_OUT at source,
   * TRANSFER_IN at destination) and — when it came from a POS request — one
   * APPROVE_-keyed StockTransfer header per item on top of the POS_TRF_ request
   * header. Rows are therefore keyed by the origin:
   *   - POS request  → the POS_TRF_ header (status FULFILLED/APPROVAL_FAILED);
   *                    children + both legs are rolled up under it.
   *   - Manual/admin → the executed header itself (IN_PROGRESS/COMPLETED).
   * Each row carries route, product/variant quantities and every movement leg
   * (warehouse, direction, qty, before/after, who, when) so nothing is hidden.
   */
  async listTransfers(
    page = 1,
    perPage = 20,
    search?: string,
    status?: string,
  ) {
    perPage = Math.min(100, Math.max(1, Math.floor(perPage) || 20));
    // A 'requested' filter additionally surfaces pending requests (stored
    // status REQUESTED), which the default History representation
    // deliberately leaves to the Requests tab — so REQUESTED joins both
    // representation sets ONLY for that filter (2026-11-03).
    const REQUEST_REP = [
      'FULFILLED',
      'APPROVAL_FAILED',
      ...(status === 'requested' ? ['REQUESTED'] : []),
    ];
    // PARTIAL included (2026-11-02 audit): manual transfers whose legs
    // partially failed carry a PARTIAL header status — excluding it made
    // those transfers invisible in History altogether.
    const EXECUTED = [
      'IN_PROGRESS',
      'COMPLETED',
      'PARTIAL',
      ...(status === 'requested' ? ['REQUESTED'] : []),
    ];

    const and: any[] = [
      {
        OR: [
          {
            idempotencyKey: { startsWith: 'POS_TRF_' },
            status: { in: REQUEST_REP },
          },
          {
            NOT: { idempotencyKey: { startsWith: 'APPROVE_' } },
            status: { in: EXECUTED },
          },
        ],
      },
    ];

    if (status === 'completed') {
      and.push({
        OR: [
          { status: 'FULFILLED' },
          { status: 'COMPLETED', NOT: { idempotencyKey: { startsWith: 'APPROVE_' } } },
        ],
      });
    } else if (status === 'transit') {
      and.push({
        status: 'IN_PROGRESS',
        NOT: { idempotencyKey: { startsWith: 'APPROVE_' } },
      });
    } else if (status === 'partial') {
      // Derived PARTIAL rows come from POS requests whose approval failed
      // partway (APPROVAL_FAILED) and from manual PARTIAL headers.
      and.push({
        OR: [
          { idempotencyKey: { startsWith: 'POS_TRF_' }, status: 'APPROVAL_FAILED' },
          { status: 'PARTIAL', NOT: { idempotencyKey: { startsWith: 'APPROVE_' } } },
        ],
      });
    } else if (status === 'requested') {
      // Pending POS transfer requests (see the widened representation sets
      // above — without them this condition ANDed to an empty list).
      and.push({ status: 'REQUESTED' });
    } else if (status === 'failed') {
      // Approval failures live on the POS_TRF_ request header as
      // APPROVAL_FAILED — the same rows the 'partial' mapping above folds
      // in. The representation filter already scopes them to POS_TRF_
      // headers, so the bare status condition is exact.
      and.push({ status: 'APPROVAL_FAILED' });
    } else if (status) {
      // Status honesty (2026-11-02 audit): an unrecognised filter value
      // used to add NO condition at all, silently returning the whole
      // unfiltered history (?status=IN_PROGRESS did exactly that). Fail
      // loudly instead of lying with a full list.
      throw new BadRequestException(
        `Unknown transfer status filter: '${status}'`,
      );
    }

    if (search && search.trim()) {
      const q = search.trim();
      and.push({
        OR: [
          { id: { contains: q, mode: Prisma.QueryMode.insensitive } },
          { idempotencyKey: { contains: q, mode: Prisma.QueryMode.insensitive } },
          { notes: { contains: q, mode: Prisma.QueryMode.insensitive } },
          { sourceWarehouse: { name: { contains: q, mode: Prisma.QueryMode.insensitive } } },
          { destWarehouse: { name: { contains: q, mode: Prisma.QueryMode.insensitive } } },
          { items: { some: { product: { name: { contains: q, mode: Prisma.QueryMode.insensitive } } } } },
        ],
      });
    }

    const where: any = { AND: and };
    const variantInclude = {
      attributeValues: {
        include: {
          attributeValue: { select: { value: true, attribute: { select: { name: true } } } },
        },
      },
    } as const;

    const [rows, total] = await Promise.all([
      this.prisma.stockTransfer.findMany({
        where,
        include: {
          sourceWarehouse: { select: { id: true, name: true, type: true } },
          destWarehouse: { select: { id: true, name: true, type: true } },
          items: {
            include: {
              product: { select: { id: true, name: true, sku: true } },
              variant: { include: variantInclude },
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * perPage,
        take: perPage,
      }),
      this.prisma.stockTransfer.count({ where }),
    ]);

    // Children of the POS requests on this page (one APPROVE_-keyed header
    // per requested item) — their ledger legs belong to the request's row.
    const requestIds = rows
      .filter((r) => r.idempotencyKey.startsWith('POS_TRF_'))
      .map((r) => r.id);
    const children = requestIds.length
      ? await this.prisma.stockTransfer.findMany({
          where: {
            OR: requestIds.map((id) => ({
              idempotencyKey: { startsWith: `APPROVE_${id}_` },
            })),
          },
          select: { id: true, idempotencyKey: true },
        })
      : [];

    const headerIds = [...rows.map((r) => r.id), ...children.map((c) => c.id)];

    // Index-friendly leg lookup.
    //
    // A leg's reason is "Transfer <id> to <warehouse>", so matching the legs of
    // a page means a MIDDLE substring match — `reason LIKE '%<id>%'` — which no
    // B-tree can serve. With an unbounded ledger and a 30s UI poll that is a
    // sequential scan per poll. Two things make it index-friendly:
    //
    //  1. `contains` (ILIKE '%…%') is served by the pg_trgm GIN index added in
    //     migration 20261006090000_ledger_reason_trgm_index — same predicate,
    //     now an index scan instead of a table scan.
    //  2. The query is additionally narrowed to the warehouses on this page
    //     (every transfer leg is written to its transfer's own source or
    //     destination warehouse, so this drops nothing) which bounds the rows
    //     considered before the trigram match is applied.
    const legWarehouseIds = [
      ...new Set(rows.flatMap((r) => [r.sourceWarehouseId, r.destWarehouseId])),
    ];
    const legs = headerIds.length
      ? await this.prisma.physicalInventoryLedger.findMany({
          where: {
            AND: [
              { OR: headerIds.map((id) => ({ reason: { contains: id } })) },
              { type: { in: ['transfer', 'TRANSFER', 'TRANSFER_IN', 'TRANSFER_OUT'] } },
              { warehouseId: { in: legWarehouseIds } },
            ],
          },
          include: {
            warehouse: { select: { id: true, name: true } },
            product: { select: { id: true, name: true, sku: true } },
            variant: { include: variantInclude },
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
      : [];

    const variantLabelOf = (v: any): string | null =>
      v
        ? v.attributeValues
            ?.map((av: any) => av.attributeValue?.value)
            .filter(Boolean)
            .join(' / ') || null
        : null;

    const legsFor = (ids: string[]) =>
      legs.filter((l) => ids.some((id) => (l.reason ?? '').includes(id)));

    const data = rows.map((r) => {
      const isRequest = r.idempotencyKey.startsWith('POS_TRF_');
      // child key is APPROVE_<requestId>_<itemId> — match on the request id
      const childIds = isRequest
        ? children
            .filter((c) => c.idempotencyKey.startsWith(`APPROVE_${r.id}_`))
            .map((c) => c.id)
        : [];
      const headerIdsForRow = [r.id, ...childIds];
      const rowLegs = legsFor(headerIdsForRow);

      let items = r.items.map((it) => ({
        productId: it.productId,
        productName: it.product?.name ?? '—',
        productSku: it.product?.sku ?? null,
        variantId: it.variantId,
        variantSku: it.variant?.sku ?? null,
        variantLabel: variantLabelOf(it.variant),
        quantity: it.quantity,
      }));

      if (items.length === 0) {
        // Manual transfers carry no StockTransferItem rows — derive the
        // product/variant quantities from the OUT legs of this header.
        const byKey = new Map<string, any>();
        for (const leg of rowLegs) {
          if (leg.direction !== 'OUT') continue;
          const key = `${leg.productId}::${leg.variantId ?? ''}`;
          const prev = byKey.get(key);
          if (prev) {
            prev.quantity += leg.quantity;
          } else {
            byKey.set(key, {
              productId: leg.productId,
              productName: leg.product?.name ?? '—',
              productSku: leg.product?.sku ?? null,
              variantId: leg.variantId,
              variantSku: leg.variant?.sku ?? null,
              variantLabel: variantLabelOf(leg.variant),
              quantity: leg.quantity,
            });
          }
        }
        items = [...byKey.values()];
      }

      const status =
        r.status === 'FULFILLED'
          ? 'COMPLETED'
          : r.status === 'APPROVAL_FAILED'
            ? 'PARTIAL'
            : r.status;

      return {
        id: r.id,
        kind: isRequest ? 'REQUEST' : 'MANUAL',
        status,
        rawStatus: r.status,
        source: { id: r.sourceWarehouse.id, name: r.sourceWarehouse.name },
        destination: { id: r.destWarehouse.id, name: r.destWarehouse.name },
        items,
        movements: rowLegs.map((l) => ({
          ledgerId: l.id,
          direction: l.direction,
          quantity: l.quantity,
          stockBefore: l.stockBefore,
          stockAfter: l.stockAfter,
          productId: l.productId,
          productName: l.product?.name ?? '—',
          variantId: l.variantId,
          variantLabel: variantLabelOf(l.variant),
          warehouse: l.warehouse ? { id: l.warehouse.id, name: l.warehouse.name } : null,
          performedBy: l.performedBy || 'System',
          performedAt: l.createdAt,
        })),
        notes: r.notes,
        initiatedBy: r.requestedBy || r.performedBy || 'System',
        createdAt: r.createdAt,
        completedAt: r.completedAt,
      };
    });

    return {
      data,
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  }

  /** Share of an item's available managed stock a single adjustment may remove. */
  private static readonly DESTRUCTIVE_RATIO = 0.9;

  /**
   * First display image for a lookup row (order-create-style thumbnails).
   * `Product.images` is Json (`[]` default): array → first string entry,
   * string → JSON-or-raw single URL, anything else → null (Package fallback).
   */
  private lookupImage(images: unknown): string | null {
    if (!images) return null;
    if (Array.isArray(images)) {
      const first = images.find((i) => typeof i === 'string' && i.length > 0);
      return (first as string) ?? null;
    }
    if (typeof images === 'string') {
      try {
        const parsed = JSON.parse(images);
        if (Array.isArray(parsed)) {
          const first = parsed.find((i) => typeof i === 'string' && i.length > 0);
          return (first as string) ?? null;
        }
        return images;
      } catch {
        return images;
      }
    }
    return null;
  }

  /**
   * Fallback `available` for a lookup row with no PhysicalInventory rows:
   * managed on-hand minus reserved, floored at 0. `productLookup` overrides it
   * with real physical availability whenever the aggregate has a row for the
   * unit, so this only surfaces for items tracked purely in managed stock.
   */
  private managedAvailable(
    _unit: 'product' | 'variant',
    onHand: number,
    reserved?: number | null,
  ): number {
    return Math.max((onHand ?? 0) - (reserved ?? 0), 0);
  }

  /**
   * Refuse a negative managed-stock adjustment that would remove (nearly) all
   * of the item's AVAILABLE stock unless the caller explicitly confirms it.
   * Mirrors the physical-inventory guard (physical-inventory.controller.ts) so
   * one mis-keyed entry cannot silently zero a managed position — including
   * the reserved-aware case where nothing is available at all.
   */
  private assertNotDestructiveManaged(params: {
    itemName: string;
    onHand: number;
    reserved: number;
    removalQty: number;
    confirmed?: boolean;
  }): void {
    if (params.removalQty <= 0) return;
    if (params.confirmed === true) return;
    const available = params.onHand - params.reserved;
    if (
      available > 0 &&
      params.removalQty / available < InventoryService.DESTRUCTIVE_RATIO
    ) {
      return;
    }
    if (available <= 0) {
      throw new BadRequestException({
        code: 'DESTRUCTIVE_ADJUSTMENT',
        message:
          `This adjustment would remove ${params.removalQty} from "${params.itemName}", ` +
          `which has no available stock (${params.onHand} on hand, ${params.reserved} reserved). ` +
          `Re-submit with confirmDestructive=true if this is intentional.`,
      });
    }
    throw new BadRequestException({
      code: 'DESTRUCTIVE_ADJUSTMENT',
      message:
        `This adjustment would remove ${params.removalQty} of ${available} available for ` +
        `"${params.itemName}" (${Math.round((params.removalQty / available) * 100)}%). ` +
        `Re-submit with confirmDestructive=true if this is intentional.`,
    });
  }

  async adjust(
    productId?: string,
    quantity?: number,
    reason?: string,
    performedBy?: string,
    variantId?: string,
    comboId?: string,
    confirmDestructive?: boolean,
  ) {
    const drizzleAdjust = this.drizzleHarderWrite('inventory.adjust');
    if (drizzleAdjust) {
      const outcome = await drizzleAdjust.repository.adjust(
        drizzleAdjust.tenantId,
        {
          productId,
          quantity,
          reason,
          performedBy,
          variantId,
          comboId,
          confirmDestructive,
        },
      );
      await this.cache.invalidateByPrefix('product:');
      for (const n of outcome.notify)
        this.notifyStockChanged(n.productId, n.variantId, n.reason);
      return outcome.result;
    }
    {
      const guardProduct: any = productId
        ? await this.prisma.product.findFirst({ where: { id: productId } })
        : variantId
          ? (
              await this.prisma.productVariant.findFirst({
                where: { id: variantId },
                include: { product: true },
              })
            )?.product
          : null;

      if (guardProduct) {
        if (guardProduct.availabilityMode === 'ALWAYS_IN_STOCK') {
          throw new BadRequestException(
            'Product is always in stock — no adjustments allowed',
          );
        }
        if (guardProduct.availabilityMode === 'ALWAYS_OUT_OF_STOCK') {
          throw new BadRequestException(
            'Product is always out of stock — no adjustments allowed',
          );
        }
        if (guardProduct.availabilityMode === 'INVENTORY_CONTROLLED') {
          throw new BadRequestException(
            'Use Purchase Orders for inventory-controlled products',
          );
        }
        if (!guardProduct.manageStock) {
          throw new BadRequestException(
            'Stock tracking is disabled for this product',
          );
        }
      }
    }

    if (comboId) {
      const combo = await this.prisma.combo.findFirst({
        where: { id: comboId },
        include: {
          items: {
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                  type: true,
                  manageStock: true,
                  managedStockQuantity: true,
                  reservedStock: true,
                  availabilityMode: true,
                  warehouseId: true,
                },
              },
              variant: {
                select: {
                  id: true,
                  sku: true,
                  managedStockQuantity: true,
                  reservedStock: true,
                },
              },
            },
          },
        },
      });
      if (!combo) throw new NotFoundException('Combo not found');

      const adjusted: {
        productId: string;
        productName: string;
        quantity: number;
      }[] = [];
      const skipped: string[] = [];

      for (const item of combo.items) {
        const qty = (quantity || 0) * item.quantity;

        if (item.variantId) {
          const avail = item.variant?.managedStockQuantity ?? 0;
          if (qty < 0 && avail + qty < 0) {
            throw new BadRequestException(
              `Insufficient stock for variant ${item.variant?.sku ?? 'unknown'}. Available: ${avail}, needed: ${Math.abs(qty)}.`,
            );
          }
          this.assertNotDestructiveManaged({
            itemName: `variant ${item.variant?.sku ?? 'unknown'}`,
            onHand: avail,
            reserved: item.variant?.reservedStock ?? 0,
            removalQty: Math.abs(Math.min(qty, 0)),
            confirmed: confirmDestructive,
          });
          await this.prisma.productVariant.update({
            where: { id: item.variantId },
            data: { managedStockQuantity: { increment: qty } },
          });
          const before = item.variant?.managedStockQuantity ?? 0;
          await this.managedStockLedgerService.record({
            productId: item.productId,
            variantId: item.variantId,
            quantity: Math.abs(qty),
            direction: qty > 0 ? MovementDirection.IN : MovementDirection.OUT,
            type:
              qty > 0
                ? ManagedStockMovementType.MANUAL_ADD
                : ManagedStockMovementType.MANUAL_REMOVE,
            stockBefore: before,
            stockAfter: before + qty,
            referenceType: ReferenceEntity.ADJUSTMENT,
            referenceId: comboId,
            note: reason || `Combo "${combo.name}" stock adjustment`,
            performedById: performedBy,
          });
          adjusted.push({
            productId: item.productId,
            productName: item.product.name,
            quantity: qty,
          });
          // P5 §8.4: direct managed-stock write committed above (bypasses
          // StockService.operate — notify explicitly).
          this.notifyStockChanged(item.productId, item.variantId ?? null, 'inventory-combo-adjust');
        } else if (item.product.manageStock) {
          const avail = item.product.managedStockQuantity;
          if (qty < 0 && avail + qty < 0) {
            throw new BadRequestException(
              `Insufficient stock for product ${item.product.name}. Available: ${avail}, needed: ${Math.abs(qty)}.`,
            );
          }
          this.assertNotDestructiveManaged({
            itemName: item.product.name,
            onHand: avail,
            reserved: item.product.reservedStock ?? 0,
            removalQty: Math.abs(Math.min(qty, 0)),
            confirmed: confirmDestructive,
          });
          await this.prisma.product.update({
            where: { id: item.productId },
            data: { managedStockQuantity: { increment: qty } },
          });
          const before = item.product.managedStockQuantity;
          await this.managedStockLedgerService.record({
            productId: item.productId,
            quantity: Math.abs(qty),
            direction: qty > 0 ? MovementDirection.IN : MovementDirection.OUT,
            type:
              qty > 0
                ? ManagedStockMovementType.MANUAL_ADD
                : ManagedStockMovementType.MANUAL_REMOVE,
            stockBefore: before,
            stockAfter: before + qty,
            referenceType: ReferenceEntity.ADJUSTMENT,
            referenceId: comboId,
            note: reason || `Combo "${combo.name}" stock adjustment`,
            performedById: performedBy,
          });
          adjusted.push({
            productId: item.productId,
            productName: item.product.name,
            quantity: qty,
          });
          // P5 §8.4: direct managed-stock write committed above (bypasses
          // StockService.operate — notify explicitly).
          this.notifyStockChanged(item.productId, null, 'inventory-combo-adjust');
        } else {
          skipped.push(
            `${item.product.name} (stock tracking not enabled — no change needed)`,
          );
        }
      }

      // Combo adjustment writes managedStockQuantity directly (bypassing
      // stockService.operate), so the product cache must be invalidated here.
      await this.cache.invalidateByPrefix('product:');

      return {
        id: combo.id,
        name: combo.name,
        items: adjusted,
        ...(skipped.length > 0 && {
          info: `${skipped.length} item(s) skipped: ${skipped.join('; ')}`,
        }),
      };
    }

    if (variantId) {
      const variant = await this.prisma.productVariant.findFirst({
        where: { id: variantId },
        include: {
          product: {
            select: {
              id: true,
              name: true,
              type: true,
              availabilityMode: true,
              warehouseId: true,
            },
          },
        },
      });
      if (!variant) throw new NotFoundException('Variant not found');
      const q = quantity ?? 0;
      if (q < 0 && variant.managedStockQuantity + q < 0) {
        throw new BadRequestException(
          `Insufficient stock for variant ${variant.sku}. Available: ${variant.managedStockQuantity}, needed: ${Math.abs(q)}.`,
        );
      }
      this.assertNotDestructiveManaged({
        itemName: `variant ${variant.sku}`,
        onHand: variant.managedStockQuantity,
        reserved: variant.reservedStock ?? 0,
        removalQty: Math.abs(Math.min(q, 0)),
        confirmed: confirmDestructive,
      });
      // Layers are independent (owner decision 2026-11-11): a managed
      // adjust writes ONLY the managed counter — no warehouse is resolved
      // and no physical row is touched, so it succeeds even when no
      // warehouse exists anywhere.
      const op =
        q >= 0
          ? this.stockService.add.bind(this.stockService)
          : this.stockService.scrap.bind(this.stockService);
      const targets = await op({
        productId: variant.productId,
        variantId,
        quantity: Math.abs(q),
        reference: reason ? `adjust-${reason}` : 'manual-adjustment',
        performedBy,
        ledgerType: ManagedStockMovementType.ADJUSTMENT,
      });
      void targets;
      // P5 §8.4: variant stock committed above (StockService.operate also
      // notifies at the choke point — coalesced by jobId).
      this.notifyStockChanged(variant.productId, variantId, 'inventory-variant-adjust');
      return {
        id: variant.id,
        sku: variant.sku,
        stock: variant.managedStockQuantity + q,
        productId: variant.productId,
        productName: variant.product.name,
      };
    }

    if (!productId)
      throw new BadRequestException(
        'Either productId, variantId, or comboId is required',
      );
    const q = quantity ?? 0;

    const product = await this.prisma.product.findFirst({
      where: { id: productId },
    });
    if (!product) throw new NotFoundException('Product not found');

    if (!product.manageStock) {
      throw new BadRequestException(
        'This product does not manage stock. Stock adjustments are disabled.',
      );
    }

    if (product.type === 'variable') {
      throw new BadRequestException(
        'Variable products use variant-level stock management. Select a specific variant instead.',
      );
    }

    if (q < 0 && product.managedStockQuantity + q < 0) {
      throw new BadRequestException(
        `Insufficient stock for product ${product.name}. Available: ${product.managedStockQuantity}, needed: ${Math.abs(q)}.`,
      );
    }
    this.assertNotDestructiveManaged({
      itemName: product.name,
      onHand: product.managedStockQuantity,
      reserved: product.reservedStock ?? 0,
      removalQty: Math.abs(Math.min(q, 0)),
      confirmed: confirmDestructive,
    });

    const adjustedProduct = await this.adjustProductWithRetry(
      productId,
      q,
      reason || 'Manual stock adjustment',
      performedBy,
    );
    // P5 §8.4: product stock committed above.
    this.notifyStockChanged(productId, null, 'inventory-product-adjust');
    return adjustedProduct;
  }

  private async adjustProductWithRetry(
    productId: string,
    quantity: number,
    reason: string,
    performedBy?: string,
  ) {
    const MAX_RETRIES = 3;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        return await this.prisma.$transaction(
          async (tx) => {
            const product = await tx.product.findFirst({
              where: { id: productId },
            });
            if (!product) throw new NotFoundException('Product not found');

            const op =
              quantity >= 0
                ? this.stockService.add.bind(this.stockService)
                : this.stockService.scrap.bind(this.stockService);
            await op({
              productId,
              quantity: Math.abs(quantity),
              reference: `adjust-${reason}`,
              performedBy,
              tx,
              ledgerType: ManagedStockMovementType.ADJUSTMENT,
            });
            return tx.product.findFirst({
              where: { id: productId },
              select: {
                id: true,
                name: true,
                managedStockQuantity: true,
                sku: true,
              },
            });
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2034' &&
          attempt < MAX_RETRIES
        ) {
          continue;
        }
        throw error;
      }
    }
  }

  async stockOverview(params: {
    page?: number;
    perPage?: number;
    search?: string;
    categoryId?: string;
    type?: string;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
    productId?: string;
    /**
     * Scoped managed view (2026-11-11, directive §3): `view: 'managed'`
     * (or an explicit availabilityMode) restricts the list to that mode —
     * for the managed view that means MANAGED_STOCK only, so
     * INVENTORY_CONTROLLED / ALWAYS_* rows leave the Managed tab. The
     * filter is OPT-IN because this endpoint also feeds mode-agnostic
     * surfaces (inventory detail by productId, the overview KPI total,
     * reports) that must keep seeing every product; the PHYSICAL view
     * never uses this endpoint at all (it reads /inventory/physical).
     */
    view?: string;
    availabilityMode?: string;
  }) {
    const page = params.page || 1;
    const perPage = Math.min(100, Math.max(1, Math.floor(params.perPage ?? 20) || 20));
    const where: any = { isActive: true };
    const scopedMode =
      params.availabilityMode ??
      (params.view === 'managed' ? 'MANAGED_STOCK' : undefined);
    if (scopedMode) where.availabilityMode = scopedMode;

    // Exact product lookup (2026-11-02): the inventory detail page used to
    // pass the product UUID as `search`, which only matches name/SKU
    // substrings — the page rendered "Product not found" for real products.
    if (params.productId) where.id = params.productId;
    if (params.search) {
      where.OR = [
        { name: { contains: params.search, mode: 'insensitive' } },
        { sku: { contains: params.search, mode: 'insensitive' } },
      ];
    }
    if (params.categoryId) where.categoryId = params.categoryId;
    if (params.type) where.type = params.type;

    const overviewSelect = {
      id: true,
      name: true,
      slug: true,
      sku: true,
      type: true,
      availabilityMode: true,
      managedStockQuantity: true,
      manageStock: true,
      reservedStock: true,
      lowStockQty: true,
      basePrice: true,
      salePrice: true,
      images: true,
      categoryId: true,
      category: { select: { id: true, name: true } },
      variants: {
        select: {
          id: true,
          sku: true,
          managedStockQuantity: true,
          reservedStock: true,
          price: true,
          attributeValues: {
            include: { attributeValue: { select: { value: true } } },
          },
        },
      },
      _count: { select: { orderItems: true } },
    } satisfies Prisma.ProductSelect;

    let data: any[];
    let total: number;

    if (params.sortBy === 'stock') {
      // Sort by the stock figure the response actually reports (2026-11-03
      // audit): for a VARIABLE product that figure is the SUM of its
      // variants' managedStockQuantity, recomputed in JS below — ordering
      // by the parent column (0 for variable products) buried every
      // variable product at one end of the list while the UI showed a
      // completely different order. Prisma cannot order by that sum, so
      // order the ids with raw SQL over the SAME filters and page through
      // the ids; the row fetch and the response shape are unchanged.
      // (managedStockQuantity is @map("stock") on Product AND
      // ProductVariant.)
      const dir = params.sortOrder === 'asc' ? 'ASC' : 'DESC';
      const conds: Prisma.Sql[] = [Prisma.sql`p."isActive" = true`];
      if (scopedMode) {
        conds.push(Prisma.sql`p."availabilityMode" = ${scopedMode}`);
      }
      if (params.productId) {
        conds.push(Prisma.sql`p.id = ${params.productId}`);
      }
      if (params.search) {
        // Same LIKE-wildcard escaping as valuation(): a search of "%"
        // must not match the whole catalogue.
        const escaped = params.search
          .replace(/\\/g, '\\\\')
          .replace(/%/g, '\\%')
          .replace(/_/g, '\\_');
        conds.push(
          Prisma.sql`(p.name ILIKE ${`%${escaped}%`} ESCAPE '\\' OR p.sku ILIKE ${`%${escaped}%`} ESCAPE '\\')`,
        );
      }
      if (params.categoryId) {
        conds.push(Prisma.sql`p."categoryId" = ${params.categoryId}`);
      }
      if (params.type) {
        conds.push(Prisma.sql`p.type = ${params.type}`);
      }
      const ordered = await this.prisma.$queryRaw<Array<{ id: string }>>(
        Prisma.sql`
          SELECT p.id
          FROM "Product" p
          WHERE ${Prisma.join(conds, ' AND ')}
          ORDER BY (
            CASE WHEN p.type = 'variable'
              THEN COALESCE((SELECT SUM(v."stock") FROM "ProductVariant" v WHERE v."productId" = p.id), 0)
              ELSE p."stock"
            END
          ) ${Prisma.raw(dir)}, p.id ASC
        `,
      );
      total = ordered.length;
      const pageIds = ordered
        .slice((page - 1) * perPage, page * perPage)
        .map((r) => r.id);
      const rows = pageIds.length
        ? await this.prisma.product.findMany({
            where: { id: { in: pageIds } },
            select: overviewSelect,
          })
        : [];
      const byId = new Map(rows.map((r: any) => [r.id, r]));
      data = pageIds.map((id) => byId.get(id)).filter(Boolean);
    } else {
      const orderBy: any = {};
      if (params.sortBy === 'name') orderBy.name = params.sortOrder || 'asc';
      else if (params.sortBy === 'price')
        orderBy.basePrice = params.sortOrder || 'desc';
      // The fallback honours sortOrder too (2026-11-03): ?sortOrder=asc on
      // its own used to be silently ignored behind a hard-coded desc.
      else orderBy.updatedAt = params.sortOrder === 'asc' ? 'asc' : 'desc';

      [data, total] = await Promise.all([
        this.prisma.product.findMany({
          where,
          skip: (page - 1) * perPage,
          take: perPage,
          orderBy,
          select: overviewSelect,
        }),
        this.prisma.product.count({ where }),
      ]);
    }

    const productIds = data.map((p) => p.id);
    const imEnabled = await this.stockRouter.isInventoryManagementEnabled();

    // Group physical inventory by (productId, variantId) to get per-variant sums.
    // variantId=null rows belong to simple (non-variant) products.
    const physicalSums = imEnabled ? await this.prisma.physicalInventory.groupBy({
      by: ['productId', 'variantId'],
      _sum: { quantity: true, reservedQuantity: true },
      where: { productId: { in: productIds } },
    }) : [];

    // Per-variant physical stock maps (keyed by ProductVariant.id)
    const variantPhysicalSumMap = new Map<string, number>();
    const variantReservedSumMap = new Map<string, number>();
    // Product-level totals (sum of ALL rows for that product, incl. all variants)
    const productPhysicalSumMap = new Map<string, number>();
    const productReservedSumMap = new Map<string, number>();

    for (const s of physicalSums) {
      const qty = s._sum.quantity ?? 0;
      const res = s._sum.reservedQuantity ?? 0;
      // Accumulate product-level totals unconditionally
      productPhysicalSumMap.set(s.productId, (productPhysicalSumMap.get(s.productId) ?? 0) + qty);
      productReservedSumMap.set(s.productId, (productReservedSumMap.get(s.productId) ?? 0) + res);
      // Accumulate variant-level totals only when variantId is present
      if (s.variantId) {
        variantPhysicalSumMap.set(s.variantId, (variantPhysicalSumMap.get(s.variantId) ?? 0) + qty);
        variantReservedSumMap.set(s.variantId, (variantReservedSumMap.get(s.variantId) ?? 0) + res);
      }
    }

    const dataWithAvailableStock = data.map((p) => {
      const physicalStockSum = productPhysicalSumMap.get(p.id) ?? 0;
      const physicalReservedSum = productReservedSumMap.get(p.id) ?? 0;
      // For MANAGED_STOCK: aggregate from variant managedStockQuantity fields
      const managedStockSum = p.type === 'variable'
        ? p.variants.reduce((sum, v) => sum + (v.managedStockQuantity ?? 0), 0)
        : p.managedStockQuantity;

      const managedReservedSum = p.type === 'variable'
        ? p.variants.reduce((sum, v) => sum + (v.reservedStock ?? 0), 0)
        : p.reservedStock ?? 0;

      return {
        ...p,
        managedStockQuantity: managedStockSum,
        reservedStock: p.availabilityMode === 'MANAGED_STOCK' ? managedReservedSum : p.reservedStock,
        _physicalStock: physicalStockSum,
        availableStock:
          p.availabilityMode === 'MANAGED_STOCK'
            ? managedStockSum - managedReservedSum
            : p.availabilityMode === 'INVENTORY_CONTROLLED'
              ? physicalStockSum - physicalReservedSum
              : p.availabilityMode === 'ALWAYS_IN_STOCK'
                ? null
                : 0,
        variants: p.variants.map((v) => {
          // For INVENTORY_CONTROLLED variants: use exact variantId-scoped physical sum.
          // For MANAGED_STOCK variants: use the variant's own managedStockQuantity.
          const vPhysical = variantPhysicalSumMap.get(v.id) ?? 0;
          const vReserved = variantReservedSumMap.get(v.id) ?? 0;
          return {
            ...v,
            availableStock:
              p.availabilityMode === 'MANAGED_STOCK'
                ? v.managedStockQuantity - (v.reservedStock ?? 0)
                : p.availabilityMode === 'INVENTORY_CONTROLLED'
                  ? vPhysical - vReserved
                  : p.availabilityMode === 'ALWAYS_IN_STOCK'
                    ? null
                    : 0,
          };
        }),
      };
    });

    return {
      data: dataWithAvailableStock,
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  }

  /**
   * Variant-level product lookup for the stock-transfer modal.
   *
   * Why this exists: the transfers modal used to search `GET /products`, which
   * runs `enrichProductsWithAvailableStock` + a `PhysicalInventory.groupBy`
   * across 50 rows per keystroke and, worse, returns the PARENT of a variable
   * product (whose `Product.sku` is null) as a selectable row. This endpoint
   * answers the question the UI actually asks — "which stock unit does this
   * term refer to?" — with one row per selectable unit.
   *
   * Matching (all case-insensitive substrings; the SKU columns are trigram
   * indexed via `Product_sku_trgm_idx` / `ProductVariant_sku_trgm_idx`):
   *   - product name
   *   - Product.sku          (the parent SKU of a variable product)
   *   - ProductVariant.sku   (the per-variant code a scanner prints)
   *
   * An exact SKU hit (product- or variant-level) is hoisted to the front: a
   * warehouse scanner emits a full code, and "12 matches, right one buried in
   * the middle" is never acceptable there.
   *
   * A VARIABLE product fans out into one row per ACTIVE variant — never a bare
   * parent row — so a parent-SKU search forces the user to pick a variant
   * instead of silently transferring product-level stock. SIMPLE products emit
   * a single row with `variantId: null`.
   *
   * There is no separate product-code/barcode column in the schema:
   * `Product.sku` and `ProductVariant.sku` are the only codes.
   */
  async productLookup(params: {
    q?: string;
    warehouseId?: string;
    perPage?: number;
    /**
     * Managed-only scoping (2026-11-11, directive §3): the bulk-adjust
     * (managed) consumer passes availabilityMode='MANAGED_STOCK' so only
     * managed-mode products are offered there. Deliberately OPT-IN and
     * NOT the default: transfers (warehouseId-scoped, physical figures)
     * and purchase orders legitimately look up INVENTORY_CONTROLLED
     * products through this same endpoint and must keep finding them.
     */
    availabilityMode?: string;
  }) {
    const perPage = Math.min(
      Math.max(params.perPage ?? 25, 1),
      InventoryService.LOOKUP_MAX_PER_PAGE,
    );
    const q = (params.q ?? '').trim();

    // No term → no results. Without this the popover would return the first N
    // products of the whole catalogue the moment it opened.
    if (!q) {
      return { data: [], meta: { total: 0, perPage } };
    }

    const lowered = q.toLowerCase();
    const matches: Array<{
      key: string;
      productId: string;
      productName: string;
      productSku: string | null;
      variantId: string | null;
      variantName: string | null;
      sku: string | null;
      type: 'product' | 'variant';
      available: number;
      /** On-hand / reserved in the same scope as `available` (see below). */
      onHand: number;
      reserved: number;
      image: string | null;
      /** True when `sku` or the parent `Product.sku` is an exact hit. */
      exactSku: boolean;
    }> = [];
    const seen = new Set<string>();

    const pushProduct = (p: ProductLookupRow) => {
      if (seen.has(p.id)) return;
      seen.add(p.id);

      // A VARIABLE product fans out per ACTIVE variant and NEVER emits a bare
      // parent row — that parent row is what used to be silently selectable.
      // A parent-SKU search therefore returns the parent's variants and forces
      // a variant choice instead of letting the parent itself be picked.
      // INVENTORY_CONTROLLED units never report MANAGED figures
      // (2026-11-11): their stock lives in the physical layer, so until
      // physical rows override below, the managed fallback is zeroed —
      // a stale managed counter must not masquerade as on-hand here.
      // MANAGED_STOCK units keep the managed fallback exactly as before.
      const isIc = (p as any).availabilityMode === 'INVENTORY_CONTROLLED';
      if (p.type === 'variable') {
        for (const v of p.variants) {
          const key = `${p.id}:${v.id}`;
          if (matches.length >= perPage) break;
          matches.push({
            key,
            productId: p.id,
            productName: p.name,
            productSku: p.sku,
            variantId: v.id,
            variantName:
              v.attributeValues
                .map((av) => av.attributeValue?.value)
                .filter(Boolean)
                .join(' / ') || v.sku,
            sku: v.sku,
            type: 'variant',
            available: isIc
              ? 0
              : this.managedAvailable('variant', v.managedStockQuantity, v.reservedStock),
            onHand: isIc ? 0 : v.managedStockQuantity,
            reserved: isIc ? 0 : (v.reservedStock ?? 0),
            image: this.lookupImage((p as any).images),
            exactSku:
              (v.sku?.toLowerCase() ?? '') === lowered || (p.sku?.toLowerCase() ?? '') === lowered,
          });
        }
        return;
      }

      // Simple product: one row, the product-level stock unit. Variants on a
      // non-variable product stay out — they are not stock units here.
      matches.push({
        key: `${p.id}:`,
        productId: p.id,
        productName: p.name,
        productSku: p.sku,
        variantId: null,
        variantName: null,
        sku: p.sku,
        type: 'product',
        available: isIc
          ? 0
          : this.managedAvailable('product', p.managedStockQuantity, p.reservedStock),
        onHand: isIc ? 0 : p.managedStockQuantity,
        reserved: isIc ? 0 : (p.reservedStock ?? 0),
        image: this.lookupImage((p as any).images),
        exactSku: (p.sku?.toLowerCase() ?? '') === lowered,
      });
    };

    // Phase 1 — exact SKU first (indexed equality). With thousands of products
    // a `contains` query ordered by id can bury the exact hit hundreds of rows
    // deep and the old 13-product scan never reached it, so typing a full SKU
    // returned "No products found." Equality uses the sku indexes and finds the
    // buried row no matter how large the catalogue is.
    const exactWhere: Prisma.ProductWhereInput = {
      isActive: true,
      ...(params.availabilityMode
        ? { availabilityMode: params.availabilityMode as any }
        : {}),
      OR: [
        { sku: { equals: q, mode: 'insensitive' } },
        { variants: { some: { sku: { equals: q, mode: 'insensitive' } } } },
      ],
    };
    const exactPage: ProductLookupRow[] = await this.prisma.product.findMany({
      where: exactWhere,
      take: perPage,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: PRODUCT_LOOKUP_SELECT,
    });
    const exactFull = exactPage.length >= perPage;
    for (const p of exactPage) {
      if (matches.length >= perPage) break;
      pushProduct(p);
    }

    // Phase 2 — fuzzy substring to fill the remaining rows. Cursors, not
    // skip/take: fanning a variable product out into its variants changes the
    // row count, so product offsets would drop or repeat rows. Ordered by name
    // (deterministic and useful) with an id tiebreaker; already-seen exact hits
    // are excluded so the two phases never duplicate rows.
    let hasMore = exactFull && matches.length >= perPage;
    if (matches.length < perPage) {
      // Token-based matching (2026-11-03 audit): the WHOLE query used to be
      // one `contains`, so typing a product's full name ("TEST-AUDIT
      // Widget") matched nothing — no single field contains the whole
      // string in the general case. Now EVERY whitespace-separated token
      // must match the name or a SKU (AND of per-token ORs); a single token
      // behaves exactly as the old whole-string contains did.
      const tokens = q.split(/\s+/).filter(Boolean);
      const tokenClauses: Prisma.ProductWhereInput[] = tokens.map((t) => ({
        OR: [
          { name: { contains: t, mode: 'insensitive' } },
          { sku: { contains: t, mode: 'insensitive' } },
          { variants: { some: { sku: { contains: t, mode: 'insensitive' } } } },
        ],
      }));
      const fuzzyWhere: Prisma.ProductWhereInput = {
        isActive: true,
        ...(params.availabilityMode
          ? { availabilityMode: params.availabilityMode as any }
          : {}),
        AND: [
          ...tokenClauses,
          ...(seen.size > 0 ? [{ id: { notIn: [...seen] } }] : []),
        ],
      };

      // Bounded scan: at most two 25-row product pages per keystroke. Enough to
      // fill the 25-row combobox even when every product is variable, small
      // enough to keep a keystroke cheap on a large catalogue.
      const pageSize = Math.min(25, perPage);
      let cursor: string | undefined;
      hasMore = false;
      for (let pages = 0; pages < 2 && matches.length < perPage; pages++) {
        const page: ProductLookupRow[] = await this.prisma.product.findMany({
          where: fuzzyWhere,
          take: pageSize,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          select: PRODUCT_LOOKUP_SELECT,
        });
        if (page.length === 0) break;
        let added = 0;
        for (const p of page) {
          const before = matches.length;
          if (before >= perPage) break;
          pushProduct(p);
          if (matches.length > before) added++;
        }
        // Short page → no more products behind the cursor. A full page while
        // the row cap is hit means there may be more matches left unscanned.
        if (matches.length >= perPage) {
          hasMore = page.length >= pageSize;
          break;
        }
        if (page.length < pageSize || added === 0) break;
        cursor = page[page.length - 1].id;
        // A full page with room still left in the row cap: another page may
        // hold more matches.
        hasMore = true;
      }
      if (matches.length < perPage) hasMore = false;
    }

    // Physical figures for the resolved rows only: ONE grouped aggregate
    // keyed by (productId, variantId), optionally scoped to a warehouse.
    // The groupBy SUMS across every bin row in scope — onHand = Σ quantity,
    // reserved = Σ reservedQuantity, available = Σ (quantity − reserved) —
    // so a unit split across bins reports its true warehouse position
    // (2026-11-02 audit: the picker showed "On Hand 4 · Reserved 0" for a
    // unit actually holding 8 on hand / 4 reserved across bins; the rows
    // also carried no onHand/reserved figures at all until now).
    // Replaces the per-keystroke enrich + groupBy over 50 rows.
    const physicalByKey = new Map<
      string,
      { onHand: number; reserved: number; available: number }
    >();
    if (matches.length > 0) {
      const physical = await this.prisma.physicalInventory.groupBy({
        by: ['productId', 'variantId'],
        where: {
          productId: { in: [...new Set(matches.map((m) => m.productId))] },
          ...(params.warehouseId ? { warehouseId: params.warehouseId } : {}),
        },
        _sum: { quantity: true, reservedQuantity: true },
      });
      for (const s of physical) {
        const onHand = s._sum.quantity ?? 0;
        const reserved = s._sum.reservedQuantity ?? 0;
        physicalByKey.set(`${s.productId}:${s.variantId ?? ''}`, {
          onHand,
          reserved,
          available: onHand - reserved,
        });
      }
    }

    // Exact-SKU hits first, then name matches. A scanner always prints a code.
    matches.sort((a, b) => {
      if (a.exactSku !== b.exactSku) return a.exactSku ? -1 : 1;
      const byName = a.productName.localeCompare(b.productName);
      if (byName !== 0) return byName;
      return (a.sku ?? '').localeCompare(b.sku ?? '');
    });

    const data = matches.map(({ key, exactSku, productSku, ...row }) => {
      const phys = physicalByKey.get(key);
      // No PhysicalInventory rows for this unit → keep the managed figures.
      return phys
        ? {
            ...row,
            onHand: phys.onHand,
            reserved: phys.reserved,
            available: phys.available,
          }
        : row;
    });

    return { data, meta: { total: data.length, perPage, hasMore } };
  }


  async bulkAdjust(
    items: {
      productId?: string;
      variantId?: string;
      comboId?: string;
      quantity: number;
      reason: string;
      confirmDestructive?: boolean;
    }[],
    performedBy?: string,
  ) {
    const results: any[] = [];
    for (const item of items) {
      try {
        const result = await this.adjust(
          item.productId,
          item.quantity,
          item.reason,
          performedBy,
          item.variantId,
          item.comboId,
          item.confirmDestructive,
        );
        results.push({ ...item, success: true, result });
      } catch (err: any) {
        results.push({ ...item, success: false, error: err.message });
      }
    }
    return { results, totalAdjusted: results.filter((r) => r.success).length };
  }

  async valuation(query: ValuationQueryDto) {
    // Physical Inventory Valuation (FIFO CostingLot-based)
    // Returns per-product: physical_qty, lot_remaining_qty, fifo_value, reconciliation_status
    const whereConditions: string[] = ['p."isActive" = true'];
    const params: any[] = [];

    if (query.categoryId) {
      params.push(query.categoryId);
      whereConditions.push(`p."categoryId" = $${params.length}`);
    }
    if (query.search) {
      // SECURITY (2026-10-25): escape LIKE wildcards — a search of "%"
      // used to match every product, and "_" matched any single character.
      const escaped = query.search.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
      params.push(`%${escaped}%`);
      whereConditions.push(`(p.name ILIKE $${params.length} ESCAPE '\\' OR p.sku ILIKE $${params.length} ESCAPE '\\')`);
    }

    const whereClause = whereConditions.length > 0
      ? `WHERE ${whereConditions.join(' AND ')} AND`
      : 'WHERE';

    const sql = `
      WITH pi_agg AS (
        SELECT "productId", SUM(quantity) as total_qty, SUM("reservedQuantity") as total_reserved
        FROM "PhysicalInventory"
        GROUP BY "productId"
      ),
      cl_agg AS (
        SELECT "productId", SUM("remainingQty" * "unitCost") as fifo_value, SUM("remainingQty") as lot_qty
        FROM "CostingLot"
        WHERE "remainingQty" > 0
        GROUP BY "productId"
      )
      SELECT
        p.id, p.name, p.sku, p."standardCost",
        COALESCE(pi_agg.total_qty, 0) as physical_qty,
        COALESCE(pi_agg.total_reserved, 0) as physical_reserved,
        COALESCE(cl_agg.fifo_value, 0) as fifo_value,
        COALESCE(cl_agg.lot_qty, 0) as lot_qty,
        CASE
          WHEN COALESCE(pi_agg.total_qty, 0) != COALESCE(cl_agg.lot_qty, 0)
          THEN 'RECONCILIATION_NEEDED'
          ELSE 'OK'
        END as reconciliation_status
      FROM "Product" p
      LEFT JOIN pi_agg ON pi_agg."productId" = p.id
      LEFT JOIN cl_agg ON cl_agg."productId" = p.id
      ${whereClause} COALESCE(pi_agg.total_qty, 0) > 0
      ORDER BY p.name ASC
    `;

    const rows = await this.prisma.$queryRawUnsafe<any[]>(sql, ...params);

    let totalValue = 0;
    let totalPhysicalQty = 0;
    let totalLotQty = 0;
    const items: any[] = [];

    for (const row of rows) {
      const fifoValue = Number(row.fifo_value);
      const lotQty = Number(row.lot_qty);
      totalValue += fifoValue;
      totalPhysicalQty += Number(row.physical_qty);
      totalLotQty += lotQty;
      items.push({
        id: row.id,
        type: 'product',
        name: row.name,
        sku: row.sku,
        physicalQty: Number(row.physical_qty),
        physicalReserved: Number(row.physical_reserved),
        lotRemainingQty: lotQty,
        // unitCost is the TRUE FIFO average of the remaining lots
        // (fifoValue / lotQty) — it used to carry the product's
        // standardCost, so a product whose lots cost ৳960 apiece reported
        // a ৳0.00 "unit cost" whenever standardCost was unset (2026-11-02
        // audit). standardCost is now exposed under its own name.
        unitCost: lotQty > 0 ? fifoValue / lotQty : 0,
        standardCost: Number(row.standardCost) || 0,
        fifoValue,
        reconciliationStatus: row.reconciliation_status,
      });
    }

    return {
      items,
      totalValue,
      totalPhysicalQty,
      totalLotQty,
      count: items.length,
      type: 'physical_inventory_valuation',
    };
  }

  async managedStockValue(query: ValuationQueryDto) {
    // Managed Stock Value (lightweight, standardCost-based)
    const where: any = { isActive: true, availabilityMode: 'MANAGED_STOCK' };
    if (query.categoryId) where.categoryId = query.categoryId;
    if (query.search) {
      where.OR = [
        { name: { contains: query.search, mode: 'insensitive' } },
        { sku: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const products = await this.prisma.product.findMany({
      where,
      select: {
        id: true,
        name: true,
        sku: true,
        managedStockQuantity: true,
        standardCost: true,
        variants: {
          select: {
            id: true,
            sku: true,
            managedStockQuantity: true,
          },
        },
      },
    });

    let totalValue = 0;
    let totalStock = 0;
    const items: any[] = [];

    for (const product of products) {
      const cost = Number(product.standardCost) || 0;
      if (product.variants.length > 0) {
        for (const v of product.variants) {
          totalValue += cost * v.managedStockQuantity;
          totalStock += v.managedStockQuantity;
          items.push({
            id: v.id,
            type: 'variant',
            sku: v.sku,
            stock: v.managedStockQuantity,
            unitCost: cost,
            totalValue: cost * v.managedStockQuantity,
          });
        }
      } else {
        totalValue += cost * product.managedStockQuantity;
        totalStock += product.managedStockQuantity;
        items.push({
          id: product.id,
          type: 'product',
          name: product.name,
          sku: product.sku,
          stock: product.managedStockQuantity,
          unitCost: cost,
          totalValue: cost * product.managedStockQuantity,
        });
      }
    }

    return { items, totalValue, totalStock, count: items.length, type: 'managed_stock_value' };
  }

  /**
   * Reports — Dead stock (2026-11-02): products still holding stock whose
   * last movement in EITHER ledger is older than the window (or which have
   * never moved at all). The Reports tab previously queried return logs and
   * labelled them dead stock; this is the real computation.
   */
  async deadStock(days = 180) {
    const windowDays = Math.min(3650, Math.max(1, days || 180));
    const cutoff = new Date(Date.now() - windowDays * 86_400_000);

    const [physicalSums, physicalLast, managedLast, products] = await Promise.all([
      this.prisma.physicalInventory.groupBy({
        by: ['productId'],
        _sum: { quantity: true },
      }),
      this.prisma.physicalInventoryLedger.groupBy({
        by: ['productId'],
        _max: { createdAt: true },
      }),
      this.prisma.managedStockLedger.groupBy({
        by: ['productId'],
        _max: { performedAt: true },
      }),
      this.prisma.product.findMany({
        where: { isActive: true },
        select: {
          id: true,
          name: true,
          sku: true,
          images: true,
          standardCost: true,
          managedStockQuantity: true,
        },
      }),
    ]);

    const physQty = new Map(physicalSums.map((r) => [r.productId, r._sum.quantity ?? 0]));
    const lastMove = new Map<string, Date>();
    for (const r of physicalLast) {
      if (r.productId && r._max.createdAt) lastMove.set(r.productId, r._max.createdAt);
    }
    for (const r of managedLast) {
      const d = r._max.performedAt;
      if (!d || !r.productId) continue;
      const prev = lastMove.get(r.productId);
      if (!prev || d > prev) lastMove.set(r.productId, d);
    }

    const rows = products
      .map((p) => {
        const physicalQty = physQty.get(p.id) ?? 0;
        const managedQty = p.managedStockQuantity ?? 0;
        const last = lastMove.get(p.id) ?? null;
        return { p, physicalQty, managedQty, last };
      })
      .filter(({ physicalQty, managedQty, last }) => {
        if (physicalQty <= 0 && managedQty <= 0) return false;
        return !last || last < cutoff;
      })
      .map(({ p, physicalQty, managedQty, last }) => {
        const basisQty = physicalQty > 0 ? physicalQty : managedQty;
        const firstImage = Array.isArray(p.images) && p.images.length ? p.images[0] : null;
        return {
          productId: p.id,
          name: p.name,
          sku: p.sku,
          image: typeof firstImage === 'string' ? firstImage : null,
          managedQty,
          physicalQty,
          lastMovementAt: last,
          daysSinceMovement: last
            ? Math.floor((Date.now() - last.getTime()) / 86_400_000)
            : null,
          totalValue: basisQty * Number(p.standardCost ?? 0),
        };
      })
      .sort((a, b) => (b.daysSinceMovement ?? 1e9) - (a.daysSinceMovement ?? 1e9));

    return { data: rows, days: windowDays, total: rows.length };
  }

  /**
   * Reports — Fast moving (2026-11-02): per-product SOLD quantities
   * aggregated across both ledgers (physical order-fulfilment deductions +
   * managed ORDER_DEDUCTION rows), newest sale first tie-break by volume.
   * The tab previously listed raw sale-log rows, one per movement.
   */
  async fastMoving(limit = 50) {
    const cap = Math.min(200, Math.max(1, limit || 50));
    const [physical, managed] = await Promise.all([
      this.prisma.physicalInventoryLedger.groupBy({
        by: ['productId'],
        where: {
          direction: 'OUT',
          type: { in: ['sale', 'SALE', 'order_fulfilled', 'ORDER_FULFILLED', 'DEDUCTION'] },
        },
        _sum: { quantity: true },
        _max: { createdAt: true },
        _count: true,
      }),
      this.prisma.managedStockLedger.groupBy({
        by: ['productId'],
        where: { type: 'ORDER_DEDUCTION' as any },
        _sum: { quantity: true },
        _max: { performedAt: true },
        _count: true,
      }),
    ]);

    const merged = new Map<
      string,
      { qty: number; movements: number; lastSoldAt: Date | null }
    >();
    const fold = (id: string | null, qty: number, count: number, last: Date | null) => {
      if (!id) return;
      const cur = merged.get(id) ?? { qty: 0, movements: 0, lastSoldAt: null };
      cur.qty += Math.abs(qty || 0);
      cur.movements += count || 0;
      if (last && (!cur.lastSoldAt || last > cur.lastSoldAt)) cur.lastSoldAt = last;
      merged.set(id, cur);
    };
    for (const r of physical) fold(r.productId, r._sum.quantity ?? 0, r._count, r._max.createdAt);
    for (const r of managed) fold(r.productId, r._sum.quantity ?? 0, r._count, r._max.performedAt);

    const ids = [...merged.keys()];
    const products = ids.length
      ? await this.prisma.product.findMany({
          where: { id: { in: ids } },
          select: { id: true, name: true, sku: true, images: true, basePrice: true },
        })
      : [];
    const byId = new Map(products.map((p) => [p.id, p]));

    const rows = ids
      .map((id) => {
        const p = byId.get(id);
        const m = merged.get(id)!;
        const firstImage =
          p && Array.isArray(p.images) && p.images.length ? p.images[0] : null;
        return {
          productId: id,
          name: p?.name ?? '—',
          sku: p?.sku ?? '—',
          image: typeof firstImage === 'string' ? firstImage : null,
          qtySold: m.qty,
          movements: m.movements,
          lastSoldAt: m.lastSoldAt,
          price: p ? Number(p.basePrice ?? 0) : 0,
        };
      })
      .sort((a, b) => b.qtySold - a.qtySold)
      .slice(0, cap);

    return { data: rows, total: rows.length };
  }

  /**
   * Reports — Stock aging (2026-11-02): per product, the OLDEST still-open
   * FIFO costing lot decides the age; quantity/value sum over open lots.
   * The tab previously listed plain stock figures with no age at all.
   */
  async stockAging() {
    const lots = await this.prisma.costingLot.findMany({
      where: { remainingQty: { gt: 0 } },
      select: {
        productId: true,
        receivedAt: true,
        remainingQty: true,
        unitCost: true,
      },
      orderBy: { receivedAt: 'asc' },
    });

    const perProduct = new Map<
      string,
      { oldest: Date; qty: number; value: number; lots: number }
    >();
    for (const lot of lots) {
      const cur = perProduct.get(lot.productId) ?? {
        oldest: lot.receivedAt,
        qty: 0,
        value: 0,
        lots: 0,
      };
      if (lot.receivedAt < cur.oldest) cur.oldest = lot.receivedAt;
      cur.qty += lot.remainingQty;
      cur.value += lot.remainingQty * Number(lot.unitCost ?? 0);
      cur.lots += 1;
      perProduct.set(lot.productId, cur);
    }

    const ids = [...perProduct.keys()];
    const products = ids.length
      ? await this.prisma.product.findMany({
          where: { id: { in: ids } },
          select: { id: true, name: true, sku: true, images: true },
        })
      : [];
    const byId = new Map(products.map((p) => [p.id, p]));

    const rows = ids
      .map((id) => {
        const p = byId.get(id);
        const a = perProduct.get(id)!;
        const firstImage =
          p && Array.isArray(p.images) && p.images.length ? p.images[0] : null;
        return {
          productId: id,
          name: p?.name ?? '—',
          sku: p?.sku ?? '—',
          image: typeof firstImage === 'string' ? firstImage : null,
          stockQty: a.qty,
          lotCount: a.lots,
          oldestReceivedAt: a.oldest,
          daysInStock: Math.max(
            0,
            Math.floor((Date.now() - a.oldest.getTime()) / 86_400_000),
          ),
          totalValue: a.value,
        };
      })
      .sort((a, b) => b.daysInStock - a.daysInStock);

    return { data: rows, total: rows.length };
  }

  async getLedger(query: LedgerQueryDto) {
    return this.managedStockLedgerService.find({
      productId: query.productId,
      variantId: query.variantId,
      type: query.type,
      // LedgerQueryDto now validates both fields against the real Prisma
      // enums, so the old `as any` cast is gone (2026-11-03).
      referenceType: query.referenceType,
      referenceId: query.referenceId,
      page: query.page,
      perPage: query.perPage,
    });
  }

  /**
   * Move stock between two warehouses.
   *
   * Correctness rules this method now upholds:
   *  · A variable product must be transferred AT VARIANT level — a product-level
   *    transfer creates PhysicalInventory rows with variantId NULL that no
   *    variant can ever consume (orphaned stock).
   *  · Source deduction always goes through StockService.deductPhysical, so
   *    the availability checks (ALWAYS_IN/OUT_OF_STOCK) and the reserved-aware
   *    ledger are identical whether or not a source bin was named. A transfer
   *    never reserved anything, so reservedQuantity is left alone.
   *  · The deduction is guarded: a concurrent movement cannot drive the bin
   *    negative.
   *  · FIFO costing must cover the whole movement. A cost shortfall surfaces as
   *    a PARTIAL transfer, never a silent COMPLETED one with lost valuation.
   *  · Idempotency is enforced INSIDE the transaction (unique key + P2002
   *    recovery), so two concurrent requests with one key cannot both execute.
   */
  async transfer(
    dto: StockTransferDto,
    performedBy?: string,
    tx?: Prisma.TransactionClient,
  ) {
    if (!tx) {
      const drizzleTransfer = this.drizzleHarderWrite('inventory.transfer');
      if (drizzleTransfer) {
        try {
          const transferred = await drizzleTransfer.repository.transfer(
            drizzleTransfer.tenantId,
            dto,
            performedBy,
          );
          this.publishInventory('transfer_completed', dto.productId);
          return transferred;
        } catch (err) {
          this.rethrowTransferShortfall(err);
        }
      }
    }
    const prisma = tx ?? this.prisma;

    const [product, sourceWarehouse, destWarehouse] = await Promise.all([
      prisma.product.findFirst({
        where: { id: dto.productId },
        select: { id: true, name: true, managedStockQuantity: true, type: true },
      }),
      prisma.warehouse.findFirst({ where: { id: dto.sourceLocation } }),
      prisma.warehouse.findFirst({
        where: { id: dto.destinationLocation },
      }),
    ]);
    if (!product) throw new NotFoundException('Product not found');
    if (!sourceWarehouse) {
      throw new NotFoundException(
        `Source warehouse ${dto.sourceLocation} not found`,
      );
    }
    if (!destWarehouse) {
      throw new NotFoundException(
        `Destination warehouse ${dto.destinationLocation} not found`,
      );
    }

    // Same-warehouse transfer (2026-11-02 audit): moving stock from a
    // warehouse to itself is a no-op that still wrote a header, two ledger
    // legs and a costing-lot round-trip. Reject it at the edge.
    if (dto.sourceLocation === dto.destinationLocation) {
      throw new BadRequestException(
        'Source and destination warehouses must be different',
      );
    }

    // Variable products hold their stock on variants. A transfer without a
    // variantId would write PhysicalInventory rows with variantId NULL that no
    // variant can ever consume — stock that exists in the warehouse but is
    // invisible to (and undeductible by) every variant-level path. Same guard
    // as the physical-adjust path (physical-inventory.controller.ts).
    if (!dto.variantId && product.type === 'variable') {
      throw new BadRequestException(
        'Variable products use variant-level stock management. Select a specific variant to transfer instead.',
      );
    }

    // A mismatched variantId would move variant A's stock while labelling the
    // transfer as product B — corrupt ledger + costing lineage. The picker only
    // ever emits matched pairs, but the API must not trust it.
    if (dto.variantId) {
      const variant = await prisma.productVariant.findFirst({
        where: { id: dto.variantId },
        select: { id: true, productId: true, sku: true },
      });
      if (!variant) throw new NotFoundException('Variant not found');
      if (variant.productId !== dto.productId) {
        throw new BadRequestException(
          `Variant ${variant.sku} does not belong to the selected product.`,
        );
      }
    }

    // Idempotency key: optional at the edge (StockTransferDto). A caller
    // that supplies none — or only whitespace, which @IsNotEmpty cannot
    // catch — gets a fresh server-generated key, so the call is its own
    // transfer. An empty key must never reach the unique column: every
    // empty-keyed transfer would collapse into the first one (2026-11-02
    // audit §A.16).
    const idempotencyKey: string = dto.idempotencyKey?.trim()
      ? (dto.idempotencyKey as string)
      : randomUUID();
    const effectiveDto: StockTransferDto & { idempotencyKey: string } = {
      ...dto,
      idempotencyKey,
    };

    // Idempotency check — INSIDE the transaction, so two concurrent requests
    // carrying the same key cannot both pass it. The unique index on
    // idempotencyKey is the real arbiter; P2002 is handled below.
    const existing = await prisma.stockTransfer.findFirst({
      where: { idempotencyKey },
    });
    if (existing) return existing;

    try {
      const transferred = await this.executeTransfer(effectiveDto, product, sourceWarehouse, destWarehouse, performedBy, prisma);
      if (!tx) this.publishInventory('transfer_completed', dto.productId);
      return transferred;
    } catch (err) {
      // Two concurrent requests, same key: this one lost the unique index
      // race. The winner's transfer IS the answer — return it rather than
      // reporting a failure for a movement that already happened.
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002' &&
        this.isStockTransferIdempotencyConflict(err)
      ) {
        const winner = await this.prisma.stockTransfer.findFirst({
          where: { idempotencyKey },
        });
        if (winner) return winner;
      }
      throw err;
    }
  }

  /**
   * Was this unique violation on StockTransfer.idempotencyKey (as opposed to
   * some other constraint failing in the same transaction)?
   */
  private isStockTransferIdempotencyConflict(
    err: Prisma.PrismaClientKnownRequestError,
  ): boolean {
    const target = (err.meta as { target?: unknown } | undefined)?.target;
    const fields = Array.isArray(target) ? target.map(String) : [String(target ?? '')];
    return fields.some((f) => f.includes('idempotencyKey'));
  }

  private async executeTransfer(
    dto: StockTransferDto & { idempotencyKey: string },
    product: { id: string; name: string },
    sourceWarehouse: { id: string; name: string },
    destWarehouse: { id: string; name: string },
    performedBy: string | undefined,
    prisma: Prisma.TransactionClient,
  ) {
    // Create StockTransfer header
    const transfer = await prisma.stockTransfer.create({
      data: {
        idempotencyKey: dto.idempotencyKey,
        sourceWarehouseId: dto.sourceLocation,
        destWarehouseId: dto.destinationLocation,
        status: 'IN_PROGRESS',
        notes: dto.notes,
        performedBy,
      },
    });

    const result = {
      id: transfer.id,
      productId: product.id,
      productName: product.name,
      quantity: dto.quantity,
      source: dto.sourceLocation,
      destination: dto.destinationLocation,
    };

    // Consume FIFO costing lots from source warehouse with exact lineage.
    // This runs BEFORE the physical moves so a cost shortfall aborts the whole
    // transfer (nothing has moved yet) rather than leaving stock moved with no
    // cost basis.
    let consumedLots: {
      lotId: string;
      quantity: number;
      unitCost: Prisma.Decimal;
    }[];
    try {
      consumedLots = await this.costingLotService.consumeFIFO({
        productId: dto.productId,
        variantId: dto.variantId ?? null,
        warehouseId: dto.sourceLocation,
        quantity: dto.quantity,
        type: 'TRANSFER_OUT',
        referenceType: 'STOCK_TRANSFER',
        referenceId: transfer.id,
        tx: prisma,
      });
    } catch (err) {
      // Costing lots do not cover the movement. Record the transfer as
      // PARTIAL (visible to reconciliation + the transfers screen) and tell the
      // caller the stock was NOT moved — never a silent COMPLETED transfer with
      // understated valuation.
      if (err instanceof CostingLotShortfallError) {
        await prisma.stockTransfer.update({
          where: { id: transfer.id },
          data: {
            status: 'PARTIAL',
            completedAt: new Date(),
            notes:
              `${dto.notes ?? ''} — not executed: ${err.shortfall} of ${dto.quantity} unit(s) have no cost basis at ${sourceWarehouse.name}. ${err.message}`.trim(),
          },
        });
      }
      throw err;
    }

    // Deduct physical stock from the source.
    //
    // ONE path for both cases: with a source bin the stock comes from that bin,
    // without one the warehouse's PhysicalInventory rows supply it. deductPhysical
    // is the single gateway (availability checks + guarded decrement +
    // reserved-aware ledger), so the no-bin case can no longer diverge from the
    // bin case.
    //
    // consumesReservation:false — a transfer moves stock that was never
    // reserved, so reservedQuantity must stay untouched (see operatePhysical).
    await this.stockService.deductPhysical({
      productId: dto.productId,
      variantId: dto.variantId,
      quantity: dto.quantity,
      warehouseId: dto.sourceLocation,
      binLocationId: dto.sourceBinId,
      reference: `Transfer ${transfer.id} to ${destWarehouse.name}`,
      performedBy,
      ledgerType: 'TRANSFER_OUT',
      consumesReservation: false,
      tx: prisma,
    });

    // Create destination CostingLots with exact cost from source
    for (const consumed of consumedLots) {
      const destLotNumber = `TRF-${transfer.id.slice(0, 8)}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const consumption = await prisma.costingLotConsumption.findFirst({
        where: {
          costingLotId: consumed.lotId,
          type: 'TRANSFER_OUT',
          referenceType: 'STOCK_TRANSFER',
          referenceId: transfer.id,
        },
        select: { id: true },
      });
      await prisma.costingLot.create({
        data: {
          productId: dto.productId,
          variantId: dto.variantId,
          warehouseId: dto.destinationLocation,
          lotNumber: destLotNumber,
          unitCost: consumed.unitCost,
          totalCost: consumed.unitCost.mul(consumed.quantity),
          quantity: consumed.quantity,
          remainingQty: consumed.quantity,
          receivedAt: new Date(),
          transferId: transfer.id,
          sourceConsumptionId: consumption?.id,
        },
      });
    }

    // Add physical stock to destination
    await this.stockService.addPhysical({
      productId: dto.productId,
      variantId: dto.variantId,
      quantity: dto.quantity,
      warehouseId: dto.destinationLocation,
      binLocationId: dto.destinationBinId,
      reference: `Transfer ${transfer.id} from ${sourceWarehouse.name}`,
      performedBy,
      ledgerType: 'TRANSFER_IN',
      tx: prisma,
    });

    await prisma.inventoryLog.create({
      data: {
        productId: dto.productId,
        variantId: dto.variantId,
        quantity: dto.quantity,
        type: 'transfer',
        reason: `Transferred ${dto.quantity} units from ${sourceWarehouse.name} to ${destWarehouse.name}${dto.notes ? ': ' + dto.notes : ''}`,
        performedBy,
      },
    });

    // Mark transfer complete
    await prisma.stockTransfer.update({
      where: { id: transfer.id },
      data: { status: 'COMPLETED', completedAt: new Date() },
    });

    return result;
  }

  /**
   * Statuses that identify a transfer REQUEST as opposed to a transfer that
   * transfer() executed (those end up IN_PROGRESS → COMPLETED). A request
   * moves REQUESTED → APPROVING → FULFILLED, or → REJECTED / APPROVAL_FAILED.
   */
  private static readonly REQUEST_STATUSES = [
    'REQUESTED',
    'APPROVING',
    'FULFILLED',
    'REJECTED',
    'APPROVAL_FAILED',
  ];

  private async attachRequesters<T extends { requestedBy: string | null }>(
    rows: T[],
  ): Promise<Array<T & { requestedByUser: { id: string; firstName: string; lastName: string; email: string } | null }>> {
    const ids = [...new Set(rows.map((r) => r.requestedBy).filter(Boolean))] as string[];
    const users = ids.length
      ? await this.prisma.userProfile.findMany({
          where: { id: { in: ids } },
          select: { id: true, firstName: true, lastName: true, email: true },
        })
      : [];
    const byId = new Map(users.map((u) => [u.id, u]));
    return rows.map((row) => ({
      ...row,
      requestedByUser: row.requestedBy ? byId.get(row.requestedBy) ?? null : null,
    }));
  }

  /**
   * POS transfer requests, newest first (pending + recently handled).
   *
   * Paginated: an unpaginated `take: 100` silently truncates once more than
   * 100 requests exist, so an older pending request becomes invisible and can
   * never be approved. The caller gets a page plus meta like every other list
   * endpoint here.
   */
  async listTransferRequests(page = 1, perPage = 20) {
    perPage = Math.min(100, Math.max(1, Math.floor(perPage) || 20));
    const drizzle = this.drizzleRead();
    const drizzleRead = async (
      repository: InventoryDrizzleRepository,
      tenantId: string,
    ) => {
      const { data, total } = await repository.listTransferRequests(
        tenantId, page, perPage, InventoryService.REQUEST_STATUSES,
      );
      return {
        data,
        meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
      };
    };
    if (drizzle) {
      return drizzleRead(drizzle.repository, drizzle.tenantId);
    }
    const prismaRead = async () => {
    const where = { status: { in: InventoryService.REQUEST_STATUSES } };
    const [rows, total] = await Promise.all([
      this.prisma.stockTransfer.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * perPage,
        take: perPage,
        include: {
          sourceWarehouse: { select: { id: true, name: true, type: true } },
          destWarehouse: { select: { id: true, name: true, type: true } },
          items: {
            include: {
              product: { select: { id: true, name: true, sku: true } },
              variant: { select: { id: true, sku: true } },
            },
            orderBy: { createdAt: 'asc' },
          },
        },
      }),
      this.prisma.stockTransfer.count({ where }),
    ]);
    return {
      data: await this.attachRequesters(rows),
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'inventory.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => drizzleRead(repo, tenantId) : null,
      ) ?? prismaRead()
    );
  }

  private async getTransferRequest(id: string) {
    const row = await this.prisma.stockTransfer.findFirst({
      where: { id },
      include: {
        sourceWarehouse: { select: { id: true, name: true, type: true } },
        destWarehouse: { select: { id: true, name: true, type: true } },
        items: {
          include: {
            product: { select: { id: true, name: true, sku: true } },
            variant: { select: { id: true, sku: true } },
          },
        },
      },
    });
    if (!row) throw new NotFoundException('Transfer request not found');
    const [enriched] = await this.attachRequesters([row]);
    return enriched;
  }

  /**
   * Execute a POS transfer request: claims it with a compare-and-swap so two
   * approvers can never both move the stock, then runs the regular transfer()
   * pipeline (source deduction + ledger + FIFO costing lots + destination add)
   * once per item — ALL ITEMS IN ONE TRANSACTION, so a failure on item N cannot
   * leave items 1..N-1 already moved.
   */
  async approveTransferRequest(id: string, performedBy: string) {
    const drizzleApprove = this.drizzleHarderWrite('inventory.transfer');
    if (drizzleApprove) {
      try {
        const approved = await drizzleApprove.repository.approveTransferRequest(
          drizzleApprove.tenantId,
          id,
          performedBy,
        );
        this.publishInventory('transfer_request_approved', id);
        return approved;
      } catch (err) {
        this.rethrowTransferShortfall(err);
      }
    }
    // Claim → move every item → confirm, all inside ONE transaction.
    //
    // Previously each item ran its own transaction, so an N-item request that
    // failed on item N had already moved N-1 items' stock: a rejected shelf
    // quantity left the source warehouse short with no way to unwind it, and
    // the request was left APPROVAL_FAILED with a partial movement nobody could
    // reconcile. One transaction means all-or-nothing: a failure rolls back
    // every deduction, destination add and costing-lot movement together.
    const executed: string[] = [];
    let requestItems: any[] = [];
    try {
      await this.prisma.$transaction(async (tx) => {
        const request = await tx.stockTransfer.findFirst({
          where: { id },
          include: { items: true },
        });
        if (!request) throw new NotFoundException('Transfer request not found');
        if (request.items.length === 0) {
          throw new BadRequestException('Transfer request has no items to move');
        }
        if (request.status !== 'REQUESTED') {
          throw new ConflictException(
            `Transfer request is already ${request.status.toLowerCase().replace('_', ' ')}`,
          );
        }
        requestItems = request.items;

        // Compare-and-swap claim: two approvers can never both move the stock.
        const claimed = await tx.stockTransfer.updateMany({
          where: { id, status: 'REQUESTED' },
          data: { status: 'APPROVING' },
        });
        if (claimed.count !== 1) {
          throw new ConflictException('Transfer request was already handled');
        }

        for (const item of request.items) {
          const movement = await this.transfer(
            {
              productId: item.productId,
              variantId: item.variantId ?? undefined,
              sourceLocation: request.sourceWarehouseId,
              destinationLocation: request.destWarehouseId,
              quantity: item.quantity,
              notes: `Approved POS transfer request ${request.id}`,
              idempotencyKey: `APPROVE_${request.id}_${item.id}`,
            },
            performedBy,
            tx,
          );
          executed.push(movement.id as string);
        }

        await tx.stockTransfer.update({
          where: { id },
          data: {
            status: 'FULFILLED',
            completedAt: new Date(),
            notes: `${request.notes ?? ''} — fulfilled: ${executed.join(', ')}`.trim(),
          },
        });
      });
    } catch (err) {
      // The movement transaction rolled back, so no stock moved. The request is
      // closed out explicitly (outside the rolled-back transaction) so it is
      // never silently left APPROVING and re-approvable.
      const failure = (err as Error).message ?? 'unknown error';
      await this.prisma.stockTransfer.updateMany({
        where: { id, status: { in: ['REQUESTED', 'APPROVING'] } },
        data: {
          status: 'APPROVAL_FAILED',
          notes: `approval failed, no stock moved (0/${requestItems.length || '?'} item(s)): ${failure}`.trim(),
        },
      });
      throw err;
    }

    this.publishInventory('transfer_request_approved', id);
    return this.getTransferRequest(id);
  }

  async rejectTransferRequest(id: string, performedBy: string, reason?: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const rejected = await drizzle.repository.rejectTransferRequest(
        drizzle.tenantId,
        id,
        performedBy,
        reason,
      );
      this.publishInventory('transfer_request_rejected', id);
      return rejected;
    }
    const request = await this.prisma.stockTransfer.findFirst({
      where: { id },
      select: { id: true, status: true, notes: true },
    });
    if (!request) throw new NotFoundException('Transfer request not found');

    const detail = [
      'rejected',
      reason?.trim() ? `reason: ${reason.trim()}` : null,
      `by ${performedBy}`,
    ]
      .filter(Boolean)
      .join(', ');

    const updated = await this.prisma.stockTransfer.updateMany({
      where: { id, status: 'REQUESTED' },
      data: {
        status: 'REJECTED',
        notes: `${request.notes ?? ''} — ${detail}`.trim(),
      },
    });
    if (updated.count !== 1) {
      throw new ConflictException(
        `Transfer request is already ${request.status.toLowerCase().replace('_', ' ')}`,
      );
    }

    this.publishInventory('transfer_request_rejected', id);
    return this.getTransferRequest(id);
  }
}
