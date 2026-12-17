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
 * Packet14-E expansion (same 'warehouses.reads' closure): findAllBins,
 * listBinLocations, listZones/listRacks/listShelves (parent-first IN
 * assembly, never nested relational) and the zone/rack/shelf
 * existence/duplicate guard reads inside create/update/delete.
 * Guard reads were never atomic with their Prisma write (separate
 * statements, READ COMMITTED, no lock held), so serving them from
 * the read-only tenant tx changes no semantics; the write itself,
 * bin move/delete guards (stock-adjacent) and warehouse slug guards
 * stay on Prisma. Nested bins in hierarchy lists are full
 * BinLocation rows (Prisma `bins: true`), order unspecified there;
 * code/id order pins a deterministic one.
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


/** Escape LIKE/ILIKE wildcards so a search term matches literally. */
export function escapeWarehouseLike(value: string): string {
  return value.replace(/[%_\\]/g, (c) => `\\${c}`);
}

export interface ZoneRow {
  tenantId: string; id: string; warehouseId: string; name: string;
  isActive: boolean; createdAt: Date; updatedAt: Date;
}
export interface RackRow {
  tenantId: string; id: string; zoneId: string; name: string;
  isActive: boolean; createdAt: Date; updatedAt: Date;
}
export interface ShelfRow {
  tenantId: string; id: string; rackId: string; name: string;
  isActive: boolean; createdAt: Date; updatedAt: Date;
}

