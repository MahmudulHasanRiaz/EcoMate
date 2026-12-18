/**
 * Store order status push — central-commerce P7 (§8.6, BR-17).
 *
 * EcoMate → store direction for orders that have a `StoreOrderMapping`:
 * triggered post-commit from the order confirm/cancel/return/Delivered
 * hooks (`OrdersService` calls `notifyOrderStatusChanged`, which only
 * enqueues — never throws into the order path, R-2), plus the ingest-time
 * Hold push (`notifyIngestedOrder`, Boss decision 2026-11-24: a newly
 * ingested Confirmed or Pending order is put on hold remotely so the
 * channel never double-fulfils it; an order that lands already Hold is
 * skipped). The worker:
 *
 *  - re-reads mapping + live order status (never trusts the payload, so a
 *    stale enqueue after a re-hold is a `STATUS_SUPERSEDED` skip, not a push);
 *  - resolves the provider target through
 *    `capabilities.orderStatusUpdateTargets` (case-insensitive; core branches
 *    on capabilities, never on a provider slug): Cancelled → `cancelled`,
 *    Delivered → `completed`, Returned → `cancelled` (Boss 2026-11-24 — a
 *    return cancels the remote order; the old NO_PUSH_TARGET_FOR_RETURNED
 *    skip is gone), Confirmed → `on-hold` (Boss 2026-11-24, restated —
 *    confirming an order holds it remotely; already-hold is skipped, never
 *    re-pushed). An explicit-target job (ingest Hold push) carries its
 *    own target (`on-hold`) and a live-status precondition instead;
 *  - is idempotent via `StoreOrderMapping.lastPushedStatus`: a repeat run
 *    with the same canonical target no-ops with zero provider calls;
 *  - verifies every push by read-back (`provider.readOrderStatus`): mismatch
 *    → exactly one repair push + re-read → still mismatched → classified
 *    failure (retry ladder) ending in an `ORDER_PUSH_VERIFY_FAILED` issue;
 *    the read-back match is synonym-aware (`TARGET_SYNONYMS` — Shopify
 *    reads back `FULFILLED` for canonical `completed`);
 *  - retries per the standard classification (§8.1 ladder, engine-owned —
 *    BullMQ attempts stay 1 so permanent failures never loop).
 *  - an explicit ingest-time Hold job on a provider with no hold
 *    equivalent (Shopify) takes the provider's ingest marker instead
 *    (`markIngestedOrder` — Shopify tags the order `EcoMate`, Boss
 *    2026-11-25): best-effort, recorded as a skip, never a failure.
 *
 * BR-17: only status travels outward; totals/items/prices are never read,
 * never written. Shopify implements pushOrderStatus + markIngestedOrder
 * and Custom implements pushOrderStatus (bridge POST
 * /orders/:id/status) — neither is stubbed. A stub throw survives only
 * for a provider method with no implementation at all (base-provider
 * stub) — classified (permanent) and recorded, never swallowed.
 *
 * Dual-number tracking write-back (Boss 2026-12-15): ingest also
 * enqueues an `order-number-writeback` job (every landed status) that
 * writes EcoMate's order number (Order.displayId) onto the platform
 * order via `provider.writeOrderNumber` — Woo meta
 * `_ecomate_order_number`, Shopify `ecomate-order:`/`ecomate-status:`
 * tags + `ecomate.*` metafields, Custom bridge status-push body
 * `ecomate_order_number` — so guest tracking accepts EITHER number
 * with the matching phone. Idempotent at the provider, same retry
 * ladder + issue recording as the status push, and a write-back
 * failure NEVER fails ingest (enqueue is non-propagating, R-2). A
 * successful status push re-enqueues the write-back so the Shopify
 * status tag / bridge number stay current.
 *
 * Direction note (Boss decision 2026-11-24): EcoMate is the source of
 * truth for order status. Status flows EcoMate → store ONLY — the store
 * side never moves an EcoMate order's status (see
 * StoreOrderIngestService.recordExistingOrder). There is NO order-create
 * push: orders never go TO a store (Boss 2026-11-23).
 */
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ProviderRegistryService } from '../providers/provider-registry.service';
import { ProviderError, ProviderErrorCategory } from '../../marketing/ad-provider.adapter';
import { SyncRunService } from '../sync/sync-run.service';
import { SyncQueuesService } from '../sync/sync-queues.service';
import { StoresService } from '../stores.service';
import { orderPushEnabled } from '../store-flags';
import {
  classifyProviderError,
  MAX_SYNC_ATTEMPTS,
  RETRY_BACKOFF_MS,
} from '../providers/retry-classifier';
import type {
  CommerceProvider,
  RemoteRef,
} from '../providers/provider.contract';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../../database/flags';
import {
  StoresOrderSyncDrizzleRepository,
  storesOrderPush,
} from './stores-order-sync-drizzle.repository';

