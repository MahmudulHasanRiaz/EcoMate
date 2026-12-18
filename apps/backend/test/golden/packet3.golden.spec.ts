import * as fs from 'node:fs';
import * as path from 'node:path';
import { Prisma } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { CmsPagesDrizzleRepository } from '../../src/cms-pages/cms-pages-drizzle.repository';
import { ShippingDrizzleRepository } from '../../src/shipping/shipping-drizzle.repository';
import { SuppliersDrizzleRepository } from '../../src/suppliers/suppliers-drizzle.repository';
import { TagsDrizzleRepository } from '../../src/tags/tags-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation proof, packet-3 batches (PLAN-v3
 * §5/§3, DEC-22): suppliers, shipping, cms-pages, tags.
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
 * Seeds: two tenants with overlapping slugs/names, inactive rows,
 * nulls, timestamp/sortOrder/title ties, DECIMAL trailing zeros
 * (60.00), JSONB districts/config (object/array/primitive/SQL NULL/
 * JSON null), Bangla text, a tag name carrying literal %_\ search
 * metacharacters, draft/inactive/archived products behind the tag
 * facet gate, 12 supplier payments (findOne take-10 + invoice
 * grouping), and corrupt cross-tenant FK rows (tenant B rows pointing
 * at tenant A parents and vice versa) that neither path may surface.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

const PACKET3_TABLES = [
  'Supplier', 'Purchase', 'SupplierPayment', 'SupplierPaymentInvoice',
  'ShippingOption', 'ShippingZoneGroup', 'CmsPage', 'Tag', 'Product',
  'ProductTag',
];

