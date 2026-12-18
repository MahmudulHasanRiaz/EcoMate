import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service';
import {
  deriveLegacyMedia,
  hasMediaInput,
  previousMediaOf,
  resolveMediaWithLegacyFallback,
  resolveMediaWrite,
} from '../common/media/media.service-helpers';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
  type PlatformClosureKey,
  type PlatformPurpose,
  type PlatformRole,
} from '../database';
import { PlatformPrismaService } from '../prisma/prisma.service';
import {
  caseStudyById,
  caseStudyBySlug,
  caseStudyForUpdate,
  deleteCaseStudy,
  insertCaseStudy,
  listCaseStudies,
  listPublishedCaseStudies,
  updateCaseStudy,
} from './case-studies.drizzle';

/** Authenticated operator identity for dual-path context minting. */
export interface CaseStudyActor {
  id: string;
  role: string;
}
import { CreateCaseStudyDto } from './dto/create-case-study.dto';
import { UpdateCaseStudyDto } from './dto/update-case-study.dto';

/**
 * Case studies (Landing CMS item 19): operator CRUD + the public
 * published-only reads the landing uses. Role gating lives on the
 * controller (reads READ_ROLES, writes SUPERADMIN/BILLING — same as
 * landing-content, since edits reach the public site); every write is
 * audited. The public reads NEVER return an unpublished study — an
 * unpublished slug is a 404, indistinguishable from a missing one.
 */
