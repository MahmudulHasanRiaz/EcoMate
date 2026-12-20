
import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  Logger,
  Inject,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { dhakaDateParts } from '../common/utils/dhaka-time';
import { StockService } from '../stock/stock.service';
import { StockRouterService } from '../stock/stock-router.service';
import { CreatePosOrderDto } from './dto/create-pos-order.dto';

import {
  ValidateStockDto,
  StockValidationResult,
  StockValidationItemResult,
  AlternativeSourceDto,
} from './dto/validate-stock.dto';
import { CreatePosTransferRequestDto } from './dto/create-transfer-request.dto';
import { MediaResolverService } from '../media/media-resolver.service';
import { TrackingCaptureService } from '../tracking/tracking-capture.service';
import { TrackingSettingsService } from '../tracking/tracking-settings.service';


import { Prisma } from '@prisma/client';
import { CommissionsService } from '../commissions/commissions.service';
import { CustomerAddressService } from '../customers/customer-address.service';
import { SalesChannelService } from '../sales-channel/sales-channel.service';

import { PaymentJournalService } from '../accounting/payment-journal.service';
import { CentralAuthClient } from '../auth/central-auth.client';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  PosDrizzleRepository,
  selectPosReads,
  selectPosCustomerLookupCreate,
  selectPosTransferRequest,
} from './pos-drizzle.repository';
import {
  PosSaleDrizzleRepository,
  selectPosSaleCreate,
} from './pos-sale-drizzle.repository';
import { CacheService } from '../cache/cache.service';
import { getTenantContext } from '../tenancy/tenant-context';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import { StockStatusSyncService } from '../stores/sync/stock-status-sync.service';
import {
  laneDPinned,
  type LaneDPinnedClient,
} from '../common/lane-d-pinned-drizzle.repository';

export interface PosActor {
  role?: string | null;
  permissions?: string[] | null;
}

/**
 * A whole-cart discount (100% / flat = subtotal / item discounts
 * summing to the subtotal) makes the sale free. Only
 * admin/superadmin or an explicit `apply_discounts` grant may do
 * that; a plain cashier/employee POS session may not.
 */
export function canGiveFullDiscount(actor?: PosActor | null): boolean {
  if (!actor) return false;
  if (actor.role === 'admin' || actor.role === 'superadmin') return true;
  return Array.isArray(actor.permissions) &&
    actor.permissions.includes('apply_discounts');
}

@Injectable()
export class PosOrdersService {
  private readonly logger = new Logger(PosOrdersService.name);

  /**
   * Numeric stand-in for "unlimited" stock in POS responses. The till's
   * contract is numeric (_showroomStock/_showroomAvailable, quantity caps),
   * so an ALWAYS_IN_STOCK product reports this sentinel instead of null.
   */
  private static readonly ALWAYS_IN_STOCK_QTY = 999_999;

  private readonly db: LaneDPinnedClient;

  constructor(
    private readonly prisma: PrismaService,
    private readonly stock: StockService,
    private readonly stockRouter: StockRouterService,
    @Inject(ConfigService) private config: ConfigService,
    private readonly mediaResolver: MediaResolverService,
    private readonly trackingCapture: TrackingCaptureService,
    private readonly trackingSettings: TrackingSettingsService,
    private readonly commissionsService: CommissionsService,
    private readonly customerAddressService: CustomerAddressService,
    private readonly salesChannelService: SalesChannelService,
    // Phase 2 — auto-journal for counter-sale receipts. Optional so existing
    // unit tests that build PosOrdersService without it keep working.
    @Optional()
    private readonly paymentJournal?: PaymentJournalService,
    // Identity collapse (2026-12-07): customers are profiles with NO org
    // membership — findCustomerByPhone excludes members via the bulk
    // list. @Optional so unit specs keep working.
    @Optional()
    private readonly centralAuth?: CentralAuthClient,
    // Drizzle read path (packet11-E, 'pos.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    // Packet24-C 'pos.sale-create': post-commit cache/notify twins of
    // the StockService legs (global CacheModule / StoresModule).
    @Optional() private readonly cache?: CacheService,
    @Optional() private readonly stockStatus?: StockStatusSyncService,
    @Optional() @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {

    this.db = laneDPinned(database, prisma);
    this.drizzleReads = database
      ? new PosDrizzleRepository(database)
      : undefined;
    this.drizzleSale = database
      ? new PosSaleDrizzleRepository(database)
      : undefined;
  }
  private readonly drizzleReads?: PosDrizzleRepository;
  private readonly drizzleSale?: PosSaleDrizzleRepository;
  private drizzleRead() {
    return selectPosReads(this.flags, this.drizzleReads);
  }

  private mediaUrls(value: unknown): string[] {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed ? [trimmed] : [];
    }
    if (Array.isArray(value)) {
      return value.flatMap((entry) => this.mediaUrls(entry));
    }
    if (!value || typeof value !== 'object') return [];

    const record = value as Record<string, unknown>;
    for (const candidate of [record.url, record.src, record.path]) {
      const resolved = this.mediaUrls(candidate);
      if (resolved.length > 0) return resolved;
    }
    return [];
  }