export type OrderPushTarget =
  | 'cancelled'
  | 'completed'
  | 'on-hold'
  // Bridge extensions §7 widened journey targets — pushed ONLY when the
  // provider's declared capability targets include them (custom bridge
  // manifest); otherwise the canonical mapping below is unchanged.
  | 'confirmed'
  | 'processing'
  | 'shipped'
  | 'delivered'
  | 'returned'
  | 'refunded';

/**
 * EcoMate statuses that enqueue a push job. The first four are the
 * canonical set; the rest are widened-only journey statuses (no
 * canonical fallback) — `notifyOrderStatusChanged` capability-gates
 * those before enqueueing, so Woo/Shopify (which never declare the
 * widened targets) see no new jobs. Actual EcoMate status names
 * (orders/order-transitions.ts): Packed and Shipping are the real
 * journey steps; Processing/Shipped/Dispatched/Refunded do not exist
 * as EcoMate order statuses today (Refunded is a payment status) but
 * are mapped anyway so a tenant-renamed/future status resolves.
 */
export const PUSHABLE_ECO_STATUSES = [
  'Cancelled',
  'Confirmed',
  'Delivered',
  'Returned',
  'Processing',
  'Packed',
  'Shipping',
  'Shipped',
  'Dispatched',
  'Refunded',
] as const;

/** Statuses with ONLY a widened target (no canonical Boss-decision fallback). */
export const WIDENED_ONLY_ECO_STATUSES = [
  'Processing',
  'Packed',
  'Shipping',
  'Shipped',
  'Dispatched',
  'Refunded',
] as const;

/** Widened journey target per EcoMate status (bridge extensions §7). */
export const ECO_STATUS_TO_WIDENED_TARGET: Record<string, OrderPushTarget> = {
  Confirmed: 'confirmed',
  Processing: 'processing',
  Packed: 'processing',
  Shipping: 'shipped',
  Shipped: 'shipped',
  Dispatched: 'shipped',
  Delivered: 'delivered',
  Returned: 'returned',
  Refunded: 'refunded',
};

/** Canonical target per EcoMate status (before capability gating). */
export const ECO_STATUS_TO_CANONICAL_TARGET: Record<string, OrderPushTarget | null> = {
  Cancelled: 'cancelled',
  // Boss decision 2026-11-24 (restated in full the same day): confirming
  // an order holds it remotely. The worker's ALREADY_PUSHED check makes
  // this a no-op when the ingest-time hold already landed — a confirm
  // never double-pushes a hold.
  Confirmed: 'on-hold',
  Delivered: 'completed',
  // Boss decision 2026-11-24: a Returned order cancels the remote order
  // (Woo has no return state — `cancelled` is the faithful target).
  Returned: 'cancelled',
};

export type TargetResolution =
  | { target: OrderPushTarget }
  | { skipped: string };

/**
 * Remote-vocabulary synonyms per canonical target. The contract speaks
 * canonical `cancelled | completed`; a provider may declare its remote
 * vocabulary instead (Shopify P9: `CANCELLED/FULFILLED` per §7.1) and the
 * P9/P10 adapter renders the canonical target remotely. Core never branches
 * on a slug — acceptance is declared-data-driven.
 */
export const TARGET_SYNONYMS: Record<OrderPushTarget, string[]> = {
  cancelled: ['cancelled'],
  completed: ['completed', 'fulfilled'],
  // Woo native `on-hold`; Shopify declares no equivalent (its targets are
  // CANCELLED/FULFILLED), so a hold push to Shopify skips explicitly.
  'on-hold': ['on-hold'],
  // Widened targets accept only themselves as capability declarations —
  // a bridge declaring `completed` has NOT declared `delivered`.
  confirmed: ['confirmed'],
  processing: ['processing'],
  shipped: ['shipped'],
  delivered: ['delivered'],
  returned: ['returned'],
  refunded: ['refunded'],
};

/**
 * Extra READ-BACK acceptance (not capability acceptance): after pushing
 * a widened target the remote may still read back its canonical/legacy
 * name (and vice versa), so verification accepts either spelling of the
 * same journey state. Kept separate from TARGET_SYNONYMS so capability
 * gating never treats `completed` as declaring `delivered`.
 */
export const READBACK_SYNONYMS: Partial<Record<OrderPushTarget, string[]>> = {
  confirmed: ['on-hold', 'on_hold'],
  processing: ['packed'],
  shipped: ['shipping', 'dispatched'],
  delivered: ['completed', 'fulfilled'],
  returned: ['cancelled'],
  cancelled: ['returned'],
  completed: ['delivered'],
  'on-hold': ['confirmed', 'hold', 'on_hold'],
};

/**
 * Pure: EcoMate status + capability targets → canonical push target or an
 * explicit skip reason. Case-insensitive on the capability side so the
 * Shopify `['CANCELLED','FULFILLED']` declaration (P9) resolves without any
 * slug branching in core.
 */
