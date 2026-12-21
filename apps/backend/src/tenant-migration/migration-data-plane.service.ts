import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Client, Query } from 'pg';
import { randomUUID } from 'crypto';
import { Readable, Writable } from 'stream';
import { pipeline } from 'stream/promises';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { StorageService } from '../storage/storage.service';
import { mimeTypeForKey } from '../storage/storage-keys';
import { requireTenant } from '../tenancy/tenant-context';
import {
  exportColumns,
  fetchCatalog,
  neutraliseStatements,
  quoteIdent,
  type CatalogTable,
  type TenantCatalog,
} from '../tenant-backup/catalog';
import { archiveEncryptionKey } from '../tenant-backup/archive';
import {
  defaultReconnectChecklist,
  MIGRATION_CHUNK_BYTES,
  MIGRATION_PROTOCOL_VERSION,
  sha256Hex,
  type MigrationManifest,
  type MigrationMode,
} from './migration-protocol';
import {
  generateSigningKeyPair,
  packMigrationPackage,
  unpackMigrationPackage,
} from './migration-package';
import {
  chunkSha256,
  collapseDelta,
  decodeBundle,
  deltaKey,
  encodeBundle,
  MIGRATION_EXCLUDE_TABLES,
  missingChunkIndexes,
  rewriteCopyBodyTenant,
  type BundleSegment,
  type DeltaChange,
} from './migration-data';

/**
 * Migration data plane (Boss, 2026-12-21): full-copy export/import,
 * chunked resumable .ecomate transfer, trigger delta + tombstones,
 * target snapshot + auto/manual rollback.
 *
 * Reuses the tenant-backup catalog (pg_catalog-derived, FORCE RLS
 * fail-closed) in migration mode: secret columns are CARRIED, never
 * redacted — they exist only inside the AES-256-GCM package. The
 * package never dictates the target tenant; import stamps the
 * importing tenant_id on every row and runs under its RLS context.
 *
 * Honest limits: package assembly is in-memory (phase-1 package
 * format); auth identity tables are platform-global (no tenant_id)
 * so password hashes are NOT in the catalog — see docs.
 */

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  private pending: Array<{ chunk: Buffer; cb: (e?: Error | null) => void }> =
    [];
  private finalCb: ((e?: Error | null) => void) | null = null;
  readonly done: Promise<void>;
  constructor(client: Client, sql: string) {
    super();
    const query = new CopyFromQuery(sql, this);
    this.done = new Promise<void>((resolve, reject) => {
      query.on('end', () => resolve());
      this.on('error', reject);
    });
    this.done.catch(() => undefined);
    client.query(query as any);
  }
  onCopyIn(connection: any): void {
    this.connection = connection;
    for (const { chunk, cb } of this.pending.splice(0)) {
      connection.sendCopyFromChunk(chunk);
      cb();
    }
    if (this.finalCb) this.finish();
  }
  _write(chunk: Buffer, _e: BufferEncoding, cb: (e?: Error | null) => void) {
    if (!this.connection) {
      this.pending.push({ chunk, cb });
      return;
    }
    this.connection.sendCopyFromChunk(chunk);
    cb();
  }
  _final(cb: (e?: Error | null) => void) {
    this.finalCb = cb;
    if (this.connection) this.finish();
  }
  private finish() {
    const cb = this.finalCb;
    this.finalCb = null;
    this.connection.endCopyFrom();
    this.done.then(
      () => cb?.(),
      (err) => cb?.(err as Error),
    );
  }
}

async function collect(stream: Readable): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of stream) parts.push(chunk as Buffer);
  return Buffer.concat(parts);
}

function safeError(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 1000);
}

@Injectable()
export class MigrationDataPlaneService {
  private readonly logger = new Logger(MigrationDataPlaneService.name);

  constructor(
    @Optional()
    @Inject(DATABASE_SERVICE)
    private readonly database?: DatabaseService,
    private readonly storage?: StorageService,
  ) {}

  private db(): DatabaseService {
    if (!this.database) {
      throw new BadRequestException('Migration storage is not configured');
    }
    return this.database;
  }
  private store(): StorageService {
    if (!this.storage) {
      throw new BadRequestException('Migration file storage is not configured');
    }
    return this.storage;
  }

