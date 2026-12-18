import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet66-B backend residue —
 * 'brands.slug-existence' (flag OFF,
 * fail-to-Prisma): the two slug existence gates in
 * the Prisma legs of BrandsService.create —
 * brand.findFirst({ where: { slug } }) (409 'Brand
 * with this slug already exists' gate) — and
 * BrandsService.update — the same probe, reached
 * only after the findOne(id) 404 gate and only when
 * dto.slug is truthy, consumed as
 * existing && existing.id !== id (self-slug passes)
 * — each called standalone before (never inside)
 * the brand.create / brand.update it feeds, so no
 * transaction is split across pools (the Prisma
 * legs themselves are sequential calls, no
 * $transaction). Every leg around them stays pinned
 * exactly as before: update()'s findOne gate still
 * runs first on both paths ('brands.reads' /
 * Prisma+shadow, untouched — a missing brand with a
 * taken slug still 404s before any slug probe),
 * both create/update legs stay Prisma (incl. the
 * raw P2002 a lost (tenantId, slug) race surfaces —
 * this module has no P2002 catch on either path),
 * and when 'brands.writes' is ON neither method
 * reaches these probes at all (that flag keeps
 * precedence; its folded-in slug checks inside the
 * write tx are untouched). The Conflict outcomes
 * stay single-sourced in the service.
 *
 * Narrowing parity: the Prisma probes select the
 * full Brand row but the service consumes only
 * existence (create) / id (update self-check), so
 * the SQL narrows both to `id` — pinned divergence
 * is read-width only (name/logo/isActive/createdAt/
 * updatedAt are never selected on the Drizzle path;
 * slug is a bound predicate only). The explicit
 * tenant_id = $1 predicate + withTenant RLS scope
 * each probe to the caller's tenant exactly as the
 * Prisma legs' RLS-only scoping did: another
 * tenant's brand slug is invisible — identically on
 * both paths ((tenantId, slug) is the unique). Each
 * probe is its own read-only withTenant tx,
 * mirroring the Prisma legs' standalone reads (no
 * snapshot held into the write, so concurrent
 * create/update race behaviour is unchanged).
 *
 * REFUSED / still pinned Prisma: findOne()/remove()
 * (reads/_count legs, 'brands.reads' already), and
 * every brand create/update/delete leg.
 *
 * Context rule (packet63-65-B pattern): engage only
 * with an ALS tenant context — the Prisma legs
 * predicate slug only and rely on RLS. Context-less
 * callers stay Prisma, pinned. Enabled-but-unwired
 * throws before any gate decision is made from a
 * fallback read.
 *
 * SQL-first: parameterized pure SQL on tx.query,
 * explicit tenant_id = $1 predicate + withTenant
 * RLS, one shared pool, read-only tx. Registry entry
 * (packet66) + env companions
 * DRIZZLE_CLOSURE_BRANDS_SLUG_EXISTENCE
 * (+_TENANTS) OFF on all 4 surfaces land with this
 * slice.
 *
 * Golden: src/brands/__tests__/
 * packet66b-slug-existence.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY = 'brands.slug-existence' as ClosureKey;

export function selectBrandsSlugExistence(
  flags: ClosureFlagsService | undefined,
  repository: BrandsSlugExistenceDrizzleRepository | undefined,
): {
  repository: BrandsSlugExistenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "brands.slug-existence" is enabled but ' +
        'DatabaseService is not wired into BrandsModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class BrandsSlugExistenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Id only — existence / self-id is the only consumed outcome. */
  async findBrandIdBySlug(
    tenantId: string,
    slug: string,
  ): Promise<{ id: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id FROM "Brand" ` +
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
