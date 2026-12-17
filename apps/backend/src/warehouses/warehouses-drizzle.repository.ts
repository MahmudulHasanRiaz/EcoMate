import type { DatabaseService } from '../database/database.service';
import type {
  BinLocationRow,
  WarehouseRow,
} from '../database/schema/warehouse';

/**
 * Drizzle read path for warehouses (T2-prep, dual-path flag-off,
 * designations/categories pattern). READS ONLY, stock-adjacent
 * caution: this repository serves findAll/findOne and nothing else —
 * no warehouse, bin, zone/rack/shelf or stock write ever runs here;
 * every other WarehousesService method stays on Prisma.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps
 * in these tables: the tenant_id -> tenantId alias, TIMESTAMP(3)
 * without time zone (pg would otherwise parse in the process time
 * zone; `AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC
 * reading on any host TZ), the "WarehouseType" enum column (pg
 * returns it as the plain string Prisma returns), _count.binLocations
 * and the nested binLocations include. The pgTables in
 * database/schema/warehouse.ts remain the typed schema description;
 * WarehouseRow/BinLocationRow are their $inferSelect, so this file
 * cannot drift from them without a type error.
 *
 * The nested include is parent-first + one bounded bin query
 * ("warehouseId" = $id), never a relational deep join and never N+1,
 * both in one read-only tenant transaction. _count is a correlated
 * count over "BinLocation" with an explicit tenant predicate, in the
 * same statement as the parent row; it counts ALL bins of the
 * warehouse (active and inactive), exactly like Prisma's _count.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (RLS FORCE + tenant_isolation policy on
 * "Warehouse" and "BinLocation") AND every query carries an explicit
 * tenant_id = $1 predicate. The tenantId argument must come from
 * requireTenantId() (validated request context), never from request
 * input. Note the Prisma path has NO tenant filter in the query
 * itself — it relies on RLS alone; the explicit predicate here only
 * narrows to the same rows.
 *
 * Ordering: Prisma orders findAll by name alone and binLocations by
 * code alone, so tie order is unspecified there. `id ASC` is added
 * as the unique tiebreaker (skill rule) — it only orders rows whose
 * sort key ties. (Bin code is unique per warehouse, so the bin
 * tiebreaker is unreachable in practice; it keeps the ordering
 * total regardless.)
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'warehouses.reads' closure flag off is the rollback. Selection
 * lives in WarehousesService via ClosureFlagsService; this
 * repository is flag-agnostic. One known error-shape difference: an
 * invalid `type` value is rejected by Prisma client-side validation
 * on the Prisma path, while here Postgres rejects it as an invalid
 * "WarehouseType" enum input — both fail the request, neither
 * silently returns rows.
 */

/**
 * Column list in Prisma model order, aliased to Prisma field names so
 * the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names. logoUrl/hours precede isActive to
 * match the Prisma model order (physically they were appended last
 * by migration 20261203230000).
 */
const WAREHOUSE_COLUMNS = [
  'w.tenant_id AS "tenantId"',
  'w.id',
  'w.name',
  'w.slug',
  'w."type"',
  'w.address',
  'w.city',
  'w.country',
  'w.phone',
  'w.email',
  'w."logoUrl"',
  'w.hours',
  'w."isActive"',
  `(w."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(w."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

/** BinLocation columns in Prisma model order (no updatedAt exists). */
const BIN_LOCATION_COLUMNS = [
  'b.tenant_id AS "tenantId"',
  'b.id',
  'b."warehouseId"',
  'b.code',
  'b."zoneId"',
  'b."rackId"',
  'b."shelfId"',
  'b."isActive"',
  `(b."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
].join(', ');

/**
 * _count.binLocations as a correlated subquery. count(*) is bigint;
 * ::text pins the wire type and Number() restores the JS number
 * Prisma's _count returns (exact to 2^53, far beyond any bin count).
 */
const BIN_LOCATIONS_COUNT =
  `(SELECT count(*)::text FROM "BinLocation" b ` +
  `WHERE b.tenant_id = $1 AND b."warehouseId" = w.id) ` +
  `AS "binLocationsCount"`;

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

/** Map one raw tx.query row to the exact Prisma Warehouse row shape. */
export function mapWarehouseRow(
  row: Record<string, unknown>,
): WarehouseRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    slug: row.slug as string,
    type: row.type as WarehouseRow['type'],
    address: row.address as string | null,
    city: row.city as string | null,
    country: row.country as string,
    phone: row.phone as string | null,
    email: row.email as string | null,
    logoUrl: row.logoUrl as string | null,
    hours: row.hours as string | null,
    isActive: row.isActive as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Map one raw tx.query row to the exact Prisma BinLocation shape. */
export function mapBinLocationRow(
  row: Record<string, unknown>,
): BinLocationRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    warehouseId: row.warehouseId as string,
    code: row.code as string,
    zoneId: row.zoneId as string | null,
    rackId: row.rackId as string | null,
    shelfId: row.shelfId as string | null,
    isActive: row.isActive as boolean,
    createdAt: toDate(row.createdAt),
  };
}

/** findAll row: Prisma include { _count: { select: { binLocations } } }. */
export type WarehouseListRow = WarehouseRow & {
  _count: { binLocations: number };
};

/** findOne row: Prisma include { binLocations: { orderBy: code asc } }. */
export type WarehouseDetailRow = WarehouseRow & {
  binLocations: BinLocationRow[];
};

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export class WarehousesDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  /**
   * Full list in one read-only tenant transaction. Mirrors the Prisma
   * findAll exactly: a truthy `type` filters type = $type AND
   * isActive = true (inactive warehouses of that type are excluded);
   * no type (undefined or empty string, the service's `if (type)`
   * test) means no filter at all — inactive warehouses included.
   * Name asc, bare array, no pagination/meta.
   */
  async findAll(
    tenantId: string,
    type?: string,
  ): Promise<WarehouseListRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['w.tenant_id = $1'];
        if (type) {
          params.push(type);
          where.push(`w."type" = $${params.length}`);
          params.push(true);
          where.push(`w."isActive" = $${params.length}`);
        }
        const rows = await tx.query(
          `SELECT ${WAREHOUSE_COLUMNS}, ${BIN_LOCATIONS_COUNT} ` +
            `FROM "Warehouse" w WHERE ${where.join(' AND ')} ` +
            `ORDER BY w.name ASC, w.id ASC`,
          params,
        );
        return rows.map((row) => ({
          ...mapWarehouseRow(row),
          _count: { binLocations: Number(row.binLocationsCount ?? 0) },
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single row by id within the tenant, with binLocations ordered
   * code asc (all bins, active and inactive — Prisma's include has
   * no isActive filter), or null (service throws the identical 404).
   * The bin query runs only when the warehouse exists, in the same
   * read-only tenant transaction.
   */
  async findOne(
    tenantId: string,
    id: string,
  ): Promise<WarehouseDetailRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${WAREHOUSE_COLUMNS} FROM "Warehouse" w ` +
            `WHERE w.tenant_id = $1 AND w.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;

        const binRows = await tx.query(
          `SELECT ${BIN_LOCATION_COLUMNS} FROM "BinLocation" b ` +
            `WHERE b.tenant_id = $1 AND b."warehouseId" = $2 ` +
            `ORDER BY b.code ASC, b.id ASC`,
          [tenantId, id],
        );

        return {
          ...mapWarehouseRow(rows[0]),
          binLocations: binRows.map(mapBinLocationRow),
        };
      },
      READ_OPTIONS,
    );
  }
}