export function targetForEcoStatus(
  ecoStatus: string,
  targets: string[],
): TargetResolution {
  const lowered = new Set((targets ?? []).map((t) => String(t).toLowerCase()));
  // Bridge extensions §7: when the provider declares the widened
  // journey target for this status, it wins over the canonical
  // Boss-decision target (Confirmed → confirmed, not on-hold;
  // Delivered → delivered, not completed; Returned → returned, not
  // cancelled). Undeclared → canonical mapping exactly as before.
  const widened = ECO_STATUS_TO_WIDENED_TARGET[ecoStatus];
  if (widened && lowered.has(widened)) {
    return { target: widened };
  }
  const canonical = ECO_STATUS_TO_CANONICAL_TARGET[ecoStatus] ?? null;
  if (!canonical) {
    if (widened) {
      return { skipped: `UNSUPPORTED_TARGET:${widened}` };
    }
    return { skipped: `NOT_PUSHABLE_STATUS:${ecoStatus}` };
  }
  return targetForExplicitTarget(canonical, targets);
}

/** Courier extra for a widened status push (bridge extensions §7). */
export interface OrderPushExtra {
  courier?: { name?: string; tracking_id?: string; tracking_url?: string };
  note?: string;
  /** Dual-number tracking (Boss 2026-12-15): EcoMate order number. */
  ecomate_order_number?: string;
}

const COURIER_DISPLAY_NAMES: Record<string, string> = {
  steadfast: 'Steadfast',
  pathao: 'Pathao',
  redx: 'RedX',
  carrybee: 'Carrybee',
};

/**
 * Pure: courier booking info from an order row (latest Dispatch wins;
 * the order's own courierService/courierTrackingCode/
 * courierConsignmentId columns are the fallback) → bridge extra, or
 * undefined when the order has no courier booking.
 */
export function courierExtraForOrder(order: any): OrderPushExtra | undefined {
  const dispatch = Array.isArray(order?.dispatches) ? order.dispatches[0] : undefined;
  const rawName = dispatch?.courier ?? order?.courierService ?? undefined;
  const trackingId =
    dispatch?.trackingCode ??
    dispatch?.consignmentId ??
    order?.courierTrackingCode ??
    order?.courierConsignmentId ??
    undefined;
  const trackingUrl = dispatch?.trackingUrl ?? undefined;
  if (!rawName && !trackingId && !trackingUrl) return undefined;
  const name = rawName
    ? (COURIER_DISPLAY_NAMES[String(rawName).toLowerCase()] ?? String(rawName))
    : undefined;
  return {
    courier: {
      ...(name ? { name } : {}),
      ...(trackingId ? { tracking_id: String(trackingId) } : {}),
      ...(trackingUrl ? { tracking_url: String(trackingUrl) } : {}),
    },
  };
}

/**
 * Pure: an explicit canonical target (carried on the job — today only the
 * ingest-time Hold push) + capability targets → the target or an explicit
 * skip reason. Same synonym/case rules as `targetForEcoStatus`.
 */
export function targetForExplicitTarget(
  canonical: OrderPushTarget,
  targets: string[],
): TargetResolution {
  const lowered = new Set((targets ?? []).map((t) => String(t).toLowerCase()));
  const accepted = TARGET_SYNONYMS[canonical].some((syn) => lowered.has(syn));
  if (!accepted) {
    return { skipped: `UNSUPPORTED_TARGET:${canonical}` };
  }
  return { target: canonical };
}

export interface OrderPushJob {
  storeId: string;
  orderId: string;
  ecoStatus: string;
  attemptNo?: number;
  /**
   * Explicit canonical target, carried only by the ingest-time Hold push
   * (`notifyIngestedOrder` → `'on-hold'`). When present the worker pushes
   * THIS target (after its live-status precondition + capability gate)
   * instead of deriving one from the live EcoMate status — the ingest
   * rule is "Confirmed or Pending → hold remotely", and Pending has no
   * entry in the general derivation (Confirmed does: `Confirmed →
   * 'on-hold'`, which is what the confirm-time derived job uses).
   * Retries keep the target (the retry re-enqueue spreads the whole job).
   */
  target?: OrderPushTarget;
}

export interface OrderNumberWritebackJob {
  storeId: string;
  orderId: string;
  attemptNo?: number;
}

export interface OrderPushOutcome {
  status: 'SUCCESS' | 'SKIPPED' | 'FAILED';
  reason: string;
}

@Injectable()
export class StoreOrderPushService {
  private readonly logger = new Logger(StoreOrderPushService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: ProviderRegistryService,
    private readonly runs: SyncRunService,
    private readonly queues: SyncQueuesService,
    @Optional() private readonly stores?: StoresService,
    // Packet31-C ('stores.order-push', flag OFF): mapping/
    // order/store reads + lastPushedStatus record dual-path;
    // provider push/read-back and storeWithSecrets stay
    // outside any tx. Trailing @Optional for positional specs.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleRepo = database
      ? new StoresOrderSyncDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleRepo?: StoresOrderSyncDrizzleRepository;

  private drizzle() {
    return storesOrderPush(this.flags, this.drizzleRepo);
  }

  private async mappingFor(orderId: string): Promise<any> {
    const drizzle = this.drizzle();
    return drizzle
      ? drizzle.repository.mappingByOrderId(drizzle.tenantId, orderId)
      : this.prisma.storeOrderMapping.findUnique({ where: { orderId } });
  }

  private async orderFor(
    orderId: string,
    withDispatches = false,
  ): Promise<any> {
    const drizzle = this.drizzle();
    if (drizzle) {
      return drizzle.repository.orderForPush(drizzle.tenantId, orderId);
    }
    // Flag OFF: exact pre-packet Prisma shapes per caller.
    return withDispatches
      ? this.prisma.order.findUnique({
          where: { id: orderId },
          include: {
            status: true,
            dispatches: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              select: {
                courier: true,
                trackingCode: true,
                consignmentId: true,
                trackingUrl: true,
              },
            },
          },
        })
      : this.prisma.order.findUnique({
          where: { id: orderId },
          include: { status: true },
        });
  }

