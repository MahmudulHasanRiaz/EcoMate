import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  DispatchCancelDrizzleRepository,
  selectDispatchCancelConfirm,
  selectDispatchCancelEvaluate,
} from './dispatch-cancel-drizzle.repository';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { appendOrderTimeline } from '../orders/order-timeline.util';
import {
  CLOSED_DISPATCH_STATUSES,
  DispatchCancelEvaluation,
  courierLabel,
  evaluateDispatchCancelEligibility,
  formatCollectedAt,
  isPanelCancelPending,
} from './dispatch-cancel-eligibility';

/**
 * Cancel a DISPATCHED order (owner directive, 2026-10-21).
 *
 * A dispatched order can only be cancelled while the parcel is still with us.
 * The flow is deliberately split in two halves so the irreversible external
 * call never sits inside a database transaction:
 *
 *   1. prepare() — evaluate the eligibility (server-side, authoritative) and
 *      push the courier cancels. Nothing is written here; a failure throws
 *      and the order + dispatch stay exactly as they were.
 *   2. apply() — inside the ORDER's transaction: mark the dispatches
 *      cancelled, store the courier's reference and write the audit entry.
 *
 * Couriers:
 *   - Carrybee / RedX / Pathao: the cancel is pushed through the courier
 *     client (mode API).
 *   - Steadfast: no cancel API exists, so the LOCAL cancel proceeds in
 *     MANUAL mode. The dispatch keeps a "panel cancellation pending" marker
 *     until staff confirm they cancelled the booking in the Steadfast panel
 *     (confirmManualPanelCancel records the actor + timestamp).
 *   - ANY courier, PICKUP_FAILED dispatch: the booking is already dead at
 *     the courier (owner ruling 2026-10-30) — prepare() pushes nothing and
 *     owes no panel follow-up; apply() auto-confirms the local cancel.
 *
 * The rules themselves live in dispatch-cancel-eligibility.ts (pure, shared
 * with the admin dialog).
 */

export type CourierCancelMode = 'API' | 'MANUAL';

export type DispatchCancelPlanEntry = {
  id: string;
  courier: string;
  status: string;
  consignmentId: string | null;
  trackingCode: string | null;
} & DispatchCancelEvaluation;

export type CourierCancelOutcome = {
  dispatchId: string;
  courier: string;
  /** The courier's own booking id (null when no booking was recorded). */
  reference: string | null;
  /** API = pushed to the courier; MANUAL = local cancel only. */
  mode: CourierCancelMode;
  /** Whatever the courier answered (stored on the dispatch for the audit). */
  response: unknown;
};

export type DispatchCancelPlan = {
  orderId: string;
  /** The order's live dispatches (not CANCELLED) with their eligibility. */
  dispatches: DispatchCancelPlanEntry[];
  /** The dispatches that may be cancelled — ALL or NONE. */
  cancellable: DispatchCancelPlanEntry[];
  /** Why the plan cannot be executed (null when it can). */
  blockedReason: string | null;
  /** Filled after the courier pushes succeeded. */
  outcomes: CourierCancelOutcome[];
};

@Injectable()
export class DispatchCancelService {
  private readonly drizzleRepo?: DispatchCancelDrizzleRepository;
  constructor(
    private readonly prisma: PrismaService,
    // Packet33-B dual-path (flag OFF): trailing optional so manual
    // constructions in tests/other modules stay Prisma.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private readonly flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private readonly shadow?: ShadowCompareService,
  ) {
    this.drizzleRepo = database
      ? new DispatchCancelDrizzleRepository(database)
      : undefined;
  }

