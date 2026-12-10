import {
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
  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    private readonly entitlements?: TenantEntitlementsService,
  ) {}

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
    if (e instanceof Prisma.PrismaClientKnownRequestError) {
      if (e.code === 'P2002') {
        throw new ConflictException(`Slug "${slug}" is already in use`);
      }
    }
    throw e;
  }

  private validateSlug(slug: string): void {
    if (!/^[a-z0-9-]+$/.test(slug)) {
      throw new BadRequestException(
        'Slug must be lowercase alphanumeric with dashes only',
      );
    }
  }

  async list(query: { page?: number; perPage?: number; search?: string; status?: string }) {
    // Clamp: an unbounded perPage (or NaN from a non-numeric query)
    // must not turn into an unbounded findMany / Prisma error.
    const page =
      Number.isFinite(query.page) && (query.page as number) > 0
        ? Math.floor(query.page as number)
        : 1;
    const perPage = Number.isFinite(query.perPage)
      ? Math.min(100, Math.max(1, Math.floor(query.perPage as number)))
      : 20;
    const search = query.search?.trim()
    const where: any = {
      ...(search
        ? { OR: [{ title: { contains: search, mode: 'insensitive' } }, { slug: { contains: search, mode: 'insensitive' } }] }
        : {}),
      ...(query.status === 'published'
        ? { isActive: true, isDraft: false }
        : query.status === 'draft'
          ? { isDraft: true }
          : query.status === 'unpublished'
            ? { isActive: false, isDraft: false }
            : {}),
    }
    const [data, total] = await Promise.all([
      this.prisma.landingPage.findMany({
        where,
        skip: (page - 1) * perPage,
        take: perPage,
        orderBy: { updatedAt: 'desc' },
      }),
      this.prisma.landingPage.count({ where }),
    ]);
    return {
      data,
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  }

  async findById(id: string) {
    const page = await this.prisma.landingPage.findFirst({ where: { id } });
    if (!page) throw new NotFoundException('Landing page not found');
    return page;
  }

  async findBySlug(slug: string) {
    const page = await this.prisma.landingPage.findFirst({
      where: { slug },
      select: PUBLIC_PAGE_SELECT,
    });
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
    const page = await this.prisma.landingPage.findFirst({
      where: { slug, isActive: true, isDraft: false },
      select: PUBLIC_PAGE_SELECT,
    });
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
    try {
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
    const existing = await this.findById(id);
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
    const page = await this.findById(id);
    this.assertCustomCodeAllowed(page.pageType);
    return this.prisma.landingPage.update({
      where: { id },
      data: { isActive: true, isDraft: false, publishedAt: new Date() },
    });
  }

  async unpublish(id: string) {
    await this.findById(id);
    return this.prisma.landingPage.update({
      where: { id },
      data: { isActive: false },
    });
  }

  async remove(id: string) {
    await this.findById(id);
    return this.prisma.landingPage.delete({ where: { id } });
  }
}
