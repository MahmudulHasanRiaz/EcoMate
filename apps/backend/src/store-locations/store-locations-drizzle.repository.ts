import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for store-locations (packet4, dual-path flag-off,
 * tags/brands pattern).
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
}
