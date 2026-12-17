import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle SAFE read path for backup (packet15-H, dual-path
 * flag-off, tags pattern). READ-ONLY BackupJob list/get legs:
 * BackupService.listBackups + getBackup and
 * TenantBackupService.list. Parameterized pure SQL on tx.query
 * (SQL-first, PLAN-v3 §1.5), withTenant tx-local GUC + explicit
 * tenant_id = $1 on every query.
 *
 * EXCLUSIONS (stay Prisma): every write and every read inside a
 * write/restore/delete closure (advisory-lock checks, retention,
 * restore control, safety/catalog snapshots), getRow in
 * tenant-backup (feeds download/delete/restore), and the
 * backup_* SystemSetting reads (getSetting/getSettings — the
 * prefix dump includes backup_restore_operation state; secret-
 * adjacent, never converted here). No file contents, storage
 * keys beyond the row's own fileKey column (already returned by
 * the Prisma list/get shapes), or credentials are read.
 *
 * Shape traps: fileSize/dbDumpSize/filesSize are BigInt —
 * pinned ::text then BigInt() (exact, never float); manifest
 * JSONB passes through as pg parses it; TIMESTAMP(3) read
 * AT TIME ZONE 'UTC' (Prisma wall-time-as-UTC); search is
 * ILIKE contains with % _ \ escaped; createdAt DESC gains an
 * id DESC tiebreaker (previously unspecified order only).
 * List + count run in one read-only tx (Prisma: two pooled
 * queries; one snapshot can only be more consistent).
 *
 * Failure contract: errors surface; no silent Prisma fallback.
 * Selection via selectBackupReads; repository is flag-agnostic.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}
function toDateOrNull(value: unknown): Date | null {
  return value == null ? null : toDate(value);
}
function toBigIntOrNull(value: unknown): bigint | null {
  return value == null ? null : BigInt(value as string);
}

/** Full BackupJob row, Prisma model order. */
export interface BackupJobRow {
  tenantId: string;
  id: string;
  type: string;
  scope: string;
  status: string;
  fileKey: string | null;
  fileSize: bigint | null;
  checksum: string | null;
  dbDumpSize: bigint | null;
  filesSize: bigint | null;
  locked: boolean;
  errorMessage: string | null;
  progress: number;
  stage: string | null;
  manifest: unknown;
  createdBy: string | null;
  expiresAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const COLUMNS =
  `tenant_id AS "tenantId", id, type, scope, status, "fileKey", ` +
  `"fileSize"::text AS "fileSize", checksum, ` +
  `"dbDumpSize"::text AS "dbDumpSize", "filesSize"::text AS "filesSize", ` +
  `locked, "errorMessage", progress, stage, manifest, "createdBy", ` +
  `("expiresAt" AT TIME ZONE 'UTC') AS "expiresAt", ` +
  `("startedAt" AT TIME ZONE 'UTC') AS "startedAt", ` +
  `("completedAt" AT TIME ZONE 'UTC') AS "completedAt", ` +
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

type Row = Record<string, unknown>;

export function mapBackupJobRow(row: Row): BackupJobRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    type: row.type as string,
    scope: row.scope as string,
    status: row.status as string,
    fileKey: (row.fileKey as string | null) ?? null,
    fileSize: toBigIntOrNull(row.fileSize),
    checksum: (row.checksum as string | null) ?? null,
    dbDumpSize: toBigIntOrNull(row.dbDumpSize),
    filesSize: toBigIntOrNull(row.filesSize),
    locked: row.locked as boolean,
    errorMessage: (row.errorMessage as string | null) ?? null,
    progress: row.progress as number,
    stage: (row.stage as string | null) ?? null,
    manifest: row.manifest ?? null,
    createdBy: (row.createdBy as string | null) ?? null,
    expiresAt: toDateOrNull(row.expiresAt),
    startedAt: toDateOrNull(row.startedAt),
    completedAt: toDateOrNull(row.completedAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export interface BackupListFilters {
  type?: string;
  scope?: string;
  status?: string;
  search?: string;
}

/**
 * Dual-path selection for 'backup.reads', shared by
 * BackupService and TenantBackupService. Closure-flag system
 * is the only enable path; anything else is Prisma. Enabled
 * but unwired throws. requireTenantId() only once selected.
 */
export function selectBackupReads(
  flags: ClosureFlagsService | undefined,
  repository: BackupDrizzleRepository | undefined,
  moduleName: string,
): { repository: BackupDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled('backup.reads', tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "backup.reads" is enabled but DatabaseService ' +
        `is not wired into ${moduleName}; refusing to silently ` +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export class BackupDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** BackupService.listBackups leg: page + total, one tx. */
  async listBackups(
    tenantId: string,
    filters: BackupListFilters,
    page: number,
    limit: number,
  ): Promise<{ items: BackupJobRow[]; total: number }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        const where = ['tenant_id = $1'];
        if (filters.type) where.push(`type = ${bind(filters.type)}`);
        if (filters.scope) where.push(`scope = ${bind(filters.scope)}`);
        if (filters.status) where.push(`status = ${bind(filters.status)}`);
        const search = filters.search?.trim();
        if (search) {
          const needle = bind(`%${escapeLikePattern(search)}%`);
          where.push(
            `(id ILIKE ${needle} ESCAPE '\\' OR ` +
              `"fileKey" ILIKE ${needle} ESCAPE '\\' OR ` +
              `"errorMessage" ILIKE ${needle} ESCAPE '\\')`,
          );
        }
        const whereSql = where.join(' AND ');
        const countRows = await tx.query(
          `SELECT count(*)::text AS count FROM "BackupJob" WHERE ${whereSql}`,
          params,
        );
        const rows = await tx.query(
          `SELECT ${COLUMNS} FROM "BackupJob" WHERE ${whereSql} ` +
            `ORDER BY "createdAt" DESC, id DESC ` +
            `LIMIT ${bind(limit)} OFFSET ${bind((page - 1) * limit)}`,
          params,
        );
        return {
          items: rows.map(mapBackupJobRow),
          total: Number(countRows[0]?.count ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }

  /** BackupService.getBackup leg; null = not found. */
  async getBackup(
    tenantId: string,
    id: string,
  ): Promise<BackupJobRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${COLUMNS} FROM "BackupJob" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0 ? mapBackupJobRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /**
   * TenantBackupService.list leg: only tenant-backup rows
   * (type manual/tenant_snapshot WITH manifest marker — legacy
   * ops rows stay invisible), newest 100.
   */
  async listTenantBackups(tenantId: string): Promise<BackupJobRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${COLUMNS} FROM "BackupJob" ` +
            `WHERE tenant_id = $1 ` +
            // Prisma Json {not:null} excludes BOTH SQL NULL and
            // JSON-null ('null'::jsonb) — packet16c golden vs
            // real Prisma; plain IS NOT NULL would leak JSON-null.
            `AND type = ANY($2::text[]) AND manifest IS NOT NULL ` +
            `AND manifest <> 'null'::jsonb ` +
            `ORDER BY "createdAt" DESC, id DESC LIMIT 100`,
          [tenantId, ['manual', 'tenant_snapshot']],
        );
        return rows.map(mapBackupJobRow);
      },
      READ_OPTIONS,
    );
  }
}
