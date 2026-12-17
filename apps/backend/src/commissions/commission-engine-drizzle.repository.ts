import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  divMoney,
  money,
  moneyToString,
  mulMoney,
  roundMoney,
} from '../common/finance/money';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  calculateCommissionMoney,
  periodKeyFor,
  SYSTEM_ACTOR_USER_ID,
  type ThresholdPeriod,
} from './commission-math';

/**
 * Money dual-path for the commission engine (packet22-D, granular
 * key 'commissions.engine', flag OFF): recordTransition/qualify,
 * reconcileThresholdCounters, legacy reversal create
 * (reverseEarning + reverseForOrder lookup) and legacy earning
 * create (processOrderCommissions). Supersedes the engine/
 * reversal/earning EXCLUSIONS in commissions-drizzle.repository.ts
 * (packet15-F/20f); rule config stays 'commissions.writes'
 * (incl. the pinned V2 update self-overlap bug — not fixed here),
 * legacy deleteRule stays Prisma pinned (FK-cascades earnings).
 *
 * Upstream tx audit (2026-12-17): the only recordTransition caller
 * (orders updateStatus) calls AFTER its status tx commits, with NO
 * tx, errors swallowed. So on the Prisma path the engine's
 * pg_advisory_xact_lock runs outside any transaction — a no-op —
 * and every leg autocommits separately. This path runs the whole
 * closure in ONE withTenant read-write tx: the advisory lock
 * (trigger's exact tenant:order:status key, so the fallback insert
 * serializes with the DB trigger writer; Prisma key lacked the
 * tenant prefix) finally holds, and a mid-closure failure rolls
 * back instead of leaving partial legs. Pinned divergences, all
 * retry-safe via the uniques: atomicity, atomic threshold-counter
 * increment (Prisma read-then-write loses concurrent increments),
 * advisory-locked reversal (Prisma check-then-insert races — the
 * schema comment's partial unique was never migrated), per-tenant
 * Confirmed-status resolution (Prisma caches the first tenant's
 * status id service-wide), deterministic rule order (Prisma
 * findMany order unspecified). A caller-supplied Prisma tx stays
 * on Prisma — never split a logical tx across pools.
 *
 * Catch-and-continue legs are preserved exactly via SAVEPOINTs:
 * actorEmployeeId enrichment failure, commission expense posting
 * failure (engine + legacy + reversal), each logged by the
 * service from the returned warnings. Ledger exactly-once is
 * ON CONFLICT ("orderId", purpose) DO NOTHING (counter increment
 * before it is consumed on duplicate, as on Prisma); earning
 * exactly-once is ON CONFLICT ("orderId", "ruleId") DO NOTHING
 * (= createMany skipDuplicates); expense exactly-once is
 * ON CONFLICT (tenant_id, "sourceType", "sourceId") DO NOTHING.
 *
 * Money: bignumber.js exact strings end-to-end (DEC-13),
 * rounding once at the named boundary. Legacy earning amounts
 * stay UNROUNDED into the DECIMAL(10,2) column exactly as Prisma
 * sends them (PG cast rounds half-away-from-zero; a 0.004 earning
 * row is created at 0.00 on both paths). valueBasis stays ignored
 * on the legacy path (always order total), as today.
 *
 * SQL-first parameterized pure SQL on tx.query, withTenant RLS +
 * explicit tenant_id = $1 on every table. TIMESTAMP(3) wall-time
 * params; Decimal ::text -> Prisma.Decimal on returned rows.
 */

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const wall = (d: Date) => d.toISOString().replace('Z', '');
const dec = (v: unknown) =>
  v === null || v === undefined ? null : new Prisma.Decimal(v as string);
const date = (v: unknown) =>
  v === null || v === undefined
    ? null
    : v instanceof Date
      ? v
      : new Date(v as string);

export interface RecordTransitionMoneyInput {
  orderId: string;
  fromStatus: string | null;
  toStatus: string;
  actorUserId: string | null;
  note?: string | null;
  metadata?: unknown;
  occurredAt?: Date;
  idempotencyKey?: string | null;
  transitionId?: string | null;
}

