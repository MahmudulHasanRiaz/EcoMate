import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for addresses (packet7, dual-path flag-off,
 * notifications pattern). Covers ONLY the user-scoped reads:
 * findAll (list) + findOne.
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma:
 * - create / update / remove / setDefault: writes (incl. their
 *   count/updateMany). update/remove/setDefault only inherit the
 *   flipped findOne existence check, exactly as coupons
 *   update/remove do; the write itself never splits across pools.
 *
 * Tenant scoping (verified in prisma/schema.prisma + migrations):
 * Address is NOT a global/user-only table — it carries
 * tenantId @map("tenant_id") @db.Uuid (default from the
 * app.tenant_id GUC), ENABLE + FORCE ROW LEVEL SECURITY with the
 * tenant_isolation policy and tenant_id_guard trigger
 * (0002_rls_and_tenant_guards), and the Prisma path runs on the
 * tenant-scoped client whose pooled connections carry
 * app.tenant_id (PrismaService / tenant-prisma proxy). So the
 * sales-channel global-table precedent does NOT apply here:
 * withTenant + an explicit tenant_id = $1 predicate is the same
 * boundary, not an invented one. The "userId" = $n predicate is
 * the own-scoped boundary both paths already enforce — a row
 * belonging to another user (or another tenant) is invisible
 * here exactly as on Prisma, and findOne keeps the same 404.
 *
 * PII — rows carry fullName, phoneNumber, street, city, state,
 * zipCode. This read returns EXACTLY the columns/shape Prisma
 * returns today (all Address scalars, Prisma model order): no
 * extra column, join or relation (user/customerProfile are not
 * included on either path), no widening, and nothing here logs
 * row contents.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle
 * query builder: Boss's SQL-first principle (DECISIONS.md,
 * PLAN-v3 §1.5) — $1-placeholder SQL is the shared truth a future
 * Rust/SQLx service reuses verbatim, and it gives exact control
 * over the shape traps here: the tenant_id -> tenantId alias and
 * TIMESTAMP(3) without time zone (pg would otherwise parse in
 * the process time zone; `AT TIME ZONE 'UTC'` reproduces
 * Prisma's wall-time-as-UTC reading on any host TZ). There is no
 * database/schema/address*.ts yet, so the row type below is
 * declared here in Prisma model order; it must be checked
 * against that schema file when the integration packet adds it
 * (golden proof, DEC-22).
 *
 * Failure contract: errors surface to the caller. There is no
 * silent fallback to Prisma on a Drizzle error — flipping the
 * 'addresses.reads' closure flag off is the rollback. Selection
 * lives in AddressesService via ClosureFlagsService; this
 * repository is flag-agnostic. The tenantId argument must come
 * from requireTenantId() (validated request context), never from
 * request input; userId comes from the authenticated principal
 * (@CurrentUser), never from the request body/query.
 */

/** Address scalars in Prisma model order (fullName/phone/street = PII). */
export interface AddressRow {
  tenantId: string;
  id: string;
  userId: string | null;
  label: string;
  fullName: string;
  phoneNumber: string;
  street: string;
  city: string;
  state: string | null;
  zipCode: string | null;
  country: string;
  isDefault: boolean;
  createdAt: Date;
  updatedAt: Date;
  customerProfileId: string | null;
}

/**
 * Column list in Prisma model order, aliased to Prisma field names
 * so the mapped object (and its JSON key order) matches a Prisma
 * row exactly. Only tenant_id needs an alias; the rest are already
 * the quoted camelCase column names from the baseline migration.
 */
const ADDRESS_COLUMNS = [
  'tenant_id AS "tenantId"',
  'id',
  '"userId"',
  'label',
  '"fullName"',
  '"phoneNumber"',
  'street',
  'city',
  'state',
  '"zipCode"',
  'country',
  '"isDefault"',
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  '"customerProfileId"',
].join(', ');

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

/** Map one raw tx.query row to the exact Prisma Address shape. */
export function mapAddressRow(row: Record<string, unknown>): AddressRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    userId: row.userId as string | null,
    label: row.label as string,
    fullName: row.fullName as string,
    phoneNumber: row.phoneNumber as string,
    street: row.street as string,
    city: row.city as string,
    state: row.state as string | null,
    zipCode: row.zipCode as string | null,
    country: row.country as string,
    isDefault: row.isDefault as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    customerProfileId: row.customerProfileId as string | null,
  };
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export class AddressesDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Own address list in one read-only tenant transaction. Mirrors
   * the Prisma findAll exactly: userId filter only, bare array (no
   * pagination/meta), isDefault desc then createdAt desc. One
   * deliberate deviation: `id DESC` tiebreaker inside the
   * previously-unspecified (isDefault, createdAt) tie order
   * (skill: every list ordering gets a unique tiebreaker).
   */
  async findAll(tenantId: string, userId: string): Promise<AddressRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${ADDRESS_COLUMNS} FROM "Address" ` +
            `WHERE tenant_id = $1 AND "userId" = $2 ` +
            `ORDER BY "isDefault" DESC, "createdAt" DESC, id DESC`,
          [tenantId, userId],
        );
        return rows.map(mapAddressRow);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single own address, or null. Mirrors the Prisma findFirst
   * { id, userId } exactly (id is the PK, so at most one row; no
   * ORDER BY needed). The service turns null into the same
   * NotFoundException('Address not found') on both paths — a
   * cross-user or cross-tenant id is indistinguishable from a
   * missing one, exactly as on Prisma.
   */
  async findOne(
    tenantId: string,
    userId: string,
    id: string,
  ): Promise<AddressRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${ADDRESS_COLUMNS} FROM "Address" ` +
            `WHERE tenant_id = $1 AND "userId" = $2 AND id = $3`,
          [tenantId, userId, id],
        );
        return rows.length > 0 ? mapAddressRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }
}
