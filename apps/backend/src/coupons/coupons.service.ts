import {
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { notifyBridgeConfigChanged } from '../stores/bridge-notify';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import {
  getTenantContext,
  requireTenantId,
  tenantCompound,
} from '../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { CouponsDrizzleRepository } from './coupons-drizzle.repository';
import { CreateCouponDto } from './dto/create-coupon.dto';
import { UpdateCouponDto } from './dto/update-coupon.dto';
import { normalizePhone } from '../common/utils/phone-utils';

@Injectable()
export class CouponsService {
  private readonly drizzleReads?: CouponsDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). CouponsModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  constructor(
    private prisma: PrismaService,
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new CouponsDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet4, tags pattern): the
   * closure-flag system is the only enable path — 'coupons.reads'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_COUPONS_READS
   * (+ optional tenant cohort), gated by the DRIZZLE_DATABASE_ENABLED
   * master switch. Anything else — flags unwired, default off, master
   * off, cohort mismatch — is the Prisma path. Rollback is flipping
   * the closure flag off.
   *
   * Read scope is the pure admin reads ONLY (findAll/findOne/
   * getUsage). validate()/apply() have their own packet30-E
   * closure ('coupons.validate-apply' PROPOSED, flag OFF) below;
   * they stay Prisma when only reads/writes are enabled.
   * Admin CRUD writes have their own closure ('coupons.writes',
   * drizzleWrite below, packet18a) including their code-duplicate/
   * existence pre-checks (§3.6 conversion unit = tx/call closure);
   * notifyBridgeConfigChanged stays here, after the write, outside
   * the tx, in Prisma-path order. See repository header.
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per closure-flag
   * semantics); requireTenantId() runs only once Drizzle is selected,
   * for the query itself, so the Prisma path never gains a tenant-
   * context requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws — silently
   * serving Prisma would mask it, and a Drizzle error likewise
   * surfaces instead of falling back.
   *
   * 'coupons.reads' is registered in closure-flags.registry.ts with
   * env companions (packet4 integration); defaults off.
   */
  private drizzleRead(): {
    repository: CouponsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('coupons.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "coupons.reads" is enabled but DatabaseService ' +
          'is not wired into CouponsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet18a, categories pattern):
   * 'coupons.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_COUPONS_WRITES (+ optional _TENANTS cohort),
   * gated by DRIZZLE_DATABASE_ENABLED. Default off = Prisma;
   * rollback is flipping the flag off. Registry entry + env
   * companions land in the packet18 integration packet (not touched
   * here; the ClosureKey cast goes away then) — until registered,
   * production warns + fails to Prisma and dev/test throw on the
   * unknown key. Flags-unwired short-circuits first.
   */
  private drizzleWrite(): {
    repository: CouponsDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled('coupons.writes' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "coupons.writes" is enabled but DatabaseService ' +
          'is not wired into CouponsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }


  /**
   * Packet30-E selection: 'coupons.validate-apply' PROPOSED key
   * (registry/env companions are the coordinator's integration
   * step; until registered, production warns + fails to Prisma
   * and dev/test throw on the unknown key — flags-unwired
   * short-circuits first, exactly as drizzleWrite).
   */
  private drizzleValidateApply(): {
    repository: CouponsDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled(
        'coupons.validate-apply' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "coupons.validate-apply" is enabled but ' +
          'DatabaseService is not wired into CouponsModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * SECURITY (2026-10-25, F27): the per-customer coupon key. Logged-in
   * customers key on their id; guests key on their NORMALIZED phone
   * ('guest:+880…'). Before this, guests wrote userId NULL and the cap
   * was skipped entirely for them — one phone could redeem a
   * "1 per customer" coupon unlimited times. Normalization matters:
   * 017… and +88017… are the same person. A guest with no phone at all
   * has no key and the cap cannot apply (same as before).
   */
  private couponCustomerKey(
    userId?: string | null,
    phone?: string | null,
  ): string | null {
    if (userId) return userId;
    const normalized = phone ? normalizePhone(phone) : null;
    return normalized ? `guest:${normalized}` : null;
  }

  async findAll() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAll(drizzle.tenantId);
    }
    // Packet44-G shadow dual-read (coupons.reads), OFF default.
    // validate()/apply() (money) are never shadowed/dual-executed.
    const prismaRead = () =>
      this.prisma.coupon.findMany({
        orderBy: { createdAt: 'desc' },
        include: { _count: { select: { usages: true } } },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'coupons.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findAll(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.coupon.findFirst({
        where: { id },
        include: { _count: { select: { usages: true } } },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const coupon = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'coupons.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findOne(tenantId, id) : null,
        ) ?? prismaRead());
    if (!coupon) throw new NotFoundException('Coupon not found');
    return coupon;
  }

  /**
   * Packet30-E: whole validate read tx under
   * 'coupons.validate-apply' (proposed, flag OFF); Prisma below
   * is the fallback. Exact Decimal shape preserved.
   */
  async validate(code: string, userId?: string, phone?: string) {
    const drizzle = this.drizzleValidateApply();
    if (drizzle) {
      return drizzle.repository.validateCoupon(
        drizzle.tenantId,
        code,
        this.couponCustomerKey(userId, phone),
      );
    }
    const coupon = await this.prisma.coupon.findFirst({ where: { code } });
    if (!coupon) return { valid: false, message: 'Coupon not found' };
    if (!coupon.isActive)
      return { valid: false, message: 'Coupon is no longer active' };
    if (coupon.maxUses && coupon.usedCount >= coupon.maxUses)
      return { valid: false, message: 'Coupon usage limit reached' };
    if (coupon.expiresAt && new Date() > coupon.expiresAt)
      return { valid: false, message: 'Coupon has expired' };
    if (coupon.startsAt && new Date() < coupon.startsAt)
      return { valid: false, message: 'Coupon is not yet active' };

    const customerKey = this.couponCustomerKey(userId, phone);
    if (customerKey && coupon.maxUsesPerCustomer) {
      const userUsageCount = await this.prisma.couponUsage.count({
        where: { couponId: coupon.id, userId: customerKey },
      });
      if (userUsageCount >= coupon.maxUsesPerCustomer)
        return {
          valid: false,
          message: 'You have reached the usage limit for this coupon',
        };
    }

    return {
      valid: true,
      coupon: {
        code: coupon.code,
        type: coupon.type,
        value: coupon.value,
        minOrderValue: coupon.minOrderValue,
        percentageCap: coupon.percentageCap,
      },
    };
  }

  /**
   * Packet30-E: whole redemption tx under
   * 'coupons.validate-apply' (proposed, flag OFF); Prisma
   * transaction below is the fallback.
   */
  async apply(
    code: string,
    orderId: string,
    userId?: string,
    discountAmount?: number,
    phone?: string,
  ) {
    const drizzle = this.drizzleValidateApply();
    if (drizzle) {
      return drizzle.repository.applyCoupon(
        drizzle.tenantId,
        code,
        orderId,
        this.couponCustomerKey(userId, phone),
        discountAmount,
      );
    }
    return this.prisma.$transaction(async (tx) => {
      // Tenant predicate explicit (2026-12-17, Boss staging-first):
      // code is only unique per tenant ((tenantId, code)), so the lock
      // must not rely on RLS alone to pick this tenant's row.
      const [coupon]: any[] = await tx.$queryRawUnsafe(
        'SELECT id, "isActive", "maxUses", "usedCount", "maxUsesPerCustomer", "expiresAt", "startsAt", "minOrderValue", type, value, "percentageCap" FROM "Coupon" WHERE tenant_id = $1 AND code = $2 FOR UPDATE',
        tenantCompound({}).tenantId,
        code,
      );
      if (!coupon) throw new BadRequestException('Coupon not found');
      if (!coupon.isActive)
        throw new BadRequestException('Coupon is no longer active');
      if (coupon.maxUses && coupon.usedCount >= coupon.maxUses)
        throw new BadRequestException('Coupon usage limit reached');
      if (coupon.expiresAt && new Date() > coupon.expiresAt)
        throw new BadRequestException('Coupon has expired');
      if (coupon.startsAt && new Date() < coupon.startsAt)
        throw new BadRequestException('Coupon is not yet active');

      const customerKey = this.couponCustomerKey(userId, phone);
      if (customerKey && coupon.maxUsesPerCustomer) {
        const userUsageCount = await tx.couponUsage.count({
          where: { couponId: coupon.id, userId: customerKey },
        });
        if (userUsageCount >= coupon.maxUsesPerCustomer)
          throw new BadRequestException('Per-customer usage limit reached');
      }

      const actualDiscount = discountAmount ?? 0;

      await tx.coupon.update({
        where: { id: coupon.id },
        data: { usedCount: { increment: 1 } },
      });

      await tx.couponUsage.create({
        data: {
          couponId: coupon.id,
          orderId,
          // Count and write use the SAME key, or the cap can never fire
          // for guests (F27). CouponUsage.userId is a plain string, not
          // a FK, so 'guest:+880…' stores cleanly.
          userId: customerKey,
          discount: actualDiscount,
        },
      });

      return { success: true, discount: actualDiscount };
    });
  }

  /** Percentage coupons are bounded 0-100 (mirrors discounts.service);
   *  an unbounded value discounted more than the order subtotal. */
  private assertValidValue(type: string, value: number) {
    if (type === 'percentage' && (value < 0 || value > 100)) {
      throw new BadRequestException(
        'A percentage coupon must be between 0 and 100',
      );
    }
    if (type !== 'percentage' && type !== 'flat') {
      throw new BadRequestException('Coupon type must be flat or percentage');
    }
  }

  async create(dto: CreateCouponDto) {
    this.assertValidValue(dto.type || 'flat', dto.value);
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const created = await drizzle.repository.create(drizzle.tenantId, {
        code: dto.code,
        type: dto.type || 'flat',
        value: dto.value,
        minOrderValue: dto.minOrderValue,
        maxUses: dto.maxUses,
        maxUsesPerCustomer: dto.maxUsesPerCustomer,
        percentageCap: dto.percentageCap,
        startsAt: dto.startsAt ?? null,
        expiresAt: dto.expiresAt ?? null,
      });
      notifyBridgeConfigChanged(this.moduleRef);
      return created;
    }
    const existing = await this.prisma.coupon.findFirst({
      where: { code: dto.code },
    });
    if (existing) throw new ConflictException('Coupon code already exists');

    const created = await this.prisma.coupon.create({
      data: {
        code: dto.code,
        type: dto.type || 'flat',
        value: dto.value,
        minOrderValue: dto.minOrderValue,
        maxUses: dto.maxUses,
        maxUsesPerCustomer: dto.maxUsesPerCustomer,
        percentageCap: dto.percentageCap,
        startsAt: dto.startsAt ? new Date(dto.startsAt) : null,
        expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
      },
    });
    notifyBridgeConfigChanged(this.moduleRef);
    return created;
  }

  async update(id: string, dto: UpdateCouponDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        const updated = await drizzle.repository.update(
          drizzle.tenantId,
          id,
          dto,
          (type, value) => this.assertValidValue(type, value),
        );
        notifyBridgeConfigChanged(this.moduleRef);
        return updated;
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Coupon not found');
        }
        throw err;
      }
    }
    const current = await this.findOne(id);
    // Validate the EFFECTIVE type+value pair: switching a flat 500 coupon
    // to percentage (or raising a percentage past 100) must not slip past
    // by only sending one of the two fields.
    this.assertValidValue(
      dto.type ?? current.type,
      dto.value ?? Number(current.value),
    );
    if (dto.code) {
      const existing = await this.prisma.coupon.findFirst({
        where: { code: dto.code },
      });
      if (existing && existing.id !== id)
        throw new ConflictException('Coupon code already exists');
    }
    const updated = await this.prisma.coupon.update({
      where: { id },
      data: dto,
    });
    notifyBridgeConfigChanged(this.moduleRef);
    return updated;
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        await drizzle.repository.remove(drizzle.tenantId, id);
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Coupon not found');
        }
        throw err;
      }
      notifyBridgeConfigChanged(this.moduleRef);
      return { message: 'Deleted' };
    }
    await this.findOne(id);
    await this.prisma.coupon.delete({ where: { id } });
    notifyBridgeConfigChanged(this.moduleRef);
    return { message: 'Deleted' };
  }

  async getUsage(id: string, page = 1, perPage = 20) {
    perPage = Math.min(100, Math.max(1, Math.floor(perPage) || 20));
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.getUsage(drizzle.tenantId, id, page, perPage);
    }
    const where = { couponId: id };
    const prismaRead = async () => {
    const [data, total] = await Promise.all([
      this.prisma.couponUsage.findMany({
        where,
        skip: (page - 1) * perPage,
        take: perPage,
        orderBy: { usedAt: 'desc' },
        include: {
          order: { select: { id: true, displayId: true, total: true } },
        },
      }),
      this.prisma.couponUsage.count({ where }),
    ]);
    return {
      data,
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'coupons.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? () => repo.getUsage(tenantId, id, page, perPage)
          : null,
      ) ?? prismaRead()
    );
  }
}
