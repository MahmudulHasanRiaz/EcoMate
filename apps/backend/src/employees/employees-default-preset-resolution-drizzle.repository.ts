import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet61-B backend residue —
 * 'employees.default-preset-resolution' (flag OFF,
 * fail-to-Prisma): EmployeesService.
 * resolveDefaultPresetId, the id-only default-preset
 * resolution packets 53-B/54-B left in their REFUSED
 * lists when 'employees.attendance-method-gate' and
 * 'employees.employee-existence' converted the
 * neighbouring gates. Two delegate sites, sequential
 * standalone pre-reads inside create() (only when HR
 * picked no preset), before — never inside — the
 * employee-create transaction it feeds, so no
 * transaction is split across pools:
 * accessPreset.findFirst({ where: { id:
 * DEFAULT_ACCESS_PRESET_ID }, select: { id } }), then on
 * a miss accessPreset.findFirst({ where: { isSystem:
 * true, name: 'Manager' }, select: { id } }). The
 * resolved id (or undefined) is consumed as the hire's
 * accessPresetId FK; every leg around it (central-user
 * check, existing-employee/department/designation/
 * preset/manager existence, attendance-method gate,
 * hire demotion, employee create, salary/bank legs)
 * stays pinned Prisma / its own closure exactly as
 * before — no write leg is converted here, and
 * 'employees.writes' never covered create().
 *
 * Narrowing parity: both Prisma legs already select
 * only `id`, so the SQL also selects only `id` — the
 * permissions array, name and description columns are
 * never read on the Drizzle path (name appears only as
 * a bound predicate, exactly as in the Prisma where).
 * The explicit tenant_id = $1 predicate + withTenant
 * RLS scope both probes to the caller's tenant exactly
 * as the Prisma legs' RLS-only scoping did: the legacy
 * fixed-id row is a shared PK that can belong to only
 * one tenant, so for every other tenant it is invisible
 * and resolution falls through to that tenant's own
 * system "Manager" row (unique per tenant+name), then
 * to undefined — identically on both paths. Both probes
 * run in one read-only withTenant tx (the Prisma leg is
 * two sequential reads; one snapshot can only tighten,
 * never change, the legacy-first precedence). No pinned
 * divergence: consumed shape and outcome are identical
 * (id string | undefined).
 *
 * REFUSED / still pinned Prisma: create/update bodies
 * and every other write-internal read (existing-
 * employee, department/designation/preset/manager
 * existence incl. the preset-permissions escalation
 * read, bank-account legs).
 *
 * Context rule (employee-existence pattern): engage
 * only with an ALS tenant context — the Prisma legs
 * predicate id / isSystem+name only and rely on RLS.
 * Context-less callers stay Prisma, pinned.
 * Enabled-but-unwired throws before any preset decision
 * is made from a fallback read.
 *
 * SQL-first: parameterized pure SQL on tx.query,
 * explicit tenant_id = $1 predicate + withTenant RLS,
 * one shared pool, read-only tx. Registry entry
 * 'employees.default-preset-resolution' packet61; env
 * companions DRIZZLE_CLOSURE_EMPLOYEES_DEFAULT_PRESET_
 * RESOLUTION (+_TENANTS) are the coordinator's
 * integration step (OFF on all 4 surfaces).
 *
 * Golden: src/employees/__tests__/
 * packet61b-default-preset-resolution.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY: ClosureKey = 'employees.default-preset-resolution';

export function selectEmployeesDefaultPresetResolution(
  flags: ClosureFlagsService | undefined,
  repository: EmployeesDefaultPresetResolutionDrizzleRepository | undefined,
): {
  repository: EmployeesDefaultPresetResolutionDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "employees.default-preset-resolution" is enabled but ' +
        'DatabaseService is not wired into EmployeesModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class EmployeesDefaultPresetResolutionDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Id only, mirroring both Prisma select { id: true }
   * shapes. Legacy fixed-id row first, then the
   * tenant's system "Manager" row, else undefined.
   */
  async resolveDefaultPresetId(
    tenantId: string,
    legacyPresetId: string,
  ): Promise<string | undefined> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const legacy = await tx.query(
          `SELECT p.id FROM "AccessPreset" p ` +
            `WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
          [tenantId, legacyPresetId],
        );
        if (legacy.length > 0) return legacy[0].id as string;
        const manager = await tx.query(
          `SELECT p.id FROM "AccessPreset" p ` +
            `WHERE p.tenant_id = $1 AND p."isSystem" = true ` +
            `AND p.name = $2 LIMIT 1`,
          [tenantId, 'Manager'],
        );
        return manager.length === 0
          ? undefined
          : (manager[0].id as string);
      },
      READ_OPTIONS,
    );
  }
}