  private async storeFor(storeId: string): Promise<any> {
    const drizzle = this.drizzle();
    return drizzle
      ? drizzle.repository.storeGate(drizzle.tenantId, storeId)
      : this.prisma.store.findUnique({ where: { id: storeId } });
  }

  // ── Change notification (§8.6: post-commit, non-propagating) ──────────

  /**
   * Enqueue a status-push job for a mapped order that just entered a
   * pushable status. Non-mapped orders return silently (never pushed);
   * non-pushable statuses return silently (nothing to push). Never throws
   * (R-2) — correctness comes from re-reads in the worker, not from this
   * call succeeding.
   */
  async notifyOrderStatusChanged(orderId: string): Promise<void> {
    try {
      if (!orderPushEnabled()) return;
      if (!orderId) return;
      const mapping = await this.mappingFor(orderId);
      // Non-mapped (native/manual/POS) orders are never pushed.
      if (!mapping) return;
      const order = await this.orderFor(orderId);
      const statusName = (order as any)?.status?.name;
      if (!(PUSHABLE_ECO_STATUSES as readonly string[]).includes(statusName)) return;
      // Widened-only journey statuses (Packed/Shipping/…) enqueue ONLY
      // when the store's provider declares the widened target — Woo and
      // Shopify never do, so their behaviour is identical to before
      // (no job, no skip record). Canonical statuses keep the cheap
      // enqueue; the worker capability-gates them as always.
      if ((WIDENED_ONLY_ECO_STATUSES as readonly string[]).includes(statusName)) {
        const widened = ECO_STATUS_TO_WIDENED_TARGET[statusName];
        const store = await this.storeFor(mapping.storeId);
        if (!store || store.status !== 'CONNECTED') return;
        const provider = this.registry.providerFor({ kind: store.kind });
        const capabilities = await provider.resolveCapabilities({
          id: store.id,
          kind: store.kind,
          settings: (store.settings as Record<string, unknown> | null) ?? {},
        });
        const declared = (capabilities.orderStatusUpdateTargets ?? []).map((t) =>
          String(t).toLowerCase(),
        );
        if (!capabilities.orderStatusUpdate || !declared.includes(widened)) return;
      }
      await this.queues.enqueue(
        'store-order-push',
        'order-status-push',
        { storeId: mapping.storeId, orderId, ecoStatus: statusName },
        // Unique per enqueue (NOT deduplicated): bursts collapse via
        // lastPushedStatus idempotency in the worker, and a completed-job
        // id can never swallow a legitimate re-push after a re-hold.
        `order-push:${mapping.storeId}:${orderId}:${statusName}:${Date.now()}`,
      );
    } catch {
      // Non-propagating by contract (R-2).
    }
  }

  /**
   * Ingest-time Hold push (Boss decision 2026-11-24, restated in full
   * the same day) — called by the ingest service right after a new
   * order + its mapping are created. Rule: the order landed Confirmed
   * OR Pending → enqueue a push of `on-hold` to the store (the channel
   * must not fulfil an order EcoMate now owns — a pending-payment
   * remote order takes on-hold as a normal Woo transition); the order
   * landed already Hold (ingested from Woo `on-hold`) → SKIP, the
   * remote order is already on hold; a terminal landed status
   * (Delivered/Cancelled/Returned/…) → SKIP, the remote order already
   * reflects it (the ingest status CAME from the store) — a hold is
   * never pushed onto a completed/cancelled remote order. Non-mapped
   * orders return silently (never pushed). Never throws (R-2) — a push
   * enqueue failure must never fail the ingest; the worker records
   * the push outcome (SUCCESS/SKIPPED/FAILED + issue) visibly.
   */
  async notifyIngestedOrder(orderId: string): Promise<void> {
    try {
      if (!orderPushEnabled()) return;
      if (!orderId) return;
      const mapping = await this.mappingFor(orderId);
      // Non-mapped (native/manual/POS) orders are never pushed.
      if (!mapping) return;
      const order = await this.orderFor(orderId);
      const statusName = (order as any)?.status?.name;
      // Dual-number tracking (Boss 2026-12-15): EVERY landed status
      // earns the order-number write-back (a Hold/terminal landing
      // still needs its EcoMate number on the platform order for
      // guest tracking) — enqueued before the hold rule below.
      await this.enqueueOrderNumberWriteback(mapping.storeId, orderId);
      // Confirmed OR Pending landing earns a hold push — Hold (already
      // held remotely) and every terminal/other status are skipped,
      // never pushed.
      if (statusName !== 'Confirmed' && statusName !== 'Pending') return;
      await this.queues.enqueue(
        'store-order-push',
        'order-status-push',
        { storeId: mapping.storeId, orderId, ecoStatus: statusName, target: 'on-hold' as const },
        `order-push:${mapping.storeId}:${orderId}:ingest-hold:${Date.now()}`,
      );
    } catch {
      // Non-propagating by contract (R-2).
    }
  }

