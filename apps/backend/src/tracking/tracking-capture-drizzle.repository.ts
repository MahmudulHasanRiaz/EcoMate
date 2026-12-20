import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import {
  getTenantContext,
  requireTenantId,
} from '../tenancy/tenant-context';
import { SCHEMA_VERSION } from './tracking.constants';
import type { TrackingSnapshotPayload } from './tracking-snapshot.types';

/**
 * Packet25 batch C — TrackingCaptureService.capture SQL InTx leaf,
 * dual-path flag OFF (proposed granular key 'tracking.capture',
 * never coarse 'tracking.writes'). Prerequisite leaf for the
 * orders.create whole-tx closure (packet24 batch A census): the
 * exactly-once eventId ledger leg must JOIN the caller's SQL tx,
 * never split across pools.
 *
 * One SQL engine, three entry shapes:
 *  - captureTrackingInTx(tx, tenantId, input): the leaf. Joins the
 *    caller's TenantTx (future orders.create; today the packet24-C
 *    POS sale tx, whose private capture twin now delegates here).
 *    Flag-agnostic by design — an owning closure that has flipped
 *    cannot half-run its tx on Prisma, so its registry entry must
 *    `requires: ['tracking.capture']` (courier-import /
 *    customer-credit.grant-spend precedent) instead of the leaf
 *    re-checking a flag mid-tx.
 *  - TrackingCaptureDrizzleRepository.capture(tenantId, input):
 *    standalone form, one withTenant tx. Selected by
 *    TrackingCaptureService only when NO caller Prisma tx was
 *    supplied; a caller Prisma tx stays pinned on Prisma
 *    (converting the leg alone would split that tx).
 *  - selectTrackingCapture(): flag selection, fail-to-Prisma.
 *
 * Exactly-once semantics, identical to the Prisma path:
 *  - Snapshot INSERT ... ON CONFLICT DO NOTHING (no conflict
 *    target) = Prisma createMany skipDuplicates. It absorbs BOTH
 *    unique guards: global "eventId" UNIQUE and the
 *    (tenant_id, "orderId", "eventType") Purchase/Refund ledger.
 *    Concurrent same-eventId writers serialise on speculative
 *    insertion: loser waits, then DO NOTHING -> DEDUPED (winner
 *    committed) or inserts -> CAPTURED (winner aborted). Exactly
 *    one snapshot + one outbox row ever exist per eventId.
 *  - DEDUPED writes the best-effort provider-null 'capture dedup'
 *    TrackingDispatchEvent marker (monitoring dedupRate signal)
 *    and never throws. The marker leg runs under an explicit
 *    SAVEPOINT (ROLLBACK TO on error): golden-proven necessary —
 *    a bare try/catch inside a PG tx cannot un-abort it, and the
 *    Prisma path only survives a marker error because Prisma's
 *    interactive-tx engine savepoints each query internally.
 *    Explicit here so the leaf is safe on a raw tx handle.
 *  - Marker lookup is tenant_id = $1 AND eventId = $2. When the
 *    conflict was the ledger guard (different eventId, same
 *    tenant/order/type) or another tenant's identical eventId
 *    (eventId is globally unique — preserved, not re-scoped),
 *    no row is visible and no marker is written, exactly as the
 *    Prisma findFirst under RLS behaves.
 *  - NULL orderId never conflicts on the ledger guard (Postgres
 *    NULLs distinct), so repeated browser events of one type
 *    still capture; eventId remains their only dedup.
 *  - Outbox INSERT ... ON CONFLICT ("snapshotId") DO NOTHING,
 *    PENDING, priority 10 for Purchase/Refund else 0.
 *
 * The leaf does NOT savepoint the whole capture: snapshot+outbox
 * are atomic with the caller (that is the point of joining).
 * A caller that wants best-effort capture (POS sale, future
 * orders lifecycle legs) wraps the leaf in its own SAVEPOINT,
 * as pos-sale-drizzle.repository.ts does.
 *
 * Pinned divergences vs Prisma: DB tx clock now() AT TIME ZONE
 * 'UTC' for createdAt/nextAttemptAt (Prisma: DB default +
 * app-clock nextAttemptAt), RETURNING id instead of read-back,
 * explicit marker savepoint (same observable containment). eventTime binds via
 * BigInt(input.eventTime) so a non-integer throws exactly as
 * the Prisma path throws. Payload/configSnapshot JSON.stringify
 * (undefined keys dropped, as Prisma Json serialisation does).
 *
 * SQL-first (DEC-1): parameterized pure SQL on tx.query,
 * tenant_id = $1 explicit on every statement (defence-in-depth
 * over withTenant RLS GUC). Table names verbatim (no @@map on
 * tracking models). Errors surface; no silent Prisma fallback.
 * ensureValidatedDispatch stays Prisma pinned (separate
 * closure decision; autocommit multi-statement revival, not
 * part of the capture ledger).
 */

export interface TrackingCaptureInput {
  eventId: string;
  eventType: string;
  orderId?: string;
  ctxId?: string;
  eventTime: number;
  actionSource?: string;
  payload: TrackingSnapshotPayload;
  configSnapshot?: Record<string, unknown>;
}

