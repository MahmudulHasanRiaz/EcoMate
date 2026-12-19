import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';
import {
  BUILTIN_CATEGORY_IDS,
  normalizeFolder,
  type MediaCategoryId,
} from './media-folders';

/**
 * Drizzle read path for media (packet8 batch B, dual-path flag-off,
 * hr-leave pattern; packet11-D expansion). Covers the pure reads:
 * findAll (list + count), findOne (detail), getAttachments
 * (media + attachments + product/combo/category/variant name
 * resolution), listFolders rows (MediaFolder paths + Media
 * folders; tree shaping stays in the service),
 * foldersForOperator media stats rows (mimeType/size; totals
 * stay in the service) and resolveDerivatives (the
 * MediaResolverService url -> derivativeManifest/blurUrl/
 * updatedAt lookup behind product/category/cms derivative
 * enrichment). The service still
 * derives `category` via categoryOfMedia on BOTH paths, and still
 * throws the identical NotFoundException for a missing findOne row.
 * listForOperator/detailForOperator delegate to findAll/findOne, so
 * they ride this same closure; contentForOperator's storage read
 * stays exactly where it was.
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma pinned:
 * - Uploads/ingest DB legs + syncAttachments: packet29-E
 *   'media.ingest-sync' (media-ingest-sync-drizzle.repository.ts).
 *   renameMedia/remove/bulkRemove (storage/queue),
 *   reprocess/backfill/recoverStuck/migrateOrphans: storage/
 *   queue work, PINNED to Prisma. Metadata CRUD writes
 *   (updateMeta/attach/detach/detachAll/folder writes/moveMedia)
 *   are the packet17-F 'media.writes' closure below.
 *   Their internal media findFirst checks stay Prisma too — a write
 *   closure must never split across pools. (rename/move re-read via
 *   detailForOperator AFTER their Prisma write commits, as today;
 *   that trailing read is this closure, no tx is split.)
 * - The media file controller (storage/signature delivery, no DB
 *   read) and every media-queue read (recover/backfill batch
 *   scans feed enqueue closures; processor reads feed derivative
 *   writes): stay Prisma. migrateOrphans' entity/systemSetting
 *   scans feed writes and stay Prisma; no secret-bearing
 *   SystemSetting row is read here.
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

/** getAttachments bundle: shaping to details stays in the service. */
export interface MediaAttachmentsBundle {
  attachments: MediaAttachmentRow[];
  products: { id: string; name: string; slug: string }[];
  combos: { id: string; name: string }[];
  categories: { id: string; name: string }[];
  variants: { id: string; sku: string; product: { name: string } | null }[];
}

