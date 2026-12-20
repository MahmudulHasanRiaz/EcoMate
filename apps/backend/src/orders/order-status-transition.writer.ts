import { Prisma } from '@prisma/client';
import type { LaneDPinnedClient } from '../common/lane-d-pinned-drizzle.repository';

/**
 * OrderStatusTransition writer — actor context for the DB trigger.
 *
 * The transition ROW is written by the Postgres trigger
 * `order_status_transition_writer` (migration
 * 20261209230000_order_status_transition_writer), which fires AFTER INSERT
 * or AFTER UPDATE OF "statusId" on "Order" inside the SAME transaction as
 * the status change. That trigger is the single choke point: every present
 * and future status-write path (updateStatus, bulk updateMany, dispatch
 * sync, courier webhooks, packing, refunds, returns, RTN, exchange, POS,
 * import, store ingest, raw SQL) records a transition, tenant-scoped via
 * NEW.tenant_id + RLS, with no path able to forget or to commit the status
 * change without its history row.
 *
 * What the trigger cannot know is WHO acted. Callers that know the actor
 * set tx-local GUCs (set_config(..., true) — cleared at tx end, never leaks
 * across pooled connections or requests) BEFORE the status write, via
 * setTransitionActorContext() below. Paths that do not set context still
 * record a row with actorType 'system' and metadata.source 'db_trigger',
 * so history is complete even where attribution is not yet wired.
 */

export type TransitionActorType = 'staff' | 'system' | 'customer' | 'courier';

export interface TransitionActorContext {
  /** UserProfile.id of the acting staff member, or a reserved constant. */
  actorUserId?: string | null;
  actorType: TransitionActorType;
  note?: string | null;
  /** Stable machine-readable origin, e.g. 'orders.updateStatus'. */
  source: string;
  idempotencyKey?: string | null;
}

const AUTOMATED_ACTORS = new Set([
  'system',
  'reconcile',
  'webhook',
  'courier_webhook',
  'auto',
]);

/** Classify an actor id the same way OrdersService/DispatchService do. */
export function transitionActorTypeFor(
  actorUserId?: string | null,
  courier?: string | null,
): TransitionActorType {
  if (courier) return 'courier';
  if (!actorUserId || AUTOMATED_ACTORS.has(actorUserId)) return 'system';
  if (actorUserId === 'customer') return 'customer';
  return 'staff';
}

/**
 * Stamp actor context for the next status write(s) in this transaction.
 * Must be called on the SAME transaction client that performs the write;
 * the GUCs are transaction-local.
 */
export async function setTransitionActorContext(
  tx: LaneDPinnedClient,
  ctx: TransitionActorContext,
): Promise<void> {
  // Unit-test tx doubles may not implement raw SQL; real Prisma clients do.
  if (typeof tx.$executeRaw !== 'function') return;
  await tx.$executeRaw`
    SELECT
      set_config('app.transition_actor_user_id', ${ctx.actorUserId ?? ''}, true),
      set_config('app.transition_actor_type', ${ctx.actorType}, true),
      set_config('app.transition_note', ${ctx.note ?? ''}, true),
      set_config('app.transition_source', ${ctx.source}, true),
      set_config('app.transition_idempotency_key', ${ctx.idempotencyKey ?? ''}, true)
  `;
}

/**
 * Id of the transition row the trigger just wrote for this order/status,
 * read inside the same transaction (concurrent uncommitted rows are
 * invisible, and the Order row lock serializes writers of one order).
 * Returns null when the trigger has not run (pre-migration database) so
 * callers can fall back to the commission engine's own insert.
 */
export async function latestTransitionId(
  tx: LaneDPinnedClient,
  orderId: string,
  toStatus: string,
): Promise<string | null> {
  if (typeof tx.$queryRaw !== 'function') return null;
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "OrderStatusTransition"
    WHERE "orderId" = ${orderId} AND "toStatus" = ${toStatus}
    ORDER BY "occurredAt" DESC, "createdAt" DESC, "id" DESC
    LIMIT 1
  `;
  return rows[0]?.id ?? null;
}
