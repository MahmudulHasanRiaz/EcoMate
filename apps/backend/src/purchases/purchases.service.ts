
import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { StockService } from '../stock/stock.service';
import { StockRouterService } from '../stock/stock-router.service';
import { CreatePurchaseDto } from './dto/create-purchase.dto';
import { CreateGrnDto } from './dto/create-grn.dto';
import { UpdatePurchaseDto } from './dto/update-purchase.dto';
import { ShortClosePurchaseDto } from './dto/short-close-purchase.dto';
import { CancelPurchaseDto } from './dto/cancel-purchase.dto';
import { Prisma } from '@prisma/client';
import { PurchaseStatus } from '../database/shared-types';
import type { InputJsonValue } from '../database/shared-types';
import { Inject, Optional } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { PurchasesDrizzleRepository } from './purchases-drizzle.repository';
import { CacheService } from '../cache/cache.service';
import {
  StockStatusSyncService,
} from '../stores/sync/stock-status-sync.service';
import {
  laneDPinned,
  type LaneDPinnedClient,
} from '../common/lane-d-pinned-drizzle.repository';

@Injectable()
export class PurchasesService {
  private readonly drizzleReads?: PurchasesDrizzleRepository;

  private readonly db: LaneDPinnedClient;

  constructor(
    private prisma: PrismaService,
    private stockService: StockService,
    private stockRouter: StockRouterService,
    // packet15-G dual-path reads ('purchases.reads', default OFF =
    // fail-to-Prisma). Optional: unwired boot/tests keep Prisma path;
    // construction never connects (lazy pool).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    // packet24 GRN post-commit side effects (inventory pattern):
    // cache is @Global; stock-status via StoresModule import.
    // @Optional appended so manual constructions keep working.
    @Optional() private cache?: CacheService,
    @Optional() private stockStatus?: StockStatusSyncService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {

    this.db = laneDPinned(database, prisma);
    this.drizzleReads = database
      ? new PurchasesDrizzleRepository(database)
      : undefined;
  }

  private drizzleRead(): { repository: PurchasesDrizzleRepository; tenantId: string } {
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads)
      throw new Error(
        'Closure "purchases.reads" is enabled but DatabaseService is not wired; ' +
          'refusing to silently fall back to Prisma',
      );
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }


  /**
   * Dual-path write selection (packet20h): 'purchases.writes'
   * (registry/env companions land in parent integration; cast
   * until then, default OFF = Prisma). Covers ONLY update with
   * items absent (supplier/dates/notes config) + remove.
   * GRN has its own granular key (packet24, see drizzleGrn).
   * shortClose/cancel have their own granular keys (packet23,
   * see drizzleShortCloseCancel).
   */
  private drizzleWrite(): {
    repository: PurchasesDrizzleRepository;
    tenantId: string;
  } {
    
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads)
      throw new Error(
        'Closure "purchases.writes" is enabled but DatabaseService ' +
          'is not wired; refusing to silently fall back to Prisma',
      );
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Money dual-path selection (packet22 batch E): granular
   * 'purchases.create' (registry/env companions land in parent
   * integration; cast until then, default OFF = Prisma
   * identical). Covers create() + items-bearing update() totals
   * only — never the coarse 'purchases.writes' cohort. GRN
   * converts separately under 'purchases.grn' (packet24, see
   * drizzleGrn) now that the packet23 stock SQL leaf exists.
   */
  private drizzleCreate(): {
    repository: PurchasesDrizzleRepository;
    tenantId: string;
  } {
    
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads)
      throw new Error(
        'Closure "purchases.create" is enabled but DatabaseService ' +
          'is not wired; refusing to silently fall back to Prisma',
      );
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * packet23 batch E: granular 'purchases.short-close' /
   * 'purchases.cancel' (registry/env companions land in parent
   * integration; cast until then, default OFF = Prisma
   * identical). Whole closures converted: neither carries a
   * stock/money leg, so one withTenant tx is atomicity-
   * identical. Never extends coarse 'purchases.writes'.
   */
  private drizzleShortCloseCancel(key: 'purchases.short-close' | 'purchases.cancel'): {
    repository: PurchasesDrizzleRepository;
    tenantId: string;
  } {
    
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads)
      throw new Error(
        `Closure "${key}" is enabled but DatabaseService is not ` +
          'wired; refusing to silently fall back to Prisma',
      );
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * packet24 batch B: granular 'purchases.grn' (registry/env
   * companions land in parent integration; cast until then,
   * default OFF = Prisma identical). Whole Serializable owning
   * closure: GRN + lots/FIFO birth + managed/physical stock
   * legs (packet23 SQL leaf) + supplier money + status + event
   * in ONE withTenant tx — never split across pools, never the
   * coarse 'purchases.writes' cohort.
   */
  private drizzleGrn(): {
    repository: PurchasesDrizzleRepository;
    tenantId: string;
  } {
    
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads)
      throw new Error(
        'Closure "purchases.grn" is enabled but DatabaseService is not ' +
          'wired; refusing to silently fall back to Prisma',
      );
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /** P5 §8.4 notify — post-commit, never propagates (inventory twin). */
  private notifyStockChanged(
    productId: string,
    variantId: string | null,
    reason: string,
  ): void {
    try {
      void this.stockStatus
        ?.notifyStockChanged(productId, variantId, reason)
        .catch(() => undefined);
    } catch {
      // never propagate into the hot mutation path
    }
  }

