import { ForbiddenException, Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { ActivityLogsModule } from '../activity-logs.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ActivityLogsService } from '../activity-logs.service';
import {
  escapeLikePattern,
  mapActivityLogRow,
} from '../activity-logs-drizzle.repository';

/**
 * Dual-path read tests (packet6, tags pattern). Selection goes
 * through the closure-flag system only ('activity-logs.reads');
 * these tests build a real ClosureFlagsService from env objects so
 * the matrix below is the production selection logic, not a stub.
 *
 * 'activity-logs.reads' is NOT in the shipped registry yet — its
 * registry entry and env pass-throughs land in the integration
 * packet (coordinator), which this batch must not touch. Every test
 * therefore passes an injected registry containing the key; there is
 * deliberately no real-shipped-registry test. Fakes only for
 * Prisma/DatabaseService: these prove flag selection, SQL/parameter
 * shape and row mapping — NOT golden/equivalence proof against a
 * real DB (DEC-22), which must pass on staging before flag-on.
 *
 * PII shape pinned: the mapped row is exactly the Prisma row the
 * admin-gated endpoint already returns — no column added/dropped.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const rawRow = {
  tenantId: TENANT_ID,
  id: 'log-1',
  actorUserId: 'user-1',
  actorName: 'Admin One',
  actorEmail: 'admin@example.com',
  actorRole: 'admin',
  action: 'orders.patch.status',
  category: 'Orders',
  entityType: 'orders',
  entityId: 'order-1',
  entityLabel: '#1001',
  summary: 'Updated orders status',
  method: 'PATCH',
  path: '/api/orders/order-1/status',
  statusCode: 200,
  ipAddress: '203.0.113.10',
  userAgent: 'TestAgent/1.0',
  metadata: { status: 'Delivered' },
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
};

const expectedRow = { ...rawRow };

const ROW_KEYS = [
  'tenantId',
  'id',
  'actorUserId',
  'actorName',
  'actorEmail',
  'actorRole',
  'action',
  'category',
  'entityType',
  'entityId',
  'entityLabel',
  'summary',
  'method',
  'path',
  'statusCode',
  'ipAddress',
  'userAgent',
  'metadata',
  'createdAt',
];

function makePrisma() {
  return {
    adminActivityLog: {
      count: jest.fn().mockResolvedValue(1),
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      findFirst: jest.fn().mockResolvedValue(null),
      groupBy: jest.fn().mockResolvedValue([]),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  };
}

/**
 * Fake DatabaseService: records withTenant args; query answers by
 * SQL shape (count vs items vs groupBy facets).
 */
function makeDatabase() {
  const query = jest.fn(async (text: string, _params?: unknown[]) => {
    if (text.includes('count(*)::text AS "total"')) return [{ total: '41' }];
    if (text.includes('GROUP BY a."actorUserId"')) {
      return [
        {
          userId: 'user-1',
          name: 'Admin One',
          email: 'a@example.com',
          count: '9',
        },
        { userId: 'user-2', name: 'Admin Two', email: null, count: '2' },
      ];
    }
    if (text.includes('GROUP BY a.category')) {
      return [
        { category: 'Orders', count: '30' },
        { category: 'Auth', count: '11' },
      ];
    }
    return [rawRow];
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
  'activity-logs.reads': {
    owner: 'drizzle-migration',
    description:
      'Activity logs read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the activity-logs Prisma read path at L3.',
  },
  'activity-logs.writes': {
    owner: 'drizzle-migration',
    description: 'packet20e writes (registered here for selection checks).',
    expiry: 'Remove with the Prisma write path at L3.',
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
    DRIZZLE_CLOSURES: 'activity-logs.reads',
  });
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

const liveServices: ActivityLogsService[] = [];
function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
): ActivityLogsService {
  const service = new ActivityLogsService(
    prisma as never,
    database as never,
    flags,
  );
  liveServices.push(service);
  return service;
}

afterEach(async () => {
  // Clear flush timers (buffer is empty outside the write test).
  await Promise.all(liveServices.splice(0).map((s) => s.onModuleDestroy()));
});

describe('mapActivityLogRow', () => {
  it('returns the exact Prisma shape: key order, PII fields pinned, Date', () => {
    const mapped = mapActivityLogRow({ ...rawRow });
    expect(Object.keys(mapped)).toEqual(ROW_KEYS);
    expect(mapped).toEqual(expectedRow);
    expect(mapped.createdAt).toBeInstanceOf(Date);
  });

  it('normalises string timestamp and nulls', () => {
    const mapped = mapActivityLogRow({
      ...rawRow,
      actorUserId: null,
      actorEmail: null,
      metadata: null,
      statusCode: null,
      createdAt: '2026-12-01T10:00:00.000Z',
    });
    expect(mapped.actorUserId).toBeNull();
    expect(mapped.metadata).toBeNull();
    expect(mapped.statusCode).toBeNull();
    expect(mapped.createdAt).toEqual(new Date('2026-12-01T10:00:00.000Z'));
  });
});

describe('escapeLikePattern', () => {
  it('escapes %, _ and backslash so they match literally', () => {
    expect(escapeLikePattern('50%_off\\sale')).toBe('50\\%\\_off\\\\sale');
    expect(escapeLikePattern('orders')).toBe('orders');
  });
});

describe('ActivityLogsService closure-flag read selection', () => {
  it('default off: list/actors/categories stay on Prisma with exact args, database untouched', async () => {
    const prisma = makePrisma();
    prisma.adminActivityLog.groupBy
      .mockResolvedValueOnce([
        {
          actorUserId: 'user-1',
          actorName: 'Admin One',
          actorEmail: 'a@example.com',
          _count: { _all: 9 },
        },
      ])
      .mockResolvedValueOnce([{ category: 'Orders', _count: { _all: 30 } }]);
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, makeFlags({}));

    await expect(
      service.list({
        category: 'Orders',
        search: ' upd ',
        page: 2,
        perPage: 10,
      }),
    ).resolves.toEqual({
      items: [{ id: 'prisma-row' }],
      total: 1,
      page: 2,
      perPage: 10,
      totalPages: 1,
    });
    const where = {
      category: 'Orders',
      OR: [
        { summary: { contains: 'upd', mode: 'insensitive' } },
        { actorName: { contains: 'upd', mode: 'insensitive' } },
        { actorEmail: { contains: 'upd', mode: 'insensitive' } },
        { entityLabel: { contains: 'upd', mode: 'insensitive' } },
        { entityId: { contains: 'upd', mode: 'insensitive' } },
        { action: { contains: 'upd', mode: 'insensitive' } },
      ],
    };
    expect(prisma.adminActivityLog.count).toHaveBeenCalledWith({ where });
    expect(prisma.adminActivityLog.findMany).toHaveBeenCalledWith({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: 10,
      take: 10,
    });

    await expect(service.actors()).resolves.toEqual([
      { userId: 'user-1', name: 'Admin One', email: 'a@example.com', count: 9 },
    ]);
    expect(prisma.adminActivityLog.groupBy).toHaveBeenCalledWith({
      by: ['actorUserId', 'actorName', 'actorEmail'],
      where: { actorUserId: { not: null } },
      _count: { _all: true },
      orderBy: { _count: { actorUserId: 'desc' } },
      take: 200,
    });

    await expect(service.categories()).resolves.toEqual([
      { category: 'Orders', count: 30 },
    ]);
    expect(prisma.adminActivityLog.groupBy).toHaveBeenLastCalledWith({
      by: ['category'],
      _count: { _all: true },
      orderBy: { _count: { category: 'desc' } },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired: Prisma path (fail-to-Prisma), database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database);
    await service.categories();
    expect(prisma.adminActivityLog.groupBy).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags and DatabaseService unwired: Prisma path still works', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma);
    await service.actors();
    expect(prisma.adminActivityLog.groupBy).toHaveBeenCalledTimes(1);
  });

  it('master off: list entry alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({ DRIZZLE_CLOSURES: 'activity-logs.reads' }),
    );
    await inTenant(() => service.list({}));
    expect(prisma.adminActivityLog.findMany).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: per-closure override alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({ DRIZZLE_CLOSURE_ACTIVITY_LOGS_READS: 'true' }),
    );
    await inTenant(() => service.list({}));
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: list runs tenant-scoped count+page in one read-only tx, exact meta/shape', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.list({}));

    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(2);
    const [countSql, countParams] = query.mock.calls[0];
    expect(countSql).toContain('SELECT count(*)::text AS "total"');
    expect(countSql).toContain('FROM "AdminActivityLog" a');
    expect(countSql).toContain('WHERE a.tenant_id = $1');
    expect(countParams).toEqual([TENANT_ID]);

    const [sql, params] = query.mock.calls[1];
    expect(sql).toContain('a.tenant_id AS "tenantId"');
    expect(sql).toContain('a."actorEmail"');
    expect(sql).toContain('a."ipAddress"');
    expect(sql).toContain('a.metadata');
    expect(sql).toContain(`(a."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE a.tenant_id = $1');
    expect(sql).toContain('ORDER BY a."createdAt" DESC, a.id DESC');
    expect(sql).toContain('LIMIT $2 OFFSET $3');
    expect(sql).not.toContain('ILIKE');
    expect(params).toEqual([TENANT_ID, 25, 0]);

    expect(result).toEqual({
      items: [expectedRow],
      total: 41,
      page: 1,
      perPage: 25,
      totalPages: 2,
    });
    expect(Object.keys(result.items[0])).toEqual(ROW_KEYS);
    expect(typeof result.total).toBe('number');
    expect(prisma.adminActivityLog.count).not.toHaveBeenCalled();
    expect(prisma.adminActivityLog.findMany).not.toHaveBeenCalled();
  });

  it('enabled: all filters + escaped search OR, UTC wall date bounds, clamping', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() =>
      service.list({
        actorUserId: 'user-1',
        category: 'Orders',
        entityType: 'orders',
        from: '2026-12-01T00:00:00.000Z',
        to: '2026-12-02T23:59:59.000Z',
        search: ' 50%_off\\ ',
        page: 3,
        perPage: 500,
      }),
    );

    const [countSql, countParams] = query.mock.calls[0];
    const [sql, params] = query.mock.calls[1];
    for (const text of [countSql, sql]) {
      expect(text).toContain('a.tenant_id = $1');
      expect(text).toContain('a."actorUserId" = $2');
      expect(text).toContain('a.category = $3');
      expect(text).toContain('a."entityType" = $4');
      expect(text).toContain('a."createdAt" >= $5::timestamp');
      expect(text).toContain('a."createdAt" <= $6::timestamp');
      for (const col of [
        'summary',
        'actorName',
        'actorEmail',
        'entityLabel',
        'entityId',
        'action',
      ]) {
        expect(text).toContain(`a."${col}" ILIKE $7 ESCAPE '\\'`);
      }
    }
    const filterParams = [
      TENANT_ID,
      'user-1',
      'Orders',
      'orders',
      '2026-12-01T00:00:00.000',
      '2026-12-02T23:59:59.000',
      '%50\\%\\_off\\\\%',
    ];
    expect(countParams).toEqual(filterParams);
    // perPage clamped 500 -> 100 (shared service clamp), offset (3-1)*100.
    expect(params).toEqual([...filterParams, 100, 200]);
    expect(result.page).toBe(3);
    expect(result.perPage).toBe(100);
    expect(result.totalPages).toBe(1);
    expect(prisma.adminActivityLog.findMany).not.toHaveBeenCalled();
  });

  it('enabled: whitespace-only search is no filter, same trim check as Prisma', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());
    await inTenant(() => service.list({ search: '   ' }));
    const [sql, params] = query.mock.calls[1];
    expect(sql).not.toContain('ILIKE');
    expect(params).toEqual([TENANT_ID, 25, 0]);
  });

  it('enabled: actors groupBy shape, count desc, LIMIT 200, numeric counts', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.actors());

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "AdminActivityLog" a');
    expect(sql).toContain(
      'WHERE a.tenant_id = $1 AND a."actorUserId" IS NOT NULL',
    );
    expect(sql).toContain(
      'GROUP BY a."actorUserId", a."actorName", a."actorEmail"',
    );
    expect(sql).toContain('ORDER BY count(*) DESC');
    expect(sql).toContain('LIMIT $2');
    expect(params).toEqual([TENANT_ID, 200]);
    expect(result).toEqual([
      { userId: 'user-1', name: 'Admin One', email: 'a@example.com', count: 9 },
      { userId: 'user-2', name: 'Admin Two', email: null, count: 2 },
    ]);
    expect(typeof result[0].count).toBe('number');
    expect(prisma.adminActivityLog.groupBy).not.toHaveBeenCalled();
  });

  it('enabled: categories groupBy shape, count desc, no limit', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.categories());

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE a.tenant_id = $1');
    expect(sql).toContain('GROUP BY a.category');
    expect(sql).toContain('ORDER BY count(*) DESC, a.category ASC');
    expect(sql).not.toContain('LIMIT');
    expect(params).toEqual([TENANT_ID]);
    expect(result).toEqual([
      { category: 'Orders', count: 30 },
      { category: 'Auth', count: 11 },
    ]);
    expect(prisma.adminActivityLog.groupBy).not.toHaveBeenCalled();
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'activity-logs.reads',
        DRIZZLE_CLOSURE_ACTIVITY_LOGS_READS: 'false',
      }),
    );
    await inTenant(() => service.list({}));
    expect(prisma.adminActivityLog.findMany).toHaveBeenCalledTimes(1);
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
        DRIZZLE_CLOSURES: 'activity-logs.reads',
        DRIZZLE_CLOSURE_ACTIVITY_LOGS_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}`,
      }),
    );
    await inTenant(() => service.categories());
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.adminActivityLog.groupBy).not.toHaveBeenCalled();
  });

  it('cohort mismatch: unlisted tenant stays on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'activity-logs.reads',
        DRIZZLE_CLOSURE_ACTIVITY_LOGS_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await inTenant(() => service.categories());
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
        DRIZZLE_CLOSURES: 'activity-logs.reads',
        DRIZZLE_CLOSURE_ACTIVITY_LOGS_READS_TENANTS: TENANT_ID,
      }),
    );
    await service.categories();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, listEnabledFlags());
    await expect(inTenant(() => service.list({}))).rejects.toThrow(
      /not wired into ActivityLogsModule/,
    );
    await expect(inTenant(() => service.actors())).rejects.toThrow(
      /not wired into ActivityLogsModule/,
    );
    await expect(inTenant(() => service.categories())).rejects.toThrow(
      /not wired into ActivityLogsModule/,
    );
    expect(prisma.adminActivityLog.findMany).not.toHaveBeenCalled();
    expect(prisma.adminActivityLog.groupBy).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = makeService(prisma, database, listEnabledFlags());
    await expect(inTenant(() => service.list({}))).rejects.toBe(boom);
    await expect(inTenant(() => service.actors())).rejects.toBe(boom);
    await expect(inTenant(() => service.categories())).rejects.toBe(boom);
    expect(prisma.adminActivityLog.findMany).not.toHaveBeenCalled();
    expect(prisma.adminActivityLog.groupBy).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());
    const err = await service.list({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.adminActivityLog.findMany).not.toHaveBeenCalled();
  });

  it('enabled: record/flush/prune/recordSession stay on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    await inTenant(async () => {
      await service.record({
        actorUserId: 'user-1',
        actorName: 'Admin One',
        action: 'orders.patch.status',
        category: 'Orders',
        summary: 'Updated orders status',
      });
      await service.flush();
      await service.prune();
      await expect(
        service.recordSession({
          userId: 'user-1',
          name: 'Admin One',
          sessionId: 'sess-1',
        }),
      ).resolves.toEqual({ recorded: true });
      await service.flush();
    });

    expect(prisma.adminActivityLog.createMany).toHaveBeenCalledTimes(2);
    expect(prisma.adminActivityLog.deleteMany).toHaveBeenCalledTimes(1);
    expect(prisma.adminActivityLog.findFirst).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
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

    it('flag-off boot needs no DB URL and reads via Prisma', async () => {
      delete process.env.DATABASE_URL;
      delete process.env.TENANT_DATABASE_URL;
      delete process.env.DRIZZLE_DATABASE_ENABLED;
      delete process.env.DRIZZLE_CLOSURES;
      delete process.env.DRIZZLE_CLOSURE_ACTIVITY_LOGS_READS;
      const prisma = makePrisma();
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), ActivityLogsModule],
      })
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(makeFlags({}))
        .compile();
      try {
        const service = moduleRef.get(ActivityLogsService);
        await service.categories();
        expect(prisma.adminActivityLog.groupBy).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), ActivityLogsModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(ActivityLogsService);
        await expect(inTenant(() => service.categories())).resolves.toEqual([
          { category: 'Orders', count: 30 },
          { category: 'Auth', count: 11 },
        ]);
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.adminActivityLog.groupBy).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
