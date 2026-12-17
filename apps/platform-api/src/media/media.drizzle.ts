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
 * storage-settings read. Shared guard pre-reads converted
 * P10-D under this closure: requireRow (actor-conditional),
 * tenant-media loadTenant (SYSTEM), storage-settings read
 * (operator or SYSTEM; driver/localPath only). Packet33-C
 * adjudication: the updateSettings merge is CONVERTED — the
 * SQL upsert is a jsonb merge preserving unknown stored keys
 * in the DB without selecting them (golden-proven); the
 * Prisma merge read that spreads the stored JSON is only the
 * flag-OFF fallback, not residue. Actorless updateSettings:
 * Packet34-D registration-guarded SYSTEM leg (exact job
 * 'media-storage' for media.write); until the coordinator
 * registers it, actorless stays Prisma — minting SYSTEM for
 * an operator surface by default would falsify attribution.
 * Tenant-media proxy writes/audit stay pinned (external HTTP
 * first; fail-closed audit after it would be worse).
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

/**
 * media.writes (P4-C): safe DB writes only. Storage driver
 * put/delete and URL fetch stay OUTSIDE the tx in the service
 * (external calls never run inside a transaction); the row
 * insert/update/delete + avatar clear + facade audit are atomic.
 * Tenant-media proxy writes are PINNED on Prisma (external HTTP
 * + INTERNAL_SERVICE_SECRET; only DB write is a post-call audit,
 * which must not become fail-closed after the external mutation).
 */

export interface InsertMediaAssetSql {
  id: string;
  objectKey: string;
  driver: string;
  originalFilename: string;
  mimeType: string;
  byteSize: number;
  checksumSha256: string;
  width: number | null;
  height: number | null;
  folder: string;
  tags: string[];
  uploadedByUserId: string | null;
}

export async function insertMediaAsset(
  tx: PlatformTx,
  data: InsertMediaAssetSql,
): Promise<MediaAssetSqlRow> {
  const rows = await tx.query(
    'INSERT INTO "MediaAsset" (id, "objectKey", driver, ' +
      '"originalFilename", "mimeType", "byteSize", "checksumSha256", ' +
      'width, height, folder, tags, "uploadedByUserId", ' +
      '"createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, $6, $7, ' +
      '$8, $9, $10, $11::text[], $12, now(), now()) ' +
      `RETURNING ${ASSET_COLUMNS}`,
    [
      data.id,
      data.objectKey,
      data.driver,
      data.originalFilename,
      data.mimeType,
      data.byteSize,
      data.checksumSha256,
      data.width,
      data.height,
      data.folder,
      data.tags,
      data.uploadedByUserId,
    ],
  );
  return mapAsset(rows[0]);
}

export interface MediaAssetPatchSql {
  originalFilename?: string;
  folder?: string;
  tags?: string[];
}

/** Single-field update; null when the row vanished concurrently. */
export async function updateMediaAsset(
  tx: PlatformTx,
  id: string,
  patch: MediaAssetPatchSql,
): Promise<MediaAssetSqlRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [id];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  if (patch.originalFilename !== undefined) {
    sets.push(`"originalFilename" = ${bind(patch.originalFilename)}`);
  }
  if (patch.folder !== undefined) {
    sets.push(`folder = ${bind(patch.folder)}`);
  }
  if (patch.tags !== undefined) {
    sets.push(`tags = ${bind(patch.tags)}::text[]`);
  }
  const rows = await tx.query(
    `UPDATE "MediaAsset" SET ${sets.join(', ')}, "updatedAt" = now() ` +
      `WHERE id = $1 RETURNING ${ASSET_COLUMNS}`,
    params,
  );
  return rows.length === 0 ? null : mapAsset(rows[0]);
}

/**
 * Delete the asset row and clear any avatar pointing at its
 * object, atomically (Prisma ran these as two statements).
 * Returns false when the row was already gone.
 */
export async function deleteMediaAssetAndClearAvatar(
  tx: PlatformTx,
  id: string,
  objectKey: string,
): Promise<boolean> {
  const rows = await tx.query(
    'DELETE FROM "MediaAsset" WHERE id = $1 RETURNING id',
    [id],
  );
  if (rows.length === 0) return false;
  await tx.query(
    'UPDATE "PlatformUser" SET "avatarKey" = NULL, "updatedAt" = now() ' +
      'WHERE "avatarKey" = $1',
    [objectKey],
  );
  return true;
}

