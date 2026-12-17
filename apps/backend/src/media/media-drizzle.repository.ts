import { BadRequestException } from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';
import {
  BUILTIN_CATEGORY_IDS,
  normalizeFolder,
  type MediaCategoryId,
} from './media-folders';

/**
 * Drizzle read path for media (packet8 batch B, dual-path flag-off,
 * hr-leave pattern). Covers ONLY the lowest-risk pure reads:
 * findAll (list + count) and findOne (detail). The service still
 * derives `category` via categoryOfMedia on BOTH paths, and still
 * throws the identical NotFoundException for a missing findOne row.
 * listForOperator/detailForOperator delegate to findAll/findOne, so
 * they ride this same closure; contentForOperator's storage read
 * stays exactly where it was.
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma pinned:
 * - Uploads/ingest (ingestFromUrl/ingestFromMulter/resolveUrlsToMedia/
 *   syncAttachments/syncEntityImages and their dedupe/existence
 *   checks), updateMeta/moveMedia/renameMedia/remove/bulkRemove,
 *   attach/detach/detachAll, folder writes, reprocess/backfill/
 *   recoverStuck/migrateOrphans: writes and/or storage/queue work.
 *   Their internal media findFirst checks stay Prisma too — a write
 *   closure must never split across pools. (rename/move re-read via
 *   detailForOperator AFTER their Prisma write commits, as today;
 *   that trailing read is this closure, no tx is split.)
 * - listFolders/foldersForOperator (folder tree + library totals),
 *   getAttachments (cross-entity name resolution), MediaResolverService
 *   and the media file controller: reads outside this batch's
 *   enumerated list/findOne scope; they stay Prisma until their own
 *   closure.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle
 * query builder: Boss's SQL-first principle (DECISIONS.md,
 * PLAN-v3 §1.5) — $1-placeholder SQL is the shared truth a future
 * Rust/SQLx service reuses verbatim, and it gives exact control
 * over the shape traps here: the tenant_id -> tenantId alias,
 * TIMESTAMP(3) without time zone (pg would otherwise parse in the
 * process time zone; `AT TIME ZONE 'UTC'` reproduces Prisma's
 * wall-time-as-UTC reading on any host TZ), the JSONB
 * derivativeManifest (pg returns the parsed value, as Prisma's Json
 * does; SQL NULL and JSON 'null' both surface as JS null on both
 * paths), and the attachments include. No Decimal column exists on
 * either table (size/width/height are INTEGER), so no money mapping
 * arises. There is no database/schema/media.ts yet, so the row
 * types below are declared here in Prisma model order; they must be
 * checked against that schema file when the integration packet
 * adds it (golden proof, DEC-22).
 *
 * Attachments are a parent-first second query in the same
 * transaction (skill: lists use parent-first + IN/ANY, never a
 * relational deep join), tenant-predicated and grouped in JS in
 * page order. _count.attachments is the fetched attachments length:
 * the include is unfiltered on both paths, so Prisma's _count and
 * its include always agree, and a (corrupt) cross-tenant attachment
 * is hidden from both by RLS there and by the explicit tenant_id
 * predicate here. Attachment order is unspecified in the Prisma
 * include (no orderBy); createdAt ASC, id ASC is a deliberate
 * stabilisation inside that unspecified order, as is the id DESC
 * tiebreaker inside findAll's createdAt-tie order.
 *
 * Filter semantics mirror the Prisma where-builder exactly,
 * including its falsy/unknown-value no-ops (unknown type/attached
 * values filter nothing) and its throw order (folder normalisation
 * before category validation, identical messages). Two deliberate
 * literal-match deviations, both pinned for the golden corpus:
 * search uses ILIKE with escaped % _ \ (skill truth table), and
 * folder/category/mime prefixes use starts_with() instead of
 * Prisma's LIKE-based startsWith, so a folder containing `_`
 * (legal per validateSegment) can no longer wildcard-match a
 * sibling folder the way the Prisma path does today.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation policy
 * on "Media" and "MediaAttachment", migration 0002) AND every
 * query — main, count, attachments, EXISTS — carries an explicit
 * tenant_id = $1 predicate. The tenantId argument must come from
 * requireTenantId() (validated request context), never from
 * request input; the Prisma path already predicates tenantId the
 * same way.
 *
 * Failure contract: errors surface to the caller. There is no
 * silent fallback to Prisma on a Drizzle error — flipping the
 * 'media.reads' closure flag off is the rollback. Selection lives
 * in MediaService via ClosureFlagsService; this repository is
 * flag-agnostic.
 */

