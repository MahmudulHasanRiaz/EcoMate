import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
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
import { BrandsDrizzleRepository } from './brands-drizzle.repository';
import {
  BrandsSlugExistenceDrizzleRepository,
  selectBrandsSlugExistence,
} from './brands-slug-existence-drizzle.repository';
import { CreateBrandDto } from './dto/create-brand.dto';
import { UpdateBrandDto } from './dto/update-brand.dto';

@Injectable()
export class BrandsService {
  private readonly drizzleReads?: BrandsDrizzleRepository;
  private readonly slugExistenceRepo?: BrandsSlugExistenceDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). BrandsModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  constructor(
    private prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional() @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new BrandsDrizzleRepository(database)
      : undefined;
    this.slugExistenceRepo = database
      ? new BrandsSlugExistenceDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (T2-prep, designations pattern): the
   * closure-flag system is the only enable path — 'brands.reads'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_BRANDS_READS
   * (+ optional tenant cohort), gated by the DRIZZLE_DATABASE_ENABLED
   * master switch. Anything else — flags unwired, default off, master
   * off, cohort mismatch — is the Prisma path. Rollback is flipping
   * the closure flag off.
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per closure-flag
   * semantics); requireTenantId() runs only once Drizzle is selected,
   * for the query itself, so the Prisma path never gains a tenant-
   * context requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws — silently
   * serving Prisma would mask it, and a Drizzle error likewise
   * surfaces instead of falling back. Writes have their own closure
   * ('brands.writes', drizzleWrite below); with reads on and writes
   * off, update/remove only inherit the flipped existence/_count
   * check via findOne (never atomic with it on Prisma either).
   */
  private drizzleRead(): {
    repository: BrandsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('brands.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "brands.reads" is enabled but DatabaseService ' +
          'is not wired into BrandsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet17-D, designations pattern):
   * 'brands.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_BRANDS_WRITES (+ optional
   * _TENANTS cohort), gated by DRIZZLE_DATABASE_ENABLED. Default
   * off = Prisma; rollback is flipping the flag off. Registry entry
   * + env companions land in the packet17 integration packet (not
   * touched here; the ClosureKey cast goes away then) — until
   * registered, production warns + fails to Prisma and dev/test
   * throw on the unknown key. Flags-unwired short-circuits before
   * tenant context is touched.
   */
  private drizzleWrite(): {
    repository: BrandsDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags.isClosureEnabled('brands.writes' as ClosureKey, tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "brands.writes" is enabled but DatabaseService ' +
          'is not wired into BrandsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  async create(createBrandDto: CreateBrandDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.create(drizzle.tenantId, createBrandDto);
    }
    // Packet66-B dual-path ('brands.slug-existence',
    // flag OFF = exact Prisma probe below): the slug
    // 409 existence gate only, standalone before the
    // create it feeds (create stays Prisma /
    // 'brands.writes' on both paths; no transaction
    // split). Probe narrows full row to id (existence
    // only consumed; pinned read-width). Context-less
    // stays Prisma; enabled-but-unwired throws before
    // any probe. See
    // brands-slug-existence-drizzle.repository.ts.
    const existence = selectBrandsSlugExistence(
      this.flags,
      this.slugExistenceRepo,
    );
    const existing = existence
      ? await existence.repository.findBrandIdBySlug(
          existence.tenantId,
          createBrandDto.slug,
        )
      : await this.prisma.brand.findFirst({
          where: { slug: createBrandDto.slug },
        });
    if (existing) {
      throw new ConflictException('Brand with this slug already exists');
    }
    return this.prisma.brand.create({
      data: createBrandDto,
    });
  }

  async findAll(activeOnly = false) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAll(drizzle.tenantId, activeOnly);
    }
    // Packet42-G shadow dual-read (brands.reads): Prisma live truth;
    // Drizzle detached compare, hashed diffs only. OFF/no-tenant =
    // direct Prisma (public route without context never shadows).
    const prismaRead = () =>
      this.prisma.brand.findMany({
        where: activeOnly ? { isActive: true } : undefined,
        orderBy: { createdAt: 'desc' },
        include: {
          _count: {
            select: { products: true },
          },
        },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'brands.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findAll(tenantId, activeOnly) : null,
      ) ?? prismaRead()
    );
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.brand.findFirst({
        where: { id },
        include: {
          _count: {
            select: { products: true },
          },
        },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const brand = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'brands.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findOne(tenantId, id) : null,
        ) ?? prismaRead());
    if (!brand) {
      throw new NotFoundException(`Brand with ID ${id} not found`);
    }
    return brand;
  }

  async update(id: string, updateBrandDto: UpdateBrandDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.update(
          drizzle.tenantId,
          id,
          updateBrandDto,
        );
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException(`Brand with ID ${id} not found`);
        }
        throw err;
      }
    }
    await this.findOne(id);
    if (updateBrandDto.slug) {
      // Packet66-B dual-path (same closure as create()
      // above): the slug 409 existence gate only,
      // standalone after the findOne 404 gate and
      // before the update it feeds (both stay Prisma /
      // 'brands.reads'/'brands.writes' on both paths).
      // Probe narrows full row to id (existence +
      // self-id check only consumed; pinned
      // read-width). Context-less stays Prisma;
      // enabled-but-unwired throws first.
      const existence = selectBrandsSlugExistence(
        this.flags,
        this.slugExistenceRepo,
      );
      const existing = existence
        ? await existence.repository.findBrandIdBySlug(
            existence.tenantId,
            updateBrandDto.slug,
          )
        : await this.prisma.brand.findFirst({
            where: { slug: updateBrandDto.slug },
          });
      if (existing && existing.id !== id) {
        throw new ConflictException('Brand with this slug already exists');
      }
    }
    return this.prisma.brand.update({
      where: { id },
      data: updateBrandDto,
      include: {
        _count: {
          select: { products: true },
        },
      },
    });
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.remove(drizzle.tenantId, id);
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException(`Brand with ID ${id} not found`);
        }
        throw err;
      }
    }
    const brand = await this.findOne(id);
    if (brand._count.products > 0) {
      throw new ConflictException(
        `Cannot delete brand "${brand.name}": ${brand._count.products} product(s) are associated with it`,
      );
    }
    return this.prisma.brand.delete({
      where: { id },
    });
  }
}
