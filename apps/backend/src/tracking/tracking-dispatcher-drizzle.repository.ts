import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet39-B 'tracking.dispatcher' (18 sites) +
 * 'tracking.eligibility-gate' (1 site), flag OFF fail-to-Prisma:
 * every Prisma delegate in TrackingDispatcherService (snapshot /
 * replay-archive / outbox reads, dispatch find-or-create + status
 * updates, dispatch-event appends, outbox retry/terminal/release
 * updates) and the eligibility gate's order read.
 *
 * SQL-first parameterized pure SQL, explicit tenant_id = $1,
 * enums ::text, TIMESTAMP(3) bound as UTC wall-time ::timestamp.
 * Each Prisma op was untransacted, so each SQL op is its own
 * short withTenant tx — provider sends stay OUTSIDE any tx,
 * exactly as on the Prisma path (no split closure, no held
 * connection across an external call). Two hardening notes,
 * same values as Prisma: ensureDispatchRow uses
 * INSERT ... ON CONFLICT (snapshotId,provider,destinationId)
 * DO NOTHING + winner re-read (Prisma P2002 loser re-read);
 * releaseStuckOutbox reads+updates in one tx (Prisma issued
 * findFirst+update untransacted; no lost attempt increment).
 * Shapes narrowed to what callers consume (internal reads, no
 * wire shape); eventTime stays bigint-as-string, Number()-
 * converted by the service exactly as Prisma's BigInt was.
 * Standalone Go/Rust end state: $1-placeholder SQL only, no
 * ORM/library surface.
 */

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };
const READ_OPTIONS = { accessMode: 'read-only', operationClass: 'read' } as const;
const wall = (d: Date) => d.toISOString().replace('Z', '');
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

export interface DispatcherSnapshot {
  eventId: string;
  eventType: string;
  eventTime: string;
  orderId: string | null;
  ctxId: string | null;
  actionSource: string | null;
  payload: unknown;
}
export interface DispatcherArchive {
  eventId: string;
  eventType: string;
  eventTime: string;
  archivedPayload: unknown;
}
export interface DispatcherOutbox {
  id: string;
  status: string;
  attemptCount: number;
  configSnapshot: unknown;
}
export interface DispatcherDispatchRow {
  id: string;
  status: string;
  attemptCount: number;
  pixelId: string | null;
  providerEventId: string | null;
}
export interface EligibilityOrder {
  id: string;
  source: string | null;
  salesChannel: string | null;
  sourcePlatform: string | null;
  sourceType: string | null;
  posSessionId: string | null;
  idempotencyKey: string | null;
  salesChannelType: string | null;
  marketingChannel: string | null;
  storeId: string | null;
  showroomId: string | null;
}

const DISPATCH_COLS = `id, status, "attemptCount", "pixelId", "providerEventId"`;

