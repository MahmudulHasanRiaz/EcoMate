import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
  OnModuleInit,
  Logger,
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
import { CmsPagesDrizzleRepository } from './cms-pages-drizzle.repository';
import { CreateCmsPageDto, UpdateCmsPageDto } from './dto/cms-page.dto';
import { templatePages } from './template-pages';
import { MediaResolverService } from '../media/media-resolver.service';
import {
  extractUploadImagePaths,
  rewriteUploadImages,
} from '../media/html-image-rewrite';

@Injectable()
export class CmsPagesService implements OnModuleInit {
  private readonly logger = new Logger(CmsPagesService.name);

  private readonly drizzleReads?: CmsPagesDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). CmsPagesModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  constructor(
    private readonly prisma: PrismaService,
    private readonly mediaResolver: MediaResolverService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new CmsPagesDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet3, brands pattern): the
   * closure-flag system is the only enable path — 'cms-pages.reads'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_CMS_PAGES_READS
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
   * surfaces instead of falling back.
   *
   * Writes have their own closure ('cms-pages.writes',
   * drizzleWrite below); ensureTemplatePages on module init (no
   * tenant context) stays pinned to Prisma.
   */
  private drizzleRead(): {
    repository: CmsPagesDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('cms-pages.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "cms-pages.reads" is enabled but DatabaseService ' +
          'is not wired into CmsPagesModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet17-E, designations pattern):
   * 'cms-pages.writes' via DRIZZLE_CLOSURES / cohort, gated by
   * DRIZZLE_DATABASE_ENABLED. Default off = Prisma; rollback is
   * flipping the flag off. Registry entry + env companions land in
   * the packet17 integration packet (not touched here; the
   * ClosureKey cast goes away then) — until registered, production
   * warns + fails to Prisma and dev/test throw on the unknown key.
   * Flags-unwired short-circuits before tenant context is touched.
   */
  private drizzleWrite(): {
    repository: CmsPagesDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled('cms-pages.writes' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "cms-pages.writes" is enabled but DatabaseService ' +
          'is not wired into CmsPagesModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  async onModuleInit() {
    // Boot seeding has no tenant context; with DEFAULT_TENANT_ID
    // fail-closed in production this must never crash the process
    // (2026-12-20 staging crash loop).
    try {
      await this.ensureTemplatePages();
    } catch (err) {
      this.logger.error(
        `Template page boot seeding skipped: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Idempotent backfill: creates the fixed "system pages" (careers, about,
   * contact, ...) as CmsPage rows of type 'template' so admins can toggle and
   * edit them from the Pages menu. Existing live page content that currently
   * lives in SystemSetting is copied into the config on first creation.
   *
   * The seeded defaults are tenant-neutral and EMPTY (see template-pages.ts)
   * — normal boot never seeds fake content. Dummy/demo content lives only
   * behind the demo-import path (prisma/seed.ts, SEED_DUMMY_DATA=true),
   * which never creates CmsPage rows.
   */
  async ensureTemplatePages(): Promise<number> {
    let created = 0;
    for (const def of templatePages) {
      const existing = await this.prisma.cmsPage.findFirst({
        where: { slug: def.slug },
      });
      if (existing) continue;
      try {
        const config = await this.migrateTemplateConfig(def);
        await this.prisma.cmsPage.create({
          data: {
            slug: def.slug,
            title: def.title,
            content: '',
            type: 'template',
            templateKey: def.key,
            isActive: true,
            config,
          },
        });
        created++;
        this.logger.log(`Created system page "${def.slug}"`);
      } catch (e) {
        this.logger.warn(`Failed to create system page "${def.slug}": ${e}`);
      }
    }
    return created;
  }

  private async migrateTemplateConfig(def: {
    key: string;
    slug: string;
    title: string;
    defaultConfig: Record<string, any>;
    settingsKeys?: Record<string, string[]>;
  }): Promise<Record<string, any>> {
    const config = { ...def.defaultConfig };
    const keyMap = def.settingsKeys;
    if (!keyMap) return config;
    const keys = Object.keys(keyMap);
    if (keys.length === 0) return config;
    const rows = await this.prisma.systemSetting.findMany({
      where: { key: { in: keys } },
      select: { key: true, value: true },
    });
    const map = new Map(rows.map((r) => [r.key, r.value]));
    for (const [configField, settingKeys] of Object.entries(keyMap)) {
      for (const sk of settingKeys) {
        const raw = map.get(sk);
        if (raw === undefined || raw === null || raw === '') continue;
        let value: any = raw;
        // JSON-encoded settings (faq_items, hours_details) are stored as strings
        try {
          const parsed = JSON.parse(raw);
          if (typeof parsed === 'object') value = parsed;
        } catch {
          /* plain string */
        }
        (config as any)[configField] = value;
        break;
      }
    }
    return config;
  }

  async findAll() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAll(drizzle.tenantId);
    }
    // Packet43-G shadow dual-read (cms-pages.reads): Prisma live
    // truth, Drizzle detached compare; OFF/no-tenant = direct Prisma.
    const prismaRead = () =>
      this.prisma.cmsPage.findMany({
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'cms-pages.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findAll(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  /**
   * Public active pages for the sitemap. Decoupled from the footer:
   * footer membership is owned by the footer builder config, while the
   * sitemap lists every active content page regardless of footer use.
   */
  async findActivePublic() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findActivePublic(drizzle.tenantId);
    }
    const prismaRead = () =>
      this.prisma.cmsPage.findMany({
        where: { isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { title: 'asc' }],
        select: {
          id: true,
          slug: true,
          title: true,
          type: true,
          updatedAt: true,
        },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'cms-pages.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findActivePublic(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  async findActiveForFooter() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findActiveForFooter(drizzle.tenantId);
    }
    const prismaRead = () =>
      this.prisma.cmsPage.findMany({
        where: { isActive: true, showInFooter: true },
        orderBy: [{ sortOrder: 'asc' }, { title: 'asc' }],
        // `type` decides the footer URL: template pages live at /<slug>,
        // content pages at /pages/<slug>.
        select: { id: true, slug: true, title: true, type: true },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'cms-pages.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findActiveForFooter(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () => this.prisma.cmsPage.findFirst({ where: { id } });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const page = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'cms-pages.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findOne(tenantId, id) : null,
        ) ?? prismaRead());
    if (!page) throw new NotFoundException('Page not found');
    return page;
  }

  async findBySlug(slug: string) {
    const drizzle = this.drizzleRead();
    const page = drizzle
      ? await drizzle.repository.findBySlug(drizzle.tenantId, slug)
      : await this.prisma.cmsPage.findFirst({ where: { slug } });
    if (!page) throw new NotFoundException('Page not found');
    if (!page.isActive) throw new NotFoundException('Page is not active');
    // Public read path ONLY: embedded <img> tags pointing at original
    // uploads are rewritten to derivatives (see html-image-rewrite), and
    // the structured config's image fields get their derivative manifests
    // attached as config._mediaMeta so the page templates can serve a
    // derivative instead of the raw original (the About hero did the
    // latter — verified live 2026-11-04). The stored row is never
    // modified — findOne (admin edit) keeps returning it verbatim.
    return {
      ...page,
      content: await this.rewriteContentImages(page.content),
      config: await this.attachConfigMediaMeta(page.config),
    };
  }

  /**
   * Collect every upload URL referenced anywhere in the page config JSON
   * (hero images, section images — the templates' structured fields),
   * resolve their derivative manifests and attach them as `_mediaMeta`
   * on a response-only copy of the config. Mirrors the storefront-config
   * pattern for hero/logo imagery. Failure-safe: any error returns the
   * stored config unchanged (templates fall back to the original URL).
   */
  private async attachConfigMediaMeta(config: unknown): Promise<unknown> {
    if (!config || typeof config !== 'object') return config;
    try {
      const urls: string[] = [];
      const walk = (v: unknown): void => {
        if (typeof v === 'string') {
          if (v.includes('/uploads/')) urls.push(v);
        } else if (Array.isArray(v)) {
          v.forEach(walk);
        } else if (v && typeof v === 'object') {
          Object.values(v as Record<string, unknown>).forEach(walk);
        }
      };
      walk(config);
      if (urls.length === 0) return config;
      const map = await this.mediaResolver.resolve(urls);
      if (Object.keys(map).length === 0) return config;
      return { ...(config as Record<string, unknown>), _mediaMeta: map };
    } catch (e) {
      this.logger.warn(`CMS config media-meta attach failed: ${e}`);
      return config;
    }
  }

  private async rewriteContentImages(content: string): Promise<string> {
    try {
      const paths = extractUploadImagePaths(content ?? '');
      if (paths.length === 0) return content;
      const map = await this.mediaResolver.resolve(paths);
      return rewriteUploadImages(content, map);
    } catch (e) {
      // A rewrite failure must never take a public page down — serve the
      // stored HTML as-is (originals as fallback) and log it.
      this.logger.warn(`CMS content image rewrite failed: ${e}`);
      return content;
    }
  }

  async create(dto: CreateCmsPageDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.create(drizzle.tenantId, { ...dto });
    }
    const existing = await this.prisma.cmsPage.findFirst({
      where: { slug: dto.slug },
    });
    if (existing) throw new ConflictException('Slug already exists');
    return this.prisma.cmsPage.create({ data: { ...dto } });
  }

  async update(id: string, dto: UpdateCmsPageDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.update(drizzle.tenantId, id, {
          ...dto,
        });
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Page not found');
        }
        throw err;
      }
    }
    const page = await this.prisma.cmsPage.findFirst({ where: { id } });
    if (!page) throw new NotFoundException('Page not found');

    if (dto.slug && dto.slug !== page.slug) {
      const exist = await this.prisma.cmsPage.findFirst({
        where: { slug: dto.slug },
      });
      if (exist) throw new ConflictException('Slug already exists');
    }

    return this.prisma.cmsPage.update({
      where: { id },
      data: { ...dto },
    });
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        await drizzle.repository.remove(drizzle.tenantId, id);
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Page not found');
        }
        throw err;
      }
      return { message: 'Page deleted' };
    }
    const page = await this.prisma.cmsPage.findFirst({ where: { id } });
    if (!page) throw new NotFoundException('Page not found');
    await this.prisma.cmsPage.delete({ where: { id } });
    return { message: 'Page deleted' };
  }
}