export type TrackingCaptureResult =
  | { status: 'CAPTURED'; snapshotId: string }
  | { status: 'DEDUPED' };

/** Minimal tx facade the leaf needs (TenantTx / StockTx shape). */
export type TrackingCaptureTx = {
  query: (
    sql: string,
    params?: unknown[],
  ) => Promise<Record<string, unknown>[]>;
};

const HIGH_PRIORITY_EVENT_TYPES = new Set(['Purchase', 'Refund']);
const HIGH_PRIORITY = 10;
const NORMAL_PRIORITY = 0;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/**
 * Exactly-once capture joining the caller's tx. Never opens,
 * commits or rolls back a transaction; the only savepoint is
 * the contained dedup-marker leg.
 */
export async function captureTrackingInTx(
  tx: TrackingCaptureTx,
  tenantId: string,
  input: TrackingCaptureInput,
): Promise<TrackingCaptureResult> {
  const snapshotId = randomUUID();
  const inserted = await tx.query(
    `INSERT INTO "TrackingSnapshot" AS s (tenant_id, id, "eventId", ` +
      `"eventType", "orderId", "ctxId", "eventTime", "actionSource", ` +
      `"schemaVersion", payload, "createdAt") ` +
      `VALUES ($1, $2, $3, $4, $5, $6, $7::bigint, $8, $9, $10::jsonb, ${NOW_UTC}) ` +
      `ON CONFLICT DO NOTHING RETURNING s.id`,
    [
      tenantId,
      snapshotId,
      input.eventId,
      input.eventType,
      input.orderId ?? null,
      input.ctxId ?? null,
      BigInt(input.eventTime).toString(),
      input.actionSource ?? null,
      SCHEMA_VERSION,
      JSON.stringify(input.payload),
    ],
  );

  if (!inserted[0]) {
    // DEDUPED: best-effort marker, never throws (return contract).
    // Savepoint contains a marker failure so it cannot abort the
    // caller's tx (raw tx handle has no Prisma per-query savepoint).
    try {
      await tx.query(`SAVEPOINT tracking_capture_dedup`);
      const existing = await tx.query(
        `SELECT s.id FROM "TrackingSnapshot" s ` +
          `WHERE s.tenant_id = $1 AND s."eventId" = $2 LIMIT 1`,
        [tenantId, input.eventId],
      );
      if (existing[0]) {
        await tx.query(
          `INSERT INTO "TrackingDispatchEvent" AS e (tenant_id, id, ` +
            `"snapshotId", "eventId", "orderId", "ctxId", provider, ` +
            `"toStatus", message, "createdAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6, NULL, 'DEDUPED', ` +
            `'capture dedup', ${NOW_UTC})`,
          [
            tenantId,
            randomUUID(),
            existing[0].id,
            input.eventId,
            input.orderId ?? null,
            input.ctxId ?? null,
          ],
        );
      }
      await tx.query(`RELEASE SAVEPOINT tracking_capture_dedup`);
    } catch {
      // Marker is best-effort; restore the tx to the savepoint.
      // Guarded: if the savepoint itself never landed (tx already
      // aborted by the caller), there is nothing to roll back to
      // and the DEDUPED contract still holds.
      try {
        await tx.query(`ROLLBACK TO SAVEPOINT tracking_capture_dedup`);
        await tx.query(`RELEASE SAVEPOINT tracking_capture_dedup`);
      } catch {
        /* savepoint absent — nothing to contain */
      }
    }
    return { status: 'DEDUPED' };
  }

  const priority = HIGH_PRIORITY_EVENT_TYPES.has(input.eventType)
    ? HIGH_PRIORITY
    : NORMAL_PRIORITY;
  await tx.query(
    `INSERT INTO "TrackingOutbox" AS o (tenant_id, id, "snapshotId", ` +
      `"configSnapshot", status, "nextAttemptAt", priority, "createdAt") ` +
      `VALUES ($1, $2, $3, $4::jsonb, 'PENDING', ${NOW_UTC}, $5, ${NOW_UTC}) ` +
      `ON CONFLICT ("snapshotId") DO NOTHING`,
    [
      tenantId,
      randomUUID(),
      snapshotId,
      JSON.stringify(input.configSnapshot ?? {}),
      priority,
    ],
  );
  return { status: 'CAPTURED', snapshotId };
}

export class TrackingCaptureDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  /** Standalone capture: leaf inside its own withTenant tx. */
  async capture(
    tenantId: string,
    input: TrackingCaptureInput,
  ): Promise<TrackingCaptureResult> {
    return this.database.withTenant(tenantId, (tx) =>
      captureTrackingInTx(tx, tenantId, input),
    );
  }
}

// Packet25-C granular key, registered packet25 integration
// (registry + env companions, flag OFF / fail-to-Prisma).
const TRACKING_CAPTURE_KEY: ClosureKey = 'tracking.capture';

export function selectTrackingCapture(
  flags: ClosureFlagsService | undefined,
  repository: TrackingCaptureDrizzleRepository | undefined,
): { repository: TrackingCaptureDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(TRACKING_CAPTURE_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "tracking.capture" is enabled but DatabaseService is not ' +
        'wired into TrackingModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}
