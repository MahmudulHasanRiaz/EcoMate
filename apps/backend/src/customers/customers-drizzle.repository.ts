import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';
import {
  addressFingerprint,
  addressSyncCandidates,
  type AddressInput,
} from './customer-address.util';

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
 * Writes (packet18c, 'customers.writes'): block/unblock status,
 * linkPhones (no caller tx), address setDefault/update/remove,
 * linkByEmail/linkByPhone profile stamps — each one read-write
 * withTenant tx folding its pre-checks; PII bound-params only.
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma:
 * - findOrCreateCustomer (identity creation: profile/settings/
 *   customerProfile creates + synthetic-email update + central
 *   org-member check mid-closure; exactly-once identity surface)
 *   and linkPhones WITH a caller Prisma tx — a write closure
 *   must never split across pools.
 * - CustomerAddressService.syncFromOrder Prisma form (caller
 *   Prisma order tx) stays pinned; packet25-B adds its SQL twin
 *   syncCustomerAddressesFromOrderInTx below, which JOINS a
 *   caller TenantTx (orders.create prerequisite leaf, stock /
 *   customer-credit grantInTx precedent). It has NO closure key
 *   of its own: the flag belongs to the owning closure
 *   (future 'orders.create'; 'pos.sale-create' already carries
 *   a packet24-C twin to dedupe onto this leaf at integration).
 *   Flag OFF / no live caller = no live change.
 * - Money/credit-adjacent reads: findOne's order aggregate +
 *   stats and getOrderSummary (aggregate _sum.total, recent
 *   orders) stay Prisma until their own money closure with
 *   Decimal golden proof (DEC-13/22). No Decimal column is read
 *   by this repository at all.
 * Packet14 expansion (same closure, flag still OFF): findOne's
 * non-money extras (linked phones, live blocked phone/IP state,
 * order IPs + profile lastOrderIp, address book, order statuses +
 * delivered/cancelled counts), getLinkedPhones, isPhoneBlocked,
 * resolveCustomerIdByPhones, getAddresses, CustomerAddressService
 * .list, and getOrderSummary's customer resolution + statuses/
 * counts. Money aggregate + recent orders (Decimal total) in
 * findOne/getOrderSummary stay Prisma — no money aggregate and
 * no Decimal column is read by this repository.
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


/** CustomerAddress full row, Prisma model order (packet14). */
export interface CustomerAddressRow {
  tenantId: string; id: string; customerProfileId: string; type: string;
  label: string | null; isDefault: boolean; fullName: string; phone: string;
  addressLine: string; area: string | null; thana: string | null;
  district: string | null; division: string | null;
  postalCode: string | null; country: string;
  normalizedHash: string | null; sourceOrderId: string | null;
  createdAt: Date; updatedAt: Date;
}
export function mapCustomerAddressRow(row: Record<string, unknown>): CustomerAddressRow {
  return {
    tenantId: row.tenantId as string, id: row.id as string,
    customerProfileId: row.customerProfileId as string,
    type: row.type as string, label: row.label as string | null,
    isDefault: row.isDefault as boolean, fullName: row.fullName as string,
    phone: row.phone as string, addressLine: row.addressLine as string,
    area: row.area as string | null, thana: row.thana as string | null,
    district: row.district as string | null,
    division: row.division as string | null,
    postalCode: row.postalCode as string | null,
    country: row.country as string,
    normalizedHash: row.normalizedHash as string | null,
    sourceOrderId: row.sourceOrderId as string | null,
    createdAt: toDate(row.createdAt), updatedAt: toDate(row.updatedAt),
  };
}
const ADDRESS_COLUMNS =
  'tenant_id AS "tenantId", id, "customerProfileId", type::text AS type, ' +
  'label, "isDefault", "fullName", phone, "addressLine", area, thana, ' +
  'district, division, "postalCode", country, "normalizedHash", ' +
  '"sourceOrderId", ' +
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const ADDRESS_COLUMNS_A =
  'a.tenant_id AS "tenantId", a.id, a."customerProfileId", ' +
  'a.type::text AS type, a.label, a."isDefault", a."fullName", ' +
  'a.phone, a."addressLine", a.area, a.thana, a.district, ' +
  'a.division, a."postalCode", a.country, a."normalizedHash", ' +
  'a."sourceOrderId", ' +
  `(a."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `(a."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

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
  if (code === '23505') {
    throw codedError('P2002', 'Unique constraint failed (customers)', err);
  }
  if (code === '23503') {
    throw codedError('P2003', 'Foreign key constraint failed (customers)', err);
  }
  throw err;
}

