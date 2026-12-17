import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';
import type { ClaimedCourierWebhookEvent } from './courier-webhook-consumer.service';

/**
 * Packet38-B 'courier-manager.webhook-consumer' (proposed key, flag
 * OFF, coordinator registers + env companions): CourierWebhookConsumer
 * bookkeeping closure — claim (raw SKIP-LOCKED UPDATE), updateEvent
 * (outcome/reschedule/dead), sweepProcessed (30d PROCESSED delete).
 * 3 Prisma sites (1 $queryRaw + update + deleteMany). Handler apply
 * (CourierWebhookService) and attempt completion
 * (WebhookAttemptService) stay with their owning closures — each
 * bookkeeping write is its own tx, exactly as Prisma autocommit.
 *
 * SQL-first parameterized pure SQL, explicit tenant_id = $1 (claim
 * subquery + NOT EXISTS ordering guard + outer update all pinned;
 * Prisma raw relied on the app.tenant_id GUC alone). Claim semantics
 * byte-identical: due PENDING or stale PROCESSING, earlier-row
 * ordering guard per (courier, consignmentId), receivedAt/id order,
 * attempts+1, lockedAt=now(). updateEvent data is a closed whitelist
 * (status/nextAttemptAt/processedAt/lockedAt/lockedBy/lastError) —
 * unknown keys throw instead of interpolating identifiers.
 */

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

const UPDATE_COLUMNS: Record<string, string> = {
  status: 'status',
  nextAttemptAt: '"nextAttemptAt"',
  processedAt: '"processedAt"',
  lockedAt: '"lockedAt"',
  lockedBy: '"lockedBy"',
  lastError: '"lastError"',
};

export class CourierWebhookConsumerDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async claim(
    tenantId: string,
    batchSize: number,
    instanceId: string,
    staleLockMs: number,
  ): Promise<ClaimedCourierWebhookEvent[]> {
    const rows = await this.database.withTenant(tenantId, async (tx: Tx) =>
      tx.query(
        `UPDATE "CourierWebhookEvent" AS e SET status = 'PROCESSING', ` +
          `"lockedAt" = now(), "lockedBy" = $3, attempts = e.attempts + 1 ` +
          `WHERE e.tenant_id = $1 AND e.id IN (` +
          `SELECT c.id FROM "CourierWebhookEvent" AS c ` +
          `WHERE c.tenant_id = $1 AND ((c.status = 'PENDING' AND ` +
          `c."nextAttemptAt" <= now()) OR (c.status = 'PROCESSING' AND ` +
          `c."lockedAt" < now() - ($4::int * interval '1 millisecond'))) ` +
          `AND NOT EXISTS (SELECT 1 FROM "CourierWebhookEvent" AS earlier ` +
          `WHERE earlier.tenant_id = $1 AND earlier.courier = c.courier ` +
          `AND c."consignmentId" IS NOT NULL ` +
          `AND earlier."consignmentId" = c."consignmentId" ` +
          `AND earlier.status IN ('PENDING', 'PROCESSING') ` +
          `AND (earlier."receivedAt", earlier.id) < (c."receivedAt", c.id)) ` +
          `ORDER BY c."receivedAt" ASC, c.id ASC LIMIT $2 ` +
          `FOR UPDATE SKIP LOCKED) ` +
          `RETURNING e.id, e.courier, e.payload, e."authResult", ` +
          `e."attemptId", e."correlationId", e."consignmentId", e.invoice, ` +
          `e."notificationType", e.attempts, e."receivedAt"`,
        [tenantId, batchSize, instanceId, staleLockMs],
      ),
    );
    return (rows as unknown as ClaimedCourierWebhookEvent[]).sort(
      (a, b) =>
        new Date(a.receivedAt).getTime() - new Date(b.receivedAt).getTime() ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  }

  async updateEvent(
    tenantId: string,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    const keys = Object.keys(data);
    for (const k of keys) {
      if (!UPDATE_COLUMNS[k]) {
        throw new Error(`courier webhook updateEvent: unknown column "${k}"`);
      }
    }
    if (keys.length === 0) return;
    const sets = keys.map((k, i) => `${UPDATE_COLUMNS[k]} = $${i + 3}`).join(', ');
    await this.database.withTenant(tenantId, async (tx: Tx) => {
      const rows = await tx.query(
        `UPDATE "CourierWebhookEvent" SET ${sets} ` +
          `WHERE tenant_id = $1 AND id = $2 RETURNING id`,
        [tenantId, id, ...keys.map((k) => data[k])],
      );
      // Prisma update() throws P2025 on a missing row; mirror it so
      // the consumer's catch/log path is identical.
      if (rows.length === 0) {
        throw new Error(`CourierWebhookEvent ${id} not found`);
      }
    });
  }

  async sweepProcessed(tenantId: string, cutoff: Date): Promise<number> {
    const rows = await this.database.withTenant(tenantId, async (tx: Tx) =>
      tx.query(
        `DELETE FROM "CourierWebhookEvent" WHERE tenant_id = $1 ` +
          `AND status = 'PROCESSED' AND "processedAt" < $2 RETURNING id`,
        [tenantId, cutoff],
      ),
    );
    return rows.length;
  }
}

/**
 * Packet38-B selection (proposed key, flag OFF until coordinator
 * registers it + env companions; ClosureKey cast goes away then).
 * Context-less callers stay Prisma; enabled-but-unwired throws.
 */
export function courierDrizzleWebhookConsumer(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: CourierWebhookConsumerDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled('courier-manager.webhook-consumer' as ClosureKey, tenantId)
  ) {
    return null;
  }
  if (!database) {
    throw new Error(
      'Closure "courier-manager.webhook-consumer" is enabled but ' +
        'DatabaseService is not wired into CourierManagerModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return {
    repository: new CourierWebhookConsumerDrizzleRepository(database),
    tenantId,
  };
}
