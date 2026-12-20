import {
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  CreateLandingPageDto,
  UpdateLandingPageDto,
} from './dto/landing-page.dto';
import { assertValidCustomCode } from './custom-code-validation';
import { TenantEntitlementsService } from '../tenancy/tenant-entitlements.service';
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
import { LandingPagesDrizzleRepository } from './landing-pages-drizzle.repository';

/**
 * Custom Landing Page micro add-on: template/ready-made mode is part
 * of the main Landing Pages feature (admin_landing_pages, enforced on
 * the controller); the full custom HTML/CSS/JS mode additionally
 * requires this flag. Without it the backend blocks creating, saving,
 * publishing AND serving custom pages — the admin UI hides the mode,
 * but the API must not trust that. Stored custom code is never wiped:
 * switching a page to template mode stays allowed, and the code is
 * still there if the tenant upgrades later.
 */
export const LANDING_CUSTOM_CODE_FEATURE = 'admin_landing_custom_code';

/**
 * Fields served to unauthenticated / storefront-server callers
 * (published + preview). Everything the renderer needs, minus
 * `tenantId` — the tenant is resolved from the request host and RLS
 * scopes the row; echoing the id only helps cross-tenant probing.
 */
const PUBLIC_PAGE_SELECT = {
  id: true,
  title: true,
  slug: true,
  pageType: true,
  templateId: true,
  sections: true,
  customHtml: true,
  customCss: true,
  customJs: true,
  productIds: true,
  comboIds: true,
  trackingJson: true,
  isActive: true,
  isDraft: true,
  publishedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

@Injectable()
export class LandingPagesService {
  private readonly drizzleReads?: LandingPagesDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). LandingPagesModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged. They sit after entitlements so existing direct
   * constructions (prisma, entitlements) keep working.
   */
  constructor(
    private readonly prisma: PrismaService,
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
      ? new LandingPagesDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet6, tags pattern): the
   * closure-flag system is the only enable path —
   * 'landing-pages.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_LANDING_PAGES_READS (+ optional tenant cohort),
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
   * Public-route caveat (brands precedent): findBySlug /
   * findPublishedBySlug back @Public() routes (preview/:slug,
   * published/:slug). @Public() only bypasses the auth guard —
   * TenantMiddleware still host-resolves the tenant, so storefront
   * requests normally carry a context. An unknown-host request (or
   * one relying on the DEFAULT_TENANT_ID bridge, which
   * requireTenantId() does not honour) has none: cohort configured =
   * closure off = Prisma; globally enabled with no cohort =
   * TENANT_CONTEXT_REQUIRED before any query. Do not enable
   * globally until the public routes are proven to always arrive
   * host-resolved.
   *
   * Only list/findById/findBySlug/findPublishedBySlug flip here.
   * Writes have their own closure ('landing-pages.writes',
   * drizzleWrite below); with writes off they stay Prisma whole
   * (findByIdPrisma).
   *
   * 'landing-pages.reads' registration in closure-flags.registry.ts
   * with env companions lands in the integration packet; defaults
   * off (fail-to-Prisma) until then.
   */
  private drizzleRead(): {
    repository: LandingPagesDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('landing-pages.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "landing-pages.reads" is enabled but DatabaseService ' +
          'is not wired into LandingPagesModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  private canUseCustomCode(): boolean {
    // Fail closed when entitlements are unavailable in a real request;
    // unit constructions without the service keep template behaviour
    // testable but must pass an explicit stub to exercise custom mode.
    return this.entitlements?.canUse(LANDING_CUSTOM_CODE_FEATURE) ?? false;
  }

  private assertCustomCodeAllowed(pageType?: string | null): void {
    if (pageType === 'custom' && !this.canUseCustomCode()) {
      throw new ForbiddenException(
        'Custom Landing Page is not included in your plan. Template landing pages remain available; upgrade to use custom HTML/CSS/JS.',
      );
    }
  }

  private handlePrismaError(e: unknown, slug?: string): never {
    // Coded P2002 from the Drizzle leg maps identically to Prisma's.
    if (
      (e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002') ||
      (e as { code?: string } | null)?.code === 'P2002'
    ) {
      throw new ConflictException(`Slug "${slug}" is already in use`);
    }
    throw e;
  }

  /**
   * Dual-path write selection (packet17-G, designations pattern):
   * 'landing-pages.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_LANDING_PAGES_WRITES (+ cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Default off = Prisma. Registry entry
   * + env companions land in the packet17 integration packet.
   */
  private drizzleWrite(): {
    repository: LandingPagesDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled(
        'landing-pages.writes' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "landing-pages.writes" is enabled but DatabaseService ' +
          'is not wired into LandingPagesModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  private mapWriteError(e: unknown, slug?: string): never {
    if ((e as { code?: string } | null)?.code === 'P2025') {
      throw new NotFoundException('Landing page not found');
    }
    this.handlePrismaError(e, slug);
  }

  private validateSlug(slug: string): void {
    if (!/^[a-z0-9-]+$/.test(slug)) {
      throw new BadRequestException(
        'Slug must be lowercase alphanumeric with dashes only',
      );
    }
  }

  async list(query: {
    page?: number;
    perPage?: number;
    search?: string;
    status?: string;
  }) {
    const page =
      Number.isFinite(query.page) && (query.page as number) > 0
        ? Math.floor(query.page as number)
        : 1;
    const perPage = Number.isFinite(query.perPage)
      ? Math.min(100, Math.max(1, Math.floor(query.perPage as number)))
      : 20;
    const search = query.search?.trim();
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.list(
        drizzle.tenantId,
        page,
        perPage,
        search,
        query.status,
      );
    }
    // Packet43-G shadow dual-read (landing-pages.reads), OFF default.
    const prismaRead = async () => {
      const where: any = {
        ...(search
          ? {
              OR: [
                { title: { contains: search, mode: 'insensitive' } },
                { slug: { contains: search, mode: 'insensitive' } },
              ],
            }
          : {}),
        ...(query.status === 'published'
          ? { isActive: true, isDraft: false }
          : query.status === 'draft'
            ? { isDraft: true }
            : query.status === 'unpublished'
              ? { isActive: false, isDraft: false }
              : {}),
      };
      const [data, total] = await Promise.all([
        this.prisma.landingPage.findMany({
          where,
          skip: (page - 1) * perPage,
          take: perPage,
          orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        }),
        this.prisma.landingPage.count({ where }),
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
        'landing-pages.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? () => repo.list(tenantId, page, perPage, search, query.status)
          : null,
      ) ?? prismaRead()
    );
  }

  async findById(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.landingPage.findFirst({ where: { id } });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const page = drizzle
      ? await drizzle.repository.findById(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'landing-pages.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findById(tenantId, id) : null,
        ) ?? prismaRead());
    if (!page) throw new NotFoundException('Landing page not found');
    return page;
  }

  /**
   * Write-path existence/type check, always Prisma: update/publish/
   * unpublish/remove stay on Prisma whole, so flipping
   * 'landing-pages.reads' never changes write behaviour (cms-pages
   * precedent).
   */
  private async findByIdPrisma(id: string) {
    const page = await this.prisma.landingPage.findFirst({ where: { id } });
    if (!page) throw new NotFoundException('Landing page not found');
    return page;
  }

  async findBySlug(slug: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.landingPage.findFirst({
        where: { slug },
        select: PUBLIC_PAGE_SELECT,
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const page = drizzle
      ? await drizzle.repository.findBySlug(drizzle.tenantId, slug)
      : await (shadowReadOrNull(
          this.shadow,
          'landing-pages.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findBySlug(tenantId, slug) : null,
        ) ?? prismaRead());
    if (!page) throw new NotFoundException('Landing page not found');
    this.assertCustomServingAllowed(page.pageType);
    return page;
  }

  /** A custom page stops serving when the micro add-on is not held. */
  private assertCustomServingAllowed(pageType?: string | null): void {
    if (pageType === 'custom' && !this.canUseCustomCode()) {
      throw new NotFoundException('Landing page not found');
    }
  }

  async findPublishedBySlug(slug: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.landingPage.findFirst({
        where: { slug, isActive: true, isDraft: false },
        select: PUBLIC_PAGE_SELECT,
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const page = drizzle
      ? await drizzle.repository.findPublishedBySlug(drizzle.tenantId, slug)
      : await (shadowReadOrNull(
          this.shadow,
          'landing-pages.reads',
          tenantId,
          prismaRead,
          repo && tenantId
            ? () => repo.findPublishedBySlug(tenantId, slug)
            : null,
        ) ?? prismaRead());
    if (!page) throw new NotFoundException('Landing page not found');
    this.assertCustomServingAllowed(page.pageType);
    return page;
  }

  async create(dto: CreateLandingPageDto) {
    this.assertCustomCodeAllowed(dto.pageType || 'template');
    // Fail fast on oversize/misshapen payloads before any other check or write.
    assertValidCustomCode(dto);
    if (!dto.title?.trim() || !dto.slug) {
      throw new BadRequestException(
        'Page title and URL slug are both required',
      );
    }
    this.validateSlug(dto.slug);
    const drizzle = this.drizzleWrite();
    try {
      if (drizzle) {
        return await drizzle.repository.create(drizzle.tenantId, {
          title: dto.title,
          slug: dto.slug,
          pageType: dto.pageType || 'template',
          templateId: dto.templateId,
          sections: dto.sections || [],
          customHtml: dto.customHtml,
          customCss: dto.customCss,
          customJs: dto.customJs,
          productIds: dto.productIds || [],
          comboIds: dto.comboIds || [],
          trackingJson: dto.trackingJson || {},
        });
      }
      return await this.prisma.landingPage.create({
        data: {
          title: dto.title,
          slug: dto.slug,
          pageType: dto.pageType || 'template',
          templateId: dto.templateId,
          sections: dto.sections || [],
          customHtml: dto.customHtml,
          customCss: dto.customCss,
          customJs: dto.customJs,
          productIds: dto.productIds || [],
          comboIds: dto.comboIds || [],
          trackingJson: dto.trackingJson || {},
        },
      });
    } catch (e) {
      this.handlePrismaError(e, dto.slug);
    }
  }

  async update(id: string, dto: UpdateLandingPageDto) {
    // Fail fast on oversize/misshapen payloads before any DB read or write.
    assertValidCustomCode(dto);
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.update(
          drizzle.tenantId,
          id,
          {
            ...(dto.title !== undefined && { title: dto.title }),
            ...(dto.slug !== undefined && { slug: dto.slug }),
            ...(dto.pageType !== undefined && { pageType: dto.pageType }),
            ...(dto.templateId !== undefined && {
              templateId: dto.templateId,
            }),
            ...(dto.sections != null && { sections: dto.sections }),
            ...(dto.customHtml !== undefined && {
              customHtml: dto.customHtml,
            }),
            ...(dto.customCss !== undefined && { customCss: dto.customCss }),
            ...(dto.customJs !== undefined && { customJs: dto.customJs }),
            ...(dto.productIds !== undefined && {
              productIds: dto.productIds,
            }),
            ...(dto.comboIds !== undefined && { comboIds: dto.comboIds }),
            ...(dto.trackingJson !== undefined && {
              trackingJson: dto.trackingJson,
            }),
          },
          // Prisma check order inside the tx: 404 (repo) ->
          // entitlement -> title/slug validation -> write.
          (resultingPageType) => {
            this.assertCustomCodeAllowed(resultingPageType);
            if (dto.title !== undefined && !dto.title.trim()) {
              throw new BadRequestException('Page title must not be empty');
            }
            if (dto.slug !== undefined) {
              this.validateSlug(dto.slug);
            }
          },
        );
      } catch (e) {
        this.mapWriteError(e, dto.slug);
      }
    }
    const existing = await this.findByIdPrisma(id);
    // Resulting type decides: saving a custom page needs the micro
    // flag; switching it to template mode is always allowed.
    this.assertCustomCodeAllowed(dto.pageType ?? existing.pageType);
    if (dto.title !== undefined && !dto.title.trim()) {
      throw new BadRequestException('Page title must not be empty');
    }
    if (dto.slug !== undefined) {
      this.validateSlug(dto.slug);
    }
    try {
      return await this.prisma.landingPage.update({
        where: { id },
        data: {
          ...(dto.title !== undefined && { title: dto.title }),
          ...(dto.slug !== undefined && { slug: dto.slug }),
          ...(dto.pageType !== undefined && { pageType: dto.pageType }),
          ...(dto.templateId !== undefined && { templateId: dto.templateId }),
          // sections: null means "not sent" (older admin sent null in
          // custom mode) — preserve stored sections, never wipe them.
          ...(dto.sections != null && { sections: dto.sections }),
          ...(dto.customHtml !== undefined && { customHtml: dto.customHtml }),
          ...(dto.customCss !== undefined && { customCss: dto.customCss }),
          ...(dto.customJs !== undefined && { customJs: dto.customJs }),
          ...(dto.productIds !== undefined && { productIds: dto.productIds }),
          ...(dto.comboIds !== undefined && { comboIds: dto.comboIds }),
          ...(dto.trackingJson !== undefined && {
            trackingJson: dto.trackingJson,
          }),
        },
      });
    } catch (e) {
      this.handlePrismaError(e, dto.slug);
    }
  }

  async publish(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.publish(drizzle.tenantId, id, (t) =>
          this.assertCustomCodeAllowed(t),
        );
      } catch (e) {
        this.mapWriteError(e);
      }
    }
    const page = await this.findByIdPrisma(id);
    this.assertCustomCodeAllowed(page.pageType);
    return this.prisma.landingPage.update({
      where: { id },
      data: { isActive: true, isDraft: false, publishedAt: new Date() },
    });
  }

  async unpublish(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.unpublish(drizzle.tenantId, id);
      } catch (e) {
        this.mapWriteError(e);
      }
    }
    await this.findByIdPrisma(id);
    return this.prisma.landingPage.update({
      where: { id },
      data: { isActive: false },
    });
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.remove(drizzle.tenantId, id);
      } catch (e) {
        this.mapWriteError(e);
      }
    }
    await this.findByIdPrisma(id);
    return this.prisma.landingPage.delete({ where: { id } });
  }
}