/** Caller TenantTx surface the address-sync leaf needs (stock
 *  StockTx precedent: structural, never a pool/session accessor). */
export type CustomerAddressTx = {
  query: (
    sql: string,
    params?: unknown[],
  ) => Promise<Record<string, unknown>[]>;
};

/** Same input shape as CustomerAddressService.syncFromOrder. */
export interface SyncFromOrderInTxInput {
  customerProfileId: string | null | undefined;
  shippingAddress: unknown;
  billingAddress: unknown;
  orderId: string;
}

/**
 * Packet25-B — SQL InTx leaf twin of
 * CustomerAddressService.syncFromOrder, JOINING the caller's
 * TenantTx (never opens its own tx, never splits the owning
 * exactly-once closure across pools). Prerequisite leaf for
 * 'orders.create' (packet24-A census item 2); no closure key of
 * its own and no live caller yet — the owning closure's flag
 * governs it, so flag OFF is byte-identical Prisma today.
 *
 * Parity (shared addressSyncCandidates + addressFingerprint):
 * null profile -> 0; SHIPPING then BILLING (billing seeded from
 * shipping when uncaptured); fingerprint match within role
 * reuses the row untouched; otherwise insert with
 * isDefault = (first row of that role), identical field
 * fallbacks ('' / null / 'Bangladesh'), sourceOrderId stamped,
 * label NULL; returns rows created. tenant_id = $1 explicit on
 * every query (defence-in-depth over withTenant RLS; the Prisma
 * form filters by customerProfileId/type/hash only and relies
 * on RLS — a cross-tenant profile id here matches/inserts
 * nothing visible to the other tenant, and the FK + guard
 * trigger still apply). PII is bound-parameter only; the
 * advisory-lock key carries ids/role only, never address data.
 *
 * Pinned hardening divergences vs the Prisma form (golden-
 * asserted): per-(tenant, profile, role) pg_advisory_xact_lock
 * serialises concurrent leaf syncs (fixed SHIPPING->BILLING
 * lock order), so two parallel orders for one customer cannot
 * both miss the fingerprint check, both count 0 and both insert
 * isDefault=true — Prisma races into the
 * (customerProfileId, type, normalizedHash) unique index and
 * aborts the whole order tx with P2002, or double-defaults two
 * different first addresses. INSERT ... ON CONFLICT (that
 * unique) DO NOTHING additionally absorbs a race against a
 * concurrent Prisma-path writer (which takes no advisory lock)
 * as reuse instead of aborting the owning tx; created-count
 * comes from RETURNING, so it stays exact. Residual: a Prisma-
 * path writer racing the leaf with a DIFFERENT first address
 * can still double-default until every owning closure flips —
 * same exposure as today, never worse. Timestamps are the DB
 * tx clock (now() AT TIME ZONE 'UTC', POS-twin precedent).
 * Profile deleted mid-tx surfaces P2003-mapped, as Prisma
 * create would; a profile belonging to ANOTHER tenant also
 * P2003s (tenant-scoped profile check) instead of inserting a
 * cross-tenant address row as the Prisma form would.
 */
