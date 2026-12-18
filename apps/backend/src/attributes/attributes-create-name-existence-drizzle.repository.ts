import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet64-B backend residue —
 * 'attributes.create-name-existence' (flag OFF,
 * fail-to-Prisma): the name-existence gate in the
 * Prisma leg of AttributesService.create —
 * attribute.findFirst({ where: { name: dto.name } })
 * (409 'Attribute already exists' gate) — called
 * standalone before (never inside) the
 * attribute.create (with nested value createMany)
 * it feeds, so no transaction is split across pools
 * (the Prisma leg itself is sequential calls, no
 * $transaction). Every leg around it stays pinned
 * exactly as before: DTO value dedupe/hex resolution
 * runs before selection on both paths, the attribute
 * + values create stays Prisma, the P2002 race
 * mapping to the same Conflict stays in the service,
 * and when 'attributes.writes' is ON create never
 * reaches this probe at all (that flag keeps
 * precedence; its folded-in existence check inside
 * the write tx is untouched). The Conflict outcome
 * stays single-sourced in the service.
 *
 * Narrowing parity: the Prisma probe selects the
 * full Attribute row but the service consumes only
 * existence, so the SQL narrows it to `id` — pinned
 * divergence is read-width only (name/swatchFit/
 * createdAt are never selected on the Drizzle path;
 * `name` appears only as a bound predicate, exactly
 * as in the Prisma where). Name comparison is exact
 * `=` on both paths (case-sensitive, no trimming —
 * dto.name reaches the probe verbatim), matching
 * @@unique([tenantId, name]). The explicit
 * tenant_id = $1 predicate + withTenant RLS scope
 * the probe to the caller's tenant exactly as the
 * Prisma leg's RLS-only scoping did: another
 * tenant's attribute with the same name is invisible
 * — identically on both paths. The probe is its own
 * read-only withTenant tx, mirroring the Prisma
 * leg's standalone read (no snapshot held into the
 * create, so concurrent-create race behaviour is
 * unchanged; the per-tenant unique index + P2002
 * mapping remain the backstop on both paths).
 *
 * REFUSED / still pinned Prisma: update()/
 * updateValue() existence reads, removeValue(), and
 * every attribute/value create/update/delete leg.
 * (addValue gates converted packet63-B.)
 *
 * Context rule (packet63-B pattern): engage only
 * with an ALS tenant context — the Prisma leg
 * predicates name only and relies on RLS.
 * Context-less callers stay Prisma, pinned.
 * Enabled-but-unwired throws before any gate
 * decision is made from a fallback read.
 *
 * SQL-first: parameterized pure SQL on tx.query,
 * explicit tenant_id = $1 predicate + withTenant
 * RLS, one shared pool, read-only tx. Registry entry
 * + env companions
 * DRIZZLE_CLOSURE_ATTRIBUTES_CREATE_NAME_EXISTENCE
 * (+_TENANTS) OFF on all 4 surfaces land in the
 * packet64 integration packet (not touched here;
 * the ClosureKey cast goes away then) — until
 * registered, production warns + fails to Prisma
 * and dev/test throw on the unknown key.
 *
 * Golden: src/attributes/__tests__/
 * packet64b-create-name-existence.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY = 'attributes.create-name-existence' as ClosureKey;

export function selectAttributesCreateNameExistence(
  flags: ClosureFlagsService | undefined,
  repository: AttributesCreateNameExistenceDrizzleRepository | undefined,
): {
  repository: AttributesCreateNameExistenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "attributes.create-name-existence" is enabled but ' +
        'DatabaseService is not wired into AttributesModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class AttributesCreateNameExistenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Id only — existence is the only consumed outcome. */
  async findAttributeIdByName(
    tenantId: string,
    name: string,
  ): Promise<{ id: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id FROM "Attribute" ` +
            `WHERE tenant_id = $1 AND name = $2 ` +
            `LIMIT 1`,
          [tenantId, name],
        );
        return rows.length === 0 ? null : { id: rows[0].id as string };
      },
      READ_OPTIONS,
    );
  }
}
