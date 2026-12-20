import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  Inject,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { Client, Query } from 'pg';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { createReadStream, createWriteStream } from 'fs';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable, Transform, Writable } from 'stream';
import { pipeline } from 'stream/promises';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  BackupDrizzleRepository,
  selectBackupReads,
  selectBackupWrites,
} from '../backup/backup-drizzle.repository';
import { StorageService } from '../storage/storage.service';
import {
  TenantBackupDrizzleRepository,
  selectTenantBackupJobs,
} from './tenant-backup-drizzle.repository';
import { mimeTypeForKey } from '../storage/storage-keys';
import { requireTenant } from '../tenancy/tenant-context';
import { tenantJobPayload } from '../tenancy/tenant-job';
import { ActivityLogsService } from '../activity-logs/activity-logs.service';
import {
  COUNTER_TABLES,
  exportColumns,
  exportCopySql,
  fetchCatalog,
  neutraliseStatements,
  quoteIdent,
  validateCopyLine,
  type CatalogTable,
  type TenantCatalog,
} from './catalog';
import {
  ARCHIVE_MAGIC,
  ARCHIVE_VERSION,
  HashCounter,
  archiveEncryptionKey,
  collectBody,
  createArchiveStream,
  decryptArchiveStream,
  hashesEqual,
  parseSegments,
  type ArchiveManifest,
  type ArchiveSegmentSource,
} from './archive';

export const TENANT_BACKUP_QUEUE = 'tenant-backup';
export type BackupScope = 'db_only' | 'db_files';

export interface TenantBackupJobData {
  operation: 'backup' | 'restore';
  backupId: string;
  tenantId: string;
  tenantSlug?: string;
}

const MANUAL_TYPE = 'manual';
const SNAPSHOT_TYPE = 'tenant_snapshot';
const ACTIVE_STATUSES = ['pending', 'running', 'restoring'];
const MAX_MANUAL_BACKUPS = 10;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DOWNLOAD_TICKET_TTL_MS = 15 * 60 * 1000;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Minimal COPY streams over the `pg` driver (the pg-copy-streams pattern:
 * subclass Query and consume/produce CopyData messages). This keeps
 * export and restore on ONE session — REPEATABLE READ snapshot for
 * export, single transaction for restore — with exact per-table
 * segmentation and backpressure, and no new dependency. A psql
 * subprocess cannot segment COPY TO STDOUT output per table without
 * count/marker heuristics, so the in-process stream is the safer pipe.
 */
class CopyToQuery extends (Query as any) {
  constructor(
    sql: string,
    private readonly stream: CopyToStream,
  ) {
    super(sql);
  }
  handleCopyData(msg: { chunk: Buffer }, connection: any): void {
    this.stream.connection = connection;
    if (!this.stream.push(msg.chunk)) connection.stream.pause();
  }
  handleCommandComplete(msg: unknown, connection: any): void {
    super.handleCommandComplete?.(msg, connection);
    this.stream.push(null);
  }
  handleError(err: Error): void {
    this.stream.destroy(err);
  }
}

class CopyToStream extends Readable {
  connection: any = null;
  constructor(client: Client, sql: string) {
    super();
    client.query(new CopyToQuery(sql, this) as any);
  }
  _read(): void {
    this.connection?.stream?.resume?.();
  }
}

class CopyFromQuery extends (Query as any) {
  constructor(
    sql: string,
    private readonly stream: CopyFromStream,
  ) {
    super(sql);
  }
  handleCopyInResponse(connection: any): void {
    this.stream.onCopyIn(connection);
  }
  handleError(err: Error): void {
    this.stream.destroy(err);
  }
}

class CopyFromStream extends Writable {
  private connection: any = null;
  private pending: Array<{
    chunk: Buffer;
    cb: (err?: Error | null) => void;
  }> = [];
  private finalCb: ((err?: Error | null) => void) | null = null;
  readonly done: Promise<void>;

  constructor(client: Client, sql: string) {
    super();
    const query = new CopyFromQuery(sql, this);
    this.done = new Promise<void>((resolve, reject) => {
      query.on('end', () => resolve());
      this.on('error', reject);
    });
    // Avoid unhandled rejection when the caller only awaits pipeline().
    this.done.catch(() => undefined);
    client.query(query as any);
  }

  onCopyIn(connection: any): void {
    this.connection = connection;
    for (const { chunk, cb } of this.pending.splice(0)) {
      connection.sendCopyFromChunk(chunk);
      cb();
    }
    if (this.finalCb) this.finishCopy();
  }

  _write(
    chunk: Buffer,
    _enc: BufferEncoding,
    cb: (err?: Error | null) => void,
  ): void {
    if (!this.connection) {
      this.pending.push({ chunk, cb });
      return;
    }
    this.connection.sendCopyFromChunk(chunk);
    cb();
  }

  _final(cb: (err?: Error | null) => void): void {
    this.finalCb = cb;
    if (this.connection) this.finishCopy();
  }

  private finishCopy(): void {
    const cb = this.finalCb;
    this.finalCb = null;
    this.connection.endCopyFrom();
    this.done.then(
      () => cb?.(),
      (err) => cb?.(err as Error),
    );
  }

  _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    if (err && this.connection) {
      try {
        this.connection.sendCopyFail(err.message.slice(0, 200));
      } catch {
        // Connection already gone; the transaction will roll back.
      }
    }
    cb(err);
  }
}

/** Split a byte stream into COPY lines, validating each before passing. */
class CopyLineValidator extends Transform {
  private tail = Buffer.alloc(0);
  rows = 0;

  constructor(
    private readonly table: CatalogTable,
    private readonly tenantId: string,
  ) {
    super();
  }

  _transform(
    chunk: Buffer,
    _enc: BufferEncoding,
    cb: (err?: Error | null, data?: Buffer) => void,
  ): void {
    try {
      const all = Buffer.concat([this.tail, chunk]);
      let start = 0;
      for (let i = 0; i < all.length; i++) {
        if (all[i] === 0x0a) {
          const line = all.subarray(start, i).toString('utf8');
          if (line.length > 0) {
            validateCopyLine(line, {
              table: this.table,
              tenantId: this.tenantId,
            });
            this.rows++;
          }
          start = i + 1;
        }
      }
      this.tail = all.subarray(start);
      cb(null, chunk);
    } catch (err) {
      cb(err as Error);
    }
  }

