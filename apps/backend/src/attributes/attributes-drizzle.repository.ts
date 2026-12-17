import type { DatabaseService } from '../database/database.service';
import type {
  AttributeRow,
  AttributeValueRow,
} from '../database/schema/attribute';

/**
 * Drizzle read path for attributes (T2-prep, dual-path flag-off,
 * designations/categories pattern).
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps
 * in these tables: the tenant_id -> tenantId alias and TIMESTAMP(3)
 * without time zone, which pg would otherwise parse in the process
 * time zone. `AT TIME ZONE 'UTC'` reproduces Prisma's reading (wall
 * time as UTC) as a timestamptz instant on any host TZ. The pgTables
 * in database/schema/attribute.ts remain the typed schema
 * description; AttributeRow/AttributeValueRow are their
 * $inferSelects, so this file cannot drift from them without a type
 * error.
 *
 * The `values` include is parent-first + one bounded values query
 * ("attributeId" = ANY($ids)), never a relational deep join (skill:
 * deep-OFFSET / JSON-building trap) and never N+1. Both queries run
 * in one read-only tenant transaction, so parent and values are one
 * snapshot. The values query is skipped when there is no parent row
 * (empty list / missing id).
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (RLS FORCE + tenant_isolation policy on both
 * "Attribute" and "AttributeValue") AND every query — parent and
 * values alike — carries an explicit tenant_id = $1 predicate, so a
 * value row can never leak across tenants even if its attributeId
 * collided. The tenantId argument must come from requireTenantId()
 * (validated request context), never from request input. Note the
 * Prisma path has NO tenant filter in the query itself — it relies
 * on RLS alone; the explicit predicates here only narrow to the
 * same rows.
 *
 * Ordering mirrors Prisma exactly: parents "createdAt" DESC, values
 * "sortOrder" ASC. One deliberate deviation: an `id ASC` tiebreaker
 * on both (skill: every list ordering gets a unique tiebreaker) —
 * it only orders rows whose sort key ties, where Prisma's order is
 * unspecified. Golden tests must compare tie-heavy corpora as sets
 * per tie group, not byte order.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'attributes.reads' closure flag off is the rollback. Selection
 * lives in AttributesService via ClosureFlagsService; this
 * repository is flag-agnostic.
 */

/**
 * Column lists in Prisma scalar order, aliased to Prisma field names
 * so the mapped objects (and their JSON key order) match Prisma rows
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names from the baseline migration.
 */
const ATTRIBUTE_COLUMNS = [
  'tenant_id AS "tenantId"',
  'id',
  'name',
  '"swatchFit"',
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
].join(', ');

const ATTRIBUTE_VALUE_COLUMNS = [
  'tenant_id AS "tenantId"',
  'id',
  'value',
  '"hexCode"',
  'image',
  '"attributeId"',
  '"sortOrder"',
].join(', ');

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

/** Map one raw tx.query row to the exact Prisma Attribute row shape. */
export function mapAttributeRow(
  row: Record<string, unknown>,
): AttributeRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    swatchFit: row.swatchFit as string | null,
    createdAt: toDate(row.createdAt),
  };
}

/** Map one raw tx.query row to the exact Prisma AttributeValue shape. */
export function mapAttributeValueRow(
  row: Record<string, unknown>,
): AttributeValueRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    value: row.value as string,
    hexCode: row.hexCode as string | null,
    image: row.image as string | null,
    attributeId: row.attributeId as string,
    sortOrder: row.sortOrder as number,
  };
}

/**
 * findAll/findOne row: Prisma include { values: { orderBy:
 * sortOrder asc } }. `values` is appended after the scalars, matching
 * the Prisma include result shape; an attribute with no values gets
 * `values: []`, never a missing key.
 */
export type AttributeWithValuesRow = AttributeRow & {
  values: AttributeValueRow[];
};

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export class AttributesDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  /**
   * Full list in one read-only tenant transaction. Mirrors the Prisma
   * findAll exactly: no filter, no pagination/meta (the service
   * returns the bare array), parents createdAt desc, each parent's
   * values sortOrder asc (+ id tiebreakers, see header). Values for
   * all parents come from one bounded ANY($2) query ordered
   * sortOrder asc, id asc; grouping preserves that per-parent order.
   */
  async findAll(tenantId: string): Promise<AttributeWithValuesRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${ATTRIBUTE_COLUMNS} FROM "Attribute" ` +
            `WHERE tenant_id = $1 ` +
            `ORDER BY "createdAt" DESC, id ASC`,
          [tenantId],
        );
        if (rows.length === 0) return [];

        const valueRows = await tx.query(
          `SELECT ${ATTRIBUTE_VALUE_COLUMNS} FROM "AttributeValue" ` +
            `WHERE tenant_id = $1 AND "attributeId" = ANY($2::text[]) ` +
            `ORDER BY "sortOrder" ASC, id ASC`,
          [tenantId, rows.map((r) => r.id as string)],
        );
        const valuesByAttribute = new Map<string, AttributeValueRow[]>();
        for (const valueRow of valueRows) {
          const value = mapAttributeValueRow(valueRow);
          const siblings = valuesByAttribute.get(value.attributeId);
          if (siblings) siblings.push(value);
          else valuesByAttribute.set(value.attributeId, [value]);
        }

        return rows.map((row) => ({
          ...mapAttributeRow(row),
          values: valuesByAttribute.get(row.id as string) ?? [],
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single attribute by id within the tenant, with its values, or
   * null (service throws the identical 404). The values query runs
   * only when the attribute exists, in the same read-only tenant
   * transaction.
   */
  async findOne(
    tenantId: string,
    id: string,
  ): Promise<AttributeWithValuesRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${ATTRIBUTE_COLUMNS} FROM "Attribute" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;

        const valueRows = await tx.query(
          `SELECT ${ATTRIBUTE_VALUE_COLUMNS} FROM "AttributeValue" ` +
            `WHERE tenant_id = $1 AND "attributeId" = $2 ` +
            `ORDER BY "sortOrder" ASC, id ASC`,
          [tenantId, id],
        );

        return {
          ...mapAttributeRow(rows[0]),
          values: valueRows.map(mapAttributeValueRow),
        };
      },
      READ_OPTIONS,
    );
  }
}
