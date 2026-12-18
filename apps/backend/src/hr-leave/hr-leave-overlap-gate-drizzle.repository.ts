import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet60-B backend residue — 'hr-leave.overlap-gate'
 * (flag OFF, fail-to-Prisma): HrLeaveService.
 * assertNoOverlap, the G-14 overlap guard left pinned
 * Prisma when 'hr-leave.reads' (packet7),
 * 'hr-leave.writes' (packet17-F) and
 * 'hr-leave.balances-calendar' (packet45-B) converted the
 * list reads, the writes and the balances/calendar reads.
 * One delegate site:
 * leaveRequest.findFirst({ where: { employeeId, status:
 * { in: ['pending', 'approved'] }, startDate: { lte:
 * endDate }, endDate: { gte: startDate }, ...(excludeId
 * ? { id: { not: excludeId } } : {}) }, select: { id } }),
 * called standalone from the Prisma legs of createRequest
 * and approveRequest (decision-time re-check, excluding
 * itself) — in every case before (never inside) the
 * leaveRequest create/update it gates, so no transaction
 * is split across pools (the Prisma leg itself is
 * sequential calls, no $transaction). The
 * ConflictException ('Overlapping leave request already
 * exists for this employee.') throw stays single-sourced
 * in the service and runs unchanged on both paths; every
 * leg it gates (employee/leave-type existence, request
 * create, approve/reject/cancel updates, decision note /
 * approvedBy stamps) stays pinned Prisma /
 * 'hr-leave.writes' exactly as before — no write leg is
 * converted here.
 *
 * Narrowing parity: the Prisma leg already selects only
 * `id` and the caller discards the row — only existence
 * is consumed. The SQL therefore also selects only `id`;
 * no reason, decisionNote, approvedById, days or typeId
 * column is ever read on the Drizzle path. The explicit
 * tenant_id = $1 predicate + withTenant RLS scope it to
 * the caller's tenant exactly as the Prisma leg's
 * RLS-only scoping did; a missing or other-tenant row
 * maps to null and the gate passes identically on both
 * paths. Predicate shape (status::text IN
 * ('pending','approved'), startDate <= end / endDate >=
 * start with ($n::timestamptz AT TIME ZONE 'UTC') binds,
 * optional id <> exclude) is byte-identical to the
 * already-proven assertNoOverlapTx inside the
 * 'hr-leave.writes' repository, so boundary-inclusive
 * overlap semantics match Prisma's lte/gte exactly. No
 * pinned divergence: consumed shape and outcome are
 * byte-identical ({ id } both paths); which overlapping
 * row is returned when several match is unobservable
 * (existence only, no orderBy on either path).
 *
 * REFUSED / still pinned Prisma: the overlap check
 * folded into the 'hr-leave.writes' repository ops (that
 * flag keeps precedence — when it is ON, assertNoOverlap
 * is not reached at all), loadPending, and every
 * employee/leave-type existence and request
 * create/update leg.
 *
 * Context rule (job-postings.department-designation-
 * existence pattern): engage only with an ALS tenant
 * context — the Prisma leg predicates employeeId/status/
 * dates only and relies on RLS. Context-less callers
 * stay Prisma, pinned. Enabled-but-unwired throws before
 * any overlap decision is made from a fallback read.
 *
 * SQL-first: parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 predicate + withTenant RLS, one shared
 * pool, read-only tx. Registry entry
 * 'hr-leave.overlap-gate' + env companions
 * (DRIZZLE_CLOSURE_HR_LEAVE_OVERLAP_GATE (+_TENANTS), OFF
 * on all 4 surfaces).
 *
 * Golden: src/hr-leave/__tests__/
 * packet60b-overlap-gate.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY: ClosureKey = 'hr-leave.overlap-gate';

export function selectHrLeaveOverlapGate(
  flags: ClosureFlagsService | undefined,
  repository: HrLeaveOverlapGateDrizzleRepository | undefined,
): {
  repository: HrLeaveOverlapGateDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "hr-leave.overlap-gate" is enabled but ' +
        'DatabaseService is not wired into HrLeaveModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class HrLeaveOverlapGateDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Id only — existence is the only consumed outcome. */
  async findOverlapId(
    tenantId: string,
    employeeId: string,
    startDate: Date,
    endDate: Date,
    excludeId?: string,
  ): Promise<{ id: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [
          tenantId,
          employeeId,
          endDate.toISOString(),
          startDate.toISOString(),
        ];
        let exclude = '';
        if (excludeId) {
          params.push(excludeId);
          exclude = ` AND r.id <> $${params.length}`;
        }
        const rows = await tx.query(
          `SELECT r.id FROM "LeaveRequest" r ` +
            `WHERE r.tenant_id = $1 AND r."employeeId" = $2 ` +
            `AND r.status::text IN ('pending', 'approved') ` +
            `AND r."startDate" <= ($3::timestamptz AT TIME ZONE 'UTC') ` +
            `AND r."endDate" >= ($4::timestamptz AT TIME ZONE 'UTC')` +
            `${exclude} LIMIT 1`,
          params,
        );
        return rows.length === 0 ? null : { id: rows[0].id as string };
      },
      READ_OPTIONS,
    );
  }
}
