import * as fs from 'node:fs';
import * as path from 'node:path';
import { Prisma } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { AttributesDrizzleRepository } from '../../src/attributes/attributes-drizzle.repository';
import { BrandsDrizzleRepository } from '../../src/brands/brands-drizzle.repository';
import {
  EmployeesDrizzleRepository,
  type EmployeeListReadQuery,
} from '../../src/employees/employees-drizzle.repository';
import { WarehousesDrizzleRepository } from '../../src/warehouses/warehouses-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation proof, packet-2 batches (PLAN-v3
 * §5/§3, DEC-22): brands, warehouses, attributes, employees.
 *
 * New path = the real Drizzle repositories on DatabaseService
 * .withTenant (explicit tenant_id predicate + RLS). Old-shape =
 * parameterized SQL on a raw pg client with the tenant GUC set
 * tx-locally by hand and NO explicit tenant predicate anywhere —
 * what Prisma effectively executes under RLS alone — mapped in JS to
 * the Prisma result shape (include nesting, _count, Decimal, Date).
 * Canonical-JSON zero-diff required on every case.
 *
 * Deliberate deviation, both sides equally: list orderings add the
 * repositories' unique id tiebreaker. Production Prisma orders by the
 * sort key only, so tie order there is unspecified; the tiebreaker
 * only orders rows whose sort key ties (seeds include such pairs).
 *
 * Seeds: two tenants with overlapping slugs/names/employeeIds,
 * inactive rows, nulls, timestamp/sortOrder ties, DECIMAL salaries,
 * and corrupt cross-tenant FK rows (tenant B rows pointing at tenant
 * A parents and vice versa) that neither path may surface.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

const PACKET2_TABLES = [
  'Brand', 'Product', 'Warehouse', 'BinLocation', 'Attribute',
  'AttributeValue', 'Department', 'Designation', 'AccessPreset',
  'Employee', 'EmployeeBankAccount', 'SalaryStructure', 'User',
];

let golden: GoldenDb;
let db: DatabaseService;
let oldPool: Pool;
let brands: BrandsDrizzleRepository;
let warehouses: WarehousesDrizzleRepository;
let attributes: AttributesDrizzleRepository;
let employees: EmployeesDrizzleRepository;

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
    applicationName: 'ecomate-golden-packet2',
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

