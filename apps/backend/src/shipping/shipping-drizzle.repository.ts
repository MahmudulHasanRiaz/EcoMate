import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { JsonValue } from '../database/shared-types';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for shipping (packet3, dual-path flag-off,
 * brands pattern). Covers the four list reads only:
 * findAllOptions / findActiveOptions / findAllZoneGroups /
 * findActiveZoneGroups. Writes (packet17-E, 'shipping.writes'):
 * option + zone-group create/update/delete, each ONE read-write
 * withTenant tx folding the Prisma path's existence / order-count /
 * district-overlap pre-checks into the write tx (removes only the
 * check/write race window; outcomes/messages unchanged). Amount is
 * config Decimal(10,2), bound as exact text ::numeric (DTO number
 * via String(), never float arithmetic) and returned as
 * Prisma.Decimal, same as the read path. No unique/FK on either
 * table (Order.selectedShippingOptionId is a plain column, no FK);
 * missing/other-tenant update/delete throws P2025, service maps to
 * its NotFoundException. notifyBridgeConfigChanged stays in the
 * service, after the tx commits.
 *
 * Tenant scoping — VERIFIED, both tables are tenant-scoped, neither
 * is global: prisma/schema.prisma ShippingOption and
 * ShippingZoneGroup both carry tenantId @map("tenant_id") @db.Uuid
 * NOT NULL with @@index([tenantId]); baseline migration creates
 * "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting(
 * 'app.tenant_id'::text, true), ''))::uuid on both, and
 * 0002_rls_and_tenant_guards ENABLEs + FORCEs ROW LEVEL SECURITY
 * with the tenant_isolation policy + tenant_id_guard trigger on
 * both. So withTenant + an explicit tenant_id = $1 predicate is
 * correct here (defence-in-depth, brands precedent); no tenant
 * predicate was invented for a global table.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle
 * query builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3
 * §1.5) — $1-placeholder SQL is the shared truth a future Rust/SQLx
 * service reuses verbatim, and it gives exact control over the
 * shape traps in these tables: the tenant_id -> tenantId alias,
 * TIMESTAMP(3) without time zone (pg would otherwise parse in the
 * process time zone; `AT TIME ZONE 'UTC'` reproduces Prisma's
 * wall-time-as-UTC reading on any host TZ), DECIMAL amount (below),
 * nullable label/amount, and JSONB districts (pg returns the parsed
 * JSON value, same as Prisma's Json). There is deliberately no
 * database/schema/shipping.ts yet — row types are declared here in
 * Prisma model order so this batch touches no shared schema file
 * (coordinator/siblings own that integration); the column lists
 * below are the shape contract and the spec pins them.
 *
 * DECIMAL / MONEY — prep-only, NOT finalised, golden proof owed:
 * amount is DECIMAL(10,2) on both tables (NOT NULL on
 * ShippingOption, nullable on ShippingZoneGroup). pg returns
 * numeric as a scale-preserving string ("60.00"); returning that
 * string would change the API (Prisma serialises its Decimal as
 * "60"), and Number() would route money through a float. So amount
 * is pinned with ::text in SQL and mapped through
 * `new Prisma.Decimal(value)` — the identical class Prisma itself
 * returns, with identical JSON (scale normalised), toString and
 * arithmetic surface, built from the exact decimal string, never a
 * float (employees precedent). Null amount (zone) stays null.
 * Unit tests prove that mapping/JSON equivalence locally; they do
 * NOT prove wire equivalence against a real DB. That
 * golden/equivalence proof (DEC-22) must pass on staging before
 * 'shipping.reads' is enabled anywhere.
 *
 * The tenantId argument must come from requireTenantId()
 * (validated request context), never from request input. Note the
 * Prisma path has NO tenant filter in the query itself — it relies
 * on RLS alone; the explicit predicate here only narrows to the
 * same rows.
 *
 * Failure contract: errors surface to the caller. There is no
 * silent fallback to Prisma on a Drizzle error — flipping the
 * 'shipping.reads' closure flag off is the rollback. Selection
 * lives in ShippingService via ClosureFlagsService; this
 * repository is flag-agnostic.
 */

/** Exact Prisma ShippingOption row shape, fields in model order. */
export interface ShippingOptionRow {
  tenantId: string;
  id: string;
  name: string;
  amount: Prisma.Decimal;
  isActive: boolean;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
}

/** Exact Prisma ShippingZoneGroup row shape, fields in model order. */
export interface ShippingZoneGroupRow {
  tenantId: string;
  id: string;
  label: string | null;
  type: string;
  amount: Prisma.Decimal | null;
  districts: JsonValue;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Column lists in Prisma model order, aliased to Prisma field names
 * so the mapped object (and its JSON key order) matches a Prisma
 * row exactly. Only tenant_id needs an alias; the rest are already
 * the quoted camelCase column names from the baseline migration.
 * amount is pinned ::text so the wire type is the exact decimal
 * string regardless of driver numeric parsing.
 */
const OPTION_COLUMNS = [
  'o.tenant_id AS "tenantId"',
  'o.id',
  'o.name',
  'o.amount::text AS amount',
  'o."isActive"',
  'o."sortOrder"',
  `(o."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(o."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

const ZONE_GROUP_COLUMNS = [
  'z.tenant_id AS "tenantId"',
  'z.id',
  'z.label',
  'z.type',
  'z.amount::text AS amount',
  'z.districts',
  'z."isActive"',
  `(z."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(z."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

/**
 * Exact decimal string -> Prisma.Decimal (see money note in the
 * header). A value that is already a Prisma.Decimal passes through;
 * anything else (number included) is a contract breach and throws
 * rather than silently routing money through a float.
 */
export function toPrismaDecimal(value: unknown): Prisma.Decimal {
  if (value instanceof Prisma.Decimal) return value;
  if (typeof value !== 'string') {
    throw new Error(
      `Expected DECIMAL wire value as string, got ${typeof value}; ` +
        'refusing to map money through a non-string value',
    );
  }
  return new Prisma.Decimal(value);
}

/** Map one raw tx.query row to the exact Prisma ShippingOption shape. */
export function mapShippingOptionRow(
  row: Record<string, unknown>,
): ShippingOptionRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    amount: toPrismaDecimal(row.amount),
    isActive: row.isActive as boolean,
    sortOrder: row.sortOrder as number,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Map one raw tx.query row to the exact Prisma ShippingZoneGroup shape. */
export function mapShippingZoneGroupRow(
  row: Record<string, unknown>,
): ShippingZoneGroupRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    label: row.label as string | null,
    type: row.type as string,
    amount: row.amount == null ? null : toPrismaDecimal(row.amount),
    // JSONB: pg returns the parsed JSON value, same as Prisma's Json.
    districts: row.districts as JsonValue,
    isActive: row.isActive as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const OPTION_FIELDS: readonly WriteField[] = [
  ['name', 'name'],
  ['amount', 'amount', 'decimal'],
  ['isActive', '"isActive"'],
  ['sortOrder', '"sortOrder"'],
];

const ZONE_GROUP_FIELDS: readonly WriteField[] = [
  ['label', 'label'],
  ['type', 'type'],
  ['amount', 'amount', 'decimal'],
  ['districts', 'districts', 'json'],
  ['isActive', '"isActive"'],
];

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/** Prisma-shaped coded error (P2002/P2003/P2025 parity, packet16 pattern). */
function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** pg 23505 -> P2002, 23503 -> P2003; anything else rethrows raw. */
function rethrowPgAsPrisma(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505')
    throw codedError('P2002', 'Unique constraint failed', err);
  if (code === '23503')
    throw codedError('P2003', 'Foreign key constraint failed', err);
  throw err;
}

type WriteKind = 'plain' | 'json' | 'date' | 'decimal';
type WriteField = readonly [key: string, column: string, kind?: WriteKind];

/**
 * Bind one provided (non-undefined) value. Dates bind ISO text cast
 * ::timestamptz AT TIME ZONE 'UTC' (stored TIMESTAMP(3) is Prisma
 * wall-time-as-UTC; a bare Date bind would shift by session TZ).
 * JSON binds text ::jsonb (node-pg would send JS arrays as PG arrays);
 * null binds SQL NULL (DbNull, as Prisma null on a Json? field).
 * Decimal binds exact text ::numeric, never a float.
 */
function bindValue(
  params: unknown[],
  value: unknown,
  kind: WriteKind = 'plain',
): string {
  if (kind === 'date') {
    params.push(
      value === null
        ? null
        : value instanceof Date
          ? value.toISOString()
          : new Date(value as string).toISOString(),
    );
    return `($${params.length}::timestamptz AT TIME ZONE 'UTC')`;
  }
  if (kind === 'json') {
    params.push(value === null ? null : JSON.stringify(value));
    return `$${params.length}::jsonb`;
  }
  if (kind === 'decimal') {
    if (value === null) {
      params.push(null);
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error('amount must be finite');
      params.push(String(value));
    } else {
      // Prisma.Decimal / exact string: toString is the exact decimal text.
      params.push(String(value));
    }
    return `$${params.length}::numeric`;
  }
  params.push(value);
  return `$${params.length}`;
}

/**
 * INSERT from provided fields only: undefined keys are omitted so DB
 * defaults apply exactly as Prisma @default; explicit null binds NULL.
 * id is app-generated (Prisma @default(uuid()) is client-side);
 * createdAt = updatedAt = tx now (UTC wall time).
 */
function buildInsert(
  table: string,
  alias: string,
  columns: string,
  tenantId: string,
  data: Record<string, unknown>,
  fields: readonly WriteField[],
): { sql: string; params: unknown[] } {
  const params: unknown[] = [tenantId, randomUUID()];
  const cols = ['tenant_id', 'id'];
  const vals = ['$1', '$2'];
  for (const [key, column, kind] of fields) {
    if (data[key] !== undefined) {
      cols.push(column);
      vals.push(bindValue(params, data[key], kind));
    }
  }
  cols.push('"createdAt"', '"updatedAt"');
  vals.push(NOW_UTC, NOW_UTC);
  return {
    sql:
      `INSERT INTO "${table}" AS ${alias} (${cols.join(', ')}) ` +
      `VALUES (${vals.join(', ')}) RETURNING ${columns}`,
    params,
  };
}

/** UPDATE provided fields only; updatedAt always bumps (Prisma @updatedAt). */
function buildUpdate(
  table: string,
  alias: string,
  columns: string,
  tenantId: string,
  id: string,
  data: Record<string, unknown>,
  fields: readonly WriteField[],
): { sql: string; params: unknown[] } {
  const params: unknown[] = [tenantId, id];
  const sets: string[] = [];
  for (const [key, column, kind] of fields) {
    if (data[key] !== undefined) {
      sets.push(`${column} = ${bindValue(params, data[key], kind)}`);
    }
  }
  sets.push(`"updatedAt" = ${NOW_UTC}`);
  return {
    sql:
      `UPDATE "${table}" AS ${alias} SET ${sets.join(', ')} ` +
      `WHERE ${alias}.tenant_id = $1 AND ${alias}.id = $2 ` +
      `RETURNING ${columns}`,
    params,
  };
}

export class ShippingDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Options list in one read-only tenant transaction. Mirrors the
   * Prisma reads exactly: optional isActive filter (activeOnly),
   * sortOrder asc, bare array (no pagination/meta). One deliberate
   * deviation: `id ASC` tiebreaker (skill: every list ordering gets
   * a unique tiebreaker) — it only orders rows whose sortOrder
   * ties, where Prisma's order is unspecified.
   */
  private async findOptions(
    tenantId: string,
    activeOnly: boolean,
  ): Promise<ShippingOptionRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['o.tenant_id = $1'];
        if (activeOnly) {
          params.push(true);
          where.push(`o."isActive" = $${params.length}`);
        }
        const rows = await tx.query(
          `SELECT ${OPTION_COLUMNS} ` +
            `FROM "ShippingOption" o WHERE ${where.join(' AND ')} ` +
            `ORDER BY o."sortOrder" ASC, o.id ASC`,
          params,
        );
        return rows.map(mapShippingOptionRow);
      },
      READ_OPTIONS,
    );
  }

  async findAllOptions(tenantId: string): Promise<ShippingOptionRow[]> {
    return this.findOptions(tenantId, false);
  }

  async findActiveOptions(tenantId: string): Promise<ShippingOptionRow[]> {
    return this.findOptions(tenantId, true);
  }

  /**
   * Zone-group list in one read-only tenant transaction. Mirrors
   * the Prisma reads exactly: optional isActive filter
   * (activeOnly), createdAt desc, bare array. Deliberate deviation:
   * `id DESC` tiebreaker, ordering only createdAt ties where
   * Prisma's order is unspecified.
   */
  private async findZoneGroups(
    tenantId: string,
    activeOnly: boolean,
  ): Promise<ShippingZoneGroupRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['z.tenant_id = $1'];
        if (activeOnly) {
          params.push(true);
          where.push(`z."isActive" = $${params.length}`);
        }
        const rows = await tx.query(
          `SELECT ${ZONE_GROUP_COLUMNS} ` +
            `FROM "ShippingZoneGroup" z WHERE ${where.join(' AND ')} ` +
            `ORDER BY z."createdAt" DESC, z.id DESC`,
          params,
        );
        return rows.map(mapShippingZoneGroupRow);
      },
      READ_OPTIONS,
    );
  }

  async findAllZoneGroups(tenantId: string): Promise<ShippingZoneGroupRow[]> {
    return this.findZoneGroups(tenantId, false);
  }

  async findActiveZoneGroups(
    tenantId: string,
  ): Promise<ShippingZoneGroupRow[]> {
    return this.findZoneGroups(tenantId, true);
  }

  // ---- Writes (packet17-E, 'shipping.writes') ----

  async createOption(
    tenantId: string,
    data: Record<string, unknown>,
  ): Promise<ShippingOptionRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const { sql, params } = buildInsert(
          'ShippingOption',
          'o',
          OPTION_COLUMNS,
          tenantId,
          data,
          OPTION_FIELDS,
        );
        try {
          const rows = await tx.query(sql, params);
          return mapShippingOptionRow(rows[0]);
        } catch (err) {
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  async updateOption(
    tenantId: string,
    id: string,
    data: Record<string, unknown>,
  ): Promise<ShippingOptionRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT o.id FROM "ShippingOption" o ` +
            `WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw codedError(
            'P2025',
            'Record to update not found (ShippingOption)',
          );
        }
        const { sql, params } = buildUpdate(
          'ShippingOption',
          'o',
          OPTION_COLUMNS,
          tenantId,
          id,
          data,
          OPTION_FIELDS,
        );
        try {
          const rows = await tx.query(sql, params);
          if (rows.length === 0) {
            throw codedError(
              'P2025',
              'Record to update not found (ShippingOption)',
            );
          }
          return mapShippingOptionRow(rows[0]);
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** Existence -> tenant-scoped order count -> DELETE RETURNING row. */
  async deleteOption(tenantId: string, id: string): Promise<ShippingOptionRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT o.id FROM "ShippingOption" o ` +
            `WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw codedError(
            'P2025',
            'Record to delete not found (ShippingOption)',
          );
        }
        const counts = await tx.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM "Order" ord ` +
            `WHERE ord.tenant_id = $1 AND ord."selectedShippingOptionId" = $2`,
          [tenantId, id],
        );
        if (counts[0].count > 0) {
          throw new ConflictException(
            'Cannot delete: shipping option is in use by active orders',
          );
        }
        const rows = await tx.query(
          `DELETE FROM "ShippingOption" AS o ` +
            `WHERE o.tenant_id = $1 AND o.id = $2 ` +
            `RETURNING ${OPTION_COLUMNS}`,
          [tenantId, id],
        );
        if (rows.length === 0) {
          throw codedError(
            'P2025',
            'Record to delete not found (ShippingOption)',
          );
        }
        return mapShippingOptionRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /** District-overlap probe, same message as the Prisma service check. */
  private async checkDistrictOverlap(
    tx: {
      query: (t: string, p?: unknown[]) => Promise<Record<string, unknown>[]>;
    },
    tenantId: string,
    districts: string[],
    excludeId?: string,
  ): Promise<void> {
    if (!districts.length) return;
    const params: unknown[] = [tenantId];
    let where = 'z.tenant_id = $1';
    if (excludeId) {
      params.push(excludeId);
      where += ` AND z.id <> $${params.length}`;
    }
    const existing = await tx.query(
      `SELECT z.id, z.label, z.districts FROM "ShippingZoneGroup" z WHERE ${where}`,
      params,
    );
    for (const group of existing) {
      const groupDistricts = group.districts as string[];
      const overlap = districts.filter((d) => groupDistricts.includes(d));
      if (overlap.length > 0) {
        throw new ConflictException(
          `Districts [${overlap.join(', ')}] already assigned to zone "${(group.label as string) || group.id}"`,
        );
      }
    }
  }

  async createZoneGroup(
    tenantId: string,
    data: Record<string, unknown>,
  ): Promise<ShippingZoneGroupRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await this.checkDistrictOverlap(
          tx,
          tenantId,
          data.districts as string[],
        );
        const { sql, params } = buildInsert(
          'ShippingZoneGroup',
          'z',
          ZONE_GROUP_COLUMNS,
          tenantId,
          data,
          ZONE_GROUP_FIELDS,
        );
        try {
          const rows = await tx.query(sql, params);
          return mapShippingZoneGroupRow(rows[0]);
        } catch (err) {
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Existence -> overlap (when districts provided) -> resolve()
   * (pure service logic: type/amount resolution + BadRequest, in the
   * Prisma check order) -> UPDATE.
   */
  async updateZoneGroup(
    tenantId: string,
    id: string,
    dto: Record<string, unknown>,
    resolve: (existing: ShippingZoneGroupRow) => Record<string, unknown>,
  ): Promise<ShippingZoneGroupRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT ${ZONE_GROUP_COLUMNS} FROM "ShippingZoneGroup" z ` +
            `WHERE z.tenant_id = $1 AND z.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw codedError(
            'P2025',
            'Record to update not found (ShippingZoneGroup)',
          );
        }
        if (dto.districts) {
          await this.checkDistrictOverlap(
            tx,
            tenantId,
            dto.districts as string[],
            id,
          );
        }
        const data = resolve(mapShippingZoneGroupRow(current[0]));
        const { sql, params } = buildUpdate(
          'ShippingZoneGroup',
          'z',
          ZONE_GROUP_COLUMNS,
          tenantId,
          id,
          data,
          ZONE_GROUP_FIELDS,
        );
        try {
          const rows = await tx.query(sql, params);
          if (rows.length === 0) {
            throw codedError(
              'P2025',
              'Record to update not found (ShippingZoneGroup)',
            );
          }
          return mapShippingZoneGroupRow(rows[0]);
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  async deleteZoneGroup(
    tenantId: string,
    id: string,
  ): Promise<ShippingZoneGroupRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `DELETE FROM "ShippingZoneGroup" AS z ` +
            `WHERE z.tenant_id = $1 AND z.id = $2 ` +
            `RETURNING ${ZONE_GROUP_COLUMNS}`,
          [tenantId, id],
        );
        if (rows.length === 0) {
          throw codedError(
            'P2025',
            'Record to delete not found (ShippingZoneGroup)',
          );
        }
        return mapShippingZoneGroupRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }
}
