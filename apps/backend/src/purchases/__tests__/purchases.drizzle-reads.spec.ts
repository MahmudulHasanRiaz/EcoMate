import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { PurchasesService } from '../purchases.service';
import { PurchasesDrizzleRepository } from '../purchases-drizzle.repository';

/**
 * packet15-G dual-path tests: flag selection, SQL tenant predicate,
 * exact Decimal mapping. Fakes only — NOT golden proof (DEC-22),
 * which is owed on staging before 'purchases.reads' enables.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const purchaseRow = {
  tenantId: TENANT, id: 'pur-1', supplierId: 'sup-1',
  referenceNo: 'PO-1', orderDate: new Date('2026-12-01T00:00:00Z'),
  expectedDate: null, status: 'draft', subtotal: '1000.00',
  taxAmount: '0.00', discount: '0.00', total: '1000.00',
  paidAmount: '250.50', notes: null, createdBy: null,
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-01T00:00:00Z'),
};
const supplierRow = {
  tenantId: TENANT, id: 'sup-1', name: 'Acme', slug: 'acme',
  contactPerson: null, email: null, phone: null, address: null,
  city: null, country: 'Bangladesh', taxId: null, paymentTerms: null,
  notes: null, isActive: true,
  createdAt: new Date(), updatedAt: new Date(),
  totalPurchases: '1000.00', totalPaid: '250.50', balance: '749.50',
};

function makeDb(rows: (sql: string) => unknown[]) {
  const query = jest.fn(async (sql: string, _p?: unknown[]) => rows(sql));
  const withTenant = jest.fn(async (_t: string, fn: any, _o?: unknown) =>
    fn({ query }),
  );
  return { database: { withTenant }, query, withTenant };
}
const route = (sql: string): unknown[] => {
  if (sql.includes('count(*)')) return [{ total: '1' }];
  if (sql.includes('FROM "Supplier"')) return [supplierRow];
  if (sql.includes('FROM "Purchase"')) return [purchaseRow];
  return [];
};
function flags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: {
      'purchases.reads': {
        owner: 'drizzle-migration',
        description: 'purchases reads',
        expiry: 'L3',
      },
    },
    auditLog: () => {},
    warnLog: () => {},
  });
}
const inTenant = <T,>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

describe('purchases drizzle reads (packet15-G)', () => {
  it('findAll maps Decimals exactly and binds tenant_id=$1', async () => {
    const { database, query } = makeDb(route);
    const repo = new PurchasesDrizzleRepository(database as never);
    const { data, total } = await repo.findAll(TENANT, 1, 10, undefined, undefined, 'a%b');
    expect(total).toBe(1);
    expect(data[0].total).toBeInstanceOf(Prisma.Decimal);
    expect((data[0].total as Prisma.Decimal).toString()).toBe('1000');
    expect(JSON.stringify(data[0].paidAmount)).toBe('"250.5"');
    expect((data[0].supplier as any).balance.toString()).toBe('749.5');
    for (const [sql, params] of query.mock.calls) {
      expect(sql).toContain('tenant_id = $1');
      expect((params as unknown[])[0]).toBe(TENANT);
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i);
    }
    // ILIKE term escaped
    const searchCall = query.mock.calls.find(([s]) => s.includes('ILIKE'));
    expect(searchCall?.[1]).toContain('%a\\%b%');
  });

  it('findOne missing -> null; service throws identical 404 when enabled', async () => {
    const { database } = makeDb(() => []);
    const prisma = { purchase: { findFirst: jest.fn() } };
    const svc = new PurchasesService(
      prisma as never, undefined as never, undefined as never,
      database as never,
      flags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'purchases.reads' }),
    );
    await expect(inTenant(() => svc.findOne('nope'))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(prisma.purchase.findFirst).not.toHaveBeenCalled();
  });

  it('flag OFF (default) stays on Prisma, never touches DatabaseService', async () => {
    const { database, withTenant } = makeDb(route);
    const prisma = {
      purchase: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    const svc = new PurchasesService(
      prisma as never, undefined as never, undefined as never,
      database as never, flags({}),
    );
    const out = await inTenant(() => svc.findAll());
    expect(out.meta.total).toBe(0);
    expect(prisma.purchase.findMany).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('getGrns missing purchase -> null (404 in service)', async () => {
    const { database } = makeDb(() => []);
    const repo = new PurchasesDrizzleRepository(database as never);
    await expect(repo.getGrns(TENANT, 'x')).resolves.toBeNull();
    await expect(repo.getGrn(TENANT, 'x')).resolves.toBeNull();
  });
});
