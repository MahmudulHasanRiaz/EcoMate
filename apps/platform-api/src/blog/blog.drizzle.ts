import type { PlatformTx } from '../database';
import { BLOG_POST_STATUSES } from './blog.constants';

/**
 * Drizzle/SQL-first read path for the platform blog (blog.reads
 * closure, P2-C; follows the leads.reads pilot pattern). Pure
 * functions on a PlatformTx the caller minted via withPlatform —
 * this file opens no pool, holds no flag logic, and never falls
 * back to Prisma on error (flag-off is the rollback; BlogService
 * wires the dual-path selection). Parameterized pure SQL only
 * ($1 placeholders, Rust/SQLx-shareable); no raw-SQL escape hatch,
 * no bare pool.
 *
 * Shape contract: exact Prisma shapes of the reads replaced —
 * post reads carry postInclude() (category full row or null, tags
 * as BlogPostTag links with the tag row included, ordered by tag
 * nameEn), publicCategories carries its select subset + visible
 * postCount, listCategories/listTags carry the full row +
 * _count.posts. BlogService.toPostWire and the category-tree
 * builder consume these unchanged. Writes and every
 * write-adjacent read (category/tag/slug existence, unique-slug
 * probes, update/remove existence, create/update re-reads) stay
 * on Prisma (pinned).
 *
 * Visibility parity (public reads): live (deletedAt IS NULL) AND
 * effectively published — status 'published', or 'scheduled' with
 * publishedAt <= now (on-read publish check, stored status never
 * changes). The cutoff is bound as ISO text with the Z stripped,
 * so the comparison is wall-time to wall-time against the
 * timestamp(3) column regardless of session TimeZone (leads
 * convention; binding a Date would send timestamptz and let the
 * session TZ shift it).
 *
 * Dates: DateTime columns are timestamp(3) without time zone,
 * wall time = UTC (Prisma's reading). `(col AT TIME ZONE 'UTC')`
 * reproduces that instant as timestamptz on any host/session TZ;
 * the mapper normalises to Date objects even if a driver/fake
 * returns UTC text. Json columns (videos, galleryImages) arrive
 * parsed from pg; the mapper also accepts JSON text. galleryUrls
 * is text[] — pg returns a JS array, passed through as-is.
 *
 * Filter semantics replicate BlogService exactly: admin status
 * outside the allowlist is IGNORED; deleted posts hidden unless
 * includeDeleted === 'true'; search trimmed, empty = absent,
 * case-insensitive contains with LIKE wildcards (% _ \) escaped
 * and ESCAPE '\'. Category/tag slug filters and the admin tagId
 * filter are EXISTS predicates (Prisma relation filters).
 *
 * Deliberate divergences (ordering only where Prisma left it
 * unspecified): id tiebreakers appended to public list
 * (publishedAt DESC NULLS LAST, createdAt DESC, id DESC), admin
 * list (updatedAt DESC, id DESC), categories (sortOrder, nameEn,
 * id), tags (nameEn, id), and per-post tags (tag nameEn, tag id).
 * List data + count + tag links run on the SAME tx handle (one
 * read-only snapshot — mirrors the Prisma $transaction array
 * form); the caller owns tx minting/commit.
 */

