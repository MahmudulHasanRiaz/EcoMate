import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first read path for the platform media library
 * (media.reads closure, P3-B; follows the blog.reads pattern).
 * Pure functions on a PlatformTx the caller minted via
 * withPlatform — no pool, no flag logic, no Prisma fallback
 * (flag-off is the rollback; the services wire dual-path
 * selection). Parameterized pure SQL only ($1 placeholders).
 *
 * Converted reads: operator list/detail/stats/folders/usage,
 * public content + avatar row reads, and the operator
 * storage-settings read. Pinned on Prisma: every write and its
 * pre-reads (requireRow for rename/move/tags/delete, tenant-media
 * loadTenant which also gates proxied writes, storage-settings
 * loadStored on the update/resolveDriver paths), so a write
 * closure never splits across pools.
 *
 * Secrets: storage credentials are never selected — the stored
 * `media` setting is read as value->>'driver' / ->>'localPath'
 * only (R2 credentials live in env, never in this row, and any
 * stray keys in the JSON are not pulled into the process). The
 * avatar capability key is selected for the in-process equality
 * check exactly as Prisma did and never returned.
 *
 * Shapes: exact MediaAssetRow (byteSize BigInt via ::text,
 * dates AT TIME ZONE 'UTC', tags text[] passthrough) and the
 * Prisma groupBy shape for stats, so MediaService mapping is
 * unchanged. ILIKE terms are wildcard-escaped with ESCAPE '\'
 * (the Prisma raw query relied on the same default escape).
 *
 * Deliberate divergences (ordering only where Prisma left it
 * unspecified): stats groups ordered by mimeType, usage
 * landing-content scan ordered by section/key/locale. List
 * count+rows run on the same tx (Prisma ran them as two
 * parallel queries; one read-only tx, READ COMMITTED, keeps
 * per-statement snapshots).
 */