  _flush(cb: (err?: Error | null) => void): void {
    if (this.tail.length > 0) {
      cb(
        new Error(
          `Restore validation: ${this.table.name} segment is truncated`,
        ),
      );
      return;
    }
    cb();
  }
}

function safeError(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 1000);
}

@Injectable()
export class TenantBackupService {
  private readonly logger = new Logger(TenantBackupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    @InjectQueue(TENANT_BACKUP_QUEUE)
    private readonly queue: Queue<TenantBackupJobData>,
    @Optional() private readonly activity?: ActivityLogsService,
    // Dual-path Drizzle reads ('backup.reads', packet15-H).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private readonly closureFlags?: ClosureFlagsService,
  ) {
    this.drizzleReads = database
      ? new BackupDrizzleRepository(database)
      : undefined;
    this.drizzleJobs = database
      ? new TenantBackupDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleReads?: BackupDrizzleRepository;
  private readonly drizzleJobs?: TenantBackupDrizzleRepository;

  /** Packet33-B 'tenant-backup.jobs' selection (flag OFF). */
  private jobsDrizzle() {
    return selectTenantBackupJobs(this.closureFlags, this.drizzleJobs);
  }

  /** BackupJob delegate; new fields are cast until the mirror schema lands. */
  private get jobs(): any {
    return (this.prisma as any).backupJob;
  }

  /**
   * Only tenant-backup rows are visible here. Legacy ops backups share
   * type='manual' but have no manifest marker, so they can never be
   * listed, downloaded, deleted or restored through the tenant surface.
   */
  private tenantBackupWhere(extra: Record<string, unknown> = {}) {
    return {
      type: { in: [MANUAL_TYPE, SNAPSHOT_TYPE] },
      manifest: { not: null },
      ...extra,
    };
  }

  private serialize(row: any) {
    return {
      id: row.id,
      type: row.type,
      scope: row.scope,
      status: row.status,
      progress: row.progress ?? 0,
      stage: row.stage ?? null,
      fileSize: row.fileSize != null ? row.fileSize.toString() : null,
      dbDumpSize: row.dbDumpSize != null ? row.dbDumpSize.toString() : null,
      filesSize: row.filesSize != null ? row.filesSize.toString() : null,
      checksum: row.checksum ?? null,
      locked: row.locked ?? false,
      errorMessage: row.errorMessage ?? null,
      createdBy: row.createdBy ?? null,
      expiresAt: row.expiresAt ?? null,
      manifest: row.manifest ?? null,
      createdAt: row.createdAt,
      startedAt: row.startedAt ?? null,
      completedAt: row.completedAt ?? null,
    };
  }

  async list() {
    const drizzle = selectBackupReads(
      this.closureFlags,
      this.drizzleReads,
      'TenantBackupModule',
    );
    const rows = drizzle
      ? await drizzle.repository.listTenantBackups(drizzle.tenantId)
      : await this.jobs.findMany({
          where: this.tenantBackupWhere(),
          orderBy: { createdAt: 'desc' },
          take: 100,
        });
    return { items: rows.map((r: any) => this.serialize(r)) };
  }

  private async getRow(id: string): Promise<any> {
    const drizzle = this.jobsDrizzle();
    const row = drizzle
      ? await drizzle.repository.getRow(drizzle.tenantId, id)
      : await this.jobs.findFirst({
          where: this.tenantBackupWhere({ id }),
        });
    if (!row) throw new NotFoundException('Backup not found');
    return row;
  }

  async get(id: string) {
    return this.serialize(await this.getRow(id));
  }

  async create(scope: BackupScope, user: any) {
    const tenant = requireTenant();
    if (scope !== 'db_only' && scope !== 'db_files') {
      throw new BadRequestException('scope must be db_only or db_files');
    }
    // Fail closed before creating a row that can never succeed.
    archiveEncryptionKey();
    if (!process.env.TENANT_DATABASE_URL) {
      throw new BadRequestException(
        'Tenant backup is not configured (TENANT_DATABASE_URL)',
      );
    }
    const drizzleCreate = this.jobsDrizzle();
    let row: any;
    if (drizzleCreate) {
      row = await drizzleCreate.repository.createJob(drizzleCreate.tenantId, {
        scope,
        createdBy: user?.userId ?? user?.id ?? null,
        expiresAt: new Date(Date.now() + RETENTION_MS),
        manifest: {
          format: ARCHIVE_MAGIC,
          version: ARCHIVE_VERSION,
          pending: true,
        },
      });
      if (!row) {
        throw new ConflictException(
          'A backup or restore is already in progress for this tenant',
        );
      }
    } else {
      row = await (this.prisma as any).$transaction(async (tx: any) => {
        await tx.$executeRawUnsafe(
          `SELECT pg_advisory_xact_lock(hashtext($1))`,
          `tenant-backup:${tenant.tenantId}`,
        );
        const active = await tx.backupJob.findFirst({
          where: this.tenantBackupWhere({
            status: { in: ACTIVE_STATUSES },
          }),
          select: { id: true },
        });
        if (active) {
          throw new ConflictException(
            'A backup or restore is already in progress for this tenant',
          );
        }
        return tx.backupJob.create({
          data: {
            type: MANUAL_TYPE,
            scope,
            status: 'pending',
            progress: 0,
            stage: null,
            createdBy: user?.userId ?? user?.id ?? null,
            expiresAt: new Date(Date.now() + RETENTION_MS),
            manifest: {
              format: ARCHIVE_MAGIC,
              version: ARCHIVE_VERSION,
              pending: true,
            },
          },
        });
      });
    }
    try {
      await this.queue.add(
        'backup',
        tenantJobPayload({ operation: 'backup' as const, backupId: row.id }),
        {
          jobId: `tenant-backup-${row.id}`,
          attempts: 1,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    } catch (err) {
      const drizzleFail = this.jobsDrizzle();
      await (
        drizzleFail
          ? drizzleFail.repository.markCreateQueueFailed(
              drizzleFail.tenantId,
              row.id,
              safeError(err),
            )
          : this.jobs.update({
              where: { id: row.id },
              data: { status: 'failed', errorMessage: safeError(err) },
            })
      ).catch(() => undefined);
      throw err;
    }
    await this.recordActivity(user, 'tenant-backup.create', row.id, scope);
    return this.serialize(row);
  }

  async remove(id: string, user: any) {
    const row = await this.getRow(id);
    if (row.locked) {
      throw new ConflictException(
        'Backup is locked; unlock it before deleting',
      );
    }
    if (ACTIVE_STATUSES.includes(row.status)) {
      throw new ConflictException('Backup is in progress');
    }
    if (row.fileKey) await this.storage.deleteBackup(row.fileKey);
    const drizzleRemove = this.jobsDrizzle();
    if (drizzleRemove) {
      const deleted = await drizzleRemove.repository.deleteJob(
        drizzleRemove.tenantId,
        id,
      );
      if (!deleted) {
        throw new ConflictException(
          'Backup changed before it could be deleted',
        );
      }
    } else {
      await this.jobs.delete({ where: { id } });
    }
    await this.recordActivity(user, 'tenant-backup.delete', id, row.scope);
    return { id, deleted: true };
  }

  async setLocked(id: string, locked: boolean | undefined, user: any) {
    const drizzle = selectBackupWrites(
      this.closureFlags,
      this.drizzleReads,
      'TenantBackupModule',
    );
    if (drizzle) {
      const out = await drizzle.repository.setTenantBackupLockedWrite(
        drizzle.tenantId,
        id,
        locked,
        RETENTION_MS,
      );
      if (!out) throw new NotFoundException('Backup not found');
      await this.recordActivity(
        user,
        out.next ? 'tenant-backup.lock' : 'tenant-backup.unlock',
        id,
        out.row.scope,
      );
      return this.serialize(out.row);
    }
    const row = await this.getRow(id);
    const next = locked ?? !row.locked;
    const updated = await this.jobs.update({
      where: { id },
      data: {
        locked: next,
        // Locked backups are exempt from expiry; unlocking a manual
        // backup restarts its 30-day retention window.
        expiresAt: next
          ? null
          : row.type === MANUAL_TYPE
            ? new Date(Date.now() + RETENTION_MS)
            : row.expiresAt,
      },
    });
    await this.recordActivity(
      user,
      next ? 'tenant-backup.lock' : 'tenant-backup.unlock',
      id,
      row.scope,
    );
    return this.serialize(updated);
  }

  private downloadSecret(): string {
    const secret =
      process.env.BACKUP_DOWNLOAD_SECRET ||
      process.env.JWT_SECRET ||
      process.env.INTERNAL_SERVICE_SECRET ||
      '';
    if (!secret) {
      throw new BadRequestException(
        'Backup download signing secret is not configured',
      );
    }
    return secret;
  }

  async createDownloadTicket(id: string, user: any) {
    const tenant = requireTenant();
    const row = await this.getRow(id);
    if (row.status !== 'completed' || !row.fileKey) {
      throw new BadRequestException('Backup file is not available');
    }
    const exp = Date.now() + DOWNLOAD_TICKET_TTL_MS;
    const payload = Buffer.from(
      JSON.stringify({
        backupId: id,
        tenantId: tenant.tenantId,
        exp,
        nonce: randomUUID(),
      }),
    ).toString('base64url');
    const signature = createHmac('sha256', this.downloadSecret())
      .update(payload)
      .digest('base64url');
    await this.recordActivity(
      user,
      'tenant-backup.download-ticket',
      id,
      row.scope,
    );
    return {
      url: `/api/tenant-backup/download?ticket=${payload}.${signature}`,
      expiresAt: new Date(exp).toISOString(),
    };
  }

  /** Ticket-bound download: HMAC payload carries tenant + backup. */
  async downloadByTicket(ticket: string) {
    const tenant = requireTenant();
    const [payload, signature, extra] = (ticket ?? '').split('.');
    if (!payload || !signature || extra) {
      throw new BadRequestException('Invalid download ticket');
    }
    const expected = createHmac('sha256', this.downloadSecret())
      .update(payload)
      .digest();
    const supplied = Buffer.from(signature, 'base64url');
    if (
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    ) {
      throw new BadRequestException('Invalid download ticket');
    }
    let decoded: { backupId?: string; tenantId?: string; exp?: number };
    try {
      decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      throw new BadRequestException('Invalid download ticket');
    }
    if (
      !decoded.backupId ||
      decoded.tenantId !== tenant.tenantId ||
      !Number.isFinite(decoded.exp) ||
      decoded.exp! < Date.now()
    ) {
      throw new BadRequestException('Expired or invalid download ticket');
    }
    const row = await this.getRow(decoded.backupId);
    if (row.status !== 'completed' || !row.fileKey) {
      throw new BadRequestException('Backup file is not available');
    }
    return {
      stream: await this.storage.readBackupStream(row.fileKey),
      filename: `tenant-backup-${row.id}.ecobak`,
      size: row.fileSize != null ? Number(row.fileSize) : undefined,
    };
  }

  async requestRestore(
    id: string,
    dto: { confirmSlug?: string; scope?: string },
    user: any,
  ) {
    const tenant = requireTenant();
    if (!dto?.confirmSlug || dto.confirmSlug !== tenant.slug) {
      throw new BadRequestException(
        'confirmSlug must match your store slug to restore',
      );
    }
    const row = await this.getRow(id);
    if (row.status !== 'completed' || !row.fileKey) {
      throw new BadRequestException('Only a completed backup can be restored');
    }
    if (dto.scope && dto.scope !== row.scope) {
      throw new BadRequestException(
        `Backup scope is ${row.scope}; restore scope must match`,
      );
    }
    const drizzleRestore = this.jobsDrizzle();
    if (drizzleRestore) {
      const claim = await drizzleRestore.repository.claimRestore(
        drizzleRestore.tenantId,
        id,
      );
      if (claim === 'active') {
        throw new ConflictException(
          'A backup or restore is already in progress for this tenant',
        );
      }
      if (claim !== 'ok') {
        throw new ConflictException(
          'Backup changed before restore could start',
        );
      }
    } else {
      await (this.prisma as any).$transaction(async (tx: any) => {
        await tx.$executeRawUnsafe(
          `SELECT pg_advisory_xact_lock(hashtext($1))`,
          `tenant-backup:${tenant.tenantId}`,
        );
        const active = await tx.backupJob.findFirst({
          where: this.tenantBackupWhere({
            status: { in: ACTIVE_STATUSES },
          }),
          select: { id: true },
        });
        if (active) {
          throw new ConflictException(
            'A backup or restore is already in progress for this tenant',
          );
        }
        const claimed = await tx.backupJob.updateMany({
          where: { id, status: 'completed' },
          data: {
            status: 'restoring',
            progress: 0,
            stage: 'verifying',
            errorMessage: null,
          },
        });
        if (claimed.count !== 1) {
          throw new ConflictException(
            'Backup changed before restore could start',
          );
        }
      });
    }
    try {
      await this.queue.add(
        'restore',
        tenantJobPayload({ operation: 'restore' as const, backupId: id }),
        {
          jobId: `tenant-backup-restore-${id}`,
          attempts: 1,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    } catch (err) {
      const drizzleFail = this.jobsDrizzle();
      await (
        drizzleFail
          ? drizzleFail.repository.markRestoreQueueFailed(
              drizzleFail.tenantId,
              id,
              safeError(err),
            )
          : this.jobs.update({
              where: { id },
              data: {
                status: 'completed',
                stage: null,
                errorMessage: safeError(err),
              },
            })
      ).catch(() => undefined);
      throw err;
    }
    await this.recordActivity(
      user,
      'tenant-backup.restore-request',
      id,
      row.scope,
    );
    return { id, status: 'restoring' };
  }

  private async recordActivity(
    user: any,
    action: string,
    entityId: string,
    scope: string,
  ): Promise<void> {
    if (!this.activity) return;
    try {
      await this.activity.record({
        actorUserId: user?.userId ?? user?.id ?? null,
        actorName: user?.name || user?.email || 'admin',
        actorEmail: user?.email ?? null,
        actorRole: user?.role ?? null,
        action,
        category: 'Settings',
        entityType: 'tenant-backup',
        entityId,
        summary: `${action} (${scope})`,
      });
    } catch (err) {
      this.logger.warn(`activity record failed: ${safeError(err)}`);
    }
  }

  private async setProgress(
    id: string,
    progress: number,
    stage: string | null,
  ): Promise<void> {
    const clamped = Math.max(0, Math.min(100, Math.round(progress)));
    const drizzle = this.jobsDrizzle();
    await (
      drizzle
        ? drizzle.repository.setProgress(drizzle.tenantId, id, clamped, stage)
        : this.jobs.update({
            where: { id },
            data: { progress: clamped, stage },
          })
    ).catch(() => undefined);
  }

  /**
   * Tenant-role session: TENANT_DATABASE_URL only (never the owner /
   * DATABASE_URL role), bypass-RLS and superuser both refused, tenant
   * GUC pinned for the whole session.
   */
  private async connectTenantClient(tenantId: string): Promise<Client> {
    if (!UUID_RE.test(tenantId)) throw new Error('Invalid tenant id');
    const connectionString = process.env.TENANT_DATABASE_URL;
    if (!connectionString) {
      throw new Error('TENANT_DATABASE_URL is required for tenant backup');
    }
    const client = new Client({
      connectionString,
      options: `-c app.tenant_id=${tenantId}`,
      statement_timeout: 0,
    } as any);
    await client.connect();
    try {
      const res = await client.query(
        `SELECT rolbypassrls, rolsuper,
                current_setting('app.tenant_id', true) AS tenant_id
           FROM pg_roles WHERE rolname = current_user`,
      );
      const row = res.rows[0];
      if (!row || row.rolbypassrls || row.rolsuper) {
        throw new Error(
          'Tenant backup refused: TENANT_DATABASE_URL role can bypass RLS',
        );
      }
      if (row.tenant_id !== tenantId) {
        throw new Error('Tenant backup refused: tenant context mismatch');
      }
    } catch (err) {
      await client.end().catch(() => undefined);
      throw err;
    }
    return client;
  }

  /** Processor entry: run one backup job to completion. */
  async runBackup(backupId: string): Promise<void> {
    const tenant = requireTenant();
    const drizzleClaim = this.jobsDrizzle();
    const claimedCount = drizzleClaim
      ? (await drizzleClaim.repository.claimRunBackup(
          drizzleClaim.tenantId,
          backupId,
          new Date(),
        ))
        ? 1
        : 0
      : (
          await this.jobs.updateMany({
            where: { id: backupId, status: 'pending' },
            data: {
              status: 'running',
              startedAt: new Date(),
              progress: 1,
              stage: 'verifying',
            },
          })
        ).count;
    if (claimedCount !== 1) {
      this.logger.warn(`tenant backup ${backupId} not pending; skipping`);
      return;
    }
    const row = await this.getRow(backupId);
    try {
      await this.exportArchive(row, tenant.tenantId);
      await this.enforceRetention().catch((err) =>
        this.logger.warn(`retention pass failed: ${safeError(err)}`),
      );
    } catch (err) {
      const drizzleFail = this.jobsDrizzle();
      await (
        drizzleFail
          ? drizzleFail.repository.markRunBackupFailed(
              drizzleFail.tenantId,
              backupId,
              safeError(err),
              new Date(),
            )
          : this.jobs.update({
              where: { id: backupId },
              data: {
                status: 'failed',
                stage: null,
                errorMessage: safeError(err),
                completedAt: new Date(),
              },
            })
      ).catch(() => undefined);
      throw err;
    }
  }

  private tenantFilePrefixes(tenantId: string): string[] {
    return [`tenants/${tenantId}/`, `t/${tenantId}/`];
  }

  private isExcludedFileKey(key: string, tenantId: string): boolean {
    // Backup-category objects are never nested inside a tenant backup.
    return (
      key.startsWith(`tenants/${tenantId}/backups/`) ||
      key.startsWith(`t/${tenantId}/backups/`) ||
      key.includes('/private-local/') ||
      key.includes('/private-r2/')
    );
  }

  private async exportArchive(row: any, tenantId: string): Promise<void> {
    const key = archiveEncryptionKey();
    const client = await this.connectTenantClient(tenantId);
    const fileKey = this.storage.createBackupKey(
      `tenants/${tenantId}`,
      `${row.id}.ecobak`,
    );
    let inTxn = false;
    try {
      const catalog = await fetchCatalog(client);
      await client.query(
        'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',
      );
      inTxn = true;
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
        tenantId,
      ]);

      const manifest: ArchiveManifest = {
        tenantId,
        scope: row.scope,
        backupId: row.id,
        createdAt: new Date().toISOString(),
        schemaFingerprint: catalog.fingerprint,
        tables: {},
        files: [],
      };
      const service = this;
      async function* segments(): AsyncGenerator<ArchiveSegmentSource> {
        yield {
          header: { kind: 'meta' },
          body: Readable.from([
            Buffer.from(
              JSON.stringify({
                tenantId,
                scope: row.scope,
                backupId: row.id,
                type: row.type,
                createdAt: manifest.createdAt,
                schemaFingerprint: catalog.fingerprint,
                tables: catalog.exportTables.map((t) => t.name),
              }),
            ),
          ]),
        };
        const total = catalog.exportTables.length;
        for (let i = 0; i < total; i++) {
          const table = catalog.exportTables[i];
          // Progress only advances at table boundaries (a single
          // table COPY has no known denominator), so name the table
          // being dumped: a frozen % then shows exactly where it is
          // waiting instead of looking hung at a bare number.
          await service.setProgress(
            row.id,
            5 + (55 * i) / Math.max(1, total),
            `dumping ${i + 1}/${total} ${table.name}`,
          );
          const counter = new HashCounter();
          const copy = new CopyToStream(client, exportCopySql(table, tenantId));
          copy.on('error', (err) => counter.destroy(err));
          const body = copy.pipe(counter);
          yield { header: { kind: 'table', name: table.name }, body };
          manifest.tables[table.name] = {
            rows: counter.newlines,
            bytes: counter.bytes,
            sha256: counter.digestHex(),
          };
        }
        if (row.scope === 'db_files') {
          await service.setProgress(row.id, 65, 'archiving');
          for (const prefix of service.tenantFilePrefixes(tenantId)) {
            for await (const entry of service.storage.listKeys(prefix)) {
              if (service.isExcludedFileKey(entry.key, tenantId)) continue;
              const counter = new HashCounter();
              const source = await service.storage.readStream(entry.key);
              source.on('error', (err) => counter.destroy(err));
              yield {
                header: { kind: 'file', key: entry.key },
                body: source.pipe(counter),
              };
              manifest.files.push({
                key: entry.key,
                bytes: counter.bytes,
                sha256: counter.digestHex(),
              });
            }
          }
        }
        await service.setProgress(row.id, 90, 'uploading');
        yield {
          header: { kind: 'manifest' },
          body: Readable.from([Buffer.from(JSON.stringify(manifest))]),
        };
      }

      const archive = createArchiveStream({
        header: {
          tenantId,
          scope: row.scope,
          backupId: row.id,
          createdAt: manifest.createdAt,
        },
        key,
        segments: segments(),
      });
      const outer = new HashCounter();
      archive.on('error', (err) => outer.destroy(err));
      await this.storage.storeBackupStream(
        fileKey,
        archive.pipe(outer),
        'application/octet-stream',
      );
      await client.query('COMMIT');
      inTxn = false;

      const dbDumpSize = Object.values(manifest.tables).reduce(
        (sum, t) => sum + t.bytes,
        0,
      );
      const filesSize = manifest.files.reduce((sum, f) => sum + f.bytes, 0);
      const drizzleComplete = this.jobsDrizzle();
      if (drizzleComplete) {
        await drizzleComplete.repository.completeExport(
          drizzleComplete.tenantId,
          row.id,
          {
            fileKey,
            fileSize: BigInt(outer.bytes),
            checksum: outer.digestHex(),
            dbDumpSize: BigInt(dbDumpSize),
            filesSize: row.scope === 'db_files' ? BigInt(filesSize) : null,
            manifest: {
              format: ARCHIVE_MAGIC,
              version: ARCHIVE_VERSION,
              ...manifest,
            },
            completedAt: new Date(),
          },
        );
      } else {
        await this.jobs.update({
          where: { id: row.id },
          data: {
            status: 'completed',
            progress: 100,
            stage: null,
            fileKey,
            fileSize: BigInt(outer.bytes),
            checksum: outer.digestHex(),
            dbDumpSize: BigInt(dbDumpSize),
            filesSize: row.scope === 'db_files' ? BigInt(filesSize) : null,
            manifest: {
              format: ARCHIVE_MAGIC,
              version: ARCHIVE_VERSION,
              ...manifest,
            },
            errorMessage: null,
            completedAt: new Date(),
          },
        });
      }
      this.logger.log(
        `tenant backup ${row.id} completed (${outer.bytes} bytes, ${Object.keys(manifest.tables).length} tables, ${manifest.files.length} files)`,
      );
    } catch (err) {
      if (inTxn) await client.query('ROLLBACK').catch(() => undefined);
      await this.storage.deleteBackup(fileKey).catch(() => undefined);
      throw err;
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  /**
   * Retention: unlocked manual backups expire after 30 days and at most
   * 10 are kept (oldest first out). Locked backups and safety snapshots
   * are exempt. Runs after each completed backup; failures only log.
   */
  private async enforceRetention(): Promise<void> {
    const now = new Date();
    const drizzleRetention = this.jobsDrizzle();
    const rows: any[] = drizzleRetention
      ? await drizzleRetention.repository.retentionRows(
          drizzleRetention.tenantId,
        )
      : await this.jobs.findMany({
          where: this.tenantBackupWhere({
            type: MANUAL_TYPE,
            locked: false,
            status: { in: ['completed', 'failed'] },
          }),
          orderBy: { createdAt: 'desc' },
        });
    const doomed: any[] = [];
    const kept: any[] = [];
    for (const row of rows) {
      if (row.expiresAt && row.expiresAt < now) doomed.push(row);
      else kept.push(row);
    }
    // Excess beyond the newest 10 completed manual backups.
    const completed = kept.filter((r) => r.status === 'completed');
    for (const row of completed.slice(MAX_MANUAL_BACKUPS)) doomed.push(row);
    for (const row of doomed) {
      if (row.fileKey) {
        await this.storage.deleteBackup(row.fileKey).catch(() => undefined);
      }
      await (
        drizzleRetention
          ? drizzleRetention.repository.deleteRetentionJob(
              drizzleRetention.tenantId,
              row.id,
            )
          : this.jobs.delete({ where: { id: row.id } })
      ).catch(() => undefined);
    }
    if (doomed.length) {
      this.logger.log(
        `tenant backup retention removed ${doomed.length} backup(s)`,
      );
    }
  }

  /** Processor entry: verify, snapshot, then restore one backup. */
  async runRestore(backupId: string): Promise<void> {
    const tenant = requireTenant();
    const row = await this.getRow(backupId);
    if (row.status !== 'restoring' || !row.fileKey) {
      this.logger.warn(
        `tenant restore ${backupId} not in restoring state; skipping`,
      );
      return;
    }
    const workDir = await mkdtemp(join(tmpdir(), 'ecobak-'));
    const framedPath = join(workDir, 'archive.framed');
    try {
      await this.setProgress(backupId, 5, 'verifying');
      const catalog = await this.withCatalog(tenant.tenantId);
      const manifest = await this.decryptAndVerify(
        row,
        tenant.tenantId,
        catalog,
        framedPath,
      );

      // Mandatory safety snapshot of the CURRENT state, same scope,
      // locked. Restore aborts if the snapshot cannot be taken.
      await this.setProgress(backupId, 15, 'dumping');
      const drizzleSnapshot = this.jobsDrizzle();
      const snapshot: any = drizzleSnapshot
        ? await drizzleSnapshot.repository.createSnapshot(
            drizzleSnapshot.tenantId,
            {
              scope: row.scope,
              createdBy: row.createdBy ?? null,
              manifest: {
                format: ARCHIVE_MAGIC,
                version: ARCHIVE_VERSION,
                pending: true,
                snapshotOf: backupId,
              },
            },
          )
        : await this.jobs.create({
            data: {
              type: SNAPSHOT_TYPE,
              scope: row.scope,
              status: 'pending',
              progress: 0,
              locked: true,
              expiresAt: null,
              createdBy: row.createdBy ?? null,
              manifest: {
                format: ARCHIVE_MAGIC,
                version: ARCHIVE_VERSION,
                pending: true,
                snapshotOf: backupId,
              },
            },
          });
      try {
        await this.runBackup(snapshot.id);
      } catch (err) {
        throw new Error(
          `Restore aborted: safety snapshot failed: ${safeError(err)}`,
        );
      }
      const snapshotRow = await this.getRow(snapshot.id);
      if (snapshotRow.status !== 'completed') {
        throw new Error('Restore aborted: safety snapshot did not complete');
      }

      await this.setProgress(backupId, 45, 'restoring');
      await this.restoreDatabase(
        tenant.tenantId,
        catalog,
        manifest,
        framedPath,
      );

      if (row.scope === 'db_files') {
        await this.setProgress(backupId, 85, 'archiving');
        await this.restoreFiles(tenant.tenantId, manifest, framedPath);
      }

      const drizzleDone = this.jobsDrizzle();
      if (drizzleDone) {
        await drizzleDone.repository.completeRestore(
          drizzleDone.tenantId,
          backupId,
        );
      } else {
        await this.jobs.update({
          where: { id: backupId },
          data: {
            status: 'completed',
            progress: 100,
            stage: null,
            errorMessage: null,
          },
        });
      }
      this.logger.log(
        `tenant restore ${backupId} completed (snapshot ${snapshot.id})`,
      );
    } catch (err) {
      const drizzleFail = this.jobsDrizzle();
      await (
        drizzleFail
          ? drizzleFail.repository.failRestore(
              drizzleFail.tenantId,
              backupId,
              `Restore failed: ${safeError(err)}`,
            )
          : this.jobs.update({
              where: { id: backupId },
              data: {
                status: 'completed',
                stage: null,
                errorMessage: `Restore failed: ${safeError(err)}`,
              },
            })
      ).catch(() => undefined);
      throw err;
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }

  private async withCatalog(tenantId: string): Promise<TenantCatalog> {
    const client = await this.connectTenantClient(tenantId);
    try {
      return await fetchCatalog(client);
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  /**
   * Decrypt to a temp file (GCM tag verified by full consumption), then
   * verify manifest, tenant binding, schema fingerprint, every segment
   * hash/row count, and every COPY row's tenant/secret rules — all
   * before the safety snapshot and long before any DELETE.
   */
  private async decryptAndVerify(
    row: any,
    tenantId: string,
    catalog: TenantCatalog,
    framedPath: string,
  ): Promise<ArchiveManifest> {
    const source = await this.storage.readBackupStream(row.fileKey);
    const { header, framed } = await decryptArchiveStream(
      source,
      archiveEncryptionKey(),
    );
    if (header.tenantId !== tenantId) {
      throw new Error('Archive belongs to a different tenant');
    }
    if (header.scope !== row.scope || header.backupId !== row.id) {
      throw new Error('Archive header does not match the backup record');
    }
    await pipeline(framed, createWriteStream(framedPath, { flags: 'wx' }));

    const tableByName = new Map(catalog.exportTables.map((t) => [t.name, t]));
    const seenTables = new Set<string>();
    const seenFiles = new Set<string>();
    const tableStats = new Map<
      string,
      { rows: number; bytes: number; sha256: string }
    >();
    const fileStats: ArchiveManifest['files'] = [];
    let manifest: ArchiveManifest | null = null;
    let sawMeta = false;

    for await (const segment of parseSegments(createReadStream(framedPath))) {
      if (segment.header.kind === 'meta') {
        const meta = JSON.parse(
          (await collectBody(segment.body)).toString('utf8'),
        );
        if (meta.tenantId !== tenantId) {
          throw new Error('Archive meta belongs to a different tenant');
        }
        sawMeta = true;
      } else if (segment.header.kind === 'table') {
        const name = segment.header.name ?? '';
        const table = tableByName.get(name);
        if (!table) throw new Error(`Archive contains unknown table ${name}`);
        if (seenTables.has(name)) {
          throw new Error(`Archive contains duplicate table ${name}`);
        }
        seenTables.add(name);
        const counter = new HashCounter();
        const validator = new CopyLineValidator(table, tenantId);
        await pipeline(
          Readable.from(segment.body),
          validator,
          counter,
          new Writable({
            write(_c, _e, cb) {
              cb();
            },
          }),
        );
        tableStats.set(name, {
          rows: validator.rows,
          bytes: counter.bytes,
          sha256: counter.digestHex(),
        });
      } else if (segment.header.kind === 'file') {
        const fileKey = segment.header.key ?? '';
        const prefixes = this.tenantFilePrefixes(tenantId);
        if (
          !prefixes.some((p) => fileKey.startsWith(p)) ||
          this.isExcludedFileKey(fileKey, tenantId) ||
          fileKey.split('/').some((p) => !p || p === '.' || p === '..')
        ) {
          throw new Error(`Archive contains unsafe file key ${fileKey}`);
        }
        if (seenFiles.has(fileKey)) {
          throw new Error(`Archive contains duplicate file ${fileKey}`);
        }
        seenFiles.add(fileKey);
        const counter = new HashCounter();
        await pipeline(
          Readable.from(segment.body),
          counter,
          new Writable({
            write(_c, _e, cb) {
              cb();
            },
          }),
        );
        fileStats.push({
          key: fileKey,
          bytes: counter.bytes,
          sha256: counter.digestHex(),
        });
      } else if (segment.header.kind === 'manifest') {
        manifest = JSON.parse(
          (await collectBody(segment.body)).toString('utf8'),
        ) as ArchiveManifest;
      } else {
        throw new Error(`Unknown archive segment kind ${segment.header.kind}`);
      }
    }

    if (!sawMeta || !manifest) {
      throw new Error('Archive is missing meta or manifest segment');
    }
    if (manifest.tenantId !== tenantId || manifest.backupId !== row.id) {
      throw new Error('Archive manifest does not match this tenant/backup');
    }
    if (manifest.schemaFingerprint !== catalog.fingerprint) {
      throw new Error(
        'Archive schema fingerprint does not match the current schema; restore refused',
      );
    }
    if (seenTables.size !== catalog.exportTables.length) {
      throw new Error('Archive table set does not match the current schema');
    }
    for (const table of catalog.exportTables) {
      const expected = manifest.tables[table.name];
      const actual = tableStats.get(table.name);
      if (!expected || !actual) {
        throw new Error(`Archive manifest is missing table ${table.name}`);
      }
      if (
        expected.rows !== actual.rows ||
        expected.bytes !== actual.bytes ||
        !hashesEqual(expected.sha256, actual.sha256)
      ) {
        throw new Error(`Archive checksum mismatch for table ${table.name}`);
      }
    }
    if (manifest.files.length !== fileStats.length) {
      throw new Error('Archive file list does not match its manifest');
    }
    const manifestFiles = new Map(manifest.files.map((f) => [f.key, f]));
    for (const file of fileStats) {
      const expected = manifestFiles.get(file.key);
      if (
        !expected ||
        expected.bytes !== file.bytes ||
        !hashesEqual(expected.sha256, file.sha256)
      ) {
        throw new Error(`Archive checksum mismatch for file ${file.key}`);
      }
    }
    if (row.scope === 'db_only' && fileStats.length > 0) {
      throw new Error('db_only archive unexpectedly contains files');
    }
    return manifest;
  }

  private stagingName(table: string): string {
    return `ecobak_stg_${table}`;
  }

  /**
   * Single-transaction database restore on the tenant-role session:
   * advisory lock, counter capture, staging COPY (validated again),
   * wipe clear + export tables, insert parents-first with deferred
   * nullable FKs nulled, fixups, counter merge-max, neutralisation,
   * count verification, commit. Any failure rolls everything back.
   */
  private async restoreDatabase(
    tenantId: string,
    catalog: TenantCatalog,
    manifest: ArchiveManifest,
    framedPath: string,
  ): Promise<void> {
    const deferredByTable = new Map<string, Set<string>>();
    for (const edge of catalog.deferredEdges) {
      const table = catalog.exportTables.find((t) => t.name === edge.table);
      if (!table || table.primaryKey.length === 0) {
        throw new Error(
          `Restore refused: deferred FK on ${edge.table} has no primary key for fixup`,
        );
      }
      const set = deferredByTable.get(edge.table) ?? new Set();
      for (const col of edge.fk.columns) set.add(col);
      deferredByTable.set(edge.table, set);
    }

    const client = await this.connectTenantClient(tenantId);
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
        tenantId,
      ]);
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `tenant-backup-restore:${tenantId}`,
      ]);

      const counters = COUNTER_TABLES.filter((c) =>
        catalog.exportTables.some((t) => t.name === c.table),
      );
      for (const counter of counters) {
        await client.query(
          `CREATE TEMP TABLE ${quoteIdent(`ecobak_ctr_${counter.table}`)} ON COMMIT DROP AS ` +
            `SELECT * FROM public.${quoteIdent(counter.table)} WHERE tenant_id = $1::uuid`,
          [tenantId],
        );
      }
      for (const table of catalog.exportTables) {
        await client.query(
          `CREATE TEMP TABLE ${quoteIdent(this.stagingName(table.name))} ` +
            `(LIKE public.${quoteIdent(table.name)} INCLUDING DEFAULTS) ON COMMIT DROP`,
        );
      }

      // Load staging from the verified archive (validate again in-stream).
      const tableByName = new Map(catalog.exportTables.map((t) => [t.name, t]));
      for await (const segment of parseSegments(createReadStream(framedPath))) {
        if (segment.header.kind !== 'table') {
          for await (const _ of segment.body) {
            // drain non-table segments
          }
          continue;
        }
        const table = tableByName.get(segment.header.name ?? '');
        if (!table) throw new Error('Archive table vanished during restore');
        const cols = exportColumns(table)
          .map((c) => quoteIdent(c.name))
          .join(', ');
        const validator = new CopyLineValidator(table, tenantId);
        const copyFrom = new CopyFromStream(
          client,
          `COPY ${quoteIdent(this.stagingName(table.name))} (${cols}) FROM STDIN`,
        );
        await pipeline(Readable.from(segment.body), validator, copyFrom);
        if (validator.rows !== manifest.tables[table.name]?.rows) {
          throw new Error(`Row count mismatch loading ${table.name}`);
        }
      }

      // Wipe: clear-on-restore first (locks reference export rows), then
      // export tables children-first. Preserve tables are untouched.
      for (const table of catalog.clearTables) {
        await client.query(
          `DELETE FROM public.${quoteIdent(table.name)} WHERE tenant_id = $1::uuid`,
          [tenantId],
        );
      }
      for (const table of [...catalog.exportTables].reverse()) {
        await client.query(
          `DELETE FROM public.${quoteIdent(table.name)} WHERE tenant_id = $1::uuid`,
          [tenantId],
        );
      }

      // Insert parents-first; deferred nullable FK columns start NULL.
      for (const table of catalog.exportTables) {
        const cols = exportColumns(table);
        const nulled = deferredByTable.get(table.name) ?? new Set();
        const colList = cols.map((c) => quoteIdent(c.name)).join(', ');
        const selectList = cols
          .map((c) =>
            nulled.has(c.name)
              ? `NULL::${c.type} AS ${quoteIdent(c.name)}`
              : quoteIdent(c.name),
          )
          .join(', ');
        await client.query(
          `INSERT INTO public.${quoteIdent(table.name)} (${colList}) ` +
            `SELECT ${selectList} FROM ${quoteIdent(this.stagingName(table.name))}`,
        );
      }
      // Phase 2: restore deferred FK values from staging.
      for (const edge of catalog.deferredEdges) {
        const table = tableByName.get(edge.table)!;
        const assignments = edge.fk.columns
          .map((c) => `${quoteIdent(c)} = s.${quoteIdent(c)}`)
          .join(', ');
        const join = table.primaryKey
          .map((c) => `t.${quoteIdent(c)} = s.${quoteIdent(c)}`)
          .join(' AND ');
        const notNull = edge.fk.columns
          .map((c) => `s.${quoteIdent(c)} IS NOT NULL`)
          .join(' OR ');
        await client.query(
          `UPDATE public.${quoteIdent(edge.table)} t SET ${assignments} ` +
            `FROM ${quoteIdent(this.stagingName(edge.table))} s ` +
            `WHERE ${join} AND (${notNull})`,
        );
      }

      // Counters never move backwards.
      for (const counter of counters) {
        const table = tableByName.get(counter.table)!;
        if (table.primaryKey.length === 0) continue;
        const conflict = table.primaryKey.map(quoteIdent).join(', ');
        const cols = exportColumns(table)
          .map((c) => quoteIdent(c.name))
          .join(', ');
        await client.query(
          `INSERT INTO public.${quoteIdent(counter.table)} (${cols}) ` +
            `SELECT ${cols} FROM ${quoteIdent(`ecobak_ctr_${counter.table}`)} ` +
            `ON CONFLICT (${conflict}) DO UPDATE SET ` +
            `${quoteIdent(counter.valueColumn)} = GREATEST(public.${quoteIdent(counter.table)}.${quoteIdent(counter.valueColumn)}, EXCLUDED.${quoteIdent(counter.valueColumn)})`,
        );
      }

      for (const statement of neutraliseStatements(catalog)) {
        await client.query(statement);
      }

      // Identity/serial sequences must advance past restored explicit
      // values, or the next insert collides. Best-effort per sequence:
      // the tenant role may not own every sequence, and a sequence that
      // cannot be reset must not abort an otherwise valid restore.
      const serialCols = await client.query(
        `SELECT c.relname AS table_name, a.attname AS column_name,
                pg_get_serial_sequence('public.' || quote_ident(c.relname), a.attname) AS seq
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_attribute a ON a.attrelid = c.oid
          WHERE n.nspname = 'public' AND c.relkind = 'r'
            AND a.attnum > 0 AND NOT a.attisdropped
            AND pg_get_serial_sequence('public.' || quote_ident(c.relname), a.attname) IS NOT NULL`,
      );
      const exportNames = new Set(catalog.exportTables.map((t) => t.name));
      for (const row of serialCols.rows) {
        if (!exportNames.has(row.table_name)) continue;
        const tableLit = String(row.table_name).replace(/'/g, "''");
        const columnLit = String(row.column_name).replace(/'/g, "''");
        await client.query(
          `DO $$ DECLARE maxv bigint; BEGIN
             EXECUTE format('SELECT COALESCE(MAX(%I), 0) FROM public.%I', '${columnLit}', '${tableLit}') INTO maxv;
             BEGIN
               PERFORM setval('${String(row.seq).replace(/'/g, "''")}', GREATEST(maxv, 1), maxv > 0);
             EXCEPTION WHEN insufficient_privilege THEN NULL;
             END;
           END $$`,
        );
      }

      // Final count verification inside the transaction.
      for (const table of catalog.exportTables) {
        const res = await client.query(
          `SELECT count(*)::bigint AS n FROM public.${quoteIdent(table.name)} WHERE tenant_id = $1::uuid`,
          [tenantId],
        );
        const actual = Number(res.rows[0].n);
        const expected = manifest.tables[table.name]?.rows ?? -1;
        const isCounter = counters.some((c) => c.table === table.name);
        if (isCounter ? actual < expected : actual !== expected) {
          throw new Error(
            `Restore count verification failed for ${table.name}: ${actual} != ${expected}`,
          );
        }
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  /**
   * File restore after DB success: overwrite archived keys, then delete
   * tenant files that are not in the archive (same exclusions as
   * export, so backup-category objects survive).
   */
  private async restoreFiles(
    tenantId: string,
    manifest: ArchiveManifest,
    framedPath: string,
  ): Promise<void> {
    const archived = new Set(manifest.files.map((f) => f.key));
    for await (const segment of parseSegments(createReadStream(framedPath))) {
      if (segment.header.kind !== 'file') {
        for await (const _ of segment.body) {
          // drain
        }
        continue;
      }
      const key = segment.header.key ?? '';
      await this.storage.storeRawStream(
        key,
        Readable.from(segment.body),
        mimeTypeForKey(key),
      );
    }
    for (const prefix of this.tenantFilePrefixes(tenantId)) {
      for await (const entry of this.storage.listKeys(prefix)) {
        if (archived.has(entry.key)) continue;
        if (this.isExcludedFileKey(entry.key, tenantId)) continue;
        await this.storage.delete(entry.key);
      }
    }
  }
}
