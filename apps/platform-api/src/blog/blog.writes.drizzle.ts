import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import {
  deriveLegacyMedia,
  hasMediaInput,
  previousMediaOf,
  resolveMediaWrite,
} from '../common/media/media.service-helpers';
import type { PlatformTx } from '../database';
import { readTimeFromContent, slugify } from './blog.constants';
import {
  blogPostById,
  CATEGORY_SCALARS,
  mapBlogCategoryRow,
  mapBlogTagRow,
  TAG_SCALARS,
  type BlogCategoryRow,
  type BlogPostDetailRow,
  type BlogTagRow,
} from './blog.drizzle';
import type {
  CreateBlogCategoryDto,
  UpdateBlogCategoryDto,
} from './dto/blog-category.dto';
import type { CreateBlogTagDto, UpdateBlogTagDto } from './dto/blog-tag.dto';
import type { UpdateBlogPostDto } from './dto/update-blog-post.dto';

/**
 * Drizzle/SQL-first write path for the platform blog (blog.writes
 * closure, P4-A; follows the blog.reads pattern). Pure functions on a
 * PlatformTx the caller minted via withPlatform under purpose
 * 'blog.write', operationClass 'write' — this file opens no pool,
 * holds no flag logic, and never falls back to Prisma on error
 * (flag-off is the rollback; BlogService wires the dual-path
 * selection). Parameterized pure SQL only ($1 placeholders,
 * Rust/SQLx-shareable); no raw-SQL escape hatch, no bare pool.
 *
 * Closure grain: each function is the WHOLE logical operation —
 * existence/slug/tag pre-reads, the mutation, tag-link replacement
 * and the response re-read run on the same tx handle, so a write
 * never splits across Prisma and Drizzle. The AuditLog row is NOT
 * written here: BlogService passes the audit descriptor to
 * withPlatform and the facade inserts it in the same tx after the
 * mutation (D1 fail-closed — audit failure rolls the mutation back).
 * The Prisma path keeps its post-commit audit.record() byte-identical;
 * the Drizzle path must never call it (no double audit).
 *
 * Parity contract with BlogService's Prisma path:
 * - Same validation order and same Nest exceptions/messages
 *   (400 category/tag/scheduled/cycle, 404 missing/deleted,
 *   409 slug clash). Slug auto-generation probes (-2, -3, …) and
 *   live-slug semantics (soft-deleted posts free their slug) match.
 * - Error codes: SQLSTATE 23505 is rethrown as a P2002-shaped error
 *   (err.code === 'P2002', meta.target = constraint) so the service's
 *   isUniqueViolation mapping to 409 is shared; 23503 -> P2003.
 *   An UPDATE/DELETE that affects 0 rows after the existence check
 *   (concurrent delete race) throws a P2025-shaped error, matching
 *   Prisma update/delete. Other pg errors propagate unchanged.
 * - id: Prisma @default(uuid()) is client-side, so ids are
 *   randomUUID() here, generated INSIDE the closure (a whole-tx
 *   retry on 40001/40P01 re-runs the closure and must not reuse an
 *   id from the rolled-back attempt).
 * - createdAt/updatedAt: Prisma @default(now())/@updatedAt are
 *   client-side; here one JS `now` per closure call is bound as
 *   wall-time text (ISO, Z stripped) into the timestamp(3) columns,
 *   so createdAt === updatedAt on create and every update (incl.
 *   soft delete and empty-data updates) bumps updatedAt, exactly
 *   like Prisma. Date inputs (publishedAt) bind the same way —
 *   binding a Date would send timestamptz and let the session TZ
 *   shift the wall time (blog.reads convention).
 * - Json columns (videos/galleryImages) bind JSON text with a
 *   ::jsonb cast; galleryUrls binds the JS array with ::text[].
 * - RETURNING/SELECT lists quote every camelCase identifier and
 *   alias every computed column with AS "camelCase" (unquoted
 *   identifiers would fold to lower case); date columns are
 *   `(col AT TIME ZONE 'UTC') AS "col"` like the read path.
 * - Dynamic UPDATE SET lists come from a fixed column whitelist;
 *   values are always bound parameters, never interpolated.
 *
 * Deliberate divergences: none in shapes/errors. Timing only —
 * pre-reads run inside the write tx here vs before it on the Prisma
 * path (stronger, same outcomes; unique/FK constraints remain the
 * race backstop on both paths).
 */

