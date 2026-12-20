import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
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
import { DiscountsDrizzleRepository } from './discounts-drizzle.repository';
import {
  DiscountsEvaluateDrizzleRepository,
  evaluateForCartInTx,
  type EvaluateCartExactResult,
  type EvaluateCartInput,
  type EvaluateTx,
} from './discounts-evaluate-drizzle.repository';
import { exactSubtotal } from './discount-evaluation-exact';
import { PrismaService } from '../prisma/prisma.service';
import { TenantEntitlementsService } from '../tenancy/tenant-entitlements.service';

export const DISCOUNT_CAMPAIGNS_FEATURE = 'admin_discount_campaigns';
import {
  evaluateDiscounts,
  isOnSalePrice,
  type CategoryNode,
  type DiscountLine,
  type DiscountRule,
} from './discount-evaluation';
import {
  CreateDiscountDto,
  EvaluateDiscountsDto,
  UpdateDiscountDto,
} from './dto/discount.dto';

/**
 * D19 — Advanced (automatic) discounts, extended by Discount V2
 * (2026-10-24: scoped thresholds, sale exclusion, per-order cap,
 * coupon-stack control, usage caps, first-order-only, priority,
 * variant narrowing, scope names for the admin list).
 *
 * This service owns CRUD plus the two evaluation entry points:
 * - evaluateForCart(): the storefront-facing path (public endpoint) — the
 *   customer sees exactly what order creation will charge.
 * - The order-creation path calls evaluateForCart() with the caller's
 *   transaction client + order context (coupon code, customer key), so
 *   the rule read and the cap/first-order checks are consistent with
 *   the order write. Both funnel into the same pure engine, so display
 *   and charge can never disagree — except for per-customer and
 *   first-order rules on the public endpoint, where the customer is
 *   unknown at display time (order creation is authoritative there).
 */
@Injectable()
export class DiscountsService {
  private readonly drizzleReads?: DiscountsDrizzleRepository;
  private readonly drizzleEvaluateRepo?: DiscountsEvaluateDrizzleRepository;