  private async recordEvent(
    tx: Prisma.TransactionClient,
    purchaseId: string,
    type: string,
    message: string,
    data?: Record<string, unknown>,
    performedBy?: string,
  ) {
    await tx.purchaseEvent.create({
      data: {
        purchaseId,
        type,
        message,
        data: (data ?? {}) as InputJsonValue,
        performedBy: performedBy ?? null,
      },
    });
  }

  

  

  

  

  private async validateSupplier(
    supplierId: string,
    tx: Prisma.TransactionClient,
  ) {
    const supplier = await tx.supplier.findFirst({
      where: { id: supplierId },
      select: { id: true },
    });
    if (!supplier) {
      throw new NotFoundException(`Supplier with ID ${supplierId} not found`);
    }
  }

  async create(dto: CreatePurchaseDto) {
    const vendorRef = dto.referenceNo || '';
    const notesWithRef = vendorRef
      ? `Vendor Ref: ${vendorRef}\n${dto.notes || ''}`
      : dto.notes || '';

    const drizzle = this.drizzleCreate();
    return drizzle.repository.createPurchase(drizzle.tenantId, {
        supplierId: dto.supplierId,
        notes: notesWithRef,
        orderDate: dto.orderDate,
        expectedDate: dto.expectedDate,
        items: dto.items,
      });
  }

  async findAll(page = 1, perPage = 10, status?: string, supplierId?: string, search?: string) {
    perPage = Math.min(100, Math.max(1, Math.floor(perPage) || 10));
    const drizzle = this.drizzleRead();
    {
      const { data, total } = await drizzle.repository.findAll(
        drizzle.tenantId, page, perPage, status, supplierId, search,
      );
      return {
        data,
        meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
      };
    }
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    {
      const purchase = await drizzle.repository.findOne(drizzle.tenantId, id);
      if (!purchase) {
        throw new NotFoundException(`Purchase with ID ${id} not found`);
      }
      return { ...purchase, summary: this.buildSummary(purchase) };
    }
  }

