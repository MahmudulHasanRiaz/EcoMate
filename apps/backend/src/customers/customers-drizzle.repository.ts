import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for customers (packet8 batch A, dual-path
 * flag-off, hr-leave pattern). Covers ONLY the lowest-risk profile
 * reads:
 * - findAll: the full list closure (data + count + linkedPhones
 *   attach) in one read-only tenant transaction.
 * - findOneProfile: ONLY the initial UserProfile header lookup of
 *   findOne. Everything after it in CustomersService.findOne —
 *   org-member check, order aggregate (money: _sum.total),
 *   recentOrders, linked-phone block state, order IPs + block
 *   state, address book, delivered/cancelled stats — stays on
 *   Prisma on BOTH paths, unchanged. This closure does not make
 *   findOne Prisma-free; it moves the header read only, so no
 *   money/credit surface is touched.
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma:
 * - All writes: blockPhone/unblockPhone (status update),
 *   findOrCreateCustomer (profile/settings/customerProfile
 *   creates + synthetic-email update), linkPhones (CustomerPhone
 *   create + conflict check). Their internal existence/identity
 *   checks stay Prisma too — a write closure must never split
 *   across pools.
 * - Money/credit-adjacent reads: findOne's order aggregate +
 *   stats and getOrderSummary (aggregate _sum.total, recent
 *   orders) stay Prisma until their own money closure with
 *   Decimal golden proof (DEC-13/22). No Decimal column is read
 *   by this repository at all.
 * - getAddresses, getLinkedPhones, isPhoneBlocked,
 *   resolveCustomerIdByPhones: reads, but outside this batch's
 *   enumerated scope; they stay Prisma until their own closure.
 * - Org-member exclusion is NOT a DB read: memberIds come from
 *   the central auth service (CustomersService.orgMemberIds,
 *   fail-soft []) on both paths and are bound here as a parameter.
 *   The findOne org-member check likewise stays in the service.
 *
 * PII shape pinned, no widening: findAll selects exactly the
 * Prisma list select (id, firstName, lastName, email, phoneNumber,
 * createdAt) + the default-address street/city/state/zipCode the
 * service already collapses into `address`, + linked phone
 * strings. username/status/betterAuthUserId/tenantId are NOT
 * selected for the list. findOneProfile selects exactly the
 * Prisma findOne select, in select order. No column is added on
 * either path.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle
 * query builder: Boss's SQL-first principle (DECISIONS.md,
 * PLAN-v3 §1.5) — $1-placeholder SQL is the shared truth a future
 * Rust/SQLx service reuses verbatim, and it gives exact control
 * over the shape traps here: TIMESTAMP(3) without time zone (pg
 * would otherwise parse in the process time zone;
 * `AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC
 * reading on any host TZ), the take-1 default address (LATERAL,
 * never a relational deep join), and the linked-number EXISTS.
 * There is no database/schema/customers*.ts yet, so the row types
 * below are declared here in Prisma select order; they must be
 * checked against that schema file when the integration packet
 * adds it (golden proof, DEC-22).
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation policy
 * on "User", "Address" and "CustomerPhone") AND every
 * query — main, lateral, EXISTS, count, linked attach — carries
 * an explicit tenant_id = $1 predicate, so a cross-tenant address
 * or linked phone can never surface. The tenantId argument must
 * come from requireTenantId() (validated request context), never
 * from request input. Note the Prisma path has no tenant filter
 * in the query itself — it relies on RLS alone; the explicit
 * predicate here only narrows to the same rows.
 *
 * Failure contract: errors surface to the caller. There is no
 * silent fallback to Prisma on a Drizzle error — flipping the
 * 'customers.reads' closure flag off is the rollback. Selection
 * lives in CustomersService via ClosureFlagsService; this
 * repository is flag-agnostic.
 */

/** One findAll row, exact Prisma-path shape and key order. */
export interface CustomerListRow {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phoneNumber: string;
  createdAt: Date;
  address: string;
  linkedPhones: string[];
}

/** findOne header, exact Prisma select shape and key order. */
export interface CustomerProfileRow {
  id: string;
  firstName: string;
  lastName: string;
  username: string;
  email: string;
  phoneNumber: string;
  betterAuthUserId: string | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Search plan computed by CustomersService with the same phone
 * helpers on both paths (normalizePhone/phoneVariants), so the
 * two paths can never disagree on what a search means:
 * - variants: exact phone search, every stored form (+880…/880…/
 *   01…); matches phoneNumber OR any linked CustomerPhone number.
 * - partialDigits: phone-shaped fragment, substring match on
 *   phoneNumber OR any linked number.
 * At most one of the two is set (service invariant, mirroring the
 * Prisma where-builder's if/else).
 */
export interface CustomerSearchPlan {
  search: string;
  variants: string[] | null;
  partialDigits: string | null;
}

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

/**
 * Escape LIKE/ILIKE metacharacters so search text matches literally
 * (skill: mode 'insensitive' = ILIKE + escaped % _ \). Backslash is
 * the ESCAPE character declared in the SQL.
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** Map one raw joined row to the exact Prisma-path list shape. */
export function mapCustomerListRow(
  row: Record<string, unknown>,
  linkedPhones: string[],
): CustomerListRow {
  const address = [
    row.addr__street,
    row.addr__city,
    row.addr__state,
    row.addr__zipCode,
  ]
    .filter(Boolean)
    .join(', ');
  return {
    id: row.id as string,
    firstName: row.firstName as string,
    lastName: row.lastName as string,
    email: row.email as string,
    phoneNumber: row.phoneNumber as string,
    createdAt: toDate(row.createdAt),
    address,
    linkedPhones,
  };
}

/** Map one raw row to the exact Prisma findOne select shape. */
export function mapCustomerProfileRow(
  row: Record<string, unknown>,
): CustomerProfileRow {
  return {
    id: row.id as string,
    firstName: row.firstName as string,
    lastName: row.lastName as string,
    username: row.username as string,
    email: row.email as string,
    phoneNumber: row.phoneNumber as string,
    betterAuthUserId: row.betterAuthUserId as string | null,
    status: row.status as string,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export class CustomersDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Paginated customer list in one read-only tenant transaction.
   * Mirrors the Prisma findAll exactly: org-member exclusion
   * (betterAuthUserId IS NULL OR not in memberIds — an empty
   * memberIds array excludes nobody, as Prisma's notIn: []),
   * optional search (firstName/lastName/email ILIKE contains;
   * exact phone variants or partial-digit substring on
   * phoneNumber and linked numbers), default address collapsed
   * to the `address` string ('' when none), linkedPhones attach,
   * same { data, meta } shape (page/perPage already normalised
   * by the service, identically on both paths), createdAt desc.
   *
   * Two deliberate deviations, both inside previously-unspecified
   * order: `id DESC` tiebreaker on the list (and on the take-1
   * default address), and linkedPhones ordered by
   * (createdAt, id) where Prisma specified no order. Pagination
   * and the address pick stay stable across pages/requests.
   *
   * The Prisma path pre-fetches linked customer ids and ORs
   * `id IN (...)`; the EXISTS form here is the same predicate
   * without the round-trip (and without an unbounded id list).
   * Data + count + linked attach run in one transaction (Prisma
   * runs them as separate pooled queries; one snapshot can only
   * be more consistent). Filter values are bound parameters only;
   * the WHERE fragments are fixed strings with internally
   * generated placeholder numbers.
   */
  async findAll(
    tenantId: string,
    page: number,
    perPage: number,
    memberIds: string[],
    plan: CustomerSearchPlan | null,
  ): Promise<{
    data: CustomerListRow[];
    meta: { total: number; page: number; perPage: number; totalPages: number };
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId, memberIds];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        const where = [
          'u.tenant_id = $1',
          '(u."betterAuthUserId" IS NULL OR ' +
            'NOT (u."betterAuthUserId" = ANY($2::text[])))',
        ];
        if (plan) {
          const needle = bind(`%${escapeLikePattern(plan.search)}%`);
          const searchOr = [
            `u."firstName" ILIKE ${needle} ESCAPE '\\'`,
            `u."lastName" ILIKE ${needle} ESCAPE '\\'`,
            `u.email ILIKE ${needle} ESCAPE '\\'`,
          ];
          if (plan.variants) {
            const variants = bind(plan.variants);
            searchOr.push(`u."phoneNumber" = ANY(${variants}::text[])`);
            searchOr.push(
              'EXISTS (SELECT 1 FROM "CustomerPhone" cp ' +
                'WHERE cp.tenant_id = $1 ' +
                'AND cp."customerProfileId" = u.id ' +
                `AND cp.phone = ANY(${variants}::text[]))`,
            );
          } else if (plan.partialDigits) {
            const fragment = bind(`%${escapeLikePattern(plan.partialDigits)}%`);
            searchOr.push(`u."phoneNumber" LIKE ${fragment} ESCAPE '\\'`);
            searchOr.push(
              'EXISTS (SELECT 1 FROM "CustomerPhone" cp ' +
                'WHERE cp.tenant_id = $1 ' +
                'AND cp."customerProfileId" = u.id ' +
                `AND cp.phone LIKE ${fragment} ESCAPE '\\')`,
            );
          }
          where.push(`(${searchOr.join(' OR ')})`);
        }
        const whereSql = where.join(' AND ');

        const rows = await tx.query(
          'SELECT u.id, u."firstName", u."lastName", u.email, ' +
            'u."phoneNumber", ' +
            `(u."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            'addr.street AS "addr__street", addr.city AS "addr__city", ' +
            'addr.state AS "addr__state", addr."zipCode" AS "addr__zipCode" ' +
            'FROM "User" u ' +
            'LEFT JOIN LATERAL (' +
            'SELECT a.street, a.city, a.state, a."zipCode" ' +
            'FROM "Address" a ' +
            'WHERE a.tenant_id = $1 AND a."userId" = u.id ' +
            'AND a."isDefault" = true ' +
            'ORDER BY a."createdAt" DESC, a.id DESC LIMIT 1' +
            ') addr ON true ' +
            `WHERE ${whereSql} ` +
            'ORDER BY u."createdAt" DESC, u.id DESC ' +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );

        // count(*) is bigint; ::text pins the wire type and Number()
        // restores the JS number Prisma's count returns (exact to
        // 2^53, far beyond any customer count). Count needs no
        // lateral join: filters touch only UserProfile columns
        // (plus the CustomerPhone EXISTS, kept verbatim).
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "User" u ` +
            `WHERE ${whereSql}`,
          params,
        );
        const total = Number(countRows[0]?.total ?? 0);

        // Linked numbers attach, skipped on an empty page exactly
        // as the Prisma path skips its findMany.
        const linksById = new Map<string, string[]>();
        if (rows.length > 0) {
          const linkRows = await tx.query(
            'SELECT cp."customerProfileId", cp.phone ' +
              'FROM "CustomerPhone" cp ' +
              'WHERE cp.tenant_id = $1 ' +
              'AND cp."customerProfileId" = ANY($2::text[]) ' +
              'ORDER BY cp."createdAt" ASC, cp.id ASC',
            [tenantId, rows.map((r) => r.id as string)],
          );
          for (const l of linkRows) {
            const list = linksById.get(l.customerProfileId as string) || [];
            list.push(l.phone as string);
            linksById.set(l.customerProfileId as string, list);
          }
        }

        return {
          data: rows.map((row) =>
            mapCustomerListRow(row, linksById.get(row.id as string) || []),
          ),
          meta: {
            total,
            page,
            perPage,
            totalPages: Math.ceil(total / perPage),
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * findOne header lookup only: the exact Prisma select, or null
   * when no such profile exists in this tenant (the service then
   * returns null and the controller 404s, identically on both
   * paths; the org-member null is likewise decided in the
   * service). status is the "UserStatus" enum, returned by pg as
   * its string label exactly as Prisma returns it.
   */
  async findOneProfile(
    tenantId: string,
    id: string,
  ): Promise<CustomerProfileRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT u.id, u."firstName", u."lastName", u.username, ' +
            'u.email, u."phoneNumber", u."betterAuthUserId", u.status, ' +
            `(u."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `(u."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
            'FROM "User" u ' +
            'WHERE u.tenant_id = $1 AND u.id = $2 LIMIT 1',
          [tenantId, id],
        );
        return rows.length > 0 ? mapCustomerProfileRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }
}
