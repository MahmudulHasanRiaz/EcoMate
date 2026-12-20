import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import {
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { AddressesModule } from '../addresses.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { AddressesService } from '../addresses.service';
import { mapAddressRow } from '../addresses-drizzle.repository';

/**
 * Dual-path read tests (packet7, notifications pattern). Selection
 * goes through the closure-flag system only ('addresses.reads');
 * these tests build a real ClosureFlagsService from env objects so
 * the matrix below is the production selection logic, not a stub.
 *
 * 'addresses.reads' is NOT in the shipped registry yet — its
 * registry entry and env pass-throughs land in the integration
 * packet (coordinator), which this batch must not touch. Every
 * test therefore passes an injected registry containing the key;
 * there is deliberately no real-shipped-registry test. Fakes only
 * for Prisma/DatabaseService: these prove flag selection,
 * SQL/parameter shape and row mapping — NOT golden/equivalence
 * proof against a real DB (DEC-22), which must pass on staging
 * before flag-on.
 *
 * PII shape pinned: the mapped row is exactly the Prisma row the
 * own-scoped endpoint already returns — no column added/dropped,
 * tenant_id + "userId" predicates on every query.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';
const USER_ID = 'user-1';

const rawRow = {
  tenantId: TENANT_ID,
  id: 'addr-1',
  userId: USER_ID,
  label: 'Home',
  fullName: 'Test Person',
  phoneNumber: '01700000000',
  street: 'House 1, Road 2',
  city: 'Dhaka',
  state: null,
  zipCode: '1229',
  country: 'Bangladesh',
  isDefault: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T10:00:00.000Z'),
  customerProfileId: null,
};

const expectedRow = { ...rawRow };

const ROW_KEYS = [
  'tenantId',
  'id',
  'userId',
  'label',
  'fullName',
  'phoneNumber',
  'street',
  'city',
  'state',
  'zipCode',
  'country',
  'isDefault',
  'createdAt',
  'updatedAt',
  'customerProfileId',
];

function makePrisma() {
  return {
    address: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      count: jest.fn().mockResolvedValue(1),
      create: jest.fn().mockImplementation(({ data }) => data),
      update: jest
        .fn()
        .mockImplementation(({ where, data }) => ({ ...where, ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      delete: jest.fn().mockResolvedValue({ id: 'addr-1' }),
    },
  };
}

/** Fake DatabaseService: records withTenant args; query returns rows. */
function makeDatabase(rows: unknown[] = [rawRow]) {
  const query = jest.fn(async (_text: string, _params?: unknown[]) => rows);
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
  'addresses.reads': {
    owner: 'drizzle-migration',
    description: 'Addresses read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the addresses Prisma read path at L3.',
  },
  'addresses.writes': {
    owner: 'drizzle-migration',
    description: 'packet17-F write closure (off in read tests).',
    expiry: 'Remove with the addresses Prisma write path at L3.',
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

function enabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'addresses.reads',
  });
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
): AddressesService {
  return new AddressesService(prisma as never, database as never, flags);
}

describe('mapAddressRow', () => {
  it('returns the exact Prisma shape: key order, PII fields pinned, Dates', () => {
    const mapped = mapAddressRow({ ...rawRow });
    expect(Object.keys(mapped)).toEqual(ROW_KEYS);
    expect(mapped).toEqual(expectedRow);
    expect(mapped.createdAt).toBeInstanceOf(Date);
    expect(mapped.updatedAt).toBeInstanceOf(Date);
  });

  it('normalises string timestamps and nulls', () => {
    const mapped = mapAddressRow({
      ...rawRow,
      userId: null,
      state: null,
      zipCode: null,
      customerProfileId: 'cust-1',
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-02T10:00:00.000Z',
    });
    expect(mapped.userId).toBeNull();
    expect(mapped.zipCode).toBeNull();
    expect(mapped.customerProfileId).toBe('cust-1');
    expect(mapped.createdAt).toEqual(new Date('2026-12-01T10:00:00.000Z'));
    expect(mapped.updatedAt).toEqual(new Date('2026-12-02T10:00:00.000Z'));
  });
});

