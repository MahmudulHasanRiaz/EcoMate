import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first read path for platform case studies
 * (case-studies.reads closure, P2-C; follows the leads.reads pilot
 * pattern). Pure functions on a PlatformTx the caller minted via
 * withPlatform — this file opens no pool, holds no flag logic, and
 * never falls back to Prisma on error (flag-off is the rollback;
 * CaseStudiesService wires the dual-path selection).
 * Parameterized pure SQL only ($1 placeholders,
 * Rust/SQLx-shareable); no raw-SQL escape hatch, no bare pool.
 *
 * Shape contract: exact Prisma CaseStudy scalar shape (all columns,
 * camelCase quoted — the platform schema has no @map/@@map, so table
 * and column names are the Prisma names verbatim: "CaseStudy").
 * Reads replaced: publicList (isPublished only), publicBySlug
 * (findUnique by slug — the service still 404s unpublished/missing,
 * indistinguishable), list (findMany + count, title/slug/client
 * insensitive contains), getById (findUnique by id). Writes and the
 * write-adjacent existence reads in update/delete stay on Prisma
 * (pinned).
 *
 * Dates: DateTime columns are timestamp(3) without time zone, wall
 * time = UTC (Prisma's reading). `(col AT TIME ZONE 'UTC')`
 * reproduces that instant as timestamptz on any host/session TZ
 * (leads convention); the mapper normalises to Date objects even if
 * a driver/fake returns UTC text. Json columns (metrics, videos,
 * galleryImages) arrive parsed from pg; the mapper also accepts
 * JSON text so a fake/driver string can never leak into the wire
 * shape Prisma would have parsed.
 *
 * Filter semantics replicate CaseStudiesService.list exactly: q is
 * trimmed, empty = absent, case-insensitive contains over
 * title/slug/client with LIKE wildcards (% _ \) escaped and
 * ESCAPE '\' so a term can never widen the match.
 *
 * Ordering: publicList/list keep Prisma's createdAt DESC, slug ASC
 * verbatim (slug is unique, so the order is already total — no
 * tiebreaker divergence needed). list runs data + count on the SAME
 * tx handle (one read-only tx, consistent snapshot — mirrors the
 * Prisma $transaction array form); the caller owns tx
 * minting/commit.
 */

export interface CaseStudyRow {
  id: string;
  title: string;
  slug: string;
  client: string;
  businessType: string;
  problem: string;
  solution: string;
  outcome: string;
  metrics: unknown;
  featuredImageUrl: string | null;
  videoUrl: string | null;
  websiteUrl: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  isPublished: boolean;
  createdAt: Date;
  updatedAt: Date;
  thumbnailType: string;
  thumbnailUrl: string | null;
  thumbnailVideoUrl: string | null;
  thumbnailAutoplay: boolean;
  videos: unknown;
  galleryImages: unknown;
}

/** CaseStudy scalar columns in Prisma model order. */
const CASE_STUDY_COLUMNS = [
  'id',
  'title',
  'slug',
  'client',
  'businessType',
  'problem',
  'solution',
  'outcome',
  'metrics',
  'featuredImageUrl',
  'videoUrl',
  'websiteUrl',
  'seoTitle',
  'seoDescription',
  'isPublished',
  'thumbnailType',
  'thumbnailUrl',
  'thumbnailVideoUrl',
  'thumbnailAutoplay',
  'videos',
  'galleryImages',
]
  .map((name) => `"${name}"`)
  .concat([
    `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
    `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  ])
  .join(', ');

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

function toJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function mapCaseStudyRow(row: Record<string, unknown>): CaseStudyRow {
  return {
    id: row.id as string,
    title: row.title as string,
    slug: row.slug as string,
    client: row.client as string,
    businessType: row.businessType as string,
    problem: row.problem as string,
    solution: row.solution as string,
    outcome: row.outcome as string,
    metrics: toJson(row.metrics),
    featuredImageUrl: row.featuredImageUrl as string | null,
    videoUrl: row.videoUrl as string | null,
    websiteUrl: row.websiteUrl as string | null,
    seoTitle: row.seoTitle as string | null,
    seoDescription: row.seoDescription as string | null,
    isPublished: row.isPublished as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    thumbnailType: row.thumbnailType as string,
    thumbnailUrl: row.thumbnailUrl as string | null,
    thumbnailVideoUrl: row.thumbnailVideoUrl as string | null,
    thumbnailAutoplay: row.thumbnailAutoplay as boolean,
    videos: toJson(row.videos),
    galleryImages: toJson(row.galleryImages),
  };
}

/** Escape LIKE/ILIKE wildcards so a search term matches literally. */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

const ORDER = 'ORDER BY "createdAt" DESC, slug ASC';

/** Public list: published only, newest first (Prisma order verbatim). */
export async function listPublishedCaseStudies(
  tx: PlatformTx,
): Promise<CaseStudyRow[]> {
  const rows = await tx.query(
    `SELECT ${CASE_STUDY_COLUMNS} FROM "CaseStudy" ` +
      `WHERE "isPublished" = true ${ORDER}`,
  );
  return rows.map(mapCaseStudyRow);
}

/**
 * Single study by slug, published or not, or null. The caller keeps
 * the public rule: unpublished and missing are the same 404.
 */
export async function caseStudyBySlug(
  tx: PlatformTx,
  slug: string,
): Promise<CaseStudyRow | null> {
  const rows = await tx.query(
    `SELECT ${CASE_STUDY_COLUMNS} FROM "CaseStudy" WHERE slug = $1 LIMIT 1`,
    [slug],
  );
  return rows.length > 0 ? mapCaseStudyRow(rows[0]) : null;
}

/**
 * Admin list page + total, both queries on the caller's one tx.
 * page/limit are clamped exactly as CaseStudiesService.list clamps
 * them (page >= 1, limit 1..100, defaults 1/50), so the caller may
 * pass either raw or pre-clamped values.
 */
export async function listCaseStudies(
  tx: PlatformTx,
  query: { page?: number; limit?: number; q?: string },
): Promise<{ data: CaseStudyRow[]; total: number }> {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 50));
  const q = (query.q ?? '').trim();
  const params: unknown[] = [];
  let whereSql = '';
  if (q) {
    params.push(likePattern(q));
    whereSql =
      `WHERE (title ILIKE $1 ESCAPE '\\' OR slug ILIKE $1 ESCAPE '\\' ` +
      `OR client ILIKE $1 ESCAPE '\\') `;
  }

  const rows = await tx.query(
    `SELECT ${CASE_STUDY_COLUMNS} FROM "CaseStudy" ${whereSql}${ORDER} ` +
      `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, (page - 1) * limit],
  );
  // count(*) is bigint; ::text pins the wire type, Number() restores
  // the JS number Prisma's count returns.
  const countRows = await tx.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM "CaseStudy" ${whereSql}`.trimEnd(),
    params,
  );

  return {
    data: rows.map(mapCaseStudyRow),
    total: Number(countRows[0]?.total ?? 0),
  };
}

/** Single study by id, or null (caller throws 404). */
export async function caseStudyById(
  tx: PlatformTx,
  id: string,
): Promise<CaseStudyRow | null> {
  const rows = await tx.query(
    `SELECT ${CASE_STUDY_COLUMNS} FROM "CaseStudy" WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows.length > 0 ? mapCaseStudyRow(rows[0]) : null;
}
