import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet63-B backend residue —
 * 'attributes.add-value-existence' (flag OFF,
 * fail-to-Prisma): the two existence gates in the
 * Prisma leg of AttributesService.addValue —
 * attribute.findFirst({ where: { id: attributeId },
 * select: { id: true } }) (404 gate) followed by
 * attributeValue.findFirst({ where: { attributeId,
 * value: dto.value } }) (409 duplicate gate) — called
 * standalone before (never inside) the
 * attributeValue.create they feed, so no transaction
 * is split across pools (the Prisma leg itself is
 * sequential calls, no $transaction). Every leg
 * around them stays pinned exactly as before: the
 * value create (hex/image/sortOrder) stays Prisma,
 * and when 'attributes.writes' is ON addValue never
 * reaches these probes at all (that flag keeps
 * precedence; its folded-in existence checks inside
 * the write tx are untouched). Gate order and the
 * NotFound/Conflict outcomes stay single-sourced in
 * the service and run unchanged on both paths.
 *
 * Narrowing parity: the attribute probe already
 * selects only `id` in Prisma; the duplicate probe
 * selects the full AttributeValue row but the
 * service consumes only existence, so the SQL
 * narrows it to `id` too — pinned divergence is
 * read-width only (name/swatchFit on Attribute and
 * hexCode/image/sortOrder on AttributeValue are
 * never selected on the Drizzle path; `value`
 * appears only as a bound predicate, exactly as in
 * the Prisma where). Consumed shape and outcome are
 * identical ({ id } | null per probe, same 404/409).
 * Attribute names are per tenant
 * (@@unique([tenantId, name])) and values per
 * tenant+attribute (@@unique([tenantId, attributeId,
 * value])); the explicit tenant_id = $1 predicate +
 * withTenant RLS scope each probe to the caller's
 * tenant exactly as the Prisma leg's RLS-only
 * scoping did: another tenant's attribute/value with
 * the same id/value is invisible — identically on
 * both paths. Each probe is its own read-only
 * withTenant tx, mirroring the Prisma leg's
 * sequential standalone reads (no snapshot held
 * across probes, so concurrent-addValue race
 * behaviour is unchanged; the per-tenant unique
 * index + P2002 mapping remain the backstop on both
 * paths).
 *
 * REFUSED / still pinned Prisma: create()'s
 * name-existence probe, update()/updateValue()/
 * removeValue() existence reads, and every
 * attribute/value create/update/delete leg.
 *
 * Context rule (job-postings.unique-slug-probe
 * pattern): engage only with an ALS tenant context —
 * the Prisma leg predicates id/attributeId+value
 * only and relies on RLS. Context-less callers stay
 * Prisma, pinned. Enabled-but-unwired throws before
 * any gate decision is made from a fallback read.
 *
 * SQL-first: parameterized pure SQL on tx.query,
 * explicit tenant_id = $1 predicate + withTenant RLS,
 * one shared pool, read-only tx. Registry entry
 * 'attributes.add-value-existence' packet63; env
 * companions DRIZZLE_CLOSURE_ATTRIBUTES_ADD_VALUE_
 * EXISTENCE (+_TENANTS) OFF on all 4 surfaces.
 *
 * Golden: src/attributes/__tests__/
 * packet63b-add-value-existence.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY: ClosureKey = 'attributes.add-value-existence';

export function selectAttributesAddValueExistence(
  flags: ClosureFlagsService | undefined,
  repository: AttributesAddValueExistenceDrizzleRepository | undefined,
): {
  repository: AttributesAddValueExistenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "attributes.add-value-existence" is enabled but ' +
        'DatabaseService is not wired into AttributesModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class AttributesAddValueExistenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Id only — existence is the only consumed outcome. */
  async findAttributeId(
    tenantId: string,
    attributeId: string,
  ): Promise<{ id: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id FROM "Attribute" ` +
            `WHERE tenant_id = $1 AND id = $2 ` +
            `LIMIT 1`,
          [tenantId, attributeId],
        );
        return rows.length === 0 ? null : { id: rows[0].id as string };
      },
      READ_OPTIONS,
    );
  }

  /** Id only — existence is the only consumed outcome. */
  async findValueId(
    tenantId: string,
    attributeId: string,
    value: string,
  ): Promise<{ id: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id FROM "AttributeValue" ` +
            `WHERE tenant_id = $1 AND "attributeId" = $2 ` +
            `AND value = $3 LIMIT 1`,
          [tenantId, attributeId, value],
        );
        return rows.length === 0 ? null : { id: rows[0].id as string };
      },
      READ_OPTIONS,
    );
  }
}
