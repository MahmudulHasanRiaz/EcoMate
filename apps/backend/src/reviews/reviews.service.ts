import {
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { notifyBridgeReview } from '../stores/bridge-notify';
import { PrismaService } from '../prisma/prisma.service';
import { normalizePhone } from '../common/utils/phone-utils';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { ReviewsDrizzleRepository } from './reviews-drizzle.repository';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';

// Public review shape — `mobile` is NEVER selected here. Admin `findAll`
// keeps full rows (mobile included, admin-only endpoint).
const PUBLIC_REVIEW_SELECT = {
  id: true,
  productId: true,
  customerName: true,
  rating: true,
  text: true,
  approved: true,
  createdAt: true,
} as const;

@Injectable()
export class ReviewsService {
  private readonly drizzleReads?: ReviewsDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). ReviewsModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional() @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new ReviewsDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (T2-prep, flag-off): the closure-flag
   * system is the only enable path — 'reviews.reads' via
   * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_REVIEWS_READS (+ optional
   * tenant cohort), gated by the DRIZZLE_DATABASE_ENABLED master
   * switch. Anything else — flags unwired, default off, master off,
   * cohort mismatch — is the Prisma path. Rollback is flipping the
   * closure flag off.
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per closure-flag
   * semantics); requireTenantId() runs only once Drizzle is selected,
   * for the query itself, so the Prisma path never gains a tenant-
   * context requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws — silently
   * serving Prisma would mask it, and a Drizzle error likewise
   * surfaces instead of falling back. Writes have their own closure
   * ('reviews.writes', drizzleWrite below), existence checks folded
   * into the write tx; bridge notify stays in this service.
   */
  private drizzleRead(): {
    repository: ReviewsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('reviews.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "reviews.reads" is enabled but DatabaseService ' +
          'is not wired into ReviewsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet17-D, designations pattern):
   * 'reviews.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_REVIEWS_WRITES (+ optional _TENANTS cohort),
   * gated by DRIZZLE_DATABASE_ENABLED. Default off = Prisma;
   * rollback is flipping the flag off. Registry entry + env
   * companions land in the packet17 integration packet (not touched
   * here; the ClosureKey cast goes away then) — until registered,
   * production warns + fails to Prisma and dev/test throw on the
   * unknown key. Flags-unwired short-circuits first.
   */
  private drizzleWrite(): {
    repository: ReviewsDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled('reviews.writes' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "reviews.writes" is enabled but DatabaseService ' +
          'is not wired into ReviewsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  async findByProductSlug(slug: string, page: number = 1, limit: number = 10) {
    page = Math.max(1, page);
    limit = Math.max(1, Math.min(100, limit));
    const search = query.search?.trim();
    // Search runs on the Prisma path only (Drizzle repo has no search
    // filter yet); bypass drizzle/shadow so results stay correct.
    const drizzle = search ? null : this.drizzleRead();
    if (drizzle) {
      const result = await drizzle.repository.findByProductSlug(
        drizzle.tenantId,
        slug,
        page,
        limit,
      );
      if (!result) throw new NotFoundException('Product not found');
      return {
        data: result.data,
        meta: {
          total: result.total,
          page,
          limit,
          totalPages: Math.ceil(result.total / limit),
        },
      };
    }
    // Packet42-G shadow dual-read (reviews.reads): both thunks
    // assemble the identical {data, meta} shape before compare;
    // Prisma 404 propagates with no shadow run (runRead semantics).
    const prismaRead = async () => {
      const product = await this.prisma.product.findFirst({
        where: { slug },
        select: { id: true },
      });
      if (!product) throw new NotFoundException('Product not found');
      const where = { productId: product.id, approved: true };
      const [data, total] = await Promise.all([
        this.prisma.review.findMany({
          where,
          select: PUBLIC_REVIEW_SELECT,
          skip: (page - 1) * limit,
          take: limit,
          orderBy: { createdAt: 'desc' },
        }),
        this.prisma.review.count({ where }),
      ]);
      return {
        data,
        meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
      };
    };
    const repo = search ? undefined : this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'reviews.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () => {
              const result = await repo.findByProductSlug(
                tenantId,
                slug,
                page,
                limit,
              );
              if (!result) {
                throw new NotFoundException('Product not found');
              }
              return {
                data: result.data,
                meta: {
                  total: result.total,
                  page,
                  limit,
                  totalPages: Math.ceil(result.total / limit),
                },
              };
            }
          : null,
      ) ?? prismaRead()
    );
  }

  async findAll(query: {
    status?: string;
    productId?: string;
    search?: string;
    page?: number;
    perPage?: number;
  }) {
    const page = query.page || 1;
    const perPage = Math.min(
      100,
      Math.max(1, Math.floor(query.perPage ?? 10) || 10),
    );
    const approved =
      query.status === 'pending'
        ? false
        : query.status === 'approved'
          ? true
          : undefined;
    const search = query.search?.trim();
    // Search runs on the Prisma path only (Drizzle repo has no search
    // filter yet); bypass drizzle/shadow so results stay correct.
    const drizzle = search ? null : this.drizzleRead();
    if (drizzle) {
      const result = await drizzle.repository.findAll(
        drizzle.tenantId,
        page,
        perPage,
        { approved, productId: query.productId },
      );
      return {
        data: result.data,
        meta: {
          total: result.total,
          page,
          perPage,
          totalPages: Math.ceil(result.total / perPage),
        },
      };
    }
    const prismaRead = async () => {
      const where: Record<string, unknown> = {};
      if (approved !== undefined) where.approved = approved;
      if (query.productId) where.productId = query.productId;
      if (search) {
        where.OR = [
          { customerName: { contains: search, mode: 'insensitive' } },
          { mobile: { contains: search } },
          { text: { contains: search, mode: 'insensitive' } },
          { product: { name: { contains: search, mode: 'insensitive' } } },
        ];
      }
      const [data, total] = await Promise.all([
        this.prisma.review.findMany({
          where,
          skip: (page - 1) * perPage,
          take: perPage,
          include: {
            product: {
              select: { id: true, name: true, slug: true, images: true },
            },
          },
          orderBy: { createdAt: 'desc' },
        }),
        this.prisma.review.count({ where }),
      ]);
      return {
        data,
        meta: {
          total,
          page,
          perPage,
          totalPages: Math.ceil(total / perPage),
        },
      };
    };
    const repo = search ? undefined : this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'reviews.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () => {
              const result = await repo.findAll(tenantId, page, perPage, {
                approved,
                productId: query.productId,
              });
              return {
                data: result.data,
                meta: {
                  total: result.total,
                  page,
                  perPage,
                  totalPages: Math.ceil(result.total / perPage),
                },
              };
            }
          : null,
      ) ?? prismaRead()
    );
  }

  async create(dto: {
    productId: string;
    customerName?: string;
    rating?: number;
    text?: string;
    mobile: string;
  }) {
    // Rating is optional: a missing rating stores NULL (excluded from
    // averages) instead of an inflated 5-star default.
    const rating = dto.rating ?? null;
    if (rating !== null && (rating < 1 || rating > 5)) {
      throw new BadRequestException('Rating must be between 1 and 5');
    }
    const mobile = normalizePhone(dto.mobile || '');
    if (!mobile) {
      throw new BadRequestException(
        'Please enter a valid Bangladeshi mobile number.',
      );
    }
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.create(
        drizzle.tenantId,
        {
          productId: dto.productId,
          customerName: dto.customerName || 'Verified Buyer',
          rating,
          text: dto.text,
          mobile,
        },
        dto.customerName || undefined,
      );
    }
    const product = await this.prisma.product.findFirst({
      where: { id: dto.productId },
    });
    if (!product) throw new NotFoundException('Product not found');
    const existing = await this.prisma.review.findFirst({
      where: {
        productId: dto.productId,
        OR: [
          { mobile },
          ...(dto.customerName ? [{ customerName: dto.customerName }] : []),
        ],
      },
    });
    if (existing) {
      throw new BadRequestException('You have already reviewed this product');
    }
    return this.prisma.review.create({
      data: {
        productId: dto.productId,
        customerName: dto.customerName || 'Verified Buyer',
        rating,
        text: dto.text,
        mobile,
        approved: false,
      },
    });
  }

  async approve(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const updated = await drizzle.repository.approve(drizzle.tenantId, id);
      notifyBridgeReview(this.moduleRef, id);
      return updated;
    }
    const review = await this.prisma.review.findFirst({ where: { id } });
    if (!review) throw new NotFoundException('Review not found');
    const updated = await this.prisma.review.update({
      where: { id },
      data: { approved: true },
    });
    notifyBridgeReview(this.moduleRef, id);
    return updated;
  }

  async findLatest(limit: number = 6) {
    limit = Math.min(100, Math.max(1, Math.floor(limit) || 6));
    const search = query.search?.trim();
    // Search runs on the Prisma path only (Drizzle repo has no search
    // filter yet); bypass drizzle/shadow so results stay correct.
    const drizzle = search ? null : this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findLatest(drizzle.tenantId, limit);
    }
    const prismaRead = () =>
      this.prisma.review.findMany({
        where: { approved: true },
        select: {
          ...PUBLIC_REVIEW_SELECT,
          product: {
            select: { id: true, name: true, slug: true, images: true },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
      });
    const repo = search ? undefined : this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'reviews.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findLatest(tenantId, limit) : null,
      ) ?? prismaRead()
    );
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      // Notify ordering parity: 404 before notify (exists leg),
      // rejected verdict before the row disappears, delete re-checks.
      if (!(await drizzle.repository.exists(drizzle.tenantId, id))) {
        throw new NotFoundException('Review not found');
      }
      notifyBridgeReview(this.moduleRef, id, 'rejected');
      return drizzle.repository.remove(drizzle.tenantId, id);
    }
    const review = await this.prisma.review.findFirst({ where: { id } });
    if (!review) throw new NotFoundException('Review not found');
    // Bridge stores get the rejected verdict before the row disappears.
    notifyBridgeReview(this.moduleRef, id, 'rejected');
    return this.prisma.review.delete({ where: { id } });
  }
}
