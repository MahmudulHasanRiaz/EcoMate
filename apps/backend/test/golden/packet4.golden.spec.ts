import * as fs from 'node:fs';
import * as path from 'node:path';
import { Prisma } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { CouponsDrizzleRepository } from '../../src/coupons/coupons-drizzle.repository';
import { ExpenseCategoriesDrizzleRepository } from '../../src/expense-categories/expense-categories-drizzle.repository';
import { SizeChartsDrizzleRepository } from '../../src/size-charts/size-charts-drizzle.repository';
import { StoreLocationsDrizzleRepository } from '../../src/store-locations/store-locations-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation proof, packet-4 batches (PLAN-v3
 * §5/§3, DEC-22): size-charts, store-locations, expense-categories,
 * coupons (findAll/findOne + store-locations public/admin variants +
 * coupons getUsage).
 *
 * New path = the real Drizzle repositories on DatabaseService
 * .withTenant (explicit tenant_id predicate + RLS). Old-shape =
 * parameterized SQL on a raw pg client with the tenant GUC set
 * tx-locally by hand and NO explicit tenant predicate anywhere —
 * what Prisma effectively executes under RLS alone — mapped in JS to
 * the Prisma result shape (include nesting, _count, Decimal, Date,
 * JSONB passthrough). Canonical-JSON zero-diff required every case.
 *
 * Deliberate deviation, both sides equally: list orderings add the
 * repositories' unique id tiebreaker. Production Prisma orders by the
 * sort key only, so tie order there is unspecified; the tiebreaker
 * only orders rows whose sort key ties (seeds include such pairs).
 *
 * Seeds: two tenants with overlapping names/slugs/codes, inactive
 * rows, nulls, createdAt/sortOrder/usedAt ties, DECIMAL trailing
 * zeros (60.00 / 10.50 / 0.10), JSONB tableData/socials (array /
 * object / empty / primitive / SQL NULL / JSON null), Bangla text,
 * and corrupt cross-tenant FK rows (tenant B rows pointing at tenant
 * A parents and vice versa: expense->category, category->account,
 * usage->coupon, usage->order) that neither path may surface.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

const PACKET4_TABLES = [
  'SizeChart', 'StoreLocation', 'Account', 'expense_categories',
  'Expense', 'Coupon', 'Order', 'CouponUsage',
];

let golden: GoldenDb;
let db: DatabaseService;
let oldPool: Pool;
let sizeCharts: SizeChartsDrizzleRepository;
let storeLocations: StoreLocationsDrizzleRepository;
let expenseCategories: ExpenseCategoriesDrizzleRepository;
let coupons: CouponsDrizzleRepository;

function serviceConfig(connectionString: string, poolMax = 4): DatabaseConfig {
  return {
    enabled: true,
    connectionString,
    poolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet4',
  };
}

type SeedRow = Record<string, unknown>;

