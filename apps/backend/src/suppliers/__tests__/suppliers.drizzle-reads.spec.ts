import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { SuppliersModule } from '../suppliers.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { SuppliersService } from '../suppliers.service';
import {
  mapSupplierRow,
  toPrismaDecimal,
} from '../suppliers-drizzle.repository';

/**
 * Dual-path read tests (packet3, brands pattern). Selection goes
 * through the closure-flag system only ('suppliers.reads'); these
 * tests build a real ClosureFlagsService from env objects so the
 * matrix below is the production selection logic, not a stub of it.
 *
 * 'suppliers.reads' registration in the shipped registry (+ env
 * companions) is integrated by the packet coordinator, so the
 * enabled-path tests pass an injected registry containing the key;
 * the shipped-registry test runs in production mode (warn + off
 * before registration, registered + default-off after) and proves
 * fail-to-Prisma in both states. Fakes only for
 * Prisma/DatabaseService: these prove flag selection, SQL/parameter
 * shape and row mapping logic — they are NOT golden/equivalence
 * proof against a real DB (DEC-22), which must pass on staging
 * before the flag is turned on anywhere. Money mapping (Decimal
 * ::text -> Prisma.Decimal) is likewise prep-only until then.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

/** Raw tx.query supplier row: Decimals/count are ::text on the wire. */
const rawRow = {
  tenantId: TENANT_ID,
  id: 'supplier-1',
  name: 'Acme Traders',
  slug: 'acme-traders',
  contactPerson: null,
  email: 'acme@example.com',
  phone: null,
  address: null,
  city: 'Dhaka',
  country: 'Bangladesh',
  taxId: null,
  paymentTerms: null,
  notes: null,
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  totalPurchases: '10000.00',
  totalPaid: '8749.50',
  balance: '1250.50',
  purchasesCount: '4',
};

/** Exact Prisma shape: scalars in model order, then _count. */
const expectedRow = {
  tenantId: TENANT_ID,
  id: 'supplier-1',
  name: 'Acme Traders',
  slug: 'acme-traders',
  contactPerson: null,
  email: 'acme@example.com',
  phone: null,
  address: null,
  city: 'Dhaka',
  country: 'Bangladesh',
  taxId: null,
  paymentTerms: null,
  notes: null,
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  totalPurchases: new Prisma.Decimal('10000.00'),
  totalPaid: new Prisma.Decimal('8749.50'),
  balance: new Prisma.Decimal('1250.50'),
  _count: { purchases: 4 },
};

const rawPayment = {
  tenantId: TENANT_ID,
  id: 'payment-1',
  supplierId: 'supplier-1',
  amount: '500.00',
  paidAt: new Date('2026-12-03T09:00:00.000Z'),
  paymentMethod: 'bkash',
  accountId: 'acc-1',
  reference: null,
  notes: null,
  journalEntryId: null,
  reversalJournalEntryId: null,
  createdAt: new Date('2026-12-03T09:05:00.000Z'),
};

const rawInvoice = {
  tenantId: TENANT_ID,
  id: 'invoice-1',
  paymentId: 'payment-1',
  invoiceNo: 'PINV-261203-0001',
};

const expectedDetail = {
  ...expectedRow,
  payments: [
    {
      tenantId: TENANT_ID,
      id: 'payment-1',
      supplierId: 'supplier-1',
      amount: new Prisma.Decimal('500.00'),
      paidAt: new Date('2026-12-03T09:00:00.000Z'),
      paymentMethod: 'bkash',
      accountId: 'acc-1',
      reference: null,
      notes: null,
      journalEntryId: null,
      reversalJournalEntryId: null,
      createdAt: new Date('2026-12-03T09:05:00.000Z'),
      invoices: [rawInvoice],
    },
  ],
};

function makePrisma() {
  return {
    supplier: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      count: jest.fn().mockResolvedValue(1),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      create: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
    },
  };
}

/**
 * Fake DatabaseService: records withTenant args, routes canned rows
 * by SQL shape (list data / count / supplier / payments / invoices).
 */