export interface BlogAuditBeforeAfter {
  slug: string;
  status?: string;
  titleEn?: string;
  nameEn?: string;
}

/** Prepared scalar data for a post insert (service-resolved media). */
export interface CreateBlogPostWriteInput {
  /** Explicit slug (409 on live clash) or undefined for auto-slug. */
  slug?: string;
  /** Title the auto-slug derives from when slug is undefined. */
  titleEn: string;
  categoryId?: string | null;
  /** Raw tag ids (deduped + existence-checked inside the tx). */
  tagIds?: string[];
  /** Every BlogPost scalar except id/slug/createdAt/updatedAt/deletedAt. */
  data: Record<string, unknown>;
}

const POST_INSERT_COLUMNS = [
  'titleEn',
  'titleBn',
  'excerptEn',
  'excerptBn',
  'contentEn',
  'contentBn',
  'author',
  'categoryId',
  'featuredImageUrl',
  'videoUrl',
  'galleryUrls',
  'thumbnailType',
  'thumbnailUrl',
  'thumbnailVideoUrl',
  'thumbnailAutoplay',
  'videos',
  'galleryImages',
  'readTime',
  'status',
  'publishedAt',
  'seoTitleEn',
  'seoTitleBn',
  'seoDescEn',
  'seoDescBn',
  'canonicalUrl',
] as const;

const POST_UPDATE_COLUMNS: ReadonlySet<string> = new Set([
  ...POST_INSERT_COLUMNS,
  'slug',
]);
const CATEGORY_UPDATE_COLUMNS: ReadonlySet<string> = new Set([
  'nameEn',
  'nameBn',
  'descEn',
  'descBn',
  'slug',
  'parentId',
  'sortOrder',
]);
const TAG_UPDATE_COLUMNS: ReadonlySet<string> = new Set([
  'nameEn',
  'nameBn',
  'slug',
]);

const JSON_COLUMNS = new Set(['videos', 'galleryImages']);
const DATE_COLUMNS = new Set(['publishedAt', 'deletedAt', 'createdAt', 'updatedAt']);

/** Wall-time text for timestamp(3) binds (see header). */
function wallTime(value: Date): string {
  return value.toISOString().replace('Z', '');
}

/** Bind one column value: returns the placeholder, pushes the param. */
function bindColumn(
  params: unknown[],
  column: string,
  value: unknown,
): string {
  if (JSON_COLUMNS.has(column)) {
    params.push(JSON.stringify(value ?? []));
    return `$${params.length}::jsonb`;
  }
  if (column === 'galleryUrls') {
    params.push(value ?? []);
    return `$${params.length}::text[]`;
  }
  if (DATE_COLUMNS.has(column)) {
    params.push(
      value === null || value === undefined
        ? null
        : wallTime(value instanceof Date ? value : new Date(value as string)),
    );
    return `$${params.length}::timestamp`;
  }
  params.push(value === undefined ? null : value);
  return `$${params.length}`;
}

/**
 * SQLSTATE -> Prisma-shaped error (P2002/P2003). Anything else
 * (incl. Nest exceptions and already-shaped errors) passes through.
 */
function mapPgError(err: unknown): unknown {
  if (!err || typeof err !== 'object') return err;
  const code = (err as { code?: unknown }).code;
  if (code !== '23505' && code !== '23503') return err;
  const constraint = (err as { constraint?: unknown }).constraint;
  const shaped = new Error(
    code === '23505'
      ? 'Unique constraint failed'
      : 'Foreign key constraint failed',
  ) as Error & { code: string; meta: { target?: string } };
  shaped.code = code === '23505' ? 'P2002' : 'P2003';
  shaped.meta =
    typeof constraint === 'string' ? { target: constraint } : {};
  return shaped;
}

/** Run one statement, mapping constraint SQLSTATEs to Prisma codes. */
async function query<T extends Record<string, unknown>>(
  tx: PlatformTx,
  text: string,
  params: readonly unknown[] = [],
): Promise<T[]> {
  try {
    return await tx.query<T>(text, params);
  } catch (err) {
    throw mapPgError(err);
  }
}

