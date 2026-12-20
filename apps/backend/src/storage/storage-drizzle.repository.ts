import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet32-E — storage external-config residue (proposed key
 * 'storage.external-config', flag OFF; registry + env companions
 * coordinator-owned, NOT edited here — ClosureKey cast goes away
 * at integration, packet31-E pattern).
 *
 * Converted legs (all 6 delegate sites in the module):
 * getConfig + legacyR2Config SystemSetting reads (storage_*
 * keys incl. the R2 secret key), legacyBackupProviders provider
 * read, resolveFilename media existence, deleteTenantMedia media
 * pagination + courier-invoice enumeration.
 *
 * SECRET STRICT: only the six CONFIG_KEYS are ever selected, and
 * only key/value (Prisma returned full rows). The R2 secret value
 * goes to the service's S3 client construction exactly as today —
 * never logged, never widened. S3/local file operations stay
 * OUTSIDE any tx; enumeration is one read-only snapshot tx
 * (Prisma paginated in autocommit — pinned hardening, same rows).
 *
 * Context rule: config/filename legs engage only with an ALS
 * tenant context (today's RLS scoping); context-less callers
 * (system jobs/seeds, global filename check) stay Prisma, pinned.
 * Purge enumeration additionally requires context == explicit
 * tenantId, so the SQL path can never widen past today's RLS
 * scope. Enabled-but-unwired throws.
 *
 * SQL-first: parameterized pure SQL on tx.query, explicit
 * tenant_id predicate + RLS, one shared pool.
 * Golden: src/smtp-settings/__tests__/
 * packet32e-secret-external.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY = 'storage.external-config' as ClosureKey;

type Tx = Pick<TenantTx, 'query'>;

export function storageExternalConfig(
  flags: ClosureFlagsService | undefined,
  repository: StorageDrizzleRepository | undefined,
  explicitTenantId?: string,
): { repository: StorageDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (explicitTenantId !== undefined && explicitTenantId !== tenantId) {
    return null;
  }
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "storage.external-config" is enabled but DatabaseService ' +
        'is not wired into the StorageService module; refusing to ' +
        'silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export interface StorageConfigRow {
  key: string;
  value: string;
}

export interface PurgeMediaRow {
  id: string;
  url: string;
  blurUrl: string | null;
  derivativeManifest: unknown;
}

export class StorageDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private read<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, READ_OPTIONS);
  }

  private async configRowsTx(
    tx: Tx,
    tenantId: string,
    keys: readonly string[],
  ): Promise<StorageConfigRow[]> {
    const rows = await tx.query(
      `SELECT key, value FROM "SystemSetting" ` +
        `WHERE tenant_id = $1 AND key = ANY($2::text[])`,
      [tenantId, [...keys]],
    );
    return rows as unknown as StorageConfigRow[];
  }

  async configRows(
    tenantId: string,
    keys: readonly string[],
  ): Promise<StorageConfigRow[]> {
    return this.read(tenantId, (tx) => this.configRowsTx(tx, tenantId, keys));
  }

  /**
   * Packet66-G shadow probe (OFF): masked config rows
   * only — access/secret values never selected
   * (presence boolean in SQL), other values as-is,
   * key order pinned. Deletes/writes/file ops are
   * never dual-executed.
   */
  async configRowsPresence(
    tenantId: string,
    keys: readonly string[],
  ): Promise<
    Array<{ key: string; value: string | null; hasValue: boolean }>
  > {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT key, ` +
          `CASE WHEN key IN ('storage_r2_access_key', ` +
          `'storage_r2_secret_key') THEN NULL ELSE value END ` +
          `AS value, ` +
          `(value IS NOT NULL AND value <> '') AS "hasValue" ` +
          `FROM "SystemSetting" ` +
          `WHERE tenant_id = $1 AND key = ANY($2::text[]) ` +
          `ORDER BY key ASC`,
        [tenantId, [...keys]],
      );
      return rows as never;
    });
  }

  /** legacyBackupProviders inputs: provider value + config rows, one snapshot. */
  async legacyBackupInputs(
    tenantId: string,
    keys: readonly string[],
  ): Promise<{ providerValue: string | null; rows: StorageConfigRow[] }> {
    return this.read(tenantId, async (tx) => {
      const rows = await this.configRowsTx(tx, tenantId, keys);
      const providerValue =
        rows.find((r) => r.key === 'storage_provider')?.value ?? null;
      return { providerValue, rows };
    });
  }

  async mediaFilenameExists(
    tenantId: string,
    filename: string,
  ): Promise<boolean> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT 1 AS hit FROM "Media" ` +
          `WHERE tenant_id = $1 AND filename = $2 LIMIT 1`,
        [tenantId, filename],
      );
      return rows.length > 0;
    });
  }

  /**
   * deleteTenantMedia enumeration: cursor-paginated media rows +
   * courier-invoice file ids in one read snapshot. File deletes
   * happen in the service after this tx closes.
   */
  async purgeEnumeration(
    tenantId: string,
    pageSize: number,
  ): Promise<{ media: PurgeMediaRow[]; invoiceFileIds: (string | null)[] }> {
    return this.read(tenantId, async (tx) => {
      const media: PurgeMediaRow[] = [];
      let cursor: string | null = null;
      for (;;) {
        const page = (await tx.query(
          `SELECT id, url, "blurUrl", "derivativeManifest" FROM "Media" ` +
            `WHERE tenant_id = $1 AND ($2::text IS NULL OR id > $2) ` +
            `ORDER BY id ASC LIMIT $3`,
          [tenantId, cursor, pageSize],
        )) as unknown as PurgeMediaRow[];
        media.push(...page);
        if (page.length < pageSize) break;
        cursor = page[page.length - 1].id;
      }
      const invoices = (await tx.query(
        `SELECT "fileStorageId" FROM "CourierSettlementInvoice" ` +
          `WHERE tenant_id = $1 AND "fileStorageId" IS NOT NULL`,
        [tenantId],
      )) as { fileStorageId: string | null }[];
      return { media, invoiceFileIds: invoices.map((i) => i.fileStorageId) };
    });
  }
}
