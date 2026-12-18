import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet65-B backend residue —
 * 'attributes.update-existence' (flag OFF,
 * fail-to-Prisma): the two existence gates in the
 * Prisma legs of AttributesService.update —
 * attribute.findFirst({ where: { id } }) (404
 * 'Attribute not found' gate) — and
 * AttributesService.updateValue —
 * attributeValue.findFirst({ where: { id: valueId } })
 * (404 'Attribute value not found' gate) — each
 * called standalone before (never inside) the
 * attribute.update / attributeValue.update it feeds,
 * so no transaction is split across pools (the
 * Prisma legs themselves are sequential calls, no
 * $transaction). Every leg around them stays pinned
 * exactly as before: the swatchFit validation in
 * update() still runs after the gate and before the
 * update on both paths (a missing attribute with an
 * invalid swatchFit still 404s first), both update
 * legs stay Prisma, and when 'attributes.writes' is
 * ON neither method reaches these probes at all
 * (that flag keeps precedence; its folded-in
 * existence checks inside the write tx are
 * untouched). The NotFound outcomes stay
 * single-sourced in the service.
 *
 * Narrowing parity: the Prisma probes select the
 * full Attribute / AttributeValue rows but the
 * service consumes only existence, so the SQL
 * narrows both to `id` — pinned divergence is
 * read-width only (name/swatchFit/createdAt and
 * value/hexCode/image/attributeId/sortOrder are
 * never selected on the Drizzle path). The explicit
 * tenant_id = $1 predicate + withTenant RLS scope
 * each probe to the caller's tenant exactly as the
 * Prisma legs' RLS-only scoping did: another
 * tenant's attribute/value id is invisible —
 * identically on both paths. Each probe is its own
 * read-only withTenant tx, mirroring the Prisma
 * legs' standalone reads (no snapshot held into the
 * update, so concurrent-delete race behaviour is
 * unchanged; a delete between gate and update still
 * surfaces as the Prisma update's own P2025 on both
 * paths).
 *
 * REFUSED / still pinned Prisma: remove()/
 * removeValue() (delete legs, no standalone gate),
 * and every attribute/value create/update/delete
 * leg. (addValue gates packet63-B, create name gate
 * packet64-B.)
 *
 * Context rule (packet63/64-B pattern): engage only
 * with an ALS tenant context — the Prisma legs
 * predicate id only and rely on RLS. Context-less
 * callers stay Prisma, pinned. Enabled-but-unwired
 * throws before any gate decision is made from a
 * fallback read.
 *
 * SQL-first: parameterized pure SQL on tx.query,
 * explicit tenant_id = $1 predicate + withTenant
 * RLS, one shared pool, read-only tx. Registry entry
 * (packet65) + env companions
 * DRIZZLE_CLOSURE_ATTRIBUTES_UPDATE_EXISTENCE
 * (+_TENANTS) OFF on all 4 surfaces land with this
 * slice.
 *
 * Golden: src/attributes/__tests__/
 * packet65b-update-existence.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY = 'attributes.update-existence' as ClosureKey;

export function selectAttributesUpdateExistence(
  flags: ClosureFlagsService | undefined,
  repository: AttributesUpdateExistenceDrizzleRepository | undefined,
): {
  repository: AttributesUpdateExistenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "attributes.update-existence" is enabled but ' +
        'DatabaseService is not wired into AttributesModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class AttributesUpdateExistenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Id only — existence is the only consumed outcome. */
  async findAttributeId(
    tenantId: string,
    id: string,
  ): Promise<{ id: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id FROM "Attribute" ` +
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
  async findValueId(
    tenantId: string,
    valueId: string,
  ): Promise<{ id: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id FROM "AttributeValue" ` +
            `WHERE tenant_id = $1 AND id = $2 ` +
            `LIMIT 1`,
          [tenantId, valueId],
        );
        return rows.length === 0 ? null : { id: rows[0].id as string };
      },
      READ_OPTIONS,
    );
  }
}