function makeDatabase(
  overrides: {
    supplierRows?: Record<string, unknown>[];
    total?: string;
    paymentRows?: Record<string, unknown>[];
    invoiceRows?: Record<string, unknown>[];
  } = {},
) {
  const query = jest.fn(async (text: string, _params?: unknown[]) => {
    if (text.includes('count(*)::text AS total')) {
      return [{ total: overrides.total ?? '1' }];
    }
    if (text.includes('FROM "SupplierPaymentInvoice"')) {
      return overrides.invoiceRows ?? [rawInvoice];
    }
    if (text.includes('FROM "SupplierPayment"')) {
      return overrides.paymentRows ?? [rawPayment];
    }
    return overrides.supplierRows ?? [rawRow];
  });
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

/** Injected registry containing the key (coordinator registers it). */
const REGISTERED = {
  'suppliers.reads': {
    owner: 'drizzle-migration',
    description:
      'Suppliers module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the suppliers Prisma read path at L3.',
  },
  // packet17-D: known but never enabled here — writes stay Prisma.
  'suppliers.writes': {
    owner: 'drizzle-migration',
    description: 'test registry entry (writes closure, off)',
    expiry: 'test',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}

/** Master on + closure enabled via the DRIZZLE_CLOSURES list. */
function listEnabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'suppliers.reads',
  });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
): SuppliersService {
  return new SuppliersService(
    prisma as never,
    undefined,
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('mapSupplierRow / toPrismaDecimal', () => {
  it('returns the Prisma shape: tenantId naming, key order, Dates, nulls, Decimal money', () => {
    const mapped = mapSupplierRow({ ...rawRow });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'name',
      'slug',
      'contactPerson',
      'email',
      'phone',
      'address',
      'city',
      'country',
      'taxId',
      'paymentTerms',
      'notes',
      'isActive',
      'createdAt',
      'updatedAt',
      'totalPurchases',
      'totalPaid',
      'balance',
    ]);
    expect(mapped.contactPerson).toBeNull();
    expect(mapped.createdAt).toBeInstanceOf(Date);
    expect(mapped.balance).toBeInstanceOf(Prisma.Decimal);
    // Prisma serialises Decimal scale-normalised; ::text wire value
    // "1250.50" must produce the identical JSON, never the raw string.
    expect(JSON.stringify(mapped.balance)).toBe('"1250.5"');
    expect(JSON.stringify(mapped.totalPurchases)).toBe('"10000"');
  });

  it('normalises string timestamps to Date', () => {
    const mapped = mapSupplierRow({
      ...rawRow,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-02T11:30:00.000Z',
    });
    expect(mapped.createdAt).toEqual(new Date('2026-12-01T10:00:00.000Z'));
    expect(mapped.updatedAt).toEqual(new Date('2026-12-02T11:30:00.000Z'));
  });

  it('toPrismaDecimal refuses non-string wire values (no float money)', () => {
    expect(() => toPrismaDecimal(1250.5)).toThrow(/refusing to map money/);
    expect(() => toPrismaDecimal(null)).toThrow(/refusing to map money/);
    const already = new Prisma.Decimal('1.00');
    expect(toPrismaDecimal(already)).toBe(already);
  });
});