  /**
   * The order's live dispatches + each one's eligibility. No writes.
   */
  async evaluateOrder(orderId: string): Promise<DispatchCancelPlan> {
    const drizzle = selectDispatchCancelEvaluate(this.flags, this.drizzleRepo);
    // Packet59-G shadow (OFF): live-dispatch rows dual-read
    // compare; courier cancel push/apply never
    // dual-executed.
    const prismaLeg = async () =>
      this.prisma.dispatch.findMany({
        where: {
          orderId,
          status: { notIn: [...CLOSED_DISPATCH_STATUSES] as any },
        },
        select: {
          id: true,
          courier: true,
          status: true,
          consignmentId: true,
          trackingCode: true,
          pickedUpAt: true,
          handedOverAt: true,
          deliveredAt: true,
          courierStatus: true,
          courierStatusAt: true,
          },
          orderBy: { createdAt: 'asc' },
        });
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleRepo;
    const dispatches: any[] = drizzle
      ? await drizzle.repository.evaluateDispatches(drizzle.tenantId, orderId)
      : ((await shadowReadOrNull(
          this.shadow,
          'dispatch-cancel.evaluate',
          tenantId,
          prismaLeg,
          repo && tenantId
            ? () => repo.evaluateDispatches(tenantId, orderId)
            : null,
        )) ?? (await prismaLeg()));

    const entries: DispatchCancelPlanEntry[] = (dispatches ?? []).map((d) => ({
      id: d.id,
      courier: d.courier,
      status: String(d.status),
      consignmentId: d.consignmentId ?? null,
      trackingCode: d.trackingCode ?? null,
      ...evaluateDispatchCancelEligibility({
        courier: d.courier,
        status: d.status,
        pickedUpAt: d.pickedUpAt,
        handedOverAt: d.handedOverAt,
        deliveredAt: d.deliveredAt,
        courierStatus: d.courierStatus,
        courierStatusAt: d.courierStatusAt,
      }),
    }));

    // ALL live dispatches must be eligible — one blocker aborts the whole
    // cancel (the directive's multi-dispatch rule).
    const blocked = entries.find((e) => !e.eligible);

    return {
      orderId,
      dispatches: entries,
      cancellable: blocked ? [] : entries,
      blockedReason: blocked?.reason ?? null,
      outcomes: [],
    };
  }

  /**
   * Evaluate + push the courier cancels. Throws when the plan is blocked or
   * when a courier refuses — in both cases NOTHING was written, so the order
   * and its dispatch are untouched.
   */
  async prepare(orderId: string, actor?: string): Promise<DispatchCancelPlan> {
    const plan = await this.evaluateOrder(orderId);
    if (plan.dispatches.length === 0) return plan;

    if (plan.blockedReason) {
      throw new BadRequestException(plan.blockedReason);
    }

    const outcomes: CourierCancelOutcome[] = [];
    for (const dispatch of plan.cancellable) {
      if (dispatch.status === 'PICKUP_FAILED') {
        outcomes.push(this.pickupFailedOutcome(dispatch));
      } else if (dispatch.manualPanelCancel) {
        outcomes.push(this.manualOutcome(dispatch));
      } else {
        outcomes.push(await this.pushCourierCancel(dispatch, actor));
      }
    }
    return { ...plan, outcomes };
  }

  /**
   * A courier without a cancel API (Steadfast): no external call. The local
   * cancel proceeds and the panel cancellation is recorded as owed in
   * apply().
   */
  protected manualOutcome(
    dispatch: DispatchCancelPlanEntry,
  ): CourierCancelOutcome {
    return {
      dispatchId: dispatch.id,
      courier: dispatch.courier,
      reference: dispatch.consignmentId || dispatch.trackingCode || null,
      mode: 'MANUAL',
      response: {
        manual: true,
        warning: dispatch.warning,
      },
    };
  }

