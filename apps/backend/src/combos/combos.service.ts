import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  CombosDrizzleRepository,
  selectCombosReads,
  selectCombosStockGuard,
  selectCombosWrites,
} from './combos-drizzle.repository';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { getTenantContext } from '../tenancy/tenant-context';
import { PrismaService } from '../prisma/prisma.service';
import { CreateComboDto, UpdateComboDto } from './dto/combos.dto';
import { MediaService } from '../media/media.service';
import { StockRouterService } from '../stock/stock-router.service';

@Injectable()
export class CombosService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly media: MediaService,
    private readonly stockRouter: StockRouterService,
    // Drizzle read path (packet12-B, 'combos.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new CombosDrizzleRepository(database)
      : undefined;
  }
  private readonly drizzleReads?: CombosDrizzleRepository;
  private drizzleRead() {
    return selectCombosReads(this.flags, this.drizzleReads);
  }

  /**
   * Dual-path write selection (packet17-G): 'combos.writes' via
   * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_COMBOS_WRITES (+ cohort),
   * gated by DRIZZLE_DATABASE_ENABLED. Default off = Prisma.
   * Registry + env companions land in the packet17 integration
   * packet. Stock validation (validateComboItems) and MediaService
   * sync/detach stay pinned Prisma on both paths; statement order
   * around them is preserved (see repository header).
   */
  private drizzleWrite() {
    return selectCombosWrites(this.flags, this.drizzleReads);
  }

  private buildWhere(query: {
    search?: string;
    categoryId?: string;
    isActive?: boolean;
  }) {
    const where: any = {};
    if (query.search) {
      where.OR = [
        { name: { contains: query.search, mode: 'insensitive' } },
        {
          items: {
            some: {
              product: {
                name: { contains: query.search, mode: 'insensitive' },
              },
            },
          },
        },
      ];
    }
    if (query.categoryId) where.categoryId = query.categoryId;
    if (query.isActive !== undefined) where.isActive = query.isActive;
    return where;
  }

  private decodeCursor(cursor: string): { createdAt: Date; id: string } | null {
    try {
      const raw = Buffer.from(cursor, 'base64url').toString('utf8');
      const [iso, id] = raw.split('|');
      if (!iso || !id) return null;
      const createdAt = new Date(iso);
      if (isNaN(createdAt.getTime())) return null;
      return { createdAt, id };
    } catch {
      return null;
    }
  }

  private encodeCursor(createdAt: Date, id: string): string {
    return Buffer.from(`${createdAt.toISOString()}|${id}`, 'utf8').toString(
      'base64url',
    );
  }

  private readonly allowedSortFields = [
    'name',
    'createdAt',
    'updatedAt',
    'basePrice',
    'salePrice',
    'isActive',
    'isFeatured',
  ];

  private parseDate(value: string, field: string): Date {
    const d = new Date(value);
    if (isNaN(d.getTime()))
      throw new BadRequestException(`Invalid ${field} date`);
    return d;
  }

  private readonly comboInclude = {
    category: { select: { id: true, name: true } },
    items: {
      include: {
        product: {
          select: {
            id: true,
            name: true,
            slug: true,
            images: true,
            basePrice: true,
            type: true,
          },
        },
        variant: { select: { id: true, sku: true, price: true } },
      },
    },
  };

  async findAll(query: {
    page?: number;
    perPage?: number;
    search?: string;
    categoryId?: string;
    isActive?: boolean;
    sort?: string;
    order?: string;
    cursor?: string;
  }) {
    const page = query.page || 1;
    const perPage = Math.min(
      100,
      Math.max(1, Math.floor(query.perPage ?? 12) || 12),
    );
    const where = this.buildWhere(query);
    const sortField =
      query.sort && this.allowedSortFields.includes(query.sort)
        ? query.sort
        : 'createdAt';
    const d = this.drizzleRead();
    const assemble = (data: any[], total: number) => ({
      data,
      meta: {
        total,
        page,
        perPage,
        totalPages: Math.ceil(total / perPage),
        nextCursor: null,
        hasMore: false,
      },
    });
    if (d) {
      const r = await d.repository.listCombos(
        d.tenantId,
        {
          search: query.search,
          categoryId: query.categoryId,
          isActive: query.isActive,
        },
        sortField,
        query.order || 'desc',
        (page - 1) * perPage,
        perPage,
      );
      return assemble(r.data, r.total);
    }
    // Packet44-G shadow dual-read (combos.reads), OFF default;
    // assembled list shape compared. Stock-guard/write legs are
    // never shadowed/dual-executed; cursor list stays sampled.
    const prismaRead = async () => {
      const [data, total] = await Promise.all([
        this.prisma.combo.findMany({
          where,
          skip: (page - 1) * perPage,
          take: perPage,
          orderBy: { [sortField]: query.order || 'desc' },
          include: this.comboInclude,
        }),
        this.prisma.combo.count({ where }),
      ]);
      return assemble(data, total);
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'combos.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () => {
              const r = await repo.listCombos(
                tenantId,
                {
                  search: query.search,
                  categoryId: query.categoryId,
                  isActive: query.isActive,
                },
                sortField,
                query.order || 'desc',
                (page - 1) * perPage,
                perPage,
              );
              return assemble(r.data, r.total);
            }
          : null,
      ) ?? prismaRead()
    );
  }

  async findAllCursor(query: {
    cursor?: string;
    perPage?: number;
    search?: string;
    categoryId?: string;
    isActive?: boolean;
  }) {
    const perPage = Math.min(
      100,
      Math.max(1, Math.floor(query.perPage ?? 12) || 12),
    );
    const where: any = { ...this.buildWhere(query) };
    if (query.cursor) {
      const decoded = this.decodeCursor(query.cursor);
      if (decoded) {
        const searchOr = where.OR;
        delete where.OR;
        const andClauses: any[] = [];
        if (searchOr) andClauses.push({ OR: searchOr });
        andClauses.push({
          OR: [
            { createdAt: { lt: decoded.createdAt } },
            { createdAt: decoded.createdAt, id: { lt: decoded.id } },
          ],
        });
        where.AND = andClauses;
      }
    }
    const d = this.drizzleRead();
    const [data, total]: [any[], number] = d
      ? await d.repository
          .listCombosCursor(
            d.tenantId,
            {
              search: query.search,
              categoryId: query.categoryId,
              isActive: query.isActive,
            },
            query.cursor ? this.decodeCursor(query.cursor) : null,
            perPage,
          )
          .then((r) => [r.data, r.total] as [any[], number])
      : await Promise.all([
          this.prisma.combo.findMany({
            where,
            take: perPage,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            include: this.comboInclude,
          }),
          this.prisma.combo.count({
            where: this.buildWhere(query),
          }),
        ]);
    const hasMore = data.length === perPage;
    const last = data[data.length - 1];
    const nextCursor =
      hasMore && last ? this.encodeCursor(last.createdAt, last.id) : null;
    return {
      data,
      meta: {
        total,
        perPage,
        nextCursor,
        hasMore,
      },
    };
  }

  async findOne(id: string) {
    const d = this.drizzleRead();
    if (d) {
      const combo = await d.repository.comboDetail(d.tenantId, id);
      if (!combo) throw new NotFoundException('Combo not found');
      return combo;
    }
    const prismaRead = () =>
      this.prisma.combo.findFirst({
      where: { id },
      include: {
        category: true,
        items: {
          include: {
            product: {
              select: {
                id: true,
                name: true,
                slug: true,
                sku: true,
                basePrice: true,
                salePrice: true,
                managedStockQuantity: true,
                images: true,
                type: true,
                variants: {
                  select: {
                    id: true,
                    sku: true,
                    price: true,
                    managedStockQuantity: true,
                    image: true,
                    isActive: true,
                    attributeValues: {
                      select: {
                        attributeValue: {
                          select: {
                            id: true,
                            value: true,
                            attribute: { select: { id: true, name: true } },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            variant: {
              select: {
                id: true,
                sku: true,
                price: true,
                managedStockQuantity: true,
                image: true,
              },
            },
          },
        },
      },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const combo = await (shadowReadOrNull(
      this.shadow,
      'combos.reads',
      tenantId,
      prismaRead,
      repo && tenantId ? () => repo.comboDetail(tenantId, id) : null,
    ) ?? prismaRead());
    if (!combo) throw new NotFoundException('Combo not found');
    return combo;
  }

  private async validateComboItems(
    items: { productId: string; variantId?: string; quantity: number }[],
  ) {
    // Packet28 'combos.stock-guard' (flag OFF): whole guard one
    // read-only tx; Prisma guard below is the fallback.
    const drizzle = selectCombosStockGuard(this.flags, this.drizzleReads);
    if (drizzle) {
      return drizzle.repository.validateComboItems(drizzle.tenantId, items);
    }
    // Packet63-G shadow (OFF): guard ok-projection dual-read
    // compare only; combo create/update writes and every
    // stock movement are never dual-executed. A Prisma guard
    // throw propagates untouched and no shadow run starts.
    const prismaLeg = async () => {
      await this.validateComboItemsPrisma(items);
      return { ok: true as const };
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    await (shadowReadOrNull(
      this.shadow,
      'combos.stock-guard',
      tenantId,
      prismaLeg,
      repo && tenantId
        ? async () => {
            await repo.validateComboItems(tenantId, items);
            return { ok: true as const };
          }
        : null,
    ) ?? prismaLeg());
  }

  private async validateComboItemsPrisma(
    items: { productId: string; variantId?: string; quantity: number }[],
  ) {
    const productIds = [...new Set(items.map((i) => i.productId))];
    const products = await this.prisma.product.findMany({
      where: { id: { in: productIds } },
      select: {
        id: true,
        name: true,
        availabilityMode: true,
        managedStockQuantity: true,
        reservedStock: true,
        manageStock: true,
        variants: {
          select: { id: true, managedStockQuantity: true, reservedStock: true },
        },
      },
    });
    const productMap = new Map(products.map((p) => [p.id, p]));

    // Mode-aware availability (owner rule): each component is checked
    // against the layer its OWN availabilityMode sells from — the old check
    // read the parent managed counter for every mode and every variant.
    // INVENTORY_CONTROLLED components read physical availability summed
    // across all warehouses (a combo is fulfilled from wherever stock sits).
    const imEnabled = await this.stockRouter.isInventoryManagementEnabled();
    const icProductIds = products
      .filter((p) => p.availabilityMode === 'INVENTORY_CONTROLLED')
      .map((p) => p.id);
    const physicalByProduct = new Map<string, number>();
    const physicalByVariant = new Map<string, number>();
    if (imEnabled && icProductIds.length > 0) {
      const rows = await this.prisma.physicalInventory.findMany({
        where: { productId: { in: icProductIds } },
        select: {
          productId: true,
          variantId: true,
          quantity: true,
          reservedQuantity: true,
        },
      });
      for (const row of rows) {
        const available = Math.max(0, row.quantity - row.reservedQuantity);
        physicalByProduct.set(
          row.productId,
          (physicalByProduct.get(row.productId) ?? 0) + available,
        );
        if (row.variantId) {
          physicalByVariant.set(
            row.variantId,
            (physicalByVariant.get(row.variantId) ?? 0) + available,
          );
        }
      }
    }

    for (const item of items) {
      const product = productMap.get(item.productId);
      if (!product)
        throw new NotFoundException(`Product ${item.productId} not found`);
      if (item.variantId) {
        const hasVariant = product.variants.some(
          (v) => v.id === item.variantId,
        );
        if (!hasVariant)
          throw new BadRequestException(
            `Variant ${item.variantId} does not belong to product ${item.productId}`,
          );
      }

      const mode = product.availabilityMode ?? 'MANAGED_STOCK';
      if (mode === 'ALWAYS_IN_STOCK') continue;
      if (mode === 'ALWAYS_OUT_OF_STOCK') {
        throw new BadRequestException(
          `Product "${product.name}" is always out of stock and cannot be added to a combo`,
        );
      }
      if (mode === 'INVENTORY_CONTROLLED') {
        if (!imEnabled) {
          throw new BadRequestException(
            `Product "${product.name}" is stocked in physical inventory, but Inventory Management is disabled — it cannot be added to a combo`,
          );
        }
        const available = item.variantId
          ? (physicalByVariant.get(item.variantId) ?? 0)
          : (physicalByProduct.get(item.productId) ?? 0);
        if (item.quantity > available) {
          throw new BadRequestException(
            `Insufficient stock for product "${product.name}"`,
          );
        }
        continue;
      }
      // MANAGED_STOCK: a product that does not track stock is not gated.
      if (!product.manageStock) continue;
      const variant = item.variantId
        ? product.variants.find((v) => v.id === item.variantId)
        : undefined;
      const available = variant
        ? variant.managedStockQuantity - (variant.reservedStock ?? 0)
        : product.managedStockQuantity - (product.reservedStock ?? 0);
      if (item.quantity > available) {
        throw new BadRequestException(
          `Insufficient stock for product "${product.name}"`,
        );
      }
    }
  }

  async create(dto: CreateComboDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      if (await drizzle.repository.slugExists(drizzle.tenantId, dto.slug)) {
        throw new ConflictException('Slug already exists');
      }
    } else {
      const existing = await this.prisma.combo.findFirst({
        where: { slug: dto.slug },
      });
      if (existing) throw new ConflictException('Slug already exists');
    }

    await this.validateComboItems(dto.items);

    const combo = drizzle
      ? await drizzle.repository
          .createCombo(drizzle.tenantId, {
            name: dto.name,
            slug: dto.slug,
            description: dto.description,
            shortDesc: dto.shortDesc,
            basePrice: dto.basePrice,
            salePrice: dto.salePrice,
            image: dto.image,
            images: dto.images || [],
            categoryId: dto.categoryId,
            tags: dto.tags,
            seoMeta: dto.seoMeta,
            isFeatured: dto.isFeatured || false,
            isActive: dto.isActive ?? true,
            startDate: dto.startDate
              ? this.parseDate(dto.startDate, 'startDate')
              : undefined,
            endDate: dto.endDate
              ? this.parseDate(dto.endDate, 'endDate')
              : undefined,
            items: dto.items,
          })
          .catch((e: any) => {
            // Slug race between guard read and insert.
            if (e?.code === 'P2002') {
              throw new ConflictException('Slug already exists');
            }
            throw e;
          })
      : await this.prisma.combo.create({
          data: {
            name: dto.name,
            slug: dto.slug,
            description: dto.description,
            shortDesc: dto.shortDesc,
            basePrice: dto.basePrice,
            salePrice: dto.salePrice,
            image: dto.image,
            images: (dto.images || []) as any,
            categoryId: dto.categoryId,
            tags: dto.tags as any,
            seoMeta: dto.seoMeta,
            isFeatured: dto.isFeatured || false,
            isActive: dto.isActive ?? true,
            startDate: dto.startDate
              ? this.parseDate(dto.startDate, 'startDate')
              : undefined,
            endDate: dto.endDate
              ? this.parseDate(dto.endDate, 'endDate')
              : undefined,
            items: {
              create: dto.items.map((item) => ({
                productId: item.productId,
                variantId: item.variantId,
                quantity: item.quantity,
                price: item.price,
              })),
            },
          },
          include: {
            category: true,
            items: {
              include: {
                product: {
                  select: {
                    id: true,
                    name: true,
                    slug: true,
                    images: true,
                    basePrice: true,
                  },
                },
                variant: { select: { id: true, sku: true, price: true } },
              },
            },
          },
        });

    const allUrls = [...(dto.image ? [dto.image] : []), ...(dto.images || [])];
    if (allUrls.length) {
      const synced = await this.media.syncEntityImages(
        'combo',
        combo.id,
        allUrls,
      );
      const [featured, ...rest] = synced;
      if (
        featured !== dto.image ||
        JSON.stringify(rest) !== JSON.stringify(dto.images || [])
      ) {
        if (drizzle) {
          await drizzle.repository.updateComboImages(
            drizzle.tenantId,
            combo.id,
            featured || null,
            rest,
          );
        } else {
          await this.prisma.combo.update({
            where: { id: combo.id },
            data: { image: featured || null, images: rest as any },
          });
        }
        combo.image = featured || null;
        combo.images = rest;
      }
    }

    return combo;
  }

  async update(id: string, dto: UpdateComboDto) {
    const drizzle = this.drizzleWrite();
    const combo = drizzle
      ? await drizzle.repository.findWriteBasics(drizzle.tenantId, id)
      : await this.prisma.combo.findFirst({ where: { id } });
    if (!combo) throw new NotFoundException('Combo not found');

    if (dto.slug && dto.slug !== combo.slug) {
      const exist = drizzle
        ? await drizzle.repository.slugExists(drizzle.tenantId, dto.slug, id)
        : await this.prisma.combo.findFirst({
            where: { slug: dto.slug },
          });
      if (exist) throw new ConflictException('Slug already exists');
    }

    const data: any = { ...dto };
    delete data.items;

    if (dto.tags) data.tags = dto.tags as any;
    if (dto.images !== undefined) data.images = dto.images as any;
    if (dto.seoMeta) data.seoMeta = dto.seoMeta;
    if (dto.startDate)
      data.startDate = this.parseDate(dto.startDate, 'startDate');
    if (dto.endDate) data.endDate = this.parseDate(dto.endDate, 'endDate');

    if (drizzle) {
      await drizzle.repository
        .updateCombo(drizzle.tenantId, id, data)
        .catch((e: any) => {
          if (e?.code === 'P2002') {
            throw new ConflictException('Slug already exists');
          }
          throw e;
        });
    } else {
      await this.prisma.combo.update({
        where: { id },
        data,
        include: { category: true },
      });
    }

    if (dto.items) {
      await this.validateComboItems(dto.items);
      if (drizzle) {
        await drizzle.repository.replaceItems(drizzle.tenantId, id, dto.items);
      } else {
        await this.prisma.comboItem.deleteMany({ where: { comboId: id } });
        await this.prisma.comboItem.createMany({
          data: dto.items.map((item) => ({
            comboId: id,
            productId: item.productId,
            variantId: item.variantId,
            quantity: item.quantity,
            price: item.price,
          })),
        });
      }
    }

    if (dto.image !== undefined || dto.images !== undefined) {
      const featured = dto.image !== undefined ? dto.image : combo.image;
      const gallery =
        dto.images !== undefined
          ? dto.images
          : (combo.images as string[] | null) || [];
      const allUrls = [...(featured ? [featured] : []), ...gallery];
      const synced = await this.media.syncEntityImages('combo', id, allUrls);
      const [newFeatured, ...rest] = synced;
      if (drizzle) {
        await drizzle.repository.updateComboImages(
          drizzle.tenantId,
          id,
          newFeatured || null,
          rest,
        );
      } else {
        await this.prisma.combo.update({
          where: { id },
          data: { image: newFeatured || null, images: rest as any },
        });
      }
    }

    return this.findOne(id);
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const combo = await drizzle.repository.findWriteBasics(
        drizzle.tenantId,
        id,
      );
      if (!combo) {
        // findFirstOrThrow parity: P2025 surfaces uncaught.
        const err = new Error('No Combo found') as Error & { code: string };
        err.code = 'P2025';
        throw err;
      }
    } else {
      await this.prisma.combo.findFirstOrThrow({ where: { id } });
    }
    await this.media.detachAll('combo', id);
    try {
      if (drizzle) {
        await drizzle.repository.removeCombo(drizzle.tenantId, id);
      } else {
        await this.prisma.combo.delete({ where: { id } });
      }
    } catch (e: any) {
      if (e.code === 'P2003') {
        throw new BadRequestException(
          'Cannot delete combo with existing orders. Deactivate it instead.',
        );
      }
      throw e;
    }
    return { message: 'Combo deleted' };
  }
}