  async update(id: string, dto: UpdatePurchaseDto) {
    // Money leg (items/totals): granular 'purchases.create'
    // (packet22E); config leg stays on 'purchases.writes'.
    if (dto.items !== undefined) {
      const drizzle = this.drizzleCreate();
      return drizzle.repository.updatePurchaseItems(drizzle.tenantId, id, {
          supplierId: dto.supplierId,
          orderDate: dto.orderDate,
          expectedDate: dto.expectedDate,
          notes: dto.notes,
          items: dto.items,
        });
    }
    if (dto.items === undefined) {
      const drizzle = this.drizzleWrite();
      return drizzle.repository.updatePurchaseConfig(drizzle.tenantId, id, {
          supplierId: dto.supplierId,
          orderDate: dto.orderDate,
          expectedDate: dto.expectedDate,
          notes: dto.notes,
        });
    }
    const purchase = await this.db.purchase.findFirst({
      where: { id },
      select: { id: true, status: true },
    });

    if (!purchase) {
      throw new NotFoundException(`Purchase with ID ${id} not found`);
    }

    return this.db.$transaction(async (tx) => {
      const data: Record<string, unknown> = {};

      const grnCount = await tx.goodsReceiptNote.count({
        where: { purchaseId: id },
      });
      // Once goods moved, the commercial terms are history: costs were posted
      // against this supplier on these dates. Only free-text notes stay open.
      const locked = grnCount > 0;
      if (locked && (
        dto.supplierId !== undefined ||
        dto.orderDate !== undefined ||
        dto.expectedDate !== undefined ||
        dto.items !== undefined
      )) {
        throw new ConflictException(
          'Only notes can be updated after goods have been received',
        );
      }
      if (purchase.status === PurchaseStatus.cancelled && (
        dto.supplierId !== undefined ||
        dto.orderDate !== undefined ||
        dto.expectedDate !== undefined ||
        dto.items !== undefined
      )) {
        throw new ConflictException('Cancelled purchases are read-only except notes');
      }

      if (dto.supplierId !== undefined) {
        await this.validateSupplier(dto.supplierId, tx);
        data.supplierId = dto.supplierId;
      }
      if (dto.orderDate !== undefined) data.orderDate = new Date(dto.orderDate);
      if (dto.expectedDate !== undefined)
        data.expectedDate = new Date(dto.expectedDate);
      if (dto.notes !== undefined) data.notes = dto.notes;

      if (dto.items) {
        if (dto.items.length === 0) {
          throw new BadRequestException('At least one item is required');
        }
        for (const item of dto.items) {
          const product = await tx.product.findFirst({
            where: { id: item.productId },
            select: { id: true, type: true },
          });
          if (!product) {
            throw new BadRequestException(
              `Product ${item.productId} not found`,
            );
          }
          if (item.variantId) {
            const variant = await tx.productVariant.findFirst({
              where: { id: item.variantId },
              select: { id: true, productId: true },
            });
            if (!variant || variant.productId !== item.productId) {
              throw new BadRequestException(
                `Variant ${item.variantId} does not belong to product ${item.productId}`,
              );
            }
          } else if (product.type === 'variable') {
            throw new BadRequestException(
              `Product ${item.productId} is variable — select a variant`,
            );
          }
        }

        await tx.purchaseItem.deleteMany({ where: { purchaseId: id } });

        const newItems = dto.items.map((item) => ({
          purchaseId: id,
          productId: item.productId,
          variantId: item.variantId,
          quantity: item.quantity,
          unitPrice: new Prisma.Decimal(item.totalBill / item.quantity),
          totalPrice: new Prisma.Decimal(item.totalBill),
          totalBill: new Prisma.Decimal(item.totalBill),
          receivedQty: 0,
        }));

        await tx.purchaseItem.createMany({ data: newItems });

        const subtotal = dto.items.reduce(
          (sum, item) => sum + item.totalBill,
          0,
        );
        data.subtotal = new Prisma.Decimal(subtotal);
        data.total = new Prisma.Decimal(subtotal);
        // Replacement items start with zero received/short-closed; a stale
        // partially_received (from a pre-edit short-close) would be a lie.
        data.status = PurchaseStatus.ordered;
      }

      const updated = await tx.purchase.update({
        where: { id },
        data,
        include: {
          supplier: true,
          items: true,
          grns: true,
        },
      });
      await this.recordEvent(tx, id, 'updated', 'Purchase order updated');
      return updated;
    });
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    return drizzle.repository.removePurchase(drizzle.tenantId, id);
  }

  async createGrn(purchaseId: string, dto: CreateGrnDto, userId?: string, idempotencyKey?: string) {
    const drizzle = this.drizzleGrn();
    {
      const outcome = await drizzle.repository.createGrn(
        drizzle.tenantId,
        purchaseId,
        { warehouseId: dto.warehouseId, notes: dto.notes, items: dto.items },
        userId,
        idempotencyKey,
        (mode, imEnabled) => this.stockRouter.resolve(mode, 'add', imEnabled),
      );
      // Post-commit (Prisma fired in-tx per stock leg; hardening):
      // one prefix invalidation + per-target notify, same reasons.
      if (outcome.notify.length > 0) {
        await this.cache?.invalidateByPrefix('product:');
        for (const n of outcome.notify)
          this.notifyStockChanged(n.productId, n.variantId, n.reason);
      }
      return outcome.grn;
    }
  }

  

