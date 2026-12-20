import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
jest.mock('../../prisma/prisma.module', () => {
  const { Global, Module } = require('@nestjs/common');
  const { PrismaService } = require('../../prisma/prisma.service');

  @Global()
  @Module({
    providers: [
      {
        provide: PrismaService,
        useFactory: () => (globalThis as any).__customersPrismaStub,
      },
    ],
    exports: [PrismaService],
  })
  class PrismaModule {}
  return { PrismaModule };
});

import { ForbiddenException } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { CustomersModule } from '../customers.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CustomersService } from '../customers.service';
import {
  escapeLikePattern,
  mapCustomerListRow,
  mapCustomerProfileRow,
} from '../customers-drizzle.repository';

/**
 * Dual-path read tests (packet8 batch A, hr-leave pattern).
 * Selection goes through the closure-flag system only
 * ('customers.reads'); these tests build a real
 * ClosureFlagsService from env objects so the matrix below is the
 * production selection logic, not a stub.
 *
 * Scope under test: ONLY findAll (full list closure) and findOne's
 * initial profile header flip. findOne's money aggregate/stats/
 * recent orders, getOrderSummary, getAddresses, getLinkedPhones
 * consumers, isPhoneBlocked, resolveCustomerIdByPhones and every
 * write (block/unblock, findOrCreateCustomer, linkPhones) stay on
 * Prisma even with the closure enabled — asserted below. The
 * org-member exclusion/check (central auth) runs on both paths.
 *
 * 'customers.reads' is NOT in the shipped registry yet — its
 * registry entry and env pass-throughs land in the integration
 * packet, which this batch must not touch. Every test therefore
 * passes an injected registry containing the key; there is
 * deliberately no real-shipped-registry test. Fakes only for
 * Prisma/DatabaseService/central-auth: these prove flag
 * selection, SQL/parameter shape and row shape logic — they are
 * NOT golden/equivalence proof against a real DB (DEC-22), which
 * must pass on staging before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';
const CREATED = new Date('2026-12-01T10:00:00.000Z');
const UPDATED = new Date('2026-12-02T11:30:00.000Z');

const rawListRow = {
  id: 'cust-1',
  firstName: 'Jane',
  lastName: 'Doe',
  email: 'jane@example.com',
  phoneNumber: '+8801812345678',
  createdAt: CREATED,
  addr__street: 'House 1, Road 2',
  addr__city: 'Dhaka',
  addr__state: null,
  addr__zipCode: '1212',
};

const mappedListRow = {
  id: 'cust-1',
  firstName: 'Jane',
  lastName: 'Doe',
  email: 'jane@example.com',
  phoneNumber: '+8801812345678',
  createdAt: CREATED,
  address: 'House 1, Road 2, Dhaka, 1212',
  linkedPhones: ['+8801812345678', '+8801900000000'],
};

const rawProfileRow = {
  id: 'cust-1',
  firstName: 'Jane',
  lastName: 'Doe',
  username: 'cust_8801812345678',
  email: 'jane@example.com',
  phoneNumber: '+8801812345678',
  betterAuthUserId: null,
  status: 'active',
  createdAt: CREATED,
  updatedAt: UPDATED,
};

function makePrisma() {
  return {
    userProfile: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'prisma-cust',
          firstName: 'Prisma',
          lastName: 'Row',
          email: 'p@example.com',
          phoneNumber: '+8801700000000',
          createdAt: CREATED,
          addresses: [],
        },
      ]),
      count: jest.fn().mockResolvedValue(41),
      findFirst: jest.fn().mockResolvedValue({ ...rawProfileRow }),
      create: jest.fn().mockResolvedValue({ id: 'new-cust' }),
      update: jest.fn().mockResolvedValue({ id: 'cust-1' }),
    },
    customerPhone: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'cp-1' }),
    },
    customerProfile: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ phone: '+8801812345678', lastOrderIp: null }),
      create: jest.fn().mockResolvedValue({ id: 'cust-1' }),
      update: jest.fn().mockResolvedValue({ id: 'cust-1' }),
      upsert: jest.fn().mockResolvedValue({ id: 'cust-1' }),
    },
    customerAddress: { findMany: jest.fn().mockResolvedValue([]) },
    order: {
      aggregate: jest
        .fn()
        .mockResolvedValue({ _count: 2, _sum: { total: 500 } }),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
    orderStatus: { findMany: jest.fn().mockResolvedValue([]) },
    blockedPhone: { findMany: jest.fn().mockResolvedValue([]) },
    blockedIp: { findMany: jest.fn().mockResolvedValue([]) },
    userSettings: { create: jest.fn().mockResolvedValue({}) },
  };
}

function makeCentralAuth() {
  return {
    resolveTenantIdForOrg: jest.fn().mockReturnValue('org-1'),
    listOrganizationMembersInternal: jest
      .fn()
      .mockResolvedValue([{ userId: 'staff-1' }]),
    getMemberRoleInternal: jest.fn().mockResolvedValue(null),
  };
}

function makeDatabase(responses: Record<string, unknown>[][] = [[rawListRow]]) {
  const queue = [...responses];
  const query = jest.fn(async (text: string, _params?: unknown[]) => {
    // Packet14 extras dispatch (empty/default shapes).
    if (text.includes('FROM "BlockedPhone"') || text.includes('FROM "BlockedIp"')) return [];
    if (text.includes('FROM "CustomerAddress"')) return [];
    if (text.includes('FROM "OrderStatus"')) return [];
    if (text.startsWith('SELECT count(*)') && text.includes('"customerId"')) return [{ total: '0' }];
    if (text.includes('FROM "CustomerProfile"'))
      return [{ id: 'cust-1', email: 'jane@example.com', phone: '+8801812345678', lastOrderIp: null }];
    if (text.startsWith('SELECT phone,') || text.startsWith('SELECT phone, "customerProfileId"'))
      return [{ phone: '+8801812345678', source: 'primary', customerProfileId: 'cust-1' }];
    if (text.includes('cp."customerProfileId" FROM "CustomerPhone"')) return [];
    if (text.includes('SUM(o.total)')) return [{ count: 2, total: '500' }];
    if (text.includes('FROM "Order" o LEFT JOIN')) return [];
    if (/^\s*UPDATE/i.test(text)) return [rawProfileRow];
    if (/^\s*INSERT/i.test(text)) return [{ id: 'phone-1', customerProfileId: 'cust-1', phone: '+8801912345678', source: 'secondary' }];
    if (text.includes('"ipAddress"')) return [];
    if (text.includes('status = $3')) return [];
    return queue.length > 1 ? queue.shift()! : queue[0];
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

const REGISTERED = {
  'customers.reads': {
    owner: 'drizzle-migration',
    description:
      'Customers module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the customers Prisma read path at L3.',
  },
  // packet18c: writes closure exists; stays disabled in these
  // reads tests, so write methods remain on Prisma here.
  'customers.writes': {
    owner: 'drizzle-migration',
    description: 'customers module writes closures served by Drizzle.',
    expiry: 'Remove with the Prisma write path at L3.',
  },
  // packet49-B: money-summary closure exists; stays disabled
  // in these reads tests, so aggregate/recent remain Prisma.
  'customers.order-money-summary': {
    owner: 'drizzle-migration',
    description: 'customers order money summary served by Drizzle.',
    expiry: 'Remove with the Prisma money path at L3.',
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

function listEnabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'customers.reads',
  });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
  centralAuth: unknown = makeCentralAuth(),
): CustomersService {
  const config = { get: jest.fn().mockReturnValue('https://myeco.store') };
  return new CustomersService(
    prisma as never,
    config as never,
    centralAuth as never,
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('Row mapping (exact shape, PII pinned, no widening)', () => {
  it('mapCustomerListRow: key order, address collapse, no extra PII', () => {
    const mapped = mapCustomerListRow(
      { ...rawListRow },
      mappedListRow.linkedPhones,
    );
    expect(mapped).toEqual(mappedListRow);
    expect(Object.keys(mapped)).toEqual([
      'id',
      'firstName',
      'lastName',
      'email',
      'phoneNumber',
      'createdAt',
      'address',
      'linkedPhones',
    ]);
    // No default address -> '' exactly as the Prisma path; string
    // date normalised to Date.
    const bare = mapCustomerListRow(
      {
        ...rawListRow,
        createdAt: CREATED.toISOString(),
        addr__street: null,
        addr__city: null,
        addr__state: null,
        addr__zipCode: null,
      },
      [],
    );
    expect(bare.address).toBe('');
    expect(bare.createdAt).toEqual(CREATED);
    expect(bare.linkedPhones).toEqual([]);
  });

  it('mapCustomerProfileRow: exact findOne select key order', () => {
    const mapped = mapCustomerProfileRow({ ...rawProfileRow });
    expect(mapped).toEqual(rawProfileRow);
    expect(Object.keys(mapped)).toEqual([
      'id',
      'firstName',
      'lastName',
      'username',
      'email',
      'phoneNumber',
      'betterAuthUserId',
      'status',
      'createdAt',
      'updatedAt',
    ]);
  });

  it('escapeLikePattern escapes %, _ and backslash only', () => {
    expect(escapeLikePattern('a%b_c\\d')).toBe('a\\%b\\_c\\\\d');
    expect(escapeLikePattern('plain')).toBe('plain');
  });
});

describe('CustomersService closure-flag read selection', () => {






  it('list enable: findAll tenant-scoped pure SQL, exact data/meta, linked attach in one tx', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [rawListRow],
      [{ total: '41' }],
      [
        { customerProfileId: 'cust-1', phone: '+8801812345678' },
        { customerProfileId: 'cust-1', phone: '+8801900000000' },
      ],
    ]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() =>
      service.findAll({ page: 2, perPage: 20 }),
    );

    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(3);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "User" u');
    expect(sql).toContain('u.tenant_id = $1');
    expect(sql).toContain(
      '(u."betterAuthUserId" IS NULL OR NOT (u."betterAuthUserId" = ANY($2::text[])))',
    );
    expect(sql).toContain(`(u."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('LEFT JOIN LATERAL');
    expect(sql).toContain('a.tenant_id = $1 AND a."userId" = u.id');
    expect(sql).toContain('a."isDefault" = true');
    expect(sql).toContain('ORDER BY u."createdAt" DESC, u.id DESC');
    expect(sql).toContain('LIMIT $3 OFFSET $4');
    // PII pinned: list select must not widen.
    expect(sql).not.toContain('username');
    expect(sql).not.toContain('u.status');
    expect(sql).not.toContain('moduleAccess');
    expect(params).toEqual([TENANT_ID, ['staff-1'], 20, 20]);

    const [countSql, countParams] = query.mock.calls[1];
    expect(countSql).toContain(
      'SELECT count(*)::text AS total FROM "User" u',
    );
    expect(countSql).not.toContain('LATERAL');
    expect(countParams).toEqual([TENANT_ID, ['staff-1']]);

    const [linkSql, linkParams] = query.mock.calls[2];
    expect(linkSql).toContain('FROM "CustomerPhone" cp');
    expect(linkSql).toContain('cp.tenant_id = $1');
    expect(linkSql).toContain('cp."customerProfileId" = ANY($2::text[])');
    expect(linkParams).toEqual([TENANT_ID, ['cust-1']]);

    expect(result).toEqual({
      data: [mappedListRow],
      meta: { total: 41, page: 2, perPage: 20, totalPages: 3 },
    });
    expect(prisma.userProfile.findMany).not.toHaveBeenCalled();
    expect(prisma.userProfile.count).not.toHaveBeenCalled();
    expect(prisma.customerPhone.findMany).not.toHaveBeenCalled();
  });

  it('list enable: exact phone search binds variants + linked EXISTS, no Prisma prefetch', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[], [{ total: '0' }]]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() =>
      service.findAll({ search: '01812345678' }),
    );

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain(`u."firstName" ILIKE $3 ESCAPE '\\'`);
    expect(sql).toContain(`u.email ILIKE $3 ESCAPE '\\'`);
    expect(sql).toContain('u."phoneNumber" = ANY($4::text[])');
    expect(sql).toContain('EXISTS (SELECT 1 FROM "CustomerPhone" cp');
    expect(sql).toContain('cp.tenant_id = $1');
    expect(sql).toContain('cp."customerProfileId" = u.id');
    expect(sql).toContain('cp.phone = ANY($4::text[])');
    expect(sql).not.toContain('01812345678');
    expect(params).toEqual([
      TENANT_ID,
      ['staff-1'],
      '%01812345678%',
      ['+8801812345678', '8801812345678', '01812345678'],
      20,
      0,
    ]);
    // Empty page: linked attach skipped, meta exact.
    expect(query).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      data: [],
      meta: { total: 0, page: 1, perPage: 20, totalPages: 0 },
    });
    expect(prisma.customerPhone.findMany).not.toHaveBeenCalled();
  });

  it('list enable: partial phone fragment + ILIKE escaping + clamping', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[], [{ total: '0' }]]);
    const service = makeService(prisma, database, listEnabledFlags());

    await inTenant(() =>
      service.findAll({ search: '01712', page: 0, perPage: 500 }),
    );
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain(`u."phoneNumber" LIKE $4 ESCAPE '\\'`);
    expect(sql).toContain(`cp.phone LIKE $4 ESCAPE '\\'`);
    expect(params).toEqual([
      TENANT_ID,
      ['staff-1'],
      '%01712%',
      '%01712%',
      100,
      0,
    ]);

    // Non-phone search: metacharacters escaped, no phone clause.
    const { database: db2, query: q2 } = makeDatabase([[], [{ total: '0' }]]);
    const service2 = makeService(prisma, db2, listEnabledFlags());
    await inTenant(() => service2.findAll({ search: 'a%b_c' }));
    expect(q2.mock.calls[0][0]).not.toContain('CustomerPhone');
    expect(q2.mock.calls[0][1]).toEqual([
      TENANT_ID,
      ['staff-1'],
      '%a\\%b\\_c%',
      20,
      0,
    ]);
  });

  it('list enable: findOne header+extras flip, money aggregate/recent are SQL', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([[rawProfileRow]]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.findOne('cust-1'));

    expect(withTenant.mock.calls.length).toBeGreaterThan(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "User" u');
    expect(sql).toContain('WHERE u.tenant_id = $1 AND u.id = $2 LIMIT 1');
    expect(sql).toContain(`(u."updatedAt" AT TIME ZONE 'UTC')`);
    expect(sql).not.toContain('moduleAccess');
    expect(sql).not.toContain('emailVerified');
    expect(params).toEqual([TENANT_ID, 'cust-1']);
    expect(prisma.userProfile.findFirst).not.toHaveBeenCalled();

    expect(prisma.order.aggregate).not.toHaveBeenCalled();
    expect(result?.customer).toEqual({ ...rawProfileRow, role: 'customer' });
    expect(Object.keys(result!.customer)).toEqual([
      'id',
      'firstName',
      'lastName',
      'username',
      'email',
      'phoneNumber',
      'betterAuthUserId',
      'status',
      'createdAt',
      'updatedAt',
      'role',
    ]);
    expect(result?.summary).toEqual({
      totalOrders: 2,
      totalSpent: 500,
      lastOrderDate: null,
    });
    expect(result?.phones).toEqual([
      {
        phone: '+8801812345678',
        source: 'primary',
        isPrimary: true,
        blocked: false,
        blockId: null,
      },
    ]);
    expect(result?.addresses).toEqual({ shipping: [], billing: [] });
    expect(result?.recentOrders).toEqual([]);
  });

  it('list enable: findOne missing/org-member returns null (controller 404), no downstream reads', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([[]]);
    const service = makeService(prisma, database, listEnabledFlags());
    await expect(inTenant(() => service.findOne('ghost'))).resolves.toBeNull();
    expect(prisma.order.aggregate).not.toHaveBeenCalled();

    const centralAuth = makeCentralAuth();
    centralAuth.getMemberRoleInternal.mockResolvedValue('admin');
    const { database: db2 } = makeDatabase([
      [{ ...rawProfileRow, betterAuthUserId: 'staff-1' }],
    ]);
    const service2 = makeService(prisma, db2, listEnabledFlags(), centralAuth);
    await expect(
      inTenant(() => service2.findOne('cust-1')),
    ).resolves.toBeNull();
    expect(prisma.order.aggregate).not.toHaveBeenCalled();
  });



  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, listEnabledFlags());
    await expect(inTenant(() => service.findAll({}))).rejects.toThrow(
      /not wired into CustomersModule/,
    );
    await expect(inTenant(() => service.findOne('cust-1'))).rejects.toThrow(
      /not wired into CustomersModule/,
    );
    expect(prisma.userProfile.findMany).not.toHaveBeenCalled();
    expect(prisma.userProfile.findFirst).not.toHaveBeenCalled();
  });



  it('enabled: writes + money aggregate are SQL (packet14)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([[rawListRow]]);
    const service = makeService(prisma, database, listEnabledFlags());

    await inTenant(() => service.blockPhone('cust-1'));
    expect(prisma.userProfile.update).not.toHaveBeenCalled();
    await inTenant(() => service.unblockPhone('cust-1'));
    expect(prisma.userProfile.update).not.toHaveBeenCalled();

    await inTenant(() =>
      service.linkPhones('cust-1', ['01912345678'], 'secondary'),
    );
    expect(prisma.customerPhone.create).not.toHaveBeenCalled();

    // Existing-profile find-or-create: identity read + link
    // backfill stay Prisma; no profile create.
    prisma.customerProfile.findFirst.mockResolvedValue({
      id: 'cust-1',
      phone: '+8801812345678',
      email: 'jane@example.com',
    });
    prisma.customerPhone.findFirst.mockResolvedValue({
      customerProfileId: 'cust-1',
    });
    await expect(
      inTenant(() => service.findOrCreateCustomer('01812345678', 'Jane Doe')),
    ).resolves.toEqual({ id: 'cust-1' });
    expect(prisma.userProfile.create).not.toHaveBeenCalled();

    // Money summary read stays Prisma (aggregate _sum.total).
    prisma.userProfile.findFirst.mockResolvedValue({
      id: 'cust-1',
      firstName: 'Jane',
      lastName: 'Doe',
      phoneNumber: '+8801812345678',
      betterAuthUserId: null,
    });
    const summary = await inTenant(() =>
      service.getOrderSummary('01812345678'),
    );
    expect(prisma.order.aggregate).not.toHaveBeenCalled();
    expect(summary?.summary.totalSpent).toBe(500);

    await inTenant(() => service.getAddresses('cust-1'));
    expect(prisma.customerAddress.findMany).not.toHaveBeenCalled();

    prisma.userProfile.findFirst.mockResolvedValue(null);
    await expect(
      inTenant(() => service.isPhoneBlocked('01812345678')),
    ).resolves.toBe(false);

    prisma.customerPhone.findMany.mockResolvedValue([
      { phone: '+8801812345678', customerProfileId: 'cust-1' },
    ]);
    await expect(
      inTenant(() => service.resolveCustomerIdByPhones(['01812345678'])),
    ).resolves.toEqual({ customerId: 'cust-1', conflicted: false });

    expect(withTenant).toHaveBeenCalled();
  });

  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
      delete (globalThis as any).__customersPrismaStub;
    });



    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      (globalThis as any).__customersPrismaStub = prisma;
      const { database, withTenant } = makeDatabase([
        [rawListRow],
        [{ total: '1' }],
        [{ customerProfileId: 'cust-1', phone: '+8801812345678' }],
      ]);
      const moduleRef = await Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
          CustomersModule,
        ],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(CustomersService);
        const list = await inTenant(() => service.findAll({}));
        expect(list.data).toEqual([
          { ...mappedListRow, linkedPhones: ['+8801812345678'] },
        ]);
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.userProfile.findMany).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
