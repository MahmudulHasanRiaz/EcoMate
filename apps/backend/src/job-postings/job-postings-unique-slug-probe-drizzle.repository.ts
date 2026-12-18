import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet62-B backend residue —
 * 'job-postings.unique-slug-probe' (flag OFF,
 * fail-to-Prisma): JobPostingsService.uniqueSlug, the
 * id-only slug-existence probe loop packet59-B left in
 * its REFUSED list when
 * 'job-postings.department-designation-existence'
 * converted the neighbouring gate. One delegate site,
 * repeated per candidate:
 * jobPosting.findFirst({ where: { slug: candidate },
 * select: { id: true } }), called standalone from the
 * Prisma leg of create() after the department/
 * designation gate and salary validation and before
 * (never inside) the jobPosting.create it feeds, so no
 * transaction is split across pools (the Prisma leg
 * itself is sequential calls, no $transaction). The
 * candidate loop (base, base-2, base-3, … first free
 * wins) stays single-sourced in the service and runs
 * unchanged on both paths; every leg around it
 * (department/designation existence, salary validation,
 * posting create incl. salary fields) stays pinned
 * Prisma / its own closure exactly as before — no
 * write or salary/money leg is converted here, and
 * when 'job-postings.writes' is ON create() never
 * reaches uniqueSlug at all (that flag keeps
 * precedence, its slug logic is untouched).
 *
 * Narrowing parity: the Prisma leg already selects
 * only `id` and the loop consumes only existence, so
 * the SQL also selects only `id` — title, salary,
 * description and every other posting column are
 * never read on the Drizzle path (slug appears only
 * as a bound predicate, exactly as in the Prisma
 * where). Slug uniqueness is per tenant
 * (@@unique([tenantId, slug])), and the explicit
 * tenant_id = $1 predicate + withTenant RLS scope
 * each probe to the caller's tenant exactly as the
 * Prisma leg's RLS-only scoping did: another tenant's
 * posting with the same slug is invisible and does
 * not force a suffix — identically on both paths.
 * Each candidate probe is its own read-only
 * withTenant tx, mirroring the Prisma leg's
 * sequential standalone reads (no snapshot is held
 * across candidates, so concurrent-create race
 * behaviour is unchanged; the per-tenant unique index
 * remains the backstop on both paths). No pinned
 * divergence: consumed shape and outcome are
 * byte-identical ({ id } | null per probe, same
 * resolved slug).
 *
 * REFUSED / still pinned Prisma: the slug logic
 * folded into the 'job-postings.writes' repository
 * create op, the update() existing-posting read, and
 * every posting create/update and salary-validation
 * leg.
 *
 * Context rule (department-designation-existence
 * pattern): engage only with an ALS tenant context —
 * the Prisma leg predicates slug only and relies on
 * RLS. Context-less callers stay Prisma, pinned.
 * Enabled-but-unwired throws before any slug decision
 * is made from a fallback read.
 *
 * SQL-first: parameterized pure SQL on tx.query,
 * explicit tenant_id = $1 predicate + withTenant RLS,
 * one shared pool, read-only tx. Registry entry
 * 'job-postings.unique-slug-probe' packet62; env
 * companions DRIZZLE_CLOSURE_JOB_POSTINGS_UNIQUE_
 * SLUG_PROBE (+_TENANTS) are the coordinator's
 * integration step (OFF on all 4 surfaces).
 *
 * Golden: src/job-postings/__tests__/
 * packet62b-unique-slug-probe.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY: ClosureKey = 'job-postings.unique-slug-probe';

export function selectJobPostingsUniqueSlugProbe(
  flags: ClosureFlagsService | undefined,
  repository: JobPostingsUniqueSlugProbeDrizzleRepository | undefined,
): {
  repository: JobPostingsUniqueSlugProbeDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "job-postings.unique-slug-probe" is enabled but ' +
        'DatabaseService is not wired into JobPostingsModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class JobPostingsUniqueSlugProbeDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Id only — existence is the only consumed outcome. */
  async findPostingIdBySlug(
    tenantId: string,
    slug: string,
  ): Promise<{ id: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id FROM "JobPosting" ` +
            `WHERE tenant_id = $1 AND slug = $2 ` +
            `LIMIT 1`,
          [tenantId, slug],
        );
        return rows.length === 0 ? null : { id: rows[0].id as string };
      },
      READ_OPTIONS,
    );
  }
}