/** Media scalars in Prisma model order. */
export interface MediaRow {
  tenantId: string;
  id: string;
  filename: string;
  url: string;
  mimeType: string;
  size: number;
  hash: string | null;
  alt: string | null;
  width: number | null;
  height: number | null;
  sourceUrl: string | null;
  uploadedBy: string | null;
  processingStatus: string;
  processingError: string | null;
  derivativeManifest: unknown;
  blurUrl: string | null;
  folder: string;
  createdAt: Date;
  updatedAt: Date;
}

/** findAll include select: attachments { entityType, entityId }. */
export interface MediaAttachmentSummaryRow {
  entityType: string;
  entityId: string;
}

/** MediaAttachment scalars in Prisma model order (findOne include). */
export interface MediaAttachmentRow {
  tenantId: string;
  id: string;
  mediaId: string;
  entityType: string;
  entityId: string;
  createdAt: Date;
}

/** findAll row: scalars, then include relations in declaration order. */
export type MediaListRow = MediaRow & {
  attachments: MediaAttachmentSummaryRow[];
  _count: { attachments: number };
};

/** findOne row: scalars, then include relations in declaration order. */
export type MediaDetailRow = MediaRow & {
  attachments: MediaAttachmentRow[];
  _count: { attachments: number };
};

/** findAll filter input, as the controller/service pass it through. */
export interface MediaListQuery {
  search?: string;
  type?: string;
  attached?: string;
  folder?: string;
  category?: string;
}

/**
 * Media column list for alias `m`, in Prisma model order, aliased
 * to Prisma field names so the mapped object (and its JSON key
 * order) matches a Prisma row exactly.
 */
