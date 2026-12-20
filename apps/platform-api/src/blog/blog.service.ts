import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service';
import { deriveLegacyMedia, resolveMediaWithLegacyFallback, resolveMediaWrite } from '../common/media/media.service-helpers';
import { InjectPlatformDatabase, PlatformDatabaseService, mintOperatorContext, mintSystemContext, type PlatformPurpose, type PlatformRole } from '../database';

import {
  blogPostById,
  listBlogCategories,
  listBlogPosts,
  listBlogTags,
  listPublicBlogCategories,
  listPublicBlogPosts,
  publicBlogPostBySlug,
} from './blog.drizzle';
import {
  createBlogCategory,
  createBlogPost,
  createBlogTag,
  deleteBlogCategory,
  deleteBlogTag,
  removeBlogPost,
  updateBlogCategory,
  updateBlogPost,
  updateBlogTag,
} from './blog.writes.drizzle';

/** Authenticated operator identity for dual-path context minting. */
export interface BlogActor {
  id: string;
  role: string;
}
import { BLOG_POST_STATUSES, effectiveStatus, readTimeFromContent } from './blog.constants';
import { CreateBlogCategoryDto, UpdateBlogCategoryDto } from './dto/blog-category.dto';
import { CreateBlogTagDto, UpdateBlogTagDto } from './dto/blog-tag.dto';
import { CreateBlogPostDto } from './dto/create-blog-post.dto';
import { UpdateBlogPostDto } from './dto/update-blog-post.dto';

/**
 * Blog (Landing CMS Batch 2, item 20): admin CRUD for posts +
 * categories + tags, and the public read layer for the landing.
 *
 * Slug rule (see schema.prisma): post slugs are unique among LIVE
 * posts only — a soft-deleted post frees its slug. The partial unique
 * index in the migration enforces it at the DB layer; this service
 * checks clashes in code first (409) and maps a P2002 race to 409.
 *
 * Publish rule: a post is publicly visible iff it is live and
 * effectively published — status 'published', or status 'scheduled'
 * with publishedAt <= now (on-read publish check, no cron). The
 * stored status never changes on read.
 */
@Injectable()
export class BlogService {
  constructor(
    
    private readonly audit: AuditService,
    // Platform P2-C dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs; Nest injects once the
    // coordinator imports PlatformDatabaseModule + ClosureFlagsModule
    // and registers the 'blog.reads' closure / 'blog.read' purpose
    // (registry + purpose tables + env pass-throughs).
    
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
  ) {}

  

  

