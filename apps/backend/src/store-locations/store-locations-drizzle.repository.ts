import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for store-locations (packet4, dual-path flag-off,
 * tags/brands pattern). Writes (packet17-E, 'store-locations.writes'):
 * create/update/remove, one read-write withTenant tx each, existence
 * folded in; missing/other-tenant throws P2025 (service -> 404).
 * No unique/FK references StoreLocation. Service toData normalisation
 * (blank->null, socials filter, openingDate Date) is shared by both
 * paths; socials binds ::jsonb, openingDate ISO ::timestamptz UTC.
 *
 * Parameterized pure SQL on tx.query (SQL-first, DECISIONS/PLAN-v3
 * §1.5): $1-placeholder SQL is the shared truth a future Rust/SQLx
 * service reuses verbatim, with exact control over shape traps:
 * tenant_id -> tenantId alias, TIMESTAMP(3) without time zone
 * (`AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC reading
 * on any host TZ), nullable openingDate (null stays null), and
 * `socials` JSONB (pg returns the parsed value; SQL NULL -> null,
 * matching Prisma's Json? read — DbNull/JsonNull both surface null).
 * No Decimal columns on StoreLocation.
 *
 * No database/schema/store-location.ts yet; row declared here in
 * Prisma model order (schema.prisma StoreLocation, table
 * "StoreLocation", baseline migration 0001; FORCE RLS +
 * tenant_isolation in 0002), to be checked against that schema file
 * at integration (golden proof, DEC-22).
 *
 * Tenant isolation defence-in-depth: withTenant sets tx-local
 * app.tenant_id (RLS) AND every query carries tenant_id = $1.
 * tenantId must come from requireTenantId(), never request input.
 * Prisma path has no tenant filter (RLS alone); explicit predicate
 * only narrows to the same rows.
 *
 * @Public caveat: findAllPublic/findOnePublic are @Public routes.
 * Like brands/cms-pages public reads, they rely on tenant-context
 * middleware (domain resolution) minting context before the service;
 * flag-on with no context throws (requireTenantId) rather than
 * leaking/falling back — see service. Flag-off Prisma behaviour is
 * unchanged.
 *
 * Errors surface; no silent Prisma fallback. Rollback = flag off.
 * Selection lives in StoreLocationsService; this repo is flag-agnostic.
 */
export interface StoreLocationRow {
  tenantId: string;
  id: string;
  name: string;
  type: string;
  address: string;
  city: string | null;
  district: string | null;
  phone: string | null;
  email: string | null;
  hours: string | null;
  mapUrl: string | null;
  socials: unknown;
  photo: string | null;
  comingSoon: boolean;
  openingDate: Date | null;
  isActive: boolean;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
}

const COLUMNS = [
  's.tenant_id AS "tenantId"',
  's.id',
  's.name',
  's.type',
  's.address',
  's.city',
  's.district',
  's.phone',
  's.email',
  's.hours',
  's."mapUrl"',
  's.socials',
  's.photo',
  's."comingSoon"',
  `(s."openingDate" AT TIME ZONE 'UTC') AS "openingDate"`,
  's."isActive"',
  's."sortOrder"',
  `(s."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(s."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}
function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

export function mapStoreLocationRow(
  row: Record<string, unknown>,
): StoreLocationRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    type: row.type as string,
    address: row.address as string,
    city: (row.city as string | null) ?? null,
    district: (row.district as string | null) ?? null,
    phone: (row.phone as string | null) ?? null,
    email: (row.email as string | null) ?? null,
    hours: (row.hours as string | null) ?? null,
    mapUrl: (row.mapUrl as string | null) ?? null,
    socials: row.socials ?? null,
    photo: (row.photo as string | null) ?? null,
    comingSoon: row.comingSoon as boolean,
    openingDate: toDateOrNull(row.openingDate),
    isActive: row.isActive as boolean,
    sortOrder: row.sortOrder as number,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_FIELDS: readonly WriteField[] = [
  ['name', 'name'],
  ['type', 'type'],
  ['address', 'address'],
  ['city', 'city'],
  ['district', 'district'],
  ['phone', 'phone'],
  ['email', 'email'],
  ['hours', 'hours'],
  ['mapUrl', '"mapUrl"'],
  ['socials', 'socials', 'json'],
  ['photo', 'photo'],
  ['comingSoon', '"comingSoon"'],
  ['openingDate', '"openingDate"', 'date'],
  ['isActive', '"isActive"'],
  ['sortOrder', '"sortOrder"'],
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

export class StoreLocationsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Public list: isActive only, sortOrder asc, createdAt asc (+id tiebreak). */
  async findAllPublic(tenantId: string): Promise<StoreLocationRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${COLUMNS} FROM "StoreLocation" s ` +
            `WHERE s.tenant_id = $1 AND s."isActive" = $2 ` +
            `ORDER BY s."sortOrder" ASC, s."createdAt" ASC, s.id ASC`,
          [tenantId, true],
        );
        return rows.map(mapStoreLocationRow);
      },
      READ_OPTIONS,
    );
  }

  /** Public single: inactive = null (service throws identical 404). */
  async findOnePublic(
    tenantId: string,
    id: string,
  ): Promise<StoreLocationRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${COLUMNS} FROM "StoreLocation" s ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 AND s."isActive" = $3 LIMIT 1`,
          [tenantId, id, true],
        );
        return rows.length > 0 ? mapStoreLocationRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /** Admin list: all rows, sortOrder asc, createdAt desc (+id tiebreak). */
  async findAllAdmin(tenantId: string): Promise<StoreLocationRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${COLUMNS} FROM "StoreLocation" s ` +
            `WHERE s.tenant_id = $1 ` +
            `ORDER BY s."sortOrder" ASC, s."createdAt" DESC, s.id ASC`,
          [tenantId],
        );
        return rows.map(mapStoreLocationRow);
      },
      READ_OPTIONS,
    );
  }

  /** Admin single regardless of isActive; wrong tenant = null. */
  async findOneAdmin(
    tenantId: string,
    id: string,
  ): Promise<StoreLocationRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${COLUMNS} FROM "StoreLocation" s ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0 ? mapStoreLocationRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  // ---- Writes (packet17-E, 'store-locations.writes') ----

  async create(
    tenantId: string,
    data: Record<string, unknown>,
  ): Promise<StoreLocationRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const { sql, params } = buildInsert(
          'StoreLocation',
          's',
          COLUMNS,
          tenantId,
          data,
          WRITE_FIELDS,
        );
        try {
          const rows = await tx.query(sql, params);
          return mapStoreLocationRow(rows[0]);
        } catch (err) {
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  async update(
    tenantId: string,
    id: string,
    data: Record<string, unknown>,
  ): Promise<StoreLocationRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT s.id FROM "StoreLocation" s ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw codedError(
            'P2025',
            'Record to update not found (StoreLocation)',
          );
        }
        const { sql, params } = buildUpdate(
          'StoreLocation',
          's',
          COLUMNS,
          tenantId,
          id,
          data,
          WRITE_FIELDS,
        );
        try {
          const rows = await tx.query(sql, params);
          if (rows.length === 0) {
            throw codedError(
              'P2025',
              'Record to update not found (StoreLocation)',
            );
          }
          return mapStoreLocationRow(rows[0]);
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  async remove(tenantId: string, id: string): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `DELETE FROM "StoreLocation" AS s ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 RETURNING s.id`,
          [tenantId, id],
        );
        if (rows.length === 0) {
          throw codedError(
            'P2025',
            'Record to delete not found (StoreLocation)',
          );
        }
      },
      WRITE_OPTIONS,
    );
  }
}
