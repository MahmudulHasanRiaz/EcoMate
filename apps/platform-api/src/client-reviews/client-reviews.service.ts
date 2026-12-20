import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service';
import { normalizeMediaFields } from '../common/media/media.dto';
import {
  previousMediaOf,
  resolveMediaWithLegacyFallback,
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
  caseStudyExists,
  clientReviewById,
  clientReviewForUpdate,
  deleteClientReview,
  insertClientReview,
  listClientReviews,
  listPublishedClientReviews,
  updateClientReview,
} from './client-reviews.drizzle';

/** Authenticated operator identity for dual-path context minting. */
export interface ClientReviewActor {
  id: string;
  role: string;
}
import {
  CLIENT_REVIEW_STATUSES,
  deriveEffectiveReviewFormat,
} from './client-reviews.constants';
import { CreateClientReviewDto } from './dto/create-client-review.dto';
import { UpdateClientReviewDto } from './dto/update-client-review.dto';

/**
 * Client reviews (Landing CMS — shared media model): operator CRUD +
 * the public published-only list the landing home page renders
 * (video slider + text grid). Role gating lives on the controller
 * (reads READ_ROLES, writes SUPERADMIN/BILLING — same as
 * blog/case-studies, since edits reach the public site); every write
 * is audited. The public list NEVER returns a draft.
 *
 * No legacy media columns on this model (it is new) — so no
 * dual-write here; the shared media fields are the only media.
 */