  /**
   * Enqueue the dual-number write-back job. Non-propagating (R-2):
   * callers are ingest + the status-push worker, neither may fail
   * because the write-back could not queue.
   */
  async enqueueOrderNumberWriteback(
    storeId: string,
    orderId: string,
  ): Promise<void> {
    try {
      await this.queues.enqueue(
        'store-order-push',
        'order-number-writeback',
        { storeId, orderId },
        `order-number:${storeId}:${orderId}:${Date.now()}`,
      );
    } catch {
      // Non-propagating by contract (R-2).
    }
  }

  /**
   * Dual-number write-back worker (Boss 2026-12-15). Re-reads mapping
   * + live order (number = Order.displayId, status = live status —
   * never trusts the payload), then `provider.writeOrderNumber`.
   * Provider without a write-back → explicit recorded skip. Failure →
   * the same §8.1 retry ladder as the status push, ending in an
   * ORDER_NUMBER_WRITEBACK_DEAD issue; ingest is never affected.
   */
  async handleOrderNumberWriteback(
    job: OrderNumberWritebackJob,
  ): Promise<OrderPushOutcome> {
    const run = await this.runs.begin({
      scope: 'ORDER_PUSH',
      triggerType: 'SYSTEM',
      storeId: job.storeId,
    });
    const runId = (run as any).id as string;
    const objectKey = `store:${job.storeId}:order-number:${job.orderId}`;
    const skip = async (reason: string): Promise<OrderPushOutcome> => {
      await this.runs.recordItem(runId, {
        storeId: job.storeId,
        objectType: 'ORDER',
        externalObjectId: job.orderId,
        status: 'SKIPPED',
        reason,
        auditLevel: 'G',
      });
      await this.runs.finish(runId, { created: 0, updated: 0, skipped: 1, failed: 0 });
      return { status: 'SKIPPED', reason };
    };
    try {
      const mapping = await this.mappingFor(job.orderId);
      if (!mapping) return skip('MAPPING_GONE: order has no store mapping — no write-back');
      const order = await this.orderFor(job.orderId);
      if (!order || (order as any).trashedAt) {
        return skip('ORDER_GONE: order missing or trashed — no write-back');
      }
      const number = String((order as any).displayId ?? '').trim();
      if (!number) return skip('NO_ORDER_NUMBER: order has no displayId — no write-back');
      const store = await this.storeFor(job.storeId);
      if (!store) return skip('STORE_GONE: store row missing');
      if (store.status !== 'CONNECTED') {
        return skip(`STORE_NOT_CONNECTED:${store.status}: write-back deferred, never attempted`);
      }
      let provider: CommerceProvider;
      try {
        provider = this.registry.providerFor({ kind: store.kind });
      } catch (err) {
        return skip(`PROVIDER_UNRESOLVABLE:${err instanceof Error ? err.message : String(err)}`);
      }
      if (typeof provider.writeOrderNumber !== 'function') {
        return skip('WRITEBACK_UNSUPPORTED: provider has no order-number write-back');
      }
      const secrets = this.stores
        ? await this.stores.storeWithSecrets(job.storeId)
        : { id: job.storeId, kind: store.kind, settings: {}, secrets: {} };
      const result = await provider.writeOrderNumber(
        secrets as any,
        { providerId: mapping.externalOrderId },
        number,
        (order as any)?.status?.name,
      );
      if (result && result.skipped) {
        return skip(
          `WRITEBACK_SKIPPED:${result.reason ?? 'already-written'}: EcoMate order number already on the platform order`,
        );
      }
      await this.runs.recordItem(runId, {
        storeId: job.storeId,
        objectType: 'ORDER',
        externalObjectId: mapping.externalOrderId,
        status: 'SUCCESS',
        reason: `ORDER_NUMBER_WRITTEN:${number} (dual-number tracking)`,
        auditLevel: 'G',
      });
      await this.runs.finish(runId, { created: 0, updated: 1, failed: 0 });
      return { status: 'SUCCESS', reason: `ORDER_NUMBER_WRITTEN:${number}` };
    } catch (err) {
      const decision = classifyProviderError(err);
      const attemptNo = (job.attemptNo ?? 0) + 1;
      const message = err instanceof Error ? err.message : String(err);
      const nextDelay =
        !decision.retryable || attemptNo >= MAX_SYNC_ATTEMPTS
          ? null
          : RETRY_BACKOFF_MS[Math.min(attemptNo - 1, RETRY_BACKOFF_MS.length - 1)];
      await this.runs.recordAttempt({
        runId,
        storeId: job.storeId,
        objectType: 'ORDER',
        objectKey,
        attemptNo,
        status: nextDelay ? 'PENDING' : 'DEAD',
        errorCategory: String(decision.category),
        errorMessage: message,
      });
      if (nextDelay) {
        await this.queues.enqueue(
          'store-order-push',
          'order-number-writeback',
          { ...job, attemptNo },
          `${objectKey}:retry:${attemptNo}`,
          { delay: nextDelay },
        );
        await this.runs.finish(runId, { created: 0, updated: 0, failed: 1 });
        return { status: 'FAILED', reason: `RETRY_SCHEDULED:${attemptNo}:${decision.category}` };
      }
      await this.runs.upsertIssue({
        storeId: job.storeId,
        code: 'ORDER_NUMBER_WRITEBACK_DEAD',
        objectType: 'ORDER',
        objectKey,
        message: `Order-number write-back dead after ${attemptNo} attempts (${decision.category}): ${message}`,
      });
      await this.runs.finish(runId, { created: 0, updated: 0, failed: 1 });
      return { status: 'FAILED', reason: `DEAD:${decision.category}:${message}` };
    }
  }

