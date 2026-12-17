import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  mapBackupJobRow,
  type BackupJobRow,
} from '../backup/backup-drizzle.repository';

/**
 * Packet33-B — tenant-backup BackupJob lifecycle residue
 * (proposed key 'tenant-backup.jobs', flag OFF, fail-to-Prisma;
 * registry + env companions coordinator-owned, NOT edited here).
 * Existing 'backup.reads' (list) + 'backup.writes' (setLocked)
 * unchanged.
 *
 * Converted legs (19 delegate/raw sites): getRow visibility
 * read; create advisory-lock tx (lock + active check + insert);
 * create queue-failure mark; remove delete; requestRestore
 * advisory-lock tx (lock + active check + CAS claim);
 * restore queue-failure mark; setProgress; runBackup CAS claim
 * + failure mark; export completion update; retention rows +
 * deletes; runRestore snapshot insert + completion + failure
 * marks. External legs stay outside any tx exactly as today:
 * queue enqueue, storage file delete/stream, archive export /
 * restore COPY pipelines (tenant-role pg session in the
 * service — already pure SQL, NOT converted here; restore
 * pipeline is pinned, see below), activity record.
 *
 * Exactly-once: advisory xact lock key byte-identical
 * (`tenant-backup:<tenantId>` hashtext) so Prisma and SQL
 * creators serialise against each other during rollout; CAS
 * claims keep their status predicates (pending->running,
 * completed->restoring). Pinned hardening: explicit tenant_id
 * + tenant-backup visibility (type manual/tenant_snapshot +
 * manifest marker, JSON-null excluded — backup.reads
 * precedent) on every statement; Prisma matched id/status
 * under RLS alone. remove delete is conditional (unlocked +
 * non-active) closing the check-then-delete race; a lost race
 * surfaces as the service's Conflict, never a silent delete of
 * a locked/running backup.
 *
 * Shape: BackupJobRow via the shared mapper (BigInt sizes
 * ::text -> BigInt exact, TIMESTAMP(3) AT TIME ZONE 'UTC',
 * manifest jsonb passthrough). Insert id is app-generated
 * randomUUID (Prisma cuid() is client-side; id is opaque to
 * consumers — queue jobId, file key, ticket payload). No
 * secret column exists on BackupJob; fileKey is the row's own
 * storage path already returned by getRow consumers today.
 *
 * PINNED / refused: restoreDatabase + exportArchive COPY
 * streams and connectTenantClient (tenant-role session, RLS
 * posture checks, catalog introspection — a separate
 * decision, not a Prisma delegate residue); download-ticket
 * HMAC signing (secret handling stays service-side; only its
 * getRow read converts via the shared leg); context-less
 * callers stay Prisma (ALS rule below).
 *
 * Context rule (packet32-E pattern): SQL engages only with an
 * ALS tenant context; context-less callers stay Prisma
 * (pinned default-tenant RLS scope preserved).
 * Enabled-but-unwired throws. SQL-first parameterized pure
 * SQL on tx.query, tenant_id predicate + RLS, one shared pool.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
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
const VISIBLE =
  `type = ANY($TYPES::text[]) AND manifest IS NOT NULL ` +
  `AND manifest <> 'null'::jsonb`;
const TYPES = ['manual', 'tenant_snapshot'];
const ACTIVE = ['pending', 'running', 'restoring'];

export function selectTenantBackupJobs(
  flags: ClosureFlagsService | undefined,
  repository: TenantBackupDrizzleRepository | undefined,
): { repository: TenantBackupDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null; // context-less: pinned Prisma leg
  if (!flags.isClosureEnabled('tenant-backup.jobs' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "tenant-backup.jobs" is enabled but DatabaseService is ' +
        'not wired into TenantBackupModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId };
}

type Tx = { query: (sql: string, params?: unknown[]) => Promise<any[]> };

export class TenantBackupDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private read<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, READ_OPTIONS);
  }
  private write<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, WRITE_OPTIONS);
  }

  /** getRow visibility read; null = not found/invisible. */
  async getRow(tenantId: string, id: string): Promise<BackupJobRow | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${COLUMNS} FROM "BackupJob" WHERE tenant_id = $1 AND id = $2 ` +
          `AND ${VISIBLE.replace('$TYPES', '$3')} LIMIT 1`,
        [tenantId, id, TYPES],
      );
      return rows[0] ? mapBackupJobRow(rows[0]) : null;
    });
  }

  private async advisoryLock(tx: Tx, tenantId: string): Promise<void> {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      `tenant-backup:${tenantId}`,
    ]);
  }

  private async activeExists(tx: Tx, tenantId: string): Promise<boolean> {
    const rows = await tx.query(
      `SELECT id FROM "BackupJob" WHERE tenant_id = $1 ` +
        `AND ${VISIBLE.replace('$TYPES', '$2')} AND status = ANY($3::text[]) ` +
        `LIMIT 1`,
      [tenantId, TYPES, ACTIVE],
    );
    return rows.length > 0;
  }

  private async insertJob(
    tx: Tx,
    tenantId: string,
    data: {
      type: string;
      scope: string;
      locked?: boolean;
      createdBy: string | null;
      expiresAt: Date | null;
      manifest: unknown;
    },
  ): Promise<BackupJobRow> {
    const rows = await tx.query(
      `INSERT INTO "BackupJob" (tenant_id, id, type, scope, status, ` +
        `progress, stage, locked, "createdBy", "expiresAt", manifest, ` +
        `"createdAt", "updatedAt") VALUES ($1, $2, $3, $4, 'pending', 0, ` +
        `NULL, $5, $6, $7::timestamptz AT TIME ZONE 'UTC', $8::jsonb, ` +
        `${NOW_UTC}, ${NOW_UTC}) RETURNING ${COLUMNS}`,
      [
        tenantId,
        randomUUID(),
        data.type,
        data.scope,
        data.locked ?? false,
        data.createdBy,
        data.expiresAt ? data.expiresAt.toISOString() : null,
        JSON.stringify(data.manifest),
      ],
    );
    return mapBackupJobRow(rows[0]);
  }

  /**
   * create tx: advisory lock + active check + insert.
   * Null = an active backup/restore exists (service Conflict).
   */
  async createJob(
    tenantId: string,
    data: {
      scope: string;
      createdBy: string | null;
      expiresAt: Date;
      manifest: unknown;
    },
  ): Promise<BackupJobRow | null> {
    return this.write(tenantId, async (tx) => {
      await this.advisoryLock(tx, tenantId);
      if (await this.activeExists(tx, tenantId)) return null;
      return this.insertJob(tx, tenantId, { type: 'manual', ...data });
    });
  }

  /** runRestore safety-snapshot insert (no lock, as today). */
  async createSnapshot(
    tenantId: string,
    data: { scope: string; createdBy: string | null; manifest: unknown },
  ): Promise<BackupJobRow> {
    return this.write(tenantId, (tx) =>
      this.insertJob(tx, tenantId, {
        type: 'tenant_snapshot',
        locked: true,
        expiresAt: null,
        ...data,
      }),
    );
  }

  /**
   * requestRestore tx: advisory lock + active check + CAS claim
   * completed->restoring. 'active' | 'changed' | 'ok' mirror the
   * service's two Conflict messages.
   */
  async claimRestore(
    tenantId: string,
    id: string,
  ): Promise<'active' | 'changed' | 'ok'> {
    return this.write(tenantId, async (tx) => {
      await this.advisoryLock(tx, tenantId);
      if (await this.activeExists(tx, tenantId)) return 'active' as const;
      const rows = await tx.query(
        `UPDATE "BackupJob" SET status = 'restoring', progress = 0, ` +
          `stage = 'verifying', "errorMessage" = NULL, ` +
          `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2 ` +
          `AND status = 'completed' AND ${VISIBLE.replace('$TYPES', '$3')} ` +
          `RETURNING id`,
        [tenantId, id, TYPES],
      );
      return rows.length === 1 ? ('ok' as const) : ('changed' as const);
    });
  }

  /**
   * remove delete, conditional on still-unlocked + non-active
   * (pinned hardening vs check-then-delete race). False = lost
   * race / already gone; service throws Conflict.
   */
  async deleteJob(tenantId: string, id: string): Promise<boolean> {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        `DELETE FROM "BackupJob" WHERE tenant_id = $1 AND id = $2 ` +
          `AND locked = false AND status <> ALL($3::text[]) ` +
          `AND ${VISIBLE.replace('$TYPES', '$4')} RETURNING id`,
        [tenantId, id, ACTIVE, TYPES],
      );
      return rows.length === 1;
    });
  }

  /** Retention candidate rows (manual, unlocked, terminal). */
  async retentionRows(tenantId: string): Promise<BackupJobRow[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${COLUMNS} FROM "BackupJob" WHERE tenant_id = $1 ` +
          `AND type = 'manual' AND manifest IS NOT NULL ` +
          `AND manifest <> 'null'::jsonb AND locked = false ` +
          `AND status = ANY($2::text[]) ` +
          `ORDER BY "createdAt" DESC, id DESC`,
        [tenantId, ['completed', 'failed']],
      );
      return rows.map(mapBackupJobRow);
    });
  }

  /** Retention delete by id (tenant-predicated). */
  async deleteRetentionJob(tenantId: string, id: string): Promise<void> {
    await this.write(tenantId, async (tx) => {
      await tx.query(
        `DELETE FROM "BackupJob" WHERE tenant_id = $1 AND id = $2 ` +
          `RETURNING id`,
        [tenantId, id],
      );
    });
  }

  /** runBackup CAS claim pending->running; false = not pending. */
  async claimRunBackup(
    tenantId: string,
    id: string,
    startedAt: Date,
  ): Promise<boolean> {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        `UPDATE "BackupJob" SET status = 'running', ` +
          `"startedAt" = ($3::timestamptz AT TIME ZONE 'UTC'), ` +
          `progress = 1, stage = 'verifying', "updatedAt" = ${NOW_UTC} ` +
          `WHERE tenant_id = $1 AND id = $2 AND status = 'pending' ` +
          `AND ${VISIBLE.replace('$TYPES', '$4')} RETURNING id`,
        [tenantId, id, startedAt.toISOString(), TYPES],
      );
      return rows.length === 1;
    });
  }

  /**
   * Fixed-fragment field update (columns are code-chosen
   * literals, values bound). Used for progress / failure /
   * completion marks whose Prisma twins update by id only.
   */
  private async updateFields(
    tenantId: string,
    id: string,
    sets: string[],
    params: unknown[],
  ): Promise<void> {
    await this.write(tenantId, async (tx) => {
      await tx.query(
        `UPDATE "BackupJob" SET ${sets.join(', ')}, ` +
          `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2 ` +
          `RETURNING id`,
        [tenantId, id, ...params],
      );
    });
  }

  async setProgress(
    tenantId: string,
    id: string,
    progress: number,
    stage: string | null,
  ): Promise<void> {
    await this.updateFields(
      tenantId,
      id,
      ['progress = $3', 'stage = $4'],
      [progress, stage],
    );
  }

  /** Queue-enqueue failure after create: mark failed. */
  async markCreateQueueFailed(
    tenantId: string,
    id: string,
    errorMessage: string,
  ): Promise<void> {
    await this.updateFields(
      tenantId,
      id,
      [`status = 'failed'`, '"errorMessage" = $3'],
      [errorMessage],
    );
  }

  /** Queue-enqueue failure after restore claim: back to completed. */
  async markRestoreQueueFailed(
    tenantId: string,
    id: string,
    errorMessage: string,
  ): Promise<void> {
    await this.updateFields(
      tenantId,
      id,
      [`status = 'completed'`, 'stage = NULL', '"errorMessage" = $3'],
      [errorMessage],
    );
  }

  async markRunBackupFailed(
    tenantId: string,
    id: string,
    errorMessage: string,
    completedAt: Date,
  ): Promise<void> {
    await this.updateFields(
      tenantId,
      id,
      [
        `status = 'failed'`,
        'stage = NULL',
        '"errorMessage" = $3',
        `"completedAt" = ($4::timestamptz AT TIME ZONE 'UTC')`,
      ],
      [errorMessage, completedAt.toISOString()],
    );
  }

  async completeExport(
    tenantId: string,
    id: string,
    data: {
      fileKey: string;
      fileSize: bigint;
      checksum: string;
      dbDumpSize: bigint;
      filesSize: bigint | null;
      manifest: unknown;
      completedAt: Date;
    },
  ): Promise<void> {
    await this.updateFields(
      tenantId,
      id,
      [
        `status = 'completed'`,
        'progress = 100',
        'stage = NULL',
        '"fileKey" = $3',
        '"fileSize" = $4::bigint',
        'checksum = $5',
        '"dbDumpSize" = $6::bigint',
        '"filesSize" = $7::bigint',
        'manifest = $8::jsonb',
        '"errorMessage" = NULL',
        `"completedAt" = ($9::timestamptz AT TIME ZONE 'UTC')`,
      ],
      [
        data.fileKey,
        data.fileSize.toString(),
        data.checksum,
        data.dbDumpSize.toString(),
        data.filesSize == null ? null : data.filesSize.toString(),
        JSON.stringify(data.manifest),
        data.completedAt.toISOString(),
      ],
    );
  }

  async completeRestore(tenantId: string, id: string): Promise<void> {
    await this.updateFields(
      tenantId,
      id,
      [
        `status = 'completed'`,
        'progress = 100',
        'stage = NULL',
        '"errorMessage" = NULL',
      ],
      [],
    );
  }

  async failRestore(
    tenantId: string,
    id: string,
    errorMessage: string,
  ): Promise<void> {
    await this.updateFields(
      tenantId,
      id,
      [`status = 'completed'`, 'stage = NULL', '"errorMessage" = $3'],
      [errorMessage],
    );
  }
}