const ZONE_COLUMNS = [
  'tenant_id AS "tenantId"', 'id', '"warehouseId"', 'name', '"isActive"',
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');
const RACK_COLUMNS = [
  'tenant_id AS "tenantId"', 'id', '"zoneId"', 'name', '"isActive"',
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');
const SHELF_COLUMNS = [
  'tenant_id AS "tenantId"', 'id', '"rackId"', 'name', '"isActive"',
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function mapZoneRow(r: Record<string, unknown>): ZoneRow {
  return { tenantId: r.tenantId as string, id: r.id as string,
    warehouseId: r.warehouseId as string, name: r.name as string,
    isActive: r.isActive as boolean, createdAt: toDate(r.createdAt),
    updatedAt: toDate(r.updatedAt) };
}
function mapRackRow(r: Record<string, unknown>): RackRow {
  return { tenantId: r.tenantId as string, id: r.id as string,
    zoneId: r.zoneId as string, name: r.name as string,
    isActive: r.isActive as boolean, createdAt: toDate(r.createdAt),
    updatedAt: toDate(r.updatedAt) };
}
function mapShelfRow(r: Record<string, unknown>): ShelfRow {
  return { tenantId: r.tenantId as string, id: r.id as string,
    rackId: r.rackId as string, name: r.name as string,
    isActive: r.isActive as boolean, createdAt: toDate(r.createdAt),
    updatedAt: toDate(r.updatedAt) };
}

type Tx = { query: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]> };

async function binsFor(tx: Tx, tenantId: string, column: string, ids: string[]) {
  if (!ids.length) return new Map<string, BinLocationRow[]>();
  const rows = await tx.query(
    `SELECT ${BIN_LOCATION_COLUMNS} FROM "BinLocation" b ` +
      `WHERE b.tenant_id = $1 AND b."${column}" = ANY($2) ` +
      `ORDER BY b.code ASC, b.id ASC`,
    [tenantId, ids],
  );
  const by = new Map<string, BinLocationRow[]>();
  for (const row of rows) {
    const bin = mapBinLocationRow(row);
    const key = bin[column as 'zoneId' | 'rackId' | 'shelfId'] as string;
    const list = by.get(key) ?? [];
    list.push(bin);
    by.set(key, list);
  }
  return by;
}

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

  /** findAllBins: filtered bins + warehouse/zone/rack/shelf {id,name}. */
  async findAllBins(
    tenantId: string,
    filters: { warehouseId?: string; search?: string; isActive?: string;
      zoneId?: string; rackId?: string; shelfId?: string },
  ) {
    return this.database.withTenant(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      const where = ['b.tenant_id = $1'];
      const eq = (col: string, v: unknown) => {
        params.push(v); where.push(`b."${col}" = $${params.length}`);
      };
      if (filters.warehouseId) eq('warehouseId', filters.warehouseId);
      if (filters.search) {
        params.push(`%${escapeWarehouseLike(filters.search)}%`);
        where.push(`b.code ILIKE $${params.length} ESCAPE '\\'`);
      }
      if (filters.isActive !== undefined) eq('isActive', filters.isActive === 'true');
      if (filters.zoneId) eq('zoneId', filters.zoneId);
      if (filters.rackId) eq('rackId', filters.rackId);
      if (filters.shelfId) eq('shelfId', filters.shelfId);
      const rows = await tx.query(
        `SELECT ${BIN_LOCATION_COLUMNS}, ` +
          `w.id AS "warehouse__id", w.name AS "warehouse__name", ` +
          `z.id AS "zone__id", z.name AS "zone__name", ` +
          `r.id AS "rack__id", r.name AS "rack__name", ` +
          `sh.id AS "shelf__id", sh.name AS "shelf__name" ` +
          `FROM "BinLocation" b ` +
          `JOIN "Warehouse" w ON w.id = b."warehouseId" AND w.tenant_id = $1 ` +
          `LEFT JOIN "Zone" z ON z.id = b."zoneId" AND z.tenant_id = $1 ` +
          `LEFT JOIN "Rack" r ON r.id = b."rackId" AND r.tenant_id = $1 ` +
          `LEFT JOIN "Shelf" sh ON sh.id = b."shelfId" AND sh.tenant_id = $1 ` +
          `WHERE ${where.join(' AND ')} ORDER BY b.code ASC, b.id ASC`,
        params,
      );
      const rel = (row: Record<string, unknown>, p: string) =>
        row[`${p}__id`] == null ? null
          : { id: row[`${p}__id`] as string, name: row[`${p}__name`] as string };
      return rows.map((row) => ({
        ...mapBinLocationRow(row),
        warehouse: rel(row, 'warehouse'),
        zone: rel(row, 'zone'),
        rack: rel(row, 'rack'),
        shelf: rel(row, 'shelf'),
      }));
    }, READ_OPTIONS);
  }

  /** listBinLocations: bins of one warehouse + zone/rack/shelf {id,name}. */
  async listBinLocations(tenantId: string, warehouseId: string) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${BIN_LOCATION_COLUMNS}, ` +
          `z.id AS "zone__id", z.name AS "zone__name", ` +
          `r.id AS "rack__id", r.name AS "rack__name", ` +
          `sh.id AS "shelf__id", sh.name AS "shelf__name" ` +
          `FROM "BinLocation" b ` +
          `LEFT JOIN "Zone" z ON z.id = b."zoneId" AND z.tenant_id = $1 ` +
          `LEFT JOIN "Rack" r ON r.id = b."rackId" AND r.tenant_id = $1 ` +
          `LEFT JOIN "Shelf" sh ON sh.id = b."shelfId" AND sh.tenant_id = $1 ` +
          `WHERE b.tenant_id = $1 AND b."warehouseId" = $2 ` +
          `ORDER BY b.code ASC, b.id ASC`,
        [tenantId, warehouseId],
      );
      const rel = (row: Record<string, unknown>, p: string) =>
        row[`${p}__id`] == null ? null
          : { id: row[`${p}__id`] as string, name: row[`${p}__name`] as string };
      return rows.map((row) => ({
        ...mapBinLocationRow(row),
        zone: rel(row, 'zone'),
        rack: rel(row, 'rack'),
        shelf: rel(row, 'shelf'),
      }));
    }, READ_OPTIONS);
  }

  /** listZones: zones -> racks -> shelves -> bins, parent-first IN. */
  async listZones(tenantId: string, warehouseId: string) {
    return this.database.withTenant(tenantId, async (tx) => {
      const zoneRows = await tx.query(
        `SELECT ${ZONE_COLUMNS} FROM "Zone" WHERE tenant_id = $1 ` +
          `AND "warehouseId" = $2 ORDER BY name ASC, id ASC`,
        [tenantId, warehouseId],
      );
      const zones = zoneRows.map(mapZoneRow);
      const rackRows = zones.length ? await tx.query(
        `SELECT ${RACK_COLUMNS} FROM "Rack" WHERE tenant_id = $1 ` +
          `AND "zoneId" = ANY($2) ORDER BY name ASC, id ASC`,
        [tenantId, zones.map((z) => z.id)],
      ) : [];
      const racks = rackRows.map(mapRackRow);
      const shelfRows = racks.length ? await tx.query(
        `SELECT ${SHELF_COLUMNS} FROM "Shelf" WHERE tenant_id = $1 ` +
          `AND "rackId" = ANY($2) ORDER BY name ASC, id ASC`,
        [tenantId, racks.map((r) => r.id)],
      ) : [];
      const shelves = shelfRows.map(mapShelfRow);
      const binsByShelf = await binsFor(tx, tenantId, 'shelfId', shelves.map((x) => x.id));
      const shelvesByRack = new Map<string, unknown[]>();
      for (const shelf of shelves) {
        const list = shelvesByRack.get(shelf.rackId) ?? [];
        list.push({ ...shelf, bins: binsByShelf.get(shelf.id) ?? [] });
        shelvesByRack.set(shelf.rackId, list);
      }
      const racksByZone = new Map<string, unknown[]>();
      for (const rack of racks) {
        const list = racksByZone.get(rack.zoneId) ?? [];
        list.push({ ...rack, shelves: shelvesByRack.get(rack.id) ?? [] });
        racksByZone.set(rack.zoneId, list);
      }
      return zones.map((zone) => ({ ...zone, racks: racksByZone.get(zone.id) ?? [] }));
    }, READ_OPTIONS);
  }

  /** listRacks: racks -> shelves -> bins, parent-first IN. */
  async listRacks(tenantId: string, zoneId: string) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rackRows = await tx.query(
        `SELECT ${RACK_COLUMNS} FROM "Rack" WHERE tenant_id = $1 ` +
          `AND "zoneId" = $2 ORDER BY name ASC, id ASC`,
        [tenantId, zoneId],
      );
      const racks = rackRows.map(mapRackRow);
      const shelfRows = racks.length ? await tx.query(
        `SELECT ${SHELF_COLUMNS} FROM "Shelf" WHERE tenant_id = $1 ` +
          `AND "rackId" = ANY($2) ORDER BY name ASC, id ASC`,
        [tenantId, racks.map((r) => r.id)],
      ) : [];
      const shelves = shelfRows.map(mapShelfRow);
      const binsByShelf = await binsFor(tx, tenantId, 'shelfId', shelves.map((x) => x.id));
      const shelvesByRack = new Map<string, unknown[]>();
      for (const shelf of shelves) {
        const list = shelvesByRack.get(shelf.rackId) ?? [];
        list.push({ ...shelf, bins: binsByShelf.get(shelf.id) ?? [] });
        shelvesByRack.set(shelf.rackId, list);
      }
      return racks.map((rack) => ({ ...rack, shelves: shelvesByRack.get(rack.id) ?? [] }));
    }, READ_OPTIONS);
  }

  /** listShelves: shelves -> bins, parent-first IN. */
  async listShelves(tenantId: string, rackId: string) {
    return this.database.withTenant(tenantId, async (tx) => {
      const shelfRows = await tx.query(
        `SELECT ${SHELF_COLUMNS} FROM "Shelf" WHERE tenant_id = $1 ` +
          `AND "rackId" = $2 ORDER BY name ASC, id ASC`,
        [tenantId, rackId],
      );
      const shelves = shelfRows.map(mapShelfRow);
      const binsByShelf = await binsFor(tx, tenantId, 'shelfId', shelves.map((x) => x.id));
      return shelves.map((shelf) => ({ ...shelf, bins: binsByShelf.get(shelf.id) ?? [] }));
    }, READ_OPTIONS);
  }

  /* ── Hierarchy guard reads (packet14-E; writes stay Prisma) ── */

  async zoneById(tenantId: string, id: string): Promise<ZoneRow | null> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${ZONE_COLUMNS} FROM "Zone" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, id]);
      return rows[0] ? mapZoneRow(rows[0]) : null;
    }, READ_OPTIONS);
  }

  async zoneByWarehouseName(tenantId: string, warehouseId: string, name: string): Promise<ZoneRow | null> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${ZONE_COLUMNS} FROM "Zone" WHERE tenant_id = $1 ` +
          `AND "warehouseId" = $2 AND name = $3 LIMIT 1`,
        [tenantId, warehouseId, name]);
      return rows[0] ? mapZoneRow(rows[0]) : null;
    }, READ_OPTIONS);
  }

  /** deleteZone guard shape: zone + racks/bins {id} lists. */
  async zoneDeleteGuard(tenantId: string, id: string) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${ZONE_COLUMNS} FROM "Zone" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, id]);
      if (!rows[0]) return null;
      const racks = await tx.query(
        `SELECT id FROM "Rack" WHERE tenant_id = $1 AND "zoneId" = $2 ORDER BY id ASC`,
        [tenantId, id]);
      const bins = await tx.query(
        `SELECT id FROM "BinLocation" WHERE tenant_id = $1 AND "zoneId" = $2 ORDER BY id ASC`,
        [tenantId, id]);
      return { ...mapZoneRow(rows[0]),
        racks: racks.map((r) => ({ id: r.id as string })),
        bins: bins.map((r) => ({ id: r.id as string })) };
    }, READ_OPTIONS);
  }

  async rackById(tenantId: string, id: string): Promise<RackRow | null> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${RACK_COLUMNS} FROM "Rack" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, id]);
      return rows[0] ? mapRackRow(rows[0]) : null;
    }, READ_OPTIONS);
  }

  async rackByZoneName(tenantId: string, zoneId: string, name: string): Promise<RackRow | null> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${RACK_COLUMNS} FROM "Rack" WHERE tenant_id = $1 ` +
          `AND "zoneId" = $2 AND name = $3 LIMIT 1`,
        [tenantId, zoneId, name]);
      return rows[0] ? mapRackRow(rows[0]) : null;
    }, READ_OPTIONS);
  }

  async rackDeleteGuard(tenantId: string, id: string) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${RACK_COLUMNS} FROM "Rack" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, id]);
      if (!rows[0]) return null;
      const shelves = await tx.query(
        `SELECT id FROM "Shelf" WHERE tenant_id = $1 AND "rackId" = $2 ORDER BY id ASC`,
        [tenantId, id]);
      const bins = await tx.query(
        `SELECT id FROM "BinLocation" WHERE tenant_id = $1 AND "rackId" = $2 ORDER BY id ASC`,
        [tenantId, id]);
      return { ...mapRackRow(rows[0]),
        shelves: shelves.map((r) => ({ id: r.id as string })),
        bins: bins.map((r) => ({ id: r.id as string })) };
    }, READ_OPTIONS);
  }

  async shelfById(tenantId: string, id: string): Promise<ShelfRow | null> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${SHELF_COLUMNS} FROM "Shelf" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, id]);
      return rows[0] ? mapShelfRow(rows[0]) : null;
    }, READ_OPTIONS);
  }

  async shelfByRackName(tenantId: string, rackId: string, name: string): Promise<ShelfRow | null> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${SHELF_COLUMNS} FROM "Shelf" WHERE tenant_id = $1 ` +
          `AND "rackId" = $2 AND name = $3 LIMIT 1`,
        [tenantId, rackId, name]);
      return rows[0] ? mapShelfRow(rows[0]) : null;
    }, READ_OPTIONS);
  }

  async shelfDeleteGuard(tenantId: string, id: string) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${SHELF_COLUMNS} FROM "Shelf" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, id]);
      if (!rows[0]) return null;
      const bins = await tx.query(
        `SELECT id FROM "BinLocation" WHERE tenant_id = $1 AND "shelfId" = $2 ORDER BY id ASC`,
        [tenantId, id]);
      return { ...mapShelfRow(rows[0]),
        bins: bins.map((r) => ({ id: r.id as string })) };
    }, READ_OPTIONS);
  }
}