async function seedAll(): Promise<void> {
  // --- relation rows (both tenants; overlapping names/slugs) ---
  await seed(TENANT_A, 'Department', [
    { id: 'dept-a-001', name: 'Sales', slug: 'sales', description: 'Revenue', isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    { id: 'dept-a-002', name: 'Operations', slug: 'operations', description: null, isActive: false, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
  ]);
  await seed(TENANT_B, 'Department', [
    { id: 'dept-b-001', name: 'Sales', slug: 'sales', description: 'B sales', isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);
  await seed(TENANT_A, 'Designation', [
    { id: 'desig-a-001', name: 'Manager', slug: 'manager', level: 5, isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    { id: 'desig-a-002', name: 'Executive', slug: 'executive', level: 2, isActive: true, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
  ]);
  await seed(TENANT_B, 'Designation', [
    { id: 'desig-b-001', name: 'Manager', slug: 'manager', level: 9, isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);
  await seed(TENANT_A, 'AccessPreset', [
    { id: 'preset-a-001', name: 'Manager', description: null, permissions: ['orders.view', 'hr.view'], isSystem: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    { id: 'preset-a-002', name: 'Empty', description: 'none', permissions: [], isSystem: false, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
  ]);
  await seed(TENANT_B, 'AccessPreset', [
    { id: 'preset-b-001', name: 'Manager', description: null, permissions: ['b.only'], isSystem: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);

  // --- brands + products (createdAt tie a-002/a-003; corrupt B product -> A brand) ---
  await seed(TENANT_A, 'Brand', [
    { id: 'brand-a-001', name: 'Nike', slug: 'nike', logo: 'https://cdn.example/nike.png', isActive: true, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { id: 'brand-a-002', name: 'Adidas', slug: 'adidas', logo: null, isActive: true, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    { id: 'brand-a-003', name: 'Puma', slug: 'puma', logo: null, isActive: false, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    { id: 'brand-a-004', name: 'বাংলা ব্র্যান্ড', slug: 'bangla-brand', logo: null, isActive: true, createdAt: T('2026-01-04'), updatedAt: T('2026-01-04') },
  ]);
  await seed(TENANT_B, 'Brand', [
    { id: 'brand-b-001', name: 'Nike', slug: 'nike', logo: null, isActive: true, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { id: 'brand-b-002', name: 'Adidas', slug: 'adidas', logo: 'b.png', isActive: false, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);
  await seed(TENANT_A, 'Product', [
    { id: 'prod-a-001', brandId: 'brand-a-001' },
    { id: 'prod-a-002', brandId: 'brand-a-001' },
    { id: 'prod-a-003', brandId: 'brand-a-002' },
    { id: 'prod-a-004', brandId: null },
  ]);
  await seed(TENANT_B, 'Product', [
    { id: 'prod-b-001', brandId: 'brand-b-001' },
    { id: 'prod-b-002', brandId: 'brand-b-001' },
    { id: 'prod-b-003', brandId: 'brand-b-001' },
    // Corrupt: tenant B product pointing at tenant A brand.
    { id: 'prod-b-corrupt', brandId: 'brand-a-001' },
  ]);

  // --- warehouses + bins (name tie a-001/a-002; corrupt B bin -> A warehouse) ---
  await seed(TENANT_A, 'Warehouse', [
    { id: 'wh-a-001', name: 'Dhaka Main', slug: 'dhaka-main', type: 'main', address: 'House 1, Road 2', city: 'Dhaka', country: 'Bangladesh', phone: '+8801000000000', email: 'wh@example.com', logoUrl: null, hours: '9-18', isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    { id: 'wh-a-002', name: 'Dhaka Main', slug: 'dhaka-main-2', type: 'storage', address: null, city: null, country: 'Bangladesh', phone: null, email: null, logoUrl: null, hours: null, isActive: false, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    { id: 'wh-a-003', name: 'Chattogram Showroom', slug: 'chattogram', type: 'showroom', address: null, city: 'Chattogram', country: 'Bangladesh', phone: null, email: null, logoUrl: 'logo.png', hours: null, isActive: true, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { id: 'wh-a-004', name: 'Alpha Storage', slug: 'alpha-storage', type: 'storage', address: null, city: null, country: 'Bangladesh', phone: null, email: null, logoUrl: null, hours: null, isActive: true, createdAt: T('2026-01-04'), updatedAt: T('2026-01-04') },
  ]);
  await seed(TENANT_B, 'Warehouse', [
    { id: 'wh-b-001', name: 'Dhaka Main', slug: 'dhaka-main', type: 'main', address: null, city: 'Dhaka', country: 'Bangladesh', phone: null, email: null, logoUrl: null, hours: null, isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);
  await seed(TENANT_A, 'BinLocation', [
    { id: 'bin-a-001', warehouseId: 'wh-a-001', code: 'A-01', zoneId: 'zone-1', rackId: 'rack-1', shelfId: null, isActive: true, createdAt: T('2026-01-01') },
    { id: 'bin-a-002', warehouseId: 'wh-a-001', code: 'B-02', zoneId: null, rackId: null, shelfId: null, isActive: false, createdAt: T('2026-01-02') },
    { id: 'bin-a-003', warehouseId: 'wh-a-003', code: 'A-01', zoneId: null, rackId: null, shelfId: 'shelf-9', isActive: true, createdAt: T('2026-01-03') },
  ]);
  await seed(TENANT_B, 'BinLocation', [
    { id: 'bin-b-001', warehouseId: 'wh-b-001', code: 'A-01', zoneId: null, rackId: null, shelfId: null, isActive: true, createdAt: T('2026-01-01') },
    // Corrupt: tenant B bin pointing at tenant A warehouse.
    { id: 'bin-b-corrupt', warehouseId: 'wh-a-001', code: 'Z-99', zoneId: null, rackId: null, shelfId: null, isActive: true, createdAt: T('2026-01-02') },
  ]);

  // --- attributes + values (createdAt tie a-001/a-002, sortOrder tie; corrupt B value -> A attribute) ---
  await seed(TENANT_A, 'Attribute', [
    { id: 'attr-a-001', name: 'Color', swatchFit: 'cover', createdAt: T('2026-01-02') },
    { id: 'attr-a-002', name: 'Size', swatchFit: null, createdAt: T('2026-01-02') },
    { id: 'attr-a-003', name: 'Material', swatchFit: null, createdAt: T('2026-01-03') },
  ]);
  await seed(TENANT_B, 'Attribute', [
    { id: 'attr-b-001', name: 'Color', swatchFit: null, createdAt: T('2026-01-02') },
  ]);
  await seed(TENANT_A, 'AttributeValue', [
    { id: 'val-a-001', value: 'Red', hexCode: '#FF0000', image: null, attributeId: 'attr-a-001', sortOrder: 1 },
    { id: 'val-a-002', value: 'Blue', hexCode: null, image: null, attributeId: 'attr-a-001', sortOrder: 1 },
    { id: 'val-a-003', value: 'Green', hexCode: '#00FF00', image: 'green.png', attributeId: 'attr-a-001', sortOrder: 0 },
    { id: 'val-a-004', value: 'Cotton', hexCode: null, image: null, attributeId: 'attr-a-003', sortOrder: 0 },
  ]);
  await seed(TENANT_B, 'AttributeValue', [
    { id: 'val-b-001', value: 'Black', hexCode: '#000000', image: null, attributeId: 'attr-b-001', sortOrder: 0 },
    // Corrupt: tenant B value pointing at tenant A attribute.
    { id: 'val-b-corrupt', value: 'Corrupt', hexCode: null, image: null, attributeId: 'attr-a-001', sortOrder: -1 },
  ]);

  // --- user profiles for employee search (incl. corrupt B profile for an A user) ---
  await seed(TENANT_A, 'User', [
    { id: 'profile-a-001', firstName: 'Rahim', lastName: 'Uddin', email: 'rahim@corp.test', betterAuthUserId: 'user-a-001' },
    { id: 'profile-a-002', firstName: 'Fatima', lastName: 'Begum', email: 'fatima@corp.test', betterAuthUserId: 'user-a-002' },
    { id: 'profile-a-003', firstName: 'Karim', lastName: 'Hossain', email: 'karim@other.test', betterAuthUserId: 'user-a-003' },
    { id: 'profile-a-004', firstName: 'Per%_cent', lastName: 'Literal', email: 'percent@corp.test', betterAuthUserId: 'user-a-004' },
  ]);
  await seed(TENANT_B, 'User', [
    { id: 'profile-b-001', firstName: 'Rahim', lastName: 'Uddin', email: 'rahim@corp.test', betterAuthUserId: 'user-b-001' },
    { id: 'profile-b-002', firstName: 'Nusrat', lastName: 'Jahan', email: 'nusrat@corp.test', betterAuthUserId: 'user-b-002' },
    // Corrupt: tenant B profile claiming tenant A employee's central id.
    { id: 'profile-b-corrupt', firstName: 'Zzsearch', lastName: 'Corrupt', email: 'zz@corp.test', betterAuthUserId: 'user-a-002' },
  ]);

  // --- employees (createdAt tie a-001/a-002; a-004 corrupt FKs to tenant B) ---
  const empBase = {
    exitDate: null, bankAccountNo: null, bankName: null, profilePictureUrl: null,
    notes: null, dateOfBirth: null, gender: null, nationality: null, nidNumber: null,
    presentAddress: null, permanentAddress: null, emergencyContactName: null,
    emergencyContactPhone: null, emergencyContactRelation: null,
    confirmationDate: null, exitReason: null,
  };
  await seed(TENANT_B, 'Employee', [
    { ...empBase, id: 'emp-b-001', betterAuthUserId: 'user-b-001', employeeId: 'EMP-001', departmentId: 'dept-b-001', designationId: 'desig-b-001', accessPresetId: 'preset-b-001', reportingToId: null, employmentType: 'full_time', status: 'active', joiningDate: T('2024-01-15'), salary: '50000.00', attendanceMethod: 'APP', createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { ...empBase, id: 'emp-b-002', betterAuthUserId: 'user-b-002', employeeId: 'EMP-002', departmentId: null, designationId: null, accessPresetId: null, reportingToId: 'emp-b-001', employmentType: 'contract', status: 'inactive', joiningDate: T('2024-06-01'), salary: '11111.11', attendanceMethod: 'MACHINE', createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
  ]);
  await seed(TENANT_A, 'Employee', [
    { ...empBase, id: 'emp-a-001', betterAuthUserId: 'user-a-001', employeeId: 'EMP-001', departmentId: 'dept-a-001', designationId: 'desig-a-001', accessPresetId: 'preset-a-001', reportingToId: null, employmentType: 'full_time', status: 'active', joiningDate: T('2024-01-15'), salary: '50000.00', bankAccountNo: '1234567890', bankName: 'Example Bank', notes: 'Lead', dateOfBirth: T('1990-05-20'), gender: 'MALE', nationality: 'Bangladeshi', confirmationDate: T('2024-07-15'), attendanceMethod: 'APP', createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { ...empBase, id: 'emp-a-002', betterAuthUserId: 'user-a-002', employeeId: 'EMP-002', departmentId: null, designationId: 'desig-a-002', accessPresetId: null, reportingToId: 'emp-a-001', employmentType: 'part_time', status: 'on_leave', joiningDate: T('2024-03-01'), salary: '12345.67', gender: 'FEMALE', attendanceMethod: 'MACHINE', createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { ...empBase, id: 'emp-a-003', betterAuthUserId: 'user-a-003', employeeId: 'EMP-003', departmentId: 'dept-a-002', designationId: null, accessPresetId: 'preset-a-002', reportingToId: null, employmentType: 'contract', status: 'terminated', joiningDate: T('2023-06-01'), exitDate: T('2025-12-31'), salary: null, exitReason: 'Resigned', attendanceMethod: 'NONE', createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    // Corrupt: every relation FK points at tenant B rows.
    { ...empBase, id: 'emp-a-004', betterAuthUserId: 'user-a-004', employeeId: 'EMP-100', departmentId: 'dept-b-001', designationId: 'desig-b-001', accessPresetId: 'preset-b-001', reportingToId: 'emp-b-001', employmentType: 'internship', status: 'active', joiningDate: T('2025-02-01'), salary: '76543.20', attendanceMethod: 'APP', createdAt: T('2026-01-04'), updatedAt: T('2026-01-04') },
  ]);

  // --- bank accounts + salary structures for emp-a-001 (order ties; corrupt B rows) ---
  await seed(TENANT_A, 'EmployeeBankAccount', [
    { id: 'bank-a-001', employeeId: 'emp-a-001', bankName: 'Example Bank', branchName: 'Main', accountName: 'Rahim Uddin', accountNumber: '111', accountType: 'SAVINGS', routingNumber: '123456789', isPrimary: true, verificationStatus: 'VERIFIED', notes: null, verificationNote: 'ok', createdById: null, updatedById: null, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { id: 'bank-a-002', employeeId: 'emp-a-001', bankName: 'Other Bank', branchName: null, accountName: 'Rahim Uddin', accountNumber: '222', accountType: null, routingNumber: null, isPrimary: false, verificationStatus: 'PENDING', notes: null, verificationNote: null, createdById: 'user-a-001', updatedById: null, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    { id: 'bank-a-003', employeeId: 'emp-a-001', bankName: 'Third Bank', branchName: null, accountName: 'R Uddin', accountNumber: '333', accountType: 'CURRENT', routingNumber: null, isPrimary: false, verificationStatus: 'REJECTED', notes: 'old', verificationNote: null, createdById: null, updatedById: null, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
  ]);
  await seed(TENANT_B, 'EmployeeBankAccount', [
    // Corrupt: tenant B bank account pointing at tenant A employee.
    { id: 'bank-b-corrupt', employeeId: 'emp-a-001', bankName: 'Corrupt Bank', branchName: null, accountName: 'Nope', accountNumber: '999', accountType: 'SAVINGS', routingNumber: null, isPrimary: true, verificationStatus: 'VERIFIED', notes: null, verificationNote: null, createdById: null, updatedById: null, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);
  const sal = (over: SeedRow): SeedRow => ({
    employeeId: 'emp-a-001', houseAllowance: '0.00', medicalAllowance: '0.00',
    transportAllowance: '0.00', otherAllowance: '0.00', taxDeduction: '0.00',
    insuranceDeduction: '0.00', otherDeduction: '0.00', totalDeductions: '0.00',
    effectiveTo: null, createdById: null, updatedById: null, ...over,
  });
  await seed(TENANT_A, 'SalaryStructure', [
    sal({ id: 'sal-a-001', basicSalary: '40000.00', houseAllowance: '10000.50', medicalAllowance: '2000.00', transportAllowance: '1500.25', taxDeduction: '1000.10', insuranceDeduction: '500.00', totalEarnings: '54000.75', totalDeductions: '1500.10', netSalary: '52500.65', effectiveFrom: T('2025-01-01'), effectiveTo: T('2025-12-31'), isActive: false, createdAt: T('2025-01-01'), updatedAt: T('2025-01-01') }),
    sal({ id: 'sal-a-002', basicSalary: '45000.00', totalEarnings: '45000.00', netSalary: '45000.00', effectiveFrom: T('2026-01-01'), isActive: false, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') }),
    sal({ id: 'sal-a-003', basicSalary: '50000.00', houseAllowance: '0.10', totalEarnings: '50000.10', netSalary: '50000.10', effectiveFrom: T('2026-01-01'), isActive: true, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') }),
  ]);
  await seed(TENANT_B, 'SalaryStructure', [
    // Corrupt: tenant B salary structure pointing at tenant A employee.
    sal({ id: 'sal-b-corrupt', basicSalary: '1.00', totalEarnings: '1.00', netSalary: '1.00', effectiveFrom: T('2027-01-01'), isActive: true, createdAt: T('2027-01-01'), updatedAt: T('2027-01-01') }),
  ]);
}

/* ---------------- old-shape (Prisma semantics, RLS only) ----------------
 * Raw pg client, tx-local GUC set by hand, NO tenant_id predicate in
 * any query below. Timestamps read AT TIME ZONE 'UTC' (Prisma reads
 * TIMESTAMP(3) wall time as UTC), DECIMAL pinned ::text and rebuilt
 * as Prisma.Decimal (Prisma's own construction), _count/include
 * nesting assembled in JS. */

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

async function oldBrandsFindAll(tenantId: string, activeOnly = false) {
  return oldTx(tenantId, async (q) => {
    const rows = await q(
      `SELECT b.tenant_id AS "tenantId", b.id, b.name, b.slug, b.logo, b."isActive",
              (b."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
              (b."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt",
              (SELECT count(*)::int FROM "Product" p WHERE p."brandId" = b.id) AS "productsCount"
       FROM "Brand" b ${activeOnly ? 'WHERE b."isActive" = $1' : ''}
       ORDER BY b."createdAt" DESC, b.id DESC`,
      activeOnly ? [true] : [],
    );
    return rows.map(({ productsCount, ...r }) => ({ ...r, _count: { products: productsCount } }));
  });
}

async function oldBrandsFindOne(tenantId: string, id: string) {
  const all = await oldTx(tenantId, (q) =>
    q(
      `SELECT b.tenant_id AS "tenantId", b.id, b.name, b.slug, b.logo, b."isActive",
              (b."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
              (b."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt",
              (SELECT count(*)::int FROM "Product" p WHERE p."brandId" = b.id) AS "productsCount"
       FROM "Brand" b WHERE b.id = $1 LIMIT 1`,
      [id],
    ),
  );
  if (all.length === 0) return null;
  const { productsCount, ...r } = all[0];
  return { ...r, _count: { products: productsCount } };
}

const WH_COLS =
  `w.tenant_id AS "tenantId", w.id, w.name, w.slug, w."type", w.address, w.city, w.country,
   w.phone, w.email, w."logoUrl", w.hours, w."isActive",
   (w."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   (w."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

async function oldWarehousesFindAll(tenantId: string, type?: string) {
  return oldTx(tenantId, async (q) => {
    const rows = await q(
      `SELECT ${WH_COLS},
              (SELECT count(*)::int FROM "BinLocation" b WHERE b."warehouseId" = w.id) AS "binCount"
       FROM "Warehouse" w ${type ? 'WHERE w."type" = $1 AND w."isActive" = $2' : ''}
       ORDER BY w.name ASC, w.id ASC`,
      type ? [type, true] : [],
    );
    return rows.map(({ binCount, ...r }) => ({ ...r, _count: { binLocations: binCount } }));
  });
}

async function oldWarehousesFindOne(tenantId: string, id: string) {
  return oldTx(tenantId, async (q) => {
    const rows = await q(`SELECT ${WH_COLS} FROM "Warehouse" w WHERE w.id = $1 LIMIT 1`, [id]);
    if (rows.length === 0) return null;
    const binLocations = await q(
      `SELECT tenant_id AS "tenantId", id, "warehouseId", code, "zoneId", "rackId", "shelfId",
              "isActive", ("createdAt" AT TIME ZONE 'UTC') AS "createdAt"
       FROM "BinLocation" WHERE "warehouseId" = $1 ORDER BY code ASC, id ASC`,
      [id],
    );
    return { ...rows[0], binLocations };
  });
}

const ATTR_COLS = `tenant_id AS "tenantId", id, name, "swatchFit", ("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`;
const VAL_COLS = `tenant_id AS "tenantId", id, value, "hexCode", image, "attributeId", "sortOrder"`;

async function oldAttributesFindAll(tenantId: string) {
  return oldTx(tenantId, async (q) => {
    const rows = await q(
      `SELECT ${ATTR_COLS} FROM "Attribute" ORDER BY "createdAt" DESC, id ASC`,
    );
    if (rows.length === 0) return [];
    const values = await q(
      `SELECT ${VAL_COLS} FROM "AttributeValue"
       WHERE "attributeId" = ANY($1::text[]) ORDER BY "sortOrder" ASC, id ASC`,
      [rows.map((r) => r.id)],
    );
    return rows.map((r) => ({
      ...r,
      values: values.filter((v) => v.attributeId === r.id),
    }));
  });
}

async function oldAttributesFindOne(tenantId: string, id: string) {
  return oldTx(tenantId, async (q) => {
    const rows = await q(`SELECT ${ATTR_COLS} FROM "Attribute" WHERE id = $1 LIMIT 1`, [id]);
    if (rows.length === 0) return null;
    const values = await q(
      `SELECT ${VAL_COLS} FROM "AttributeValue" WHERE "attributeId" = $1
       ORDER BY "sortOrder" ASC, id ASC`,
      [id],
    );
    return { ...rows[0], values };
  });
}

const EMP_COLS = [
  'e.tenant_id AS "tenantId"', 'e.id', 'e."betterAuthUserId"', 'e."employeeId"',
  'e."departmentId"', 'e."designationId"', 'e."accessPresetId"', 'e."reportingToId"',
  'e."employmentType"', 'e.status',
  `(e."joiningDate" AT TIME ZONE 'UTC') AS "joiningDate"`,
  `(e."exitDate" AT TIME ZONE 'UTC') AS "exitDate"`,
  'e.salary::text AS salary', 'e."bankAccountNo"', 'e."bankName"',
  'e."profilePictureUrl"', 'e.notes',
  `(e."dateOfBirth" AT TIME ZONE 'UTC') AS "dateOfBirth"`,
  'e.gender', 'e.nationality', 'e."nidNumber"', 'e."presentAddress"',
  'e."permanentAddress"', 'e."emergencyContactName"', 'e."emergencyContactPhone"',
  'e."emergencyContactRelation"',
  `(e."confirmationDate" AT TIME ZONE 'UTC') AS "confirmationDate"`,
  'e."exitReason"', 'e."attendanceMethod"',
  `(e."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(e."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  'd.id AS "department__id"', 'd.name AS "department__name"', 'd.slug AS "department__slug"',
  'g.id AS "designation__id"', 'g.name AS "designation__name"',
  'g.slug AS "designation__slug"', 'g.level AS "designation__level"',
  'a.id AS "accessPreset__id"', 'a.name AS "accessPreset__name"',
  'a.permissions AS "accessPreset__permissions"',
  'r.id AS "reportingTo__id"', 'r."employeeId" AS "reportingTo__employeeId"',
  'r."betterAuthUserId" AS "reportingTo__betterAuthUserId"',
].join(', ');

const EMP_JOINS =
  `LEFT JOIN "Department" d ON d.id = e."departmentId" ` +
  `LEFT JOIN "Designation" g ON g.id = e."designationId" ` +
  `LEFT JOIN "AccessPreset" a ON a.id = e."accessPresetId" ` +
  `LEFT JOIN "Employee" r ON r.id = e."reportingToId"`;

function mapOldEmployee(row: Record<string, unknown>) {
  const {
    department__id, department__name, department__slug,
    designation__id, designation__name, designation__slug, designation__level,
    accessPreset__id, accessPreset__name, accessPreset__permissions,
    reportingTo__id, reportingTo__employeeId, reportingTo__betterAuthUserId,
    salary, ...scalars
  } = row;
  return {
    ...scalars,
    salary: dec(salary),
    department: department__id == null ? null
      : { id: department__id, name: department__name, slug: department__slug },
    designation: designation__id == null ? null
      : { id: designation__id, name: designation__name, slug: designation__slug, level: designation__level },
    accessPreset: accessPreset__id == null ? null
      : { id: accessPreset__id, name: accessPreset__name, permissions: accessPreset__permissions },
    reportingTo: reportingTo__id == null ? null
      : { id: reportingTo__id, employeeId: reportingTo__employeeId, betterAuthUserId: reportingTo__betterAuthUserId },
  };
}

async function oldEmployeesFindAll(tenantId: string, query: EmployeeListReadQuery) {
  return oldTx(tenantId, async (q) => {
    const params: unknown[] = [];
    const where: string[] = [];
    const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
    if (query.status) where.push(`e.status = ${bind(query.status)}::"EmployeeStatus"`);
    if (query.departmentId) where.push(`e."departmentId" = ${bind(query.departmentId)}`);
    if (query.designationId) where.push(`e."designationId" = ${bind(query.designationId)}`);
    if (query.reportingToId) where.push(`e."reportingToId" = ${bind(query.reportingToId)}`);
    if (query.attendanceMethod) {
      where.push(`e."attendanceMethod" = ${bind(query.attendanceMethod)}::"AttendanceMethod"`);
    }
    if (query.search) {
      // Prisma service two-step: staff ids, then matching profiles
      // (contains, mode insensitive = literal substring), then OR.
      const staff = await q(`SELECT "betterAuthUserId" FROM "Employee"`);
      const matching = await q(
        `SELECT "betterAuthUserId" FROM "User"
         WHERE "betterAuthUserId" = ANY($1::text[]) AND (
           strpos(lower("firstName"), lower($2)) > 0 OR
           strpos(lower("lastName"), lower($2)) > 0 OR
           strpos(lower(email), lower($2)) > 0)`,
        [staff.map((s) => s.betterAuthUserId), query.search],
      );
      const s = bind(query.search);
      const ids = bind(matching.map((m) => m.betterAuthUserId).filter(Boolean));
      where.push(
        `(strpos(lower(e."employeeId"), lower(${s})) > 0 OR e."betterAuthUserId" = ANY(${ids}::text[]))`,
      );
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const sortDir = query.sortOrder === 'asc' ? 'ASC' : 'DESC';
    const sortColumn =
      query.sortBy === 'joiningDate' ? 'e."joiningDate"'
      : query.sortBy === 'employeeId' ? 'e."employeeId"'
      : 'e."createdAt"'; // 'name' + default fall back to createdAt
    const rows = await q(
      `SELECT ${EMP_COLS} FROM "Employee" e ${EMP_JOINS} ${whereSql}
       ORDER BY ${sortColumn} ${sortDir}, e.id ASC
       LIMIT ${bind(query.perPage)} OFFSET ${bind((query.page - 1) * query.perPage)}`,
      params,
    );
    const countRows = await q(
      `SELECT count(*)::int AS total FROM "Employee" e ${whereSql}`,
      params.slice(0, params.length - 2),
    );
    const total = countRows[0].total as number;
    return {
      data: rows.map(mapOldEmployee),
      meta: { total, page: query.page, perPage: query.perPage, totalPages: Math.ceil(total / query.perPage) },
    };
  });
}

const BANK_COLS =
  `tenant_id AS "tenantId", id, "employeeId", "bankName", "branchName", "accountName",
   "accountNumber", "accountType", "routingNumber", "isPrimary", "verificationStatus",
   notes, "verificationNote", "createdById", "updatedById",
   ("createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   ("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

const SALARY_DECIMALS = [
  'basicSalary', 'houseAllowance', 'medicalAllowance', 'transportAllowance',
  'otherAllowance', 'taxDeduction', 'insuranceDeduction', 'otherDeduction',
  'totalEarnings', 'totalDeductions', 'netSalary',
] as const;

async function oldEmployeesFindOne(tenantId: string, id: string) {
  return oldTx(tenantId, async (q) => {
    const rows = await q(
      `SELECT ${EMP_COLS} FROM "Employee" e ${EMP_JOINS} WHERE e.id = $1 LIMIT 1`,
      [id],
    );
    if (rows.length === 0) return null;
    const bankAccounts = await q(
      `SELECT ${BANK_COLS} FROM "EmployeeBankAccount" WHERE "employeeId" = $1
       ORDER BY "isPrimary" DESC, "createdAt" ASC, id ASC`,
      [id],
    );
    const salaryRows = await q(
      `SELECT tenant_id AS "tenantId", id, "employeeId",
              ${SALARY_DECIMALS.map((c) => `"${c}"::text AS "${c}"`).join(', ')},
              ("effectiveFrom" AT TIME ZONE 'UTC') AS "effectiveFrom",
              ("effectiveTo" AT TIME ZONE 'UTC') AS "effectiveTo",
              "isActive", "createdById", "updatedById",
              ("createdAt" AT TIME ZONE 'UTC') AS "createdAt",
              ("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"
       FROM "SalaryStructure" WHERE "employeeId" = $1
       ORDER BY "effectiveFrom" DESC, "createdAt" DESC, id ASC`,
      [id],
    );
    const salaryStructures = salaryRows.map((r) => {
      const out: Record<string, unknown> = { ...r };
      for (const c of SALARY_DECIMALS) out[c] = dec(r[c]);
      return out;
    });
    return { ...mapOldEmployee(rows[0]), bankAccounts, salaryStructures };
  });
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-packet2] mode=${golden.mode} server=${golden.serverVersion}`);

  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try {
    await owner.query(fs.readFileSync(path.join(__dirname, 'packet2-schema.sql'), 'utf8'));
  } finally {
    await owner.end();
  }

  db = new DatabaseService({ config: serviceConfig(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);
  brands = new BrandsDrizzleRepository(db);
  warehouses = new WarehousesDrizzleRepository(db);
  attributes = new AttributesDrizzleRepository(db);
  employees = new EmployeesDrizzleRepository(db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy();
  await oldPool?.end();
  await golden?.stop();
}, 60_000);

describe('brands golden equivalence', () => {
  const findAllCases: Array<[string, string, boolean]> = [
    ['findAll A (incl. inactive, tie order)', TENANT_A, false],
    ['findAll A activeOnly', TENANT_A, true],
    ['findAll B (same slugs as A)', TENANT_B, false],
    ['findAll B activeOnly', TENANT_B, true],
  ];
  it.each(findAllCases)('%s', async (label, tenantId, activeOnly) => {
    assertZeroDiff(label, await oldBrandsFindAll(tenantId, activeOnly), await brands.findAll(tenantId, activeOnly));
  });

  it('_count.products excludes corrupt cross-tenant product (A Nike = 2)', async () => {
    const row = await brands.findOne(TENANT_A, 'brand-a-001');
    expect(row?._count.products).toBe(2);
    assertZeroDiff('brand findOne A nike', await oldBrandsFindOne(TENANT_A, 'brand-a-001'), row);
  });

  it('findOne hit B / miss / cross-tenant', async () => {
    assertZeroDiff('brand findOne B', await oldBrandsFindOne(TENANT_B, 'brand-b-001'), await brands.findOne(TENANT_B, 'brand-b-001'));
    expect(await brands.findOne(TENANT_A, 'brand-nope')).toBeNull();
    assertZeroDiff('brand findOne miss', await oldBrandsFindOne(TENANT_A, 'brand-nope'), null);
    expect(await brands.findOne(TENANT_A, 'brand-b-001')).toBeNull();
    assertZeroDiff('brand findOne cross', await oldBrandsFindOne(TENANT_A, 'brand-b-001'), null);
  });
});

describe('warehouses golden equivalence', () => {
  const findAllCases: Array<[string, string, string | undefined]> = [
    ['findAll A no type (inactive included, name tie)', TENANT_A, undefined],
    ['findAll A type=main', TENANT_A, 'main'],
    ['findAll A type=storage (inactive excluded)', TENANT_A, 'storage'],
    ['findAll A type=showroom', TENANT_A, 'showroom'],
    ['findAll A type="" (no filter)', TENANT_A, ''],
    ['findAll B no type', TENANT_B, undefined],
    ['findAll B type=showroom (empty)', TENANT_B, 'showroom'],
  ];
  it.each(findAllCases)('%s', async (label, tenantId, type) => {
    assertZeroDiff(label, await oldWarehousesFindAll(tenantId, type), await warehouses.findAll(tenantId, type));
  });

  it('_count.binLocations excludes corrupt cross-tenant bin (wh-a-001 = 2)', async () => {
    const rows = await warehouses.findAll(TENANT_A);
    expect(rows.find((r) => r.id === 'wh-a-001')?._count.binLocations).toBe(2);
  });

  it('findOne hit with bins (inactive bin included, code order, no corrupt bin)', async () => {
    const row = await warehouses.findOne(TENANT_A, 'wh-a-001');
    expect(row?.binLocations.map((b) => b.id)).toEqual(['bin-a-001', 'bin-a-002']);
    assertZeroDiff('warehouse findOne A', await oldWarehousesFindOne(TENANT_A, 'wh-a-001'), row);
  });

  it('findOne hit with no bins / miss / cross-tenant', async () => {
    assertZeroDiff('warehouse findOne no bins', await oldWarehousesFindOne(TENANT_A, 'wh-a-002'), await warehouses.findOne(TENANT_A, 'wh-a-002'));
    expect(await warehouses.findOne(TENANT_A, 'wh-nope')).toBeNull();
    assertZeroDiff('warehouse findOne miss', await oldWarehousesFindOne(TENANT_A, 'wh-nope'), null);
    expect(await warehouses.findOne(TENANT_A, 'wh-b-001')).toBeNull();
    assertZeroDiff('warehouse findOne cross', await oldWarehousesFindOne(TENANT_A, 'wh-b-001'), null);
  });
});

describe('attributes golden equivalence', () => {
  it('findAll A (createdAt tie, sortOrder tie, empty values, no corrupt value)', async () => {
    const rows = await attributes.findAll(TENANT_A);
    expect(rows.map((r) => r.id)).toEqual(['attr-a-003', 'attr-a-001', 'attr-a-002']);
    expect(rows[1].values.map((v) => v.id)).toEqual(['val-a-003', 'val-a-001', 'val-a-002']);
    expect(rows[2].values).toEqual([]);
    assertZeroDiff('attributes findAll A', await oldAttributesFindAll(TENANT_A), rows);
  });

  it('findAll B (same name as A)', async () => {
    assertZeroDiff('attributes findAll B', await oldAttributesFindAll(TENANT_B), await attributes.findAll(TENANT_B));
  });

  it('findOne hit / empty values / miss / cross-tenant', async () => {
    assertZeroDiff('attribute findOne A', await oldAttributesFindOne(TENANT_A, 'attr-a-001'), await attributes.findOne(TENANT_A, 'attr-a-001'));
    assertZeroDiff('attribute findOne empty', await oldAttributesFindOne(TENANT_A, 'attr-a-002'), await attributes.findOne(TENANT_A, 'attr-a-002'));
    expect(await attributes.findOne(TENANT_A, 'attr-nope')).toBeNull();
    assertZeroDiff('attribute findOne miss', await oldAttributesFindOne(TENANT_A, 'attr-nope'), null);
    expect(await attributes.findOne(TENANT_A, 'attr-b-001')).toBeNull();
    assertZeroDiff('attribute findOne cross', await oldAttributesFindOne(TENANT_A, 'attr-b-001'), null);
  });
});

describe('employees golden equivalence', () => {
  const q = (over: Partial<EmployeeListReadQuery>): EmployeeListReadQuery => ({
    page: 1, perPage: 20, ...over,
  });
  const findAllCases: Array<[string, string, EmployeeListReadQuery]> = [
    ['findAll A default (createdAt tie)', TENANT_A, q({})],
    ['findAll B default (same employeeIds)', TENANT_B, q({})],
    ['pagination A page1 size2', TENANT_A, q({ page: 1, perPage: 2 })],
    ['pagination A page2 size2', TENANT_A, q({ page: 2, perPage: 2 })],
    ['pagination A page99 beyond end', TENANT_A, q({ page: 99, perPage: 2 })],
    ['filter status=active A', TENANT_A, q({ status: 'active' })],
    ['filter status=terminated A', TENANT_A, q({ status: 'terminated' })],
    ['filter status=on_leave A', TENANT_A, q({ status: 'on_leave' })],
    ['filter departmentId dept-a-001', TENANT_A, q({ departmentId: 'dept-a-001' })],
    ['filter departmentId dept-b-001 as A (corrupt scalar matches)', TENANT_A, q({ departmentId: 'dept-b-001' })],
    ['filter designationId desig-a-002', TENANT_A, q({ designationId: 'desig-a-002' })],
    ['filter reportingToId emp-a-001', TENANT_A, q({ reportingToId: 'emp-a-001' })],
    ['filter attendanceMethod=NONE', TENANT_A, q({ attendanceMethod: 'NONE' })],
    ['filter attendanceMethod=MACHINE', TENANT_A, q({ attendanceMethod: 'MACHINE' })],
    ['search firstName "rahim" A', TENANT_A, q({ search: 'rahim' })],
    ['search lastName "BEGUM" insensitive A', TENANT_A, q({ search: 'BEGUM' })],
    ['search email "corp.test" A', TENANT_A, q({ search: 'corp.test' })],
    ['search employeeId "EMP-00" A', TENANT_A, q({ search: 'EMP-00' })],
    ['search literal "%_" A (no wildcard)', TENANT_A, q({ search: '%_' })],
    ['search "zzsearch" A (corrupt B profile invisible)', TENANT_A, q({ search: 'zzsearch' })],
    ['search "rahim" B (own profile only)', TENANT_B, q({ search: 'rahim' })],
    ['sort joiningDate asc A', TENANT_A, q({ sortBy: 'joiningDate', sortOrder: 'asc' })],
    ['sort joiningDate desc A', TENANT_A, q({ sortBy: 'joiningDate', sortOrder: 'desc' })],
    ['sort employeeId asc A', TENANT_A, q({ sortBy: 'employeeId', sortOrder: 'asc' })],
    ['sort name desc A (createdAt fallback)', TENANT_A, q({ sortBy: 'name', sortOrder: 'desc' })],
    ['sort createdAt asc A', TENANT_A, q({ sortBy: 'createdAt', sortOrder: 'asc' })],
    ['combined status+search A', TENANT_A, q({ status: 'active', search: 'emp' })],
  ];
  it.each(findAllCases)('%s', async (label, tenantId, query) => {
    assertZeroDiff(label, await oldEmployeesFindAll(tenantId, query), await employees.findAll(tenantId, query));
  });

  it('findOne hit emp-a-001 (bank primary-first + tie, salary effective/created order, no corrupt rows)', async () => {
    const row = await employees.findOne(TENANT_A, 'emp-a-001');
    expect(row?.bankAccounts.map((b) => b.id)).toEqual(['bank-a-001', 'bank-a-002', 'bank-a-003']);
    expect(row?.salaryStructures.map((s) => s.id)).toEqual(['sal-a-003', 'sal-a-002', 'sal-a-001']);
    expect(row?.department).toEqual({ id: 'dept-a-001', name: 'Sales', slug: 'sales' });
    expect(row?.accessPreset?.permissions).toEqual(['orders.view', 'hr.view']);
    assertZeroDiff('employee findOne A', await oldEmployeesFindOne(TENANT_A, 'emp-a-001'), row);
  });

  it('findOne emp-a-002 (null relations, reportingTo, empty bank/salary)', async () => {
    const row = await employees.findOne(TENANT_A, 'emp-a-002');
    expect(row?.department).toBeNull();
    expect(row?.accessPreset).toBeNull();
    expect(row?.reportingTo).toEqual({ id: 'emp-a-001', employeeId: 'EMP-001', betterAuthUserId: 'user-a-001' });
    expect(row?.bankAccounts).toEqual([]);
    expect(row?.salaryStructures).toEqual([]);
    assertZeroDiff('employee findOne a-002', await oldEmployeesFindOne(TENANT_A, 'emp-a-002'), row);
  });

  it('findOne emp-a-004 corrupt cross-tenant FKs: all includes null both paths', async () => {
    const row = await employees.findOne(TENANT_A, 'emp-a-004');
    expect(row?.department).toBeNull();
    expect(row?.designation).toBeNull();
    expect(row?.accessPreset).toBeNull();
    expect(row?.reportingTo).toBeNull();
    assertZeroDiff('employee findOne corrupt FKs', await oldEmployeesFindOne(TENANT_A, 'emp-a-004'), row);
  });

  it('findOne null salary emp-a-003 / miss / cross-tenant', async () => {
    const row = await employees.findOne(TENANT_A, 'emp-a-003');
    expect(row?.salary).toBeNull();
    assertZeroDiff('employee findOne null salary', await oldEmployeesFindOne(TENANT_A, 'emp-a-003'), row);
    expect(await employees.findOne(TENANT_A, 'emp-nope')).toBeNull();
    assertZeroDiff('employee findOne miss', await oldEmployeesFindOne(TENANT_A, 'emp-nope'), null);
    expect(await employees.findOne(TENANT_A, 'emp-b-001')).toBeNull();
    assertZeroDiff('employee findOne cross', await oldEmployeesFindOne(TENANT_A, 'emp-b-001'), null);
  });

  it('salary Decimal: instance + JSON equality old vs new, exact values', async () => {
    const [oldRow, newRow] = [
      await oldEmployeesFindOne(TENANT_A, 'emp-a-001'),
      await employees.findOne(TENANT_A, 'emp-a-001'),
    ];
    expect(newRow?.salary).toBeInstanceOf(Prisma.Decimal);
    // Prisma serialises Decimal 50000.00 as "50000" (scale normalised).
    expect(JSON.stringify({ salary: newRow?.salary })).toBe('{"salary":"50000"}');
    expect(JSON.stringify({ salary: newRow?.salary })).toBe(
      JSON.stringify({ salary: (oldRow as { salary: unknown }).salary }),
    );
    expect(newRow?.salary?.toString()).toBe('50000');
    const list = await employees.findAll(TENANT_A, q({}));
    const byId = new Map(list.data.map((e) => [e.id, e]));
    expect(JSON.stringify({ s: byId.get('emp-a-002')?.salary })).toBe('{"s":"12345.67"}');
    expect(JSON.stringify({ s: byId.get('emp-a-004')?.salary })).toBe('{"s":"76543.2"}');
    expect(byId.get('emp-a-003')?.salary).toBeNull();
    // Every SalaryStructure amount: JSON-identical old vs new.
    const oldSals = (oldRow as { salaryStructures: Array<Record<string, unknown>> }).salaryStructures;
    for (const [i, salRow] of (newRow?.salaryStructures ?? []).entries()) {
      for (const col of SALARY_DECIMALS) {
        expect(salRow[col]).toBeInstanceOf(Prisma.Decimal);
        expect(JSON.stringify({ v: salRow[col] })).toBe(JSON.stringify({ v: oldSals[i][col] }));
      }
    }
    expect(JSON.stringify({ v: newRow?.salaryStructures[2].netSalary })).toBe('{"v":"52500.65"}');
    expect(JSON.stringify({ v: newRow?.salaryStructures[0].houseAllowance })).toBe('{"v":"0.1"}');
  });
});

describe('packet-2 tenant isolation (real RLS, ecomate_app NOBYPASSRLS)', () => {
  it('lists contain no tenant B rows (all four modules, as A)', async () => {
    const [b, w, a, e] = [
      await brands.findAll(TENANT_A),
      await warehouses.findAll(TENANT_A),
      await attributes.findAll(TENANT_A),
      await employees.findAll(TENANT_A, { page: 1, perPage: 20 }),
    ];
    for (const rows of [b, w, a, e.data]) {
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.tenantId === TENANT_A)).toBe(true);
      expect(rows.some((r) => r.id.includes('-b-'))).toBe(false);
    }
    expect(a.flatMap((r) => r.values).every((v) => v.tenantId === TENANT_A)).toBe(true);
    const wh = await warehouses.findOne(TENANT_A, 'wh-a-001');
    expect(wh?.binLocations.every((x) => x.tenantId === TENANT_A)).toBe(true);
    const emp = await employees.findOne(TENANT_A, 'emp-a-001');
    expect(emp?.bankAccounts.every((x) => x.tenantId === TENANT_A)).toBe(true);
    expect(emp?.salaryStructures.every((x) => x.tenantId === TENANT_A)).toBe(true);
  });

  it('no GUC: raw ecomate_app sees 0 rows in every packet-2 table', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      for (const t of PACKET2_TABLES) {
        const r = await client.query(`SELECT count(*)::int AS c FROM "${t}"`);
        expect({ table: t, count: r.rows[0].c }).toEqual({ table: t, count: 0 });
      }
    } finally {
      await client.end();
    }
  });

  it('catalog: RLS enabled+forced + tenant_isolation policy on every packet-2 table', async () => {
    const client = new Client({ connectionString: golden.ownerUrl });
    await client.connect();
    try {
      const r = await client.query(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
                pg_get_userbyid(c.relowner) AS owner
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
         ORDER BY c.relname`,
        [PACKET2_TABLES],
      );
      expect(r.rows).toHaveLength(PACKET2_TABLES.length);
      for (const row of r.rows) {
        expect(row).toMatchObject({
          relrowsecurity: true, relforcerowsecurity: true, owner: 'ecomate_owner',
        });
      }
      const pol = await client.query(
        `SELECT tablename FROM pg_policies
         WHERE policyname = 'tenant_isolation' AND tablename = ANY($1::text[])`,
        [PACKET2_TABLES],
      );
      expect(pol.rowCount).toBe(PACKET2_TABLES.length);
    } finally {
      await client.end();
    }
  });

  it('FORCE RLS: owner without GUC sees 0 employees, with GUC A sees A only', async () => {
    const client = new Client({ connectionString: golden.ownerUrl });
    await client.connect();
    try {
      expect((await client.query('SELECT id FROM "Employee"')).rowCount).toBe(0);
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
      expect((await client.query('SELECT id FROM "Employee"')).rowCount).toBe(4);
      await client.query('COMMIT');
    } finally {
      await client.end();
    }
  });

  it('cross-tenant insert: explicit tenant_id=B under GUC A overwritten to A by guard', async () => {
    const inserted = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ tenant_id: string }>(
        `INSERT INTO "Brand" (tenant_id, id, name, slug, "updatedAt")
         VALUES ($1, 'brand-cross-001', 'Cross', 'cross-brand', now()) RETURNING tenant_id`,
        [TENANT_B],
      ),
    );
    expect(inserted[0].tenant_id).toBe(TENANT_A);
    expect(await brands.findOne(TENANT_B, 'brand-cross-001')).toBeNull();
    await db.withTenant(TENANT_A, (tx) =>
      tx.query(`DELETE FROM "Brand" WHERE id = 'brand-cross-001'`),
    );
  });

  it('insert with no GUC rejected by guard trigger', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      await expect(
        client.query(
          `INSERT INTO "Brand" (id, name, slug, "updatedAt")
           VALUES ('brand-noguc-001', 'No Guc', 'no-guc', now())`,
        ),
      ).rejects.toThrow(/tenant context missing/);
    } finally {
      await client.end();
    }
  });

  it('cross-tenant UPDATE/DELETE affect 0 rows (employee)', async () => {
    const updated = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ id: string }>(
        `UPDATE "Employee" SET status = 'terminated' WHERE id = 'emp-b-001' RETURNING id`,
      ),
    );
    expect(updated).toHaveLength(0);
    const deleted = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ id: string }>(`DELETE FROM "Employee" WHERE id = 'emp-b-001' RETURNING id`),
    );
    expect(deleted).toHaveLength(0);
    expect((await employees.findOne(TENANT_B, 'emp-b-001'))?.status).toBe('active');
  });
});
