import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for shipping (packet3, dual-path flag-off,
 * brands pattern). Covers the four list reads only:
 * findAllOptions / findActiveOptions / findAllZoneGroups /
 * findActiveZoneGroups. Writes (and the findFirst existence checks
 * inside update/delete, checkDistrictOverlap) stay on Prisma.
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
  districts: Prisma.JsonValue;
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
    districts: row.districts as Prisma.JsonValue,
    isActive: row.isActive as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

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

  async findAllZoneGroups(
    tenantId: string,
  ): Promise<ShippingZoneGroupRow[]> {
    return this.findZoneGroups(tenantId, false);
  }

  async findActiveZoneGroups(
    tenantId: string,
  ): Promise<ShippingZoneGroupRow[]> {
    return this.findZoneGroups(tenantId, true);
  }
}