describe('SuppliersService closure-flag read selection', () => {
  it('shipped registry, production, default off: fails to Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const flags = new ClosureFlagsService({
      env: {
        NODE_ENV: 'production',
        DRIZZLE_DATABASE_ENABLED: 'true',
      } as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
    });
    const service = makeService(prisma, database, flags);
    await expect(
      inTenant(() => service.findOne('supplier-1')),
    ).resolves.toEqual({ id: 'prisma-row' });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('default off: findAll/findOne stay on Prisma with exact args, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, makeFlags({}));

    await expect(service.findAll()).resolves.toEqual({
      data: [{ id: 'prisma-row' }],
      meta: { total: 1, page: 1, perPage: 20, totalPages: 1 },
    });
    expect(prisma.supplier.findMany).toHaveBeenCalledWith({
      where: {},
      orderBy: { createdAt: 'desc' },
      skip: 0,
      take: 20,
      include: { _count: { select: { purchases: true } } },
    });
    expect(prisma.supplier.count).toHaveBeenCalledWith({ where: {} });

    await expect(service.findAll(true, 2, 10)).resolves.toMatchObject({
      meta: { total: 1, page: 2, perPage: 10, totalPages: 1 },
    });
    expect(prisma.supplier.findMany).toHaveBeenLastCalledWith({
      where: { isActive: true },
      orderBy: { createdAt: 'desc' },
      skip: 10,
      take: 10,
      include: { _count: { select: { purchases: true } } },
    });

    await expect(service.findOne('supplier-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(prisma.supplier.findFirst).toHaveBeenCalledWith({
      where: { id: 'supplier-1' },
      include: {
        _count: { select: { purchases: true } },
        payments: {
          take: 10,
          orderBy: { createdAt: 'desc' },
          include: { invoices: true },
        },
      },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired: Prisma path (fail-to-Prisma), database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database);
    await expect(service.findOne('supplier-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags and DatabaseService unwired: Prisma path still works', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma);
    await expect(service.findOne('supplier-1')).resolves.toEqual({
      id: 'prisma-row',
    });
  });

  it('master off: list entry alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({ DRIZZLE_CLOSURES: 'suppliers.reads' }),
    );
    await expect(
      inTenant(() => service.findOne('supplier-1')),
    ).resolves.toEqual({ id: 'prisma-row' });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: per-closure override alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({ DRIZZLE_CLOSURE_SUPPLIERS_READS: 'true' }),
    );
    await expect(
      inTenant(() => service.findOne('supplier-1')),
    ).resolves.toEqual({ id: 'prisma-row' });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('list enable: findAll runs tenant-scoped pure SQL with _count, pagination meta unchanged', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase({ total: '41' });
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.findAll(false, 2, 20));

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(2);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "Supplier" s');
    expect(sql).toContain('s.tenant_id AS "tenantId"');
    expect(sql).toContain(`(s."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('s.balance::text AS balance');
    expect(sql).toContain('WHERE s.tenant_id = $1');
    // _count.purchases: correlated count, tenant predicate inside too.
    expect(sql).toContain('SELECT count(*)::text FROM "Purchase" p');
    expect(sql).toContain('p.tenant_id = $1 AND p."supplierId" = s.id');
    expect(sql).toContain('ORDER BY s."createdAt" DESC, s.id DESC');
    expect(sql).toContain('LIMIT $2 OFFSET $3');
    expect(sql).not.toContain('s."isActive" =');
    expect(params).toEqual([TENANT_ID, 20, 20]);

    const [countSql, countParams] = query.mock.calls[1];
    expect(countSql).toContain(
      'SELECT count(*)::text AS total FROM "Supplier" s',
    );
    expect(countSql).toContain('WHERE s.tenant_id = $1');
    expect(countParams).toEqual([TENANT_ID]);

    expect(result).toEqual({
      data: [expectedRow],
      meta: { total: 41, page: 2, perPage: 20, totalPages: 3 },
    });
    expect(Object.keys(result.data[0])).toEqual([...Object.keys(expectedRow)]);
    expect(typeof result.data[0]._count.purchases).toBe('number');
    expect(prisma.supplier.findMany).not.toHaveBeenCalled();
    expect(prisma.supplier.count).not.toHaveBeenCalled();
  });

  it('list enable + activeOnly: isActive filter bound, perPage clamped like Prisma path', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.findAll(true, 1, 500));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE s.tenant_id = $1 AND s."isActive" = $2');
    expect(sql).toContain('LIMIT $3 OFFSET $4');
    expect(params).toEqual([TENANT_ID, true, 100, 0]);
    expect(query.mock.calls[1][1]).toEqual([TENANT_ID, true]);
    expect(result.meta.perPage).toBe(100);
    expect(prisma.supplier.findMany).not.toHaveBeenCalled();
  });

  it('override true (no list entry): findOne returns detail with payments + invoices, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_SUPPLIERS_READS: 'true',
      }),
    );

    const result = await inTenant(() => service.findOne('supplier-1'));

    expect(query).toHaveBeenCalledTimes(3);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1');
    expect(sql).toContain('p.tenant_id = $1 AND p."supplierId" = s.id');
    expect(params).toEqual([TENANT_ID, 'supplier-1']);

    const [paymentSql, paymentParams] = query.mock.calls[1];
    expect(paymentSql).toContain('FROM "SupplierPayment"');
    expect(paymentSql).toContain('amount::text AS amount');
    expect(paymentSql).toContain('WHERE tenant_id = $1 AND "supplierId" = $2');
    expect(paymentSql).toContain('ORDER BY "createdAt" DESC, id DESC LIMIT 10');
    expect(paymentParams).toEqual([TENANT_ID, 'supplier-1']);

    const [invoiceSql, invoiceParams] = query.mock.calls[2];
    expect(invoiceSql).toContain('FROM "SupplierPaymentInvoice"');
    expect(invoiceSql).toContain(
      'WHERE tenant_id = $1 AND "paymentId" = ANY($2)',
    );
    expect(invoiceParams).toEqual([TENANT_ID, ['payment-1']]);

    expect(result).toEqual(expectedDetail);
    expect(Object.keys(result)).toEqual([
      ...Object.keys(expectedRow),
      'payments',
    ]);
    expect(result.payments[0].amount).toBeInstanceOf(Prisma.Decimal);
    expect(JSON.stringify(result.payments[0].amount)).toBe('"500"');
    expect(prisma.supplier.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: findOne with no payments skips the invoices query, payments []', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase({ paymentRows: [] });
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.findOne('supplier-1'));

    expect(query).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ ...expectedRow, payments: [] });
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'suppliers.reads',
        DRIZZLE_CLOSURE_SUPPLIERS_READS: 'false',
      }),
    );
    await expect(
      inTenant(() => service.findOne('supplier-1')),
    ).resolves.toEqual({ id: 'prisma-row' });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort match: listed tenant reads via Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'suppliers.reads',
        DRIZZLE_CLOSURE_SUPPLIERS_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}`,
      }),
    );
    await expect(
      inTenant(() => service.findOne('supplier-1')),
    ).resolves.toEqual(expectedDetail);
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.supplier.findFirst).not.toHaveBeenCalled();
  });

  it('cohort mismatch: unlisted tenant stays on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'suppliers.reads',
        DRIZZLE_CLOSURE_SUPPLIERS_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await expect(
      inTenant(() => service.findOne('supplier-1')),
    ).resolves.toEqual({ id: 'prisma-row' });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort configured but no tenant context: Prisma (membership unproven)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'suppliers.reads',
        DRIZZLE_CLOSURE_SUPPLIERS_READS_TENANTS: TENANT_ID,
      }),
    );
    await expect(service.findOne('supplier-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, listEnabledFlags());
    await expect(inTenant(() => service.findAll())).rejects.toThrow(
      /not wired into SuppliersModule/,
    );
    await expect(inTenant(() => service.findOne('supplier-1'))).rejects.toThrow(
      /not wired into SuppliersModule/,
    );
    expect(prisma.supplier.findMany).not.toHaveBeenCalled();
    expect(prisma.supplier.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: findOne missing row throws the identical 404, no nested queries', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase({ supplierRows: [] });
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      'Supplier with ID nope not found',
    );
    expect(query).toHaveBeenCalledTimes(2); // one per attempt, no payments
    expect(prisma.supplier.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.findAll())).rejects.toBe(boom);
    await expect(inTenant(() => service.findOne('supplier-1'))).rejects.toBe(
      boom,
    );
    expect(prisma.supplier.findMany).not.toHaveBeenCalled();
    expect(prisma.supplier.findFirst).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    const err = await service.findAll().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.supplier.findMany).not.toHaveBeenCalled();
  });

  it('enabled: writes stay on Prisma; remove inherits only the flipped _count check', async () => {
    const prisma = makePrisma();
    prisma.supplier.findFirst.mockResolvedValue(null);
    const { database, withTenant } = makeDatabase({
      supplierRows: [{ ...rawRow, purchasesCount: '0' }],
      paymentRows: [],
    });
    const service = makeService(prisma, database, listEnabledFlags());

    await inTenant(() => service.create({ name: 'New', slug: 'new' } as never));
    expect(prisma.supplier.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();

    await expect(inTenant(() => service.remove('supplier-1'))).resolves.toEqual(
      { id: 'prisma-row' },
    );
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.supplier.delete).toHaveBeenCalledWith({
      where: { id: 'supplier-1' },
    });
  });

  it('enabled: remove blocked by Drizzle _count.purchases with identical conflict', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase({ paymentRows: [] }); // purchasesCount '4'
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.remove('supplier-1'))).rejects.toThrow(
      ConflictException,
    );
    await expect(inTenant(() => service.remove('supplier-1'))).rejects.toThrow(
      'Cannot delete supplier with 4 associated purchase(s). Remove purchase associations first.',
    );
    expect(prisma.supplier.delete).not.toHaveBeenCalled();
  });

  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
    });

    it('flag-off boot needs no DB URL and reads via Prisma', async () => {
      // Production mode: shipped registry default-off (warn + off
      // until the coordinator registers 'suppliers.reads').
      process.env.NODE_ENV = 'production';
      delete process.env.DATABASE_URL;
      delete process.env.TENANT_DATABASE_URL;
      delete process.env.DRIZZLE_DATABASE_ENABLED;
      delete process.env.DRIZZLE_CLOSURES;
      delete process.env.DRIZZLE_CLOSURE_SUPPLIERS_READS;
      const prisma = makePrisma();
      const moduleRef = await Test.createTestingModule({
        imports: [SuppliersModule],
      })
        .overrideProvider(PrismaService)
        .useValue(prisma)
        .compile();
      try {
        const service = moduleRef.get(SuppliersService);
        await expect(service.findOne('supplier-1')).resolves.toEqual({
          id: 'prisma-row',
        });
        expect(prisma.supplier.findFirst).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      const moduleRef = await Test.createTestingModule({
        imports: [SuppliersModule],
      })
        .overrideProvider(PrismaService)
        .useValue(prisma)
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(SuppliersService);
        await expect(
          inTenant(() => service.findOne('supplier-1')),
        ).resolves.toEqual(expectedDetail);
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.supplier.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
