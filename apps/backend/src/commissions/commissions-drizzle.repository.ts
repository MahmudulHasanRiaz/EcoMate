import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  normalizeEffectiveFrom,
  normalizeEffectiveTo,
  toDhakaDateString,
  validityWindowsOverlap,
} from './commission-dates';
import { COMMISSIONABLE_PURPOSES } from './commission-math';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import type { ProfileDisplay } from '../common/identity/profile-display';

/**
 * Drizzle read path for commissions (packet15-F, dual-path
 * flag-off). READ-ONLY cluster ONLY — pure read closures:
 * rules listCommissionablePurposes/list (2 + profile-display
 * batch), reports summary/byRule/earningDetail/drilldown/trend
 * (~15 ledger aggregate/detail sites), legacy service
 * listRules/listEarnings (5). ~22 Prisma sites. The summary
 * path's third Prisma aggregate is discarded by the service
 * (destructured away) and is not replicated.
 *
 * EXCLUSIONS — stay on Prisma pinned: commission engine
 * recordTransition/qualify/reconcileThresholdCounters (money
 * crediting + counter writes), rules preview/get. Packet28
 * 'commissions.delete-rule' (flag OFF): legacy deleteRule
 * whole closure one tx (guard FOR UPDATE + tenant-predicated
 * DELETE; CommissionEarning money rows FK-cascade in the
 * same tx exactly as on Prisma — no amount is computed).
 * reverseEarning/reverseForOrder/processOrderCommissions +
 * confirmed-status resolution (feeds money writes).
 * Writes (packet20f, 'commissions.writes', flag OFF): rule
 * config only — legacy create/update/setActive + V2
 * create/update/setActive/endNow, validate/decorate folded
 * into the same write tx (see write section below).
 *
 * SQL-first parameterized pure SQL on tx.query, withTenant RLS +
 * explicit tenant_id = $1 on every table/join/subquery. Decimal
 * ::text -> Prisma.Decimal exact (services Number() them exactly
 * as on the Prisma path); TIMESTAMP(3) AT TIME ZONE 'UTC';
 * enums ::text; qualifiedAt range params bound as UTC wall-time
 * ::timestamp (Dhaka day bounds computed by the service, shared
 * verbatim). Profile displays replicate loadProfileDisplays
 * (UserProfile/"User" by betterAuthUserId, same name/email
 * shaping) inside the same read-only tx. Department filter
 * keeps Prisma precedence: departmentId replaces employeeId
 * with the department staff set. Id tiebreakers only inside
 * Prisma-unspecified order. Errors surface; flag-off rollback.
 */

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

export interface LegacyRuleInput {
  employeeId: string;
  triggerStatusId?: string | null;
  amountType: string;
  amount: number;
  valueBasis?: string;
  minOrderAmount?: number | null;
  capPerOrder?: number | null;
  isActive?: boolean;
}

export interface RuleV2Input {
  employeeId: string;
  name?: string | null;
  purpose: string;
  amountType: 'fixed' | 'percent';
  amount: number;
  valueBasis?: string;
  minOrderAmount?: number | null;
  capPerOrder?: number | null;
  minimumCount?: number | null;
  thresholdPeriod?: string | null;
  effectiveFrom?: string | Date | null;
  effectiveTo?: string | Date | null;
  isActive?: boolean;
  createdById?: string | null;
}

/** 23503 -> coded P2003 (Prisma shape); else raw. */
function pgAsPrisma(err: unknown): unknown {
  if ((err as { code?: string })?.code === '23503') {
    const e = new Error(
      'Foreign key constraint failed (CommissionRule)',
    ) as Error & {
      code: string;
      cause?: unknown;
    };
    e.code = 'P2003';
    e.cause = err;
    return e;
  }
  return err;
}

const wall = (d: Date) => d.toISOString().replace('Z', '');
const dec = (v: unknown) =>
  v === null || v === undefined ? null : new Prisma.Decimal(v as string);
const date = (v: unknown) =>
  v === null || v === undefined
    ? null
    : v instanceof Date
      ? v
      : new Date(v as string);

export interface LedgerFilter {
  employeeId?: string;
  departmentId?: string;
  from?: Date;
  to?: Date;
}

/** Ledger WHERE fragment; $1 is always the tenant id. */
function ledgerWhere(
  alias: string,
  filter: LedgerFilter,
  params: unknown[],
): string {
  const conds = [`${alias}.tenant_id = $1`];
  if (filter.departmentId) {
    params.push(filter.departmentId);
    conds.push(
      `${alias}."employeeId" IN (SELECT id FROM "Employee" ` +
        `WHERE tenant_id = $1 AND "departmentId" = $${params.length})`,
    );
  } else if (filter.employeeId) {
    params.push(filter.employeeId);
    conds.push(`${alias}."employeeId" = $${params.length}`);
  }
  if (filter.from) {
    params.push(wall(filter.from));
    conds.push(`${alias}."qualifiedAt" >= $${params.length}::timestamp`);
  }
  if (filter.to) {
    params.push(wall(filter.to));
    conds.push(`${alias}."qualifiedAt" <= $${params.length}::timestamp`);
  }
  return conds.join(' AND ');
}

