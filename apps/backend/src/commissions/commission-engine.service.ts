import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CompensationExpenseService } from '../expenses/compensation-expense.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { commissionsEngineDrizzle } from './commission-engine-drizzle.repository';
import {
  calculateCommission,
  periodKeyFor,
  thresholdQualifies,
  SYSTEM_ACTOR_USER_ID,
  type ThresholdPeriod,
} from './commission-math';

export interface RecordTransitionInput {
  orderId: string;
  fromStatus: string | null;
  toStatus: string;
  /** UserProfile.id of the acting user. Use SYSTEM_ACTOR_USER_ID for automation. */
  actorUserId: string | null;
  note?: string | null;
  metadata?: Prisma.InputJsonValue;
  /** When the transition happened. Defaults to now. */
  occurredAt?: Date;
  /** Supply to make a retried submit a no-op instead of a second transition. */
  idempotencyKey?: string | null;
  /**
   * Id of the transition row already written transactionally by the DB
   * trigger (order_status_transition_writer). When supplied, this method
   * qualifies that row instead of inserting a second one.
   */
  transitionId?: string | null;
}

export interface QualificationOutcome {
  transitionId: string;
  isFirstForStatus: boolean;
  earned: Array<{ ledgerId: string; ruleId: string; purpose: string; amount: string }>;
  /** Rules that matched but did not pay, with the reason — surfaced in reports. */
  skipped: Array<{ ruleId: string; purpose: string; reason: string }>;
}

/**
 * Commission Engine v2.
 *
 * The invariant this service exists to guarantee:
 *
 *   For a given order and a given purpose, exactly one employee can ever be
 *   credited — the first person who moved that order into that status.
 *
 * Two independent mechanisms enforce it, deliberately:
 *
 *   1. `OrderStatusTransition.isFirstForStatus` is a column guarded by a
 *      partial unique index on (orderId, toStatus). Two concurrent transitions
 *      into the same status cannot both set it, so "first" is decided by the
 *      database rather than by read-then-write timing.
 *
 *   2. `CommissionLedgerV2` has a unique constraint on (orderId, purpose). Even
 *      if qualification were somehow evaluated twice — a webhook retry, a
 *      double-click, two workers — the second insert is rejected rather than
 *      producing a second credit.
 *
 * Neither depends on the caller telling us who was first. A frontend claim of
 * "I am the first confirmer" is not an input here.
 */