export async function syncCustomerAddressesFromOrderInTx(
  tx: CustomerAddressTx,
  tenantId: string,
  input: SyncFromOrderInTxInput,
): Promise<number> {
  const { customerProfileId } = input;
  if (!customerProfileId) return 0;
  const candidates = addressSyncCandidates(
    input.shippingAddress,
    input.billingAddress,
  );
  if (candidates.length === 0) return 0;
  // Cross-tenant hardening: the profile must belong to this
  // tenant. The Prisma form would insert under the caller
  // tenant pointing at another tenant's profile (FK is global,
  // tenant_id comes from the GUC default); here that reads as
  // P2003 not-found, like a deleted profile. One query per sync.
  const profile = await tx.query(
    `SELECT cp.id FROM "CustomerProfile" AS cp ` +
      `WHERE cp.tenant_id = $1 AND cp.id = $2 LIMIT 1`,
    [tenantId, customerProfileId],
  );
  if (profile.length === 0) {
    throw codedError(
      'P2003',
      'Foreign key constraint failed (customers)',
    );
  }
  let created = 0;
  for (const { type, addr } of candidates) {
    const hash = addressFingerprint(addr);
    await tx.query(
      `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
      [`customer-address-sync:${tenantId}:${customerProfileId}:${type}`],
    );
    const existing = await tx.query(
      `SELECT a.id FROM "CustomerAddress" AS a ` +
        `WHERE a.tenant_id = $1 AND a."customerProfileId" = $2 ` +
        `AND a.type = $3::"CustomerAddressType" ` +
        `AND a."normalizedHash" = $4 LIMIT 1`,
      [tenantId, customerProfileId, type, hash],
    );
    if (existing.length > 0) continue;
    const counts = await tx.query(
      `SELECT count(*)::int AS n FROM "CustomerAddress" AS a ` +
        `WHERE a.tenant_id = $1 AND a."customerProfileId" = $2 ` +
        `AND a.type = $3::"CustomerAddressType"`,
      [tenantId, customerProfileId, type],
    );
    try {
      const inserted = await tx.query(
        `INSERT INTO "CustomerAddress" AS a (tenant_id, id, ` +
          `"customerProfileId", type, "normalizedHash", "isDefault", ` +
          `"fullName", phone, "addressLine", area, thana, district, ` +
          `division, "postalCode", country, "sourceOrderId", ` +
          `"createdAt", "updatedAt") ` +
          `VALUES ($1, $2, $3, $4::"CustomerAddressType", $5, $6, $7, ` +
          `$8, $9, $10, $11, $12, $13, $14, $15, $16, ` +
          `${NOW_UTC}, ${NOW_UTC}) ` +
          `ON CONFLICT ("customerProfileId", type, "normalizedHash") ` +
          `DO NOTHING RETURNING a.id`,
        [
          tenantId,
          randomUUID(),
          customerProfileId,
          type,
          hash,
          Number(counts[0].n) === 0,
          addr.fullName ?? '',
          addr.phone ?? '',
          addr.addressLine ?? '',
          addr.area || null,
          addr.thana || null,
          addr.district || null,
          addr.division || null,
          addr.postalCode || null,
          addr.country || 'Bangladesh',
          input.orderId,
        ],
      );
      created += inserted.length;
    } catch (err) {
      rethrowMapped(err);
    }
  }
  return created;
}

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

  /** Packet14: getLinkedPhones parts (profile phone + link rows). */
  async linkedPhoneParts(tenantId: string, customerProfileId: string) {
    return this.database.withTenant(tenantId, async (tx) => {
      const profile = await tx.query(
        'SELECT phone FROM "CustomerProfile" ' +
          'WHERE tenant_id = $1 AND id = $2 LIMIT 1',
        [tenantId, customerProfileId],
      );
      const rows = await tx.query(
        'SELECT phone, source FROM "CustomerPhone" ' +
          'WHERE tenant_id = $1 AND "customerProfileId" = $2 ' +
          'ORDER BY source ASC, "createdAt" ASC, id ASC',
        [tenantId, customerProfileId],
      );
      return {
        profilePhone: (profile[0]?.phone as string | undefined) ?? null,
        rows: rows.map((r) => ({
          phone: r.phone as string,
          source: r.source as string,
        })),
      };
    }, READ_OPTIONS);
  }

  /** Live blocked-phone rows for exact phones (findOne block state). */
  async blockedPhones(tenantId: string, phones: string[], now: Date) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT id, phone FROM "BlockedPhone" WHERE tenant_id = $1 ' +
          'AND phone = ANY($2::text[]) AND "isActive" = true ' +
          'AND whitelisted = false ' +
          'AND ("expiresAt" IS NULL OR "expiresAt" > ' +
          "($3::timestamptz AT TIME ZONE 'UTC'))",
        [tenantId, phones, now.toISOString()],
      );
      return rows.map((r) => ({ id: r.id as string, phone: r.phone as string }));
    }, READ_OPTIONS);
  }

  /** Order IPs for findOne (no money columns selected). */
  async orderIpRows(tenantId: string, userId: string) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT "ipAddress", ' +
          `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", "displayId" ` +
          'FROM "Order" WHERE tenant_id = $1 AND "customerId" = $2 ' +
          'AND "trashedAt" IS NULL AND "ipAddress" IS NOT NULL ' +
          'ORDER BY "createdAt" DESC, id DESC LIMIT 200',
        [tenantId, userId],
      );
      return rows.map((r) => ({
        ipAddress: r.ipAddress as string | null,
        createdAt: toDate(r.createdAt),
        displayId: r.displayId as string,
      }));
    }, READ_OPTIONS);
  }

  async profileLastOrderIp(tenantId: string, userId: string) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT "lastOrderIp" FROM "CustomerProfile" ' +
          'WHERE tenant_id = $1 AND id = $2 LIMIT 1',
        [tenantId, userId],
      );
      return rows.length
        ? { lastOrderIp: rows[0].lastOrderIp as string | null }
        : null;
    }, READ_OPTIONS);
  }

  async blockedIps(tenantId: string, ips: string[], now: Date) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT id, ip, reason FROM "BlockedIp" WHERE tenant_id = $1 ' +
          'AND ip = ANY($2::text[]) AND "isActive" = true ' +
          'AND whitelisted = false ' +
          'AND ("expiresAt" IS NULL OR "expiresAt" > ' +
          "($3::timestamptz AT TIME ZONE 'UTC'))",
        [tenantId, ips, now.toISOString()],
      );
      return rows.map((r) => ({
        id: r.id as string, ip: r.ip as string,
        reason: r.reason as string | null,
      }));
    }, READ_OPTIONS);
  }

  /** Address book rows (findOne / getAddresses / address list). */
  async customerAddresses(tenantId: string, customerProfileId: string) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${ADDRESS_COLUMNS} FROM "CustomerAddress" ` +
          'WHERE tenant_id = $1 AND "customerProfileId" = $2 ' +
          'ORDER BY type ASC, "isDefault" DESC, "createdAt" ASC, id ASC',
        [tenantId, customerProfileId],
      );
      return rows.map(mapCustomerAddressRow);
    }, READ_OPTIONS);
  }

  async orderStatuses(tenantId: string) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT id, name FROM "OrderStatus" WHERE tenant_id = $1',
        [tenantId],
      );
      return rows.map((r) => ({ id: r.id as string, name: r.name as string }));
    }, READ_OPTIONS);
  }

  /** SALE order count for a status set (count only, no money). */
  async orderCountByStatuses(
    tenantId: string, userId: string, statusIds: string[],
  ) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT count(*)::text AS total FROM "Order" ' +
          'WHERE tenant_id = $1 AND "customerId" = $2 ' +
          'AND "trashedAt" IS NULL AND kind = $3::"OrderKind" ' +
          'AND "statusId" = ANY($4::text[])',
        [tenantId, userId, 'SALE', statusIds],
      );
      return Number(rows[0]?.total ?? 0);
    }, READ_OPTIONS);
  }

  /** isPhoneBlocked header (suspended profile by exact phone). */
  async suspendedUserByPhone(tenantId: string, phone: string) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT id, "betterAuthUserId" FROM "User" ' +
          'WHERE tenant_id = $1 AND "phoneNumber" = $2 ' +
          'AND status = $3::"UserStatus" LIMIT 1',
        [tenantId, phone, 'suspended'],
      );
      return rows.length
        ? {
            id: rows[0].id as string,
            betterAuthUserId: rows[0].betterAuthUserId as string | null,
          }
        : null;
    }, READ_OPTIONS);
  }

  /** resolveCustomerIdByPhones link rows. */
  async customerPhonesByPhones(tenantId: string, phones: string[]) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT phone, "customerProfileId" FROM "CustomerPhone" ' +
          'WHERE tenant_id = $1 AND phone = ANY($2::text[])',
        [tenantId, phones],
      );
      return rows.map((r) => ({
        phone: r.phone as string,
        customerProfileId: r.customerProfileId as string,
      }));
    }, READ_OPTIONS);
  }

  /** getOrderSummary customer select by phone variants / by id. */
  async summaryUser(
    tenantId: string,
    by: { variants: string[] } | { id: string },
  ) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows =
        'variants' in by
          ? await tx.query(
              'SELECT id, "firstName", "lastName", "phoneNumber", ' +
                '"betterAuthUserId" FROM "User" WHERE tenant_id = $1 ' +
                'AND "phoneNumber" = ANY($2::text[]) LIMIT 1',
              [tenantId, by.variants],
            )
          : await tx.query(
              'SELECT id, "firstName", "lastName", "phoneNumber", ' +
                '"betterAuthUserId" FROM "User" WHERE tenant_id = $1 ' +
                'AND id = $2 LIMIT 1',
              [tenantId, by.id],
            );
      return rows.length
        ? {
            id: rows[0].id as string,
            firstName: rows[0].firstName as string,
            lastName: rows[0].lastName as string,
            phoneNumber: rows[0].phoneNumber as string,
            betterAuthUserId: rows[0].betterAuthUserId as string | null,
          }
        : null;
    }, READ_OPTIONS);
  }

  async linkedCustomerIdByVariants(tenantId: string, variants: string[]) {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT "customerProfileId" FROM "CustomerPhone" ' +
          'WHERE tenant_id = $1 AND phone = ANY($2::text[]) LIMIT 1',
        [tenantId, variants],
      );
      return rows.length
        ? { customerProfileId: rows[0].customerProfileId as string }
        : null;
    }, READ_OPTIONS);
  }

  // ── Writes (packet18c, 'customers.writes') ─────────────────────
  // PII (phone/email/address) is bound-parameter only, never
  // logged/interpolated. findOrCreateCustomer (identity creation,
  // exactly-once-ish multi-table + central-auth check mid-closure)
  // stays PINNED on Prisma; syncFromOrder's Prisma form is pinned
  // to its caller tx, its SQL leaf is
  // syncCustomerAddressesFromOrderInTx above (packet25-B).

  /** block/unblock existence leg (exact Prisma select). */
  async userForBlock(
    tenantId: string,
    id: string,
  ): Promise<{ id: string; betterAuthUserId: string | null } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT u.id, u."betterAuthUserId" FROM "User" AS u ` +
            `WHERE u.tenant_id = $1 AND u.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;
        return {
          id: rows[0].id as string,
          betterAuthUserId: rows[0].betterAuthUserId as string | null,
        };
      },
      READ_OPTIONS,
    );
  }

  /** block/unblock status leg; org-member check stays in service. */
  async setUserStatus(
    tenantId: string,
    id: string,
    status: 'suspended' | 'active',
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "User" AS u SET status = $3, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE u.tenant_id = $1 AND u.id = $2 RETURNING u.id`,
          [tenantId, id, status],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (User)');
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * linkPhones closure (no caller tx): conflict check + inserts in
   * ONE tx. Prisma ran them as separate pooled queries, so a
   * mid-loop conflict there kept earlier inserts; here the whole
   * call rolls back (documented atomicity tightening, categories
   * remove precedent). Conflict message identical; insert races
   * surface P2002/P2003 raw as Prisma did.
   */
  async linkPhones(
    tenantId: string,
    customerProfileId: string,
    phones: string[],
    source: 'primary' | 'secondary',
  ): Promise<string[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const linked: string[] = [];
        for (const phone of phones) {
          const existing = await tx.query(
            `SELECT cp."customerProfileId" FROM "CustomerPhone" AS cp ` +
              `WHERE cp.tenant_id = $1 AND cp.phone = $2 LIMIT 1`,
            [tenantId, phone],
          );
          if (existing.length > 0) {
            if (existing[0].customerProfileId !== customerProfileId) {
              throw new ConflictException(
                'This phone number is already linked to another customer.',
              );
            }
            linked.push(phone);
            continue;
          }
          try {
            await tx.query(
              `INSERT INTO "CustomerPhone" AS cp ` +
                `(tenant_id, id, "customerProfileId", phone, source, ` +
                `"createdAt") VALUES ($1, $2, $3, $4, $5, ${NOW_UTC}) ` +
                `RETURNING cp.id`,
              [tenantId, randomUUID(), customerProfileId, phone, source],
            );
          } catch (err) {
            rethrowMapped(err);
          }
          linked.push(phone);
        }
        return linked;
      },
      WRITE_OPTIONS,
    );
  }

  /** setDefault: clear siblings + set one, one tx (Prisma tx parity). */
  async setDefaultAddress(
    tenantId: string,
    id: string,
  ): Promise<CustomerAddressRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT a."customerProfileId", a.type::text AS type ` +
            `FROM "CustomerAddress" AS a ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) return null;
        await tx.query(
          `UPDATE "CustomerAddress" AS a SET "isDefault" = $4, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE a.tenant_id = $1 AND a."customerProfileId" = $2 ` +
            `AND a.type = $3 RETURNING a.id`,
          [tenantId, current[0].customerProfileId, current[0].type, false],
        );
        const rows = await tx.query(
          `UPDATE "CustomerAddress" AS a SET "isDefault" = $3, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 ` +
            `RETURNING ${ADDRESS_COLUMNS_A}`,
          [tenantId, id, true],
        );
        if (rows.length === 0) {
          throw codedError(
            'P2025',
            'Record to update not found (CustomerAddress)',
          );
        }
        return mapCustomerAddressRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Address edit: current load + merged-field/fingerprint
   * derivation (service logic, verbatim) + UPDATE, one tx.
   * Missing/other-tenant -> null (service returns null, parity).
   */
  async updateAddress(
    tenantId: string,
    id: string,
    patch: Partial<AddressInput> & { label?: string | null },
  ): Promise<CustomerAddressRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const currentRows = await tx.query(
          `SELECT ${ADDRESS_COLUMNS_A} FROM "CustomerAddress" AS a ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (currentRows.length === 0) return null;
        const current = mapCustomerAddressRow(currentRows[0]);
        const merged: AddressInput = {
          fullName: patch.fullName ?? current.fullName,
          phone: patch.phone ?? current.phone,
          addressLine: patch.addressLine ?? current.addressLine,
          area: patch.area ?? current.area,
          thana: patch.thana ?? current.thana,
          district: patch.district ?? current.district,
          division: patch.division ?? current.division,
          postalCode: patch.postalCode ?? current.postalCode,
          country: patch.country ?? current.country,
        };
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        const bind = (value: unknown) => {
          params.push(value);
          return `$${params.length}`;
        };
        if (patch.label !== undefined) {
          sets.push(`label = ${bind(patch.label)}`);
        }
        sets.push(`"fullName" = ${bind(merged.fullName ?? '')}`);
        sets.push(`phone = ${bind(merged.phone ?? '')}`);
        sets.push(`"addressLine" = ${bind(merged.addressLine ?? '')}`);
        sets.push(`area = ${bind(merged.area || null)}`);
        sets.push(`thana = ${bind(merged.thana || null)}`);
        sets.push(`district = ${bind(merged.district || null)}`);
        sets.push(`division = ${bind(merged.division || null)}`);
        sets.push(`"postalCode" = ${bind(merged.postalCode || null)}`);
        sets.push(`country = ${bind(merged.country || 'Bangladesh')}`);
        sets.push(
          `"normalizedHash" = ${bind(addressFingerprint(merged))}`,
        );
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        try {
          const rows = await tx.query(
            `UPDATE "CustomerAddress" AS a SET ${sets.join(', ')} ` +
              `WHERE a.tenant_id = $1 AND a.id = $2 ` +
              `RETURNING ${ADDRESS_COLUMNS_A}`,
            params,
          );
          if (rows.length === 0) return null;
          return mapCustomerAddressRow(rows[0]);
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** Address delete; missing -> P2025 raw (Prisma delete parity). */
  async removeAddress(
    tenantId: string,
    id: string,
  ): Promise<CustomerAddressRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `DELETE FROM "CustomerAddress" AS a ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 ` +
            `RETURNING ${ADDRESS_COLUMNS_A}`,
          [tenantId, id],
        );
        if (rows.length === 0) {
          throw codedError(
            'P2025',
            'Record to delete not found (CustomerAddress)',
          );
        }
        return mapCustomerAddressRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * linkByEmail write leg (central lookup stays in the service,
   * before this tx): no-op when profile missing/already linked,
   * exactly as Prisma; unique race -> P2002 raw.
   */
  async linkProfileByEmail(
    tenantId: string,
    customerProfileId: string,
    baUserId: string,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT cp."betterAuthUserId" FROM "CustomerProfile" AS cp ` +
            `WHERE cp.tenant_id = $1 AND cp.id = $2 LIMIT 1`,
          [tenantId, customerProfileId],
        );
        if (rows.length === 0 || rows[0].betterAuthUserId) return;
        try {
          await tx.query(
            `UPDATE "CustomerProfile" AS cp ` +
              `SET "betterAuthUserId" = $3, "updatedAt" = ${NOW_UTC} ` +
              `WHERE cp.tenant_id = $1 AND cp.id = $2 RETURNING cp.id`,
            [tenantId, customerProfileId, baUserId],
          );
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** linkByPhone: unlinked profile by phone -> stamp central id. */
  async linkProfileByPhone(
    tenantId: string,
    betterAuthUserId: string,
    phone: string,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT cp.id FROM "CustomerProfile" AS cp ` +
            `WHERE cp.tenant_id = $1 AND cp.phone = $2 ` +
            `AND cp."betterAuthUserId" IS NULL LIMIT 1`,
          [tenantId, phone],
        );
        if (rows.length === 0) return;
        try {
          await tx.query(
            `UPDATE "CustomerProfile" AS cp ` +
              `SET "betterAuthUserId" = $3, "updatedAt" = ${NOW_UTC} ` +
              `WHERE cp.tenant_id = $1 AND cp.id = $2 RETURNING cp.id`,
            [tenantId, rows[0].id, betterAuthUserId],
          );
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }
}