/** Insert seed rows through withTenant, omitting tenant_id (GUC default + guard stamp it). */
async function seed(tenantId: string, table: string, rows: SeedRow[]): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      const inserted = await tx.query<{ tenant_id: string }>(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING tenant_id`,
        cols.map((c) => row[c]),
      );
      expect(inserted[0].tenant_id).toBe(tenantId);
    }
  });
}

const T = (d: string) => `${d}T10:00:00.000Z`;
// JSONB seed values are pre-stringified: node-pg would otherwise send a
// JS array as a Postgres array literal. The string 'null' stores a JSON
// null (distinct from SQL NULL, which the JS null below stores).
const J = (v: unknown) => JSON.stringify(v);

async function seedAll(): Promise<void> {
  // --- size charts (createdAt tie a-002/a-003; overlapping names in B;
  // tableData array/empty/object/SQL NULL/JSON null/primitive) ---
  await seed(TENANT_A, 'SizeChart', [
    { id: 'sc-a-001', name: 'পাঞ্জাবি সাইজ', description: 'বুক ও দৈর্ঘ্য মাপ', image: 'https://cdn.example/sc.png', tableData: J([{ size: 'M', chest: 42, length: '৪২' }, { size: 'L', chest: 44, length: null }]), isActive: true, createdAt: T('2026-01-03'), updatedAt: T('2026-01-05') },
    { id: 'sc-a-002', name: 'Shirt Size', description: null, image: null, tableData: J([]), isActive: false, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    { id: 'sc-a-003', name: 'Shirt Size', description: 'Inch chart', image: null, tableData: J({ unit: 'inch', rows: [['S', 38], ['M', 40]], note: null }), isActive: true, createdAt: T('2026-01-02'), updatedAt: T('2026-01-04') },
    { id: 'sc-a-004', name: 'Null Data', description: null, image: null, tableData: null, isActive: true, createdAt: T('2026-01-04'), updatedAt: T('2026-01-04') },
    { id: 'sc-a-005', name: 'Json Null', description: null, image: null, tableData: 'null', isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    { id: 'sc-a-006', name: 'Primitive Data', description: 'legacy import', image: null, tableData: J('plain-string'), isActive: false, createdAt: T('2026-01-06'), updatedAt: T('2026-01-06') },
  ]);
  await seed(TENANT_B, 'SizeChart', [
    { id: 'sc-b-001', name: 'পাঞ্জাবি সাইজ', description: null, image: null, tableData: J([{ size: 'XL', chest: 46 }]), isActive: true, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { id: 'sc-b-002', name: 'Shirt Size', description: null, image: null, tableData: J([]), isActive: false, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
  ]);

  // --- store locations (sortOrder ties; createdAt tie a-002/a-006
  // inside sortOrder 1 separates public asc from admin desc; inactive
  // a-003; comingSoon + null openingDate; socials object/SQL NULL/
  // array/JSON null/primitive; overlapping names in B) ---
  const locNulls = {
    city: null, district: null, phone: null, email: null, hours: null,
    mapUrl: null, socials: null, photo: null, openingDate: null,
  };
  await seed(TENANT_A, 'StoreLocation', [
    { ...locNulls, id: 'loc-a-001', name: 'ঢাকা শোরুম', type: 'SHOWROOM', address: 'বাড়ি ১, রোড ২, ধানমন্ডি', city: 'Dhaka', district: 'ঢাকা', phone: '+8801000000000', email: 'dhaka@store.test', hours: 'সকাল ১০টা – রাত ৯টা', mapUrl: 'https://maps.example/dhaka', socials: J({ facebook: 'https://fb.example/dhaka', instagram: null }), photo: 'https://cdn.example/dhaka.png', comingSoon: false, openingDate: T('2025-06-01'), isActive: true, sortOrder: 1, createdAt: T('2026-01-02'), updatedAt: T('2026-01-05') },
    { ...locNulls, id: 'loc-a-002', name: 'Dhaka Showroom', type: 'SHOWROOM', address: 'House 9, Uttara', city: 'Dhaka', comingSoon: true, isActive: true, sortOrder: 1, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { ...locNulls, id: 'loc-a-003', name: 'Chattogram Outlet', type: 'OUTLET', address: 'Agrabad, Chattogram', city: 'Chattogram', socials: J([{ platform: 'facebook', url: 'https://fb.example/ctg' }]), comingSoon: false, openingDate: T('2025-01-15'), isActive: false, sortOrder: 0, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    { ...locNulls, id: 'loc-a-004', name: 'Khulna Point', type: 'PICKUP', address: 'Khulna Sadar', socials: 'null', comingSoon: false, isActive: true, sortOrder: 0, createdAt: T('2026-01-04'), updatedAt: T('2026-01-04') },
    { ...locNulls, id: 'loc-a-005', name: 'Dhaka Showroom', type: 'WAREHOUSE', address: 'Gazipur', socials: J('legacy-socials'), comingSoon: false, isActive: true, sortOrder: 2, createdAt: T('2026-01-01'), updatedAt: T('2026-01-02') },
    { ...locNulls, id: 'loc-a-006', name: 'Sylhet Showroom', type: 'SHOWROOM', address: 'Zindabazar, Sylhet', city: 'Sylhet', comingSoon: false, isActive: true, sortOrder: 1, createdAt: T('2026-01-03'), updatedAt: T('2026-01-06') },
  ]);
  await seed(TENANT_B, 'StoreLocation', [
    { ...locNulls, id: 'loc-b-001', name: 'ঢাকা শোরুম', type: 'SHOWROOM', address: 'B address, Dhaka', city: 'Dhaka', comingSoon: false, isActive: true, sortOrder: 1, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    { ...locNulls, id: 'loc-b-002', name: 'Dhaka Showroom', type: 'SHOWROOM', address: 'B inactive', comingSoon: true, isActive: false, sortOrder: 0, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);

  // --- accounts + expense categories (overlapping code/name/slug in
  // B; sortOrder tie a-002/a-003; inactive a-002; accountId null;
  // corrupt cross-tenant accountId both ways) ---
  await seed(TENANT_A, 'Account', [
    { id: 'acc-a-001', code: '6100', name: 'ভাড়া ব্যয়' },
    { id: 'acc-a-002', code: '6200', name: 'Utilities Expense' },
  ]);
  await seed(TENANT_B, 'Account', [
    { id: 'acc-b-001', code: '6100', name: 'ভাড়া ব্যয়' },
  ]);
  const ecNulls = { description: null, icon: null, color: null, accountId: null };
  await seed(TENANT_A, 'expense_categories', [
    { ...ecNulls, id: 'ec-a-001', name: 'ভাড়া', slug: 'rent', description: 'দোকান ভাড়া', icon: 'home', color: '#2563eb', expenseKind: 'fixed', isActive: true, sortOrder: 1, createdAt: T('2026-01-01'), updatedAt: T('2026-01-03'), accountId: 'acc-a-001' },
    { ...ecNulls, id: 'ec-a-002', name: 'Utilities', slug: 'utilities', expenseKind: 'unclassified', isActive: false, sortOrder: 0, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    // Corrupt: tenant A category pointing at tenant B account.
    { ...ecNulls, id: 'ec-a-003', name: 'Marketing', slug: 'marketing', expenseKind: 'variable', isActive: true, sortOrder: 0, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03'), accountId: 'acc-b-001' },
    { ...ecNulls, id: 'ec-a-004', name: 'Transport', slug: 'transport', expenseKind: 'variable', isActive: true, sortOrder: 2, createdAt: T('2026-01-04'), updatedAt: T('2026-01-04'), accountId: 'acc-a-002' },
  ]);
  await seed(TENANT_B, 'expense_categories', [
    { ...ecNulls, id: 'ec-b-001', name: 'ভাড়া', slug: 'rent', expenseKind: 'fixed', isActive: true, sortOrder: 0, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01'), accountId: 'acc-b-001' },
    // Corrupt: tenant B category pointing at tenant A account.
    { ...ecNulls, id: 'ec-b-002', name: 'Utilities', slug: 'utilities', expenseKind: 'unclassified', isActive: false, sortOrder: 1, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02'), accountId: 'acc-a-001' },
  ]);
  await seed(TENANT_A, 'Expense', [
    { id: 'exp-a-001', categoryId: 'ec-a-001' },
    { id: 'exp-a-002', categoryId: 'ec-a-001' },
    { id: 'exp-a-003', categoryId: 'ec-a-003' },
    // Corrupt: tenant A expense pointing at tenant B category.
    { id: 'exp-a-corrupt', categoryId: 'ec-b-001' },
  ]);
  await seed(TENANT_B, 'Expense', [
    { id: 'exp-b-001', categoryId: 'ec-b-001' },
    // Corrupt: tenant B expense pointing at tenant A category.
    { id: 'exp-b-corrupt', categoryId: 'ec-a-001' },
  ]);

  // --- coupons (createdAt tie a-002/a-003; overlapping codes in B;
  // inactive a-002; null caps/dates; Decimal trailing zeros) ---
  const cpNulls = {
    minOrderValue: null, maxUses: null, maxUsesPerCustomer: null,
    percentageCap: null, startsAt: null, expiresAt: null,
  };
  await seed(TENANT_A, 'Coupon', [
    { ...cpNulls, id: 'cp-a-001', code: 'EID10', type: 'percentage', value: '10.50', minOrderValue: '1000.00', maxUses: 100, usedCount: 4, maxUsesPerCustomer: 2, percentageCap: '500.00', startsAt: T('2026-03-01'), expiresAt: T('2026-03-31'), isActive: true, createdAt: T('2026-01-03'), updatedAt: T('2026-01-05') },
    { ...cpNulls, id: 'cp-a-002', code: 'FLAT60', type: 'flat', value: '60.00', usedCount: 1, isActive: false, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    { ...cpNulls, id: 'cp-a-003', code: 'ZERO', type: 'flat', value: '0.00', minOrderValue: '0.10', usedCount: 0, isActive: true, createdAt: T('2026-01-02'), updatedAt: T('2026-01-04') },
    { ...cpNulls, id: 'cp-a-004', code: 'BIG', type: 'percentage', value: '99.90', minOrderValue: '9999.90', maxUses: 1, usedCount: 0, maxUsesPerCustomer: 1, percentageCap: '99.90', isActive: true, createdAt: T('2026-01-04'), updatedAt: T('2026-01-04') },
  ]);
  await seed(TENANT_B, 'Coupon', [
    { ...cpNulls, id: 'cp-b-001', code: 'EID10', type: 'percentage', value: '15.00', minOrderValue: '500.00', usedCount: 1, percentageCap: '250.50', isActive: true, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { ...cpNulls, id: 'cp-b-002', code: 'FLAT60', type: 'flat', value: '70.00', usedCount: 0, isActive: false, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);
  await seed(TENANT_A, 'Order', [
    { id: 'ord-a-001', displayId: 'ORD-1001', total: '1250.50' },
    { id: 'ord-a-002', displayId: 'ORD-1002', total: '60.00' },
    { id: 'ord-a-003', displayId: 'ORD-1003', total: '0.10' },
  ]);
  await seed(TENANT_B, 'Order', [
    { id: 'ord-b-001', displayId: 'ORD-1001', total: '777.00' },
    { id: 'ord-b-002', displayId: 'ORD-2002', total: '888.88' },
  ]);
  // Usages for cp-a-001: usedAt tie use-a-002/use-a-003 (id DESC
  // breaks it); use-a-003's order is tenant B's (corrupt -> order
  // null); userId null on use-a-002; discount trailing zeros.
  await seed(TENANT_A, 'CouponUsage', [
    { id: 'use-a-001', couponId: 'cp-a-001', orderId: 'ord-a-001', userId: 'user-1', discount: '100.50', usedAt: T('2026-02-01') },
    { id: 'use-a-002', couponId: 'cp-a-001', orderId: 'ord-a-002', userId: null, discount: '60.00', usedAt: T('2026-02-03') },
    { id: 'use-a-003', couponId: 'cp-a-001', orderId: 'ord-b-001', userId: 'user-2', discount: '10.10', usedAt: T('2026-02-03') },
    { id: 'use-a-004', couponId: 'cp-a-001', orderId: 'ord-a-003', userId: 'user-1', discount: '0.00', usedAt: T('2026-01-15') },
    { id: 'use-a-101', couponId: 'cp-a-002', orderId: 'ord-a-001', userId: null, discount: '60.00', usedAt: T('2026-02-02') },
    // Corrupt: tenant A usage pointing at tenant B coupon.
    { id: 'use-a-corrupt', couponId: 'cp-b-001', orderId: 'ord-a-002', userId: 'user-9', discount: '999.99', usedAt: T('2026-03-01') },
  ]);
  await seed(TENANT_B, 'CouponUsage', [
    { id: 'use-b-001', couponId: 'cp-b-001', orderId: 'ord-b-001', userId: 'user-1', discount: '77.00', usedAt: T('2026-02-01') },
    // Corrupt: tenant B usage pointing at tenant A coupon (newest).
    { id: 'use-b-corrupt', couponId: 'cp-a-001', orderId: 'ord-b-002', userId: 'user-9', discount: '888.88', usedAt: T('2026-03-02') },
  ]);
}

/* ---------------- old-shape (Prisma semantics, RLS only) ----------------
 * Raw pg client, tx-local GUC set by hand, NO tenant_id predicate in
 * any query below. Timestamps read AT TIME ZONE 'UTC' (Prisma reads
 * TIMESTAMP(3) wall time as UTC), DECIMAL pinned ::text and rebuilt
 * as Prisma.Decimal (Prisma's own construction), JSONB passed through
 * as pg parses it, _count/include nesting assembled in JS. */

type Q = (text: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>>;

async function oldTx<T>(tenantId: string, fn: (q: Q) => Promise<T>): Promise<T> {
  const client = await oldPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    const q: Q = async (text, params) =>
      (await client.query(text, params as never[])).rows as Array<Record<string, unknown>>;
    const result = await fn(q);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const dec = (v: unknown) => (v === null || v === undefined ? null : new Prisma.Decimal(v as string));

const SC_COLS =
  `s.tenant_id AS "tenantId", s.id, s.name, s.description, s.image,
   s."tableData", s."isActive",
   (s."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   (s."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

async function oldSizeChartsFindAll(tenantId: string) {
  return oldTx(tenantId, (q) =>
    q(`SELECT ${SC_COLS} FROM "SizeChart" s
       ORDER BY s."createdAt" DESC, s.id DESC`),
  );
}

async function oldSizeChartsFindOne(tenantId: string, id: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(`SELECT ${SC_COLS} FROM "SizeChart" s WHERE s.id = $1 LIMIT 1`, [id]),
  );
  return rows.length > 0 ? rows[0] : null;
}

const LOC_COLS =
  `s.tenant_id AS "tenantId", s.id, s.name, s.type, s.address, s.city,
   s.district, s.phone, s.email, s.hours, s."mapUrl", s.socials, s.photo,
   s."comingSoon",
   (s."openingDate" AT TIME ZONE 'UTC') AS "openingDate", s."isActive",
   s."sortOrder",
   (s."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   (s."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

async function oldLocationsFindAllPublic(tenantId: string) {
  return oldTx(tenantId, (q) =>
    q(`SELECT ${LOC_COLS} FROM "StoreLocation" s WHERE s."isActive" = $1
       ORDER BY s."sortOrder" ASC, s."createdAt" ASC, s.id ASC`, [true]),
  );
}

async function oldLocationsFindOnePublic(tenantId: string, id: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(`SELECT ${LOC_COLS} FROM "StoreLocation" s
       WHERE s.id = $1 AND s."isActive" = $2 LIMIT 1`, [id, true]),
  );
  return rows.length > 0 ? rows[0] : null;
}

async function oldLocationsFindAllAdmin(tenantId: string) {
  return oldTx(tenantId, (q) =>
    q(`SELECT ${LOC_COLS} FROM "StoreLocation" s
       ORDER BY s."sortOrder" ASC, s."createdAt" DESC, s.id ASC`),
  );
}

async function oldLocationsFindOneAdmin(tenantId: string, id: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(`SELECT ${LOC_COLS} FROM "StoreLocation" s WHERE s.id = $1 LIMIT 1`, [id]),
  );
  return rows.length > 0 ? rows[0] : null;
}

const EC_COLS =
  `ec.tenant_id AS "tenantId", ec.id, ec.name, ec.slug, ec.description,
   ec.icon, ec.color, ec."expenseKind", ec."isActive", ec."sortOrder",
   (ec."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   (ec."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", ec."accountId",
   (SELECT count(*)::int FROM "Expense" e WHERE e."categoryId" = ec.id)
     AS "expensesCount",
   a.id AS "account__id", a.code AS "account__code",
   a.name AS "account__name"`;
const EC_FROM =
  `FROM "expense_categories" ec LEFT JOIN "Account" a ON a.id = ec."accountId"`;

function mapOldExpenseCategory(row: Record<string, unknown>) {
  const { expensesCount, account__id, account__code, account__name, ...r } = row;
  return {
    ...r,
    _count: { expenses: expensesCount },
    account:
      account__id == null
        ? null
        : { id: account__id, code: account__code, name: account__name },
  };
}

async function oldExpenseCategoriesFindAll(tenantId: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(`SELECT ${EC_COLS} ${EC_FROM}
       ORDER BY ec."sortOrder" ASC, ec.id ASC`),
  );
  return rows.map(mapOldExpenseCategory);
}

async function oldExpenseCategoriesFindOne(tenantId: string, id: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(`SELECT ${EC_COLS} ${EC_FROM} WHERE ec.id = $1 LIMIT 1`, [id]),
  );
  return rows.length > 0 ? mapOldExpenseCategory(rows[0]) : null;
}

const CP_COLS =
  `c.tenant_id AS "tenantId", c.id, c.code, c.type,
   c.value::text AS value, c."minOrderValue"::text AS "minOrderValue",
   c."maxUses", c."usedCount", c."maxUsesPerCustomer",
   c."percentageCap"::text AS "percentageCap",
   (c."startsAt" AT TIME ZONE 'UTC') AS "startsAt",
   (c."expiresAt" AT TIME ZONE 'UTC') AS "expiresAt", c."isActive",
   (c."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   (c."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt",
   (SELECT count(*)::int FROM "CouponUsage" cu WHERE cu."couponId" = c.id)
     AS "usagesCount"`;

function mapOldCoupon(row: Record<string, unknown>) {
  const { usagesCount, value, minOrderValue, percentageCap, ...r } = row;
  return {
    ...r,
    value: dec(value),
    minOrderValue: dec(minOrderValue),
    percentageCap: dec(percentageCap),
    _count: { usages: usagesCount },
  };
}

async function oldCouponsFindAll(tenantId: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(`SELECT ${CP_COLS} FROM "Coupon" c
       ORDER BY c."createdAt" DESC, c.id DESC`),
  );
  return rows.map(mapOldCoupon);
}

async function oldCouponsFindOne(tenantId: string, id: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(`SELECT ${CP_COLS} FROM "Coupon" c WHERE c.id = $1 LIMIT 1`, [id]),
  );
  return rows.length > 0 ? mapOldCoupon(rows[0]) : null;
}

async function oldCouponsGetUsage(
  tenantId: string, couponId: string, page: number, perPage: number,
) {
  return oldTx(tenantId, async (q) => {
    const rows = await q(
      `SELECT cu.tenant_id AS "tenantId", cu.id, cu."couponId",
              cu."orderId", cu."userId", cu.discount::text AS discount,
              (cu."usedAt" AT TIME ZONE 'UTC') AS "usedAt",
              o.id AS "orderRowId", o."displayId" AS "orderDisplayId",
              o.total::text AS "orderTotal"
       FROM "CouponUsage" cu
       LEFT JOIN "Order" o ON o.id = cu."orderId"
       WHERE cu."couponId" = $1
       ORDER BY cu."usedAt" DESC, cu.id DESC
       LIMIT $2 OFFSET $3`,
      [couponId, perPage, (page - 1) * perPage],
    );
    const countRows = await q(
      `SELECT count(*)::int AS total FROM "CouponUsage" WHERE "couponId" = $1`,
      [couponId],
    );
    const total = countRows[0].total as number;
    return {
      data: rows.map((row) => {
        const { discount, orderRowId, orderDisplayId, orderTotal, ...r } = row;
        return {
          ...r,
          discount: dec(discount),
          order:
            orderRowId == null
              ? null
              : { id: orderRowId, displayId: orderDisplayId, total: dec(orderTotal) },
        };
      }),
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  });
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-packet4] mode=${golden.mode} server=${golden.serverVersion}`);

  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try {
    await owner.query(fs.readFileSync(path.join(__dirname, 'packet4-schema.sql'), 'utf8'));
  } finally {
    await owner.end();
  }

  db = new DatabaseService({ config: serviceConfig(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);
  sizeCharts = new SizeChartsDrizzleRepository(db);
  storeLocations = new StoreLocationsDrizzleRepository(db);
  expenseCategories = new ExpenseCategoriesDrizzleRepository(db);
  coupons = new CouponsDrizzleRepository(db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy();
  await oldPool?.end();
  await golden?.stop();
}, 60_000);

describe('size-charts golden equivalence', () => {
  it('findAll A (inactive included, createdAt tie id DESC)', async () => {
    const rows = await sizeCharts.findAll(TENANT_A);
    expect(rows.map((r) => r.id)).toEqual([
      'sc-a-006', 'sc-a-004', 'sc-a-001', 'sc-a-003', 'sc-a-002', 'sc-a-005',
    ]);
    assertZeroDiff('size-charts findAll A', await oldSizeChartsFindAll(TENANT_A), rows);
  });

  it('findAll B (same names as A)', async () => {
    assertZeroDiff('size-charts findAll B', await oldSizeChartsFindAll(TENANT_B), await sizeCharts.findAll(TENANT_B));
  });

  it('tableData JSONB: array/object/empty/SQL NULL/JSON null/primitive identical', async () => {
    const byId = new Map((await sizeCharts.findAll(TENANT_A)).map((r) => [r.id, r]));
    expect(byId.get('sc-a-001')?.tableData).toEqual([
      { size: 'M', chest: 42, length: '৪২' }, { size: 'L', chest: 44, length: null },
    ]);
    expect(byId.get('sc-a-003')?.tableData).toEqual({
      unit: 'inch', rows: [['S', 38], ['M', 40]], note: null,
    });
    expect(byId.get('sc-a-002')?.tableData).toEqual([]);
    expect(byId.get('sc-a-004')?.tableData).toBeNull(); // SQL NULL
    expect(byId.get('sc-a-005')?.tableData).toBeNull(); // JSON null
    expect(byId.get('sc-a-006')?.tableData).toBe('plain-string');
    expect(byId.get('sc-a-002')?.description).toBeNull();
    expect(byId.get('sc-a-001')?.createdAt).toBeInstanceOf(Date);
  });

  it('findOne hit / inactive / miss / cross-tenant', async () => {
    assertZeroDiff('size-chart findOne A', await oldSizeChartsFindOne(TENANT_A, 'sc-a-001'), await sizeCharts.findOne(TENANT_A, 'sc-a-001'));
    const inactive = await sizeCharts.findOne(TENANT_A, 'sc-a-002');
    expect(inactive?.isActive).toBe(false);
    assertZeroDiff('size-chart findOne inactive', await oldSizeChartsFindOne(TENANT_A, 'sc-a-002'), inactive);
    expect(await sizeCharts.findOne(TENANT_A, 'sc-nope')).toBeNull();
    assertZeroDiff('size-chart findOne miss', await oldSizeChartsFindOne(TENANT_A, 'sc-nope'), null);
    expect(await sizeCharts.findOne(TENANT_A, 'sc-b-001')).toBeNull();
    assertZeroDiff('size-chart findOne cross', await oldSizeChartsFindOne(TENANT_A, 'sc-b-001'), null);
    expect(await sizeCharts.findOne(TENANT_B, 'sc-a-001')).toBeNull();
    assertZeroDiff('size-chart findOne cross B->A', await oldSizeChartsFindOne(TENANT_B, 'sc-a-001'), null);
  });
});

describe('store-locations golden equivalence', () => {
  it('findAllPublic A (active only, sortOrder+createdAt asc+id order)', async () => {
    const rows = await storeLocations.findAllPublic(TENANT_A);
    expect(rows.map((r) => r.id)).toEqual([
      'loc-a-004', 'loc-a-001', 'loc-a-002', 'loc-a-006', 'loc-a-005',
    ]);
    expect(rows.every((r) => r.isActive)).toBe(true);
    assertZeroDiff('locations public A', await oldLocationsFindAllPublic(TENANT_A), rows);
  });

  it('findAllPublic B (same names as A, inactive excluded)', async () => {
    const rows = await storeLocations.findAllPublic(TENANT_B);
    expect(rows.map((r) => r.id)).toEqual(['loc-b-001']);
    assertZeroDiff('locations public B', await oldLocationsFindAllPublic(TENANT_B), rows);
  });

  it('findAllAdmin A (all rows, sortOrder+createdAt desc+id order)', async () => {
    const rows = await storeLocations.findAllAdmin(TENANT_A);
    expect(rows.map((r) => r.id)).toEqual([
      'loc-a-004', 'loc-a-003', 'loc-a-002', 'loc-a-006', 'loc-a-001', 'loc-a-005',
    ]);
    assertZeroDiff('locations admin A', await oldLocationsFindAllAdmin(TENANT_A), rows);
  });

  it('findAllAdmin B (inactive included)', async () => {
    const rows = await storeLocations.findAllAdmin(TENANT_B);
    expect(rows.map((r) => r.id)).toEqual(['loc-b-002', 'loc-b-001']);
    assertZeroDiff('locations admin B', await oldLocationsFindAllAdmin(TENANT_B), rows);
  });

  it('socials JSONB + openingDate/comingSoon/null shapes identical', async () => {
    const byId = new Map((await storeLocations.findAllAdmin(TENANT_A)).map((r) => [r.id, r]));
    expect(byId.get('loc-a-001')?.socials).toEqual({
      facebook: 'https://fb.example/dhaka', instagram: null,
    });
    expect(byId.get('loc-a-001')?.openingDate).toBeInstanceOf(Date);
    expect(byId.get('loc-a-002')?.socials).toBeNull(); // SQL NULL
    expect(byId.get('loc-a-002')?.openingDate).toBeNull();
    expect(byId.get('loc-a-002')?.comingSoon).toBe(true);
    expect(byId.get('loc-a-003')?.socials).toEqual([
      { platform: 'facebook', url: 'https://fb.example/ctg' },
    ]);
    expect(byId.get('loc-a-004')?.socials).toBeNull(); // JSON null
    expect(byId.get('loc-a-005')?.socials).toBe('legacy-socials');
  });

  it('findOnePublic hit / inactive null / miss / cross-tenant', async () => {
    assertZeroDiff('location public one A', await oldLocationsFindOnePublic(TENANT_A, 'loc-a-001'), await storeLocations.findOnePublic(TENANT_A, 'loc-a-001'));
    expect(await storeLocations.findOnePublic(TENANT_A, 'loc-a-003')).toBeNull();
    assertZeroDiff('location public one inactive', await oldLocationsFindOnePublic(TENANT_A, 'loc-a-003'), null);
    expect(await storeLocations.findOnePublic(TENANT_A, 'loc-nope')).toBeNull();
    assertZeroDiff('location public one miss', await oldLocationsFindOnePublic(TENANT_A, 'loc-nope'), null);
    expect(await storeLocations.findOnePublic(TENANT_A, 'loc-b-001')).toBeNull();
    assertZeroDiff('location public one cross', await oldLocationsFindOnePublic(TENANT_A, 'loc-b-001'), null);
  });

  it('findOneAdmin hit / inactive returned / miss / cross-tenant', async () => {
    assertZeroDiff('location admin one A', await oldLocationsFindOneAdmin(TENANT_A, 'loc-a-001'), await storeLocations.findOneAdmin(TENANT_A, 'loc-a-001'));
    const inactive = await storeLocations.findOneAdmin(TENANT_A, 'loc-a-003');
    expect(inactive?.isActive).toBe(false);
    assertZeroDiff('location admin one inactive', await oldLocationsFindOneAdmin(TENANT_A, 'loc-a-003'), inactive);
    expect(await storeLocations.findOneAdmin(TENANT_A, 'loc-nope')).toBeNull();
    assertZeroDiff('location admin one miss', await oldLocationsFindOneAdmin(TENANT_A, 'loc-nope'), null);
    expect(await storeLocations.findOneAdmin(TENANT_B, 'loc-a-001')).toBeNull();
    assertZeroDiff('location admin one cross B->A', await oldLocationsFindOneAdmin(TENANT_B, 'loc-a-001'), null);
  });
});

describe('expense-categories golden equivalence', () => {
  it('findAll A (inactive included, sortOrder tie id ASC, _count + account)', async () => {
    const rows = await expenseCategories.findAll(TENANT_A);
    expect(rows.map((r) => r.id)).toEqual(['ec-a-002', 'ec-a-003', 'ec-a-001', 'ec-a-004']);
    assertZeroDiff('expense-categories findAll A', await oldExpenseCategoriesFindAll(TENANT_A), rows);
  });

  it('findAll B (same slugs/names as A)', async () => {
    assertZeroDiff('expense-categories findAll B', await oldExpenseCategoriesFindAll(TENANT_B), await expenseCategories.findAll(TENANT_B));
  });

  it('_count.expenses excludes corrupt cross-tenant expenses (A rent=2, B rent=1)', async () => {
    const a = new Map((await expenseCategories.findAll(TENANT_A)).map((r) => [r.id, r]));
    expect(a.get('ec-a-001')?._count.expenses).toBe(2);
    expect(a.get('ec-a-002')?._count.expenses).toBe(0);
    expect(a.get('ec-a-003')?._count.expenses).toBe(1);
    expect(a.get('ec-a-004')?._count.expenses).toBe(0);
    const b = new Map((await expenseCategories.findAll(TENANT_B)).map((r) => [r.id, r]));
    expect(b.get('ec-b-001')?._count.expenses).toBe(1);
    expect(b.get('ec-b-002')?._count.expenses).toBe(0);
  });

  it('account include: own account object, null accountId, corrupt cross-tenant -> null', async () => {
    const a = new Map((await expenseCategories.findAll(TENANT_A)).map((r) => [r.id, r]));
    expect(a.get('ec-a-001')?.account).toEqual({
      id: 'acc-a-001', code: '6100', name: 'ভাড়া ব্যয়',
    });
    expect(a.get('ec-a-002')?.account).toBeNull();
    expect(a.get('ec-a-002')?.accountId).toBeNull();
    // accountId points at tenant B's account: invisible, never leaked.
    expect(a.get('ec-a-003')?.accountId).toBe('acc-b-001');
    expect(a.get('ec-a-003')?.account).toBeNull();
    const b = new Map((await expenseCategories.findAll(TENANT_B)).map((r) => [r.id, r]));
    expect(b.get('ec-b-001')?.account?.id).toBe('acc-b-001');
    expect(b.get('ec-b-002')?.account).toBeNull();
  });

  it('findOne hit / corrupt-account / inactive / miss / cross-tenant', async () => {
    assertZeroDiff('expense-category findOne A', await oldExpenseCategoriesFindOne(TENANT_A, 'ec-a-001'), await expenseCategories.findOne(TENANT_A, 'ec-a-001'));
    assertZeroDiff('expense-category findOne corrupt account', await oldExpenseCategoriesFindOne(TENANT_A, 'ec-a-003'), await expenseCategories.findOne(TENANT_A, 'ec-a-003'));
    const inactive = await expenseCategories.findOne(TENANT_A, 'ec-a-002');
    expect(inactive?.isActive).toBe(false);
    assertZeroDiff('expense-category findOne inactive', await oldExpenseCategoriesFindOne(TENANT_A, 'ec-a-002'), inactive);
    expect(await expenseCategories.findOne(TENANT_A, 'ec-nope')).toBeNull();
    assertZeroDiff('expense-category findOne miss', await oldExpenseCategoriesFindOne(TENANT_A, 'ec-nope'), null);
    expect(await expenseCategories.findOne(TENANT_A, 'ec-b-001')).toBeNull();
    assertZeroDiff('expense-category findOne cross', await oldExpenseCategoriesFindOne(TENANT_A, 'ec-b-001'), null);
  });
});

describe('coupons golden equivalence', () => {
  it('findAll A (inactive included, createdAt tie id DESC, _count.usages)', async () => {
    const rows = await coupons.findAll(TENANT_A);
    expect(rows.map((r) => r.id)).toEqual(['cp-a-004', 'cp-a-001', 'cp-a-003', 'cp-a-002']);
    assertZeroDiff('coupons findAll A', await oldCouponsFindAll(TENANT_A), rows);
  });

  it('findAll B (same codes as A)', async () => {
    assertZeroDiff('coupons findAll B', await oldCouponsFindAll(TENANT_B), await coupons.findAll(TENANT_B));
  });

  it('_count.usages excludes corrupt cross-tenant usages (A EID10=4, B EID10=1)', async () => {
    const a = new Map((await coupons.findAll(TENANT_A)).map((r) => [r.id, r]));
    expect(a.get('cp-a-001')?._count.usages).toBe(4);
    expect(a.get('cp-a-002')?._count.usages).toBe(1);
    expect(a.get('cp-a-003')?._count.usages).toBe(0);
    expect(a.get('cp-a-004')?._count.usages).toBe(0);
    const b = new Map((await coupons.findAll(TENANT_B)).map((r) => [r.id, r]));
    expect(b.get('cp-b-001')?._count.usages).toBe(1);
    expect(b.get('cp-b-002')?._count.usages).toBe(0);
  });

  it('findOne hit / inactive / miss / cross-tenant', async () => {
    assertZeroDiff('coupon findOne A', await oldCouponsFindOne(TENANT_A, 'cp-a-001'), await coupons.findOne(TENANT_A, 'cp-a-001'));
    const inactive = await coupons.findOne(TENANT_A, 'cp-a-002');
    expect(inactive?.isActive).toBe(false);
    assertZeroDiff('coupon findOne inactive', await oldCouponsFindOne(TENANT_A, 'cp-a-002'), inactive);
    expect(await coupons.findOne(TENANT_A, 'cp-nope')).toBeNull();
    assertZeroDiff('coupon findOne miss', await oldCouponsFindOne(TENANT_A, 'cp-nope'), null);
    expect(await coupons.findOne(TENANT_A, 'cp-b-001')).toBeNull();
    assertZeroDiff('coupon findOne cross', await oldCouponsFindOne(TENANT_A, 'cp-b-001'), null);
  });

  it('money Decimal: instance + JSON equality old vs new, trailing zeros normalised, nulls stay null', async () => {
    const [oldRow, newRow] = [
      await oldCouponsFindOne(TENANT_A, 'cp-a-001'),
      await coupons.findOne(TENANT_A, 'cp-a-001'),
    ];
    expect(newRow?.value).toBeInstanceOf(Prisma.Decimal);
    // Prisma serialises Decimal 10.50 as "10.5", 1000.00 as "1000".
    expect(JSON.stringify({ v: newRow?.value })).toBe('{"v":"10.5"}');
    expect(JSON.stringify({ v: newRow?.minOrderValue })).toBe('{"v":"1000"}');
    expect(JSON.stringify({ v: newRow?.percentageCap })).toBe('{"v":"500"}');
    expect(newRow?.startsAt).toBeInstanceOf(Date);
    const oldCoupon = oldRow as { value: unknown; minOrderValue: unknown; percentageCap: unknown };
    for (const key of ['value', 'minOrderValue', 'percentageCap'] as const) {
      expect(JSON.stringify({ v: newRow?.[key] })).toBe(
        JSON.stringify({ v: oldCoupon[key] }),
      );
    }
    const byId = new Map((await coupons.findAll(TENANT_A)).map((r) => [r.id, r]));
    expect(JSON.stringify({ v: byId.get('cp-a-002')?.value })).toBe('{"v":"60"}');
    expect(byId.get('cp-a-002')?.minOrderValue).toBeNull();
    expect(byId.get('cp-a-002')?.percentageCap).toBeNull();
    expect(byId.get('cp-a-002')?.startsAt).toBeNull();
    expect(byId.get('cp-a-002')?.expiresAt).toBeNull();
    expect(JSON.stringify({ v: byId.get('cp-a-003')?.value })).toBe('{"v":"0"}');
    expect(JSON.stringify({ v: byId.get('cp-a-003')?.minOrderValue })).toBe('{"v":"0.1"}');
    expect(JSON.stringify({ v: byId.get('cp-a-004')?.value })).toBe('{"v":"99.9"}');
    expect(JSON.stringify({ v: byId.get('cp-a-004')?.minOrderValue })).toBe('{"v":"9999.9"}');
  });

  const usageCases: Array<[string, string, string, number, number]> = [
    ['getUsage A cp-a-001 page1 size2 (usedAt tie id DESC)', TENANT_A, 'cp-a-001', 1, 2],
    ['getUsage A cp-a-001 page2 size2', TENANT_A, 'cp-a-001', 2, 2],
    ['getUsage A cp-a-001 page99 beyond end', TENANT_A, 'cp-a-001', 99, 2],
    ['getUsage A cp-a-001 all size20', TENANT_A, 'cp-a-001', 1, 20],
    ['getUsage A cp-a-002 single', TENANT_A, 'cp-a-002', 1, 20],
    ['getUsage A cp-a-003 zero usages', TENANT_A, 'cp-a-003', 1, 20],
    ['getUsage B cp-b-001 own only', TENANT_B, 'cp-b-001', 1, 20],
    ['getUsage A unknown coupon empty page', TENANT_A, 'cp-nope', 1, 20],
  ];
  it.each(usageCases)('%s', async (label, tenantId, couponId, page, perPage) => {
    assertZeroDiff(
      label,
      await oldCouponsGetUsage(tenantId, couponId, page, perPage),
      await coupons.getUsage(tenantId, couponId, page, perPage),
    );
  });

  it('getUsage order include: own order object, corrupt cross-tenant order -> null, Decimal JSON', async () => {
    const page = await coupons.getUsage(TENANT_A, 'cp-a-001', 1, 20);
    expect(page.data.map((u) => u.id)).toEqual([
      'use-a-003', 'use-a-002', 'use-a-001', 'use-a-004',
    ]);
    expect(page.meta).toEqual({ total: 4, page: 1, perPage: 20, totalPages: 1 });
    // use-a-003's orderId is tenant B's order: invisible, never leaked.
    expect(page.data[0].orderId).toBe('ord-b-001');
    expect(page.data[0].order).toBeNull();
    expect(page.data[1].order).toMatchObject({ id: 'ord-a-002', displayId: 'ORD-1002' });
    expect(JSON.stringify({ v: page.data[1].order?.total })).toBe('{"v":"60"}');
    expect(page.data[1].userId).toBeNull();
    expect(page.data[2].order).toMatchObject({ id: 'ord-a-001', displayId: 'ORD-1001' });
    expect(JSON.stringify({ v: page.data[2].order?.total })).toBe('{"v":"1250.5"}');
    expect(page.data[2].discount).toBeInstanceOf(Prisma.Decimal);
    expect(JSON.stringify({ v: page.data[2].discount })).toBe('{"v":"100.5"}');
    expect(JSON.stringify({ v: page.data[0].discount })).toBe('{"v":"10.1"}');
    expect(JSON.stringify({ v: page.data[3].discount })).toBe('{"v":"0"}');
    expect(JSON.stringify({ v: page.data[3].order?.total })).toBe('{"v":"0.1"}');
    expect(page.data.every((u) => u.tenantId === TENANT_A)).toBe(true);
    // Corrupt tenant B usage (newest) never surfaces.
    expect(page.data.some((u) => u.id === 'use-b-corrupt')).toBe(false);
  });
});

describe('packet-4 tenant isolation (real RLS, ecomate_app NOBYPASSRLS)', () => {
  it('lists contain no tenant B rows (all four modules, as A)', async () => {
    const lists = [
      await sizeCharts.findAll(TENANT_A),
      await storeLocations.findAllPublic(TENANT_A),
      await storeLocations.findAllAdmin(TENANT_A),
      await expenseCategories.findAll(TENANT_A),
      await coupons.findAll(TENANT_A),
      (await coupons.getUsage(TENANT_A, 'cp-a-001', 1, 20)).data,
    ];
    for (const rows of lists) {
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.tenantId === TENANT_A)).toBe(true);
      expect(rows.some((r) => r.id.includes('-b-'))).toBe(false);
    }
  });

  it('no GUC: raw ecomate_app sees 0 rows in every packet-4 table', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      for (const t of PACKET4_TABLES) {
        const r = await client.query(`SELECT count(*)::int AS c FROM "${t}"`);
        expect({ table: t, count: r.rows[0].c }).toEqual({ table: t, count: 0 });
      }
    } finally {
      await client.end();
    }
  });

  it('catalog: RLS enabled+forced + tenant_isolation policy on every packet-4 table', async () => {
    const client = new Client({ connectionString: golden.ownerUrl });
    await client.connect();
    try {
      const r = await client.query(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
                pg_get_userbyid(c.relowner) AS owner
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
         ORDER BY c.relname`,
        [PACKET4_TABLES],
      );
      expect(r.rows).toHaveLength(PACKET4_TABLES.length);
      for (const row of r.rows) {
        expect(row).toMatchObject({
          relrowsecurity: true, relforcerowsecurity: true, owner: 'ecomate_owner',
        });
      }
      const pol = await client.query(
        `SELECT tablename FROM pg_policies
         WHERE policyname = 'tenant_isolation' AND tablename = ANY($1::text[])`,
        [PACKET4_TABLES],
      );
      expect(pol.rowCount).toBe(PACKET4_TABLES.length);
    } finally {
      await client.end();
    }
  });

  it('FORCE RLS: owner without GUC sees 0 size charts, with GUC A sees A only', async () => {
    const client = new Client({ connectionString: golden.ownerUrl });
    await client.connect();
    try {
      expect((await client.query('SELECT id FROM "SizeChart"')).rowCount).toBe(0);
      expect((await client.query('SELECT id FROM "Coupon"')).rowCount).toBe(0);
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
      expect((await client.query('SELECT id FROM "SizeChart"')).rowCount).toBe(6);
      expect((await client.query('SELECT id FROM "Coupon"')).rowCount).toBe(4);
      await client.query('COMMIT');
    } finally {
      await client.end();
    }
  });

  it('cross-tenant insert: explicit tenant_id=B under GUC A overwritten to A by guard', async () => {
    const inserted = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ tenant_id: string }>(
        `INSERT INTO "SizeChart" (tenant_id, id, name, "updatedAt")
         VALUES ($1, 'sc-cross-001', 'Cross', now()) RETURNING tenant_id`,
        [TENANT_B],
      ),
    );
    expect(inserted[0].tenant_id).toBe(TENANT_A);
    expect(await sizeCharts.findOne(TENANT_B, 'sc-cross-001')).toBeNull();
    await db.withTenant(TENANT_A, (tx) =>
      tx.query(`DELETE FROM "SizeChart" WHERE id = 'sc-cross-001'`),
    );
  });

  it('insert with no GUC rejected by guard trigger', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      await expect(
        client.query(
          `INSERT INTO "Coupon" (id, code, value, "updatedAt")
           VALUES ('cp-noguc-001', 'NOGUC', 10.00, now())`,
        ),
      ).rejects.toThrow(/tenant context missing/);
    } finally {
      await client.end();
    }
  });

  it('cross-tenant UPDATE/DELETE affect 0 rows (coupon + store location)', async () => {
    const updated = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ id: string }>(
        `UPDATE "Coupon" SET "isActive" = false WHERE id = 'cp-b-001' RETURNING id`,
      ),
    );
    expect(updated).toHaveLength(0);
    const deleted = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ id: string }>(`DELETE FROM "StoreLocation" WHERE id = 'loc-b-001' RETURNING id`),
    );
    expect(deleted).toHaveLength(0);
    expect((await coupons.findOne(TENANT_B, 'cp-b-001'))?.isActive).toBe(true);
    expect((await storeLocations.findOneAdmin(TENANT_B, 'loc-b-001'))?.name).toBe('ঢাকা শোরুম');
  });
});