export interface MediaAssetSqlRow {
  id: string;
  objectKey: string;
  driver: string;
  originalFilename: string;
  mimeType: string;
  byteSize: bigint;
  checksumSha256: string;
  width: number | null;
  height: number | null;
  folder: string;
  tags: string[];
  uploadedByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const ASSET_COLUMNS =
  'id, "objectKey", driver, "originalFilename", "mimeType", ' +
  '"byteSize"::text AS "byteSize", "checksumSha256", width, height, ' +
  'folder, tags, "uploadedByUserId", ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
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

/** Escape LIKE/ILIKE wildcards so a search term matches literally. */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

function mapAsset(row: Record<string, unknown>): MediaAssetSqlRow {
  return {
    id: row.id as string,
    objectKey: row.objectKey as string,
    driver: row.driver as string,
    originalFilename: row.originalFilename as string,
    mimeType: row.mimeType as string,
    byteSize: BigInt(String(row.byteSize)),
    checksumSha256: row.checksumSha256 as string,
    width: row.width as number | null,
    height: row.height as number | null,
    folder: row.folder as string,
    tags: (row.tags as string[] | null) ?? [],
    uploadedByUserId: row.uploadedByUserId as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export interface MediaListSqlQuery {
  /** Trimmed search term; '' = absent (service clamp parity). */
  q: string;
  /** Exact MIME allowlist; undefined = no mime filter. */
  mimeFilter?: string[];
  folder?: string;
  limit: number;
  offset: number;
}

/** Operator library page + total (filename/tag ILIKE, mime, folder). */
export async function listMediaAssets(
  tx: PlatformTx,
  query: MediaListSqlQuery,
): Promise<{ rows: MediaAssetSqlRow[]; total: number }> {
  const params: unknown[] = [];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  const where: string[] = [];
  if (query.q !== '') {
    const pattern = bind(likePattern(query.q));
    where.push(
      `("originalFilename" ILIKE ${pattern} ESCAPE '\\' ` +
        `OR EXISTS (SELECT 1 FROM unnest(tags) AS t ` +
        `WHERE t ILIKE ${pattern} ESCAPE '\\'))`,
    );
  }
  if (query.mimeFilter !== undefined) {
    if (query.mimeFilter.length === 0) {
      where.push('FALSE');
    } else {
      const placeholders = query.mimeFilter
        .map((mime) => bind(mime))
        .join(', ');
      where.push(`"mimeType" IN (${placeholders})`);
    }
  }
  if (query.folder !== undefined) {
    where.push(`folder = ${bind(query.folder)}`);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')} ` : '';

  const countRows = await tx.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM "MediaAsset" ${whereSql}`.trimEnd(),
    params,
  );
  const rows = await tx.query(
    `SELECT ${ASSET_COLUMNS} FROM "MediaAsset" ${whereSql}` +
      `ORDER BY "createdAt" DESC, id DESC ` +
      `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, query.limit, query.offset],
  );
  return {
    rows: rows.map(mapAsset),
    total: Number(countRows[0]?.total ?? 0),
  };
}

export async function mediaAssetById(
  tx: PlatformTx,
  id: string,
): Promise<MediaAssetSqlRow | null> {
  const rows = await tx.query(
    `SELECT ${ASSET_COLUMNS} FROM "MediaAsset" WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows.length === 0 ? null : mapAsset(rows[0]);
}

export async function mediaAssetByObjectKey(
  tx: PlatformTx,
  objectKey: string,
): Promise<MediaAssetSqlRow | null> {
  const rows = await tx.query(
    `SELECT ${ASSET_COLUMNS} FROM "MediaAsset" WHERE "objectKey" = $1 LIMIT 1`,
    [objectKey],
  );
  return rows.length === 0 ? null : mapAsset(rows[0]);
}

/** Avatar capability key for the public serve check; never returned. */
export async function avatarKeyForUser(
  tx: PlatformTx,
  userId: string,
): Promise<{ avatarKey: string | null } | null> {
  const rows = await tx.query(
    'SELECT "avatarKey" FROM "PlatformUser" WHERE id = $1 LIMIT 1',
    [userId],
  );
  if (rows.length === 0) return null;
  return { avatarKey: rows[0].avatarKey as string | null };
}

export interface MediaStatsSql {
  groups: Array<{
    mimeType: string;
    _count: { _all: number };
    _sum: { byteSize: bigint | null };
  }>;
  folderCount: number;
}

/** Prisma groupBy({by:['mimeType'],_count,_sum}) + distinct folders. */
export async function mediaStats(tx: PlatformTx): Promise<MediaStatsSql> {
  const groupRows = await tx.query(
    'SELECT "mimeType", count(*)::text AS files, ' +
      'sum("byteSize")::text AS bytes FROM "MediaAsset" ' +
      'GROUP BY "mimeType" ORDER BY "mimeType" ASC',
  );
  const folderRows = await tx.query<{ total: string }>(
    'SELECT count(DISTINCT folder)::text AS total FROM "MediaAsset"',
  );
  return {
    groups: groupRows.map((row) => ({
      mimeType: row.mimeType as string,
      _count: { _all: Number(row.files ?? 0) },
      _sum: {
        byteSize:
          row.bytes === null || row.bytes === undefined
            ? null
            : BigInt(String(row.bytes)),
      },
    })),
    folderCount: Number(folderRows[0]?.total ?? 0),
  };
}

/** Distinct folders, sorted (service prepends the root ''). */
export async function listMediaFolders(tx: PlatformTx): Promise<string[]> {
  const rows = await tx.query(
    'SELECT DISTINCT folder FROM "MediaAsset" ORDER BY folder ASC',
  );
  return rows.map((row) => row.folder as string);
}

export interface MediaUsageSql {
  row: MediaAssetSqlRow;
  brandingValue: unknown;
  contentRows: Array<{
    section: string;
    key: string;
    locale: string;
    value: unknown;
  }>;
}

/** Usage scan inputs in one tx; null when the asset does not exist. */
export async function mediaUsageData(
  tx: PlatformTx,
  id: string,
): Promise<MediaUsageSql | null> {
  const row = await mediaAssetById(tx, id);
  if (!row) return null;
  const brandingRows = await tx.query(
    'SELECT value FROM "PlatformSetting" WHERE key = $1 LIMIT 1',
    ['branding'],
  );
  const contentRows = await tx.query(
    'SELECT section, key, locale, value FROM "LandingContent" ' +
      'ORDER BY section ASC, key ASC, locale ASC',
  );
  return {
    row,
    brandingValue:
      brandingRows.length === 0 ? undefined : toJson(brandingRows[0].value),
    contentRows: contentRows.map((content) => ({
      section: content.section as string,
      key: content.key as string,
      locale: content.locale as string,
      value: toJson(content.value),
    })),
  };
}

/**
 * Stored media storage setting, credential-safe: only the driver
 * and localPath scalars leave the DB (see header). Non-object
 * JSON (or a missing row) reads as {} exactly like loadStored.
 */
export async function storedMediaSettings(
  tx: PlatformTx,
  settingKey: string,
): Promise<{ driver?: unknown; localPath?: unknown }> {
  const rows = await tx.query(
    // String-typed scalars only: a non-string JSON value reads as
    // absent, matching loadStored's typeof checks (never coerced).
    "SELECT CASE WHEN jsonb_typeof(value->'driver') = 'string' " +
      "THEN value->>'driver' END AS driver, " +
      "CASE WHEN jsonb_typeof(value->'localPath') = 'string' " +
      "THEN value->>'localPath' END AS \"localPath\" " +
      'FROM "PlatformSetting" WHERE key = $1 LIMIT 1',
    [settingKey],
  );
  if (rows.length === 0) return {};
  const stored: { driver?: unknown; localPath?: unknown } = {};
  if (rows[0].driver !== null && rows[0].driver !== undefined) {
    stored.driver = rows[0].driver;
  }
  if (rows[0].localPath !== null && rows[0].localPath !== undefined) {
    stored.localPath = rows[0].localPath;
  }
  return stored;
}
