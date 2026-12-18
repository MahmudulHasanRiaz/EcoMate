import {
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { SizeChartsModule } from '../size-charts.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { SizeChartsService } from '../size-charts.service';
import { mapSizeChartRow } from '../size-charts-drizzle.repository';

/**
 * Dual-path read tests (packet4, tags pattern). Selection goes
 * through the closure-flag system only ('size-charts.reads'); these
 * tests build a real ClosureFlagsService from env objects so the
 * matrix below is the production selection logic, not a stub of it.
 *
 * 'size-charts.reads' is NOT in the shipped registry yet — its
 * registry entry and env pass-throughs land in the integration
 * packet, which this batch must not touch. Every test therefore
 * passes an injected registry containing the key (enabled and
 * default-off alike); there is deliberately no real-shipped-registry
 * test, because until registration the flag service treats the key
 * as unknown (fail-to-Prisma in production, throw in dev/test) and
 * such a test would have to be deleted at integration. Fakes only
 * for Prisma/DatabaseService: these prove flag selection,
 * SQL/parameter shape and row mapping logic — they are NOT
 * golden/equivalence proof against a real DB (DEC-22), which must
 * pass on staging before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

/** Raw tx.query row: tableData is parsed JSONB on the wire. */
const rawRow = {
  tenantId: TENANT_ID,
  id: 'chart-1',
  name: 'Panjabi Guide',
  description: null,
  image: 'https://example.test/chart.png',
  tableData: [
    ['Size', 'Chest'],
    ['M', '40'],
  ],
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

/** Exact Prisma shape: scalar fields in model order, no _count/meta. */
const expectedRow = { ...rawRow };

function makePrisma() {
  return {
    sizeChart: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      create: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
    },
    product: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
  };
}

/** Fake DatabaseService: records withTenant args, serves canned rows. */
function makeDatabase(rows: Record<string, unknown>[] = [rawRow]) {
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

/** Injected registry containing the key (not yet in the shipped one). */
const REGISTERED = {
  'size-charts.reads': {
    owner: 'drizzle-migration',
    description:
      'Size-charts module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the size-charts Prisma read path at L3.',
  },
  // packet16-J: known but never enabled here — writes stay Prisma.
  'size-charts.writes': {
    owner: 'drizzle-migration',
    description: 'test registry entry (writes closure, off)',
    expiry: 'test',
  },
  // packet43-B: known but never enabled here — product resolution
  // stays Prisma in these reads tests.
  'size-charts.product-resolution': {
    owner: 'drizzle-migration',
    description: 'test registry entry (product-resolution closure, off)',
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
    DRIZZLE_CLOSURES: 'size-charts.reads',
  });
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('mapSizeChartRow', () => {
  it('returns the Prisma shape: tenantId naming, key order, Date objects, JSONB pass-through', () => {
    const mapped = mapSizeChartRow({ ...rawRow });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'name',
      'description',
      'image',
      'tableData',
      'isActive',
      'createdAt',
      'updatedAt',
    ]);
    expect(mapped).toEqual(expectedRow);
    expect(mapped.createdAt).toBeInstanceOf(Date);
    expect(mapped.updatedAt).toBeInstanceOf(Date);
  });

  it('normalises string timestamps to Date and null/undefined JSONB + nullables to null', () => {
    const mapped = mapSizeChartRow({
      ...rawRow,
      description: undefined,
      image: undefined,
      tableData: undefined,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-02T11:30:00.000Z',
    });
    expect(mapped.description).toBeNull();
    expect(mapped.image).toBeNull();
    expect(mapped.tableData).toBeNull();
    expect(mapped.createdAt).toEqual(new Date('2026-12-01T10:00:00.000Z'));
    expect(mapped.updatedAt).toEqual(new Date('2026-12-02T11:30:00.000Z'));
    // DbNull and JsonNull both arrive as null and stay null.
    expect(
      mapSizeChartRow({ ...rawRow, tableData: null }).tableData,
    ).toBeNull();
    // Non-array JSON (legacy/imported) passes through as Prisma would.
    expect(
      mapSizeChartRow({ ...rawRow, tableData: { rows: [] } }).tableData,
    ).toEqual({ rows: [] });
  });
});

