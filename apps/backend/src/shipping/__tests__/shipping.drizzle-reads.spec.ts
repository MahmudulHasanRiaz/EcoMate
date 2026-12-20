import {
  ForbiddenException,
  Global,
  Module,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ShippingModule } from '../shipping.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ShippingService } from '../shipping.service';
import {
  mapShippingOptionRow,
  mapShippingZoneGroupRow,
  toPrismaDecimal,
} from '../shipping-drizzle.repository';

/**
 * Dual-path read tests (packet3, brands pattern). Selection goes
 * through the closure-flag system only ('shipping.reads'); these
 * tests build a real ClosureFlagsService from env objects so the
 * matrix below is the production selection logic, not a stub of it.
 *
 * 'shipping.reads' is not yet in the shipped registry (coordinator
 * integrates registry/env/compose/portainer); enabled-path tests
 * pass an injected registry containing the key, while the
 * default-off test uses the real shipped registry and proves
 * fail-to-Prisma either way. Fakes only for Prisma/DatabaseService:
 * these prove flag selection, SQL/parameter shape and row mapping
 * logic — they are NOT golden/equivalence proof against a real DB
 * (DEC-22), which must pass on staging before the flag is turned
 * on anywhere. Both tables are tenant-scoped (tenant_id UUID NOT
 * NULL, FORCE RLS); neither is global.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

/** Raw tx.query option row: amount is DECIMAL(10,2)::text on the wire. */
const rawOptionRow = {
  tenantId: TENANT_ID,
  id: 'option-1',
  name: 'Inside Dhaka',
  amount: '60.00',
  isActive: true,
  sortOrder: 1,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

/** Exact Prisma shape: scalar fields in model order, Decimal amount. */
const expectedOptionRow = {
  tenantId: TENANT_ID,
  id: 'option-1',
  name: 'Inside Dhaka',
  amount: new Prisma.Decimal('60.00'),
  isActive: true,
  sortOrder: 1,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

/** Raw zone row: nullable label/amount, JSONB districts parsed by pg. */
const rawZoneRow = {
  tenantId: TENANT_ID,
  id: 'zone-1',
  label: null,
  type: 'custom_amount',
  amount: '120.50',
  districts: ['Dhaka', 'Gazipur'],
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

const expectedZoneRow = {
  tenantId: TENANT_ID,
  id: 'zone-1',
  label: null,
  type: 'custom_amount',
  amount: new Prisma.Decimal('120.50'),
  districts: ['Dhaka', 'Gazipur'],
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

function makePrisma() {
  return {
    shippingOption: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-option' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-option' }),
      create: jest.fn().mockResolvedValue({ id: 'prisma-option' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-option' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-option' }),
    },
    shippingZoneGroup: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-zone' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-zone' }),
      create: jest.fn().mockResolvedValue({ id: 'prisma-zone' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-zone' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-zone' }),
    },
    order: {
      count: jest.fn().mockResolvedValue(0),
    },
  };
}

