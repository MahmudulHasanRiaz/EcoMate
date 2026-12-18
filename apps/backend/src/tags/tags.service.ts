import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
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

/** Packet16-I; registry/env entry lands at integration (cast goes then). */
const TAGS_WRITES = 'tags.writes' as ClosureKey;
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { TagsDrizzleRepository } from './tags-drizzle.repository';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';

@Injectable()
export class TagsService {
  private readonly drizzleRepo?: TagsDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). TagsModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional() @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleRepo = database
      ? new TagsDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet3, brands pattern): the
   * closure-flag system is the only enable path — 'tags.reads'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_TAGS_READS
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
   * surfaces instead of falling back. Writes: 'tags.writes' below.
   *
   * 'tags.reads' is registered in closure-flags.registry.ts with
   * env companions (packet 3 integration); defaults off.
   */
  private drizzleRead(): {
    repository: TagsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('tags.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleRepo) {
      throw new Error(
        'Closure "tags.reads" is enabled but DatabaseService ' +
          'is not wired into TagsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleRepo, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet16-I): 'tags.writes' via
   * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_TAGS_WRITES (+ cohort),
   * master-gated, same fail-to-Prisma semantics as drizzleRead.
   * Covers create/update/remove/bulkDelete/merge.
   */
  private drizzleWrite(): {
    repository: TagsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled(TAGS_WRITES, tenantId)) return null;
    if (!this.drizzleRepo) {
      throw new Error(
        'Closure "tags.writes" is enabled but DatabaseService ' +
          'is not wired into TagsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleRepo, tenantId: requireTenantId() };
  }

  async findAll(search?: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAll(drizzle.tenantId, search);
    }
    // Packet42-G shadow dual-read (tags.reads), OFF = Prisma.
    const prismaRead = () => {
      const where = search
        ? { name: { contains: search, mode: 'insensitive' as const } }
        : {};
      return this.prisma.tag.findMany({
        where,
        orderBy: { name: 'asc' },
        include: { _count: { select: { products: true } } },
      });
    };
    const repo = this.drizzleRepo;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'tags.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findAll(tenantId, search) : null,
      ) ?? prismaRead()
    );
  }

  /**
   * PLP facet list (scale round): only tags carried by at least one
   * VISIBLE product — active and not a draft, the same gate the public
   * product reads use. The storefront used to derive its tag options
   * from already-loaded PLP items, so the list was incomplete until
   * the visitor had scrolled the whole catalogue. Phase 1: the global
   * list (no category/search scoping, no per-context counts). Response
   * shape matches findAll — a bare array of tag rows with
   * _count.products — the same style as GET /brands.
   */
  async findFacets() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findFacets(drizzle.tenantId);
    }
    const prismaRead = () =>
      this.prisma.tag.findMany({
        where: {
          products: {
            some: {
              product: { isActive: true, status: { not: 'draft' } },
            },
          },
        },
        orderBy: { name: 'asc' },
        include: { _count: { select: { products: true } } },
      });
    const repo = this.drizzleRepo;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'tags.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findFacets(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.tag.findFirst({
        where: { id },
        include: { _count: { select: { products: true } } },
      });
    const repo = this.drizzleRepo;
    const tenantId = getTenantContext()?.tenantId;
    const tag = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'tags.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findOne(tenantId, id) : null,
        ) ?? prismaRead());
    if (!tag) throw new NotFoundException('Tag not found');
    return tag;
  }

  async create(dto: { name: string; slug: string }) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const created = await drizzle.repository.createTag(drizzle.tenantId, dto);
      if (!created) throw new ConflictException('Tag slug already exists');
      return created;
    }
    const existing = await this.prisma.tag.findFirst({
      where: { slug: dto.slug },
    });
    if (existing) throw new ConflictException('Tag slug already exists');
    return this.prisma.tag.create({ data: dto });
  }

  async update(id: string, dto: { name?: string; slug?: string }) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        const updated = await drizzle.repository.updateTag(drizzle.tenantId, id, dto);
        if (!updated) throw new ConflictException('Tag slug already exists');
        return updated;
      } catch (err: any) {
        if (err?.code === 'P2025') throw new NotFoundException('Tag not found');
        throw err;
      }
    }
    const tag = await this.prisma.tag.findFirst({ where: { id } });
    if (!tag) throw new NotFoundException('Tag not found');
    if (dto.slug) {
      const existing = await this.prisma.tag.findFirst({
        where: { slug: dto.slug },
      });
      if (existing && existing.id !== id)
        throw new ConflictException('Tag slug already exists');
    }
    return this.prisma.tag.update({ where: { id }, data: dto });
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        await drizzle.repository.deleteTag(drizzle.tenantId, id);
      } catch (err: any) {
        if (err?.code === 'P2025') throw new NotFoundException('Tag not found');
        throw err;
      }
      return { message: 'Tag deleted' };
    }
    const tag = await this.prisma.tag.findFirst({ where: { id } });
    if (!tag) throw new NotFoundException('Tag not found');
    await this.prisma.tag.delete({ where: { id } });
    return { message: 'Tag deleted' };
  }

  async bulkDelete(ids: string[]) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const count = await drizzle.repository.bulkDeleteTags(drizzle.tenantId, ids);
      return { message: `${count} tags deleted` };
    }
    const result = await this.prisma.tag.deleteMany({
      where: { id: { in: ids } },
    });
    return { message: `${result.count} tags deleted` };
  }

  async merge(keepId: string, removeId: string) {
    if (keepId === removeId) {
      throw new BadRequestException('Cannot merge a tag with itself');
    }

    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const outcome = await drizzle.repository.mergeTags(
        drizzle.tenantId, keepId, removeId);
      if (outcome === 'keep-not-found')
        throw new NotFoundException('Keep tag not found');
      if (outcome === 'remove-not-found')
        throw new NotFoundException('Remove tag not found');
      return { message: 'Tags merged' };
    }

    const [keepTag, removeTag] = await Promise.all([
      this.prisma.tag.findFirst({ where: { id: keepId } }),
      this.prisma.tag.findFirst({ where: { id: removeId } }),
    ]);
    if (!keepTag) throw new NotFoundException('Keep tag not found');
    if (!removeTag) throw new NotFoundException('Remove tag not found');

    await this.prisma.$transaction(async (tx) => {
      const existingOnKeep = await tx.productTag.findMany({
        where: { tagId: keepId },
        select: { productId: true },
      });
      const existingOnKeepSet = new Set(existingOnKeep.map((p) => p.productId));

      const toMove = await tx.productTag.findMany({
        where: { tagId: removeId },
      });

      const newProductIds = toMove
        .filter((pt) => !existingOnKeepSet.has(pt.productId))
        .map((pt) => pt.productId);

      if (newProductIds.length > 0) {
        await tx.productTag.createMany({
          data: newProductIds.map((productId) => ({
            productId,
            tagId: keepId,
          })),
        });
        await tx.tag.update({
          where: { id: keepId },
          data: { productCount: { increment: newProductIds.length } },
        });
      }

      await tx.tag.delete({ where: { id: removeId } });
    });

    return { message: 'Tags merged' };
  }
}