  /**
   * Owner ruling 2026-10-30: a PICKUP_FAILED dispatch's booking is already
   * dead at the courier — the pickup failed, nothing was ever collected — so
   * there is nothing to push and nothing owed in the courier panel. Pushing
   * the courier cancel API anyway gets refused (Pathao) and used to abort
   * the whole cancel, leaving staff stuck. The local cancel proceeds in
   * MANUAL mode and apply() auto-confirms it (no panel marker).
   */
  protected pickupFailedOutcome(
    dispatch: DispatchCancelPlanEntry,
  ): CourierCancelOutcome {
    return {
      dispatchId: dispatch.id,
      courier: dispatch.courier,
      reference: dispatch.consignmentId || dispatch.trackingCode || null,
      mode: 'MANUAL',
      response: {
        pickupFailed: true,
        note:
          'Pickup already failed at the courier — the booking is treated as ' +
          'already cancelled; no courier cancel was pushed and no panel ' +
          'cancellation is owed.',
      },
    };
  }

  /**
   * Push ONE courier cancel. The courier call is external and irreversible —
   * a failure aborts everything (the caller has not written anything yet).
   */
  protected async pushCourierCancel(
    dispatch: DispatchCancelPlanEntry,
    actor?: string,
  ): Promise<CourierCancelOutcome> {
    const label = courierLabel(dispatch.courier);
    const reference = dispatch.consignmentId || dispatch.trackingCode;
    if (!reference) {
      throw new BadRequestException(
        `The ${label} dispatch has no consignment/tracking id yet — the booking cannot be cancelled with the courier.`,
      );
    }

    const reason = `Order cancelled by ${actor || 'staff'}`;
    try {
      const response = await this.callCourierCancel(
        dispatch.courier,
        reference,
        reason,
      );
      return {
        dispatchId: dispatch.id,
        courier: dispatch.courier,
        reference,
        mode: 'API',
        response,
      };
    } catch (e) {
      throw new ServiceUnavailableException(
        `${label} could not cancel the booking (${errorMessage(e)}). ` +
          `The order and its dispatch were left unchanged.`,
      );
    }
  }

  /**
   * The courier client call. Lazily loaded (the same pattern the orders
   * service uses for bulk dispatch) so no module cycle is introduced.
   */
  protected async callCourierCancel(
    courier: string,
    reference: string,
    reason: string,
  ): Promise<unknown> {
    const { CourierManagerService } =
      await import('../courier-manager/courier-manager.service.js');
    const { CourierTokenService } =
      await import('../courier-manager/courier-token.service.js');
    const { CacheService } = await import('../cache/cache.service.js');
    const mgr = new CourierManagerService(
      this.prisma,
      new CourierTokenService(this.prisma, new CacheService()),
    );
    if (courier === 'carrybee') {
      return mgr.cancelCarrybeeOrder(reference, reason);
    }
    if (courier === 'redx') {
      return mgr.cancelRedxParcel(reference, reason);
    }
    if (courier === 'pathao') {
      return mgr.cancelPathaoOrder(reference, reason);
    }
    throw new BadRequestException(
      `${courierLabel(courier)} bookings cannot be cancelled from here — cancel the booking in the ${courierLabel(courier)} panel first, then cancel the order.`,
    );
  }