@Injectable()
export class CaseStudiesService {
  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly audit: AuditService,
    // Platform P2-C dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs; Nest injects once the
    // coordinator imports PlatformDatabaseModule + ClosureFlagsModule
    // and registers the 'case-studies.reads' closure / 'case-studies.read'
    // purpose (registry + purpose tables + env pass-throughs).
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private readsEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags?.isEnabled('case-studies.reads')
    );
  }


  /**
   * P4-B write closure ('case-studies.writes', flag OFF = Prisma path below,
   * byte-identical). The coordinator registers the closure + the
   * 'case-studies.write' purpose (roles SUPERADMIN/BILLING, operationClass
   * 'write' only) + env pass-throughs in the integration packet;
   * until then isEnabled throws UnknownClosureError in dev/test, so
   * an unregistered closure fails to Prisma here, never throws on
   * the flag-OFF path.
   */
  private writesEnabled(): boolean {
    try {
      return !!(
        this.platformDb &&
        this.closureFlags?.isEnabled('case-studies.writes' as PlatformClosureKey)
      );
    } catch {
      return false;
    }
  }

  private writeCtx(actor: CaseStudyActor | string | undefined) {
    if (!actor || typeof actor === 'string' || !actor.id || !actor.role) {
      throw new BadRequestException(
        'Operator identity is required for this write',
      );
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: 'case-studies.write' as PlatformPurpose,
      operationClass: 'write',
    });
  }

  private operatorCtx(actor: CaseStudyActor | undefined) {
    if (!actor?.id || !actor?.role) {
      throw new BadRequestException(
        'Operator identity is required for this read',
      );
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: 'case-studies.read',
      operationClass: 'read',
    });
  }

  /** Public landing reads: no operator — system identity, same purpose. */
  private publicCtx() {
    return mintSystemContext({
      job: 'public-case-studies',
      purpose: 'case-studies.read',
      operationClass: 'read',
    });
  }

  /**
   * Wire shape: resolved media (new fields win, legacy fallback —
   * §4.3), in the style of BlogService.toPostWire. The legacy fields
   * stay in the payload (additive); nothing is removed.
   */
  private toStudyWire(row: any) {
    return {
      ...row,
      ...resolveMediaWithLegacyFallback(row),
    };
  }

  /** Public list for the landing: published only, newest first. */
  async publicList() {
    if (this.readsEnabled()) {
      const rows = await this.platformDb!.withPlatform(
        this.publicCtx(),
        (tx) => listPublishedCaseStudies(tx),
      );
      return rows.map((row: any) => this.toStudyWire(row));
    }
    const rows = await this.prisma.caseStudy.findMany({
      where: { isPublished: true },
      orderBy: [{ createdAt: 'desc' }, { slug: 'asc' }],
    });
    return rows.map((row: any) => this.toStudyWire(row));
  }

  /** Public detail: published only; unpublished or missing → 404. */
  async publicBySlug(slug: string) {
    if (this.readsEnabled()) {
      const row = await this.platformDb!.withPlatform(
        this.publicCtx(),
        (tx) => caseStudyBySlug(tx, slug),
      );
      if (!row || !row.isPublished) {
        throw new NotFoundException('Case study not found');
      }
      return this.toStudyWire(row);
    }
    const row = await this.prisma.caseStudy.findUnique({
      where: { slug },
    });
    if (!row || !row.isPublished) {
      throw new NotFoundException('Case study not found');
    }
    return this.toStudyWire(row);
  }

  async list(
    query: { page?: string; limit?: string; q?: string },
    actor?: CaseStudyActor,
  ) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 50));
    if (this.readsEnabled()) {
      const { data, total } = await this.platformDb!.withPlatform(
        this.operatorCtx(actor),
        (tx) => listCaseStudies(tx, { page, limit, q: query.q }),
      );
      return {
        data: data.map((row: any) => this.toStudyWire(row)),
        meta: {
          page,
          limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      };
    }
    const where: any = {};
    const q = (query.q ?? '').trim();
    if (q) {
      where.OR = [
        { title: { contains: q, mode: 'insensitive' } },
        { slug: { contains: q, mode: 'insensitive' } },
        { client: { contains: q, mode: 'insensitive' } },
      ];
    }

    const [data, total] = await this.prisma.$transaction([
      this.prisma.caseStudy.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { slug: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.caseStudy.count({ where }),
    ]);

    return {
      data: data.map((row: any) => this.toStudyWire(row)),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async getById(id: string, actor?: CaseStudyActor) {
    if (this.readsEnabled()) {
      const row = await this.platformDb!.withPlatform(
        this.operatorCtx(actor),
        (tx) => caseStudyById(tx, id),
      );
      if (!row) throw new NotFoundException('Case study not found');
      return this.toStudyWire(row);
    }
    const row = await this.prisma.caseStudy.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Case study not found');
    return this.toStudyWire(row);
  }

  async create(dto: CreateCaseStudyDto, actor?: CaseStudyActor | string) {
    const actorId = typeof actor === 'string' ? actor : actor?.id;
    if (this.writesEnabled()) {
      const media = resolveMediaWrite(dto);
      const legacy = deriveLegacyMedia(media);
      try {
        const row = await this.platformDb!.withPlatform(
          this.writeCtx(actor),
          (tx) =>
            insertCaseStudy(tx, {
              title: dto.title,
              slug: dto.slug,
              client: dto.client,
              businessType: dto.businessType,
              problem: dto.problem,
              solution: dto.solution,
              outcome: dto.outcome,
              metrics: dto.metrics ?? [],
              ...media,
              featuredImageUrl: legacy.featuredImageUrl,
              videoUrl: legacy.videoUrl,
              websiteUrl: dto.websiteUrl || null,
              seoTitle: dto.seoTitle || null,
              seoDescription: dto.seoDescription || null,
              isPublished: dto.isPublished ?? false,
            }),
          {
            // D1: audit row in the same tx; no AuditService.record here.
            audit: (row) => ({
              action: 'case-study.create',
              entity: 'CaseStudy',
              entityId: row.id,
              after: {
                slug: row.slug,
                title: row.title,
                isPublished: row.isPublished,
              },
            }),
          },
        );
        return this.toStudyWire(row);
      } catch (err: any) {
        if (err?.code === 'P2002') {
          throw new ConflictException(
            `A case study with the slug "${dto.slug}" already exists`,
          );
        }
        throw err;
      }
    }
    // Media: new fields win; a legacy-only DTO derives them; the
    // legacy columns are dual-written from the resolved media (§4.3).
    const media = resolveMediaWrite(dto);
    const legacy = deriveLegacyMedia(media);
    try {
      const row = await this.prisma.caseStudy.create({
        data: {
          title: dto.title,
          slug: dto.slug,
          client: dto.client,
          businessType: dto.businessType,
          problem: dto.problem,
          solution: dto.solution,
          outcome: dto.outcome,
          metrics: (dto.metrics ?? []) as any,
          ...media,
          // Json columns: the gallery objects carry optional props,
          // which Prisma's InputJsonValue rejects — same `as any`
          // cast as metrics above (the values are already validated).
          videos: media.videos as any,
          galleryImages: media.galleryImages as any,
          featuredImageUrl: legacy.featuredImageUrl,
          videoUrl: legacy.videoUrl,
          websiteUrl: dto.websiteUrl || null,
          seoTitle: dto.seoTitle || null,
          seoDescription: dto.seoDescription || null,
          isPublished: dto.isPublished ?? false,
        },
      });
      await this.audit.record({
        actorId,
        action: 'case-study.create',
        entity: 'CaseStudy',
        entityId: row.id,
        after: { slug: row.slug, title: row.title, isPublished: row.isPublished },
      });
      return this.toStudyWire(row);
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ConflictException(
          `A case study with the slug "${dto.slug}" already exists`,
        );
      }
      throw err;
    }
  }

  async update(
    id: string,
    dto: UpdateCaseStudyDto,
    actor?: CaseStudyActor | string,
  ) {
    const actorId = typeof actor === 'string' ? actor : actor?.id;
    if (this.writesEnabled()) {
      try {
        const { updated } = await this.platformDb!.withPlatform(
          this.writeCtx(actor),
          async (tx) => {
            const before = await caseStudyForUpdate(tx, id);
            if (!before) throw new NotFoundException('Case study not found');
            const data: Record<string, unknown> = {};
            if (dto.title !== undefined) data.title = dto.title;
            if (dto.slug !== undefined) data.slug = dto.slug;
            if (dto.client !== undefined) data.client = dto.client;
            if (dto.businessType !== undefined)
              data.businessType = dto.businessType;
            if (dto.problem !== undefined) data.problem = dto.problem;
            if (dto.solution !== undefined) data.solution = dto.solution;
            if (dto.outcome !== undefined) data.outcome = dto.outcome;
            if (dto.metrics !== undefined) data.metrics = dto.metrics;
            if (hasMediaInput(dto)) {
              const media = resolveMediaWrite(dto, previousMediaOf(before));
              const legacy = deriveLegacyMedia(media);
              Object.assign(data, media, {
                featuredImageUrl: legacy.featuredImageUrl,
                videoUrl: legacy.videoUrl,
              });
            }
            if (dto.websiteUrl !== undefined)
              data.websiteUrl = dto.websiteUrl || null;
            if (dto.seoTitle !== undefined)
              data.seoTitle = dto.seoTitle || null;
            if (dto.seoDescription !== undefined)
              data.seoDescription = dto.seoDescription || null;
            if (dto.isPublished !== undefined)
              data.isPublished = dto.isPublished;
            const updated = await updateCaseStudy(tx, id, data);
            if (!updated) throw new NotFoundException('Case study not found');
            return { before, updated };
          },
          {
            audit: ({ before, updated }) => ({
              action: 'case-study.update',
              entity: 'CaseStudy',
              entityId: id,
              before: {
                slug: before.slug,
                title: before.title,
                isPublished: before.isPublished,
              },
              after: {
                slug: updated.slug,
                title: updated.title,
                isPublished: updated.isPublished,
              },
            }),
          },
        );
        return this.toStudyWire(updated);
      } catch (err: any) {
        if (err?.code === 'P2002') {
          throw new ConflictException(
            `A case study with the slug "${dto.slug}" already exists`,
          );
        }
        throw err;
      }
    }
    const row = await this.prisma.caseStudy.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Case study not found');
    // Empty-string URL/SEO fields clear the value; undefined leaves it.
    const data: Record<string, unknown> = {};
    if (dto.title !== undefined) data.title = dto.title;
    if (dto.slug !== undefined) data.slug = dto.slug;
    if (dto.client !== undefined) data.client = dto.client;
    if (dto.businessType !== undefined) data.businessType = dto.businessType;
    if (dto.problem !== undefined) data.problem = dto.problem;
    if (dto.solution !== undefined) data.solution = dto.solution;
    if (dto.outcome !== undefined) data.outcome = dto.outcome;
    if (dto.metrics !== undefined) data.metrics = dto.metrics;
    if (hasMediaInput(dto)) {
      // Media + legacy columns move together, normalized against the
      // stored row (video→image rescue, grandfathering — §6.3).
      const media = resolveMediaWrite(dto, previousMediaOf(row));
      const legacy = deriveLegacyMedia(media);
      Object.assign(data, media, {
        featuredImageUrl: legacy.featuredImageUrl,
        videoUrl: legacy.videoUrl,
      });
    }
    if (dto.websiteUrl !== undefined)
      data.websiteUrl = dto.websiteUrl || null;
    if (dto.seoTitle !== undefined) data.seoTitle = dto.seoTitle || null;
    if (dto.seoDescription !== undefined)
      data.seoDescription = dto.seoDescription || null;
    if (dto.isPublished !== undefined) data.isPublished = dto.isPublished;
    try {
      const updated = await this.prisma.caseStudy.update({
        where: { id },
        data: data as any,
      });
      await this.audit.record({
        actorId,
        action: 'case-study.update',
        entity: 'CaseStudy',
        entityId: id,
        before: {
          slug: row.slug,
          title: row.title,
          isPublished: row.isPublished,
        },
        after: {
          slug: updated.slug,
          title: updated.title,
          isPublished: updated.isPublished,
        },
      });
      return this.toStudyWire(updated);
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ConflictException(
          `A case study with the slug "${dto.slug}" already exists`,
        );
      }
      throw err;
    }
  }

  async delete(id: string, actor?: CaseStudyActor | string) {
    const actorId = typeof actor === 'string' ? actor : actor?.id;
    if (this.writesEnabled()) {
      await this.platformDb!.withPlatform(
        this.writeCtx(actor),
        async (tx) => {
          const before = await caseStudyForUpdate(tx, id);
          if (!before) throw new NotFoundException('Case study not found');
          await deleteCaseStudy(tx, id);
          return { before };
        },
        {
          audit: ({ before }) => ({
            action: 'case-study.delete',
            entity: 'CaseStudy',
            entityId: id,
            before: { slug: before.slug, title: before.title },
          }),
        },
      );
      return { deleted: true };
    }
    const row = await this.prisma.caseStudy.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Case study not found');
    await this.prisma.caseStudy.delete({ where: { id } });
    await this.audit.record({
      actorId,
      action: 'case-study.delete',
      entity: 'CaseStudy',
      entityId: id,
      before: { slug: row.slug, title: row.title },
    });
    return { deleted: true };
  }
}