let golden: GoldenDb;
let db: DatabaseService;
let oldPool: Pool;
let suppliers: SuppliersDrizzleRepository;
let shipping: ShippingDrizzleRepository;
let cmsPages: CmsPagesDrizzleRepository;
let tags: TagsDrizzleRepository;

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
    applicationName: 'ecomate-golden-packet3',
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
  // --- suppliers (createdAt tie a-002/a-003; overlapping slug/name in B) ---
  const supNulls = {
    contactPerson: null, email: null, phone: null, address: null,
    city: null, taxId: null, paymentTerms: null, notes: null,
  };
  await seed(TENANT_A, 'Supplier', [
    { ...supNulls, id: 'sup-a-001', name: 'ঢাকা সাপ্লাই', slug: 'dhaka-supply', contactPerson: 'Rahim Uddin', email: 'rahim@supplier.test', phone: '+8801000000000', address: 'House 1, Road 2', city: 'Dhaka', country: 'Bangladesh', taxId: 'TIN-001', paymentTerms: 'Net 30', notes: 'Main supplier', isActive: true, createdAt: T('2026-01-03'), updatedAt: T('2026-01-05'), totalPurchases: '1250.50', totalPaid: '60.00', balance: '1190.50' },
    { ...supNulls, id: 'sup-a-002', name: 'Alpha Traders', slug: 'alpha-traders', country: 'Bangladesh', isActive: false, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02'), totalPurchases: '0.00', totalPaid: '0.00', balance: '0.00' },
    { ...supNulls, id: 'sup-a-003', name: 'Beta Traders', slug: 'beta-traders', city: 'Chattogram', country: 'Bangladesh', isActive: true, createdAt: T('2026-01-02'), updatedAt: T('2026-01-04'), totalPurchases: '123456.70', totalPaid: '123456.70', balance: '0.00' },
    { ...supNulls, id: 'sup-a-004', name: 'Gamma Trading', slug: 'gamma-trading', country: 'Bangladesh', isActive: true, createdAt: T('2026-01-04'), updatedAt: T('2026-01-04'), totalPurchases: '10.10', totalPaid: '0.10', balance: '10.00' },
  ]);
  await seed(TENANT_B, 'Supplier', [
    { ...supNulls, id: 'sup-b-001', name: 'ঢাকা সাপ্লাই', slug: 'dhaka-supply', country: 'Bangladesh', isActive: true, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03'), totalPurchases: '777.00', totalPaid: '777.00', balance: '0.00' },
    { ...supNulls, id: 'sup-b-002', name: 'Alpha Traders', slug: 'alpha-traders', country: 'Bangladesh', isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01'), totalPurchases: '5.00', totalPaid: '5.00', balance: '0.00' },
  ]);
  await seed(TENANT_A, 'Purchase', [
    { id: 'pur-a-001', supplierId: 'sup-a-001' },
    { id: 'pur-a-002', supplierId: 'sup-a-001' },
    { id: 'pur-a-003', supplierId: 'sup-a-003' },
    // Corrupt: tenant A purchase pointing at tenant B supplier.
    { id: 'pur-a-corrupt', supplierId: 'sup-b-001' },
  ]);
  await seed(TENANT_B, 'Purchase', [
    { id: 'pur-b-001', supplierId: 'sup-b-001' },
    // Corrupt: tenant B purchase pointing at tenant A supplier.
    { id: 'pur-b-corrupt', supplierId: 'sup-a-001' },
  ]);

  // --- payments: 12 for sup-a-001 (take-10, createdAt tie on the newest
  // pair pay-a-011/012), 1 for sup-a-003, 1 for sup-b-001, corrupt both ways ---
  const payNulls = {
    paymentMethod: null, accountId: null, reference: null, notes: null,
    journalEntryId: null, reversalJournalEntryId: null,
  };
  const paymentsA: SeedRow[] = [];
  for (let i = 1; i <= 12; i++) {
    const n = String(i).padStart(3, '0');
    // pay-a-011 and pay-a-012 tie on createdAt (newest); id DESC breaks it.
    const day = i === 12 ? 11 : i;
    paymentsA.push({
      ...payNulls,
      id: `pay-a-${n}`,
      supplierId: 'sup-a-001',
      amount: i === 12 ? '60.00' : i === 11 ? '0.10' : `${i}0.50`,
      paidAt: T(`2026-02-${String(i).padStart(2, '0')}`),
      createdAt: T(`2026-01-${String(day).padStart(2, '0')}`),
    });
  }
  paymentsA[11] = {
    ...paymentsA[11], paymentMethod: 'bank', accountId: 'acc-001',
    reference: 'REF-012', notes: 'ঢাকা পেমেন্ট', journalEntryId: 'je-a-012',
  };
  paymentsA[10] = { ...paymentsA[10], paymentMethod: 'cash', reversalJournalEntryId: 'je-a-rev-011' };
  paymentsA.push({
    ...payNulls, id: 'pay-a-101', supplierId: 'sup-a-003', amount: '123456.70',
    paidAt: T('2026-02-01'), createdAt: T('2026-02-01'),
  });
  // Corrupt: tenant A payment pointing at tenant B supplier.
  paymentsA.push({
    ...payNulls, id: 'pay-a-corrupt', supplierId: 'sup-b-001', amount: '999.99',
    paidAt: T('2026-03-01'), createdAt: T('2026-03-01'),
  });
  await seed(TENANT_A, 'SupplierPayment', paymentsA);
  await seed(TENANT_B, 'SupplierPayment', [
    { ...payNulls, id: 'pay-b-001', supplierId: 'sup-b-001', amount: '777.00', paidAt: T('2026-02-01'), createdAt: T('2026-02-01') },
    // Corrupt: tenant B payment pointing at tenant A supplier (newest of all).
    { ...payNulls, id: 'pay-b-corrupt', supplierId: 'sup-a-001', amount: '888.88', paidAt: T('2026-03-02'), createdAt: T('2026-03-02') },
  ]);
  // Invoices: pay-a-012 has two (seeded id-descending; read id ASC),
  // pay-a-011 one, pay-a-010 none, pay-a-001 one (outside take-10).
  await seed(TENANT_A, 'SupplierPaymentInvoice', [
    { id: 'inv-a-002', paymentId: 'pay-a-012', invoiceNo: 'PINV-260112-0002' },
    { id: 'inv-a-001', paymentId: 'pay-a-012', invoiceNo: 'PINV-260112-0001' },
    { id: 'inv-a-003', paymentId: 'pay-a-011', invoiceNo: 'PINV-260111-0001' },
    { id: 'inv-a-004', paymentId: 'pay-a-001', invoiceNo: 'PINV-260101-0001' },
    { id: 'inv-a-005', paymentId: 'pay-a-101', invoiceNo: 'PINV-260201-0001' },
  ]);
  await seed(TENANT_B, 'SupplierPaymentInvoice', [
    { id: 'inv-b-001', paymentId: 'pay-b-001', invoiceNo: 'PINV-260201-0001' },
    // Corrupt: tenant B invoice pointing at tenant A payment.
    { id: 'inv-b-corrupt', paymentId: 'pay-a-012', invoiceNo: 'PINV-CORRUPT-0001' },
  ]);

  // --- shipping options (sortOrder tie a-001/a-002; inactive a-003) ---
  await seed(TENANT_A, 'ShippingOption', [
    { id: 'opt-a-001', name: 'Inside Dhaka', amount: '60.00', isActive: true, sortOrder: 1, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    { id: 'opt-a-002', name: 'Outside Dhaka', amount: '120.50', isActive: true, sortOrder: 1, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    { id: 'opt-a-003', name: 'ঢাকার ভিতরে', amount: '0.00', isActive: false, sortOrder: 0, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { id: 'opt-a-004', name: 'Express', amount: '250.00', isActive: true, sortOrder: 2, createdAt: T('2026-01-04'), updatedAt: T('2026-01-04') },
  ]);
  await seed(TENANT_B, 'ShippingOption', [
    { id: 'opt-b-001', name: 'Inside Dhaka', amount: '70.00', isActive: true, sortOrder: 1, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    { id: 'opt-b-002', name: 'Outside Dhaka', amount: '130.00', isActive: false, sortOrder: 0, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
  ]);

  // --- zone groups (createdAt tie a-002/a-003; null label/amount;
  // districts array / empty array / nested object / JSON null) ---
  await seed(TENANT_A, 'ShippingZoneGroup', [
    { id: 'zone-a-001', label: 'Dhaka Zone', type: 'inside', amount: '60.00', districts: J(['Dhaka', 'Gazipur', 'নারায়ণগঞ্জ']), isActive: true, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { id: 'zone-a-002', label: null, type: 'outside', amount: null, districts: J([]), isActive: false, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    { id: 'zone-a-003', label: 'Chattogram Zone', type: 'outside', amount: '120.00', districts: J({ divisions: ['Chattogram'], priority: 1, express: true, note: null }), isActive: true, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    { id: 'zone-a-004', label: 'Null Districts', type: 'inside', amount: '0.10', districts: 'null', isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);
  await seed(TENANT_B, 'ShippingZoneGroup', [
    { id: 'zone-b-001', label: 'Dhaka Zone', type: 'inside', amount: '70.00', districts: J(['Dhaka']), isActive: true, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { id: 'zone-b-002', label: null, type: 'outside', amount: null, districts: J(['Khulna']), isActive: false, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
  ]);

  // --- cms pages (sortOrder ties, title tie a-001/a-005, createdAt tie
  // a-001/a-005, inactive, footer flags, config object/SQL NULL/JSON
  // null/array/primitive, null effectiveDate/templateKey/meta) ---
  await seed(TENANT_A, 'CmsPage', [
    { id: 'cms-a-001', slug: 'about-us', title: 'About Us', content: '<p>আমাদের সম্পর্কে</p>', isActive: true, showInFooter: true, sortOrder: 1, type: 'content', templateKey: null, config: J({ hero: { heading: 'স্বাগতম', show: true }, tags: ['a', 1, null] }), metaDescription: 'About us page', ogImage: 'https://cdn.example/about.png', effectiveDate: T('2026-01-15'), version: 3, createdAt: T('2026-01-02'), updatedAt: T('2026-01-06') },
    { id: 'cms-a-002', slug: 'privacy', title: 'Privacy Policy', content: '<p>Privacy</p>', isActive: true, showInFooter: true, sortOrder: 1, type: 'policy', templateKey: 'privacy-v1', config: null, metaDescription: null, ogImage: null, effectiveDate: null, version: 1, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { id: 'cms-a-003', slug: 'terms', title: 'Terms', content: '<p>Terms</p>', isActive: false, showInFooter: true, sortOrder: 0, type: 'policy', templateKey: 'terms-v1', config: 'null', metaDescription: null, ogImage: null, effectiveDate: null, version: 2, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    { id: 'cms-a-004', slug: 'bangla-page', title: 'আমাদের পেজ', content: '<p>বাংলা</p>', isActive: true, showInFooter: false, sortOrder: 1, type: 'content', templateKey: null, config: J('plain-string'), metaDescription: null, ogImage: null, effectiveDate: T('2026-02-01'), version: 1, createdAt: T('2026-01-04'), updatedAt: T('2026-01-04') },
    { id: 'cms-a-005', slug: 'about-us-2', title: 'About Us', content: '<p>Second about</p>', isActive: true, showInFooter: true, sortOrder: 1, type: 'content', templateKey: null, config: J(42), metaDescription: null, ogImage: null, effectiveDate: null, version: 1, createdAt: T('2026-01-02'), updatedAt: T('2026-01-07') },
    { id: 'cms-a-006', slug: 'hidden-config', title: 'Hidden', content: '<p>Hidden</p>', isActive: false, showInFooter: false, sortOrder: 5, type: 'content', templateKey: null, config: J([1, 'x', true, null]), metaDescription: null, ogImage: null, effectiveDate: null, version: 1, createdAt: T('2026-01-05'), updatedAt: T('2026-01-05') },
  ]);
  await seed(TENANT_B, 'CmsPage', [
    { id: 'cms-b-001', slug: 'about-us', title: 'About Us', content: '<p>B about</p>', isActive: true, showInFooter: true, sortOrder: 1, type: 'content', templateKey: null, config: J({ b: true }), metaDescription: null, ogImage: null, effectiveDate: null, version: 1, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    { id: 'cms-b-002', slug: 'privacy', title: 'Privacy Policy', content: '<p>B privacy</p>', isActive: false, showInFooter: true, sortOrder: 0, type: 'policy', templateKey: null, config: null, metaDescription: null, ogImage: null, effectiveDate: null, version: 1, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);

  // --- tags + products + links (literal %_\ name, draft/inactive/
  // archived product gates, denormalised productCount mismatch) ---
  await seed(TENANT_A, 'Tag', [
    { id: 'tag-a-001', name: 'Summer', slug: 'summer', productCount: 99, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    { id: 'tag-a-002', name: 'sale%_\\x', slug: 'sale-literal', productCount: 0, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    { id: 'tag-a-003', name: 'salexy', slug: 'salexy', productCount: 1, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { id: 'tag-a-004', name: 'Draft Only', slug: 'draft-only', productCount: 1, createdAt: T('2026-01-04'), updatedAt: T('2026-01-04') },
    { id: 'tag-a-005', name: 'Inactive Only', slug: 'inactive-only', productCount: 1, createdAt: T('2026-01-05'), updatedAt: T('2026-01-05') },
    { id: 'tag-a-006', name: 'বাংলা ট্যাগ', slug: 'bangla-tag', productCount: 2, createdAt: T('2026-01-06'), updatedAt: T('2026-01-06') },
    { id: 'tag-a-007', name: 'No Products', slug: 'no-products', productCount: 0, createdAt: T('2026-01-07'), updatedAt: T('2026-01-07') },
    { id: 'tag-a-008', name: 'Archived Only', slug: 'archived-only', productCount: 1, createdAt: T('2026-01-08'), updatedAt: T('2026-01-08') },
  ]);
  await seed(TENANT_B, 'Tag', [
    { id: 'tag-b-001', name: 'Summer', slug: 'summer', productCount: 1, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    { id: 'tag-b-002', name: 'sale%_\\x', slug: 'sale-literal', productCount: 0, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
  ]);
  await seed(TENANT_A, 'Product', [
    { id: 'prod-a-001', isActive: true, status: 'active' },
    { id: 'prod-a-002', isActive: true, status: 'draft' },
    { id: 'prod-a-003', isActive: false, status: 'active' },
    { id: 'prod-a-004', isActive: true, status: 'archived' },
    { id: 'prod-a-005', isActive: false, status: 'draft' },
  ]);
  await seed(TENANT_B, 'Product', [
    { id: 'prod-b-001', isActive: true, status: 'active' },
    { id: 'prod-b-002', isActive: true, status: 'draft' },
  ]);
  await seed(TENANT_A, 'ProductTag', [
    { productId: 'prod-a-001', tagId: 'tag-a-001' },
    { productId: 'prod-a-002', tagId: 'tag-a-001' },
    { productId: 'prod-a-003', tagId: 'tag-a-001' },
    { productId: 'prod-a-001', tagId: 'tag-a-002' },
    { productId: 'prod-a-004', tagId: 'tag-a-003' },
    { productId: 'prod-a-002', tagId: 'tag-a-004' },
    { productId: 'prod-a-003', tagId: 'tag-a-005' },
    { productId: 'prod-a-001', tagId: 'tag-a-006' },
    { productId: 'prod-a-005', tagId: 'tag-a-006' },
    { productId: 'prod-a-004', tagId: 'tag-a-008' },
    // Corrupt: tenant A link to tenant B (visible) product on Draft
    // Only — _count counts the A link row, the facet gate must not
    // see the B product.
    { productId: 'prod-b-001', tagId: 'tag-a-004' },
  ]);
  await seed(TENANT_B, 'ProductTag', [
    { productId: 'prod-b-001', tagId: 'tag-b-001' },
    { productId: 'prod-b-002', tagId: 'tag-b-001' },
    // Corrupt: tenant B link pointing at tenant A tag / A product.
    { productId: 'prod-b-001', tagId: 'tag-a-007' },
    { productId: 'prod-a-001', tagId: 'tag-b-002' },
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

const SUP_COLS =
  `s.tenant_id AS "tenantId", s.id, s.name, s.slug, s."contactPerson", s.email,
   s.phone, s.address, s.city, s.country, s."taxId", s."paymentTerms", s.notes,
   s."isActive",
   (s."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   (s."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt",
   s."totalPurchases"::text AS "totalPurchases",
   s."totalPaid"::text AS "totalPaid", s.balance::text AS balance`;

function mapOldSupplier(row: Record<string, unknown>) {
  const { purchasesCount, totalPurchases, totalPaid, balance, ...r } = row;
  return {
    ...r,
    totalPurchases: dec(totalPurchases),
    totalPaid: dec(totalPaid),
    balance: dec(balance),
    _count: { purchases: purchasesCount },
  };
}

async function oldSuppliersFindAll(tenantId: string, activeOnly: boolean, page: number, perPage: number) {
  return oldTx(tenantId, async (q) => {
    const params: unknown[] = [];
    const where = activeOnly ? 'WHERE s."isActive" = $1' : '';
    if (activeOnly) params.push(true);
    const rows = await q(
      `SELECT ${SUP_COLS},
              (SELECT count(*)::int FROM "Purchase" p WHERE p."supplierId" = s.id) AS "purchasesCount"
       FROM "Supplier" s ${where}
       ORDER BY s."createdAt" DESC, s.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, perPage, (page - 1) * perPage],
    );
    const countRows = await q(
      `SELECT count(*)::int AS total FROM "Supplier" s ${where}`,
      params,
    );
    const total = countRows[0].total as number;
    return {
      data: rows.map(mapOldSupplier),
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  });
}

async function oldSuppliersFindOne(tenantId: string, id: string) {
  return oldTx(tenantId, async (q) => {
    const rows = await q(
      `SELECT ${SUP_COLS},
              (SELECT count(*)::int FROM "Purchase" p WHERE p."supplierId" = s.id) AS "purchasesCount"
       FROM "Supplier" s WHERE s.id = $1 LIMIT 1`,
      [id],
    );
    if (rows.length === 0) return null;
    const paymentRows = await q(
      `SELECT tenant_id AS "tenantId", id, "supplierId", amount::text AS amount,
              ("paidAt" AT TIME ZONE 'UTC') AS "paidAt", "paymentMethod",
              "accountId", reference, notes, "journalEntryId",
              "reversalJournalEntryId",
              ("createdAt" AT TIME ZONE 'UTC') AS "createdAt"
       FROM "SupplierPayment" WHERE "supplierId" = $1
       ORDER BY "createdAt" DESC, id DESC LIMIT 10`,
      [id],
    );
    const invoicesByPayment = new Map<string, Array<Record<string, unknown>>>();
    if (paymentRows.length > 0) {
      const invoiceRows = await q(
        `SELECT tenant_id AS "tenantId", id, "paymentId", "invoiceNo"
         FROM "SupplierPaymentInvoice"
         WHERE "paymentId" = ANY($1::text[]) ORDER BY id ASC`,
        [paymentRows.map((r) => r.id)],
      );
      for (const inv of invoiceRows) {
        const list = invoicesByPayment.get(inv.paymentId as string);
        if (list) list.push(inv);
        else invoicesByPayment.set(inv.paymentId as string, [inv]);
      }
    }
    return {
      ...mapOldSupplier(rows[0]),
      payments: paymentRows.map(({ amount, ...r }) => ({
        ...r,
        amount: dec(amount),
        invoices: invoicesByPayment.get(r.id as string) ?? [],
      })),
    };
  });
}

async function oldShippingOptions(tenantId: string, activeOnly: boolean) {
  return oldTx(tenantId, async (q) => {
    const rows = await q(
      `SELECT o.tenant_id AS "tenantId", o.id, o.name, o.amount::text AS amount,
              o."isActive", o."sortOrder",
              (o."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
              (o."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"
       FROM "ShippingOption" o ${activeOnly ? 'WHERE o."isActive" = $1' : ''}
       ORDER BY o."sortOrder" ASC, o.id ASC`,
      activeOnly ? [true] : [],
    );
    return rows.map(({ amount, ...r }) => ({ ...r, amount: dec(amount) }));
  });
}

async function oldShippingZoneGroups(tenantId: string, activeOnly: boolean) {
  return oldTx(tenantId, async (q) => {
    const rows = await q(
      `SELECT z.tenant_id AS "tenantId", z.id, z.label, z.type,
              z.amount::text AS amount, z.districts, z."isActive",
              (z."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
              (z."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"
       FROM "ShippingZoneGroup" z ${activeOnly ? 'WHERE z."isActive" = $1' : ''}
       ORDER BY z."createdAt" DESC, z.id DESC`,
      activeOnly ? [true] : [],
    );
    return rows.map(({ amount, ...r }) => ({ ...r, amount: dec(amount) }));
  });
}

const CMS_COLS =
  `c.tenant_id AS "tenantId", c.id, c.slug, c.title, c.content, c."isActive",
   c."showInFooter", c."sortOrder", c.type, c."templateKey", c.config,
   c."metaDescription", c."ogImage",
   (c."effectiveDate" AT TIME ZONE 'UTC') AS "effectiveDate", c.version,
   (c."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   (c."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

async function oldCmsFindAll(tenantId: string) {
  return oldTx(tenantId, (q) =>
    q(
      `SELECT ${CMS_COLS} FROM "CmsPage" c
       ORDER BY c."sortOrder" ASC, c."createdAt" DESC, c.id DESC`,
    ),
  );
}

async function oldCmsFindActivePublic(tenantId: string) {
  return oldTx(tenantId, (q) =>
    q(
      `SELECT c.id, c.slug, c.title, c.type,
              (c."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"
       FROM "CmsPage" c WHERE c."isActive" = $1
       ORDER BY c."sortOrder" ASC, c.title ASC, c.id ASC`,
      [true],
    ),
  );
}

async function oldCmsFindActiveForFooter(tenantId: string) {
  return oldTx(tenantId, (q) =>
    q(
      `SELECT c.id, c.slug, c.title, c.type FROM "CmsPage" c
       WHERE c."isActive" = $1 AND c."showInFooter" = $2
       ORDER BY c."sortOrder" ASC, c.title ASC, c.id ASC`,
      [true, true],
    ),
  );
}

async function oldCmsFindOne(tenantId: string, id: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(`SELECT ${CMS_COLS} FROM "CmsPage" c WHERE c.id = $1 LIMIT 1`, [id]),
  );
  return rows.length > 0 ? rows[0] : null;
}

async function oldCmsFindBySlug(tenantId: string, slug: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(`SELECT ${CMS_COLS} FROM "CmsPage" c WHERE c.slug = $1 LIMIT 1`, [slug]),
  );
  return rows.length > 0 ? rows[0] : null;
}

const TAG_COLS =
  `t.tenant_id AS "tenantId", t.id, t.name, t.slug, t."productCount",
   (t."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   (t."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt",
   (SELECT count(*)::int FROM "ProductTag" pt WHERE pt."tagId" = t.id) AS "productsCount"`;

function mapOldTag(row: Record<string, unknown>) {
  const { productsCount, ...r } = row;
  return { ...r, _count: { products: productsCount } };
}

async function oldTagsFindAll(tenantId: string, search?: string) {
  return oldTx(tenantId, async (q) => {
    // Prisma contains + mode insensitive = literal substring, no
    // LIKE wildcards (packet-2 employees precedent).
    const rows = search
      ? await q(
          `SELECT ${TAG_COLS} FROM "Tag" t
           WHERE strpos(lower(t.name), lower($1)) > 0
           ORDER BY t.name ASC, t.id ASC`,
          [search],
        )
      : await q(`SELECT ${TAG_COLS} FROM "Tag" t ORDER BY t.name ASC, t.id ASC`);
    return rows.map(mapOldTag);
  });
}

async function oldTagsFindFacets(tenantId: string) {
  return oldTx(tenantId, async (q) => {
    const rows = await q(
      `SELECT ${TAG_COLS} FROM "Tag" t
       WHERE EXISTS (
         SELECT 1 FROM "ProductTag" pt
         JOIN "Product" p ON p.id = pt."productId"
         WHERE pt."tagId" = t.id AND p."isActive" = $1 AND p.status <> $2)
       ORDER BY t.name ASC, t.id ASC`,
      [true, 'draft'],
    );
    return rows.map(mapOldTag);
  });
}

async function oldTagsFindOne(tenantId: string, id: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(`SELECT ${TAG_COLS} FROM "Tag" t WHERE t.id = $1 LIMIT 1`, [id]),
  );
  return rows.length > 0 ? mapOldTag(rows[0]) : null;
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-packet3] mode=${golden.mode} server=${golden.serverVersion}`);

  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try {
    await owner.query(fs.readFileSync(path.join(__dirname, 'packet3-schema.sql'), 'utf8'));
  } finally {
    await owner.end();
  }

  db = new DatabaseService({ config: serviceConfig(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);
  suppliers = new SuppliersDrizzleRepository(db);
  shipping = new ShippingDrizzleRepository(db);
  cmsPages = new CmsPagesDrizzleRepository(db);
  tags = new TagsDrizzleRepository(db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy();
  await oldPool?.end();
  await golden?.stop();
}, 60_000);

describe('suppliers golden equivalence', () => {
  const findAllCases: Array<[string, string, boolean, number, number]> = [
    ['findAll A (incl. inactive, createdAt tie)', TENANT_A, false, 1, 20],
    ['findAll A activeOnly', TENANT_A, true, 1, 20],
    ['findAll B (same slugs/names as A)', TENANT_B, false, 1, 20],
    ['findAll B activeOnly', TENANT_B, true, 1, 20],
    ['pagination A page1 size2', TENANT_A, false, 1, 2],
    ['pagination A page2 size2', TENANT_A, false, 2, 2],
    ['pagination A page99 beyond end', TENANT_A, false, 99, 2],
    ['pagination A activeOnly page2 size2', TENANT_A, true, 2, 2],
  ];
  it.each(findAllCases)('%s', async (label, tenantId, activeOnly, page, perPage) => {
    assertZeroDiff(label, await oldSuppliersFindAll(tenantId, activeOnly, page, perPage), await suppliers.findAll(tenantId, activeOnly, page, perPage));
  });

  it('_count.purchases excludes corrupt cross-tenant purchases (A=2, B=1)', async () => {
    const a = await suppliers.findOne(TENANT_A, 'sup-a-001');
    const b = await suppliers.findOne(TENANT_B, 'sup-b-001');
    expect(a?._count.purchases).toBe(2);
    expect(b?._count.purchases).toBe(1);
  });

  it('findOne sup-a-001: take-10 payments, newest tie id DESC, invoice grouping, no corrupt rows', async () => {
    const row = await suppliers.findOne(TENANT_A, 'sup-a-001');
    expect(row?.payments.map((p) => p.id)).toEqual([
      'pay-a-012', 'pay-a-011', 'pay-a-010', 'pay-a-009', 'pay-a-008',
      'pay-a-007', 'pay-a-006', 'pay-a-005', 'pay-a-004', 'pay-a-003',
    ]);
    expect(row?.payments[0].invoices.map((i) => i.id)).toEqual(['inv-a-001', 'inv-a-002']);
    expect(row?.payments[1].invoices.map((i) => i.id)).toEqual(['inv-a-003']);
    expect(row?.payments[2].invoices).toEqual([]);
    expect(row?.payments.every((p) => p.tenantId === TENANT_A)).toBe(true);
    expect(row?.payments.flatMap((p) => p.invoices).every((i) => i.tenantId === TENANT_A)).toBe(true);
    assertZeroDiff('supplier findOne A', await oldSuppliersFindOne(TENANT_A, 'sup-a-001'), row);
  });

  it('findOne sup-b-001: own payment only, corrupt A payment/invoice invisible', async () => {
    const row = await suppliers.findOne(TENANT_B, 'sup-b-001');
    expect(row?.payments.map((p) => p.id)).toEqual(['pay-b-001']);
    expect(row?.payments[0].invoices.map((i) => i.invoiceNo)).toEqual(['PINV-260201-0001']);
    assertZeroDiff('supplier findOne B', await oldSuppliersFindOne(TENANT_B, 'sup-b-001'), row);
  });

  it('findOne no payments / inactive / miss / cross-tenant', async () => {
    const empty = await suppliers.findOne(TENANT_A, 'sup-a-002');
    expect(empty?.payments).toEqual([]);
    expect(empty?.isActive).toBe(false);
    assertZeroDiff('supplier findOne empty', await oldSuppliersFindOne(TENANT_A, 'sup-a-002'), empty);
    assertZeroDiff('supplier findOne a-003', await oldSuppliersFindOne(TENANT_A, 'sup-a-003'), await suppliers.findOne(TENANT_A, 'sup-a-003'));
    expect(await suppliers.findOne(TENANT_A, 'sup-nope')).toBeNull();
    assertZeroDiff('supplier findOne miss', await oldSuppliersFindOne(TENANT_A, 'sup-nope'), null);
    expect(await suppliers.findOne(TENANT_A, 'sup-b-001')).toBeNull();
    assertZeroDiff('supplier findOne cross', await oldSuppliersFindOne(TENANT_A, 'sup-b-001'), null);
    expect(await suppliers.findOne(TENANT_B, 'sup-a-001')).toBeNull();
    assertZeroDiff('supplier findOne cross B->A', await oldSuppliersFindOne(TENANT_B, 'sup-a-001'), null);
  });

  it('money Decimal: instance + JSON equality old vs new, trailing zeros normalised', async () => {
    const [oldRow, newRow] = [
      await oldSuppliersFindOne(TENANT_A, 'sup-a-001'),
      await suppliers.findOne(TENANT_A, 'sup-a-001'),
    ];
    expect(newRow?.totalPurchases).toBeInstanceOf(Prisma.Decimal);
    // Prisma serialises Decimal 60.00 as "60" (scale normalised).
    expect(JSON.stringify({ v: newRow?.totalPaid })).toBe('{"v":"60"}');
    expect(JSON.stringify({ v: newRow?.totalPurchases })).toBe('{"v":"1250.5"}');
    expect(JSON.stringify({ v: newRow?.payments[0].amount })).toBe('{"v":"60"}');
    expect(JSON.stringify({ v: newRow?.payments[1].amount })).toBe('{"v":"0.1"}');
    const oldPayments = (oldRow as { payments: Array<{ amount: unknown }> }).payments;
    for (const [i, p] of (newRow?.payments ?? []).entries()) {
      expect(p.amount).toBeInstanceOf(Prisma.Decimal);
      expect(JSON.stringify({ v: p.amount })).toBe(JSON.stringify({ v: oldPayments[i].amount }));
    }
    const list = await suppliers.findAll(TENANT_A, false, 1, 20);
    const byId = new Map(list.data.map((s) => [s.id, s]));
    expect(JSON.stringify({ v: byId.get('sup-a-003')?.totalPurchases })).toBe('{"v":"123456.7"}');
    expect(JSON.stringify({ v: byId.get('sup-a-002')?.balance })).toBe('{"v":"0"}');
  });
});

describe('shipping golden equivalence', () => {
  const optionCases: Array<[string, string, boolean]> = [
    ['options A all (inactive included, sortOrder tie)', TENANT_A, false],
    ['options A activeOnly', TENANT_A, true],
    ['options B all (same names as A)', TENANT_B, false],
    ['options B activeOnly', TENANT_B, true],
  ];
  it.each(optionCases)('%s', async (label, tenantId, activeOnly) => {
    const rows = activeOnly
      ? await shipping.findActiveOptions(tenantId)
      : await shipping.findAllOptions(tenantId);
    assertZeroDiff(label, await oldShippingOptions(tenantId, activeOnly), rows);
  });

  const zoneCases: Array<[string, string, boolean]> = [
    ['zoneGroups A all (inactive, null label/amount, createdAt tie)', TENANT_A, false],
    ['zoneGroups A activeOnly', TENANT_A, true],
    ['zoneGroups B all (same label as A)', TENANT_B, false],
    ['zoneGroups B activeOnly', TENANT_B, true],
  ];
  it.each(zoneCases)('%s', async (label, tenantId, activeOnly) => {
    const rows = activeOnly
      ? await shipping.findActiveZoneGroups(tenantId)
      : await shipping.findAllZoneGroups(tenantId);
    assertZeroDiff(label, await oldShippingZoneGroups(tenantId, activeOnly), rows);
  });

  it('options order + Decimal 60.00 JSON; zones districts JSONB shapes', async () => {
    const options = await shipping.findAllOptions(TENANT_A);
    expect(options.map((o) => o.id)).toEqual(['opt-a-003', 'opt-a-001', 'opt-a-002', 'opt-a-004']);
    expect(options[1].amount).toBeInstanceOf(Prisma.Decimal);
    expect(JSON.stringify({ v: options[1].amount })).toBe('{"v":"60"}');
    expect(JSON.stringify({ v: options[0].amount })).toBe('{"v":"0"}');
    const zones = await shipping.findAllZoneGroups(TENANT_A);
    expect(zones.map((z) => z.id)).toEqual(['zone-a-001', 'zone-a-003', 'zone-a-002', 'zone-a-004']);
    expect(zones[0].districts).toEqual(['Dhaka', 'Gazipur', 'নারায়ণগঞ্জ']);
    expect(zones[1].districts).toEqual({ divisions: ['Chattogram'], priority: 1, express: true, note: null });
    expect(zones[2].districts).toEqual([]);
    expect(zones[2].label).toBeNull();
    expect(zones[2].amount).toBeNull();
    // Stored JSON null surfaces as JS null, same as Prisma Json.
    expect(zones[3].districts).toBeNull();
    expect(JSON.stringify({ v: zones[3].amount })).toBe('{"v":"0.1"}');
  });

  it('cross-tenant: B rows never in A lists and vice versa', async () => {
    for (const rows of [
      await shipping.findAllOptions(TENANT_A),
      await shipping.findAllZoneGroups(TENANT_A),
    ]) {
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.tenantId === TENANT_A)).toBe(true);
      expect(rows.some((r) => r.id.includes('-b-'))).toBe(false);
    }
    const bOptions = await shipping.findAllOptions(TENANT_B);
    expect(bOptions.map((o) => o.id)).toEqual(['opt-b-002', 'opt-b-001']);
    expect(JSON.stringify({ v: bOptions[1].amount })).toBe('{"v":"70"}');
  });
});

describe('cms-pages golden equivalence', () => {
  it('findAll A (sortOrder/createdAt/id tie order, inactive included)', async () => {
    const rows = await cmsPages.findAll(TENANT_A);
    expect(rows.map((r) => r.id)).toEqual([
      'cms-a-003', 'cms-a-004', 'cms-a-002', 'cms-a-005', 'cms-a-001', 'cms-a-006',
    ]);
    assertZeroDiff('cms findAll A', await oldCmsFindAll(TENANT_A), rows);
  });

  it('findAll B (same slugs as A)', async () => {
    assertZeroDiff('cms findAll B', await oldCmsFindAll(TENANT_B), await cmsPages.findAll(TENANT_B));
  });

  it('findActivePublic A (active only, sortOrder+title+id order) / B', async () => {
    const rows = await cmsPages.findActivePublic(TENANT_A);
    expect(rows.map((r) => r.id)).toEqual(['cms-a-001', 'cms-a-005', 'cms-a-002', 'cms-a-004']);
    expect(Object.keys(rows[0]).sort()).toEqual(['id', 'slug', 'title', 'type', 'updatedAt']);
    assertZeroDiff('cms public A', await oldCmsFindActivePublic(TENANT_A), rows);
    assertZeroDiff('cms public B', await oldCmsFindActivePublic(TENANT_B), await cmsPages.findActivePublic(TENANT_B));
  });

  it('findActiveForFooter A (active+footer only) / B', async () => {
    const rows = await cmsPages.findActiveForFooter(TENANT_A);
    expect(rows.map((r) => r.id)).toEqual(['cms-a-001', 'cms-a-005', 'cms-a-002']);
    expect(Object.keys(rows[0]).sort()).toEqual(['id', 'slug', 'title', 'type']);
    assertZeroDiff('cms footer A', await oldCmsFindActiveForFooter(TENANT_A), rows);
    assertZeroDiff('cms footer B', await oldCmsFindActiveForFooter(TENANT_B), await cmsPages.findActiveForFooter(TENANT_B));
  });

  it('findOne hit (config object, effectiveDate) / inactive / miss / cross-tenant', async () => {
    const row = await cmsPages.findOne(TENANT_A, 'cms-a-001');
    expect(row?.config).toEqual({ hero: { heading: 'স্বাগতম', show: true }, tags: ['a', 1, null] });
    expect(row?.effectiveDate).toBeInstanceOf(Date);
    assertZeroDiff('cms findOne A', await oldCmsFindOne(TENANT_A, 'cms-a-001'), row);
    assertZeroDiff('cms findOne inactive', await oldCmsFindOne(TENANT_A, 'cms-a-003'), await cmsPages.findOne(TENANT_A, 'cms-a-003'));
    expect(await cmsPages.findOne(TENANT_A, 'cms-nope')).toBeNull();
    assertZeroDiff('cms findOne miss', await oldCmsFindOne(TENANT_A, 'cms-nope'), null);
    expect(await cmsPages.findOne(TENANT_A, 'cms-b-001')).toBeNull();
    assertZeroDiff('cms findOne cross', await oldCmsFindOne(TENANT_A, 'cms-b-001'), null);
  });

  it('config JSONB: SQL NULL vs JSON null vs array vs primitives all surface identically', async () => {
    const byId = new Map((await cmsPages.findAll(TENANT_A)).map((r) => [r.id, r]));
    expect(byId.get('cms-a-002')?.config).toBeNull(); // SQL NULL
    expect(byId.get('cms-a-003')?.config).toBeNull(); // JSON null
    expect(byId.get('cms-a-006')?.config).toEqual([1, 'x', true, null]);
    expect(byId.get('cms-a-004')?.config).toBe('plain-string');
    expect(byId.get('cms-a-005')?.config).toBe(42);
    expect(byId.get('cms-a-002')?.effectiveDate).toBeNull();
  });

  it('findBySlug: same slug resolves per tenant, inactive returned, miss null', async () => {
    const a = await cmsPages.findBySlug(TENANT_A, 'about-us');
    const b = await cmsPages.findBySlug(TENANT_B, 'about-us');
    expect(a?.id).toBe('cms-a-001');
    expect(b?.id).toBe('cms-b-001');
    assertZeroDiff('cms slug A', await oldCmsFindBySlug(TENANT_A, 'about-us'), a);
    assertZeroDiff('cms slug B', await oldCmsFindBySlug(TENANT_B, 'about-us'), b);
    // Inactive page returned here; the service owns the not-active 404.
    const inactive = await cmsPages.findBySlug(TENANT_A, 'terms');
    expect(inactive?.isActive).toBe(false);
    assertZeroDiff('cms slug inactive', await oldCmsFindBySlug(TENANT_A, 'terms'), inactive);
    expect(await cmsPages.findBySlug(TENANT_A, 'no-such-slug')).toBeNull();
    assertZeroDiff('cms slug miss', await oldCmsFindBySlug(TENANT_A, 'no-such-slug'), null);
    // Slug that only exists in B is a miss in A.
    expect(await cmsPages.findBySlug(TENANT_B, 'terms')).toBeNull();
    assertZeroDiff('cms slug cross miss', await oldCmsFindBySlug(TENANT_B, 'terms'), null);
  });
});

describe('tags golden equivalence', () => {
  const findAllCases: Array<[string, string, string | undefined]> = [
    ['findAll A no search', TENANT_A, undefined],
    ['findAll A empty search (no filter)', TENANT_A, ''],
    ['findAll B no search (same names as A)', TENANT_B, undefined],
    ['search "summer" A insensitive', TENANT_A, 'summer'],
    ['search "SUMMER" A insensitive', TENANT_A, 'SUMMER'],
    ['search "sale" A (literal + salexy)', TENANT_A, 'sale'],
    ['search literal "%_" A (no wildcard)', TENANT_A, '%_'],
    ['search literal "%_\\x" A', TENANT_A, '%_\\x'],
    ['search literal "\\" A', TENANT_A, '\\'],
    ['search literal "%" A', TENANT_A, '%'],
    ['search literal "_" A', TENANT_A, '_'],
    ['search "বাংলা" A', TENANT_A, 'বাংলা'],
    ['search "no-match" A (empty)', TENANT_A, 'no-match'],
    ['search literal "%_" B (own tag only)', TENANT_B, '%_'],
  ];
  it.each(findAllCases)('%s', async (label, tenantId, search) => {
    assertZeroDiff(label, await oldTagsFindAll(tenantId, search), await tags.findAll(tenantId, search));
  });

  it('literal search pins: %_ matches only the metacharacter tag, not salexy', async () => {
    expect((await tags.findAll(TENANT_A, '%_')).map((t) => t.id)).toEqual(['tag-a-002']);
    expect((await tags.findAll(TENANT_A, 'sale')).map((t) => t.id)).toEqual(['tag-a-002', 'tag-a-003']);
    expect((await tags.findAll(TENANT_A, '\\')).map((t) => t.id)).toEqual(['tag-a-002']);
  });

  it('_count.products: unfiltered links, corrupt cross-tenant links excluded', async () => {
    const byId = new Map((await tags.findAll(TENANT_A)).map((t) => [t.id, t]));
    // Summer counts draft + inactive product links too (unfiltered).
    expect(byId.get('tag-a-001')?._count.products).toBe(3);
    expect(byId.get('tag-a-001')?.productCount).toBe(99); // denormalised col untouched
    // Draft Only counts its A links incl. the corrupt A link to a B product.
    expect(byId.get('tag-a-004')?._count.products).toBe(2);
    // No Products: the only link is tenant B's corrupt row — invisible.
    expect(byId.get('tag-a-007')?._count.products).toBe(0);
    const bById = new Map((await tags.findAll(TENANT_B)).map((t) => [t.id, t]));
    expect(bById.get('tag-b-001')?._count.products).toBe(2);
    // tag-b-002's only link is a B link to an A product: _count counts
    // the B link row (1); the facet gate below still excludes it.
    expect(bById.get('tag-b-002')?._count.products).toBe(1);
  });

  it('findFacets A: visible-product gate (draft/inactive/no-product/corrupt excluded, archived in)', async () => {
    const rows = await tags.findFacets(TENANT_A);
    expect(rows.map((t) => t.id)).toEqual([
      'tag-a-008', 'tag-a-001', 'tag-a-002', 'tag-a-003', 'tag-a-006',
    ]);
    // Facet _count stays unfiltered even though membership is gated.
    expect(rows.find((t) => t.id === 'tag-a-001')?._count.products).toBe(3);
    expect(rows.find((t) => t.id === 'tag-a-006')?._count.products).toBe(2);
    assertZeroDiff('tags facets A', await oldTagsFindFacets(TENANT_A), rows);
  });

  it('findFacets B: own visible tag only, corrupt A-product link does not qualify', async () => {
    const rows = await tags.findFacets(TENANT_B);
    expect(rows.map((t) => t.id)).toEqual(['tag-b-001']);
    assertZeroDiff('tags facets B', await oldTagsFindFacets(TENANT_B), rows);
  });

  it('findOne hit / zero-count / miss / cross-tenant', async () => {
    assertZeroDiff('tag findOne A', await oldTagsFindOne(TENANT_A, 'tag-a-001'), await tags.findOne(TENANT_A, 'tag-a-001'));
    const zero = await tags.findOne(TENANT_A, 'tag-a-007');
    expect(zero?._count.products).toBe(0);
    assertZeroDiff('tag findOne zero', await oldTagsFindOne(TENANT_A, 'tag-a-007'), zero);
    expect(await tags.findOne(TENANT_A, 'tag-nope')).toBeNull();
    assertZeroDiff('tag findOne miss', await oldTagsFindOne(TENANT_A, 'tag-nope'), null);
    expect(await tags.findOne(TENANT_A, 'tag-b-001')).toBeNull();
    assertZeroDiff('tag findOne cross', await oldTagsFindOne(TENANT_A, 'tag-b-001'), null);
  });
});

describe('packet-3 tenant isolation (real RLS, ecomate_app NOBYPASSRLS)', () => {
  it('lists contain no tenant B rows (all four modules, as A)', async () => {
    const lists = [
      (await suppliers.findAll(TENANT_A, false, 1, 20)).data,
      await shipping.findAllOptions(TENANT_A),
      await shipping.findAllZoneGroups(TENANT_A),
      await cmsPages.findAll(TENANT_A),
      await tags.findAll(TENANT_A),
      await tags.findFacets(TENANT_A),
    ];
    for (const rows of lists) {
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.tenantId === TENANT_A)).toBe(true);
      expect(rows.some((r) => r.id.includes('-b-'))).toBe(false);
    }
    const sup = await suppliers.findOne(TENANT_A, 'sup-a-001');
    expect(sup?.payments.every((p) => p.tenantId === TENANT_A)).toBe(true);
    expect(sup?.payments.flatMap((p) => p.invoices).every((i) => i.tenantId === TENANT_A)).toBe(true);
  });

  it('no GUC: raw ecomate_app sees 0 rows in every packet-3 table', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      for (const t of PACKET3_TABLES) {
        const r = await client.query(`SELECT count(*)::int AS c FROM "${t}"`);
        expect({ table: t, count: r.rows[0].c }).toEqual({ table: t, count: 0 });
      }
    } finally {
      await client.end();
    }
  });

  it('catalog: RLS enabled+forced + tenant_isolation policy on every packet-3 table', async () => {
    const client = new Client({ connectionString: golden.ownerUrl });
    await client.connect();
    try {
      const r = await client.query(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
                pg_get_userbyid(c.relowner) AS owner
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
         ORDER BY c.relname`,
        [PACKET3_TABLES],
      );
      expect(r.rows).toHaveLength(PACKET3_TABLES.length);
      for (const row of r.rows) {
        expect(row).toMatchObject({
          relrowsecurity: true, relforcerowsecurity: true, owner: 'ecomate_owner',
        });
      }
      const pol = await client.query(
        `SELECT tablename FROM pg_policies
         WHERE policyname = 'tenant_isolation' AND tablename = ANY($1::text[])`,
        [PACKET3_TABLES],
      );
      expect(pol.rowCount).toBe(PACKET3_TABLES.length);
    } finally {
      await client.end();
    }
  });

  it('FORCE RLS: owner without GUC sees 0 suppliers, with GUC A sees A only', async () => {
    const client = new Client({ connectionString: golden.ownerUrl });
    await client.connect();
    try {
      expect((await client.query('SELECT id FROM "Supplier"')).rowCount).toBe(0);
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
      expect((await client.query('SELECT id FROM "Supplier"')).rowCount).toBe(4);
      await client.query('COMMIT');
    } finally {
      await client.end();
    }
  });

  it('cross-tenant insert: explicit tenant_id=B under GUC A overwritten to A by guard', async () => {
    const inserted = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ tenant_id: string }>(
        `INSERT INTO "Tag" (tenant_id, id, name, slug, "updatedAt")
         VALUES ($1, 'tag-cross-001', 'Cross', 'cross-tag', now()) RETURNING tenant_id`,
        [TENANT_B],
      ),
    );
    expect(inserted[0].tenant_id).toBe(TENANT_A);
    expect(await tags.findOne(TENANT_B, 'tag-cross-001')).toBeNull();
    await db.withTenant(TENANT_A, (tx) =>
      tx.query(`DELETE FROM "Tag" WHERE id = 'tag-cross-001'`),
    );
  });

  it('insert with no GUC rejected by guard trigger', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      await expect(
        client.query(
          `INSERT INTO "Tag" (id, name, slug, "updatedAt")
           VALUES ('tag-noguc-001', 'No Guc', 'no-guc', now())`,
        ),
      ).rejects.toThrow(/tenant context missing/);
    } finally {
      await client.end();
    }
  });

  it('cross-tenant UPDATE/DELETE affect 0 rows (supplier + cms page)', async () => {
    const updated = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ id: string }>(
        `UPDATE "Supplier" SET "isActive" = false WHERE id = 'sup-b-001' RETURNING id`,
      ),
    );
    expect(updated).toHaveLength(0);
    const deleted = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ id: string }>(`DELETE FROM "CmsPage" WHERE id = 'cms-b-001' RETURNING id`),
    );
    expect(deleted).toHaveLength(0);
    expect((await suppliers.findOne(TENANT_B, 'sup-b-001'))?.isActive).toBe(true);
    expect((await cmsPages.findOne(TENANT_B, 'cms-b-001'))?.slug).toBe('about-us');
  });
});
