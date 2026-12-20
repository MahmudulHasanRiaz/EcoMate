import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet54-B backend residue — 'employees.employee-existence'
 * (flag OFF, fail-to-Prisma): EmployeesService.
 * ensureEmployeeExists, the id-only existence gate packet53-B
 * left in its REFUSED list ("existing-employee" write-internal
 * read). One delegate site:
 * employee.findFirst({ where: { id }, select: { id: true } }),
 * called standalone pre-read/pre-write from listBankAccounts
 * (Prisma leg only — the 'employees.reads' leg already proves
 * existence inside bankAccountsForEmployee) and
 * createBankAccount (before the count read and outside the
 * bank-account $transaction, so no transaction is split across
 * pools). The NotFoundException('Employee not found') throw
 * stays single-sourced in the service and runs unchanged on
 * both paths; every leg it gates (bank-account list/count,
 * primary demotion, create, audit history) stays pinned
 * Prisma / 'employees.reads' exactly as before.
 *
 * Exact narrowing parity: Prisma already selects only `id`,
 * so the SQL selects only `id` — no personal, salary, bank or
 * identity column is ever read on either path. `id` is the
 * Employee PK and the explicit tenant_id = $1 predicate +
 * withTenant RLS scope it to the caller's tenant exactly as
 * the Prisma leg's RLS-only scoping did; a missing or
 * other-tenant row maps to null and the service throws the
 * identical 404 on both paths. The returned { id } shape is
 * byte-identical to the Prisma select shape.
 *
 * REFUSED / still pinned Prisma: create/update bodies and
 * every other write-internal read (department/designation/
 * preset/manager existence, resolveDefaultPresetId,
 * bank-account legs incl. the count and update/delete
 * existence reads).
 *
 * Context rule (attendance-method-gate pattern): engage only
 * with an ALS tenant context — the Prisma leg predicates id
 * only and relies on RLS. Context-less callers stay Prisma,
 * pinned. Enabled-but-unwired throws before any existence
 * decision is made from a fallback read.
 *
 * SQL-first: parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 predicate + withTenant RLS, one shared
 * pool, read-only tx. Registry entry 'employees.
 * employee-existence' (packet54) + DRIZZLE_CLOSURE_EMPLOYEES_
 * EMPLOYEE_EXISTENCE (+_TENANTS) companions OFF on all four
 * surfaces (docker-compose.yml, .env.example,
 * apps/backend/.env.example, portainer/portainer-stack.json).
 *
 * Golden: src/employees/__tests__/
 * packet54b-employee-existence.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY = 'employees.employee-existence';

export function selectEmployeesEmployeeExistence(
  flags: ClosureFlagsService | undefined,
  repository: EmployeesEmployeeExistenceDrizzleRepository | undefined,
): {
  repository: EmployeesEmployeeExistenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "employees.employee-existence" is enabled but ' +
        'DatabaseService is not wired into EmployeesModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class EmployeesEmployeeExistenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Id only, mirroring the Prisma select { id: true } shape. */
  async findEmployeeId(
    tenantId: string,
    id: string,
  ): Promise<{ id: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id FROM "Employee" ` +
            `WHERE tenant_id = $1 AND id = $2 ` +
            `LIMIT 1`,
          [tenantId, id],
        );
        return rows.length === 0 ? null : { id: rows[0].id as string };
      },
      READ_OPTIONS,
    );
  }
}
