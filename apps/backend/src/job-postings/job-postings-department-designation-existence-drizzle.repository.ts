import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet59-B backend residue —
 * 'job-postings.department-designation-existence' (flag OFF,
 * fail-to-Prisma): JobPostingsService.
 * assertDepartmentAndDesignation, the existence gate left
 * pinned Prisma when 'job-postings.reads' (packet5) and
 * 'job-postings.writes' (packet17-E) converted the posting
 * reads and writes. Two delegate sites:
 * department.findFirst({ where: { id }, select: { id } })
 * and designation.findFirst({ where: { id }, select:
 * { id } }), called standalone from the Prisma legs of
 * create and update — in every case before (never inside)
 * the jobPosting create/update they gate, so no transaction
 * is split across pools (the Prisma leg itself is sequential
 * calls, no $transaction). The NotFoundException
 * ('Department not found' / 'Designation not found') throws
 * stay single-sourced in the service and run unchanged on
 * both paths, department checked first and short-circuiting
 * exactly as before; every leg it gates (posting
 * create/update, salary validation, unique-slug probe)
 * stays pinned Prisma / 'job-postings.writes' exactly as
 * before — salary/money legs are NOT converted here.
 *
 * Narrowing parity: the Prisma leg already selects only
 * `id` and both callers discard the return value — only
 * existence is consumed. The SQL therefore also selects
 * only `id`; no name, slug, description, level or
 * isActive column is ever read on the Drizzle path. `id`
 * is the Department/Designation PK and the explicit
 * tenant_id = $1 predicate + withTenant RLS scope it to
 * the caller's tenant exactly as the Prisma leg's
 * RLS-only scoping did; a missing or other-tenant row maps
 * to null and the service throws the identical 404 on
 * both paths. No pinned divergence: consumed shape and
 * outcome are byte-identical ({ id } both paths).
 *
 * REFUSED / still pinned Prisma: the department/
 * designation existence check folded into the
 * 'job-postings.writes' repository ops (that flag keeps
 * precedence — when it is ON,
 * assertDepartmentAndDesignation is not reached at all),
 * the unique-slug probe, and every posting create/update
 * and salary-validation leg.
 *
 * Context rule (hr-ledgers.employee-existence pattern):
 * engage only with an ALS tenant context — the Prisma leg
 * predicates id only and relies on RLS. Context-less
 * callers stay Prisma, pinned. Enabled-but-unwired throws
 * before any existence decision is made from a fallback
 * read; the service only selects when at least one id is
 * present, so an id-less gate stays a no-op on both paths.
 *
 * SQL-first: parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 predicate + withTenant RLS, one shared
 * pool, read-only tx. Registry entry
 * 'job-postings.department-designation-existence' + env
 * companions
 * (DRIZZLE_CLOSURE_JOB_POSTINGS_DEPARTMENT_DESIGNATION_EXISTENCE
 * (+_TENANTS), OFF on all 4 surfaces).
 *
 * Golden: src/job-postings/__tests__/
 * packet59b-department-designation-existence.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY: ClosureKey = 'job-postings.department-designation-existence';

export function selectJobPostingsDepartmentDesignationExistence(
  flags: ClosureFlagsService | undefined,
  repository:
    JobPostingsDepartmentDesignationExistenceDrizzleRepository | undefined,
): {
  repository: JobPostingsDepartmentDesignationExistenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "job-postings.department-designation-existence" is enabled but ' +
        'DatabaseService is not wired into JobPostingsModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class JobPostingsDepartmentDesignationExistenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Id only — existence is the only consumed outcome. */
  async findDepartmentId(
    tenantId: string,
    id: string,
  ): Promise<{ id: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id FROM "Department" ` +
            `WHERE tenant_id = $1 AND id = $2 ` +
            `LIMIT 1`,
          [tenantId, id],
        );
        return rows.length === 0 ? null : { id: rows[0].id as string };
      },
      READ_OPTIONS,
    );
  }

  /** Id only — existence is the only consumed outcome. */
  async findDesignationId(
    tenantId: string,
    id: string,
  ): Promise<{ id: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id FROM "Designation" ` +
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