const MEDIA_COLUMNS = [
  'm.tenant_id AS "tenantId"',
  'm.id',
  'm.filename',
  'm.url',
  'm."mimeType"',
  'm.size',
  'm.hash',
  'm.alt',
  'm.width',
  'm.height',
  'm."sourceUrl"',
  'm."uploadedBy"',
  'm."processingStatus"',
  'm."processingError"',
  'm."derivativeManifest"',
  'm."blurUrl"',
  'm.folder',
  `(m."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(m."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

/** Map one raw tx.query row to the exact Prisma Media shape. */
export function mapMediaRow(row: Record<string, unknown>): MediaRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    filename: row.filename as string,
    url: row.url as string,
    mimeType: row.mimeType as string,
    size: row.size as number,
    hash: row.hash as string | null,
    alt: row.alt as string | null,
    width: row.width as number | null,
    height: row.height as number | null,
    sourceUrl: row.sourceUrl as string | null,
    uploadedBy: row.uploadedBy as string | null,
    processingStatus: row.processingStatus as string,
    processingError: row.processingError as string | null,
    derivativeManifest: row.derivativeManifest ?? null,
    blurUrl: row.blurUrl as string | null,
    folder: row.folder as string,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Map one raw row to the exact Prisma MediaAttachment shape. */
export function mapMediaAttachmentRow(
  row: Record<string, unknown>,
): MediaAttachmentRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    mediaId: row.mediaId as string,
    entityType: row.entityType as string,
    entityId: row.entityId as string,
    createdAt: toDate(row.createdAt),
  };
}

/**
 * Escape LIKE/ILIKE metacharacters so search text matches literally
 * (skill: mode 'insensitive' = ILIKE + escaped % _ \). Backslash is
 * the escape character (declared via ESCAPE '\' in the query); it is
 * escaped first by the single-pass replace.
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export class MediaDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Paginated media list in one read-only tenant transaction.
   * Mirrors the Prisma findAll exactly: same filters (see header),
   * same include (attachments entityType/entityId select + _count),
   * same { data, meta } shape (page/perPage already clamped by the
   * service, identically on both paths), createdAt desc. The
   * service then attaches `category` on both paths. Data, count
   * and attachments run in one transaction (Prisma runs data+count
   * as two pooled queries; one snapshot can only be more
   * consistent). Filter values are bound parameters only; the
   * WHERE fragments are fixed strings with internally generated
   * placeholder numbers.
   */
  async findAll(
    tenantId: string,
    page: number,
    perPage: number,
    query: MediaListQuery,
  ): Promise<{
    data: MediaListRow[];
    meta: { total: number; page: number; perPage: number; totalPages: number };
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['m.tenant_id = $1'];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };

        if (query.search) {
          where.push(
            `m.filename ILIKE ${bind(`%${escapeLikePattern(query.search)}%`)} ESCAPE '\\'`,
          );
        }
        if (
          query.type === 'image' ||
          query.type === 'video' ||
          query.type === 'audio'
        ) {
          where.push(`starts_with(m."mimeType", ${bind(`${query.type}/`)})`);
        }
        if (query.type === 'other') {
          where.push(
            `NOT (starts_with(m."mimeType", ${bind('image/')}) ` +
              `OR starts_with(m."mimeType", ${bind('video/')}) ` +
              `OR starts_with(m."mimeType", ${bind('audio/')}))`,
          );
        }
        if (query.attached === 'yes' || query.attached === 'no') {
          const exists =
            `EXISTS (SELECT 1 FROM "MediaAttachment" a ` +
            `WHERE a.tenant_id = $1 AND a."mediaId" = m.id)`;
          where.push(query.attached === 'yes' ? exists : `NOT ${exists}`);
        }
        if (query.folder !== undefined) {
          const folder = normalizeFolder(query.folder);
          if (query.search && folder !== '') {
            // Search scopes to the folder subtree; browsing without
            // a search shows the folder's direct contents only.
            where.push(
              `(m.folder = ${bind(folder)} ` +
                `OR starts_with(m.folder, ${bind(`${folder}/`)}))`,
            );
          } else if (!query.search) {
            where.push(`m.folder = ${bind(folder)}`);
          }
          // Root + search needs no folder constraint (root subtree is all).
        }
        if (query.category !== undefined && query.category !== '') {
          const category = query.category as MediaCategoryId;
          if (
            category !== 'products' &&
            category !== 'branding' &&
            category !== 'inbox' &&
            category !== 'general'
          ) {
            throw new BadRequestException(
              'category must be products, branding, inbox or general',
            );
          }
          if (category === 'general') {
            const builtin = [...BUILTIN_CATEGORY_IDS];
            const exact = builtin.map((c) => `m.folder = ${bind(c)}`);
            const subtree = builtin.map(
              (c) => `starts_with(m.folder, ${bind(`${c}/`)})`,
            );
            where.push(
              `NOT ((${exact.join(' OR ')}) OR (${subtree.join(' OR ')}))`,
            );
          } else {
            where.push(
              `(m.folder = ${bind(category)} ` +
                `OR starts_with(m.folder, ${bind(`${category}/`)}))`,
            );
          }
        }
        const whereSql = where.join(' AND ');

        const rows = await tx.query(
          `SELECT ${MEDIA_COLUMNS} FROM "Media" m ` +
            `WHERE ${whereSql} ` +
            `ORDER BY m."createdAt" DESC, m.id DESC ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );

        // count(*) is bigint; ::text pins the wire type and Number()
        // restores the JS number Prisma's count returns (exact to
        // 2^53, far beyond any media count).
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "Media" m ` +
            `WHERE ${whereSql}`,
          params,
        );
        const total = Number(countRows[0]?.total ?? 0);

        const media = rows.map(mapMediaRow);
        const attachmentsByMedia = new Map<
          string,
          MediaAttachmentSummaryRow[]
        >();
        if (media.length > 0) {
          const attachmentRows = await tx.query(
            `SELECT a."mediaId", a."entityType", a."entityId" ` +
              `FROM "MediaAttachment" a ` +
              `WHERE a.tenant_id = $1 AND a."mediaId" = ANY($2::text[]) ` +
              `ORDER BY a."createdAt" ASC, a.id ASC`,
            [tenantId, media.map((row) => row.id)],
          );
          for (const row of attachmentRows) {
            const list = attachmentsByMedia.get(row.mediaId as string) ?? [];
            list.push({
              entityType: row.entityType as string,
              entityId: row.entityId as string,
            });
            attachmentsByMedia.set(row.mediaId as string, list);
          }
        }

        return {
          data: media.map((row) => {
            const attachments = attachmentsByMedia.get(row.id) ?? [];
            return {
              ...row,
              attachments,
              _count: { attachments: attachments.length },
            };
          }),
          meta: {
            total,
            page,
            perPage,
            totalPages: Math.ceil(total / perPage),
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single media row by id within the tenant, with the full
   * attachments include + _count — or null (the service throws the
   * identical 404 and attaches `category`). Wrong-tenant id =
   * null, never an existence leak.
   */
  async findOne(tenantId: string, id: string): Promise<MediaDetailRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${MEDIA_COLUMNS} FROM "Media" m ` +
            `WHERE m.tenant_id = $1 AND m.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;

        const attachmentRows = await tx.query(
          `SELECT a.tenant_id AS "tenantId", a.id, a."mediaId", ` +
            `a."entityType", a."entityId", ` +
            `(a."createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
            `FROM "MediaAttachment" a ` +
            `WHERE a.tenant_id = $1 AND a."mediaId" = $2 ` +
            `ORDER BY a."createdAt" ASC, a.id ASC`,
          [tenantId, id],
        );
        const attachments = attachmentRows.map(mapMediaAttachmentRow);

        return {
          ...mapMediaRow(rows[0]),
          attachments,
          _count: { attachments: attachments.length },
        };
      },
      READ_OPTIONS,
    );
  }
}
