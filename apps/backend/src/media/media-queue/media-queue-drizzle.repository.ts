import type { DatabaseService } from '../../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../../database/flags';
import { getTenantContext } from '../../tenancy/tenant-context';

/**
 * Packet36-A 'media.queue-scans' (flag OFF, coordinator registers
 * + env companions): the MediaQueueService batch-scan reads only —
 * recoverStuck stuck-id scan, backfill / backfillAvif /
 * backfillMissingDerivatives cursor pages, deleteDerivatives
 * manifest lookup, getR2PublicBase exact-key setting read.
 * Enqueue (BullMQ) and storage deletes stay OUTSIDE any tx in the
 * service, exactly as on the Prisma path; each scan page is its
 * own read-only withTenant snapshot (Prisma issued the same
 * per-page queries). Processor handle() reads/writes and the
 * onModuleInit backup-maintenance probes stay Prisma pinned
 * (context-less / derivative-write closure).
 *
 * SQL-first parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 on every table. processingStatus enum ::text
 * compare via bound text; updatedAt cutoff bound as UTC wall-time
 * ::timestamp (TIMESTAMP(3) column); cursor = id > $cursor with
 * ORDER BY id ASC (Prisma cursor+skip:1 on the unique id);
 * derivativeManifest JSONB returned parsed, as Prisma Json does
 * (SQL NULL and JSON 'null' both surface as JS null).
 */

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const wall = (d: Date) => d.toISOString().replace('Z', '');

export class MediaQueueDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private read<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn as never, READ_OPTIONS);
  }

  /** deleteDerivatives(): derivativeManifest for one media id. */
  async derivativeManifest(
    tenantId: string,
    mediaId: string,
  ): Promise<unknown> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT "derivativeManifest" FROM "Media" ` +
          `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, mediaId],
      );
      return rows[0]?.derivativeManifest ?? null;
    });
  }

  /** getR2PublicBase(): exact-key setting value, never logged. */
  async settingValue(tenantId: string, key: string): Promise<string | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT value FROM "SystemSetting" ` +
          `WHERE tenant_id = $1 AND key = $2 LIMIT 1`,
        [tenantId, key],
      );
      return (rows[0]?.value as string | undefined) ?? null;
    });
  }

  /** recoverStuck(): UPLOADED/PROCESSING ids stale past cutoff. */
  async stuckMediaIds(
    tenantId: string,
    cutoff: Date,
    take: number,
  ): Promise<{ id: string }[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id FROM "Media" ` +
          `WHERE tenant_id = $1 ` +
          `AND "processingStatus"::text IN ('UPLOADED', 'PROCESSING') ` +
          `AND "updatedAt" < $2::timestamp ` +
          `ORDER BY id ASC LIMIT $3`,
        [tenantId, wall(cutoff), take],
      );
      return rows.map((r) => ({ id: r.id as string }));
    });
  }

  /** backfill(): UPLOADED cursor page (id asc). */
  async uploadedPage(
    tenantId: string,
    cursor: string | undefined,
    take: number,
  ): Promise<{ id: string }[]> {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      let cursorCond = '';
      if (cursor) {
        params.push(cursor);
        cursorCond = ` AND id > $${params.length}`;
      }
      params.push(take);
      const rows = await tx.query(
        `SELECT id FROM "Media" ` +
          `WHERE tenant_id = $1 AND "processingStatus"::text = 'UPLOADED'${cursorCond} ` +
          `ORDER BY id ASC LIMIT $${params.length}`,
        params,
      );
      return rows.map((r) => ({ id: r.id as string }));
    });
  }

  /**
   * backfillAvif() / backfillMissingDerivatives(): READY image
   * cursor page with manifests (classification stays in service).
   * mimeType startsWith 'image/' = LIKE 'image/%' (no wildcards
   * in the literal prefix).
   */
  async readyImagePage(
    tenantId: string,
    cursor: string | undefined,
    take: number,
  ): Promise<{ id: string; derivativeManifest: unknown }[]> {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      let cursorCond = '';
      if (cursor) {
        params.push(cursor);
        cursorCond = ` AND id > $${params.length}`;
      }
      params.push(take);
      const rows = await tx.query(
        `SELECT id, "derivativeManifest" FROM "Media" ` +
          `WHERE tenant_id = $1 AND "processingStatus"::text = 'READY' ` +
          `AND "mimeType" LIKE 'image/%'${cursorCond} ` +
          `ORDER BY id ASC LIMIT $${params.length}`,
        params,
      );
      return rows.map((r) => ({
        id: r.id as string,
        derivativeManifest: r.derivativeManifest ?? null,
      }));
    });
  }
}

/**
 * Packet36-A selection (proposed key, flag OFF until coordinator
 * registers it + env companions; ClosureKey cast goes away then).
 * Context-less callers stay Prisma; enabled-but-unwired throws.
 */
export function mediaQueueDrizzleScans(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: MediaQueueDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled('media.queue-scans' as ClosureKey, tenantId)) {
    return null;
  }
  if (!database) {
    throw new Error(
      'Closure "media.queue-scans" is enabled but DatabaseService is ' +
        'not wired into MediaQueueModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository: new MediaQueueDrizzleRepository(database), tenantId };
}