export interface BlogCategoryRow {
  id: string;
  nameEn: string;
  nameBn: string;
  descEn: string | null;
  descBn: string | null;
  slug: string;
  parentId: string | null;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface BlogTagRow {
  id: string;
  nameEn: string;
  nameBn: string;
  slug: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface BlogPostTagLink {
  id: string;
  postId: string;
  tagId: string;
  createdAt: Date;
  tag: BlogTagRow;
}

/** BlogPost scalars + postInclude() relations, Prisma key order. */
export interface BlogPostDetailRow {
  id: string;
  titleEn: string;
  titleBn: string;
  slug: string;
  excerptEn: string | null;
  excerptBn: string | null;
  contentEn: string;
  contentBn: string;
  author: string;
  categoryId: string | null;
  featuredImageUrl: string | null;
  videoUrl: string | null;
  galleryUrls: string[];
  thumbnailType: string;
  thumbnailUrl: string | null;
  thumbnailVideoUrl: string | null;
  thumbnailAutoplay: boolean;
  videos: unknown;
  galleryImages: unknown;
  readTime: number | null;
  status: string;
  publishedAt: Date | null;
  seoTitleEn: string | null;
  seoTitleBn: string | null;
  seoDescEn: string | null;
  seoDescBn: string | null;
  canonicalUrl: string | null;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  category: BlogCategoryRow | null;
  tags: BlogPostTagLink[];
}

export interface PublicBlogCategoryRow {
  id: string;
  nameEn: string;
  nameBn: string;
  slug: string;
  parentId: string | null;
  sortOrder: number;
  postCount: number;
}

const POST_SCALARS = [
  'id',
  'titleEn',
  'titleBn',
  'slug',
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
  'deletedAt',
  'createdAt',
  'updatedAt',
] as const;

const POST_DATE_COLUMNS = new Set([
  'publishedAt',
  'deletedAt',
  'createdAt',
  'updatedAt',
]);

export const CATEGORY_SCALARS = [
  'id',
  'nameEn',
  'nameBn',
  'descEn',
  'descBn',
  'slug',
  'parentId',
  'sortOrder',
  'createdAt',
  'updatedAt',
] as const;

export const TAG_SCALARS = [
  'id',
  'nameEn',
  'nameBn',
  'slug',
  'createdAt',
  'updatedAt',
] as const;

/** `p."col"` / date-normalised select list for the post alias `p`. */
const POST_COLUMNS = POST_SCALARS.map((name) =>
  POST_DATE_COLUMNS.has(name)
    ? `(p."${name}" AT TIME ZONE 'UTC') AS "${name}"`
    : `p."${name}"`,
).join(', ');

/** Category columns aliased cat_* so they never clash with post keys. */
const CATEGORY_JOIN_COLUMNS = CATEGORY_SCALARS.map((name) =>
  name === 'createdAt' || name === 'updatedAt'
    ? `(c."${name}" AT TIME ZONE 'UTC') AS "cat_${name}"`
    : `c."${name}" AS "cat_${name}"`,
).join(', ');

const POST_FROM =
  'FROM "BlogPost" p LEFT JOIN "BlogCategory" c ON c.id = p."categoryId"';

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  // Naive UTC text (no offset) must be read as UTC, not host-local;
  // offset-bearing timestamptz text parses correctly as-is.
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

function toJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Escape LIKE/ILIKE wildcards so a search term matches literally. */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

function mapCategory(
  row: Record<string, unknown>,
  prefix: string,
): BlogCategoryRow | null {
  if (row[`${prefix}id`] === null || row[`${prefix}id`] === undefined) {
    return null;
  }
  return {
    id: row[`${prefix}id`] as string,
    nameEn: row[`${prefix}nameEn`] as string,
    nameBn: row[`${prefix}nameBn`] as string,
    descEn: row[`${prefix}descEn`] as string | null,
    descBn: row[`${prefix}descBn`] as string | null,
    slug: row[`${prefix}slug`] as string,
    parentId: row[`${prefix}parentId`] as string | null,
    sortOrder: row[`${prefix}sortOrder`] as number,
    createdAt: toDate(row[`${prefix}createdAt`]),
    updatedAt: toDate(row[`${prefix}updatedAt`]),
  };
}

/**
 * Map a RETURNING / plain-select category row (unprefixed keys) to
 * the Prisma shape. Exported for blog.writes.drizzle.ts; null only
 * when the row carries no id (join miss).
 */
export function mapBlogCategoryRow(
  row: Record<string, unknown>,
): BlogCategoryRow | null {
  return mapCategory(row, '');
}

/** Map a RETURNING / plain-select tag row to the Prisma shape. */
export function mapBlogTagRow(row: Record<string, unknown>): BlogTagRow {
  return {
    id: row.id as string,
    nameEn: row.nameEn as string,
    nameBn: row.nameBn as string,
    slug: row.slug as string,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

function mapPostRow(
  row: Record<string, unknown>,
): Omit<BlogPostDetailRow, 'tags'> {
  return {
    id: row.id as string,
    titleEn: row.titleEn as string,
    titleBn: row.titleBn as string,
    slug: row.slug as string,
    excerptEn: row.excerptEn as string | null,
    excerptBn: row.excerptBn as string | null,
    contentEn: row.contentEn as string,
    contentBn: row.contentBn as string,
    author: row.author as string,
    categoryId: row.categoryId as string | null,
    featuredImageUrl: row.featuredImageUrl as string | null,
    videoUrl: row.videoUrl as string | null,
    galleryUrls: (row.galleryUrls as string[] | null) ?? [],
    thumbnailType: row.thumbnailType as string,
    thumbnailUrl: row.thumbnailUrl as string | null,
    thumbnailVideoUrl: row.thumbnailVideoUrl as string | null,
    thumbnailAutoplay: row.thumbnailAutoplay as boolean,
    videos: toJson(row.videos),
    galleryImages: toJson(row.galleryImages),
    readTime: row.readTime as number | null,
    status: row.status as string,
    publishedAt: toDateOrNull(row.publishedAt),
    seoTitleEn: row.seoTitleEn as string | null,
    seoTitleBn: row.seoTitleBn as string | null,
    seoDescEn: row.seoDescEn as string | null,
    seoDescBn: row.seoDescBn as string | null,
    canonicalUrl: row.canonicalUrl as string | null,
    deletedAt: toDateOrNull(row.deletedAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    category: mapCategory(row, 'cat_'),
  };
}

/**
 * Attach tag links to a page of posts: one query for all post ids
 * (never N+1), ordered by tag nameEn per post (Prisma's
 * orderBy { tag: { nameEn: 'asc' } }, id tiebreak added).
 */
async function attachTags(
  tx: PlatformTx,
  posts: Array<Omit<BlogPostDetailRow, 'tags'>>,
): Promise<BlogPostDetailRow[]> {
  if (posts.length === 0) return [];
  const ids = posts.map((post) => post.id);
  const placeholders = ids.map((_, i) => `$${i + 1}`).join(', ');
  const tagColumns = TAG_SCALARS.map((name) =>
    name === 'createdAt' || name === 'updatedAt'
      ? `(t."${name}" AT TIME ZONE 'UTC') AS "tag_${name}"`
      : `t."${name}" AS "tag_${name}"`,
  ).join(', ');
  const links = await tx.query(
    `SELECT pt.id AS "link_id", pt."postId" AS "link_postId", ` +
      `pt."tagId" AS "link_tagId", ` +
      `(pt."createdAt" AT TIME ZONE 'UTC') AS "link_createdAt", ` +
      `${tagColumns} ` +
      `FROM "BlogPostTag" pt JOIN "BlogTag" t ON t.id = pt."tagId" ` +
      `WHERE pt."postId" IN (${placeholders}) ` +
      `ORDER BY t."nameEn" ASC, t.id ASC`,
    ids,
  );
  const byPost = new Map<string, BlogPostTagLink[]>();
  for (const link of links) {
    const entry: BlogPostTagLink = {
      id: link.link_id as string,
      postId: link.link_postId as string,
      tagId: link.link_tagId as string,
      createdAt: toDate(link.link_createdAt),
      tag: {
        id: link.tag_id as string,
        nameEn: link.tag_nameEn as string,
        nameBn: link.tag_nameBn as string,
        slug: link.tag_slug as string,
        createdAt: toDate(link.tag_createdAt),
        updatedAt: toDate(link.tag_updatedAt),
      },
    };
    const list = byPost.get(entry.postId) ?? [];
    list.push(entry);
    byPost.set(entry.postId, list);
  }
  return posts.map((post) => ({ ...post, tags: byPost.get(post.id) ?? [] }));
}

/** Wall-time text for timestamp(3) comparisons (see header). */
function wallTime(now: Date): string {
  return now.toISOString().replace('Z', '');
}

/**
 * Public visibility predicate over alias `p`, binding the cutoff
 * through `bind` so callers control param numbering.
 */
function visibilitySql(bind: (value: unknown) => string, now: Date): string {
  const cutoff = bind(wallTime(now));
  return (
    `p."deletedAt" IS NULL AND (p.status = 'published' OR ` +
    `(p.status = 'scheduled' AND p."publishedAt" <= ${cutoff}))`
  );
}

export interface PublicBlogListQuery {
  page?: number;
  limit?: number;
  category?: string;
  tag?: string;
  search?: string;
  /** Visibility cutoff; defaults to call time (service's new Date()). */
  now?: Date;
}

/** Public archive page + total, one tx (data, count, tag links). */
export async function listPublicBlogPosts(
  tx: PlatformTx,
  query: PublicBlogListQuery,
): Promise<{ data: BlogPostDetailRow[]; total: number }> {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
  const params: unknown[] = [];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  const where: string[] = [visibilitySql(bind, query.now ?? new Date())];
  if (query.category) {
    where.push(
      `EXISTS (SELECT 1 FROM "BlogCategory" fc ` +
        `WHERE fc.id = p."categoryId" AND fc.slug = ${bind(query.category)})`,
    );
  }
  if (query.tag) {
    where.push(
      `EXISTS (SELECT 1 FROM "BlogPostTag" ft ` +
        `JOIN "BlogTag" tg ON tg.id = ft."tagId" ` +
        `WHERE ft."postId" = p.id AND tg.slug = ${bind(query.tag)})`,
    );
  }
  const search = query.search?.trim();
  if (search) {
    const pattern = bind(likePattern(search));
    where.push(
      `(p."titleEn" ILIKE ${pattern} ESCAPE '\\' OR ` +
        `p."titleBn" ILIKE ${pattern} ESCAPE '\\' OR ` +
        `p."excerptEn" ILIKE ${pattern} ESCAPE '\\' OR ` +
        `p."excerptBn" ILIKE ${pattern} ESCAPE '\\')`,
    );
  }
  const whereSql = `WHERE ${where.join(' AND ')} `;

  const rows = await tx.query(
    `SELECT ${POST_COLUMNS}, ${CATEGORY_JOIN_COLUMNS} ${POST_FROM} ` +
      `${whereSql}` +
      `ORDER BY p."publishedAt" DESC NULLS LAST, p."createdAt" DESC, p.id DESC ` +
      `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, (page - 1) * limit],
  );
  const countRows = await tx.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM "BlogPost" p ${whereSql}`.trimEnd(),
    params,
  );
  const data = await attachTags(tx, rows.map(mapPostRow));
  return { data, total: Number(countRows[0]?.total ?? 0) };
}

/** Public detail by slug: visible only, or null (caller 404s). */
export async function publicBlogPostBySlug(
  tx: PlatformTx,
  slug: string,
  now: Date = new Date(),
): Promise<BlogPostDetailRow | null> {
  const params: unknown[] = [];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  const slugParam = bind(slug);
  const visible = visibilitySql(bind, now);
  const rows = await tx.query(
    `SELECT ${POST_COLUMNS}, ${CATEGORY_JOIN_COLUMNS} ${POST_FROM} ` +
      `WHERE p.slug = ${slugParam} AND ${visible} LIMIT 1`,
    params,
  );
  if (rows.length === 0) return null;
  const [post] = await attachTags(tx, [mapPostRow(rows[0])]);
  return post;
}

/**
 * Public filter chips: categories with at least one visible post,
 * with the visible-post count each (Prisma select + _count shape,
 * flattened to the service's wire rows).
 */
export async function listPublicBlogCategories(
  tx: PlatformTx,
  now: Date = new Date(),
): Promise<PublicBlogCategoryRow[]> {
  const cutoff = wallTime(now);
  const visible =
    `p."deletedAt" IS NULL AND (p.status = 'published' OR ` +
    `(p.status = 'scheduled' AND p."publishedAt" <= $1))`;
  const rows = await tx.query(
    `SELECT c.id, c."nameEn", c."nameBn", c.slug, c."parentId", ` +
      `c."sortOrder", ` +
      `(SELECT count(*)::text FROM "BlogPost" p ` +
      `WHERE p."categoryId" = c.id AND ${visible}) AS "postCount" ` +
      `FROM "BlogCategory" c ` +
      `WHERE EXISTS (SELECT 1 FROM "BlogPost" p ` +
      `WHERE p."categoryId" = c.id AND ${visible}) ` +
      `ORDER BY c."sortOrder" ASC, c."nameEn" ASC, c.id ASC`,
    [cutoff],
  );
  return rows.map((row) => ({
    id: row.id as string,
    nameEn: row.nameEn as string,
    nameBn: row.nameBn as string,
    slug: row.slug as string,
    parentId: row.parentId as string | null,
    sortOrder: row.sortOrder as number,
    postCount: Number(row.postCount ?? 0),
  }));
}

export interface AdminBlogListQuery {
  page?: number;
  limit?: number;
  status?: string;
  search?: string;
  categoryId?: string;
  tagId?: string;
  /** Service parity: only the string 'true' includes deleted. */
  includeDeleted?: string;
}

/** Admin post page + total, one tx (data, count, tag links). */
export async function listBlogPosts(
  tx: PlatformTx,
  query: AdminBlogListQuery,
): Promise<{ data: BlogPostDetailRow[]; total: number }> {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 50));
  const params: unknown[] = [];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  const where: string[] = [];
  if (query.includeDeleted !== 'true') {
    where.push('p."deletedAt" IS NULL');
  }
  if (
    query.status &&
    (BLOG_POST_STATUSES as readonly string[]).includes(query.status)
  ) {
    where.push(`p.status = ${bind(query.status)}`);
  }
  if (query.categoryId) {
    where.push(`p."categoryId" = ${bind(query.categoryId)}`);
  }
  if (query.tagId) {
    where.push(
      `EXISTS (SELECT 1 FROM "BlogPostTag" ft ` +
        `WHERE ft."postId" = p.id AND ft."tagId" = ${bind(query.tagId)})`,
    );
  }
  const search = query.search?.trim();
  if (search) {
    const pattern = bind(likePattern(search));
    where.push(
      `(p."titleEn" ILIKE ${pattern} ESCAPE '\\' OR ` +
        `p."titleBn" ILIKE ${pattern} ESCAPE '\\' OR ` +
        `p.slug ILIKE ${pattern} ESCAPE '\\')`,
    );
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')} ` : '';

  const rows = await tx.query(
    `SELECT ${POST_COLUMNS}, ${CATEGORY_JOIN_COLUMNS} ${POST_FROM} ` +
      `${whereSql}` +
      `ORDER BY p."updatedAt" DESC, p.id DESC ` +
      `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, (page - 1) * limit],
  );
  const countRows = await tx.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM "BlogPost" p ${whereSql}`.trimEnd(),
    params,
  );
  const data = await attachTags(tx, rows.map(mapPostRow));
  return { data, total: Number(countRows[0]?.total ?? 0) };
}

/** Admin single post (includes soft-deleted), or null (caller 404s). */
export async function blogPostById(
  tx: PlatformTx,
  id: string,
): Promise<BlogPostDetailRow | null> {
  const rows = await tx.query(
    `SELECT ${POST_COLUMNS}, ${CATEGORY_JOIN_COLUMNS} ${POST_FROM} ` +
      `WHERE p.id = $1 LIMIT 1`,
    [id],
  );
  if (rows.length === 0) return null;
  const [post] = await attachTags(tx, [mapPostRow(rows[0])]);
  return post;
}

/**
 * Full category rows + live-post _count (tree building stays in
 * the service, consuming the Prisma include shape unchanged).
 */
export async function listBlogCategories(
  tx: PlatformTx,
): Promise<Array<BlogCategoryRow & { _count: { posts: number } }>> {
  const columns = CATEGORY_SCALARS.map((name) =>
    name === 'createdAt' || name === 'updatedAt'
      ? `(c."${name}" AT TIME ZONE 'UTC') AS "${name}"`
      : `c."${name}"`,
  ).join(', ');
  const rows = await tx.query(
    `SELECT ${columns}, ` +
      `(SELECT count(*)::text FROM "BlogPost" p ` +
      `WHERE p."categoryId" = c.id AND p."deletedAt" IS NULL) AS "postCount" ` +
      `FROM "BlogCategory" c ` +
      `ORDER BY c."sortOrder" ASC, c."nameEn" ASC, c.id ASC`,
  );
  return rows.map((row) => ({
    ...(mapCategory(row, '') as BlogCategoryRow),
    _count: { posts: Number(row.postCount ?? 0) },
  }));
}

/** Full tag rows + live-post _count (Prisma include shape). */
export async function listBlogTags(
  tx: PlatformTx,
): Promise<Array<BlogTagRow & { _count: { posts: number } }>> {
  const columns = TAG_SCALARS.map((name) =>
    name === 'createdAt' || name === 'updatedAt'
      ? `(t."${name}" AT TIME ZONE 'UTC') AS "${name}"`
      : `t."${name}"`,
  ).join(', ');
  const rows = await tx.query(
    `SELECT ${columns}, ` +
      `(SELECT count(*)::text FROM "BlogPostTag" pt ` +
      `JOIN "BlogPost" p ON p.id = pt."postId" ` +
      `WHERE pt."tagId" = t.id AND p."deletedAt" IS NULL) AS "postCount" ` +
      `FROM "BlogTag" t ORDER BY t."nameEn" ASC, t.id ASC`,
  );
  return rows.map((row) => ({
    id: row.id as string,
    nameEn: row.nameEn as string,
    nameBn: row.nameBn as string,
    slug: row.slug as string,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    _count: { posts: Number(row.postCount ?? 0) },
  }));
}