/** Prisma P2025 shape for a 0-row update/delete after existence check. */
function notFoundRace(entity: string): Error & { code: string } {
  const err = new Error(
    `An operation failed because it depends on one or more records ` +
      `that were required but not found. (${entity})`,
  ) as Error & { code: string };
  err.code = 'P2025';
  return err;
}

/** RETURNING list for a plain row: quoted ids, AS-aliased dates. */
function returningList(columns: readonly string[]): string {
  return columns
    .map((name) =>
      name === 'createdAt' || name === 'updatedAt'
        ? `("${name}" AT TIME ZONE 'UTC') AS "${name}"`
        : `"${name}"`,
    )
    .join(', ');
}

async function assertCategoryExists(
  tx: PlatformTx,
  categoryId: string,
): Promise<void> {
  const rows = await query(
    tx,
    'SELECT id AS "id" FROM "BlogCategory" WHERE id = $1 LIMIT 1',
    [categoryId],
  );
  if (rows.length === 0) {
    throw new BadRequestException('Category not found');
  }
}

async function assertTagsExist(
  tx: PlatformTx,
  tagIds: string[],
): Promise<string[]> {
  const unique = [...new Set(tagIds)];
  if (unique.length === 0) return [];
  const placeholders = unique.map((_, i) => `$${i + 1}`).join(', ');
  const found = await query<{ id: string }>(
    tx,
    `SELECT id AS "id" FROM "BlogTag" WHERE id IN (${placeholders})`,
    unique,
  );
  if (found.length !== unique.length) {
    const missing = unique.filter(
      (id) => !found.some((row) => row.id === id),
    );
    throw new BadRequestException(`Tag(s) not found: ${missing.join(', ')}`);
  }
  return unique;
}

/** Live-slug clash check (soft-deleted posts don't count). */
async function assertLiveSlugFree(
  tx: PlatformTx,
  slug: string,
  excludeId?: string,
): Promise<void> {
  const params: unknown[] = [slug];
  let exclude = '';
  if (excludeId) {
    params.push(excludeId);
    exclude = ` AND id <> $${params.length}`;
  }
  const rows = await query(
    tx,
    'SELECT id AS "id" FROM "BlogPost" ' +
      `WHERE slug = $1 AND "deletedAt" IS NULL${exclude} LIMIT 1`,
    params,
  );
  if (rows.length > 0) {
    throw new ConflictException('A live blog post already uses this slug');
  }
}

async function slugTaken(
  tx: PlatformTx,
  table: 'BlogPost' | 'BlogCategory' | 'BlogTag',
  slug: string,
): Promise<boolean> {
  const liveOnly = table === 'BlogPost' ? ' AND "deletedAt" IS NULL' : '';
  const rows = await query(
    tx,
    `SELECT id AS "id" FROM "${table}" WHERE slug = $1${liveOnly} LIMIT 1`,
    [slug],
  );
  return rows.length > 0;
}

