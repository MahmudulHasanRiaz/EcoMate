import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
import { DATABASE_SERVICE } from '../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import { SearchService } from './search.service';
import { PrismaService } from '../prisma/prisma.service';

describe('SearchService', () => {
  let service: SearchService;
  let prisma: { $queryRawUnsafe: jest.Mock };

  beforeEach(async () => {
    prisma = { $queryRawUnsafe: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SearchService,
        ...(() => { const __p: any = attachSqlFake(prisma); __p.withTenant = async (_t: string, cb: any) => cb({ query: (sql: string, params: any[]) => prisma.$queryRawUnsafe(sql, ...params.slice(1)) }); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
      ],
    }).compile();

    service = module.get<SearchService>(SearchService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('returns empty results when nothing matches', async () => {
    prisma.$queryRawUnsafe.mockResolvedValue([]);

    const result = await service.search('zzz_no_match');

    expect(result).toEqual({ orders: [], products: [], customers: [] });
    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(3);
  });

  it('searches all three entity types', async () => {
    const mockOrder = {
      id: '1',
      displayId: 'ORD-1',
      total: 100,
      status: 'Pending',
      customerName: 'Test',
      phone: null,
    };
    const mockProduct = {
      id: '2',
      name: 'Test Product',
      sku: 'TP-1',
      price: 50,
    };
    const mockCustomer = {
      id: '3',
      name: 'Test User',
      phone: '017...',
      email: 't@t.com',
    };

    prisma.$queryRawUnsafe
      .mockResolvedValueOnce([mockOrder])
      .mockResolvedValueOnce([mockProduct])
      .mockResolvedValueOnce([mockCustomer]);

    const result = await service.search('test');

    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(3);
    expect(result.orders).toHaveLength(1);
    expect(result.orders[0].displayId).toBe('ORD-1');
    expect(result.products).toHaveLength(1);
    expect(result.products[0].name).toBe('Test Product');
    expect(result.customers).toHaveLength(1);
    expect(result.customers[0].name).toBe('Test User');
  });

  it('returns partial results if only some entities match', async () => {
    const mockOrder = {
      id: '1',
      displayId: 'ORD-1',
      total: 100,
      status: 'Pending',
      customerName: 'Test',
      phone: null,
    };

    prisma.$queryRawUnsafe
      .mockResolvedValueOnce([mockOrder])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const result = await service.search('ORD');

    expect(result.orders).toHaveLength(1);
    expect(result.products).toHaveLength(0);
    expect(result.customers).toHaveLength(0);
  });

  it('starts all three searches before any of them resolves (parallel)', async () => {
    const resolvers: Array<(rows: unknown[]) => void> = [];
    prisma.$queryRawUnsafe.mockImplementation(
      () =>
        new Promise<unknown[]>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const pending = service.search('test');
    // Flush microtasks: with sequential awaits only the first query would
    // have started by now; Promise.all starts all three immediately.
    await Promise.resolve();
    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(3);

    resolvers.forEach((resolve) => resolve([]));
    await expect(pending).resolves.toEqual({
      orders: [],
      products: [],
      customers: [],
    });
  });

  it('unwraps scanned QR code tracking URLs and searches with extracted order ID', async () => {
    const mockOrder = {
      id: '1',
      displayId: 'ORD-260930-0001',
      total: 100,
      status: 'Confirmed',
      customerName: 'Test',
      phone: null,
    };

    prisma.$queryRawUnsafe
      .mockResolvedValueOnce([mockOrder])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const result = await service.search('https://store.example.com/orders/ORD-260930-0001');

    expect(prisma.$queryRawUnsafe).toHaveBeenCalledWith(
      expect.any(String),
      '%ORD-260930-0001%',
      5,
      'ORD-260930-0001%',
    );
    expect(result.orders).toHaveLength(1);
    expect(result.orders[0].displayId).toBe('ORD-260930-0001');
  });

  // Identity collapse regression: customers live in CustomerProfile
  // (name/phone/email); the old "User" table + role column are gone, so
  // any SQL still referencing them errors and safeFetch hides it as [].
  it('searches customers in CustomerProfile, not the dropped User identity', async () => {
    prisma.$queryRawUnsafe
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: 'c1', name: 'Ayesha Rahman', phone: '01712345678', email: '' },
      ]);

    const result = await service.search('0171234', 7);

    // Calls start in orders/products/customers order (Promise.all).
    const [sql, pattern, limit] = prisma.$queryRawUnsafe.mock.calls[2];
    expect(sql).toContain('FROM "CustomerProfile"');
    expect(sql).not.toContain('"User"');
    expect(sql).not.toContain('role');
    expect(sql).not.toContain('firstName');
    expect(sql).not.toContain('phoneNumber');
    // name/phone/email all matched against the same pattern.
    expect(sql).toContain('name ILIKE $2');
    expect(sql).toContain('phone ILIKE $2');
    expect(sql).toContain('email ILIKE $2');
    // Nullable email is coalesced so the {id,name,phone,email} string
    // shape holds even when a customer has no email.
    expect(sql).toContain("COALESCE(email, '') AS email");
    expect(pattern).toBe('%0171234%');
    expect(limit).toBe(7);
    expect(result.customers).toEqual([
      { id: 'c1', name: 'Ayesha Rahman', phone: '01712345678', email: '' },
    ]);
  });

  it('joins orders to CustomerProfile via customerId for name/phone search', async () => {
    prisma.$queryRawUnsafe
      .mockResolvedValueOnce([
        {
          id: 'o1',
          displayId: 'ORD-9',
          total: '1250.50',
          status: 'Confirmed',
          customerName: 'Ayesha Rahman',
          phone: '01712345678',
        },
        {
          id: 'o2',
          displayId: 'ORD-10',
          total: '300',
          status: 'Pending',
          customerName: null,
          phone: null,
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const result = await service.search('Ayesha');

    const [sql, pattern, limit] = prisma.$queryRawUnsafe.mock.calls[0];
    expect(sql).toContain(
      'LEFT JOIN "CustomerProfile" cp ON cp.id = o."customerId"',
    );
    expect(sql).not.toContain('"User"');
    expect(sql).not.toContain('firstName');
    expect(sql).not.toContain('phoneNumber');
    expect(sql).toContain('cp.name ILIKE $2');
    expect(sql).toContain('cp.phone ILIKE $2');
    // Guest fallback preserved for orders without a customer profile.
    expect(sql).toContain('COALESCE(cp.name, o."guestName")');
    expect(sql).toContain('COALESCE(cp.phone, o."guestPhone")');
    expect(pattern).toBe('%Ayesha%');
    expect(limit).toBe(5);
    // total text -> number; null customerName/phone pass through.
    expect(result.orders).toEqual([
      {
        id: 'o1',
        displayId: 'ORD-9',
        total: 1250.5,
        status: 'Confirmed',
        customerName: 'Ayesha Rahman',
        phone: '01712345678',
      },
      {
        id: 'o2',
        displayId: 'ORD-10',
        total: 300,
        status: 'Pending',
        customerName: null,
        phone: null,
      },
    ]);
  });
});
