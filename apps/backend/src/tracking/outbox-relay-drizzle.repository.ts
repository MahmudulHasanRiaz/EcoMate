import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet37-C 'tracking.outbox-relay' (proposed key, flag OFF,
 * coordinator registers + env companions): OutboxRelayService
 * closure — SKIP LOCKED claim, releaseLock read+update.
 * BullMQ enqueue stays OUTSIDE any tx in the service.
 *
 * SQL-first parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 on claim outer+inner and release (the Prisma
 * raw claim relied on tenant context/RLS alone; explicit
 * predicate is defence in depth, same rows under RLS).
 * Claim order priority DESC, nextAttemptAt ASC + id ASC
 * tiebreaker (previously unspecified). Release is ONE tx
 * (Prisma issued findFirst+update untransacted; same values,
 * no lost increment race). nextAttemptAt bound UTC wall-time
 * ::timestamp (TIMESTAMP(3)).
 */

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

const wall = (d: Date) => d.toISOString().replace('Z', '');

export interface ClaimedRow {
  id: string;
  snapshotId: string;
  attemptCount: number;
}

export class OutboxRelayDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async claim(
    tenantId: string,
    batchSize: number,
    instanceId: string,
  ): Promise<ClaimedRow[]> {
    return this.database.withTenant(tenantId, async (tx: Tx) => {
      const rows = await tx.query(
        `UPDATE "TrackingOutbox" SET status = 'CLAIMED', ` +
          `"lockedAt" = now(), "lockedBy" = $3 ` +
          `WHERE tenant_id = $1 AND id IN (` +
          `SELECT id FROM "TrackingOutbox" ` +
          `WHERE tenant_id = $1 AND status = 'PENDING' ` +
          `AND "nextAttemptAt" <= now() AND "lockedAt" IS NULL ` +
          `ORDER BY priority DESC, "nextAttemptAt" ASC, id ASC ` +
          `LIMIT $2 FOR UPDATE SKIP LOCKED) ` +
          `RETURNING id, "snapshotId", "attemptCount"`,
        [tenantId, batchSize, instanceId],
      );
      return rows.map((r) => ({
        id: r.id as string,
        snapshotId: r.snapshotId as string,
        attemptCount: Number(r.attemptCount),
      }));
    });
  }

  async releaseLock(
    tenantId: string,
    id: string,
    nextAttemptAtFor: (nextAttempt: number) => Date,
  ): Promise<void> {
    await this.database.withTenant(tenantId, async (tx: Tx) => {
      const rows = await tx.query(
        `SELECT "attemptCount" FROM "TrackingOutbox" ` +
          `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, id],
      );
      if (!rows[0]) return;
      const nextAttempt = Number(rows[0].attemptCount) + 1;
      await tx.query(
        `UPDATE "TrackingOutbox" SET status = 'PENDING', ` +
          `"attemptCount" = $3, "nextAttemptAt" = $4::timestamp, ` +
          `"lockedAt" = NULL, "lockedBy" = NULL ` +
          `WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id, nextAttempt, wall(nextAttemptAtFor(nextAttempt))],
      );
    });
  }
}

/**
 * Packet37-C selection (proposed key, flag OFF until coordinator
 * registers it + env companions; ClosureKey cast goes away then).
 * Context-less callers stay Prisma; enabled-but-unwired throws.
 */
export function trackingDrizzleOutboxRelay(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: OutboxRelayDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled('tracking.outbox-relay' as ClosureKey, tenantId)
  ) {
    return null;
  }
  if (!database) {
    throw new Error(
      'Closure "tracking.outbox-relay" is enabled but ' +
        'DatabaseService is not wired into TrackingModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return {
    repository: new OutboxRelayDrizzleRepository(database),
    tenantId,
  };
}
