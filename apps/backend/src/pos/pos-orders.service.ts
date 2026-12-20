import { tenantCompound } from '../tenancy/tenant-context';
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
import { HoldCartDto } from './dto/hold-cart.dto';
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
import { resolveActionSource } from '../tracking/meta-action-source';
import { resolveChannels } from '../orders/channels/channel-resolver';
import { Prisma } from '@prisma/client';
import { CommissionsService } from '../commissions/commissions.service';
import { CustomerAddressService } from '../customers/customer-address.service';
import { SalesChannelService } from '../sales-channel/sales-channel.service';
import {
  assertGatewayUsableOnSurface,
  resolveGatewayAccountId,
} from '../payments/payment-account';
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
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { StockStatusSyncService } from '../stores/sync/stock-status-sync.service';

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

  private async generateDisplayId(): Promise<string> {
    const { year, month, day } = dhakaDateParts();
    const yy = String(year).slice(2);
    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    const dateStr = `${yy}${mm}${dd}`;
    const prefix = `POS-${dateStr}`;

    return this.prisma.$transaction(async (tx) => {
      const counter = await tx.orderCounter.upsert({
        where: {
          tenantId_date_family: tenantCompound({
            date: dateStr,
            family: 'POS',
          }),
        },
        create: { date: dateStr, family: 'POS', seq: 1 },
        update: { seq: { increment: 1 } },
      });
      return `${prefix}-${String(counter.seq).padStart(4, '0')}`;
    });
  }

  /**
   * Validate all items and return authoritative priced items fetched from the DB.
   * Must be called inside a Prisma transaction (tx) to close the TOCTOU window.
   */
  private async validateAndFetchAuthoritativeItems(
    dto: CreatePosOrderDto,
    tx: any,
  ): Promise<
    Array<{
      productId?: string;
      variantId?: string;
      comboId?: string;
      comboSelection?: Record<string, string>;
      sourceWarehouseId?: string;
      quantity: number;
      price: number;
      discount?: number;
      discountType?: string;
      // Mode facts for the server-side availability gate in create():
      // the product's own availabilityMode decides which stock layer the
      // line is checked against (owner rule). managedAvailable is the
      // managed layer's available figure for this exact product/variant.
      availabilityMode?: string | null;
      manageStock?: boolean | null;
      managedAvailable?: number | null;
      productName?: string;
    }>
  > {
    const productIds = [
      ...new Set(
        dto.items
          .filter((i) => i.productId && !i.variantId && !i.comboId)
          .map((i) => i.productId!),
      ),
    ];
    const variantIds = [
      ...new Set(dto.items.filter((i) => i.variantId).map((i) => i.variantId!)),
    ];
    const comboIds = [
      ...new Set(
        dto.items
          .filter((i) => i.comboId && !i.variantId)
          .map((i) => i.comboId!),
      ),
    ];

    const [products, variants, combos] = await Promise.all([
      productIds.length
        ? tx.product.findMany({
            where: { id: { in: productIds } },
            select: {
              id: true,
              isActive: true,
              basePrice: true,
              salePrice: true,
              name: true,
              availabilityMode: true,
              manageStock: true,
              managedStockQuantity: true,
              reservedStock: true,
            },
          })
        : (Promise.resolve([]) as Promise<any[]>),
      variantIds.length
        ? tx.productVariant.findMany({
            where: { id: { in: variantIds } },
            select: {
              id: true,
              isActive: true,
              price: true,
              salePrice: true,
              productId: true,
              managedStockQuantity: true,
              reservedStock: true,
              product: {
                select: {
                  id: true,
                  isActive: true,
                  name: true,
                  availabilityMode: true,
                  manageStock: true,
                },
              },
            },
          })
        : (Promise.resolve([]) as Promise<any[]>),
      comboIds.length
        ? tx.combo.findMany({
            where: { id: { in: comboIds } },
            select: {
              id: true,
              isActive: true,
              basePrice: true,
              salePrice: true,
              name: true,
            },
          })
        : (Promise.resolve([]) as Promise<any[]>),
    ]);

    const productMap: Map<string, any> = new Map(
      products.map((p: any) => [p.id, p]),
    );
    const variantMap: Map<string, any> = new Map(
      variants.map((v: any) => [v.id, v]),
    );
    const comboMap: Map<string, any> = new Map(
      combos.map((c: any) => [c.id, c]),
    );

    return dto.items.map((item) => {
      if (!item.productId && !item.variantId && !item.comboId) {
        throw new BadRequestException(
          'Each item must have at least one of productId, variantId, or comboId',
        );
      }

      if (item.quantity <= 0) {
        throw new BadRequestException(
          `Invalid quantity ${item.quantity} for item`,
        );
      }

      let effectivePrice: number;

      if (item.variantId) {
        const variant = variantMap.get(item.variantId);
        if (!variant) {
          throw new BadRequestException(`Variant ${item.variantId} not found`);
        }
        if (!variant.isActive) {
          throw new BadRequestException(
            `Variant ${item.variantId} is inactive`,
          );
        }
        // Reject variant-product mismatch
        if (item.productId && item.productId !== variant.productId) {
          throw new BadRequestException(
            `Variant ${item.variantId} does not belong to product ${item.productId}`,
          );
        }
        if (!variant.product.isActive) {
          throw new BadRequestException(
            `Product ${variant.productId} for variant ${item.variantId} is inactive`,
          );
        }

        effectivePrice = Number(variant.salePrice ?? variant.price ?? 0);
        const clientPrice = Number(item.price);
        if (Math.abs(clientPrice - effectivePrice) > 0.005) {
          throw new BadRequestException(
            `Price mismatch for variant ${item.variantId}: client ${clientPrice} vs DB ${effectivePrice}`,
          );
        }
      } else if (item.productId) {
        const product = productMap.get(item.productId);
        if (!product) {
          throw new BadRequestException(`Product ${item.productId} not found`);
        }
        if (!product.isActive) {
          throw new BadRequestException(
            `Product ${item.productId} is inactive`,
          );
        }

        effectivePrice = Number(product.salePrice ?? product.basePrice);
        const clientPrice = Number(item.price);
        if (Math.abs(clientPrice - effectivePrice) > 0.005) {
          throw new BadRequestException(
            `Price mismatch for product ${item.productId}: client ${clientPrice} vs DB ${effectivePrice}`,
          );
        }
      } else if (item.comboId) {
        const combo = comboMap.get(item.comboId);
        if (!combo) {
          throw new BadRequestException(`Combo ${item.comboId} not found`);
        }
        if (!combo.isActive) {
          throw new BadRequestException(`Combo ${item.comboId} is inactive`);
        }

        effectivePrice = Number(combo.salePrice ?? combo.basePrice);
        const clientPrice = Number(item.price);
        if (Math.abs(clientPrice - effectivePrice) > 0.005) {
          throw new BadRequestException(
            `Price mismatch for combo ${item.comboId}: client ${clientPrice} vs DB ${effectivePrice}`,
          );
        }
      } else {
        // Should not reach here due to check above, but satisfies TS exhaustiveness
        effectivePrice = 0;
      }

      // Mode facts for the availability gate. A variant line resolves to
      // its parent product (the mode is product-level), so a variant-only
      // line also gets its authoritative productId here.
      let modeFacts: {
        productId?: string;
        availabilityMode?: string | null;
        manageStock?: boolean | null;
        managedAvailable?: number | null;
        productName?: string;
      } = { productId: item.productId };
      if (item.variantId) {
        const variant = variantMap.get(item.variantId);
        if (variant) {
          modeFacts = {
            productId: variant.productId,
            availabilityMode: variant.product?.availabilityMode ?? null,
            manageStock: variant.product?.manageStock ?? null,
            managedAvailable:
              (variant.managedStockQuantity ?? 0) -
              (variant.reservedStock ?? 0),
            productName: variant.product?.name,
          };
        }
      } else if (item.productId) {
        const product = productMap.get(item.productId);
        if (product) {
          modeFacts = {
            productId: product.id,
            availabilityMode: product.availabilityMode ?? null,
            manageStock: product.manageStock ?? null,
            managedAvailable:
              (product.managedStockQuantity ?? 0) -
              (product.reservedStock ?? 0),
            productName: product.name,
          };
        }
      }

      return {
        productId: modeFacts.productId,
        variantId: item.variantId,
        comboId: item.comboId,
        comboSelection: item.comboSelection,
        sourceWarehouseId: item.sourceWarehouseId,
        quantity: item.quantity,
        price: effectivePrice,
        discount: item.discount,
        discountType: item.discountType,
        availabilityMode: modeFacts.availabilityMode,
        manageStock: modeFacts.manageStock,
        managedAvailable: modeFacts.managedAvailable,
        productName: modeFacts.productName,
      };
    });
  }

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
  private async enforcePosAvailability(
    tx: any,
    authItems: Array<{
      productId?: string;
      variantId?: string;
      comboId?: string;
      comboSelection?: Record<string, string>;
      sourceWarehouseId?: string;
      quantity: number;
      availabilityMode?: string | null;
      manageStock?: boolean | null;
      managedAvailable?: number | null;
      productName?: string;
    }>,
    showroomId: string,
    imEnabled: boolean,
  ): Promise<void> {
    type GateLine = {
      productId: string;
      variantId: string | null;
      quantity: number;
      warehouseId: string;
      mode: string;
      manageStock: boolean | null;
      managedAvailable: number | null;
      name: string;
    };
    const lines: GateLine[] = [];

    for (const item of authItems) {
      const warehouseId = item.sourceWarehouseId || showroomId;
      if (item.comboId) {
        const combo = await tx.combo.findFirst({
          where: { id: item.comboId },
          include: { items: true },
        });
        if (!combo) continue;
        const compProductIds = [
          ...new Set(combo.items.map((ci: any) => ci.productId)),
        ];
        const compVariantIds = [
          ...new Set(
            combo.items
              .map(
                (ci: any) =>
                  ci.variantId ||
                  (item.comboSelection as any)?.[ci.productId] ||
                  null,
              )
              .filter(Boolean),
          ),
        ];
        const [compProducts, compVariants] = await Promise.all([
          tx.product.findMany({
            where: { id: { in: compProductIds } },
            select: {
              id: true,
              name: true,
              availabilityMode: true,
              manageStock: true,
              managedStockQuantity: true,
              reservedStock: true,
            },
          }),
          compVariantIds.length
            ? tx.productVariant.findMany({
                where: { id: { in: compVariantIds } },
                select: {
                  id: true,
                  managedStockQuantity: true,
                  reservedStock: true,
                },
              })
            : Promise.resolve([] as any[]),
        ]);
        const compProductMap = new Map<string, any>(
          compProducts.map((p: any) => [p.id, p] as [string, any]),
        );
        const compVariantMap = new Map<string, any>(
          compVariants.map((v: any) => [v.id, v] as [string, any]),
        );
        for (const ci of combo.items) {
          const compVariantId =
            ci.variantId ||
            (item.comboSelection as any)?.[ci.productId] ||
            null;
          const cp = compProductMap.get(ci.productId);
          if (!cp) continue;
          const cv = compVariantId
            ? compVariantMap.get(compVariantId)
            : undefined;
          lines.push({
            productId: ci.productId,
            variantId: compVariantId,
            quantity: ci.quantity * item.quantity,
            warehouseId,
            mode: cp.availabilityMode ?? 'MANAGED_STOCK',
            manageStock: cp.manageStock ?? null,
            managedAvailable: cv
              ? (cv.managedStockQuantity ?? 0) - (cv.reservedStock ?? 0)
              : (cp.managedStockQuantity ?? 0) - (cp.reservedStock ?? 0),
            name: cp.name,
          });
        }
        continue;
      }
      if (!item.productId) continue;
      lines.push({
        productId: item.productId,
        variantId: item.variantId ?? null,
        quantity: item.quantity,
        warehouseId,
        mode: item.availabilityMode ?? 'MANAGED_STOCK',
        manageStock: item.manageStock ?? null,
        managedAvailable: item.managedAvailable ?? null,
        name: item.productName ?? item.productId,
      });
    }

    const aggregated = new Map<string, GateLine>();
    for (const line of lines) {
      const key = `${line.productId}|${line.variantId ?? ''}|${line.warehouseId}|${line.mode}`;
      const existing = aggregated.get(key);
      if (existing) existing.quantity += line.quantity;
      else aggregated.set(key, { ...line });
    }

    // Physical availability for IC lines, summed per exact variant and
    // per product (a product-level line on a variable product draws on
    // the product's rows as a whole).
    const icLines = [...aggregated.values()].filter(
      (l) => l.mode === 'INVENTORY_CONTROLLED',
    );
    const physicalAvailable = new Map<string, number>();
    if (imEnabled && icLines.length > 0) {
      const rows = await tx.physicalInventory.findMany({
        where: {
          productId: { in: [...new Set(icLines.map((l) => l.productId))] },
        },
        select: {
          productId: true,
          variantId: true,
          warehouseId: true,
          quantity: true,
          reservedQuantity: true,
        },
      });
      for (const row of rows) {
        const available = Math.max(0, row.quantity - row.reservedQuantity);
        const exactKey = `${row.productId}|${row.variantId ?? ''}|${row.warehouseId}`;
        physicalAvailable.set(
          exactKey,
          (physicalAvailable.get(exactKey) ?? 0) + available,
        );
        const productKey = `${row.productId}|*|${row.warehouseId}`;
        physicalAvailable.set(
          productKey,
          (physicalAvailable.get(productKey) ?? 0) + available,
        );
      }
    }

    for (const line of aggregated.values()) {
      if (line.mode === 'ALWAYS_IN_STOCK') continue;
      if (line.mode === 'ALWAYS_OUT_OF_STOCK') {
        throw new BadRequestException(
          `"${line.name}" is out of stock and cannot be sold`,
        );
      }
      if (line.mode === 'INVENTORY_CONTROLLED') {
        if (!imEnabled) {
          throw new BadRequestException(
            `"${line.name}" is stocked in physical inventory, but Inventory Management is turned off — it cannot be sold at POS until Inventory Management is enabled`,
          );
        }
        const key = line.variantId
          ? `${line.productId}|${line.variantId}|${line.warehouseId}`
          : `${line.productId}|*|${line.warehouseId}`;
        const available = physicalAvailable.get(key) ?? 0;
        if (line.quantity > available) {
          throw new BadRequestException(
            `Insufficient stock for "${line.name}": ${available} available at the selling warehouse, ${line.quantity} requested`,
          );
        }
        continue;
      }
      // MANAGED_STOCK
      if (
        line.manageStock === true &&
        line.managedAvailable !== null &&
        line.quantity > line.managedAvailable
      ) {
        throw new BadRequestException(
          `Insufficient stock for "${line.name}": ${line.managedAvailable} available, ${line.quantity} requested`,
        );
      }
    }
  }

  private validateDiscount(
    discount: number | undefined,
    discountType: string | undefined,
    subtotal: number,
  ): void {
    if (discount == null || discount === 0) return;

    if (!Number.isFinite(discount)) {
      throw new BadRequestException('Discount must be a finite number');
    }

    if (discountType === 'percentage') {
      if (discount < 0) {
        throw new BadRequestException('Percentage discount cannot be negative');
      }
      if (discount > 100) {
        throw new BadRequestException('Percentage discount cannot exceed 100');
      }
    } else {
      if (discount < 0) {
        throw new BadRequestException('Flat discount cannot be negative');
      }
      if (discount > subtotal) {
        throw new BadRequestException('Flat discount cannot exceed subtotal');
      }
    }
  }

  /**
   * Validates that provided payments sum exactly to the order total.
   * POS orders always set PAID status, so exact reconciliation is required.
   * When no payments are provided, a single CASH payment for the full total
   * is created by the caller (always exact).
   */
  private validatePaymentsExact(
    payments: { amount: number }[] | undefined,
    total: number,
  ): void {
    if (!payments?.length) return;

    const sum = payments.reduce((acc, p) => acc + p.amount, 0);
    const roundedSum = Math.round(sum * 100) / 100;
    const roundedTotal = Math.round(total * 100) / 100;

    if (roundedSum > roundedTotal) {
      throw new BadRequestException(
        `Payment total ${roundedSum} exceeds order total ${roundedTotal}`,
      );
    }
    if (roundedSum < roundedTotal) {
      throw new BadRequestException(
        `Payment total ${roundedSum} is less than order total ${roundedTotal}. Exact payment required for POS orders.`,
      );
    }
  }

  private recalculate(
    items: {
      price: number;
      quantity: number;
      discount?: number;
      discountType?: string;
    }[],
    orderDiscount: number,
    orderDiscountType: string,
  ) {
    let subtotal = 0;
    let totalItemDiscount = 0;

    for (const item of items) {
      const lineTotal = item.price * item.quantity;
      subtotal += lineTotal;
      if (item.discount) {
        // Validate item-level discount against its own line total
        if (!Number.isFinite(item.discount)) {
          throw new BadRequestException(
            'Item discount must be a finite number',
          );
        }
        if (item.discountType === 'percentage') {
          if (item.discount < 0)
            throw new BadRequestException(
              'Item percentage discount cannot be negative',
            );
          if (item.discount > 100)
            throw new BadRequestException(
              'Item percentage discount cannot exceed 100',
            );
        } else {
          if (item.discount < 0)
            throw new BadRequestException(
              'Item flat discount cannot be negative',
            );
          if (item.discount > lineTotal)
            throw new BadRequestException(
              'Item flat discount cannot exceed line total',
            );
        }
        totalItemDiscount +=
          item.discountType === 'percentage'
            ? (lineTotal * item.discount) / 100
            : item.discount;
      }
    }

    const afterItemDiscount = subtotal - totalItemDiscount;
    let orderDiscountVal = 0;
    if (orderDiscount) {
      orderDiscountVal =
        orderDiscountType === 'percentage'
          ? (afterItemDiscount * orderDiscount) / 100
          : orderDiscount;
    }

    const total = subtotal - totalItemDiscount - orderDiscountVal;
    return { subtotal, total, discount: totalItemDiscount + orderDiscountVal };
  }

  private async getDescendantCategoryIds(
    categoryId: string,
  ): Promise<string[]> {
    const d = this.drizzleRead();
    if (d) return d.repository.descendantCategoryIds(d.tenantId, categoryId);
    const children = await this.prisma.category.findMany({
      where: { parentId: categoryId, isActive: true },
      select: { id: true },
    });
    const ids = children.map((c) => c.id);
    for (const childId of [...ids]) {
      ids.push(...(await this.getDescendantCategoryIds(childId)));
    }
    return ids;
  }

  async findCustomerByPhone(phone: string) {
    // Identity collapse (2026-12-07): the profile stores no role —
    // a "customer" is a profile with NO org membership. A staff member
    // sharing the phone must not match as the customer.
    // Packet40-D 'pos.customer-lookup-create' dual-path (flag OFF).
    const dCust = selectPosCustomerLookupCreate(this.flags, this.drizzleReads);
    const candidates = dCust
      ? await dCust.repository.customerCandidatesByPhone(dCust.tenantId, phone)
      : await this.prisma.userProfile.findMany({
          where: { phoneNumber: phone },
          select: {
            id: true,
            firstName: true,
            lastName: true,
            phoneNumber: true,
            betterAuthUserId: true,
          },
        });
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
    if (dCust) {
      return dCust.repository.quickCreateCustomerProfile(dCust.tenantId, {
        firstName: name || phone,
        username: `cust_${phone.replace(/[^0-9]/g, '')}`,
        email: `${phone.replace(/[^0-9]/g, '')}@${domain}`,
        phoneNumber: phone,
      });
    }
    return this.prisma.userProfile.create({
      data: {
        firstName: name || phone,
        lastName: '',
        username: `cust_${phone.replace(/[^0-9]/g, '')}`,
        email: `${phone.replace(/[^0-9]/g, '')}@${domain}`,
        phoneNumber: phone,
        status: 'active',
      },
      select: { id: true, firstName: true, lastName: true, phoneNumber: true },
    });
  }

  /**
   * Canonical attribution for a POS sale.
   *
   * The showroom comes from the session context, so staff never select it.
   * Acquisition is deliberately left NULL — a POS sale is never inferred to be
   * organic, because that would assert a marketing fact nobody established.
   */
  private async resolveCanonicalPos(
    dto: CreatePosOrderDto,
    session: any,
  ): Promise<Record<string, unknown>> {
    const showroom = (session as any)?.showroom?.name ?? null;
    const resolved = await this.salesChannelService.resolve(
      {
        channel: (dto as any).channel ?? 'POS',
        channelEntity: (dto as any).channelEntity ?? null,
        sourceSlug: (dto as any).sourceSlug ?? null,
        acquisitionType: (dto as any).acquisitionType ?? null,
      },
      { showroomName: showroom },
    );
    return {
      channel: resolved.channel,
      channelEntity: resolved.channelEntity,
      sourceSlug: resolved.sourceSlug,
      acquisitionType: resolved.acquisitionType,
      channelMappedAt: new Date(),
    };
  }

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
    if (sale) {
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
    const session = await this.prisma.posSession.findFirst({
      where: { id: sessionId },
      include: { showroom: true },
    });
    if (!session) {
      throw new BadRequestException('POS session not found');
    }
    if (session.status !== 'open') {
      throw new BadRequestException('POS session is not active');
    }
    if (session.cashierId !== cashierId) {
      throw new BadRequestException('Session does not belong to this cashier');
    }

    // D6: every payment method in this sale must be usable on the POS
    // surface (enabled + not hidden for POS). Checked before any writes;
    // the no-payments path settles as cash, so it is checked too.
    if (dto.payments?.length) {
      for (const pm of dto.payments) {
        await assertGatewayUsableOnSurface(this.prisma, pm.method, 'pos');
      }
    } else {
      await assertGatewayUsableOnSurface(this.prisma, 'CASH', 'pos');
    }

    // Idempotency check: if key provided and already processed, return existing order
    if (idempotencyKey) {
      const existing = await this.prisma.order.findFirst({
        where: { idempotencyKey, trashedAt: null },
        include: { items: true, payments: true, customer: true },
      });
      if (existing) {
        this.logger.warn(
          `Idempotent request — returning existing order ${existing.displayId} (key: ${idempotencyKey})`,
        );
        return existing;
      }
    }

    const displayId = await this.generateDisplayId();

    // Everything that reads or writes DB prices/stock happens inside a single
    // Prisma transaction to close the TOCTOU (time-of-check-time-of-use) window.
    const order = await this.prisma.$transaction(async (tx) => {
      // Server-authoritative pricing and item validation INSIDE transaction
      const authItems = await this.validateAndFetchAuthoritativeItems(dto, tx);

      // Server-side availability gate (mode-aware): a sale the stock
      // layers cannot cover — or whose mode forbids selling at all — is
      // rejected here, before any order/payment/stock write, instead of
      // depending on the deduction to throw (or silently skip).
      const imEnabled = await this.stockRouter.isInventoryManagementEnabled();
      await this.enforcePosAvailability(
        tx,
        authItems,
        session.showroom.id,
        imEnabled,
      );

      // Server-side discount validation using authoritative prices
      const authSubtotal = authItems.reduce(
        (sum, i) => sum + i.price * i.quantity,
        0,
      );
      this.validateDiscount(dto.discount, dto.discountType, authSubtotal);

      // Recalculate using authoritative prices
      const { subtotal, total, discount } = this.recalculate(
        authItems,
        dto.discount || 0,
        dto.discountType || 'flat',
      );

      // Full-discount guard, flat/item forms: a zero total on a
      // non-empty subtotal is a free sale, whoever shaped it.
      if (subtotal > 0 && total <= 0 && !canGiveFullDiscount(actor)) {
        throw new ForbiddenException(
          'A full discount needs an admin or the Apply Discounts permission',
        );
      }

      // Exact payment split reconciliation (POS always sets PAID status)
      this.validatePaymentsExact(dto.payments, total);

      const deliveryMethod = dto.deliveryMethod || 'Counter Sale';
      const isInstantDelivery = ['Counter Sale', 'Takeaway'].includes(
        deliveryMethod,
      );

      const statusName = isInstantDelivery ? 'delivered' : 'confirmed';
      const status = await tx.orderStatus.findFirst({
        where: { name: { equals: statusName, mode: 'insensitive' } },
      });
      if (!status)
        throw new BadRequestException(
          `Status "${statusName}" not found. Please create an order status named "${isInstantDelivery ? 'Delivered' : 'Confirmed'}" in settings.`,
        );

      const order = await tx.order.create({
        data: {
          displayId,
          idempotencyKey,
          statusId: status.id,
          subtotal,
          shippingCharge: 0,
          discount,
          discountType: 'flat',
          total,
          source: 'POS',
          salesChannel: dto.salesChannel || 'POS',
          sourcePlatform: 'POS',
          sourceType: 'SHOWROOM',
          sourceEntity: (session.showroom as any)?.name || null,
          // P8 §9.1 dual-write (BR-18): canonical dimensions beside the
          // legacy columns, same row, same transaction. showroomId is the
          // REAL session showroom FK (not name-resolved); the POS channel
          // resolves OFFLINE with no marketing platform ('POS' is not one).
          ...(() => {
            const resolved = resolveChannels({
              salesChannel: dto.salesChannel || 'POS',
              source: 'POS',
              sourcePlatform: 'POS',
              sourceType: 'SHOWROOM',
              sourceEntity: (session.showroom as any)?.name || null,
            });
            return {
              salesChannelType: resolved.salesChannelType,
              showroomId: (session as any).showroomId ?? null,
              marketingChannel: resolved.marketingChannel,
            };
          })(),
          posSessionId: sessionId,
          customerId: dto.customerId,
          guestName: dto.guestName,
          guestPhone: dto.guestPhone,
          // Order-time customer snapshot: preserve customer data at POS order
          // creation time for Purchase tracking events.
          customerEmail: null,
          customerPhone: dto.guestPhone || null,
          customerFirstName: dto.guestName?.split(' ')[0] || null,
          customerLastName:
            dto.guestName?.split(' ').slice(1).join(' ') || null,
          // Canonical attribution. The showroom is resolved from the POS session — the
          // user is never asked to pick it. Acquisition stays NULL: a POS sale
          // is never assumed to be organic.
          ...(await this.resolveCanonicalPos(dto, session)),
          // Order-owned address snapshots. Written only when supplied — POS's
          // free-text `deliveryAddress` is never parsed into locality fields,
          // because guessing a thana/district would fabricate order history.
          shippingAddress:
            typeof dto.shippingAddress === 'object' && dto.shippingAddress
              ? dto.shippingAddress
              : {},
          billingAddress:
            typeof dto.billingAddress === 'object' && dto.billingAddress
              ? dto.billingAddress
              : {},
          customerNotes: dto.notes,
          paymentStatus: 'PAID',
          timeline: [
            {
              type: 'created',
              by: cashierId,
              at: new Date().toISOString(),
            },
            {
              type: 'payment',
              status: 'PAID',
              at: new Date().toISOString(),
            },
          ],
        },
      });

      // Customer-owned side effects of the order, inside the same transaction.
      // A POS sale is still this customer's latest order, so the telemetry must
      // not be storefront-only. No IP: this runs from the cashier's till, and
      // recording that as the customer's IP would be a lie.
      if (dto.customerId) {
        await tx.customerProfile.updateMany({
          where: {
            id: dto.customerId,
            OR: [
              { lastOrderAt: null },
              { lastOrderAt: { lt: order.createdAt } },
            ],
          },
          data: { lastOrderAt: order.createdAt, lastOrderIp: null },
        });

        await this.customerAddressService.syncFromOrder(tx, {
          customerProfileId: dto.customerId,
          shippingAddress: dto.shippingAddress ?? {},
          billingAddress: dto.billingAddress ?? {},
          orderId: order.id,
        });
      }

      // Persist order items with authoritative DB prices
      const createdItems: any[] = [];
      for (const item of authItems) {
        const createdItem = await tx.orderItem.create({
          data: {
            orderId: order.id,
            productId: item.productId,
            variantId: item.variantId,
            comboId: item.comboId,
            comboSelection: item.comboSelection as any,
            sourceWarehouseId: item.sourceWarehouseId || null,
            quantity: item.quantity,
            price: item.price,
          },
        });
        createdItems.push(createdItem);
      }

      // Stock bookkeeping (stock audit #7, owner 2026-10-23): POS deducts
      // both engines DIRECTLY below, bypassing the reserve→deduct flow — so
      // without the same records the web flow writes (item flags, combo
      // snapshots, CONSUMED physical reservations on an ACTIVE stock
      // cycle), every later reversal (cancel, Return Pending → Returned)
      // restored NOTHING and the deducted stock was lost forever. Write
      // those records as the deductions happen so CancelReturnStockService
      // can restore a POS sale exactly like a web sale.
      let stockCycleId: string | null = null;
      const ensureStockCycle = async (): Promise<string> => {
        if (!stockCycleId) {
          const cycle = await tx.orderStockCycle.create({
            data: { orderId: order.id, status: 'ACTIVE' },
          });
          stockCycleId = cycle.id;
        }
        return stockCycleId;
      };
      const recordPhysicalConsumption = async (params: {
        orderItemId?: string;
        componentId?: string;
        productId: string;
        variantId?: string | null;
        quantity: number;
        // The warehouse the line is actually deducted from — the session
        // showroom normally, the line's source warehouse for
        // cross-warehouse lines.
        warehouseId?: string;
      }): Promise<void> => {
        const warehouseId = params.warehouseId || session.showroom.id;
        const cycleId = await ensureStockCycle();
        const pi = await tx.physicalInventory.findFirst({
          where: {
            productId: params.productId,
            variantId: params.variantId ?? null,
            warehouseId,
            binLocationId: null,
          },
          select: { id: true },
        });
        if (!pi) return;
        if (params.componentId) {
          const reservation = await tx.comboComponentPhysicalReservation.create(
            {
              data: {
                componentId: params.componentId,
                orderId: order.id,
                cycleId,
                productId: params.productId,
                variantId: params.variantId ?? null,
                warehouseId,
                quantity: params.quantity,
                status: 'CONSUMED',
              },
            },
          );
          await tx.comboComponentPhysicalReservationAllocation.create({
            data: {
              reservationId: reservation.id,
              physicalInventoryId: pi.id,
              quantity: params.quantity,
            },
          });
        } else {
          const reservation = await tx.physicalReservation.create({
            data: {
              orderId: order.id,
              orderItemId: params.orderItemId!,
              cycleId,
              productId: params.productId,
              variantId: params.variantId ?? null,
              warehouseId,
              quantity: params.quantity,
              status: 'CONSUMED',
            },
          });
          await tx.physicalReservationAllocation.create({
            data: {
              reservationId: reservation.id,
              physicalInventoryId: pi.id,
              quantity: params.quantity,
            },
          });
        }
      };

      for (let itemIndex = 0; itemIndex < authItems.length; itemIndex++) {
        const item = authItems[itemIndex];
        const createdItem = createdItems[itemIndex];
        // A line sold from another warehouse (sourceWarehouseId) is
        // deducted from THAT warehouse, right here — the old code skipped
        // cross-warehouse lines entirely, so the order landed Delivered +
        // PAID with the stock never deducted anywhere. Insufficient stock
        // at the source warehouse throws and rolls the whole sale back,
        // exactly like a showroom shortfall.
        const lineWarehouseId = item.sourceWarehouseId || session.showroom.id;

        if (item.comboId) {
          // Combos: resolve each component's availability mode independently,
          // exactly like the order flow and shared delivery deduction service.
          const combo = await tx.combo.findFirst({
            where: { id: item.comboId },
            include: { items: true },
          });
          if (!combo) continue;
          for (const ci of combo.items) {
            const compProduct = await tx.product.findFirst({
              where: { id: ci.productId },
              select: { availabilityMode: true, manageStock: true },
            });
            const compVariantId =
              ci.variantId ||
              (item.comboSelection as any)?.[ci.productId] ||
              null;
            const compQty = ci.quantity * item.quantity;
            const compDecision = this.stockRouter.resolve(
              compProduct?.availabilityMode,
              'deduct',
              imEnabled,
            );

            const compPhysicalDeducted =
              imEnabled && compDecision.pi !== 'skip';
            // The managed leg only "happened" when the product actually
            // tracks stock — with manageStock off the engine no-ops, so
            // the flags must stay false too (they drive later restores).
            const compManagedDeducted =
              compDecision.ms === 'deduct' && compProduct?.manageStock === true;
            if (compPhysicalDeducted) {
              await this.stock.addPhysical({
                productId: ci.productId,
                variantId: compVariantId,
                quantity: -compQty,
                reference: displayId,
                performedBy: cashierId,
                warehouseId: lineWarehouseId,
                ledgerType: 'POS_SALE',
                tx,
              });
            }
            if (compManagedDeducted) {
              await this.stock.reserve({
                productId: ci.productId,
                variantId: compVariantId || undefined,
                quantity: compQty,
                reference: displayId,
                performedBy: cashierId,
                tx,
              });
              await this.stock.deduct({
                productId: ci.productId,
                variantId: compVariantId || undefined,
                quantity: compQty,
                reference: displayId,
                performedBy: cashierId,
                tx,
              });
            }
            // Bookkeeping (audit #7): snapshot the component with the same
            // flags the web flow carries after deduction, plus a CONSUMED
            // physical reservation when the physical engine was deducted —
            // so a later cancel/return restores this component too.
            if (compPhysicalDeducted || compManagedDeducted) {
              const snapshot = await tx.orderItemComboComponent.create({
                data: {
                  orderItemId: createdItem.id,
                  comboItemId: ci.id,
                  productId: ci.productId,
                  variantId: compVariantId,
                  unitQuantity: ci.quantity,
                  totalQuantity: compQty,
                  managedStockReserved: compManagedDeducted,
                  managedStockDeducted: compManagedDeducted,
                },
              });
              if (compPhysicalDeducted) {
                await recordPhysicalConsumption({
                  componentId: snapshot.id,
                  productId: ci.productId,
                  variantId: compVariantId,
                  quantity: compQty,
                  warehouseId: lineWarehouseId,
                });
              }
            }
          }
          continue;
        }

        // Resolve per-product availability mode with the REAL IM flag so POS
        // honours both engines (managed stock + physical) just like the order flow.
        const product = item.productId
          ? await tx.product.findFirst({
              where: { id: item.productId },
              select: { availabilityMode: true, manageStock: true },
            })
          : null;
        const decision = this.stockRouter.resolve(
          product?.availabilityMode,
          'deduct',
          imEnabled,
        );

        // Physical deduction (IM ON): decrement physical quantity at the
        // line's own warehouse (showroom, or its source warehouse).
        const physicalDeducted = imEnabled && decision.pi !== 'skip';
        // Same truthfulness rule as combo components: no managed deduction
        // is claimed (or attempted) for a product that does not track
        // stock — the engine no-ops those, and a "deducted" flag on such a
        // line would make a later cancel/return restore stock that was
        // never taken.
        const managedDeducted =
          decision.ms === 'deduct' && product?.manageStock === true;
        if (physicalDeducted) {
          await this.stock.addPhysical({
            productId: item.productId,
            variantId: item.variantId,
            quantity: -item.quantity,
            reference: displayId,
            performedBy: cashierId,
            warehouseId: lineWarehouseId,
            ledgerType: 'POS_SALE',
            tx,
          });
        }

        // Managed deduction (per-mode): reserve then deduct so reservedStock
        // ends at 0 — mirrors the IM-OFF branch, but also runs under IM ON for
        // MANAGED_STOCK products.
        if (managedDeducted) {
          await this.stock.reserve({
            productId: item.productId,
            variantId: item.variantId,
            quantity: item.quantity,
            reference: displayId,
            performedBy: cashierId,
            tx,
          });
          await this.stock.deduct({
            productId: item.productId,
            variantId: item.variantId,
            quantity: item.quantity,
            reference: displayId,
            performedBy: cashierId,
            tx,
          });
        }

        // Bookkeeping (audit #7): carry the same post-deduction state the
        // web flow carries — flags on the line (both true: reserve+deduct
        // already happened) and a CONSUMED physical reservation — so a
        // later cancel/return restores this sale's stock.
        if (managedDeducted) {
          await tx.orderItem.update({
            where: { id: createdItem.id },
            data: { managedStockReserved: true, managedStockDeducted: true },
          });
        }
        if (physicalDeducted && item.productId) {
          await recordPhysicalConsumption({
            orderItemId: createdItem.id,
            productId: item.productId,
            variantId: item.variantId,
            quantity: item.quantity,
            warehouseId: lineWarehouseId,
          });
        }
      }

      if (dto.payments?.length) {
        for (const pm of dto.payments) {
          await tx.payment.create({
            data: {
              orderId: order.id,
              amount: pm.amount,
              gatewayCode: pm.method,
              accountId: await resolveGatewayAccountId(tx as any, pm.method),
              status: 'PAID',
              verifiedBy: cashierId,
              verifiedAt: new Date(),
            },
          });
        }
      } else {
        await tx.payment.create({
          data: {
            orderId: order.id,
            amount: total,
            gatewayCode: 'CASH',
            accountId: await resolveGatewayAccountId(tx as any, 'CASH'),
            status: 'PAID',
            verifiedBy: cashierId,
            verifiedAt: new Date(),
          },
        });
      }

      // Capture the offline Purchase snapshot inside the same transaction as
      // the order insert (idempotent). POS sales are completed at the till, so
      // the event fires regardless of purchase mode — action_source is always
      // physical_store for Meta offline attribution. Wrapped so a capture-side
      // failure can never roll back the order.
      try {
        const trackOrder = await tx.order.findFirst({
          where: { id: order.id },
          include: {
            customer: true,
            items: {
              include: {
                product: {
                  select: {
                    id: true,
                    name: true,
                    category: { select: { name: true } },
                  },
                },
                combo: { select: { id: true, name: true } },
              },
            },
          },
        });
        if (trackOrder) {
          await this.fireOfflinePurchase(trackOrder as any, tx);
        }
      } catch (err) {
        this.logger.error(
          `Failed to capture offline purchase snapshot for order ${order.id}:`,
          err,
        );
      }

      return tx.order.findFirst({
        where: { id: order.id, trashedAt: null },
        include: { items: true, payments: true, customer: true },
      });
    });

    // Commission hook (decision #5): a POS order is created already in a
    // terminal status ('Confirmed' for delivery, 'Delivered' for counter/takeaway).
    // Evaluate active commission rules. Resilient — never breaks the sale.
    if (order) {
      // Phase 2: a POS sale is money RECORDED at the till — post each payment
      // row's journal. Idempotent; a COD-classified order posts nothing here.
      for (const payment of ((order as any).payments ?? []) as {
        id: string;
      }[]) {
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
    const order = await this.prisma.order.findFirst({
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

  private async fireOfflinePurchase(order: any, tx?: Prisma.TransactionClient) {
    try {
      let email = '';
      let phone = '';
      let firstName = '';
      let lastName = '';

      if (order.customer) {
        email = order.customer.email || '';
        firstName = order.customer.name || '';
        lastName = order.customer.lastName || '';
        phone = order.customer.phoneNumber || order.customer.phone || '';
      }
      if (!phone) phone = order.guestPhone || '';
      if (!firstName) firstName = order.guestName || '';

      const itemsList = (order.items as any[]) || [];
      const totalValue = Number(order.total || 0);
      const firstItem = itemsList[0];
      const contentName = firstItem
        ? firstItem.product?.name || firstItem.combo?.name || undefined
        : undefined;
      const contentCategory = firstItem?.product?.category?.name || undefined;

      const configSnapshot =
        await this.trackingSettings.buildConfigSnapshot('offline');

      await this.trackingCapture.capture(
        {
          eventId: `purchase_${order.id}`,
          eventType: 'Purchase',
          orderId: order.displayId || order.id,
          ctxId: order.trackingSessionId || undefined,
          eventTime: Math.floor(new Date(order.createdAt).getTime() / 1000),
          actionSource: resolveActionSource(order),
          payload: {
            triggerMode: 'offline',
            value: totalValue,
            currency: (configSnapshot as any).currency || 'BDT',
            content_ids: itemsList
              .map((i: any) => i.productId || i.comboId || '')
              .filter(Boolean),
            content_type: 'product',
            content_name: contentName,
            content_category: contentCategory,
            contents: itemsList.map((i: any) => ({
              id: i.productId || i.comboId || '',
              quantity: i.quantity,
              item_price: Number(i.price),
            })),
            num_items: itemsList.reduce(
              (s: number, i: any) => s + (i.quantity || 0),
              0,
            ),
            customerId: order.customerId ?? undefined,
            orderId: order.id,
            customer: {
              email: email || undefined,
              phone: phone || undefined,
              firstName: firstName || undefined,
              lastName: lastName || undefined,
              country: 'BD',
            },
          },
          configSnapshot,
        },
        tx,
      );
    } catch (err) {
      this.logger.error('Failed to fire offline purchase:', err);
    }
  }

  async getSessionShowroom(sessionId: string): Promise<{ showroomId: string }> {
    const d = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.posSession.findFirst({
        where: { id: sessionId },
        select: { showroomId: true },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    // Packet40-B shadow dual-read (pos.reads). OFF = direct Prisma.
    const session = d
      ? await d.repository.getSessionShowroom(d.tenantId, sessionId)
      : await (shadowReadOrNull(
          this.shadow,
          'pos.reads',
          tenantId,
          prismaRead,
          repo && tenantId
            ? () => repo.getSessionShowroom(tenantId, sessionId)
            : null,
        ) ?? prismaRead());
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
      this.prisma.product.findMany({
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
      this.prisma.product.count({ where }),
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
        const { showroomRecords, networkRecords } = d
          ? await d.repository.physicalForProducts(
              d.tenantId,
              productIds,
              variantIds,
              query.showroomId,
            )
          : await (async () => {
              const [showroomRecords, networkRecords] = await Promise.all([
                this.prisma.physicalInventory.findMany({
                  where: {
                    warehouseId: query.showroomId,
                    OR: [
                      { productId: { in: productIds }, variantId: null },
                      { variantId: { in: variantIds } },
                    ],
                  },
                }),
                this.prisma.physicalInventory.findMany({
                  where: {
                    OR: [
                      { productId: { in: productIds }, variantId: null },
                      { variantId: { in: variantIds } },
                    ],
                  },
                }),
              ]);
              return { showroomRecords, networkRecords };
            })();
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
      const vs = dVs
        ? await dVs.repository.variantProducts(dVs.tenantId, variantOnlyIds)
        : await this.prisma.productVariant.findMany({
            where: { id: { in: variantOnlyIds } },
            select: { id: true, productId: true },
          });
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
      const products = dModes
        ? await dModes.repository.productModes(dModes.tenantId, itemProductIds)
        : await this.prisma.product.findMany({
            where: { id: { in: itemProductIds } },
            select: { id: true, availabilityMode: true },
          });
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
        const otherLocations = dOther
          ? await dOther.repository.otherLocations(
              dOther.tenantId,
              productId!,
              showroomId,
            )
          : await this.prisma.physicalInventory.findMany({
              where: wherePhysical,
              include: {
                warehouse: { select: { id: true, name: true, type: true } },
              },
              orderBy: { quantity: 'desc' },
            });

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
    const product = dMode
      ? await dMode.repository.productMode(dMode.tenantId, productId)
      : await this.prisma.product.findFirst({
          where: { id: productId },
          select: { availabilityMode: true },
        });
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
    const networkRecords = dNet
      ? await dNet.repository.otherLocations(
          dNet.tenantId,
          productId,
          showroomId,
        )
      : await this.prisma.physicalInventory.findMany({
          where: wherePhysical,
          include: {
            warehouse: { select: { id: true, name: true, type: true } },
          },
          orderBy: { quantity: 'desc' },
        });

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
    if (transfer) {
      return transfer.repository.initiateTransfer(
        transfer.tenantId,
        dto,
        cashierId,
        showroomId,
      );
    }
    if (!dto.items?.length) {
      throw new BadRequestException(
        'Transfer request requires at least one item',
      );
    }

    // A StockTransfer header carries ONE source warehouse, so a request that
    // spans two origins becomes two headers.
    const bySource = new Map<string, CreatePosTransferRequestDto['items']>();
    const productTypes = new Map<string, { type: string; name: string }>();
    for (const item of dto.items) {
      if (item.sourceWarehouseId === showroomId) {
        throw new BadRequestException(
          'Source location must differ from the current showroom',
        );
      }
      if (!productTypes.has(item.productId)) {
        const product = await this.prisma.product.findFirst({
          where: { id: item.productId },
          select: { type: true, name: true },
        });
        productTypes.set(
          item.productId,
          product ?? { type: '', name: item.productId },
        );
      }
      // A variable product's stock lives on its variants — a product-level
      // request would move an unspecified mix of sizes/colours.
      if (
        productTypes.get(item.productId)!.type === 'variable' &&
        !item.variantId
      ) {
        throw new BadRequestException(
          `"${productTypes.get(item.productId)!.name}" is a variable product — choose the variant to transfer`,
        );
      }

      // Enforce the EXACT variant's stock, not the product total. A transfer is
      // SKU-precise: each variant carries its own SKU and its own inventory
      // rows, so a quantity validated against the product aggregate would let a
      // request move stock belonging to a different variant. This is enforced
      // here as well as in the UI, because the API is reachable directly.
      if (item.variantId) {
        const variantStock = await this.prisma.physicalInventory.findFirst({
          where: {
            productId: item.productId,
            variantId: item.variantId,
            warehouseId: item.sourceWarehouseId,
            quantity: { gt: 0 },
          },
          select: { quantity: true, reservedQuantity: true },
        });
        const variantAvailable = Math.max(
          0,
          (variantStock?.quantity ?? 0) - (variantStock?.reservedQuantity ?? 0),
        );
        if (variantAvailable < item.quantity) {
          throw new BadRequestException(
            `Insufficient stock for this variant at the source location. Available: ${variantAvailable}, needed: ${item.quantity}.`,
          );
        }
      }
      const list = bySource.get(item.sourceWarehouseId) ?? [];
      list.push(item);
      bySource.set(item.sourceWarehouseId, list);
    }

    // Validate EVERY source before writing anything — no half-created headers
    // when one location cannot cover its share.
    for (const [sourceWarehouseId, items] of bySource) {
      for (const item of items) {
        const availability = await this.stock.checkPhysicalAvailability(
          item.productId,
          sourceWarehouseId,
          item.variantId,
        );
        if (availability.availableStock < item.quantity) {
          const product = await this.prisma.product.findFirst({
            where: { id: item.productId },
            select: { name: true },
          });
          throw new BadRequestException(
            `"${product?.name ?? item.productId}" has only ${Math.max(availability.availableStock, 0)} available at that location (requested ${item.quantity})`,
          );
        }
      }
    }

    // Re-send safety: when the checkout popup is reopened (or Complete
    // Checkout re-runs validation) an identical request that is still waiting
    // for approval is reused instead of duplicated — same source → showroom,
    // same product/variant, same quantity, and raised by the SAME cashier. The
    // requester filter matters when two POS sessions run in one showroom: a
    // second cashier must never adopt (and later "receive") a colleague's
    // in-flight request.
    const pendingHeaders = bySource.size
      ? await this.prisma.stockTransfer.findMany({
          where: {
            destWarehouseId: showroomId,
            status: { in: ['REQUESTED', 'APPROVING'] },
            requestedBy: cashierId,
            sourceWarehouseId: { in: [...bySource.keys()] },
          },
          include: { items: true },
        })
      : [];

    const newBySource = new Map<string, CreatePosTransferRequestDto['items']>();
    const reused: Array<{
      headerId: string;
      status: string;
      item: CreatePosTransferRequestDto['items'][number];
    }> = [];
    for (const [sourceWarehouseId, items] of bySource) {
      const fresh: CreatePosTransferRequestDto['items'] = [];
      for (const item of items) {
        const match = pendingHeaders.find(
          (h) =>
            h.sourceWarehouseId === sourceWarehouseId &&
            h.items.some(
              (it) =>
                it.productId === item.productId &&
                (it.variantId ?? null) === (item.variantId ?? null) &&
                it.quantity === item.quantity,
            ),
        );
        if (match) {
          reused.push({ headerId: match.id, status: match.status, item });
        } else {
          fresh.push(item);
        }
      }
      if (fresh.length) newBySource.set(sourceWarehouseId, fresh);
    }

    const transfers: Array<{
      id: string;
      productId: string;
      variantId?: string;
      quantity: number;
      sourceWarehouseId: string;
      status: string;
    }> = [];

    await this.prisma.$transaction(async (tx) => {
      let group = 0;
      for (const [sourceWarehouseId, items] of newBySource) {
        group += 1;
        const idempotencyKey = `POS_TRF_${cashierId}_${Date.now()}_${group}_${Math.random().toString(36).slice(2, 8)}`;

        // The header is what an approver reads first — put the actual wares
        // in the notes so a request is legible without opening its items.
        const labels: string[] = [];
        for (const item of items) {
          const product = await tx.product.findFirst({
            where: { id: item.productId },
            select: { name: true },
          });
          labels.push(`${item.quantity}x ${product?.name ?? item.productId}`);
        }

        const transfer = await tx.stockTransfer.create({
          data: {
            idempotencyKey,
            sourceWarehouseId,
            destWarehouseId: showroomId,
            status: 'REQUESTED',
            notes: dto.notes
              ? `${dto.notes} — ${labels.join(', ')}`
              : `Transfer requested from POS — ${labels.join(', ')}`,
            performedBy: cashierId,
            requestedBy: cashierId,
            orderId: dto.orderId || null,
            items: {
              create: items.map((item) => ({
                productId: item.productId,
                variantId: item.variantId ?? null,
                quantity: item.quantity,
              })),
            },
          },
          include: { items: true },
        });

        for (const item of items) {
          transfers.push({
            id: transfer.id,
            productId: item.productId,
            variantId: item.variantId,
            quantity: item.quantity,
            sourceWarehouseId,
            status: 'REQUESTED',
          });
        }
      }
    });

    for (const reuse of reused) {
      transfers.push({
        id: reuse.headerId,
        productId: reuse.item.productId,
        variantId: reuse.item.variantId,
        quantity: reuse.item.quantity,
        sourceWarehouseId: reuse.item.sourceWarehouseId,
        status: reuse.status,
      });
    }

    return { transfers, count: transfers.length };
  }
}