/** Auto-slug with a -2, -3, … suffix until free (service parity). */
async function uniqueAutoSlug(
  tx: PlatformTx,
  table: 'BlogPost' | 'BlogCategory' | 'BlogTag',
  nameEn: string,
  fallback: string,
): Promise<string> {
  const base = slugify(nameEn) || fallback;
  let candidate = base;
  let suffix = 2;
  while (await slugTaken(tx, table, candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

/** Insert tag links (createMany parity: one row per tag, fresh ids). */
async function insertTagLinks(
  tx: PlatformTx,
  postId: string,
  tagIds: string[],
  now: Date,
): Promise<void> {
  if (tagIds.length === 0) return;
  const params: unknown[] = [];
  const tuples = tagIds.map((tagId) => {
    params.push(randomUUID(), postId, tagId, wallTime(now));
    const n = params.length;
    return `($${n - 3}, $${n - 2}, $${n - 1}, $${n}::timestamp)`;
  });
  await query(
    tx,
    'INSERT INTO "BlogPostTag" ("id", "postId", "tagId", "createdAt") ' +
      `VALUES ${tuples.join(', ')}`,
    params,
  );
}

/**
 * Dynamic UPDATE from a whitelist: SET entries in data order, then
 * updatedAt always (Prisma @updatedAt). Returns RETURNING rows.
 */
async function updateRow(
  tx: PlatformTx,
  table: 'BlogPost' | 'BlogCategory' | 'BlogTag',
  id: string,
  data: Record<string, unknown>,
  whitelist: ReadonlySet<string>,
  returning: string,
  now: Date,
): Promise<Array<Record<string, unknown>>> {
  const params: unknown[] = [];
  const sets: string[] = [];
  for (const [column, value] of Object.entries(data)) {
    if (!whitelist.has(column)) {
      throw new Error(`Unknown ${table} write column: ${column}`);
    }
    sets.push(`"${column}" = ${bindColumn(params, column, value)}`);
  }
  sets.push(`"updatedAt" = ${bindColumn(params, 'updatedAt', now)}`);
  params.push(id);
  return query(
    tx,
    `UPDATE "${table}" SET ${sets.join(', ')} ` +
      `WHERE id = $${params.length} RETURNING ${returning}`,
    params,
  );
}

// ── posts ───────────────────────────────────────────────────────────

/**
 * Create a post + tag links, then re-read the detail shape (the
 * service's getOnePrisma re-read parity, inside the same tx).
 * Validation order matches BlogService.create: category, tags, slug.
 */
export async function createBlogPost(
  tx: PlatformTx,
  input: CreateBlogPostWriteInput,
): Promise<BlogPostDetailRow> {
  if (input.categoryId) await assertCategoryExists(tx, input.categoryId);
  const tagIds = input.tagIds ? await assertTagsExist(tx, input.tagIds) : [];
  let slug: string;
  if (input.slug) {
    await assertLiveSlugFree(tx, input.slug);
    slug = input.slug;
  } else {
    slug = await uniqueAutoSlug(tx, 'BlogPost', input.titleEn, 'post');
  }
  const now = new Date();
  const id = randomUUID();
  const params: unknown[] = [id, slug];
  const placeholders = POST_INSERT_COLUMNS.map((column) =>
    bindColumn(params, column, input.data[column]),
  );
  params.push(wallTime(now), wallTime(now));
  const created = await query<{ id: string }>(
    tx,
    'INSERT INTO "BlogPost" ("id", "slug", ' +
      `${POST_INSERT_COLUMNS.map((c) => `"${c}"`).join(', ')}, ` +
      '"createdAt", "updatedAt") VALUES ($1, $2, ' +
      `${placeholders.join(', ')}, ` +
      `$${params.length - 1}::timestamp, $${params.length}::timestamp) ` +
      'RETURNING id AS "id"',
    params,
  );
  await insertTagLinks(tx, created[0].id, tagIds, now);
  const post = await blogPostById(tx, created[0].id);
  if (!post) throw notFoundRace('BlogPost');
  return post;
}

/**
 * Update a post (+ wholesale tag replacement when tagIds present),
 * mirroring BlogService.update derivation exactly (scheduled rule,
 * publish-date stamp, read-time re-derive, media dual-write).
 */
export async function updateBlogPost(
  tx: PlatformTx,
  id: string,
  dto: UpdateBlogPostDto,
): Promise<{ post: BlogPostDetailRow; before: BlogAuditBeforeAfter }> {
  const existing = await blogPostById(tx, id);
  if (!existing || existing.deletedAt) {
    throw new NotFoundException('Blog post not found');
  }
  const nextStatus = dto.status ?? existing.status;
  const nextPublishedAt =
    dto.publishedAt !== undefined ? dto.publishedAt : existing.publishedAt;
  if (nextStatus === 'scheduled' && !nextPublishedAt) {
    throw new BadRequestException(
      'A scheduled post needs a publish date (publishedAt)',
    );
  }
  if (dto.categoryId) await assertCategoryExists(tx, dto.categoryId);
  const tagIds =
    dto.tagIds !== undefined ? await assertTagsExist(tx, dto.tagIds) : undefined;
  if (dto.slug !== undefined && dto.slug !== existing.slug) {
    await assertLiveSlugFree(tx, dto.slug, id);
  }
  const data: Record<string, unknown> = {};
  if (dto.titleEn !== undefined) data.titleEn = dto.titleEn;
  if (dto.titleBn !== undefined) data.titleBn = dto.titleBn;
  if (dto.slug !== undefined) data.slug = dto.slug;
  if (dto.excerptEn !== undefined) data.excerptEn = dto.excerptEn;
  if (dto.excerptBn !== undefined) data.excerptBn = dto.excerptBn;
  if (dto.contentEn !== undefined) data.contentEn = dto.contentEn;
  if (dto.contentBn !== undefined) data.contentBn = dto.contentBn;
  if (dto.author !== undefined) data.author = dto.author;
  if (dto.categoryId !== undefined) data.categoryId = dto.categoryId;
  if (hasMediaInput(dto)) {
    const media = resolveMediaWrite(dto, previousMediaOf(existing));
    const legacy = deriveLegacyMedia(media);
    Object.assign(data, media, {
      featuredImageUrl: legacy.featuredImageUrl,
      videoUrl: legacy.videoUrl,
      galleryUrls: legacy.galleryUrls,
    });
  }
  if (dto.status !== undefined) data.status = dto.status;
  if (dto.publishedAt !== undefined) data.publishedAt = dto.publishedAt;
  if (dto.seoTitleEn !== undefined) data.seoTitleEn = dto.seoTitleEn;
  if (dto.seoTitleBn !== undefined) data.seoTitleBn = dto.seoTitleBn;
  if (dto.seoDescEn !== undefined) data.seoDescEn = dto.seoDescEn;
  if (dto.seoDescBn !== undefined) data.seoDescBn = dto.seoDescBn;
  if (dto.canonicalUrl !== undefined) data.canonicalUrl = dto.canonicalUrl;
  if (
    nextStatus === 'published' &&
    !nextPublishedAt &&
    dto.publishedAt === undefined
  ) {
    data.publishedAt = new Date();
  }
  if (dto.readTime !== undefined) {
    data.readTime =
      dto.readTime ?? readTimeFromContent(dto.contentEn ?? existing.contentEn);
  } else if (
    dto.contentEn !== undefined &&
    dto.contentEn !== existing.contentEn
  ) {
    data.readTime = readTimeFromContent(dto.contentEn);
  }
  const now = new Date();
  const updated = await updateRow(
    tx,
    'BlogPost',
    id,
    data,
    POST_UPDATE_COLUMNS,
    'id AS "id"',
    now,
  );
  if (updated.length === 0) throw notFoundRace('BlogPost');
  if (tagIds !== undefined) {
    await query(tx, 'DELETE FROM "BlogPostTag" WHERE "postId" = $1', [id]);
    await insertTagLinks(tx, id, tagIds, now);
  }
  const post = await blogPostById(tx, id);
  if (!post) throw notFoundRace('BlogPost');
  return {
    post,
    before: {
      slug: existing.slug,
      status: existing.status,
      titleEn: existing.titleEn,
    },
  };
}

/** Soft delete — the slug is freed for reuse (service parity). */
export async function removeBlogPost(
  tx: PlatformTx,
  id: string,
): Promise<{ before: BlogAuditBeforeAfter }> {
  const rows = await query<{
    slug: string;
    status: string;
    titleEn: string;
    deletedAt: unknown;
  }>(
    tx,
    'SELECT slug AS "slug", status AS "status", "titleEn" AS "titleEn", ' +
      '("deletedAt" AT TIME ZONE \'UTC\') AS "deletedAt" ' +
      'FROM "BlogPost" WHERE id = $1 LIMIT 1',
    [id],
  );
  const existing = rows[0];
  if (!existing || existing.deletedAt) {
    throw new NotFoundException('Blog post not found');
  }
  const now = new Date();
  const updated = await query<{ id: string }>(
    tx,
    'UPDATE "BlogPost" SET "deletedAt" = $1::timestamp, ' +
      '"updatedAt" = $2::timestamp WHERE id = $3 RETURNING id AS "id"',
    [wallTime(now), wallTime(now), id],
  );
  if (updated.length === 0) throw notFoundRace('BlogPost');
  return {
    before: {
      slug: existing.slug,
      status: existing.status,
      titleEn: existing.titleEn,
    },
  };
}

// ── categories ──────────────────────────────────────────────────────

async function categoryById(
  tx: PlatformTx,
  id: string,
): Promise<BlogCategoryRow | null> {
  const rows = await query(
    tx,
    `SELECT ${returningList(CATEGORY_SCALARS)} FROM "BlogCategory" ` +
      'WHERE id = $1 LIMIT 1',
    [id],
  );
  return rows.length === 0 ? null : mapBlogCategoryRow(rows[0]);
}

export async function createBlogCategory(
  tx: PlatformTx,
  dto: CreateBlogCategoryDto,
): Promise<BlogCategoryRow> {
  if (dto.parentId) await assertCategoryExists(tx, dto.parentId);
  const slug = dto.slug
    ? dto.slug
    : await uniqueAutoSlug(tx, 'BlogCategory', dto.nameEn, 'category');
  if (dto.slug && (await slugTaken(tx, 'BlogCategory', slug))) {
    throw new ConflictException('A blog category already uses this slug');
  }
  const now = new Date();
  const rows = await query(
    tx,
    'INSERT INTO "BlogCategory" ("id", "nameEn", "nameBn", "descEn", ' +
      '"descBn", "slug", "parentId", "sortOrder", "createdAt", "updatedAt") ' +
      'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamp, ' +
      `$10::timestamp) RETURNING ${returningList(CATEGORY_SCALARS)}`,
    [
      randomUUID(),
      dto.nameEn,
      dto.nameBn,
      dto.descEn ?? null,
      dto.descBn ?? null,
      slug,
      dto.parentId ?? null,
      dto.sortOrder ?? 0,
      wallTime(now),
      wallTime(now),
    ],
  );
  return mapBlogCategoryRow(rows[0]) as BlogCategoryRow;
}

export async function updateBlogCategory(
  tx: PlatformTx,
  id: string,
  dto: UpdateBlogCategoryDto,
): Promise<{ row: BlogCategoryRow; before: BlogAuditBeforeAfter }> {
  const existing = await categoryById(tx, id);
  if (!existing) throw new NotFoundException('Blog category not found');
  if (dto.parentId) {
    if (dto.parentId === id) {
      throw new BadRequestException('A category cannot be its own parent');
    }
    await assertCategoryExists(tx, dto.parentId);
    // Cycle guard: walk up from the new parent (service parity).
    let cursor: string | null = dto.parentId;
    const seen = new Set<string>();
    while (cursor) {
      if (cursor === id) {
        throw new BadRequestException(
          'A category cannot move under one of its own descendants',
        );
      }
      if (seen.has(cursor)) break;
      seen.add(cursor);
      const parent: Array<{ parentId: string | null }> =
        await query<{ parentId: string | null }>(
        tx,
        'SELECT "parentId" AS "parentId" FROM "BlogCategory" ' +
          'WHERE id = $1 LIMIT 1',
        [cursor],
      );
      cursor = parent[0]?.parentId ?? null;
    }
  }
  if (dto.slug !== undefined && dto.slug !== existing.slug) {
    if (await slugTaken(tx, 'BlogCategory', dto.slug)) {
      throw new ConflictException('A blog category already uses this slug');
    }
  }
  const data: Record<string, unknown> = {};
  if (dto.nameEn !== undefined) data.nameEn = dto.nameEn;
  if (dto.nameBn !== undefined) data.nameBn = dto.nameBn;
  if (dto.descEn !== undefined) data.descEn = dto.descEn;
  if (dto.descBn !== undefined) data.descBn = dto.descBn;
  if (dto.slug !== undefined) data.slug = dto.slug;
  if (dto.parentId !== undefined) data.parentId = dto.parentId;
  if (dto.sortOrder !== undefined) data.sortOrder = dto.sortOrder;
  const rows = await updateRow(
    tx,
    'BlogCategory',
    id,
    data,
    CATEGORY_UPDATE_COLUMNS,
    returningList(CATEGORY_SCALARS),
    new Date(),
  );
  if (rows.length === 0) throw notFoundRace('BlogCategory');
  return {
    row: mapBlogCategoryRow(rows[0]) as BlogCategoryRow,
    before: { slug: existing.slug, nameEn: existing.nameEn },
  };
}

/**
 * Hard delete. Children become roots and posts lose the category
 * (both SetNull at the FK) — nothing else is deleted.
 */
export async function deleteBlogCategory(
  tx: PlatformTx,
  id: string,
): Promise<{ before: BlogAuditBeforeAfter }> {
  const existing = await categoryById(tx, id);
  if (!existing) throw new NotFoundException('Blog category not found');
  const rows = await query<{ id: string }>(
    tx,
    'DELETE FROM "BlogCategory" WHERE id = $1 RETURNING id AS "id"',
    [id],
  );
  if (rows.length === 0) throw notFoundRace('BlogCategory');
  return { before: { slug: existing.slug, nameEn: existing.nameEn } };
}

// ── tags ────────────────────────────────────────────────────────────

async function tagById(
  tx: PlatformTx,
  id: string,
): Promise<BlogTagRow | null> {
  const rows = await query(
    tx,
    `SELECT ${returningList(TAG_SCALARS)} FROM "BlogTag" ` +
      'WHERE id = $1 LIMIT 1',
    [id],
  );
  return rows.length === 0 ? null : mapBlogTagRow(rows[0]);
}

export async function createBlogTag(
  tx: PlatformTx,
  dto: CreateBlogTagDto,
): Promise<BlogTagRow> {
  const slug = dto.slug
    ? dto.slug
    : await uniqueAutoSlug(tx, 'BlogTag', dto.nameEn, 'tag');
  if (dto.slug && (await slugTaken(tx, 'BlogTag', slug))) {
    throw new ConflictException('A blog tag already uses this slug');
  }
  const now = new Date();
  const rows = await query(
    tx,
    'INSERT INTO "BlogTag" ("id", "nameEn", "nameBn", "slug", ' +
      '"createdAt", "updatedAt") VALUES ($1, $2, $3, $4, ' +
      `$5::timestamp, $6::timestamp) RETURNING ${returningList(TAG_SCALARS)}`,
    [randomUUID(), dto.nameEn, dto.nameBn, slug, wallTime(now), wallTime(now)],
  );
  return mapBlogTagRow(rows[0]);
}

export async function updateBlogTag(
  tx: PlatformTx,
  id: string,
  dto: UpdateBlogTagDto,
): Promise<{ row: BlogTagRow; before: BlogAuditBeforeAfter }> {
  const existing = await tagById(tx, id);
  if (!existing) throw new NotFoundException('Blog tag not found');
  if (dto.slug !== undefined && dto.slug !== existing.slug) {
    if (await slugTaken(tx, 'BlogTag', dto.slug)) {
      throw new ConflictException('A blog tag already uses this slug');
    }
  }
  const data: Record<string, unknown> = {};
  if (dto.nameEn !== undefined) data.nameEn = dto.nameEn;
  if (dto.nameBn !== undefined) data.nameBn = dto.nameBn;
  if (dto.slug !== undefined) data.slug = dto.slug;
  const rows = await updateRow(
    tx,
    'BlogTag',
    id,
    data,
    TAG_UPDATE_COLUMNS,
    returningList(TAG_SCALARS),
    new Date(),
  );
  if (rows.length === 0) throw notFoundRace('BlogTag');
  return {
    row: mapBlogTagRow(rows[0]),
    before: { slug: existing.slug, nameEn: existing.nameEn },
  };
}

/** Hard delete — post links cascade (BlogPostTag onDelete Cascade). */
export async function deleteBlogTag(
  tx: PlatformTx,
  id: string,
): Promise<{ before: BlogAuditBeforeAfter }> {
  const existing = await tagById(tx, id);
  if (!existing) throw new NotFoundException('Blog tag not found');
  const rows = await query<{ id: string }>(
    tx,
    'DELETE FROM "BlogTag" WHERE id = $1 RETURNING id AS "id"',
    [id],
  );
  if (rows.length === 0) throw notFoundRace('BlogTag');
  return { before: { slug: existing.slug, nameEn: existing.nameEn } };
}
