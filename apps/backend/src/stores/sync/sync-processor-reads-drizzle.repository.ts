import type { DatabaseService } from '../../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../../database/flags';
import { getTenantContext } from '../../tenancy/tenant-context';

/**
 * Packet38-B 'stores.sync-processor-reads' (proposed key, flag OFF,
 * coordinator registers + env companions): the 3 Prisma reads left
 * in sync.processors.ts — sweepProductIds assignment leg (product +
 * reconcile processors), StoreProductSyncProcessor.fanOut store list,
 * StoreOrderIngestProcessor.orderSyncSkip gate read. Rule-matched
 * sweep leg (DistributionService) and all run/queue writes stay with
 * their owning closures; this key only swaps these reads.
 *
 * SQL-first parameterized pure SQL, explicit tenant_id = $1, enums
 * ::text. Shapes narrowed to what callers consume (fanOut used
 * id/kind only; gate used autoSyncEnabled/settings only) — internal
 * reads, no wire shape. Sweep take-cap has no ORDER BY, mirroring
 * Prisma's unspecified order (existing nondeterminism, not widened).
 * orderSyncSkip keeps its fail-open catch in the processor.
 */

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };
const READ_OPTIONS = { accessMode: 'read-only', operationClass: 'read' } as const;

export class SyncProcessorReadsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async sweepAssignmentProductIds(
    tenantId: string,
    storeId: string,
    cap: number,
  ): Promise<string[]> {
    const rows = await this.database.withTenant(
      tenantId,
      async (tx: Tx) =>
        tx.query(
          `SELECT "productId" FROM "ProductStoreAssignment" ` +
            `WHERE tenant_id = $1 AND "storeId" = $2 LIMIT $3`,
          [tenantId, storeId, cap],
        ),
      READ_OPTIONS,
    );
    return rows.map((r) => r.productId as string);
  }

  async fanOutStores(
    tenantId: string,
  ): Promise<Array<{ id: string; kind: string }>> {
    const rows = await this.database.withTenant(
      tenantId,
      async (tx: Tx) =>
        tx.query(
          `SELECT id, kind::text AS kind FROM "Store" ` +
            `WHERE tenant_id = $1 AND status::text <> 'DISCONNECTED'`,
          [tenantId],
        ),
      READ_OPTIONS,
    );
    return rows as Array<{ id: string; kind: string }>;
  }

  async orderSyncGateStore(
    tenantId: string,
    storeId: string,
  ): Promise<{ autoSyncEnabled: boolean; settings: unknown } | null> {
    const rows = await this.database.withTenant(
      tenantId,
      async (tx: Tx) =>
        tx.query(
          `SELECT "autoSyncEnabled", settings FROM "Store" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, storeId],
        ),
      READ_OPTIONS,
    );
    return (rows[0] as { autoSyncEnabled: boolean; settings: unknown }) ?? null;
  }
}

/**
 * Packet38-B selection (proposed key, flag OFF until coordinator
 * registers it + env companions; ClosureKey cast goes away then).
 * Context-less callers stay Prisma; enabled-but-unwired throws.
 */
export function storesDrizzleSyncProcessorReads(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: SyncProcessorReadsDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled('stores.sync-processor-reads' as ClosureKey, tenantId)
  ) {
    return null;
  }
  if (!database) {
    throw new Error(
      'Closure "stores.sync-processor-reads" is enabled but ' +
        'DatabaseService is not wired into StoresModule; refusing ' +
        'to silently fall back to Prisma',
    );
  }
  return {
    repository: new SyncProcessorReadsDrizzleRepository(database),
    tenantId,
  };
}