export class TrackingDispatcherDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async snapshotById(
    tenantId: string,
    id: string,
  ): Promise<DispatcherSnapshot | null> {
    const rows = await this.database.withTenant(
      tenantId,
      async (tx: Tx) =>
        tx.query(
          `SELECT "eventId", "eventType", "eventTime"::text AS "eventTime", ` +
            `"orderId", "ctxId", "actionSource", payload ` +
            `FROM "TrackingSnapshot" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, id],
        ),
      READ_OPTIONS,
    );
    return (rows[0] as unknown as DispatcherSnapshot) ?? null;
  }

  async archiveBySnapshotId(
    tenantId: string,
    snapshotId: string,
  ): Promise<DispatcherArchive | null> {
    const rows = await this.database.withTenant(
      tenantId,
      async (tx: Tx) =>
        tx.query(
          `SELECT "eventId", "eventType", "eventTime"::text AS "eventTime", ` +
            `"archivedPayload" FROM "TrackingReplayArchive" ` +
            `WHERE tenant_id = $1 AND "snapshotId" = $2 LIMIT 1`,
          [tenantId, snapshotId],
        ),
      READ_OPTIONS,
    );
    return (rows[0] as unknown as DispatcherArchive) ?? null;
  }

  async outboxById(
    tenantId: string,
    id: string,
  ): Promise<DispatcherOutbox | null> {
    const rows = await this.database.withTenant(
      tenantId,
      async (tx: Tx) =>
        tx.query(
          `SELECT id, status, "attemptCount", "configSnapshot" ` +
            `FROM "TrackingOutbox" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, id],
        ),
      READ_OPTIONS,
    );
    if (!rows[0]) return null;
    return {
      ...(rows[0] as unknown as DispatcherOutbox),
      attemptCount: Number(rows[0].attemptCount),
    };
  }

  /** Crash-safety release: CLAIMED -> PENDING, attemptCount+1. */
  async releaseStuckOutbox(
    tenantId: string,
    id: string,
    nextAttemptAtFor: (nextAttempt: number) => Date,
  ): Promise<void> {
    await this.database.withTenant(tenantId, async (tx: Tx) => {
      const rows = await tx.query(
        `SELECT status, "attemptCount" FROM "TrackingOutbox" ` +
          `WHERE tenant_id = $1 AND id = $2 LIMIT 1 FOR UPDATE`,
        [tenantId, id],
      );
      if (!rows[0] || rows[0].status !== 'CLAIMED') return;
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

  async dispatchByTarget(
    tenantId: string,
    snapshotId: string,
    provider: string,
    destinationId: string,
  ): Promise<DispatcherDispatchRow | null> {
    const rows = await this.database.withTenant(
      tenantId,
      async (tx: Tx) =>
        tx.query(
          `SELECT ${DISPATCH_COLS} FROM "TrackingDispatch" ` +
            `WHERE tenant_id = $1 AND "snapshotId" = $2 ` +
            `AND provider = $3 AND "destinationId" = $4 LIMIT 1`,
          [tenantId, snapshotId, provider, destinationId],
        ),
      READ_OPTIONS,
    );
    return this.dispatchRow(rows[0]);
  }

  /**
   * Find-or-create under @@unique([snapshotId,provider,
   * destinationId]); concurrent loser re-reads the winner.
   */
  async ensureDispatchRow(
    tenantId: string,
    input: {
      snapshotId: string;
      eventId: string;
      orderId: string | null;
      ctxId: string | null;
      queueJobId: string;
      provider: string;
      destinationId: string;
      pixelId: string | null;
      status: string;
      adapterVersion: number | null;
      providerApiVersion: string | null;
      payloadVersion: number | null;
      normalizerVersion: number | null;
    },
  ): Promise<{ row: DispatcherDispatchRow; created: boolean }> {
    return this.database.withTenant(tenantId, async (tx: Tx) => {
      const existing = await tx.query(
        `SELECT ${DISPATCH_COLS} FROM "TrackingDispatch" ` +
          `WHERE tenant_id = $1 AND "snapshotId" = $2 ` +
          `AND provider = $3 AND "destinationId" = $4 LIMIT 1`,
        [tenantId, input.snapshotId, input.provider, input.destinationId],
      );
      if (existing[0]) {
        return { row: this.dispatchRow(existing[0])!, created: false };
      }
      const inserted = await tx.query(
        `INSERT INTO "TrackingDispatch" (tenant_id, id, "snapshotId", ` +
          `"eventId", "orderId", "ctxId", "queueJobId", provider, ` +
          `"destinationId", "pixelId", status, "providerEventId", ` +
          `"attemptCount", "adapterVersion", "providerApiVersion", ` +
          `"payloadVersion", "normalizerVersion", "createdAt", "updatedAt") ` +
          `VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$4,0,$12,$13,$14,$15,` +
          `${NOW_UTC},${NOW_UTC}) ` +
          `ON CONFLICT ("snapshotId", provider, "destinationId") DO NOTHING ` +
          `RETURNING ${DISPATCH_COLS}`,
        [
          tenantId,
          randomUUID(),
          input.snapshotId,
          input.eventId,
          input.orderId,
          input.ctxId,
          input.queueJobId,
          input.provider,
          input.destinationId,
          input.pixelId,
          input.status,
          input.adapterVersion,
          input.providerApiVersion,
          input.payloadVersion,
          input.normalizerVersion,
        ],
      );
      if (inserted[0]) {
        return { row: this.dispatchRow(inserted[0])!, created: true };
      }
      const winner = await tx.query(
        `SELECT ${DISPATCH_COLS} FROM "TrackingDispatch" ` +
          `WHERE tenant_id = $1 AND "snapshotId" = $2 ` +
          `AND provider = $3 AND "destinationId" = $4 LIMIT 1`,
        [tenantId, input.snapshotId, input.provider, input.destinationId],
      );
      if (!winner[0]) {
        throw new Error(
          'TrackingDispatch insert conflicted but winner row is not visible',
        );
      }
      return { row: this.dispatchRow(winner[0])!, created: false };
    });
  }

  /** Whitelisted dispatch status/attempt/result update. */
  async updateDispatch(
    tenantId: string,
    id: string,
    data: {
      status: string;
      errorMsg?: string | null;
      attemptCount?: number;
      providerEventId?: string | null;
      httpStatus?: number | null;
      responseBody?: string | null;
      payloadSnapshot?: unknown;
    },
  ): Promise<void> {
    const sets: string[] = ['status = $3', `"updatedAt" = ${NOW_UTC}`];
    const params: unknown[] = [tenantId, id, data.status];
    const add = (col: string, value: unknown, cast = '') => {
      params.push(value);
      sets.push(`"${col}" = $${params.length}${cast}`);
    };
    if ('errorMsg' in data) add('errorMsg', data.errorMsg ?? null);
    if ('attemptCount' in data) add('attemptCount', data.attemptCount);
    if ('providerEventId' in data)
      add('providerEventId', data.providerEventId ?? null);
    if ('httpStatus' in data) add('httpStatus', data.httpStatus ?? null);
    if ('responseBody' in data) add('responseBody', data.responseBody ?? null);
    if ('payloadSnapshot' in data) {
      add(
        'payloadSnapshot',
        data.payloadSnapshot == null
          ? null
          : JSON.stringify(data.payloadSnapshot),
        '::jsonb',
      );
    }
    await this.database.withTenant(tenantId, async (tx: Tx) => {
      await tx.query(
        `UPDATE "TrackingDispatch" SET ${sets.join(', ')} ` +
          `WHERE tenant_id = $1 AND id = $2`,
        params,
      );
    });
  }

  /** Outbox retry (PENDING + backoff) or terminal (SENT/DEAD). */
  async updateOutbox(
    tenantId: string,
    id: string,
    data: {
      status: string;
      attemptCount?: number;
      nextAttemptAt?: Date;
      dispatchedAt?: Date;
      lastError?: string | null;
      clearLock?: boolean;
    },
  ): Promise<void> {
    const sets: string[] = ['status = $3'];
    const params: unknown[] = [tenantId, id, data.status];
    if ('attemptCount' in data) {
      params.push(data.attemptCount);
      sets.push(`"attemptCount" = $${params.length}`);
    }
    if (data.nextAttemptAt) {
      params.push(wall(data.nextAttemptAt));
      sets.push(`"nextAttemptAt" = $${params.length}::timestamp`);
    }
    if (data.dispatchedAt) {
      params.push(wall(data.dispatchedAt));
      sets.push(`"dispatchedAt" = $${params.length}::timestamp`);
    }
    if ('lastError' in data) {
      params.push(data.lastError ?? null);
      sets.push(`"lastError" = $${params.length}`);
    }
    if (data.clearLock) sets.push('"lockedAt" = NULL', '"lockedBy" = NULL');
    await this.database.withTenant(tenantId, async (tx: Tx) => {
      await tx.query(
        `UPDATE "TrackingOutbox" SET ${sets.join(', ')} ` +
          `WHERE tenant_id = $1 AND id = $2`,
        params,
      );
    });
  }

  async appendDispatchEvent(
    tenantId: string,
    input: {
      snapshotId: string;
      eventId: string;
      orderId: string | null;
      ctxId: string | null;
      provider: string | null;
      queueJobId: string;
      fromStatus: string | null;
      toStatus: string;
      attempt?: number;
      message: string | null;
    },
  ): Promise<void> {
    await this.database.withTenant(tenantId, async (tx: Tx) => {
      await tx.query(
        `INSERT INTO "TrackingDispatchEvent" (tenant_id, id, "snapshotId", ` +
          `"eventId", "orderId", "ctxId", provider, "queueJobId", ` +
          `"fromStatus", "toStatus", attempt, message, "createdAt") ` +
          `VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,${NOW_UTC})`,
        [
          tenantId,
          randomUUID(),
          input.snapshotId,
          input.eventId,
          input.orderId,
          input.ctxId,
          input.provider,
          input.queueJobId,
          input.fromStatus,
          input.toStatus,
          input.attempt ?? null,
          input.message,
        ],
      );
    });
  }

  /** Eligibility gate order read (enums ::text). */
  async eligibilityOrder(
    tenantId: string,
    orderId: string,
  ): Promise<EligibilityOrder | null> {
    const rows = await this.database.withTenant(
      tenantId,
      async (tx: Tx) =>
        tx.query(
          `SELECT id, source::text AS source, ` +
            `"salesChannel"::text AS "salesChannel", "sourcePlatform", ` +
            `"sourceType", "posSessionId", "idempotencyKey", ` +
            `"salesChannelType"::text AS "salesChannelType", ` +
            `"marketingChannel"::text AS "marketingChannel", ` +
            `"storeId", "showroomId" FROM "Order" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, orderId],
        ),
      READ_OPTIONS,
    );
    return (rows[0] as unknown as EligibilityOrder) ?? null;
  }

  private dispatchRow(row: Row | undefined): DispatcherDispatchRow | null {
    if (!row) return null;
    return {
      ...(row as unknown as DispatcherDispatchRow),
      attemptCount: Number(row.attemptCount),
    };
  }
}

function selection(
  key: string,
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: TrackingDispatcherDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(key as ClosureKey, tenantId)) return null;
  if (!database) {
    throw new Error(
      `Closure "${key}" is enabled but DatabaseService is not wired ` +
        'into TrackingModule; refusing to silently fall back to Prisma',
    );
  }
  return {
    repository: new TrackingDispatcherDrizzleRepository(database),
    tenantId,
  };
}

/** Packet39-B selection; context-less callers stay Prisma. */
export function trackingDrizzleDispatcher(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
) {
  return selection('tracking.dispatcher', database, flags);
}

export function trackingDrizzleEligibilityGate(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
) {
  return selection('tracking.eligibility-gate', database, flags);
}