describe('AddressesService closure-flag read selection', () => {












  it('enabled: findAll runs tenant+user-scoped in one read-only tx, exact order/shape', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase();
    const service = makeService(prisma, database, enabledFlags());

    const result = await inTenant(() => service.findAll(USER_ID));

    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('tenant_id AS "tenantId"');
    expect(sql).toContain('"fullName"');
    expect(sql).toContain('"phoneNumber"');
    expect(sql).toContain('"customerProfileId"');
    expect(sql).toContain(`("createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain(`("updatedAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('FROM "Address"');
    expect(sql).toContain('WHERE tenant_id = $1 AND "userId" = $2');
    expect(sql).toContain(
      'ORDER BY "isDefault" DESC, "createdAt" DESC, id DESC',
    );
    expect(sql).not.toContain('LIMIT');
    expect(params).toEqual([TENANT_ID, USER_ID]);

    expect(result).toEqual([expectedRow]);
    expect(Object.keys(result[0])).toEqual(ROW_KEYS);
    expect(prisma.address.findMany).not.toHaveBeenCalled();
  });

  it('enabled: findOne is tenant+user+id scoped, exact shape', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase();
    const service = makeService(prisma, database, enabledFlags());

    const result = await inTenant(() => service.findOne(USER_ID, 'addr-1'));

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "Address"');
    expect(sql).toContain('WHERE tenant_id = $1 AND "userId" = $2 AND id = $3');
    expect(params).toEqual([TENANT_ID, USER_ID, 'addr-1']);
    expect(result).toEqual(expectedRow);
    expect(Object.keys(result)).toEqual(ROW_KEYS);
    expect(prisma.address.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: no row (missing or cross-user/cross-tenant id) is the same 404', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([]);
    const service = makeService(prisma, database, enabledFlags());
    const err = await inTenant(() =>
      service.findOne('other-user', 'addr-1'),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundException);
    expect((err as NotFoundException).message).toBe('Address not found');
    expect(prisma.address.findFirst).not.toHaveBeenCalled();
  });



  it('cohort match: listed tenant reads via Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'addresses.reads',
        DRIZZLE_CLOSURE_ADDRESSES_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}`,
      }),
    );
    await inTenant(() => service.findAll(USER_ID));
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.address.findMany).not.toHaveBeenCalled();
  });





  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, enabledFlags());
    await expect(inTenant(() => service.findAll(USER_ID))).rejects.toThrow(
      /not wired into AddressesModule/,
    );
    await expect(
      inTenant(() => service.findOne(USER_ID, 'addr-1')),
    ).rejects.toThrow(/not wired into AddressesModule/);
    expect(prisma.address.findMany).not.toHaveBeenCalled();
    expect(prisma.address.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = makeService(prisma, database, enabledFlags());
    await expect(inTenant(() => service.findAll(USER_ID))).rejects.toBe(boom);
    await expect(
      inTenant(() => service.findOne(USER_ID, 'addr-1')),
    ).rejects.toBe(boom);
    expect(prisma.address.findMany).not.toHaveBeenCalled();
    expect(prisma.address.findFirst).not.toHaveBeenCalled();
  });





  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
    });

    function prismaStubModule(prisma: ReturnType<typeof makePrisma>) {
      @Global()
      @Module({
        providers: [{ provide: PrismaService, useValue: prisma }],
        exports: [PrismaService],
      })
      class PrismaStubModule {}
      return PrismaStubModule;
    }



    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), AddressesModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(enabledFlags())
        .compile();
      try {
        const service = moduleRef.get(AddressesService);
        await expect(
          inTenant(() => service.findOne(USER_ID, 'addr-1')),
        ).resolves.toEqual(expectedRow);
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.address.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
