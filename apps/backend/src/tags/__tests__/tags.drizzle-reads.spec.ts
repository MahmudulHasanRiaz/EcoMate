import {
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { TagsModule } from '../tags.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { TagsService } from '../tags.service';
import { escapeLikePattern, mapTagRow } from '../tags-drizzle.repository';

/**
 * Dual-path read tests (packet3, brands pattern). Selection goes
 * through the closure-flag system only ('tags.reads'); these tests
 * build a real ClosureFlagsService from env objects so the matrix
 * below is the production selection logic, not a stub of it.
 *
 * 'tags.reads' is NOT in the shipped registry yet — its registry
 * entry and env pass-throughs land in the integration packet, which
 * this batch must not touch. Every test therefore passes an injected
 * registry containing the key (enabled and default-off alike); there
 * is deliberately no real-shipped-registry test, because until
 * registration the flag service treats the key as unknown
 * (fail-to-Prisma in production, throw in dev/test) and such a test
 * would have to be deleted at integration. Fakes only for
 * Prisma/DatabaseService: these prove flag selection, SQL/parameter
 * shape and row mapping logic — they are NOT golden/equivalence
 * proof against a real DB (DEC-22), which must pass on staging
 * before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

/** Raw tx.query row: productsCount is count(*)::text on the wire. */
const rawRow = {
  tenantId: TENANT_ID,
  id: 'tag-1',
  name: 'Cotton',
  slug: 'cotton',
  productCount: 3,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  productsCount: '3',
};

/** Exact Prisma shape: scalar fields in model order, then _count. */
const expectedRow = {
  tenantId: TENANT_ID,
  id: 'tag-1',
  name: 'Cotton',
  slug: 'cotton',
  productCount: 3,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  _count: { products: 3 },
};

function makePrisma() {
  return {
    tag: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      create: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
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
  'tags.writes': {
    owner: 'drizzle-migration',
    description: 'Packet16-I write closure (default off in read tests).',
    expiry: 'Remove with the tags Prisma write path at L3.',
  },
  'tags.reads': {
    owner: 'drizzle-migration',
    description:
      'Tags module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the tags Prisma read path at L3.',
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
    DRIZZLE_CLOSURES: 'tags.reads',
  });
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('mapTagRow', () => {
  it('returns the Prisma shape: tenantId naming, key order, Date objects', () => {
    const mapped = mapTagRow({ ...rawRow });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'name',
      'slug',
      'productCount',
      'createdAt',
      'updatedAt',
    ]);
    expect(mapped.productCount).toBe(3);
    expect(mapped.createdAt).toBeInstanceOf(Date);
    expect(mapped.updatedAt).toBeInstanceOf(Date);
  });

  it('normalises string timestamps to Date', () => {
    const mapped = mapTagRow({
      ...rawRow,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-02T11:30:00.000Z',
    });
    expect(mapped.createdAt).toEqual(new Date('2026-12-01T10:00:00.000Z'));
    expect(mapped.updatedAt).toEqual(new Date('2026-12-02T11:30:00.000Z'));
  });
});

describe('escapeLikePattern', () => {
  it('escapes %, _ and backslash so they match literally', () => {
    expect(escapeLikePattern('50%_off\\sale')).toBe('50\\%\\_off\\\\sale');
    expect(escapeLikePattern('cotton')).toBe('cotton');
    expect(escapeLikePattern('')).toBe('');
  });
});