  // ── Worker ────────────────────────────────────────────────────────────

  async handlePush(job: OrderPushJob): Promise<OrderPushOutcome> {
    const run = await this.runs.begin({
      scope: 'ORDER_PUSH',
      triggerType: 'SYSTEM',
      storeId: job.storeId,
    });
    const runId = (run as any).id as string;
    const objectKey = `store:${job.storeId}:order-push:${job.orderId}`;

    const skip = async (reason: string): Promise<OrderPushOutcome> => {
      await this.runs.recordItem(runId, {
        storeId: job.storeId,
        objectType: 'ORDER',
        externalObjectId: job.orderId,
        status: 'SKIPPED',
        reason,
        auditLevel: 'G',
      });
      await this.runs.finish(runId, { created: 0, updated: 0, skipped: 1, failed: 0 });
      return { status: 'SKIPPED', reason };
    };

    try {
      // (1) Mapping — gone (order hard-deleted cascades it) → explicit skip.
      const mapping = await this.mappingFor(job.orderId);
      if (!mapping) return skip('MAPPING_GONE: order has no store mapping — never pushed');

      // (2) Live status — never trust the payload. A re-hold/re-transition
      // after enqueue is a supersede-skip, never a stale push.
      // Latest courier booking for the widened-push courier
      // extra (§7) rides orderFor; canonical pushes ignore it.
      const order = await this.orderFor(job.orderId, true);
      const liveStatus = (order as any)?.status?.name;
      if (!order || (order as any).trashedAt) return skip('ORDER_GONE: order missing or trashed');
      // Explicit-target jobs (ingest-time Hold push) carry their own
      // live-status precondition instead of the PUSHABLE list: the hold
      // is owed only while the order is still Confirmed or Pending
      // (Boss 2026-11-24: a Pending landing earns a hold push too — a
      // pending-payment remote order takes on-hold as a normal Woo
      // transition, and the worker never pre-reads the remote status:
      // the push is a blind PUT + read-back verify, so nothing here
      // rejects a pending remote order). Already Hold → the remote
      // order is already held (or the operator held it here), so the
      // push is skipped, never re-sent; any other status means the
      // order moved on and the enqueue is stale — a terminal status
      // (Delivered/Cancelled/Returned) never gets a hold pushed onto it.
      if (job.target) {
        if (job.target === 'on-hold') {
          if (liveStatus === 'Hold') {
            return skip('ALREADY_HOLD: order is Hold — no hold push (Boss 2026-11-24: already hold → skip)');
          }
          if (liveStatus !== 'Confirmed' && liveStatus !== 'Pending') {
            return skip(`STATUS_SUPERSEDED:${liveStatus ?? 'unknown'}: enqueue was for an ingest-time hold push — no push`);
          }
        } else {
          return skip(`UNSUPPORTED_EXPLICIT_TARGET:${job.target}: no explicit-target job exists for this target`);
        }
      } else if (!(PUSHABLE_ECO_STATUSES as readonly string[]).includes(liveStatus)) {
        return skip(`STATUS_SUPERSEDED:${liveStatus ?? 'unknown'}: enqueue was for "${job.ecoStatus}" — no push`);
      }

      // (3) Store + provider resolution (local only — no HTTP yet).
      const store = await this.storeFor(job.storeId);
      if (!store) return skip('STORE_GONE: store row missing');
      if (store.status !== 'CONNECTED') {
        return skip(`STORE_NOT_CONNECTED:${store.status}: push deferred, never attempted`);
      }
      // NATIVE throws here (BR-20) — a mapping for a NATIVE store cannot
      // exist, so this is defence-in-depth, recorded not thrown past.
      let provider: CommerceProvider;
      try {
        provider = this.registry.providerFor({ kind: store.kind });
      } catch (err) {
        return skip(`PROVIDER_UNRESOLVABLE:${err instanceof Error ? err.message : String(err)}`);
      }
      const capabilities = await provider.resolveCapabilities({
        id: store.id,
        kind: store.kind,
        settings: (store.settings as Record<string, unknown> | null) ?? {},
      });

      // (4) Capability gate: orderStatusUpdate off, or the canonical target
      // absent → explicit SKIPPED with reason (never a silent no-op).
      // Explicit-target jobs resolve their carried target; derived jobs
      // resolve from the live EcoMate status.
      if (!capabilities.orderStatusUpdate) {
        return skip('ORDER_STATUS_UPDATE_UNSUPPORTED: provider cannot receive status — no writes attempted');
      }
      const resolution = job.target
        ? targetForExplicitTarget(job.target, capabilities.orderStatusUpdateTargets ?? [])
        : targetForEcoStatus(
            liveStatus,
            capabilities.orderStatusUpdateTargets ?? [],
          );
      if ('skipped' in resolution) {
        // Ingest transfer marker (Shopify fix bundle, Boss 2026-11-25):
        // an explicit ingest-time Hold job on a provider with no hold
        // equivalent (Shopify) is NOT a failure — the provider may mark
        // the ingested order instead (Shopify tags it `EcoMate`). Only
        // the explicit ingest job qualifies (job.target === 'on-hold');
        // a derived confirm-time job keeps the plain skip below.
        // Best-effort: a marker failure is recorded as a skip, never a
        // retry/DEAD — the marker must never fail the ingest.
        if (
          job.target === 'on-hold' &&
          resolution.skipped.startsWith('UNSUPPORTED_TARGET') &&
          typeof provider.markIngestedOrder === 'function'
        ) {
          const markerSecrets = this.stores
            ? await this.stores.storeWithSecrets(job.storeId)
            : { id: job.storeId, kind: store.kind, settings: {}, secrets: {} };
          const markerRef: RemoteRef = { providerId: mapping.externalOrderId };
          try {
            const marked = await provider.markIngestedOrder(markerSecrets as any, markerRef);
            if (marked && marked.skipped) {
              return skip(
                `INGEST_MARKED:${marked.reason ?? 'already-marked'}: ingest marker already present — no status push (provider has no hold equivalent)`,
              );
            }
            return skip(
              'INGEST_MARKED: order marked as ingested on the store (provider has no hold equivalent) — no status push',
            );
          } catch (err) {
            return skip(
              `INGEST_MARKER_FAILED:${err instanceof Error ? err.message : String(err)}: ingest unaffected — marker is best-effort`,
            );
          }
        }
        return skip(`${resolution.skipped}: status "${liveStatus}" not pushed`);
      }
      const target = resolution.target;

      // (5) Idempotency: same canonical target already confirmed → no-op
      // with ZERO provider calls (asserted by call-log in tests).
      if (mapping.lastPushedStatus === target) {
        return skip(`ALREADY_PUSHED:${target}: idempotent no-op, no provider call`);
      }

      // (6) Push + read-back verification.
      const secrets = this.stores
        ? await this.stores.storeWithSecrets(job.storeId)
        : { id: job.storeId, kind: store.kind, settings: {}, secrets: {} };
      const ref: RemoteRef = { providerId: mapping.externalOrderId };
      // Courier extra rides ONLY widened journey pushes (§7). The
      // EcoMate order number (dual-number tracking, Boss 2026-12-15)
      // rides every push that has one — the Custom bridge captures it
      // from the body; Woo/Shopify adapters ignore the extra arg and
      // get the number via the write-back job instead. No displayId
      // (legacy/test rows) → canonical pushes keep the exact 3-arg
      // call Woo/Shopify always received.
      const isWidened = !['cancelled', 'completed', 'on-hold'].includes(target);
      const courierExtra = isWidened ? courierExtraForOrder(order) : undefined;
      const orderNumber = String((order as any)?.displayId ?? '').trim();
      const extra: OrderPushExtra | undefined =
        courierExtra || orderNumber
          ? {
              ...(courierExtra ?? {}),
              ...(orderNumber ? { ecomate_order_number: orderNumber } : {}),
            }
          : undefined;
      const pushRes = extra
        ? await (provider.pushOrderStatus as any)(secrets as any, ref, target, extra)
        : await provider.pushOrderStatus(secrets as any, ref, target as any);
      if (pushRes && pushRes.skipped) {
        return skip(`PROVIDER_SKIPPED:${pushRes.reason ?? 'no-reason'}: adapter declined the write`);
      }
      await this.verifyReadBack(provider, secrets as any, ref, target, extra);

      // (7) Record the confirmed target — the idempotency key for replays.
      const drizzle = this.drizzle();
      if (drizzle) {
        await drizzle.repository.markPushed(drizzle.tenantId, mapping.id, target);
      } else {
        await this.prisma.storeOrderMapping.update({
          where: { id: mapping.id },
          data: { lastPushedStatus: target },
        });
      }
      await this.runs.recordItem(runId, {
        storeId: job.storeId,
        objectType: 'ORDER',
        externalObjectId: mapping.externalOrderId,
        status: 'SUCCESS',
        reason: `PUSHED:${target} for EcoMate status "${liveStatus}" (read-back verified)`,
        auditLevel: 'G',
      });
      await this.runs.finish(runId, { created: 0, updated: 1, failed: 0 });
      // Dual-number tracking: refresh the platform-side number/status
      // (Shopify ecomate-status tag, bridge capture) after every
      // successful status push. Best-effort, never fails the push.
      await this.enqueueOrderNumberWriteback(job.storeId, job.orderId);
      return { status: 'SUCCESS', reason: `PUSHED:${target}` };
    } catch (err) {
      // §8.1 retry ladder (engine-owned; BullMQ attempts stay 1 so
      // permanent failures never loop). BR-26 spirit: failures write only
      // attempt/issue rows — order + mapping rows are untouched here.
      const decision = classifyProviderError(err);
      const attemptNo = (job.attemptNo ?? 0) + 1;
      const message = err instanceof Error ? err.message : String(err);
      const nextDelay =
        !decision.retryable || attemptNo >= MAX_SYNC_ATTEMPTS
          ? null
          : RETRY_BACKOFF_MS[Math.min(attemptNo - 1, RETRY_BACKOFF_MS.length - 1)];
      await this.runs.recordAttempt({
        runId,
        storeId: job.storeId,
        objectType: 'ORDER',
        objectKey,
        attemptNo,
        status: nextDelay ? 'PENDING' : 'DEAD',
        errorCategory: String(decision.category),
        errorMessage: message,
      });
      if (nextDelay) {
        await this.queues.enqueue(
          'store-order-push',
          'order-status-push',
          { ...job, attemptNo },
          `${objectKey}:retry:${attemptNo}`,
          { delay: nextDelay },
        );
        await this.runs.finish(runId, { created: 0, updated: 0, failed: 1 });
        return { status: 'FAILED', reason: `RETRY_SCHEDULED:${attemptNo}:${decision.category}` };
      }
      await this.runs.upsertIssue({
        storeId: job.storeId,
        code: 'ORDER_PUSH_DEAD',
        objectType: 'ORDER',
        objectKey,
        message: `Order status push dead after ${attemptNo} attempts (${decision.category}): ${message}`,
      });
      await this.runs.finish(runId, { created: 0, updated: 0, failed: 1 });
      return { status: 'FAILED', reason: `DEAD:${decision.category}:${message}` };
    }
  }