describe('SizeChartsService closure-flag read selection', () => {
  it('default off: findAll/findOne stay on Prisma with exact args, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      makeFlags({}),
    );

    await expect(service.findAll()).resolves.toEqual([{ id: 'prisma-row' }]);
    expect(prisma.sizeChart.findMany).toHaveBeenCalledWith({
      orderBy: { createdAt: 'desc' },
    });
    await expect(service.findOne('chart-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(prisma.sizeChart.findFirst).toHaveBeenCalledWith({
      where: { id: 'chart-1' },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired: Prisma path (fail-to-Prisma), database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new SizeChartsService(prisma as never, database as never);
    await expect(service.findOne('chart-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags and DatabaseService unwired: Prisma path still works', async () => {
    const prisma = makePrisma();
    const service = new SizeChartsService(prisma as never);
    await expect(service.findOne('chart-1')).resolves.toEqual({
      id: 'prisma-row',
    });
  });

  it('master off: list entry alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      makeFlags({ DRIZZLE_CLOSURES: 'size-charts.reads' }),
    );
    await expect(inTenant(() => service.findOne('chart-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: per-closure override alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      makeFlags({ DRIZZLE_CLOSURE_SIZE_CHARTS_READS: 'true' }),
    );
    await expect(inTenant(() => service.findOne('chart-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('list enable: findAll runs tenant-scoped pure SQL, bare array shape unchanged', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([rawRow]);
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.findAll());

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "SizeChart" s');
    expect(sql).toContain('s.tenant_id AS "tenantId"');
    expect(sql).toContain('s."tableData"');
    expect(sql).toContain('s."isActive"');
    expect(sql).toContain(`(s."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain(`(s."updatedAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE s.tenant_id = $1');
    // No isActive filter: admin list includes inactive charts.
    expect(sql).not.toContain('"isActive" =');
    expect(sql).toContain('ORDER BY s."createdAt" DESC, s.id DESC');
    expect(sql).not.toContain('LIMIT');
    expect(params).toEqual([TENANT_ID]);

    expect(result).toEqual([expectedRow]);
    expect(Object.keys(result[0])).toEqual([
      'tenantId',
      'id',
      'name',
      'description',
      'image',
      'tableData',
      'isActive',
      'createdAt',
      'updatedAt',
    ]);
    expect(prisma.sizeChart.findMany).not.toHaveBeenCalled();
  });

  it('override true (no list entry): findOne returns the mapped row, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawRow]);
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_SIZE_CHARTS_READS: 'true',
      }),
    );

    const result = await inTenant(() => service.findOne('chart-1'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1');
    expect(params).toEqual([TENANT_ID, 'chart-1']);
    expect(result).toEqual(expectedRow);
    expect(prisma.sizeChart.findFirst).not.toHaveBeenCalled();
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'size-charts.reads',
        DRIZZLE_CLOSURE_SIZE_CHARTS_READS: 'false',
      }),
    );
    await expect(inTenant(() => service.findOne('chart-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort match: listed tenant reads via Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([rawRow]);
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'size-charts.reads',
        DRIZZLE_CLOSURE_SIZE_CHARTS_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}`,
      }),
    );
    await expect(inTenant(() => service.findOne('chart-1'))).resolves.toEqual(
      expectedRow,
    );
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.sizeChart.findFirst).not.toHaveBeenCalled();
  });

  it('cohort mismatch: unlisted tenant stays on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'size-charts.reads',
        DRIZZLE_CLOSURE_SIZE_CHARTS_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await expect(inTenant(() => service.findOne('chart-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort configured but no tenant context: Prisma (membership unproven)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'size-charts.reads',
        DRIZZLE_CLOSURE_SIZE_CHARTS_READS_TENANTS: TENANT_ID,
      }),
    );
    await expect(service.findOne('chart-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = new SizeChartsService(
      prisma as never,
      undefined,
      listEnabledFlags(),
    );
    await expect(inTenant(() => service.findAll())).rejects.toThrow(
      /not wired into SizeChartsModule/,
    );
    await expect(inTenant(() => service.findOne('chart-1'))).rejects.toThrow(
      /not wired into SizeChartsModule/,
    );
    expect(prisma.sizeChart.findMany).not.toHaveBeenCalled();
    expect(prisma.sizeChart.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: findOne missing row throws the identical 404', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([]);
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      'Size chart not found',
    );
    expect(prisma.sizeChart.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await expect(inTenant(() => service.findAll())).rejects.toBe(boom);
    await expect(inTenant(() => service.findOne('chart-1'))).rejects.toBe(boom);
    expect(prisma.sizeChart.findMany).not.toHaveBeenCalled();
    expect(prisma.sizeChart.findFirst).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const err = await service.findAll().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.sizeChart.findMany).not.toHaveBeenCalled();
  });

  it('enabled: findByProductSlug keeps Prisma resolution, chart fetch inherits flipped findOne', async () => {
    const prisma = makePrisma();
    prisma.product.findFirst.mockResolvedValue({
      sizeChartId: 'chart-1',
      category: null,
      productCategories: [],
    });
    const { database, withTenant } = makeDatabase([rawRow]);
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await expect(
      inTenant(() => service.findByProductSlug('panjabi')),
    ).resolves.toEqual(expectedRow);
    expect(prisma.product.findFirst).toHaveBeenCalledTimes(1);
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.sizeChart.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: findByProductSlug still hides inactive charts from the Drizzle row', async () => {
    const prisma = makePrisma();
    prisma.product.findFirst.mockResolvedValue({
      sizeChartId: 'chart-1',
      category: null,
      productCategories: [],
    });
    const { database } = makeDatabase([{ ...rawRow, isActive: false }]);
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await expect(
      inTenant(() => service.findByProductSlug('panjabi')),
    ).resolves.toBeNull();
  });

  it('enabled: findByProductSlug pre-existing catch swallows Drizzle errors to null (documented caveat)', async () => {
    const prisma = makePrisma();
    prisma.product.findFirst.mockResolvedValue({
      sizeChartId: 'chart-1',
      category: null,
      productCategories: [],
    });
    const database = {
      withTenant: jest.fn().mockRejectedValue(new Error('connection refused')),
    };
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    // Unlike findAll/findOne (error surfaces), the storefront
    // resolution loop's catch(() => null) hides it. Locked in here
    // so the behaviour is explicit, not accidental; narrowing the
    // catch is a pre-flag-on decision (see service comment).
    await expect(
      inTenant(() => service.findByProductSlug('panjabi')),
    ).resolves.toBeNull();
    expect(prisma.sizeChart.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: writes stay on Prisma and do not inherit flipped findOne', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([rawRow]);
    const service = new SizeChartsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await inTenant(() => service.create({ name: 'New' }));
    expect(prisma.sizeChart.create).toHaveBeenCalledTimes(1);
    await inTenant(() => service.update('chart-1', { name: 'Renamed' }));
    expect(prisma.sizeChart.update).toHaveBeenCalledTimes(1);
    await expect(inTenant(() => service.remove('chart-1'))).resolves.toEqual({
      message: 'Size chart deleted',
    });
    expect(prisma.sizeChart.delete).toHaveBeenCalledTimes(1);
    // update/remove probes are their own Prisma findFirst, never Drizzle.
    expect(prisma.sizeChart.findFirst).toHaveBeenCalledTimes(2);
    expect(withTenant).not.toHaveBeenCalled();
  });

  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
    });

    function prismaStubModule(prisma: ReturnType<typeof makePrisma>) {
      // PrismaModule is @Global in the real app; mirror that here.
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
      delete process.env.DRIZZLE_CLOSURE_SIZE_CHARTS_READS;
      const prisma = makePrisma();
      // Flags overridden with the injected registry: 'size-charts.reads'
      // is not in the shipped registry until the integration packet,
      // so the real provider would (correctly) throw on the unknown
      // key in test env. Everything else is the real module wiring.
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), SizeChartsModule],
      })
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(makeFlags({}))
        .compile();
      try {
        const service = moduleRef.get(SizeChartsService);
        await expect(service.findOne('chart-1')).resolves.toEqual({
          id: 'prisma-row',
        });
        expect(prisma.sizeChart.findFirst).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase([rawRow]);
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), SizeChartsModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(SizeChartsService);
        await expect(
          inTenant(() => service.findOne('chart-1')),
        ).resolves.toEqual(expectedRow);
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.sizeChart.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