  private writeCtx(actor: BlogActor | undefined) {
    if (!actor?.id || !actor?.role) {
      throw new BadRequestException(
        'Operator identity is required for this write',
      );
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: 'blog.write' as PlatformPurpose,
      operationClass: 'write',
    });
  }

  private operatorCtx(actor: BlogActor | undefined) {
    if (!actor?.id || !actor?.role) {
      throw new BadRequestException(
        'Operator identity is required for this read',
      );
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: 'blog.read',
      operationClass: 'read',
    });
  }

  /** Public landing reads: no operator — system identity, same purpose. */
  private publicCtx() {
    return mintSystemContext({
      job: 'public-blog',
      purpose: 'blog.read',
      operationClass: 'read',
    });
  }

  // ── shared helpers ────────────────────────────────────────────────

  

  

  /**
   * Wire shape: flattened tags + computed effectiveStatus + resolved
   * media (new fields win, legacy fallback — §4.3). The legacy fields
   * stay in the payload (additive — the old landing ignores the new
   * keys); nothing is removed from a public payload in this build.
   */
  private toPostWire(post: any) {
    const { tags, ...rest } = post;
    return {
      ...rest,
      ...resolveMediaWithLegacyFallback(post),
      tags: (tags ?? []).map((link: any) => link.tag),
      effectiveStatus: effectiveStatus(post),
    };
  }

  

  

  

  

  

  

  private isUniqueViolation(err: any): boolean {
    return err?.code === 'P2002';
  }

  // ── public reads ──────────────────────────────────────────────────

  /**
   * Public list for the landing archive: published only, newest
   * publish date first. Filter by category/tag slug, free-text search
   * over titles + excerpts. Empty table → empty page, never an error
   * (the landing fails soft on top of that).
   */
  async publicList(query: {
    page?: string;
    limit?: string;
    category?: string;
    tag?: string;
    search?: string;
  }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const now = new Date();
    const { data, total } = await this.platformDb!.withPlatform(
      this.publicCtx(),
      (tx) =>
        listPublicBlogPosts(tx, {
          page,
          limit,
          category: query.category,
          tag: query.tag,
          search: query.search,
          now,
        }),
    );
    return {
      data: data.map((post: any) => this.toPostWire(post)),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  /** Public detail by slug: published only, 404 otherwise. */
  async publicBySlug(slug: string) {
    const post = await this.platformDb!.withPlatform(
      this.publicCtx(),
      (tx) => publicBlogPostBySlug(tx, slug),
    );
    if (!post) throw new NotFoundException('Blog post not found');
    return this.toPostWire(post);
  }

  /**
   * Public categories for the archive filter chips: only categories
   * with at least one visible post, with the visible-post count each.
   */
  async publicCategories() {
    return this.platformDb!.withPlatform(this.publicCtx(), (tx) =>
      listPublicBlogCategories(tx),
    );
  }

  // ── admin: posts ──────────────────────────────────────────────────

  async list(
    query: {
      page?: string;
      limit?: string;
      status?: string;
      search?: string;
      categoryId?: string;
      tagId?: string;
      includeDeleted?: string;
    },
    actor?: BlogActor,
  ) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 50));
    const { data, total } = await this.platformDb!.withPlatform(
      this.operatorCtx(actor),
      (tx) =>
        listBlogPosts(tx, {
          page,
          limit,
          // Same allowlist the Prisma branch applies below.
          status:
            query.status &&
            (BLOG_POST_STATUSES as readonly string[]).includes(query.status)
              ? query.status
              : undefined,
          search: query.search,
          categoryId: query.categoryId,
          tagId: query.tagId,
          includeDeleted: query.includeDeleted,
        }),
    );
    return {
      data: data.map((post: any) => this.toPostWire(post)),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  /** Admin single-post read (includes soft-deleted posts). */
  async getOne(id: string, actor?: BlogActor) {
    const post = await this.platformDb!.withPlatform(
      this.operatorCtx(actor),
      (tx) => blogPostById(tx, id),
    );
    if (!post) throw new NotFoundException('Blog post not found');
    return this.toPostWire(post);
  }

  

  async create(dto: CreateBlogPostDto, actorId?: string, actor?: BlogActor) {
    const status = dto.status ?? 'draft';
    if (status === 'scheduled' && !dto.publishedAt) {
      throw new BadRequestException(
        'A scheduled post needs a publish date (publishedAt)',
      );
    }
    const publishedAt =
      status === 'published' && !dto.publishedAt
        ? new Date()
        : (dto.publishedAt ?? null);
    const media = resolveMediaWrite(dto);
    const legacy = deriveLegacyMedia(media);
    try {
      const post = await this.platformDb!.withPlatform(
        this.writeCtx(actor),
        (tx) =>
          createBlogPost(tx, {
            slug: dto.slug,
            titleEn: dto.titleEn,
            categoryId: dto.categoryId,
            tagIds: dto.tagIds,
            data: {
              titleEn: dto.titleEn,
              titleBn: dto.titleBn,
              excerptEn: dto.excerptEn ?? null,
              excerptBn: dto.excerptBn ?? null,
              contentEn: dto.contentEn,
              contentBn: dto.contentBn ?? '',
              author: dto.author ?? '',
              categoryId: dto.categoryId ?? null,
              ...media,
              featuredImageUrl: legacy.featuredImageUrl,
              videoUrl: legacy.videoUrl,
              galleryUrls: legacy.galleryUrls,
              readTime: dto.readTime ?? readTimeFromContent(dto.contentEn),
              status,
              publishedAt,
              seoTitleEn: dto.seoTitleEn ?? null,
              seoTitleBn: dto.seoTitleBn ?? null,
              seoDescEn: dto.seoDescEn ?? null,
              seoDescBn: dto.seoDescBn ?? null,
              canonicalUrl: dto.canonicalUrl ?? null,
            },
          }),
        {
          // D1: facade inserts this in-tx; no audit.record here.
          audit: (created) => ({
            action: 'blog.post.create',
            entity: 'BlogPost',
            entityId: created.id,
            after: {
              slug: created.slug,
              status: created.status,
              titleEn: created.titleEn,
            },
          }),
        },
      );
      return this.toPostWire(post);
    } catch (err: any) {
      if (this.isUniqueViolation(err)) {
        throw new ConflictException(
          'A live blog post already uses this slug',
        );
      }
      throw err;
    }
  }

  async update(
    id: string,
    dto: UpdateBlogPostDto,
    actorId?: string,
    actor?: BlogActor,
  ) {
    try {
      const { post } = await this.platformDb!.withPlatform(
        this.writeCtx(actor),
        (tx) => updateBlogPost(tx, id, dto),
        {
          audit: (result) => ({
            action: 'blog.post.update',
            entity: 'BlogPost',
            entityId: id,
            before: result.before,
            after: {
              slug: result.post.slug,
              status: result.post.status,
              titleEn: result.post.titleEn,
            },
          }),
        },
      );
      return this.toPostWire(post);
    } catch (err: any) {
      if (this.isUniqueViolation(err)) {
        throw new ConflictException(
          'A live blog post already uses this slug',
        );
      }
      throw err;
    }
  }

  /** Soft delete — the slug is freed for reuse (see the header comment). */
  async remove(id: string, actorId?: string, actor?: BlogActor) {
    await this.platformDb!.withPlatform(
      this.writeCtx(actor),
      (tx) => removeBlogPost(tx, id),
      {
        audit: (result) => ({
          action: 'blog.post.delete',
          entity: 'BlogPost',
          entityId: id,
          before: result.before,
        }),
      },
    );
    return { deleted: true };
  }

  // ── admin: categories ─────────────────────────────────────────────

  /** Full category tree (roots first, children nested, sortOrder then name). */
  async listCategories(actor?: BlogActor) {
    const rows = await this.platformDb!.withPlatform(
      this.operatorCtx(actor),
      (tx) => listBlogCategories(tx),
    );
    return this.categoryTree(rows);
  }

  /** Nest flat category rows (with _count) into the admin tree. */
  private categoryTree(rows: any[]) {
    const byId = new Map<string, any>();
    for (const row of rows) {
      byId.set(row.id, {
        ...row,
        postCount: row._count.posts,
        children: [],
      });
    }
    const roots: any[] = [];
    for (const row of rows) {
      const node = byId.get(row.id);
      if (row.parentId && byId.has(row.parentId)) {
        byId.get(row.parentId).children.push(node);
      } else {
        roots.push(node);
      }
    }
    return roots;
  }

  async createCategory(
    dto: CreateBlogCategoryDto,
    actorId?: string,
    actor?: BlogActor,
  ) {
    try {
      return await this.platformDb!.withPlatform(
        this.writeCtx(actor),
        (tx) => createBlogCategory(tx, dto),
        {
          audit: (row) => ({
            action: 'blog.category.create',
            entity: 'BlogCategory',
            entityId: row.id,
            after: { slug: row.slug, nameEn: row.nameEn },
          }),
        },
      );
    } catch (err: any) {
      if (this.isUniqueViolation(err)) {
        throw new ConflictException(
          'A blog category already uses this slug',
        );
      }
      throw err;
    }
  }

  async updateCategory(
    id: string,
    dto: UpdateBlogCategoryDto,
    actorId?: string,
    actor?: BlogActor,
  ) {
    try {
      const { row } = await this.platformDb!.withPlatform(
        this.writeCtx(actor),
        (tx) => updateBlogCategory(tx, id, dto),
        {
          audit: (result) => ({
            action: 'blog.category.update',
            entity: 'BlogCategory',
            entityId: id,
            before: result.before,
            after: { slug: result.row.slug, nameEn: result.row.nameEn },
          }),
        },
      );
      return row;
    } catch (err: any) {
      if (this.isUniqueViolation(err)) {
        throw new ConflictException(
          'A blog category already uses this slug',
        );
      }
      throw err;
    }
  }

  /**
   * Hard delete. Children become roots and posts lose the category
   * (both SetNull at the FK) — nothing else is deleted.
   */
  async deleteCategory(id: string, actorId?: string, actor?: BlogActor) {
    await this.platformDb!.withPlatform(
      this.writeCtx(actor),
      (tx) => deleteBlogCategory(tx, id),
      {
        audit: (result) => ({
          action: 'blog.category.delete',
          entity: 'BlogCategory',
          entityId: id,
          before: result.before,
        }),
      },
    );
    return { deleted: true };
  }

  // ── admin: tags ───────────────────────────────────────────────────

  async listTags(actor?: BlogActor) {
    const rows = await this.platformDb!.withPlatform(
      this.operatorCtx(actor),
      (tx) => listBlogTags(tx),
    );
    return rows.map((row: any) => ({
      ...row,
      postCount: row._count.posts,
    }));
  }

  async createTag(dto: CreateBlogTagDto, actorId?: string, actor?: BlogActor) {
    try {
      return await this.platformDb!.withPlatform(
        this.writeCtx(actor),
        (tx) => createBlogTag(tx, dto),
        {
          audit: (row) => ({
            action: 'blog.tag.create',
            entity: 'BlogTag',
            entityId: row.id,
            after: { slug: row.slug, nameEn: row.nameEn },
          }),
        },
      );
    } catch (err: any) {
      if (this.isUniqueViolation(err)) {
        throw new ConflictException('A blog tag already uses this slug');
      }
      throw err;
    }
  }

  async updateTag(
    id: string,
    dto: UpdateBlogTagDto,
    actorId?: string,
    actor?: BlogActor,
  ) {
    try {
      const { row } = await this.platformDb!.withPlatform(
        this.writeCtx(actor),
        (tx) => updateBlogTag(tx, id, dto),
        {
          audit: (result) => ({
            action: 'blog.tag.update',
            entity: 'BlogTag',
            entityId: id,
            before: result.before,
            after: { slug: result.row.slug, nameEn: result.row.nameEn },
          }),
        },
      );
      return row;
    } catch (err: any) {
      if (this.isUniqueViolation(err)) {
        throw new ConflictException('A blog tag already uses this slug');
      }
      throw err;
    }
  }

  /** Hard delete — post links cascade (BlogPostTag onDelete Cascade). */
  async deleteTag(id: string, actorId?: string, actor?: BlogActor) {
    await this.platformDb!.withPlatform(
      this.writeCtx(actor),
      (tx) => deleteBlogTag(tx, id),
      {
        audit: (result) => ({
          action: 'blog.tag.delete',
          entity: 'BlogTag',
          entityId: id,
          before: result.before,
        }),
      },
    );
    return { deleted: true };
  }
}
