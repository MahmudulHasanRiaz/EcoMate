import { Inject, Injectable, Optional } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { inventoryDrizzleManagedLedger } from './managed-stock-ledger-drizzle.repository';
import { PrismaService } from '../prisma/prisma.service';
import {
  ManagedStockMovementType,
  MovementDirection,
  ReferenceEntity,
  Prisma,
} from '@prisma/client';

@Injectable()
export class ManagedStockLedgerService {
  constructor(
    private prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) private database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {}

  async record(
    params: {
      productId?: string;
      variantId?: string;
      comboId?: string;
      quantity: number;
      direction: MovementDirection;
      type: ManagedStockMovementType;
      stockBefore?: number;
      stockAfter?: number;
      reservedBefore?: number;
      reservedAfter?: number;
      referenceType?: ReferenceEntity;
      referenceId?: string;
      note?: string;
      reason?: string;
      performedById?: string;
    },
    tx?: Prisma.TransactionClient,
  ) {
    if (!tx) {
      const dual = inventoryDrizzleManagedLedger(this.database, this.flags);
      if (dual) {
        return dual.repository.record(dual.tenantId, {
          productId: params.productId ?? null,
          variantId: params.variantId ?? null,
          comboId: params.comboId ?? null,
          quantity: Math.abs(params.quantity),
          direction: params.direction,
          type: params.type,
          stockBefore: params.stockBefore ?? null,
          stockAfter: params.stockAfter ?? null,
          reservedBefore: params.reservedBefore ?? null,
          reservedAfter: params.reservedAfter ?? null,
          referenceType: params.referenceType ?? null,
          referenceId: params.referenceId ?? null,
          note: params.note ?? null,
          reason: params.reason ?? null,
          performedById: params.performedById ?? null,
        }) as never;
      }
    }
    const client = tx || this.prisma;
    return client.managedStockLedger.create({
      data: {
        productId: params.productId ?? null,
        variantId: params.variantId ?? null,
        comboId: params.comboId ?? null,
        quantity: Math.abs(params.quantity),
        direction: params.direction,
        type: params.type,
        stockBefore: params.stockBefore ?? null,
        stockAfter: params.stockAfter ?? null,
        reservedBefore: params.reservedBefore ?? null,
        reservedAfter: params.reservedAfter ?? null,
        referenceType: params.referenceType ?? null,
        referenceId: params.referenceId ?? null,
        note: params.note ?? null,
        reason: params.reason ?? null,
        performedById: params.performedById ?? null,
      },
    });
  }

  async find(params: {
    productId?: string;
    variantId?: string;
    type?: string;
    referenceType?: ReferenceEntity;
    referenceId?: string;
    page?: number;
    perPage?: number;
  }) {
    const page = params.page || 1;
    const perPage = Math.min(100, Math.max(1, Math.floor(params.perPage ?? 50) || 50));
    const where: Prisma.ManagedStockLedgerWhereInput = {};
    if (params.productId) where.productId = params.productId;
    if (params.variantId) where.variantId = params.variantId;
    if (params.type) where.type = params.type as any;
    if (params.referenceType) where.referenceType = params.referenceType;
    if (params.referenceId) where.referenceId = params.referenceId;

    const dual = inventoryDrizzleManagedLedger(this.database, this.flags);
    if (dual) {
      const bundle = await dual.repository.find(
        dual.tenantId,
        {
          productId: params.productId,
          variantId: params.variantId,
          type: params.type,
          referenceType: params.referenceType,
          referenceId: params.referenceId,
        },
        (page - 1) * perPage,
        perPage,
      );
      return this.shapeFindPage(bundle, page, perPage);
    }
    const [data, total] = await Promise.all([
      this.prisma.managedStockLedger.findMany({
        where,
        orderBy: { performedAt: 'desc' },
        skip: (page - 1) * perPage,
        take: perPage,
      }),
      this.prisma.managedStockLedger.count({ where }),
    ]);

    const productIds = [
      ...new Set(data.map((l) => l.productId).filter(Boolean)),
    ] as string[];
    const variantIds = [
      ...new Set(data.map((l) => l.variantId).filter(Boolean)),
    ] as string[];

    const [products, variants] = await Promise.all([
      productIds.length
        ? this.prisma.product.findMany({
            where: { id: { in: productIds } },
            select: { id: true, name: true, sku: true, images: true },
          })
        : [],
      variantIds.length
        ? this.prisma.productVariant.findMany({
            where: { id: { in: variantIds } },
            select: {
              id: true,
              sku: true,
              productId: true,
              attributeValues: {
                include: {
                  attributeValue: {
                    select: { id: true, value: true, attribute: { select: { name: true } } },
                  },
                },
              },
            },
          })
        : [],
    ]);

    return this.shapeFindPage({ data, total, products, variants }, page, perPage);
  }

  private shapeFindPage(
    bundle: { data: any[]; total: number; products: any[]; variants: any[] },
    page: number,
    perPage: number,
  ) {
    const { data, total, products, variants } = bundle;
    const productMap = new Map(products.map((p): [string, typeof p] => [p.id, p]));
    const variantMap = new Map(variants.map((v): [string, typeof v] => [v.id, v]));

    const mapped = data.map((l) => {
      const prod = l.productId ? productMap.get(l.productId) : null;
      const variant = l.variantId ? variantMap.get(l.variantId) : null;
      const prodImages = prod?.images;
      const firstImage = Array.isArray(prodImages) && prodImages.length ? prodImages[0] : null;
      const variantLabel = variant
        ? variant.attributeValues
            ?.map((av: any) => av.attributeValue?.value)
            .filter(Boolean)
            .join(' / ') || null
        : null;
      return {
        ...l,
        reference: l.referenceId,
        user: l.performedById,
        performedBy: l.performedById,
        productName: prod?.name || '—',
        variantName: variantLabel,
        sku: variant?.sku || prod?.sku || '—',
        image: typeof firstImage === 'string' ? firstImage : null,
      };
    });

    return {
      data: mapped,
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  }

  async hasExistingRestock(referenceId: string): Promise<boolean> {
    const dual = inventoryDrizzleManagedLedger(this.database, this.flags);
    if (dual) {
      return dual.repository.hasExistingRestock(dual.tenantId, referenceId);
    }
    const existing = await this.prisma.managedStockLedger.findFirst({
      where: {
        referenceType: ReferenceEntity.ORDER,
        referenceId,
        type: {
          in: [
            ManagedStockMovementType.RETURN,
            ManagedStockMovementType.CANCEL_RELEASE,
          ],
        },
      },
    });
    return !!existing;
  }
}
