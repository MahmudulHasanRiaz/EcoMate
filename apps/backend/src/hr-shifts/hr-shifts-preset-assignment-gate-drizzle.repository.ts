import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet56-B backend residue — 'hr-shifts.preset-assignment-gate'
 * (flag OFF, fail-to-Prisma): the preset existence/active gate
 * in ShiftService.setRotationDay, left pinned Prisma when
 * 'hr-shifts.employee-existence' (packet55-B) converted
 * ensureEmployee. One delegate site:
 * shiftPreset.findFirst({ where: { id: shiftPresetId } }),
 * called standalone after ensureEmployee and before (never
 * inside) the Prisma $transaction that closes/opens the
 * assignment and writes employment history, so no transaction
 * is split across pools. The NotFoundException('Shift preset
 * not found') and BadRequestException('That shift preset is
 * retired and cannot be assigned') throws stay single-sourced
 * in the service and run unchanged on both paths; every leg
 * the gate protects (assignment close/open, employment
 * history) stays pinned Prisma / 'hr-shifts.writes' exactly
 * as before.
 *
 * Exact narrowing parity: of the full Prisma row the service
 * consumes only `isActive` (the gate) and `name` (the history
 * newValue), so the SQL selects only those two columns —
 * the same narrowing the 'hr-shifts.writes' setRotationDay
 * leg already uses. `id` is the ShiftPreset PK and the
 * explicit tenant_id = $1 predicate + withTenant RLS scope it
 * to the caller's tenant exactly as the Prisma leg's
 * RLS-only scoping did; a missing or other-tenant row maps
 * to null and the service throws the identical 404 on both
 * paths. Pinned divergence: the SQL leg returns the narrowed
 * { name, isActive } shape instead of the full Prisma row —
 * internal only, never returned to a caller; both consumed
 * fields are byte-identical.
 *
 * REFUSED / still pinned Prisma: the preset existence/active
 * read inside bulkSetRotation's Prisma $transaction (moving
 * it would split that transaction across pools; its error
 * contract also differs — one combined BadRequest), and
 * every assignment/history leg.
 *
 * Context rule (hr-shifts.employee-existence pattern):
 * engage only with an ALS tenant context — the Prisma leg
 * predicates id only and relies on RLS. Context-less
 * callers stay Prisma, pinned. Enabled-but-unwired throws
 * before any gate decision is made from a fallback read.
 *
 * SQL-first: parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 predicate + withTenant RLS, one shared
 * pool, read-only tx. Registry entry
 * 'hr-shifts.preset-assignment-gate' + env companions
 * (DRIZZLE_CLOSURE_HR_SHIFTS_PRESET_ASSIGNMENT_GATE
 * (+_TENANTS), OFF) are coordinator-owned at packet56
 * integration; the ClosureKey cast goes away then.
 *
 * Golden: src/hr-shifts/__tests__/
 * packet56b-preset-assignment-gate.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY = 'hr-shifts.preset-assignment-gate';

export function selectHrShiftsPresetAssignmentGate(
  flags: ClosureFlagsService | undefined,
  repository: HrShiftsPresetAssignmentGateDrizzleRepository | undefined,
): {
  repository: HrShiftsPresetAssignmentGateDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "hr-shifts.preset-assignment-gate" is enabled but ' +
        'DatabaseService is not wired into HrShiftsModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class HrShiftsPresetAssignmentGateDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Name + isActive only — the two fields the gate consumes. */
  async findPresetGate(
    tenantId: string,
    id: string,
  ): Promise<{ name: string; isActive: boolean } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT name, "isActive" FROM "ShiftPreset" ` +
            `WHERE tenant_id = $1 AND id = $2 ` +
            `LIMIT 1`,
          [tenantId, id],
        );
        return rows.length === 0
          ? null
          : {
              name: rows[0].name as string,
              isActive: rows[0].isActive as boolean,
            };
      },
      READ_OPTIONS,
    );
  }
}