const RULE_V2_COLS =
  `r.tenant_id AS "tenantId", r.id, r."employeeId", r.name, r.purpose, ` +
  `r."amountType"::text AS "amountType", r.amount::text AS amount, ` +
  `r."valueBasis", r."minOrderAmount"::text AS "minOrderAmount", ` +
  `r."capPerOrder"::text AS "capPerOrder", r."minimumCount", ` +
  `r."thresholdPeriod", (r."effectiveFrom" AT TIME ZONE 'UTC') AS "effectiveFrom", ` +
  `(r."effectiveTo" AT TIME ZONE 'UTC') AS "effectiveTo", r."isActive", ` +
  `r."createdById", (r."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `(r."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

function mapRuleV2(r: Row): Row {
  return {
    ...r,
    amount: dec(r.amount),
    minOrderAmount: dec(r.minOrderAmount),
    capPerOrder: dec(r.capPerOrder),
    effectiveFrom: date(r.effectiveFrom),
    effectiveTo: date(r.effectiveTo),
    createdAt: date(r.createdAt),
    updatedAt: date(r.updatedAt),
  };
}

export class CommissionsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private read<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn as never, READ_OPTIONS);
  }

  /** loadProfileDisplays twin, inside the caller's read tx. */
  private async displays(
    tx: Tx,
    tenantId: string,
    centralIds: (string | null | undefined)[],
  ): Promise<Map<string, ProfileDisplay>> {
    const out = new Map<string, ProfileDisplay>();
    const ids = [...new Set(centralIds.filter(Boolean) as string[])];
    if (ids.length === 0) return out;
    const rows = await tx.query(
      `SELECT "betterAuthUserId", "firstName", "lastName", email ` +
        `FROM "User" WHERE tenant_id = $1 AND "betterAuthUserId" = ANY($2::text[])`,
      [tenantId, ids],
    );
    for (const row of rows) {
      if (!row.betterAuthUserId) continue;
      out.set(row.betterAuthUserId as string, {
        centralUserId: row.betterAuthUserId as string,
        name: `${row.firstName ?? ''} ${row.lastName ?? ''}`.trim(),
        email: (row.email as string) ?? '',
      });
    }
    return out;
  }

  async listCommissionablePurposes(tenantId: string, names: string[]) {
    return this.read(tenantId, async (tx) =>
      tx.query(
        `SELECT id, name, color FROM "OrderStatus" ` +
          `WHERE tenant_id = $1 AND name = ANY($2::text[]) ` +
          `ORDER BY "sortOrder" ASC, id ASC`,
        [tenantId, names],
      ),
    );
  }

  async listRulesV2(
    tenantId: string,
    filter: { employeeId?: string; isActive?: boolean },
  ) {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      const conds = ['r.tenant_id = $1'];
      if (filter.employeeId) {
        params.push(filter.employeeId);
        conds.push(`r."employeeId" = $${params.length}`);
      }
      if (filter.isActive !== undefined) {
        params.push(filter.isActive);
        conds.push(`r."isActive" = $${params.length}`);
      }
      const rows = await tx.query(
        `SELECT ${RULE_V2_COLS}, e.id AS "employee__id", ` +
          `e."employeeId" AS "employee__employeeId", ` +
          `e."betterAuthUserId" AS "employee__betterAuthUserId", ` +
          `e."profilePictureUrl" AS "employee__profilePictureUrl", ` +
          `d.name AS "employee__departmentName" ` +
          `FROM "CommissionRuleV2" r ` +
          `LEFT JOIN "Employee" e ON e.id = r."employeeId" AND e.tenant_id = $1 ` +
          `LEFT JOIN "Department" d ON d.id = e."departmentId" AND d.tenant_id = $1 ` +
          `WHERE ${conds.join(' AND ')} ` +
          `ORDER BY r."employeeId" ASC, r.purpose ASC, r."createdAt" ASC, r.id ASC`,
        params,
      );
      const rules = rows.map((r) => {
        const {
          employee__id,
          employee__employeeId,
          employee__betterAuthUserId,
          employee__profilePictureUrl,
          employee__departmentName,
          ...rest
        } = r;
        return {
          ...mapRuleV2(rest),
          employee:
            employee__id == null
              ? null
              : {
                  id: employee__id,
                  employeeId: employee__employeeId,
                  betterAuthUserId: employee__betterAuthUserId,
                  profilePictureUrl: employee__profilePictureUrl,
                  department:
                    employee__departmentName == null
                      ? null
                      : { name: employee__departmentName },
                },
        };
      });
      const displays = await this.displays(
        tx,
        tenantId,
        rules.map(
          (r) => (r.employee as Row | null)?.betterAuthUserId as string,
        ),
      );
      return { rules, displays };
    });
  }

  async summaryRaw(tenantId: string, filter: LedgerFilter) {
    return this.read(tenantId, async (tx) => {
      const p1: unknown[] = [tenantId];
      const where1 = ledgerWhere('l', filter, p1);
      const byEmployee = await tx.query(
        `SELECT l."employeeId", sum(l.amount)::text AS amount, count(*)::int AS n ` +
          `FROM "CommissionLedgerV2" l WHERE ${where1} GROUP BY l."employeeId"`,
        p1,
      );
      const p2: unknown[] = [tenantId];
      const where2 = ledgerWhere('l', filter, p2);
      const byPurpose = await tx.query(
        `SELECT l."employeeId", l.purpose, sum(l.amount)::text AS amount, count(*)::int AS n ` +
          `FROM "CommissionLedgerV2" l WHERE ${where2} ` +
          `GROUP BY l."employeeId", l.purpose`,
        p2,
      );
      const employeeIds = [
        ...new Set(byEmployee.map((r) => r.employeeId as string)),
      ];
      if (employeeIds.length === 0) {
        return {
          byEmployee: [],
          byPurpose: [],
          employees: [],
          displays: new Map(),
          paidAgg: [],
        };
      }
      const employees = await tx.query(
        `SELECT e.id, e."employeeId", e."betterAuthUserId", e."profilePictureUrl", ` +
          `d.name AS "departmentName" FROM "Employee" e ` +
          `LEFT JOIN "Department" d ON d.id = e."departmentId" AND d.tenant_id = $1 ` +
          `WHERE e.tenant_id = $1 AND e.id = ANY($2::text[])`,
        [tenantId, employeeIds],
      );
      const displays = await this.displays(
        tx,
        tenantId,
        employees.map((e) => e.betterAuthUserId as string),
      );
      const p3: unknown[] = [tenantId];
      const where3 = ledgerWhere('l', filter, p3);
      const paidAgg = await tx.query(
        `SELECT l."employeeId", sum(l.amount)::text AS amount ` +
          `FROM "CommissionLedgerV2" l WHERE ${where3} AND l."payslipId" IS NOT NULL ` +
          `GROUP BY l."employeeId"`,
        p3,
      );
      const grp = (r: Row) => ({
        employeeId: r.employeeId,
        ...(r.purpose !== undefined ? { purpose: r.purpose } : {}),
        _sum: { amount: dec(r.amount) },
        _count: { _all: Number(r.n) },
      });
      return {
        byEmployee: byEmployee.map(grp),
        byPurpose: byPurpose.map(grp),
        employees: employees.map((e) => ({
          id: e.id,
          employeeId: e.employeeId,
          betterAuthUserId: e.betterAuthUserId,
          profilePictureUrl: e.profilePictureUrl,
          department:
            e.departmentName == null ? null : { name: e.departmentName },
        })),
        displays,
        paidAgg: paidAgg.map((r) => ({
          employeeId: r.employeeId,
          _sum: { amount: dec(r.amount) },
        })),
      };
    });
  }

  async byRuleRaw(tenantId: string, filter: LedgerFilter) {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      const where = ledgerWhere('l', filter, params);
      const groupedRows = await tx.query(
        `SELECT l."ruleId", l.purpose, sum(l.amount)::text AS amount, count(*)::int AS n ` +
          `FROM "CommissionLedgerV2" l WHERE ${where} GROUP BY l."ruleId", l.purpose`,
        params,
      );
      const grouped = groupedRows.map((r) => ({
        ruleId: r.ruleId,
        purpose: r.purpose,
        _sum: { amount: dec(r.amount) },
        _count: { _all: Number(r.n) },
      }));
      if (grouped.length === 0)
        return { grouped, rules: [], displays: new Map() };
      const ruleIds = [...new Set(grouped.map((g) => g.ruleId as string))];
      const ruleRows = await tx.query(
        `SELECT r.id, r.name, r."employeeId", r."amountType"::text AS "amountType", ` +
          `r.amount::text AS amount, e."betterAuthUserId" AS "employee__betterAuthUserId" ` +
          `FROM "CommissionRuleV2" r ` +
          `LEFT JOIN "Employee" e ON e.id = r."employeeId" AND e.tenant_id = $1 ` +
          `WHERE r.tenant_id = $1 AND r.id = ANY($2::text[])`,
        [tenantId, ruleIds],
      );
      const rules = ruleRows.map((r) => ({
        id: r.id,
        name: r.name,
        employeeId: r.employeeId,
        amountType: r.amountType,
        amount: dec(r.amount),
        employee:
          r.employee__betterAuthUserId == null
            ? null
            : { betterAuthUserId: r.employee__betterAuthUserId },
      }));
      const displays = await this.displays(
        tx,
        tenantId,
        rules.map((r) => r.employee?.betterAuthUserId as string),
      );
      return { grouped, rules, displays };
    });
  }

  async earningDetailRaw(tenantId: string, ledgerId: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT l.id, l."ruleId", l.purpose, ` +
          `(l."qualifiedAt" AT TIME ZONE 'UTC') AS "qualifiedAt", ` +
          `l."amountType"::text AS "amountType", l."ruleAmount"::text AS "ruleAmount", ` +
          `l."valueBasis", l."sourceAmount"::text AS "sourceAmount", ` +
          `l.amount::text AS amount, l."capApplied", l."minimumCount", ` +
          `l."thresholdPeriod", l."countAtQualification", l."periodKey", ` +
          `l.status::text AS status, l."payslipId", ` +
          `(l."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
          `e.id AS "employee__id", e."employeeId" AS "employee__employeeId", ` +
          `e."betterAuthUserId" AS "employee__betterAuthUserId", ` +
          `d.name AS "employee__departmentName", ` +
          `o.id AS "order__id", o."displayId" AS "order__displayId", ` +
          `o.total::text AS "order__total", o.subtotal::text AS "order__subtotal", ` +
          `s.name AS "order__statusName", ` +
          `t."fromStatus" AS "transition__fromStatus", t."toStatus" AS "transition__toStatus", ` +
          `t."actorUserId" AS "transition__actorUserId", ` +
          `(t."occurredAt" AT TIME ZONE 'UTC') AS "transition__occurredAt", ` +
          `t."isFirstForStatus" AS "transition__isFirstForStatus" ` +
          `FROM "CommissionLedgerV2" l ` +
          `LEFT JOIN "Employee" e ON e.id = l."employeeId" AND e.tenant_id = $1 ` +
          `LEFT JOIN "Department" d ON d.id = e."departmentId" AND d.tenant_id = $1 ` +
          `LEFT JOIN "Order" o ON o.id = l."orderId" AND o.tenant_id = $1 ` +
          `LEFT JOIN "OrderStatus" s ON s.id = o."statusId" AND s.tenant_id = $1 ` +
          `LEFT JOIN "OrderStatusTransition" t ON t.id = l."transitionId" AND t.tenant_id = $1 ` +
          `WHERE l.tenant_id = $1 AND l.id = $2 LIMIT 1`,
        [tenantId, ledgerId],
      );
      if (rows.length === 0) return null;
      const r = rows[0];
      const reversalRows = await tx.query(
        `SELECT id, amount::text AS amount, reason, ` +
          `"refundedAmount"::text AS "refundedAmount", ` +
          `("reversedAt" AT TIME ZONE 'UTC') AS "reversedAt" ` +
          `FROM "CommissionReversalV2" WHERE tenant_id = $1 AND "ledgerId" = $2 ` +
          `ORDER BY id ASC`,
        [tenantId, ledgerId],
      );
      const ruleRows = await tx.query(
        `SELECT id, name, amount::text AS amount, "amountType"::text AS "amountType", "isActive" ` +
          `FROM "CommissionRuleV2" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, r.ruleId],
      );
      const displays = await this.displays(tx, tenantId, [
        r.employee__betterAuthUserId as string,
      ]);
      const row = {
        id: r.id,
        ruleId: r.ruleId,
        purpose: r.purpose,
        qualifiedAt: date(r.qualifiedAt),
        amountType: r.amountType,
        ruleAmount: dec(r.ruleAmount),
        valueBasis: r.valueBasis,
        sourceAmount: dec(r.sourceAmount),
        amount: dec(r.amount),
        capApplied: r.capApplied,
        minimumCount: r.minimumCount,
        thresholdPeriod: r.thresholdPeriod,
        countAtQualification: r.countAtQualification,
        periodKey: r.periodKey as string | null,
        status: r.status,
        payslipId: r.payslipId,
        createdAt: date(r.createdAt),
        employee: {
          id: r.employee__id,
          employeeId: r.employee__employeeId,
          betterAuthUserId: r.employee__betterAuthUserId,
          department:
            r.employee__departmentName == null
              ? null
              : { name: r.employee__departmentName },
        },
        order: {
          id: r.order__id,
          displayId: r.order__displayId,
          total: dec(r.order__total),
          subtotal: dec(r.order__subtotal),
          status:
            r.order__statusName == null ? null : { name: r.order__statusName },
        },
        transition: {
          fromStatus: r.transition__fromStatus,
          toStatus: r.transition__toStatus,
          actorUserId: r.transition__actorUserId,
          occurredAt: date(r.transition__occurredAt),
          isFirstForStatus: r.transition__isFirstForStatus,
        },
        reversals: reversalRows.map((v) => ({
          id: v.id,
          amount: dec(v.amount),
          reason: v.reason,
          refundedAmount: dec(v.refundedAmount),
          reversedAt: date(v.reversedAt),
        })),
      };
      const rule = ruleRows.length
        ? { ...ruleRows[0], amount: dec(ruleRows[0].amount) }
        : null;
      return { row, rule, displays };
    });
  }

  async drilldownRaw(
    tenantId: string,
    filter: LedgerFilter & { purpose?: string },
    page: number,
    perPage: number,
  ) {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      let where = ledgerWhere('l', filter, params);
      if (filter.purpose) {
        params.push(filter.purpose);
        where += ` AND l.purpose = $${params.length}`;
      }
      const pageParams = [...params, perPage, (page - 1) * perPage];
      const rows = await tx.query(
        `SELECT l.id, l."orderId", l.purpose, l.amount::text AS amount, ` +
          `(l."qualifiedAt" AT TIME ZONE 'UTC') AS "qualifiedAt", ` +
          `l.status::text AS status, o."displayId" AS "order__displayId", ` +
          `o.total::text AS "order__total", s.name AS "order__statusName" ` +
          `FROM "CommissionLedgerV2" l ` +
          `LEFT JOIN "Order" o ON o.id = l."orderId" AND o.tenant_id = $1 ` +
          `LEFT JOIN "OrderStatus" s ON s.id = o."statusId" AND s.tenant_id = $1 ` +
          `WHERE ${where} ORDER BY l."qualifiedAt" DESC, l.id ASC ` +
          `LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
        pageParams,
      );
      const agg = await tx.query(
        `SELECT count(*)::text AS total, sum(l.amount)::text AS amount ` +
          `FROM "CommissionLedgerV2" l WHERE ${where}`,
        params,
      );
      return {
        rows: rows.map((r) => ({
          id: r.id,
          orderId: r.orderId,
          purpose: r.purpose,
          amount: dec(r.amount),
          qualifiedAt: date(r.qualifiedAt),
          status: r.status,
          order: {
            displayId: r.order__displayId,
            total: dec(r.order__total),
            status:
              r.order__statusName == null
                ? null
                : { name: r.order__statusName },
          },
        })),
        total: Number(agg[0]?.total ?? 0),
        sumAmount: dec(agg[0]?.amount),
      };
    });
  }

  async trendRows(
    tenantId: string,
    employeeId: string | undefined,
    from: Date,
    to: Date,
  ) {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId, wall(from), wall(to)];
      let emp = '';
      if (employeeId) {
        params.push(employeeId);
        emp = ` AND "employeeId" = $${params.length}`;
      }
      const rows = await tx.query(
        `SELECT amount::text AS amount, ` +
          `("qualifiedAt" AT TIME ZONE 'UTC') AS "qualifiedAt", "periodKey" ` +
          `FROM "CommissionLedgerV2" WHERE tenant_id = $1${emp} ` +
          `AND "qualifiedAt" >= $2::timestamp AND "qualifiedAt" <= $3::timestamp ` +
          `ORDER BY id ASC`,
        params,
      );
      return rows.map((r) => ({
        amount: dec(r.amount),
        qualifiedAt: date(r.qualifiedAt),
        periodKey: r.periodKey as string | null,
      }));
    });
  }

  async listLegacyRules(
    tenantId: string,
    filter: { employeeId?: string; isActive?: boolean },
  ) {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      const conds = ['r.tenant_id = $1'];
      if (filter.employeeId) {
        params.push(filter.employeeId);
        conds.push(`r."employeeId" = $${params.length}`);
      }
      if (filter.isActive !== undefined) {
        params.push(filter.isActive);
        conds.push(`r."isActive" = $${params.length}`);
      }
      const rows = await tx.query(
        `SELECT r.tenant_id AS "tenantId", r.id, r."employeeId", r."triggerStatusId", ` +
          `r."amountType"::text AS "amountType", r.amount::text AS amount, ` +
          `r."valueBasis", r."minOrderAmount"::text AS "minOrderAmount", ` +
          `r."capPerOrder"::text AS "capPerOrder", r."isActive", r."createdById", ` +
          `(r."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
          `(r."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", ` +
          `e.id AS "employee__id", e."employeeId" AS "employee__employeeId", ` +
          `s.tenant_id AS "triggerStatus__tenantId", s.id AS "triggerStatus__id", ` +
          `s.name AS "triggerStatus__name", s.color AS "triggerStatus__color", ` +
          `s."nextStatuses" AS "triggerStatus__nextStatuses", ` +
          `s."isInitial" AS "triggerStatus__isInitial", s."isFinal" AS "triggerStatus__isFinal", ` +
          `s."sortOrder" AS "triggerStatus__sortOrder", ` +
          `(s."createdAt" AT TIME ZONE 'UTC') AS "triggerStatus__createdAt" ` +
          `FROM "CommissionRule" r ` +
          `LEFT JOIN "Employee" e ON e.id = r."employeeId" AND e.tenant_id = $1 ` +
          `LEFT JOIN "OrderStatus" s ON s.id = r."triggerStatusId" AND s.tenant_id = $1 ` +
          `WHERE ${conds.join(' AND ')} ORDER BY r."createdAt" DESC, r.id ASC`,
        params,
      );
      return rows.map((r) => {
        const out: Row = {};
        const emp: Row = {};
        const trig: Row = {};
        for (const [k, v] of Object.entries(r)) {
          if (k.startsWith('employee__')) emp[k.slice(10)] = v;
          else if (k.startsWith('triggerStatus__')) trig[k.slice(15)] = v;
          else out[k] = v;
        }
        out.amount = dec(out.amount);
        out.minOrderAmount = dec(out.minOrderAmount);
        out.capPerOrder = dec(out.capPerOrder);
        out.createdAt = date(out.createdAt);
        out.updatedAt = date(out.updatedAt);
        trig.createdAt = date(trig.createdAt);
        out.employee = emp.id == null ? null : emp;
        out.triggerStatus = trig.id == null ? null : trig;
        return out;
      });
    });
  }

  async listEarningsRaw(
    tenantId: string,
    filter: { employeeId?: string; reversed?: string; inPayroll?: string },
    page: number,
    perPage: number,
  ) {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      const conds = ['e.tenant_id = $1'];
      if (filter.employeeId) {
        params.push(filter.employeeId);
        conds.push(`e."employeeId" = $${params.length}`);
      }
      if (filter.inPayroll === 'true') conds.push('e."payslipId" IS NOT NULL');
      if (filter.inPayroll === 'false') conds.push('e."payslipId" IS NULL');
      if (filter.reversed === 'true') {
        conds.push(
          `EXISTS (SELECT 1 FROM "CommissionReversal" rv WHERE rv.tenant_id = $1 ` +
            `AND rv."commissionEarningId" = e.id)`,
        );
      }
      if (filter.reversed === 'false') {
        conds.push(
          `NOT EXISTS (SELECT 1 FROM "CommissionReversal" rv WHERE rv.tenant_id = $1 ` +
            `AND rv."commissionEarningId" = e.id)`,
        );
      }
      const where = conds.join(' AND ');
      const pageParams = [...params, perPage, (page - 1) * perPage];
      const rows = await tx.query(
        `SELECT e.tenant_id AS "tenantId", e.id, e."employeeId", e."ruleId", e."orderId", ` +
          `e.amount::text AS amount, e.status::text AS status, e."payslipId", ` +
          `(e."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
          `emp.id AS "employee__id", emp."employeeId" AS "employee__employeeId", ` +
          `o.id AS "order__id", o."displayId" AS "order__displayId", o.total::text AS "order__total" ` +
          `FROM "CommissionEarning" e ` +
          `LEFT JOIN "Employee" emp ON emp.id = e."employeeId" AND emp.tenant_id = $1 ` +
          `LEFT JOIN "Order" o ON o.id = e."orderId" AND o.tenant_id = $1 ` +
          `WHERE ${where} ORDER BY e."createdAt" DESC, e.id ASC ` +
          `LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
        pageParams,
      );
      const agg = await tx.query(
        `SELECT count(*)::text AS total, sum(e.amount)::text AS amount, ` +
          `(SELECT sum(rv.amount)::text FROM "CommissionReversal" rv ` +
          `JOIN "CommissionEarning" e2 ON e2.id = rv."commissionEarningId" ` +
          `AND e2.tenant_id = $1 WHERE rv.tenant_id = $1 AND ${where.replaceAll('e.', 'e2.')}) ` +
          `AS "reversalAmount" ` +
          `FROM "CommissionEarning" e WHERE ${where}`,
        params,
      );
      const ids = rows.map((r) => r.id as string);
      const ruleIds = [...new Set(rows.map((r) => r.ruleId as string))];
      const rules = ruleIds.length
        ? await tx.query(
            `SELECT tenant_id AS "tenantId", id, "employeeId", "triggerStatusId", ` +
              `"amountType"::text AS "amountType", amount::text AS amount, "valueBasis", ` +
              `"minOrderAmount"::text AS "minOrderAmount", "capPerOrder"::text AS "capPerOrder", ` +
              `"isActive", "createdById", ("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
              `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
              `FROM "CommissionRule" WHERE tenant_id = $1 AND id = ANY($2::text[])`,
            [tenantId, ruleIds],
          )
        : [];
      const reversals = ids.length
        ? await tx.query(
            `SELECT id, "commissionEarningId", amount::text AS amount, reason, ` +
              `("reversedAt" AT TIME ZONE 'UTC') AS "reversedAt", "reversedById" ` +
              `FROM "CommissionReversal" WHERE tenant_id = $1 ` +
              `AND "commissionEarningId" = ANY($2::text[]) ORDER BY id ASC`,
            [tenantId, ids],
          )
        : [];
      const ruleBy = new Map(
        rules.map((r) => [
          r.id,
          {
            ...r,
            amount: dec(r.amount),
            minOrderAmount: dec(r.minOrderAmount),
            capPerOrder: dec(r.capPerOrder),
            createdAt: date(r.createdAt),
            updatedAt: date(r.updatedAt),
          },
        ]),
      );
      const revBy = new Map<string, Row[]>();
      for (const v of reversals) {
        const { commissionEarningId, ...rest } = v;
        const list = revBy.get(commissionEarningId as string) ?? [];
        list.push({
          ...rest,
          amount: dec(rest.amount),
          reversedAt: date(rest.reversedAt),
        });
        revBy.set(commissionEarningId as string, list);
      }
      const data = rows.map((r) => {
        const out: Row = {};
        const emp: Row = {};
        const ord: Row = {};
        for (const [k, v] of Object.entries(r)) {
          if (k.startsWith('employee__')) emp[k.slice(10)] = v;
          else if (k.startsWith('order__')) ord[k.slice(7)] = v;
          else out[k] = v;
        }
        out.amount = dec(out.amount);
        out.createdAt = date(out.createdAt);
        ord.total = dec(ord.total);
        out.employee = emp.id == null ? null : emp;
        out.rule = ruleBy.get(out.ruleId as string) ?? null;
        out.order = ord.id == null ? null : ord;
        out.reversals = revBy.get(out.id as string) ?? [];
        return out;
      });
      return {
        data,
        total: Number(agg[0]?.total ?? 0),
        totalAmount: dec(agg[0]?.amount),
        reversalAmount: dec(agg[0]?.reversalAmount),
      };
    });
  }

  // ── Writes (packet20f, 'commissions.writes', flag OFF) ──────
  // Rule CONFIG only (legacy CommissionRule + V2 rule
  // create/update/setActive/endNow): rate/min/cap are config
  // values, no ledger/earning/reversal/counter row is written
  // and no payout posts. PINNED Prisma: engine accrual +
  // threshold counters, reversal create, earning createMany,
  // legacy deleteRule (FK-cascades CommissionEarning money
  // rows). Each method is ONE read-write withTenant tx folding
  // guard/validate reads + write + decorate read; guard errors
  // are the services' exact Nest exceptions/messages; 23505 ->
  // the services' exact Conflict messages, 23503 -> coded
  // P2003. Parity quirks preserved: V2 create drops
  // createdById (toCreateData never sets it), V2 update ignores
  // employeeId/createdById, and update validation overlap-checks
  // without excluding self (active-rule update conflicts on
  // both paths — pre-existing Prisma-path behaviour).

  /**
   * Packet66-G shadow probe (OFF): deleteRule guard
   * read leg only — id existence, NO lock, NO delete.
   * The delete + FK cascade are never dual-executed.
   */
  async findLegacyRuleId(
    tenantId: string,
    id: string,
  ): Promise<{ id: string } | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id FROM "CommissionRule" ` +
          `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, id],
      );
      return rows[0] ? { id: rows[0].id as string } : null;
    });
  }

  /** deleteRule leg (packet28): guard + delete, one tx. */
  async deleteLegacyRule(tenantId: string, id: string) {
    return this.write(tenantId, async (tx) => {
      const existing = await tx.query(
        `SELECT id FROM "CommissionRule" ` +
          `WHERE tenant_id = $1 AND id = $2 LIMIT 1 FOR UPDATE`,
        [tenantId, id],
      );
      if (!existing[0])
        throw new NotFoundException('Commission rule not found');
      const deleted = await tx.query(
        `DELETE FROM "CommissionRule" ` +
          `WHERE tenant_id = $1 AND id = $2 RETURNING id`,
        [tenantId, id],
      );
      if (!deleted[0]) throw new NotFoundException('Commission rule not found');
      return { success: true, id };
    });
  }

  private write<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn as never, WRITE_OPTIONS);
  }

  private async legacyRuleRow(tx: Tx, tenantId: string, id: string) {
    const rows = await tx.query(
      `SELECT tenant_id AS "tenantId", id, "employeeId", "triggerStatusId", ` +
        `"amountType"::text AS "amountType", amount::text AS amount, ` +
        `"valueBasis", "minOrderAmount"::text AS "minOrderAmount", ` +
        `"capPerOrder"::text AS "capPerOrder", "isActive", "createdById", ` +
        `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
        `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
        `FROM "CommissionRule" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
      [tenantId, id],
    );
    if (!rows[0]) return null;
    const r = rows[0];
    return {
      ...r,
      amount: dec(r.amount),
      minOrderAmount: dec(r.minOrderAmount),
      capPerOrder: dec(r.capPerOrder),
      createdAt: date(r.createdAt),
      updatedAt: date(r.updatedAt),
    };
  }

  private async assertEmployee(tx: Tx, tenantId: string, employeeId: string) {
    const rows = await tx.query(
      `SELECT id FROM "Employee" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
      [tenantId, employeeId],
    );
    if (!rows[0]) throw new NotFoundException('Employee not found');
  }

  async createLegacyRule(
    tenantId: string,
    dto: LegacyRuleInput,
    actorId?: string,
  ) {
    return this.write(tenantId, async (tx) => {
      await this.assertEmployee(tx, tenantId, dto.employeeId);
      if (dto.triggerStatusId) {
        const st = await tx.query(
          `SELECT id FROM "OrderStatus" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, dto.triggerStatusId],
        );
        if (!st[0]) throw new NotFoundException('Trigger status not found');
      }
      const id = randomUUID();
      try {
        await tx.query(
          `INSERT INTO "CommissionRule" (tenant_id, id, "employeeId", ` +
            `"triggerStatusId", "amountType", amount, "valueBasis", ` +
            `"minOrderAmount", "capPerOrder", "isActive", "createdById", ` +
            `"createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5::"CommissionAmountType", ` +
            `$6::numeric, $7, $8::numeric, $9::numeric, $10, $11, ` +
            `(now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))`,
          [
            tenantId,
            id,
            dto.employeeId,
            dto.triggerStatusId ?? null,
            dto.amountType,
            String(dto.amount),
            dto.valueBasis ?? 'order_total',
            dto.minOrderAmount == null ? null : String(dto.minOrderAmount),
            dto.capPerOrder == null ? null : String(dto.capPerOrder),
            dto.isActive ?? true,
            actorId ?? null,
          ],
        );
      } catch (err) {
        throw pgAsPrisma(err);
      }
      return this.legacyRuleRow(tx, tenantId, id);
    });
  }

  async updateLegacyRule(
    tenantId: string,
    id: string,
    dto: Partial<LegacyRuleInput>,
  ) {
    return this.write(tenantId, async (tx) => {
      const existing = await this.legacyRuleRow(tx, tenantId, id);
      if (!existing) throw new NotFoundException('Commission rule not found');
      if (dto.triggerStatusId) {
        const st = await tx.query(
          `SELECT id FROM "OrderStatus" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, dto.triggerStatusId],
        );
        if (!st[0]) throw new NotFoundException('Trigger status not found');
      }
      if (dto.employeeId)
        await this.assertEmployee(tx, tenantId, dto.employeeId);
      const sets: string[] = [];
      const params: unknown[] = [tenantId, id];
      const set = (col: string, value: unknown, cast = '') => {
        params.push(value);
        sets.push(`"${col}" = $${params.length}${cast}`);
      };
      if (dto.employeeId !== undefined) set('employeeId', dto.employeeId);
      if (dto.triggerStatusId !== undefined)
        set('triggerStatusId', dto.triggerStatusId);
      if (dto.amountType !== undefined)
        set('amountType', dto.amountType, '::"CommissionAmountType"');
      if (dto.amount !== undefined)
        set('amount', String(dto.amount), '::numeric');
      if (dto.valueBasis !== undefined) set('valueBasis', dto.valueBasis);
      if (dto.minOrderAmount !== undefined)
        set(
          'minOrderAmount',
          dto.minOrderAmount == null ? null : String(dto.minOrderAmount),
          '::numeric',
        );
      if (dto.capPerOrder !== undefined)
        set(
          'capPerOrder',
          dto.capPerOrder == null ? null : String(dto.capPerOrder),
          '::numeric',
        );
      if (dto.isActive !== undefined) set('isActive', dto.isActive);
      sets.push(`"updatedAt" = (now() AT TIME ZONE 'UTC')`);
      try {
        await tx.query(
          `UPDATE "CommissionRule" SET ${sets.join(', ')} ` +
            `WHERE tenant_id = $1 AND id = $2`,
          params,
        );
      } catch (err) {
        throw pgAsPrisma(err);
      }
      return this.legacyRuleRow(tx, tenantId, id);
    });
  }

  async setLegacyRuleActive(tenantId: string, id: string, isActive: boolean) {
    return this.write(tenantId, async (tx) => {
      const existing = await this.legacyRuleRow(tx, tenantId, id);
      if (!existing) throw new NotFoundException('Commission rule not found');
      await tx.query(
        `UPDATE "CommissionRule" SET "isActive" = $3, ` +
          `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
          `WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id, isActive],
      );
      return this.legacyRuleRow(tx, tenantId, id);
    });
  }

  /** V2 decorate bundle: rule + employee + UserProfile display. */
  private async decorateV2(tx: Tx, tenantId: string, id: string) {
    const rows = await tx.query(
      `SELECT ${RULE_V2_COLS}, e.id AS "employee__id", ` +
        `e."employeeId" AS "employee__employeeId", ` +
        `e."betterAuthUserId" AS "employee__betterAuthUserId", ` +
        `e."profilePictureUrl" AS "employee__profilePictureUrl" ` +
        `FROM "CommissionRuleV2" r ` +
        `LEFT JOIN "Employee" e ON e.id = r."employeeId" AND e.tenant_id = $1 ` +
        `WHERE r.tenant_id = $1 AND r.id = $2 LIMIT 1`,
      [tenantId, id],
    );
    if (!rows[0]) throw new NotFoundException('Commission rule not found');
    const r = rows[0];
    const {
      employee__id,
      employee__employeeId,
      employee__betterAuthUserId,
      employee__profilePictureUrl,
      ...rest
    } = r;
    const employee =
      employee__id == null
        ? null
        : {
            id: employee__id,
            employeeId: employee__employeeId,
            betterAuthUserId: employee__betterAuthUserId,
            profilePictureUrl: employee__profilePictureUrl,
          };
    let display: ProfileDisplay | null = null;
    if (employee?.betterAuthUserId) {
      const prof = await tx.query(
        `SELECT "betterAuthUserId", "firstName", "lastName", email ` +
          `FROM "User" WHERE tenant_id = $1 AND "betterAuthUserId" = $2 LIMIT 1`,
        [tenantId, employee.betterAuthUserId],
      );
      if (prof[0]) {
        display = {
          centralUserId: prof[0].betterAuthUserId as string,
          name: `${prof[0].firstName ?? ''} ${prof[0].lastName ?? ''}`.trim(),
          email: (prof[0].email as string) ?? '',
        };
      }
    }
    return { rule: mapRuleV2(rest), employee, display };
  }

  private async assertNoOverlapV2(
    tx: Tx,
    tenantId: string,
    employeeId: string,
    purpose: string,
    excludeRuleId: string | undefined,
    from: Date | null,
    to: Date | null,
    isActive = true,
  ) {
    if (!isActive) return;
    const params: unknown[] = [tenantId, employeeId, purpose];
    let exclude = '';
    if (excludeRuleId) {
      params.push(excludeRuleId);
      exclude = ` AND id <> $${params.length}`;
    }
    const rows = await tx.query(
      `SELECT id, ("effectiveFrom" AT TIME ZONE 'UTC') AS "effectiveFrom", ` +
        `("effectiveTo" AT TIME ZONE 'UTC') AS "effectiveTo" ` +
        `FROM "CommissionRuleV2" WHERE tenant_id = $1 AND "employeeId" = $2 ` +
        `AND purpose = $3 AND "isActive" = true${exclude}`,
      params,
    );
    const clash = rows.find((e) =>
      validityWindowsOverlap(
        { effectiveFrom: from, effectiveTo: to },
        {
          effectiveFrom: date(e.effectiveFrom),
          effectiveTo: date(e.effectiveTo),
        },
      ),
    );
    if (clash) {
      throw new ConflictException(
        'This employee already has an active commission rule for that action. Edit or deactivate the existing rule instead of adding a second one.',
      );
    }
  }

  /** CommissionRulesService.validate twin, DB reads in-tx. */
  private async validateV2(tx: Tx, tenantId: string, dto: RuleV2Input) {
    if (!dto.employeeId) throw new BadRequestException('Employee is required');
    await this.assertEmployee(tx, tenantId, dto.employeeId);
    if (!COMMISSIONABLE_PURPOSES.includes(dto.purpose as never)) {
      throw new BadRequestException(
        `Commission action must be one of: ${COMMISSIONABLE_PURPOSES.join(', ')}`,
      );
    }
    const status = await tx.query(
      `SELECT id FROM "OrderStatus" WHERE tenant_id = $1 AND name = $2 LIMIT 1`,
      [tenantId, dto.purpose],
    );
    if (!status[0]) {
      throw new BadRequestException(
        `'${dto.purpose}' is not an order status in this installation.`,
      );
    }
    if (!Number.isFinite(dto.amount) || dto.amount <= 0) {
      throw new BadRequestException(
        'Commission amount must be greater than zero',
      );
    }
    if (dto.amountType === 'percent' && dto.amount > 100) {
      throw new BadRequestException('Percentage cannot exceed 100');
    }
    const basis = dto.valueBasis ?? 'order_total';
    if (!['order_total', 'subtotal'].includes(basis)) {
      throw new BadRequestException(
        `Value basis must be one of: order_total, subtotal`,
      );
    }
    const min = dto.minimumCount ?? null;
    const period = dto.thresholdPeriod ?? null;
    if (min !== null && period === null) {
      throw new BadRequestException('A minimum count requires a period');
    }
    if (min === null && period !== null) {
      throw new BadRequestException('A period requires a minimum count');
    }
    if (min !== null && (!Number.isInteger(min) || min <= 0)) {
      throw new BadRequestException(
        'Minimum count must be a positive whole number',
      );
    }
    if (
      period !== null &&
      !['daily', 'weekly', 'monthly', 'yearly'].includes(period)
    ) {
      throw new BadRequestException(
        `Period must be one of: daily, weekly, monthly, yearly`,
      );
    }
    for (const [label, value] of [
      ['Minimum order amount', dto.minOrderAmount],
      ['Cap per order', dto.capPerOrder],
    ] as const) {
      if (
        value !== null &&
        value !== undefined &&
        (!Number.isFinite(value) || value < 0)
      ) {
        throw new BadRequestException(`${label} cannot be negative`);
      }
    }
    const fromDate = normalizeEffectiveFrom(dto.effectiveFrom ?? null);
    const toDate = normalizeEffectiveTo(dto.effectiveTo ?? null);
    if (fromDate && toDate && toDate < fromDate) {
      throw new BadRequestException('End date cannot be before the start date');
    }
    await this.assertNoOverlapV2(
      tx,
      tenantId,
      dto.employeeId,
      dto.purpose,
      undefined,
      fromDate,
      toDate,
      dto.isActive !== false,
    );
  }

  async createRuleV2(tenantId: string, dto: RuleV2Input) {
    return this.write(tenantId, async (tx) => {
      await this.validateV2(tx, tenantId, dto);
      const id = randomUUID();
      const from = normalizeEffectiveFrom(dto.effectiveFrom ?? null);
      const to = normalizeEffectiveTo(dto.effectiveTo ?? null);
      try {
        await tx.query(
          `INSERT INTO "CommissionRuleV2" (tenant_id, id, "employeeId", name, ` +
            `purpose, "amountType", amount, "valueBasis", "minOrderAmount", ` +
            `"capPerOrder", "minimumCount", "thresholdPeriod", "effectiveFrom", ` +
            `"effectiveTo", "isActive", "createdById", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6::"CommissionAmountType", $7::numeric, ` +
            `$8, $9::numeric, $10::numeric, $11, $12, $13::timestamp, ` +
            `$14::timestamp, $15, NULL, (now() AT TIME ZONE 'UTC'), ` +
            `(now() AT TIME ZONE 'UTC'))`,
          [
            tenantId,
            id,
            dto.employeeId,
            dto.name ?? null,
            dto.purpose,
            dto.amountType,
            String(dto.amount),
            dto.valueBasis ?? 'order_total',
            dto.minOrderAmount == null ? null : String(dto.minOrderAmount),
            dto.capPerOrder == null ? null : String(dto.capPerOrder),
            dto.minimumCount ?? null,
            dto.thresholdPeriod ?? null,
            from ? wall(from) : null,
            to ? wall(to) : null,
            dto.isActive !== false,
          ],
        );
      } catch (err) {
        if ((err as { code?: string })?.code === '23505') {
          throw new ConflictException(
            'An active rule for this employee and action already exists. Deactivate it or give the new rule a different validity window.',
          );
        }
        throw pgAsPrisma(err);
      }
      return this.decorateV2(tx, tenantId, id);
    });
  }

  async updateRuleV2(tenantId: string, id: string, dto: Partial<RuleV2Input>) {
    return this.write(tenantId, async (tx) => {
      const existingRows = await tx.query(
        `SELECT ${RULE_V2_COLS} FROM "CommissionRuleV2" r ` +
          `WHERE r.tenant_id = $1 AND r.id = $2 LIMIT 1`,
        [tenantId, id],
      );
      if (!existingRows[0])
        throw new NotFoundException('Commission rule not found');
      const existing = mapRuleV2(existingRows[0]) as any;
      const merged: RuleV2Input = {
        employeeId: dto.employeeId ?? existing.employeeId,
        purpose: dto.purpose ?? existing.purpose,
        amountType: (dto.amountType ?? existing.amountType) as
          'fixed' | 'percent',
        amount: dto.amount ?? Number(existing.amount),
        valueBasis: dto.valueBasis ?? existing.valueBasis,
        minOrderAmount:
          dto.minOrderAmount !== undefined
            ? dto.minOrderAmount
            : existing.minOrderAmount !== null
              ? Number(existing.minOrderAmount)
              : null,
        capPerOrder:
          dto.capPerOrder !== undefined
            ? dto.capPerOrder
            : existing.capPerOrder !== null
              ? Number(existing.capPerOrder)
              : null,
        minimumCount:
          dto.minimumCount !== undefined
            ? dto.minimumCount
            : existing.minimumCount,
        thresholdPeriod:
          dto.thresholdPeriod !== undefined
            ? dto.thresholdPeriod
            : existing.thresholdPeriod,
        effectiveFrom:
          dto.effectiveFrom !== undefined
            ? dto.effectiveFrom
            : existing.effectiveFrom,
        effectiveTo:
          dto.effectiveTo !== undefined
            ? dto.effectiveTo
            : existing.effectiveTo,
      };
      await this.validateV2(tx, tenantId, merged);
      const sets: string[] = [];
      const params: unknown[] = [tenantId, id];
      const set = (col: string, value: unknown, cast = '') => {
        params.push(value);
        sets.push(`"${col}" = $${params.length}${cast}`);
      };
      if (dto.name !== undefined) set('name', dto.name);
      if (dto.purpose !== undefined) set('purpose', dto.purpose);
      if (dto.amountType !== undefined)
        set('amountType', dto.amountType, '::"CommissionAmountType"');
      if (dto.amount !== undefined)
        set('amount', String(dto.amount), '::numeric');
      if (dto.valueBasis !== undefined) set('valueBasis', dto.valueBasis);
      if (dto.minOrderAmount !== undefined)
        set(
          'minOrderAmount',
          dto.minOrderAmount == null ? null : String(dto.minOrderAmount),
          '::numeric',
        );
      if (dto.capPerOrder !== undefined)
        set(
          'capPerOrder',
          dto.capPerOrder == null ? null : String(dto.capPerOrder),
          '::numeric',
        );
      if (dto.minimumCount !== undefined) set('minimumCount', dto.minimumCount);
      if (dto.thresholdPeriod !== undefined)
        set('thresholdPeriod', dto.thresholdPeriod);
      if (dto.effectiveFrom !== undefined) {
        const d = normalizeEffectiveFrom(dto.effectiveFrom);
        set('effectiveFrom', d ? wall(d) : null, '::timestamp');
      }
      if (dto.effectiveTo !== undefined) {
        const d = normalizeEffectiveTo(dto.effectiveTo);
        set('effectiveTo', d ? wall(d) : null, '::timestamp');
      }
      if (dto.isActive !== undefined) set('isActive', dto.isActive);
      sets.push(`"updatedAt" = (now() AT TIME ZONE 'UTC')`);
      try {
        await tx.query(
          `UPDATE "CommissionRuleV2" SET ${sets.join(', ')} ` +
            `WHERE tenant_id = $1 AND id = $2`,
          params,
        );
      } catch (err) {
        if ((err as { code?: string })?.code === '23505') {
          throw new ConflictException(
            'Another active rule for this employee and action already covers part of that period.',
          );
        }
        throw pgAsPrisma(err);
      }
      return this.decorateV2(tx, tenantId, id);
    });
  }

  async setRuleV2Active(tenantId: string, id: string, isActive: boolean) {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${RULE_V2_COLS} FROM "CommissionRuleV2" r ` +
          `WHERE r.tenant_id = $1 AND r.id = $2 LIMIT 1`,
        [tenantId, id],
      );
      if (!rows[0]) throw new NotFoundException('Commission rule not found');
      const rule = mapRuleV2(rows[0]) as any;
      if (isActive) {
        await this.assertNoOverlapV2(
          tx,
          tenantId,
          rule.employeeId,
          rule.purpose,
          id,
          rule.effectiveFrom,
          rule.effectiveTo,
        );
      }
      await tx.query(
        `UPDATE "CommissionRuleV2" SET "isActive" = $3, ` +
          `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
          `WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id, isActive],
      );
      return this.decorateV2(tx, tenantId, id);
    });
  }

  async endRuleV2Now(tenantId: string, id: string) {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ("effectiveTo" AT TIME ZONE 'UTC') AS "effectiveTo" ` +
          `FROM "CommissionRuleV2" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, id],
      );
      if (!rows[0]) throw new NotFoundException('Commission rule not found');
      if (rows[0].effectiveTo !== null)
        return this.decorateV2(tx, tenantId, id);
      const end = normalizeEffectiveTo(toDhakaDateString(new Date()));
      await tx.query(
        `UPDATE "CommissionRuleV2" SET "effectiveTo" = $3::timestamp, ` +
          `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
          `WHERE tenant_id = $1 AND id = $2 AND "effectiveTo" IS NULL`,
        [tenantId, id, end ? wall(end) : null],
      );
      return this.decorateV2(tx, tenantId, id);
    });
  }
}

/**
 * Dual-path selection shared by the commissions read services:
 * 'commissions.reads' via DRIZZLE_CLOSURES /
 * DRIZZLE_CLOSURE_COMMISSIONS_READS (+ cohort), gated by
 * DRIZZLE_DATABASE_ENABLED. Anything else is Prisma; enabled but
 * unwired throws rather than silently serving Prisma.
 */
export function commissionsDrizzleRead(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: CommissionsDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled('commissions.reads', tenantId)) {
    return null;
  }
  if (!database) {
    throw new Error(
      'Closure "commissions.reads" is enabled but ' +
        'DatabaseService is not wired into CommissionsModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return {
    repository: new CommissionsDrizzleRepository(database),
    tenantId: requireTenantId(),
  };
}

/**
 * packet20f write selection: 'commissions.writes' (flag OFF;
 * registry entry + DRIZZLE_CLOSURE_COMMISSIONS_WRITES(+_TENANTS)
 * env companions are the coordinator's lines — until registered,
 * production warns + fails to Prisma, dev/test throw on the
 * unknown key). Enabled but unwired throws, never silent Prisma.
 */
export function commissionsDrizzleWrite(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: CommissionsDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled('commissions.writes' as ClosureKey, tenantId)) {
    return null;
  }
  if (!database) {
    throw new Error(
      'Closure "commissions.writes" is enabled but ' +
        'DatabaseService is not wired into CommissionsModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return {
    repository: new CommissionsDrizzleRepository(database),
    tenantId: requireTenantId(),
  };
}

/** Packet28 selection: 'commissions.delete-rule' (flag OFF). */
export function commissionsDrizzleDeleteRule(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: CommissionsDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (
    !flags.isClosureEnabled('commissions.delete-rule' as ClosureKey, tenantId)
  )
    return null;
  if (!database) {
    throw new Error(
      'Closure "commissions.delete-rule" is enabled but ' +
        'DatabaseService is not wired into CommissionsModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return {
    repository: new CommissionsDrizzleRepository(database),
    tenantId: requireTenantId(),
  };
}
