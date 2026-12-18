import type { DatabaseService } from '../../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../../database/flags';
import { getTenantContext } from '../../tenancy/tenant-context';

/**
 * Packet37-C 'media.queue-processor' (proposed key, flag OFF,
 * coordinator registers + env companions): MediaQueueProcessor
 * handle() closure — media load, non-image READY, PROCESSING,
 * READY+manifest/blur, FAILED+error status writes. Each op is
 * its own withTenant tx; sharp/storage work stays OUTSIDE any
 * tx in the processor, exactly as on the Prisma path (no
 * external call inside a transaction).
 *
 * SQL-first parameterized pure SQL on tx.query, explicit
 * tenant_id = $1. processingStatus enum bound ::text cast;
 * updatedAt bound as UTC wall-time ::timestamp (TIMESTAMP(3));
 * derivativeManifest bound JSON.stringify ::jsonb. Missing-row
 * update throws (Prisma P2025 parity), never silent no-op.
 */

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const wall = (d: Date) => d.toISOString().replace('Z', '');
const date = (v: unknown): Date | null =>
  v === null || v === undefined
    ? null
    : v instanceof Date
      ? v
      : new Date(v as string);

export class MediaQueueProcessorDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async load(
    tenantId: string,
    mediaId: string,
  ): Promise<Record<string, any> | null> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const rows = await tx.query(
          `SELECT tenant_id AS "tenantId", id, filename, url, ` +
            `"mimeType", size, hash, alt, width, height, "sourceUrl", ` +
            `"uploadedBy", "processingStatus"::text AS "processingStatus", ` +
            `"processingError", "derivativeManifest", "blurUrl", folder, ` +
            `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
            `FROM "Media" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, mediaId],
        );
        if (!rows[0]) return null;
        return {
          ...rows[0],
          createdAt: date(rows[0].createdAt),
          updatedAt: date(rows[0].updatedAt),
        };
      },
      READ_OPTIONS,
    );
  }

  private async update(
    tenantId: string,
    mediaId: string,
    setSql: string,
    params: unknown[],
  ): Promise<void> {
    await this.database.withTenant(tenantId, async (tx: Tx) => {
      const rows = await tx.query(
        `UPDATE "Media" SET ${setSql} ` +
          `WHERE tenant_id = $1 AND id = $2 RETURNING id`,
        [tenantId, mediaId, ...params],
      );
      if (rows.length === 0) {
        throw new Error(
          `Media ${mediaId} not found for status update (P2025 parity)`,
        );
      }
    });
  }

  /** Non-image: READY (Prisma @updatedAt bumps updatedAt too). */
  async markReadyNoDerivatives(
    tenantId: string,
    mediaId: string,
  ): Promise<void> {
    return this.update(
      tenantId,
      mediaId,
      `"processingStatus" = 'READY'::"MediaProcessingStatus", ` +
        `"updatedAt" = $3::timestamp`,
      [wall(new Date())],
    );
  }

  async markProcessing(tenantId: string, mediaId: string): Promise<void> {
    return this.update(
      tenantId,
      mediaId,
      `"processingStatus" = 'PROCESSING'::"MediaProcessingStatus", ` +
        `"updatedAt" = $3::timestamp`,
      [wall(new Date())],
    );
  }

  async markReady(
    tenantId: string,
    mediaId: string,
    manifest: unknown,
    blurUrl: string | null,
  ): Promise<void> {
    return this.update(
      tenantId,
      mediaId,
      `"processingStatus" = 'READY'::"MediaProcessingStatus", ` +
        `"derivativeManifest" = $3::jsonb, "blurUrl" = $4, ` +
        `"updatedAt" = $5::timestamp`,
      [
        manifest === null || manifest === undefined
          ? null
          : JSON.stringify(manifest),
        blurUrl,
        wall(new Date()),
      ],
    );
  }

  async markFailed(
    tenantId: string,
    mediaId: string,
    error: string,
  ): Promise<void> {
    return this.update(
      tenantId,
      mediaId,
      `"processingStatus" = 'FAILED'::"MediaProcessingStatus", ` +
        `"processingError" = $3, "updatedAt" = $4::timestamp`,
      [error, wall(new Date())],
    );
  }
}

/**
 * Packet37-C selection (proposed key, flag OFF until coordinator
 * registers it + env companions; ClosureKey cast goes away then).
 * Context-less callers stay Prisma; enabled-but-unwired throws.
 */
export function mediaDrizzleQueueProcessor(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: MediaQueueProcessorDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled('media.queue-processor' as ClosureKey, tenantId)
  ) {
    return null;
  }
  if (!database) {
    throw new Error(
      'Closure "media.queue-processor" is enabled but ' +
        'DatabaseService is not wired into MediaQueueModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return {
    repository: new MediaQueueProcessorDrizzleRepository(database),
    tenantId,
  };
}