/** Fake DatabaseService: records withTenant args, serves canned rows. */
function makeDatabase(rows: Record<string, unknown>[] = [rawOptionRow]) {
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

/** Injected registry containing the key (coordinator ships it later). */
const REGISTERED = {
  'shipping.reads': {
    owner: 'drizzle-migration',
    description:
      'Shipping module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the shipping Prisma read path at L3.',
  },
  // packet17-E: known but never enabled here — writes stay Prisma.
  'shipping.writes': {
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
    DRIZZLE_CLOSURES: 'shipping.reads',
  });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
): ShippingService {
  // moduleRef (2nd ctor arg, pre-existing) stays undefined in tests.
  return new ShippingService(
    prisma as never,
    undefined,
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('row mappers', () => {
  it('option: Prisma shape, key order, Decimal amount, Date objects', () => {
    const mapped = mapShippingOptionRow({ ...rawOptionRow });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'name',
      'amount',
      'isActive',
      'sortOrder',
      'createdAt',
      'updatedAt',
    ]);
    expect(mapped).toEqual(expectedOptionRow);
    expect(mapped.amount).toBeInstanceOf(Prisma.Decimal);
    // Exact decimal, scale normalised exactly like Prisma's Decimal:
    // "60.00" on the wire serialises as "60", never a float.
    expect(mapped.amount.toString()).toBe('60');
    expect(JSON.stringify(mapped)).toContain('"amount":"60"');
    expect(mapped.createdAt).toBeInstanceOf(Date);
    expect(mapped.updatedAt).toBeInstanceOf(Date);
  });

  it('zone: Prisma shape, key order, null label, Decimal amount, districts passthrough', () => {
    const mapped = mapShippingZoneGroupRow({ ...rawZoneRow });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'label',
      'type',
      'amount',
      'districts',
      'isActive',
      'createdAt',
      'updatedAt',
    ]);
    expect(mapped).toEqual(expectedZoneRow);
    expect(mapped.label).toBeNull();
    expect(mapped.amount).toBeInstanceOf(Prisma.Decimal);
    expect(mapped.amount?.toString()).toBe('120.5');
    expect(JSON.stringify(mapped)).toContain('"amount":"120.5"');
    expect(mapped.districts).toEqual(['Dhaka', 'Gazipur']);
  });

  it('zone: null amount stays null (no_delivery), string timestamps normalise', () => {
    const mapped = mapShippingZoneGroupRow({
      ...rawZoneRow,
      type: 'no_delivery',
      amount: null,
      districts: [],
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-02T11:30:00.000Z',
    });
    expect(mapped.amount).toBeNull();
    expect(mapped.districts).toEqual([]);
    expect(mapped.createdAt).toEqual(new Date('2026-12-01T10:00:00.000Z'));
    expect(mapped.updatedAt).toEqual(new Date('2026-12-02T11:30:00.000Z'));
  });

  it('toPrismaDecimal refuses non-string wire values (no float money)', () => {
    expect(() => toPrismaDecimal(60)).toThrow(/non-string/);
    expect(() => toPrismaDecimal(null)).toThrow(/non-string/);
    const already = new Prisma.Decimal('60.00');
    expect(toPrismaDecimal(already)).toBe(already);
  });
});

