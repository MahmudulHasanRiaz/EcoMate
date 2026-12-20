import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateCategoryDto, UpdateCategoryDto } from './dto/category.dto';
import { MediaService } from '../media/media.service';
import { MediaResolverService } from '../media/media-resolver.service';
import { CacheService } from '../cache/cache.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { CategoriesDrizzleRepository } from './categories-drizzle.repository';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';

@Injectable()
export class CategoriesService {
  private readonly drizzleReads?: CategoriesDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). CategoriesModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  constructor(
    private readonly prisma: PrismaService,
    private readonly media: MediaService,
    private readonly mediaResolver: MediaResolverService,
    private readonly cache: CacheService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private readonly flags?: ClosureFlagsService,
    @Optional() @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new CategoriesDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (T2-prep): the closure-flag system is
   * the only enable path — 'categories.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_CATEGORIES_READS (+ optional tenant cohort),
   * gated by the DRIZZLE_DATABASE_ENABLED master switch. Anything
   * else — flags unwired, default off, master off, cohort mismatch —
   * is the Prisma path. Rollback is flipping the closure flag off.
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
   * Cache order is unchanged from the Prisma-only service: the cache
   * is checked BEFORE path selection, so a warm cache serves without
   * touching either DB path (and a value cached by one path is served
   * after a flip/rollback until invalidated — shapes are identical,
   * but golden/shadow proof must bypass or clear 'categories:*', and
   * a flip or rollback should invalidate that prefix). Media
   * enrichment likewise stays outside the DB read on both paths.
   *
   * Writes have their own closure ('categories.writes',
   * drizzleWrite below), including their existence/slug/parent/
   * ancestor pre-check reads (§3.6 conversion unit = tx/call
   * closure). Cache/media side effects stay in this service,
   * outside the write tx, in Prisma-path order on both paths.
   */
  private drizzleRead(): {
    repository: CategoriesDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('categories.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "categories.reads" is enabled but DatabaseService ' +
          'is not wired into CategoriesModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet17-D, designations pattern):
   * 'categories.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_CATEGORIES_WRITES (+ optional _TENANTS cohort),
   * gated by DRIZZLE_DATABASE_ENABLED. Default off = Prisma;
   * rollback is flipping the flag off. Registry entry + env
   * companions land in the packet17 integration packet (not touched
   * here; the ClosureKey cast goes away then) — until registered,
   * production warns + fails to Prisma and dev/test throw on the
   * unknown key. Flags-unwired short-circuits first.
   */
  private drizzleWrite(): {
    repository: CategoriesDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled('categories.writes' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "categories.writes" is enabled but DatabaseService ' +
          'is not wired into CategoriesModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  private async enrichWithDerivatives(categories: any[]) {
    const urls = [...new Set(categories.map((c) => c.image).filter(Boolean))];
    if (urls.length === 0) return;
    const derived = await this.mediaResolver.resolve(urls);
    for (const c of categories) {
      c._mediaMeta =
        c.image && derived[c.image] ? { [c.image]: derived[c.image] } : {};
    }
  }

  /** Flat rows -> roots with nested children (shared by both paths). */
  private buildTree(all: any[]): any[] {
    const map = new Map<string, any>();
    for (const c of all) map.set(c.id, { ...c, children: [] });
    const roots: any[] = [];
    for (const c of map.values()) {
      if (c.parentId && map.has(c.parentId)) {
        map.get(c.parentId)!.children.push(c);
      } else {
        roots.push(c);
      }
    }
    return roots;
  }

  async findMenuCategories() {
    const cached = await this.cache.get<any[]>('categories:menu');
    if (cached) return cached;
    const drizzle = this.drizzleRead();
    // Packet42-G shadow dual-read (categories.reads) at the raw-row
    // level, before buildTree/enrich mutation; cache hit above means
    // no shadow sample (cache must be bypassed/cleared for soak).
    const prismaRead = () =>
      this.prisma.category.findMany({
        where: { showInMenu: true, isActive: true },
        orderBy: [{ menuSortOrder: 'asc' }, { id: 'asc' }],
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const all = drizzle
      ? await drizzle.repository.findMenuCategories(drizzle.tenantId)
      : await (shadowReadOrNull(
          this.shadow,
          'categories.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findMenuCategories(tenantId) : null,
        ) ?? prismaRead());
    const roots = this.buildTree(all);
    await this.enrichWithDerivatives(roots);
    await this.cache.set('categories:menu', roots);
    return roots;
  }

  async findTree() {
    const cached = await this.cache.get<any[]>('categories:tree');
    if (cached) return cached;
    const drizzle = this.drizzleRead();
    // Packet42-G shadow dual-read (categories.reads) at the raw-row
    // level, before buildTree/enrich mutation; cache hit above means
    // no shadow sample (cache must be bypassed/cleared for soak).
    const prismaRead = () =>
      this.prisma.category.findMany({
        where: { isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const all = drizzle
      ? await drizzle.repository.findTree(drizzle.tenantId)
      : await (shadowReadOrNull(
          this.shadow,
          'categories.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findTree(tenantId) : null,
        ) ?? prismaRead());
    const roots = this.buildTree(all);
    await this.enrichWithDerivatives(roots);
    await this.cache.set('categories:tree', roots);
    return roots;
  }

  async findAll(filter: { isActive?: boolean } = {}) {
    // The cache key must vary with the filter, or an unfiltered list
    // cached first would be served for ?isActive=true (and vice versa).
    const cacheKey =
      filter.isActive === undefined
        ? 'categories:all'
        : `categories:all:isActive:${filter.isActive}`;
    const cached = await this.cache.get<any[]>(cacheKey);
    if (cached) return cached;
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.category.findMany({
        where:
          filter.isActive !== undefined ? { isActive: filter.isActive } : {},
        include: {
          children: { where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] },
          _count: { select: { productCategories: true } },
        },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const data = drizzle
      ? await drizzle.repository.findAll(drizzle.tenantId, filter.isActive)
      : await (shadowReadOrNull(
          this.shadow,
          'categories.reads',
          tenantId,
          prismaRead,
          repo && tenantId
            ? () => repo.findAll(tenantId, filter.isActive)
            : null,
        ) ?? prismaRead());
    await this.enrichWithDerivatives(data);
    await this.cache.set(cacheKey, data);
    return data;
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.category.findFirst({
        where: { id },
        include: {
          children: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] },
          parent: true,
          _count: { select: { productCategories: true } },
        },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const cat = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'categories.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findOne(tenantId, id) : null,
        ) ?? prismaRead());
    if (!cat) throw new NotFoundException('Category not found');
    await this.enrichWithDerivatives([cat]);
    return cat;
  }

  async create(dto: CreateCategoryDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const created = await drizzle.repository.create(drizzle.tenantId, dto);
      await this.cache.invalidateByPrefix('categories:');
      if (dto.image) {
        const [resolved] = await this.media.syncEntityImages(
          'category',
          created.id,
          [dto.image],
        );
        if (resolved && resolved !== dto.image) {
          return drizzle.repository.updateImage(
            drizzle.tenantId,
            created.id,
            resolved,
          );
        }
      }
      return created;
    }
    const existing = await this.prisma.category.findFirst({
      where: { slug: dto.slug },
    });
    if (existing) throw new ConflictException('Slug already exists');

    if (dto.parentId) {
      const parent = await this.prisma.category.findFirst({
        where: { id: dto.parentId },
      });
      if (!parent) throw new NotFoundException('Parent category not found');
    }

    const created = await this.prisma.category.create({ data: dto as any });
    await this.cache.invalidateByPrefix('categories:');

    if (dto.image) {
      const [resolved] = await this.media.syncEntityImages(
        'category',
        created.id,
        [dto.image],
      );
      if (resolved && resolved !== dto.image) {
        return this.prisma.category.update({
          where: { id: created.id },
          data: { image: resolved },
        });
      }
    }
    return created;
  }

  async update(id: string, dto: UpdateCategoryDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      let updated;
      try {
        updated = await drizzle.repository.update(drizzle.tenantId, id, dto);
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Category not found');
        }
        throw err;
      }
      await this.cache.invalidateByPrefix('categories:');
      if (dto.image !== undefined) {
        const urls = dto.image ? [dto.image] : [];
        const synced = await this.media.syncEntityImages('category', id, urls);
        const next = synced[0] ?? null;
        if (next !== updated.image) {
          return drizzle.repository.updateImage(drizzle.tenantId, id, next);
        }
      }
      return updated;
    }
    const cat = await this.prisma.category.findFirst({ where: { id } });
    if (!cat) throw new NotFoundException('Category not found');

    if (dto.slug && dto.slug !== cat.slug) {
      const exist = await this.prisma.category.findFirst({
        where: { slug: dto.slug },
      });
      if (exist) throw new ConflictException('Slug already exists');
    }

    if (dto.parentId !== undefined) {
      if (dto.parentId === id) {
        throw new ConflictException('Category cannot be its own parent');
      }
      if (dto.parentId !== null) {
        const parent = await this.prisma.category.findFirst({
          where: { id: dto.parentId },
        });
        if (!parent) throw new NotFoundException('Parent category not found');
        let current: string | null = dto.parentId;
        while (current) {
          if (current === id) {
            throw new ConflictException('Circular parent reference detected');
          }
          const ancestor = await this.prisma.category.findFirst({
            where: { id: current },
            select: { parentId: true },
          });
          if (!ancestor) break;
          current = ancestor.parentId;
        }
      }
    }

    const updated = await this.prisma.category.update({
      where: { id },
      data: dto as any,
    });
    await this.cache.invalidateByPrefix('categories:');

    if (dto.image !== undefined) {
      const urls = dto.image ? [dto.image] : [];
      const synced = await this.media.syncEntityImages('category', id, urls);
      const next = synced[0] ?? null;
      if (next !== updated.image) {
        return this.prisma.category.update({
          where: { id },
          data: { image: next },
        });
      }
    }

    return updated;
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      // Detach ordering parity: 404 before detach (exists leg),
      // detach before delete, delete tx re-checks (P2025 -> 404).
      if (!(await drizzle.repository.exists(drizzle.tenantId, id))) {
        throw new NotFoundException('Category not found');
      }
      await this.media.detachAll('category', id);
      try {
        await drizzle.repository.remove(drizzle.tenantId, id);
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Category not found');
        }
        throw err;
      }
      return { message: 'Category deleted' };
    }
    const cat = await this.prisma.category.findFirst({ where: { id } });
    if (!cat) throw new NotFoundException('Category not found');

    await this.prisma.category.updateMany({
      where: { parentId: id },
      data: { parentId: null },
    });
    await this.media.detachAll('category', id);
    await this.prisma.category.delete({ where: { id } });
    return { message: 'Category deleted' };
  }
}