  /**
   * Apply the cancellations inside the ORDER's transaction: the dispatches
   * become CANCELLED, the courier's reference is stored and the audit entry
   * is appended to the order's timeline.
   *
   * MANUAL outcomes keep `panelCancelConfirmedAt = NULL` (the pending marker)
   * when a courier booking exists. A MANUAL cancel with no booking reference
   * has nothing to cancel in the panel, so it is confirmed immediately.
   */
  async apply(
    tx: Prisma.TransactionClient,
    plan: DispatchCancelPlan,
    actor?: string,
  ): Promise<void> {
    const outcomes = plan.outcomes ?? [];
    if (outcomes.length === 0) return;

    const now = new Date();
    const performedBy = actor || 'system';
    const entries: any[] = [];
    for (const outcome of outcomes) {
      const label = courierLabel(outcome.courier);
      const pickupFailed =
        (outcome.response as { pickupFailed?: unknown } | null)
          ?.pickupFailed === true;
      // MANUAL outcomes with nothing owed in the courier panel confirm
      // themselves: no booking reference at all, or a pickup that already
      // failed (booking dead courier-side — owner ruling 2026-10-30).
      const autoConfirmed =
        outcome.mode === 'MANUAL' && (!outcome.reference || pickupFailed);

      await tx.dispatch.updateMany({
        where: { id: outcome.dispatchId, status: { not: 'CANCELLED' } },
        data: {
          status: 'CANCELLED',
          courierCancelRef: outcome.reference,
          courierCancelAt: now,
          courierCancelMode: outcome.mode,
          courierCancelResponse: (outcome.response ?? null) as any,
          ...(autoConfirmed
            ? {
                panelCancelConfirmedAt: now,
                panelCancelConfirmedBy: performedBy,
              }
            : {}),
        },
      });

      if (outcome.mode === 'MANUAL' && pickupFailed) {
        entries.push({
          type: 'dispatch.cancelled',
          visibility: 'private',
          timestamp: now.toISOString(),
          note:
            `Dispatch marked cancelled in EcoMate. The ${label} pickup had ` +
            `already failed, so the booking was already dead at the courier — ` +
            `no courier cancel was pushed and no panel cancellation is owed.`,
          performedBy,
          courier: outcome.courier,
          dispatchId: outcome.dispatchId,
          courierReference: outcome.reference,
          courierCancelMode: 'MANUAL',
          panelCancelPending: false,
        });
      } else if (outcome.mode === 'MANUAL' && outcome.reference) {
        entries.push({
          type: 'dispatch.cancelled',
          visibility: 'private',
          timestamp: now.toISOString(),
          note:
            `Dispatch marked cancelled in EcoMate only. The ${label} booking ` +
            `${outcome.reference} is still active — it MUST be cancelled in ` +
            `the ${label} panel. Panel cancellation owed by ${performedBy} ` +
            `since ${formatCollectedAt(now)}.`,
          performedBy,
          courier: outcome.courier,
          dispatchId: outcome.dispatchId,
          courierReference: outcome.reference,
          courierCancelMode: 'MANUAL',
          panelCancelPending: true,
          panelCancelOwedBy: performedBy,
          panelCancelOwedAt: now.toISOString(),
        });
      } else if (outcome.mode === 'MANUAL') {
        entries.push({
          type: 'dispatch.cancelled',
          visibility: 'private',
          timestamp: now.toISOString(),
          note:
            `Dispatch marked cancelled in EcoMate. No ${label} booking ` +
            `reference was recorded, so no panel cancellation is owed.`,
          performedBy,
          courier: outcome.courier,
          dispatchId: outcome.dispatchId,
          courierCancelMode: 'MANUAL',
          panelCancelPending: false,
        });
      } else {
        entries.push({
          type: 'dispatch.cancelled',
          visibility: 'private',
          timestamp: now.toISOString(),
          note:
            `Dispatch cancelled with ${label} ` +
            `(booking ${outcome.reference}) — the courier booking was cancelled ` +
            `as part of the order cancellation.`,
          performedBy,
          courier: outcome.courier,
          dispatchId: outcome.dispatchId,
          courierReference: outcome.reference,
          courierCancelMode: 'API',
          panelCancelPending: false,
        });
      }
    }

    if (entries.length > 0) {
      await appendOrderTimeline(tx, plan.orderId, entries);
    }
  }