/** resolveDerivatives row (MediaResolverService select). */
export interface MediaDerivativeRow {
  url: string;
  derivativeManifest: unknown;
  blurUrl: string | null;
  updatedAt: Date;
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

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

type TxQuery = {
  query: (
    sql: string,
    params?: unknown[],
  ) => Promise<Record<string, unknown>[]>;
};

/** MediaAttachment scalars, unprefixed (plain SELECT) + a-prefixed. */
const ATTACHMENT_COLUMNS = [
  'tenant_id AS "tenantId"',
  'id',
  '"mediaId"',
  '"entityType"',
  '"entityId"',
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
].join(', ');

const ATTACHMENT_RETURNING = [
  'a.tenant_id AS "tenantId"',
  'a.id',
  'a."mediaId"',
  'a."entityType"',
  'a."entityId"',
  `(a."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
].join(', ');

/** Prisma-shaped coded error (P2002/P2003/P2025 parity). */
function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** pg 23505->P2002, 23503->P2003; anything else rethrows raw. */
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') {
    throw codedError('P2002', 'Unique constraint failed (media)', err);
  }
  if (code === '23503') {
    throw codedError('P2003', 'Foreign key constraint failed (media)', err);
  }
  throw err;
}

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

  /**
   * getAttachments reads in one read-only tenant transaction:
   * media existence + full attachments, then name resolution for
   * product/combo/category/variant attachment targets (only the
   * non-empty id sets, exactly as the Prisma Promise.all skips
   * empty ones). Null when the media row is absent in this
   * tenant (service throws the identical 404). The Prisma entity
   * queries carry no tenant predicate (RLS only); every query
   * here adds tenant_id = $1, and the variant -> product join is
   * tenant-predicated so a corrupt cross-tenant product reads as
   * product: null on both paths. Attachment order stabilised
   * (createdAt, id) inside Prisma's unspecified include order;
   * entity rows are consumed via id maps in the service, so
   * their order is unobservable — id ASC pins it anyway.
   */
  async getAttachments(
    tenantId: string,
    id: string,
  ): Promise<MediaAttachmentsBundle | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const mediaRows = await tx.query(
          'SELECT m.id FROM "Media" m ' +
            'WHERE m.tenant_id = $1 AND m.id = $2 LIMIT 1',
          [tenantId, id],
        );
        if (mediaRows.length === 0) return null;

        const attachmentRows = await tx.query(
          'SELECT a.tenant_id AS "tenantId", a.id, a."mediaId", ' +
            'a."entityType", a."entityId", ' +
            '(a."createdAt" AT TIME ZONE \'UTC\') AS "createdAt" ' +
            'FROM "MediaAttachment" a ' +
            'WHERE a.tenant_id = $1 AND a."mediaId" = $2 ' +
            'ORDER BY a."createdAt" ASC, a.id ASC',
          [tenantId, id],
        );
        const attachments = attachmentRows.map(mapMediaAttachmentRow);
        const idsOf = (type: string): string[] =>
          attachments
            .filter((a) => a.entityType === type)
            .map((a) => a.entityId);

        const productIds = idsOf('product');
        const comboIds = idsOf('combo');
        const categoryIds = idsOf('category');
        const variantIds = idsOf('variant');

        const products = productIds.length
          ? (
              await tx.query(
                'SELECT p.id, p.name, p.slug FROM "Product" p ' +
                  'WHERE p.tenant_id = $1 AND p.id = ANY($2::text[]) ' +
                  'ORDER BY p.id ASC',
                [tenantId, productIds],
              )
            ).map((r) => ({
              id: r.id as string,
              name: r.name as string,
              slug: r.slug as string,
            }))
          : [];
        const combos = comboIds.length
          ? (
              await tx.query(
                'SELECT c.id, c.name FROM "Combo" c ' +
                  'WHERE c.tenant_id = $1 AND c.id = ANY($2::text[]) ' +
                  'ORDER BY c.id ASC',
                [tenantId, comboIds],
              )
            ).map((r) => ({ id: r.id as string, name: r.name as string }))
          : [];
        const categories = categoryIds.length
          ? (
              await tx.query(
                'SELECT c.id, c.name FROM "Category" c ' +
                  'WHERE c.tenant_id = $1 AND c.id = ANY($2::text[]) ' +
                  'ORDER BY c.id ASC',
                [tenantId, categoryIds],
              )
            ).map((r) => ({ id: r.id as string, name: r.name as string }))
          : [];
        const variants = variantIds.length
          ? (
              await tx.query(
                'SELECT v.id, v.sku, p.name AS "productName" ' +
                  'FROM "ProductVariant" v ' +
                  'LEFT JOIN "Product" p ON p.id = v."productId" ' +
                  'AND p.tenant_id = $1 ' +
                  'WHERE v.tenant_id = $1 AND v.id = ANY($2::text[]) ' +
                  'ORDER BY v.id ASC',
                [tenantId, variantIds],
              )
            ).map((r) => ({
              id: r.id as string,
              sku: r.sku as string,
              product:
                r.productName == null
                  ? null
                  : { name: r.productName as string },
            }))
          : [];

        return { attachments, products, combos, categories, variants };
      },
      READ_OPTIONS,
    );
  }

  /**
   * listFolders source rows: explicit MediaFolder paths + one
   * grouped row per distinct Media folder with its file count
   * (audit round2-B; was one row per Media file). Tree/count
   * shaping stays in the service, shared by both paths. Row
   * order is unobservable (paths go into a Set, counts sum).
   */
  async listFolderRows(
    tenantId: string,
  ): Promise<{
    folderPaths: string[];
    folderCounts: { folder: string; count: number }[];
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const folderRows = await tx.query(
          'SELECT f.path FROM "MediaFolder" f WHERE f.tenant_id = $1',
          [tenantId],
        );
        const mediaRows = await tx.query(
          'SELECT m.folder, COUNT(*)::int AS count FROM "Media" m ' +
            'WHERE m.tenant_id = $1 GROUP BY m.folder',
          [tenantId],
        );
        return {
          folderPaths: folderRows.map((r) => r.path as string),
          folderCounts: mediaRows.map((r) => ({
            folder: r.folder as string,
            count: r.count as number,
          })),
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * foldersForOperator library totals: one grouped row per
   * distinct mimeType with file count + byte sum (audit
   * round2-B; was mimeType + size for every media row).
   * byKind/totalBytes shaping stays in the service. size is
   * INTEGER; SUM widens to bigint, cast back — a tenant library
   * past 2^53 bytes is not a real case.
   */
  async operatorMediaStats(
    tenantId: string,
  ): Promise<{ mimeType: string; files: number; bytes: number }[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT m."mimeType", COUNT(*)::int AS files, ' +
            'COALESCE(SUM(m.size), 0)::bigint AS bytes FROM "Media" m ' +
            'WHERE m.tenant_id = $1 GROUP BY m."mimeType"',
          [tenantId],
        );
        return rows.map((r) => ({
          mimeType: r.mimeType as string,
          files: r.files as number,
          bytes: Number(r.bytes),
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * MediaResolverService.resolve lookup: derivative manifest /
   * blur / updatedAt by exact url set. The Prisma query carries
   * no tenant predicate (RLS only, and only when a tenant
   * context exists); here tenant_id = $1 is explicit and the
   * caller only selects this path with a validated tenant.
   * Duplicate urls (corrupt/legacy) resolve last-wins in the
   * service map on both paths; id ASC pins which row is last
   * inside Prisma's unspecified order.
   */
  async resolveDerivatives(
    tenantId: string,
    urls: string[],
  ): Promise<MediaDerivativeRow[]> {
    if (urls.length === 0) return [];
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT m.url, m."derivativeManifest", m."blurUrl", ' +
            '(m."updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt" ' +
            'FROM "Media" m ' +
            'WHERE m.tenant_id = $1 AND m.url = ANY($2::text[]) ' +
            'ORDER BY m.id ASC',
          [tenantId, urls],
        );
        return rows.map((r) => ({
          url: r.url as string,
          derivativeManifest: r.derivativeManifest ?? null,
          blurUrl: r.blurUrl as string | null,
          updatedAt: toDate(r.updatedAt),
        }));
      },
      READ_OPTIONS,
    );
  }

  // ── Writes (packet17-F, 'media.writes') ────────────────────────
  // METADATA CRUD ONLY: updateMeta, attach/detach/detachAll,
  // createFolder/renameFolder/deleteFolder, moveMedia (logical
  // folder column). Each ONE read-write withTenant tx folding
  // the Prisma path's findFirst checks in (designations.writes
  // pattern); messages/shapes unchanged. File/storage/queue
  // side-effect closures stay PINNED to Prisma: remove/
  // bulkRemove/renameMedia (storage delete/rename + derivative
  // queue), ingest*/resolveUrlsToMedia/sync*/migrateOrphans/
  // backfill*/reprocess*/recoverStuck.
  //
  // Media/MediaFolder updatedAt is @default(now()), NOT
  // @updatedAt: Prisma updates do not bump it, so neither do
  // these (derivative cache-busting reads updatedAt — bumping
  // would change behaviour). Folder rename is atomic in one tx
  // where Prisma ran sequential updateMany/upsert/delete legs
  // (partial rename on failure); outcomes on success identical,
  // failure now rolls back instead of half-renaming — no file
  // URL ever changes either way. Prefix matches use
  // starts_with() (literal) instead of Prisma's LIKE-based
  // startsWith, as in the read path: a folder containing `_`
  // can no longer wildcard-match a sibling.
  // Races carry Prisma codes (23505->P2002, 23503->P2003,
  // RETURNING 0 rows->P2025).

  private async assertMediaTx(
    tx: TxQuery,
    tenantId: string,
    id: string,
  ): Promise<void> {
    const rows = await tx.query(
      `SELECT m.id FROM "Media" m ` +
        `WHERE m.tenant_id = $1 AND m.id = $2 LIMIT 1`,
      [tenantId, id],
    );
    if (rows.length === 0) throw new NotFoundException('Media not found');
  }

  async updateMeta(
    tenantId: string,
    id: string,
    alt: string | undefined,
  ): Promise<MediaRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT m.alt FROM "Media" m ` +
            `WHERE m.tenant_id = $1 AND m.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw new NotFoundException('Media not found');
        }
        const rows = await tx.query(
          `UPDATE "Media" AS m SET alt = $3 ` +
            `WHERE m.tenant_id = $1 AND m.id = $2 ` +
            `RETURNING ${MEDIA_COLUMNS}`,
          [tenantId, id, alt ?? (current[0].alt as string | null)],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (Media)');
        }
        return mapMediaRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  async attach(
    tenantId: string,
    mediaId: string,
    entityType: string,
    entityId: string,
  ): Promise<MediaAttachmentRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await this.assertMediaTx(tx, tenantId, mediaId);
        try {
          const inserted = await tx.query(
            `INSERT INTO "MediaAttachment" AS a ` +
              `(tenant_id, id, "mediaId", "entityType", "entityId", ` +
              `"createdAt") VALUES ($1, $2, $3, $4, $5, ${NOW_UTC}) ` +
              `ON CONFLICT ("mediaId", "entityType", "entityId") ` +
              `DO NOTHING RETURNING ${ATTACHMENT_RETURNING}`,
            [tenantId, randomUUID(), mediaId, entityType, entityId],
          );
          if (inserted.length > 0) {
            return mapMediaAttachmentRow(inserted[0]);
          }
          // Prisma upsert update:{} returns the existing row.
          const existing = await tx.query(
            `SELECT ${ATTACHMENT_COLUMNS} FROM "MediaAttachment" ` +
              `WHERE tenant_id = $1 AND "mediaId" = $2 ` +
              `AND "entityType" = $3 AND "entityId" = $4 LIMIT 1`,
            [tenantId, mediaId, entityType, entityId],
          );
          if (existing.length === 0) {
            // Conflict row belongs to another tenant (corrupt FK):
            // invisible under RLS on Prisma too, which surfaces
            // P2002 from the unique index.
            throw codedError(
              'P2002',
              'Unique constraint failed (MediaAttachment)',
            );
          }
          return mapMediaAttachmentRow(existing[0]);
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2002') throw err;
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  async detach(
    tenantId: string,
    mediaId: string,
    entityType: string,
    entityId: string,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await this.assertMediaTx(tx, tenantId, mediaId);
        await tx.query(
          `DELETE FROM "MediaAttachment" ` +
            `WHERE tenant_id = $1 AND "mediaId" = $2 ` +
            `AND "entityType" = $3 AND "entityId" = $4`,
          [tenantId, mediaId, entityType, entityId],
        );
      },
      WRITE_OPTIONS,
    );
  }

  async detachAll(
    tenantId: string,
    entityType: string,
    entityId: string,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await tx.query(
          `DELETE FROM "MediaAttachment" ` +
            `WHERE tenant_id = $1 AND "entityType" = $2 ` +
            `AND "entityId" = $3`,
          [tenantId, entityType, entityId],
        );
      },
      WRITE_OPTIONS,
    );
  }

  async createFolder(tenantId: string, path: string): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const existing = await tx.query(
          `SELECT f.id FROM "MediaFolder" f ` +
            `WHERE f.tenant_id = $1 AND f.path = $2 LIMIT 1`,
          [tenantId, path],
        );
        const mediaInFolder = await tx.query(
          `SELECT m.id FROM "Media" m ` +
            `WHERE m.tenant_id = $1 AND m.folder = $2 LIMIT 1`,
          [tenantId, path],
        );
        if (
          existing.length > 0 ||
          mediaInFolder.length > 0 ||
          BUILTIN_CATEGORY_IDS.has(path)
        ) {
          throw new ConflictException(`Folder "${path}" already exists`);
        }
        const parts = path.split('/');
        for (let i = 1; i <= parts.length; i++) {
          const ancestor = parts.slice(0, i).join('/');
          if (BUILTIN_CATEGORY_IDS.has(ancestor)) continue;
          await tx.query(
            `INSERT INTO "MediaFolder" ` +
              `(tenant_id, id, path, "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, ${NOW_UTC}, ${NOW_UTC}) ` +
              `ON CONFLICT (tenant_id, path) DO NOTHING`,
            [tenantId, randomUUID(), ancestor],
          );
        }
      },
      WRITE_OPTIONS,
    );
  }

  async renameFolder(
    tenantId: string,
    from: string,
    to: string,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const sourceRow = await tx.query(
          `SELECT f.id FROM "MediaFolder" f ` +
            `WHERE f.tenant_id = $1 AND f.path = $2 LIMIT 1`,
          [tenantId, from],
        );
        const sourceMedia = await tx.query(
          `SELECT m.id FROM "Media" m ` +
            `WHERE m.tenant_id = $1 AND (m.folder = $2 ` +
            `OR starts_with(m.folder, $3)) LIMIT 1`,
          [tenantId, from, `${from}/`],
        );
        if (sourceRow.length === 0 && sourceMedia.length === 0) {
          throw new NotFoundException('Folder not found');
        }
        const targetRow = await tx.query(
          `SELECT f.id FROM "MediaFolder" f ` +
            `WHERE f.tenant_id = $1 AND f.path = $2 LIMIT 1`,
          [tenantId, to],
        );
        const targetMedia = await tx.query(
          `SELECT m.id FROM "Media" m ` +
            `WHERE m.tenant_id = $1 AND m.folder = $2 LIMIT 1`,
          [tenantId, to],
        );
        if (targetRow.length > 0 || targetMedia.length > 0) {
          throw new ConflictException(`Folder "${to}" already exists`);
        }
        // Re-point media folder values (suffix preserved).
        await tx.query(
          `UPDATE "Media" SET folder = $3 || substr(folder, length($2) + 1) ` +
            `WHERE tenant_id = $1 AND (folder = $2 ` +
            `OR starts_with(folder, $4))`,
          [tenantId, from, to, `${from}/`],
        );
        // Folder rows: Prisma upserted each next path then deleted
        // the old row, so a pre-existing next-path row survives
        // and the old row goes. Delete those first, rename rest.
        await tx.query(
          `DELETE FROM "MediaFolder" f ` +
            `WHERE f.tenant_id = $1 AND (f.path = $2 ` +
            `OR starts_with(f.path, $4)) AND EXISTS (` +
            `SELECT 1 FROM "MediaFolder" t WHERE t.tenant_id = $1 ` +
            `AND t.path = $3 || substr(f.path, length($2) + 1))`,
          [tenantId, from, to, `${from}/`],
        );
        await tx.query(
          `UPDATE "MediaFolder" SET path = $3 || substr(path, length($2) + 1) ` +
            `WHERE tenant_id = $1 AND (path = $2 ` +
            `OR starts_with(path, $4))`,
          [tenantId, from, to, `${from}/`],
        );
      },
      WRITE_OPTIONS,
    );
  }

  async deleteFolder(tenantId: string, path: string): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const mediaInSubtree = await tx.query(
          `SELECT m.id FROM "Media" m ` +
            `WHERE m.tenant_id = $1 AND (m.folder = $2 ` +
            `OR starts_with(m.folder, $3)) LIMIT 1`,
          [tenantId, path, `${path}/`],
        );
        const subfolders = await tx.query(
          `SELECT f.id FROM "MediaFolder" f ` +
            `WHERE f.tenant_id = $1 AND starts_with(f.path, $2) LIMIT 1`,
          [tenantId, `${path}/`],
        );
        if (mediaInSubtree.length > 0 || subfolders.length > 0) {
          throw new ConflictException(
            'Folder is not empty — move or delete its contents first',
          );
        }
        const rows = await tx.query(
          `DELETE FROM "MediaFolder" ` +
            `WHERE tenant_id = $1 AND path = $2 RETURNING id`,
          [tenantId, path],
        );
        if (rows.length === 0) {
          throw new NotFoundException('Folder not found');
        }
      },
      WRITE_OPTIONS,
    );
  }

  async moveMedia(
    tenantId: string,
    id: string,
    folder: string,
  ): Promise<MediaRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await this.assertMediaTx(tx, tenantId, id);
        const rows = await tx.query(
          `UPDATE "Media" AS m SET folder = $3 ` +
            `WHERE m.tenant_id = $1 AND m.id = $2 ` +
            `RETURNING ${MEDIA_COLUMNS}`,
          [tenantId, id, folder],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (Media)');
        }
        return mapMediaRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }
}