  private async connectTenantClient(tenantId: string): Promise<Client> {
    if (!UUID_RE.test(tenantId)) throw new Error('Invalid tenant id');
    const connectionString = process.env.TENANT_DATABASE_URL;
    if (!connectionString) {
      throw new Error('TENANT_DATABASE_URL is required for migration');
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
        throw new Error('Migration refused: TENANT_DATABASE_URL role can bypass RLS');
      }
      if (row.tenant_id !== tenantId) {
        throw new Error('Migration refused: tenant context mismatch');
      }
    } catch (err) {
      await client.end().catch(() => undefined);
      throw err;
    }
    return client;
  }

  private migrationTables(catalog: TenantCatalog): CatalogTable[] {
    return catalog.exportTables.filter(
      (t) => !MIGRATION_EXCLUDE_TABLES.has(t.name),
    );
  }

  private async getJob(jobId: string): Promise<any> {
    const { tenantId } = requireTenant();
    const rows = await this.db().withTenant(tenantId, (tx) =>
      tx.query(`SELECT * FROM "TenantMigrationJob" WHERE id = $1`, [jobId]),
    );
    if (!rows[0]) throw new NotFoundException('Migration job not found');
    return rows[0];
  }

  private async setPhase(
    jobId: string,
    phase: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    const { tenantId } = requireTenant();
    const sets = ['phase = $2', '"updatedAt" = CURRENT_TIMESTAMP'];
    const params: unknown[] = [jobId, phase];
    for (const [col, value] of Object.entries(extra)) {
      params.push(value);
      sets.push(`${quoteIdent(col)} = $${params.length}`);
    }
    await this.db().withTenant(tenantId, (tx) =>
      tx.query(
        `UPDATE "TenantMigrationJob" SET ${sets.join(', ')} WHERE id = $1`,
        params,
      ),
    );
  }

  /** Raw COPY (secrets carried) for one table, tenant-predicated. */
  private rawCopySql(table: CatalogTable, tenantId: string): string {
    const cols = exportColumns(table)
      .map((c) => quoteIdent(c.name))
      .join(', ');
    return (
      `COPY (SELECT ${cols} FROM public.${quoteIdent(table.name)} ` +
      `WHERE tenant_id = '${tenantId}'::uuid) TO STDOUT`
    );
  }

  /**
   * Build the encrypted .ecomate package for a job and store it in the
   * private backup namespace. Returns manifest summary + chunk plan.
   */
  async exportPackage(
    jobId: string,
    passphrase: string,
    includeFiles = true,
  ) {
    const { tenantId } = requireTenant();
    const job = await this.getJob(jobId);
    await this.setPhase(jobId, 'full_copy', { progress: 5 });
    try {
      const { pkg, manifest } = await this.buildPackage(
        tenantId,
        job.mode as MigrationMode,
        passphrase,
        includeFiles,
      );
      const key = this.store().createBackupKey(
        `tenants/${tenantId}/migration`,
        `${jobId}.ecomate`,
      );
      await this.store().storeBackupStream(
        key,
        Readable.from(pkg),
        'application/octet-stream',
      );
      await this.setPhase(jobId, 'full_copy', {
        progress: 100,
        packageKey: key,
        packageBytes: pkg.length,
        packageSha256: sha256Hex(pkg),
        manifest: JSON.stringify(manifest),
        watermark: manifest.watermark,
      });
      this.logger.log(
        `migration export job=${jobId} tenant=${tenantId} bytes=${pkg.length} tables=${manifest.tables.length} files=${manifest.files.length}`,
      );
      return {
        jobId,
        bytes: pkg.length,
        sha256: sha256Hex(pkg),
        chunkBytes: MIGRATION_CHUNK_BYTES,
        chunks: Math.ceil(pkg.length / MIGRATION_CHUNK_BYTES),
        manifest,
      };
    } catch (err) {
      await this.setPhase(jobId, 'failed', {
        errorMessage: safeError(err),
      }).catch(() => undefined);
      throw err;
    }
  }

  private async buildPackage(
    tenantId: string,
    mode: MigrationMode,
    passphrase: string,
    includeFiles: boolean,
  ): Promise<{ pkg: Buffer; manifest: MigrationManifest }> {
    const client = await this.connectTenantClient(tenantId);
    let inTxn = false;
    try {
      const catalog = await fetchCatalog(client);
      const tables = this.migrationTables(catalog);
      await client.query(
        'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',
      );
      inTxn = true;
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
        tenantId,
      ]);
      const wm = await client
        .query(
          `SELECT COALESCE(MAX(seq), 0)::bigint AS seq
             FROM "TenantMigrationChangeLog" WHERE tenant_id = $1::uuid`,
          [tenantId],
        )
        .catch(() => ({ rows: [{ seq: 0 }] }));
      const segments: BundleSegment[] = [];
      const manifestTables: MigrationManifest['tables'] = [];
      for (const table of tables) {
        const body = await collect(
          new CopyToStream(client, this.rawCopySql(table, tenantId)),
        );
        segments.push({ kind: 'table', name: table.name, body });
        manifestTables.push({
          name: table.name,
          rows: body.length ? body.toString('utf8').split('\n').filter(Boolean).length : 0,
          bytes: body.length,
          sha256: sha256Hex(body),
          containsSecrets: table.secretColumns.length > 0,
        });
      }
      await client.query('COMMIT');
      inTxn = false;

      const files: MigrationManifest['files'] = [];
      if (includeFiles) {
        for (const prefix of [`tenants/${tenantId}/`, `t/${tenantId}/`]) {
          for await (const entry of this.store().listKeys(prefix)) {
            if (
              entry.key.includes('/backups/') ||
              entry.key.includes('/migration/') ||
              entry.key.includes('/private-')
            ) {
              continue;
            }
            const body = await collect(
              await this.store().readStream(entry.key),
            );
            segments.push({ kind: 'file', name: entry.key, body });
            files.push({
              path: entry.key,
              bytes: body.length,
              sha256: sha256Hex(body),
            });
          }
        }
      }
      const manifest: Omit<MigrationManifest, 'manifestSha256'> = {
        protocolVersion: MIGRATION_PROTOCOL_VERSION,
        packageId: randomUUID(),
        createdAt: new Date().toISOString(),
        source: {
          kind: 'multi',
          storeRef: tenantId,
          schemaFingerprint: catalog.fingerprint,
        },
        mode,
        watermark: String(wm.rows[0]?.seq ?? 0),
        tables: manifestTables,
        files,
        redirects: [],
        reconnectChecklist: defaultReconnectChecklist(),
      };
      const pkg = packMigrationPackage({
        payload: encodeBundle(segments),
        manifest,
        passphrase,
        signingKey: generateSigningKeyPair(),
      });
      const { manifestSha256: _omit, ...rest } = {
        ...manifest,
        manifestSha256: '',
      };
      void _omit;
      void rest;
      return {
        pkg,
        manifest: JSON.parse(
          pkg.subarray(0, pkg.indexOf(0x0a)).toString('utf8'),
        ).manifest as MigrationManifest,
      };
    } catch (err) {
      if (inTxn) await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  /** One resumable chunk of the stored package (base64 over JSON API). */
  async packageChunk(jobId: string, index: number) {
    const job = await this.getJob(jobId);
    if (!job.packageKey || !job.packageBytes) {
      throw new BadRequestException('Migration package not exported yet');
    }
    const total = Number(job.packageBytes);
    const start = index * MIGRATION_CHUNK_BYTES;
    if (!Number.isInteger(index) || index < 0 || start >= total) {
      throw new BadRequestException('Chunk index out of range');
    }
    const end = Math.min(total, start + MIGRATION_CHUNK_BYTES) - 1;
    const data = await collect(
      await this.store().readBackupStream(job.packageKey, { start, end }),
    );
    return {
      jobId,
      index,
      chunks: Math.ceil(total / MIGRATION_CHUNK_BYTES),
      totalBytes: total,
      sha256: chunkSha256(data),
      dataBase64: data.toString('base64'),
    };
  }

  /** Resumable upload: idempotent per index, conflict on different bytes. */
  async uploadChunk(
    jobId: string,
    index: number,
    totalBytes: number,
    sha256: string,
    dataBase64: string,
  ) {
    const { tenantId } = requireTenant();
    await this.getJob(jobId);
    const data = Buffer.from(dataBase64, 'base64');
    if (data.length > MIGRATION_CHUNK_BYTES) {
      throw new BadRequestException('Chunk too large');
    }
    if (chunkSha256(data) !== sha256) {
      throw new BadRequestException('Chunk checksum mismatch');
    }
    const existing = await this.db().withTenant(tenantId, (tx) =>
      tx.query(
        `SELECT sha256 FROM "TenantMigrationChunk"
          WHERE "jobId" = $1 AND "index" = $2`,
        [jobId, index],
      ),
    );
    if (existing[0]) {
      if (existing[0].sha256 !== sha256) {
        throw new BadRequestException(
          'MIG_E_CHUNK_CONFLICT: different bytes for received chunk',
        );
      }
      return this.uploadStatus(jobId, totalBytes);
    }
    const key = this.store().createBackupKey(
      `tenants/${tenantId}/migration-upload`,
      `${jobId}-${index}.chunk`,
    );
    await this.store().storeBackupStream(
      key,
      Readable.from(data),
      'application/octet-stream',
    );
    await this.db().withTenant(tenantId, (tx) =>
      tx.query(
        `INSERT INTO "TenantMigrationChunk"
           (id, "jobId", "index", bytes, sha256, "storageKey")
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT ("jobId", "index") DO NOTHING`,
        [randomUUID(), jobId, index, data.length, sha256, key],
      ),
    );
    await this.setPhase(jobId, 'full_copy', { uploadTotalBytes: totalBytes });
    return this.uploadStatus(jobId, totalBytes);
  }

  async uploadStatus(jobId: string, totalBytes?: number) {
    const { tenantId } = requireTenant();
    const job = await this.getJob(jobId);
    const total = totalBytes ?? Number(job.uploadTotalBytes ?? 0);
    const rows = await this.db().withTenant(tenantId, (tx) =>
      tx.query(
        `SELECT "index" FROM "TenantMigrationChunk" WHERE "jobId" = $1`,
        [jobId],
      ),
    );
    const received = new Set<number>(rows.map((r: any) => Number(r.index)));
    const missing =
      total > 0
        ? missingChunkIndexes(total, MIGRATION_CHUNK_BYTES, received)
        : [];
    return {
      jobId,
      totalBytes: total,
      chunkBytes: MIGRATION_CHUNK_BYTES,
      received: [...received].sort((a, b) => a - b),
      missing,
      complete: total > 0 && missing.length === 0,
    };
  }

  private async assembleUploaded(jobId: string): Promise<Buffer> {
    const { tenantId } = requireTenant();
    const status = await this.uploadStatus(jobId);
    if (!status.complete) {
      throw new BadRequestException(
        `Upload incomplete: missing chunks ${status.missing.join(',')}`,
      );
    }
    const rows = await this.db().withTenant(tenantId, (tx) =>
      tx.query(
        `SELECT "index", sha256, "storageKey" FROM "TenantMigrationChunk"
          WHERE "jobId" = $1 ORDER BY "index"`,
        [jobId],
      ),
    );
    const parts: Buffer[] = [];
    for (const row of rows) {
      const data = await collect(
        await this.store().readBackupStream(String(row.storageKey)),
      );
      if (chunkSha256(data) !== row.sha256) {
        throw new BadRequestException(`Stored chunk ${row.index} corrupted`);
      }
      parts.push(data);
    }
    const pkg = Buffer.concat(parts);
    if (pkg.length !== status.totalBytes) {
      throw new BadRequestException('Assembled package size mismatch');
    }
    return pkg;
  }

  /**
   * Import an uploaded (or previously exported) package: snapshot the
   * target first, apply in one transaction, auto-rollback on failure.
   */
  async importPackage(jobId: string, passphrase: string, mode?: MigrationMode) {
    const { tenantId } = requireTenant();
    const job = await this.getJob(jobId);
    const pkg =
      job.uploadTotalBytes && Number(job.uploadTotalBytes) > 0
        ? await this.assembleUploaded(jobId)
        : job.packageKey
          ? await collect(await this.store().readBackupStream(job.packageKey))
          : null;
    if (!pkg) throw new BadRequestException('No package uploaded or exported');
    const { manifest, payload } = unpackMigrationPackage(pkg, passphrase);
    const effectiveMode = mode ?? (job.mode as MigrationMode) ?? manifest.mode;

    // Target snapshot BEFORE apply (secrets included, server-key sealed).
    await this.setPhase(jobId, 'verifying', { progress: 10 });
    const snapshot = await this.buildPackage(
      tenantId,
      'replace',
      archiveEncryptionKey().toString('hex'),
      true,
    );
    const snapshotKey = this.store().createBackupKey(
      `tenants/${tenantId}/migration-snapshot`,
      `${jobId}.ecomate`,
    );
    await this.store().storeBackupStream(
      snapshotKey,
      Readable.from(snapshot.pkg),
      'application/octet-stream',
    );
    await this.setPhase(jobId, 'full_copy', {
      progress: 30,
      snapshotKey,
      manifest: JSON.stringify(manifest),
      redirects: JSON.stringify(manifest.redirects ?? []),
      reconnectChecklist: JSON.stringify(
        manifest.reconnectChecklist ?? defaultReconnectChecklist(),
      ),
      watermark: manifest.watermark,
    });
    try {
      const result = await this.applyPayload(
        tenantId,
        manifest,
        payload,
        effectiveMode,
      );
      await this.setPhase(jobId, 'completed', {
        progress: 100,
        completedAt: new Date(),
        errorMessage: null,
      });
      this.logger.log(
        `migration import job=${jobId} tenant=${tenantId} mode=${effectiveMode} tables=${result.tables} rows=${result.rows} files=${result.files}`,
      );
      return { jobId, mode: effectiveMode, ...result, manifest };
    } catch (err) {
      this.logger.error(
        `migration import failed job=${jobId}: ${safeError(err)} — auto-rollback`,
      );
      try {
        const snap = unpackMigrationPackage(
          snapshot.pkg,
          archiveEncryptionKey().toString('hex'),
        );
        await this.applyPayload(tenantId, snap.manifest, snap.payload, 'replace');
        await this.setPhase(jobId, 'rolled_back', {
          errorMessage: safeError(err),
        });
      } catch (rollbackErr) {
        await this.setPhase(jobId, 'failed', {
          errorMessage: `${safeError(err)}; rollback failed: ${safeError(rollbackErr)}`,
        }).catch(() => undefined);
      }
      throw err;
    }
  }

  /** Manual rollback to the pre-import snapshot (within retention). */
  async rollback(jobId: string) {
    const { tenantId } = requireTenant();
    const job = await this.getJob(jobId);
    if (!job.snapshotKey) {
      throw new BadRequestException('No migration snapshot for this job');
    }
    const pkg = await collect(
      await this.store().readBackupStream(job.snapshotKey),
    );
    const { manifest, payload } = unpackMigrationPackage(
      pkg,
      archiveEncryptionKey().toString('hex'),
    );
    const result = await this.applyPayload(tenantId, manifest, payload, 'replace');
    await this.setPhase(jobId, 'rolled_back', { progress: 100 });
    return { jobId, rolledBack: true, ...result };
  }

  private async applyPayload(
    tenantId: string,
    manifest: MigrationManifest,
    payload: Buffer,
    mode: MigrationMode,
  ): Promise<{ tables: number; rows: number; files: number }> {
    const segments = decodeBundle(payload);
    const client = await this.connectTenantClient(tenantId);
    try {
      const catalog = await fetchCatalog(client);
      if (manifest.source.schemaFingerprint !== catalog.fingerprint) {
        throw new BadRequestException(
          'MIG_E_SCHEMA_INCOMPATIBLE: package schema fingerprint does not match target',
        );
      }
      const tables = this.migrationTables(catalog);
      const byName = new Map(tables.map((t) => [t.name, t]));
      const tableSegments = new Map<string, Buffer>();
      const fileSegments: BundleSegment[] = [];
      for (const seg of segments) {
        if (seg.kind === 'table') {
          if (!byName.has(seg.name)) {
            throw new BadRequestException(`Package contains unknown table ${seg.name}`);
          }
          if (tableSegments.has(seg.name)) {
            throw new BadRequestException(`Package contains duplicate table ${seg.name}`);
          }
          tableSegments.set(seg.name, seg.body);
        } else {
          fileSegments.push(seg);
        }
      }
      for (const mt of manifest.tables) {
        const body = tableSegments.get(mt.name);
        if (!body) throw new BadRequestException(`Package missing table ${mt.name}`);
        if (sha256Hex(body) !== mt.sha256 || body.length !== mt.bytes) {
          throw new BadRequestException(`Package checksum mismatch for ${mt.name}`);
        }
      }

      const deferredByTable = new Map<string, Set<string>>();
      for (const edge of catalog.deferredEdges) {
        if (!byName.has(edge.table)) continue;
        const set = deferredByTable.get(edge.table) ?? new Set();
        for (const col of edge.fk.columns) set.add(col);
        deferredByTable.set(edge.table, set);
      }

      let totalRows = 0;
      await client.query('BEGIN');
      try {
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
          tenantId,
        ]);
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          `tenant-migration:${tenantId}`,
        ]);
        for (const table of tables) {
          await client.query(
            `CREATE TEMP TABLE ${quoteIdent(`mig_stg_${table.name}`)} ` +
              `(LIKE public.${quoteIdent(table.name)} INCLUDING DEFAULTS) ON COMMIT DROP`,
          );
        }
        for (const table of tables) {
          const body = tableSegments.get(table.name);
          if (!body || body.length === 0) continue;
          const cols = exportColumns(table).map((c) => c.name);
          const rewritten = rewriteCopyBodyTenant(body, cols, tenantId);
          totalRows += rewritten.rows;
          const copyFrom = new CopyFromStream(
            client,
            `COPY ${quoteIdent(`mig_stg_${table.name}`)} (${cols
              .map(quoteIdent)
              .join(', ')}) FROM STDIN`,
          );
          await pipeline(Readable.from(rewritten.body), copyFrom);
        }
        if (mode === 'replace') {
          for (const table of catalog.clearTables) {
            await client.query(
              `DELETE FROM public.${quoteIdent(table.name)} WHERE tenant_id = $1::uuid`,
              [tenantId],
            );
          }
          for (const table of [...tables].reverse()) {
            await client.query(
              `DELETE FROM public.${quoteIdent(table.name)} WHERE tenant_id = $1::uuid`,
              [tenantId],
            );
          }
        }
        for (const table of tables) {
          const cols = exportColumns(table);
          const nulled =
            mode === 'replace'
              ? (deferredByTable.get(table.name) ?? new Set())
              : new Set<string>();
          const colList = cols.map((c) => quoteIdent(c.name)).join(', ');
          const selectList = cols
            .map((c) =>
              nulled.has(c.name)
                ? `NULL::${c.type} AS ${quoteIdent(c.name)}`
                : quoteIdent(c.name),
            )
            .join(', ');
          const conflict =
            mode === 'merge' && table.primaryKey.length > 0
              ? ` ON CONFLICT (${table.primaryKey.map(quoteIdent).join(', ')}) DO NOTHING`
              : '';
          await client.query(
            `INSERT INTO public.${quoteIdent(table.name)} (${colList}) ` +
              `SELECT ${selectList} FROM ${quoteIdent(`mig_stg_${table.name}`)}${conflict}`,
          );
        }
        if (mode === 'replace') {
          for (const edge of catalog.deferredEdges) {
            const table = byName.get(edge.table);
            if (!table || table.primaryKey.length === 0) continue;
            const assignments = edge.fk.columns
              .map((c) => `${quoteIdent(c)} = s.${quoteIdent(c)}`)
              .join(', ');
            const join = table.primaryKey
              .map((c) => `t.${quoteIdent(c)} = s.${quoteIdent(c)}`)
              .join(' AND ');
            await client.query(
              `UPDATE public.${quoteIdent(edge.table)} t SET ${assignments} ` +
                `FROM ${quoteIdent(`mig_stg_${edge.table}`)} s WHERE ${join} ` +
                `AND (${edge.fk.columns.map((c) => `s.${quoteIdent(c)} IS NOT NULL`).join(' OR ')})`,
            );
          }
          for (const statement of neutraliseStatements(catalog)) {
            await client.query(statement);
          }
          // Count verification (replace only; merge keeps target rows).
          for (const mt of manifest.tables) {
            if (!byName.has(mt.name)) continue;
            const res = await client.query(
              `SELECT count(*)::bigint AS n FROM public.${quoteIdent(mt.name)} WHERE tenant_id = $1::uuid`,
              [tenantId],
            );
            if (Number(res.rows[0].n) !== mt.rows) {
              throw new Error(
                `Migration verify mismatch for ${mt.name}: ${res.rows[0].n} != ${mt.rows}`,
              );
            }
          }
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      }

      // Files after DB commit; keys re-prefixed to the target tenant.
      let files = 0;
      for (const seg of fileSegments) {
        const rel = seg.name
          .replace(/^tenants\/[^/]+\//, '')
          .replace(/^t\/[^/]+\//, '');
        if (!rel || rel.split('/').some((p) => !p || p === '.' || p === '..')) {
          throw new BadRequestException(`MIG_E_UNSAFE_PATH: ${seg.name}`);
        }
        const key = `tenants/${tenantId}/${rel}`;
        await this.store().storeRawStream(
          key,
          Readable.from(seg.body),
          mimeTypeForKey(key),
        );
        files++;
      }
      return { tables: tables.length, rows: totalRows, files };
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  /**
   * Delta capture: install change-log triggers on migration tables.
   * Tenant role may lack DDL rights — then this fails closed and the
   * operator must grant trigger creation; never silently skipped.
   */
  async startDeltaCapture(jobId: string) {
    const { tenantId } = requireTenant();
    await this.getJob(jobId);
    const client = await this.connectTenantClient(tenantId);
    try {
      const catalog = await fetchCatalog(client);
      const tables = this.migrationTables(catalog).filter(
        (t) => t.primaryKey.length > 0,
      );
      await client.query(`
        CREATE OR REPLACE FUNCTION public.migration_capture() RETURNS trigger AS $$
        DECLARE pk jsonb;
        BEGIN
          pk := to_jsonb(COALESCE(NEW, OLD));
          INSERT INTO "TenantMigrationChangeLog"
            (tenant_id, "jobId", "tableName", op, pk)
          VALUES (
            (NULLIF(current_setting('app.tenant_id', true), ''))::uuid,
            current_setting('app.migration_job', true),
            TG_TABLE_NAME,
            CASE TG_OP WHEN 'INSERT' THEN 'I' WHEN 'UPDATE' THEN 'U' ELSE 'D' END,
            pk
          );
          RETURN COALESCE(NEW, OLD);
        END $$ LANGUAGE plpgsql`);
      for (const table of tables) {
        const trigger = `mig_cap_${table.name}`.slice(0, 63);
        await client.query(
          `DROP TRIGGER IF EXISTS ${quoteIdent(trigger)} ON public.${quoteIdent(table.name)}`,
        );
        await client.query(
          `CREATE TRIGGER ${quoteIdent(trigger)}
             AFTER INSERT OR UPDATE OR DELETE ON public.${quoteIdent(table.name)}
             FOR EACH ROW EXECUTE FUNCTION public.migration_capture()`,
        );
      }
      const wm = await client.query(
        `SELECT COALESCE(MAX(seq), 0)::bigint AS seq
           FROM "TenantMigrationChangeLog" WHERE tenant_id = $1::uuid`,
        [tenantId],
      );
      await this.setPhase(jobId, 'delta', { watermark: wm.rows[0].seq });
      return { jobId, tables: tables.length, watermark: String(wm.rows[0].seq) };
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  async stopDeltaCapture(jobId: string) {
    const { tenantId } = requireTenant();
    await this.getJob(jobId);
    const client = await this.connectTenantClient(tenantId);
    try {
      const catalog = await fetchCatalog(client);
      for (const table of this.migrationTables(catalog)) {
        const trigger = `mig_cap_${table.name}`.slice(0, 63);
        await client
          .query(
            `DROP TRIGGER IF EXISTS ${quoteIdent(trigger)} ON public.${quoteIdent(table.name)}`,
          )
          .catch(() => undefined);
      }
      return { jobId, stopped: true };
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  /** Delta batch since watermark, sealed in an encrypted package. */
  async fetchDelta(jobId: string, since: string, passphrase: string) {
    const { tenantId } = requireTenant();
    const job = await this.getJob(jobId);
    const client = await this.connectTenantClient(tenantId);
    try {
      const catalog = await fetchCatalog(client);
      const byName = new Map(
        this.migrationTables(catalog).map((t) => [t.name, t]),
      );
      const log = await client.query(
        `SELECT seq, "tableName", op, pk FROM "TenantMigrationChangeLog"
          WHERE tenant_id = $1::uuid AND seq > $2::bigint
          ORDER BY seq LIMIT 50000`,
        [tenantId, since],
      );
      const entries: Array<{ table: string; op: 'I' | 'U' | 'D'; pk: string[] }> =
        [];
      let newWatermark = since;
      for (const row of log.rows) {
        const table = byName.get(row.tableName);
        if (!table) continue;
        entries.push({
          table: row.tableName,
          op: row.op,
          pk: table.primaryKey.map((c) => String(row.pk?.[c] ?? '')),
        });
        newWatermark = String(row.seq);
      }
      // Current row images by PK (COPY text), tenant-predicated.
      const currentRows = new Map<string, string>();
      const wanted = new Map<string, Set<string>>();
      for (const e of entries) {
        if (e.op === 'D') continue;
        const set = wanted.get(e.table) ?? new Set();
        set.add(e.pk.join('\u0000'));
        wanted.set(e.table, set);
      }
      for (const [tableName, pkSet] of wanted) {
        const table = byName.get(tableName)!;
        const cols = exportColumns(table);
        const body = await collect(
          new CopyToStream(client, this.rawCopySql(table, tenantId)),
        );
        const pkIdx = table.primaryKey.map((c) =>
          cols.findIndex((col) => col.name === c),
        );
        for (const line of body.toString('utf8').split('\n')) {
          if (!line) continue;
          const fields = line.split('\t');
          const pk = pkIdx.map((i) => fields[i]);
          if (pkSet.has(pk.join('\u0000'))) {
            currentRows.set(deltaKey(tableName, pk), line);
          }
        }
      }
      const changes = collapseDelta(entries, currentRows);
      const manifest: Omit<MigrationManifest, 'manifestSha256'> = {
        protocolVersion: MIGRATION_PROTOCOL_VERSION,
        packageId: randomUUID(),
        createdAt: new Date().toISOString(),
        source: {
          kind: 'multi',
          storeRef: tenantId,
          schemaFingerprint: catalog.fingerprint,
        },
        mode: job.mode as MigrationMode,
        watermark: newWatermark,
        tables: [],
        files: [],
        redirects: [],
        reconnectChecklist: [],
      };
      const pkg = packMigrationPackage({
        payload: Buffer.from(
          JSON.stringify({ since, watermark: newWatermark, changes }),
          'utf8',
        ),
        manifest,
        passphrase,
        signingKey: generateSigningKeyPair(),
      });
      return {
        jobId,
        since,
        watermark: newWatermark,
        changes: changes.length,
        hasMore: log.rows.length >= 50000,
        packageBase64: pkg.toString('base64'),
      };
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  /** Apply a sealed delta batch: upsert by PK, tombstone deletes. */
  async applyDelta(jobId: string, packageBase64: string, passphrase: string) {
    const { tenantId } = requireTenant();
    await this.getJob(jobId);
    const { manifest, payload } = unpackMigrationPackage(
      Buffer.from(packageBase64, 'base64'),
      passphrase,
    );
    const batch = JSON.parse(payload.toString('utf8')) as {
      watermark: string;
      changes: DeltaChange[];
    };
    const client = await this.connectTenantClient(tenantId);
    try {
      const catalog = await fetchCatalog(client);
      if (manifest.source.schemaFingerprint !== catalog.fingerprint) {
        throw new BadRequestException(
          'MIG_E_SCHEMA_INCOMPATIBLE: delta schema fingerprint mismatch',
        );
      }
      const byName = new Map(
        this.migrationTables(catalog).map((t) => [t.name, t]),
      );
      await client.query('BEGIN');
      try {
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
          tenantId,
        ]);
        for (const change of batch.changes) {
          const table = byName.get(change.table);
          if (!table || table.primaryKey.length === 0) continue;
          const pkWhere = table.primaryKey
            .map((c, i) => `${quoteIdent(c)}::text = $${i + 2}`)
            .join(' AND ');
          if (change.row === null) {
            await client.query(
              `DELETE FROM public.${quoteIdent(table.name)}
                WHERE tenant_id = $1::uuid AND ${pkWhere}`,
              [tenantId, ...change.pk],
            );
            continue;
          }
          const cols = exportColumns(table).map((c) => c.name);
          const rewritten = rewriteCopyBodyTenant(
            Buffer.from(change.row + '\n', 'utf8'),
            cols,
            tenantId,
          );
          await client.query(
            `CREATE TEMP TABLE mig_delta_stg (LIKE public.${quoteIdent(table.name)} INCLUDING DEFAULTS) ON COMMIT DROP`,
          );
          const copyFrom = new CopyFromStream(
            client,
            `COPY mig_delta_stg (${cols.map(quoteIdent).join(', ')}) FROM STDIN`,
          );
          await pipeline(Readable.from(rewritten.body), copyFrom);
          const colList = cols.map(quoteIdent).join(', ');
          const updates = cols
            .filter((c) => !table.primaryKey.includes(c))
            .map((c) => `${quoteIdent(c)} = EXCLUDED.${quoteIdent(c)}`)
            .join(', ');
          await client.query(
            `INSERT INTO public.${quoteIdent(table.name)} (${colList})
               SELECT ${colList} FROM mig_delta_stg
             ON CONFLICT (${table.primaryKey.map(quoteIdent).join(', ')})
             DO ${updates ? `UPDATE SET ${updates}` : 'NOTHING'}`,
          );
          await client.query(`DROP TABLE mig_delta_stg`);
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
      await this.setPhase(jobId, 'delta', { watermark: batch.watermark });
      return {
        jobId,
        applied: batch.changes.length,
        watermark: batch.watermark,
      };
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  /** Cutover marker: final delta applied by caller, job completes. */
  async cutover(jobId: string) {
    const job = await this.getJob(jobId);
    await this.stopDeltaCapture(jobId).catch(() => undefined);
    await this.setPhase(jobId, 'completed', {
      progress: 100,
      completedAt: new Date(),
    });
    return { jobId, phase: 'completed', watermark: job.watermark ?? null };
  }
}