describe('TagsService closure-flag read selection', () => {
  it('default off: findAll/findFacets/findOne stay on Prisma with exact args, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new TagsService(
      prisma as never,
      database as never,
      makeFlags({}),
    );

    await expect(service.findAll()).resolves.toEqual([{ id: 'prisma-row' }]);
    expect(prisma.tag.findMany).toHaveBeenCalledWith({
      where: {},
      orderBy: { name: 'asc' },
      include: { _count: { select: { products: true } } },
    });
    await expect(service.findAll('cot')).resolves.toEqual([
      { id: 'prisma-row' },
    ]);
    expect(prisma.tag.findMany).toHaveBeenLastCalledWith({
      where: { name: { contains: 'cot', mode: 'insensitive' } },
      orderBy: { name: 'asc' },
      include: { _count: { select: { products: true } } },
    });
    await expect(service.findFacets()).resolves.toEqual([{ id: 'prisma-row' }]);
    expect(prisma.tag.findMany).toHaveBeenLastCalledWith({
      where: {
        products: {
          some: { product: { isActive: true, status: { not: 'draft' } } },
        },
      },
      orderBy: { name: 'asc' },
      include: { _count: { select: { products: true } } },
    });
    await expect(service.findOne('tag-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(prisma.tag.findFirst).toHaveBeenCalledWith({
      where: { id: 'tag-1' },
      include: { _count: { select: { products: true } } },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired: Prisma path (fail-to-Prisma), database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new TagsService(prisma as never, database as never);
    await expect(service.findOne('tag-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags and DatabaseService unwired: Prisma path still works', async () => {
    const prisma = makePrisma();
    const service = new TagsService(prisma as never);
    await expect(service.findOne('tag-1')).resolves.toEqual({
      id: 'prisma-row',
    });
  });

  it('master off: list entry alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new TagsService(
      prisma as never,
      database as never,
      makeFlags({ DRIZZLE_CLOSURES: 'tags.reads' }),
    );
    await expect(inTenant(() => service.findOne('tag-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: per-closure override alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new TagsService(
      prisma as never,
      database as never,
      makeFlags({ DRIZZLE_CLOSURE_TAGS_READS: 'true' }),
    );
    await expect(inTenant(() => service.findOne('tag-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('list enable: findAll runs tenant-scoped pure SQL with _count, bare array shape unchanged', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([rawRow]);
    const service = new TagsService(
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
    expect(sql).toContain('FROM "Tag" t');
    expect(sql).toContain('t.tenant_id AS "tenantId"');
    expect(sql).toContain('t."productCount"');
    expect(sql).toContain(`(t."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE t.tenant_id = $1');
    // _count.products counts ProductTag links, tenant predicate inside.
    expect(sql).toContain('SELECT count(*)::text FROM "ProductTag" pt');
    expect(sql).toContain('pt.tenant_id = $1 AND pt."tagId" = t.id');
    expect(sql).toContain('ORDER BY t.name ASC, t.id ASC');
    expect(sql).not.toContain('LIMIT');
    expect(sql).not.toContain('ILIKE');
    expect(params).toEqual([TENANT_ID]);

    // Exact Prisma shape incl. _count {products:number}; no meta invented.
    expect(result).toEqual([expectedRow]);
    expect(Object.keys(result[0])).toEqual([
      'tenantId',
      'id',
      'name',
      'slug',
      'productCount',
      'createdAt',
      'updatedAt',
      '_count',
    ]);
    expect(typeof result[0]._count.products).toBe('number');
    expect(prisma.tag.findMany).not.toHaveBeenCalled();
  });

  it('list enable + search: ILIKE with escaped metacharacters as a bound parameter', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawRow]);
    const service = new TagsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.findAll('50%_off\\'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain(
      `WHERE t.tenant_id = $1 AND t.name ILIKE $2 ESCAPE '\\'`,
    );
    expect(params).toEqual([TENANT_ID, '%50\\%\\_off\\\\%']);
    expect(result).toEqual([expectedRow]);
    expect(prisma.tag.findMany).not.toHaveBeenCalled();
  });

  it('list enable + empty search: no filter, same falsy check as Prisma', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawRow]);
    const service = new TagsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await inTenant(() => service.findAll(''));

    const [sql, params] = query.mock.calls[0];
    expect(sql).not.toContain('ILIKE');
    expect(params).toEqual([TENANT_ID]);
  });

  it('list enable: findFacets gates on a visible product via EXISTS, _count unfiltered', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([rawRow]);
    const service = new TagsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.findFacets());

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "Tag" t');
    expect(sql).toContain('WHERE t.tenant_id = $1 AND EXISTS (');
    expect(sql).toContain('FROM "ProductTag" pt');
    expect(sql).toContain('JOIN "Product" p ON p.id = pt."productId"');
    expect(sql).toContain('pt.tenant_id = $1 AND pt."tagId" = t.id');
    expect(sql).toContain('p.tenant_id = $1 AND p."isActive" = $2');
    expect(sql).toContain('p.status <> $3');
    // _count still counts every link, not only visible-product links.
    expect(sql).toContain('SELECT count(*)::text FROM "ProductTag" pt');
    expect(sql).toContain('ORDER BY t.name ASC, t.id ASC');
    expect(params).toEqual([TENANT_ID, true, 'draft']);
    expect(result).toEqual([expectedRow]);
    expect(prisma.tag.findMany).not.toHaveBeenCalled();
  });

  it('override true (no list entry): findOne returns the mapped row, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawRow]);
    const service = new TagsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_TAGS_READS: 'true',
      }),
    );

    const result = await inTenant(() => service.findOne('tag-1'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE t.tenant_id = $1 AND t.id = $2 LIMIT 1');
    expect(sql).toContain('pt.tenant_id = $1 AND pt."tagId" = t.id');
    expect(params).toEqual([TENANT_ID, 'tag-1']);
    expect(result).toEqual(expectedRow);
    expect(prisma.tag.findFirst).not.toHaveBeenCalled();
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new TagsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'tags.reads',
        DRIZZLE_CLOSURE_TAGS_READS: 'false',
      }),
    );
    await expect(inTenant(() => service.findOne('tag-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort match: listed tenant reads via Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([rawRow]);
    const service = new TagsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'tags.reads',
        DRIZZLE_CLOSURE_TAGS_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}`,
      }),
    );
    await expect(inTenant(() => service.findOne('tag-1'))).resolves.toEqual(
      expectedRow,
    );
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.tag.findFirst).not.toHaveBeenCalled();
  });

  it('cohort mismatch: unlisted tenant stays on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new TagsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'tags.reads',
        DRIZZLE_CLOSURE_TAGS_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await expect(inTenant(() => service.findOne('tag-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort configured but no tenant context: Prisma (membership unproven)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new TagsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'tags.reads',
        DRIZZLE_CLOSURE_TAGS_READS_TENANTS: TENANT_ID,
      }),
    );
    await expect(service.findOne('tag-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = new TagsService(
      prisma as never,
      undefined,
      listEnabledFlags(),
    );
    await expect(inTenant(() => service.findAll())).rejects.toThrow(
      /not wired into TagsModule/,
    );
    await expect(inTenant(() => service.findFacets())).rejects.toThrow(
      /not wired into TagsModule/,
    );
    await expect(inTenant(() => service.findOne('tag-1'))).rejects.toThrow(
      /not wired into TagsModule/,
    );
    expect(prisma.tag.findMany).not.toHaveBeenCalled();
    expect(prisma.tag.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: findOne missing row throws the identical 404', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([]);
    const service = new TagsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      'Tag not found',
    );
    expect(prisma.tag.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = new TagsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await expect(inTenant(() => service.findAll())).rejects.toBe(boom);
    await expect(inTenant(() => service.findFacets())).rejects.toBe(boom);
    await expect(inTenant(() => service.findOne('tag-1'))).rejects.toBe(boom);
    expect(prisma.tag.findMany).not.toHaveBeenCalled();
    expect(prisma.tag.findFirst).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new TagsService(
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
    expect(prisma.tag.findMany).not.toHaveBeenCalled();
  });

  it('enabled: writes stay on Prisma', async () => {
    const prisma = makePrisma();
    prisma.tag.findFirst.mockResolvedValue(null);
    const { database, withTenant } = makeDatabase([rawRow]);
    const service = new TagsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await inTenant(() => service.create({ name: 'New', slug: 'new' }));
    expect(prisma.tag.create).toHaveBeenCalledTimes(1);
    await expect(
      inTenant(() => service.bulkDelete(['tag-1'])),
    ).resolves.toEqual({ message: '1 tags deleted' });
    expect(prisma.tag.deleteMany).toHaveBeenCalledTimes(1);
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
      delete process.env.DRIZZLE_CLOSURE_TAGS_READS;
      const prisma = makePrisma();
      // Flags overridden with the injected registry: 'tags.reads' is
      // not in the shipped registry until the integration packet, so
      // the real provider would (correctly) throw on the unknown key
      // in test env. Everything else is the real module wiring.
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), TagsModule],
      })
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(makeFlags({}))
        .compile();
      try {
        const service = moduleRef.get(TagsService);
        await expect(service.findOne('tag-1')).resolves.toEqual({
          id: 'prisma-row',
        });
        expect(prisma.tag.findFirst).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase([rawRow]);
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), TagsModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(TagsService);
        await expect(inTenant(() => service.findOne('tag-1'))).resolves.toEqual(
          expectedRow,
        );
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.tag.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