  constructor(
    private prisma: PrismaService,
    @Optional()
    private readonly entitlements?: TenantEntitlementsService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new DiscountsDrizzleRepository(database)
      : undefined;
    this.drizzleEvaluateRepo = database
      ? new DiscountsEvaluateDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet15-I): 'discounts.reads'
   * only, default off. Scope: admin findAll/findOne/
   * findApplications. findActiveRules/findActiveSummaries stay
   * Prisma; evaluateForCart has its own packet25-A closure
   * ('discounts.evaluate', drizzleEvaluate below) and stays Prisma
   * under reads/writes alone (test-pinned).
   * Admin CRUD writes have their own closure ('discounts.writes',
   * drizzleWrite below, packet18a) including scope-target
   * existence reads (§3.6 conversion unit = tx/call closure);
   * pure scope/value validation below stays single-sourced and
   * runs via callback inside the write tx.
   */
  private drizzleRead() {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('discounts.reads', tenantId)) return null;
    if (!this.drizzleReads)
      throw new Error(
        'Closure "discounts.reads" is enabled but DatabaseService is not wired into DiscountsModule; refusing to silently fall back to Prisma',
      );
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet18a, categories pattern):
   * 'discounts.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_DISCOUNTS_WRITES (+ optional _TENANTS cohort),
   * gated by DRIZZLE_DATABASE_ENABLED. Default off = Prisma;
   * rollback is flipping the flag off. Registry entry + env
   * companions land in the packet18 integration packet (not touched
   * here; the ClosureKey cast goes away then) — until registered,
   * production warns + fails to Prisma and dev/test throw on the
   * unknown key. Flags-unwired short-circuits first.
   */
  private drizzleWrite() {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled('discounts.writes' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "discounts.writes" is enabled but DatabaseService is not wired into DiscountsModule; refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Packet25-A evaluate selection: 'discounts.evaluate' (granular,
   * flag OFF default). Governs ONLY the standalone public-cart
   * evaluateForCart (no caller tx). The order path passes a Prisma
   * tx client and stays Prisma even with this flag ON — the leaf
   * converts inside a converted orders.create tx via
   * evaluateForCartDrizzle below (which that closure must require);
   * splitting a Prisma order tx across pools is refused by shape.
   */
  private drizzleEvaluate() {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled('discounts.evaluate' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleEvaluateRepo) {
      throw new Error(
        'Closure "discounts.evaluate" is enabled but DatabaseService is not wired into DiscountsModule; refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleEvaluateRepo, tenantId: requireTenantId() };
  }

  /**
   * SQL InTx leaf joining a converted caller's TenantTx
   * (packet25-A; future orders.create whole-tx). Packet26-A:
   * exact-money STRING amounts (fixed 2dp, rounding-once HALF_UP,
   * reconciling lines/byDiscount/total) — the packet25-D §4
   * contract; item prices may be exact strings. Entitlement gate
   * identical to evaluateForCart; tenant-predicated cap lock inside
   * the leaf. Caller closure must require 'discounts.evaluate'.
   */
  async evaluateForCartDrizzle(
    tx: EvaluateTx,
    tenantId: string,
    dto: EvaluateCartInput,
    now = new Date(),
    opts: {
      couponCode?: string;
      customerKey?: { userId?: string; phone?: string };
    } = {},
  ): Promise<EvaluateCartExactResult> {
    if (!this.canUseCampaigns()) {
      return {
        subtotal: exactSubtotal(
          dto.items.map((i) => ({
            productId: i.productId,
            categoryIds: [],
            quantity: i.quantity,
            unitPrice:
              typeof i.unitPrice === 'number'
                ? String(i.unitPrice)
                : i.unitPrice,
            addonAmount:
              i.addonAmount === undefined
                ? '0'
                : typeof i.addonAmount === 'number'
                  ? String(i.addonAmount)
                  : i.addonAmount,
          })),
        ),
        autoDiscount: '0.00',
        lines: [],
        byDiscount: [],
        skipped: [],
      };
    }
    return evaluateForCartInTx(tx, tenantId, dto, now, opts);
  }

  // Discount Campaigns micro add-on: without the flag campaigns never
  // apply (downgrade stops serving, like custom landing pages) — the
  // controller gate covers the API, this covers order creation, which
  // calls evaluateForCart() directly. Coupons are unaffected.
  private canUseCampaigns(): boolean {
    return this.entitlements?.canUse(DISCOUNT_CAMPAIGNS_FEATURE) ?? false;
  }

  async findAll() {
    const withScopeNames = (
      discounts: Array<Record<string, unknown> & { scope?: unknown; categoryIds?: string[] | null; productIds?: string[] | null }>,
      categoryNames: Map<string, string>,
      productNames: Map<string, string>,
    ) =>
      discounts.map((d) => ({
        ...d,
        scopeNames:
          d.scope === 'CATEGORY'
            ? (d.categoryIds ?? []).map((id) => categoryNames.get(id) ?? id)
            : d.scope === 'PRODUCT'
              ? (d.productIds ?? []).map((id) => productNames.get(id) ?? id)
              : [],
      }));
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const { discounts, categoryNames, productNames } =
        await drizzle.repository.findAll(drizzle.tenantId);
      return withScopeNames(
        discounts as never,
        categoryNames,
        productNames,
      );
    }
    // Packet44-G shadow dual-read (discounts.reads), OFF default;
    // assembled scopeNames shape compared. evaluateForCart /
    // findActiveRules (money) are never shadowed/dual-executed.
    const prismaRead = async () => {
      const discounts = await this.prisma.discount.findMany({
        orderBy: { createdAt: 'desc' },
        include: { _count: { select: { applications: true } } },
      });
      const categoryIds = [
        ...new Set(discounts.flatMap((d) => d.categoryIds ?? [])),
      ];
      const productIds = [
        ...new Set(discounts.flatMap((d) => d.productIds ?? [])),
      ];
      const [categories, products] = await Promise.all([
        this.prisma.category.findMany({
          where: { id: { in: categoryIds } },
          select: { id: true, name: true },
        }),
        this.prisma.product.findMany({
          where: { id: { in: productIds } },
          select: { id: true, name: true },
        }),
      ]);
      return withScopeNames(
        discounts as never,
        new Map(categories.map((c) => [c.id, c.name])),
        new Map(products.map((p) => [p.id, p.name])),
      );
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'discounts.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () => {
              const { discounts, categoryNames, productNames } =
                await repo.findAll(tenantId);
              return withScopeNames(
                discounts as never,
                categoryNames,
                productNames,
              );
            }
          : null,
      ) ?? prismaRead()
    );
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.discount.findFirst({
        where: { id },
        include: { _count: { select: { applications: true } } },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const discount = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'discounts.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findOne(tenantId, id) : null,
        ) ?? prismaRead());
    if (!discount) throw new NotFoundException('Discount not found');
    return discount;
  }

  async findApplications(id: string) {
    await this.findOne(id);
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findApplications(drizzle.tenantId, id);
    }
    return this.prisma.discountApplication.findMany({
      where: { discountId: id },
      orderBy: { createdAt: 'desc' },
      include: { order: { select: { displayId: true, total: true } } },
    });
  }

  /** Schedule-active rules only (condition + scope are evaluated per cart). */
  async findActiveRules(now = new Date()): Promise<DiscountRule[]> {
    const rows = await this.prisma.discount.findMany({
      where: {
        isActive: true,
        OR: [{ startsAt: null }, { startsAt: { lte: now } }],
        AND: [{ OR: [{ endsAt: null }, { endsAt: { gte: now } }] }],
      },
      orderBy: { createdAt: 'asc' },
      // Only the columns toRule reads — this runs on every cart
      // evaluation and every order creation.
      select: {
        id: true, title: true, scope: true, categoryIds: true,
        productIds: true, variantIds: true, type: true, value: true,
        minOrderAmount: true, minQuantity: true, excludeSaleItems: true,
        maxDiscountAmount: true, combineWithCoupon: true, maxUses: true,
        maxUsesPerCustomer: true, firstOrderOnly: true, priority: true,
        startsAt: true, endsAt: true, isActive: true,
      },
    });
    return rows.map(toRule);
  }

  /** Active rules as a public summary (no internals, safe for storefront). */
  async findActiveSummaries(now = new Date()) {
    if (!this.canUseCampaigns()) return [];
    const rows = await this.findActiveRules(now);
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      scope: r.scope,
      type: r.type,
      value: r.value,
      minOrderAmount: r.minOrderAmount,
      minQuantity: r.minQuantity,
      excludeSaleItems: r.excludeSaleItems,
      maxDiscountAmount: r.maxDiscountAmount,
      combineWithCoupon: r.combineWithCoupon,
      firstOrderOnly: r.firstOrderOnly,
      priority: r.priority,
      startsAt: r.startsAt,
      endsAt: r.endsAt,
    }));
  }

  async create(dto: CreateDiscountDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.create(drizzle.tenantId, dto, (check) =>
        this.assertScopeTargetsPure(check),
      );
    }
    const data = await this.validateScopeTargets(dto);
    // title is required on create (the DTO guarantees it); the shared
    // validator's return type leaves it optional for the update path.
    return this.prisma.discount.create({
      data: { ...data, title: dto.title },
    });
  }

  async update(id: string, dto: UpdateDiscountDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.update(
          drizzle.tenantId,
          id,
          dto,
          (check) => this.assertScopeTargetsPure(check),
        );
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Discount not found');
        }
        throw err;
      }
    }
    // One read: findOne already returns every field the merge below
    // needs (the previous code re-fetched the same row immediately).
    const current = await this.findOne(id);
    const merged = {
      scope: dto.scope ?? current!.scope,
      categoryIds: dto.categoryIds ?? current!.categoryIds,
      productIds: dto.productIds ?? current!.productIds,
      // Leaving PRODUCT scope clears variant narrowing (validated as []),
      // so a scope change away from PRODUCT never trips the narrowing
      // guard on the rule's own stale variantIds.
      variantIds:
        (dto.scope ?? current!.scope) !== 'PRODUCT'
          ? []
          : (dto.variantIds ?? current!.variantIds),
      type: dto.type ?? current!.type,
      value: dto.value ?? Number(current!.value),
    };
    await this.validateScopeTargets(merged);
    const clearsVariants = merged.scope !== 'PRODUCT';
    return this.prisma.discount.update({
      where: { id },
      data: {
        ...(dto.title !== undefined ? { title: dto.title } : {}),
        ...(dto.scope !== undefined ? { scope: dto.scope } : {}),
        ...(dto.categoryIds !== undefined
          ? { categoryIds: dto.categoryIds }
          : {}),
        ...(dto.productIds !== undefined
          ? { productIds: dto.productIds }
          : {}),
        ...(clearsVariants
          ? { variantIds: [] }
          : dto.variantIds !== undefined
            ? { variantIds: dto.variantIds }
            : {}),
        ...(dto.type !== undefined ? { type: dto.type } : {}),
        ...(dto.value !== undefined ? { value: dto.value } : {}),
        ...(dto.minOrderAmount !== undefined
          ? { minOrderAmount: dto.minOrderAmount }
          : {}),
        ...(dto.minQuantity !== undefined
          ? { minQuantity: dto.minQuantity }
          : {}),
        ...(dto.excludeSaleItems !== undefined
          ? { excludeSaleItems: dto.excludeSaleItems }
          : {}),
        ...(dto.maxDiscountAmount !== undefined
          ? { maxDiscountAmount: dto.maxDiscountAmount }
          : {}),
        ...(dto.combineWithCoupon !== undefined
          ? { combineWithCoupon: dto.combineWithCoupon }
          : {}),
        ...(dto.maxUses !== undefined ? { maxUses: dto.maxUses } : {}),
        ...(dto.maxUsesPerCustomer !== undefined
          ? { maxUsesPerCustomer: dto.maxUsesPerCustomer }
          : {}),
        ...(dto.firstOrderOnly !== undefined
          ? { firstOrderOnly: dto.firstOrderOnly }
          : {}),
        ...(dto.priority !== undefined ? { priority: dto.priority } : {}),
        ...(dto.startsAt !== undefined
          ? { startsAt: dto.startsAt ? new Date(dto.startsAt) : null }
          : {}),
        // endsAt: null is a real instruction (reopen), not an omission.
        ...(dto.endsAt !== undefined
          ? { endsAt: dto.endsAt ? new Date(dto.endsAt) : null }
          : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        await drizzle.repository.remove(drizzle.tenantId, id);
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Discount not found');
        }
        throw err;
      }
      return { message: 'Deleted' };
    }
    const discount = await this.findOne(id);
    if ((discount as any)._count.applications > 0) {
      throw new BadRequestException(
        'Cannot delete a discount that has been applied to orders — deactivate it instead',
      );
    }
    await this.prisma.discount.delete({ where: { id } });
    return { message: 'Deleted' };
  }

  /**
   * Shared scope/value validation. A rule pointing at nothing (CATEGORY
   * with no categories, PRODUCT with no products) would silently never
   * apply — fail at creation instead. Referenced ids must exist.
   */
  /**
   * Pure (no-DB) scope/value checks, single-sourced for both
   * paths: Prisma validateScopeTargets below, and the Drizzle
   * write tx via callback (packet18a).
   */
  private assertScopeTargetsPure(input: {
    scope: string;
    categoryIds?: string[];
    productIds?: string[];
    variantIds?: string[];
    type: string;
    value: number;
  }) {
    const categoryIds = input.categoryIds ?? [];
    const productIds = input.productIds ?? [];
    const variantIds = input.variantIds ?? [];
    if (input.scope === 'CATEGORY' && categoryIds.length === 0) {
      throw new BadRequestException(
        'A category discount needs at least one category',
      );
    }
    if (input.scope === 'PRODUCT' && productIds.length === 0) {
      throw new BadRequestException(
        'A product discount needs at least one product',
      );
    }
    if (input.scope !== 'PRODUCT' && variantIds.length > 0) {
      throw new BadRequestException(
        'Variants can only narrow a product discount',
      );
    }
    if (input.type === 'percentage' && (input.value <= 0 || input.value > 100)) {
      throw new BadRequestException(
        'A percentage discount must be between 0 and 100',
      );
    }
    if (input.type === 'flat' && input.value < 0) {
      throw new BadRequestException('A flat discount cannot be negative');
    }
  }

  private async validateScopeTargets(input: {
    scope: string;
    categoryIds?: string[];
    productIds?: string[];
    variantIds?: string[];
    type: string;
    value: number;
    title?: string;
    minOrderAmount?: number | null;
    minQuantity?: number | null;
    excludeSaleItems?: boolean;
    maxDiscountAmount?: number | null;
    combineWithCoupon?: boolean;
    maxUses?: number | null;
    maxUsesPerCustomer?: number | null;
    firstOrderOnly?: boolean;
    priority?: number;
    startsAt?: string | null;
    endsAt?: string | null;
    isActive?: boolean;
  }) {
    const categoryIds = input.categoryIds ?? [];
    const productIds = input.productIds ?? [];
    const variantIds = input.variantIds ?? [];
    this.assertScopeTargetsPure(input);
    // Existence checks are independent — run them concurrently instead
    // of three sequential round trips.
    const [foundCategories, foundProducts, foundVariants] = await Promise.all([
      categoryIds.length > 0
        ? this.prisma.category.findMany({
            where: { id: { in: categoryIds } },
            select: { id: true },
          })
        : Promise.resolve([]),
      productIds.length > 0
        ? this.prisma.product.findMany({
            where: { id: { in: productIds } },
            select: { id: true },
          })
        : Promise.resolve([]),
      variantIds.length > 0
        ? this.prisma.productVariant.findMany({
            where: { id: { in: variantIds } },
            select: { id: true, productId: true },
          })
        : Promise.resolve([]),
    ]);
    if (foundCategories.length !== new Set(categoryIds).size) {
      throw new BadRequestException('One or more categories do not exist');
    }
    if (foundProducts.length !== new Set(productIds).size) {
      throw new BadRequestException('One or more products do not exist');
    }
    if (variantIds.length > 0) {
      const productSet = new Set(productIds);
      if (
        foundVariants.length !== new Set(variantIds).size ||
        foundVariants.some((v) => !productSet.has(v.productId))
      ) {
        throw new BadRequestException(
          'One or more variants do not exist or belong to another product',
        );
      }
    }
    return {
      title: input.title,
      scope: input.scope,
      categoryIds,
      productIds,
      variantIds,
      type: input.type,
      value: input.value,
      minOrderAmount: input.minOrderAmount ?? null,
      minQuantity: input.minQuantity ?? null,
      excludeSaleItems: input.excludeSaleItems ?? false,
      maxDiscountAmount: input.maxDiscountAmount ?? null,
      combineWithCoupon: input.combineWithCoupon ?? true,
      maxUses: input.maxUses ?? null,
      maxUsesPerCustomer: input.maxUsesPerCustomer ?? null,
      firstOrderOnly: input.firstOrderOnly ?? false,
      priority: input.priority ?? 0,
      startsAt: input.startsAt ? new Date(input.startsAt) : null,
      endsAt: input.endsAt ? new Date(input.endsAt) : null,
      isActive: input.isActive ?? true,
    };
  }

  /**
   * Evaluate a cart. `client` is PrismaService normally, or the caller's
   * transaction client from order creation — both expose the same delegates.
   * `opts.customerKey` marks the order path: per-customer caps and
   * first-order checks run only there (the public endpoint has no
   * customer identity), and capped rule rows are locked FOR UPDATE so two
   * concurrent orders cannot both slip under a cap.
   */
  async evaluateForCart(
    dto: EvaluateDiscountsDto,
    client: any = this.prisma,
    now = new Date(),
    opts: {
      couponCode?: string;
      customerKey?: { userId?: string; phone?: string };
    } = {},
  ) {
    if (!this.canUseCampaigns()) {
      const subtotal = dto.items.reduce(
        (sum, i) => sum + i.unitPrice * i.quantity + (i.addonAmount ?? 0),
        0,
      );
      return { subtotal, autoDiscount: 0, lines: [], byDiscount: [], skipped: [] };
    }
    // Packet25-A: standalone (public cart, default client) may take
    // the SQL leaf under 'discounts.evaluate'; a caller-supplied
    // Prisma tx client (order creation) never splits pools.
    if (client === this.prisma) {
      const drizzle = this.drizzleEvaluate();
      if (drizzle) {
        return drizzle.repository.evaluateForCart(
          drizzle.tenantId,
          dto,
          now,
          opts,
        );
      }
    }
    let rules = await this.findActiveRules(now);
    if (rules.length === 0 || dto.items.length === 0) {
      const subtotal = dto.items.reduce(
        (s, i) => s + i.unitPrice * i.quantity + (i.addonAmount ?? 0),
        0,
      );
      return { subtotal, autoDiscount: 0, lines: [], byDiscount: [], skipped: [] };
    }
    const couponPresent = !!(dto.couponCode ?? opts.couponCode);
    const customerKey = opts.customerKey;
    const keyConditions: Record<string, string>[] = [];
    if (customerKey?.userId) keyConditions.push({ customerId: customerKey.userId });
    if (customerKey?.phone) keyConditions.push({ guestPhone: customerKey.phone });

    // Usage caps + first-order gate. Total caps run on every path (the
    // display may not promise a discount the order cannot honour);
    // per-customer/first-order need an identity, so they run only on the
    // order path. Rows are locked first on the order path (coupon-style
    // FOR UPDATE) so the counts below cannot race a concurrent order.
    const gated = rules.filter(
      (r) =>
        r.maxUses !== null ||
        r.maxUsesPerCustomer !== null ||
        r.firstOrderOnly,
    );
    if (gated.length > 0 && customerKey !== undefined) {
      const placeholders = gated.map((_, i) => `$${i + 1}`).join(',');
      await client.$queryRawUnsafe(
        `SELECT id FROM "Discount" WHERE id IN (${placeholders}) FOR UPDATE`,
        ...gated.map((r) => r.id),
      );
    }
    // Service-level skips (caps, first-order) join the engine's skipped
    // list in the response, so "why didn't it apply?" is answerable.
    const serviceSkipped: {
      discountId: string;
      discountTitle: string;
      reason: string;
    }[] = [];
    if (gated.length > 0) {
      // Batched gate counts: previously up to THREE sequential count
      // queries PER gated rule on the cart/order hot path (the
      // first-order count was even re-run identically for every
      // firstOrderOnly rule). Now at most three queries total:
      // one groupBy for total caps, one groupBy for per-customer caps,
      // one order count for first-order — all concurrent, still inside
      // the caller's transaction/lock when on the order path.
      const totalCapIds = gated.filter((r) => r.maxUses !== null).map((r) => r.id);
      const perCustomerIds = gated
        .filter((r) => r.maxUsesPerCustomer !== null)
        .map((r) => r.id);
      const needsFirstOrder =
        keyConditions.length > 0 && gated.some((r) => r.firstOrderOnly);
      const [totalRows, perCustomerRows, priorOrders] = await Promise.all([
        totalCapIds.length > 0
          ? client.discountApplication.groupBy({
              by: ['discountId'],
              where: { discountId: { in: totalCapIds } },
              _count: true,
            })
          : Promise.resolve([]),
        perCustomerIds.length > 0 && keyConditions.length > 0
          ? client.discountApplication.groupBy({
              by: ['discountId'],
              where: {
                discountId: { in: perCustomerIds },
                order: { OR: keyConditions } as any,
              },
              _count: true,
            })
          : Promise.resolve([]),
        needsFirstOrder
          ? client.order.count({
              where: { trashedAt: null, OR: keyConditions },
            })
          : Promise.resolve(0),
      ]);
      const totalById = new Map<string, number>(
        totalRows.map((r: any) => [r.discountId, r._count]),
      );
      const perCustomerById = new Map<string, number>(
        perCustomerRows.map((r: any) => [r.discountId, r._count]),
      );
      const kept: DiscountRule[] = [];
      for (const rule of rules) {
        let dropReason: string | null = null;
        if (rule.maxUses !== null && (totalById.get(rule.id) ?? 0) >= rule.maxUses) {
          dropReason = 'usage-cap-reached';
        }
        if (
          !dropReason &&
          rule.maxUsesPerCustomer !== null &&
          keyConditions.length > 0 &&
          (perCustomerById.get(rule.id) ?? 0) >= rule.maxUsesPerCustomer
        ) {
          dropReason = 'per-customer-cap-reached';
        }
        if (!dropReason && rule.firstOrderOnly && keyConditions.length > 0) {
          if (priorOrders > 0) dropReason = 'not-first-order';
        }
        if (dropReason) {
          serviceSkipped.push({
            discountId: rule.id,
            discountTitle: rule.title,
            reason: dropReason,
          });
        } else {
          kept.push(rule);
        }
      }
      rules = kept;
    }

    const productIds = [...new Set(dto.items.map((i) => i.productId))];
    const variantIds = [
      ...new Set(
        dto.items.map((i) => i.variantId).filter((v): v is string => !!v),
      ),
    ];
    // `client` is untyped (PrismaService or a tx client); pin the tuple
    // to any[] so the empty-`in` variant query cannot poison inference.
    // Load only what the surviving rules can actually read:
    //  - the full category tree + product-category links are used ONLY
    //    by CATEGORY-scope rules (subtree expansion);
    //  - product/variant prices are used ONLY for sale detection, which
    //    matters ONLY when a rule excludes sale items.
    // A sitewide/product campaign previously paid all four queries —
    // including an unbounded whole-tree category load — on every cart
    // evaluation and order creation.
    const needsCategories = rules.some((r) => r.scope === 'CATEGORY');
    const needsSaleDetection = rules.some((r) => r.excludeSaleItems);
    // Variant rows also validate that a line's variant belongs to its
    // product for PRODUCT-scope variant narrowing.
    const needsVariants =
      needsSaleDetection ||
      rules.some((r) => r.scope === 'PRODUCT' && r.variantIds.length > 0);
    const [categories, productCategories, products, variants]: any[] =
      await Promise.all([
        needsCategories
          ? client.category.findMany({ select: { id: true, parentId: true } })
          : Promise.resolve([]),
        needsCategories
          ? client.productCategory.findMany({
              where: { productId: { in: productIds } },
              select: { productId: true, categoryId: true },
            })
          : Promise.resolve([]),
        needsCategories || needsSaleDetection
          ? client.product.findMany({
              where: { id: { in: productIds } },
              select: { id: true, categoryId: true, salePrice: true, basePrice: true },
            })
          : Promise.resolve([]),
        needsVariants
          ? client.productVariant.findMany({
              where: { id: { in: variantIds } },
              select: { id: true, productId: true, salePrice: true, price: true },
            })
          : Promise.resolve([]),
      ]);
    const catsByProduct = new Map<string, string[]>();
    for (const pc of productCategories) {
      const list = catsByProduct.get(pc.productId) ?? [];
      list.push(pc.categoryId);
      catsByProduct.set(pc.productId, list);
    }
    const productById = new Map<string, any>(
      products.map((p: any) => [p.id, p]),
    );
    for (const p of products) {
      if (p.categoryId) {
        const list = catsByProduct.get(p.id) ?? [];
        if (!list.includes(p.categoryId)) list.push(p.categoryId);
        catsByProduct.set(p.id, list);
      }
    }
    const variantById = new Map<string, any>(
      variants.map((v: any) => [v.id, v]),
    );
    const lines: DiscountLine[] = dto.items.map((i) => {
      const product = productById.get(i.productId);
      const variant =
        i.variantId && variantById.get(i.variantId)?.productId === i.productId
          ? variantById.get(i.variantId)
          : null;
      const num = (v: any): number | null =>
        v === null || v === undefined ? null : Number(v);
      return {
        productId: i.productId,
        variantId: variant ? variant.id : null,
        categoryIds: catsByProduct.get(i.productId) ?? [],
        quantity: i.quantity,
        unitPrice: i.unitPrice,
        addonAmount: i.addonAmount ?? 0,
        isOnSale: product
          ? isOnSalePrice(
              variant
                ? {
                    salePrice: num(variant.salePrice),
                    price: num(variant.price),
                  }
                : null,
              {
                salePrice: num(product.salePrice),
                basePrice: num(product.basePrice),
              },
            )
          : false,
      };
    });
    const subtotal = lines.reduce(
      (s, l) => s + l.unitPrice * l.quantity + (l.addonAmount ?? 0),
      0,
    );
    const result = evaluateDiscounts(
      rules,
      lines,
      categories as CategoryNode[],
      now,
      { couponPresent },
    );
    return {
      subtotal,
      autoDiscount: result.totalDiscount,
      lines: result.lines,
      byDiscount: result.byDiscount,
      skipped: [...serviceSkipped, ...result.skipped],
    };
  }
}

function toRule(row: any): DiscountRule {
  return {
    id: row.id,
    title: row.title,
    scope: row.scope,
    categoryIds: row.categoryIds ?? [],
    productIds: row.productIds ?? [],
    variantIds: row.variantIds ?? [],
    type: row.type,
    value: Number(row.value),
    minOrderAmount:
      row.minOrderAmount === null || row.minOrderAmount === undefined
        ? null
        : Number(row.minOrderAmount),
    minQuantity: row.minQuantity ?? null,
    excludeSaleItems: row.excludeSaleItems ?? false,
    maxDiscountAmount:
      row.maxDiscountAmount === null || row.maxDiscountAmount === undefined
        ? null
        : Number(row.maxDiscountAmount),
    combineWithCoupon: row.combineWithCoupon ?? true,
    maxUses: row.maxUses ?? null,
    maxUsesPerCustomer: row.maxUsesPerCustomer ?? null,
    firstOrderOnly: row.firstOrderOnly ?? false,
    priority: row.priority ?? 0,
    startsAt: row.startsAt ? new Date(row.startsAt) : null,
    endsAt: row.endsAt ? new Date(row.endsAt) : null,
    isActive: row.isActive,
  };
}
