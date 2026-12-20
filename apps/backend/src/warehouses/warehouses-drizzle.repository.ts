import { randomUUID } from 'node:crypto';
import { ConflictException, NotFoundException } from '@nestjs/common';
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
 * Writes (packet18a, 'warehouses.writes', categories pattern):
 * warehouse create/update/remove, bin create, zone/rack/shelf
 * create/update/delete — each ONE read-write withTenant tx folding
 * the Prisma path's slug/code/name duplicate, existence and
 * delete-guard pre-checks into the same transaction as the write.
 * 23505 -> coded P2002 raw, 23503 -> coded P2003 (service maps
 * warehouse-delete P2003 to its BadRequest, as on the Prisma path),
 * missing/other-tenant update/delete -> P2025 (service maps to
 * NotFound). FK parents are existence-checked inside the tenant
 * (missing/other-tenant -> P2003, the Prisma FK error shape) so a
 * write can never reference another tenant's warehouse/zone/rack/
 * shelf. id app-generated; createdAt=updatedAt=(now() AT TIME ZONE
 * 'UTC') on insert (BinLocation has no updatedAt); updatedAt bumped
 * on update incl. empty-data; undefined stripped, explicit null
 * binds NULL. Packet35-B 'warehouses.bin-manage' converts the
 * formerly pinned updateBinLocation (warehouse move) and
 * deleteBinLocation (physical-inventory / reservation-allocation
 * / product / variant guards), each whole op one withTenant tx,
 * bin row FOR UPDATE (hardening: guard+write atomic vs a
 * concurrent bin edit; stock inserts still FK-race exactly as
 * Prisma). No stock quantity is written. Flag OFF, fail-to-Prisma;
 * registry + env companions coordinator-owned. Combo-component
 * reservation allocations are NOT guard-checked, exactly as the
 * Prisma twin (FK error surfaces if present).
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


const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === 'P2025') throw err;
  if (code === '23505') {
    throw codedError('P2002', 'Unique constraint failed (Warehouses)', err);
  }
  if (code === '23503') {
    throw codedError('P2003', 'Foreign key constraint failed (Warehouses)', err);
  }
  throw err;
}