  async shortClose(purchaseId: string, dto: ShortClosePurchaseDto, userId?: string) {
    const drizzle = this.drizzleShortCloseCancel('purchases.short-close');
    {
      const purchase = await drizzle.repository.shortClosePurchase(
        drizzle.tenantId, purchaseId, dto.items, userId,
      );
      return { ...purchase, summary: this.buildSummary(purchase as any) };
    }
  }

  async cancel(purchaseId: string, dto: CancelPurchaseDto, userId?: string) {
    const drizzle = this.drizzleShortCloseCancel('purchases.cancel');
    {
      const purchase = await drizzle.repository.cancelPurchase(
        drizzle.tenantId, purchaseId, dto.reason, userId,
      );
      return { ...purchase, summary: this.buildSummary(purchase as any) };
    }
  }

  /** Disposition gate shared by GRN and short-close. */
  

  

  /**
   * Per-item and PO-level disposition summary: ordered → received →
   * accepted / rejected / short-closed → remaining. The financial side
   * follows the same split (accepted value from GRN lines, short value from
   * PO unit cost, supplier-borne damage excluded from inventory value).
   */
  private buildSummary(purchase: any) {
    const linesByItem = new Map<string, any[]>();
    for (const g of purchase.grns || []) {
      for (const l of g.items || []) {
        if (!l.purchaseItemId) continue;
        const arr = linesByItem.get(l.purchaseItemId) || [];
        arr.push({ ...l, grnNumber: g.grnNumber, receivedAt: g.receivedAt, receivedBy: g.receivedBy, warehouseId: g.warehouseId });
        linesByItem.set(l.purchaseItemId, arr);
      }
    }
    let orderedValue = 0;
    let acceptedValue = 0;
    let shortClosedValue = 0;
    let supplierDamageValue = 0;
    let companyDamageValue = 0;
    const items = (purchase.items || []).map((i: any) => {
      const lines = linesByItem.get(i.id) || [];
      const received = lines.reduce((s: number, l: any) => s + l.receivedQty, 0);
      const accepted = lines.reduce((s: number, l: any) => s + l.acceptedQty, 0);
      const rejected = lines.reduce((s: number, l: any) => s + l.rejectedQty, 0);
      const shortClosed = i.shortClosedQty || 0;
      const unitBase = i.quantity > 0 ? Number(i.totalBill) / Number(i.quantity) : 0;
      const lineAcceptedValue = lines.reduce((s: number, l: any) => s + Number(l.totalCost), 0);
      const lineSupplierDamage = lines
        .filter((l: any) => l.damageResponsibility !== 'company')
        .reduce((s: number, l: any) => s + l.rejectedQty * unitBase, 0);
      const lineCompanyDamage = lines
        .filter((l: any) => l.damageResponsibility === 'company')
        .reduce((s: number, l: any) => s + l.rejectedQty * unitBase, 0);
      orderedValue += Number(i.totalBill);
      acceptedValue += lineAcceptedValue;
      shortClosedValue += shortClosed * unitBase;
      supplierDamageValue += lineSupplierDamage;
      companyDamageValue += lineCompanyDamage;
      const remaining = Math.max(0, i.quantity - received - shortClosed);
      return {
        purchaseItemId: i.id,
        ordered: i.quantity,
        received,
        accepted,
        rejected,
        shortClosed,
        shortCloseReason: i.shortCloseReason || null,
        remaining,
        done: accepted + rejected + shortClosed >= i.quantity,
        unitBase,
        lines,
      };
    });
    return {
      items,
      totals: {
        orderedValue,
        acceptedValue,
        shortClosedValue,
        supplierDamageValue,
        companyDamageValue,
        remainingQty: items.reduce((s: number, i: any) => s + i.remaining, 0),
      },
    };
  }

  async getGrns(purchaseId: string) {
    const drizzle = this.drizzleRead();
    {
      const grns = await drizzle.repository.getGrns(drizzle.tenantId, purchaseId);
      if (!grns) {
        throw new NotFoundException(`Purchase with ID ${purchaseId} not found`);
      }
      return grns;
    }
  }

  async getGrn(grnId: string) {
    const drizzle = this.drizzleRead();
    {
      const grn = await drizzle.repository.getGrn(drizzle.tenantId, grnId);
      if (!grn) {
        throw new NotFoundException(`GRN with ID ${grnId} not found`);
      }
      return grn;
    }
  }
}