export interface MediaSettingsPatchSql {
  driver?: string;
  /** undefined = keep, null = clear stored path, string = set. */
  localPath?: string | null;
}

export interface MediaSettingsUpsertSql {
  before: { driver?: unknown; localPath?: unknown };
  after: { driver?: unknown; localPath?: unknown };
}

function settingsScalars(
  driver: unknown,
  localPath: unknown,
): { driver?: unknown; localPath?: unknown } {
  const out: { driver?: unknown; localPath?: unknown } = {};
  if (driver !== null && driver !== undefined) out.driver = driver;
  if (localPath !== null && localPath !== undefined) out.localPath = localPath;
  return out;
}

/**
 * Storage-settings upsert as a jsonb merge: unknown keys already
 * in the stored JSON (credential-adjacent strays) are preserved
 * in the DB and never selected into the process — only the
 * driver/localPath string scalars leave, before and after.
 * Non-object stored JSON resets to the patch (loadStored parity).
 */
export async function upsertMediaSettings(
  tx: PlatformTx,
  settingKey: string,
  patch: MediaSettingsPatchSql,
): Promise<MediaSettingsUpsertSql> {
  const patchJson: Record<string, string> = {};
  if (patch.driver !== undefined) patchJson.driver = patch.driver;
  if (typeof patch.localPath === 'string') {
    patchJson.localPath = patch.localPath;
  }
  const scalar = (expr: string, key: string): string =>
    `CASE WHEN jsonb_typeof(${expr}->'${key}') = 'string' ` +
    `THEN ${expr}->>'${key}' END`;
  const rows = await tx.query(
    'WITH before AS (' +
      `SELECT ${scalar('value', 'driver')} AS driver, ` +
      `${scalar('value', 'localPath')} AS "localPath" ` +
      'FROM "PlatformSetting" WHERE key = $1' +
      '), upserted AS (' +
      'INSERT INTO "PlatformSetting" (key, value, "updatedAt") ' +
      'VALUES ($1, $2::jsonb, now()) ' +
      'ON CONFLICT (key) DO UPDATE SET value = ' +
      "(CASE WHEN $3 THEN (CASE WHEN jsonb_typeof(\"PlatformSetting\".value) = 'object' " +
      "THEN \"PlatformSetting\".value ELSE '{}'::jsonb END) - 'localPath' " +
      "ELSE (CASE WHEN jsonb_typeof(\"PlatformSetting\".value) = 'object' " +
      "THEN \"PlatformSetting\".value ELSE '{}'::jsonb END) END) || $2::jsonb, " +
      '"updatedAt" = now() RETURNING value' +
      ') SELECT (SELECT driver FROM before) AS "beforeDriver", ' +
      '(SELECT "localPath" FROM before) AS "beforeLocalPath", ' +
      `${scalar('(SELECT value FROM upserted)', 'driver')} AS "afterDriver", ` +
      `${scalar('(SELECT value FROM upserted)', 'localPath')} AS "afterLocalPath"`,
    [settingKey, JSON.stringify(patchJson), patch.localPath === null],
  );
  const row = rows[0] ?? {};
  return {
    before: settingsScalars(row.beforeDriver, row.beforeLocalPath),
    after: settingsScalars(row.afterDriver, row.afterLocalPath),
  };
}

/**
 * Shared guard pre-read (platform P10-D sweep, media.reads):
 * tenant-media loadTenant gate select {id, slug} exactly.
 * System identity (operator proxy surface, no operator threaded
 * into the service); external proxy call stays outside any tx.
 */
export async function tenantSlugById(
  tx: PlatformTx,
  tenantId: string,
): Promise<{ id: string; slug: string } | null> {
  const rows = await tx.query(
    'SELECT id, slug FROM "Tenant" WHERE id = $1 LIMIT 1',
    [tenantId],
  );
  if (rows.length === 0) return null;
  return { id: rows[0].id as string, slug: rows[0].slug as string };
}