@Injectable()
export class ClientReviewsService {
  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly audit: AuditService,
    // Platform P2-C dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs; Nest injects once the
    // coordinator imports PlatformDatabaseModule + ClosureFlagsModule
    // and registers the 'client-reviews.reads' closure /
    // 'client-reviews.read' purpose (registry + purpose tables + env
    // pass-throughs).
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
      this.closureFlags?.isEnabled('client-reviews.reads')
    );
  }


  /**
   * P4-B write closure ('client-reviews.writes', flag OFF = Prisma path below,
   * byte-identical). The coordinator registers the closure + the
   * 'client-reviews.write' purpose (roles SUPERADMIN/BILLING, operationClass
   * 'write' only) + env pass-throughs in the integration packet;
   * until then isEnabled throws UnknownClosureError in dev/test, so
   * an unregistered closure fails to Prisma here, never throws on
   * the flag-OFF path.
   */
  private writesEnabled(): boolean {
    try {
      return !!(
        this.platformDb &&
        this.closureFlags?.isEnabled('client-reviews.writes' as PlatformClosureKey)
      );
    } catch {
      return false;
    }
  }

  private writeCtx(actor: ClientReviewActor | string | undefined) {
    if (!actor || typeof actor === 'string' || !actor.id || !actor.role) {
      throw new BadRequestException(
        'Operator identity is required for this write',
      );
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: 'client-reviews.write' as PlatformPurpose,
      operationClass: 'write',
    });
  }

  private operatorCtx(actor: ClientReviewActor | undefined) {
    if (!actor?.id || !actor?.role) {
      throw new BadRequestException(
        'Operator identity is required for this read',
      );
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: 'client-reviews.read',
      operationClass: 'read',
    });
  }

  /** Public landing read: no operator — system identity, same purpose. */
  private publicCtx() {
    return mintSystemContext({
      job: 'public-client-reviews',
      purpose: 'client-reviews.read',
      operationClass: 'read',
    });
  }

  /** Wire shape: resolved media + the derived effectiveFormat (§3.1). */
  private toReviewWire(row: any) {
    const media = resolveMediaWithLegacyFallback(row);
    return {
      ...row,
      ...media,
      effectiveFormat: deriveEffectiveReviewFormat(row.format, media),
    };
  }

  /** Public list for the landing: published only, featured first. */
  async publicList() {
    if (this.readsEnabled()) {
      const rows = await this.platformDb!.withPlatform(
        this.publicCtx(),
        (tx) => listPublishedClientReviews(tx),
      );
      return rows.map((row: any) => this.toReviewWire(row));
    }
    const rows = await this.prisma.clientReview.findMany({
      where: { status: 'published' },
      orderBy: [
        { isFeatured: 'desc' },
        { sortOrder: 'asc' },
        { createdAt: 'desc' },
      ],
    });
    return rows.map((row: any) => this.toReviewWire(row));
  }

  async list(
    query: {
      page?: string;
      limit?: string;
      q?: string;
      status?: string;
    },
    actor?: ClientReviewActor,
  ) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 50));
    if (this.readsEnabled()) {
      const { data, total } = await this.platformDb!.withPlatform(
        this.operatorCtx(actor),
        (tx) =>
          listClientReviews(tx, {
            page,
            limit,
            q: query.q,
            // Same allowlist the Prisma branch applies below.
            status:
              query.status &&
              (CLIENT_REVIEW_STATUSES as readonly string[]).includes(
                query.status,
              )
                ? query.status
                : undefined,
          }),
      );
      return {
        data: data.map((row: any) => this.toReviewWire(row)),
        meta: {
          page,
          limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      };
    }
    const where: any = {};
    if (
      query.status &&
      (CLIENT_REVIEW_STATUSES as readonly string[]).includes(query.status)
    ) {
      where.status = query.status;
    }
    const q = (query.q ?? '').trim();
    if (q) {
      where.OR = [
        { reviewerName: { contains: q, mode: 'insensitive' } },
        { companyName: { contains: q, mode: 'insensitive' } },
        { role: { contains: q, mode: 'insensitive' } },
      ];
    }

    const [data, total] = await this.prisma.$transaction([
      this.prisma.clientReview.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.clientReview.count({ where }),
    ]);

    return {
      data: data.map((row: any) => this.toReviewWire(row)),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async getById(id: string, actor?: ClientReviewActor) {
    if (this.readsEnabled()) {
      const row = await this.platformDb!.withPlatform(
        this.operatorCtx(actor),
        (tx) => clientReviewById(tx, id),
      );
      if (!row) throw new NotFoundException('Client review not found');
      return this.toReviewWire(row);
    }
    const row = await this.prisma.clientReview.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Client review not found');
    return this.toReviewWire(row);
  }

  private async assertCaseStudyExists(caseStudyId: string) {
    const study = await this.prisma.caseStudy.findUnique({
      where: { id: caseStudyId },
      select: { id: true },
    });
    if (!study) {
      throw new BadRequestException('Case study not found');
    }
  }

  async create(
    dto: CreateClientReviewDto,
    actor?: ClientReviewActor | string,
  ) {
    const actorId = typeof actor === 'string' ? actor : actor?.id;
    if (this.writesEnabled()) {
      try {
        const row = await this.platformDb!.withPlatform(
          this.writeCtx(actor),
          async (tx) => {
            if (
              dto.caseStudyId &&
              !(await caseStudyExists(tx, dto.caseStudyId))
            ) {
              throw new BadRequestException('Case study not found');
            }
            const media = normalizeMediaFields(dto);
            return insertClientReview(tx, {
              reviewerName: dto.reviewerName,
              role: dto.role ?? '',
              companyName: dto.companyName,
              category: dto.category ?? '',
              location: dto.location ?? '',
              quoteEn: dto.quoteEn,
              quoteBn: dto.quoteBn ?? '',
              websiteUrl: dto.websiteUrl || null,
              logoUrl: dto.logoUrl || null,
              rating: dto.rating ?? null,
              metrics: dto.metrics ?? [],
              format: dto.format ?? 'text',
              videoProvider: dto.videoProvider ?? 'youtube',
              videoDuration: dto.videoDuration ?? '',
              caseStudyId: dto.caseStudyId ?? null,
              sortOrder: dto.sortOrder ?? 0,
              isFeatured: dto.isFeatured ?? false,
              status: dto.status ?? 'draft',
              ...media,
            });
          },
          {
            audit: (row) => ({
              action: 'client-review.create',
              entity: 'ClientReview',
              entityId: row.id,
              after: {
                reviewerName: row.reviewerName,
                companyName: row.companyName,
                status: row.status,
              },
            }),
          },
        );
        return this.toReviewWire(row);
      } catch (err: any) {
        // FK race (case study deleted after the in-tx probe): same
        // 400 the probe throws, never a bare P2003.
        if (err?.code === 'P2003') {
          throw new BadRequestException('Case study not found');
        }
        throw err;
      }
    }
    if (dto.caseStudyId) await this.assertCaseStudyExists(dto.caseStudyId);
    const media = normalizeMediaFields(dto);
    const row = await this.prisma.clientReview.create({
      data: {
        reviewerName: dto.reviewerName,
        role: dto.role ?? '',
        companyName: dto.companyName,
        category: dto.category ?? '',
        location: dto.location ?? '',
        quoteEn: dto.quoteEn,
        quoteBn: dto.quoteBn ?? '',
        websiteUrl: dto.websiteUrl || null,
        logoUrl: dto.logoUrl || null,
        rating: dto.rating ?? null,
        metrics: (dto.metrics ?? []) as any,
        format: dto.format ?? 'text',
        videoProvider: dto.videoProvider ?? 'youtube',
        videoDuration: dto.videoDuration ?? '',
        caseStudyId: dto.caseStudyId ?? null,
        sortOrder: dto.sortOrder ?? 0,
        isFeatured: dto.isFeatured ?? false,
        status: dto.status ?? 'draft',
        ...media,
        // Json columns: the gallery objects carry optional props,
        // which Prisma's InputJsonValue rejects — same `as any` cast
        // as metrics (the values are already validated).
        videos: media.videos as any,
        galleryImages: media.galleryImages as any,
      },
    });
    await this.audit.record({
      actorId,
      action: 'client-review.create',
      entity: 'ClientReview',
      entityId: row.id,
      after: {
        reviewerName: row.reviewerName,
        companyName: row.companyName,
        status: row.status,
      },
    });
    return this.toReviewWire(row);
  }

  async update(
    id: string,
    dto: UpdateClientReviewDto,
    actor?: ClientReviewActor | string,
  ) {
    const actorId = typeof actor === 'string' ? actor : actor?.id;
    if (this.writesEnabled()) {
      try {
        const { updated } = await this.platformDb!.withPlatform(
          this.writeCtx(actor),
          async (tx) => {
            const before = await clientReviewForUpdate(tx, id);
            if (!before)
              throw new NotFoundException('Client review not found');
            if (
              dto.caseStudyId &&
              !(await caseStudyExists(tx, dto.caseStudyId))
            ) {
              throw new BadRequestException('Case study not found');
            }
            const data: Record<string, unknown> = {};
            if (dto.reviewerName !== undefined)
              data.reviewerName = dto.reviewerName;
            if (dto.role !== undefined) data.role = dto.role;
            if (dto.companyName !== undefined)
              data.companyName = dto.companyName;
            if (dto.category !== undefined) data.category = dto.category;
            if (dto.location !== undefined) data.location = dto.location;
            if (dto.quoteEn !== undefined) data.quoteEn = dto.quoteEn;
            if (dto.quoteBn !== undefined) data.quoteBn = dto.quoteBn;
            if (dto.websiteUrl !== undefined)
              data.websiteUrl = dto.websiteUrl || null;
            if (dto.logoUrl !== undefined) data.logoUrl = dto.logoUrl || null;
            if (dto.rating !== undefined) data.rating = dto.rating;
            if (dto.metrics !== undefined) data.metrics = dto.metrics;
            if (dto.format !== undefined) data.format = dto.format;
            if (dto.videoProvider !== undefined)
              data.videoProvider = dto.videoProvider;
            if (dto.videoDuration !== undefined)
              data.videoDuration = dto.videoDuration;
            if (dto.caseStudyId !== undefined)
              data.caseStudyId = dto.caseStudyId;
            if (dto.sortOrder !== undefined) data.sortOrder = dto.sortOrder;
            if (dto.isFeatured !== undefined)
              data.isFeatured = dto.isFeatured;
            if (dto.status !== undefined) data.status = dto.status;
            const hasMedia =
              dto.thumbnailType !== undefined ||
              dto.thumbnailUrl !== undefined ||
              dto.thumbnailVideoUrl !== undefined ||
              dto.thumbnailAutoplay !== undefined ||
              dto.videos !== undefined ||
              dto.galleryImages !== undefined;
            if (hasMedia) {
              Object.assign(
                data,
                normalizeMediaFields(dto, previousMediaOf(before)),
              );
            }
            const updated = await updateClientReview(tx, id, data);
            if (!updated)
              throw new NotFoundException('Client review not found');
            return { before, updated };
          },
          {
            audit: ({ before, updated }) => ({
              action: 'client-review.update',
              entity: 'ClientReview',
              entityId: id,
              before: {
                reviewerName: before.reviewerName,
                companyName: before.companyName,
                status: before.status,
              },
              after: {
                reviewerName: updated.reviewerName,
                companyName: updated.companyName,
                status: updated.status,
              },
            }),
          },
        );
        return this.toReviewWire(updated);
      } catch (err: any) {
        if (err?.code === 'P2003') {
          throw new BadRequestException('Case study not found');
        }
        throw err;
      }
    }
    const row = await this.prisma.clientReview.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Client review not found');
    if (dto.caseStudyId) await this.assertCaseStudyExists(dto.caseStudyId);
    // Empty-string URL fields clear the value; undefined leaves it.
    const data: Record<string, unknown> = {};
    if (dto.reviewerName !== undefined) data.reviewerName = dto.reviewerName;
    if (dto.role !== undefined) data.role = dto.role;
    if (dto.companyName !== undefined) data.companyName = dto.companyName;
    if (dto.category !== undefined) data.category = dto.category;
    if (dto.location !== undefined) data.location = dto.location;
    if (dto.quoteEn !== undefined) data.quoteEn = dto.quoteEn;
    if (dto.quoteBn !== undefined) data.quoteBn = dto.quoteBn;
    if (dto.websiteUrl !== undefined)
      data.websiteUrl = dto.websiteUrl || null;
    if (dto.logoUrl !== undefined) data.logoUrl = dto.logoUrl || null;
    if (dto.rating !== undefined) data.rating = dto.rating;
    if (dto.metrics !== undefined) data.metrics = dto.metrics;
    if (dto.format !== undefined) data.format = dto.format;
    if (dto.videoProvider !== undefined)
      data.videoProvider = dto.videoProvider;
    if (dto.videoDuration !== undefined)
      data.videoDuration = dto.videoDuration;
    if (dto.caseStudyId !== undefined) data.caseStudyId = dto.caseStudyId;
    if (dto.sortOrder !== undefined) data.sortOrder = dto.sortOrder;
    if (dto.isFeatured !== undefined) data.isFeatured = dto.isFeatured;
    if (dto.status !== undefined) data.status = dto.status;
    // Media: normalize against the stored row (video→image rescue,
    // grandfathering) whenever any media field is present.
    const hasMedia =
      dto.thumbnailType !== undefined ||
      dto.thumbnailUrl !== undefined ||
      dto.thumbnailVideoUrl !== undefined ||
      dto.thumbnailAutoplay !== undefined ||
      dto.videos !== undefined ||
      dto.galleryImages !== undefined;
    if (hasMedia) {
      Object.assign(
        data,
        normalizeMediaFields(dto, previousMediaOf(row)),
      );
    }
    const updated = await this.prisma.clientReview.update({
      where: { id },
      data: data as any,
    });
    await this.audit.record({
      actorId,
      action: 'client-review.update',
      entity: 'ClientReview',
      entityId: id,
      before: {
        reviewerName: row.reviewerName,
        companyName: row.companyName,
        status: row.status,
      },
      after: {
        reviewerName: updated.reviewerName,
        companyName: updated.companyName,
        status: updated.status,
      },
    });
    return this.toReviewWire(updated);
  }

  async delete(id: string, actor?: ClientReviewActor | string) {
    const actorId = typeof actor === 'string' ? actor : actor?.id;
    if (this.writesEnabled()) {
      await this.platformDb!.withPlatform(
        this.writeCtx(actor),
        async (tx) => {
          const before = await clientReviewForUpdate(tx, id);
          if (!before) throw new NotFoundException('Client review not found');
          await deleteClientReview(tx, id);
          return { before };
        },
        {
          audit: ({ before }) => ({
            action: 'client-review.delete',
            entity: 'ClientReview',
            entityId: id,
            before: {
              reviewerName: before.reviewerName,
              companyName: before.companyName,
            },
          }),
        },
      );
      return { deleted: true };
    }
    const row = await this.prisma.clientReview.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Client review not found');
    await this.prisma.clientReview.delete({ where: { id } });
    await this.audit.record({
      actorId,
      action: 'client-review.delete',
      entity: 'ClientReview',
      entityId: id,
      before: {
        reviewerName: row.reviewerName,
        companyName: row.companyName,
      },
    });
    return { deleted: true };
  }
}