@Injectable()
export class CommissionEngineService {
  private readonly logger = new Logger(CommissionEngineService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly compensation: CompensationExpenseService,
    @Optional() @Inject(DATABASE_SERVICE) private database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {}

  /**
   * Record a status transition, and credit commission if this is the first
   * actor for the target status.
   *
   * Safe to call from any status-writing path. The transition row is written
   * first and is authoritative; the commission credit is derived from it.
   */
  async recordTransition(
    input: RecordTransitionInput,
    tx?: Prisma.TransactionClient,
  ): Promise<QualificationOutcome> {
    // packet22-D 'commissions.engine' (flag OFF): whole closure in
    // one withTenant tx. A caller-supplied Prisma tx stays Prisma —
    // never split a logical transaction across pools. The live
    // caller (orders updateStatus) passes no tx, post-commit.
    if (!tx) {
      const drizzle = commissionsEngineDrizzle(this.database, this.flags);
      if (drizzle) {
        const { warnings, ...outcome } =
          await drizzle.repository.recordTransition(drizzle.tenantId, input);
        for (const warning of warnings) this.logger.warn(warning);
        return outcome;
      }
    }
    const client = tx ?? this.prisma;
    const occurredAt = input.occurredAt ?? new Date();
    const actorIsSystem = input.actorUserId === SYSTEM_ACTOR_USER_ID;
    const actorUserId = actorIsSystem ? SYSTEM_ACTOR_USER_ID : input.actorUserId ?? null;

    // Resolve the actor to an Employee so commission can be attributed and
    // thresholds can be counted per person.
    const actorEmployeeId = actorIsSystem
      ? null
      : actorUserId
        ? await this.resolveEmployeeId(client, actorUserId)
        : null;

    // A retried submit with the same key must not create a second transition.
    // Read via raw SQL because the uniqueness is a PARTIAL unique index
    // (WHERE idempotencyKey IS NOT NULL), which Prisma cannot express in a
    // WhereUniqueInput.
    if (input.idempotencyKey && !input.transitionId) {
      const existing = await client.$queryRaw<Array<{ id: string; isFirstForStatus: boolean }>>`
        SELECT "id", "isFirstForStatus"
        FROM "OrderStatusTransition"
        WHERE "idempotencyKey" = ${input.idempotencyKey}
        LIMIT 1
      `;
      if (existing.length > 0) {
        return {
          transitionId: existing[0].id,
          isFirstForStatus: existing[0].isFirstForStatus,
          earned: [],
          skipped: [],
        };
      }
    }

    // The transition row itself is written by the DB trigger in the same
    // transaction as the status change (single choke point for every
    // status path). Prefer that row: by explicit id, else the latest row
    // for this order/status/actor. Only when no such row exists (caller
    // recorded a transition without a status write, or a pre-trigger
    // database) does this method insert — and then it ALWAYS inserts a
    // history row, first or not. (The previous insert used ON CONFLICT
    // DO NOTHING against a partial unique index that did not exist, so
    // it errored on every call and non-first transitions were dropped.)
    let transition: {
      id: string;
      isFirstForStatus: boolean;
      actorUserId?: string | null;
      actorEmployeeId?: string | null;
    } | null = null;

    if (input.transitionId) {
      transition = await client.orderStatusTransition.findFirst({
        where: { id: input.transitionId, orderId: input.orderId },
        select: {
          id: true,
          isFirstForStatus: true,
          actorUserId: true,
          actorEmployeeId: true,
        },
      });
    }
    if (!transition && input.transitionId) {
      // Caller supplied the trigger row id but it is not visible: the
      // status-change transaction has not committed (caller-supplied tx)
      // or rolled back. Never insert an orphan transition/credit for a
      // status change that may not exist.
      return {
        transitionId: input.transitionId,
        isFirstForStatus: false,
        earned: [],
        skipped: [],
      };
    }
    if (!transition) {
      transition = await this.insertTransitionRow(client, {
        orderId: input.orderId,
        fromStatus: input.fromStatus,
        toStatus: input.toStatus,
        actorUserId,
        actorEmployeeId,
        actorType: actorIsSystem ? 'system' : 'staff',
        idempotencyKey: input.idempotencyKey ?? null,
        note: input.note ?? null,
        metadata: input.metadata,
        occurredAt,
      });
    }

    // Enrich the trigger-written row with the resolved employee (the
    // trigger cannot resolve UserProfile -> Employee).
    if (
      actorEmployeeId &&
      !transition.actorEmployeeId &&
      typeof client.orderStatusTransition.update === 'function'
    ) {
      try {
        await client.orderStatusTransition.update({
          where: { id: transition.id },
          data: { actorEmployeeId },
        });
      } catch (err) {
        this.logger.warn(
          `actorEmployeeId enrichment failed for transition ${transition.id}: ${(err as Error).message}`,
        );
      }
    }

    const outcome: QualificationOutcome = {
      transitionId: transition.id,
      isFirstForStatus: transition.isFirstForStatus,
      earned: [],
      skipped: [],
    };

    // Only the first actor into a status can earn for it. A later entry
    // is history, not a second chance.
    if (!transition.isFirstForStatus) {
      return outcome;
    }
    // The first row belongs to a different actor: this caller did not
    // make the first transition, so nothing is credited to them.
    if (
      transition.actorUserId &&
      actorUserId &&
      transition.actorUserId !== actorUserId
    ) {
      return outcome;
    }

    // Automation cannot be credited to a person, and a transition with no human
    // actor has no commission owner.
    if (!actorEmployeeId) {
      outcome.skipped.push({
        ruleId: '',
        purpose: input.toStatus,
        reason: actorIsSystem
          ? 'System transition has no staff actor'
          : 'Actor is not linked to an employee record',
      });
      return outcome;
    }

    const { earned, skipped } = await this.qualifyForActor(
      client,
      input.orderId,
      input.toStatus,
      transition.id,
      actorEmployeeId,
      occurredAt,
    );
    outcome.earned = earned;
    outcome.skipped = skipped;
    return outcome;
  }

  /**
   * Insert a transition history row (fallback path — normally the DB
   * trigger has already written it). Always inserts, first or not;
   * isFirstForStatus is claimed under a per-(order,status) advisory xact
   * lock when inside a transaction, with the partial unique index as
   * backstop: a P2002 on the first-claim retries once as non-first.
   */
  private async insertTransitionRow(
    client: Prisma.TransactionClient | PrismaService,
    row: {
      orderId: string;
      fromStatus: string | null;
      toStatus: string;
      actorUserId: string | null;
      actorEmployeeId: string | null;
      actorType: string;
      idempotencyKey: string | null;
      note: string | null;
      metadata?: Prisma.InputJsonValue;
      occurredAt: Date;
    },
  ): Promise<{ id: string; isFirstForStatus: boolean; actorUserId: string | null; actorEmployeeId: string | null }> {
    if (typeof client.$executeRaw === 'function') {
      await client.$executeRaw`
        SELECT pg_advisory_xact_lock(
          hashtextextended(${row.orderId + ':' + row.toStatus}, 0)
        )
      `;
    }
    const existingFirst =
      typeof client.orderStatusTransition.findFirst === 'function'
        ? await client.orderStatusTransition.findFirst({
            where: {
              orderId: row.orderId,
              toStatus: row.toStatus,
              isFirstForStatus: true,
            },
            select: { id: true },
          })
        : null;
    const create = (isFirstForStatus: boolean) =>
      client.orderStatusTransition.create({
        data: {
          orderId: row.orderId,
          fromStatus: row.fromStatus,
          toStatus: row.toStatus,
          actorUserId: row.actorUserId,
          actorEmployeeId: row.actorEmployeeId,
          actorType: row.actorType,
          isFirstForStatus,
          idempotencyKey: row.idempotencyKey,
          note: row.note,
          metadata: (row.metadata ?? {}) as Prisma.InputJsonValue,
          occurredAt: row.occurredAt,
        },
        select: { id: true, isFirstForStatus: true },
      });
    try {
      const created = await create(!existingFirst);
      return {
        ...created,
        actorUserId: row.actorUserId,
        actorEmployeeId: row.actorEmployeeId,
      };
    } catch (err: any) {
      if (err?.code === 'P2002' && !existingFirst) {
        const created = await create(false);
        return {
          ...created,
          actorUserId: row.actorUserId,
          actorEmployeeId: row.actorEmployeeId,
        };
      }
      throw err;
    }
  }

  /**
   * Evaluate every active rule for this employee and purpose against the order.
   */
  private async qualifyForActor(
    client: Prisma.TransactionClient | PrismaService,
    orderId: string,
    purpose: string,
    transitionId: string,
    employeeId: string,
    occurredAt: Date,
  ): Promise<{ earned: QualificationOutcome['earned']; skipped: QualificationOutcome['skipped'] }> {
    const rules = await client.commissionRuleV2.findMany({
      where: {
        employeeId,
        purpose,
        isActive: true,
        // Validity window: a rule that has not started, or has ended, does not
        // apply to this event.
        AND: [
          { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: occurredAt } }] },
          { OR: [{ effectiveTo: null }, { effectiveTo: { gte: occurredAt } }] },
        ],
      },
    });

    if (rules.length === 0) return { earned: [], skipped: [] };

    const order = await client.order.findFirst({
      where: { id: orderId },
      select: { id: true, total: true, subtotal: true, trashedAt: true },
    });
    if (!order || order.trashedAt) {
      return {
        earned: [],
        skipped: rules.map((r) => ({ ruleId: r.id, purpose, reason: 'Order is missing or trashed' })),
      };
    }

    const earned: QualificationOutcome['earned'] = [];
    const skipped: QualificationOutcome['skipped'] = [];

    for (const rule of rules) {
      const calc = calculateCommission(rule as never, order);
      if (!calc) {
        skipped.push({ ruleId: rule.id, purpose, reason: 'Order does not meet the rule conditions' });
        continue;
      }

      let countAtQualification: number | null = null;
      let periodKey = '';

      if (rule.minimumCount && rule.thresholdPeriod) {
        const period = rule.thresholdPeriod as ThresholdPeriod;
        periodKey = periodKeyFor(period, occurredAt);

        // Increment the counter for this bucket and read the resulting count.
        // The counter's primary key makes a repeat increment impossible.
        const counter = await client.commissionThresholdCounter.upsert({
          where: {
            employeeId_purpose_periodKey: { employeeId, purpose, periodKey },
          },
          create: { employeeId, purpose, periodKey, count: 0, lastQualifiedAt: occurredAt },
          update: {},
          select: { count: true },
        });

        const decision = thresholdQualifies(rule.minimumCount, counter.count);
        countAtQualification = decision.countAfter;

        await client.commissionThresholdCounter.update({
          where: { employeeId_purpose_periodKey: { employeeId, purpose, periodKey } },
          data: { count: decision.countAfter, lastQualifiedAt: occurredAt },
        });

        if (!decision.qualifies) {
          skipped.push({
            ruleId: rule.id,
            purpose,
            reason: `Threshold not yet met (${decision.countAfter}/${rule.minimumCount} this ${period})`,
          });
          continue;
        }
      }

      // The unique (orderId, purpose) constraint is the idempotency guarantee.
      try {
        const ledger = await client.commissionLedgerV2.create({
          data: {
            employeeId,
            orderId,
            ruleId: rule.id,
            purpose,
            transitionId,
            actorEmployeeId: employeeId,
            qualifiedAt: occurredAt,
            amountType: rule.amountType,
            ruleAmount: rule.amount,
            valueBasis: rule.valueBasis,
            sourceAmount: calc.sourceAmount,
            amount: calc.amount,
            capApplied: calc.capApplied,
            minimumCount: rule.minimumCount,
            thresholdPeriod: rule.thresholdPeriod,
            countAtQualification,
            periodKey: periodKey || periodKeyFor('monthly', occurredAt),
          },
          select: { id: true },
        });

        earned.push({
          ledgerId: ledger.id,
          ruleId: rule.id,
          purpose,
          amount: calc.amount.toString(),
        });

        // Accrual → Operating Expenses. Commission lines are excluded from
        // the payroll salary expense, so this is the only commission cost.
        try {
          await this.compensation.postCompensationExpense(
            {
              sourceType: 'commission_v2',
              sourceId: ledger.id,
              amount: Number(calc.amount),
              expenseDate: occurredAt,
              description: `Commission (${purpose}) — order ${orderId}`,
              categorySlug: 'commissions',
            },
            client,
          );
        } catch (expenseErr) {
          this.logger.error(
            `Commission expense posting failed for ledger ${ledger.id}:`,
            expenseErr,
          );
        }
      } catch (err: any) {
        // P2002 on (orderId, purpose) means this purpose was already credited
        // for this order. That is the invariant working, not a failure.
        if (err?.code === 'P2002') {
          this.logger.log(
            `commission already credited for order ${orderId} / ${purpose}; ignoring duplicate`,
          );
          continue;
        }
        throw err;
      }
    }

    return { earned, skipped };
  }

  /**
   * Backfill counters for a period so a rule with a threshold does not start
   * paying from zero when the engine is switched on mid-month.
   */
  async reconcileThresholdCounters(employeeId: string, purpose: string, period: ThresholdPeriod, upTo: Date): Promise<number> {
    const drizzle = commissionsEngineDrizzle(this.database, this.flags);
    if (drizzle) {
      return drizzle.repository.reconcileThresholdCounters(
        drizzle.tenantId,
        employeeId,
        purpose,
        period,
        upTo,
      );
    }
    const rows = await this.prisma.commissionLedgerV2.findMany({
      where: { employeeId, purpose, qualifiedAt: { lte: upTo } },
      select: { qualifiedAt: true },
    });

    const buckets = new Map<string, number>();
    for (const row of rows) {
      const key = periodKeyFor(period, row.qualifiedAt);
      buckets.set(key, (buckets.get(key) ?? 0) + 1);
    }

    for (const [periodKey, count] of buckets) {
      await this.prisma.commissionThresholdCounter.upsert({
        where: { employeeId_purpose_periodKey: { employeeId, purpose, periodKey } },
        create: { employeeId, purpose, periodKey, count },
        update: { count },
      });
    }
    return buckets.size;
  }

  private async resolveEmployeeId(
    client: Prisma.TransactionClient | PrismaService,
    actorUserId: string,
  ): Promise<string | null> {
    // The actor is a UserProfile.id (payload.sub). Resolve it to the linked
    // Employee, which is the canonical staff identity.
    const profile = await client.userProfile.findFirst({
      where: { id: actorUserId },
      select: { betterAuthUserId: true },
    });
    const baId = profile?.betterAuthUserId ?? actorUserId;

    const employee = await client.employee.findFirst({
      where: { betterAuthUserId: baId },
      select: { id: true },
    });
    return employee?.id ?? null;
  }
}