  private async enrichProductMedia(products: any[]): Promise<void> {
    const urls = new Set<string>();
    for (const product of products) {
      this.mediaUrls(product.images).forEach((url) => urls.add(url));
      this.mediaUrls(product.image).forEach((url) => urls.add(url));
      for (const variant of product.variants || []) {
        this.mediaUrls(variant.images).forEach((url) => urls.add(url));
        this.mediaUrls(variant.image).forEach((url) => urls.add(url));
      }
    }
    if (urls.size === 0) return;

    const resolved = await this.mediaResolver.resolve([...urls]);
    for (const product of products) {
      const metadata: Record<string, unknown> = {};
      const productUrls = [
        ...this.mediaUrls(product.images),
        ...this.mediaUrls(product.image),
      ];
      for (const variant of product.variants || []) {
        productUrls.push(
          ...this.mediaUrls(variant.images),
          ...this.mediaUrls(variant.image),
        );
      }
      for (const url of productUrls) {
        if (resolved[url]) metadata[url] = resolved[url];
      }
      product._mediaMeta = metadata;
    }
  }

  private getEmailDomain(): string {
    const appUrl = this.config.get<string>('APP_URL') || '';
    try {
      const host = new URL(appUrl).hostname;
      return host || 'localhost';
    } catch {
      return appUrl.replace(/^https?:\/\//, '').split(':')[0] || 'localhost';
    }
  }

  

  /**
   * Validate all items and return authoritative priced items fetched from the DB.
   * Must be called inside a Prisma transaction (tx) to close the TOCTOU window.
   */
  

  /**
   * Server-side availability gate for create(). Until now a POS sale was
   * "enforced" only as a side effect of the deduction throwing deep in
   * the stock engine — ALWAYS_OUT_OF_STOCK products were never blocked at
   * all (the router skips both engines for them, so nothing threw), and
   * mode-blind paths could pass an INVENTORY_CONTROLLED line against the
   * managed counters. Every line (combo lines expanded to components) is
   * checked against the layer its product's own availabilityMode sells
   * from (owner rule):
   *   MANAGED_STOCK        → managed available, when the product tracks
   *                          stock (manageStock); untracked products are
   *                          not gated, mirroring the engine
   *   INVENTORY_CONTROLLED → physical available at the line's own
   *                          warehouse; unsellable while IM is off
   *   ALWAYS_IN_STOCK      → always sellable
   *   ALWAYS_OUT_OF_STOCK  → never sellable
   * Quantities aggregate per product/variant/warehouse first, so split
   * lines cannot jointly oversell.
   */
  

  

  /**
   * Validates that provided payments sum exactly to the order total.
   * POS orders always set PAID status, so exact reconciliation is required.
   * When no payments are provided, a single CASH payment for the full total
   * is created by the caller (always exact).
   */
  

  

  private async getDescendantCategoryIds(
    categoryId: string,
  ): Promise<string[]> {
    const d = this.drizzleRead();
    return d.repository.descendantCategoryIds(d.tenantId, categoryId);
  }

  async findCustomerByPhone(phone: string) {
    // Identity collapse (2026-12-07): the profile stores no role —
    // a "customer" is a profile with NO org membership. A staff member
    // sharing the phone must not match as the customer.
    // Packet40-D 'pos.customer-lookup-create' dual-path (flag OFF).
    const dCust = selectPosCustomerLookupCreate(this.flags, this.drizzleReads);
    const candidates = (await dCust.repository.customerCandidatesByPhone(dCust.tenantId, phone));
    if (candidates.length === 0) return null;
    if (!this.centralAuth) return candidates[0] ?? null;
    const members = await this.centralAuth.listOrganizationMembersInternal(
      this.centralAuth.resolveTenantIdForOrg(),
    );
    const memberIds = new Set(members.map((m) => m.userId));
    return (
      candidates.find(
        (c) => !c.betterAuthUserId || !memberIds.has(c.betterAuthUserId),
      ) ?? null
    );
  }

  async quickCreateCustomer(phone: string, name?: string) {
    const existing = await this.findCustomerByPhone(phone);
    if (existing) return existing;

    const domain = this.getEmailDomain();

    // Identity collapse (2026-12-07): the profile stores no password
    // and no role — a walk-in customer is a thin profile with no org
    // membership (their central account, if any, is linked on sign-in).
    const dCust = selectPosCustomerLookupCreate(this.flags, this.drizzleReads);
    {
      return dCust.repository.quickCreateCustomerProfile(dCust.tenantId, {
        firstName: name || phone,
        username: `cust_${phone.replace(/[^0-9]/g, '')}`,
        email: `${phone.replace(/[^0-9]/g, '')}@${domain}`,
        phoneNumber: phone,
      });
    }
  }

  /**
   * Canonical attribution for a POS sale.
   *
   * The showroom comes from the session context, so staff never select it.
   * Acquisition is deliberately left NULL — a POS sale is never inferred to be
   * organic, because that would assert a marketing fact nobody established.
   */
  

  async create(
    dto: CreatePosOrderDto,
    sessionId: string,
    cashierId: string,
    idempotencyKey?: string,
    actor?: PosActor,
  ) {
    // Full-discount guard, percentage form — knowable before pricing,
    // so it runs before every sale path. The flat/item forms need the
    // authoritative subtotal and are checked after recalculation.
    if (
      dto.discountType === 'percentage' &&
      (dto.discount ?? 0) === 100 &&
      !canGiveFullDiscount(actor)
    ) {
      throw new ForbiddenException(
        'A full discount needs an admin or the Apply Discounts permission',
      );
    }
    // Packet24-C owning closure (flag OFF = Prisma below, untouched):
    // whole sale in one withTenant tx; see pos-sale-drizzle.repository.
    const sale = selectPosSaleCreate(this.flags, this.drizzleSale);
    {
      // Tracking config is read off-tx on the Prisma path too
      // (separate connections mid-tx); precompute, failure skips
      // the capture leg exactly as the Prisma try/catch does.
      let trackingConfig: Record<string, unknown> | null = null;
      try {
        trackingConfig =
          await this.trackingSettings.buildConfigSnapshot('offline');
      } catch (err) {
        this.logger.error('Failed to build tracking config snapshot:', err);
      }
      const { year, month, day } = dhakaDateParts();
      const dateStr = `${String(year).slice(2)}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
      const outcome = await sale.repository.createSale(sale.tenantId, {
        dto,
        sessionId,
        cashierId,
        idempotencyKey,
        dateStr,
        trackingConfig,
        actor,
        resolveStock: (mode, op, im) =>
          this.stockRouter.resolve(mode, op, im),
      });
      const order = outcome.order as any;
      if (!outcome.replayed) {
        if (outcome.notify.length > 0) {
          await this.cache?.invalidateByPrefix('product:');
          for (const n of outcome.notify) {
            try {
              void this.stockStatus
                ?.notifyStockChanged(n.productId, n.variantId, n.reason)
                .catch(() => undefined);
            } catch {
              // never propagate into the hot mutation path
            }
          }
        }
        for (const payment of (order.payments ?? []) as { id: string }[]) {
          await this.paymentJournal?.tryPostOrderPayment(payment.id);
        }
        try {
          await this.commissionsService.processOrderCommissions(order.id);
        } catch (err) {
          this.logger.error(
            `Commission hook failed for POS order ${order.id}:`,
            err,
          );
        }
      }
      return order;
    }
  }

  /**
   * Full POS order with product/variant names for thermal receipt
   * reprinting. Restricted to POS-source, non-trashed orders, and — when a
   * showroomId is supplied by the caller's POS session — to orders created in
   * that showroom, so one showroom's cashier can never read another
   * showroom's customer data by guessing an order id.
   * Customer data comes from the frozen order-time snapshot fields
   * (see the Order model invariant) — the print template must never
   * read the mutable CustomerProfile relation.
   */
  async getOrderForReceipt(id: string, showroomId?: string) {
    const order = await this.db.order.findFirst({
      where: {
        id,
        source: 'POS',
        trashedAt: null,
        ...(showroomId ? { posSession: { showroomId } } : {}),
      },
      include: {
        items: {
          orderBy: { createdAt: 'asc' },
          include: {
            product: { select: { name: true, sku: true } },
            variant: {
              select: {
                sku: true,
                attributeValues: {
                  include: { attributeValue: { select: { value: true } } },
                },
              },
            },
            combo: { select: { name: true } },
          },
        },
        payments: { orderBy: { createdAt: 'asc' } },
        status: { select: { name: true } },
      },
    });
    if (!order) {
      throw new NotFoundException('POS order not found');
    }
    return order;
  }

  

  async getSessionShowroom(sessionId: string): Promise<{ showroomId: string }> {
    const d = this.drizzleRead();
    
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    // Packet40-B shadow dual-read (pos.reads). OFF = direct Prisma.
    const session = (await d.repository.getSessionShowroom(d.tenantId, sessionId));
    if (!session) {
      throw new BadRequestException('POS session not found');
    }
    return session;
  }

  async findProducts(query: {
    search?: string;
    categoryId?: string;
    barcode?: string;
    page?: number;
    perPage?: number;
    showroomId?: string;
  }) {
    const where: any = { isActive: true };

    if (query.barcode) {
      where.OR = [
        { sku: query.barcode },
        { variants: { some: { sku: query.barcode } } },
      ];
    } else if (query.search) {
      where.OR = [
        { name: { contains: query.search, mode: 'insensitive' } },
        { sku: { contains: query.search, mode: 'insensitive' } },
        {
          variants: {
            some: { sku: { contains: query.search, mode: 'insensitive' } },
          },
        },
      ];
    }

    if (query.categoryId) {
      const descendantIds = await this.getDescendantCategoryIds(
        query.categoryId,
      );
      where.productCategories = {
        some: { categoryId: { in: [query.categoryId, ...descendantIds] } },
      };
    }

    const page = query.page || 1;
    const perPage = Math.min(
      100,
      Math.max(1, Math.floor(query.perPage ?? 50) || 50),
    );

    const [data, total] = await Promise.all([
      this.db.product.findMany({
        where,
        include: {
          variants: {
            where: { isActive: true },
            include: {
              attributeValues: {
                include: {
                  attributeValue: {
                    include: {
                      attribute: true,
                    },
                  },
                },
              },
            },
          },
          category: true,
        },
        skip: (page - 1) * perPage,
        take: perPage,
        orderBy: { name: 'asc' },
      }),
      this.db.product.count({ where }),
    ]);

    // Inventory-management flag drives POS stock semantics (physical vs
    // managed) and whether cross-location lookup means anything at all.
    const imEnabled = await this.stockRouter.isInventoryManagementEnabled();

    // Compute per-showroom stock availability when showroomId is provided
    if (query.showroomId) {
      const productIds = data.map((p: any) => p.id);
      const variantIds = data.flatMap((p: any) =>
        (p.variants || []).map((v: any) => v.id),
      );

      const physicalMap = new Map<
        string,
        { stock: number; reserved: number }
      >();
      const networkMap = new Map<string, { stock: number; reserved: number }>();

      const accumulate = (
        map: Map<string, { stock: number; reserved: number }>,
        rec: {
          productId: string;
          variantId: string | null;
          quantity: number;
          reservedQuantity: number;
        },
      ) => {
        // Simple products key on productId (variantId is null), variable on variantId
        const key = rec.variantId || rec.productId;
        const existing = map.get(key);
        if (existing) {
          existing.stock += rec.quantity;
          existing.reserved += rec.reservedQuantity;
        } else {
          map.set(key, {
            stock: rec.quantity,
            reserved: rec.reservedQuantity,
          });
        }
      };

      if (imEnabled) {
        // Fetched ONCE for the whole page — the network query used to run
        // inside the per-product loop (N identical queries per request).
        const d = this.drizzleRead();
        const { showroomRecords, networkRecords } = (await d.repository.physicalForProducts(
              d.tenantId,
              productIds,
              variantIds,
              query.showroomId,
            ));
        showroomRecords.forEach((rec) => accumulate(physicalMap, rec));
        networkRecords.forEach((rec) => accumulate(networkMap, rec));
      }

      for (const product of data as any[]) {
        // Mode-aware (owner rule): the product's OWN availabilityMode
        // picks the layer that answers — never the global IM flag alone.
        // The old IM-flag branching showed MANAGED_STOCK products their
        // physical numbers under IM-on (false zeros where no physical row
        // existed) and INVENTORY_CONTROLLED products their managed
        // counters under IM-off (an oversell invitation).
        const mode = product.availabilityMode ?? 'MANAGED_STOCK';
        const setFigures = (
          target: any,
          managedQty: number,
          managedReserved: number,
          physicalKey: string,
        ) => {
          if (mode === 'ALWAYS_IN_STOCK') {
            target._showroomStock = PosOrdersService.ALWAYS_IN_STOCK_QTY;
            target._showroomAvailable = PosOrdersService.ALWAYS_IN_STOCK_QTY;
            target._networkAvailable = PosOrdersService.ALWAYS_IN_STOCK_QTY;
          } else if (mode === 'ALWAYS_OUT_OF_STOCK') {
            target._showroomStock = 0;
            target._showroomAvailable = 0;
            target._networkAvailable = 0;
          } else if (mode === 'INVENTORY_CONTROLLED') {
            if (imEnabled) {
              const entry = physicalMap.get(physicalKey);
              target._showroomStock = entry?.stock ?? 0;
              target._showroomAvailable =
                (entry?.stock ?? 0) - (entry?.reserved ?? 0);
              const net = networkMap.get(physicalKey);
              target._networkAvailable =
                (net?.stock ?? 0) - (net?.reserved ?? 0);
            } else {
              // The physical layer is dormant with IM off and the product
              // is not sellable — never fall back to its managed counters.
              target._showroomStock = 0;
              target._showroomAvailable = 0;
              target._networkAvailable = 0;
            }
          } else {
            // MANAGED_STOCK: the managed counters, whichever way IM is
            // set. The pool is not warehouse-bound, so "network" is the
            // same available figure.
            target._showroomStock = managedQty;
            target._showroomAvailable = managedQty - managedReserved;
            target._networkAvailable = managedQty - managedReserved;
          }
        };

        if (product.type === 'variable' && product.variants?.length) {
          for (const variant of product.variants) {
            setFigures(
              variant,
              variant.managedStockQuantity ?? 0,
              variant.reservedStock ?? 0,
              variant.id,
            );
          }
          if (mode === 'ALWAYS_IN_STOCK' || mode === 'ALWAYS_OUT_OF_STOCK') {
            // The product total mirrors the per-variant sentinel/zero
            // instead of summing it once per variant.
            product._showroomStock = product.variants[0]._showroomStock;
            product._showroomAvailable = product.variants[0]._showroomAvailable;
            product._networkAvailable = product.variants[0]._networkAvailable;
          } else {
            // For variable products, overall stock = sum of variant
            // stocks. _networkAvailable is summed from the variants too:
            // the parent row carries no managedStockQuantity of its own,
            // so reading it directly reported 0 network-wide even when
            // variants had stock.
            product._showroomStock = product.variants.reduce(
              (s: number, v: any) => s + (v._showroomStock ?? 0),
              0,
            );
            product._showroomAvailable = product.variants.reduce(
              (s: number, v: any) => s + (v._showroomAvailable ?? 0),
              0,
            );
            product._networkAvailable = product.variants.reduce(
              (s: number, v: any) => s + (v._networkAvailable ?? 0),
              0,
            );
          }
        } else {
          setFigures(
            product,
            product.managedStockQuantity ?? 0,
            product.reservedStock ?? 0,
            product.id,
          );
        }
      }
    }

    await this.enrichProductMedia(data);
    return { data, total, page, perPage, inventoryManagement: imEnabled };
  }

  async validateStock(
    dto: ValidateStockDto,
    showroomId: string,
  ): Promise<StockValidationResult> {
    const imEnabled = await this.stockRouter.isInventoryManagementEnabled();

    // Resolve each item's product mode up front (batched): the product's
    // own availabilityMode — not the global IM flag — decides which layer
    // validates the item (owner rule). Variant-only items resolve through
    // their parent product.
    const variantProductMap = new Map<string, string>();
    const itemProductIds = [
      ...new Set(dto.items.map((i) => i.productId).filter(Boolean) as string[]),
    ];
    const variantOnlyIds = [
      ...new Set(
        dto.items
          .filter((i) => !i.productId && i.variantId)
          .map((i) => i.variantId!),
      ),
    ];
    if (variantOnlyIds.length) {
      const dVs = this.drizzleRead();
      const vs = (await dVs.repository.variantProducts(dVs.tenantId, variantOnlyIds));
      for (const v of vs ?? []) {
        variantProductMap.set(v.id, v.productId);
        if (!itemProductIds.includes(v.productId)) {
          itemProductIds.push(v.productId);
        }
      }
    }
    const modeByProduct = new Map<string, string>();
    if (itemProductIds.length) {
      const dModes = this.drizzleRead();
      const products = (await dModes.repository.productModes(dModes.tenantId, itemProductIds));
      for (const p of products ?? []) {
        modeByProduct.set(p.id, p.availabilityMode ?? 'MANAGED_STOCK');
      }
    }

    const results: StockValidationItemResult[] = [];

    for (const item of dto.items) {
      let currentStock = 0;
      let currentAvailable = 0;
      let reason: string | undefined;

      const productId =
        item.productId ??
        (item.variantId ? variantProductMap.get(item.variantId) : undefined);
      const mode = productId ? modeByProduct.get(productId) : undefined;
      // A product row that cannot be loaded keeps the legacy IM-flag
      // behaviour; every real product row carries a mode.
      const physicalMode =
        mode === 'INVENTORY_CONTROLLED' || (mode === undefined && imEnabled);

      if (mode === 'ALWAYS_IN_STOCK') {
        currentStock = PosOrdersService.ALWAYS_IN_STOCK_QTY;
        currentAvailable = PosOrdersService.ALWAYS_IN_STOCK_QTY;
      } else if (mode === 'ALWAYS_OUT_OF_STOCK') {
        reason = 'This product is always out of stock';
      } else if (mode === 'INVENTORY_CONTROLLED' && !imEnabled) {
        // Never read the managed counters for an IC product: with IM off
        // the physical layer is dormant and the product cannot be sold.
        reason =
          'Inventory Management is turned off — this product is stocked in physical inventory and cannot be sold at POS right now';
      } else if (physicalMode) {
        const availability = await this.stock.checkPhysicalAvailability(
          productId!,
          showroomId,
          item.variantId,
        );
        currentStock = availability.currentStock;
        currentAvailable = availability.availableStock;
      } else {
        const availability = await this.stock.getAvailableStock(
          productId!,
          item.variantId,
        );
        currentStock = availability.stock;
        currentAvailable = availability.available;
      }

      const available = currentAvailable >= item.quantity;

      // Alternatives follow the SAME mode logic: only an
      // INVENTORY_CONTROLLED shortfall can be covered from another
      // warehouse. Managed stock is one global pool (no other location
      // holds more of it), and a mode block cannot be fixed by location.
      let alternatives: AlternativeSourceDto[] = [];
      if (!available && physicalMode && imEnabled) {
        // Same product-level reasoning as getProductAvailability: an item being
        // unavailable in THIS showroom is a product-level problem, so the
        // alternative lookup must not hide a location merely because it holds a
        // sibling variant. Filtering on the exact variant here produced the
        // same "no location has stock" result as the See Where button.
        const wherePhysical: any = {
          productId,
          warehouseId: { not: showroomId },
          quantity: { gt: 0 },
        };

        const dOther = this.drizzleRead();
        const otherLocations = (await dOther.repository.otherLocations(
              dOther.tenantId,
              productId!,
              showroomId,
            ));

        // Deduplicate by warehouse
        const warehouseMap = new Map<string, AlternativeSourceDto>();
        for (const loc of otherLocations) {
          const key = loc.warehouse.id;
          const existing = warehouseMap.get(key);
          // Clamp: reservedQuantity can exceed quantity through historical
          // drift, and a negative "available" is meaningless to the UI.
          const avail = Math.max(0, loc.quantity - loc.reservedQuantity);
          if (existing) {
            existing.stock += loc.quantity;
            existing.reserved += loc.reservedQuantity;
            existing.available += avail;
          } else {
            warehouseMap.set(key, {
              warehouseId: loc.warehouse.id,
              warehouseName: loc.warehouse.name,
              warehouseType: loc.warehouse.type,
              stock: loc.quantity,
              reserved: loc.reservedQuantity,
              available: avail,
            });
          }
        }
        alternatives = Array.from(warehouseMap.values())
          .filter((a) => a.available > 0)
          .sort((a, b) => b.available - a.available);
      }

      results.push({
        productId: item.productId,
        variantId: item.variantId,
        requested: item.quantity,
        available,
        currentStock,
        currentAvailable,
        alternatives,
        ...(reason ? { reason } : {}),
      });
    }

    return {
      allAvailable: results.every((r) => r.available),
      items: results,
    };
  }

  async getProductAvailability(
    productId: string,
    showroomId: string,
    variantId?: string,
  ) {
    const imEnabled = await this.stockRouter.isInventoryManagementEnabled();

    // Mode-aware (owner rule): the product's own availabilityMode picks
    // the answering layer. The old code branched on the IM flag alone, so
    // an INVENTORY_CONTROLLED product under IM-off reported its managed
    // counters (oversell) and a MANAGED_STOCK product under IM-on
    // reported physical rows from other warehouses as its "network".
    const dMode = this.drizzleRead();
    const product = (await dMode.repository.productMode(dMode.tenantId, productId));
    const mode = product?.availabilityMode ?? 'MANAGED_STOCK';

    if (mode === 'ALWAYS_IN_STOCK') {
      return {
        productId,
        variantId: variantId || null,
        currentShowroom: {
          warehouseId: showroomId,
          stock: PosOrdersService.ALWAYS_IN_STOCK_QTY,
          reserved: 0,
          available: PosOrdersService.ALWAYS_IN_STOCK_QTY,
        },
        network: [],
      };
    }
    if (mode === 'ALWAYS_OUT_OF_STOCK') {
      return {
        productId,
        variantId: variantId || null,
        currentShowroom: {
          warehouseId: showroomId,
          stock: 0,
          reserved: 0,
          available: 0,
        },
        network: [],
      };
    }
    if (mode === 'MANAGED_STOCK') {
      // Managed stock is one global pool — there are no other warehouses
      // to find it in, so the network list is empty by definition.
      const global = await this.stock.getAvailableStock(productId, variantId);
      return {
        productId,
        variantId: variantId || null,
        currentShowroom: {
          warehouseId: showroomId,
          stock: global.stock,
          reserved: global.reserved,
          available: global.available,
        },
        network: [],
      };
    }
    if (!imEnabled) {
      // INVENTORY_CONTROLLED with IM off: physical layer dormant, the
      // product is not sellable, and its managed counters must not be
      // presented as availability.
      return {
        productId,
        variantId: variantId || null,
        currentShowroom: {
          warehouseId: showroomId,
          stock: 0,
          reserved: 0,
          available: 0,
        },
        network: [],
      };
    }

    // INVENTORY_CONTROLLED + IM on: physical figures, as before.
    const currentShowroom: any = await this.stock.checkPhysicalAvailability(
      productId,
      showroomId,
      variantId,
    );

    // "See where else can this be found?" is a PRODUCT-level question, so the
    // network lookup must aggregate at product level too.
    //
    // It previously filtered on the exact `variantId`, which made the lookup
    // return nothing whenever a warehouse held that product under a different
    // variant. On the production site 99/99 affected products were variable
    // products with no showroom row at all, so the variant filter excluded
    // every candidate row and the UI reported "no location has stock" while
    // the godown was full. Simple products escaped this because their
    // `variantId` is NULL and the filter was skipped.
    //
    // Per-variant detail is still returned below so the UI can say whether
    // the EXACT variant is available there (transfer is variant-precise), but
    // a location is no longer hidden just because it holds a sibling variant.
    const wherePhysical: any = {
      productId,
      warehouseId: { not: showroomId },
      quantity: { gt: 0 },
    };

    const dNet = this.drizzleRead();
    const networkRecords = (await dNet.repository.otherLocations(
          dNet.tenantId,
          productId,
          showroomId,
        ));

    const warehouseMap = new Map<string, any>();
    for (const rec of networkRecords) {
      const key = rec.warehouse.id;
      const existing = warehouseMap.get(key);
      // available can go NEGATIVE when reservedQuantity exceeds quantity
      // (historical drift). Clamp for display so a drifted row reads as "none
      // available" rather than a nonsensical negative number, and let the
      // variant-level detail below explain it.
      const avail = Math.max(0, rec.quantity - rec.reservedQuantity);
      const isExactVariant = !variantId || rec.variantId === variantId;
      if (existing) {
        existing.stock += rec.quantity;
        existing.reserved += rec.reservedQuantity;
        existing.available += avail;
        if (isExactVariant) {
          existing.exactVariantAvailable += avail;
          existing.exactVariantStock += rec.quantity;
        }
      } else {
        warehouseMap.set(key, {
          warehouseId: rec.warehouse.id,
          warehouseName: rec.warehouse.name,
          warehouseType: rec.warehouse.type,
          stock: rec.quantity,
          reserved: rec.reservedQuantity,
          available: avail,
          // Per-variant detail: transfer is variant-precise, so the UI must be
          // able to say whether the exact variant is actually there.
          exactVariantAvailable: isExactVariant ? avail : 0,
          exactVariantStock: isExactVariant ? rec.quantity : 0,
        });
      }
    }

    return {
      productId,
      variantId: variantId || null,
      currentShowroom: {
        warehouseId: showroomId,
        stock: currentShowroom.currentStock ?? currentShowroom.stock ?? 0,
        reserved: currentShowroom.reserved ?? 0,
        available:
          currentShowroom.availableStock ?? currentShowroom.available ?? 0,
      },
      network: Array.from(warehouseMap.values()).filter((w) => w.available > 0),
    };
  }

  async initiateTransfer(
    dto: CreatePosTransferRequestDto,
    cashierId: string,
    showroomId: string,
  ) {
    // Packet34-A 'pos.transfer-request' whole-op closure (flag
    // OFF = Prisma below, untouched; context-less stays Prisma).
    const transfer = selectPosTransferRequest(this.flags, this.drizzleReads);
    {
      return transfer.repository.initiateTransfer(
        transfer.tenantId,
        dto,
        cashierId,
        showroomId,
      );
    }
  }
}