const ZONE_COLUMNS_Z = [
  'z.tenant_id AS "tenantId"', 'z.id', 'z."warehouseId"', 'z.name',
  'z."isActive"', `(z."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(z."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');
const RACK_COLUMNS_R = [
  'r.tenant_id AS "tenantId"', 'r.id', 'r."zoneId"', 'r.name',
  'r."isActive"', `(r."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(r."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');
const SHELF_COLUMNS_SH = [
  'sh.tenant_id AS "tenantId"', 'sh.id', 'sh."rackId"', 'sh.name',
  'sh."isActive"', `(sh."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(sh."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

/** FK parent must exist inside this tenant, else Prisma-shaped P2003. */
async function assertParentInTenant(
  tx: Tx,
  table: 'Warehouse' | 'Zone' | 'Rack' | 'Shelf',
  tenantId: string,
  id: string,
): Promise<void> {
  const rows = await tx.query(
    `SELECT id FROM "${table}" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
    [tenantId, id],
  );
  if (rows.length === 0) {
    throw codedError(
      'P2003',
      `Foreign key constraint failed (${table} not found in tenant)`,
    );
  }
}

export interface WarehouseWriteInput {
  name?: string;
  slug?: string;
  type?: string;
  address?: string | null;
  city?: string | null;
  country?: string;
  phone?: string | null;
  email?: string | null;
  isActive?: boolean;
}
export interface BinCreateInput {
  code: string;
  zoneId?: string;
  rackId?: string;
  shelfId?: string;
}
export interface HierarchyWriteInput {
  name?: string;
  isActive?: boolean;
  zoneId?: string;
  rackId?: string;
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export class WarehousesDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant' | 'readTenantPipelined'>,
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
    const params: unknown[] = [tenantId];
    const where = ['w.tenant_id = $1'];
    if (type) {
      params.push(type);
      where.push(`w."type" = $${params.length}`);
      params.push(true);
      where.push(`w."isActive" = $${params.length}`);
    }
    const rows = await this.database.readTenantPipelined(tenantId, {
      text:
        `SELECT ${WAREHOUSE_COLUMNS}, ${BIN_LOCATIONS_COUNT} ` +
        `FROM "Warehouse" w WHERE ${where.join(' AND ')} ` +
        `ORDER BY w.name ASC, w.id ASC`,
      params,
      preparedName: type
        ? 'warehouses_find_all_type_v1'
        : 'warehouses_find_all_v1',
    });
    return rows.map((row) => ({
      ...mapWarehouseRow(row),
      _count: { binLocations: Number(row.binLocationsCount ?? 0) },
    }));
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
    const rows = await this.database.readTenantPipelined(tenantId, {
      text:
        `SELECT ${WAREHOUSE_COLUMNS} FROM "Warehouse" w ` +
        `WHERE w.tenant_id = $1 AND w.id = $2 LIMIT 1`,
      params: [tenantId, id],
      preparedName: 'warehouses_find_one_v1',
    });
    if (rows.length === 0) return null;
    const binRows = await this.database.readTenantPipelined(tenantId, {
      text:
        `SELECT ${BIN_LOCATION_COLUMNS} FROM "BinLocation" b ` +
        `WHERE b.tenant_id = $1 AND b."warehouseId" = $2 ` +
        `ORDER BY b.code ASC, b.id ASC`,
      params: [tenantId, id],
      preparedName: 'warehouses_find_one_bins_v1',
    });
    return {
      ...mapWarehouseRow(rows[0]),
      binLocations: binRows.map(mapBinLocationRow),
    };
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

  /* ── Writes (packet18a, 'warehouses.writes') ── */

  /** create leg: slug pre-check + INSERT, one tx. */
  async createWarehouse(
    tenantId: string,
    input: WarehouseWriteInput & { name: string; slug: string },
  ): Promise<WarehouseRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const existing = await tx.query(
        `SELECT w.id FROM "Warehouse" w ` +
          `WHERE w.tenant_id = $1 AND w.slug = $2 LIMIT 1`,
        [tenantId, input.slug],
      );
      if (existing.length > 0) {
        throw new ConflictException('Warehouse slug already exists');
      }
      try {
        const rows = await tx.query(
          `INSERT INTO "Warehouse" AS w ` +
            `(tenant_id, id, name, slug, "type", address, city, country, ` +
            `phone, email, "logoUrl", hours, "isActive", ` +
            `"createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, NULL, ` +
            `$11, ${NOW_UTC}, ${NOW_UTC}) RETURNING ${WAREHOUSE_COLUMNS}`,
          [
            tenantId, randomUUID(), input.name, input.slug,
            input.type ?? 'main', input.address ?? null,
            input.city ?? null, input.country ?? 'Bangladesh',
            input.phone ?? null, input.email ?? null,
            input.isActive ?? true,
          ],
        );
        return mapWarehouseRow(rows[0]);
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  /** update leg: existence (P2025) -> slug dup -> UPDATE, one tx. */
  async updateWarehouse(
    tenantId: string,
    id: string,
    input: WarehouseWriteInput,
  ): Promise<WarehouseRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const current = await tx.query(
        `SELECT w.id FROM "Warehouse" w ` +
          `WHERE w.tenant_id = $1 AND w.id = $2 LIMIT 1`,
        [tenantId, id],
      );
      if (current.length === 0) {
        throw codedError('P2025', 'Record to update not found (Warehouse)');
      }
      if (input.slug) {
        const existing = await tx.query(
          `SELECT w.id FROM "Warehouse" w ` +
            `WHERE w.tenant_id = $1 AND w.slug = $2 LIMIT 1`,
          [tenantId, input.slug],
        );
        if (existing.length > 0 && existing[0].id !== id) {
          throw new ConflictException('Warehouse slug already exists');
        }
      }
      const sets: string[] = [];
      const params: unknown[] = [tenantId, id];
      const fields: Array<[keyof WarehouseWriteInput, string]> = [
        ['name', 'name'], ['slug', 'slug'], ['type', '"type"'],
        ['address', 'address'], ['city', 'city'], ['country', 'country'],
        ['phone', 'phone'], ['email', 'email'], ['isActive', '"isActive"'],
      ];
      for (const [key, column] of fields) {
        if (input[key] !== undefined) {
          params.push(input[key]);
          sets.push(`${column} = $${params.length}`);
        }
      }
      sets.push(`"updatedAt" = ${NOW_UTC}`);
      try {
        const rows = await tx.query(
          `UPDATE "Warehouse" AS w SET ${sets.join(', ')} ` +
            `WHERE w.tenant_id = $1 AND w.id = $2 ` +
            `RETURNING ${WAREHOUSE_COLUMNS}`,
          params,
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (Warehouse)');
        }
        return mapWarehouseRow(rows[0]);
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  /**
   * remove leg: existence (P2025) -> DELETE ... RETURNING, one tx.
   * Referenced warehouse (stock/bins/history FK) -> P2003, service
   * maps to its BadRequest exactly as on the Prisma path.
   */
  async removeWarehouse(
    tenantId: string,
    id: string,
  ): Promise<WarehouseRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const current = await tx.query(
        `SELECT w.id FROM "Warehouse" w ` +
          `WHERE w.tenant_id = $1 AND w.id = $2 LIMIT 1`,
        [tenantId, id],
      );
      if (current.length === 0) {
        throw codedError('P2025', 'Record to delete not found (Warehouse)');
      }
      try {
        const rows = await tx.query(
          `DELETE FROM "Warehouse" AS w ` +
            `WHERE w.tenant_id = $1 AND w.id = $2 ` +
            `RETURNING ${WAREHOUSE_COLUMNS}`,
          [tenantId, id],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to delete not found (Warehouse)');
        }
        return mapWarehouseRow(rows[0]);
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  /**
   * Bin create leg: code dup (Prisma order) -> hierarchy-requires
   * checks -> FK parents in-tenant (P2003) -> INSERT, one tx.
   * '' hierarchy ids mean "none" (service form-select parity).
   */
  async createBinLocation(
    tenantId: string,
    warehouseId: string,
    input: BinCreateInput,
  ): Promise<BinLocationRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const existing = await tx.query(
        `SELECT b.id FROM "BinLocation" b ` +
          `WHERE b.tenant_id = $1 AND b."warehouseId" = $2 ` +
          `AND b.code = $3 LIMIT 1`,
        [tenantId, warehouseId, input.code],
      );
      if (existing.length > 0) {
        throw new ConflictException('Bin code already exists in this warehouse');
      }
      if (input.shelfId && !input.rackId) {
        throw new ConflictException('shelfId requires rackId');
      }
      if (input.rackId && !input.zoneId) {
        throw new ConflictException('rackId requires zoneId');
      }
      await assertParentInTenant(tx, 'Warehouse', tenantId, warehouseId);
      if (input.zoneId) await assertParentInTenant(tx, 'Zone', tenantId, input.zoneId);
      if (input.rackId) await assertParentInTenant(tx, 'Rack', tenantId, input.rackId);
      if (input.shelfId) await assertParentInTenant(tx, 'Shelf', tenantId, input.shelfId);
      try {
        const rows = await tx.query(
          `INSERT INTO "BinLocation" AS b ` +
            `(tenant_id, id, "warehouseId", code, "zoneId", "rackId", ` +
            `"shelfId", "isActive", "createdAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${NOW_UTC}) ` +
            `RETURNING ${BIN_LOCATION_COLUMNS}`,
          [
            tenantId, randomUUID(), warehouseId, input.code,
            input.zoneId || null, input.rackId || null,
            input.shelfId || null, true,
          ],
        );
        return mapBinLocationRow(rows[0]);
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  /** Zone create: name dup -> warehouse in-tenant -> INSERT, one tx. */
  async createZone(
    tenantId: string,
    warehouseId: string,
    input: HierarchyWriteInput & { name: string },
  ): Promise<ZoneRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const existing = await tx.query(
        `SELECT z.id FROM "Zone" z WHERE z.tenant_id = $1 ` +
          `AND z."warehouseId" = $2 AND z.name = $3 LIMIT 1`,
        [tenantId, warehouseId, input.name],
      );
      if (existing.length > 0) {
        throw new ConflictException('Zone name already exists in this warehouse');
      }
      await assertParentInTenant(tx, 'Warehouse', tenantId, warehouseId);
      try {
        const rows = await tx.query(
          `INSERT INTO "Zone" AS z ` +
            `(tenant_id, id, "warehouseId", name, "isActive", ` +
            `"createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, ${NOW_UTC}, ${NOW_UTC}) ` +
            `RETURNING ${ZONE_COLUMNS_Z}`,
          [tenantId, randomUUID(), warehouseId, input.name, input.isActive ?? true],
        );
        return mapZoneRow(rows[0]);
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  /** Zone update: existence (P2025) -> name dup -> UPDATE, one tx. */
  async updateZone(
    tenantId: string,
    zoneId: string,
    input: HierarchyWriteInput,
  ): Promise<ZoneRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const current = await tx.query(
        `SELECT z.id, z."warehouseId", z.name FROM "Zone" z ` +
          `WHERE z.tenant_id = $1 AND z.id = $2 LIMIT 1`,
        [tenantId, zoneId],
      );
      if (current.length === 0) {
        throw codedError('P2025', 'Record to update not found (Zone)');
      }
      if (input.name && input.name !== current[0].name) {
        const dup = await tx.query(
          `SELECT z.id FROM "Zone" z WHERE z.tenant_id = $1 ` +
            `AND z."warehouseId" = $2 AND z.name = $3 LIMIT 1`,
          [tenantId, current[0].warehouseId, input.name],
        );
        if (dup.length > 0) {
          throw new ConflictException('Zone name already in use');
        }
      }
      const sets: string[] = [];
      const params: unknown[] = [tenantId, zoneId];
      if (input.name !== undefined) {
        params.push(input.name);
        sets.push(`name = $${params.length}`);
      }
      if (input.isActive !== undefined) {
        params.push(input.isActive);
        sets.push(`"isActive" = $${params.length}`);
      }
      sets.push(`"updatedAt" = ${NOW_UTC}`);
      try {
        const rows = await tx.query(
          `UPDATE "Zone" AS z SET ${sets.join(', ')} ` +
            `WHERE z.tenant_id = $1 AND z.id = $2 ` +
            `RETURNING ${ZONE_COLUMNS_Z}`,
          params,
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (Zone)');
        }
        return mapZoneRow(rows[0]);
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  /** Zone delete: existence -> racks/bins guards -> DELETE, one tx. */
  async deleteZone(tenantId: string, zoneId: string): Promise<ZoneRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const current = await tx.query(
        `SELECT z.id FROM "Zone" z ` +
          `WHERE z.tenant_id = $1 AND z.id = $2 LIMIT 1`,
        [tenantId, zoneId],
      );
      if (current.length === 0) {
        throw codedError('P2025', 'Record to delete not found (Zone)');
      }
      const racks = await tx.query(
        `SELECT count(*)::text AS total FROM "Rack" r ` +
          `WHERE r.tenant_id = $1 AND r."zoneId" = $2`,
        [tenantId, zoneId],
      );
      if (Number(racks[0]?.total ?? 0) > 0) {
        throw new ConflictException('Cannot delete zone with existing racks');
      }
      const bins = await tx.query(
        `SELECT count(*)::text AS total FROM "BinLocation" b ` +
          `WHERE b.tenant_id = $1 AND b."zoneId" = $2`,
        [tenantId, zoneId],
      );
      if (Number(bins[0]?.total ?? 0) > 0) {
        throw new ConflictException('Cannot delete zone with assigned bins');
      }
      try {
        const rows = await tx.query(
          `DELETE FROM "Zone" AS z ` +
            `WHERE z.tenant_id = $1 AND z.id = $2 ` +
            `RETURNING ${ZONE_COLUMNS_Z}`,
          [tenantId, zoneId],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to delete not found (Zone)');
        }
        return mapZoneRow(rows[0]);
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  /** Rack create: zone exists (404) -> name dup -> INSERT, one tx. */
  async createRack(
    tenantId: string,
    input: HierarchyWriteInput & { name: string; zoneId: string },
  ): Promise<RackRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const zone = await tx.query(
        `SELECT z.id FROM "Zone" z ` +
          `WHERE z.tenant_id = $1 AND z.id = $2 LIMIT 1`,
        [tenantId, input.zoneId],
      );
      if (zone.length === 0) throw new NotFoundException('Zone not found');
      const existing = await tx.query(
        `SELECT r.id FROM "Rack" r WHERE r.tenant_id = $1 ` +
          `AND r."zoneId" = $2 AND r.name = $3 LIMIT 1`,
        [tenantId, input.zoneId, input.name],
      );
      if (existing.length > 0) {
        throw new ConflictException('Rack name already exists in this zone');
      }
      try {
        const rows = await tx.query(
          `INSERT INTO "Rack" AS r ` +
            `(tenant_id, id, "zoneId", name, "isActive", ` +
            `"createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, ${NOW_UTC}, ${NOW_UTC}) ` +
            `RETURNING ${RACK_COLUMNS_R}`,
          [tenantId, randomUUID(), input.zoneId, input.name, input.isActive ?? true],
        );
        return mapRackRow(rows[0]);
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  /**
   * Rack update: existence (P2025) -> name dup in CURRENT zone
   * (Prisma order, even when zoneId also moves) -> UPDATE, one tx.
   * A moved-to zone must exist in-tenant (P2003).
   */
  async updateRack(
    tenantId: string,
    rackId: string,
    input: HierarchyWriteInput,
  ): Promise<RackRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const current = await tx.query(
        `SELECT r.id, r."zoneId", r.name FROM "Rack" r ` +
          `WHERE r.tenant_id = $1 AND r.id = $2 LIMIT 1`,
        [tenantId, rackId],
      );
      if (current.length === 0) {
        throw codedError('P2025', 'Record to update not found (Rack)');
      }
      if (input.name && input.name !== current[0].name) {
        const dup = await tx.query(
          `SELECT r.id FROM "Rack" r WHERE r.tenant_id = $1 ` +
            `AND r."zoneId" = $2 AND r.name = $3 LIMIT 1`,
          [tenantId, current[0].zoneId, input.name],
        );
        if (dup.length > 0) {
          throw new ConflictException('Rack name already in use');
        }
      }
      if (input.zoneId !== undefined) {
        await assertParentInTenant(tx, 'Zone', tenantId, input.zoneId);
      }
      const sets: string[] = [];
      const params: unknown[] = [tenantId, rackId];
      if (input.name !== undefined) {
        params.push(input.name);
        sets.push(`name = $${params.length}`);
      }
      if (input.isActive !== undefined) {
        params.push(input.isActive);
        sets.push(`"isActive" = $${params.length}`);
      }
      if (input.zoneId !== undefined) {
        params.push(input.zoneId);
        sets.push(`"zoneId" = $${params.length}`);
      }
      sets.push(`"updatedAt" = ${NOW_UTC}`);
      try {
        const rows = await tx.query(
          `UPDATE "Rack" AS r SET ${sets.join(', ')} ` +
            `WHERE r.tenant_id = $1 AND r.id = $2 ` +
            `RETURNING ${RACK_COLUMNS_R}`,
          params,
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (Rack)');
        }
        return mapRackRow(rows[0]);
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  /** Rack delete: existence -> shelves/bins guards -> DELETE, one tx. */
  async deleteRack(tenantId: string, rackId: string): Promise<RackRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const current = await tx.query(
        `SELECT r.id FROM "Rack" r ` +
          `WHERE r.tenant_id = $1 AND r.id = $2 LIMIT 1`,
        [tenantId, rackId],
      );
      if (current.length === 0) {
        throw codedError('P2025', 'Record to delete not found (Rack)');
      }
      const shelves = await tx.query(
        `SELECT count(*)::text AS total FROM "Shelf" sh ` +
          `WHERE sh.tenant_id = $1 AND sh."rackId" = $2`,
        [tenantId, rackId],
      );
      if (Number(shelves[0]?.total ?? 0) > 0) {
        throw new ConflictException('Cannot delete rack with existing shelves');
      }
      const bins = await tx.query(
        `SELECT count(*)::text AS total FROM "BinLocation" b ` +
          `WHERE b.tenant_id = $1 AND b."rackId" = $2`,
        [tenantId, rackId],
      );
      if (Number(bins[0]?.total ?? 0) > 0) {
        throw new ConflictException('Cannot delete rack with assigned bins');
      }
      try {
        const rows = await tx.query(
          `DELETE FROM "Rack" AS r ` +
            `WHERE r.tenant_id = $1 AND r.id = $2 ` +
            `RETURNING ${RACK_COLUMNS_R}`,
          [tenantId, rackId],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to delete not found (Rack)');
        }
        return mapRackRow(rows[0]);
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  /** Shelf create: rack exists (404) -> name dup -> INSERT, one tx. */
  async createShelf(
    tenantId: string,
    input: HierarchyWriteInput & { name: string; rackId: string },
  ): Promise<ShelfRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rack = await tx.query(
        `SELECT r.id FROM "Rack" r ` +
          `WHERE r.tenant_id = $1 AND r.id = $2 LIMIT 1`,
        [tenantId, input.rackId],
      );
      if (rack.length === 0) throw new NotFoundException('Rack not found');
      const existing = await tx.query(
        `SELECT sh.id FROM "Shelf" sh WHERE sh.tenant_id = $1 ` +
          `AND sh."rackId" = $2 AND sh.name = $3 LIMIT 1`,
        [tenantId, input.rackId, input.name],
      );
      if (existing.length > 0) {
        throw new ConflictException('Shelf name already exists in this rack');
      }
      try {
        const rows = await tx.query(
          `INSERT INTO "Shelf" AS sh ` +
            `(tenant_id, id, "rackId", name, "isActive", ` +
            `"createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, ${NOW_UTC}, ${NOW_UTC}) ` +
            `RETURNING ${SHELF_COLUMNS_SH}`,
          [tenantId, randomUUID(), input.rackId, input.name, input.isActive ?? true],
        );
        return mapShelfRow(rows[0]);
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  /** Shelf update: existence -> name dup in current rack -> UPDATE. */
  async updateShelf(
    tenantId: string,
    shelfId: string,
    input: HierarchyWriteInput,
  ): Promise<ShelfRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const current = await tx.query(
        `SELECT sh.id, sh."rackId", sh.name FROM "Shelf" sh ` +
          `WHERE sh.tenant_id = $1 AND sh.id = $2 LIMIT 1`,
        [tenantId, shelfId],
      );
      if (current.length === 0) {
        throw codedError('P2025', 'Record to update not found (Shelf)');
      }
      if (input.name && input.name !== current[0].name) {
        const dup = await tx.query(
          `SELECT sh.id FROM "Shelf" sh WHERE sh.tenant_id = $1 ` +
            `AND sh."rackId" = $2 AND sh.name = $3 LIMIT 1`,
          [tenantId, current[0].rackId, input.name],
        );
        if (dup.length > 0) {
          throw new ConflictException('Shelf name already in use');
        }
      }
      if (input.rackId !== undefined) {
        await assertParentInTenant(tx, 'Rack', tenantId, input.rackId);
      }
      const sets: string[] = [];
      const params: unknown[] = [tenantId, shelfId];
      if (input.name !== undefined) {
        params.push(input.name);
        sets.push(`name = $${params.length}`);
      }
      if (input.isActive !== undefined) {
        params.push(input.isActive);
        sets.push(`"isActive" = $${params.length}`);
      }
      if (input.rackId !== undefined) {
        params.push(input.rackId);
        sets.push(`"rackId" = $${params.length}`);
      }
      sets.push(`"updatedAt" = ${NOW_UTC}`);
      try {
        const rows = await tx.query(
          `UPDATE "Shelf" AS sh SET ${sets.join(', ')} ` +
            `WHERE sh.tenant_id = $1 AND sh.id = $2 ` +
            `RETURNING ${SHELF_COLUMNS_SH}`,
          params,
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (Shelf)');
        }
        return mapShelfRow(rows[0]);
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  /** Shelf delete: existence -> bins guard -> DELETE, one tx. */
  async deleteShelf(tenantId: string, shelfId: string): Promise<ShelfRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const current = await tx.query(
        `SELECT sh.id FROM "Shelf" sh ` +
          `WHERE sh.tenant_id = $1 AND sh.id = $2 LIMIT 1`,
        [tenantId, shelfId],
      );
      if (current.length === 0) {
        throw codedError('P2025', 'Record to delete not found (Shelf)');
      }
      const bins = await tx.query(
        `SELECT count(*)::text AS total FROM "BinLocation" b ` +
          `WHERE b.tenant_id = $1 AND b."shelfId" = $2`,
        [tenantId, shelfId],
      );
      if (Number(bins[0]?.total ?? 0) > 0) {
        throw new ConflictException('Cannot delete shelf with assigned bins');
      }
      try {
        const rows = await tx.query(
          `DELETE FROM "Shelf" AS sh ` +
            `WHERE sh.tenant_id = $1 AND sh.id = $2 ` +
            `RETURNING ${SHELF_COLUMNS_SH}`,
          [tenantId, shelfId],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to delete not found (Shelf)');
        }
        return mapShelfRow(rows[0]);
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  // ── bin manage ('warehouses.bin-manage', packet35-B) ───────────

  /**
   * Packet65-G shadow read leg only: updateBinLocation
   * bin-row probe, read-only tx, exact Prisma
   * BinLocation shape. Bin move/delete + stock guards
   * are never dual-executed.
   */
  async findBinById(
    tenantId: string,
    binId: string,
  ): Promise<BinLocationRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${BIN_LOCATION_COLUMNS} FROM "BinLocation" b ` +
            `WHERE b.tenant_id = $1 AND b.id = $2 LIMIT 1`,
          [tenantId, binId],
        );
        return rows[0] ? mapBinLocationRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /**
   * updateBinLocation whole op: bin FOR UPDATE -> move target ->
   * duplicate code in end warehouse -> hierarchy validation
   * (moving: DTO hierarchy must belong to target; staying:
   * '' clears, zone/rack change cascades clear) -> UPDATE.
   * Messages/order byte-identical to the Prisma twin. Non-moving
   * hierarchy ids are NOT existence-checked, as Prisma (FK error
   * surfaces as P2003 here, P2003 there).
   */
  async updateBinLocation(
    tenantId: string,
    binId: string,
    dto: {
      code?: string; warehouseId?: string; zoneId?: string;
      rackId?: string; shelfId?: string; isActive?: boolean;
    },
  ): Promise<BinLocationRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const bins = await tx.query(
        `SELECT ${BIN_LOCATION_COLUMNS} FROM "BinLocation" b ` +
          `WHERE b.tenant_id = $1 AND b.id = $2 LIMIT 1 FOR UPDATE`,
        [tenantId, binId],
      );
      if (!bins[0]) throw new NotFoundException('Bin location not found');
      const bin = mapBinLocationRow(bins[0]);
      const moving = !!dto.warehouseId && dto.warehouseId !== bin.warehouseId;
      const targetWarehouseId = moving ? dto.warehouseId! : bin.warehouseId;
      if (moving) {
        const target = await tx.query(
          `SELECT id FROM "Warehouse" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, targetWarehouseId],
        );
        if (!target[0]) {
          throw new NotFoundException('Target warehouse not found');
        }
      }
      const nextCode = dto.code ?? bin.code;
      if ((dto.code && dto.code !== bin.code) || moving) {
        const dup = await tx.query(
          `SELECT id FROM "BinLocation" WHERE tenant_id = $1 ` +
            `AND "warehouseId" = $2 AND code = $3 LIMIT 1`,
          [tenantId, targetWarehouseId, nextCode],
        );
        if (dup[0] && dup[0].id !== binId) {
          throw new ConflictException('Bin code already in use');
        }
      }
      let zoneId: string | null;
      let rackId: string | null;
      let shelfId: string | null;
      if (moving) {
        zoneId = dto.zoneId || null;
        rackId = dto.rackId || null;
        shelfId = dto.shelfId || null;
        if (zoneId) {
          const zone = await tx.query(
            `SELECT "warehouseId" FROM "Zone" ` +
              `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
            [tenantId, zoneId],
          );
          if (!zone[0] || zone[0].warehouseId !== targetWarehouseId) {
            throw new ConflictException(
              'Zone does not belong to the target warehouse',
            );
          }
        }
        if (rackId) {
          const rack = await tx.query(
            `SELECT r."zoneId", z."warehouseId" FROM "Rack" r ` +
              `JOIN "Zone" z ON z.id = r."zoneId" AND z.tenant_id = $1 ` +
              `WHERE r.tenant_id = $1 AND r.id = $2 LIMIT 1`,
            [tenantId, rackId],
          );
          if (!rack[0] || rack[0].warehouseId !== targetWarehouseId) {
            throw new ConflictException(
              'Rack does not belong to the target warehouse',
            );
          }
          if (zoneId && rack[0].zoneId !== zoneId) {
            throw new ConflictException(
              'Rack does not belong to the selected zone',
            );
          }
        }
        if (shelfId) {
          const shelf = await tx.query(
            `SELECT sh."rackId", r."zoneId", z."warehouseId" ` +
              `FROM "Shelf" sh ` +
              `JOIN "Rack" r ON r.id = sh."rackId" AND r.tenant_id = $1 ` +
              `JOIN "Zone" z ON z.id = r."zoneId" AND z.tenant_id = $1 ` +
              `WHERE sh.tenant_id = $1 AND sh.id = $2 LIMIT 1`,
            [tenantId, shelfId],
          );
          if (!shelf[0] || shelf[0].warehouseId !== targetWarehouseId) {
            throw new ConflictException(
              'Shelf does not belong to the target warehouse',
            );
          }
          if (rackId && shelf[0].rackId !== rackId) {
            throw new ConflictException(
              'Shelf does not belong to the selected rack',
            );
          }
        }
        if (shelfId && !rackId) {
          throw new ConflictException('shelfId requires rackId');
        }
        if (rackId && !zoneId) {
          throw new ConflictException('rackId requires zoneId');
        }
      } else {
        zoneId = dto.zoneId !== undefined ? dto.zoneId || null : bin.zoneId;
        rackId = dto.rackId !== undefined ? dto.rackId || null : bin.rackId;
        shelfId =
          dto.shelfId !== undefined ? dto.shelfId || null : bin.shelfId;
        if (shelfId && !rackId) {
          throw new ConflictException('shelfId requires rackId');
        }
        if (rackId && !zoneId) {
          throw new ConflictException('rackId requires zoneId');
        }
        if (dto.zoneId !== undefined && dto.zoneId !== bin.zoneId) {
          rackId = null;
          shelfId = null;
        }
        if (dto.rackId !== undefined && dto.rackId !== bin.rackId) {
          shelfId = null;
        }
      }
      try {
        const rows = await tx.query(
          `UPDATE "BinLocation" AS b SET code = $3, ` +
            `"warehouseId" = $4, "isActive" = $5, "zoneId" = $6, ` +
            `"rackId" = $7, "shelfId" = $8 ` +
            `WHERE b.tenant_id = $1 AND b.id = $2 ` +
            `RETURNING ${BIN_LOCATION_COLUMNS}`,
          [
            tenantId, binId,
            dto.code !== undefined ? dto.code : bin.code,
            targetWarehouseId,
            dto.isActive !== undefined ? dto.isActive : bin.isActive,
            zoneId ?? null, rackId ?? null, shelfId ?? null,
          ],
        );
        if (!rows[0]) throw new NotFoundException('Bin location not found');
        return mapBinLocationRow(rows[0]);
      } catch (err) {
        if (err instanceof NotFoundException) throw err;
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  /**
   * deleteBinLocation whole op: bin FOR UPDATE -> four guards in
   * Prisma order (physical, reservation, product, variant) ->
   * DELETE returning the row. Guard existence only; no stock
   * quantity read or written.
   */
  async deleteBinLocation(
    tenantId: string,
    binId: string,
  ): Promise<BinLocationRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const bins = await tx.query(
        `SELECT ${BIN_LOCATION_COLUMNS} FROM "BinLocation" b ` +
          `WHERE b.tenant_id = $1 AND b.id = $2 LIMIT 1 FOR UPDATE`,
        [tenantId, binId],
      );
      if (!bins[0]) throw new NotFoundException('Bin location not found');
      const guards: Array<[string, string, string]> = [
        ['PhysicalInventory', 'binLocationId',
          'Cannot delete bin location with physical inventory records'],
        ['PhysicalReservationAllocation', 'binLocationId',
          'Cannot delete bin location with active reservation allocations'],
        ['Product', 'defaultBinLocationId',
          'Cannot delete bin location set as default bin for products'],
        ['ProductVariant', 'binLocationId',
          'Cannot delete bin location set as bin for variants'],
      ];
      for (const [table, column, message] of guards) {
        const rows = await tx.query(
          `SELECT id FROM "${table}" WHERE tenant_id = $1 ` +
            `AND "${column}" = $2 LIMIT 1`,
          [tenantId, binId],
        );
        if (rows[0]) throw new ConflictException(message);
      }
      try {
        const rows = await tx.query(
          `DELETE FROM "BinLocation" AS b ` +
            `WHERE b.tenant_id = $1 AND b.id = $2 ` +
            `RETURNING ${BIN_LOCATION_COLUMNS}`,
          [tenantId, binId],
        );
        if (!rows[0]) throw new NotFoundException('Bin location not found');
        return mapBinLocationRow(rows[0]);
      } catch (err) {
        if (err instanceof NotFoundException) throw err;
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }
}