describe('ShippingService closure-flag read selection', () => {
  it('real shipped registry, default off: fails to Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const flags = new ClosureFlagsService({
      env: {} as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
    });
    const service = makeService(prisma, database, flags);
    await expect(inTenant(() => service.findAllOptions())).resolves.toEqual([
      { id: 'prisma-option' },
    ]);
    await expect(inTenant(() => service.findAllZoneGroups())).resolves.toEqual(
      [{ id: 'prisma-zone' }],
    );
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('default off: all four reads stay on Prisma with exact args, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, makeFlags({}));

    await expect(service.findAllOptions()).resolves.toEqual([
      { id: 'prisma-option' },
    ]);
    expect(prisma.shippingOption.findMany).toHaveBeenLastCalledWith({
      orderBy: { sortOrder: 'asc' },
    });
    await expect(service.findActiveOptions()).resolves.toEqual([
      { id: 'prisma-option' },
    ]);
    expect(prisma.shippingOption.findMany).toHaveBeenLastCalledWith({
      where: { isActive: true },
      orderBy: { sortOrder: 'asc' },
    });
    await expect(service.findAllZoneGroups()).resolves.toEqual([
      { id: 'prisma-zone' },
    ]);
    expect(prisma.shippingZoneGroup.findMany).toHaveBeenLastCalledWith({
      orderBy: { createdAt: 'desc' },
    });
    await expect(service.findActiveZoneGroups()).resolves.toEqual([
      { id: 'prisma-zone' },
    ]);
    expect(prisma.shippingZoneGroup.findMany).toHaveBeenLastCalledWith({
      where: { isActive: true },
      orderBy: { createdAt: 'desc' },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired: Prisma path (fail-to-Prisma), database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database);
    await expect(service.findAllOptions()).resolves.toEqual([
      { id: 'prisma-option' },
    ]);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags and DatabaseService unwired: Prisma path still works', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma);
    await expect(service.findAllZoneGroups()).resolves.toEqual([
      { id: 'prisma-zone' },
    ]);
  });

  it('master off: list entry alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({ DRIZZLE_CLOSURES: 'shipping.reads' }),
    );
    await expect(inTenant(() => service.findAllOptions())).resolves.toEqual([
      { id: 'prisma-option' },
    ]);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: per-closure override alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({ DRIZZLE_CLOSURE_SHIPPING_READS: 'true' }),
    );
    await expect(inTenant(() => service.findAllZoneGroups())).resolves.toEqual(
      [{ id: 'prisma-zone' }],
    );
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('list enable: findAllOptions runs tenant-scoped pure SQL, bare array shape unchanged', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([rawOptionRow]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.findAllOptions());

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "ShippingOption" o');
    expect(sql).toContain('o.tenant_id AS "tenantId"');
    expect(sql).toContain('o.amount::text AS amount');
    expect(sql).toContain(`(o."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE o.tenant_id = $1');
    expect(sql).toContain('ORDER BY o."sortOrder" ASC, o.id ASC');
    expect(sql).not.toContain('LIMIT');
    expect(sql).not.toContain('o."isActive" =');
    expect(params).toEqual([TENANT_ID]);

    expect(result).toEqual([expectedOptionRow]);
    expect(Object.keys(result[0])).toEqual([
      'tenantId',
      'id',
      'name',
      'amount',
      'isActive',
      'sortOrder',
      'createdAt',
      'updatedAt',
    ]);
    expect(result[0].amount).toBeInstanceOf(Prisma.Decimal);
    expect(prisma.shippingOption.findMany).not.toHaveBeenCalled();
  });

  it('list enable: findActiveOptions isActive filter is a bound parameter', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawOptionRow]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.findActiveOptions());

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE o.tenant_id = $1 AND o."isActive" = $2');
    expect(sql).toContain('ORDER BY o."sortOrder" ASC, o.id ASC');
    expect(params).toEqual([TENANT_ID, true]);
    expect(result).toEqual([expectedOptionRow]);
    expect(prisma.shippingOption.findMany).not.toHaveBeenCalled();
  });

  it('override true (no list entry): findAllZoneGroups returns mapped rows, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawZoneRow]);
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_SHIPPING_READS: 'true',
      }),
    );

    const result = await inTenant(() => service.findAllZoneGroups());

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "ShippingZoneGroup" z');
    expect(sql).toContain('z.tenant_id AS "tenantId"');
    expect(sql).toContain('z.amount::text AS amount');
    expect(sql).toContain('z.districts');
    expect(sql).toContain(`(z."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE z.tenant_id = $1');
    expect(sql).toContain('ORDER BY z."createdAt" DESC, z.id DESC');
    expect(sql).not.toContain('LIMIT');
    expect(sql).not.toContain('z."isActive" =');
    expect(params).toEqual([TENANT_ID]);
    expect(result).toEqual([expectedZoneRow]);
    expect(Object.keys(result[0])).toEqual([
      'tenantId',
      'id',
      'label',
      'type',
      'amount',
      'districts',
      'isActive',
      'createdAt',
      'updatedAt',
    ]);
    expect(prisma.shippingZoneGroup.findMany).not.toHaveBeenCalled();
  });

  it('list enable: findActiveZoneGroups isActive filter is a bound parameter', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawZoneRow]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.findActiveZoneGroups());

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE z.tenant_id = $1 AND z."isActive" = $2');
    expect(sql).toContain('ORDER BY z."createdAt" DESC, z.id DESC');
    expect(params).toEqual([TENANT_ID, true]);
    expect(result).toEqual([expectedZoneRow]);
    expect(prisma.shippingZoneGroup.findMany).not.toHaveBeenCalled();
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'shipping.reads',
        DRIZZLE_CLOSURE_SHIPPING_READS: 'false',
      }),
    );
    await expect(inTenant(() => service.findAllOptions())).resolves.toEqual([
      { id: 'prisma-option' },
    ]);
    await expect(inTenant(() => service.findAllZoneGroups())).resolves.toEqual(
      [{ id: 'prisma-zone' }],
    );
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort match: listed tenant reads via Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([rawOptionRow]);
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'shipping.reads',
        DRIZZLE_CLOSURE_SHIPPING_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}`,
      }),
    );
    await expect(inTenant(() => service.findAllOptions())).resolves.toEqual([
      expectedOptionRow,
    ]);
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.shippingOption.findMany).not.toHaveBeenCalled();
  });

  it('cohort mismatch: unlisted tenant stays on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'shipping.reads',
        DRIZZLE_CLOSURE_SHIPPING_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await expect(inTenant(() => service.findAllOptions())).resolves.toEqual([
      { id: 'prisma-option' },
    ]);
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
        DRIZZLE_CLOSURES: 'shipping.reads',
        DRIZZLE_CLOSURE_SHIPPING_READS_TENANTS: TENANT_ID,
      }),
    );
    await expect(service.findAllOptions()).resolves.toEqual([
      { id: 'prisma-option' },
    ]);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, listEnabledFlags());
    await expect(inTenant(() => service.findAllOptions())).rejects.toThrow(
      /not wired into ShippingModule/,
    );
    await expect(inTenant(() => service.findAllZoneGroups())).rejects.toThrow(
      /not wired into ShippingModule/,
    );
    expect(prisma.shippingOption.findMany).not.toHaveBeenCalled();
    expect(prisma.shippingZoneGroup.findMany).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.findAllOptions())).rejects.toBe(boom);
    await expect(inTenant(() => service.findAllZoneGroups())).rejects.toBe(
      boom,
    );
    expect(prisma.shippingOption.findMany).not.toHaveBeenCalled();
    expect(prisma.shippingZoneGroup.findMany).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    const err = await service.findAllOptions().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.shippingOption.findMany).not.toHaveBeenCalled();
  });

  it('enabled: writes stay on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([rawOptionRow]);
    const service = makeService(prisma, database, listEnabledFlags());

    await inTenant(() =>
      service.createOption({ name: 'New', amount: 60 } as never),
    );
    expect(prisma.shippingOption.create).toHaveBeenCalledTimes(1);

    await inTenant(() =>
      service.createZoneGroup({
        label: 'Zone',
        type: 'custom_amount',
        amount: 120,
        districts: [],
      } as never),
    );
    expect(prisma.shippingZoneGroup.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
    });

    function prismaStubModule(prisma: ReturnType<typeof makePrisma>) {
      // PrismaModule is @Global in the real app; mirror that here.
      // ShippingModule also imports PrismaModule (pre-existing), so
      // tests override the PrismaService provider (employees pattern).
      @Global()
      @Module({
        providers: [{ provide: PrismaService, useValue: prisma }],
        exports: [PrismaService],
      })
      class PrismaStubModule {}
      return PrismaStubModule;
    }

    it('flag-off boot needs no DB URL and reads via Prisma', async () => {
      delete process.env.DATABASE_URL;
      delete process.env.TENANT_DATABASE_URL;
      delete process.env.DRIZZLE_DATABASE_ENABLED;
      delete process.env.DRIZZLE_CLOSURES;
      delete process.env.DRIZZLE_CLOSURE_SHIPPING_READS;
      const prisma = makePrisma();
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), ShippingModule],
      })
        .overrideProvider(PrismaService)
        .useValue(prisma)
        .compile();
      try {
        const service = moduleRef.get(ShippingService);
        await expect(service.findAllOptions()).resolves.toEqual([
          { id: 'prisma-option' },
        ]);
        expect(prisma.shippingOption.findMany).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase([rawOptionRow]);
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), ShippingModule],
      })
        .overrideProvider(PrismaService)
        .useValue(prisma)
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(ShippingService);
        await expect(
          inTenant(() => service.findAllOptions()),
        ).resolves.toEqual([expectedOptionRow]);
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.shippingOption.findMany).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