  // ── Internals ─────────────────────────────────────────────────────────

  /**
   * Read-back verification: the push is SUCCESS only when the remote order
   * reads back at the canonical target (case-insensitive — WC returns
   * lowercase, a future adapter may not). Synonym-aware (TARGET_SYNONYMS
   * is the acceptance set, not just the capability gate): Shopify reads
   * back `FULFILLED` for canonical `completed`, and an exact-match check
   * would force a repair push → ORDER_PUSH_VERIFY_FAILED → retry ladder →
   * DEAD on every Delivered push (Shopify fix bundle, 2026-11-25). One
   * repair push + re-read on mismatch, then a retryable failure (remote
   * may settle) ending DEAD + issue via the caller's ladder. A missing
   * read seam is a loud permanent failure (VERIFY_UNSUPPORTED), never a
   * silent verify-pass.
   */
  private async verifyReadBack(
    provider: CommerceProvider,
    store: { id: string; kind: string; settings?: Record<string, unknown> | null; secrets?: Record<string, unknown> | null },
    ref: RemoteRef,
    target: OrderPushTarget,
    extra?: OrderPushExtra,
  ): Promise<void> {
    const reader = provider.readOrderStatus;
    if (typeof reader !== 'function') {
      throw new ProviderError(
        `[${provider.slug}] readOrderStatus unavailable (VERIFY_UNSUPPORTED) — push unverifiable`,
        ProviderErrorCategory.INVALID_REQUEST,
        provider.slug,
      );
    }
    const accepted = new Set(
      [
        target,
        ...(TARGET_SYNONYMS[target] ?? []),
        ...(READBACK_SYNONYMS[target] ?? []),
      ].map((s) => s.toLowerCase()),
    );
    const matches = (status: string) => accepted.has(String(status ?? '').trim().toLowerCase());
    const first = await reader.call(provider, store as any, ref);
    if (matches(first.status)) return;
    // One repair attempt, then fail loud.
    if (extra) {
      await (provider.pushOrderStatus as any)(store as any, ref, target, extra);
    } else {
      await provider.pushOrderStatus(store as any, ref, target as any);
    }
    const second = await reader.call(provider, store as any, ref);
    if (matches(second.status)) return;
    this.logger.warn(`order push verify failed for ${ref.providerId}: remote reads "${second.status}", want "${target}"`);
    throw new ProviderError(
      `[${provider.slug}] order status push unverified: remote reads "${second.status}", want "${target}" (ORDER_PUSH_VERIFY_FAILED)`,
      ProviderErrorCategory.TEMPORARY_FAILURE,
      provider.slug,
    );
  }
}
