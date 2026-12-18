import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';
import type {
  AttributeRow,
  AttributeValueRow,
} from '../database/schema/attribute';

/**
 * Drizzle path for attributes (dual-path flag-off, designations
 * pattern). Reads: 'attributes.reads'. Writes (packet17-D):
 * 'attributes.writes' — create (attribute + values, one tx) /
 * update / remove / addValue / updateValue / removeValue, each ONE
 * read-write withTenant tx folding Prisma pre-checks into the write
 * tx. No money/stock/exactly-once/secret surface; neither table has
 * updatedAt, so empty-data updates return the row unchanged (no
 * SET clause is issued). 23505 -> coded P2002 (service maps create/
 * addValue races to its Conflict, as on Prisma); 23503 -> P2003
 * raw; remove/removeValue of a missing/other-tenant id -> P2025
 * raw, exactly the Prisma delete shape (no service catch there).
 * update's swatchFit validation runs inside the tx AFTER the
 * existence check, preserving Prisma-path error order (404 before
 * 400). id app-generated; createdAt=(now() AT TIME ZONE 'UTC').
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
export function mapAttributeRow(row: Record<string, unknown>): AttributeRow {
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

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/** Aliased variants for INSERT/UPDATE/DELETE ... AS a/av RETURNING. */
const ATTRIBUTE_WRITE_COLUMNS = [
  'a.tenant_id AS "tenantId"',
  'a.id',
  'a.name',
  'a."swatchFit"',
  `(a."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
].join(', ');

const ATTRIBUTE_VALUE_WRITE_COLUMNS = [
  'av.tenant_id AS "tenantId"',
  'av.id',
  'av.value',
  'av."hexCode"',
  'av.image',
  'av."attributeId"',
  'av."sortOrder"',
].join(', ');

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') {
    throw codedError('P2002', 'Unique constraint failed (Attribute)', err);
  }
  if (code === '23503') {
    throw codedError('P2003', 'Foreign key constraint failed (Attribute)', err);
  }
  throw err;
}

export interface CreateAttributeValueInput {
  value: string;
  hexCode: string;
  sortOrder: number;
}

export interface UpdateAttributeInput {
  name?: string;
  swatchFit?: string;
}

export class AttributesDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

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

  /**
   * create leg: name pre-check + attribute INSERT + values INSERT
   * (one multi-row statement, returned in input order), one tx —
   * a value/name race rolls the whole create back, as Prisma's
   * nested createMany did. Values arrive deduped + hex-resolved
   * from the service, identical on both paths.
   */
  async create(
    tenantId: string,
    name: string,
    values: CreateAttributeValueInput[],
  ): Promise<AttributeWithValuesRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const existing = await tx.query(
          `SELECT a.id FROM "Attribute" a ` +
            `WHERE a.tenant_id = $1 AND a.name = $2 LIMIT 1`,
          [tenantId, name],
        );
        if (existing.length > 0) {
          throw new ConflictException('Attribute already exists');
        }
        try {
          const attributeId = randomUUID();
          const rows = await tx.query(
            `INSERT INTO "Attribute" AS a ` +
              `(tenant_id, id, name, "swatchFit", "createdAt") ` +
              `VALUES ($1, $2, $3, NULL, ${NOW_UTC}) ` +
              `RETURNING ${ATTRIBUTE_WRITE_COLUMNS}`,
            [tenantId, attributeId, name],
          );
          let valueRows: AttributeValueRow[] = [];
          if (values.length > 0) {
            const ids = values.map(() => randomUUID());
            const params: unknown[] = [tenantId, attributeId];
            const tuples = values.map((v, i) => {
              params.push(ids[i], v.value, v.hexCode, v.sortOrder);
              const base = params.length - 4;
              return (
                `($1, $${base + 1}, $${base + 2}, $${base + 3}, ` +
                `NULL, $2, $${base + 4})`
              );
            });
            const inserted = await tx.query(
              `INSERT INTO "AttributeValue" AS av ` +
                `(tenant_id, id, value, "hexCode", image, ` +
                `"attributeId", "sortOrder") ` +
                `VALUES ${tuples.join(', ')} ` +
                `RETURNING ${ATTRIBUTE_VALUE_WRITE_COLUMNS}`,
              params,
            );
            const byId = new Map(
              inserted.map((r) => [r.id as string, mapAttributeValueRow(r)]),
            );
            valueRows = ids.map((id) => byId.get(id) as AttributeValueRow);
          }
          return { ...mapAttributeRow(rows[0]), values: valueRows };
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** update leg: existence -> swatchFit validation -> UPDATE, one tx. */
  async update(
    tenantId: string,
    id: string,
    input: UpdateAttributeInput,
  ): Promise<AttributeRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT ${ATTRIBUTE_WRITE_COLUMNS} FROM "Attribute" a ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw new NotFoundException('Attribute not found');
        }
        if (
          input.swatchFit !== undefined &&
          !['cover', 'contain'].includes(input.swatchFit)
        ) {
          throw new BadRequestException('swatchFit must be cover or contain');
        }
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        const fields: Array<[keyof UpdateAttributeInput, string]> = [
          ['name', 'name'],
          ['swatchFit', '"swatchFit"'],
        ];
        for (const [key, column] of fields) {
          if (input[key] !== undefined) {
            params.push(input[key]);
            sets.push(`${column} = $${params.length}`);
          }
        }
        if (sets.length === 0) return mapAttributeRow(current[0]);
        try {
          const rows = await tx.query(
            `UPDATE "Attribute" AS a SET ${sets.join(', ')} ` +
              `WHERE a.tenant_id = $1 AND a.id = $2 ` +
              `RETURNING ${ATTRIBUTE_WRITE_COLUMNS}`,
            params,
          );
          if (rows.length === 0) {
            throw codedError('P2025', 'Record to update not found (Attribute)');
          }
          return mapAttributeRow(rows[0]);
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** remove leg: DELETE (values cascade via FK); P2025 raw parity. */
  async remove(tenantId: string, id: string): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `DELETE FROM "Attribute" AS a ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 RETURNING a.id`,
          [tenantId, id],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to delete not found (Attribute)');
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** addValue leg: attribute existence -> value conflict -> INSERT. */
  async addValue(
    tenantId: string,
    attributeId: string,
    input: CreateAttributeValueInput & { image: string | null },
  ): Promise<AttributeValueRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const attr = await tx.query(
          `SELECT a.id FROM "Attribute" a ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
          [tenantId, attributeId],
        );
        if (attr.length === 0) {
          throw new NotFoundException('Attribute not found');
        }
        const existing = await tx.query(
          `SELECT av.id FROM "AttributeValue" av ` +
            `WHERE av.tenant_id = $1 AND av."attributeId" = $2 ` +
            `AND av.value = $3 LIMIT 1`,
          [tenantId, attributeId, input.value],
        );
        if (existing.length > 0) {
          throw new ConflictException(
            'Value already exists for this attribute',
          );
        }
        try {
          const rows = await tx.query(
            `INSERT INTO "AttributeValue" AS av ` +
              `(tenant_id, id, value, "hexCode", image, ` +
              `"attributeId", "sortOrder") ` +
              `VALUES ($1, $2, $3, $4, $5, $6, $7) ` +
              `RETURNING ${ATTRIBUTE_VALUE_WRITE_COLUMNS}`,
            [
              tenantId,
              randomUUID(),
              input.value,
              input.hexCode,
              input.image,
              attributeId,
              input.sortOrder,
            ],
          );
          return mapAttributeValueRow(rows[0]);
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** updateValue leg: existence -> UPDATE provided fields, one tx. */
  async updateValue(
    tenantId: string,
    valueId: string,
    input: { hexCode?: string; image?: string | null },
  ): Promise<AttributeValueRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT ${ATTRIBUTE_VALUE_WRITE_COLUMNS} ` +
            `FROM "AttributeValue" av ` +
            `WHERE av.tenant_id = $1 AND av.id = $2 LIMIT 1`,
          [tenantId, valueId],
        );
        if (current.length === 0) {
          throw new NotFoundException('Attribute value not found');
        }
        const sets: string[] = [];
        const params: unknown[] = [tenantId, valueId];
        if (input.hexCode !== undefined) {
          params.push(input.hexCode);
          sets.push(`"hexCode" = $${params.length}`);
        }
        if (input.image !== undefined) {
          params.push(input.image);
          sets.push(`image = $${params.length}`);
        }
        if (sets.length === 0) return mapAttributeValueRow(current[0]);
        const rows = await tx.query(
          `UPDATE "AttributeValue" AS av SET ${sets.join(', ')} ` +
            `WHERE av.tenant_id = $1 AND av.id = $2 ` +
            `RETURNING ${ATTRIBUTE_VALUE_WRITE_COLUMNS}`,
          params,
        );
        if (rows.length === 0) {
          throw codedError(
            'P2025',
            'Record to update not found (AttributeValue)',
          );
        }
        return mapAttributeValueRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /** removeValue leg: DELETE; P2025 raw parity. */
  async removeValue(tenantId: string, valueId: string): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `DELETE FROM "AttributeValue" AS av ` +
            `WHERE av.tenant_id = $1 AND av.id = $2 RETURNING av.id`,
          [tenantId, valueId],
        );
        if (rows.length === 0) {
          throw codedError(
            'P2025',
            'Record to delete not found (AttributeValue)',
          );
        }
      },
      WRITE_OPTIONS,
    );
  }
}