export interface QualificationOutcomeMoney {
  transitionId: string;
  isFirstForStatus: boolean;
  earned: Array<{
    ledgerId: string;
    ruleId: string;
    purpose: string;
    amount: string;
  }>;
  skipped: Array<{ ruleId: string; purpose: string; reason: string }>;
  /** Non-fatal leg failures the service logs, as on the Prisma path. */
  warnings: string[];
}

const REVERSAL_COLS =
  `tenant_id AS "tenantId", id, "commissionEarningId", "orderId", ` +
  `amount::text AS amount, reason, "refundedAmount"::text AS "refundedAmount", ` +
  `"reversedById", ("reversedAt" AT TIME ZONE 'UTC') AS "reversedAt", ` +
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`;

function mapReversal(r: Row): Row {
  return {
    ...r,
    amount: dec(r.amount),
    refundedAmount: dec(r.refundedAmount),
    reversedAt: date(r.reversedAt),
    createdAt: date(r.createdAt),
  };
}

export class CommissionEngineDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private write<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn as never, WRITE_OPTIONS);
  }

  /** SAVEPOINT-isolated leg: failure rolls back only the leg. */
  private async savepoint<T>(
    tx: Tx,
    name: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    // Internal literal names only; never caller input.
    if (!/^[a-z_]+$/.test(name)) throw new Error(`Bad savepoint name ${name}`);
    await tx.query(`SAVEPOINT ${name}`);
    try {
      const out = await fn();
      await tx.query(`RELEASE SAVEPOINT ${name}`);
      return out;
    } catch (err) {
      await tx.query(`ROLLBACK TO SAVEPOINT ${name}`);
      await tx.query(`RELEASE SAVEPOINT ${name}`);
      throw err;
    }
  }

  /**
   * CompensationExpenseService.postCompensationExpense twin, in-tx.
   * Amount is an exact 2dp string (Prisma path: Number + round2,
   * identity inside DECIMAL(10,2) range).
   */
  private async postExpense(
    tx: Tx,
    tenantId: string,
    input: {
      sourceType: string;
      sourceId: string;
      amount: string;
      expenseDate: Date;
      description: string;
    },
  ): Promise<void> {
    const categoryId = await this.resolveCategory(tx, tenantId);
    await tx.query(
      `INSERT INTO "Expense" (tenant_id, id, description, "categoryId", ` +
        `amount, "expenseDate", "sourceType", "sourceId", "createdBy", ` +
        `"createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5::numeric, ` +
        `$6::timestamp, $7, $8, 'system', (now() AT TIME ZONE 'UTC'), ` +
        `(now() AT TIME ZONE 'UTC')) ` +
        `ON CONFLICT (tenant_id, "sourceType", "sourceId") DO NOTHING`,
      [
        tenantId,
        randomUUID(),
        input.description,
        categoryId,
        input.amount,
        wall(input.expenseDate),
        input.sourceType,
        input.sourceId,
      ],
    );
  }

  private async resolveCategory(tx: Tx, tenantId: string): Promise<string> {
    const existing = await tx.query(
      `SELECT id FROM expense_categories WHERE tenant_id = $1 AND slug = $2 LIMIT 1`,
      [tenantId, 'commissions'],
    );
    if (existing[0]) return existing[0].id as string;
    const created = await tx.query(
      `INSERT INTO expense_categories (tenant_id, id, name, slug, ` +
        `description, color, "expenseKind", "isActive", "sortOrder", ` +
        `"createdAt", "updatedAt") VALUES ($1, $2, 'Commissions', ` +
        `'commissions', 'Sales and performance commissions', '#8B5CF6', ` +
        `'variable', true, 60, (now() AT TIME ZONE 'UTC'), ` +
        `(now() AT TIME ZONE 'UTC')) ` +
        `ON CONFLICT (tenant_id, slug) DO NOTHING RETURNING id`,
      [tenantId, randomUUID()],
    );
    if (created[0]) return created[0].id as string;
    const raced = await tx.query(
      `SELECT id FROM expense_categories WHERE tenant_id = $1 AND slug = $2 LIMIT 1`,
      [tenantId, 'commissions'],
    );
    if (!raced[0])
      throw new Error('Failed to resolve expense category "commissions"');
    return raced[0].id as string;
  }

  async recordTransition(
    tenantId: string,
    input: RecordTransitionMoneyInput,
  ): Promise<QualificationOutcomeMoney> {
    return this.write(tenantId, async (tx) => {
      const warnings: string[] = [];
      const occurredAt = input.occurredAt ?? new Date();
      const actorIsSystem = input.actorUserId === SYSTEM_ACTOR_USER_ID;
      const actorUserId = actorIsSystem
        ? SYSTEM_ACTOR_USER_ID
        : (input.actorUserId ?? null);
      const actorEmployeeId =
        actorIsSystem || !actorUserId
          ? null
          : await this.resolveEmployeeId(tx, tenantId, actorUserId);

      if (input.idempotencyKey && !input.transitionId) {
        const existing = await tx.query(
          `SELECT id, "isFirstForStatus" FROM "OrderStatusTransition" ` +
            `WHERE tenant_id = $1 AND "idempotencyKey" = $2 LIMIT 1`,
          [tenantId, input.idempotencyKey],
        );
        if (existing[0]) {
          return {
            transitionId: existing[0].id as string,
            isFirstForStatus: existing[0].isFirstForStatus as boolean,
            earned: [],
            skipped: [],
            warnings,
          };
        }
      }

      let transition: Row | null = null;
      if (input.transitionId) {
        const rows = await tx.query(
          `SELECT id, "isFirstForStatus", "actorUserId", "actorEmployeeId" ` +
            `FROM "OrderStatusTransition" WHERE tenant_id = $1 AND id = $2 ` +
            `AND "orderId" = $3 LIMIT 1`,
          [tenantId, input.transitionId, input.orderId],
        );
        transition = rows[0] ?? null;
        if (!transition) {
          return {
            transitionId: input.transitionId,
            isFirstForStatus: false,
            earned: [],
            skipped: [],
            warnings,
          };
        }
      }
      if (!transition) {
        transition = await this.insertTransitionRow(tx, tenantId, {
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

      if (actorEmployeeId && !transition.actorEmployeeId) {
        try {
          await this.savepoint(tx, 'enrich_actor', () =>
            tx.query(
              `UPDATE "OrderStatusTransition" SET "actorEmployeeId" = $3 ` +
                `WHERE tenant_id = $1 AND id = $2`,
              [tenantId, transition!.id, actorEmployeeId],
            ),
          );
        } catch (err) {
          warnings.push(
            `actorEmployeeId enrichment failed for transition ${transition.id}: ${(err as Error).message}`,
          );
        }
      }

      const outcome: QualificationOutcomeMoney = {
        transitionId: transition.id as string,
        isFirstForStatus: transition.isFirstForStatus as boolean,
        earned: [],
        skipped: [],
        warnings,
      };
      if (!transition.isFirstForStatus) return outcome;
      if (
        transition.actorUserId &&
        actorUserId &&
        transition.actorUserId !== actorUserId
      ) {
        return outcome;
      }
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
        tx,
        tenantId,
        input.orderId,
        input.toStatus,
        transition.id as string,
        actorEmployeeId,
        occurredAt,
        warnings,
      );
      outcome.earned = earned;
      outcome.skipped = skipped;
      return outcome;
    });
  }

  private async resolveEmployeeId(
    tx: Tx,
    tenantId: string,
    actorUserId: string,
  ): Promise<string | null> {
    const profile = await tx.query(
      `SELECT "betterAuthUserId" FROM "User" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
      [tenantId, actorUserId],
    );
    const baId = (profile[0]?.betterAuthUserId as string) ?? actorUserId;
    const employee = await tx.query(
      `SELECT id FROM "Employee" WHERE tenant_id = $1 AND "betterAuthUserId" = $2 LIMIT 1`,
      [tenantId, baId],
    );
    return (employee[0]?.id as string) ?? null;
  }

  private async insertTransitionRow(
    tx: Tx,
    tenantId: string,
    row: {
      orderId: string;
      fromStatus: string | null;
      toStatus: string;
      actorUserId: string | null;
      actorEmployeeId: string | null;
      actorType: string;
      idempotencyKey: string | null;
      note: string | null;
      metadata?: unknown;
      occurredAt: Date;
    },
  ): Promise<Row> {
    // Trigger's exact lock key: serializes with DB-trigger writers.
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `${tenantId}:${row.orderId}:${row.toStatus}`,
    ]);
    const existingFirst = await tx.query(
      `SELECT id FROM "OrderStatusTransition" WHERE tenant_id = $1 ` +
        `AND "orderId" = $2 AND "toStatus" = $3 AND "isFirstForStatus" = true LIMIT 1`,
      [tenantId, row.orderId, row.toStatus],
    );
    const create = async (isFirstForStatus: boolean): Promise<Row> => {
      const rows = await tx.query(
        `INSERT INTO "OrderStatusTransition" (tenant_id, id, "orderId", ` +
          `"fromStatus", "toStatus", "actorUserId", "actorEmployeeId", ` +
          `"actorType", "isFirstForStatus", "idempotencyKey", note, ` +
          `metadata, "occurredAt", "createdAt") VALUES ($1, $2, $3, $4, ` +
          `$5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::timestamp, ` +
          `(now() AT TIME ZONE 'UTC')) RETURNING id, "isFirstForStatus"`,
        [
          tenantId,
          randomUUID(),
          row.orderId,
          row.fromStatus,
          row.toStatus,
          row.actorUserId,
          row.actorEmployeeId,
          row.actorType,
          isFirstForStatus,
          row.idempotencyKey,
          row.note,
          JSON.stringify(row.metadata ?? {}),
          wall(row.occurredAt),
        ],
      );
      return {
        ...rows[0],
        actorUserId: row.actorUserId,
        actorEmployeeId: row.actorEmployeeId,
      };
    };
    try {
      return await this.savepoint(tx, 'transition_insert', () =>
        create(existingFirst.length === 0),
      );
    } catch (err) {
      // P2002 twin: first-claim lost to the partial unique -> retry
      // once as non-first (Prisma path); anything else propagates.
      if (
        (err as { code?: string })?.code === '23505' &&
        existingFirst.length === 0
      ) {
        return create(false);
      }
      throw err;
    }
  }

  private async qualifyForActor(
    tx: Tx,
    tenantId: string,
    orderId: string,
    purpose: string,
    transitionId: string,
    employeeId: string,
    occurredAt: Date,
    warnings: string[],
  ): Promise<{
    earned: QualificationOutcomeMoney['earned'];
    skipped: QualificationOutcomeMoney['skipped'];
  }> {
    const rules = await tx.query(
      `SELECT id, "amountType"::text AS "amountType", amount::text AS amount, ` +
        `"valueBasis", "minOrderAmount"::text AS "minOrderAmount", ` +
        `"capPerOrder"::text AS "capPerOrder", "minimumCount", "thresholdPeriod" ` +
        `FROM "CommissionRuleV2" WHERE tenant_id = $1 AND "employeeId" = $2 ` +
        `AND purpose = $3 AND "isActive" = true ` +
        `AND ("effectiveFrom" IS NULL OR "effectiveFrom" <= $4::timestamp) ` +
        `AND ("effectiveTo" IS NULL OR "effectiveTo" >= $4::timestamp) ` +
        `ORDER BY "createdAt" ASC, id ASC`,
      [tenantId, employeeId, purpose, wall(occurredAt)],
    );
    if (rules.length === 0) return { earned: [], skipped: [] };

    const orders = await tx.query(
      `SELECT id, total::text AS total, subtotal::text AS subtotal, ` +
        `("trashedAt" AT TIME ZONE 'UTC') AS "trashedAt" FROM "Order" ` +
        `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
      [tenantId, orderId],
    );
    const order = orders[0];
    if (!order || order.trashedAt) {
      return {
        earned: [],
        skipped: rules.map((r) => ({
          ruleId: r.id as string,
          purpose,
          reason: 'Order is missing or trashed',
        })),
      };
    }

    const earned: QualificationOutcomeMoney['earned'] = [];
    const skipped: QualificationOutcomeMoney['skipped'] = [];

    for (const rule of rules) {
      const calc = calculateCommissionMoney(
        {
          amountType: rule.amountType as 'fixed' | 'percent',
          amount: rule.amount as string,
          valueBasis: rule.valueBasis as string,
          minOrderAmount: rule.minOrderAmount as string | null,
          capPerOrder: rule.capPerOrder as string | null,
        },
        {
          total: order.total as string,
          subtotal: order.subtotal as string,
        },
      );
      if (!calc) {
        skipped.push({
          ruleId: rule.id as string,
          purpose,
          reason: 'Order does not meet the rule conditions',
        });
        continue;
      }

      let countAtQualification: number | null = null;
      let periodKey = '';
      if (rule.minimumCount && rule.thresholdPeriod) {
        const period = rule.thresholdPeriod as ThresholdPeriod;
        periodKey = periodKeyFor(period, occurredAt);
        // Atomic increment (Prisma: upsert count 0 + read-then-write
        // countAfter — concurrent increments lost; pinned divergence).
        const counter = await tx.query(
          `INSERT INTO "CommissionThresholdCounter" (tenant_id, ` +
            `"employeeId", purpose, "periodKey", count, "lastQualifiedAt", ` +
            `"updatedAt") VALUES ($1, $2, $3, $4, 1, $5::timestamp, ` +
            `(now() AT TIME ZONE 'UTC')) ` +
            `ON CONFLICT ("employeeId", purpose, "periodKey") DO UPDATE ` +
            `SET count = "CommissionThresholdCounter".count + 1, ` +
            `"lastQualifiedAt" = EXCLUDED."lastQualifiedAt", ` +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
            `WHERE "CommissionThresholdCounter".tenant_id = $1 ` +
            `RETURNING count`,
          [tenantId, employeeId, purpose, periodKey, wall(occurredAt)],
        );
        if (!counter[0]) {
          throw new Error(
            'Threshold counter belongs to another tenant; refusing',
          );
        }
        const countAfter = Number(counter[0].count);
        countAtQualification = countAfter;
        if (!(countAfter > (rule.minimumCount as number))) {
          skipped.push({
            ruleId: rule.id as string,
            purpose,
            reason: `Threshold not yet met (${countAfter}/${rule.minimumCount} this ${period})`,
          });
          continue;
        }
      }

      const ledger = await tx.query(
        `INSERT INTO "CommissionLedgerV2" (tenant_id, id, "employeeId", ` +
          `"orderId", "ruleId", purpose, "transitionId", "actorEmployeeId", ` +
          `"qualifiedAt", "amountType", "ruleAmount", "valueBasis", ` +
          `"sourceAmount", amount, "capApplied", "minimumCount", ` +
          `"thresholdPeriod", "countAtQualification", "periodKey", ` +
          `"createdAt") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ` +
          `$9::timestamp, $10::"CommissionAmountType", $11::numeric, $12, ` +
          `$13::numeric, $14::numeric, $15, $16, $17, $18, $19, ` +
          `(now() AT TIME ZONE 'UTC')) ` +
          `ON CONFLICT ("orderId", purpose) DO NOTHING RETURNING id`,
        [
          tenantId,
          randomUUID(),
          employeeId,
          orderId,
          rule.id,
          purpose,
          transitionId,
          employeeId,
          wall(occurredAt),
          rule.amountType,
          rule.amount,
          rule.valueBasis,
          calc.sourceAmount,
          calc.amount,
          calc.capApplied,
          rule.minimumCount,
          rule.thresholdPeriod,
          countAtQualification,
          periodKey || periodKeyFor('monthly', occurredAt),
        ],
      );
      if (!ledger[0]) {
        // (orderId, purpose) already credited — invariant working,
        // counter increment above stays consumed, as on Prisma.
        warnings.push(
          `commission already credited for order ${orderId} / ${purpose}; ignoring duplicate`,
        );
        continue;
      }
      const ledgerId = ledger[0].id as string;
      earned.push({
        ledgerId,
        ruleId: rule.id as string,
        purpose,
        amount: calc.amount,
      });
      try {
        await this.savepoint(tx, 'commission_expense', () =>
          this.postExpense(tx, tenantId, {
            sourceType: 'commission_v2',
            sourceId: ledgerId,
            amount: calc.amount,
            expenseDate: occurredAt,
            description: `Commission (${purpose}) — order ${orderId}`,
          }),
        );
      } catch (err) {
        warnings.push(
          `Commission expense posting failed for ledger ${ledgerId}: ${(err as Error).message}`,
        );
      }
    }
    return { earned, skipped };
  }

  async reconcileThresholdCounters(
    tenantId: string,
    employeeId: string,
    purpose: string,
    period: ThresholdPeriod,
    upTo: Date,
  ): Promise<number> {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ("qualifiedAt" AT TIME ZONE 'UTC') AS "qualifiedAt" ` +
          `FROM "CommissionLedgerV2" WHERE tenant_id = $1 AND "employeeId" = $2 ` +
          `AND purpose = $3 AND "qualifiedAt" <= $4::timestamp ORDER BY id ASC`,
        [tenantId, employeeId, purpose, wall(upTo)],
      );
      const buckets = new Map<string, number>();
      for (const row of rows) {
        const key = periodKeyFor(period, date(row.qualifiedAt) as Date);
        buckets.set(key, (buckets.get(key) ?? 0) + 1);
      }
      for (const [periodKey, count] of buckets) {
        // Overwrites the counter with the ledger count exactly as
        // Prisma does — including lowering it below non-earning
        // threshold increments. Preserved, not fixed.
        const upserted = await tx.query(
          `INSERT INTO "CommissionThresholdCounter" (tenant_id, ` +
            `"employeeId", purpose, "periodKey", count, "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, (now() AT TIME ZONE 'UTC')) ` +
            `ON CONFLICT ("employeeId", purpose, "periodKey") DO UPDATE ` +
            `SET count = EXCLUDED.count, ` +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
            `WHERE "CommissionThresholdCounter".tenant_id = $1 RETURNING count`,
          [tenantId, employeeId, purpose, periodKey, count],
        );
        if (!upserted[0]) {
          throw new Error(
            'Threshold counter belongs to another tenant; refusing',
          );
        }
      }
      return buckets.size;
    });
  }

  async reverseEarning(
    tenantId: string,
    earningId: string,
    dto: { orderId?: string; reason: string; refundedAmount?: number },
    actorId?: string,
  ): Promise<{ reversal: Row; warnings: string[] }> {
    return this.write(tenantId, async (tx) => {
      const warnings: string[] = [];
      // Serialize reversals of one earning: Prisma check-then-insert
      // races (no migrated partial unique); pinned hardening.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `${tenantId}:commission-reversal:${earningId}`,
      ]);
      const earnings = await tx.query(
        `SELECT id, "employeeId", "ruleId", "orderId", amount::text AS amount, ` +
          `status::text AS status FROM "CommissionEarning" ` +
          `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, earningId],
      );
      const earning = earnings[0];
      if (!earning) throw new NotFoundException('Commission earning not found');
      if (earning.status === 'draft') {
        throw new BadRequestException(
          'Draft earnings cannot be reversed — approve the earning first',
        );
      }
      const existing = await tx.query(
        dto.orderId
          ? `SELECT ${REVERSAL_COLS} FROM "CommissionReversal" ` +
              `WHERE tenant_id = $1 AND "commissionEarningId" = $2 AND "orderId" = $3 LIMIT 1`
          : `SELECT ${REVERSAL_COLS} FROM "CommissionReversal" ` +
              `WHERE tenant_id = $1 AND "commissionEarningId" = $2 AND "orderId" IS NULL LIMIT 1`,
        dto.orderId
          ? [tenantId, earningId, dto.orderId]
          : [tenantId, earningId],
      );
      if (existing[0]) {
        if (dto.orderId)
          return { reversal: mapReversal(existing[0]), warnings };
        throw new ConflictException('This commission is already reversed');
      }

      const earningAmount = money(earning.amount as string);
      let amount: string;
      if (dto.refundedAmount != null) {
        // DTO number -> exact string (Prisma.Decimal(number) uses the
        // same shortest round-trip string); money() refuses numbers.
        const refund = money(String(dto.refundedAmount));
        const orderRows = await tx.query(
          `SELECT total::text AS total FROM "Order" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, earning.orderId],
        );
        let exact;
        if (!orderRows[0]) {
          exact = refund.lt(earningAmount) ? refund : earningAmount;
        } else {
          const orderTotal = money(orderRows[0].total as string);
          let ratio = orderTotal.gt(0)
            ? divMoney(refund, orderTotal)
            : money('1');
          if (ratio.gt(1)) ratio = money('1');
          exact = mulMoney(earningAmount, ratio);
          if (exact.gt(earningAmount)) exact = earningAmount;
        }
        // Rounding once. Prisma.Decimal mul rounds the product to
        // 20 sig digits first; exact product can flip a cent at
        // constructed boundaries — pinned divergence, exact wins.
        amount = moneyToString(roundMoney(exact));
      } else {
        amount = moneyToString(earningAmount);
      }

      const inserted = await tx.query(
        `INSERT INTO "CommissionReversal" (tenant_id, id, ` +
          `"commissionEarningId", "orderId", amount, reason, ` +
          `"refundedAmount", "reversedById", "reversedAt", "createdAt") ` +
          `VALUES ($1, $2, $3, $4, $5::numeric, $6, $7::numeric, $8, ` +
          `(now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) ` +
          `RETURNING ${REVERSAL_COLS}`,
        [
          tenantId,
          randomUUID(),
          earning.id,
          dto.orderId ?? null,
          amount,
          dto.reason.trim(),
          dto.refundedAmount == null ? null : String(dto.refundedAmount),
          actorId ?? null,
        ],
      );
      const reversal = mapReversal(inserted[0]);

      if (earning.orderId && earning.ruleId) {
        try {
          await this.savepoint(tx, 'reversal_expense', async () => {
            const original = await tx.query(
              `SELECT id, amount::text AS amount FROM "Expense" ` +
                `WHERE tenant_id = $1 AND "sourceType" = 'commission' ` +
                `AND "sourceId" = $2 LIMIT 1`,
              [tenantId, `${earning.orderId}:${earning.ruleId}`],
            );
            if (!original[0]) return;
            const negative = moneyToString(
              roundMoney(
                money(original[0].amount as string)
                  .abs()
                  .negated(),
              ),
            );
            await this.postExpense(tx, tenantId, {
              sourceType: 'commission_reversal',
              sourceId: `${earning.orderId}:${earning.ruleId}`,
              amount: negative,
              expenseDate: new Date(),
              description: `Commission reversal — ${dto.reason.trim()}`,
            });
          });
        } catch (err) {
          warnings.push(
            `Commission expense reversal failed for ${earning.orderId}:${earning.ruleId}: ${(err as Error).message}`,
          );
        }
      }
      return { reversal, warnings };
    });
  }

  async approvedEarningIds(
    tenantId: string,
    orderId: string,
  ): Promise<string[]> {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id FROM "CommissionEarning" WHERE tenant_id = $1 ` +
          `AND "orderId" = $2 AND status = 'approved'::"LedgerStatus" ORDER BY id ASC`,
        [tenantId, orderId],
      );
      return rows.map((r) => r.id as string);
    });
  }

  async processOrderCommissions(
    tenantId: string,
    orderId: string,
  ): Promise<{ count: number; warnings: string[] }> {
    return this.write(tenantId, async (tx) => {
      const warnings: string[] = [];
      const orders = await tx.query(
        `SELECT id, "displayId", "statusId", total::text AS total, ` +
          `("trashedAt" AT TIME ZONE 'UTC') AS "trashedAt" FROM "Order" ` +
          `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, orderId],
      );
      const order = orders[0];
      if (!order || order.trashedAt) return { count: 0, warnings };

      // Per-tenant, uncached: Prisma caches the first tenant's
      // Confirmed id service-wide (cross-tenant bug, not preserved).
      const confirmed = await tx.query(
        `SELECT id FROM "OrderStatus" WHERE tenant_id = $1 ` +
          `AND lower(name) = 'confirmed' ORDER BY id ASC LIMIT 1`,
        [tenantId],
      );
      if (!confirmed[0]) return { count: 0, warnings };
      const confirmedId = confirmed[0].id as string;

      const rules = await tx.query(
        `SELECT id, "employeeId", "triggerStatusId", ` +
          `"amountType"::text AS "amountType", amount::text AS amount, ` +
          `"minOrderAmount"::text AS "minOrderAmount", ` +
          `"capPerOrder"::text AS "capPerOrder" FROM "CommissionRule" ` +
          `WHERE tenant_id = $1 AND "isActive" = true ` +
          `AND ("triggerStatusId" IS NULL OR "triggerStatusId" = $2) ` +
          `ORDER BY "createdAt" ASC, id ASC`,
        [tenantId, order.statusId],
      );
      const matching = rules.filter((r) =>
        r.triggerStatusId === null
          ? order.statusId === confirmedId
          : r.triggerStatusId === order.statusId,
      );
      if (matching.length === 0) return { count: 0, warnings };

      const orderTotal = money(order.total as string);
      const rows: Array<{
        employeeId: string;
        ruleId: string;
        amount: string;
      }> = [];
      for (const r of matching) {
        if (
          r.minOrderAmount !== null &&
          orderTotal.lt(money(r.minOrderAmount as string))
        ) {
          continue;
        }
        // valueBasis ignored (always order total), amount UNROUNDED
        // into DECIMAL(10,2) — both exactly as the Prisma path.
        let amt =
          r.amountType === 'fixed'
            ? money(r.amount as string)
            : divMoney(mulMoney(orderTotal, r.amount as string), '100');
        if (r.capPerOrder !== null) {
          const cap = money(r.capPerOrder as string);
          if (amt.gt(cap)) amt = cap;
        }
        if (amt.lte(0)) continue;
        rows.push({
          employeeId: r.employeeId as string,
          ruleId: r.id as string,
          amount: moneyToString(amt),
        });
      }
      if (rows.length === 0) return { count: 0, warnings };

      for (const row of rows) {
        await tx.query(
          `INSERT INTO "CommissionEarning" (tenant_id, id, "employeeId", ` +
            `"ruleId", "orderId", amount, status, "createdAt") VALUES ` +
            `($1, $2, $3, $4, $5, $6::numeric, 'approved'::"LedgerStatus", ` +
            `(now() AT TIME ZONE 'UTC')) ` +
            `ON CONFLICT ("orderId", "ruleId") DO NOTHING`,
          [
            tenantId,
            randomUUID(),
            row.employeeId,
            row.ruleId,
            orderId,
            row.amount,
          ],
        );
      }

      const persisted = await tx.query(
        `SELECT "ruleId", amount::text AS amount FROM "CommissionEarning" ` +
          `WHERE tenant_id = $1 AND "orderId" = $2 AND "ruleId" = ANY($3::text[]) ` +
          `ORDER BY id ASC`,
        [tenantId, orderId, rows.map((r) => r.ruleId)],
      );
      for (const earning of persisted) {
        try {
          await this.savepoint(tx, 'earning_expense', () =>
            this.postExpense(tx, tenantId, {
              sourceType: 'commission',
              sourceId: `${orderId}:${earning.ruleId}`,
              amount: moneyToString(roundMoney(earning.amount as string)),
              expenseDate: new Date(),
              description: `Commission — ${order.displayId ?? orderId} (${earning.ruleId})`,
            }),
          );
        } catch (err) {
          warnings.push(
            `Commission expense posting failed for ${orderId}:${earning.ruleId}: ${(err as Error).message}`,
          );
        }
      }
      return { count: rows.length, warnings };
    });
  }
}

/**
 * packet22-D engine selection: granular 'commissions.engine'
 * (flag OFF; registry entry + DRIZZLE_CLOSURE_COMMISSIONS_ENGINE
 * (+_TENANTS) env companions are the coordinator's lines — until
 * registered, production warns + fails to Prisma, dev/test throw
 * on the unknown key). Enabled but unwired throws, never silent
 * Prisma. Never extend coarse 'commissions.writes' to money.
 */
export function commissionsEngineDrizzle(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: CommissionEngineDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled('commissions.engine' as ClosureKey, tenantId)) {
    return null;
  }
  if (!database) {
    throw new Error(
      'Closure "commissions.engine" is enabled but ' +
        'DatabaseService is not wired into CommissionsModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return {
    repository: new CommissionEngineDrizzleRepository(database),
    tenantId: requireTenantId(),
  };
}