  /**
   * Staff confirm the courier-panel cancellation for a MANUAL-mode dispatch.
   * The marker is cleared ONLY here — one click, recorded with actor + time.
   */
  async confirmManualPanelCancel(dispatchId: string, actor?: string) {
    const drizzle = selectDispatchCancelConfirm(this.flags, this.drizzleRepo);
    // Packet65-G shadow (OFF): confirm-candidate row
    // dual-read compare only (exact Prisma select
    // unchanged); CAS claim + timeline append are
    // never dual-executed.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleRepo;
    const prismaLeg = () =>
      this.prisma.dispatch.findFirst({
        where: { id: dispatchId },
        select: {
          id: true,
          orderId: true,
          courier: true,
          status: true,
          courierCancelMode: true,
          courierCancelRef: true,
          panelCancelConfirmedAt: true,
          panelCancelConfirmedBy: true,
        },
      });
    const dispatch: any = drizzle
      ? await drizzle.repository.confirmCandidate(drizzle.tenantId, dispatchId)
      : ((await shadowReadOrNull(
          this.shadow,
          'dispatch-cancel.confirm',
          tenantId,
          prismaLeg,
          repo && tenantId
            ? () => repo.confirmCandidate(tenantId, dispatchId)
            : null,
        )) ?? (await prismaLeg()));
    if (!dispatch) throw new NotFoundException('Dispatch not found');
    if (!dispatch.orderId) {
      // A panel-cancel confirmation presupposes a dispatched ORDER; an
      // unmatched dispatch has nothing to confirm against.
      throw new BadRequestException(
        'This dispatch is not assigned to an order yet.',
      );
    }
    const dispatchOrderId: string = dispatch.orderId;

    if (
      dispatch.courierCancelMode !== 'MANUAL' ||
      !dispatch.courierCancelRef ||
      !isPanelCancelPending(dispatch)
    ) {
      if (dispatch.panelCancelConfirmedAt) {
        throw new ConflictException(
          'The panel cancellation was already confirmed.',
        );
      }
      throw new BadRequestException(
        'This dispatch has no pending manual panel cancellation.',
      );
    }

    const now = new Date();
    const performedBy = actor || 'system';
    const label = courierLabel(dispatch.courier);

    if (drizzle) {
      const confirmed = await drizzle.repository.confirmClaim(
        drizzle.tenantId,
        dispatchId,
        dispatchOrderId,
        performedBy,
        now,
        {
          type: 'dispatch.panel-cancel-confirmed',
          visibility: 'private',
          timestamp: now.toISOString(),
          note:
            `Panel cancellation confirmed by ${performedBy} on ` +
            `${formatCollectedAt(now)} — the ${label} booking ` +
            `${dispatch.courierCancelRef} was cancelled in the ${label} panel.`,
          performedBy,
          courier: dispatch.courier,
          dispatchId,
          courierReference: dispatch.courierCancelRef,
          courierCancelMode: 'MANUAL',
          panelCancelPending: false,
        },
      );
      if (!confirmed) {
        throw new ConflictException(
          'The panel cancellation was already confirmed.',
        );
      }
      return confirmed;
    }
    return this.prisma.$transaction(async (tx) => {
      // CAS: only one confirmation clears the marker.
      const claimed = await tx.dispatch.updateMany({
        where: {
          id: dispatchId,
          courierCancelMode: 'MANUAL',
          panelCancelConfirmedAt: null,
        },
        data: {
          panelCancelConfirmedAt: now,
          panelCancelConfirmedBy: performedBy,
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException(
          'The panel cancellation was already confirmed.',
        );
      }

      await appendOrderTimeline(tx, dispatchOrderId, [
        {
          type: 'dispatch.panel-cancel-confirmed',
          visibility: 'private',
          timestamp: now.toISOString(),
          note:
            `Panel cancellation confirmed by ${performedBy} on ` +
            `${formatCollectedAt(now)} — the ${label} booking ` +
            `${dispatch.courierCancelRef} was cancelled in the ${label} panel.`,
          performedBy,
          courier: dispatch.courier,
          dispatchId,
          courierReference: dispatch.courierCancelRef,
          courierCancelMode: 'MANUAL',
          panelCancelPending: false,
        },
      ]);

      return tx.dispatch.findFirst({ where: { id: dispatchId } });
    });
  }
}

function errorMessage(e: unknown): string {
  if (e && typeof e === 'object' && 'message' in e) {
    return String((e as { message?: unknown }).message ?? e);
  }
  return String(e);
}
